import {createHash, randomUUID} from 'node:crypto';
import {constants, open} from 'node:fs/promises';
import {basename, extname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import core from '../reader/core.js';
import {sourceMediaIdentity} from '../shared/source-media.js';
import {exactSourceIdentity, inspectLocalMedia, resolveEpisodeLink} from '../shared/source-identity.mjs';
import {catalog, load} from './read.mjs';

const jobs = '/api/v1/source-jobs';
const ingestions = '/api/v1/ingestions';
const hash = value => createHash('sha256').update(value).digest('hex');
const sourceHash = doc => hash(sourceMediaIdentity(doc));
const identity = doc => exactSourceIdentity(doc) || core.audioProjectIdentity(doc);
const active = state => state === 'running' || state === 'queued';
const changed = () => Object.assign(Error('书架或来源已变化，请重新核对。'), {code: 'source_changed'});

async function project(doc, epoch, request) {
    const source = identity(doc);
    if (!source) throw Error('无法核实来源身份，请在 Coconut 中检查此来源。');
    const entries = await catalog(request);
    let match;
    for (const entry of entries.values()) {
        if (entry.token.epoch !== epoch) throw changed();
        if (entry.deleted) continue;
        const item = await load(entry.key, request, entry);
        if (identity(item.doc) !== source) continue;
        if (match) throw Error('书架中有多个相同来源的项目，请使用 key 指定目标。');
        match = item;
    }
    if (match) return match;
    // Concurrent imports compete for the same free key. Never resurrect a
    // tombstone or bring back the old notes and media binding on re-import.
    const base = `source-${hash(source)}`;
    let key = base;
    for (let suffix = 2; entries.has(key); suffix++) key = `${base}-${suffix}`;
    const receipt = await request('/api/v1/library/commit', {json: {
        protocolVersion: 1, epoch, receiptKey: randomUUID(), key, expected: null, action: 'put', document: {...doc, key},
    }});
    if (receipt.key !== key || receipt.token?.epoch !== epoch || receipt.deleted !== false) throw changed();
    return {doc, meta: {key, token: receipt.token}};
}

async function add(url, epoch, request) {
    // The service owns URL expansion, SSRF checks, feed selection and downloads.
    const ingest = async (url, episode) => {
        const result = await request(ingestions, {json: {
            protocolVersion: 1, source: {kind: 'url', url}, intent: 'acquire', episode,
        }});
        if (result.protocolVersion !== 1 || !result.ingestion) throw changed();
        return result.ingestion;
    };
    let result = await ingest(url);
    if (result.state === 'awaiting_selection') {
        const episode = await resolveEpisodeLink(url, result.selection);
        if (!episode) throw Error('请指定单集链接，或在 Coconut 中选择节目、单集和字幕。');
        const feed = result.selection.feed_url;
        result = await ingest(feed, {feed_url: feed, episode_id: episode.id});
    }
    const ready = result.state === 'ready';
    if (!ready && !(result.state === 'needs_transcription' && result.acquisition === true))
        throw Error('此来源暂时无法自动导入，请在 Coconut 中检查来源和可用字幕。');
    if (result.diagnostics?.length) throw Error('来源字幕有解析提示，请先在 Coconut 中核对。');
    const doc = core.validate(ready ? result.transcript?.document : result.project?.document);
    const item = await project(doc, epoch, request);
    if (item.doc.segments.length) return {key: item.meta.key, status: 'ready'};
    if (ready || sourceHash(item.doc) !== sourceHash(doc)) throw changed();
    return submit(item, 'acquire', request);
}

const types = new Map([
    ['.mp3', 'audio/mpeg'], ['.m4a', 'audio/mp4'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'],
    ['.flac', 'audio/flac'], ['.mp4', 'video/mp4'], ['.webm', 'video/webm'],
]);

async function inspect(file, name, type) {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > 200 * 1024 * 1024)
        throw Error('请选择不超过 200 MiB 的普通音视频文件。');
    const metadata = {name, type, size: info.size, lastModified: Math.trunc(info.mtimeMs)};
    const {source} = await inspectLocalMedia(metadata, async (offset, length) => {
        const bytes = Buffer.alloc(length);
        if ((await file.read(bytes, 0, length, offset)).bytesRead !== length) throw changed();
        return bytes;
    });
    return source;
}

async function media(item, request) {
    const params = new URLSearchParams({key: item.meta.key, source: sourceHash(item.doc)});
    try {
        return (await request(`/api/v1/source-media?${params}`)).media;
    } catch (error) {
        if (error.status === 404) return null;
        throw error;
    }
}

async function importMedia(path, epoch, request) {
    const name = basename(path), type = types.get(extname(name).toLowerCase());
    if (!type || name.length > 300 || /[\\\u0000-\u001f\u007f]/.test(name))
        throw Error('请选择 MP3、M4A、WAV、OGG、FLAC、MP4 或 WebM 文件。');
    let file;
    try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const source = await inspect(file, name, type);
        const doc = core.validate({project_kind: 'audio_only', title: name, local_media_source: source, segments: []});
        const item = await project(doc, epoch, request);
        const {key} = item.meta;
        const existing = await media(item, request);
        const digest = createHash('sha256');
        for await (const bytes of file.createReadStream({start: 0, end: source.size - 1, autoClose: false})) digest.update(bytes);
        const expected = digest.digest('hex');
        if (existing && existing.sha256 !== expected) throw changed();
        if (!existing) {
            const params = new URLSearchParams({key, source: sourceHash(item.doc), name});
            const result = await request(`/api/v1/source-media?${params}`, {
                headers: {'Content-Type': type, 'Content-Length': source.size},
                body: file.createReadStream({start: 0, end: source.size - 1, autoClose: false}),
            });
            if (result.media?.size !== source.size || result.media.sha256 !== expected) throw changed();
        }
        return {key, status: item.doc.segments.length ? 'ready' : 'needs_transcription'};
    } catch (error) {
        if (error.path) throw Object.assign(Error('无法读取本机音视频文件，请检查路径和权限。'), {code: error.code});
        throw error;
    } finally {
        await file?.close();
    }
}

async function localASR(request) {
    const {transcription} = await request(`${ingestions}/capabilities`);
    return transcription?.available === true && transcription.local_only === true && transcription.model_download === false;
}

function checkJobs(list, key, source) {
    if (!Array.isArray(list) || list.some(job => job.documentKey !== key || job.source !== source ||
        !/^[a-f0-9-]{36}$/.test(job.id) || !['download','transcribe','download_transcribe','captions','align'].includes(job.kind) ||
        !['queued','running','ready','failed','cancelled','interrupted','unverified','language_required','absent'].includes(job.state)))
        throw changed();
    return list;
}

async function submit({meta: {key, token}, doc}, kind, request) {
    const source = sourceHash(doc);
    const result = await request(jobs, {json: {
        protocolVersion: 1, libraryId: token.epoch, key, source, operation_id: randomUUID(), kind,
        consent: true, after_transcription_review: false, ...(kind === 'transcribe' ? {saveResult: true} : {}),
    }});
    const list = checkJobs(kind === 'acquire' ? result.jobs : [result.job], key, source);
    const job = list.find(item => item.kind === (kind === 'acquire' ? 'download' : kind));
    if (!job || list.some(job => job.readingReviewProvider)) throw changed();
    const pending = list.find(item => active(item.state));
    if (pending) return {key, status: pending.state, jobId: pending.id};
    return status(key, request);
}

async function status(key, request, transcribe = false) {
    const item = await load(key, request);
    if (item.doc.segments.length) return {key, status: 'ready'};
    if (!core.isAudioProject(item.doc)) throw Error('请指定音视频项目。');
    const response = await request(`${jobs}?${new URLSearchParams({key})}`);
    const list = checkJobs(response.jobs, key, sourceHash(item.doc));
    const pending = list.find(job => active(job.state));
    if (pending) {
        if (transcribe && !['transcribe', 'download_transcribe'].includes(pending.kind))
            throw Error('仍在获取来源，请先用 wait 等待完成后再转录。');
        return {key, status: pending.state, jobId: pending.id};
    }
    // Publication can finish between the document read and the job query.
    if (list.some(job => job.kind !== 'download' && job.documentRevision > item.meta.token.revision)) {
        const latest = await load(key, request);
        if (latest.meta.token.epoch !== item.meta.token.epoch || !latest.doc.segments.length ||
            sourceHash(latest.doc) !== sourceHash(item.doc)) throw changed();
        return {key, status: 'ready'};
    }
    const asr = list.find(job => ['transcribe','download_transcribe'].includes(job.kind));
    const captions = list.find(job => job.kind === 'captions');
    const download = list.find(job => job.kind === 'download');
    if (!asr && captions?.handoffPending === true)
        return {key, status: 'queued', message: '等待服务提交本地转录。'};
    if (transcribe) {
        if (!await localASR(request)) throw Error('本机转录未就绪，请检查服务和已安装的模型。');
        return submit(item, 'transcribe', request);
    }
    if (asr) return {key, status: asr.state === 'ready' ? 'review_required' : asr.state, jobId: asr.id};
    const blocked = [download, captions].find(job => job && !['ready','absent','unverified'].includes(job.state));
    if (blocked) return {key, status: blocked.state, jobId: blocked.id};
    return {key, status: await media(item, request) ? 'needs_transcription' : 'missing_media'};
}

export async function runJob(command, arg, options, request) {
    if (command === 'add' || command === 'import') {
        const {client} = await request('/api/health');
        if (client?.mode !== 'local' || !client.libraryId || !client.capabilities?.libraryWrite ||
            !client.capabilities.sourceJobs || !client.capabilities.sourceMedia)
            throw Error('请连接支持书架和来源任务的本机 Coconut 服务。');
        return command === 'add' ? add(arg, client.libraryId, request) : importMedia(arg, client.libraryId, request);
    }
    if (command === 'transcribe' || command === 'status') return status(arg, request, command === 'transcribe');
    const seconds = Number(options.timeout ?? 300);
    if (command !== 'wait' || !Number.isSafeInteger(seconds * 1000) || seconds <= 0 || !/^[1-9]\d*$/.test(options.timeout ?? '300'))
        throw Error('--timeout 需要正整数秒。');
    const deadline = performance.now() + seconds * 1000;
    const timeout = () => Object.assign(Error('等待超时，任务未取消。请用 status 查询进度。'), {code: 'wait_timeout'});
    const bounded = async path => {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw timeout();
        try {
            return await request(path, {timeout: Math.min(remaining, 30000)});
        } catch (error) {
            if (performance.now() >= deadline) throw timeout();
            throw error;
        }
    };
    while (true) {
        const result = await status(arg, bounded);
        if (!active(result.status)) return result;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw timeout();
        // Round up so that a final sub-millisecond poll cannot race the deadline.
        await delay(Math.min(Math.ceil(remaining), 1000));
    }
}

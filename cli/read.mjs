import core from '../reader/core.js';
import {sourceLabels, sourceOf} from '../shared/library-source.mjs';

const library = '/api/v1/library';
const changed = () => Object.assign(new Error('书架内容已变化，请重新读取。'), {code: 'catalog_changed'});

function metadata({key, title, token}) {
    if (typeof key !== 'string' || !key || typeof title !== 'string' || typeof token?.epoch !== 'string' ||
        !token.epoch || !Number.isSafeInteger(token.revision) || token.revision < 1) throw changed();
    return {key, title, token: {epoch: token.epoch, revision: token.revision}};
}

export async function catalog(request) {
    const entries = new Map();
    let after, epoch, sequence;
    do {
        const params = new URLSearchParams({protocolVersion: '1', limit: '100', ...(after ? {after, epoch, sequence} : {})});
        const page = await request(`${library}/catalog?${params}`);
        if (page.protocolVersion !== 1 || !Array.isArray(page.entries) || !Number.isSafeInteger(page.sequence) ||
            !page.epoch || (after && (epoch !== page.epoch || sequence !== page.sequence))) throw changed();
        epoch = page.epoch;
        sequence = page.sequence;
        for (const entry of page.entries) {
            if (entries.has(entry.key) || entry.token?.epoch !== epoch || entry.token.revision > sequence ||
                !Number.isSafeInteger(entry.identity?.position) || typeof entry.deleted !== 'boolean') throw changed();
            entries.set(entry.key, entry);
        }
        after = page.next;
        if (after && after !== page.entries.at(-1)?.key) throw changed();
    } while (after);
    return entries;
}

export async function load(key, request, expected) {
    const params = new URLSearchParams({protocolVersion: '1', key});
    const {protocolVersion, record} = await request(`${library}/document?${params}`);
    if (!record || record.deleted) throw Object.assign(new Error('篇目不存在或已移除。'), {code: 'not_found'});
    if (protocolVersion !== 1 || record.key !== key || record.document?.key !== key || record.deleted !== false) throw changed();
    if (expected && (expected.token.epoch !== record.token?.epoch || expected.token.revision !== record.token.revision ||
        expected.sha256 !== record.sha256 || expected.identity.lifetime !== record.identity?.lifetime)) throw changed();
    const doc = core.validate(record.document);
    return {meta: {...metadata(record), title: doc.title}, doc, source: sourceOf(record.document)};
}

// Only project the fields an Agent needs for a quote. A stored cue may also
// contain translations, correction history and opaque imported metadata.
const segment = ({id, start, end, speaker, text}) => ({id, start, end, speaker, text});

function seconds(value) {
    const part = /^(\d+(?:\.\d+)?)([hms]?)$/.exec(value);
    const number = part ? Number(part[1]) * ({h: 3600, m: 60, s: 1, '': 1}[part[2]])
        : /^\d+:(?:[0-5]\d:)?[0-5]\d(?:\.\d+)?$/.test(value)
            ? value.split(':').reduce((time, unit) => time * 60 + Number(unit), 0) : NaN;
    if (!Number.isFinite(number)) throw new Error('请输入秒数、10m、1h 或 01:23:45 格式的时间。');
    return number;
}

function transcript(segments, {from, to, cue}) {
    if (cue !== undefined) {
        if (from !== undefined || to !== undefined) throw new Error('--cue 不能和 --from、--to 一起使用。');
        const match = segments.find(item => item.id === cue);
        if (!match) throw new Error('当前原文中找不到此片段。');
        return [segment(match)];
    }
    const start = from === undefined ? 0 : seconds(from);
    const end = to === undefined ? Infinity : seconds(to);
    if (end <= start) throw new Error('--to 必须晚于 --from。');
    // Intersect [start,end) without clipping a cue. A zero-length cue is a point.
    return segments.filter(item => item.start < end && (item.end > start || item.start === start)).map(segment);
}

function markdown(doc) {
    const line = text => text.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>~|]/g, '\\$&');
    const clock = time => core.time(time) + (String(time).match(/\.\d+$/)?.[0] ?? '');
    const blocks = doc.segments.map(({id, start, end, speaker, text}) => {
        const heading = `${clock(start)}–${clock(end)} · ${line(id)}${speaker ? ` · ${line(speaker)}` : ''}`;
        return `**${heading}**\n\n${text.split(/\r\n?|\n/).map(part => `> ${line(part)}`).join('\n')}`;
    });
    return [`# ${line(doc.title)}`, ...blocks].join('\n\n');
}

export async function readLibrary(command, arg, options, request) {
    if (command === 'list' || command === 'search') {
        if (options.source !== undefined && !Object.hasOwn(sourceLabels, options.source))
            throw new Error(`无效来源。可选 ${Object.keys(sourceLabels).join('、')}。`);
        const query = command === 'search' ? arg.trim().toLocaleLowerCase() : '';
        if (command === 'search' && !query) throw new Error('请输入搜索词。');
        const entries = options.in === undefined
            ? [...(await catalog(request)).values()].filter(entry => !entry.deleted)
                .sort((a, b) => b.identity.position - a.identity.position)
            : [{key: options.in}];
        if (!query && !options['without-summary'] && (!options.source || options.source === 'all')) return entries.map(metadata);
        const results = [];
        for (const entry of entries) {
            const {meta, doc, source} = await load(entry.key, request, options.in === undefined ? entry : undefined);
            if (options.source && options.source !== 'all' && options.source !== source) continue;
            if (options['without-summary'] && (!doc.segments.length || core.latestSummary(doc))) continue;
            if (!query) {
                results.push(meta);
                continue;
            }
            const titleMatch = options.in === undefined && doc.title.toLocaleLowerCase().includes(query);
            const {byCue} = core.searchDocument(doc, query, 'text');
            const segments = doc.segments.filter(cue => byCue.has(cue.id)).map(segment);
            if (titleMatch || segments.length) results.push({...meta, titleMatch, segments});
        }
        return results;
    }

    const {meta, doc, source} = await load(arg, request);
    if (options.library && meta.token.epoch !== options.library) throw changed();
    const totalSegments = doc.segments.length;
    if (command === 'show') return {...meta, source, totalSegments, duration: core.documentDuration(doc), hasSummary: !!core.latestSummary(doc)};
    if (command === 'summary') {
        const summary = core.latestSummary(doc);
        return {...meta, summary: summary && {
            answer: summary.answer, citations: summary.citations, provider: summary.provider,
            freshness: core.summaryFreshness(summary, doc),
        }};
    }
    if (command === 'notes') {
        const notes = core.libraryCaptures([doc], '', 'note').map(({type, id, time, note}) => ({type, id, time, note}));
        return {...meta, notes};
    }
    if (!totalSegments) throw new Error('此篇没有文字稿。');
    if (command === 'export') {
        if (options.format !== 'markdown') throw new Error('请指定 --format markdown。');
        return {...meta, markdown: markdown(doc)};
    }
    if (command !== 'transcript') throw new Error('未知的读取命令。');
    const segments = transcript(doc.segments, options);
    return {...meta, totalSegments, full: segments.length === totalSegments, segments};
}

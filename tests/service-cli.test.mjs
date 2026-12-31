import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {startService} from '../server/main.mjs';
import {directEpisodeFixture, directEpisodeURL, directRSSURL} from './fixtures/direct-episode-import.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../cli/coconut.mjs', import.meta.url));

async function fixture(t, overrides = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), 'coconut-cli-'));
    const audio = directEpisodeFixture();
    const checks = {local: true, runs: 0, models: 0};
    const forbidden = () => { checks.models++; throw Error('AI calls are forbidden'); };
    const transcriber = {
        profile: {backend: 'authored'},
        async status() {
            checks.probing?.resolve();
            await checks.probe;
            return {available: true, local_only: checks.local, model_download: false};
        },
        async run({inputPath, workDirectory}) {
            checks.runs++;
            assert.deepEqual(await readFile(inputPath), audio.wav);
            await checks.gate;
            await writeFile(path.join(workDirectory, 'result.json'), JSON.stringify({
                schema_version: 1, title: 'Local fixture',
                segments: [{id: 'a', start: 0, end: 1, text: 'Private authored transcript'}],
            }));
        },
    };
    const {server} = await startService({
        env: {COCONUT_PORT: '0', COCONUT_DATA_DIRECTORY: directory, COCONUT_TRANSCRIPT_REVIEW_PROVIDER: 'codex'},
        podcastSources: {...audio.sources, ...overrides}, transcriber,
        providers: {status: forbidden, ask: forbidden, structured: forbidden},
        transcriptReviewer: {prepareContext: forbidden, run: forbidden},
        cleanReadingJobs: {createAutomatic() {}, shutdown() {}},
    });
    t.after(async () => {
        checks.release?.();
        await server.shutdown();
        await rm(directory, {recursive: true, force: true});
        assert.equal(checks.models, 0);
    });
    const command = async (...args) => {
        const {stdout, stderr} = await run(process.execPath, [cli, ...args, '--json', '--port', String(server.address().port)],
            {timeout: 15000, env: {PATH: process.env.PATH}});
        assert.equal(stderr, '');
        return JSON.parse(stdout);
    };
    return {command, audio, directory, checks, origin: `http://127.0.0.1:${server.address().port}`};
}

test('CLI import keeps original bytes local until explicit transcription and timeout does not cancel the saved task', async t => {
    const {command, audio, directory, checks} = await fixture(t);
    const file = path.join(directory, 'authored.wav');
    await writeFile(file, '#EXTM3U\nhttps://untrusted.example/playlist');
    await assert.rejects(command('import', file), error => !error.stderr.includes(directory));
    assert.deepEqual(await command('list'), []);
    await writeFile(file, audio.wav);
    const {key, status} = await command('import', file);
    assert.equal(status, 'needs_transcription');
    assert.deepEqual(await command('status', key), {key, status});
    assert.deepEqual(await command('import', file), {key, status});
    checks.local = false;
    await assert.rejects(command('transcribe', key));
    assert.equal(checks.runs, 0);
    checks.local = true;
    checks.gate = new Promise(resolve => { checks.release = resolve; });
    const task = await command('transcribe', key);
    assert.equal(task.key, key);
    assert.ok(task.jobId);
    await assert.rejects(command('wait', key, '--timeout', '1'), error => JSON.parse(error.stderr).code === 'wait_timeout');
    assert.equal((await command('status', key)).jobId, task.jobId);
    checks.release();
    assert.deepEqual(await command('wait', key), {key, status: 'ready'});
    assert.deepEqual(await command('transcribe', key), {key, status: 'ready'});
    assert.equal(checks.runs, 1);
    assert.deepEqual(audio.calls, []);
});

test('CLI add reuses one confirmed episode and never chooses an RSS entry or invokes AI review', {timeout: 20000}, async t => {
    const {command, audio, checks} = await fixture(t);
    await assert.rejects(command('add', directRSSURL));
    assert.deepEqual(await command('list'), []);
    checks.probing = Promise.withResolvers();
    checks.probe = new Promise(resolve => { checks.release = resolve; });
    const {key} = await command('add', directEpisodeURL);
    await checks.probing.promise;
    assert.equal((await command('status', key)).status, 'queued');
    checks.release();
    assert.deepEqual(await command('wait', key), {key, status: 'ready'});
    assert.deepEqual(await command('add', directEpisodeURL), {key, status: 'ready'});
    assert.equal((await command('list')).length, 1);
    assert.equal((await command('transcript', key)).segments[0].text, 'Private authored transcript');
    assert.equal(audio.counts.media, 1);
    assert.equal(checks.runs, 1);
});

test('CLI transcript and search isolate the requested source from notes and generated text across writeback', async t => {
    const {command, audio, directory, origin} = await fixture(t);
    const file = path.join(directory, 'interview.wav'), result = path.join(directory, 'answer.json');
    await writeFile(file, audio.wav);
    const {key} = await command('import', file);
    await command('transcribe', key);
    await command('wait', key);
    const {token, segments} = await command('transcript', key);
    const cue = segments[0].id;
    await writeFile(result, JSON.stringify({key, token, answer: `Generated [${cue}]`, citations: [cue]}));
    const saved = await command('summary', 'save', key, '--file', result);
    await assert.rejects(command('summary', 'save', key, '--file', result), error =>
        error.stdout === '' && JSON.parse(error.stderr).status === 409);
    await command('notes', 'add', key, '--cue', cue, '--text', 'Confidential', '--version', `${token.epoch}:${saved.token.revision}`);
    assert.equal((await command('notes', 'list', key)).notes[0].note, 'Confidential');
    assert.equal((await command('summary', 'get', key)).summary.freshness, 'current');
    await assert.rejects(command('transcript', key, '--library', 'different'), error => error.stdout === '');
    const read = await command('transcript', key, '--library', token.epoch, '--from', '0.5', '--to', '1s');
    assert.deepEqual(read.segments, segments);
    assert.doesNotMatch(JSON.stringify(read), /Confidential|Generated/);
    assert.deepEqual(await command('search', 'Confidential', '--in', key), []);
    assert.deepEqual(await command('search', 'Generated'), []);
    assert.deepEqual((await command('transcript', key, '--from', '1s')).segments, []);
    const removed = await fetch(`${origin}/api/v1/library/commit`, {
        method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'},
        body: JSON.stringify({protocolVersion: 1, action: 'delete', key, expected: read.token, epoch: token.epoch, receiptKey: 'remove'}),
    });
    assert.equal(removed.status, 200);
    const next = await command('import', file);
    assert.notEqual(next.key, key);
    assert.equal(next.status, 'needs_transcription');
    assert.deepEqual((await command('list')).map(item => item.key), [next.key]);
});

test('CLI wait exposes published author captions while parallel media download is still pending', async t => {
    const {command, audio, checks} = await fixture(t, {
        async importEpisode(_selection, {authorOnly}) {
            assert.equal(authorOnly, true);
            return {status: 'ready', document: {
                title: 'Author subtitles', provenance: {kind: 'publisher_transcript'},
                segments: [{id: 'first', start: 0, end: 1, text: 'Publisher caption'}],
            }};
        },
    });
    audio.state.holdMedia = new Promise(resolve => { checks.release = resolve; });
    const {key} = await command('add', directEpisodeURL);
    assert.deepEqual(await command('wait', key), {key, status: 'ready'});
    assert.equal((await command('transcript', key)).segments[0].text, 'Publisher caption');
    assert.equal(checks.runs, 0);
});

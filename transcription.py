"""Offline, one-job transcription worker. No HTTP, database, or model downloads."""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.util
import json
import math
import os
import re
import signal
import sys
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path

from audio_pipeline import AudioChunk

os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                  HF_HUB_DISABLE_IMPLICIT_TOKEN='1')

LANGUAGES = {'chinese': 'zh', 'english': 'en', 'cantonese': 'yue', 'japanese': 'ja',
             'korean': 'ko', 'french': 'fr', 'german': 'de', 'spanish': 'es',
             'italian': 'it', 'portuguese': 'pt', 'russian': 'ru'}


def emit(**value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


def model_files(directory):
    root = Path(directory)
    if not root.is_absolute() or not root.is_dir():
        raise ValueError('Missing local MLX model directory')
    config = json.loads((root / 'config.json').read_text())
    if not isinstance(config, dict) or not (root / 'tokenizer_config.json').is_file():
        raise ValueError('Incomplete local MLX model')
    if not any((root / name).is_file() for name in ('tokenizer.json', 'tokenizer.model', 'vocab.json')):
        raise ValueError('Missing local tokenizer')
    weights = sorted(root.glob('*.safetensors'))
    if not weights or any(file.stat().st_size == 0 for file in weights):
        raise ValueError('Missing local MLX weights')
    index = root / 'model.safetensors.index.json'
    if index.exists():
        shards = set(json.loads(index.read_text())['weight_map'].values())
        if not shards or not shards.issubset({file.name for file in weights}):
            raise ValueError('Missing local MLX weight shard')
    return sorted(set(weights + list(root.glob('*.json')) + list(root.glob('*.model'))))


def probe(profile):
    backend = profile.get('backend')
    try:
        acoustic_speakers = backend != 'moss-mlx' and bool(profile.get('segmentation') or profile.get('embedding'))
        speakers = backend == 'moss-mlx' or acoustic_speakers
        if acoustic_speakers:
            if not profile.get('segmentation') or not profile.get('embedding'):
                raise ValueError('Both speaker models are required')
            if importlib.util.find_spec('sherpa_onnx') is None:
                return dict(available=False, code='missing_dependencies', message='本地说话人分组环境未准备；不会自动安装或下载模型。')
            for name in ('segmentation', 'embedding'):
                file = Path(profile[name])
                if not file.is_absolute() or not file.is_file() or file.stat().st_size == 0:
                    raise ValueError('Missing local speaker model')
        if backend in ('qwen-mlx', 'moss-mlx'):
            for package in ('mlx', 'mlx_audio', 'av'):
                if importlib.util.find_spec(package) is None:
                    name = 'MOSS' if backend == 'moss-mlx' else 'Qwen'
                    return dict(available=False, code='missing_dependencies', message=f'本地 {name} / MLX 环境未准备；不会自动安装或下载模型。')
            model_files(profile.get('asr_model', ''))
            if backend == 'qwen-mlx':
                model_files(profile.get('align_model', ''))
                from audio_vad import silero_model
                if importlib.util.find_spec('onnxruntime') is None:
                    return dict(available=False, code='missing_dependencies',
                                message='本地 Silero VAD 需要 ONNX Runtime；请安装转录依赖。')
                silero_model(profile.get('vad_model'))
            elif json.loads((Path(profile['asr_model']) / 'config.json').read_text()).get('model_type') != 'moss_transcribe_diarize':
                raise ValueError('Expected a local MOSS transcription model')
        elif backend == 'faster-whisper':
            from local_asr import executor_status
            status = executor_status()
            return {**{key: status[key] for key in ('available', 'code', 'message') if key in status}, 'speakers': speakers}
        else:
            raise ValueError('Unsupported transcription backend')
    except (ValueError, OSError, KeyError, ImportError, json.JSONDecodeError):
        return dict(available=False, code='missing_model', message='本地模型文件尚未准备完整；不会自动下载，阅读仍可使用。')
    return dict(available=True, code='ready', speakers=speakers, message='本地模型文件与运行环境已准备；尚不代表转录质量已验证。')


def sentence_segments(segments):
    """Split complete word alignments at sentences/pauses without changing text.

    Qwen audio extents can span minutes and several voices. Keep recognition
    checkpoints intact; derive readable cues before assigning acoustic speakers.
    Untimed or incompletely aligned text keeps its original coarse extent.
    """
    from audio_pipeline import trim_word_edges
    from transcript_boundaries import _lexeme_crosses

    terminal = re.compile(r'[。！？.!?][\s"”’」』）)]*$')
    clause = re.compile(r'[，,；;：:][\s"”’」』）)]*$')
    result = []
    for index, segment in enumerate(segments):
        words = segment.get('words') or []
        if not words or ''.join(word['word'] for word in words).strip() != segment['text'].strip():
            result.append(segment)
            continue
        groups = []
        first = 0
        while first < len(words):
            length = 0
            last_break = None
            for i in range(first, len(words)):
                word = words[i]
                length += len(word['word'])
                cut = i + 1
                if terminal.search(word['word']):
                    break
                following = words[cut] if cut < len(words) else None
                gap = following['start'] - word['end'] if following else 0.
                comma = clause.search(word['word'])
                long = word['end'] - words[first]['start'] >= 45
                safe = (following is not None and (gap >= .15 or comma or long) and
                        not _lexeme_crosses(word['word'], following['word']))
                if safe and (gap >= .15 or comma):
                    last_break = cut
                    if gap > .8 or (length >= 160 and comma):
                        break
                if long and last_break is not None:
                    cut = last_break
                    break
                if following is None or (long and safe):
                    break

            group = words[first:cut]
            start = max(segment['start'], min(w['start'] for w in group))
            while groups and groups[-1][0] > start:
                _, prior = groups.pop()
                group = prior + group
            groups.append((start, group))
            first = cut

        if index + 1 < len(segments):
            next_start = segments[index+1]['start']
            while len(groups) > 1 and groups[-1][0] > next_start:
                _, trailing = groups.pop()
                groups[-1][1].extend(trailing)
            if groups[-1][0] > next_start:
                groups[-1] = (segment['start'], groups[-1][1])

        for start, group in groups:
            aligned = trim_word_edges(group)
            if not aligned:
                continue
            result.append({**segment, 'text': ''.join(w['word'] for w in aligned),
                           'start': start, 'end': max(start, max(w['end'] for w in aligned)), 'words': aligned})
    return result


def correct_verified_names(document, corrections):
    """Apply episode-scoped, explicitly reviewed aliases; preserve ASR history.

    This is not phonetic guessing or an unrestricted transcript rewrite. Equal
    length aliases can be projected onto aligned words without moving clocks.
    """
    import copy
    corrections = {} if corrections is None else corrections
    if (not isinstance(corrections, dict) or len(corrections) > 64 or any(
            not isinstance(source, str) or not isinstance(target, str) or
            not source.strip() or not target.strip() or not 2 <= len(source) <= 80 or
            len(source) != len(target) or source == target
            for source, target in corrections.items())):
        raise ValueError('Invalid verified name corrections')
    result = copy.deepcopy(document)
    if not corrections:
        return result
    pattern = re.compile('|'.join(re.escape(name) for name in sorted(corrections, key=lambda n: (-len(n), n))))
    for cue in result['segments']:
        original = cue['text']
        corrected = pattern.sub(lambda match: corrections[match.group()], original)
        if corrected == original:
            continue
        words = cue.get('words')
        if words and ''.join(word['word'] for word in words) != original:
            raise ValueError('Cannot project name correction onto incomplete word alignment')
        cue.setdefault('original_text', original)
        cue['text'] = corrected
        offset = 0
        for word in words or []:
            length = len(word['word'])
            word['word'] = corrected[offset:offset + length]
            offset += length
    return result


def fingerprint(directory):
    digest = hashlib.sha256()
    for file in model_files(directory):
        digest.update(file.name.encode())
        with file.open('rb') as source:
            for block in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(block)
    return digest.hexdigest()


def checkpoint(path, operation):
    from transcript import save_document
    if path.exists():
        return json.loads(path.read_text())
    result = operation()
    save_document(result, path)
    return result


QWEN_ADAPTER = 'qwen-acoustic-retry-v5'


def _covers_audio(segments, duration):
    previous_end = 0.
    for segment in segments or []:
        start, end = segment['start'], segment['end']
        if not 0 <= start < end <= duration + .001 or abs(start - previous_end) > .001:
            return False
        previous_end = end
    return bool(segments) and abs(previous_end - duration) <= .001


def _decode_failed(result, budget, duration):
    # MLX returns audio-window extents here, before it has word or sentence times.
    if getattr(result, 'generation_tokens', 0) >= budget or (result.segments and not _covers_audio(result.segments, duration)):
        return True
    letters = ''.join(c for c in result.text if c.isalnum())
    return any(len(match.group()) >= 40 for match in re.finditer(r'(.{1,20}?)\1{19,}', letters))


def _missing_audio_ranges(waveform, result):
    import numpy as np
    from audio_pipeline import SAMPLE_RATE
    duration = len(waveform) / SAMPLE_RATE
    segments = result.segments or []
    if not segments and result.text.strip():
        return []
    gaps, edge = [], 0.
    for item in segments:
        if not item['text'].strip():
            continue
        start, end = max(0., item['start']), min(duration, item['end'])
        if start > edge:
            gaps.append((edge, min(start, duration)))
        edge = max(edge, end)
    if edge < duration:
        gaps.append((edge, duration))
    audible = []
    for start, end in gaps:
        if end - start < .5:
            continue
        first = round(start * SAMPLE_RATE)
        samples = waveform[first:round(end * SAMPLE_RATE)]
        for offset in range(0, len(samples), SAMPLE_RATE):
            block = samples[offset:offset + SAMPLE_RATE]
            if len(block) >= SAMPLE_RATE // 2 and np.mean(block * block) >= .005 ** 2:
                a = first + offset
                audible.append((a / SAMPLE_RATE, (a + len(block)) / SAMPLE_RATE))
    return audible


def _fill_blank_extents(original, retry, duration):
    """A valid first pass owns its nonempty text extents before word alignment."""
    from types import SimpleNamespace
    kept = [s for s in original.segments or () if s['text'].strip()]
    if not kept:
        return retry
    segments = list(kept)
    for s in retry.segments or ():
        if (s['text'].strip() and 0 <= s['start'] < s['end'] <= duration + .001 and
                not any(s['start'] < old['end'] and old['start'] < s['end'] for old in kept)):
            segments.append(s)
    segments.sort(key=lambda s: s['start'])
    return SimpleNamespace(text=''.join(s['text'] for s in segments), segments=segments)


_BOILERPLATE_TERMS = frozenset({
    'http', 'https', 'www', 'com', 'org', 'net', 'cn', 'io', 'tv', 'fm',
    'am', 'pm', 'ep', 'no', 'vol', 'vs', 'ok', 'mp3', 'mp4', 'm4a', 'wav',
    'srt', 'vtt', 'rss', 'url', 'id', 'the', 'and', 'for', 'with', 'from',
    'this', 'that', 'what', 'when', 'how', 'why', 'who', 'about',
})


def _literal_terms(*texts, limit=24):
    """Extract literal Latin/alphanumeric proper nouns from publisher metadata."""
    found = []
    seen = set()
    for text in texts:
        if not text:
            continue
        stripped = re.sub(r'https?://\S+|www\.\S+|\S+@\S+', ' ', text)
        for match in re.finditer(
                r'(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9._+-]{1,39}(?: [A-Z][A-Za-z0-9._+-]{1,24})?(?![A-Za-z0-9_])',
                stripped):
            term = match.group().rstrip('.-')
            if len(term) < 2 or not re.search(r'[A-Z0-9]', term):
                continue
            folded = term.casefold()
            if folded in _BOILERPLATE_TERMS or folded in seen:
                continue
            seen.add(folded)
            found.append(term)
            if len(found) >= limit:
                return found
    return found


class QwenBackend:
    local_only = True

    def __init__(self, profile, work, *, title='', context=None, hotwords=None):
        from importlib.metadata import version
        if not isinstance(title, str) or len(title) > 1000:
            raise ValueError('Invalid transcription title context')
        if hotwords is None:
            hotwords = []
        if (not isinstance(hotwords, list) or len(hotwords) > 64 or
                any(not isinstance(word, str) or not word.strip() or len(word) > 80 for word in hotwords)):
            raise ValueError('Invalid transcription vocabulary')
        def clean(value, limit):
            return re.sub(r'<\|[^>]*\|>', '', value).strip()[:limit]

        if context is not None and not isinstance(context, dict):
            raise ValueError('Invalid publisher context')
        source = context or {}
        for key, limit in [('show', 200), ('description', 6000)]:
            value = source.get(key, '')
            if not isinstance(value, str) or len(value) > limit:
                raise ValueError('Invalid publisher context field')
        participants = source.get('participants', [])
        if not isinstance(participants, list) or len(participants) > 64:
            raise ValueError('Invalid publisher participants')
        names, labels = [], []
        for person in participants:
            if not isinstance(person, dict) or not isinstance(person.get('name'), str) or not 1 <= len(person['name']) <= 80:
                raise ValueError('Invalid publisher participant')
            name = clean(person['name'], 80)
            if name and name not in names:
                names.append(name)
                role = person.get('role')
                labels.append(name + ('（' + role + '）' if role in ('主持人', '嘉宾') else ''))
        description = re.split(r'(?im)^\s*(?:时间轴|时间线|章节|联系方式|chapters|timestamps|contact)\s*[:：]?',
                               source.get('description', ''), maxsplit=1)[0]
        clean_title = clean(title, 240)
        clean_show = clean(source.get('show', ''), 200)
        clean_description = clean(description, 800)
        explicit_terms = [term for term in dict.fromkeys(clean(word, 80) for word in hotwords) if term and term not in names]
        seen_terms = {item.casefold() for item in names + explicit_terms}
        extracted = [term for term in _literal_terms(clean_title, clean_show, clean_description)
                     if term.casefold() not in seen_terms]
        terms = (explicit_terms + extracted)[:64]
        name_line = '参与者：' + '、'.join(labels) if labels else ''
        term_line = '名称与拼写：' + '、'.join(terms) if terms else ''
        lines = [('标题', clean_title), ('节目', clean_show), ('简介', clean_description)]
        self.vocabulary_prompt = '\n'.join(line for line in (name_line, term_line) if line)
        fields = [label + '：' + value for label, value in lines if value]
        if self.vocabulary_prompt:
            fields.append(self.vocabulary_prompt)
        prompt = '\n'.join(fields)
        self.hints = {'system_prompt':prompt} if prompt else {}
        self.profile, self.work = profile, work
        self.asr = self.aligner = None
        self.cache_key = dict(backend='qwen-mlx', runtime=version('mlx-audio'),
                              asr=fingerprint(profile['asr_model']),
                              aligner=fingerprint(profile['align_model']), adapter=QWEN_ADAPTER)
        if self.hints:
            self.cache_key['context'] = self.hints

    def release(self, stage):
        import gc
        setattr(self, stage, None)
        gc.collect()
        mlx = sys.modules.get('mlx.core')
        if mlx is not None:
            mlx.clear_cache()

    def _generate(self, waveform, budget, options):
        from mlx_audio.stt import load
        with contextlib.redirect_stdout(sys.stderr):
            if self.asr is None:
                self.asr = load(self.profile['asr_model'])
            return self.asr.generate(waveform, max_tokens=budget, verbose=False, **options)

    def retry_silence_windows(self, waveform, speech, key, directory, check):
        """Decode bounded subwindows and project their extents onto the parent clock."""
        from audio_pipeline import SAMPLE_RATE, _silence_chunk_plan
        from transcript import save_document
        from types import SimpleNamespace
        duration = len(waveform) / SAMPLE_RATE
        size = min(45., max(1., duration / 2))
        minimum = 30 * SAMPLE_RATE if duration >= 60 else 0
        windows, _, _ = _silence_chunk_plan(len(waveform), speech, size, 0, None, minimum_core_frames=minimum)
        options = {'system_prompt': self.vocabulary_prompt} if self.vocabulary_prompt else {}
        segments = []
        for window in windows:
            check()
            path = directory / f'retry-{key}-{window.start_frame}-{window.end_frame}.json'
            if path.exists():
                local = json.loads(path.read_text())
            else:
                result = self._generate(waveform[window.start_frame:window.end_frame], 4096, options)
                if _decode_failed(result, 4096, window.duration):
                    return None
                local = result.segments or [dict(start=0., end=window.duration, text=result.text)]
                save_document(local, path)
            segments.extend({**item, 'start': item['start'] + window.start,
                             'end': item['end'] + window.start} for item in local)
        raw = dict(text=''.join(item['text'] for item in segments), segments=segments)
        if not raw['text'].strip() or _decode_failed(SimpleNamespace(**raw), 4096 * len(windows), duration):
            return None
        return raw

    def recognize_text(self, audio, duration, request_id, directory, *, speech=None, check=lambda: None):
        from audio_pipeline import SAMPLE_RATE, aligner_audio
        from types import SimpleNamespace
        raw_path = directory / ('recognition-' + request_id + '.json')

        def recognize():
            waveform = (aligner_audio(Path(audio), 0, round(duration * SAMPLE_RATE))
                        if isinstance(audio, (str, Path)) else audio)
            budget = min(16384, max(256, math.ceil(duration * 12) + 64))
            result = self._generate(waveform, budget, self.hints)
            failed = _decode_failed(result, budget, duration)
            missing = _missing_audio_ranges(waveform, result)
            missing_seconds = sum(b-a for a,b in missing)
            stats = dict(first_pass_missing_ranges=missing, first_pass_invalid_decode=failed,
                         retry_attempted=False, retry_recovered=False, retry_elapsed_seconds=0.)
            raw = dict(text=result.text, segments=result.segments, asr_observation=stats)
            if speech is not None and not failed and missing_seconds >= 8.:
                # Raw ASR extents can span an entire window. Only alignment can
                # distinguish a recovered word from a hallucination in silence.
                stats['retry_deferred_to_alignment'] = True
                raw['alignment_warning'] = 'Audible audio has no first-pass text'
                return raw
            if failed or missing_seconds >= 8.:
                if duration < 4:
                    raise RuntimeError('ASR decoding failed; text may be incomplete')
                started = time.monotonic()
                if speech is None:
                    # Direct path-based callers do not supply a recording-level VAD.
                    retry_budget = min(16384, max(4096, budget * 2))
                    options = {'system_prompt': self.vocabulary_prompt} if self.vocabulary_prompt else {}
                    retry = self._generate(waveform, retry_budget, dict(options, chunk_duration=min(30, duration/2)))
                    valid = not _decode_failed(retry, retry_budget, duration) and _covers_audio(retry.segments, duration)
                else:
                    candidate = self.retry_silence_windows(waveform, speech, request_id, directory, check)
                    valid = candidate is not None
                    if valid:
                        retry = SimpleNamespace(**candidate)
                stats.update(retry_attempted=True, retry_elapsed_seconds=round(time.monotonic()-started, 3))
                if failed and (not valid or not retry.text.strip()):
                    raise RuntimeError('ASR shorter-window retry returned incomplete or repetitive output; partial text discarded')
                if valid and not failed:
                    retry = _fill_blank_extents(result, retry, duration)
                if valid and (failed or sum(b-a for a,b in _missing_audio_ranges(waveform, retry)) < missing_seconds):
                    raw.update(text=retry.text, segments=retry.segments, recovery='shorter_audio_windows')
                    stats['retry_recovered'] = True
                elif missing_seconds >= 8.:
                    raw['alignment_warning'] = 'Audible audio remained untranscribed after retry'
            return raw

        return checkpoint(raw_path, recognize)

    def align_recognition(self, path, raw, duration, request_id, directory, *, origin=0., check=lambda: None):
        from mlx_audio.stt import load
        from audio_pipeline import InvalidWindowClocks, validate_result
        from existing_alignment import aligner_language
        raw = dict(raw)
        if not raw.get('segments') and raw.get('text', '').strip():
            raw['segments'] = [dict(text=raw['text'], start=0, end=duration)]
        segments, languages = [], []
        for index, item in enumerate(raw.get('segments') or ()):
            check()
            if not item['text'].strip():
                continue
            start, end = float(item['start']), float(item['end'])
            if not 0 <= start < end <= duration + .05 or start >= duration:
                raise ValueError('Invalid Qwen audio extent')
            read_start = max(0., min(start, duration))
            read_end = min(end, duration)
            language = str(item.get('language') or '').lower()
            code = LANGUAGES.get(language, language)
            if code:
                languages.append(code)
            segment = dict(start=start, end=end, text=item['text'], alignment_status='unavailable', timing_basis='audio_chunk')
            # MLX's ASR segment extents are audio chunks, not word timestamps.
            # Align each emitted audio/text pair and cache it independently.
            aligned_path = directory / ('alignment-' + request_id + '-' + str(index) + '.json')
            def align():
                from audio_pipeline import SAMPLE_RATE, aligner_audio
                begin = round((origin + read_start) * SAMPLE_RATE)
                finish = round((origin + read_end) * SAMPLE_RATE)
                if finish <= begin:
                    raise ValueError('Invalid Qwen audio extent')
                if self.aligner is None:
                    with contextlib.redirect_stdout(sys.stderr):
                        self.aligner = load(self.profile['align_model'])
                waveform = aligner_audio(Path(path), begin, finish)
                with contextlib.redirect_stdout(sys.stderr):
                    result = self.aligner.generate(audio=waveform, text=item['text'],
                                                   language=aligner_language(language, item['text']))
                values = getattr(result, 'items', result)
                return [dict(word=value.text, start=float(value.start_time) + read_start,
                             end=float(value.end_time) + read_start) for value in values]
            # Failure retains the ASR checkpoint; explicit retry invokes only
            # the missing alignment, not the expensive recognition again.
            segment['words'] = checkpoint(aligned_path, align)
            segments.append(segment)
        value = {'segments': segments, 'language': languages[0] if len(set(languages)) == 1 else None}
        if raw.get('alignment_warning') and not raw.get('asr_observation', {}).get('retry_deferred_to_alignment'):
            value['alignment_warning'] = raw['alignment_warning']
        try:
            return validate_result(value, duration)
        except ValueError as error:
            raise InvalidWindowClocks(str(error), value, duration) from error


    def recognize(self, path, *, request_id):
        from audio_pipeline import _wav_frames, SAMPLE_RATE
        duration = _wav_frames(path) / SAMPLE_RATE
        raw = self.recognize_text(path, duration, request_id, self.work)
        return self.align_recognition(path, raw, duration, request_id, self.work)


def _check_cancel(event):
    if event is not None and event.is_set():
        raise InterruptedError('Transcription cancelled')


def _relative_speech(speech, chunk):
    from bisect import bisect_right
    first = bisect_right(speech, chunk.start_frame, key=lambda span: span[1])
    last = bisect_right(speech, chunk.end_frame - 1, key=lambda span: span[0])
    return [(max(a, chunk.start_frame) - chunk.start_frame, min(b, chunk.end_frame) - chunk.start_frame)
            for a, b in speech[first:last]]


def _uncovered_speech(chunk, speech, aligned):
    """Subtract the union of aligned lexical word clocks from core VAD frames."""
    from audio_pipeline import SAMPLE_RATE
    clocks = sorted((round(w['start'] * SAMPLE_RATE), round(w['end'] * SAMPLE_RATE))
                    for segment in aligned['segments'] for w in segment.get('words', ())
                    if w['end'] > w['start'] and any(c.isalnum() for c in w['word']))
    core_start = chunk.core_start_frame - chunk.start_frame
    core_end = chunk.core_end_frame - chunk.start_frame
    return _subtract_ranges(((max(core_start, a), min(core_end, b)) for a, b in speech), clocks)


def _subtract_ranges(regions, covered):
    """Subtract sorted intervals; allow overlapping observations in covered."""
    gaps = []
    i = 0
    for cursor, end in regions:
        while i < len(covered) and covered[i][0] < end and cursor < end:
            start, stop = covered[i]
            if start > cursor:
                gaps.append((cursor, start))
            cursor = max(cursor, stop)
            if stop <= end:
                i += 1
        if cursor < end:
            gaps.append((cursor, end))
    return gaps


def _significant_gaps(gaps, cumulative_seconds=12, minimum_gap_seconds=1.5):
    """Ignore sub-1.5 s breath/alignment micro-gaps when accumulating retry triggers."""
    from audio_pipeline import SAMPLE_RATE
    minimum = round(minimum_gap_seconds * SAMPLE_RATE)
    substantial = [b - a for a, b in gaps if b - a >= minimum]
    return (any(span >= 8 * SAMPLE_RATE for span in substantial) or
            sum(substantial) >= cumulative_seconds * SAMPLE_RATE)


def _audible_gaps(gaps, samples):
    from audio_pipeline import SAMPLE_RATE
    audible = []
    for a, b in gaps:
        for start in range(a, b, SAMPLE_RATE):
            end = min(b, start + SAMPLE_RATE)
            block = samples[start:end]
            if (block * block).mean() >= .005 ** 2:
                if audible and start == audible[-1][1]:
                    audible[-1] = (audible[-1][0], end)
                else:
                    audible.append((start, end))
    return audible


@dataclass
class _QwenWindow:
    chunk: AudioChunk
    key: str
    speech: list
    aligned: dict | None = None
    gaps: list | None = None
    warning: str | None = None
    cumulative_gap_seconds: int = 12


def _word_key(word):
    return ''.join(c for c in word['word'].casefold() if c.isalnum())


def _supported_word(word, left, right, audible):
    """Confirm the retry clock fits a text gap and mainly covers audible core speech."""
    from bisect import bisect_right
    from audio_pipeline import SAMPLE_RATE, WORD_CLOCK_TOLERANCE

    # Test original ownership before trimming boundary jitter. Trimming
    # cannot transfer a word from context into this core.
    if not left <= (word['start'] + word['end']) / 2 < right:
        return None
    start, end = max(left, word['start']), min(right, word['end'])
    if (end <= start or start - word['start'] > WORD_CLOCK_TOLERANCE or
            word['end'] - end > WORD_CLOCK_TOLERANCE):
        return None
    a, b = round(start * SAMPLE_RATE), round(end * SAMPLE_RATE)
    i = bisect_right(audible, a, key=lambda gap: gap[1])
    covered = 0
    while i < len(audible) and audible[i][0] < b:
        x, y = audible[i]
        covered += min(b, y) - max(a, x)
        i += 1
    if b <= a or 2 * covered < b-a:
        return None
    return dict(word, start=start, end=end)


def _merge_retry_segment(segment, retry_words, audible, start, end):
    from difflib import SequenceMatcher
    from audio_pipeline import _rebase_word_spans

    words = segment.get('words') or []
    if not words or not retry_words:
        return segment
    original_keys = [_word_key(w) for w in words]
    retry_keys = [_word_key(w) for w in retry_words]
    edits = SequenceMatcher(None, original_keys, retry_keys, autojunk=False).get_opcodes()
    anchors, repairs, inserts = set(), {}, {}
    for op, a, b, x, y in edits:
        if op != 'equal':
            continue
        for i, j in zip(range(a, b), range(x, y)):
            old, new = words[i], retry_words[j]
            # Match both clock edges, as in sentence-level clock repair.
            # A stretched retry word is not evidence for a missing phrase.
            if new['end'] <= new['start'] or max(abs(old[k]-new[k]) for k in ('start', 'end')) > .24 + 1e-9:
                continue
            if old['end'] > old['start']:
                anchors.add((i, j))
                continue
            if start <= old['start'] < end:
                prior = repairs.get(i-1, words[i-1]) if i else None
                left = max(start, prior['end']) if prior else start
                right = min(end, words[i+1]['start']) if i+1 < len(words) else end
                observed = _supported_word(new, left, right, audible)
                if observed:
                    repairs[i] = dict(old, start=observed['start'], end=observed['end'])

    for op, i, _, x, y in edits:
        if op != 'insert':
            continue
        # Interior gaps have an anchor on each side. At a window edge,
        # require two consecutive anchors on the side with existing text.
        before = (i-1, x-1) in anchors
        after = (i, y) in anchors
        if not ((before and after) or (i == 0 and after and (i+1, y+1) in anchors) or
                (i == len(words) and before and (i-2, x-2) in anchors)):
            continue
        span = retry_keys[x:y]
        if span == original_keys[max(0, i-len(span)):i] or span == original_keys[i:i+len(span)]:
            continue
        left = max(start, repairs.get(i-1, words[i-1])['end']) if i else start
        right = min(end, repairs.get(i, words[i])['start']) if i < len(words) else end
        extra = []
        for word in retry_words[x:y]:
            observed = _supported_word(word, left, right, audible)
            if observed is None:
                break
            extra.append(observed)
            left = observed['end']
        if len(extra) < y-x:
            continue
        # Word binding attaches separators to the preceding word. Preserve
        # spacing at a splice even if the first pass ended at this anchor.
        if before and not words[i-1]['word'][-1:].isspace():
            separator = re.search(r'\s+$', retry_words[x-1]['word'])
            if separator:
                extra[0]['word'] = separator.group() + extra[0]['word']
        if i and re.search(r'[a-zA-Z0-9]$', words[i-1]['word']) and re.match(r'[a-zA-Z0-9]', extra[0]['word']):
            extra[0]['word'] = ' ' + extra[0]['word']
        if i < len(words) and re.search(r'[a-zA-Z0-9]$', extra[-1]['word']) and re.match(r'[a-zA-Z0-9]', words[i]['word']):
            extra[-1]['word'] += ' '
        inserts[i] = extra

    if not repairs and not inserts:
        return segment
    merged = []
    for i, word in enumerate(words):
        merged.extend(inserts.get(i, ()))
        merged.append(dict(repairs.get(i, word)))
    merged.extend(inserts.get(len(words), ()))
    _rebase_word_spans(merged)
    return dict(segment, text=''.join(w['word'] for w in merged), words=merged)


def _merge_vad_retry(window, retry, audible):
    from audio_pipeline import SAMPLE_RATE

    first, chunk = window.aligned, window.chunk
    core_start = (chunk.core_start_frame - chunk.start_frame) / SAMPLE_RATE
    core_end = (chunk.core_end_frame - chunk.start_frame) / SAMPLE_RATE
    segments = first['segments']
    updated = []
    for i, segment in enumerate(segments):
        start, end = max(core_start, segment['start']), min(core_end, segment['end'])
        if i:
            start = max(start, segments[i-1]['end'])
        if i+1 < len(segments):
            end = min(end, segments[i+1]['start'])
        # An untimed retry extent cannot anchor words on its two sides.
        if any(not s.get('words') and s['start'] < end and s['end'] > start for s in retry['segments']):
            updated.append(segment)
            continue
        words = [w for s in retry['segments'] for w in s.get('words', ())
                 if start <= w['start'] <= w['end'] <= end]
        updated.append(_merge_retry_segment(segment, words, audible, start, end))

    # Outside every nonempty first-pass extent (including an entirely empty
    # decode), each new word needs its own clock and audible core speech.
    blank = _subtract_ranges([(core_start, core_end)], [(s['start'], s['end']) for s in segments])
    for start, end in blank:
        for segment in retry['segments']:
            added = []
            for word in segment.get('words', ()):
                supported = _supported_word(word, start, end, audible)
                if supported:
                    added.append(supported)
                    start = supported['end']
                elif added:
                    updated.append(_recovered_segment(segment, added))
                    added = []
            if added:
                updated.append(_recovered_segment(segment, added))
    return dict(first, language=first.get('language') if segments else retry.get('language'),
                segments=sorted(updated, key=lambda s: s['start']))


def _recovered_segment(source, words):
    from audio_pipeline import trim_word_edges
    words = trim_word_edges(words)
    return dict(source, words=words, text=''.join(w['word'] for w in words),
                start=words[0]['start'], end=words[-1]['end'])


def _retry_vad_gaps(backend, audio, pending, total, recognition, alignment, check):
    """Use the second observation to fill supported gaps in the first-pass text."""
    from audio_pipeline import aligner_audio, validate_window_clocks

    # Batch the two model passes to keep only one MLX model resident at a time.
    backend.release('aligner')
    candidates = []
    try:
        for window in pending:
            check()
            chunk, key = window.chunk, window.key
            emit(phase='recognize', chunk=chunk.index+1, chunks=total)

            def retry():
                waveform = aligner_audio(audio, chunk.start_frame, chunk.end_frame)
                return backend.retry_silence_windows(waveform, window.speech, key, recognition, check)
            candidates.append(checkpoint(recognition / ('vad-retry-' + key + '.json'), retry))
    finally:
        backend.release('asr')

    recovered_frames = 0
    for window, candidate in zip(pending, candidates):
        check()
        window.warning = 'VAD-confirmed speech remained without word alignment after retry'
        if candidate is None:
            continue
        chunk = window.chunk
        emit(phase='align', chunk=chunk.index+1, chunks=total)
        aligned = validate_window_clocks(lambda: backend.align_recognition(
            audio, candidate, chunk.duration, 'vad-' + window.key, alignment,
            origin=chunk.start, check=check), chunk)
        samples = aligner_audio(audio, chunk.start_frame, chunk.end_frame)
        audible = _audible_gaps(window.gaps, samples)
        merged = _merge_vad_retry(window, aligned, audible)
        gaps = _uncovered_speech(chunk, window.speech, merged)
        gained = _subtract_ranges(audible, gaps)
        if gained:
            window.aligned = merged
            recovered_frames += sum(b-a for a, b in gained)
            if not _significant_gaps(_audible_gaps(gaps, samples), window.cumulative_gap_seconds):
                window.warning = merged.get('alignment_warning')
    return recovered_frames


def _qwen_stages(backend, audio, directory, chunks, frames, hard_seams, check, speech):
    from audio_pipeline import (SAMPLE_RATE, _digest, aligner_audio, owned_segments, stitch_segments,
                                normalize_word_clocks, validate_window_clocks)
    from seam_recovery import recover_seam

    identity = _digest(backend.cache_key)
    recognition = directory / 'recognition' / identity
    alignment = directory / 'alignment' / identity
    recognition.mkdir(parents=True, exist_ok=True)
    alignment.mkdir(parents=True, exist_ok=True)
    windows = []
    for chunk in chunks:
        local = _relative_speech(speech, chunk)
        windows.append(_QwenWindow(chunk, _digest([asdict(chunk), local]), local))
    try:
        for index, window in enumerate(windows, 1):
            check()
            chunk, key = window.chunk, window.key
            emit(phase='recognize', chunk=index, chunks=len(chunks))
            if not (recognition / ('recognition-' + key + '.json')).exists():
                waveform = aligner_audio(audio, chunk.start_frame, chunk.end_frame)
                backend.recognize_text(waveform, chunk.duration, key, recognition, speech=window.speech, check=check)
                del waveform
    finally:
        backend.release('asr')

    segments, languages, recovered, evidence = [], [], [], []
    previous = None
    stats = dict(first_pass_chunks=0, first_pass_missing_seconds=0., first_pass_invalid_decode_chunks=0,
                 retry_chunks=0, retry_recovered_chunks=0,retry_elapsed_seconds=0.)
    stats.update(vad_gap_retry_chunks=0, vad_gap_recovered_seconds=0.)
    pending = []
    for window in windows:
        check()
        chunk, key = window.chunk, window.key
        emit(phase='align', chunk=chunk.index+1, chunks=len(chunks))
        raw = json.loads((recognition / ('recognition-' + key + '.json')).read_text())
        observation = raw.get('asr_observation')
        if observation:
            a, b = chunk.core_start_frame/SAMPLE_RATE-chunk.start, chunk.core_end_frame/SAMPLE_RATE-chunk.start
            stats['first_pass_chunks'] += 1
            stats['first_pass_missing_seconds'] += sum(max(0.,min(b,y)-max(a,x)) for x,y in observation['first_pass_missing_ranges'])
            stats['first_pass_invalid_decode_chunks'] += observation['first_pass_invalid_decode']
            stats['retry_chunks'] += observation['retry_attempted']
            stats['retry_recovered_chunks'] += observation['retry_recovered']
            stats['retry_elapsed_seconds'] += observation['retry_elapsed_seconds']
        aligned = validate_window_clocks(
            lambda: backend.align_recognition(audio, raw, chunk.duration, key, alignment,
                                              origin=chunk.start, check=check), chunk)
        window.aligned = aligned
        window.warning = raw.get('alignment_warning') or aligned.get('alignment_warning')
        gaps = _uncovered_speech(chunk, window.speech, aligned)
        if observation and observation.get('retry_deferred_to_alignment'):
            window.cumulative_gap_seconds = 8
        if _significant_gaps(gaps, window.cumulative_gap_seconds):
            samples = aligner_audio(audio, chunk.start_frame, chunk.end_frame)
            if _significant_gaps(_audible_gaps(gaps, samples), window.cumulative_gap_seconds):
                window.gaps = gaps
                pending.append(window)
            del samples

    if pending:
        stats['vad_gap_retry_chunks'] = len(pending)
        gain = _retry_vad_gaps(backend, audio, pending, len(windows), recognition, alignment, check)
        stats['vad_gap_recovered_seconds'] = round(gain / SAMPLE_RATE, 3)

    for window in windows:
        check()
        chunk, aligned = window.chunk, window.aligned
        segments.extend(owned_segments(aligned, chunk, frames))
        if previous and chunk.index in hard_seams:
            words, observations = recover_seam(previous[0], previous[1], aligned, chunk)
            recovered.extend(words)
            evidence.extend(observations)
        previous = aligned, chunk
        if aligned.get('language'):
            languages.append(aligned['language'])
    language = languages[0] if len(set(languages)) == 1 else None
    output = sorted(stitch_segments(segments) + recovered, key=lambda item: (item['start'], item['end']))
    for cue in output:
        normalize_word_clocks(cue)
    stats['first_pass_missing_seconds'] = round(stats['first_pass_missing_seconds'], 3)
    stats['retry_elapsed_seconds'] = round(stats['retry_elapsed_seconds'], 3)
    return {'segments': sentence_segments(output), 'language': language, 'seam_recovery': evidence,
            'asr_metrics': stats, 'alignment_warning': '; '.join(dict.fromkeys(w.warning for w in windows if w.warning)) or None}


def _qwen_document(request, source, work, profile, speaker_count, backend, options):
    from audio_pipeline import _digest, _directory, _wav_frames, _silence_chunk_plan, prepare_audio, SAMPLE_RATE, VERSION
    from existing_alignment import repair_transcribed_clocks
    from transcript import make_document, save_document

    event = options.get('cancel_event')
    def check():
        _check_cancel(event)

    with _directory(work / 'stages') as directory:
        check()
        manifest = directory / 'source.json'
        source_identity = {'sha256': request['sha256']}
        if manifest.exists():
            if json.loads(manifest.read_text()) != source_identity:
                raise ValueError('Transcription work belongs to another recording')
        else:
            save_document(source_identity, manifest)
        audio_files = options['audio_files']
        try:
            audio = prepare_audio(source, directory, max_frames=options.get('max_decoded_frames'),
                                  audio_files=audio_files)
            frames = _wav_frames(audio)
            duration = frames / SAMPLE_RATE
            expected = request.get('media_duration')
            if expected is not None and (type(expected) not in (int, float) or not math.isfinite(expected) or expected <= 0):
                raise ValueError('Invalid source media duration')
            if expected is not None and abs(duration - expected) > max(3, expected * .005):
                raise ValueError('Audio duration does not match the transcript source')
            try:
                from audio_vad import speech_evidence
                vad = speech_evidence(audio, source, directory, model=profile.get('vad_model'), check=check,
                                      audio_files=audio_files)
                turns = None
                if profile.get('segmentation'):
                    from audio_speakers import diarize_recording, fuse_speakers
                    turns = diarize_recording(audio, directory / 'speakers', profile['segmentation'], profile['embedding'],
                        expected_speakers=speaker_count, check=check, audio_files=audio_files,
                        progress=lambda index, total: emit(phase='speakers', chunk=index, chunks=total))
                speech = vad['speech_frames']
                chunks, hard_seams, speaker_cuts = _silence_chunk_plan(
                    frames, speech, options['chunk_seconds'], options['context_seconds'], turns)
                result = _qwen_stages(backend, audio, directory, chunks, frames, hard_seams, check, speech)
                result['chunking'] = dict(method='silero-acoustic-v2' if turns else 'silero-silence-v2',
                    chunks=len(chunks), silence_cuts=len(chunks)-1-len(hard_seams),
                    forced_cuts=len(hard_seams), speaker_turn_cuts=speaker_cuts)
                check()
                document = make_document(result, request.get('title', '文字稿'), '')
                document['media_duration'] = duration
                clock_cache = directory / 'alignment' / _digest(backend.cache_key)
                repair_transcribed_clocks(document, audio, clock_cache, profile.get('align_model'),
                                           getattr(backend, 'aligner', None), check=check, audio_files=audio_files)
            finally:
                backend.release('aligner')
            check()
            document['provenance'] = dict(kind='local_asr', backend='qwen-mlx', model=Path(profile['asr_model']).name,
                caption_method='asr', review_status='unreviewed', language_basis='asr_detected' if result.get('language') else 'unknown',
                alignment_warning=result.get('alignment_warning'), source_sha256=request['sha256'],
                speaker_method='unavailable', audio_pipeline=VERSION)
            if 'chunking' in result:
                document['provenance']['chunking'] = result['chunking']
            if result.get('asr_metrics', {}).get('first_pass_chunks'):
                document['provenance']['asr_metrics'] = result['asr_metrics']
            if turns is not None:
                cues = fuse_speakers(document['segments'], turns, check=check)
                document['segments'] = cues
                count = sum(bool(cue.get('speaker_id')) for cue in cues)
                document['provenance'].update(speaker_method='recording-acoustic-v1', speaker_backend='sherpa-onnx',
                    speaker_model='pyannote-segmentation-3.0 + 3dspeaker-eres2net + recording-clusters-v1',
                    speaker_status=f'automatic_unreviewed:{count}/{len(cues)}')
            check()
            document = correct_verified_names(document, request.get('name_corrections'))
            emit(phase='save')
            save_document(document, work / 'result.json')
            emit(phase='done')
        finally:
            audio_files.release_pcm()


def run(request, *, qwen_backend=None, pipeline_options=None):
    from audio_pipeline import AudioFiles
    from transcript import make_document, save_document
    profile = request['profile']
    status = probe(profile)
    if not status['available']:
        raise RuntimeError(status['code'])
    source, work = Path(request['input']), Path(request['work'])
    if not source.is_absolute() or not work.is_absolute():
        raise ValueError('Absolute owned paths required')
    work.mkdir(parents=True, exist_ok=True)
    audio_files = AudioFiles()
    if audio_files.digest(source) != request['sha256']:
        raise ValueError('Source media changed')
    speaker_count = request.get('speaker_count')
    if speaker_count is not None and (type(speaker_count) is not int or not 1 <= speaker_count <= 32):
        raise ValueError('Invalid verified speaker count')
    emit(phase='prepare')
    speaker_backend = None
    if profile['backend'] != 'moss-mlx' and (profile.get('segmentation') or profile.get('embedding')):
        from audio_speakers import SherpaSpeakerBackend
        if not profile.get('segmentation') or not profile.get('embedding'):
            raise ValueError('Both acoustic models are required')
        if profile['backend'] != 'qwen-mlx':
            speaker_backend = SherpaSpeakerBackend(Path(profile['segmentation']), Path(profile['embedding']))
    options = dict(work_dir=work / 'audio', speaker_backend=speaker_backend, audio_files=audio_files,
                   chunk_seconds=240, context_seconds=5,
                   progress=lambda index, total: emit(phase='recognize', chunk=index + 1, chunks=total))
    if pipeline_options:
        options.update(pipeline_options)
    if profile['backend'] == 'qwen-mlx':
        backend = qwen_backend or QwenBackend(profile, work, title=request.get('title', ''), context=request.get('context'), hotwords=request.get('hotwords'))
        return _qwen_document(request, source, work, profile, speaker_count, backend, options)
    if profile['backend'] == 'moss-mlx':
        from moss_asr import run_moss_pipeline
        result = run_moss_pipeline(source, model_path=profile['asr_model'],
                                   work_dir=work / 'moss', title=request.get('title', ''), audio_files=audio_files,
                                   hotwords=request.get('hotwords'),
                                   progress=lambda index, total: emit(phase='recognize', chunk=index + 1, chunks=total))
        model = Path(profile['asr_model']).name
    else:
        from transcribe import transcribe_fast
        result = transcribe_fast(source, None, model_name='small', device='cpu', compute_type='int8',
                                 local_files_only=True, pipeline_options=options)
        model = 'small'
    document = make_document(result, request.get('title', '文字稿'), '')
    document['provenance'] = dict(kind='local_asr', backend=profile['backend'], model=model,
        caption_method='asr', review_status='unreviewed', language_basis='asr_detected' if result.get('language') else 'unknown',
        alignment_warning=result.get('alignment_warning'), source_sha256=request['sha256'],
        speaker_method=result['pipeline']['speaker_method'], audio_pipeline=result['pipeline']['version'])
    document = correct_verified_names(document, request.get('name_corrections'))
    emit(phase='save')
    save_document(document, work / 'result.json')
    emit(phase='done')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--probe', action='store_true')
    args = parser.parse_args()
    request_line = sys.stdin.buffer.readline(64 * 1024 * 1024 + 1)
    if not request_line.endswith(b'\n') or len(request_line) > 64 * 1024 * 1024:
        raise ValueError('Missing or oversized worker request')
    request = json.loads(request_line)
    if args.probe:
        if request.get('operation') == 'align_existing':
            from existing_alignment import probe_alignment
            emit(**probe_alignment(request['profile']))
        else:
            emit(**probe(request['profile']))
        return
    # Keep stdin open during work. Parent death closes it and terminates this
    # task even when Node cannot run its normal cancellation handler.
    finished = threading.Event()
    cancel = threading.Event()
    def parent_closed():
        # A daemon blocked on BufferedReader.read() can abort CPython at normal
        # interpreter shutdown. Read the raw fd so completion needs no I/O lock.
        while os.read(sys.stdin.fileno(), 4096):
            pass
        if not finished.is_set():
            os.kill(os.getpid(), signal.SIGTERM)
    def terminate(_signal, _frame):
        cancel.set()
        raise InterruptedError('Transcription cancelled')
    signal.signal(signal.SIGTERM, terminate)
    threading.Thread(target=parent_closed, daemon=True).start()
    try:
        if request.get('operation') == 'align_existing':
            from existing_alignment import run_alignment
            run_alignment(request, check=lambda: _check_cancel(cancel))
        else:
            run(request, pipeline_options={'cancel_event': cancel})
    finally:
        finished.set()


if __name__ == '__main__':
    main()

"""Provider-independent clocks, recovery, and recording-wide acoustic identity."""
import copy
import hashlib
import importlib.util
import os
import json
import math
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from audio_pipeline import (AudioFiles, CallableBackend, JsonCommandBackend, SAMPLE_RATE, owned_segments, stitch_segments,
                            plan_chunks, prepare_audio, run_audio_pipeline, validate_result)
from audio_speakers import SpeakerRegistry, label_segments
from transcript import make_document


def wav(path, seconds=20):
    with wave.open(str(path), 'wb') as stream:
        stream.setparams((1, 2, SAMPLE_RATE, 0, 'NONE', 'not compressed'))
        for _ in range(seconds):
            stream.writeframesraw(b'\0' * SAMPLE_RATE * 2)


def evidence(vector, duration=3):
    return {'embedding': vector, 'duration': duration}


class AcousticChunkPlanTests(unittest.TestCase):
    @staticmethod
    def plan(spans, turns):
        from audio_pipeline import _silence_chunk_plan
        speech = [(round(start * SAMPLE_RATE), round(end * SAMPLE_RATE)) for start, end in spans]
        voices = [dict(start=start, end=end, speaker_id=speaker) for start, end, speaker in turns]
        chunks, hard, handoffs = _silence_chunk_plan(18 * SAMPLE_RATE, speech, 10, 0, voices)
        return chunks[0].core_end_frame / SAMPLE_RATE, hard, handoffs

    def test_unassigned_interval_crossing_speech_does_not_promote_a_pause(self):
        spans = [(0, 7.8), (9.2, 10), (10.6, 18)]
        for before, after in ((9.4, 11.1), (9.4, 10.55), (10.05, 11.1)):
            with self.subTest(before=before, after=after):
                turns = [(0, before, 'a'), (after, 18, 'b')]
                self.assertEqual(self.plan(spans, turns), (8.5, set(), 0))

    def test_handoff_at_same_vad_pause_allows_detector_edge_jitter(self):
        spans = [(0, 7.8), (9.2, 10), (10.6, 18)]
        turns = [(0, 9.968, 'a'), (10.632, 18, 'b')]
        self.assertEqual(self.plan(spans, turns), (10.3, set(), 1))

    def test_nearest_of_several_corroborated_handoffs_wins(self):
        spans = [(0, 7.5), (10.5, 18)]
        turns = [(0, 8.8, 'a'), (9.1, 9.75, 'b'), (9.9, 18, 'c')]
        self.assertEqual(self.plan(spans, turns), (9.75, set(), 1))


class AudioFileTests(unittest.TestCase):
    def test_reuse_is_per_job_and_never_trusts_name_or_size(self):
        from audio_pipeline import _file_digest
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            digest = hashlib.sha256(b'original').hexdigest()
            source = root / (digest + '.media')
            source.write_bytes(b'original')
            files = AudioFiles()
            with patch('audio_pipeline._file_digest', wraps=_file_digest) as scan:
                self.assertEqual(files.digest(source), digest)
                self.assertEqual(files.digest(source), digest)
                self.assertEqual(scan.call_count, 1)
                self.assertEqual(AudioFiles().digest(source), digest)
                self.assertEqual(scan.call_count, 2)
                original = source.stat()
                replacement = root / 'other'
                replacement.write_bytes(b'modified')
                os.utime(replacement, ns=(original.st_atime_ns, original.st_mtime_ns))
                replacement.replace(source)
                with self.assertRaisesRegex(ValueError, 'Audio changed'):
                    files.digest(source)
                self.assertEqual(scan.call_count, 3)

    def test_change_during_hash_is_not_cached(self):
        from audio_pipeline import _file_digest
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / 'input'
            source.write_bytes(b'first')
            files = AudioFiles()
            def replace_after_read(path, **kwargs):
                result = _file_digest(path, **kwargs)
                path.write_bytes(b'second')
                return result
            with patch('audio_pipeline._file_digest', side_effect=replace_after_read):
                with self.assertRaisesRegex(ValueError, 'Audio changed'):
                    files.digest(source)
            self.assertEqual(files.digest(source), hashlib.sha256(b'second').hexdigest())


@unittest.skipUnless(os.name == 'posix' and importlib.util.find_spec('av'), 'PCM reuse requires PyAV on POSIX')
class PcmCacheTests(unittest.TestCase):
    def owned_media(self, root):
        path = root / 'source.wav'
        with wave.open(str(path), 'wb') as stream:
            stream.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            stream.writeframes(b'\x01\x00' * 8000)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        return path.rename(root / (digest + '.media'))

    def test_owned_media_shares_normalization_between_workers(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            source = self.owned_media(directory)
            digest = source.stem
            first, second, cache = (directory / name for name in ('asr', 'reading', 'cache'))
            first.mkdir()
            second.mkdir()
            with patch.dict(os.environ, COCONUT_PCM_CACHE=str(cache)):
                asr, reading = AudioFiles(), AudioFiles()
                asr_audio = prepare_audio(source, first, audio_files=asr)
                with patch('audio_pipeline._prepare_audio_local', side_effect=AssertionError('second decode')):
                    reading_audio = prepare_audio(source, second, audio_files=reading)
                    with self.assertRaisesRegex(RuntimeError, 'frame limit'):
                        prepare_audio(source, second, max_frames=1000)
                self.assertTrue(asr_audio.samefile(reading_audio))
                from audio_pipeline import _file_digest
                def evict_while_reading(path, **kwargs):
                    value = _file_digest(path, **kwargs)
                    (cache / digest / 'audio.wav').unlink(missing_ok=True)
                    return value
                with patch('audio_pipeline._file_digest', side_effect=evict_while_reading):
                    self.assertEqual(asr.digest(asr_audio), _file_digest(reading_audio))
                asr.release_pcm()
                self.assertFalse(asr_audio.exists())
                with wave.open(str(reading_audio), 'rb') as stream:
                    self.assertEqual((stream.getframerate(), stream.getnframes()), (SAMPLE_RATE, SAMPLE_RATE))
                other = second / 'other.wav'
                other.write_bytes(b'another worker')
                other.replace(reading_audio)
                reading.release_pcm()
                self.assertEqual(reading_audio.read_bytes(), b'another worker')
                self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), digest)
                source.write_bytes(b'changed')
                with self.assertRaisesRegex(ValueError, 'identity changed'):
                    prepare_audio(source, second)

    def test_original_pcm_is_never_released_and_changed_media_cannot_enter_cache(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            audio = root / 'audio.wav'
            wav(audio, 1)
            source = audio.rename(root / (hashlib.sha256(audio.read_bytes()).hexdigest() + '.media'))
            files = AudioFiles()
            with patch.dict(os.environ, COCONUT_PCM_CACHE=str(root / 'cache')):
                self.assertEqual(prepare_audio(source, root, audio_files=files), source)
                files.release_pcm()
                self.assertTrue(source.is_file())
                with source.open('r+b') as f:
                    f.write(b'xxxx')
                with self.assertRaisesRegex(ValueError, 'Audio changed'):
                    prepare_audio(source, root, audio_files=files)

    def test_existing_alignment_and_generic_pipeline_each_release_their_link(self):
        from audio_pipeline import _file_digest
        from existing_alignment import run_alignment
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = self.owned_media(root)
            digest = source.stem
            shared = root / 'cache' / digest / 'audio.wav'
            request = dict(input=str(source), sha256=digest, work=str(root / 'align'),
                           document={'segments': [dict(id='one', start=0, end=1, text='word')]},
                           profile={'align_model': '/fixture'})
            backend = CallableBackend({'backend': 'fixture'}, lambda _: {
                'segments': [dict(start=0, end=1, text='word')]})
            with patch.dict(os.environ, COCONUT_PCM_CACHE=str(root / 'cache')), \
                    patch('existing_alignment.probe_alignment', return_value={'available': True}), \
                    patch('existing_alignment.audio_aligner', return_value=lambda *_: []), \
                    patch('transcription.fingerprint', return_value='fixture'), \
                    patch('transcription.emit'), patch('importlib.metadata.version', return_value='test'), \
                    patch('audio_pipeline._file_digest', wraps=_file_digest) as scan:
                run_alignment(request)
                self.assertEqual(shared.stat().st_nlink, 1)
                self.assertEqual(scan.call_count, 1)
                with patch('audio_pipeline._prepare_audio_local', side_effect=AssertionError('second decode')):
                    run_audio_pipeline(source, backend, work_dir=root / 'asr')
                self.assertEqual(shared.stat().st_nlink, 1)
                self.assertEqual(scan.call_count, 2)

    def test_manual_reading_and_speakers_release_pcm_after_successful_retry(self):
        from transcript_boundaries import build_acoustic_evidence
        from transcript_readability import enhance_document
        from audio_pipeline import _prepare_audio_local
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            source = self.owned_media(root)
            model = root / 'fixture.onnx'
            model.write_bytes(b'fixture')
            shared = root / 'cache' / source.stem / 'audio.wav'
            doc = {'segments': [dict(id='one', start=0, end=.9, text='word')]}
            with patch.dict(os.environ, COCONUT_PCM_CACHE=str(root / 'cache'), COCONUT_VAD_MODEL=str(model)), \
                    patch('audio_pipeline._prepare_audio_local', wraps=_prepare_audio_local) as decode, \
                    patch('audio_vad._probabilities', return_value=iter(())), \
                    patch.dict(sys.modules, {'sherpa_onnx': object()}), \
                    patch('audio_speakers._acoustic_windows', side_effect=[RuntimeError('interrupted'), []]):
                reading = root / 'reading'
                with patch('audio_vad.energy_windows', side_effect=RuntimeError('interrupted')):
                    with self.assertRaisesRegex(RuntimeError, 'interrupted'):
                        build_acoustic_evidence(doc, source, reading)
                self.assertEqual(shared.stat().st_nlink, 1)
                first = build_acoustic_evidence(doc, source, reading)
                self.assertEqual(Path(first['normalized_audio']), shared)
                self.assertEqual(shared.stat().st_nlink, 1)
                with patch('audio_vad.energy_windows', side_effect=AssertionError('lost evidence')):
                    self.assertEqual(build_acoustic_evidence(doc, source, reading), first)
                self.assertEqual(shared.stat().st_nlink, 1)
                options = dict(segmentation=str(model), embedding=str(model), work_dir=root / 'speakers')
                with self.assertRaisesRegex(RuntimeError, 'interrupted'):
                    enhance_document(doc, source, **options)
                self.assertEqual(shared.stat().st_nlink, 1)
                enhance_document(doc, source, **options)
                self.assertEqual(shared.stat().st_nlink, 1)
                self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), source.stem)
                decode.assert_called_once()

    def test_linked_pcm_tolerates_concurrent_link_and_utime_but_detects_tampering(self):
        from audio_pipeline import _file_digest
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = self.owned_media(root)
            cache, work = root / 'cache', root / 'work'
            work.mkdir()
            shared = cache / source.stem / 'audio.wav'
            with patch.dict(os.environ, COCONUT_PCM_CACHE=str(cache)):
                files = AudioFiles()
                local = prepare_audio(source, work, audio_files=files)
                expected = _file_digest(local)
                peer = root / 'peer.wav'
                calls = 0
                def mutate_metadata_before_and_after(path, **kwargs):
                    nonlocal calls
                    calls += 1
                    # Simulate concurrent os.link + os.utime mutating ctime/mtime before open and after read.
                    if not peer.exists():
                        os.link(shared, peer)
                    st = shared.stat()
                    os.utime(shared, ns=(st.st_atime_ns, st.st_mtime_ns + calls * 1000))
                    value = _file_digest(path, **kwargs)
                    os.utime(shared, ns=(st.st_atime_ns, st.st_mtime_ns + calls * 2000))
                    return value
                with patch('audio_pipeline._file_digest', side_effect=mutate_metadata_before_and_after):
                    self.assertEqual(files.digest(local), expected)
                peer.unlink(missing_ok=True)
                # In-place byte tamper of same size must still be rejected.
                raw = bytearray(shared.read_bytes())
                raw[-1] ^= 0xff
                shared.write_bytes(raw)
                with self.assertRaisesRegex(ValueError, 'Audio changed'):
                    files.digest(local)
                # Replacement inode must also be rejected.
                replacement = work / 'other.wav'
                replacement.write_bytes(b'x' * len(raw))
                replacement.replace(local)
                with self.assertRaisesRegex(ValueError, 'Audio changed'):
                    files.digest(local)
                files.release_pcm()

    def test_cache_eviction_removes_stale_vad_and_empty_entry_dir(self):
        from audio_pipeline import _evict_cache_entry, _pcm_lock
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old_dir = root / ('a' * 64)
            old_dir.mkdir(mode=0o700)
            old_wav = old_dir / 'audio.wav'
            old_wav.write_bytes(b'old-pcm')
            (old_dir / 'vad-1234.json').write_text('{}')
            (old_dir / 'vad-1234.lock').write_bytes(b'')
            (old_dir / 'decode.lock').write_bytes(b'')
            _evict_cache_entry(old_wav)
            self.assertFalse(old_dir.exists())

            # When decode.lock is actively held, eviction removes audio/vad without breaking the lock.
            busy_dir = root / ('b' * 64)
            busy_dir.mkdir(mode=0o700)
            busy_wav = busy_dir / 'audio.wav'
            busy_wav.write_bytes(b'busy-pcm')
            (busy_dir / 'vad-5678.json').write_text('{}')
            with _pcm_lock(busy_dir / 'decode.lock'):
                _evict_cache_entry(busy_wav)
                self.assertFalse(busy_wav.exists())
                self.assertFalse((busy_dir / 'vad-5678.json').exists())
                self.assertTrue((busy_dir / 'decode.lock').exists())

    def test_run_audio_pipeline_releases_pcm_on_error(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = self.owned_media(root)
            shared = root / 'cache' / source.stem / 'audio.wav'
            backend = CallableBackend({'backend': 'fail'}, lambda _: (_ for _ in ()).throw(RuntimeError('boom')))
            with patch.dict(os.environ, COCONUT_PCM_CACHE=str(root / 'cache')):
                with self.assertRaisesRegex(RuntimeError, 'boom'):
                    run_audio_pipeline(source, backend, work_dir=root / 'asr')
                self.assertEqual(shared.stat().st_nlink, 1)
                self.assertFalse((root / 'asr' / 'audio.wav').exists())


class RegistryTests(unittest.TestCase):
    def test_local_numbers_swap_and_voice_returns_after_absence_or_language_change(self):
        registry = SpeakerRegistry()
        first = registry.resolve({'0': evidence([1, 0, 0]), '1': evidence([0, 1, 0])}, 'voice-v1')
        self.assertEqual([first[x]['speaker_id'] for x in ('0', '1')], ['speaker-0001', 'speaker-0002'])
        registry.resolve({}, 'voice-v1')  # Arbitrarily long silence / absent guest.
        second = registry.resolve({'0': evidence([0, 1, .02]), '1': evidence([1, 0, .02])}, 'voice-v1')
        self.assertEqual([second[x]['speaker_id'] for x in ('0', '1')], ['speaker-0002', 'speaker-0001'])
        self.assertEqual(len(registry.voices), 2)

    def test_ambiguous_or_short_audio_never_merges_or_contaminates_prototypes(self):
        registry = SpeakerRegistry()
        registry.resolve({'a': evidence([1, 0]), 'b': evidence([0, 1])}, 'v1')
        before = copy.deepcopy(registry.voices)
        result = registry.resolve({'same-number': evidence([1, 1]), 'short': evidence([1, 0], .4)}, 'v1')
        self.assertEqual(result['same-number']['status'], 'ambiguous_match')
        self.assertIsNone(result['same-number']['speaker_id'])
        self.assertIsNone(result['short']['speaker_id'])
        self.assertEqual(registry.voices, before)

    def test_two_clusters_cannot_collapse_onto_one_old_voice(self):
        registry = SpeakerRegistry()
        registry.resolve({'old': evidence([1, 0])}, 'v1')
        result = registry.resolve({'a': evidence([1, .01]), 'b': evidence([1, -.01])}, 'v1')
        self.assertTrue(all(item['speaker_id'] is None for item in result.values()))
        self.assertEqual(len(registry.voices), 1)

    def test_reused_provider_label_is_not_identity_and_embedding_spaces_cannot_mix(self):
        registry = SpeakerRegistry()
        self.assertIsNone(registry.resolve({'0': {}}, None)['0']['speaker_id'])
        registry.resolve({'0': evidence([1, 0])}, 'v1')
        result = registry.resolve({'0': evidence([0, 1])}, 'v1')
        self.assertEqual(result['0']['speaker_id'], 'speaker-0002')
        with self.assertRaisesRegex(ValueError, 'model'):
            registry.resolve({'0': evidence([1, 0])}, 'v2')
        with self.assertRaisesRegex(ValueError, 'model'):
            registry.resolve({'0': evidence([1, 0, 0])}, 'v1')

    def test_duplicate_turns_do_not_create_false_majority_and_overlap_stays_unknown(self):
        segments = [{'start': 0, 'end': 10}]
        decisions = {'a': {'speaker_id': 'speaker-0001'}, 'b': {'speaker_id': 'speaker-0002'}}
        label_segments(segments, [{'start': 0, 'end': 4, 'speaker': 'a'}] * 3, decisions)
        self.assertIsNone(segments[0]['speaker_id'])
        label_segments(segments, [{'start': 0, 'end': 10, 'speaker': 'a'},
                                  {'start': 0, 'end': 10, 'speaker': 'b'}], decisions)
        self.assertEqual(segments[0]['speaker_status'], 'overlap_or_boundary')
        label_segments(segments, [{'start': 0, 'end': 10, 'speaker': 'a'},
                                  {'start': 0, 'end': 10, 'speaker': 'unknown'}], decisions)
        self.assertIsNone(segments[0]['speaker_id'], 'an unresolved competing voice must not disappear')


class LocalClockTests(unittest.TestCase):
    @staticmethod
    def recover(raw, duration, core=None):
        from audio_pipeline import AudioChunk, InvalidWindowClocks, validate_window_clocks

        first, last = core or (0, duration)
        chunk = AudioChunk(0, 0, duration * SAMPLE_RATE, first * SAMPLE_RATE, last * SAMPLE_RATE)

        def observe():
            try:
                return validate_result(raw, duration)
            except ValueError as error:
                raise InvalidWindowClocks(str(error), raw, duration) from error

        return validate_window_clocks(observe, chunk), chunk

    def test_clock_jumping_forward_isolated_from_precise_prefix_and_suffix(self):
        words = [dict(word=word, start=t, end=t+.4)
                 for word, t in zip('甲乙丙丁戊', (1, 90, 3, 4, 5))]
        raw = dict(segments=[dict(start=0, end=100, text='甲。乙，丙丁戊！', words=words)])
        before = copy.deepcopy(raw)
        value, _ = self.recover(raw, 100)
        first, unknown, last = value['segments']
        self.assertEqual([s['text'] for s in value['segments']], ['甲。', '乙，', '丙丁戊！'])
        self.assertEqual([(w['start'], w['end']) for w in first['words'] + last['words']],
                         [(1, 1.4), (3, 3.4), (4, 4.4), (5, 5.4)])
        self.assertEqual([(w['text_start'], w['text_end']) for w in last['words']], [(0, 1), (1, 2), (2, 4)])
        self.assertEqual(unknown, dict(start=1.4, end=3., text='乙，',
                                      alignment_status='needs_review', timing_basis='audio_chunk'))
        self.assertEqual(first['timing_basis'], 'word')
        self.assertEqual(last['timing_basis'], 'word')
        self.assertEqual(raw, before)

    def test_first_middle_and_last_unusable_words_keep_text_without_inventing_clocks(self):
        words = [dict(word=word, start=t, end=t+.5)
                 for word, t in zip('甲乙丙丁戊', (-1, 1, 30, 4, math.nan))]
        raw = dict(segments=[dict(start=0, end=10, text='甲乙丙丁戊', words=words)])
        value, _ = self.recover(raw, 10)
        self.assertEqual([(s['text'], s['start'], s['end']) for s in value['segments']],
                         [('甲', 0, 1), ('乙', 1, 1.5), ('丙', 1.5, 4), ('丁', 4, 4.5), ('戊', 4.5, 10)])
        self.assertEqual(['words' in s for s in value['segments']], [False, True, False, True, False])

    def test_invalid_context_and_internal_gap_keep_only_core_words(self):
        words = [dict(word=word, start=a, end=b) for word, a, b in
                 [('前', -.1, .1), ('左', .5, 1), ('甲', 3, 4), ('乙', 99, 100),
                  ('丙', 6, 7), ('右', 11, 11.5), ('后', 11.9, 12.2)]]
        raw = dict(segments=[dict(start=0, end=1, text='上下文',
                                  words=[dict(word='上下文', start=-.1, end=.4)]),
                             dict(start=0, end=12, text='前左甲乙丙右后', words=words)])
        value, chunk = self.recover(raw, 12, (2, 10))
        self.assertEqual(value['discarded_invalid_context_words'], 2)
        owned = owned_segments(value, chunk, 12 * SAMPLE_RATE)
        self.assertEqual([(s['text'], s['start'], s['end']) for s in owned],
                         [('甲', 3, 4), ('乙', 4, 6), ('丙', 6, 7)])

    def test_clock_recovery_with_overlapping_asr_extents_keeps_source_order(self):
        from transcription import sentence_segments

        words = [dict(word=word, start=t, end=t+.5) for word, t in zip('甲乙丙', (1, 10, 7))]
        raw = dict(segments=[dict(start=0, end=8, text='甲乙丙', words=words),
                             dict(start=4, end=8, text='丁。', words=[dict(word='丁', start=5, end=6)])])
        value, _ = self.recover(raw, 10)
        cues = sentence_segments(value['segments'])
        document = make_document({'segments': cues}, 'Overlap', '')
        self.assertEqual([s['text'] for s in document['segments']], ['甲', '乙', '丙', '丁。'])
        self.assertEqual(cues[2]['words'][0]['start'], 7.)
        self.assertEqual(cues[3]['words'][0]['start'], 5.)

    def test_local_sentence_reversals_leave_other_boundaries_in_place(self):
        from transcription import sentence_segments

        words = [dict(word=word+'。', start=t, end=t+.4)
                 for word, t in zip('甲乙丙丁戊己', (0, 2, 1.97, 3, 6, 7))]
        raw = dict(start=0, end=8, text='甲。乙。丙。丁。戊。己。', words=words)
        next_cue = dict(start=4, end=8, text='庚。', words=[dict(word='庚。', start=3.97, end=5)])
        result = sentence_segments([raw, next_cue])
        self.assertEqual([c['text'] for c in result], ['甲。', '乙。丙。', '丁。戊。己。', '庚。'])
        self.assertEqual([c['start'] for c in result], [0, 1.97, 3, 4])
        self.assertEqual([w for c in result for w in c['words']], words + next_cue['words'])

    def test_long_sentence_uses_latest_clause_or_pause_even_at_last_word(self):
        from transcription import sentence_segments

        for gap, expected in [(0, ['start here,', 'with the rest']),
                              (.2, ['start here, with', 'the rest'])]:
            words = [dict(word=word, start=a, end=b) for word, a, b in
                     [('start ', 0, 10), ('here, ', 10, 20), ('with ', 20, 30),
                      ('the ', 30 + gap, 40), ('rest', 40, 46)]]
            cue = dict(start=0, end=46, text='start here, with the rest', words=words)
            with self.subTest(gap=gap):
                split = sentence_segments([cue])
                self.assertEqual([s['text'] for s in split], expected)
                for seg in split:
                    self.assertEqual(''.join(w['word'] for w in seg['words']), seg['text'])

    def test_long_sentence_waits_for_end_of_lexeme(self):
        from transcription import sentence_segments

        for gap in (0., 1.):
            words = [dict(word=word, start=a, end=b) for word, a, b in
                     [('first ', 0, 35), ('inter', 35, 45), ('national ', 45 + gap, 48), ('reply', 48, 50)]]
            cue = dict(start=0, end=50, text='first international reply', words=words)
            with self.subTest(gap=gap):
                split = sentence_segments([cue])
                self.assertEqual([s['text'] for s in split], ['first international', 'reply'])
                for seg in split:
                    self.assertEqual(''.join(w['word'] for w in seg['words']), seg['text'])

    def test_validate_window_clocks_respects_preceding_segment_floor(self):
        # Preceding segment at 3.0, invalid segment at 3.0 with next at 3.0 must stay >= 3.0.
        raw = dict(segments=[
            dict(start=3., end=4., text='甲', words=[dict(word='甲', start=3., end=4.)]),
            dict(start=3., end=8., text='乙丙', words=[dict(word='乙', start=3., end=4.), dict(word='丙', start=99., end=100.)]),
            dict(start=3., end=9., text='丁', words=[dict(word='丁', start=4., end=5.)]),
        ])
        value, _ = self.recover(raw, 10)
        starts = [s['start'] for s in value['segments']]
        self.assertEqual(starts, sorted(starts))
        self.assertGreaterEqual(starts[1], 3.)

        # Out-of-order segment start below preceding segment must raise ValueError.
        disordered = dict(segments=[
            dict(start=4., end=5., text='甲', words=[dict(word='甲', start=4., end=5.)]),
            dict(start=2., end=6., text='乙丙', words=[dict(word='乙', start=2., end=3.), dict(word='丙', start=99., end=100.)]),
        ])
        with self.assertRaisesRegex(ValueError, 'ordered'):
            self.recover(disordered, 10)

    def test_owned_segments_trims_outer_whitespace_when_all_words_owned(self):
        chunk = plan_chunks(10 * SAMPLE_RATE, 10, 0)[0]
        raw = validate_result({'segments': [{'start': 1., 'end': 3., 'text': ' Hello world ',
            'words': [{'start': 1., 'end': 2., 'word': 'Hello'}, {'start': 2., 'end': 3., 'word': 'world'}]}]}, 10)
        owned = owned_segments(raw, chunk, 10 * SAMPLE_RATE)
        self.assertEqual(len(owned), 1)
        self.assertEqual(owned[0]['text'], 'Hello world')
        self.assertEqual(''.join(w['word'] for w in owned[0]['words']), 'Hello world')
        self.assertEqual([(w['text_start'], w['text_end']) for w in owned[0]['words']], [(0, 6), (6, 11)])


class PipelineTests(unittest.TestCase):
    def test_wrong_duration_is_rejected_before_asr_or_voice_inference(self):
        with tempfile.TemporaryDirectory() as td:
            source = Path(td) / 'source.wav'
            wav(source, 2)
            backend = CallableBackend({'backend': 'must-not-run'}, lambda _: self.fail('No ASR'))
            for options in ({'expected_duration': 50}, {'minimum_duration': 50}):
                with self.subTest(options=options), self.assertRaisesRegex(ValueError, 'duration|timing'):
                    run_audio_pipeline(source, backend, **options)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.audio = self.root / 'recording.wav'
        wav(self.audio)

    def tearDown(self):
        self.temp.cleanup()

    def test_three_hour_plan_has_exact_coverage_and_bounded_context(self):
        frames = 3 * 3600 * SAMPLE_RATE + 7
        chunks = plan_chunks(frames)
        self.assertEqual(len(chunks), 19)
        self.assertEqual(chunks[0].core_start_frame, 0)
        self.assertEqual(chunks[-1].core_end_frame, frames)
        self.assertTrue(all(a.core_end_frame == b.core_start_frame for a, b in zip(chunks, chunks[1:])))
        self.assertTrue(all(chunk.duration <= 610 for chunk in chunks))
        for size, context in [(0, 0), (10, 5), (math.nan, 0), (10, -1)]:
            with self.assertRaises(ValueError):
                plan_chunks(frames, size, context)

    def test_context_ownership_preserves_each_boundary_word_once_in_global_clock(self):
        chunks = plan_chunks(20 * SAMPLE_RATE, 10, 2)
        output = []
        for chunk in chunks:
            result = {'segments': [{'start': 8.8 - chunk.start, 'end': 10.8 - chunk.start,
                                   'text': '边界前 boundary after', 'speaker': 'speaker_0',
                                   'words': [{'start': 8.8 - chunk.start, 'end': 9.4 - chunk.start, 'word': '边界前'},
                                             {'start': 10.2 - chunk.start, 'end': 10.8 - chunk.start, 'word': ' boundary after'}]}]}
            output.extend(owned_segments(validate_result(result, chunk.duration), chunk, 20 * SAMPLE_RATE))
        self.assertEqual([s['text'] for s in output], ['边界前', 'boundary after'])
        self.assertEqual([(s['start'], s['end']) for s in output], [(8.8, 9.4), (10.2, 10.8)])
        self.assertTrue(all(s['speaker_id'] is None for s in output))
        self.assertEqual([s['provider_speaker'] for s in output], ['0:speaker_0', '1:speaker_0'])

    def test_unrelated_turn_shorter_than_three_percent_is_retained(self):
        # There is no duration-percentage filter on recording identities.
        registry = SpeakerRegistry()
        ids = registry.resolve({'host': evidence([1, 0], 3600), 'guest': evidence([0, 1], 2)}, 'v1')
        segment = {'start': 3600, 'end': 3602}
        label_segments([segment], [{'start': 3600, 'end': 3602, 'speaker': 'guest'}], ids)
        self.assertEqual(segment['speaker_id'], 'speaker-0002')

    def test_unknown_competing_voices_survive_turn_export_and_readability_replay(self):
        class Voices:
            cache_key = {'fixture': 'known-and-unresolved-overlap'}
            local_only = True

            def analyze(inner, path):
                return {'embedding_model': 'v1', 'evidence': {'known': evidence([1, 0])},
                        'turns': [{'start': 0, 'end': 10, 'speaker': 'known'},
                                  {'start': 0, 'end': 10, 'speaker': 'short'}]}

        backend = CallableBackend({'fixture': 'overlap'}, lambda _: {'segments': [
            {'start': 2, 'end': 4, 'text': 'Overlapping voices'}]})
        result = run_audio_pipeline(self.audio, backend, speaker_backend=Voices(),
                                    chunk_seconds=10, context_seconds=0, local_only=True)
        self.assertEqual([s['speaker_id'] for s in result['segments']], [None, None])
        self.assertEqual([s['speaker_status'] for s in result['segments']],
                         ['overlap_or_boundary'] * 2)

        turns = result['speaker_turns']
        known = [turn for turn in turns if turn['speaker_id']]
        unresolved = [turn for turn in turns if turn['speaker_id'] is None]
        self.assertEqual([turn['speaker_id'] for turn in known], ['speaker-0001'] * 2)
        self.assertEqual([turn['speaker'] for turn in unresolved],
                         ['unresolved:0:short', 'unresolved:1:short'])
        decisions = {turn['speaker']: {'speaker_id': turn['speaker_id'],
                                      'status': turn['speaker_status']} for turn in turns}
        source = {'segments': [{'id': str(index), 'start': start, 'end': start + 2,
                                'text': 'Overlapping voices', 'speaker': None}
                               for index, start in enumerate((2, 12))]}
        replayed = copy.deepcopy(source['segments'])
        label_segments(replayed, turns, decisions)
        self.assertEqual([s['speaker_id'] for s in replayed], [None, None])
        self.assertEqual([s['speaker_status'] for s in replayed], ['overlap_or_boundary'] * 2)

        # The standalone enhancement path consumes exported turns, without any
        # model runtime or downloads in this regression test.
        from transcript_readability import enhance_document
        before = copy.deepcopy(source)
        with patch.dict(sys.modules, {'sherpa_onnx': object()}), \
                patch('audio_speakers.diarize_recording', return_value=turns):
            enhanced = enhance_document(source, self.audio,
                                        segmentation=str(self.audio), embedding=str(self.audio))
        self.assertEqual(source, before)
        self.assertEqual([s['speaker_id'] for s in enhanced['segments']], [None, None])
        self.assertEqual([s['speaker_status'] for s in enhanced['segments']],
                         ['overlap_or_boundary'] * 2)

    def test_boundary_decoder_jitter_is_deduplicated_but_a_real_repetition_is_kept(self):
        def segment(chunk, start, end, text):
            return {'start': start, 'end': end, 'text': text, 'chunk_index': chunk,
                    'words': [{'start': start, 'end': end, 'word': text}]}
        output = stitch_segments([segment(0, 9.6, 10.2, 'Hello'), segment(1, 9.8, 10.4, ' hello'),
                                  segment(1, 10.4, 10.8, ' hello')])
        self.assertEqual(len(output), 2)
        self.assertEqual([item['start'] for item in output], [9.6, 10.4])

    def test_later_failure_reuses_completed_asr_and_acoustic_chunks_and_replays_ids(self):
        calls, voice_calls = [], []
        def recognize(path):
            index = int(path.stem.split('-')[-1])
            calls.append(index)
            return {'language': 'zh' if index == 0 else 'en', 'segments': [
                {'start': 2, 'end': 4, 'text': '原话' if index == 0 else 'Original words'}]}
        class Voices:
            cache_key = {'model': 'v1'}
            fail = True
            def analyze(inner, path):
                with wave.open(str(path), 'rb') as stream:
                    self.assertEqual(stream.getframerate(), SAMPLE_RATE)
                    duration = stream.getnframes() / SAMPLE_RATE
                self.assertLessEqual(duration, 12)
                index = len(voice_calls)
                voice_calls.append(index)
                if index == 1 and inner.fail:
                    inner.fail = False
                    raise RuntimeError('Interrupted acoustic inference')
                label = '0' if index == 0 else '9'
                return {'embedding_model': 'v1', 'evidence': {label: evidence([1, 0])},
                        'turns': [{'start': 0, 'end': duration, 'speaker': label}]}
        backend = CallableBackend({'provider': 'explicit-cloud-v1'}, recognize, local_only=False)
        voices = Voices()
        options = {'work_dir': self.root / 'checkpoints', 'speaker_backend': voices,
                   'chunk_seconds': 10, 'context_seconds': 2}
        with self.assertRaisesRegex(RuntimeError, 'Interrupted'):
            run_audio_pipeline(self.audio, backend, **options)
        self.assertEqual(calls, [0, 1])
        result = run_audio_pipeline(self.audio, backend, **options)
        self.assertEqual(calls, [0, 1], 'a retry must not charge for completed recognition chunks')
        self.assertEqual([s['speaker_id'] for s in result['segments']], ['speaker-0001'] * 2)
        self.assertEqual([s['start'] for s in result['segments']], [2, 10])
        self.assertIsNone(result['language'])
        self.assertEqual(result['languages'], ['zh', 'en'])
        before = copy.deepcopy(result)
        self.assertEqual(run_audio_pipeline(self.audio, backend, **options), before)
        self.assertEqual(len(voice_calls), 3)
        # Matching thresholds can be tuned without repeating either inference.
        run_audio_pipeline(self.audio, backend, speaker_threshold=.75, **options)
        self.assertEqual(calls, [0, 1])
        self.assertEqual(len(voice_calls), 3)
        self.assertFalse(list(options['work_dir'].glob('chunk-*.wav')))
        doc = make_document(result, 'Original', '')
        self.assertEqual(doc['segments'][1]['speaker_id'], 'speaker-0001')

    def test_cache_identity_includes_source_contents_provider_and_chunk_options(self):
        backend = CallableBackend({'model': 'v1'}, lambda _: {'segments': []})
        work = self.root / 'cache'
        run_audio_pipeline(self.audio, backend, work_dir=work)
        for change in ({'backend': CallableBackend({'model': 'v2'}, lambda _: {})}, {'chunk_seconds': 100}):
            with self.assertRaisesRegex(ValueError, 'different input/options'):
                run_audio_pipeline(self.audio, change.get('backend', backend), work_dir=work,
                                   **{k: v for k, v in change.items() if k != 'backend'})
        with self.audio.open('r+b') as stream:
            stream.seek(-1, 2)
            stream.write(b'\1')
        with self.assertRaisesRegex(ValueError, 'different input/options'):
            run_audio_pipeline(self.audio, backend, work_dir=work)

    def test_explicit_provider_command_and_local_backend_share_same_clock_and_recovery(self):
        script = self.root / 'provider.py'
        script.write_text('import json,sys,wave\nr=json.load(sys.stdin)\n'
                          'with wave.open(r["audio_path"]) as f: assert f.getframerate()==16000\n'
                          'assert r["timestamp_origin"]=="chunk" and len(r["request_id"])==64\n'
                          'print(json.dumps({"language":"en","segments":[{"start":2,"end":3,"text":"Actual subprocess bridge"}]}))\n')
        cloud = JsonCommandBackend([sys.executable, str(script)], identity='cloud-fixture-v1')
        local = CallableBackend({'local': 'v1'}, lambda _: {'language': 'en', 'segments': [
            {'start': 2, 'end': 3, 'text': 'Actual subprocess bridge'}]})
        result = run_audio_pipeline(self.audio, cloud, chunk_seconds=10, context_seconds=2)
        self.assertEqual(result, run_audio_pipeline(self.audio, local, chunk_seconds=10, context_seconds=2))
        with self.assertRaisesRegex(ValueError, 'Local-only'):
            run_audio_pipeline(self.audio, cloud, local_only=True)
        class CloudVoices:
            local_only = False
        with self.assertRaisesRegex(ValueError, 'Local-only'):
            run_audio_pipeline(self.audio, local, speaker_backend=CloudVoices(), local_only=True)

    def test_cli_provider_path_uses_same_pipeline_and_is_blocked_by_local_only(self):
        import contextlib
        import io
        from transcribe import main
        script = self.root / 'provider.py'
        script.write_text('import json,sys\nr=json.load(sys.stdin)\n'
                          'assert r["language_hint"]=="en"\n'
                          'print(json.dumps({"language":"en","segments":[{"start":2,"end":3,"text":"Cloud contract"}]}))\n')
        args = ['transcribe.py', str(self.audio), '--backend', 'json-command',
                '--provider-id', 'cloud-fixture-v1', '--language', 'en',
                '--provider-command', json.dumps([sys.executable, str(script)]),
                '--chunk-seconds', '10', '--chunk-context', '2',
                '--work-dir', str(self.root / 'cli'), '-o', str(self.root / 'result.md')]
        with patch.dict('os.environ', {}, clear=True), contextlib.redirect_stderr(io.StringIO()), \
                contextlib.redirect_stdout(io.StringIO()), patch('sys.argv', args):
            main()
            main()
        result = json.loads((self.root / 'result.json').read_text())
        self.assertEqual(result['provenance']['kind'], 'provider_asr')
        self.assertEqual(result['provenance']['audio_chunks'], '2')
        self.assertEqual([s['start'] for s in result['segments']], [2, 10])
        with patch('sys.argv', args + ['--local-files-only']), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                main()

    def test_same_task_cannot_call_provider_concurrently(self):
        from audio_pipeline import _directory
        backend = CallableBackend({'local': 'v1'}, lambda _: {'segments': []})
        work = self.root / 'cache'
        with _directory(work):
            with self.assertRaisesRegex(RuntimeError, 'Another worker'):
                run_audio_pipeline(self.audio, backend, work_dir=work)

    def test_provider_relative_timestamps_are_validated_before_checkpoint_commit(self):
        for segment in [{'start': 2, 'end': 500, 'text': 'Bad global clock'},
                        {'start': math.nan, 'end': 3, 'text': 'Bad'},
                        {'start': 0, 'end': 3, 'text': 'Bad', 'words': [{'start': 0, 'end': 4, 'word': 'bad'}]}]:
            with self.subTest(segment=segment), tempfile.TemporaryDirectory() as td:
                backend = CallableBackend({'test': 'invalid'}, lambda _: {'segments': [segment]})
                with self.assertRaises(ValueError):
                    run_audio_pipeline(self.audio, backend, work_dir=Path(td))
                self.assertFalse(list(Path(td).glob('asr-*.json')))


if __name__ == '__main__':
    unittest.main()

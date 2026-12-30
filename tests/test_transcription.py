"""Offline model-adapter contracts; authored stubs never load or fetch weights."""
import contextlib
import copy
import importlib.util
import io
import json
import os
import tempfile
import types
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

# sys.modules stubs must not unload NumPy's native modules after reconciliation.
import numpy

from audio_pipeline import SAMPLE_RATE, AudioChunk, validate_result, owned_segments, normalize_word_clocks
from audio_pipeline import _without_invalid_context
from transcription import QwenBackend, model_files, probe, run, sentence_segments, correct_verified_names


def wav(path):
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((1, 2, SAMPLE_RATE, 0, 'NONE', 'not compressed'))
        audio.writeframes(b'\0' * SAMPLE_RATE * 2 * 2)


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        self.profile = {'backend': 'qwen-mlx', 'asr_model': str(self.root / 'asr'),
                        'align_model': str(self.root / 'align')}
        for key in ('asr_model', 'align_model'):
            directory = Path(self.profile[key])
            directory.mkdir()
            for name in ('config.json', 'tokenizer_config.json', 'tokenizer.json'):
                (directory / name).write_text('{}')
            (directory / 'model.safetensors').write_bytes(b'authored placeholder; never loaded')
        self.audio = self.root / 'source.wav'
        wav(self.audio)
        vad = self.root / 'vad.onnx'
        vad.write_bytes(b'authored Silero checkpoint')
        self.profile['vad_model'] = str(vad)
        probabilities = patch('audio_vad._probabilities', return_value=iter(()))
        probabilities.start()
        self.addCleanup(probabilities.stop)

    def backend(self):
        with patch('importlib.metadata.version', return_value='authored'):
            return QwenBackend(self.profile, self.root)

    def authored_backend(self, text, words=(), on_recognize=lambda:None):
        from transcription import checkpoint
        backend = self.backend()
        def recognize_text(waveform, duration, key, directory, *, speech, check):
            def result():
                on_recognize()
                return {'segments':[dict(start=0,end=duration,text=text)]}
            return checkpoint(directory / ('recognition-'+key+'.json'), result)
        def align_recognition(_audio, _raw, duration, *_args, **_kwargs):
            return {'language':'zh','segments':[dict(start=0,end=duration,text=text,**({'words':words} if words else {}))]}
        backend.recognize_text = recognize_text
        backend.align_recognition = align_recognition
        return backend

    def test_missing_model_and_partial_shards_are_not_ready_without_download(self):
        with patch('importlib.util.find_spec', return_value=object()):
            self.assertTrue(probe(self.profile)['available'])
            (Path(self.profile['asr_model']) / 'model.safetensors.index.json').write_text(json.dumps({'weight_map': {'w': 'missing.safetensors'}}))
            self.assertFalse(probe(self.profile)['available'])
        with self.assertRaises(ValueError):
            model_files('model/name')

    def test_moss_probe_needs_its_own_model_but_not_qwen_or_sherpa(self):
        directory = Path(self.profile['asr_model'])
        (directory / 'config.json').write_text(json.dumps({'model_type': 'moss_transcribe_diarize'}))
        profile = {**self.profile, 'backend': 'moss-mlx', 'align_model': '/absent/qwen',
                   'segmentation': '/absent/segmentation', 'embedding': '/absent/embedding'}
        with patch('importlib.util.find_spec', side_effect=lambda name: None if name == 'sherpa_onnx' else object()):
            status = probe(profile)
            self.assertTrue(status['available'])
            self.assertTrue(status['speakers'])
            (directory / 'config.json').write_text('{}')
            self.assertFalse(probe(profile)['available'])

    def test_moss_probe_missing_runtime_does_not_select_another_engine(self):
        with patch('importlib.util.find_spec', return_value=None):
            status = probe({**self.profile, 'backend': 'moss-mlx'})
        self.assertFalse(status['available'])
        self.assertEqual(status['code'], 'missing_dependencies')
        self.assertIn('MOSS', status['message'])

    def test_moss_worker_uses_native_recipe_without_qwen_alignment_or_acoustic_overwrite(self):
        from audio_pipeline import _file_digest
        calls = []
        native = dict(language=None, segments=[dict(start=.1, end=1.8, text='刘源你好。',
            speaker='第1块 · S01', speaker_id='speaker-0001', provider_speaker='0:S01',
            speaker_scope='chunk', speaker_status='native_chunk_local',
            timing_basis='native_segment', alignment_status='unavailable', chunk_index=0)],
            pipeline=dict(version='moss-native-v1', chunks=2, duration=2,
                          speaker_count=2, speaker_method='moss-native-v1'))
        def recognize(source, **options):
            calls.append((source, options))
            options['progress'](0, 2)
            return copy.deepcopy(native)
        profile = {**self.profile, 'backend': 'moss-mlx',
                   'segmentation': '/unused/sherpa', 'embedding': '/unused/embedding'}
        work = self.root / 'moss-worker'
        with patch('transcription.probe', return_value={'available': True}), \
                patch.dict('sys.modules', {'moss_asr': types.SimpleNamespace(run_moss_pipeline=recognize)}), \
                patch('transcription.QwenBackend', side_effect=AssertionError('Qwen must not run')), \
                patch('audio_speakers.SherpaSpeakerBackend', side_effect=AssertionError('Sherpa must not run')), \
                contextlib.redirect_stdout(io.StringIO()):
            run(dict(profile=profile, input=str(self.audio), work=str(work),
                     sha256=_file_digest(self.audio), title='对话刘元', hotwords=['刘元'],
                     name_corrections={'刘源': '刘元'}))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]['model_path'], profile['asr_model'])
        self.assertEqual(calls[0][1]['hotwords'], ['刘元'])
        document = json.loads((work / 'result.json').read_text())
        cue = document['segments'][0]
        self.assertEqual(cue['text'], '刘元你好。')
        self.assertEqual(cue['original_text'], '刘源你好。')
        self.assertEqual(cue['speaker_scope'], 'chunk')
        self.assertEqual(cue['timing_basis'], 'native_segment')
        self.assertNotIn('words', cue)
        self.assertEqual((cue['start'], cue['end']), (.1, 1.8))
        self.assertEqual(document['provenance']['backend'], 'moss-mlx')
        self.assertEqual(document['provenance']['speaker_method'], 'moss-native-v1')
        self.assertEqual(document['provenance']['language_basis'], 'unknown')

    def test_title_and_names_reach_qwen_and_changed_context_uses_separate_checkpoints(self):
        calls = []
        def recognize(*args, **kwargs):
            calls.append(kwargs)
            return types.SimpleNamespace(text='张元你好。', segments=[dict(text='张元你好。', start=0, end=2, language='Chinese')])
        def align(**kwargs):
            return [types.SimpleNamespace(text='张元你好。', start_time=0, end_time=2)]
        modules = {'mlx_audio': types.ModuleType('mlx_audio'), 'mlx_audio.stt': types.SimpleNamespace(
            load=lambda name: types.SimpleNamespace(generate=recognize if name == self.profile['asr_model'] else align))}
        from audio_pipeline import _file_digest
        request = dict(profile=self.profile, input=str(self.audio), work=str(self.root / 'work'),
                       sha256=_file_digest(self.audio), title='对话张元', hotwords=['张元', '陈旌', '张元'])
        with patch('transcription.probe', return_value={'available': True}), \
                patch('importlib.metadata.version', return_value='authored'), \
                patch.dict('sys.modules', modules), contextlib.redirect_stdout(io.StringIO()):
            run(request)
            run(request)
            run({**request, 'title': '张元访谈第二期'})
            background = dict(platform='xiaoyuzhou', show='技术访谈', publisher='测试作者',
                              description='本期讨论 Manus 和推理系统。')
            run({**request, 'context': background})
            run({**request, 'context': background})
        self.assertEqual(len(calls), 3)
        self.assertIn('名称与拼写：张元、陈旌', calls[0]['system_prompt'])
        self.assertIn('标题：对话张元', calls[0]['system_prompt'])
        self.assertIn('标题：张元访谈第二期', calls[1]['system_prompt'])
        self.assertIn('节目：技术访谈', calls[2]['system_prompt'])
        self.assertIn('简介：本期讨论 Manus 和推理系统。', calls[2]['system_prompt'])
        self.assertEqual(len(list((self.root / 'work').glob('stages/recognition/*'))), 3)

    def test_unenriched_publisher_metadata_uses_the_same_compact_fields(self):
        context = {'platform': 'xiaoyuzhou', 'show': '访谈节目', 'publisher': '公开来源',
                   'published': '今日', 'description': '原始简介\n时间轴：\n00:01 话题'}
        with patch('importlib.metadata.version', return_value='authored'):
            backend = QwenBackend(self.profile, self.root, title='节目标题', context=context)
            enriched = QwenBackend(self.profile, self.root, title='节目标题', context=context,
                                   hotwords=['节目专名'])
            long_description = QwenBackend(self.profile, self.root, context={'description': '甲' * 900})
            empty = QwenBackend(self.profile, self.root)
        prompt = '标题：节目标题\n节目：访谈节目\n简介：原始简介'
        self.assertEqual(backend.hints, {'system_prompt': prompt})
        self.assertEqual(enriched.hints, {'system_prompt': prompt + '\n名称与拼写：节目专名'})
        self.assertEqual(long_description.hints['system_prompt'], '简介：' + '甲' * 800)
        self.assertEqual(empty.hints, {})

    def test_full_media_runs_model_stages_in_order_and_reuses_checkpoints(self):
        from audio_pipeline import _file_digest
        backend = self.backend()
        events = []
        original_release = backend.release
        def release(stage):
            events.append('release-' + stage)
            original_release(stage)
        backend.release = release
        def load(path):
            stage = 'asr' if path == self.profile['asr_model'] else 'aligner'
            self.assertTrue(backend.asr is None and backend.aligner is None)
            events.append(stage)
            if stage == 'asr':
                return types.SimpleNamespace(generate=lambda *args, **kwargs: types.SimpleNamespace(
                    text='你好。', segments=[dict(text='你好。', start=0, end=2, language='Chinese')]))
            return types.SimpleNamespace(generate=lambda **kwargs: [
                types.SimpleNamespace(text='你好', start_time=.1, end_time=1.8)])
        def voices(*args, **kwargs):
            self.assertIsNone(backend.asr)
            self.assertIsNone(backend.aligner)
            events.append('speakers')
            kwargs['progress'](1, 1)
            return []
        profile = {**self.profile, 'segmentation':str(self.audio), 'embedding':str(self.audio)}
        request = dict(profile=profile, input=str(self.audio), work=str(self.root / 'work'),
                       sha256=_file_digest(self.audio), media_duration=2)
        modules = {'mlx_audio':types.ModuleType('mlx_audio'), 'mlx_audio.stt':types.SimpleNamespace(load=load)}
        stdout = io.StringIO()
        with patch('transcription.probe', return_value={'available':True}), \
                patch.dict('sys.modules', modules), patch('audio_speakers.diarize_recording', side_effect=voices), \
                patch('audio_pipeline.prepare_audio', wraps=__import__('audio_pipeline').prepare_audio) as pcm, \
                contextlib.redirect_stdout(stdout):
            run(request, qwen_backend=backend)
            self.assertEqual(pcm.call_count, 1)
            run(request, qwen_backend=backend)
        self.assertEqual(events, ['speakers', 'asr', 'release-asr', 'aligner', 'release-aligner',
                                  'speakers', 'release-asr', 'release-aligner'])
        self.assertIn({'phase':'speakers','chunk':1,'chunks':1}, [json.loads(line) for line in stdout.getvalue().splitlines()])
        self.assertEqual(json.loads((self.root / 'work' / 'result.json').read_text())['media_duration'], 2)

    def test_invalid_vocabulary_is_rejected_before_inference(self):
        for hotwords in ('张元', [''], [42], ['a' * 81], ['a'] * 65):
            with self.assertRaises(ValueError):
                QwenBackend(self.profile, self.root, hotwords=hotwords)

    @unittest.skipUnless(os.name == 'posix' and importlib.util.find_spec('av'), 'PCM cache requires PyAV on POSIX')
    def test_shared_pcm_scanned_once_per_attempt_and_released_only_on_success(self):
        from audio_pipeline import _file_digest, _prepare_audio_local
        with wave.open(str(self.audio), 'wb') as audio:
            audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            audio.writeframes(b'\x01\x00' * 16000)
        sha = _file_digest(self.audio)
        source = self.audio.rename(self.root / (sha + '.media'))
        cache, work = self.root / 'cache', self.root / 'work'
        local, shared = work / 'stages/audio.wav', cache / sha / 'audio.wav'
        profile = {**self.profile, 'segmentation': self.profile['vad_model'], 'embedding': self.profile['vad_model']}
        request = dict(profile=profile, input=str(source), work=str(work), sha256=sha)
        backend = self.authored_backend('你好。')
        with patch.dict(os.environ, COCONUT_PCM_CACHE=str(cache)), \
                patch('transcription.probe', return_value={'available': True}), \
                patch('audio_speakers._acoustic_windows', return_value=[]) as speakers, \
                patch('audio_pipeline._prepare_audio_local', wraps=_prepare_audio_local) as decode, \
                patch('audio_pipeline._file_digest', wraps=_file_digest) as scan, \
                contextlib.redirect_stdout(io.StringIO()):
            with patch.object(backend, 'align_recognition', side_effect=RuntimeError('interrupted')):
                with self.assertRaisesRegex(RuntimeError, 'interrupted'):
                    run(request, qwen_backend=backend)
            self.assertFalse(local.exists())
            self.assertEqual(shared.stat().st_nlink, 1)
            for attempt in (2, 3):
                with patch.object(backend, 'recognize_text', side_effect=AssertionError('lost ASR checkpoint')):
                    run(request, qwen_backend=backend)
                scanned = [call.args[0] for call in scan.call_args_list]
                self.assertEqual(scanned.count(source), attempt)
                self.assertEqual(scanned.count(local), attempt)
                self.assertFalse(local.exists())
                self.assertEqual(shared.stat().st_nlink, 1)
                self.assertEqual(_file_digest(source), sha)
                self.assertTrue((work / 'result.json').exists())
            decode.assert_called_once()
            speakers.assert_called_once()

    def test_reviewed_aliases_correct_word_text_across_units_and_preserve_raw_history(self):
        source = {'segments': [dict(id='one', start=0, end=2, text='刘源你好', speaker='张元', words=[
            dict(word='刘', start=0, end=.2), dict(word='源你好', start=.2, end=2)])]}
        before = copy.deepcopy(source)
        result = correct_verified_names(source, {'刘源': '刘元'})
        cue = result['segments'][0]
        self.assertEqual(cue['text'], '刘元你好')
        self.assertEqual(cue['original_text'], '刘源你好')
        self.assertEqual(''.join(w['word'] for w in cue['words']), cue['text'])
        self.assertEqual([(w['start'], w['end']) for w in cue['words']], [(0, .2), (.2, 2)])
        self.assertEqual(cue['speaker'], '张元')
        self.assertEqual(source, before)
        source['segments'][0]['original_text'] = '此前的原始识别'
        self.assertEqual(correct_verified_names(source, {'刘源': '刘元'})['segments'][0]['original_text'], '此前的原始识别')
        self.assertEqual(correct_verified_names(before, {})['segments'], before['segments'])
        source['segments'][0]['words'].pop()
        with self.assertRaises(ValueError):
            correct_verified_names(source, {'刘源': '刘元'})

    def test_alignment_failure_retries_without_recognizing_again(self):
        asr_calls, align_calls = [], []
        def recognize(*args, **kwargs):
            asr_calls.append(args)
            return types.SimpleNamespace(text='你好，世界。', segments=[dict(text='你好，世界。', start=0, end=2, language='Chinese')])
        def align(**kwargs):
            align_calls.append(kwargs)
            if len(align_calls) == 1:
                raise RuntimeError('authored alignment failure')
            return [types.SimpleNamespace(text='你好', start_time=.1, end_time=.8),
                    types.SimpleNamespace(text='世界', start_time=1, end_time=1.8)]
        modules = {'mlx_audio': types.ModuleType('mlx_audio'), 'mlx_audio.stt': types.SimpleNamespace(load=lambda name: types.SimpleNamespace(generate=recognize if name == self.profile['asr_model'] else align))}
        backend = self.backend()
        with patch.dict('sys.modules', modules), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                backend.recognize(self.audio, request_id='authored')
            result = backend.recognize(self.audio, request_id='authored')
        self.assertEqual(len(asr_calls), 1)
        self.assertEqual(len(align_calls), 2)
        self.assertEqual(align_calls[-1]['audio'].dtype, numpy.float32)
        self.assertEqual(len(align_calls[-1]['audio']), 2*SAMPLE_RATE)
        self.assertFalse(list(self.root.rglob('align-*.wav')))
        self.assertEqual(result['segments'][0]['text'], '你好，世界。')
        self.assertEqual(''.join(w['word'] for w in result['segments'][0]['words']), '你好，世界。')
        self.assertEqual(result['language'], 'zh')

    def test_partial_alignment_never_deletes_text_at_a_chunk_boundary(self):
        raw = {'segments': [dict(start=8.8, end=10.9, text='前文后文', words=[
            dict(start=8.8, end=9.2, word='前'), dict(start=10.5, end=10.9, word='后')])]}
        value = validate_result(raw, 12)
        self.assertNotIn('words', value['segments'][0])
        chunk = AudioChunk(0, 0, 12*SAMPLE_RATE, 0, 10*SAMPLE_RATE)
        self.assertEqual(owned_segments(value, chunk, 20*SAMPLE_RATE)[0]['text'], '前文后文')
        self.assertEqual(raw['segments'][0]['text'], '前文后文')

    def test_bad_context_clock_does_not_block_recognized_core_or_change_raw(self):
        chunk=AudioChunk(1, 0, 10*SAMPLE_RATE, SAMPLE_RATE, 9*SAMPLE_RATE)
        raw=dict(segments=[dict(start=0,end=10,text='前，正文尾。',words=[
            dict(word='前',start=-.08,end=.1),dict(word='正文',start=3,end=6),dict(word='尾',start=9.92,end=10.16)])])
        original=copy.deepcopy(raw)
        kept=validate_result(_without_invalid_context(raw,chunk),10)
        self.assertEqual(kept['discarded_invalid_context_words'],2)
        self.assertEqual(kept['segments'][0]['words'],[dict(word='正文',start=3,end=6,text_start=0,text_end=2)])
        self.assertEqual(raw,original)
        raw['segments'][0]['words'][-1]['start']=8.99
        with self.assertRaises(ValueError): validate_result(_without_invalid_context(raw,chunk),10)
        self.assertIsNone(_without_invalid_context(original,AudioChunk(0,0,10*SAMPLE_RATE,0,10*SAMPLE_RATE)))
        raw['segments'][0]['text']='与词不符'
        self.assertIsNone(_without_invalid_context(raw,chunk))

    def test_bad_owned_word_keeps_text_without_fabricating_a_clock(self):
        from audio_pipeline import InvalidWindowClocks, recognize_window
        from unittest.mock import Mock
        raw = dict(segments=[dict(start=0, end=2, text='保留原话。',
                                  words=[dict(word='保留原话', start=1.2, end=2.2)])])
        backend = Mock()
        backend.recognize.side_effect = InvalidWindowClocks('word outside audio', raw, 2)
        result = recognize_window(backend, self.audio, 'timing', AudioChunk(0, 0, 32000, 0, 32000))
        self.assertEqual(result['segments'][0], dict(start=0, end=2, text='保留原话。',
                         alignment_status='needs_review', timing_basis='audio_chunk'))
        self.assertIn('words', raw['segments'][0])
        raw['segments'][0]['end'] = 3
        with self.assertRaises(ValueError):
            recognize_window(backend, self.audio, 'bad-segment', AudioChunk(0, 0, 32000, 0, 32000))

    def test_generation_limit_redecodes_audio_and_rejects_partial_recovery(self):
        from unittest.mock import Mock
        with wave.open(str(self.audio),'wb') as stream:
            stream.setparams((1,2,SAMPLE_RATE,0,'NONE','not compressed'))
            stream.writeframes(b'\0'*(SAMPLE_RATE*2*8))
        with patch('importlib.metadata.version', return_value='authored'):
            backend = QwenBackend(self.profile, self.root, title='上下文标题')
        segments=[dict(text='你好。',start=0,end=4,language='Chinese'),dict(text='再见。',start=4,end=8,language='Chinese')]
        initial=types.SimpleNamespace(text='不停重复',segments=[],generation_tokens=256)
        backend.asr=Mock()
        backend.asr.generate.side_effect=[initial,types.SimpleNamespace(text='你好。再见。',segments=segments,generation_tokens=12),
                                        initial,types.SimpleNamespace(text='你好。',segments=segments[:1],generation_tokens=12)]
        backend.aligner=Mock()
        backend.aligner.generate.side_effect=lambda **kw:[types.SimpleNamespace(text=kw['text'],start_time=.1,end_time=3.)]
        with patch.dict('sys.modules',{'mlx_audio.stt':types.SimpleNamespace(load=None)}),contextlib.redirect_stdout(io.StringIO()):
            result=backend.recognize(self.audio,request_id='recover')
            with self.assertRaisesRegex(RuntimeError,'partial text discarded'):
                backend.recognize(self.audio,request_id='partial')
        self.assertEqual([segment['text'] for segment in result['segments']],['你好。','再见。'])
        self.assertEqual(result['segments'][1]['words'][0]['start'],4.1)
        self.assertNotIn('chunk_duration',backend.asr.generate.call_args_list[0].kwargs)
        self.assertEqual(backend.asr.generate.call_args_list[0].kwargs['system_prompt'], '标题：上下文标题')
        self.assertEqual(backend.asr.generate.call_args_list[1].kwargs['chunk_duration'],4.)
        self.assertNotIn('system_prompt', backend.asr.generate.call_args_list[1].kwargs)
        self.assertFalse((self.root/'recognition-partial.json').exists())

    def test_only_failed_decodes_trigger_text_retry(self):
        from transcription import _decode_failed
        def output(text, end=8):
            return types.SimpleNamespace(text=text, segments=[dict(start=0, end=end)], generation_tokens=7)
        self.assertFalse(_decode_failed(output('嗯，对对对，这次 OpenAI AI 升级了。'), 256, 8))
        self.assertTrue(_decode_failed(output('啊对，' * 25), 256, 8))
        self.assertTrue(_decode_failed(output('前一半。', 4), 256, 8))

    def test_complete_alignment_crops_exact_source_punctuation_and_spacing(self):
        raw = {'segments': [dict(start=8, end=11, text='Hello, 世界！', words=[
            dict(start=8, end=9, word='Hello'), dict(start=10.5, end=11, word='世界')])]}
        value = validate_result(raw, 12)
        chunk = AudioChunk(0, 0, 12*SAMPLE_RATE, 0, 10*SAMPLE_RATE)
        retained = owned_segments(value, chunk, 20*SAMPLE_RATE)[0]
        self.assertEqual(retained['text'], 'Hello,')
        self.assertEqual(''.join(word['word'] for word in retained['words']), retained['text'])
        self.assertEqual(retained['words'][0]['text_end'], 6)

    def test_bounded_overlap_and_adjacent_zero_words_keep_exact_audio_and_text(self):
        segment = dict(start=0, end=4, text='先也继续。后文。', words=[
            dict(word='先', start=.05, end=.5), dict(word='也', start=.5, end=.5),
            dict(word='继续。', start=.48, end=1), dict(word='后文。', start=2, end=3)])
        normalize_word_clocks(segment)
        self.assertEqual(''.join(word['word'] for word in segment['words']), segment['text'])
        self.assertEqual([(word['start'], word['end']) for word in segment['words']], [(.05, .5), (.5, 1), (2, 3)])
        self.assertEqual(segment['words'][0]['word'], '先也')
        self.assertEqual(segment['words'][-1], dict(word='后文。', start=2, end=3))

    def test_pipeline_writes_canonical_document_with_original_script_and_no_display_conversion(self):
        backend = self.authored_backend('我們寫代碼。')
        from audio_pipeline import _file_digest
        with patch('transcription.probe', return_value={'available': True}), patch('transcription.QwenBackend', return_value=backend), contextlib.redirect_stdout(io.StringIO()):
            run(dict(profile=self.profile, input=str(self.audio), work=str(self.root / 'work'), sha256=_file_digest(self.audio), title='Authored'))
        document = json.loads((self.root / 'work' / 'result.json').read_text())
        self.assertEqual(document['segments'][0]['text'], '我們寫代碼。')
        self.assertEqual(document['provenance']['backend'], 'qwen-mlx')
        self.assertEqual(document['provenance']['review_status'], 'unreviewed')

    def test_word_aligned_sentences_allow_two_voices_in_one_qwen_audio_extent(self):
        from audio_speakers import label_segments
        original = {'start': 0, 'end': 2, 'text': '你好。再见！', 'words': [
            {'start': 0, 'end': 1, 'word': '你好。'},
            {'start': 1, 'end': 2, 'word': '再见！'}]}
        before = copy.deepcopy(original)
        segments = sentence_segments([original])
        label_segments(segments, [dict(start=0, end=1, speaker='a'), dict(start=1, end=2, speaker='b')],
                       {'a': {'speaker_id': 'speaker-0001'}, 'b': {'speaker_id': 'speaker-0002'}})
        self.assertEqual([s['speaker_id'] for s in segments], ['speaker-0001', 'speaker-0002'])
        self.assertEqual(''.join(s['text'] for s in segments), original['text'])
        self.assertEqual([w for s in segments for w in s['words']], original['words'])
        self.assertEqual(original, before)

    def test_sentence_pause_splitting_preserves_spaces_and_keeps_incomplete_alignment_whole(self):
        original = dict(start=0, end=4, text='Hello big world', words=[
            dict(start=0, end=.5, word='Hello '), dict(start=.5, end=1, word='big '),
            dict(start=3, end=4, word='world')])
        split = sentence_segments([original])
        self.assertEqual([s['text'] for s in split], ['Hello big', 'world'])
        for seg in split:
            self.assertEqual(''.join(w['word'] for w in seg['words']), seg['text'])
        partial = {**original, 'words': original['words'][:1]}
        self.assertEqual(sentence_segments([partial]), [partial])
        untimed = dict(start=0, end=4, text='Keep every untimed word.')
        self.assertEqual(sentence_segments([untimed]), [untimed])

    def test_english_sentence_boundaries_rebase_offsets_without_mutating_raw_alignment(self):
        words = [dict(start=0, end=1, word='Hello. ', text_start=0, text_end=7),
                 dict(start=1, end=2, word='Goodbye.', text_start=7, text_end=15)]
        split = sentence_segments([dict(start=0, end=2, text='Hello. Goodbye.', words=words)])
        self.assertEqual([s['text'] for s in split], ['Hello.', 'Goodbye.'])
        self.assertEqual(split[0]['words'][0]['text_end'], 6)
        self.assertEqual(split[1]['words'][0]['text_start'], 0)
        self.assertEqual(split[1]['words'][0]['text_end'], 8)
        self.assertEqual(words[1]['text_start'], 7)

    def test_align_recognition_clamps_eof_tolerance_and_rejects_start_at_eof(self):
        from unittest.mock import Mock
        backend = self.backend()
        backend.aligner = Mock()
        backend.aligner.generate.side_effect = lambda **kw: [
            types.SimpleNamespace(text='Hello', start_time=.1, end_time=1.8)]
        with patch.dict('sys.modules', {'mlx_audio.stt': types.SimpleNamespace(load=None)}):
            result = backend.align_recognition(
                self.audio, {'segments': [dict(start=0., end=2.03, text='Hello', language='English')]},
                2.0, 'eof-clamp', self.root)
            self.assertEqual(len(backend.aligner.generate.call_args.kwargs['audio']), 2 * SAMPLE_RATE)
            self.assertEqual(result['segments'][0]['text'], 'Hello')
            with self.assertRaisesRegex(ValueError, 'Invalid Qwen audio extent'):
                backend.align_recognition(
                    self.audio, {'segments': [dict(start=2.0, end=2.03, text='Hello', language='English')]},
                    2.0, 'eof-empty', self.root)

    def test_fill_blank_extents_accepts_submillisecond_eof_tolerance(self):
        from transcription import _fill_blank_extents
        original = types.SimpleNamespace(segments=[dict(start=0., end=4., text='First.'), dict(start=4., end=8., text='')])
        retry = types.SimpleNamespace(segments=[dict(start=4., end=8.0005, text='Second.')])
        merged = _fill_blank_extents(original, retry, 8.0)
        self.assertEqual([s['text'] for s in merged.segments], ['First.', 'Second.'])

    def test_main_installs_sigterm_handler_for_align_existing(self):
        import signal
        import sys
        import transcription
        request = json.dumps({'operation': 'align_existing', 'input': str(self.audio)}).encode() + b'\n'
        fake_stdin = types.SimpleNamespace(buffer=io.BytesIO(request), fileno=lambda: 0)
        installed = []
        def fake_signal(sig, handler):
            installed.append((sig, handler))
        with patch.object(sys, 'argv', ['transcription.py']), \
                patch.object(sys, 'stdin', fake_stdin), \
                patch.object(signal, 'signal', side_effect=fake_signal), \
                patch('transcription.threading.Thread'), \
                patch('existing_alignment.run_alignment') as run_align:
            transcription.main()
        self.assertEqual(len(installed), 1)
        self.assertEqual(installed[0][0], signal.SIGTERM)
        run_align.assert_called_once()
        self.assertIn('check', run_align.call_args.kwargs)

    def test_configured_speakers_are_checked_without_loading_models(self):
        profile = {**self.profile, 'segmentation': str(self.audio), 'embedding': str(self.audio)}
        with patch('importlib.util.find_spec', return_value=object()):
            self.assertTrue(probe(profile)['speakers'])
            self.assertFalse(probe({**profile, 'embedding': ''})['available'])
            self.assertFalse(probe({**profile, 'embedding': str(self.root / 'absent.onnx')})['available'])
        with patch('importlib.util.find_spec', side_effect=lambda name: None if name == 'sherpa_onnx' else object()):
            self.assertEqual(probe(profile)['code'], 'missing_dependencies')

    def test_invalid_verified_speaker_count_is_rejected(self):
        for count in (True, 0, 33, '2'):
            with patch('transcription.probe', return_value={'available': True}), self.assertRaisesRegex(ValueError, 'speaker count'):
                from audio_pipeline import _file_digest
                run(dict(profile=self.profile, input=str(self.audio), work=str(self.root / 'work'), sha256=_file_digest(self.audio), speaker_count=count))

    def test_qwen_speaker_stage_reuses_recognition_and_acoustic_checkpoints(self):
        from audio_pipeline import SAMPLE_RATE
        calls = {'asr': 0, 'voices': 0}
        def recognized():
            calls['asr'] += 1
        backend = self.authored_backend('你好，再见', [
            dict(start=0,end=.8,word='你好，'), dict(start=1.2,end=2,word='再见')],recognized)
        def acoustic(*args, **kwargs):
            calls['voices'] += 1
            yield [
                {'samples':{0:(3., [1.,0.]), 1:(3., [0.,1.])},
                 'runs':[(0, SAMPLE_RATE, [0]), (SAMPLE_RATE, 2*SAMPLE_RATE, [1])]},
            ]
        from audio_pipeline import _file_digest
        request = dict(profile={**self.profile, 'segmentation': str(self.audio), 'embedding': str(self.audio)},
                       input=str(self.audio), work=str(self.root / 'work'), sha256=_file_digest(self.audio))
        with patch('transcription.probe', return_value={'available': True}), \
                patch('transcription.QwenBackend', return_value=backend), \
                patch.dict('sys.modules', {'sherpa_onnx': types.ModuleType('sherpa_onnx')}), \
                patch('audio_speakers._acoustic_windows', side_effect=acoustic), \
                contextlib.redirect_stdout(io.StringIO()):
            run(request)
            run(request)
        document = json.loads((self.root / 'work' / 'result.json').read_text())
        self.assertEqual(calls, {'asr':1, 'voices':1})
        self.assertEqual([s['speaker_id'] for s in document['segments']], ['speaker-0001', 'speaker-0002'])
        self.assertEqual([s['text'] for s in document['segments']], ['你好，', '再见'])
        self.assertEqual(document['provenance']['speaker_method'], 'recording-acoustic-v1')

    def test_long_pause_and_clean_speaker_handoff_outrank_nearer_breath(self):
        from audio_pipeline import plan_silence_chunks, _silence_chunk_plan
        rate = SAMPLE_RATE
        frames = 500 * rate
        speech = [(round(a*rate), round(b*rate)) for a, b in
                  [(0, 231), (232.5, 235), (235.75, 239.5), (240, 500)]]
        plain, _ = plan_silence_chunks(frames, speech)
        self.assertEqual(plain[0].core_end_frame, round(231.75*rate))
        turns = [dict(start=0, end=235.1, speaker_id='a'), dict(start=235.65, end=500, speaker_id='b')]
        chunks, _, count = _silence_chunk_plan(frames, speech, 240, 5, turns)
        self.assertEqual((chunks[0].core_end_frame, count), (round(235.375*rate), 1))
        for third in ('c', None):
            overlap = turns + [dict(start=234, end=236, speaker_id=third)]
            self.assertEqual(plan_silence_chunks(frames, speech, speaker_turns=overlap)[0], plain)

    def test_vad_gap_requires_core_speech_and_counts_disjoint_gaps_once(self):
        from transcription import _uncovered_speech, _significant_gaps
        rate = SAMPLE_RATE
        chunk = AudioChunk(1, 10*rate, 48*rate, 20*rate, 40*rate)
        speech = [(0, 38*rate)]
        aligned = dict(segments=[dict(words=[dict(start=a, end=b, word='词') for a, b in
                                             [(14, 16), (15, 18), (22, 26)]])])
        gaps = _uncovered_speech(chunk, speech, aligned)
        self.assertEqual(gaps, [(10*rate, 14*rate), (18*rate, 22*rate), (26*rate, 30*rate)])
        self.assertTrue(_significant_gaps(gaps))
        self.assertFalse(_significant_gaps(gaps[:2]))

    def test_vad_gap_recovery_does_not_claim_word_owned_by_neighboring_core(self):
        from transcription import _merge_vad_retry, _QwenWindow, _uncovered_speech

        rate = SAMPLE_RATE
        chunk = AudioChunk(1, 100*rate, 114*rate, 102*rate, 110*rate)
        speech = [(2*rate, 10*rate)]
        window = _QwenWindow(chunk, 'hard-seam', speech, aligned={'segments': []})
        # Both words straddle a hard cut by less than the 50 ms clock
        # tolerance. Their observed midpoints belong to the neighboring cores.
        words = [dict(word='前', start=1.97, end=2.01), dict(word='后', start=9.98, end=10.04)]
        retry = validate_result(dict(segments=[dict(start=0, end=14, text='前后', words=words)]), 14)
        merged = _merge_vad_retry(window, retry, speech)
        self.assertEqual(_uncovered_speech(chunk, speech, merged), speech)
        self.assertEqual(owned_segments(merged, chunk, 120*rate), [])

    def test_retry_subwindows_keep_space_between_inserted_and_retained_english_words(self):
        from transcription import _merge_vad_retry, _QwenWindow

        rate = SAMPLE_RATE
        chunk = AudioChunk(0, 0, 5*rate, 0, 5*rate)
        words = [dict(word='We', start=0, end=1), dict(word='agree', start=1, end=2),
                 dict(word='now', start=4, end=5)]
        first = validate_result(dict(segments=[dict(start=0, end=5, text='We agree now.', words=words)]), 5)
        gap = [(2*rate, 4*rate)]
        window = _QwenWindow(chunk, 'english-splice', gap, aligned=first)
        # Each subwindow is bound to its own text. The left ends at "right"
        # and the right starts at "now." so neither supplies their separator.
        retry = validate_result(dict(segments=[
            dict(start=0, end=4, text='We agree right',
                 words=[*words[:2], dict(word='right', start=2, end=4)]),
            dict(start=4, end=5, text='now.', words=words[2:])]), 5)
        cue, = _merge_vad_retry(window, retry, gap)['segments']
        self.assertEqual(cue['text'], 'We agree right now.')
        self.assertEqual([(w['start'], w['end']) for w in cue['words']], [(0, 1), (1, 2), (2, 4), (4, 5)])
        for word in cue['words']:
            self.assertEqual(cue['text'][word['text_start']:word['text_end']], word['word'])

    def run_gap_fixture(self, name, original, left, right, *, level=2000, original_text=None, first_end=80):
        from audio_pipeline import _file_digest

        rate = SAMPLE_RATE
        speech = [(a*rate, b*rate) for a, b in ((0, 15), (39, 40), (42, 56))]
        samples = numpy.zeros(80 * rate, dtype='<i2')
        for a, b in speech:
            samples[a:b] = level
        with wave.open(str(self.audio), 'wb') as stream:
            stream.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
            stream.writeframes(samples.tobytes())
        # All observations below use the recording clock. The two retry WAVs
        # meet at the centre of the 40–42 s pause, so the aligner sees local time.
        windows = {80: (0, original), 41: (0, left), 39: (41, right)}
        calls = []

        def recognize(waveform, **options):
            self.assertIsInstance(waveform, numpy.ndarray)
            self.assertEqual(waveform.dtype, numpy.float32)
            duration = len(waveform) / rate
            calls.append((duration, options))
            text = ''.join(w for w, _, _ in windows[duration][1])
            if duration == 80 and original_text is not None:
                text = original_text
            end = first_end if duration == 80 else duration
            segments = [dict(start=0, end=end, language='Cantonese', text=text)]
            if end < duration:
                segments.append(dict(start=end, end=duration, language='Cantonese', text=''))
            return types.SimpleNamespace(text=text, segments=segments)

        def align(audio, text, language):
            self.assertEqual(language, 'chinese')
            duration = len(audio) / rate
            origin, words = (0, original) if duration == first_end else windows[duration]
            return [types.SimpleNamespace(text=w, start_time=a-origin, end_time=b-origin)
                    for w, a, b in words]

        def load(model):
            return types.SimpleNamespace(generate=recognize if model == self.profile['asr_model'] else align)

        work = self.root / name
        request = dict(profile=self.profile, input=str(self.audio), work=str(work),
                       sha256=_file_digest(self.audio), title='访谈', hotwords=['专名'])
        with patch('transcription.probe', return_value={'available': True}), \
                patch('importlib.metadata.version', return_value='fixture'), \
                patch.dict('sys.modules', {'mlx_audio.stt': types.SimpleNamespace(load=load)}), \
                patch('audio_vad.speech_evidence', return_value={'speech_frames': speech}), \
                contextlib.redirect_stdout(io.StringIO()):
            run(request)
            run(request)
        document = json.loads((work / 'result.json').read_text())
        self.assertEqual(document['provenance']['chunking']['method'], 'silero-silence-v2')
        for _, options in calls[1:]:
            self.assertEqual(options['system_prompt'], '名称与拼写：专名')
            self.assertNotIn('chunk_duration', options)
        self.assertFalse(list(work.rglob('window.wav')))
        return document, [n for n, _ in calls]

    def test_gap_retry_inserts_middle_and_tail_without_rewriting_anchor_text_or_clocks(self):
        prefix = [('GPT-4o，', 0, 1), ('开场', 1, 2), ('说明。', 2, 3)]
        middle = [('我们', 3, 4), ('实际', 4, 6), ('漏了', 6, 8), ('中间', 8, 10), ('这段话。', 10, 13)]
        resume = [('现在', 13, 14), ('继续？', 14, 15), ('稍后。', 39, 40)]
        final_anchor = [('尾部', 42, 43), ('起点。', 43, 44)]
        tail = [('这是', 44, 47), ('最后的', 47, 50), ('补充', 50, 53), ('证据。', 53, 56)]
        original = prefix + resume + final_anchor
        # Even with a better coverage score the retry mishears the model
        # spelling, changes punctuation, and shifts reliable original clocks.
        left = ([('GPT-4；', 0, .8), ('开场', 1.05, 1.95), ('说明！', 2.02, 2.97)] + middle +
                [('现在', 13.03, 13.98), ('继续。', 14.02, 14.98), ('稍后。', 39, 40)])
        right = [('尾部', 42.02, 42.98), ('起点！', 43.02, 43.98)] + tail
        document, calls = self.run_gap_fixture('recover', original, left, right)
        expected = prefix + middle + resume + final_anchor + tail
        words = [(w['word'], w['start'], w['end']) for s in document['segments'] for w in s['words']]
        self.assertEqual(words, expected)
        self.assertEqual(''.join(c['text'] for c in document['segments']), ''.join(w for w, _, _ in expected))
        metrics = document['provenance']['asr_metrics']
        self.assertEqual(metrics['vad_gap_retry_chunks'], 1)
        self.assertEqual(metrics['vad_gap_recovered_seconds'], 22)
        self.assertFalse(document['provenance']['alignment_warning'])
        self.assertEqual(calls, [80, 41, 39])

    def test_gap_retry_rejects_ambiguous_replay_rewrites_and_failed_decoding(self):
        original = [('OpenAI。', 0, 1), ('稍后。', 39, 40), ('再见。', 42, 43)]
        left, right = original[:2], original[2:]
        # The replay has the right lexical sequence at unrelated times. It
        # appears to cover 20+ more seconds but has no shared audio anchors.
        cases = [
            ('replay', [('OpenAI。', 2, 8), ('稍后。', 9, 15)], [('再见。', 44, 56)]),
            ('rewrite', [('错误。', 0, 15), ('替换。', 39, 40)], [('原句变了。', 42, 56)]),
            ('unchanged', left, right),
            ('repetitive', [('重复' * 25, 0, 15)], right),
            ('weak', left, right),
        ]
        for mode, first, second in cases:
            with self.subTest(mode=mode):
                document, calls = self.run_gap_fixture(mode, original, first, second,
                                                       level=8 if mode == 'weak' else 2000)
                self.assertEqual([(w['word'], w['start'], w['end']) for c in document['segments']
                                  for w in c['words']], original)
                metrics = document['provenance']['asr_metrics']
                self.assertEqual(metrics['vad_gap_retry_chunks'], int(mode != 'weak'))
                self.assertEqual(metrics['vad_gap_recovered_seconds'], 0)
                self.assertEqual(bool(document['provenance']['alignment_warning']), mode != 'weak')
                self.assertEqual(calls, [80] if mode == 'weak' else [80, 41] if mode == 'repetitive' else [80, 41, 39])

    def test_gap_retry_does_not_publish_two_words_on_identical_audio(self):
        prefix = [('开场', 0, 1), ('说明。', 1, 2)]
        resume = [('现在', 13, 14), ('继续。', 14, 15), ('稍后。', 39, 40)]
        tail = [('后续', 42, 49), ('发言。', 49, 56)]
        original = prefix + resume + tail
        repeated = [('补充。', 2, 13)] * 2
        document, _ = self.run_gap_fixture('overlapping-replay', original, prefix + repeated + resume, tail)
        words = [(w['word'], w['start'], w['end']) for s in document['segments'] for w in s['words']]
        self.assertIn(words, [original, prefix + repeated[:1] + resume + tail])
        self.assertLessEqual(''.join(s['text'] for s in document['segments']).count('补充'), 1)

    def test_gap_retry_repairs_zero_length_word_once_without_replacing_its_punctuation(self):
        prefix = [('开场', 0, 1), ('说明，', 1, 2)]
        resume = [('接着', 13, 14), ('讨论。', 14, 15), ('稍后。', 39, 40)]
        tail = [('后续', 42, 49), ('发言。', 49, 56)]
        original = prefix + [('原句？', 7, 7)] + resume + tail
        for a, b in [(6.84, 7.16), (2, 13)]:
            with self.subTest(retry_clock=(a, b)):
                left = prefix + [('原句！', a, b)] + resume
                document, _ = self.run_gap_fixture(f'repair-clock-{a}', original, left, tail)
                text = ''.join(s['text'] for s in document['segments'])
                self.assertEqual(text, ''.join(w for w, _, _ in original))
                words = [(w['word'], w['start'], w['end'])
                         for s in document['segments'] for w in s.get('words', [])]
                self.assertEqual([w for w in words if w[0] != '原句？'], prefix + resume + tail)
                if a == 2:
                    # A two-character word stretched over 11 s cannot
                    # account for the missing speech around the original clock.
                    self.assertNotIn(('原句？', a, b), words)
                    expected_gain = 0
                else:
                    self.assertEqual(words, prefix + [('原句？', a, b)] + resume + tail)
                    expected_gain = .32
                self.assertEqual(document['provenance']['asr_metrics']['vad_gap_recovered_seconds'], expected_gain)

    def test_gap_retry_retains_first_pass_text_without_a_reliable_clock(self):
        left = [('另一种', 0, 15), ('说法。', 39, 40)]
        right = [('不同', 42, 49), ('版本。', 49, 56)]
        document, calls = self.run_gap_fixture('coarse', [], left, right, original_text='原来完整的一句话。')
        self.assertEqual([s['text'] for s in document['segments']], ['原来完整的一句话。'])
        self.assertEqual(document['provenance']['asr_metrics']['vad_gap_recovered_seconds'], 0)
        self.assertTrue(document['provenance']['alignment_warning'])
        self.assertEqual(calls, [80, 41, 39])

    def test_vad_defers_empty_extents_to_word_clocks_and_discards_silent_hallucinations(self):
        original = [('GPT-4o，', 0, 1), ('现在', 1, 2), ('开始。', 2, 3)]
        alternate = [('GPT-4；', 0, .9), ('现在', 1.03, 1.99), ('开始！', 2.01, 2.99)]
        for empty in (False, True):
            with self.subTest(empty=empty):
                initial = [] if empty else original
                new = [('有声', 0 if empty else 3, 8), ('补回。', 8, 15)]
                # The first retry also places a word in the middle of a 24 s
                # stretch of digital silence. The other retry has only silence
                # under its proposed words despite reporting a nonempty extent.
                left = ([] if empty else alternate) + new + [('静音幻听。', 25, 30)]
                right = [('虚构句子。', 64, 70)]
                document, calls = self.run_gap_fixture(f'vad-empty-{empty}', initial, left, right,
                                                       first_end=80 if empty else 3)
                words = [(w['word'], w['start'], w['end']) for c in document['segments'] for w in c['words']]
                self.assertEqual(words, initial + new)
                self.assertEqual(''.join(c['text'] for c in document['segments']),
                                 ''.join(w for w, _, _ in initial + new))
                metrics = document['provenance']['asr_metrics']
                self.assertEqual(metrics['retry_chunks'], 0)
                self.assertEqual(metrics['vad_gap_retry_chunks'], 1)
                self.assertEqual(metrics['vad_gap_recovered_seconds'], 15 if empty else 12)
                self.assertEqual(calls, [80, 41, 39])

    def test_early_retry_without_vad_preserves_recognized_extents_and_only_fills_empty_audio(self):
        from unittest.mock import Mock

        waveform = numpy.full(18*SAMPLE_RATE, .1, dtype='float32')
        first = dict(start=0., end=6., text='GPT-4o，首轮正确。', language='Chinese')
        initial = [first, dict(start=6., end=18., text='')]
        # The 4–9 s rewrite crosses the original boundary and has no word clocks.
        overlap = [dict(start=0., end=4., text='GPT-4。'), dict(start=4., end=9., text='改写且跨界。')]
        for tail_text in ('补回末尾。', ''):
            with self.subTest(tail_text=tail_text):
                backend = self.backend()
                tail = dict(start=9., end=18., text=tail_text)
                backend._generate = Mock(side_effect=[
                    types.SimpleNamespace(text=''.join(s['text'] for s in group), segments=group)
                    for group in (initial, [*overlap, tail])])
                key = f'early-{bool(tail_text)}'
                raw = backend.recognize_text(waveform, 18, key, self.root)
                self.assertEqual(raw['text'], first['text'] + tail_text)
                self.assertEqual([s for s in raw['segments'] if s['text']],
                                 [first, tail] if tail_text else [first])
                stats = raw['asr_observation']
                self.assertFalse(stats['first_pass_invalid_decode'])
                self.assertTrue(stats['retry_attempted'])
                self.assertEqual(stats['retry_recovered'], bool(tail_text))
                if not tail_text:
                    self.assertTrue(raw['alignment_warning'])

    def test_empty_retry_after_eight_audible_seconds_exposes_warning(self):
        from unittest.mock import Mock
        backend = self.backend()
        backend.asr = Mock()
        backend.asr.generate.return_value = types.SimpleNamespace(
            text='', segments=[dict(start=0, end=8, text='')])
        with patch.dict('sys.modules', {'mlx_audio.stt': types.SimpleNamespace(load=None)}):
            raw = backend.recognize_text(numpy.full(8*SAMPLE_RATE, .1, dtype='float32'),
                                         8, 'audible', self.root)
            aligned = backend.align_recognition(self.audio, raw, 8, 'audible', self.root)
        self.assertEqual(aligned['alignment_warning'], raw['alignment_warning'])
        self.assertTrue(raw['asr_observation']['retry_attempted'])
        self.assertFalse(raw['asr_observation']['retry_recovered'])
        self.assertIn('untranscribed', raw['alignment_warning'])

    def test_retry_windows_bound_the_tail_and_reject_repetition_across_windows(self):
        from unittest.mock import Mock
        backend = self.backend()
        backend._generate = Mock()
        durations = []
        def generate(samples, budget, options):
            duration = len(samples) / SAMPLE_RATE
            durations.append(duration)
            text = '重复' * 10
            return types.SimpleNamespace(text=text, segments=[dict(start=0, end=duration, text=text)])
        backend._generate.side_effect = generate
        waveform = numpy.ones(105 * SAMPLE_RATE, dtype='float32')
        speech = [(0, 44*SAMPLE_RATE), (46*SAMPLE_RATE, len(waveform))]
        self.assertIsNone(backend.retry_silence_windows(waveform, speech, 'loop', self.root, lambda: None))
        self.assertEqual(sum(durations), 105)
        self.assertTrue(all(30 <= value <= 60 for value in durations))

    def test_short_micro_gaps_do_not_accumulate_into_full_window_retry(self):
        from transcription import _significant_gaps
        rate = SAMPLE_RATE
        # 120 gaps of 200 ms total 24 s, yet none represents missing speech.
        micro = [(i * rate, i * rate + round(.2 * rate)) for i in range(120)]
        self.assertFalse(_significant_gaps(micro))
        # Real multi-second gaps still trigger both single-gap and cumulative rules.
        self.assertTrue(_significant_gaps([(0, 8 * rate)]))
        self.assertTrue(_significant_gaps([(i * 10 * rate, i * 10 * rate + 2 * rate) for i in range(6)]))

    def test_literal_latin_terms_are_extracted_from_metadata_without_urls_or_duplicates(self):
        context = {'show': 'TechTalk', 'description': '讨论 SGLang、GPT-4o 和 Personal Agent，详见 https://RadixArk.ai/demo。'}
        with patch('importlib.metadata.version', return_value='authored'):
            backend = QwenBackend(self.profile, self.root, title='对谈 RadixArk：AI 与 ChatGPT',
                                  context=context, hotwords=['SGLang', '赵晨阳'])
        prompt = backend.hints['system_prompt']
        self.assertIn('名称与拼写：SGLang、赵晨阳、RadixArk、AI、ChatGPT、TechTalk、GPT-4o、Personal Agent', prompt)
        self.assertNotIn('https://', backend.vocabulary_prompt)
        self.assertNotIn('demo', backend.vocabulary_prompt)

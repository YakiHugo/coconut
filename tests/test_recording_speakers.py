import copy
import unittest

from audio_speakers import _global_clusters, fuse_speakers


class RecordingSpeakerTest(unittest.TestCase):
    def test_late_and_overlapping_voices_keep_distinct_identity(self):
        samples = [(4., [1.,0.]), (4., [1.,0.]), (4., [1.,0.]), (4., [0.,1.]),
                   (.7, [0.,1.]), (.4, [.707,.707])]
        result = _global_clusters(samples, {1:{2},2:{1}}, None, lambda:None)
        self.assertEqual(result[0], result[1])
        self.assertNotEqual(result[1], result[2])
        self.assertEqual(result[3], result[4])
        self.assertNotIn(5, result)

    def test_dense_anchor_groups_merge_before_expected_speaker_limit(self):
        # Each island has more neighbours than the per-anchor search limit.
        samples = ([(2., [1., 0., 0.])] * 13 + [(2., [.8, .6, 0.])] * 13 +
                   [(4., [0., 0., 1.])] * 2)
        labels = _global_clusters(samples, {}, 2, lambda: None)
        self.assertEqual({labels[i] for i in range(26)}, {labels[0]})
        self.assertEqual(labels[26], labels[27])
        self.assertNotEqual(labels[0], labels[26])

        # One simultaneous pair prohibits the whole centroid merge.
        labels = _global_clusters(samples, {0: {13}}, None, lambda: None)
        self.assertEqual(len({labels[0], labels[13], labels[26]}), 3)

    def test_continuity_reaches_back_across_several_unembedded_windows(self):
        samples = [(.4, None)] * 3 + [(4., [1., 0.])]
        continuity = {0: {1}, 1: {2}, 2: {3}}
        labels = _global_clusters(samples, {}, None, lambda: None, continuity)
        self.assertEqual(labels, dict.fromkeys(range(4), 'speaker-0001'))
        labels = _global_clusters(samples, {0: {2}}, None, lambda: None, continuity)
        self.assertEqual(set(labels), {1, 2, 3})

    def test_conflicting_lanes_bid_by_confidence_and_reconsider_remaining_voice(self):
        anchors = [(4., [1., 0.]), (4., [0., 1.])]
        weaker, stronger = (.4, [.75, .6614]), (.4, [1., 0.])
        for first, second in ((weaker, stronger), (stronger, weaker)):
            samples = [*anchors, first, second]
            labels = _global_clusters(samples, {2: {3}}, None, lambda: None)
            self.assertEqual(labels[samples.index(stronger)], labels[0])
            self.assertEqual(labels[samples.index(weaker)], labels[1])

    def test_identical_conflicting_lanes_stay_unresolved(self):
        samples = [(4., [1., 0.]), (.4, [1., 0.]), (.4, [1., 0.])]
        self.assertEqual(_global_clusters(samples, {1: {2}}, None, lambda: None),
                         {0: 'speaker-0001'})

    def test_short_reply_needs_one_voice_over_each_spoken_word(self):
        cue = dict(id='q', start=0, end=4, text='Oh yes!',
                   words=[dict(word='Oh ', start=1., end=2.),
                          dict(word='yes!', start=2., end=3.)])
        turns = [dict(start=1.25, end=2.75, speaker_id='speaker-0001')]
        self.assertEqual(fuse_speakers([cue], turns)[0]['speaker_id'], 'speaker-0001')
        single = {**cue, 'text': 'yes!', 'words': cue['words'][1:]}
        self.assertEqual(fuse_speakers([single], turns)[0]['speaker_id'], 'speaker-0001')
        partial = [dict(start=1.5, end=2.75, speaker_id='speaker-0001')]
        self.assertIsNone(fuse_speakers([cue], partial, split=False)[0]['speaker_id'])
        self.assertIsNone(fuse_speakers([cue], partial * 2, split=False)[0]['speaker_id'])
        with_competitor = turns + [dict(start=2.3, end=2.5, speaker_id=None)]
        self.assertIsNone(fuse_speakers([cue], with_competitor, split=False)[0]['speaker_id'])

    def test_only_safe_transition_splits_and_preserves_all_text(self):
        turns = [dict(start=0,end=1,speaker_id='speaker-0001'),
                 dict(start=1,end=2,speaker_id='speaker-0002')]
        cue = dict(id='q',start=0,end=2,text='午餐，到了',words=[
            dict(word='午餐，',start=0,end=1),dict(word='到了',start=1,end=2)])
        before = copy.deepcopy(cue)
        result = fuse_speakers([cue],turns)
        self.assertEqual([c['speaker_id'] for c in result], ['speaker-0001','speaker-0002'])
        self.assertEqual(''.join(c['text'] for c in result),cue['text'])
        self.assertEqual(cue,before)
        cue['text'] = '午餐到了'
        cue['words'][0]['word'] = '午餐'
        self.assertIsNone(fuse_speakers([cue],turns)[0]['speaker_id'])

    def test_one_window_cannot_establish_an_extra_person_in_a_long_recording(self):
        samples = [(7., [1., 0.]) for _ in range(5)] + [(8., [0., 1.])]
        labels = _global_clusters(samples, {}, None, lambda: None)
        self.assertEqual(len(set(labels.values())), 1)
        self.assertNotIn(5, labels)

    def test_english_space_keeps_a_real_pause_available_for_a_speaker_change(self):
        turns = [dict(start=0, end=.8, speaker_id='speaker-0001'),
                 dict(start=1.1, end=2, speaker_id='speaker-0002')]
        words = [dict(word=' Yes ', start=0, end=.8, text_start=0, text_end=5),
                 dict(word=' Under', start=1.1, end=1.5, text_start=5, text_end=11),
                 dict(word='stood ', start=1.5, end=2, text_start=11, text_end=17)]
        cue = dict(id='q', start=0, end=2, text=' Yes  Understood ', words=words)
        before = copy.deepcopy(cue)
        result = fuse_speakers([cue], turns)
        self.assertEqual([c['speaker_id'] for c in result], ['speaker-0001', 'speaker-0002'])
        self.assertEqual([c['text'] for c in result], ['Yes', 'Understood'])
        self.assertEqual(cue, before)
        for part in result:
            offset = 0
            for word in part['words']:
                self.assertEqual(word['text_start'], offset)
                offset += len(word['word'])
                self.assertEqual(word['text_end'], offset)
                self.assertEqual(part['text'][word['text_start']:offset], word['word'])
            self.assertEqual(offset, len(part['text']))

    def test_ascii_quote_can_close_a_timed_sentence(self):
        from transcription import sentence_segments

        words = [dict(word='"Yes." ', start=0, end=.8), dict(word='Understood.', start=1.1, end=2)]
        cue = dict(start=0, end=2, text='"Yes." Understood.', words=words)
        split = sentence_segments([cue])
        self.assertEqual([c['text'] for c in split], ['"Yes."', 'Understood.'])
        for seg in split:
            self.assertEqual(''.join(w['word'] for w in seg['words']), seg['text'])

    def test_fuse_speakers_guards_whitespace_slice_and_clamps_bounds(self):
        turns = [dict(start=0, end=.9, speaker_id='speaker-0001'),
                 dict(start=1.1, end=2., speaker_id='speaker-0002')]
        words = [dict(word='Hi.', start=.0, end=.8),
                 dict(word='   ', start=.9, end=1.0),
                 dict(word='Bye.', start=1.2, end=2.03)]
        cue = dict(id='q', start=.85, end=1.15, text='Hi.   Bye.', words=words)
        result = fuse_speakers([cue], turns)
        for part in result:
            self.assertLessEqual(part['start'], part['end'])
            self.assertTrue(part['words'])
            self.assertEqual(''.join(w['word'] for w in part['words']), part['text'])

    def test_sherpa_analyze_rejects_non_mono_or_non_pcm16_wav(self):
        import tempfile, wave
        from pathlib import Path
        from audio_speakers import SherpaSpeakerBackend
        backend = object.__new__(SherpaSpeakerBackend)
        with tempfile.TemporaryDirectory() as tmp:
            stereo = Path(tmp) / 'stereo.wav'
            with wave.open(str(stereo), 'wb') as stream:
                stream.setparams((2, 2, 16000, 0, 'NONE', 'not compressed'))
                stream.writeframes(b'\0' * 1600 * 4)
            with self.assertRaisesRegex(ValueError, 'mono PCM16'):
                backend.analyze(stereo)
            empty = Path(tmp) / 'empty.wav'
            with wave.open(str(empty), 'wb') as stream:
                stream.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            with self.assertRaisesRegex(ValueError, 'mono PCM16'):
                backend.analyze(empty)

    def test_acoustic_windows_share_a_wav_handle_and_reuse_activity_cache(self):
        import json
        import sys
        import tempfile
        import wave
        from pathlib import Path
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        import numpy as np
        from audio_speakers import _acoustic_windows

        session = Mock()
        session.get_modelmeta.return_value.custom_metadata_map = dict(
            model_type='pyannote-segmentation-3.0', num_classes='7', sample_rate='16000',
            window_size='1600', receptive_field_shift='160', receptive_field_size='320')
        session.get_inputs.return_value = [SimpleNamespace(name='pcm')]
        session.run.return_value = [np.zeros((1, 10, 7), dtype=np.float32)]
        ort = SimpleNamespace(SessionOptions=SimpleNamespace, InferenceSession=Mock(return_value=session))
        samples = np.arange(4000, dtype='<i2')
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            audio = directory / 'audio.wav'
            with wave.open(str(audio), 'wb') as wav:
                wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                wav.writeframes(samples.tobytes())
            args = (audio, directory, 'segment', 'embed', lambda: None, lambda i, n: None)
            with patch.dict(sys.modules, {'onnxruntime': ort, 'sherpa_onnx': Mock()}):
                with patch.object(wave, 'open', wraps=wave.open) as opened:
                    blocks = list(_acoustic_windows(*args))
                opened.assert_called_once_with(str(audio), 'rb')
                self.assertEqual(len(blocks[0]), 4)
                for call, origin in zip(session.run.call_args_list, (0, 1120, 2400, 2400), strict=True):
                    np.testing.assert_array_equal(call.args[1]['pcm'][0, 0],
                                                  samples[origin:origin + 1600] / 32768.)
                self.assertEqual(list(_acoustic_windows(*args)), blocks)
                self.assertEqual(session.run.call_count, 4)
            cached = json.loads((directory / 'activity-00000.json').read_text())
            self.assertEqual(cached, {'windows': blocks[0]})

    def test_activity_smoothing_preserves_observed_overlap_and_never_invents_it(self):
        from audio_speakers import _stable_activity

        activity = [(0, 20, (0,)), (20, 29, (1,)), (29, 40, (0,)),
                    (45, 65, (0,)), (65, 85, (0, 1)), (85, 105, (1,))]
        result = list(_stable_activity(activity, 0, 105, 100))
        self.assertEqual([span for span in result if len(span[2]) == 2], [(65, 85, (0, 1))])
        self.assertIn((29, 65, (0,)), result)

    def test_acoustic_windows_batch_dynamic_onnx_inputs_with_identical_results(self):
        import sys
        import tempfile
        import wave
        from pathlib import Path
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        import numpy as np
        from audio_speakers import _acoustic_windows

        def run_with_shape(shape):
            session = Mock()
            session.get_modelmeta.return_value.custom_metadata_map = dict(
                model_type='pyannote-segmentation-3.0', num_classes='7', sample_rate='16000',
                window_size='1600', receptive_field_shift='160', receptive_field_size='320')
            session.get_inputs.return_value = [SimpleNamespace(name='pcm', shape=shape)]
            def infer(_out, feed):
                batch = feed['pcm']
                out = np.zeros((batch.shape[0], 10, 7), dtype=np.float32)
                out[:, :, 1] = 1.0
                return [out]
            session.run.side_effect = infer
            ort = SimpleNamespace(SessionOptions=SimpleNamespace, InferenceSession=Mock(return_value=session))
            samples = np.arange(12000, dtype='<i2')
            with tempfile.TemporaryDirectory() as directory:
                directory = Path(directory)
                audio = directory / 'audio.wav'
                with wave.open(str(audio), 'wb') as wav:
                    wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                    wav.writeframes(samples.tobytes())
                with patch.dict(sys.modules, {'onnxruntime': ort, 'sherpa_onnx': Mock()}):
                    blocks = list(_acoustic_windows(audio, directory, 'segment', 'embed', lambda: None, lambda i, n: None))
            return blocks, session.run.call_count

        dynamic_blocks, dynamic_calls = run_with_shape(['N', 1, 'T'])
        fixed_blocks, fixed_calls = run_with_shape([1, 1, 1600])
        self.assertEqual(dynamic_blocks, fixed_blocks)
        self.assertEqual(fixed_calls, 10)
        self.assertEqual(dynamic_calls, 2)

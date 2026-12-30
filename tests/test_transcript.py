import unittest
from transcript import make_document, to_markdown, source_link

class TranscriptTests(unittest.TestCase):
    def test_timestamps_and_speaker_survive_export(self):
        d = make_document({'segments':[{'start':61.5,'end':64,'text':' 原话 ','speaker':'SPEAKER_00'}]},'访谈','https://www.youtube.com/watch?v=abc&t=9')
        self.assertEqual(d['segments'][0]['start'],61.5)
        self.assertIn('[01:01](https://www.youtube.com/watch?v=abc&t=61)',to_markdown(d))
        self.assertIn('SPEAKER_00',to_markdown(d))
    def test_invalid_timestamps_do_not_silently_corrupt_links(self):
        for start,end in [(-1,2),(3,2),(float('nan'),4)]:
            with self.assertRaises(ValueError):make_document({'segments':[{'start':start,'end':end,'text':'x'}]},'x','')
    def test_no_script_url(self):
        self.assertEqual(source_link('javascript:alert(1)',2),'')
    def test_bilibili_preserves_part(self):
        self.assertEqual(source_link('https://www.bilibili.com/video/BVabc?p=2',12),'https://www.bilibili.com/video/BVabc?p=2&t=12')

    def test_x_source_timestamps_preserve_post_and_tracking_query(self):
        self.assertEqual(source_link('https://x.com/example/status/123?s=20&t=9#old',251.9), 'https://x.com/example/status/123?s=20&t=251')
        for url in ['https://x.com/example', 'https://x.com/example/status/nope', 'http://x.com/example/status/123', 'https://user@x.com/example/status/123', 'https://x.com:8443/example/status/123']:
            with self.subTest(url=url): self.assertEqual(source_link(url,0), '')

    def test_make_document_trims_and_rebases_word_edges_with_segment_text(self):
        words = [{'word': ' Hello ', 'start': 0, 'end': 1, 'text_start': 0, 'text_end': 7},
                 {'word': 'world ', 'start': 1, 'end': 2, 'text_start': 7, 'text_end': 13}]
        doc = make_document({'segments': [{'start': 0, 'end': 2, 'text': ' Hello world ', 'words': words}]}, 'T', '')
        cue = doc['segments'][0]
        self.assertEqual(cue['text'], 'Hello world')
        self.assertEqual(''.join(w['word'] for w in cue['words']), cue['text'])
        self.assertEqual([(w['text_start'], w['text_end']) for w in cue['words']], [(0, 6), (6, 11)])
        # Caller input must not be mutated.
        self.assertEqual(words[0]['word'], ' Hello ')
        self.assertEqual(words[1]['text_end'], 13)

if __name__=='__main__':unittest.main()

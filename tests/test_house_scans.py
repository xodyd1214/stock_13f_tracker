import hashlib
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import congress_house
import house_scans


class HouseScanTests(unittest.TestCase):
    def test_none_disclosed_requires_matched_id_and_schedule_a(self):
        def extract(identity, section):
            lines = [f'Filing ID #{identity}', f'S\x00\x00 {section}: Assets', 'None disclosed.', 'S\x00\x00 B: Transactions']
            words = [{'text': line, 'top': i * 10, 'x0': 0} for i, line in enumerate(lines)]
            page = SimpleNamespace(chars=[1], extract_words=lambda: words, close=lambda: None)
            filing = {'kind': 'annual', 'id': '12345'}
            with patch('pdfplumber.open') as opener:
                opener.return_value.__enter__.return_value.pages = [page]
                return congress_house.extract_rows(b'fixture', filing)
        self.assertEqual(extract('12345', 'A'), ([], True))
        self.assertEqual(extract('12346', 'A'), ([], False))
        self.assertEqual(extract('12345', 'C'), ([], False))

    def test_reviewed_transcriptions_require_matching_source_and_index(self):
        for doc_id, review in house_scans.reviews().items():
            with self.subTest(doc_id=doc_id):
                filing = {key: review[key] for key in ('year', 'kind', 'filed', 'district')}
                filing['id'] = doc_id
                self.assertIsNone(house_scans.reviewed_rows(filing, '0' * 64))
                self.assertIsNone(house_scans.reviewed_rows(dict(filing, district='ZZ99'), review['sha256']))
                rows, reason = house_scans.reviewed_rows(filing, review['sha256'])
                self.assertEqual(len(rows), len(review['positions']))
                self.assertEqual(bool(rows), reason in {'reviewed', 'partial'})
                for row in rows:
                    self.assertGreater(row['sourcePage'], 0)
                    self.assertRegex(row['value'], '^' + congress_house.VALUE + '$')
                    self.assertNotIn('shares', row)
                    if filing['kind'] == 'ptr':
                        self.assertLessEqual(row['traded'], filing['filed'])
                        self.assertIn(row['action'], congress_house.ACTIONS)
                    else:
                        self.assertNotIn('traded', row)
                        self.assertNotIn('action', row)

    def test_recognition_is_partial_and_failed_ocr_is_not_a_zero(self):
        pdf = SimpleNamespace(pages=[SimpleNamespace(width=792, height=612)] * 2)
        filing = {'kind': 'ptr', 'id': '98765'}
        with patch('house_scans._ocr_rows', return_value=[{'asset': 'Example'}]):
            rows, parsed = house_scans.scan_rows(b'paper', pdf, filing)
            self.assertTrue(parsed)
            self.assertTrue(filing['partial'])
            self.assertEqual(filing['sourceSha256'], hashlib.sha256(b'paper').hexdigest())
            self.assertEqual(filing['extraction'], 'ocr')
        with patch('house_scans._ocr_rows', side_effect=ImportError()):
            pending = {'kind': 'ptr', 'id': '98765'}
            self.assertEqual(house_scans.scan_rows(b'paper', pdf, pending), ([], False))
            self.assertEqual(pending['extraction'], 'ocr_unavailable')

    def test_no_checkbox_guessing(self):
        # Purchase, sale, exchange, capital gain, partial, 2 dates, amounts A-G.
        counts = [65, 0, 0, 0, 0, 390, 500, 61, 0, 0, 0, 0, 0, 0]
        self.assertEqual(house_scans._marks(counts), ('P', 'A'))
        counts[4] = 63
        self.assertIsNone(house_scans._marks(counts))
        counts[1] = 66
        self.assertIsNone(house_scans._marks(counts))
        counts[0] = 0
        self.assertEqual(house_scans._marks(counts), ('S (partial)', 'A'))
        counts[8] = 72
        self.assertIsNone(house_scans._marks(counts))
        counts[7] = 0
        self.assertEqual(house_scans._marks(counts), ('S (partial)', 'B'))

    def test_reject_misread_dates_and_low_confidence(self):
        self.assertEqual(house_scans._transaction_date('11/10/26', '12/02/26', '2026-12-10'), '2026-11-10')
        for trade in ('12/10/26', '02/29/26', '9/10/26', '09/10/96'):
            self.assertIsNone(house_scans._transaction_date(trade, '12/02/26', '2026-12-10'))
        with patch('house_scans._read', side_effect=[('11/10/26', 93), ('12/10/26', 92)]):
            self.assertFalse(house_scans._consensus(None, None, 85))
        with patch('house_scans._read', side_effect=[('SP', 93), ('SP', 23)]):
            self.assertFalse(house_scans._consensus(None, None, 55))

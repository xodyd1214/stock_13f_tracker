from datetime import datetime
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import congress_house
from congress_house import add_row, source_url


class CongressHouseTests(unittest.TestCase):
    def test_refresh_retries_previously_missing_pdf_and_keeps_parsed_cache(self):
        class FixedDateTime(datetime):
            @classmethod
            def now(cls, tz):
                return cls(2026, 11, 29, tzinfo=tz)

        annual = {"id": "10075701", "kind": "annual", "year": 2026, "filed": "2026-05-15",
                  "name": "Annual Filer", "district": "PA01"}
        ptr = {"id": "20036848", "kind": "ptr", "year": 2026, "filed": "2026-11-24",
               "name": "Daniel Meuser", "district": "PA09"}
        sale = {"asset": "NVIDIA Corporation", "ticker": "NVDA", "assetType": "ST",
                "owner": "SP", "value": "$1,001 - $15,000", "traded": "2026-10-27",
                "action": "S (partial)", "status": "New"}
        pdf_statuses = iter([404, 200])
        pdf_attempts = []

        def download(url, timeout):
            response = congress_house.requests.Response()
            response.url = url
            if url == source_url(ptr):
                response.status_code = next(pdf_statuses)
            else:
                response.status_code = 200
            if url.endswith(".pdf"):
                pdf_attempts.append((url, response.status_code))
            response._content = b"fixture"
            return response

        session = MagicMock()
        session.__enter__.return_value.get.side_effect = download
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "house.json"
            with patch.multiple(congress_house, OUTPUT=output, datetime=FixedDateTime), \
                    patch.object(congress_house.requests, "Session", return_value=session), \
                    patch.object(congress_house, "read_index", side_effect=lambda _, year:
                                 [dict(annual), dict(ptr)] if year == 2026 else []), \
                    patch.object(congress_house, "extract_rows", side_effect=lambda _, filing:
                                 ([sale], True) if filing["kind"] == "ptr" else ([], True)), \
                    patch.object(congress_house.time, "sleep"):
                congress_house.refresh()
                self.assertFalse(json.loads(output.read_text())["filings"][0]["parsed"])
                congress_house.refresh()
                recovered = json.loads(output.read_text())["filings"][0]
                self.assertTrue(recovered["parsed"])
                self.assertEqual(recovered["rows"], [sale])
                congress_house.refresh()
        self.assertCountEqual(pdf_attempts, [(source_url(ptr), 404), (source_url(ptr), 200), (source_url(annual), 200)])

    def test_preserves_owner_asset_type_and_reported_band(self):
        rows = []
        filing = {"kind": "ptr", "filed": "2026-11-05", "year": 2026, "id": "20035662"}
        record = {
            "asset": "Brokerage Account ⇒ NVIDIA Corporation - Common Stock (NVDA) [OP]",
            "owner": "SP", "value": "$1,001 -\n$15,000", "traded": "09/25/2026",
            "action": "S (partial)", "status": "Amended",
        }
        add_row(rows, record, filing)
        self.assertEqual(rows, [{
            "asset": "NVIDIA Corporation - Common Stock", "ticker": "NVDA",
            "assetType": "OP", "owner": "SP", "value": "$1,001 - $15,000",
            "traded": "2026-09-25", "action": "S (partial)", "status": "Amended",
        }])
        self.assertTrue(source_url(filing).endswith("/ptr-pdfs/2026/20035662.pdf"))

    def test_skips_ambiguous_values_and_assets_outside_scope(self):
        rows = []
        filing = {"kind": "annual", "year": 2025, "id": "10075701"}
        add_row(rows, {"asset": "Bank CD [BA]", "owner": "", "value": "$1,001 - $15,000"}, filing)
        add_row(rows, {"asset": "Broadcom (AVGO) [ST]", "owner": "", "value": "$5,000,001 -"}, filing)
        self.assertEqual(rows, [])
        self.assertTrue(source_url(filing).endswith("/financial-pdfs/2025/10075701.pdf"))

    def test_shares_require_an_explicit_quantity_for_the_matching_trade(self):
        filing = {"kind": "ptr", "filed": "2026-08-21"}
        record = {
            "asset": "Bloom Energy (BE) [ST]", "owner": "SP", "value": "$1,000,001 - $5,000,000",
            "traded": "07/24/2026", "action": "P", "status": "New",
        }
        for asset, action, notes, expected in (
            ("[ST]", "P", ["Purchased 10,000 shares."], "10000"),
            ("[ST]", "S (partial)", ["Sold 0.25 shares."], "0.25"),
            ("[EF]", "S", ["Sale of 1 share."], "1"),
            ("[OP]", "P", ["Purchased 10,000 shares."], None),
            ("[ST]", "P", ["Sold 10,000 shares."], None),
            ("[ST]", "P", ["Purchased 100 call options."], None),
            ("[ST]", "P", ["Purchased 10,000 shares.", "Shares: 5,000"], None),
            ("[ST]", "P", ["Owns 10,000 shares.", "Purchased 10 to 20 shares."], None),
            ("[ST]", "P", [], None),
        ):
            with self.subTest(asset=asset, action=action, notes=notes):
                rows = []
                add_row(rows, {**record, "asset": f"Bloom Energy (BE) {asset}", "action": action, "notes": notes}, filing)
                self.assertEqual(rows[0].get("shares"), expected)

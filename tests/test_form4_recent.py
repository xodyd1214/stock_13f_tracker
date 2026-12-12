from datetime import date
import gzip
import json
import unittest

from sec_form4_recent import INDEX_HEADER, collect, filing_path, validate_recent_snapshot


BUY = "0000001000-26-000001"
AMENDED = "0000001000-26-000002"
SECOND = "0000001000-26-000003"
FUND = "0000001001-26-000004"
AMENDMENT = "0000001000-26-000005"
QUARTER_PATH = "/Archives/edgar/full-index/2026/QTR4/master.gz"


def submission(accession, filed, *, form="4", issuer="1000", owner="Sample Director", file_number="001-456"):
    purchase = """<nonDerivativeTable><nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-11-03-05:00</value></transactionDate>
      <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>100</value></transactionShares>
        <transactionPricePerShare><value>7.25</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
    </nonDerivativeTransaction></nonDerivativeTable>"""
    payload = purchase if form == "4" else "<dateOfOriginalSubmission>2026-11-04</dateOfOriginalSubmission>"
    return f"""<SEC-DOCUMENT>
ACCESSION NUMBER: {accession}
CONFORMED SUBMISSION TYPE: {form}
FILED AS OF DATE: {filed}
SEC FILE NUMBER: {file_number}
<DOCUMENT>
<TYPE>{form}
<XML><ownershipDocument>
  <documentType>{form}</documentType>
  <issuer><issuerCik>{issuer}</issuerCik><issuerName>Example Company</issuerName>
    <issuerTradingSymbol>EX</issuerTradingSymbol></issuer>
  <reportingOwner>
    <reportingOwnerId><rptOwnerName>{owner}</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isDirector>1</isDirector></reportingOwnerRelationship>
  </reportingOwner>
  {payload}
</ownershipDocument></XML>
</DOCUMENT>""".encode()


class RecentForm4Tests(unittest.TestCase):
    def setUp(self):
        prefix = "/Archives/edgar/daily-index/2026/QTR4/"
        self.directory = prefix + "index.json"
        self.first = prefix + "master.20261104.idx"
        self.second = prefix + "master.20261105.idx"
        self.responses = {
            "/files/company_tickers_exchange.json": json.dumps({
                "fields": ["cik", "name", "ticker", "exchange"],
                "data": [[i, f"Issuer {i}", f"T{i}", "NYSE"] for i in range(1000, 2000)],
            }).encode(),
            self.directory: json.dumps({"directory": {"item": [
                {"name": "master.20261104.idx"}, {"name": "master.20261105.idx"}
            ]}}).encode(),
            self.first: (INDEX_HEADER + "\n" + "\n".join([
                f"1000|Issuer|4|20261104|edgar/data/1000/{AMENDED}.txt",
                f"1002|Reporting owner|4|20261104|edgar/data/1002/{AMENDED}.txt",
                f"1000|Issuer|4|20261104|edgar/data/1000/{SECOND}.txt",
                f"1001|Fund|4|20261104|edgar/data/1001/{FUND}.txt",
            ])).encode(),
            self.second: (INDEX_HEADER + "\n" + "\n".join([
                f"1000|Issuer|4/A|20261105|edgar/data/1000/{AMENDMENT}.txt",
                f"1000|Issuer|4|20261105|edgar/data/1000/{BUY}.txt",
            ])).encode(),
            filing_path("1000", AMENDED) + ".txt": submission(AMENDED, "20261104"),
            filing_path("1000", SECOND) + ".txt": submission(SECOND, "20261104", owner="Another Director"),
            filing_path("1001", FUND) + ".txt": submission(FUND, "20261104", issuer="1001", file_number="811-12345"),
            filing_path("1000", AMENDMENT) + ".txt": submission(AMENDMENT, "20261105", form="4/A"),
            filing_path("1000", BUY) + ".txt": submission(BUY, "20261105"),
        }
        self.calls = []
        self.use_quarter(f"1000|Issuer|4|2026-11-04|edgar/data/1000/{AMENDED}.txt",
                         f"1000|Issuer|4|2026-11-04|edgar/data/1000/{SECOND}.txt",
                         f"1000|Issuer|4|2026-11-05|edgar/data/1000/{BUY}.txt")

    def get(self, path):
        self.calls.append(path)
        return self.responses[path]

    def use_quarter(self, *rows, updated="November 6, 2026"):
        index = "\n".join([f"Last Data Received: {updated}",
                           "CIK|Company Name|Form Type|Date Filed|Filename", *rows])
        self.responses[QUARTER_PATH] = gzip.compress(index.encode())

    def test_replay_deduplicates_issuer_and_reporter_and_withholds_amended_and_fund_rows(self):
        result = collect(self.get, date(2026, 11, 5))
        self.assertEqual(result["verifiedFilings"], 5)
        self.assertEqual(result["coverage"]["through"], "2026-11-05")
        self.assertEqual([row["accessionNumber"] for row in result["transactions"]], [BUY, SECOND])
        self.assertTrue(all(row["transDate"] == "2026-11-03" for row in result["transactions"]))
        self.assertNotIn(filing_path("1002", AMENDED) + ".txt", self.calls)

        self.calls.clear()
        self.assertEqual(collect(self.get, date(2026, 11, 5), result), result)
        self.assertFalse(any(path.endswith(".txt") for path in self.calls))

        result["transactions"] = []
        with self.assertRaisesRegex(ValueError, "Invalid reconciled"):
            validate_recent_snapshot(result)

    def test_effective_date_must_match_rebuilt_index_and_controls_amendments(self):
        self.responses[filing_path("1000", BUY) + ".txt"] = submission(BUY, "20261104")
        self.use_quarter(f"1000|Issuer|4|2026-11-04|edgar/data/1000/{BUY}.txt",
                         f"1002|Reporter|4|2026-11-04|edgar/data/1002/{BUY}.txt")
        result = collect(self.get, date(2026, 11, 5))
        # The existing 4/A covers this owner on Nov 4, not Nov 5.
        self.assertEqual(result["days"][-1]["purchases"][0]["filingDate"], "2026-11-04")
        self.assertEqual([row["accessionNumber"] for row in result["transactions"]], [SECOND])
        self.assertEqual(self.calls.count(QUARTER_PATH), 1)

    def test_corrected_rows_leave_the_window_even_when_index_day_is_cached(self):
        self.use_quarter(f"1000|Issuer|4|2026-11-04|edgar/data/1000/{BUY}.txt")
        self.responses[filing_path("1000", BUY) + ".txt"] = submission(BUY, "20261104", owner="Other")
        initial = collect(self.get, date(2026, 11, 5))
        self.assertIn(BUY, [row["accessionNumber"] for row in initial["transactions"]])
        directory = json.loads(self.responses[self.directory])
        directory["directory"]["item"].append({"name": "master.20261204.idx"})
        self.responses[self.directory] = json.dumps(directory).encode()
        self.responses[self.first.replace("20261104", "20261204")] = (INDEX_HEADER + "\n").encode()
        self.calls.clear()
        rolled = collect(self.get, date(2026, 12, 4), initial)
        self.assertEqual(rolled["coverage"]["from"], "2026-11-05")
        self.assertEqual(rolled["transactions"], [])
        self.assertEqual(rolled["days"][0]["purchases"], [])
        self.assertFalse(any(path.endswith(".txt") for path in self.calls))
        validate_recent_snapshot(initial)

    def test_rebuilt_index_corrects_a_cached_purchase_without_daily_index_changes(self):
        initial = collect(self.get, date(2026, 11, 5))
        self.use_quarter(f"1000|Issuer|4|2026-11-04|edgar/data/1000/{AMENDED}.txt",
                         f"1000|Issuer|4|2026-11-04|edgar/data/1000/{SECOND}.txt",
                         f"1000|Issuer|4|2026-11-04|edgar/data/1000/{BUY}.txt")
        with self.assertRaisesRegex(ValueError, "still disagree"):
            collect(self.get, date(2026, 11, 5), initial)
        self.responses[filing_path("1000", BUY) + ".txt"] = submission(BUY, "20261104")
        self.calls.clear()
        result = collect(self.get, date(2026, 11, 5), initial)
        self.assertEqual(result["days"][-1]["purchases"][0]["filingDate"], "2026-11-04")
        self.assertEqual([row["accessionNumber"] for row in result["transactions"]], [SECOND])
        self.assertNotIn(filing_path("1000", SECOND) + ".txt", self.calls)
        self.assertEqual(self.calls.count(QUARTER_PATH), 1)

    def test_mismatched_filing_date_without_independent_proof_fails(self):
        path = filing_path("1000", BUY) + ".txt"
        self.responses[path] = submission(BUY, "20261104")
        for cik, form, filed, accession, updated in [
            ("1000", "4", "2026-11-05", BUY, 6),
            ("1000", "4/A", "2026-11-04", BUY, 6),
            ("1002", "4", "2026-11-04", BUY, 6),
            ("1000", "4", "2026-11-04", SECOND, 6),
            ("1000", "4", "2026-11-04", BUY, 4),
        ]:
            with self.subTest(cik=cik, form=form, filed=filed, accession=accession, updated=updated):
                self.use_quarter(f"{cik}|Issuer|{form}|{filed}|edgar/data/{cik}/{accession}.txt",
                                 updated=f"November {updated}, 2026")
                with self.assertRaisesRegex(ValueError, "does not match its index"):
                    collect(self.get, date(2026, 11, 5))

    def test_wrong_submission_identity_never_uses_date_correction(self):
        for raw in [submission(SECOND, "20261104"), submission(BUY, "20261104", form="4/A")]:
            self.responses[filing_path("1000", BUY) + ".txt"] = raw
            with self.assertRaisesRegex(ValueError, "does not match its index"):
                collect(self.get, date(2026, 11, 5))
        self.assertNotIn(QUARTER_PATH, self.calls)

    def test_company_index_fills_missing_master_day_and_preserves_amendments(self):
        expected = collect(self.get, date(2026, 11, 5))
        items = [{"name": "company.20261104.idx"}, {"name": "master.20261104.idx"},
                 {"name": "company.20261105.idx"}]
        self.responses[self.directory] = json.dumps({"directory": {"item": items}}).encode()
        company = self.second.replace("master.", "company.")
        self.responses[company] = (
            "Company Name    Form Type   CIK\n      Date Filed  File Name\n----------------\n"
            f"Example Corp Inc   4     1000  20261105   edgar/data/1000/{BUY}.txt\n"
            f"Example Corp Inc   4/A   1000  20261105   edgar/data/1000/{AMENDMENT}.txt\n"
            f"Another Name       SC 13G/A 1002  20261105   edgar/data/1002/{SECOND}.txt\n"
        ).encode()
        self.calls.clear()
        self.assertEqual(collect(self.get, date(2026, 11, 5)), expected)
        self.assertIn(self.first, self.calls)
        self.assertIn(company, self.calls)
        self.assertNotIn(self.second, self.calls)
        self.responses[company] += b"truncated filing\n"
        with self.assertRaises(ValueError):
            collect(self.get, date(2026, 11, 5), expected)
        self.responses[company] = b"Company Name Form Type CIK Date Filed File Name\n--------\n"
        with self.assertRaisesRegex(ValueError, "empty EDGAR"):
            collect(self.get, date(2026, 11, 5), expected)

    def test_thirty_day_window_stays_anchored_to_latest_index(self):
        previous = collect(self.get, date(2026, 11, 5))
        self.assertEqual(previous["coverage"]["from"], "2026-10-07")
        directory = json.loads(self.responses[self.directory])
        for day in ("20261119", "20261125"):
            name = f"master.{day}.idx"
            directory["directory"]["item"].append({"name": name})
            self.responses[self.directory.replace("index.json", name)] = (INDEX_HEADER + "\n").encode()
        self.responses[self.directory] = json.dumps(directory).encode()
        self.calls.clear()
        weekend = collect(self.get, date(2026, 11, 21), previous)
        self.assertEqual(weekend["coverage"]["from"], "2026-10-21")
        self.assertEqual(weekend["coverage"]["through"], "2026-11-19")
        rolled = collect(self.get, date(2026, 11, 25), weekend)
        self.assertEqual(rolled["coverage"]["from"], "2026-10-27")
        self.assertEqual(collect(self.get, date(2026, 11, 26), rolled), rolled)
        self.assertFalse(any(path.endswith(".txt") for path in self.calls))

    def test_shorter_snapshot_backfills_missing_days_and_reuses_verified_days(self):
        previous = collect(self.get, date(2026, 11, 5))
        previous["coverage"]["from"] = "2026-10-23"
        directory = json.loads(self.responses[self.directory])
        older_index = "master.20261007.idx"
        directory["directory"]["item"].append({"name": older_index})
        self.responses[self.directory] = json.dumps(directory).encode()
        self.responses[self.directory.replace("index.json", older_index)] = (INDEX_HEADER + "\n").encode()
        self.calls.clear()
        full = collect(self.get, date(2026, 11, 5), previous)
        self.assertEqual(full["coverage"]["from"], "2026-10-07")
        self.assertEqual(full["days"][0]["date"], "2026-10-07")
        self.assertEqual(full["transactions"], previous["transactions"])
        self.assertFalse(any(path.endswith(".txt") for path in self.calls))

    def test_missing_original_only_skips_when_rebuilt_index_confirms_removal(self):
        missing = filing_path("1000", SECOND) + ".txt"
        retained = f"1000|Issuer|4|2026-11-04|edgar/data/1000/{AMENDED}.txt"
        missing_row = f"1000|Issuer|4|2026-11-04|edgar/data/1000/{SECOND}.txt"

        def get(path):
            if path == missing:
                raise FileNotFoundError(path)
            return self.get(path)

        self.use_quarter(retained, missing_row)
        with self.assertRaises(FileNotFoundError):
            collect(get, date(2026, 11, 5))

        self.use_quarter(retained, f"1000|Issuer|4|2026-11-05|edgar/data/1000/{BUY}.txt")
        result = collect(get, date(2026, 11, 5))
        self.assertEqual(result["days"][0]["removedAccessions"], [SECOND])
        self.assertEqual([row["accessionNumber"] for row in result["transactions"]], [BUY])
        self.assertEqual(collect(get, date(2026, 11, 5), result), result)

from copy import deepcopy
from datetime import date
import gzip
import json
import unittest

from sec_form4_archive import collect, validate_archive
from sec_form4_recent import INDEX_HEADER, QUARTER_INDEX_HEADER, SEC, filing_path, read_filing
from sec_insider_collector import parse_form4_xml

START = date(2026, 11, 3)
END = date(2026, 11, 4)
SALE, EXERCISE, OTHER, CORRECTION = [f"0000001000-26-{i:06}" for i in range(1, 5)]


def form4(accession, code, day=END, issuer="1000", form="4"):
    return f"""<SEC-DOCUMENT>
ACCESSION NUMBER: {accession}
CONFORMED SUBMISSION TYPE: {form}
FILED AS OF DATE: {day:%Y%m%d}
<DOCUMENT>
<TYPE>{form}
<XML><ownershipDocument>
<documentType>{form}</documentType>
<issuer><issuerCik>{issuer}</issuerCik><issuerName>Example</issuerName>
<issuerTradingSymbol>EX</issuerTradingSymbol></issuer>
<reportingOwner><reportingOwnerId><rptOwnerName>Director</rptOwnerName></reportingOwnerId>
<reportingOwnerRelationship><isDirector>1</isDirector></reportingOwnerRelationship></reportingOwner>
<nonDerivativeTable><nonDerivativeTransaction>
<securityTitle><value>Common Stock</value></securityTitle>
<transactionDate><value>{day}</value></transactionDate>
<transactionCoding><transactionCode>{code}</transactionCode></transactionCoding>
<transactionAmounts><transactionShares><value>12</value></transactionShares>
<transactionPricePerShare><value>1</value></transactionPricePerShare>
<transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></transactionAmounts>
<ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
</nonDerivativeTransaction></nonDerivativeTable>
</ownershipDocument></XML></DOCUMENT>""".encode()


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.docs = {
            SALE: form4(SALE, "S", START),
            EXERCISE: form4(EXERCISE, "M"),
            OTHER: form4(OTHER, "S", issuer="2000"),
            CORRECTION: form4(CORRECTION, "P", form="4/A"),
        }
        self.days = [START, END]
        self.rebuilt = self.days
        self.reads = []
        self.issuers = {"1000"}
        _, _, xml, filed, url = read_filing(self.get, SALE, ("4", str(START), ["1000"]), START, None)
        self.previous = {"transactions": parse_form4_xml(xml, SALE, filed, url)}
        self.reads.clear()

    def entries(self, days, daily=False):
        for key in [SALE, EXERCISE, OTHER, CORRECTION]:
            day = START if key == SALE else END
            if day not in days:
                continue
            filed = day.strftime("%Y%m%d") if daily else str(day)
            form = "4/A" if key == CORRECTION else "4"
            yield f"1000|Example|{form}|{filed}|edgar/data/1000/{key}.txt"

    def get(self, path):
        if path.endswith("index.json"):
            days = [{"name": f"master.{d:%Y%m%d}.idx"} for d in self.days]
            return json.dumps({"directory": {"item": days}}).encode()
        if path.endswith("master.gz"):
            index = [f"Last Data Received: {max(self.rebuilt):%B %d, %Y}", QUARTER_INDEX_HEADER,
                     *self.entries(self.rebuilt)]
            return gzip.compress("\n".join(index).encode())
        if path.endswith("master.20261104.idx"):
            return "\n".join([INDEX_HEADER, *self.entries([END], daily=True)]).encode()
        key = path.rsplit("/", 1)[-1][:-4]
        self.assertEqual(path, filing_path("1000", key) + ".txt")
        self.reads.append(key)
        if key not in self.docs:
            raise FileNotFoundError(path)
        return self.docs[key]

    def test_backfill_preserves_older_rows_reuses_checked_documents_and_skips_reporting_owners(self):
        older = {**self.previous["transactions"][0], "filingDate": "2026-10-28",
                 "accessionNumber": "0000001000-26-000099",
                 "secUrl": SEC + filing_path("1000", "0000001000-26-000099") + "-index.htm"}
        self.previous["transactions"].append(older)
        result = collect(self.get, END, self.previous, self.issuers)
        self.assertEqual(result["verifiedFilings"], 5)
        self.assertEqual(result["coverage"]["indexedFilings"], 4)
        self.assertEqual(result["coverage"]["through"], "2026-11-04")
        self.assertEqual(result["transactions"][-1], older)
        self.assertEqual([r["txTypeCode"] for r in result["transactions"]], ["M", "P", "S", "S"])
        amendment = result["transactions"][1]
        self.assertFalse(amendment["directInsiderPurchase"])
        self.assertEqual(amendment["formType"], "4/A")
        self.assertEqual(result["filings"][OTHER]["rows"], 0)
        self.reads.clear()
        self.assertEqual(collect(self.get, END, result, self.issuers), result)
        self.assertEqual(self.reads, [])

    def test_when_quarter_lags_daily_index_still_checks_all_filings(self):
        self.rebuilt = [START]
        result = collect(self.get, END, self.previous, self.issuers)
        self.assertEqual(result["filings"][EXERCISE]["rows"], 1)
        self.assertEqual(result["coverage"]["through"], str(END))

    def test_partial_fetch_or_missing_verified_day_does_not_republish(self):
        result = collect(self.get, END, self.previous, self.issuers)
        del self.docs[EXERCISE]
        with self.assertRaises(FileNotFoundError):
            collect(self.get, END, self.previous, self.issuers)
        self.days = [START]
        with self.assertRaisesRegex(ValueError, "regressed"):
            collect(self.get, END, result, self.issuers)

    def test_invalid_accession_in_source_and_partial_snapshots_are_rejected(self):
        result = collect(self.get, END, self.previous, self.issuers)
        for key in ("transactions", "filings", "sourceFilings", "verifiedFilings", "coverage"):
            broken = deepcopy(result)
            del broken[key]
            with self.assertRaises(ValueError):
                validate_archive(broken)
        result["transactions"].pop()
        with self.assertRaises(ValueError):
            validate_archive(result)
        self.docs[EXERCISE] = self.docs[SALE]
        with self.assertRaisesRegex(ValueError, "does not match"):
            collect(self.get, END, self.previous, self.issuers)

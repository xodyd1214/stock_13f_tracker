import copy
from datetime import datetime, timezone
import gzip
import unittest
from unittest.mock import patch

import sec_13d_collector as collector

FILER = "0000011111"
ISSUER = "0000022222"
OTHER = "0000033333"
NOW = datetime(2026, 12, 12, 9, tzinfo=timezone.utc)
D = "SCHEDULE 13D/A"
G = "SCHEDULE 13G"
LISTED = {"data": [[int(ISSUER), "Issuer", "ISS", "NYSE"]]}


def accession(number):
    return f"0000011111-26-{number:06d}"


def xml(form, filer=FILER, issuer=ISSUER):
    if "13D" in form:
        cik = "issuerCIK"
        persons = f"""<reportingPersons>
          <reportingPersonInfo><reportingPersonCIK>{OTHER}</reportingPersonCIK>
            <percentOfClass>71</percentOfClass></reportingPersonInfo>
          <reportingPersonInfo><reportingPersonCIK>{filer}</reportingPersonCIK>
            <percentOfClass>0</percentOfClass></reportingPersonInfo></reportingPersons>"""
    else:
        cik = "issuerCik"
        persons = """<coverPageHeaderReportingPersonDetails><reportingPersonName>Someone Else</reportingPersonName>
            <classPercent>12.5</classPercent></coverPageHeaderReportingPersonDetails>
          <coverPageHeaderReportingPersonDetails><reportingPersonName>Fund, L.P.</reportingPersonName>
            <classPercent>5.3</classPercent></coverPageHeaderReportingPersonDetails>"""
    return f"""<edgarSubmission xmlns="urn:sec">
      <headerData><submissionType>{form}</submissionType><filerInfo><filer><filerCredentials>
        <cik>{filer}</cik></filerCredentials></filer></filerInfo></headerData>
      <formData><coverPageHeader><issuerInfo><{cik}>{issuer} </{cik}>
        <issuerName>B &amp; B</issuerName><issuerCusips><issuerCusipNumber>X23456789</issuerCusipNumber>
        </issuerCusips></issuerInfo></coverPageHeader>{persons}</formData></edgarSubmission>""".encode()


def index(rows, stamp="December 12, 2026"):
    body = [f"Last Data Received:    {stamp}", "CIK|Company Name|Form Type|Date Filed|Filename", "-------"]
    for num, form in rows:
        body.append(f"11111|Fund|{form}|2026-12-11|edgar/data/11111/{accession(num)}.txt")
    return gzip.compress("\n".join(body).encode())


def submissions(cik, rows):
    return {"name": "FUND LP" if cik == FILER else "Issuer", "cik": cik, "filings": {"files": [],
            "recent": {"form": [form for _, form in rows], "filingDate": ["2026-12-11"] * len(rows),
                       "accessionNumber": [accession(num) for num, _ in rows],
                       "primaryDocument": ["primary_doc.xml"] * len(rows)}}}


class ScheduleTests(unittest.TestCase):
    def test_xml_variants_and_ownership_matching(self):
        names = {FILER: "Fund LP"}
        self.assertEqual(collector.xml_report(xml(D), D, names), (FILER, ISSUER, "B & B", "X23456789", 0))
        self.assertEqual(collector.xml_report(xml(G), G, names)[-1], 5.3)
        self.assertIsNone(collector.xml_report(xml(G), G, {FILER: "Different name"})[-1])
        with self.assertRaises(ValueError):
            collector.xml_report(xml(D), G, names)
        with self.assertRaises(ValueError):
            collector.xml_report(xml(G).replace(b"5.3", b"500"), G, names)

    def test_legacy_header_and_only_matching_cover_page(self):
        raw = f"""ACCESSION NUMBER: {accession(8)}
CONFORMED SUBMISSION TYPE: SC 13G/A
SUBJECT COMPANY:
 COMPANY CONFORMED NAME: Issuer
 CENTRAL INDEX KEY: {ISSUER}
FILED BY:
 COMPANY CONFORMED NAME: Fund LP
 CENTRAL INDEX KEY: {FILER}
<DOCUMENT><TEXT>123456789 (CUSIP Number)
1 Names of Reporting Persons. Fund, L.P. 2 Check
11 Percent of Class Represented by Amount in Row (9) 3.9%
1 Names of Reporting Persons. Other Fund 2 Check
11 Percent of Class Represented by Amount in Row (9) 10%
</TEXT></DOCUMENT>""".encode()
        self.assertEqual(collector.legacy_report(raw, "SC 13G/A", accession(8)),
                         (FILER, ISSUER, "Issuer", "123456789", 3.9))

    @patch.dict(collector.TRACKED, {FILER: "Fund", ISSUER: "Company"}, clear=True)
    def test_incremental_no_five_report_limit_and_excludes_subject_only(self):
        entries = [(i, D if i <= 6 else G) for i in range(1, 9)]
        fetches = []

        def get_json(url):
            # Report 1 is indexed twice, report 8 is about a tracked company.
            return submissions(FILER, entries) if FILER in url else submissions(ISSUER, entries[:1])

        def get_bytes(url):
            if url.endswith(".gz"):
                return index(entries)
            fetches.append(url)
            if accession(8).replace("-", "") in url:
                return xml(G, OTHER, FILER)
            if accession(7).replace("-", "") in url:
                return xml(G)
            return xml(D)

        rows, status = collector.collect(get_json, get_bytes, [], LISTED, NOW)
        self.assertEqual(len(rows), 7)
        self.assertEqual(status["13D"], {"expected": 6, "verified": 6})
        self.assertEqual(status["13G"], {"expected": 1, "verified": 1})
        self.assertEqual(status["subjectOnly"], 1)
        self.assertEqual(rows[0]["targetTicker"], "ISS")
        self.assertEqual(rows[0]["investorName"], "FUND LP")
        self.assertEqual(rows[0]["targetCompany"], "B & B")
        self.assertEqual(len(fetches), 8)
        fetches.clear()
        self.assertEqual(collector.collect(get_json, get_bytes, rows, LISTED, NOW), (rows, status))
        self.assertEqual(len(fetches), 1)
        with self.assertRaises(ValueError):
            collector.validate_schedule_status(status, rows[1:])
        bad = copy.deepcopy(rows)
        bad[0]["docUrl"] = "https://example.org/primary_doc.xml"
        with self.assertRaises(ValueError):
            collector.validate_schedule(bad)
        with self.assertRaises(ValueError):
            collector.validate_schedule(rows + [rows[0]])
        with self.assertRaises(ValueError):
            collector.schedule_index(get_json, {accession(99): rows[0]}, "2026-12-12")

    @patch.dict(collector.TRACKED, {FILER: "Fund"}, clear=True)
    def test_full_index_catches_missing_new_report_or_frozen_source(self):
        with self.assertRaisesRegex(ValueError, "missing from submissions"):
            collector.verify_index(lambda url: index([(2, D)]), {}, NOW.date())
        with self.assertRaisesRegex(ValueError, "Stale"):
            collector.verify_index(lambda url: index([(2, D)], "November 30, 2026"), {}, NOW.date())

    def test_ambiguous_listing_never_picks_an_arbitrary_class(self):
        self.assertEqual(collector.listing_symbol({ISSUER: {"AAA", "AAA.B"}}, ISSUER, "X23456789"), "")


if __name__ == "__main__":
    unittest.main()

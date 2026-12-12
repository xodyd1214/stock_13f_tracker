"""Reconcile public Schedule 13D/G reports, including amendments, against EDGAR."""
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
import gzip
import hashlib
from html import unescape
from io import BytesIO
from pathlib import Path
import re
import time
import xml.etree.ElementTree as ET
from zoneinfo import ZoneInfo

import requests

from data_io import atomic_write_json, load_json
from market_symbols import canonical_symbol, reviewed_symbol

ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "latest_13d_filings.json"
STATUS = ROOT / "latest_13d_status.json"
START = "2026-01-01"  # Plus the older reports already in the dashboard.
SEC = "https://www.sec.gov/Archives/edgar/data"
SUBMISSIONS = "https://data.sec.gov/submissions"
ACCESSION = r"[0-9]{10}-[0-9]{2}-[0-9]{6}"
SCHEDULE = r"(?:SCHEDULE|SC) (13[DG])(?:/A)?"
EASTERN = ZoneInfo("America/New_York")

# Search labels are not proof of who filed a report. Include the actual
# submitting entities (some use an affiliate or a different CIK over time).
GROUPS = {
    "Carl Icahn": ("0000921669",),
    "Pershing Square": ("0001336528",),
    "Trian Fund Management": ("0001345471",),
    "Elliott": ("0001791786", "0001048445"),
    "Third Point": ("0001040273",),
    "Starboard Value": ("0001517137",),
    "JANA Partners": ("0001998597", "0001159159"),
    "Engine No. 1": ("0001835549",),
    "Ryan Cohen": ("0001767470",),
    "Greenlight Capital": ("0001079114", "0001240451"),
    "ValueAct": ("0001418814", "0001418812"),
    "Berkshire Hathaway · Warren Buffett": ("0001067983", "0000315090"),
}
TRACKED = {cik: group for group, members in GROUPS.items() for cik in members}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def normalized(value):
    return re.sub(r"[^a-z0-9]", "", value.lower())


def identity(value):
    require(re.fullmatch(r"[0-9]{1,10}", value.strip()) and int(value), "Invalid SEC identity")
    return value.strip().zfill(10)


def percentage(value):
    if not value:
        return None
    require(re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value) and 0 <= float(value) <= 100,
            "Invalid ownership percentage")
    return float(value)


def xml_report(raw, form, names):
    """Use the cover page of the *filer*, never the largest co-reporter's stake."""
    require(b"<!DOCTYPE" not in raw.upper(), "Unexpected SEC XML doctype")
    root = ET.fromstring(raw)
    for node in root.iter():
        node.tag = node.tag.split("}")[-1]
    require(root.findtext("headerData/submissionType", "").strip() == form, "SEC form mismatch")
    cik = identity(root.findtext("headerData/filerInfo/filer/filerCredentials/cik", ""))
    info = root.find("formData/coverPageHeader/issuerInfo")
    require(info is not None, "Missing SEC issuer")
    issuer = identity(info.findtext("issuerCIK") or info.findtext("issuerCik", ""))
    company = info.findtext("issuerName", "").strip()
    cusips = {node.text.strip() for node in info.iter("issuerCusipNumber") if node.text}
    cusip = next(iter(cusips)) if len(cusips) == 1 else ""
    owners = (root.findall("formData/reportingPersons/reportingPersonInfo") if "13D" in form
              else root.findall("formData/coverPageHeaderReportingPersonDetails"))
    require(owners, "Missing reporting persons")
    matched = []
    for owner in owners:
        person_cik = owner.findtext("reportingPersonCIK", "").strip()
        person_name = owner.findtext("reportingPersonName", "").strip()
        if person_cik and person_cik.strip("0"):
            same = identity(person_cik) == cik
        else:
            # Schedule 13G normally has names but no CIK on individual cover pages.
            same = bool(person_name) and normalized(person_name) == normalized(names.get(cik, ""))
        if same:
            pct = owner.findtext("percentOfClass" if "13D" in form else "classPercent", "").strip()
            matched.append(percentage(pct))
    return cik, issuer, company, cusip, matched[0] if len(matched) == 1 else None


def legacy_report(raw, form, accession):
    """Only the previously published pre-XML reports use this cover-page layout."""
    header, _, document = raw.decode("latin-1").partition("<DOCUMENT>")
    subject, _, filer = header.partition("FILED BY:")
    require("SUBJECT COMPANY:" in subject and accession in header and
            re.search(r"CONFORMED SUBMISSION TYPE:\s*" + re.escape(form) + r"\s*$", header, re.M),
            "Unexpected legacy filing header")
    subject = subject.split("SUBJECT COMPANY:", 1)[1]

    def field(block, label):
        match = re.search(label + r":[ \t]*([^\r\n]+)", block)
        require(match, "Missing SEC header field")
        return match[1].strip()

    cik = identity(field(filer, "CENTRAL INDEX KEY"))
    issuer = identity(field(subject, "CENTRAL INDEX KEY"))
    name = field(filer, "COMPANY CONFORMED NAME")
    company = field(subject, "COMPANY CONFORMED NAME")
    text = " ".join(unescape(re.sub(r"<[^>]*>", " ", document.split("</DOCUMENT>")[0])).split())
    cusip = re.search(r"\b([A-Z0-9]{9}) \(CUSIP Number\)", text, re.I)
    pages = re.split(r"\b1 Names? of Reporting Persons?\.? ", text, flags=re.I)[1:]
    matched = []
    for page in pages:
        if normalized(page.split(" 2 ", 1)[0]) != normalized(name):
            continue
        pct = re.search(r"Percent of Class Represented by Amount in Row \(\d+\) "
                        r"(?:\(see Item 5\) )?([0-9.]+)\s*%", page, re.I)
        if pct:
            matched.append(percentage(pct[1]))
    return cik, issuer, company, cusip[1] if cusip else "", matched[0] if len(matched) == 1 else None


def listing_symbol(listings, issuer, cusip):
    tickers = listings.get(issuer, set())
    symbol = reviewed_symbol(cusip)
    if symbol in tickers:
        return symbol
    # Multiple listed classes cannot be resolved from the issuer identifier alone.
    return next(iter(tickers)) if len(tickers) == 1 else ""


def filing_url(cik, accession, document):
    return f"{SEC}/{int(cik)}/{accession.replace('-', '')}/{document}"


def schedule_index(get_json, archived, through):
    """Query all tracked CIKs, paging older submission files when needed."""
    names, candidates = {}, {}
    oldest = min([START, *[row["filingDate"] for row in archived.values()]])
    for cik in TRACKED:
        company = get_json(f"{SUBMISSIONS}/CIK{cik}.json")
        require(identity(str(company["cik"])) == cik and company["name"].strip(), "SEC identity mismatch")
        names[cik] = company["name"].strip()
        filings = company["filings"]
        pages = [filings["recent"]]
        for page in filings["files"]:
            if page["filingTo"] >= oldest:
                require(re.fullmatch(rf"CIK{cik}-submissions-[0-9]+\.json", page["name"]),
                        "Invalid SEC archive path")
                pages.append(get_json(f"{SUBMISSIONS}/{page['name']}"))
        for records in pages:
            size = len(records["form"])
            require(size and all(len(records[key]) == size for key in
                                 ("filingDate", "accessionNumber", "primaryDocument")),
                    f"Missing or incomplete submissions data for {cik}")
            for i, form in enumerate(records["form"]):
                if not re.fullmatch(SCHEDULE, form):
                    continue
                accession, filed = records["accessionNumber"][i], records["filingDate"][i]
                if filed < START and accession not in archived:
                    continue
                require(re.fullmatch(ACCESSION, accession) and date.fromisoformat(filed).isoformat() == filed
                        and filed <= through, "Invalid SEC accession or filing date")
                doc = records["primaryDocument"][i]
                if form.startswith("SCHEDULE"):
                    require(re.fullmatch(rf"(?:xslSCHEDULE_{form[9:12]}_X[0-9]+/)?primary_doc\.xml", doc),
                            "Unexpected Schedule document")
                else:
                    require(re.fullmatch(r"[A-Za-z0-9_.-]+\.html?", doc), "Unexpected legacy document")
                entry = candidates.setdefault(accession, (form, filed, doc, set()))
                require(entry[:3] == (form, filed, doc), "Conflicting SEC index entries")
                entry[3].add(cik)
    require(archived.keys() <= candidates.keys(), "Published reports missing from SEC submissions")
    return names, candidates


def verify_index(get_bytes, candidates, today):
    """A truncated submissions response can silently omit a *new* report.

    Check it against EDGAR's independent, nightly full index. During the
    first days of a quarter, allow for the first master file to appear.
    """
    period = today - timedelta(days=4)
    quarter = (period.month - 1) // 3 + 1
    url = f"https://www.sec.gov/Archives/edgar/full-index/{period.year}/QTR{quarter}/master.gz"
    with gzip.GzipFile(fileobj=BytesIO(get_bytes(url))) as archive:
        raw = archive.read(64_000_001)
    require(len(raw) <= 64_000_000, "Oversized EDGAR quarterly index")
    lines = raw.decode("latin-1").splitlines()
    stamp = next((line.split(":", 1)[1].strip() for line in lines if line.startswith("Last Data Received:")), "")
    updated = datetime.strptime(stamp, "%B %d, %Y").date()
    require(0 <= (today - updated).days <= 7, "Stale EDGAR quarterly index")
    start = lines.index("CIK|Company Name|Form Type|Date Filed|Filename") + 1
    accessions = set()
    for line in lines[start:]:
        if not line.strip() or not line.strip("-"):
            continue
        cik, _, form, filed, path = line.split("|")
        if cik.zfill(10) not in TRACKED or not re.fullmatch(SCHEDULE, form) or filed < START:
            continue
        match = re.fullmatch(rf"edgar/data/{cik}/({ACCESSION})\.txt", path)
        require(match and match[1] in candidates, f"Schedule report missing from submissions: {path}")
        entry = candidates[match[1]]
        require(entry[:2] == (form, filed) and cik.zfill(10) in entry[3], "Conflicting Schedule index data")
        accessions.add(match[1])
    require(any("|SCHEDULE 13" in line for line in lines[start:]), "Missing Schedule section in SEC index")
    return {"asOf": updated.isoformat(), "matched": len(accessions)}


def validate_schedule(rows):
    require(isinstance(rows, list) and rows, "Empty Schedule 13D/G dataset")
    seen = set()
    for row in rows:
        fields = ("accessionNumber", "cik", "issuerCik", "formType", "fundName", "investorName",
                  "targetCompany", "targetTicker", "filingDate", "docUrl", "cusip")
        require(isinstance(row, dict) and all(isinstance(row.get(key), str) for key in fields)
                and "percentOwned" in row, "Invalid Schedule report")
        acc = row.get("accessionNumber", "")
        cik = row.get("cik", "")
        issuer = row.get("issuerCik", "")
        form = row.get("formType", "")
        require(re.fullmatch(ACCESSION, acc) and acc not in seen and cik in TRACKED and
                issuer == identity(issuer) and cik != issuer and row.get("fundName") == TRACKED[cik]
                and re.fullmatch(SCHEDULE, form) and row.get("isActivist") is ("13D" in form)
                and row.get("investorName") and row.get("targetCompany"), "Invalid Schedule identity")
        seen.add(acc)
        require(date.fromisoformat(row["filingDate"]).isoformat() == row["filingDate"], "Invalid filing date")
        doc = row["docUrl"].rsplit(f"/{acc.replace('-', '')}/", 1)[-1]
        require(row["docUrl"] == filing_url(cik, acc, doc) and
                re.fullmatch(r"(?:xslSCHEDULE_13[DG]_X[0-9]+/)?[A-Za-z0-9_.-]+\.(?:xml|html?)", doc),
                "Invalid SEC document URL")
        pct = row["percentOwned"]
        require(pct is None or (type(pct) in (int, float) and 0 <= pct <= 100), "Invalid filing percentage")
    return rows


def report_digest(accessions):
    return hashlib.sha256("\n".join(sorted(accessions)).encode("ascii")).hexdigest()


def validate_schedule_status(status, rows=None):
    require(isinstance(status, dict) and {"schemaVersion", "tracked", "checked", "trackedCiks",
            "checkedCiks", "checkedAt", "checkedThrough", "index", "13D", "13G", "accessionsSha256"}
            <= status.keys(), "Invalid Schedule status")
    require(status["schemaVersion"] == 1 and status["tracked"] == status["checked"] == len(GROUPS) and
            status["trackedCiks"] == status["checkedCiks"] == len(TRACKED), "Incomplete Schedule coverage")
    stamp = datetime.fromisoformat(status["checkedAt"].replace("Z", "+00:00"))
    require(stamp.tzinfo and stamp.astimezone(EASTERN).date().isoformat() == status["checkedThrough"],
            "Invalid Schedule check date")
    index = status["index"]
    age = date.fromisoformat(status["checkedThrough"]) - date.fromisoformat(index["asOf"])
    require(0 <= age.days <= 7 and type(index["matched"]) is int and index["matched"] >= 0,
            "Missing or stale EDGAR cross-check")
    for kind in ("13D", "13G"):
        count = status[kind]["expected"]
        require(type(count) is int and count > 0 and count == status[kind]["verified"], "Missing Schedule reports")
        if rows is not None:
            require(sum(kind in row["formType"] for row in rows) == count, "Schedule coverage mismatch")
    if rows is not None:
        require(report_digest(row["accessionNumber"] for row in rows) == status["accessionsSha256"],
                "Schedule accession mismatch")
    return status


def collect(get_json, get_bytes, previous, listed, now):
    """Publish only after every CIK and every candidate is accounted for."""
    archived = {r["accessionNumber"]: r for r in previous}
    # One-time migration: the old snapshot lacked issuer identity, so it can
    # supply accession numbers but none of its parsed values are trusted.
    cache = archived if any("issuerCik" in r for r in previous) else {}
    if cache:
        validate_schedule(previous)
    through = now.astimezone(EASTERN).date().isoformat()
    names, candidates = schedule_index(get_json, archived, through)
    index = verify_index(get_bytes, candidates, date.fromisoformat(through))
    listings = defaultdict(set)
    for cik, _, symbol, _ in listed["data"]:
        listings[identity(str(cik))].add(canonical_symbol(symbol))
    rows, skipped = [], set()
    status = {"schemaVersion": 1, "checkedAt": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "checkedThrough": through, "tracked": len(GROUPS), "checked": len(GROUPS),
              "trackedCiks": len(TRACKED), "checkedCiks": len(names), "index": index,
              "13D": {"expected": 0, "verified": 0}, "13G": {"expected": 0, "verified": 0}}
    for acc, (form, filed, doc, indexed) in candidates.items():
        old = cache.get(acc)
        if (old and old["cik"] in indexed and old["formType"] == form and old["filingDate"] == filed
                and old["docUrl"] == filing_url(old["cik"], acc, doc)):
            row = dict(old)
        else:
            key = min(indexed)
            if form.startswith("SCHEDULE"):
                raw = get_bytes(filing_url(key, acc, "primary_doc.xml"))
                report = xml_report(raw, form, names)
            else:
                raw = get_bytes(filing_url(key, acc, acc + ".txt"))
                report = legacy_report(raw, form, acc)
            cik, issuer, company, cusip, pct = report
            if cik not in TRACKED:
                # EDGAR also indexes reports *about* the subject company.
                require(indexed == {issuer} and not old, "Unexpected Schedule filer")
                skipped.add(acc)
                continue
            require(cik in indexed and indexed <= {cik, issuer}, "Unverified Schedule filer")
            row = {"filingDate": filed, "formType": form, "isActivist": "13D" in form,
                   "investorName": names[cik], "fundName": TRACKED[cik], "cik": cik, "issuerCik": issuer,
                   "targetCompany": company, "percentOwned": pct, "cusip": cusip,
                   "accessionNumber": acc, "docUrl": filing_url(cik, acc, doc)}
        row["targetTicker"] = listing_symbol(listings, row["issuerCik"], row["cusip"])
        rows.append(row)
    rows.sort(key=lambda r: (r["filingDate"], r["accessionNumber"]), reverse=True)
    validate_schedule(rows)
    expected = candidates.keys() - skipped
    status["accessionsSha256"] = report_digest(expected)
    for kind in ("13D", "13G"):
        status[kind]["expected"] = sum(kind in candidates[acc][0] for acc in expected)
        status[kind]["verified"] = sum(kind in r["formType"] for r in rows)
    status["subjectOnly"] = len(skipped)
    return rows, validate_schedule_status(status, rows)


def refresh():
    previous = load_json(OUTPUT, [])
    now = datetime.now(timezone.utc)
    prior = load_json(STATUS)
    if prior:
        validate_schedule_status(prior, previous)
        require(now.astimezone(EASTERN).date().isoformat() >= prior["checkedThrough"], "Schedule date regression")
    with requests.Session() as session:
        session.headers["User-Agent"] = "AlphaInsiderTracker xodyd1214@gmail.com"

        def get(url):
            for attempt in range(3):
                time.sleep(0.25)
                try:
                    response = session.get(url, timeout=(8, 30), allow_redirects=False)
                    response.raise_for_status()
                    require(response.status_code == 200 and 0 < len(response.content) <= 16_000_000,
                            "Invalid SEC response")
                    return response
                except requests.RequestException as exc:
                    if attempt == 2 or (exc.response is not None and exc.response.status_code < 500):
                        raise
                    time.sleep(2 ** attempt)

        rows, status = collect(lambda url: get(url).json(), lambda url: get(url).content,
                               previous, load_json(ROOT / "listed_companies.json"), now)
    if previous != rows:
        atomic_write_json(OUTPUT, rows)
    atomic_write_json(STATUS, status)
    print(f"Verified {len(rows)} Schedule reports across {status['checkedCiks']} CIKs. "
          f"Excluded {status['subjectOnly']} issuer-only matches.")


if __name__ == "__main__":
    refresh()

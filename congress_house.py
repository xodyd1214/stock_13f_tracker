"""Publish a scoped, source-linked snapshot of U.S. House financial disclosures."""

import csv
from datetime import date, datetime, timedelta
import hashlib
from io import BytesIO, TextIOWrapper
import json
from pathlib import Path
import re
import time
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import requests

from data_io import atomic_write_json
from house_scans import SCAN_VERSION, scan_rows

HOUSE = "https://disclosures-clerk.house.gov/public_disc"
OUTPUT = Path(__file__).with_name("latest_congress_house.json")
KINDS = {"P": "ptr", "O": "annual"}
ASSETS = {"ST", "EF", "OP"}
OWNERS = {"", "SP", "JT", "DC", "SELF"}
ACTIONS = {"P", "S", "S (partial)", "E"}
DOLLARS = r"\$\d{1,3}(?:,\d{3})*"
RANGE = rf"{DOLLARS} - {DOLLARS}"
VALUE = rf"(?:{RANGE}|Over {DOLLARS}|None|N/A)"
SHARE_COUNT = r"(?:[1-9][0-9]{0,2}(?:,[0-9]{3})+|[1-9][0-9]*)(?:\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*"
SHARE_ACTIONS = {"P": r"Purchased|Bought|Purchase of", "S": r"Sold|Sale of", "S (partial)": r"Sold|Sale of"}
HEADERS = {
    "ptr": "ID Owner Asset Transaction Date Notification Amount Cap.",
    "annual": "Asset Owner Value of Asset Income Type(s) Income Tx. >",
}


def source_url(filing):
    folder = "ptr-pdfs" if filing["kind"] == "ptr" else "financial-pdfs"
    return f'{HOUSE}/{folder}/{filing["year"]}/{filing["id"]}.pdf'


def filing_date(text):
    return datetime.strptime(text, "%m/%d/%Y").date().isoformat()


def read_index(content, year):
    with ZipFile(BytesIO(content)) as archive, archive.open(f"{year}FD.txt") as source:
        reader = csv.DictReader(TextIOWrapper(source, encoding="utf-8-sig"), delimiter="\t")
        if not {"FilingType", "Prefix", "StateDst", "DocID", "Year", "First", "Last", "Suffix",
                "FilingDate"}.issubset(reader.fieldnames or ()):
            raise ValueError(f"Unexpected House index columns for {year}")
        for row in reader:
            kind = KINDS.get(row["FilingType"])
            if not kind or row["Prefix"] != "Hon." or not re.fullmatch(r"[A-Z]{2}\d{2}", row["StateDst"] or ""):
                continue
            if row["Year"] != str(year) or not re.fullmatch(r"[0-9]{4,10}", row["DocID"] or ""):
                raise ValueError(f"Invalid House document identity for {year}")
            if not row["FilingDate"]:
                continue
            yield {
                "id": row["DocID"], "kind": kind, "year": year, "filed": filing_date(row["FilingDate"]),
                "name": " ".join(" ".join(row[field] for field in ("First", "Last", "Suffix")).split()),
                "district": row["StateDst"],
            }


def extract_rows(pdf_bytes, filing):
    import pdfplumber
    from pdfplumber.utils import cluster_objects

    kind = filing["kind"]
    rows = []
    columns = None
    record = None
    identity_confirmed = False
    assets_heading = False
    with pdfplumber.open(BytesIO(pdf_bytes)) as pdf:
        if pdf.pages and not pdf.pages[0].chars and pdf.pages[0].images:
            return scan_rows(pdf_bytes, pdf, filing)
        for page in pdf.pages:
            lines = [sorted(line, key=lambda word: word["x0"])
                     for line in cluster_objects(page.extract_words(), "top", 2)]
            for line in lines:
                words = [word["text"] for word in line]
                line_text = " ".join(words)
                if line_text == f'Filing ID #{filing["id"]}':
                    identity_confirmed = True
                if kind == "annual":
                    if identity_confirmed and assets_heading and line_text == "None disclosed." and columns is None:
                        filing["extraction"] = "nothing_reported"
                        return [], True
                    assets_heading = bool(re.match(r"^(?:S\x00+|Schedule) A: ", line_text))
                if kind == "annual" and (re.match(r"^S\x00+ [B-Z](?:\b|:)", line_text) or
                                         line_text.startswith("Asset Owner Date Tx.")):
                    if record:
                        add_row(rows, record, filing)
                    return (rows, columns is not None) if identity_confirmed else ([], False)
                if kind == "ptr" and line_text.startswith("* For the complete list"):
                    if record:
                        add_row(rows, record, filing)
                    return (rows, columns is not None) if identity_confirmed else ([], False)

                if line_text == HEADERS[kind]:
                    offsets = range(8) if kind == "ptr" else (0, 1, 2, 5, 7, 8)
                    columns = [line[index]["x0"] - 1.5 for index in offsets]
                    continue
                if columns is None or line_text.startswith("Filing ID #"):
                    continue

                cells = [[] for _ in columns]
                for word in line:
                    index = next((i for i in reversed(range(len(columns))) if word["x0"] >= columns[i]), 0)
                    cells[index].append(word["text"])
                cells = [" ".join(cell) for cell in cells]
                if kind == "ptr":
                    _, owner, asset, action, traded, _, amount, _ = cells
                    if action in ACTIONS and traded:
                        if record:
                            add_row(rows, record, filing)
                        record = {"owner": owner, "asset": asset, "value": amount,
                                  "action": action, "traded": traded, "status": "",
                                  "notes": []} if owner in OWNERS else None
                    elif record:
                        if re.match(r"^F\x00+ S\x00+:", line_text):
                            if record["status"]:
                                add_row(rows, record, filing)
                                record = None
                            else:
                                record["status"] = line_text.split(":", 1)[1].strip()
                        elif record["status"]:
                            # Notes belong to the current row, after its filing-status label.
                            if columns[2] <= line[0]["x0"] < columns[3] and re.match(r"^[DC]\x00+:", line_text):
                                record["notes"].append(line_text.split(":", 1)[1].strip())
                        elif "\x00" not in line_text:
                            record["asset"] += " " + asset
                            record["value"] += " " + amount
                else:
                    asset, owner, amount, _, _, _ = cells
                    if "\x00" in line_text or line_text.startswith("*"):
                        if record:
                            add_row(rows, record, filing)
                        record = None
                    elif record and record["value"].endswith("-") and re.fullmatch(DOLLARS, amount):
                        record["value"] += " " + amount
                        if not re.search(r"\[[A-Z0-9]{2}\]$", record["asset"]):
                            record["asset"] += " " + asset
                    elif asset and owner in OWNERS and re.match(r"^(?:\$|Over |None$|N/A$)", amount):
                        if record:
                            add_row(rows, record, filing)
                        record = {"owner": owner, "asset": asset, "value": amount}
                    elif record and not re.search(r"\[[A-Z0-9]{2}\]$", record["asset"]):
                        record["asset"] = (record["asset"] + " " + asset).strip()
            page.close()
    if record:
        add_row(rows, record, filing)
    return (rows, columns is not None) if identity_confirmed else ([], False)


def add_row(rows, record, filing):
    asset = " ".join(record["asset"].split()).rsplit("⇒", 1)[-1].strip()
    match = re.fullmatch(r"(.+?) \[([A-Z0-9]{2})\]", asset)
    value = " ".join(record["value"].split())
    if not match or match[2] not in ASSETS or not re.fullmatch(VALUE, value):
        return
    name, code = match.groups()
    symbol = re.search(r" \(([A-Z][A-Z0-9.\-]{0,11})\)$", name)
    row = {"asset": name[:symbol.start()] if symbol else name, "ticker": symbol[1] if symbol else "",
           "assetType": code, "owner": record["owner"], "value": value}
    if filing["kind"] == "ptr":
        if not re.fullmatch(rf"(?:{RANGE}|Over {DOLLARS})", value):
            return
        try:
            traded = filing_date(record["traded"])
        except ValueError:
            return
        if traded > filing["filed"] or not record["status"]:
            return
        row.update(traded=traded, action=record["action"], status=record["status"])
        if code in {"ST", "EF"} and record["action"] in SHARE_ACTIONS:
            verbs = SHARE_ACTIONS[record["action"]]
            pattern = rf"(?:(?:{verbs}) ({SHARE_COUNT}) shares?\.?|(?:Number of shares|Shares): ({SHARE_COUNT})\.?)"
            quantities = set()
            for note in record.get("notes", ()):
                explicit = re.fullmatch(pattern, note, re.IGNORECASE)
                if explicit:
                    quantities.add((explicit[1] or explicit[2]).replace(",", ""))
            if len(quantities) == 1:
                row["shares"] = quantities.pop()
    rows.append(row)


def validate_snapshot(snapshot):
    if (snapshot.get("schemaVersion") != 1 or not isinstance(snapshot.get("filings"), list) or
            type(snapshot.get("annualYear")) is not int or
            not isinstance(snapshot.get("asOf"), str) or not isinstance(snapshot.get("ptrFrom"), str)):
        raise ValueError("Unexpected House snapshot version")
    generated = date.fromisoformat(snapshot["asOf"])
    start = date.fromisoformat(snapshot["ptrFrom"])
    if generated - start != timedelta(days=89):
        raise ValueError("Unexpected House PTR window")
    seen = set()
    kinds = set()
    for filing in snapshot["filings"]:
        kind = filing["kind"]
        filed = date.fromisoformat(filing["filed"])
        if (kind not in KINDS.values() or filed > generated or
                not re.fullmatch(r"[0-9]{4,10}", filing["id"]) or filing["id"] in seen or
                not re.fullmatch(r"[A-Z]{2}\d{2}", filing["district"]) or not filing["name"].strip() or
                filing["year"] not in (generated.year, generated.year - 1, generated.year - 2) or
                (kind == "ptr" and filed < start) or
                (kind == "annual" and filing["year"] != snapshot["annualYear"]) or
                type(filing["parsed"]) is not bool or not isinstance(filing["rows"], list) or
                type(filing.get("partial", False)) is not bool or
                (filing.get("partial") and not filing["rows"]) or
                ("sourceSha256" in filing and not re.fullmatch(r"[a-f0-9]{64}", filing["sourceSha256"])) or
                (filing.get("extraction") == "ocr" and not filing.get("partial")) or
                (not filing["parsed"] and filing["rows"])):
            raise ValueError(f"Invalid House filing {filing['id']}")
        seen.add(filing["id"])
        kinds.add(kind)
        for row in filing["rows"]:
            if "sourcePage" in row and (
                    "sourceSha256" not in filing or type(row["sourcePage"]) is not int or row["sourcePage"] < 1):
                raise ValueError(f"Invalid scanned House document page in {filing['id']}")
            if (not row["asset"].strip() or not isinstance(row["ticker"], str) or
                    row["assetType"] not in ASSETS or row["owner"] not in OWNERS or
                    not re.fullmatch(VALUE, row["value"]) or
                    (kind == "ptr" and (row["action"] not in ACTIONS or not row["status"] or
                                        not re.fullmatch(rf"(?:{RANGE}|Over {DOLLARS})", row["value"]) or
                                        date.fromisoformat(row["traded"]) > filed))):
                raise ValueError(f"Invalid House disclosure row in {filing['id']}")
            if "shares" in row and (kind != "ptr" or row["assetType"] not in {"ST", "EF"} or
                                    row["action"] not in SHARE_ACTIONS or not isinstance(row["shares"], str) or
                                    "," in row["shares"] or not re.fullmatch(SHARE_COUNT, row["shares"])):
                raise ValueError(f"Invalid reported share count in {filing['id']}")
    if kinds != set(KINDS.values()):
        raise ValueError("Both House disclosure types are required")
    return snapshot


def refresh(*, reparse=False, reparse_ptr=False):
    today = datetime.now(ZoneInfo("America/New_York")).date()
    start = today - timedelta(days=89)
    old = validate_snapshot(json.loads(OUTPUT.read_text())) if OUTPUT.exists() else None
    if old and old["asOf"] > today.isoformat():
        raise ValueError("House snapshot date would go backward")
    cached = {filing["id"]: filing for filing in old["filings"]} if old else {}
    with requests.Session() as session:
        session.headers["User-Agent"] = "Alpha13F public disclosures (github.com/xodyd1214/stock_13f_tracker)"

        def download(url, *, retry_missing=True):
            for attempt in range(3):
                try:
                    response = session.get(url, timeout=20)
                    response.raise_for_status()
                    return response.content
                except requests.RequestException as exc:
                    if not retry_missing and exc.response is not None and exc.response.status_code == 404:
                        raise
                    if attempt == 2:
                        raise
                    time.sleep(1 + attempt)

        filings = [filing for year in range(today.year - 2, today.year + 1)
                   for filing in read_index(download(f"{HOUSE}/financial-pdfs/{year}FD.zip"), year)
                   if filing["filed"] <= today.isoformat()]
        annual_year = max(filing["year"] for filing in filings if filing["kind"] == "annual")
        selected = {filing["id"]: filing for filing in filings
                    if (filing["filed"] >= start.isoformat() if filing["kind"] == "ptr"
                        else filing["year"] == annual_year)}
        if old and any(filing["id"] not in selected for filing in old["filings"]
                       if (filing["filed"] >= start.isoformat() if filing["kind"] == "ptr"
                           else filing["year"] == annual_year)):
            raise ValueError("House index is missing previously indexed filings")

        for index, filing in enumerate(sorted(selected.values(), key=lambda item: item["filed"], reverse=True), 1):
            previous = cached.get(filing["id"], {})
            should_reparse = reparse or (reparse_ptr and filing["kind"] == "ptr")
            same_entry = not should_reparse and all(
                previous.get(key) == value for key, value in filing.items()
            )
            if same_entry and previous.get("parsed") and not previous.get("sourceSha256"):
                filing.update(previous)
                continue
            try:
                content = download(source_url(filing), retry_missing=False)
                if (same_entry and previous.get("scanVersion") == SCAN_VERSION and
                        previous.get("extraction") != "ocr_unavailable" and
                        previous.get("sourceSha256") == hashlib.sha256(content).hexdigest()):
                    filing.update(previous)
                    time.sleep(0.12)
                    continue
                rows, parsed = extract_rows(content, filing)
            except requests.HTTPError as exc:
                if exc.response.status_code != 404:
                    raise
                rows, parsed = [], False
                filing["extraction"] = "pdf_unavailable"
            if not parsed:
                filing.setdefault("extraction", "unknown_layout")
            filing.update(parsed=parsed, rows=rows)
            if index % 50 == 0:
                print(f"Inspected {index}/{len(selected)} documents", flush=True)
            time.sleep(0.12)
    snapshot = validate_snapshot({
        "schemaVersion": 1, "asOf": today.isoformat(), "ptrFrom": start.isoformat(),
        "annualYear": annual_year,
        "filings": sorted(selected.values(), key=lambda item: (item["filed"], item["id"]), reverse=True),
    })
    if snapshot != old:
        atomic_write_json(OUTPUT, snapshot)
    print(f"House disclosures through {today}: {len(snapshot['filings'])} documents, "
          f"{sum(len(filing['rows']) for filing in snapshot['filings'])} rows")
    for kind in ("ptr", "annual"):
        documents = [item for item in snapshot["filings"] if item["kind"] == kind]
        pending = [item["id"] for item in documents if not item["parsed"] or item.get("partial")]
        if pending:
            print(f"::warning::House {kind}: {len(pending)}/{len(documents)} incomplete documents: "
                  f"{', '.join(pending)}")


if __name__ == "__main__":
    refresh()

"""Reconcile Table I transactions for the existing core issuer list.

Use the same EDGAR identity checks as the all-listed direct purchase feed.
Revisit the most recent 90 days for SEC corrections. Earlier rows are retained
as history, including the partial snapshots that predate reconciliation.
"""
from collections import defaultdict
from datetime import date, datetime, timedelta
import math
import re
from zoneinfo import ZoneInfo

import requests

from data_io import atomic_write_json, load_json
from sec_form4_recent import (
    ACCESSION, FUND_FILE_NUMBER, SEC, daily_indexes, edgar_getter, indexed_filings,
    quarter_index, read_filing,
)
from sec_insider_collector import KEY_TICKERS, field, parse_form4_xml, tracked_issuer_ciks

OUTPUT = "latest_form4_insiders.json"
RECHECK_DAYS = 90


def core_issuers():
    tickers = load_json("sec_cik_master.json")
    if not tickers or not all(ticker in tickers for ticker in KEY_TICKERS):
        raise ValueError("Incomplete Form 4 issuer list")
    listings = load_json("listed_companies.json")
    listed = {ticker: cik for cik, _, ticker, _ in listings["data"]}
    if any(listed.get(ticker) != int(tickers[ticker]["cik"]) for ticker in KEY_TICKERS):
        raise ValueError("Core Form 4 issuer identifiers no longer match the SEC listing")
    return {str(int(cik)) for cik in tracked_issuer_ciks(tickers)}


def validate_archive(snapshot):
    def require(condition):
        if not condition:
            raise ValueError("Incomplete or invalid Form 4 archive")

    require(isinstance(snapshot, dict) and snapshot.get("schemaVersion") == 1)
    coverage = snapshot.get("coverage", {})
    start, through = coverage.get("from", ""), coverage.get("through", "")
    require(start and through and 0 <= (date.fromisoformat(through) - date.fromisoformat(start)).days < RECHECK_DAYS)
    days = coverage.get("indexDates")
    require(isinstance(days, list) and days and days == sorted(set(days)) and days[-1] == through
            and all(start <= day <= through and date.fromisoformat(day).isoformat() == day for day in days))
    issuers = coverage.get("issuerCiks")
    require(isinstance(issuers, list) and issuers and issuers == sorted(set(issuers))
            and all(re.fullmatch(r"[1-9][0-9]{0,9}", cik) for cik in issuers)
            and len(issuers) == coverage.get("trackedIssuers"))
    filings = snapshot.get("filings")
    require(isinstance(filings, dict) and len(filings) > 0 and len(filings) == coverage.get("indexedFilings"))
    rows = snapshot.get("transactions")
    require(isinstance(rows, list) and rows)
    by_accession = defaultdict(list)
    for row in rows:
        require(isinstance(row, dict))
        accession = row.get("accessionNumber", "")
        require(re.fullmatch(ACCESSION, accession) and re.fullmatch(
            rf"{re.escape(SEC)}/Archives/edgar/data/[0-9]+/{accession.replace('-', '')}/{accession}-index\.htm",
            row.get("secUrl", "")))
        require(re.fullmatch(r"[0-9]{10}", row.get("issuerCik", "")) and
                all(isinstance(row.get(k), str) and row[k].strip() for k in ("companyName", "insiderName", "officerTitle"))
                and isinstance(row.get("ticker"), str) and type(row.get("isOfficer")) is bool
                and type(row.get("directInsiderPurchase")) is bool and isinstance(row.get("txTypeCode"), str)
                and row.get("formType", "4") in ("4", "4/A"))
        filed = row.get("filingDate", "")
        require(filed and date.fromisoformat(filed).isoformat() == filed and filed <= through)
        require("transDate" in row and (row["transDate"] is None or
                date.fromisoformat(row["transDate"]).isoformat() == row["transDate"]))
        require(row.get("securityTitle") is None or isinstance(row["securityTitle"], str))
        for key in ("shares", "price", "totalValue", "postShares"):
            require(key in row and (row[key] is None or (type(row[key]) in (int, float) and math.isfinite(row[key]))))
        issuer = str(int(row["issuerCik"]))
        if filed >= start and issuer in issuers:
            require(accession in filings and issuer in filings[accession]["ciks"])
        by_accession[accession].append(row)
    for accession, record in filings.items():
        require(re.fullmatch(ACCESSION, accession) and isinstance(record, dict))
        ciks = record.get("ciks")
        require(record.get("filed") in days and record.get("form") in ("4", "4/A")
                and ciks and set(ciks) <= set(issuers) and ciks == sorted(set(ciks)))
        trades = by_accession.get(accession, [])
        require(record.get("rows") == len(trades) and all(
            row["filingDate"] == record["filed"] and row.get("formType", "4") == record["form"]
            and (record["form"] == "4" or not row["directInsiderPurchase"]) for row in trades))
    require(snapshot.get("sourceFilings") == snapshot.get("verifiedFilings") == len(set(filings) | set(by_accession)))
    return snapshot


def collect(get, cutoff, previous, issuers):
    if "coverage" in previous:
        validate_archive(previous)
        prior = previous["coverage"]
        first = date.fromisoformat(prior["from"])
        last = date.fromisoformat(prior["through"])
    else:
        # The legacy refresh covered only the first few filings of its final day.
        first = last = date.fromisoformat(max(row["filingDate"] for row in previous["transactions"]))
        prior = {}
    if cutoff < last or (cutoff - last).days >= RECHECK_DAYS:
        raise ValueError("Form 4 archive would regress or skip an interval")
    tentative_start = max(first, cutoff - timedelta(days=RECHECK_DAYS - 1))
    indexes = daily_indexes(get, tentative_start, cutoff)
    through = max(indexes)
    if through < last:
        raise ValueError("Form 4 archive coverage regressed")
    start = max(first, through - timedelta(days=RECHECK_DAYS - 1))
    if start < tentative_start:
        indexes = daily_indexes(get, start, through)
    start_key, through_key = start.isoformat(), through.isoformat()
    days = {d.isoformat() for d in indexes}
    if through_key not in days or any(d >= start_key and d not in days for d in prior.get("indexDates", [])):
        raise ValueError("Missing a previously verified Form 4 index date")

    # The quarterly file reconciles the SEC's retroactive date changes. A
    # newly posted daily filing can precede its inclusion in that file.
    quarters = {}
    candidates = {}
    for day in sorted(indexes):
        quarter = (day.year, (day.month - 1) // 3)
        if quarter not in quarters:
            try:
                rebuilt = quarter_index(get, day)
            except FileNotFoundError:
                rebuilt = None
            quarters[quarter] = rebuilt
            if rebuilt:
                for accession, (form, filed, ciks) in rebuilt.ownership.items():
                    tracked = issuers & ciks
                    if tracked and start_key <= filed <= through_key and filed <= rebuilt.updated.isoformat():
                        candidates[accession] = (form, filed, sorted(tracked))
        rebuilt = quarters[quarter]
        if rebuilt and day <= rebuilt.updated and day in rebuilt.form4_days:
            continue
        kind = indexes[day]
        path = f"/Archives/edgar/daily-index/{day.year}/QTR{quarter[1] + 1}/{kind}.{day:%Y%m%d}.idx"
        daily = indexed_filings(get(path), issuers, kind)
        for accession, candidate in daily.items():
            if candidate[1] != day.isoformat() or candidates.setdefault(accession, candidate) != candidate:
                raise ValueError(f"Conflicting daily Form 4 index: {accession}")
    if not candidates:
        raise ValueError("Empty Form 4 archive index")

    old = previous.get("filings", {})
    grouped = defaultdict(list)
    for row in previous["transactions"]:
        grouped[row["accessionNumber"]].append(row)
    for accession, record in old.items():
        if record["filed"] < start_key or accession in candidates:
            continue
        day = date.fromisoformat(record["filed"])
        rebuilt = quarters[day.year, (day.month - 1) // 3]
        if not rebuilt or rebuilt.updated <= day or day not in rebuilt.form4_days or accession in rebuilt.accessions:
            raise ValueError(f"Cannot confirm SEC removal: {accession}")
        grouped.pop(accession, None)

    verified = {}
    for accession, candidate in sorted(candidates.items()):
        form, filed, ciks = candidate
        identity = {"form": form, "filed": filed, "ciks": ciks}
        if not all(old.get(accession, {}).get(key) == value for key, value in identity.items()):
            day = date.fromisoformat(filed)
            header, root, xml, actual, url = read_filing(get, accession, candidate, day, lambda d: quarter_index(get, d))
            if actual != filed:
                raise ValueError(f"Form 4 index changed while collecting: {accession}")
            # A core issuer can instead be the reporting owner of another
            # company's shares. Keep any old history, never import new ones.
            issuer = str(int(field(root, "issuer/issuerCik")))
            if issuer in ciks and not FUND_FILE_NUMBER.search(header):
                grouped[accession] = parse_form4_xml(xml, accession, filed, url, form=form)
        verified[accession] = {**identity, "rows": len(grouped.get(accession, []))}

    rows = [row for trades in grouped.values() for row in trades]
    rows.sort(key=lambda row: row["filingDate"], reverse=True)
    count = len(set(candidates) | {row["accessionNumber"] for row in rows})
    return validate_archive({
        "schemaVersion": 1,
        "sourceFilings": count,
        "verifiedFilings": len(set(verified) | {row["accessionNumber"] for row in rows}),
        "transactions": rows,
        "coverage": {"from": start_key, "through": through_key, "trackedIssuers": len(issuers),
                     "issuerCiks": sorted(issuers), "indexedFilings": len(candidates), "indexDates": sorted(days)},
        "filings": verified,
    })


def refresh(previous=None):
    if previous is None:
        previous = load_json(OUTPUT)
    cutoff = datetime.now(ZoneInfo("America/New_York")).date() - timedelta(days=1)
    with requests.Session() as session:
        return collect(edgar_getter(session), cutoff, previous, core_issuers())


def main():
    previous = load_json(OUTPUT)
    result = refresh(previous)
    if result != previous:
        atomic_write_json(OUTPUT, result)
    coverage = result["coverage"]
    print(f"Verified {coverage['indexedFilings']} indexed Form 4 filings for {coverage['trackedIssuers']} "
          f"core issuers through {coverage['through']}; {len(result['transactions'])} Table I rows including history.")


if __name__ == "__main__":
    main()

"""Conservative fallback for paper House PTRs. Unknown layouts remain visible as gaps."""

from datetime import date, datetime
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re


# The legacy printed A range starts at $1,000. Current A starts at $1,001.
BANDS = {"none": "None", "under": "$1 - $1,000", "spouseOver": "Over $1,000,000",
         "legacyA": "$1,000 - $15,000", "A": "$1,001 - $15,000",
         "B": "$15,001 - $50,000", "C": "$50,001 - $100,000",
         "D": "$100,001 - $250,000", "E": "$250,001 - $500,000",
         "F": "$500,001 - $1,000,000", "G": "$1,000,001 - $5,000,000"}
REVIEWS = Path(__file__).with_name("house_scan_reviews.json")
SCAN_VERSION = 2


@lru_cache(maxsize=1)
def reviews():
    return json.loads(REVIEWS.read_text(encoding="utf-8"))


def reviewed_rows(filing, digest):
    """Reviewed transcriptions apply only to the exact official PDF and index entry."""
    item = reviews().get(filing["id"])
    if (not item or item["sha256"] != digest or
            any(item[key] != filing[key] for key in ("filed", "district", "kind", "year"))):
        return None
    rows = []
    for position in item["positions"]:
        row = {"status": "스캔 원문 확인"}
        if filing["kind"] == "ptr":
            page, owner, action, band, traded, code, ticker, asset = position
            row.update(traded=traded, action=action)
        else:
            page, owner, band, code, ticker, asset = position
        row.update(asset=asset, ticker=ticker, assetType=code, owner=owner, value=BANDS[band], sourcePage=page)
        rows.append(row)
    if not rows and item["review"] not in {"nothing_reported", "outside_scope", "ambiguous_security"}:
        raise ValueError("A reviewed House scan requires transactions or a verified exclusion")
    return rows, item["review"]


def _groups(indices, gap=2):
    import numpy as np
    return (group for group in np.split(indices, np.where(np.diff(indices) > gap)[0] + 1) if len(group))


def _grid(ink):
    """Recognize the ruled, typed supplemental PTR sheet at 200 dpi, not the cover/example."""
    import numpy as np
    bars = [r for r in _groups(np.flatnonzero(ink.sum(axis=1) > 600), 8)
            if len(r) >= 35 and 350 < r[0] < 565]
    if len(bars) != 1:
        return None
    bar = bars[0]
    edges = np.flatnonzero(ink[bar[:14]].sum(axis=0) > 10)
    if not len(edges):
        return None
    left, right = edges[[0, -1]]
    width, first = right - left, int(bar[-1])
    if not 1760 < width < 2080:
        return None
    # Normalized template boundaries. Fit each one to an observed vertical rule.
    rules = ink[bar[0] - 110:first + 185, :].sum(axis=0)
    guides = [r[np.argmax(rules[r])] for r in _groups(np.flatnonzero(rules > 153)) if len(r) < 16]
    columns = []
    for fraction in (0, .040, .224, .257, .276, .310, .345, .388, .446, .504,
                     .543, .580, .613, .645, .676, .714, .750):
        target = left + width * fraction
        nearby = [x for x in guides if abs(x - target) <= 21]
        if len(nearby) != 1:
            return None
        columns.append(int(nearby[0]))
    if not 48 <= columns[3] - columns[2] <= 74 or not 32 <= columns[4] - columns[3] <= 45:
        return None
    return columns, first


def _read(api, ink, scale=1, digits=False):
    from PIL import Image, ImageOps
    image = Image.fromarray((~ink).astype("uint8") * 255)
    if scale > 1:
        image = image.resize((image.width * scale, image.height * scale))
    api.SetVariable("tessedit_char_whitelist", "0123456789/" if digits else "")
    api.SetPageSegMode(7 if digits else 6)
    api.SetImage(ImageOps.expand(image, border=10, fill=255))
    return " ".join(api.GetUTF8Text().split()), api.MeanTextConf()


def _marks(counts):
    # Only a single clearly marked action / band, with no conflicting ink.
    def choice(cells):
        selected = [i for i, count in enumerate(cells) if count > 23]
        if len(selected) == 1 and 45 <= cells[selected[0]] <= 125:
            return selected[0]

    action, band = choice(counts[:3]), choice(counts[7:])
    if action not in (0, 1) or band is None:
        return None
    partial = counts[4]
    if partial > 23:
        if action != 1 or not 45 <= partial <= 125:
            return None
        return "S (partial)", "ABCDEFG"[band]
    return ("P", "S")[action], "ABCDEFG"[band]


def _consensus(api, area, minimum, digits=False):
    # Tesseract occasionally reads a valid but wrong digit. Require agreement
    # across two scales and retain a partial marker even for accepted rows.
    a, b = (_read(api, area, scale, digits) for scale in (2, 3))
    if a[0] == b[0] and min(a[1], b[1]) >= minimum:
        return a[0]
    return ""


def _name_key(text):
    return re.sub("[^A-Z0-9]", "", text.upper())


@lru_cache(maxsize=1)
def _issuers():
    catalog = json.loads(REVIEWS.with_name("listed_companies.json").read_text(encoding="utf-8"))
    name, ticker = (catalog["fields"].index(field) for field in ("name", "ticker"))
    issuers = {}
    for row in catalog["data"]:
        issuers.setdefault(_name_key(row[name]), set()).add(row[ticker])
    return issuers


def _transaction_date(traded, notified, filed):
    if not all(re.fullmatch(r"\d{2}/\d{2}/\d{2}", stamp) for stamp in (traded, notified)):
        return None
    try:
        trade, notice = (datetime.strptime(raw, "%m/%d/%y").date() for raw in (traded, notified))
    except ValueError:
        return None
    end = date.fromisoformat(filed)
    if trade <= notice <= end and (end - trade).days <= 366:
        return trade.isoformat()
    return None


def _page_rows(api, ink, filed, page_number):
    import numpy as np
    grid = _grid(ink)
    if grid is None:
        return
    x, first = grid
    # Find rows via the actual transaction date, not the adjacent notification date.
    dates = ink[first:, x[7] + 14:x[8] - 4].sum(axis=1)
    for region in _groups(np.flatnonzero((dates > 6) & (dates < 70)), 3):
        if not 10 <= region[-1] - region[0] <= 23:
            continue
        top, end = first + region[0], first + region[-1]
        counts = []
        for left, right in zip(x[2:], x[3:]):
            center = (left + right) // 2
            cell = ink[end - 36:end + 2, center - 14:center + 14]
            counts.append(int(cell[cell.sum(axis=1) < 16].sum()))
        selected = _marks(counts)
        if not selected:
            continue
        action, band = selected
        dates_read = [_consensus(api, ink[top - 2:end + 2, x[i] + 14:x[i + 1] - 3], 85, digits=True)
                      for i in (7, 8)]
        traded = _transaction_date(*dates_read, filed)
        if not traded:
            continue
        owner = _consensus(api, ink[end - 40:end, x[0] + 7:x[1] - 7], 55)
        if owner not in {"SP", "DC", "JT"}:
            continue
        asset = _consensus(api, ink[end - 48:end + 1, x[1] + 4:x[2] - 3], 80)
        stock = re.fullmatch(r"([A-Z0-9][A-Z0-9 &'.,()-]{2,75}) (?:CMN|COMMON STOCK)(?: CLASS [A-Z])?", asset)
        if not stock or _name_key(stock[1]) not in _issuers():
            continue
        # The form requests full names. Do not infer tickers, quantities or owners.
        yield {"asset": asset, "ticker": "", "assetType": "ST", "owner": owner, "value": BANDS[band],
               "traded": traded, "action": action, "status": "스캔 판독", "sourcePage": page_number}


def _annual_rows(api, ink, page_number):
    """Only the typed Schedule A layout with explicit tickers and lettered values."""
    import numpy as np
    title, _ = _read(api, ink[80:163, 68:879])
    if "SCHEDULEAASSETS" not in _name_key(title):
        return
    columns = [int(np.mean(r)) for r in _groups(np.flatnonzero(ink[500:1440, :1210].sum(axis=0) > 650))]
    if (len(columns) < 14 or not 95 <= columns[0] <= 130 or
            not 390 <= columns[2] - columns[1] <= 420 or
            not 46 <= columns[3] - columns[2] <= 55 or
            any(not 26 <= size <= 55 for size in np.diff(columns[3:14]))):
        return
    lines = [int(np.mean(r)) for r in _groups(np.flatnonzero(ink[630:1570, 130:1110].sum(axis=1) > 660) + 630)]
    # Annual Schedule A has two extra columns before the first PTR dollar band.
    bands = ("none", "under", "A", "B", "C", "D", "E", "F", "G")
    for top, end in zip(lines, lines[1:]):
        if not 29 <= end - top <= 74:
            continue
        counts = [int(ink[top + 5:end - 5, left + 5:right - 5].sum())
                  for left, right in zip(columns, columns[1:])]
        marks = [j for j, n in enumerate(counts[3:]) if n > 25]
        if (len(marks) != 1 or marks[0] >= len(bands) or not 100 <= counts[3 + marks[0]] <= 220 or
                counts[0] > 10 or counts[2] > 10):
            continue
        text = _consensus(api, ink[top + 4:end - 3, columns[1] + 4:columns[2] - 4], 80)
        match = re.fullmatch(r"([A-Z0-9 ]{1,16}) *\(([A-Z]{1,5})\) (.+)", text)
        if not match or match[2] not in _issuers().get(_name_key(match[3]), ()):
            continue
        if re.search(r"\b(?:FUND|ETF|TRUST|BOND)\b", match[3]):
            continue
        yield {"asset": f"{match[1].strip()} {match[3]}", "ticker": match[2], "assetType": "ST",
               "owner": "", "value": BANDS[bands[marks[0]]], "status": "스캔 판독", "sourcePage": page_number}


def _ocr_rows(pdf, filing):
    import numpy as np
    from tesserocr import PyTessBaseAPI

    folders = sorted(Path("/usr/share/tesseract-ocr").glob("*/tessdata"))
    path = os.getenv("TESSDATA_PREFIX") or next((str(x) for x in folders if (x / "eng.traineddata").exists()), None)

    def render(page):
        image = page.to_image(resolution=200).original.convert("L")
        return np.asarray(image) < 128

    with PyTessBaseAPI(lang="eng", **({"path": path} if path else {})) as api:
        cover, _ = _read(api, render(pdf.pages[0])[:465, 60:1830])
        cover = cover.upper().replace("NAME HON ", "NAME ")
        if ("UNITED STATES HOUSE OF REPRESENTATIVES" not in cover or
                f'NAME {filing["name"].upper()} ' not in cover):
            return []
        annual = filing["kind"] == "annual"
        if annual and f'{filing["year"]} FINANCIAL DISCLOSURE' not in cover:
            return []
        if not annual and "TRANSACTION REPORT" not in cover:
            return []
        rows = []
        for number, page in enumerate(pdf.pages[1:], 2):
            if 780 <= page.width <= 800 and 600 <= page.height <= 620:
                if annual:
                    rows.extend(_annual_rows(api, render(page), number))
                else:
                    rows.extend(_page_rows(api, render(page), filing["filed"], number))
            page.close()
        return rows


def scan_rows(content, pdf, filing):
    digest = hashlib.sha256(content).hexdigest()
    filing.update(sourceSha256=digest, scanVersion=SCAN_VERSION)
    review = reviewed_rows(filing, digest)
    if review is not None:
        rows, result = review
        if any(not 1 <= row["sourcePage"] <= len(pdf.pages) for row in rows):
            raise ValueError("Invalid House scan review page")
        filing.update(extraction=result, partial=result == "partial")
        return rows, result != "ambiguous_security"
    # Unsupported formats must remain visible as a gap, never a confirmed zero.
    filing["extraction"] = "unsupported_scan"
    if (not 2 <= len(pdf.pages) <= 60
            or not 780 <= pdf.pages[0].width <= 800 or not 600 <= pdf.pages[0].height <= 620):
        return [], False
    try:
        rows = _ocr_rows(pdf, filing)
    except (ImportError, RuntimeError, OSError) as exc:
        filing["extraction"] = "ocr_unavailable"
        print(f'House OCR unavailable for {filing["id"]}: {type(exc).__name__}')
        return [], False
    if rows:
        filing.update(extraction="ocr", partial=True)
    return rows, bool(rows)

"""Publish end-of-session company metrics for a bounded set of reviewed quote symbols."""
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import math
from pathlib import Path
import re
import sys
import time

import requests

from data_io import atomic_write_json, load_json
from market_calendar import EASTERN, close_time, last_close, trading_day
from market_data import RETRY_DELAYS, SOURCE_ERRORS, confirm_close, daily_range, retry_source, same_price
from market_symbols import quote_eligible
from price_fetcher import quote_targets

BASE = Path(__file__).resolve().parent
OUTPUT = 'latest_company_metrics.json'
REQUESTS_URL = 'https://firestore.googleapis.com/v1/projects/alpha13f-e9be4/databases/(default)/documents:runQuery'
ETFS = load_json(BASE / 'metric_etfs.json')
SUBMISSIONS = 'https://data.sec.gov/submissions/'
REPORT_FORMS = {'10-K', '10-K/A', '10-Q', '10-Q/A'}
MAX_PERIOD_AGE = timedelta(days=155)
CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/'
CONCEPT = 'https://data.sec.gov/api/xbrl/companyconcept/'
SEC_AGENT = 'AlphaInsiderTracker xodyd1214@gmail.com'
DAY = timedelta(days=1)
EPS_METHODS = {'annual', 'quarter_sum', 'annual_ytd'}
ELIGIBLE_KEYS = load_json(BASE / 'company_metrics_eligible.json')['companies']
ELIGIBLE_COMPANIES = {symbol: key.split(':', 1)[0] for key, symbol in ELIGIBLE_KEYS.items()}
# SEC fund listings supplement the exchange list, independently of Firestore request rights.
ELIGIBLE_COMPANIES.update({ticker: fund['cik'] for ticker, fund in ETFS.items()})
COMPANIES = {s: ELIGIBLE_COMPANIES[s] for s in sorted(quote_targets()[0] | {'AVGO', 'WMT'})}


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def iso_date(value):
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError('Invalid ISO date')
    return parsed


def eastern_date(timestamp):
    if not finite(timestamp) or timestamp <= 0:
        raise ValueError('Invalid observation timestamp')
    return datetime.fromtimestamp(timestamp, EASTERN).date()


def rsi14(closes):
    if len(closes) < 15:
        return None
    changes = [later - earlier for earlier, later in zip(closes, closes[1:])]
    gain = sum(max(change, 0) for change in changes[:14]) / 14
    loss = sum(max(-change, 0) for change in changes[:14]) / 14
    for change in changes[14:]:
        gain = (gain * 13 + max(change, 0)) / 14
        loss = (loss * 13 + max(-change, 0)) / 14
    return 50.0 if gain + loss == 0 else round(100 * gain / (gain + loss), 2)


def quote_metrics(payload, symbol, now, *, verify=False, prior_close=None):
    result, = payload['chart']['result']
    meta = result['meta']
    if (meta.get('symbol'), meta.get('instrumentType'), meta.get('currency'), meta.get('exchangeTimezoneName')) != (
        symbol, 'ETF' if symbol in ETFS else 'EQUITY', 'USD', 'America/New_York'
    ):
        raise ValueError('Unexpected quote identity or currency')
    timestamps = result['timestamp']
    closes = result['indicators']['quote'][0]['close']
    adjusted = result['indicators']['adjclose'][0]['adjclose']
    if len(timestamps) != len(closes) or len(closes) != len(adjusted):
        raise ValueError('Inconsistent daily price columns')
    if not timestamps or not all(finite(ts) for ts in timestamps) or any(a >= b for a, b in zip(timestamps, timestamps[1:])):
        raise ValueError('Unordered daily price series')
    today = now.astimezone(EASTERN).date()
    end = close_time(today).timestamp()
    last_trade = meta.get('regularMarketTime')
    today_complete = (trading_day(today) and end <= now.timestamp() and finite(last_trade)
                      and end - 60 <= last_trade <= now.timestamp())
    dates = [eastern_date(ts) for ts in timestamps]
    if len(set(dates)) != len(dates):
        raise ValueError('Duplicate daily observation')
    rows = [(day, close, adj) for day, close, adj in zip(dates, closes, adjusted)
            if trading_day(day) and (day < today or (day == today and today_complete))]
    if not rows or not finite(rows[-1][1]) or rows[-1][1] <= 0:
        raise ValueError('No verified completed session close')
    day, close, _ = rows[-1]
    if verify:
        if day != last_close(now):
            raise ValueError(f'Expected close for {last_close(now)}, got {day}')
        # During regular trading the last print belongs to the unfinished bar.
        # Only compare a completed bar to a print from that same session.
        if eastern_date(last_trade) == day:
            confirm_close(day, close, meta.get('regularMarketPrice'), last_trade, now)
        elif not (trading_day(today) and eastern_date(last_trade) == today
                  and last_trade <= now.timestamp() < end and same_price(prior_close, close)):
            raise ValueError(f'No matching trade for {day}')
    series = []
    for _, _, adj in reversed(rows):
        if not finite(adj) or adj <= 0:
            break
        series.append(adj)
    split_dates = [eastern_date(item['date']) for item in result.get('events', {}).get('splits', {}).values()]
    return day, round(close, 4), rsi14(series[::-1]), split_dates


def eps_facts(payload, cik, now):
    if (str(payload['cik']).zfill(10), payload.get('taxonomy'), payload.get('tag')) != (
        cik, 'us-gaap', 'EarningsPerShareDiluted'
    ):
        raise ValueError('Unexpected EPS source identity')
    facts = {}
    for item in payload.get('units', {}).get('USD/shares', []):
        if item.get('form') not in {'10-K', '10-K/A', '10-Q', '10-Q/A'} or not finite(item.get('val')):
            continue
        start, end, filed = (iso_date(item[k]) for k in ('start', 'end', 'filed'))
        if not start <= end <= filed <= now or end < now - timedelta(days=760):
            continue
        fact = (filed, item['accn'], Decimal(str(item['val'])))
        key = (start, end)
        if key in facts and fact[:2] == facts[key][:2] and fact[2] != facts[key][2]:
            raise ValueError('Conflicting EPS facts for the same reporting period')
        if key not in facts or fact[:2] >= facts[key][:2]:
            facts[key] = fact
    return facts


def trailing_eps(facts):
    if not facts:
        return None
    end = max(last for _, last in facts)
    annual = sorted((period for period in facts if 349 <= (period[1] - period[0]).days <= 377),
                    key=lambda period: period[1], reverse=True)

    def metric(periods, start, method, eps):
        return {'eps': float(eps), 'start': start.isoformat(), 'end': end.isoformat(),
                'filed': max(facts[period][0] for period in periods).isoformat(), 'method': method}

    if annual and annual[0][1] == end:
        period = annual[0]
        return metric([period], period[0], 'annual', facts[period][2])

    # The periods must be adjacent. Multiple candidates at the same quarter end
    # are treated as ambiguous rather than selecting a duration by guesswork.
    quarter_ends = {}
    for start, last in facts:
        if 76 <= (last - start).days <= 104:
            quarter_ends.setdefault(last, []).append((start, last))
    chain, next_end = [], end
    for _ in range(4):
        candidates = quarter_ends.get(next_end, [])
        if len(candidates) != 1:
            break
        chain.append(candidates[0])
        next_end = candidates[0][0] - DAY
    if len(chain) == 4 and 349 <= (end - chain[-1][0]).days <= 377:
        return metric(chain, chain[-1][0], 'quarter_sum', sum(facts[p][2] for p in chain))

    # When standalone fiscal Q4 EPS is missing, use filed fiscal-year
    # and comparable year-to-date EPS. Per-share weighting makes it an estimate.
    for year_start, year_end in annual:
        current = year_end + DAY, end
        if current not in facts or not 76 <= (end - current[0]).days <= 290:
            continue
        comparable = [p for p in facts if p[0] == year_start and p[1] < year_end and
                      abs((p[1] - p[0]).days - (end - current[0]).days) <= 7 and
                      349 <= (end - p[1] - DAY).days <= 377]
        if len(comparable) == 1:
            old = comparable[0]
            annual_period = (year_start, year_end)
            return metric([annual_period, current, old], old[1] + DAY, 'annual_ytd',
                          facts[annual_period][2] + facts[current][2] - facts[old][2])
    return None


def assemble(cik, market, earnings, eps_status):
    day, close, rsi, split_dates = market
    reason, per = None, None
    if not earnings:
        reason = 'eps_unavailable'
    elif earnings['eps'] <= 0:
        reason = 'non_positive_eps'
    elif any(iso_date(earnings['start']) <= split <= day for split in split_dates):
        reason = 'split'
    else:
        per = round(close / earnings['eps'], 2)
    return {'cik': cik, 'closeDate': day.isoformat(), 'close': close, 'rsi14': rsi,
            'perTtm': per, 'perReason': reason, 'earnings': earnings, 'epsStatus': eps_status}


def latest_report(payload, cik, today):
    if str(payload['cik']).zfill(10) != cik:
        raise ValueError('Mismatched submissions CIK')
    recent = payload['filings']['recent']
    columns = [recent[key] for key in ('reportDate', 'filingDate', 'accessionNumber', 'form')]
    if len({len(col) for col in columns}) != 1:
        raise ValueError('Inconsistent SEC submissions columns')
    reports = []
    for end, filed, accession, form in zip(*columns):
        if form not in REPORT_FORMS or iso_date(filed) > today:
            continue
        if iso_date(end) > iso_date(filed) or not re.fullmatch(r'[0-9]{10}-[0-9]{2}-[0-9]{6}', accession):
            raise ValueError('Invalid SEC report')
        reports.append((end, filed, accession, form))
    if not reports:
        return None
    end, filed, accession, form = max(reports)
    return dict(end=end, filed=filed, accession=accession, form=form)


def matches_report(earnings, report, day):
    return bool(report and earnings and report['end'] == earnings['end']
                and report['filed'] == earnings['filed'] and iso_date(report['filed']) <= day
                and day - iso_date(report['end']) <= MAX_PERIOD_AGE
                and report['form'] in REPORT_FORMS
                and re.fullmatch(r'[0-9]{10}-[0-9]{2}-[0-9]{6}', report['accession']))


def validate_snapshot(snapshot):
    symbols = snapshot.get('symbols', {})
    if snapshot.get('schemaVersion') != 2 or not set(COMPANIES) <= symbols.keys() <= ELIGIBLE_COMPANIES.keys():
        raise ValueError('Invalid company metrics scope')
    if not finite(snapshot.get('checkedAt')) or snapshot['checkedAt'] <= 0:
        raise ValueError('Missing metric verification timestamp')
    for symbol, row in snapshot['symbols'].items():
        if row is None:
            continue
        if row['cik'] != ELIGIBLE_COMPANIES[symbol] or not finite(row['close']) or row['close'] <= 0:
            raise ValueError('Invalid company metrics identity or close')
        close_date = iso_date(row['closeDate'])
        rsi = row['rsi14']
        if rsi is not None and (not finite(rsi) or not 0 <= rsi <= 100):
            raise ValueError('Invalid RSI')
        if row['epsStatus'] not in {'success', 'preserved', 'error'}:
            raise ValueError('Invalid EPS source status')
        earnings = row['earnings']
        if (symbol in ETFS) != (row['perReason'] == 'etf'):
            raise ValueError('ETF classification mismatch')
        if earnings is not None:
            if (symbol in ETFS or row['epsStatus'] != 'success'
                    or not matches_report(earnings, row.get('report'), close_date)):
                raise ValueError('Unverified reporting period')
            start, end, filed = (iso_date(earnings[field]) for field in ('start', 'end', 'filed'))
            if (not 349 <= (end - start).days <= 377 or end > close_date or end > filed
                    or not finite(earnings['eps']) or earnings['method'] not in EPS_METHODS):
                raise ValueError('Invalid trailing EPS')
        per = row['perTtm']
        reason = row['perReason']
        if per is None:
            expected = ({'etf', 'unverified', 'eps_unavailable'} if earnings is None else
                        {'non_positive_eps'} if earnings['eps'] <= 0 else {'split'})
            if reason not in expected:
                raise ValueError('Missing PER needs a matching reason')
        elif reason is not None or not earnings or earnings['eps'] <= 0 or not finite(per) or per <= 0 or per != round(row['close'] / earnings['eps'], 2):
            raise ValueError('Invalid PER')
    return snapshot


def fetch_json(session, url, headers, params=None):
    response = session.get(url, headers=headers, params=params, timeout=8)
    response.raise_for_status()
    return response.json()


def requested_companies(session):
    query = {'structuredQuery': {'from': [{'collectionId': 'companyMetricRequests'}], 'limit': 200}}
    response = session.post(REQUESTS_URL, json=query, timeout=8)
    response.raise_for_status()
    rows = response.json()
    if not isinstance(rows, list) or len(rows) > 200:
        raise ValueError('Unexpected request queue response')
    prefix = 'projects/alpha13f-e9be4/databases/(default)/documents/companyMetricRequests/'
    requested = set()
    for row in rows:
        if not isinstance(row, dict) or 'error' in row:
            raise ValueError('Invalid request queue entry')
        doc = row.get('document')
        if doc is None:
            continue
        if not isinstance(doc, dict):
            raise ValueError('Invalid request document')
        name = doc.get('name', '')
        key = name.removeprefix(prefix)
        if name.startswith(prefix) and key in ELIGIBLE_KEYS and doc.get('fields') == {'requested': {'booleanValue': True}}:
            requested.add(ELIGIBLE_KEYS[key])
    return requested


def read_market(session, symbol, now, previous, quote, attempt):
    ticker = symbol.replace('.', '-')
    expected = last_close(now)
    params = daily_range(expected, 731) if attempt else {'range': '2y'}
    payload = fetch_json(session, CHART + ticker, {'User-Agent': 'Mozilla/5.0'},
                         dict(params, interval='1d', events='splits'))
    cached = quote and quote.get('closeDate') == expected.isoformat() and not quote.get('stale')
    prior_close = quote['price'] if cached else None
    if prior_close is None and previous and previous['closeDate'] == expected.isoformat():
        prior_close = previous['close']
    market = quote_metrics(payload, ticker, now, verify=True, prior_close=prior_close)
    day, close, rsi, _ = market
    if previous and day < iso_date(previous['closeDate']):
        raise ValueError('Daily close regressed')
    if rsi is None and (attempt < len(RETRY_DELAYS) or (previous and previous['rsi14'] is not None)):
        raise ValueError('Incomplete adjusted price history for RSI')
    # Some metrics symbols are outside the current batch of quote targets.
    # Never compare their new daily bar to an older or intraday cached price.
    if cached and not same_price(quote['price'], close):
        raise ValueError(f'Cached quote conflicts with daily close for {day}')
    return market


def read_earnings(session, cik, day, today, previous):
    source = f'{CONCEPT}CIK{cik}/us-gaap/EarningsPerShareDiluted.json'
    try:
        payload = fetch_json(session, source, {'User-Agent': SEC_AGENT})
    except requests.HTTPError as error:
        if error.response is None or error.response.status_code != 404:
            raise
        payload = None
    facts = eps_facts(payload, cik, day) if payload else {}
    earnings = trailing_eps(facts)
    if previous and previous['earnings'] and (not earnings or earnings['end'] < previous['earnings']['end']):
        raise ValueError('EPS period regressed')
    if not earnings:
        return None, None
    time.sleep(.16)
    submissions = fetch_json(session, f'{SUBMISSIONS}CIK{cik}.json', {'User-Agent': SEC_AGENT})
    report = latest_report(submissions, cik, today)
    # A newer filing or amendment can arrive before SEC updates the XBRL facts.
    if (not matches_report(earnings, report, day)
            or not any(end.isoformat() == report['end'] and acc == report['accession']
                       for (_, end), (_, acc, _) in facts.items())):
        return None, report
    return earnings, report


def collect(previous, now, session, prices):
    symbols = {**dict.fromkeys(COMPANIES), **previous['symbols']}
    failed = []
    today = now.astimezone(EASTERN).date()
    try:
        requested = retry_source('Company metric requests', lambda _: requested_companies(session))
    except SOURCE_ERRORS as error:
        requested = set()
        failed.append('requests')
        print(f'Company metric requests: {error}', file=sys.stderr)
    for symbol in sorted(set(symbols) | requested):
        if symbol not in prices or not quote_eligible(symbol):
            continue
        cik = ELIGIBLE_COMPANIES[symbol]
        old = symbols.setdefault(symbol, None)
        try:
            market = retry_source(f'{symbol}: daily close', lambda attempt:
                                  read_market(session, symbol, now, old, prices[symbol], attempt))
        except SOURCE_ERRORS as error:
            failed.append(symbol)
            if old and old['earnings']:
                symbols[symbol] = dict(old, earnings=None, perTtm=None, perReason='unverified',
                                       report=None, epsStatus='error')
            print(f'{symbol}: daily close: {error}', file=sys.stderr)
            continue
        if symbol in ETFS:
            symbols[symbol] = dict(assemble(cik, market, None, 'success'), perReason='etf')
        else:
            try:
                earnings, report = retry_source(f'{symbol}: EPS', lambda _:
                                               read_earnings(session, cik, market[0], today, old))
                row = assemble(cik, market, earnings, 'success')
                if report:
                    row['report'] = report
                    if not earnings:
                        row['perReason'] = 'unverified'
                symbols[symbol] = row
            except SOURCE_ERRORS as error:
                failed.append(symbol)
                print(f'{symbol}: EPS: {error}', file=sys.stderr)
                # An earnings outage must not hide a newly verified RSI or expose an old PER.
                symbols[symbol] = dict(assemble(cik, market, None, 'error'), perReason='unverified')
        time.sleep(.16)
    return validate_snapshot({'schemaVersion': 2, 'checkedAt': int(now.timestamp()), 'symbols': symbols}), failed


def main():
    path = BASE / OUTPUT
    cache = load_json(BASE / 'realtime_prices.json', {})
    if not set(COMPANIES) <= cache.keys():
        raise ValueError('Metrics scope must have existing price coverage')
    previous = validate_snapshot(load_json(path)) if path.exists() else {'symbols': {}}
    with requests.Session() as session:
        snapshot, failed = collect(previous, datetime.now(timezone.utc), session, cache)
    if snapshot != previous:
        atomic_write_json(path, snapshot)
    rows = [row for row in snapshot['symbols'].values() if row is not None]
    print(f'{len(rows)}/{len(snapshot["symbols"])} closing prices, '
          f'{sum(row["perTtm"] is not None for row in rows)} PER, '
          f'{sum(row["rsi14"] is not None for row in rows)} RSI; {len(failed)} source checks failed.')
    return bool(failed)


if __name__ == '__main__':
    raise SystemExit(main())

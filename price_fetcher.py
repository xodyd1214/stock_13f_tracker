# -*- coding: utf-8 -*-
"""
==============================================================================
Yahoo Finance Batch Real-time Price Fetcher (With Standard Ticker Mapping)
==============================================================================
"""

import sys
import time
import requests
from pathlib import Path
from datetime import datetime, timedelta, timezone
from data_io import atomic_write_json, load_json
from market_calendar import EASTERN, close_time, last_close, quote_clock, close_valid_until, trading_day
from market_data import SOURCE_ERRORS, confirm_close, daily_range, retry_source, valid_price
from market_symbols import canonical_symbol, quote_eligible, reviewed_symbol, resolve_security_symbol

BASE_DIR = Path(__file__).resolve().parent

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

def get_standard_ticker(name, ticker, ticker_map, cusip=None):
    # The inherited name/ticker/map are not authoritative security identities.
    return resolve_security_symbol(cusip)


def is_fresh_quote(info, now=None):
    if not isinstance(info, dict):
        return False
    observed = info.get('marketTime')
    if (not valid_price(info.get('price')) or not valid_price(observed) or info.get('stale') is True
            or info.get('currency') != 'USD'):
        return False
    now = time.time() if now is None else now
    if 'dailyClose' in info:
        stamp = datetime.fromtimestamp(now, EASTERN)
        day = last_close(stamp)
        if info.get('closeDate') != day.isoformat():
            return False
        try:
            confirm_close(day, info['dailyClose'], info['price'], observed, stamp)
        except ValueError:
            return False
        return info.get('validUntil') == close_valid_until(close_time(day).timestamp())
    return quote_clock(observed, now)


def fetch_yahoo_price(ticker, *, dated=False):
    ticker = canonical_symbol(ticker)
    if not quote_eligible(ticker):
        return None
    symbol = ticker.replace('.', '-')
    url = f'https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?interval=1d'
    if dated:
        day = last_close(datetime.fromtimestamp(time.time(), EASTERN))
        params = daily_range(day, 7)
        url += f"&period1={params['period1']}&period2={params['period2']}"
    else:
        url += '&range=1d'
    res = requests.get(url, headers={'User-Agent': 'Mozilla/5.0'}, timeout=8)
    if res.status_code != 200:
        print(f'Quote unavailable for {ticker}: HTTP {res.status_code}', file=sys.stderr)
        if res.status_code != 404:
            res.raise_for_status()
        return None
    result, = res.json()['chart']['result']
    meta = result['meta']
    price = meta.get('regularMarketPrice')
    if not valid_price(price):
        return None
    observed = meta.get('regularMarketTime')
    now = datetime.fromtimestamp(time.time(), EASTERN)
    previous = None if dated else meta.get('chartPreviousClose') or meta.get('previousClose')
    info = {'price': round(price, 2), 'currency': meta.get('currency'), 'marketTime': observed,
            'stale': not quote_clock(observed, now.timestamp()), 'validUntil': None,
            'fetchedAt': now.astimezone(timezone.utc).isoformat(), 'source': 'Yahoo Finance'}
    if valid_price(observed):
        if (meta.get('symbol') != symbol or meta.get('currency') != 'USD'
                or meta.get('exchangeTimezoneName') != 'America/New_York'):
            raise ValueError('Unexpected quote identity, currency or exchange timezone')
        trade = datetime.fromtimestamp(observed, EASTERN)
        # Intraday observations keep their original short lifetime.
        if trade.date() <= last_close(now):
            times = result['timestamp']
            closes = result['indicators']['quote'][0]['close']
            if not times or len(times) != len(closes) or not valid_price(times[-1]):
                raise ValueError('Missing daily price bar')
            day = datetime.fromtimestamp(times[-1], EASTERN).date()
            confirm_close(day, closes[-1], price, observed, now)
            info.update(stale=False, dailyClose=closes[-1], closeDate=day.isoformat(),
                        validUntil=close_valid_until(close_time(day).timestamp()))
            if dated:
                # chartPreviousClose refers to the beginning of the requested window.
                prior = last_close(close_time(day) - timedelta(seconds=1))
                previous = (closes[-2] if len(times) >= 2 and valid_price(times[-2])
                            and datetime.fromtimestamp(times[-2], EASTERN).date() == prior else None)
        elif (trade.date() != now.date() or not trading_day(trade.date())
              or (trade.hour, trade.minute) < (9, 30) or trade >= close_time(trade.date())):
            raise ValueError('Quote outside regular trading hours')
    info['changePct'] = round((price - previous) / previous * 100, 2) if valid_price(previous) else None
    return info


def quote_targets():
    ticker_map = load_json(BASE_DIR / "ticker_map.json", {})
    target_tickers = {reviewed_symbol(cusip) for cusip in ticker_map if reviewed_symbol(cusip)}
    analytics = load_json(BASE_DIR / "live_13f_analytics.json", {})
    for fund in analytics.values():
        for holding in fund.get("holdings", []):
            if holding.get("putCall") or holding.get("shareType") == "PRN":
                continue
            ticker = resolve_security_symbol(holding.get('cusip'), holding.get('shareType'), holding.get('putCall'))
            if ticker:
                target_tickers.add(ticker)
    skipped = sorted(ticker for ticker in target_tickers if not quote_eligible(ticker))
    target_tickers = {ticker for ticker in target_tickers if quote_eligible(ticker)}
    return target_tickers, skipped


def main():
    target_tickers, skipped = quote_targets()
    if skipped:
        print("Inactive symbols skipped; historical quotes preserved: " + ", ".join(skipped))
    path = BASE_DIR / "realtime_prices.json"
    prices = load_json(path, {})
    if not isinstance(prices, dict):
        raise ValueError("Existing price cache must be an object")
    updated = 0
    added_history = False
    failed = []
    for ticker in sorted(target_tickers):
        previous = prices.get(ticker)
        previous_time = previous.get('marketTime') if isinstance(previous, dict) else None
        historical = None

        def read(attempt):
            nonlocal historical
            info = fetch_yahoo_price(ticker, dated=True) if attempt else fetch_yahoo_price(ticker)
            if not info:
                raise ValueError('No quote returned')
            observed = info.get('marketTime')
            now = time.time()
            if valid_price(previous_time) and previous_time <= now + 300:
                if (not valid_price(observed) or observed < previous_time
                        or (observed == previous_time and (info.get('price') != previous.get('price')
                                                          or info.get('currency') != previous.get('currency')))):
                    raise ValueError(f'Regressing or conflicting quote: {observed} vs {previous_time}')
            if not is_fresh_quote(info, now):
                if (previous is None and info.get('stale') is True and valid_price(info.get('price'))
                        and valid_price(observed) and observed <= now and info.get('currency') == 'USD'):
                    historical = info
                raise ValueError('Historical or unverified quote')
            return info

        try:
            prices[ticker] = retry_source(ticker, read)
            updated += 1
        except SOURCE_ERRORS as exc:
            print(f'{ticker}: quote unavailable: {exc}', file=sys.stderr)
            failed.append(ticker)
            if historical:
                prices[ticker] = historical
                added_history = True
        time.sleep(.15)
    if updated or added_history:
        atomic_write_json(path, prices)
    print(f"Updated {updated}/{len(target_tickers)} prices; failed quotes retain original timestamps.")
    if failed:
        print("Failed or regressing quotes: " + ", ".join(failed), file=sys.stderr)
    return not failed and (updated > 0 or (bool(skipped) and not target_tickers))

if __name__ == "__main__":
    sys.exit(0 if main() else 1)


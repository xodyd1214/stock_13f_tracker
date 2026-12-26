"""Offline regression cases for end-of-session price and metric collection."""
import json
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, call, patch

import requests

import company_metrics as metrics
import price_fetcher as prices
from market_calendar import EASTERN, close_time, trading_day
from market_data import daily_range

DAY = date(2026, 12, 23)
NOW = datetime(2026, 12, 23, 20, 0, tzinfo=EASTERN)


def chart(symbol, day=DAY, seconds=-12, price=8.73, close=8.7300005):
    dates = []
    d = day
    while len(dates) < 20:
        if trading_day(d):
            dates.append(close_time(d).replace(hour=9, minute=30).timestamp())
        d -= timedelta(days=1)
    values = [8.76] * 19 + [close]
    return {'chart': {'result': [{
        'meta': {'symbol': symbol, 'instrumentType': 'EQUITY', 'currency': 'USD',
                 'exchangeTimezoneName': 'America/New_York', 'regularMarketPrice': price,
                 'regularMarketTime': close_time(day).timestamp() + seconds, 'chartPreviousClose': 7},
        'timestamp': dates[::-1],
        'indicators': {'quote': [{'close': values}], 'adjclose': [{'adjclose': values.copy()}]}
    }]}}


def response(data):
    result = Mock(status_code=200)
    result.json.return_value = data
    return result


@patch('time.sleep')
class RecoveryTests(unittest.TestCase):
    def run_prices(self, folder, replies):
        with patch.object(prices, 'BASE_DIR', Path(folder)), \
             patch.object(prices, 'quote_targets', return_value=({'NBH'}, [])), \
             patch('time.time', return_value=NOW.timestamp()), \
             patch('requests.get', side_effect=replies) as get:
            return prices.main(), get

    def test_retries_with_explicit_dates_and_preserves_trade_time(self, sleep):
        with tempfile.TemporaryDirectory() as folder:
            ok, get = self.run_prices(folder, [requests.Timeout(), response(chart('NBH', close=None)),
                                                response(chart('NBH'))])
            self.assertTrue(ok)
            quote = json.loads((Path(folder) / 'realtime_prices.json').read_text())['NBH']
            self.assertIn('range=1d', get.call_args_list[0].args[0])
            self.assertIn('period2=' + str(daily_range(DAY, 7)['period2']), get.call_args.args[0])
            self.assertEqual(quote['marketTime'], close_time(DAY).timestamp() - 12)
            self.assertEqual(quote['changePct'], -0.34)
            self.assertEqual(quote['closeDate'], DAY.isoformat())
            early = close_time(date(2026, 12, 24)).timestamp()
            self.assertTrue(prices.is_fresh_quote(quote, early - 1))
            self.assertFalse(prices.is_fresh_quote(quote, early))
            self.assertFalse(prices.is_fresh_quote(dict(quote, dailyClose=9), NOW.timestamp()))
            self.assertEqual(sleep.call_args_list[:2], [call(1), call(2)])

    def test_final_failure_preserves_good_cache_and_reports_failure(self, sleep):
        for payload in (chart('NBH', price=8.74), chart('NBH', seconds=-61),
                        chart('NBH', day=DAY - timedelta(days=1)), chart('AAPL')):
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / 'realtime_prices.json'
                original = b'{"NBH":{"price":8.76,"currency":"USD","marketTime":123}}'
                path.write_bytes(original)
                ok, get = self.run_prices(folder, [response(payload)] * 4)
                self.assertFalse(ok)
                self.assertEqual(get.call_count, 4)
                self.assertEqual(path.read_bytes(), original)
        self.assertEqual(sleep.call_args_list[-4:-1], [call(1), call(2), call(4)])

    def test_early_close_does_not_promote_intraday_prices(self, sleep):
        day = date(2026, 12, 24)
        end = close_time(day).timestamp()
        with patch('requests.get', return_value=response(chart('NBH', day, -14))):
            with patch('time.time', return_value=end - 5):
                self.assertIsNone(prices.fetch_yahoo_price('NBH')['validUntil'])
            with patch('time.time', return_value=end + 5):
                quote = prices.fetch_yahoo_price('NBH')
                self.assertEqual(quote['validUntil'], close_time(date(2026, 12, 28)).timestamp())
                self.assertTrue(prices.is_fresh_quote(quote))

    def collect(self, payloads, old=None, quote=None):
        previous = {'schemaVersion': 1, 'symbols': dict.fromkeys(metrics.COMPANIES)}
        previous['symbols']['AAPL'] = old
        with patch.object(metrics, 'requested_companies', return_value=set()), \
             patch.object(metrics, 'fetch_json', side_effect=payloads) as fetch:
            data, failures = metrics.collect(previous, NOW, Mock(), {'AAPL': quote or {}})
            return data['symbols']['AAPL'], failures, fetch

    def test_retry_stale_or_missing_bar_and_retry_eps_independently(self, sleep):
        eps = {'cik': 320193, 'taxonomy': 'us-gaap', 'tag': 'EarningsPerShareDiluted',
               'units': {'USD/shares': [{'form': '10-K', 'start': '2025-10-01', 'end': '2026-09-30',
                                         'filed': '2026-11-01', 'val': 3, 'accn': 'example'}]}}
        row, failed, fetch = self.collect([chart('AAPL', close=None), chart('AAPL', DAY - timedelta(days=1)),
                                           chart('AAPL'), requests.Timeout(), eps])
        self.assertEqual(failed, [])
        self.assertEqual(fetch.call_count, 5)
        params = fetch.call_args_list[1].args[3]
        self.assertNotIn('range', params)
        self.assertEqual(params['period2'], daily_range(DAY, 731)['period2'])
        self.assertEqual(params['events'], 'splits')
        self.assertEqual((row['closeDate'], row['perTtm'], row['rsi14']), ('2026-12-23', 2.91, 0))

    def test_metrics_preserve_last_good_row_on_conflict_incomplete_history_or_eps_failure(self, sleep):
        old = metrics.assemble('0000320193', (DAY - timedelta(days=1), 8.76, 44, []), None, 'success')
        partial = chart('AAPL')
        partial['chart']['result'][0]['indicators']['adjclose'][0]['adjclose'][-2] = None
        for replies, quote in [
            ([chart('AAPL', price=9)] * 4, {}),
            ([chart('AAPL')] * 4, {'closeDate': DAY.isoformat(), 'price': 9}),
            ([partial] * 4, {}),
            ([chart('AAPL')] + [requests.Timeout()] * 4, {}),
        ]:
            row, failed, fetch = self.collect(replies, old, quote)
            self.assertEqual(fetch.call_count, len(replies))
            self.assertEqual(failed, ['AAPL'])
            self.assertEqual(row, old)

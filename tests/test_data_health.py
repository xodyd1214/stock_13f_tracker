from datetime import date, datetime, timedelta, timezone
import unittest
from unittest.mock import patch

import data_health as health
from macro_calendar import parse_bls_schedule, validate_calendar, BLS_SCHEDULE
from market_calendar import close_valid_until, last_close, quote_clock
from sec_filing_integrity import reviewed_summary_delta

UTC = timezone.utc
NOW = datetime(2026, 12, 13, 12, tzinfo=UTC)


def epoch(iso):
    return datetime.fromisoformat(iso).replace(tzinfo=UTC).timestamp()


class CalendarTests(unittest.TestCase):
    def test_latest_close_expires_at_next_close_including_early_and_holiday_sessions(self):
        for observed, expires in [('2026-12-11T21:00', '2026-12-14T21:00'),
                                  ('2026-12-24T18:00', '2026-12-28T21:00'),
                                  ('2026-11-25T21:00', '2026-11-27T18:00'),
                                  ('2026-03-06T21:00', '2026-03-09T20:00'),
                                  ('2027-03-25T20:00', '2027-03-29T20:00'),
                                  ('2027-12-30T21:00', '2027-12-31T21:00')]:
            stamp, limit = epoch(observed), epoch(expires)
            self.assertEqual(close_valid_until(stamp), limit)
            self.assertTrue(quote_clock(stamp, limit - 1))
            self.assertFalse(quote_clock(stamp, limit))
        self.assertEqual(last_close(NOW), date(2026, 12, 11))
        self.assertFalse(quote_clock(epoch('2026-12-11T19:59'), epoch('2026-12-11T21:10')))
        self.assertFalse(quote_clock(epoch('2026-12-13T21:00'), epoch('2026-12-14T20:00')))

    def test_sec_gaps_ignore_non_filing_days_and_detect_missing_middle(self):
        self.assertEqual(health.missing_indexes('2026-11-25', '2026-11-30',
                         {'2026-11-25', '2026-11-30'}, date(2026, 12, 1)), ['2026-11-27'])
        self.assertTrue(health.sec_day(date(2026, 4, 3)))  # Good Friday
        self.assertFalse(health.sec_day(date(2026, 11, 11)))

    def test_edgar_closure_is_not_a_market_holiday_or_an_annual_rule(self):
        self.assertFalse(health.sec_day(date(2026, 12, 24)))
        self.assertEqual(last_close(health.moment('2026-12-24T18:01:00Z')), date(2026, 12, 24))
        self.assertTrue(health.sec_day(date(2029, 12, 24)))
        self.assertEqual(health.missing_indexes('2026-12-23', '2026-12-23',
                         {'2026-12-23'}, date(2026, 12, 28)), [])
        self.assertEqual(health.missing_indexes('2026-12-22', '2026-12-28',
                         {'2026-12-22'}, date(2026, 12, 29)), ['2026-12-23', '2026-12-28'])

    def test_only_explicit_full_day_edgar_announcements_exclude_dates(self):
        html = """
        <a href="/notice">EDGAR Will Be Closed Dec. 24, 2026 and Dec. 25, 2026</a>
        <a>EDGAR Will Be Closed December 24, 2025 Through December 26, 2025</a>
        <a>EDGAR Will Be Closed on June 2, 2027 and June 4, 2027</a>
        <a>EDGAR Will Be Closed June 3, 2027 at 4 PM</a>
        <a>EDGAR Filer Support Will Be Closed June 3, 2027</a>
        <a>EDGAR Will Be Closed February 30, 2027</a>
        <a>EDGAR Will Be Closed May 1, 2027 Through June 30, 2027</a>
        """
        self.assertEqual(health.edgar_closure_dates(html), {
            '2025-12-24', '2025-12-25', '2025-12-26', '2026-12-24', '2026-12-25',
            '2027-06-02', '2027-06-04'})

    def test_bls_year_timezone_and_provenance(self):
        html = ('<tr><td>Wednesday, January 13, 2027</td><td>08:30 AM</td>'
                '<td><a>Consumer Price Index</a> for December 2026</td></tr>'
                '<tr><td>Friday, June 04, 2027</td><td>08:30 AM</td>'
                '<td>Employment Situation for May 2027</td></tr>')
        cpi, = parse_bls_schedule(html, 2027, 'calendarCpi')
        labor, = parse_bls_schedule(html, 2027, 'calendarLabor')
        self.assertEqual(cpi['releaseAt'], '2027-01-13T13:30:00Z')
        self.assertEqual(labor['releaseAt'], '2027-06-04T12:30:00Z')
        self.assertEqual(labor['sourceUrl'], BLS_SCHEDULE.format(2027))
        with self.assertRaises(ValueError):
            validate_calendar([dict(cpi, sourceUrl=BLS_SCHEDULE.format(2026))])

    def test_missing_end_of_window_and_empty_year_detected(self):
        events = [{'source': key, 'releaseAt': health.stamp(NOW + timedelta(days=d))}
                  for key in ['calendarCpi','calendarLabor','calendarFomc'] for d in [-4,26,56,86,116]]
        self.assertEqual(health.calendar_gaps(events, NOW), [])
        events.pop(3)
        self.assertEqual(health.calendar_gaps(events, NOW), ['CPI'])
        self.assertEqual(len(health.calendar_gaps([], NOW)), 3)


class HealthTests(unittest.TestCase):
    def test_form4_feeds_share_notice_lookup_and_keep_unconfirmed_gaps(self):
        coverage = {'from': '2027-06-01', 'through': '2027-06-01', 'indexDates': ['2027-06-01'],
                    'trackedIssuers': 1, 'indexedFilings': 2}
        data = {'coverage': coverage, 'days': [{'date': '2027-06-01'}], 'transactions': [],
                'sourceFilings': 2, 'verifiedFilings': 2}
        scope = {key: health.DATASETS[key] for key in ('direct', 'archive')}
        outcomes = {'form4_recent': 'success', 'form4_archive': 'success'}
        now = health.moment('2027-06-03T12:00:00Z')
        with patch.dict(health.DATASETS, scope, clear=True), \
             patch.object(health, 'validate_output', return_value=data), \
             patch('sec_form4_recent.edgar_getter') as getter:
            getter.return_value.return_value = b'<a>EDGAR Will Be Closed June 2, 2027</a>'
            good = health.make_report(now, {}, outcomes, check_notices=True)
            getter.return_value.assert_called_once_with(health.EDGAR_NEWS)
            self.assertTrue(all(row['status'] == 'ok' for row in good['datasets'].values()))
            gap = health.make_report(now + timedelta(days=1), good, outcomes, check_notices=True)
            for row in gap['datasets'].values():
                self.assertEqual(row['status'], 'error')
                self.assertIn('2027-06-03', row['issue'])
            getter.return_value.side_effect = TimeoutError()
            unknown = health.make_report(now, {}, outcomes, check_notices=True)
            for row in unknown['datasets'].values():
                self.assertEqual(row['status'], 'error')
                self.assertIn('2027-06-02', row['issue'])

    def test_sec_only_run_after_close_checks_the_last_verified_market_session(self):
        # The Dec 15 SEC-only job ran after Monday's close, before the daily refresh.
        verified = health.moment('2026-12-14T09:18:56Z')
        later = health.moment('2026-12-15T03:06:26Z')
        prices = {'AAPL': {'price': 100, 'currency': 'USD', 'marketTime': epoch('2026-12-11T21:00')}}
        metrics = {'AAPL': {'closeDate': '2026-12-11', 'epsStatus': 'success', 'rsi14': 50, 'perReason': None}}
        files = {'realtime_prices.json': prices, 'latest_company_metrics.json': {'symbols': metrics}}
        scope = {key: health.DATASETS[key] for key in ('prices', 'company')}
        full = {'prices': 'success', 'company_metrics': 'success'}
        short = {'prices': 'skipped', 'company_metrics': 'skipped'}
        with patch.dict(health.DATASETS, scope, clear=True), \
             patch.object(health, 'validate_output', side_effect=lambda path: files[path.name]), \
             patch('price_fetcher.quote_targets', return_value=({'AAPL'}, [])), \
             patch('company_metrics.COMPANIES', {'AAPL': '320193'}):
            good = health.make_report(verified, {}, full)
            self.assertTrue(all(row['status'] == 'ok' for row in good['datasets'].values()))
            skipped = health.make_report(later, good, short)
            self.assertEqual(skipped['datasets'], good['datasets'])
            self.assertEqual(skipped['checkedAt'], health.stamp(later))

            # Full refreshes and standalone audits still require Monday's data.
            for outcomes in (full, {}):
                updated = health.make_report(later, good, outcomes)
                for row in updated['datasets'].values():
                    self.assertEqual(row['status'], 'error')
                    self.assertEqual(row['asOf'], '2026-12-14')
            overdue = health.make_report(verified + timedelta(hours=41), good, short)
            for row in overdue['datasets'].values():
                self.assertEqual(row['status'], 'error')
                self.assertEqual(row['lastSuccessAt'], health.stamp(verified))

            prices.clear()
            metrics.clear()
            damaged = health.make_report(later, good, short)
            self.assertTrue(all(row['status'] == 'error' for row in damaged['datasets'].values()))

    def test_failure_does_not_advance_last_success_and_short_run_does_not_hide_it(self):
        with patch.dict(health.DATASETS, {'x': ('data', 'daily')}, clear=True), \
             patch.object(health, 'inspect', return_value=health.result('2026-10-07', '12 groups')):
            good = health.make_report(NOW, {}, {'daily': 'success'})
            failed = health.make_report(NOW + timedelta(hours=1), good, {'daily': 'failure'})
            skipped = health.make_report(NOW + timedelta(hours=2), failed, {'daily': 'skipped'})
            self.assertEqual(skipped['datasets']['x']['lastSuccessAt'], health.stamp(NOW))
            self.assertEqual(skipped['datasets']['x']['status'], 'error')
            self.assertEqual(good['datasets']['x']['status'], 'ok')
            overdue = health.make_report(NOW + timedelta(hours=41), good, {})
            self.assertEqual(overdue['datasets']['x']['status'], 'error')

    def test_valid_exit_cannot_hide_a_decreased_archive(self):
        with patch.dict(health.DATASETS, {'form13f': ('form', 'form13f')}, clear=True), \
             patch.object(health, 'inspect', side_effect=lambda *a: dict(health.result('2026-09-30','41'),
                                                                       archived={'2026-06-30': 41})):
            prior = {'datasets': {'form13f': {'archived': {'2026-06-30': 42}}}}
            updated = health.make_report(NOW, prior, {'form13f': 'success'})
            row = updated['datasets']['form13f']
            self.assertEqual(row['status'], 'error')
            self.assertEqual(row['archived']['2026-06-30'], 42)

    def test_reviewed_cover_difference_cannot_be_reused(self):
        hashes = {'primarySha256': '375972b53bdcdd74983850f7f47a6ebbdcf2794b1910b02106d8d72a109afebe',
                  'tableSha256': '19a1cdd9217d9a38a80934e8ac4fe90b8cc468302cb7b170f14285e9baa64815'}
        args = ['0000905567-26-000003', hashes, 74, 8089240585, 8089240584]
        self.assertEqual(reviewed_summary_delta(*args), 1)
        for i, value in enumerate(['different', dict(hashes, tableSha256='0' * 64), 73, 8089240586, 8089240583]):
            altered = args.copy()
            altered[i] = value
            self.assertEqual(reviewed_summary_delta(*altered), 0)

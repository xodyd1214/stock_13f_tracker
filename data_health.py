"""Check published coverage independently of collector exit codes.

A successful check can find zero new filings. The verification clock is separate
from source dates and never advances on a failed, overdue or skipped refresh.
"""
import argparse
from datetime import date, datetime, timedelta, timezone
import functools
import json
import os
from pathlib import Path
import re

from data_io import atomic_write_json, load_json
from market_calendar import DAY, EASTERN, last_close, holidays, _good_friday, _weekday
from validate_data import validate_output

ROOT = Path(__file__).resolve().parent
REPORT = ROOT / 'data_health.json'
# A second daily job rechecks just SEC 13F and Form 4.
DATASETS = {
    'form13f': ('Form 13F', 'form13f'),
    'direct': ('Form 4 · 직접 매수', 'form4_recent'),
    'archive': ('Form 4 · 주요 기업 전체 거래', 'form4_archive'),
    'listings': ('미국 상장 종목', 'form4_recent'),
    '13D': ('Schedule 13D', 'schedule13'),
    '13G': ('Schedule 13G', 'schedule13'),
    'ptr': ('미국 하원 · 매매', 'congress_house'),
    'annual': ('미국 하원 · 연례 보유', 'congress_house'),
    'prices': ('미국 주식 시세', 'prices'),
    'company': ('관심 기업 · PER / RSI', 'company_metrics'),
    'macro': ('거시경제 지표', 'macro'),
    'calendar': ('경제 발표 일정', 'macro'),
}
UTC = timezone.utc
EDGAR_NEWS = '/submit-filings/edgar-news-announcements'
# Full-day exceptions confirmed by SEC announcements. Keep these available
# offline and separate from NYSE sessions, including early closes.
# https://www.sec.gov/submit-filings/edgar-news-announcements
EDGAR_CLOSURES = frozenset({date(2025, 12, 24), date(2025, 12, 26), date(2026, 12, 24)})


def stamp(now):
    return now.astimezone(UTC).isoformat(timespec='seconds').replace('+00:00', 'Z')


def moment(value):
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError('Missing timezone')
    return parsed


def sec_day(day):
    # EDGAR follows federal business days, including Good Friday.
    y = day.year
    veterans = date(y, 11, 11)
    observed = veterans + timedelta(days={5: -1, 6: 1}.get(veterans.weekday(), 0))
    return (day.weekday() < 5 and day not in EDGAR_CLOSURES
            and day not in (_weekday(y, 10, 0, 2), observed)
            and (day not in holidays(y) or day == _good_friday(y))
            and not (day.month == 12 and day.day == 31 and day.weekday() == 4))


def edgar_closure_dates(html):
    """Only explicit full-day EDGAR closures, never partial or support outages."""
    def parse_day(text):
        fmt = '%b' if text.index(' ') == 3 else '%B'
        return datetime.strptime(text, fmt + ' %d, %Y').date()

    dates = set()
    day = r'([a-z]+ [0-9]{1,2}, [0-9]{4})'
    for title in re.findall(r'<a\b[^>]*>([^<]+)</a>', html, re.I):
        title = ' '.join(title.split()).replace('. ', ' ')
        match = re.fullmatch(rf'EDGAR will be closed (?:on )?{day}(?: (and|through) {day})?', title, re.I)
        if not match:
            continue
        try:
            start = parse_day(match[1])
            end = parse_day(match[3]) if match[3] else start
        except ValueError:
            continue
        if (match[2] or '').lower() == 'through':
            if 0 <= (end - start).days <= 6:
                dates.update(start + i * DAY for i in range((end - start).days + 1))
        else:
            dates.update((start, end))
    return {d.isoformat() for d in dates}


def fetch_edgar_closures():
    import requests
    from sec_form4_recent import edgar_getter
    try:
        with requests.Session() as session:
            return edgar_closure_dates(edgar_getter(session)(EDGAR_NEWS).decode())
    except (OSError, ValueError) as exc:
        print(f'EDGAR closure lookup unavailable; retaining gap checks: {exc}')
        return set()


def missing_indexes(start, through, dates, today):
    # Collectors reconcile through the previous U.S. day, when indexes are final.
    day = date.fromisoformat(start)
    end = today - DAY
    if day > end or end - day > 100 * DAY or date.fromisoformat(through) > today:
        raise ValueError('Unexpected index range')
    missing = []
    while day <= end:
        if sec_day(day) and day.isoformat() not in dates:
            missing.append(day.isoformat())
        day += DAY
    return missing


def calendar_gaps(events, now):
    missing = []
    for source, title, limit in [('calendarCpi', 'CPI', 45), ('calendarLabor', '고용', 45),
                                 ('calendarFomc', 'FOMC', 70)]:
        end = now + 90 * DAY
        dates = sorted(moment(e['releaseAt']) for e in events if e['source'] == source)
        before = max((t for t in dates if t <= now), default=now)
        after = min((t for t in dates if t >= end), default=end)
        boundaries = [before, *(t for t in dates if now < t < end), after]
        if any(b - a > limit * DAY for a, b in zip(boundaries, boundaries[1:])):
            missing.append(title)
    return missing


def result(as_of, detail, problem=None, partial=False):
    return {'asOf': as_of, 'detail': detail, 'issue': problem or '',
            'status': 'error' if problem else 'partial' if partial else 'ok'}


def check_13f(root, today):
    from build_13f_comparisons import previous_quarter
    from refresh_13f import load_generation, historical_quarters
    scope, _, manifest, coverage, _, comparisons = load_generation(root / 'sec-data')
    active = {r['cik']: r['reportDate'] for r in coverage['labels'] if r['status'] == 'available'}
    archives = dict(historical_quarters(root / 'sec-data', scope))
    period = max(active.values())
    labels, artifact = archives[period]
    notices = {cik for cik, item in manifest.get('filingHoldbacks', {}).items()
               if item['period'] == period and item['reason'] == 'reporting_notice'}
    gaps = []
    cutoff = today - 48 * DAY
    due = date(cutoff.year, 3 * ((cutoff.month - 1) // 3) + 1, 1) - DAY
    if period < due.isoformat():
        gaps.append('최근 분기 전체 미반영')
    if not min(archives) <= period or period > today.isoformat():
        gaps.append('분기 기준일 오류')
    for key, (archived, read) in archives.items():
        if set(archived) != {s['cik'] for s in read('manifest.json')['sources']}:
            gaps.append('분기 원문 불일치')
        if not {cik for cik, d in active.items() if d == key} <= set(archived):
            gaps.append('분기 보관 누락')
        prior = previous_quarter(key)
        if key != min(archives) and prior not in archives:
            gaps.append('이전 분기 누락')
        elif prior in archives:
            prior_labels = archives[prior][0]
            for comparison in read('holding-comparisons.json')['managers']:
                baseline = prior_labels.get(comparison['cik'])
                if not baseline or not {r['accession'] for r in comparison['sources']} <= set(baseline[0]['sourceAccessions']):
                    gaps.append('비교 기준 공시 누락')
                    break
    comparable = {m['cik'] for m in artifact('holding-comparisons.json')['managers']}
    if not comparable <= labels.keys() or comparable != {c for c, v in comparisons.items() if v['period'] == period}:
        gaps.append('비교 자료 불일치')
    pending = set(active) - labels.keys() - notices
    if pending and today > date.fromisoformat(period) + 48 * DAY:
        gaps.append(f'기한 경과 후 미확인 {len(pending)}곳')
    detail = f'{len(labels)}/{len(active)}곳 반영 · 비교 {len(comparable)}곳'
    if notices:
        detail += f' · 보유표 없는 통지 {len(notices)}곳'
    if pending:
        detail += f' · 대기 {len(pending)}곳'
    return dict(result(period, detail, ' · '.join(gaps)),
                archived={p: len(info[0]) for p, info in archives.items()})


def inspect(key, read, now, root, closures=None):
    today = now.astimezone(EASTERN).date()
    session = last_close(now)
    if key == 'form13f':
        return check_13f(root, today)
    if key in ('direct', 'archive', 'listings'):
        data = read('latest_form4_insiders.json' if key == 'archive' else 'latest_form4_recent.json')
        c = data['coverage']
        if key == 'listings':
            from sec_form4_recent import validate_listed_companies
            listed = read('listed_companies.json')
            n = len(validate_listed_companies(listed))
            return result(c['through'], f'{n:,}개 기업 · {len(listed["data"]):,}종목',
                          '발행사 수 불일치' if n != c['listedIssuers'] else None)
        dates = set(c['indexDates']) if key == 'archive' else {d['date'] for d in data['days']}
        missing = missing_indexes(c['from'], c['through'], dates, today)
        if missing and closures:
            confirmed = closures().intersection(missing)
            if confirmed:
                print(f'{key}: SEC announced EDGAR closure on {sorted(confirmed)}')
                missing = [d for d in missing if d not in confirmed]
        issue = f'색인 미확인 {len(missing)}일 · {missing[0]}부터' if missing else None
        if data['verifiedFilings'] != data['sourceFilings']:
            issue = '원문 수 불일치'
        detail = (f'{c["trackedIssuers"]}개사 · 공시 {c["indexedFilings"]:,}건 검증' if key == 'archive'
                  else f'최근 30일 · 매수 {len(data["transactions"]):,}건')
        return result(c['through'], detail, issue)
    if key in ('13D', '13G'):
        status = read('latest_13d_status.json')
        rows = read('latest_13d_filings.json')
        newest = max(row['filingDate'] for row in rows if key in row['formType'])
        return result(newest, f'{status["checked"]}개 그룹 · {status[key]["verified"]}건 검증',
                      '신고자 조회 지연' if now - moment(status['checkedAt']) > 40 * timedelta(hours=1) else None)
    if key in ('ptr', 'annual'):
        house = read('latest_congress_house.json')
        docs = [f for f in house['filings'] if f['kind'] == key]
        partial = sum(bool(r.get('partial')) for r in docs)
        unread = sum(not r['parsed'] for r in docs)
        incomplete = partial + unread
        detail = f'원문 {len(docs)}건'
        if incomplete:
            detail += f' · 일부 판독 {partial}건 · 미확정 {unread}건'
        return result(house['asOf'] if key == 'ptr' else f'{house["annualYear"]}년분', detail,
                      '공시 목록 갱신 지연' if today - date.fromisoformat(house['asOf']) > DAY else None, incomplete > 0)
    if key == 'prices':
        from price_fetcher import is_fresh_quote, quote_targets
        prices = read('realtime_prices.json')
        targets, _ = quote_targets()
        absent = [s for s in sorted(targets) if not is_fresh_quote(prices.get(s), now.timestamp())]
        return result(session.isoformat(), f'{len(targets)-len(absent)}/{len(targets)}종목 · 미국 거래일 기준',
                      '시세 미확인 ' + ', '.join(absent[:4]) if absent else None)
    if key == 'company':
        from company_metrics import COMPANIES
        companies = read('latest_company_metrics.json')['symbols']
        wanted = set(companies) | set(COMPANIES)
        missing = [s for s in sorted(wanted) if not companies.get(s) or companies[s]['closeDate'] != session.isoformat()
                   or companies[s]['epsStatus'] != 'success']
        partial = [s for s in sorted(wanted) if companies.get(s) and companies[s]['rsi14'] is None]
        current = [companies[s] for s in wanted if s not in missing]
        detail = f'{len(wanted) - len(missing)}/{len(wanted)}종목 기준일 확인'
        detail += f" · RSI {sum(r['rsi14'] is not None for r in current)} · PER {sum(r.get('perTtm') is not None for r in current)}"
        detail += f" · ETF {sum(r['perReason'] == 'etf' for r in current)}"
        detail += f" · 적자 {sum(r['perReason'] == 'non_positive_eps' and r['earnings']['eps'] < 0 for r in current)}"
        detail += f" · 실적 미확인 {sum(r['perReason'] in ('eps_unavailable','unverified') for r in current)}"
        if partial:
            detail += ' · RSI 미확인 ' + ', '.join(partial[:4])
        return result(session.isoformat(), detail, '갱신 미확인 ' + ', '.join(missing[:4]) if missing else None, bool(partial))
    data = read('latest_macro_indicators.json')
    if key == 'calendar':
        events = data['calendar']
        gaps = calendar_gaps(events, now)
        upcoming = [e for e in events if now < moment(e['releaseAt']) <= now + 90 * DAY]
        saved = sum(e['date'][:7] in data['sources'][e['source']].get('retainedMonths', []) for e in upcoming)
        detail = f'향후 90일 {len(upcoming)}건' + (f' · 저장 일정 {saved}건' if saved else '')
        errors = [s for s in ('calendarCpi','calendarLabor','calendarFomc')
                  if data['sources'][s]['fetchStatus'] != 'success']
        issue = '일정 공백 ' + ', '.join(gaps) if gaps else '일정 수집 오류' if errors else None
        row = result(min((e['releaseAt'][:10] for e in upcoming), default='미확인'), detail, issue)
        if saved and not issue:
            row['status'] = 'saved'
            row['sourceVerifiedAt'] = min(data['sources'][e['source']]['lastSuccessAt'] for e in upcoming
                                          if data['sources'][e['source']].get('retainedMonths'))
        return row
    from macro_collector import TICKERS
    required = ['nyFed', 'blsInflation', 'blsLabor', 'policyMonthly', 'treasuryDaily', *(r[1] for r in TICKERS)]
    sources = data['sources']
    stale = [s for s in required if sources.get(s, {}).get('status') != 'success'
             or sources[s]['fetchStatus'] != 'success'
             or (today - date.fromisoformat(sources[s]['asOf'][:10] if len(sources[s]['asOf']) == 10
                                           else sources[s]['asOf'] + '-01')).days > sources[s]['maxAgeDays']]
    values = {'CPI': data['inflation'].get('cpiYoY'), '실업률': data['labor'].get('unemploymentRate'),
              '기준금리': data['fedRate'].get('targetRange'), '금리 추이': data['timeSeries'].get('treasuryDaily'),
              '월별 추이': data['timeSeries'].get('policyMonthly')}
    for _, source, label, section in TICKERS:
        values[label] = data[section][source].get('val')
    empty = [k for k, v in values.items() if v is None or v == '' or v == []]
    detail = f'{len(required)-len(stale)}/{len(required)}개 지표·시계열 수집'
    if empty:
        detail += ' · 값 없음 ' + ', '.join(empty)
    return result(data['collectedAt'][:10], detail, '지연 또는 누락 ' + ', '.join(stale) if stale else None, bool(empty))


def make_report(now, previous, outcomes, root=ROOT, *, check_notices=False):
    closures = functools.cache(fetch_edgar_closures) if check_notices else None
    cache = {}
    def read(name):
        if name not in cache:
            cache[name] = validate_output(root / name)
        return cache[name]
    rows = {}
    for key, (name, step) in DATASETS.items():
        old = previous.get('datasets', {}).get(key, {})
        state = outcomes.get(step, 'skipped')
        last = old.get('lastSuccessAt')
        try:
            # A delayed SEC-only run may cross a close before the daily job.
            # Recheck saved market data at its verified time, but age it against now.
            # Standalone audits have no explicit skip and still require today's data.
            check_at = now
            if (key in ('prices', 'company') and outcomes.get(step) == 'skipped'
                    and last and old.get('status') in ('ok', 'partial')):
                check_at = moment(last)
            row = inspect(key, read, check_at, root, closures)
        except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError) as exc:
            print(f'{key}: {exc}')
            row = result(old.get('asOf', '미확인'), '기존 자료 확인 필요', '파일 또는 검증 오류')
        if key == 'form13f' and row['status'] != 'error':
            if any(row['archived'].get(p, 0) < n for p, n in old.get('archived', {}).items()):
                row.update(status='error', issue='이전 분기 보관 기관 수 감소', archived=old['archived'])
        if state == 'skipped' and old and old['status'] == 'error' and row['status'] != 'error':
            row.update(status='error', issue=old['issue'])
        if state == 'success' and row['status'] != 'error':
            last = stamp(now)
        elif state not in ('success', 'skipped'):
            row.update(status='error', issue=row['issue'] or '수집 실패 · 기존 자료 유지')
        if not last or now - moment(last) > timedelta(hours=40):
            row.update(status='error', issue=row['issue'] or '정상 갱신 지연')
        rows[key] = dict(row, name=name, lastSuccessAt=last)
    return {'schemaVersion': 1, 'checkedAt': stamp(now), 'datasets': rows}


def validate_report(report):
    if report.get('schemaVersion') != 1 or set(report.get('datasets', {})) != set(DATASETS):
        raise ValueError('Unexpected data health schema')
    now = moment(report['checkedAt'])
    for key, row in report['datasets'].items():
        if (row['status'] not in ('ok','partial','saved','error') or row['name'] != DATASETS[key][0]
                or not all(isinstance(row[k], str) for k in ('asOf','detail','issue'))
                or (row['lastSuccessAt'] is not None and moment(row['lastSuccessAt']) > now)
                or (row['status'] != 'error' and not row['lastSuccessAt'])):
            raise ValueError('Invalid coverage entry')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--publish', action='store_true')
    args = parser.parse_args()
    outcomes = json.loads(os.environ.get('COLLECTOR_RESULTS', '{}'))
    if args.publish and not outcomes:
        parser.error('Provide collector outcomes before advancing the verification clocks')
    previous = load_json(REPORT, {})
    report = validate_report(make_report(datetime.now(UTC), previous, outcomes, check_notices=args.publish))
    errors = []
    for key, row in report['datasets'].items():
        message = f"{row['name']} · {row['asOf']} · {row['detail']} {row['issue']}"
        print(('::error::' if row['status'] == 'error' else '::warning::' if row['status'] == 'partial' else '') + message)
        old = previous.get('datasets', {}).get(key, {})
        if row['status'] == 'error' and (not args.publish or outcomes.get(DATASETS[key][1]) != 'skipped'
                                         or row['issue'] != old.get('issue')):
            errors.append(key)
    if args.publish:
        atomic_write_json(REPORT, report)
    return bool(errors)


if __name__ == '__main__':
    raise SystemExit(main())

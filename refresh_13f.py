"""Refresh reviewed Form 13F entities using verified SEC filings and the active snapshot."""
import argparse
from collections import defaultdict
from copy import deepcopy
import os
from pathlib import Path
import re
import shutil
import tempfile

from archive_13f import archive_catalog, quarter_artifact_reader, superseded_comparison, update_archive
from build_13f_comparisons import compare, positions, previous_quarter, public_holdings_report
from build_pages_bundle import MAX_PROJECTION, encoded, validate_public
from compact_projection import decode_rows, encode_rows
from sec_filing_integrity import resolve_period_snapshot, validate_share_class_policy
from sec_partial_stage import Evidence, SCOPE_PATH, StageError, check, clock, safe_numbers, sha, snapshot_holdings
from sec_source_acquisition import Client, acquire, canonical_cik, parse_json, records

HEX = re.compile(r'[a-f0-9]{64}')
SEC_USER_AGENT = 'AlphaInsiderTracker xodyd1214@gmail.com'


class ShareClassReviewRequired(StageError):
    pass


class ReportingNoticeReviewRequired(StageError):
    def __init__(self, reason, notices):
        super().__init__(reason)
        self.notices = notices


def load_generation(sec_data):
    policy_bytes = (sec_data / 'display-policy.json').read_bytes()
    check(policy_bytes == SCOPE_PATH.read_bytes(), 'Published policy differs from the reviewed scope')
    scope = parse_json(policy_bytes)
    pointer = parse_json((sec_data / 'current.json').read_bytes())
    generation = pointer['generationId']
    check(HEX.fullmatch(generation) and pointer['contract'] == scope['contract'], 'Invalid active generation')
    directory = sec_data / 'generations' / generation
    descriptor_bytes = (directory / 'generation.json').read_bytes()
    descriptor = parse_json(descriptor_bytes)
    check(sha(descriptor_bytes) == generation and descriptor['scopeSha256'] == sha(policy_bytes), 'Active generation hash differs')

    def artifact(name):
        raw = (directory / name).read_bytes()
        check(descriptor['files'][name] == {'bytes': len(raw), 'sha256': sha(raw)}, 'Active artifact hash differs: ' + name)
        return parse_json(raw)

    rows = decode_rows(artifact('projection.json'))
    manifest = artifact('manifest.json')
    coverage = artifact('coverage.json')
    validate_generation(rows, coverage, manifest, scope)
    comparison_path = directory / 'holding-comparisons.json'
    comparison_hash = pointer.get('comparisonSha256')
    if comparison_hash is None:
        config = (sec_data.parent / 'sec-display-config.js').read_text()
        legacy_hash = re.search(r'"comparisonSha256":"([a-f0-9]{64})"', config)
        comparison_hash = legacy_hash[1] if legacy_hash else None
        comparison_path = sec_data / 'holding-comparisons.json'
    comparisons = {}
    if comparison_hash:
        raw = comparison_path.read_bytes()
        payload = parse_json(raw)
        check(sha(raw) == comparison_hash and payload['generationId'] == generation, 'Active comparison hash differs')
        comparisons = {item['cik']: item for item in payload['managers']}
    return scope, generation, manifest, coverage, rows, comparisons


def validate_generation(rows, coverage, manifest, scope):
    labels = [{**row, 'status': row['status'].replace('-', '_')} for row in coverage['labels']]
    validate_public(rows, labels, manifest, scope)
    safe_numbers(manifest)
    partition = manifest['positionClassification']
    check(all(item['rowCount'] >= 0 and item['reportedValueUsd'] >= 0 for item in partition.values()), 'Invalid position partition')
    check(sum(partition[k]['rowCount'] for k in ('equity', 'equity_verified_fund_share')) == len(rows), 'Position count differs')
    check(sum(partition[k]['reportedValueUsd'] for k in ('equity', 'equity_verified_fund_share')) == manifest['totalEquityValueUsd'], 'Position value differs')


def recent_filings(client, current):
    cik = current['cik']
    raw, _ = client.get(f'https://data.sec.gov/submissions/CIK{cik}.json')
    submissions = parse_json(raw)
    check(canonical_cik(submissions['cik']) == cik and submissions['name'] == current['legalName'], 'SEC reporter identity differs')
    return records(submissions['filings']['recent'])


def new_period(current, filings):
    period = max((row['reportDate'] for row in filings), default='')
    if period > current['reportDate']:
        return period
    if period == current['reportDate'] and any(
        row['reportDate'] == period and row['accessionNumber'] not in current['sourceAccessions'] for row in filings
    ):
        return period
    return None


def refresh_period(client, current):
    return new_period(current, recent_filings(client, current))


def unchanged_reporting_notice(current, filings, holdback):
    if not holdback or holdback.get('reason') != 'reporting_notice' or holdback.get('form') != '13F-NT':
        return False
    # Only the same standalone notice is expected. A missing baseline, another
    # report or an amendment must go through the normal verification path.
    baseline = [row for row in filings if row['reportDate'] == current['reportDate']]
    newer = [row for row in filings if row['reportDate'] > current['reportDate']]
    expected = {**holdback.get('priorNotices', {}), holdback['period']: holdback['accession']}
    return ({row['accessionNumber'] for row in baseline} == set(current['sourceAccessions'])
            and all(row['form'] in ('13F-HR', '13F-HR/A') for row in baseline)
            and len(newer) == len(expected)
            and all(row['form'] == '13F-NT' for row in newer)
            and {row['reportDate']: row['accessionNumber'] for row in newer} == expected)


def filing_holdback(filings, period, error, baseline):
    candidates = [row for row in filings if row['reportDate'] == period]
    notices = [row for row in candidates if isinstance(error, ReportingNoticeReviewRequired) and row in error.notices]
    source = max(notices or candidates, key=lambda row: (row['filingDate'], row['accessionNumber']))
    reason = 'verification_pending'
    if notices:
        reason = 'reporting_notice'
    elif isinstance(error, ShareClassReviewRequired):
        reason = 'share_class_review'
    holdback = {'period': period, 'accession': source['accessionNumber'], 'form': source['form'], 'reason': reason}
    if notices:
        # A manager may file notices for consecutive quarters without a new
        # holdings table. Never ignore an unrecorded intervening filing.
        earlier = {row['reportDate']: row['accessionNumber'] for row in error.notices
                   if baseline < row['reportDate'] < period and row['form'] == '13F-NT'}
        if earlier:
            holdback['priorNotices'] = earlier
    return holdback


def resolve(filings, period, policy, accessions=None):
    period_filings = [filing for filing in filings if filing['reportDate'] == period
                      and (accessions is None or filing['accession'] in accessions)]
    expected = accessions if accessions is not None else [filing['accession'] for filing in period_filings]
    return resolve_period_snapshot(period_filings, expected, policy)


def source_hashes(components):
    return {(item['accession'], item['primarySha256'], item['tableSha256']) for item in components}


def source_rows(cik, name, snapshot):
    return [
        {'cik': cik, 'legalName': name, 'period': snapshot['reportDate'], 'filingDate': item['filingDate'],
         'accession': item['accession'], 'sourceUrl': item['tableUrl'], 'primarySourceUrl': item['primaryUrl'],
         'form': item['form'], 'amendmentType': item['amendmentType'], 'amendmentNumber': item['amendmentNumber'],
         'tableSha256': item['tableSha256'], 'primarySha256': item['primarySha256'],
         **({'summaryDifferenceUsd': item['summaryDifferenceUsd']} if item.get('summaryDifferenceUsd') else {})}
        for item in snapshot['components']
    ]


def refresh_comparison(cik, current, prior, baseline, existing, policy):
    period = current['reportDate']
    if prior is not None:
        pairs = compare(current, prior, policy)
        sources = [{'accession': item['accession'], 'filingDate': item['filingDate'], 'sourceUrl': item['tableUrl']}
                   for item in prior['components']]
    elif existing and existing['period'] == period:
        old = positions(baseline, policy)
        new = positions(current, policy)
        allows_absence = public_holdings_report(current)
        pairs = [[cusip, shares] for cusip, shares in existing['positions']
                 if cusip in old and cusip in new and old[cusip][0] == new[cusip][0]
                 and new[cusip][1] > 0 and (shares is not None or allows_absence)]
        sources = existing['sources']
    else:
        return None
    if pairs:
        return {'cik': cik, 'period': period, 'previousPeriod': previous_quarter(period),
                'positions': pairs, 'sources': sources,
                **({'currentAccessions': current['allKnownAccessions']} if prior is not None else {})}
    return None


def acquire_filings(client, directory, spec, policy, *, require_latest=False, excluded=None):
    report = acquire({'managers': [spec]}, directory, client=client)
    manifest_path = directory / 'evidence-manifest.json'
    if not report['complete']:
        reason = '; '.join(item['reason'] for item in report['failures'])
        # Only the acquisition's explicit notice rejection can establish a
        # reporting holdback. Network and integrity errors must be retried.
        notices = parse_json(manifest_path.read_bytes())['managers'][0].get('notices')
        if notices:
            raise ReportingNoticeReviewRequired(reason, notices)
        raise StageError(reason)
    evidence = Evidence(manifest_path, clock(), policy)
    filings, _ = evidence.filing_records(evidence.manifest['managers'][0], spec,
                                         comparison_periods=spec['reportPeriods'], require_latest=require_latest,
                                         excluded_accessions=excluded)
    return filings, evidence


def refresh_entity(client, evidence_dir, current, period, published_sources, existing_comparison, policy, *, historical=False):
    cik, name = current['cik'], current['legalName']
    periods = sorted({period, current['reportDate']}, reverse=True)
    spec = {'cik': cik, 'label': name, 'reportPeriods': periods, 'scopedArchives': True}
    if period > current['reportDate']:
        spec['publishedAccessions'] = {current['reportDate']: current['sourceAccessions']}
    directory = evidence_dir / (f'{cik}-{period}' if historical else cik)
    excluded = set()
    filings, evidence = acquire_filings(client, directory, spec, policy, require_latest=not historical, excluded=excluded)
    baseline = resolve(filings, current['reportDate'], policy, current['sourceAccessions'])
    check(source_hashes(baseline['components']) == source_hashes(published_sources)
          and baseline['equityValueUsd'] == current['valueUsd'], 'Published baseline differs from the SEC source')
    snapshot = resolve(filings, period, policy)
    if snapshot['classificationSummary']['unresolved_share_class']['rowCount']:
        raise ShareClassReviewRequired('Unresolved share class requires review')
    check(period > current['reportDate'] or set(current['sourceAccessions']) < set(snapshot['allKnownAccessions']),
          'No newer reconciled filing')
    prior = baseline if not excluded and baseline['reportDate'] == previous_quarter(period) else None
    comparison = refresh_comparison(cik, snapshot, prior, baseline, existing_comparison, policy)
    proof = {'evidenceManifestSha256': sha(evidence.manifest_raw), 'acquisitionReportSha256': sha(evidence.report_raw),
             'checkedAt': max(evidence.times).isoformat()}
    return snapshot, baseline['classificationSummary'], comparison, proof


def update_labels(labels, snapshot, holdings, sources):
    for label in labels:
        label.update(reportDate=snapshot['reportDate'], valueUsd=snapshot['equityValueUsd'], holdingsCount=len(holdings),
                     sourceFilingDate=snapshot['filingDate'], sourceAccessions=snapshot['allKnownAccessions'],
                     sourceLinks=[{'accession': s['accession'], 'filingDate': s['filingDate'],
                                   'primaryUrl': s['primarySourceUrl'], 'tableUrl': s['sourceUrl']} for s in sources])


def historical_quarters(sec_data, scope):
    catalog = archive_catalog(sec_data, scope)
    for period, reference in catalog['quarters'].items():
        artifact = quarter_artifact_reader(sec_data / 'quarters', reference, catalog['scopeSha256'], period)
        labels = defaultdict(list)
        for label in artifact('coverage.json')['labels']:
            labels[label['cik']].append(label)
        yield period, (labels, artifact)


def refresh_historical(client, evidence_dir, labels, period, archive_manifest, archive_comparison, policy):
    current = labels[0]
    cik, name = current['cik'], current['legalName']
    published = [source for source in archive_manifest['sources'] if source['cik'] == cik]
    snapshot, _, comparison, proof = refresh_entity(
        client, evidence_dir, current, period, published, archive_comparison, policy, historical=True)
    holdings = snapshot_holdings(snapshot, name, [label['label'] for label in labels], policy)
    sources = source_rows(cik, name, snapshot)
    labels = deepcopy(labels)
    update_labels(labels, snapshot, holdings, sources)
    manifest = {'sources': sources, 'lastChecked': proof['checkedAt'], 'preparedAt': clock().isoformat(),
                'acquisitionStartedAt': archive_manifest['acquisitionStartedAt']}
    return manifest, {'labels': labels}, holdings, {cik: comparison} if comparison else {}


def backfill_historical(client, evidence_dir, labels, period, archive_manifest, policy):
    """An original filing can predate the manager's first verified snapshot."""
    cik, name = labels[0]['cik'], labels[0]['legalName']
    spec = {'cik': cik, 'label': name, 'reportPeriods': [period], 'scopedArchives': True}
    filings, evidence = acquire_filings(client, evidence_dir / f'{cik}-{period}', spec, policy)
    snapshot = resolve(filings, period, policy)
    check(not snapshot['classificationSummary']['unresolved_share_class']['rowCount'],
          'Historical share class requires review')
    safe_numbers(snapshot)
    holdings = snapshot_holdings(snapshot, name, [label['label'] for label in labels], policy)
    sources = source_rows(cik, name, snapshot)
    aliases = deepcopy(labels)
    update_labels(aliases, snapshot, holdings, sources)
    manifest = {'sources': sources, 'lastChecked': max(evidence.times).isoformat(),
                'preparedAt': clock().isoformat(), 'acquisitionStartedAt': archive_manifest['acquisitionStartedAt']}
    return manifest, {'labels': aliases}, holdings, {}


def published_quarters(archives, cached_artifacts, active_labels, active_sources, historical_snapshots):
    quarters, saved = {}, {}
    for period, (labels, artifact) in archives.items():
        if period in cached_artifacts:
            manifest, comparisons = cached_artifacts[period]
        else:
            manifest = artifact('manifest.json')
            comparisons = {item['cik']: item for item in artifact('holding-comparisons.json')['managers']}
        sources = defaultdict(list)
        for source in manifest['sources']:
            sources[source['cik']].append(source)
        quarters.update({(period, cik): (aliases[0], sources[cik]) for cik, aliases in labels.items()})
        saved.update({(period, cik): item for cik, item in comparisons.items()})
    for cik, aliases in active_labels.items():
        quarters[aliases[0]['reportDate'], cik] = (aliases[0], active_sources[cik])
    for manifest, coverage, _, _ in historical_snapshots:
        label = coverage['labels'][0]
        quarters[label['reportDate'], label['cik']] = (label, manifest['sources'])
    return quarters, saved


def rebuild_comparison(client, evidence_dir, current, prior, policy):
    label, _ = current
    period, cik = label['reportDate'], label['cik']
    periods = [period, prior[0]['reportDate']]
    spec = {'cik': cik, 'label': label['legalName'], 'reportPeriods': periods, 'scopedArchives': True}
    filings, _ = acquire_filings(client, evidence_dir / f'{cik}-{period}-comparison', spec, policy)
    snapshots = []
    for entity, sources in (current, prior):
        snapshot = resolve(filings, entity['reportDate'], policy)
        check(set(snapshot['allKnownAccessions']) == set(entity['sourceAccessions'])
              and source_hashes(snapshot['components']) == source_hashes(sources)
              and snapshot['equityValueUsd'] == entity['valueUsd']
              and snapshot['classificationSummary']['unresolved_share_class']['rowCount'] == 0,
              'Comparison source differs from published holdings')
        snapshots.append(snapshot)
    return refresh_comparison(cik, snapshots[0], snapshots[1], None, None, policy)


def rebuild_amended_comparisons(client, evidence_dir, quarters, archived, active, comparisons, policy):
    updates, failed = {}, 0
    for (period, cik), current in quarters.items():
        if client.stopped or client.retry_blocked or client.budget_exhausted:
            break
        prior = quarters.get((previous_quarter(period), cik))
        if not prior:
            continue
        is_active = cik in active and active[cik][0]['reportDate'] == period
        saved = archived.get((period, cik))
        existing = comparisons.get(cik) if is_active else saved
        # A restored original can fill an empty comparison even without a 13F-HR/A.
        accessions = current[0]['sourceAccessions']
        previous_accessions = {source['accession'] for source in prior[1]}
        stale = existing and {source['accession'] for source in existing['sources']} != previous_accessions
        saved_stale = saved and {source['accession'] for source in saved['sources']} != previous_accessions
        if existing and not stale and (
            len(accessions) == 1 or existing.get('currentAccessions') == accessions
        ):
            # Republish an active comparison to a stale archive after a partial update.
            if existing != saved:
                updates[period, cik] = accessions, existing
            continue
        if is_active and saved and not saved_stale and saved.get('currentAccessions') == accessions:
            updates[period, cik] = accessions, saved
            continue
        try:
            comparison = rebuild_comparison(client, evidence_dir, current, prior, policy)
        except (ValueError, OSError, KeyError, TypeError) as error:
            print(f'{cik} {current[0]["legalName"]}: {period} comparison: {error}.', flush=True)
            if stale or saved_stale:
                updates[period, cik] = accessions, None
            failed += 1
            continue
        if comparison != existing or comparison != saved:
            updates[period, cik] = accessions, comparison
            print(f'{cik} {current[0]["legalName"]}: {period} comparison reconciled, '
                  f'{len(comparison["positions"]) if comparison else 0} positions', flush=True)
    return updates, failed


def publish(sec_data, previous_generation, manifest, coverage, rows, comparisons, scope):
    validate_generation(rows, coverage, manifest, scope)
    projection = encoded(encode_rows(rows))
    check(len(projection) <= MAX_PROJECTION, 'Projection exceeds the browser budget')
    managers = [comparisons[cik] for cik in sorted(comparisons)]
    manifest['comparisonManagersSha256'] = sha(encoded(managers))
    payload = {'projection.json': projection, 'manifest.json': encoded(manifest), 'coverage.json': encoded(coverage)}
    descriptor = encoded({'schemaVersion': 1, 'artifactType': 'sec_13f_partial_pages_generation',
                          'scopeSha256': manifest['scopeSha256'],
                          'files': {name: {'bytes': len(data), 'sha256': sha(data)} for name, data in payload.items()}})
    generation = sha(descriptor)
    pointer = {'schemaVersion': 1, 'contract': scope['contract'], 'generationId': generation}
    comparison_data = encoded({'schemaVersion': 1, 'generationId': generation,
                               'managers': managers})
    check(len(comparison_data) <= 2 * 1024 * 1024, 'Quarter comparisons exceed the browser budget')
    pointer['comparisonSha256'] = sha(comparison_data)
    payload.update({'generation.json': descriptor, 'holding-comparisons.json': comparison_data})
    generations = sec_data / 'generations'
    with tempfile.TemporaryDirectory(dir=generations) as work:
        stage = Path(work) / generation
        stage.mkdir()
        for name, data in payload.items():
            (stage / name).write_bytes(data)
        stage.rename(generations / generation)
        next_pointer = Path(work) / 'current.json'
        next_pointer.write_bytes(encoded(pointer))
        os.replace(next_pointer, sec_data / 'current.json')
    # Keep the prior generation available for readers that already loaded its pointer.
    for directory in generations.iterdir():
        if HEX.fullmatch(directory.name) and directory.name not in {generation, previous_generation}:
            shutil.rmtree(directory)
    return generation


def refresh(sec_data, evidence_dir, client):
    scope, generation, manifest, coverage, rows, comparisons = load_generation(sec_data)
    policy = scope.get('equityShareClassOverrides', [])
    validate_share_class_policy(policy)
    labels_by_cik = defaultdict(list)
    for label in coverage['labels']:
        if label['status'] == 'available':
            labels_by_cik[label['cik']].append(label)
    rows_by_cik, sources_by_cik = defaultdict(list), defaultdict(list)
    for row in rows:
        rows_by_cik[row['cik']].append(row)
    for source in manifest['sources']:
        sources_by_cik[source['cik']].append(source)

    archives = dict(historical_quarters(sec_data, scope))
    cached_artifacts = {}
    historical_snapshots = []
    amended_sources = {}
    previous_holdbacks = manifest.get('filingHoldbacks', {})
    holdbacks = dict(previous_holdbacks)
    changed = 0
    failed = 0
    for cik, labels in labels_by_cik.items():
        current = labels[0]
        try:
            filings = recent_filings(client, current)
        except (ValueError, OSError, KeyError, TypeError) as error:
            print(f'{cik} {current["legalName"]}: {error}. Keeping published snapshot.', flush=True)
            failed += 1
            if client.stopped or client.retry_blocked or client.budget_exhausted:
                break
            continue

        period = new_period(current, filings)
        if period is not None and unchanged_reporting_notice(current, filings, holdbacks.get(cik)):
            print(f'{cik} {current["legalName"]}: unchanged {period} 13F-NT. '
                  f'Keeping {current["reportDate"]} holdings pending review.', flush=True)
        elif period is not None:
            try:
                snapshot, old_partition, comparison, proof = refresh_entity(
                    client, evidence_dir, current, period, sources_by_cik[cik], comparisons.get(cik), policy)
                name = current['legalName']
                holdings = snapshot_holdings(snapshot, name, [label['label'] for label in labels], policy)
                sources = source_rows(cik, name, snapshot)
                partition = deepcopy(manifest['positionClassification'])
                for kind, counts in partition.items():
                    for key in counts:
                        counts[key] += snapshot['classificationSummary'][kind][key] - old_partition[kind][key]
                        check(counts[key] >= 0, 'Snapshot partition cannot replace published counts')
                safe_numbers(snapshot)
            except (ValueError, OSError, KeyError, TypeError) as error:
                print(f'{cik} {current["legalName"]}: {error}. Keeping published snapshot.', flush=True)
                failed += 1
                if period > current['reportDate']:
                    holdback = filing_holdback(filings, period, error, current['reportDate'])
                    previous = holdbacks.get(cik)
                    if (holdback['reason'] != 'verification_pending' or not previous
                            or previous['accession'] != holdback['accession']):
                        holdbacks[cik] = holdback
            else:
                rows_by_cik[cik] = holdings
                sources_by_cik[cik] = sources
                manifest['positionClassification'] = partition
                manifest.setdefault('refreshEvidence', {})[cik] = proof
                comparisons.pop(cik, None)
                if comparison:
                    comparisons[cik] = comparison
                update_labels(labels, snapshot, holdings, sources)
                holdbacks.pop(cik, None)
                changed += 1
                print(f'{cik} {name}: {period} verified, {len(holdings)} rows', flush=True)

        if client.stopped or client.retry_blocked or client.budget_exhausted:
            break
        for old_period in sorted({row['reportDate'] for row in filings} & archives.keys()):
            if old_period >= current['reportDate']:
                continue
            archived_labels, artifact = archives[old_period]
            aliases = archived_labels.get(cik)
            if not any(row['reportDate'] == old_period and (
                    (not aliases and row['form'] == '13F-HR') or
                    (aliases and row['form'] == '13F-HR/A' and row['accessionNumber'] not in aliases[0]['sourceAccessions']))
                    for row in filings):
                continue
            try:
                if old_period not in cached_artifacts:
                    prior = artifact('holding-comparisons.json')
                    cached_artifacts[old_period] = (artifact('manifest.json'),
                                                   {item['cik']: item for item in prior['managers']})
                prior_manifest, prior_comparisons = cached_artifacts[old_period]
                if aliases:
                    amended = refresh_historical(client, evidence_dir, aliases, old_period, prior_manifest,
                                                 prior_comparisons.get(cik), policy)
                else:
                    amended = backfill_historical(client, evidence_dir, labels, old_period, prior_manifest, policy)
            except (ValueError, OSError, KeyError, TypeError) as error:
                print(f'{cik} {current["legalName"]}: {old_period} amendment: {error}. Keeping archived snapshot.', flush=True)
                failed += 1
            else:
                historical_snapshots.append(amended)
                amended_sources[old_period, cik] = {source['accession'] for source in amended[0]['sources']}
                print(f'{cik} {current["legalName"]}: archived {old_period} filing verified', flush=True)
            if client.stopped or client.retry_blocked or client.budget_exhausted:
                break
        if client.stopped or client.retry_blocked or client.budget_exhausted:
            break

    stale = [cik for cik, comparison in comparisons.items()
             if superseded_comparison(cik, comparison, amended_sources)]
    for cik in stale:
        del comparisons[cik]
    quarters, archived_comparisons = published_quarters(
        archives, cached_artifacts, labels_by_cik, sources_by_cik, historical_snapshots)
    comparison_updates, comparison_failures = rebuild_amended_comparisons(
        client, evidence_dir, quarters, archived_comparisons, labels_by_cik, comparisons, policy)
    failed += comparison_failures
    comparison_changed = bool(stale)
    for (period, cik), (_, comparison) in comparison_updates.items():
        if cik not in labels_by_cik or labels_by_cik[cik][0]['reportDate'] != period or comparisons.get(cik) == comparison:
            continue
        if comparison:
            comparisons[cik] = comparison
        else:
            comparisons.pop(cik, None)
        comparison_changed = True
    status_changed = holdbacks != previous_holdbacks
    if status_changed:
        manifest['filingHoldbacks'] = holdbacks
    if changed:
        rows = [row for items in rows_by_cik.values() for row in items]
        now = clock()
        latest = max([manifest['lastChecked'], *(item['checkedAt'] for item in manifest.get('refreshEvidence', {}).values())])
        manifest.update(asOf=now.date().isoformat(), preparedAt=now.isoformat(), lastChecked=latest,
                        freshnessLabel=f'Latest source verification {latest}; mixed-period partial coverage',
                        sourceReportDates=sorted({labels[0]['reportDate'] for labels in labels_by_cik.values()}),
                        sources=[row for items in sources_by_cik.values() for row in items],
                        totalEquityValueUsd=sum(row['value'] for row in rows), holdingsRowCount=len(rows))
        validate_generation(rows, coverage, manifest, scope)
        historical_snapshots.insert(0, (manifest, coverage, rows, comparisons))
    if historical_snapshots or comparison_updates:
        update_archive(sec_data, scope, *historical_snapshots, amended_sources=amended_sources,
                       comparison_updates=comparison_updates)
    if changed or comparison_changed or status_changed:
        generation = publish(sec_data, generation, manifest, coverage, rows, comparisons, scope)
    print(f'Updated {changed} reporting entities, {len(amended_sources)} archived amendments; '
          f'{failed} failed checks; generation {generation}', flush=True)
    return bool(failed)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence-dir', required=True, type=Path)
    args = parser.parse_args()
    evidence_dir = args.evidence_dir.resolve()
    evidence_dir.mkdir()
    raise SystemExit(refresh(Path(__file__).resolve().parent / 'sec-data', evidence_dir, Client(SEC_USER_AGENT)))

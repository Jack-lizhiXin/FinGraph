"""Verify source predictions, the SQLite snapshot, every metric group and HTTP contracts."""
import argparse
import csv
import json
import hashlib
import math
import sqlite3
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import urlopen

BASE = Path(__file__).resolve().parents[1]
RUN = BASE.parent / 'gnn_project_20261119/outputs/run_20261119_001'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--url')
    parser.add_argument('--sources-root', type=Path, default=BASE.parent)
    parser.add_argument('--require-sources', action='store_true')
    args = parser.parse_args()
    db = sqlite3.connect(BASE / 'data/snapshot.sqlite')
    db.row_factory = sqlite3.Row
    meta = json.loads((BASE / 'data/meta.json').read_text(encoding='utf-8'))
    assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    assert db.execute('SELECT COUNT(*) FROM accounts').fetchone()[0] == 11087
    assert db.execute("SELECT COUNT(*),SUM(tx_count) FROM edges WHERE window='all'").fetchone()[:] == (106250, 904395)
    assert db.execute("SELECT SUM(tx_count) FROM edges WHERE window!='all'").fetchone()[0] == 904395
    checked, missing_sources = 0, []
    assert {r[0] for r in db.execute('SELECT DISTINCT model FROM predictions')} == {m['id'] for m in meta['models']}
    for model in meta['models']:
        run = args.sources_root / meta.get('source_runs', {}).get(model['id'], str(RUN))
        source = run / 'predictions' / (model['id'] + '.csv')
        if not source.exists():
            missing_sources.append(model['id'])
            if args.require_sources:
                raise FileNotFoundError(source)
            continue
        assert hashlib.sha256(source.read_bytes()).hexdigest() == meta['source_hashes']['predictions'][model['id']]
        with source.open(encoding='utf-8-sig') as stream:
            originals = {row['account_id']: row for row in csv.DictReader(stream)}
        rows = db.execute('''SELECT a.*,p.score,p.predicted,p.threshold FROM accounts a
            JOIN predictions p ON a.id=p.account_id WHERE p.model=?''', (source.stem,)).fetchall()
        assert len(rows) == len(originals) == 11087
        for row in rows:
            original = originals[row['id']]
            assert row['score'] == float(original['score'])
            assert row['predicted'] == int(original['predicted'])
            assert row['threshold'] == float(original['threshold'])
            assert row['role'] == int(original['original_label'])
            assert row['eligible'] == (original['eligible'] == 'True')
            assert row['split'] == original['split']
            checked += 1
    for metric in meta['metrics']:
        condition = {'all': '', 'active': ' AND a.active=1', 'inactive': ' AND a.active=0'}[metric['group']]
        rows = db.execute('''SELECT a.id,a.role,p.score,p.predicted FROM accounts a
            JOIN predictions p ON a.id=p.account_id WHERE a.eligible=1 AND a.split=? AND p.model=?'''
            + condition + ' ORDER BY p.score DESC,a.id', (metric['split'], metric['model'])).fetchall()
        n, positives = len(rows), sum(r['role'] == 1 for r in rows)
        tp = sum(r['predicted'] == 1 and r['role'] == 1 for r in rows)
        fp = sum(r['predicted'] == 1 and r['role'] == 0 for r in rows)
        assert [n, positives, tp, fp, positives-tp, n-positives-fp] == [metric[k] for k in ('n','positive_count','tp','fp','fn','tn')]
        precision = tp / (tp + fp) if tp + fp else None
        assert (precision is None and metric['precision'] is None) or math.isclose(precision, metric['precision'], abs_tol=1e-12)
        hits, prev_hits, ap = 0, 0, 0.0
        for i, row in enumerate(rows):
            hits += int(row['role'] == 1)
            if i == n-1 or row['score'] != rows[i+1]['score']:
                ap += (hits-prev_hits)/positives * hits/(i+1)
                prev_hits = hits
        assert math.isclose(ap, metric['ap'], abs_tol=1e-12), (metric['model'], metric['split'], metric['group'], ap, metric['ap'])
        k = math.ceil(.05*n)
        assert k == metric['top5_k']
        assert sum(r['role'] == 1 for r in rows[:k]) == metric['top5_positive_count']
        # Independent pair-count AUC: for each tied score block, count lower negatives plus half tied negatives.
        lower_negatives, pair_credit = 0, 0.0
        ascending = list(reversed(rows))
        i = 0
        while i < n:
            j = i + 1
            while j < n and ascending[j]['score'] == ascending[i]['score']:
                j += 1
            block_pos = sum(r['role'] == 1 for r in ascending[i:j])
            block_neg = j - i - block_pos
            pair_credit += block_pos * (lower_negatives + block_neg / 2)
            lower_negatives += block_neg
            i = j
        assert math.isclose(pair_credit / (positives * (n-positives)), metric['roc_auc'], abs_tol=1e-12)
        for key, value in {'recall':tp/positives, 'f1':2*tp/(2*tp+fp+positives-tp),
                           'accuracy':(tp+n-positives-fp)/n,
                           'recall_at5':sum(r['role']==1 for r in rows[:k])/positives}.items():
            assert math.isclose(value, metric[key], abs_tol=1e-12), key
    for item in meta.get('baseline', {}).get('downloads', []):
        assert hashlib.sha256((BASE/'data/baseline_run'/item['name']).read_bytes()).hexdigest() == item['sha256']
    # The displayed precision-recall curve is a step curve whose area must equal AP.
    for model, points in meta['curves'].items():
        area = sum((b[0]-a[0])*b[1] for a,b in zip(points, points[1:]))
        expected = next(m['ap'] for m in meta['metrics'] if m['model']==model and m['split']=='test' and m['group']=='all')
        assert math.isclose(area, expected, abs_tol=1e-12), ('PR step area', model)
    result = {'source_predictions_checked': checked, 'source_checks_skipped': missing_sources,
              'metrics_recomputed': len(meta['metrics']), 'sqlite_integrity': 'ok'}
    if args.url:
        def get(path, **params):
            with urlopen(args.url + path + '?' + urlencode(params), timeout=15) as response:
                assert response.status == 200
                return json.load(response)
        assert get('/api/meta')['selection']['selected_gnn'] == 'sage_seed42'
        assert get('/api/accounts', split='test', active='all', eligible='1')['total'] == 1491
        assert get('/api/accounts', split='test', active='all', eligible='all')['total'] == 1664
        assert get('/api/accounts', split='test', active='all', flag='1')['total'] == 0
        for model in meta['models']:
            actual = get('/api/account/4379', model=model['id'])
            expected = db.execute('SELECT score FROM predictions WHERE model=? AND account_id=?', (model['id'], '4379')).fetchone()[0]
            assert actual['score'] == expected and actual['role'] == 1
        isolated = get('/api/graph', account=meta['demos']['isolated'])
        assert len(isolated['nodes']) == 1 and not isolated['edges']
        one = get('/api/graph', account='124', hops=1)
        two = get('/api/graph', account='124', hops=2)
        for graph in [one, two, get('/api/graph', account='4379', month='2025-07')]:
            ids = {n['id'] for n in graph['nodes']}
            assert len(ids) <= 40 and len(graph['edges']) <= 180
            for e in graph['edges']:
                assert e['src'] in ids and e['dst'] in ids
                source = db.execute('SELECT tx_count FROM edges WHERE window=? AND id=?', (graph['window'], e['id'])).fetchone()
                assert source[0] == e['tx_count']
        assert any(n['hop'] == 2 for n in two['nodes'])
        for bad in ['/api/account/999999999', '/api/accounts?model=missing']:
            try:
                urlopen(args.url+bad, timeout=15)
                raise AssertionError('Invalid request accepted')
            except HTTPError as error:
                assert error.code in (400, 404)
        with urlopen(args.url+'/api/export?split=test&active=all', timeout=15) as response:
            exported = list(csv.DictReader(response.read().decode('utf-8-sig').splitlines()))
            assert len(exported) == 1491
        for item in meta.get('baseline', {}).get('downloads', []):
            with urlopen(args.url+'/api/baseline-download?file='+item['name'], timeout=15) as response:
                assert hashlib.sha256(response.read()).hexdigest() == item['sha256']
                assert 'attachment' in response.headers['Content-Disposition']
        for name in ('../../server.py', 'snapshot.sqlite', 'not-found.csv'):
            try:
                urlopen(args.url+'/api/baseline-download?'+urlencode({'file':name}),timeout=15)
                raise AssertionError('Unexpected file exposed')
            except HTTPError as error:
                assert error.code == 404
        result['api_contracts'] = 'passed'
        result['example_graph'] = {'one_hop_nodes':len(one['nodes']), 'two_hop_nodes':len(two['nodes'])}
    print(json.dumps(result, ensure_ascii=False))
    db.close()


if __name__ == '__main__':
    main()

"""Build a read-only web snapshot from the supplied, immutable experiment outputs."""
import csv
import argparse
import hashlib
import json
import shutil
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np

BASE = Path(__file__).resolve().parents[1]
WORKSPACE = BASE.parent
HANDOFF = WORKSPACE / 'gnn_baseline_handoff_20261117'
RUN = WORKSPACE / 'gnn_project_20261119/outputs/run_20261119_001'
OUT = BASE / 'data'


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def read_csv(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def main():
    global HANDOFF, RUN, OUT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--handoff', type=Path, default=HANDOFF)
    parser.add_argument('--gnn-run', type=Path, default=RUN)
    parser.add_argument('--baseline-run', type=Path)
    parser.add_argument('--output', type=Path, default=OUT)
    args = parser.parse_args()
    HANDOFF, RUN, OUT = args.handoff.resolve(), args.gnn_run.resolve(), args.output.resolve()
    baseline_run = args.baseline_run.resolve() if args.baseline_run else None
    OUT.mkdir(exist_ok=True)
    selection = read_json(RUN / 'selection.json')
    if baseline_run:
        baseline_selection = read_json(baseline_run / 'selection.json')
        assert baseline_selection['identity'] == selection['identity']
        assert baseline_selection['frozen_before_test_evaluation']
    excluded = {'logistic_matched', 'extra_trees_matched'} if baseline_run else set()
    for relative, expected in selection['identity'].items():
        actual = hashlib.sha256((HANDOFF / relative).read_bytes()).hexdigest()
        if actual != expected:
            raise ValueError(f'Dataset identity mismatch: {relative}')
    with np.load(HANDOFF / 'data/graph_original.npz', allow_pickle=False) as source:
        graph = dict(source)
    with np.load(HANDOFF / 'data/labels_and_masks.npz', allow_pickle=False) as source:
        labels = dict(source)
    ids = graph['account_ids'].tolist()
    assert ids == labels['account_ids'].tolist()
    attributes = {row['account_id']: row for row in read_csv(HANDOFF / 'provenance/source_node_attributes.csv')}
    split_rows = read_csv(HANDOFF / 'provenance/account_split.csv')
    splits = {row['account_id']: ('val' if row['split'] == 'validation' else row['split']) for row in split_rows}
    index_by_id = {account: i for i, account in enumerate(ids)}
    mapping = read_csv(HANDOFF / 'provenance/node_mapping.csv')
    assert all(ids[int(row['node_index'])] == row['account_id'] for row in mapping)

    temporary = OUT / 'snapshot.building.sqlite'
    if temporary.exists():
        temporary.unlink()
    db = sqlite3.connect(temporary)
    db.executescript('''
        CREATE TABLE accounts (id TEXT PRIMARY KEY, node_index INTEGER UNIQUE, role INTEGER,
            split TEXT, eligible INTEGER, active INTEGER, tx_count INTEGER, in_tx_count INTEGER,
            out_tx_count INTEGER, self_tx_count INTEGER, in_degree INTEGER, out_degree INTEGER,
            age REAL, region TEXT, customer_type TEXT);
        CREATE TABLE predictions (model TEXT, account_id TEXT, score REAL, predicted INTEGER,
            threshold REAL, PRIMARY KEY(model,account_id));
        CREATE TABLE edges (window TEXT, id TEXT, src TEXT, dst TEXT, tx_count INTEGER,
            self_transfer INTEGER, negative_count INTEGER, first_time TEXT, last_time TEXT,
            PRIMARY KEY(window,id));
    ''')
    account_rows = []
    for i, account in enumerate(ids):
        x = graph['x_raw'][i].astype(int).tolist()
        a = attributes[account]
        account_rows.append((account, i, int(labels['y_role'][i]), splits[account],
                             int(labels['y_suspect'][i] != -1), *x,
                             float(a['account_age_months']), a['region_code'], a['customer_type']))
    db.executemany('INSERT INTO accounts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', account_rows)

    model_names = {'sage': 'GraphSAGE', 'gcn': 'GCN', 'mlp': 'MLP',
                   'logistic_matched': '逻辑回归', 'extra_trees_matched': 'ExtraTrees',
                   'logistic_retrained': '逻辑回归', 'random_forest': '随机森林',
                   'extra_trees': 'ExtraTrees', 'structural_rules_matched': '结构规则'}
    metrics = [row for row in read_csv(RUN / 'metrics.csv') if row['model'] not in excluded]
    if baseline_run:
        metrics.extend(read_csv(baseline_run / 'metrics.csv'))
    for row in metrics:
        for key, value in list(row.items()):
            if key not in ('model', 'split', 'group'):
                row[key] = float(value) if value else None
                if row[key] is not None and row[key].is_integer() and key in ('n', 'positive_count', 'negative_count', 'tp', 'fp', 'tn', 'fn', 'top5_k', 'top5_positive_count'):
                    row[key] = int(row[key])
    models, curves = [], {}
    prediction_sources = {}
    prediction_paths = [p for p in sorted((RUN / 'predictions').glob('*.csv')) if p.stem not in excluded]
    if baseline_run:
        prediction_paths.extend(sorted((baseline_run / 'predictions').glob('*.csv')))
    source_runs = {}
    for path in prediction_paths:
        rows = read_csv(path)
        model = path.stem
        assert len(rows) == len(ids) and len({r['account_id'] for r in rows}) == len(ids)
        assert set(r['account_id'] for r in rows) == set(ids)
        threshold = float(rows[0]['threshold'])
        inserts = []
        for row in rows:
            account = row['account_id']
            i = index_by_id[account]
            assert splits[account] == row['split']
            assert int(row['original_label']) == int(labels['y_role'][i])
            assert int(row['label']) == int(labels['y_suspect'][i])
            assert (row['eligible'] == 'True') == (labels['y_suspect'][i] != -1)
            assert (row['has_transactions'] == 'True') == bool(graph['x_raw'][i, 0])
            assert row['model'] == model
            score, predicted = float(row['score']), int(row['predicted'])
            assert np.isfinite(score) and 0 <= score <= 1
            assert float(row['threshold']) == threshold and int(score >= threshold) == predicted
            inserts.append((model, account, score, predicted, threshold))
        db.executemany('INSERT INTO predictions VALUES (?,?,?,?,?)', inserts)
        kind = model.split('_seed')[0]
        seed = int(model.split('_seed')[1]) if '_seed' in model else None
        if baseline_run and path.parent.parent == baseline_run:
            seed = baseline_selection['models'][model]['seed']
        models.append({'id': model, 'name': model_names[kind], 'seed': seed,
                       'primary': seed in (None, 42), 'threshold': threshold,
                       'uses_graph': kind in ('sage', 'gcn'),
                       'selected': model == selection['selected_gnn'],
                       'run': path.parent.parent.name,
                       'retrained': bool(baseline_run and path.parent.parent == baseline_run)})
        source_runs[model] = path.parent.parent.relative_to(WORKSPACE).as_posix() if path.parent.parent.is_relative_to(WORKSPACE) else str(path.parent.parent)
        prediction_sources[model] = hashlib.sha256(path.read_bytes()).hexdigest()
        test = [r for r in rows if r['split'] == 'test' and r['eligible'] == 'True']
        test.sort(key=lambda r: -float(r['score']))
        positives = sum(int(r['label']) for r in test)
        tp, fp, points = 0, 0, [[0, 1]]
        for j, row in enumerate(test):
            tp += int(row['label']); fp += 1 - int(row['label'])
            if j == len(test) - 1 or row['score'] != test[j + 1]['score']:
                points.append([tp / positives, tp / (tp + fp)])
        curves[model] = points

    monthly = []
    for window, source in [('all', HANDOFF / 'data/graph_original.npz')] + [(p.stem, p) for p in sorted((HANDOFF / 'snapshots').glob('*.npz'))]:
        with np.load(source, allow_pickle=False) as archive:
            g = dict(archive)
        assert g['account_ids'].tolist() == ids
        origin = datetime.fromisoformat('2025-07-01' if window == 'all' else window + '-01')
        edge_rows = []
        for j, edge in enumerate(g['edge_ids']):
            s, t = map(int, g['edge_index'][:, j])
            counts = g['edge_attr'][j].astype(int).tolist()
            first, last = [(origin + timedelta(seconds=int(v))).strftime('%Y-%m-%d %H:%M:%S') for v in g['edge_time_bounds'][j]]
            edge_rows.append((window, str(edge), ids[s], ids[t], *counts, first, last))
        db.executemany('INSERT INTO edges VALUES (?,?,?,?,?,?,?,?,?)', edge_rows)
        if window != 'all':
            monthly.append({'month': window, 'pairs': len(edge_rows), 'transactions': int(g['edge_attr'][:, 0].sum()),
                            'active': int((g['x'][:, 0] > 0).sum())})
    db.executescript('''
        CREATE INDEX edges_src ON edges(window,src,tx_count DESC);
        CREATE INDEX edges_dst ON edges(window,dst,tx_count DESC);
        CREATE INDEX predictions_rank ON predictions(model,score DESC,account_id);
        CREATE INDEX predictions_account ON predictions(account_id);
        CREATE INDEX edges_src_any_window ON edges(src,window);
        CREATE INDEX edges_dst_any_window ON edges(dst,window);
        CREATE INDEX accounts_filter ON accounts(split,active,eligible);
        ANALYZE;
    ''')
    db.row_factory = sqlite3.Row
    demo = {}
    for name, condition in [('network', 'a.in_degree+a.out_degree>=15 AND a.eligible=1'),
                            ('active', 'a.active=1 AND a.eligible=1'), ('isolated', 'a.active=0 AND a.eligible=1'),
                            ('suspect', 'a.active=1 AND a.role=1'), ('victim', 'a.active=1 AND a.role=2')]:
        row = db.execute(f'''SELECT a.id FROM accounts a JOIN predictions p ON a.id=p.account_id
            WHERE p.model=? AND a.split='test' AND {condition} ORDER BY p.score DESC,a.node_index LIMIT 1''',
                         (selection['selected_gnn'],)).fetchone()
        demo[name] = row['id'] if row else None
    meta = {'title': '溯流 · 金融风险研究工作台', 'run': RUN.name,
            'dataset': read_json(HANDOFF / 'schema.json')['dataset_version'],
            'statistics': read_json(HANDOFF / 'statistics.json'), 'selection': selection,
            'models': models, 'metrics': metrics, 'curves': curves, 'months': monthly,
            'demos': demo, 'features': read_json(HANDOFF / 'schema.json')['features'],
            'transactions': int(graph['edge_attr'][:, 0].sum()), 'pairs': len(graph['edge_ids']),
            'negative_transactions': int(graph['edge_attr'][:, 2].sum()),
            'self_transactions': int(graph['edge_attr'][graph['edge_attr'][:, 1] == 1, 0].sum()),
            'source_hashes': {'dataset': selection['identity'], 'predictions': prediction_sources},
            'source_runs': source_runs,
            'verified': read_json(RUN / 'verification.json')}
    if baseline_run:
        download_dir = OUT / 'baseline_run'
        download_dir.mkdir(exist_ok=True)
        download_names = ('protocol.json', 'selection.json', 'validation_search.csv',
                          'metrics.csv', 'metrics.json', 'manifest.json', 'verification.json')
        downloads = []
        for name in download_names:
            source = baseline_run / name
            shutil.copyfile(source, download_dir / name)
            downloads.append({'name': name, 'sha256': hashlib.sha256(source.read_bytes()).hexdigest(),
                              'bytes': source.stat().st_size})
        meta['baseline'] = {'run': baseline_run.name, 'selection': baseline_selection,
                            'protocol': read_json(baseline_run / 'protocol.json'),
                            'manifest': read_json(baseline_run / 'manifest.json'),
                            'verification': read_json(baseline_run / 'verification.json'),
                            'search': read_csv(baseline_run / 'validation_search.csv'),
                            'downloads': downloads}
    db.commit()
    assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    counts = {t: db.execute(f'SELECT COUNT(*) FROM {t}').fetchone()[0] for t in ('accounts', 'predictions', 'edges')}
    db.close()
    temporary.replace(OUT / 'snapshot.sqlite')
    (OUT / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False, allow_nan=False, separators=(',', ':')), encoding='utf-8')
    print(json.dumps({'tables': counts, 'demos': demo, 'database_bytes': (OUT / 'snapshot.sqlite').stat().st_size}, ensure_ascii=False))


if __name__ == '__main__':
    main()

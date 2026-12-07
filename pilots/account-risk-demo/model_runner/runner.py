"""Predict with trusted frozen models; never manufacture supervised labels."""
import argparse
from collections import Counter
import csv
from datetime import datetime, timezone
import hashlib
import importlib
import importlib.metadata
import json
import math
from pathlib import Path
import sys
import time

APP = Path(__file__).resolve().parents[1]
FEATURES = ('has_tx', 'tx_count', 'in_tx_count', 'out_tx_count', 'self_tx_count', 'in_degree', 'out_degree')
FAMILIES = ('structural_rules', 'logistic', 'random_forest', 'extra_trees', 'mlp', 'gcn', 'sage')
ALIASES = {'rules':'structural_rules','lr':'logistic','rf':'random_forest','extratrees':'extra_trees','graphsage':'sage'}


def activate_local_dependencies():
    for folder in (APP.parent / 'matched_baselines_20261126/dependencies', APP.parent / 'augmentation_20261126/dependencies'):
        if folder.is_dir():
            sys.path.insert(0, str(folder))


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def write_json(path, data):
    Path(path).write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')


def sha256(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1048576), b''):
            h.update(block)
    return h.hexdigest()


def read_csv(path):
    with Path(path).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def environment(families=FAMILIES, assets_dir=None):
    activate_local_dependencies()
    modules = ['numpy']
    if any(f in ('logistic', 'random_forest', 'extra_trees') for f in families):
        modules += ['sklearn', 'joblib']
    if any(f in ('mlp', 'gcn', 'sage') for f in families):
        modules += ['torch', 'torch_geometric']
    versions, errors = {}, {}
    for module in modules:
        try:
            imported = importlib.import_module(module)
            versions[module] = getattr(imported, '__version__', 'available')
        except Exception as exc:
            errors[module] = f'{type(exc).__name__}: {exc}'
    assets_path = Path(assets_dir or APP / 'model_assets')
    assets_ok = (assets_path / 'manifest.json').is_file()
    return {'available': not errors and assets_ok, 'python': sys.executable, 'python_version': sys.version,
            'versions': versions, 'errors': errors, 'assets_available': assets_ok,
            'assets_dir': str(assets_path), 'supported_modes': ['predict'],
            'augmentation_policy': 'Requires explicitly provided independent labels and a separately frozen training protocol',
            'families': list(families)}


def load_input(folder):
    import numpy as np
    folder = Path(folder)
    accounts = read_csv(folder / 'accounts.csv')
    transactions = read_csv(folder / 'transactions.csv')
    labels = read_csv(folder / 'labels.csv')
    ids = [row['account_id'] for row in accounts]
    if not ids or len(ids) != len(set(ids)):
        raise ValueError('Accounts must be nonempty and unique')
    lookup = {account: i for i, account in enumerate(ids)}
    label_map = {row['account_id']: int(row['label']) for row in labels}
    if len(label_map) != len(labels) or set(label_map) != set(ids):
        raise ValueError('Labels must map one-to-one to every account')
    if not all(value in (-1, 0, 1, 2) for value in label_map.values()):
        raise ValueError('Label must be -1 unknown, 0 other, 1 suspect, or 2 victim')
    raw = np.zeros((len(ids), len(FEATURES)), dtype=np.float64)
    incoming = [set() for _ in ids]
    outgoing = [set() for _ in ids]
    pairs = Counter()
    edges = []
    for row in transactions:
        source, target = row['source'], row['target']
        if source not in lookup or target not in lookup:
            raise ValueError('Transaction refers to an account outside the imported graph')
        amount = float(row['amount'])
        if not math.isfinite(amount):
            raise ValueError('Transaction amount is not finite')
        timestamp = row['timestamp']
        datetime.fromisoformat(timestamp)
        a, b = lookup[source], lookup[target]
        raw[a, 1] += 1
        if a == b:
            raw[a, 4] += 1
        else:
            raw[b, 1] += 1
            raw[a, 3] += 1
            raw[b, 2] += 1
            outgoing[a].add(b)
            incoming[b].add(a)
        pairs[(a, b)] += 1
        edges.append({'source': source, 'target': target, 'timestamp': timestamp, 'amount': amount})
    raw[:, 0] = raw[:, 1] > 0
    raw[:, 5] = [len(values) for values in incoming]
    raw[:, 6] = [len(values) for values in outgoing]
    feature_file = folder / 'features.csv'
    if feature_file.is_file():
        supplied = read_csv(feature_file)
        supplied_map = {r['account_id']: [float(r[f]) for f in FEATURES] for r in supplied}
        if len(supplied_map) != len(supplied) or set(supplied_map) != set(ids):
            raise ValueError('Feature rows do not align with accounts')
        if not np.array_equal(raw, np.array([supplied_map[account] for account in ids])):
            raise ValueError('Supplied features differ from independently derived transaction features')
    manifest = read_json(folder / 'manifest.json')
    external = [(a,b,count) for (a,b),count in sorted(pairs.items()) if a != b]
    edge_index = np.array([[a,b] for a,b,count in external], dtype=np.int64).T if external else np.empty((2,0),dtype=np.int64)
    edge_weight = np.log1p(np.array([count for a,b,count in external],dtype=np.float32))
    hashes = {name: sha256(folder / name) for name in ('accounts.csv','transactions.csv','labels.csv','manifest.json')}
    if feature_file.is_file():
        hashes['features.csv'] = sha256(feature_file)
    return {'accounts': accounts, 'ids': ids, 'labels': np.array([label_map[x] for x in ids]),
            'raw': raw, 'edge_index': edge_index, 'edge_weight': edge_weight, 'edges': edges,
            'manifest': manifest, 'input_sha256': hashes}


def load_assets(folder):
    folder = Path(folder).resolve()
    manifest = read_json(folder / 'manifest.json')
    if tuple(manifest['features']) != FEATURES:
        raise ValueError('Model feature contract differs from importer')
    for relative, expected in manifest['sha256'].items():
        path = (folder / relative).resolve()
        if not path.is_relative_to(folder) or sha256(path) != expected:
            raise ValueError('Trusted model asset checksum mismatch: ' + relative)
    return manifest


def transform(raw, assets_dir):
    import numpy as np
    params = read_json(Path(assets_dir) / 'preprocessing.json')['full_window']
    x = raw.astype(np.float64).copy()
    x[:, 1:] = np.log1p(x[:, 1:])
    x = ((x - np.asarray(params['mean'])) / np.asarray(params['scale'])).astype(np.float32)
    if not np.isfinite(x).all():
        raise ValueError('Nonfinite transformed features')
    return x


def score_models(data, families, assets_dir):
    import numpy as np
    assets_dir = Path(assets_dir)
    assets = load_assets(assets_dir)
    x = transform(data['raw'], assets_dir)
    output = {}
    for family in families:
        item = next(model for model in assets['models'] if model['family'] == family)
        threshold = float(item['threshold'])
        if family == 'structural_rules':
            params = item['params']
            scores = ((data['raw'][:, 4] >= params['self_tx_count_min']).astype(float)
                      + (data['raw'][:, 1] >= params['tx_count_p99']).astype(float)) / 2
        elif family in ('logistic', 'random_forest', 'extra_trees'):
            import joblib
            bundle = joblib.load(assets_dir / item['checkpoint'])
            scores = bundle['model'].predict_proba(x)[:, 1]
        else:
            import torch
            from .networks import AccountNetwork
            torch.set_num_threads(4)
            bundle = torch.load(assets_dir / item['checkpoint'], map_location='cpu', weights_only=True)
            cfg = bundle['config']
            model = AccountNetwork(cfg['kind'], cfg['hidden'], cfg['dropout'])
            model.load_state_dict(bundle['state_dict'])
            model.eval()
            with torch.inference_mode():
                scores = torch.sigmoid(model(torch.as_tensor(x), torch.as_tensor(data['edge_index']),
                                              torch.as_tensor(data['edge_weight']))).numpy()
        if not np.isfinite(scores).all() or np.any((scores < 0) | (scores > 1)):
            raise ValueError('Model returned invalid probabilities: ' + family)
        ranks = np.empty(len(scores), dtype=int)
        ranks[np.lexsort((np.array(data['ids']), -scores))] = np.arange(1, len(scores) + 1)
        output[item['id']] = {'metadata': item, 'scores': scores, 'threshold': threshold, 'ranks': ranks}
    return output


def run(args):
    started = time.perf_counter()
    activate_local_dependencies()
    families = [ALIASES.get(value.strip(), value.strip()) for value in args.families.split(',') if value.strip()]
    if not families or len(families) != len(set(families)) or any(value not in FAMILIES for value in families):
        raise ValueError('Choose unique supported families: ' + ','.join(FAMILIES))
    if args.check_environment:
        return environment(families, args.assets_dir)
    if not args.input_dir or not args.output_dir:
        raise ValueError('--input-dir and --output-dir are required')
    out = Path(args.output_dir).resolve()
    out.mkdir(parents=True, exist_ok=False)
    write_json(out / 'progress.json', {'status':'running','stage':'input_validation'})
    data = load_input(args.input_dir)
    supervised = int(((data['labels'] == 0) | (data['labels'] == 1)).sum())
    if args.mode != 'predict':
        status = 'blocked_missing_labels' if not supervised else 'blocked_training_protocol_required'
        result = {'status':status,'mode':args.mode,'metrics':[],'predictions':[],
                  'reason': '输入全部为未知或受害人标签，没有可加入监督训练的样本。' if not supervised else '已有标注，但尚需固定独立验证/测试协议后才能启动训练。',
                  'summary':{'accounts':len(data['ids']),'supervised':supervised},
                  'input_sha256':data['input_sha256'],'runtime_seconds':time.perf_counter()-started}
        write_json(out / 'results.json', result)
        write_json(out / 'progress.json', {'status':status,'stage':'blocked','reason':result['reason']})
        return result
    env = environment(families, args.assets_dir)
    if not env['available']:
        result = {'status':'blocked_missing_environment','mode':args.mode,'environment':env,'metrics':[],'predictions':[]}
        write_json(out / 'results.json', result)
        write_json(out / 'progress.json', {'status':result['status'],'stage':'blocked'})
        return result
    write_json(out / 'progress.json', {'status':'running','stage':'frozen_model_inference'})
    scores = score_models(data, families, args.assets_dir)
    predictions, csv_rows = [], []
    for index, account in enumerate(data['accounts']):
        feature_values = {name:int(data['raw'][index,i]) for i,name in enumerate(FEATURES)}
        row = {'account_id':account['account_id'],'case_id':account.get('case_id',''),'label':int(data['labels'][index]),
               'features':feature_values,'scores':{}}
        for model_id, values in scores.items():
            score = float(values['scores'][index])
            item = {'score':score,'threshold':values['threshold'],'predicted':int(score >= values['threshold']),
                    'rank':int(values['ranks'][index])}
            row['scores'][model_id] = item
            csv_rows.append({'account_id':account['account_id'],'case_id':account.get('case_id',''),
                             'label':row['label'],'model':model_id,**item,**feature_values})
        predictions.append(row)
    source_manifest = data['manifest']
    provenance = source_manifest.get('provenance', {})
    source = source_manifest.get('source') or {'kind':provenance.get('kind','imported_graph'),
              'name':source_manifest.get('name','新增账户图'),
              'description':provenance.get('notes','用户导入的独立账户图，使用原固定模型进行推理。'),
              'url':provenance.get('source_url')}
    unknown = int((data['labels'] == -1).sum())
    result = {'status':'completed','mode':args.mode,'title':'新增案例图 · 固定模型评分',
              'evaluation_scope':'unlabeled_case_simulation' if unknown == len(data['ids']) else 'imported_graph_inference_only',
              'source':source,'provenance':provenance,
              'summary':{'accounts':len(data['ids']),'transactions':len(data['edges']),
                         'scenarios':len({r.get('case_id','') for r in data['accounts']} - {''}),
                         'unknown':unknown,'supervised':supervised,'models':len(scores)},
              'protocol':{'features':list(FEATURES),'preprocessing':'Original supervised-train-only scaler, no refit',
                          'graph':'Independent supplied graph; original graph not changed or connected',
                          'labels':{'-1':'unknown','0':'other','1':'suspect','2':'victim'},
                          'model_selection':'Frozen historical primary seed42 checkpoints; no retraining',
                          'threshold':'Historical original validation F1 thresholds; no calibration on uploaded data',
                          'metrics':'No holdout evaluation is established by this inference-only operation'},
              'warnings':['所有分数来自原模型对新图的推理，不是增强训练结果。',
                          '原阈值在新数据域可能失配；达到阈值不表示确认违法。',
                          '未知标签保持未知；场景中的收款方、归集账户等结构角色不用于生成监督标签。'],
              'metrics':[],'predictions':predictions,'models':list(scores),
              'model_details':[v['metadata'] for v in scores.values()],
              'graph':{'nodes':[{'id':r['account_id'],'case_id':r.get('case_id',''),'label':int(data['labels'][i])}
                                for i,r in enumerate(data['accounts'])],'edges':data['edges']},
              'input_sha256':data['input_sha256'],'model_asset_sha256':sha256(Path(args.assets_dir)/'manifest.json'),
              'environment':env,'runtime_seconds':time.perf_counter()-started,'created_at':datetime.now(timezone.utc).isoformat()}
    if unknown:
        result['warnings'].append('未知账户无独立真值，因此不计算 AP、AUC 或识别准确率。')
    reference_path = Path(args.assets_dir) / 'reference_verification.json'
    if reference_path.is_file():
        result['reference_verification'] = read_json(reference_path)
        if result['reference_verification']['status'] != 'passed_exact':
            result['warnings'].append('当前运行环境与原训练环境不同：原图重载存在浮点末位差异，恰在固定阈值附近的判定可能改变；完整差异已记录。')
        for check in result['reference_verification'].get('models', []):
            changed = check.get('threshold_decision_changes',0)
            if changed:
                result['warnings'].append(f"原图核验：{check['model']} 的 {changed}/{check['accounts']} 个账户因阈值边界的末位浮点差异发生判定变化；历史结果仍以原保存预测为准。")
    with (out/'predictions.csv').open('w',encoding='utf-8-sig',newline='') as stream:
        writer = csv.DictWriter(stream,fieldnames=list(csv_rows[0])); writer.writeheader(); writer.writerows(csv_rows)
    write_json(out/'protocol.json', result['protocol'])
    write_json(out/'results.json', result)
    write_json(out/'progress.json', {'status':'completed','stage':'complete','models':list(scores)})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-dir',type=Path)
    parser.add_argument('--output-dir',type=Path)
    parser.add_argument('--assets-dir',type=Path,default=APP/'model_assets')
    parser.add_argument('--families',default=','.join(FAMILIES))
    parser.add_argument('--mode',choices=('predict','augmentation','new_dataset'),default='predict')
    parser.add_argument('--check-environment',action='store_true')
    args = parser.parse_args()
    try:
        result = run(args)
        summary = result if args.check_environment else {k:result[k] for k in ('status','mode','summary','reason','runtime_seconds') if k in result}
        print(json.dumps(summary,ensure_ascii=False,allow_nan=False),flush=True)
    except Exception as exc:
        print(json.dumps({'status':'failed','error':f'{type(exc).__name__}: {exc}'},ensure_ascii=False),flush=True)
        raise


if __name__ == '__main__':
    main()

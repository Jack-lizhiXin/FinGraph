"""Local staging and experiment plans. This module NEVER executes model training.

Imported label -1 means unknown, while imported label 2 means victim. Both are
excluded from supervision. Existing GNN binary label -1 encodes a victim; do not
mix that internal encoding with this external input contract.
"""
import base64
import binascii
import csv
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import threading
import uuid
import zipfile

FEATURES = ['has_tx', 'tx_count', 'in_tx_count', 'out_tx_count',
            'self_tx_count', 'in_degree', 'out_degree']
MODEL_NAMES = {'structural_rules': '结构规则', 'logistic': '逻辑回归',
               'random_forest': '随机森林', 'extra_trees': 'ExtraTrees',
               'mlp': 'MLP', 'gcn': 'GCN', 'sage': 'GraphSAGE'}
PROVENANCE_NAMES = {'private_original': '原始业务数据', 'public_transactions': '公开交易数据',
                    'case_reconstruction': '公开案例重建数据', 'synthetic': '合成数据'}
SCHEMAS = {
    'accounts': {'required': ['account_id'], 'optional': ['case_id'], 'aliases': {
        '账户ID': 'account_id', '账户id': 'account_id', '账户编号': 'account_id',
        '账号': 'account_id', '账户': 'account_id', '案例ID': 'case_id', '案例编号': 'case_id'}},
    'transactions': {'required': ['source', 'target', 'timestamp'], 'optional': ['amount'], 'aliases': {
        '付款账户': 'source', '付款方账号': 'source', '转出账户': 'source', '源账户': 'source',
        '收款账户': 'target', '收款方账号': 'target', '转入账户': 'target', '目标账户': 'target',
        '交易时间': 'timestamp', '时间': 'timestamp', '交易金额': 'amount', '金额': 'amount'}},
    'labels': {'required': ['account_id', 'label'], 'optional': [], 'aliases': {
        '账户ID': 'account_id', '账户id': 'account_id', '账户编号': 'account_id',
        '账号': 'account_id', '账户': 'account_id', '标签': 'label', '风险标签': 'label'}}}
BASE_REFERENCE = {
    'dataset': 'gnn_baseline_v1_20261117', 'run': 'run_20261119_001',
    'identity': {
        'data/graph_original.npz': '3254e54cb08e654755d1a850ca2e6914c0726c7c4bc806406ebab46a3538f50d',
        'data/labels_and_masks.npz': '8d9eb14279f25b4b2dc95d17a26a1f0c8be996ea680b484b6927396b13e232b4',
        'preprocessing.json': '80a6151e07247ef0820a453c49874c71c7cd9086157af86a104b6d76eafc1178',
        'schema.json': '95558fdd6177bdcea68cb08edf1e36caa165bcaa5d908b3e5b5d093825d659b7'}}


def _now():
    return datetime.now(timezone.utc).isoformat()


def _text(value, field, maximum=500, required=True):
    if not isinstance(value, str):
        raise ValueError(field + ' 必须为文本')
    value = value.strip()
    if (required and not value) or len(value) > maximum or any(ord(c) < 32 for c in value if c not in '\n\t'):
        raise ValueError(field + ' 为空、过长或包含控制字符')
    return value


def _identifier(value, field='account_id'):
    if isinstance(value, bool) or value is None:
        raise ValueError(field + ' 必须为非空账户标识')
    if isinstance(value, float):
        if not value.is_integer() or abs(value) > 2**53:
            raise ValueError(field + ' 请在 Excel 中以文本保存，避免精度损失')
        value = str(int(value))
    elif isinstance(value, int):
        if abs(value) > 2**53:
            raise ValueError(field + ' 请在 Excel 中以文本保存，避免精度损失')
        value = str(value)
    value = _text(value, field, 160)
    if any(c in value for c in '\r\n\t\x00'):
        raise ValueError(field + ' 含非法控制字符')
    if value.startswith('='):
        raise ValueError(field + ' 不接受 Excel 公式；请提供原始文本标识')
    return value


def _timestamp(value, line):
    if isinstance(value, datetime):
        result = value
    elif isinstance(value, date):
        result = datetime.combine(value, datetime.min.time())
    elif isinstance(value, str):
        value = value.strip()
        if value.endswith('Z'):
            value = value[:-1] + '+00:00'
        try:
            result = datetime.fromisoformat(value)
        except ValueError:
            raise ValueError(f'交易第 {line} 行 timestamp 无法解析，请使用 ISO 日期时间') from None
    else:
        raise ValueError(f'交易第 {line} 行 timestamp 为空或不是日期时间')
    return result


def _json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n', encoding='utf-8')


def _csv(path, fields, rows):
    with path.open('w', encoding='utf-8-sig', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction='ignore', quoting=csv.QUOTE_ALL)
        writer.writeheader()
        writer.writerows(rows)


class IntakeStore:
    """Store uploads beneath runtime/imports, and review-only plans beneath runtime/plans."""
    def __init__(self, root, max_total_bytes=96*1024*1024, max_accounts=250000, max_transactions=1000000):
        self.root = Path(root).resolve()
        self.max_total_bytes = max_total_bytes
        self.max_accounts = max_accounts
        self.max_transactions = max_transactions
        self._lock = threading.RLock()

    def catalog(self):
        return {'version': 1, 'execution_enabled': False, 'status': 'awaiting_data_review',
                'models': [{'id': k, 'name': v, 'family': 'graph' if k in ('sage','gcn') else 'tabular'} for k,v in MODEL_NAMES.items()],
                'schemas': SCHEMAS,
                'provenance_kinds': [{'id': k, 'name': v} for k,v in PROVENANCE_NAMES.items()],
                'features': FEATURES, 'label_values': {'-1':'unknown', '0':'other', '1':'suspect', '2':'victim'},
                'xlsx_available': importlib.util.find_spec('openpyxl') is not None,
                'limits': {'max_total_bytes': self.max_total_bytes, 'max_accounts': self.max_accounts,
                           'max_transactions': self.max_transactions},
                'base_reference': BASE_REFERENCE}

    def templates(self, name):
        if name not in ('accounts.csv', 'transactions.csv', 'labels.csv'):
            raise KeyError('模板不存在')
        role = name[:-4]
        fields = SCHEMAS[role]['required'] + SCHEMAS[role]['optional']
        return ('\ufeff' + ','.join(fields) + '\r\n').encode('utf-8')

    def _safe_directory(self, name, create=False):
        directory = self.root / name
        if directory.is_symlink() or not directory.resolve().is_relative_to(self.root):
            raise ValueError('运行目录不能链接到外部位置')
        if create:
            directory.mkdir(parents=True, exist_ok=True)
        return directory

    def _read(self, role, uploaded):
        if not isinstance(uploaded, dict):
            raise ValueError(role + ' 必须提供 filename 和 content_base64')
        filename = _text(uploaded.get('filename'), role + '.filename', 200)
        if any(c in filename for c in '/\\:') or filename in ('.','..') or Path(filename).suffix.lower() not in ('.csv','.xlsx'):
            raise ValueError('只接受无路径的 .csv 或 .xlsx 文件名')
        encoded = uploaded.get('content_base64')
        if not isinstance(encoded, str) or len(encoded) > (self.max_total_bytes * 4 // 3 + 8):
            raise ValueError('上传内容过大或编码无效')
        try:
            content = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise ValueError('文件 Base64 编码无效') from None
        if not content or len(content) > self.max_total_bytes:
            raise ValueError('上传文件为空或超过大小限制')
        return filename, content

    def _rows(self, role, filename, content):
        max_rows = self.max_transactions if role == 'transactions' else self.max_accounts
        suffix = Path(filename).suffix.lower()
        book = None
        if suffix == '.csv':
            try:
                text = content.decode('utf-8-sig')
            except UnicodeDecodeError:
                try:
                    text = content.decode('gb18030')
                except UnicodeDecodeError:
                    raise ValueError(filename + ' 请使用 UTF-8 或 GB18030 编码') from None
            if '\x00' in text:
                raise ValueError(filename + ' 含非法空字符')
            reader = csv.reader(io.StringIO(text, newline=''), strict=True)
        else:
            if importlib.util.find_spec('openpyxl') is None:
                raise ValueError('当前 Python 未安装 openpyxl；请将 Excel 另存为 UTF-8 CSV 后导入')
            try:
                with zipfile.ZipFile(io.BytesIO(content)) as archive:
                    infos = archive.infolist()
                    if len(infos) > 20000 or sum(i.file_size for i in infos) > 512*1024*1024:
                        raise ValueError('Excel 解压规模超过限制，请使用 CSV')
                    if any(i.file_size > 1024*1024 and i.file_size > max(1,i.compress_size)*200 for i in infos):
                        raise ValueError('Excel 压缩比异常，请使用 CSV')
                from openpyxl import load_workbook
                book = load_workbook(io.BytesIO(content), read_only=True, data_only=False, keep_links=False)
                if len(book.worksheets) != 1:
                    raise ValueError('Excel 必须仅含一个数据工作表，请将目标表另存为 CSV')
                sheet = book.worksheets[0]
                if sheet.max_row and sheet.max_row > max_rows + 1:
                    raise ValueError(filename + ' 行数超过限制')
                def values():
                    for row in sheet.iter_rows():
                        if any(cell.data_type == 'f' for cell in row):
                            raise ValueError(filename + ' 含公式，请先转换为原始值')
                        yield [cell.value for cell in row]
                reader = values()
            except Exception as error:
                if book is not None:
                    book.close()
                if isinstance(error, ValueError):
                    raise
                raise ValueError('Excel 文件无法读取：' + type(error).__name__) from None
        try:
            header = next(reader, None)
            if not header:
                raise ValueError(filename + ' 缺少表头')
            if len(header) > 512:
                raise ValueError(filename + ' 列数超过 512，请只保留必要字段')
            schema = SCHEMAS[role]
            columns = [schema['aliases'].get(str(h or '').strip(), str(h or '').strip()) for h in header]
            if len(columns) != len(set(columns)) or '' in columns:
                raise ValueError(filename + ' 存在空白、重复或重复映射表头')
            missing = set(schema['required']) - set(columns)
            if missing:
                raise ValueError(filename + ' 缺少字段：' + ', '.join(sorted(missing)))
            count = 0
            for line, row in enumerate(reader, 2):
                if not row or all(v is None or v == '' for v in row):
                    continue
                if len(row) != len(columns):
                    raise ValueError(f'{filename} 第 {line} 行列数与表头不一致')
                count += 1
                if count > max_rows:
                    raise ValueError(filename + ' 行数超过限制')
                yield line, dict(zip(columns,row))
        except csv.Error as error:
            raise ValueError(filename + ' CSV 格式错误：' + str(error)) from None
        except ValueError:
            raise
        except Exception as error:
            if suffix == '.xlsx':
                raise ValueError(filename + ' Excel 数据读取失败：' + type(error).__name__) from None
            raise
        finally:
            if book is not None:
                book.close()

    def import_dataset(self, payload):
        if not isinstance(payload, dict):
            raise ValueError('请求体必须为 JSON 对象')
        name = _text(payload.get('name'), '数据名称', 120)
        provenance = payload.get('provenance')
        if not isinstance(provenance, dict) or provenance.get('kind') not in PROVENANCE_NAMES:
            raise ValueError('请选择合法的数据来源类型')
        source_url = _text(provenance.get('source_url',''), '来源网址', 2000, required=False)
        if source_url and not re.match(r'^https?://[^\s/]+(?:/[^\s]*)?$', source_url, re.IGNORECASE):
            raise ValueError('来源网址必须为 http:// 或 https:// URL')
        provenance = {'kind': provenance['kind'], 'source_name': _text(provenance.get('source_name'), '来源名称', 200),
                      'source_url': source_url, 'notes': _text(provenance.get('notes',''), '来源备注', 5000, required=False),
                      'verified': False}
        files = payload.get('files')
        if not isinstance(files, dict) or not {'accounts','transactions'}.issubset(files) or set(files)-set(SCHEMAS):
            raise ValueError('必须上传 accounts 和 transactions，labels 可选，不接受其他文件角色')
        decoded = {role:self._read(role, upload) for role,upload in files.items() if upload is not None}
        if not {'accounts','transactions'}.issubset(decoded):
            raise ValueError('accounts 和 transactions 不能为空')
        if sum(len(content) for _,content in decoded.values()) > self.max_total_bytes:
            raise ValueError('上传文件合计超过大小限制')
        accounts, features, neighbors_in, neighbors_out = {}, {}, {}, {}
        for line,row in self._rows('accounts',*decoded['accounts']):
            account = _identifier(row['account_id'])
            if account in accounts:
                raise ValueError(f'账户第 {line} 行重复 account_id：{account}')
            case = row.get('case_id')
            case = '' if case is None or case == '' else _identifier(case, 'case_id')
            accounts[account] = {'account_id':account,'case_id':case}
            features[account] = dict(account_id=account, **{f:0 for f in FEATURES})
            neighbors_in[account], neighbors_out[account] = set(), set()
        if not accounts:
            raise ValueError('账户表仅有表头或没有有效账户')
        labels = {account:-1 for account in accounts}
        if 'labels' in decoded:
            seen = set()
            label_names = {'0':0,'1':1,'2':2,'-1':-1,'other':0,'suspect':1,'victim':2,'unknown':-1,
                           '其它':0,'其他':0,'嫌疑人':1,'受害人':2,'未知':-1}
            for line,row in self._rows('labels',*decoded['labels']):
                account = _identifier(row['account_id'])
                if account not in accounts or account in seen:
                    raise ValueError(f'标签第 {line} 行账户不存在或重复：{account}')
                raw = row['label']
                if isinstance(raw,float) and raw.is_integer():
                    raw = int(raw)
                key = str(raw).strip().lower()
                if isinstance(raw,bool) or key not in label_names:
                    raise ValueError(f'标签第 {line} 行 label 必须为 0/1/2/-1 或约定角色名')
                labels[account] = label_names[key]
                seen.add(account)
        transactions, first, last, aware = [], None, None, None
        self_count, negative_count, missing_amount = 0,0,0
        for line,row in self._rows('transactions',*decoded['transactions']):
            source, target = _identifier(row['source'],'source'), _identifier(row['target'],'target')
            if source not in accounts or target not in accounts:
                raise ValueError(f'交易第 {line} 行包含账户表不存在的端点')
            when = _timestamp(row['timestamp'],line)
            current_aware = when.utcoffset() is not None
            if aware is not None and current_aware != aware:
                raise ValueError('交易时间不能混用有时区和无时区格式')
            aware = current_aware
            first, last = min(first,when) if first is not None else when, max(last,when) if last is not None else when
            raw_amount = row.get('amount')
            amount = ''
            if raw_amount is not None and str(raw_amount).strip():
                try:
                    parsed_amount = Decimal(str(raw_amount).strip())
                    if not parsed_amount.is_finite() or abs(parsed_amount) > Decimal('1e30'):
                        raise InvalidOperation
                except InvalidOperation:
                    raise ValueError(f'交易第 {line} 行 amount 必须为有限数值') from None
                amount = str(parsed_amount)
                negative_count += int(parsed_amount < 0)
            else:
                missing_amount += 1
            transactions.append({'source':source,'target':target,'timestamp':when.isoformat(),'amount':amount})
            a,b = features[source],features[target]
            a['has_tx'] = b['has_tx'] = 1
            a['tx_count'] += 1
            if source == target:
                self_count += 1
                a['self_tx_count'] += 1
            else:
                b['tx_count'] += 1
                a['out_tx_count'] += 1
                b['in_tx_count'] += 1
                neighbors_out[source].add(target)
                neighbors_in[target].add(source)
        for account,row in features.items():
            row['in_degree'],row['out_degree'] = len(neighbors_in[account]),len(neighbors_out[account])
        role_counts = {name:sum(v==value for v in labels.values()) for name,value in [('other',0),('suspect',1),('victim',2),('unknown',-1)]}
        active = sum(row['has_tx'] for row in features.values())
        warnings = []
        if role_counts['unknown']:
            warnings.append(f"{role_counts['unknown']} 个账户未标注，保留为 unknown，不能自动视为正常或参与监督评价。")
        if not role_counts['suspect']:
            warnings.append('没有嫌疑正例，当前不能训练或报告嫌疑人识别效果。')
        if not role_counts['other']:
            warnings.append('没有标为其它的负例，当前不能独立训练二分类模型。')
        if role_counts['suspect'] < 3 or role_counts['other'] < 3:
            warnings.append('每类至少需要三个标注账户才可能分配训练、验证、测试；分组或时间切分后的实际可行性仍待复核。')
        if not transactions:
            warnings.append('交易表没有记录，所有节点孤立，不能检验图关系带来的增益。')
        if missing_amount:
            warnings.append(f'{missing_amount} 笔交易未提供金额；七项结构特征仍可计算，金额分析不可据此进行。')
        if not aware and transactions:
            warnings.append('交易时间未包含时区，暂不推断跨数据源的时间对齐。')
        if provenance['kind'] in ('public_transactions','case_reconstruction') and not source_url:
            warnings.append('公开来源尚未填写原文网址，必须在实验前补齐并复核。')
        if provenance['kind'] == 'case_reconstruction':
            warnings.append('案例重建数据不等于真实逐笔流水；仅在标明重建条件和来源后开展独立增强对照。')
        elif provenance['kind'] == 'synthetic':
            warnings.append('合成数据必须与真实数据分别标记和报告，不能作为真实公开交易记录。')
        eligible = role_counts['suspect'] >= 3 and role_counts['other'] >= 3
        readiness = {'eligible':eligible, 'reason':'具备两类最小样本数，仍需来源、分组与划分复核后才能训练。' if eligible else '独立数据集暂不具备两类最小切分样本数；可保存方案，等待数据复核。',
                     'labeled_accounts':role_counts['suspect']+role_counts['other'], 'execution_enabled':False}
        identifier = uuid.uuid4().hex
        manifest = {'id':identifier,'name':name,'created_at':_now(),'status':'validated',
                    'validation_scope':'schema_and_structure_only','provenance':provenance,
                    'summary':{'accounts':len(accounts),'transactions':len(transactions),'active_accounts':active,
                               'isolated_accounts':len(accounts)-active,'roles':role_counts,
                               'negative_amount_transactions':negative_count,'self_transactions':self_count,
                               'missing_amount_transactions':missing_amount,
                               'case_groups':len({a['case_id'] for a in accounts.values() if a['case_id']}),
                               'window_start':first.isoformat() if first else None,'window_end':last.isoformat() if last else None},
                    'features':FEATURES,'sample_features':list(features.values())[:10],
                    'warnings':warnings,'training_readiness':readiness,
                    'files':[{'role':role,'filename':filename,'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest()}
                             for role,(filename,content) in decoded.items()]}
        with self._lock:
            directory = self._safe_directory('imports',create=True)
            stage = directory / ('.staging-' + identifier)
            stage.mkdir()
            try:
                for role,(filename,content) in decoded.items():
                    (stage / ('original_' + role + Path(filename).suffix.lower())).write_bytes(content)
                _csv(stage/'accounts.csv',['account_id','case_id'],accounts.values())
                _csv(stage/'transactions.csv',['source','target','timestamp','amount'],transactions)
                _csv(stage/'labels.csv',['account_id','label'],({'account_id':a,'label':v} for a,v in labels.items()))
                _csv(stage/'features.csv',['account_id']+FEATURES,features.values())
                manifest['normalized_sha256'] = {p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in stage.glob('*.csv') if not p.name.startswith('original_')}
                _json(stage/'manifest.json',manifest)
                stage.rename(directory/identifier)
            except Exception:
                # Only this uniquely named, never published temporary directory is removed.
                for child in stage.iterdir():
                    child.unlink()
                stage.rmdir()
                raise
        return manifest

    def _get(self, folder, identifier):
        if not isinstance(identifier,str) or not re.fullmatch('[0-9a-f]{32}',identifier):
            raise KeyError('记录不存在')
        directory = self._safe_directory(folder)
        target = directory/identifier/'manifest.json' if folder=='imports' else directory/(identifier+'.json')
        if target.is_symlink() or not target.resolve().is_relative_to(directory.resolve()) or not target.is_file():
            raise KeyError('记录不存在')
        return json.loads(target.read_text(encoding='utf-8'))

    def get_dataset(self, identifier):
        with self._lock:
            return self._get('imports',identifier)

    def get_plan(self, identifier):
        with self._lock:
            return self._get('plans',identifier)

    def list_datasets(self):
        with self._lock:
            directory = self._safe_directory('imports')
            items = [self.get_dataset(p.name) for p in directory.iterdir() if re.fullmatch('[0-9a-f]{32}',p.name)] if directory.exists() else []
            return sorted(items,key=lambda r:r['created_at'],reverse=True)

    def list_plans(self):
        with self._lock:
            directory = self._safe_directory('plans')
            items = [self.get_plan(p.stem) for p in directory.glob('*.json') if re.fullmatch('[0-9a-f]{32}',p.stem)] if directory.exists() else []
            return sorted(items,key=lambda r:r['created_at'],reverse=True)

    def create_plan(self, payload):
        if not isinstance(payload,dict):
            raise ValueError('请求体必须为 JSON 对象')
        data = self.get_dataset(payload.get('dataset_id'))
        models = payload.get('models')
        if not isinstance(models,list) or not models or any(not isinstance(m,str) or m not in MODEL_NAMES for m in models) or len(set(models))!=len(models):
            raise ValueError('请选择不重复的已支持模型')
        mode = payload.get('mode')
        if mode not in ('predict','new_dataset','augmentation'):
            raise ValueError('实验类型必须为 predict、new_dataset 或 augmentation')
        notes = _text(payload.get('notes',''),'实验备注',5000,required=False)
        warnings = list(data['warnings'])
        warnings.append('保存方案不会自动运行；需要点击运行后查看独立的任务状态和结果。')
        review = ['source_and_label_provenance','cross_source_entity_deduplication','case_group_overlap',
                  'time_and_feature_availability','class_counts_after_split']
        protocol = {'target':{'other':0,'suspect':1,'victim':'excluded','unknown':'excluded'},
                    'features':FEATURES,'selection':'validation_ap_only','threshold':'validation_f1_only',
                    'preprocessing':'fit_only_on_training_accounts','refit_train_and_validation':False,
                    'results_by_source_kind':True,'test_for_selection':False}
        if mode=='predict':
            protocol.update({'base_reference':BASE_REFERENCE,'score_new_graph':'frozen_checkpoint_independent_graph',
                             'scaler_policy':'original_supervised_training_scaler_frozen',
                             'evaluation':'scores_only_not_a_new_accuracy_measurement',
                             'threshold':'original_validation_threshold_for_demo_only',
                             'retraining':False})
            warnings.append('评分使用原模型及原训练集标准化参数；新图上的得分和阈值仅供研究演示，不是已验证的违法判断。')
        elif mode=='augmentation':
            protocol.update({'base_reference':BASE_REFERENCE,'validation_and_test':'original_masks_frozen',
                             'augmentation_scope':'training_only','cross_source_edges':'disallowed_until_review',
                             'evaluation':'paired_baseline_vs_augmented_on_same_original_test',
                             'scaler_policy':'original_supervised_training_scaler_frozen',
                             'entity_identity':'namespace_each_source_then_review_overlap'})
            warnings.append('增强样本只能加入训练集；原验证和测试节点、标签、评分对象保持固定。增强图中的跨源边需单独复核，不能按相同账户字符串自动连边。')
            if data['training_readiness']['labeled_accounts']==0:
                warnings.append('增强数据没有可用监督标签；不能按正常或嫌疑样本直接加入监督训练。')
        else:
            protocol.update({'split':'pending_group_or_time_split_review','score_new_graph':'retrain_after_review',
                             'use_existing_snapshot_predictions':False})
        plan = {'id':uuid.uuid4().hex,'created_at':_now(),'dataset_id':data['id'],'dataset_name':data['name'],
                'dataset_manifest_sha256':hashlib.sha256((self._safe_directory('imports')/data['id']/'manifest.json').read_bytes()).hexdigest(),
                'models':models,'mode':mode,'notes':notes,'status':'awaiting_data_review','execution_enabled':False,
                'results':None,'protocol':protocol,'provenance':data['provenance'],
                'training_readiness':data['training_readiness'],'warnings':warnings,
                'pending_checks':review,'next_action':'数据已经就位时可启动已有模型评分；监督实验需先满足标签、划分和来源复核要求。'}
        with self._lock:
            directory = self._safe_directory('plans',create=True)
            temporary = directory/('.staging-'+plan['id'])
            _json(temporary,plan)
            temporary.rename(directory/(plan['id']+'.json'))
        return plan

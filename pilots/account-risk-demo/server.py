"""Local experiment viewer, isolated data intake and trusted model execution."""
import argparse
import csv
import io
import json
import mimetypes
import sqlite3
import secrets
import ipaddress
import threading
import re
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse
from intake import IntakeStore
from jobs import JobManager

ROOT = Path(__file__).resolve().parent
META = json.loads((ROOT / 'data/meta.json').read_text(encoding='utf-8'))
MODEL_IDS = {m['id'] for m in META['models']}
WINDOWS = {'all', *(m['month'] for m in META['months'])}
RUNTIME = ROOT / 'runtime'
INTAKE = None
JOBS = None
INTAKE_LOCK = threading.Lock()
INTAKE_TOKEN = secrets.token_urlsafe(32)
MAX_UPLOAD_BYTES = 96 * 1024 * 1024


def intake_store():
    global INTAKE
    with INTAKE_LOCK:
        if INTAKE is None:
            INTAKE = IntakeStore(RUNTIME)
    return INTAKE


def job_manager():
    global JOBS
    store = intake_store()
    with INTAKE_LOCK:
        if JOBS is None or JOBS.store is not store:
            JOBS = JobManager(ROOT, store)
    return JOBS


def connect():
    db = sqlite3.connect((ROOT / 'data/snapshot.sqlite').as_uri() + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    return db


def records(db, sql, params=()):
    return [dict(r) for r in db.execute(sql, params).fetchall()]


def filters(q):
    clauses, params = ['p.model=?'], [q.get('model', META['selection']['selected_gnn'])]
    if params[0] not in MODEL_IDS:
        raise ValueError('未知模型')
    if q.get('split', 'test') != 'all':
        clauses.append('a.split=?'); params.append(q.get('split', 'test'))
    if q.get('active', 'all') != 'all':
        clauses.append('a.active=?'); params.append(int(q['active']))
    if q.get('eligible', '1') != 'all':
        clauses.append('a.eligible=?'); params.append(int(q.get('eligible', '1')))
    if q.get('flag', 'all') != 'all':
        clauses.append('p.predicted=?'); params.append(int(q['flag']))
    if q.get('q'):
        clauses.append("a.id LIKE ? ESCAPE '\\'")
        search = q['q'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
        params.append('%' + search + '%')
    return ' AND '.join(clauses), params


class Handler(BaseHTTPRequestHandler):
    def intake_access(self, write=False):
        host = self.headers.get('Host', '')
        hostname = urlparse('http://' + host).hostname
        if hostname not in ('localhost', '127.0.0.1', '::1') or not ipaddress.ip_address(self.client_address[0]).is_loopback:
            self.send({'error': '数据导入接口目前仅支持本机访问'}, status=403)
            return False
        origin = self.headers.get('Origin')
        if origin and origin != 'http://' + host:
            self.send({'error': '请在本机工作台页面中提交数据'}, status=403)
            return False
        if write and not secrets.compare_digest(self.headers.get('X-Workspace-Token', ''), INTAKE_TOKEN):
            self.send({'error': '页面会话已失效，请刷新页面后重试'}, status=403)
            return False
        return True

    def do_POST(self):
        try:
            path = urlparse(self.path).path
            run_match = re.fullmatch('/api/intake/plans/([0-9a-f]{32})/run',path)
            if path not in ('/api/intake/datasets', '/api/intake/plans') and not run_match:
                return self.send({'error': '接口不存在'}, status=404)
            if not self.intake_access(write=True):
                return
            if self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                return self.send({'error': '请使用 application/json 提交'}, status=415)
            if self.headers.get('Transfer-Encoding'):
                return self.send({'error': '请使用带 Content-Length 的完整请求'}, status=400)
            size = int(self.headers.get('Content-Length', '0'))
            if size <= 0 or size > MAX_UPLOAD_BYTES:
                return self.send({'error': '请求为空或超过 96 MiB 上限'}, status=413)
            self.connection.settimeout(60)
            raw = self.rfile.read(size)
            self._body_consumed = True
            if len(raw) != size:
                raise ValueError('上传未完成，请重新选择文件')
            payload = json.loads(raw.decode('utf-8'), parse_constant=lambda x: (_ for _ in ()).throw(ValueError('JSON 中不能包含非有限数值')))
            if not isinstance(payload, dict):
                raise ValueError('请求必须为 JSON 对象')
            store = intake_store()
            if run_match:
                return self.send({'job':job_manager().start(run_match.group(1))},status=202)
            result = store.import_dataset(payload) if path.endswith('/datasets') else store.create_plan(payload)
            return self.send(result, status=201)
        except (ValueError, KeyError, UnicodeError) as error:
            self.send({'error': str(error)}, status=400)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            print(f'Intake failed: {type(error).__name__}: {error}', flush=True)
            self.send({'error': '保存失败，请检查服务日志与文件格式'}, status=500)

    def log_message(self, *_):
        pass

    def send(self, body, content_type='application/json; charset=utf-8', status=200, filename=None):
        # Consume small rejected requests before closing the HTTP/1.0 socket.
        # Otherwise Windows can reset it while unread bytes are still arriving,
        # causing the client to lose the intended 400/403/404 response.
        if self.command == 'POST' and not getattr(self,'_body_consumed',False):
            try:
                unread = int(self.headers.get('Content-Length','0'))
                if 0 < unread <= 65536 and not self.headers.get('Transfer-Encoding'):
                    self.connection.settimeout(2)
                    self.rfile.read(unread)
                self._body_consumed = True
            except (ValueError, OSError):
                pass
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if filename:
            self.send_header('Content-Disposition', f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        try:
            parsed = urlparse(self.path)
            path = unquote(parsed.path)
            q = {k: v[0] for k, v in parse_qs(parsed.query).items()}
            if path.startswith('/api/intake/'):
                if not self.intake_access():
                    return
                store = intake_store()
                if path == '/api/intake/catalog':
                    capability = job_manager().available()
                    return self.send({**store.catalog(), 'csrf_token': INTAKE_TOKEN,
                                      'execution':capability,'execution_enabled':capability['available']})
                if path == '/api/intake/datasets':
                    return self.send({'datasets': store.list_datasets()})
                if path == '/api/intake/plans':
                    return self.send({'plans': store.list_plans()})
                if path == '/api/intake/jobs':
                    return self.send({'jobs':job_manager().list()})
                download_match = re.fullmatch('/api/intake/jobs/([0-9a-f]{32})/download',path)
                if download_match:
                    name = q.get('file','')
                    try:
                        contents = job_manager().download(download_match.group(1),name)
                    except KeyError:
                        return self.send({'error':'结果文件不存在'},status=404)
                    mime = 'text/csv; charset=utf-8' if name.endswith('.csv') else 'application/json; charset=utf-8'
                    return self.send(contents,mime,filename=name)
                if path.startswith('/api/intake/templates/'):
                    name = path.rsplit('/', 1)[-1]
                    if name not in ('accounts.csv', 'transactions.csv', 'labels.csv'):
                        return self.send({'error': '模板不存在'}, status=404)
                    return self.send(store.templates(name), 'text/csv; charset=utf-8', filename=name)
                for resource, getter in [('datasets', store.get_dataset), ('plans', store.get_plan), ('jobs',job_manager().get)]:
                    prefix = '/api/intake/' + resource + '/'
                    if path.startswith(prefix):
                        try:
                            return self.send(getter(path[len(prefix):]))
                        except (KeyError, ValueError, FileNotFoundError):
                            return self.send({'error': '记录不存在'}, status=404)
                return self.send({'error': '接口不存在'}, status=404)
            if path == '/api/meta':
                return self.send(META)
            if path == '/api/case-scenarios':
                source = ROOT/'data'/'case_demo'/'scenarios.json'
                if not source.is_file():
                    return self.send({'error':'模拟场景数据尚未准备好'},status=404)
                return self.send(source.read_bytes())
            if path == '/api/augmentation':
                result_path = ROOT/'data'/'case_demo'/'exhibit.json'
                if not result_path.is_file():
                    return self.send({'status':'unavailable','reason':'案例模拟数据正在核验，尚无运行结果。','results':None})
                return self.send(result_path.read_bytes())
            if path == '/api/augmentation/download':
                name = q.get('file','')
                allowed = {'results.json','predictions.csv','case_source_audit.json','accounts.csv',
                           'transactions.csv','labels.csv','features.csv','source_notes.txt'}
                target = ROOT/'data'/'case_demo'/name
                if name not in allowed or not target.is_file():
                    return self.send({'error':'案例文件不存在'},status=404)
                mime = 'text/csv; charset=utf-8' if name.endswith('.csv') else 'application/json; charset=utf-8' if name.endswith('.json') else 'text/plain; charset=utf-8'
                return self.send(target.read_bytes(),mime,filename=name)
            if path == '/api/baseline-download':
                name = q.get('file', '')
                allowed = {item['name'] for item in META.get('baseline', {}).get('downloads', [])}
                if name not in allowed:
                    return self.send({'error': '结果文件不存在'}, status=404)
                content_type = 'text/csv; charset=utf-8' if name.endswith('.csv') else 'application/json; charset=utf-8'
                return self.send((ROOT / 'data/baseline_run' / name).read_bytes(), content_type, filename=name)
            if path.startswith('/api/'):
                model = q.get('model', META['selection']['selected_gnn'])
                window = q.get('month', 'all')
                if model not in MODEL_IDS or window not in WINDOWS:
                    raise ValueError('未知模型或时间窗口')
                with closing(connect()) as db:
                    return self.api(db, path, q, model, window)
            target = (ROOT / 'dist' / (path.lstrip('/') or 'index.html')).resolve()
            if not target.is_relative_to((ROOT / 'dist').resolve()) or not target.is_file():
                return self.send({'error': '页面不存在'}, status=404)
            content_type = mimetypes.guess_type(target)[0] or 'application/octet-stream'
            if content_type.startswith('text/') or target.suffix == '.js':
                content_type += '; charset=utf-8'
            return self.send(target.read_bytes(), content_type)
        except (ValueError, KeyError) as error:
            self.send({'error': str(error)}, status=400)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            print(f'Request failed: {type(error).__name__}: {error}', flush=True)
            self.send({'error': '读取失败，请检查服务日志'}, status=500)

    def api(self, db, path, q, model, window):
        join = ' FROM accounts a JOIN predictions p ON a.id=p.account_id '
        if path in ('/api/accounts', '/api/export'):
            where, params = filters(q)
            total = db.execute('SELECT COUNT(*)' + join + 'WHERE ' + where, params).fetchone()[0]
            query = 'SELECT a.*,p.score,p.predicted,p.threshold' + join + 'WHERE ' + where + ' ORDER BY p.score DESC,a.id'
            if path == '/api/export':
                rows = records(db, query, params)
                buffer = io.StringIO(newline='')
                cols = ['id', 'split', 'role', 'eligible', 'active', 'score', 'predicted', 'threshold']
                writer = csv.DictWriter(buffer, fieldnames=cols, extrasaction='ignore')
                writer.writeheader(); writer.writerows(rows)
                return self.send(('\ufeff' + buffer.getvalue()).encode('utf-8'), 'text/csv; charset=utf-8', filename=f'{model}_accounts.csv')
            page = max(1, int(q.get('page', 1)))
            size = 20
            rows = records(db, query + ' LIMIT ? OFFSET ?', [*params, size, (page - 1) * size])
            return self.send({'items': rows, 'total': total, 'page': page, 'size': size})

        if path.startswith('/api/account/'):
            account = path.rsplit('/', 1)[1]
            rows = records(db, 'SELECT a.*,p.score,p.predicted,p.threshold' + join + 'WHERE a.id=? AND p.model=?', (account, model))
            if not rows:
                return self.send({'error': '该账户不在当前数据快照中'}, status=404)
            result = rows[0]
            result['scores'] = records(db, 'SELECT model,score,predicted,threshold FROM predictions WHERE account_id=?', (account,))
            result['monthly'] = records(db, '''SELECT window,SUM(tx_count) tx_count,
                SUM(CASE WHEN src=? AND dst!=? THEN tx_count ELSE 0 END) out_count,
                SUM(CASE WHEN dst=? AND src!=? THEN tx_count ELSE 0 END) in_count
                FROM edges WHERE window!='all' AND (src=? OR dst=?) GROUP BY window ORDER BY window''', (account,) * 6)
            incident = '(src=? OR dst=?) AND window=?'
            result['edge_count'] = db.execute('SELECT COUNT(*) FROM edges WHERE ' + incident, (account, account, window)).fetchone()[0]
            result['edges'] = records(db, 'SELECT * FROM edges WHERE ' + incident + ' ORDER BY tx_count DESC,id LIMIT 80', (account, account, window))
            return self.send(result)

        if path == '/api/graph':
            account = q.get('account', META['demos']['active'])
            if not db.execute('SELECT 1 FROM accounts WHERE id=?', (account,)).fetchone():
                return self.send({'error': '未知账户'}, status=404)
            hops = min(2, max(1, int(q.get('hops', 1))))
            limit = min(70, max(10, int(q.get('limit', 40))))
            first = records(db, '''SELECT CASE WHEN src=? THEN dst ELSE src END neighbor,SUM(tx_count) strength
                FROM edges WHERE window=? AND (src=? OR dst=?) AND src!=dst
                GROUP BY neighbor ORDER BY strength DESC,neighbor''', (account, window, account, account))
            direct_ids = {r['neighbor'] for r in first}
            first_budget = limit - 1 if hops == 1 else max(1, (limit - 1) // 2)
            selected = [account] + [r['neighbor'] for r in first[:first_budget]]
            first_ids = set(selected)
            if hops == 2 and len(selected) < limit and len(selected) > 1:
                marks = ','.join('?' for _ in selected[1:])
                candidates = records(db, f'''SELECT src,dst,tx_count FROM edges WHERE window=?
                    AND (src IN ({marks}) OR dst IN ({marks})) ORDER BY tx_count DESC,id''', [window, *selected[1:], *selected[1:]])
                strengths = {}
                for row in candidates:
                    for node in (row['src'], row['dst']):
                        if node not in first_ids:
                            strengths[node] = strengths.get(node, 0) + row['tx_count']
                selected += sorted(strengths, key=lambda k: (-strengths[k], k))[:limit - len(selected)]
            marks = ','.join('?' for _ in selected)
            nodes = records(db, 'SELECT a.*,p.score,p.predicted,p.threshold' + join + f'WHERE p.model=? AND a.id IN ({marks})', [model, *selected])
            for node in nodes:
                node['hop'] = 0 if node['id'] == account else (1 if node['id'] in direct_ids else 2)
            condition = f'window=? AND src IN ({marks}) AND dst IN ({marks})'
            params = [window, *selected, *selected]
            count = db.execute('SELECT COUNT(*) FROM edges WHERE ' + condition, params).fetchone()[0]
            edges = records(db, 'SELECT * FROM edges WHERE ' + condition + ' ORDER BY CASE WHEN src=? OR dst=? THEN 0 ELSE 1 END,tx_count DESC,id LIMIT 180', [*params, account, account])
            return self.send({'center': account, 'nodes': nodes, 'edges': edges, 'direct_neighbors': len(first),
                              'node_limit': limit, 'edges_available': count, 'edges_omitted': max(0, count - len(edges)),
                              'neighbors_omitted': len(direct_ids - set(selected)), 'hops': hops, 'window': window})
        return self.send({'error': '接口不存在'}, status=404)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--runtime-dir', type=Path, default=RUNTIME, help='Isolated local uploads and pending experiment plans')
    parser.add_argument('--open', action='store_true', help='Open the local page in the default browser')
    args = parser.parse_args()
    RUNTIME = args.runtime_dir.resolve()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f'Local: http://{args.host}:{args.port}', flush=True)
    if args.open:
        import threading
        import webbrowser
        threading.Timer(0.5, lambda: webbrowser.open(f'http://127.0.0.1:{args.port}')).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()

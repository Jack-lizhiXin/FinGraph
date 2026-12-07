"""Local, single-job execution of trusted bundled model code.

Uploads are tables only. No uploaded pickle, Python source, command, model path,
or executable is accepted. Model assets and the runner are application files.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone


def now():
    return datetime.now(timezone.utc).isoformat()


class JobManager:
    def __init__(self, app_root, store):
        self.app = Path(app_root).resolve()
        self.store = store
        self.root = store.root / 'jobs'
        self.lock = threading.RLock()
        self.active = None
        self.capability = None

    def _root(self):
        if self.root.is_symlink() or not self.root.resolve().is_relative_to(self.store.root):
            raise ValueError('任务目录不能链接到外部位置')
        self.root.mkdir(parents=True, exist_ok=True)
        return self.root

    def _directory(self, identifier):
        if not isinstance(identifier, str) or not re.fullmatch('[0-9a-f]{32}', identifier):
            raise KeyError('任务不存在')
        target = self._root() / identifier
        if target.is_symlink() or not target.resolve().is_relative_to(self.root):
            raise KeyError('任务不存在')
        return target

    def _config(self):
        config = self.app / 'model_runtime.json'
        values = json.loads(config.read_text(encoding='utf-8')) if config.is_file() else {}
        python = values.get('python') or sys.executable
        runner = self.app / 'model_runner' / 'run.py'
        env = os.environ.copy()
        dependency = values.get('dependency_paths', [])
        if dependency:
            env['PYTHONPATH'] = os.pathsep.join([*dependency, env.get('PYTHONPATH', '')])
        env['PYTHONDONTWRITEBYTECODE'] = '1'
        env['PYTHONUTF8'] = '1'
        command = [python, '-B', str(runner), '--assets-dir', str(self.app / 'model_assets')]
        return command, env

    def available(self):
        with self.lock:
            if self.capability is not None:
                return self.capability
            command, env = self._config()
            if not (self.app / 'model_runner' / 'run.py').is_file():
                return {'available':False, 'reason':'模型执行组件尚未安装；已有实验快照仍可浏览。', 'modes':[]}
            try:
                result = subprocess.run(command + ['--check-environment'], env=env, cwd=self.app,
                                        capture_output=True, text=True, encoding='utf-8', timeout=30,
                                        creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
                if result.returncode:
                    raise RuntimeError('模型运行依赖未就绪；请按模型运行说明配置环境。')
                detail = json.loads(result.stdout.strip().splitlines()[-1])
                if detail.get('available') is False or detail.get('ok') is False:
                    raise RuntimeError(detail.get('reason') or '模型运行依赖未就绪。')
                self.capability = {'available':True, 'reason':'可运行已冻结模型的本地评分。',
                                   'modes':['predict'], 'details':detail}
            except Exception as error:
                self.capability = {'available':False, 'reason':str(error), 'modes':[]}
            return self.capability

    def _save(self, job):
        directory = self._directory(job['id'])
        directory.mkdir(exist_ok=True)
        temporary = directory / 'job.json.tmp'
        temporary.write_text(json.dumps(job,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
        temporary.replace(directory / 'job.json')

    def get(self, identifier):
        with self.lock:
            target = self._directory(identifier) / 'job.json'
            if not target.is_file():
                raise KeyError('任务不存在')
            job = json.loads(target.read_text(encoding='utf-8'))
            if job['status'] in ('queued','running') and self.active != identifier:
                job.update(status='interrupted',message='服务已重启，上一任务中断；可重新运行。',finished_at=now())
                self._save(job)
            return job

    def list(self):
        with self.lock:
            items = [self.get(p.name) for p in self._root().iterdir()
                     if re.fullmatch('[0-9a-f]{32}',p.name) and (p/'job.json').is_file()]
            return sorted(items,key=lambda item:item['created_at'],reverse=True)

    def _verify_input(self, plan):
        dataset = self.store.get_dataset(plan['dataset_id'])
        directory = (self.store.root/'imports'/dataset['id']).resolve()
        if not directory.is_relative_to(self.store.root):
            raise ValueError('数据目录越界')
        digest = hashlib.sha256((directory/'manifest.json').read_bytes()).hexdigest()
        if digest != plan['dataset_manifest_sha256']:
            raise ValueError('数据来源清单已变化，请重新检查并保存方案')
        for name, expected in dataset['normalized_sha256'].items():
            if name not in ('accounts.csv','transactions.csv','labels.csv','features.csv'):
                raise ValueError('标准化文件清单无效')
            item = directory/name
            if item.is_symlink() or not item.resolve().is_relative_to(directory):
                raise ValueError('数据文件不能链接到外部位置')
            if hashlib.sha256(item.read_bytes()).hexdigest()!=expected:
                raise ValueError('标准化数据已变化，请重新导入')
        return dataset, directory

    def start(self, plan_id):
        with self.lock:
            plan = self.store.get_plan(plan_id)
            dataset, input_dir = self._verify_input(plan)
            job = {'id':uuid.uuid4().hex,'plan_id':plan_id,'dataset_id':dataset['id'],
                   'dataset_name':dataset['name'],'models':plan['models'],'mode':plan['mode'],
                   'created_at':now(),'status':'queued','message':'等待本地模型执行','results':None}
            if plan['mode'] != 'predict':
                unlabeled = not dataset['training_readiness']['labeled_accounts']
                job.update(status='blocked_missing_labels' if unlabeled else 'blocked_protocol_review',
                           message='数据没有可用于监督训练的标签；不能计算增强后的识别效果。' if unlabeled else
                           '监督训练需复核来源、案例分组和固定划分；当前执行接口仅启用已有模型评分。',
                           finished_at=now())
                self._save(job)
                return job
            if self.active:
                raise ValueError('已有模型任务正在运行，请完成后再启动下一项')
            availability = self.available()
            if not availability['available']:
                job.update(status='unavailable',message=availability['reason'],finished_at=now())
                self._save(job)
                return job
            if dataset['summary']['accounts']>25000 or dataset['summary']['transactions']>250000:
                raise ValueError('当前本地评分限制为 25,000 个账户和 250,000 笔交易，请先拆分数据集')
            self.active = job['id']
            self._save(job)
            threading.Thread(target=self._execute,args=(job,plan,input_dir),daemon=True).start()
            return job

    def _execute(self, job, plan, input_dir):
        try:
            with self.lock:
                job.update(status='running',started_at=now(),message='正在使用冻结模型计算账户得分；不进行重训。')
                self._save(job)
            directory = self._directory(job['id'])
            output = directory/'output'
            command, env = self._config()
            command += ['--input-dir',str(input_dir),'--output-dir',str(output),
                        '--mode',plan['mode'],'--families',','.join(plan['models'])]
            with (directory/'execution.log').open('w',encoding='utf-8') as log:
                completed = subprocess.run(command,env=env,cwd=self.app,stdout=log,stderr=subprocess.STDOUT,
                                           timeout=900,creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
            if completed.returncode:
                raise RuntimeError('模型任务未完成，请查看本机 runtime/jobs 下对应任务的 execution.log。')
            results = json.loads((output/'results.json').read_text(encoding='utf-8'))
            job.update(status='completed',message='评分完成。未标注数据的识别效果不可评价。',results=results,finished_at=now())
        except Exception as error:
            job.update(status='failed',message=str(error),finished_at=now())
        finally:
            with self.lock:
                self._save(job)
                self.active = None

    def download(self, identifier, name):
        job = self.get(identifier)
        if job['status']!='completed' or name not in ('results.json','predictions.csv'):
            raise KeyError('结果文件不存在')
        path = self._directory(identifier)/'output'/name
        if not path.is_file() or path.is_symlink():
            raise KeyError('结果文件不存在')
        return path.read_bytes()

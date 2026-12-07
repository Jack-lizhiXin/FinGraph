"""Import the bundled, explicitly simulated case tables into the local workspace."""
import base64
import json
from pathlib import Path
import sys

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(APP))
from intake import IntakeStore


def main():
    source = APP/'data'/'case_demo'
    store = IntakeStore(APP/'runtime')
    notes = (source/'source_notes.txt').read_text(encoding='utf-8-sig')
    payload = {
        'name':'公开案例启发的12场景模拟数据（全部未知标签）',
        'provenance':{'kind':'case_reconstruction',
                      'source_name':'最高检公开案例结构启发的自生成模拟数据',
                      'source_url':'https://www.spp.gov.cn/spp/dfjcdt/202606/t20260609_729386.shtml',
                      'notes':notes},
        'files':{role:{'filename':role+'.csv','content_base64':base64.b64encode((source/(role+'.csv')).read_bytes()).decode()}
                 for role in ('accounts','transactions','labels')}}
    existing = [item for item in store.list_datasets() if item['name']==payload['name']]
    dataset = existing[0] if existing else store.import_dataset(payload)
    plans = [item for item in store.list_plans() if item['dataset_id']==dataset['id'] and item['mode']=='predict']
    plan = plans[0] if plans else store.create_plan({'dataset_id':dataset['id'],'models':list(store.catalog()['models'][i]['id'] for i in range(7)),
                                                    'mode':'predict','notes':'用户确认全部保留unknown，只完成评分和关联演示，不进行监督增强。'})
    print(json.dumps({'dataset_id':dataset['id'],'plan_id':plan['id'],'accounts':dataset['summary']['accounts'],
                      'unknown':dataset['summary']['roles']['unknown']},ensure_ascii=False))


if __name__=='__main__':
    main()

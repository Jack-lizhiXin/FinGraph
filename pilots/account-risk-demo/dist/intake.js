'use strict';
const IntakeExhibit = (() => {
  const base = '/api/intake';
  const modelNames = {structural_rules:'结构规则',logistic:'逻辑回归',random_forest:'随机森林',extra_trees:'ExtraTrees',mlp:'MLP',gcn:'GCN',sage:'GraphSAGE'};
  const modelNotes = {structural_rules:'结构计数规则',logistic:'线性分类基线',random_forest:'随机森林分类器',extra_trees:'极端随机树',mlp:'不使用边的神经网络',gcn:'使用图结构的神经网络',sage:'按邻域聚合的图神经网络'};
  const sourceNames = {private_original:'原始业务数据',public_transactions:'公开交易数据',case_reconstruction:'公开案例重建',synthetic:'合成数据'};
  const featureLabels = {has_tx:'有交易',tx_count:'交易笔数',in_tx_count:'外部转入',out_tx_count:'外部转出',self_tx_count:'自转账',in_degree:'付款方数',out_degree:'收款方数'};
  const memory = {catalog:null,datasets:[],plans:[],jobs:[],augmentation:null,selected:null,built:false,loading:null,importing:false,saving:false,running:new Set(),pollTimer:null,polling:false,executionError:''};
  const jobStatus = {queued:'等待运行',running:'正在运行',completed:'已完成',failed:'运行失败',cancelled:'已停止',interrupted:'运行中断',unavailable:'运行环境不可用',blocked_missing_labels:'缺少监督标签',blocked_protocol_review:'等待实验协议复核'};
  const metricColumns = [['ap','AP'],['auc','AUC'],['f1','F1'],['precision','Precision'],['recall','Recall'],['tp','TP'],['fp','FP'],['fn','FN'],['tn','TN']];
  const resultViews=new Map(),predictionChoices=new Map();

  function executionAvailable() { return memory.catalog?.execution?.available===true; }
  function executionReason() { return memory.catalog?.execution?.reason||'当前运行环境尚未启用模型执行。数据与方案仍可保存。'; }
  function modelName(id) { return modelNames[id]||modelNames[String(id||'').replace(/_(seed\d+|matched|retrained)$/,'')]||String(id||'未注明方法'); }
  function modelFamily(id) { return String(id||'').replace(/_(seed\d+|matched|retrained)$/,''); }
  function simulatedSource(result) { return ['synthetic','case_reconstruction'].includes((result.source||result.provenance||{}).kind)||result.simulated===true; }
  function textValue(value) { return typeof value==='string'?value:(value?.message||JSON.stringify(value)); }
  function metricValue(value,key) {
    if(value==null||value===''||!Number.isFinite(Number(value)))return '—';
    return ['tp','fp','fn','tn'].includes(key)?fmt(Number(value)):Number(value).toFixed(4);
  }
  async function loadAugmentation() {
    const response=await fetch('/api/augmentation',{cache:'no-store'});
    const data=await response.json();
    if(!response.ok)throw new Error(data.error||'无法读取案例增强结果。');
    return data;
  }

  async function get(path) {
    const response = await fetch(base+path, {cache:'no-store'});
    const data = await response.json();
    if(!response.ok) throw new Error(data.error||'读取失败，请稍后重试。');
    return data;
  }
  async function post(path, payload) {
    const response = await fetch(base+path, {method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Token':memory.catalog.csrf_token},body:JSON.stringify(payload)});
    const data = await response.json();
    if(!response.ok) throw new Error(data.error||'保存失败，请检查输入。');
    return data;
  }
  function errorBox(id, message) { const element=$(id); element.textContent=message||'';element.hidden=!message; }
  function models() {
    const entries=memory.catalog.models||[];
    return (Array.isArray(entries)?entries:Object.entries(entries).map(([id,v])=>({id,...(typeof v==='object'?v:{name:v})})))
      .map(m=>typeof m==='string'?{id:m}:m).map(m=>({...m,id:m.id||m.family})).filter(m=>modelNames[m.id]);
  }
  function maxBytes() {
    const limits=memory.catalog.limits||{};
    return Math.min(64*1024*1024, Number(limits.max_total_bytes||limits.max_decoded_bytes||limits.max_upload_bytes||64*1024*1024));
  }
  function fileCard(key, title, description, required) {
    return `<div class="intake-file"><div class="intake-file-label"><label for="intake-${key}">${title}<span>${required?'必需':'可选'}</span></label><a href="${base}/templates/${key}.csv" download="${key}.csv">下载 CSV 模板</a></div><p>${description}</p><input id="intake-${key}" type="file" accept=".csv${memory.catalog.xlsx_available?',.xlsx':''}" ${required?'required':''}><span class="intake-file-selection" id="intake-${key}-selection">尚未选择文件</span></div>`;
  }
  function build() {
    $('intake-page').innerHTML=`
      <div class="section-intro"><div><h2>导入数据，运行可核对的实验</h2><p>登记来源、检查账户与交易，再选择模型。评分演示、独立数据评价和训练集增强分别记录，不混用结果。</p></div><span class="quiet-badge">${executionAvailable()?'本机执行 · 结果留档':'本机接收 · 执行环境待准备'}</span></div>
      <ol class="intake-flow" aria-label="原型处理流程"><li><b>导入与检查</b><span>来源与字段</span></li><li><b>构图与特征</b><span>七项结构特征</span></li><li><b>风险排序</b><span>按模型分数查看</span></li><li><b>关联分析</b><span>同一账户的邻域</span></li><li><b>依据整理</b><span>关联案例与来源</span></li><li><b>界面展示</b><span>区分模拟与真实</span></li></ol>
      <section class="panel intake-panel intake-augmentation"><div class="intake-section-head"><div><h2>本批模拟数据：资金流转情境</h2><p class="intake-help">当前只展示资金流转过程；训练、效果评价与正式报告等待有标签数据后再开展。</p></div><button type="button" class="button secondary" id="intake-augmentation-refresh">刷新状态</button></div><div id="intake-augmentation-result" aria-live="polite"></div></section>
      <div class="intake-layout"><section class="panel intake-panel"><div class="intake-section-head"><h2>导入数据</h2><span class="tag">独立保存，不覆盖已有快照</span></div>
      <form id="intake-import-form"><div class="intake-fields">
        <label>数据集名称<input id="intake-name" type="text" maxlength="120" required placeholder="例如：公开案例重建第一批"></label>
        <label>来源类型<select id="intake-source-kind" required><option value="">请选择来源类型</option>${Object.entries(sourceNames).map(([id,name])=>`<option value="${id}">${name}</option>`).join('')}</select></label>
        <label>来源名称<input id="intake-source-name" type="text" maxlength="240" required placeholder="原始系统、数据集或案例名称"></label>
        <label>公开来源链接<input id="intake-source-url" type="url" maxlength="2000" placeholder="https://…（有公开来源时填写）"></label>
        <label class="intake-wide">来源与处理说明<textarea id="intake-source-notes" rows="2" maxlength="4000" placeholder="说明哪些是原始记录，哪些是根据案例重建；记录标签依据。"></textarea></label>
      </div>
      <p class="intake-help" id="intake-source-help">如记录来自公开案例，请选择“公开案例重建”，并保留原始来源；重建数据与真实交易数据分别登记。</p>
      <div class="intake-files">${fileCard('accounts','账户表','每行一个账户，必需 account_id；可选 case_id 标明所属案例。账户 ID 按文本填写，保留前导零。',true)}${fileCard('transactions','交易表','必需 source、target、timestamp；amount 可选。交易两端必须在账户表内。',true)}${fileCard('labels','标签表','account_id、label：0=其它，1=嫌疑人，2=受害人，-1=未知。未提供标签的账户保留为未知。',false)}</div>
      <p class="intake-help">支持 ${memory.catalog.xlsx_available?'CSV 与 XLSX':'CSV；当前环境未启用 XLSX 读取，请在表格软件中另存为 CSV'}。三个文件原始大小合计最多 ${Math.floor(maxBytes()/1024/1024)} MB。CSV 支持 UTF-8 / GB18030，时间建议填写为 2025-07-01 09:30:00。</p>
      <div id="intake-import-error" class="error-box" role="alert" hidden></div><div class="intake-submit"><button type="submit" class="button primary" id="intake-import-submit">导入并检查</button><p id="intake-import-progress" role="status">检查账户重复、交易引用、标签与时间，并生成七项结构特征。</p></div>
      </form></section>
      <aside class="panel intake-panel intake-guide"><h2>准备哪些文件</h2><p>下载空模板后填入真实字段。来源名称与类型会随数据保存，后续报告可以追溯。</p><dl><dt>有标签的数据</dt><dd>可准备监督训练方案；类别数量、切分和标签可靠性仍需复核。</dd><dt>没有标签的数据</dt><dd>可运行已有模型评分演示；无法计算 AP、AUC、F1 等识别效果，也不能直接用于监督增强。</dd><dt>公开案例材料</dt><dd>案件叙述本身不等同于交易明细。根据案例生成的账户和流水须标明“模拟”或“公开案例重建”，不能将情景角色直接作为监督标签。</dd><dt>已有模型如何使用</dt><dd>评分演示使用兼容的已有检查点与原特征变换，在新图上计算分数。域外分数仅供流程演示，不能据此认定账户身份。</dd></dl><div class="notice">保存方案不会立即执行。检查模型与数据来源后，点击对应方案的“运行所选模型”；实际可用模式由运行环境与数据条件决定。</div></aside></div>
      <section class="panel intake-panel intake-dataset-panel"><div class="intake-section-head"><div><h2>检查结果与特征预览</h2><p class="intake-help">仅描述导入数据；这里没有风险评分。</p></div><button id="intake-refresh" type="button" class="button secondary">刷新已导入数据</button></div><label class="intake-select-label">已导入数据集<select id="intake-dataset-select" aria-label="已导入数据集"></select></label><div id="intake-dataset-detail" aria-live="polite"></div></section>
      <section class="panel intake-panel"><div class="intake-section-head"><h2>准备模型实验</h2><span class="tag">保存方案后按需运行</span></div><form id="intake-plan-form"><div class="intake-fields"><label>实验方式<select id="intake-mode"><option value="predict">已有模型评分演示</option><option value="new_dataset">独立数据集实验</option><option value="augmentation">训练集增强对照</option></select></label><div class="intake-plan-target"><span>当前数据集</span><strong id="intake-plan-target">尚未选择</strong></div></div><div class="intake-mode-note notice" id="intake-mode-note"></div>
      <fieldset class="intake-model-fieldset"><legend>选择要比较的方法</legend><div class="intake-model-grid">${models().map(m=>`<label class="intake-model-choice"><input type="checkbox" name="intake-model" value="${esc(m.id)}"><span><b>${modelNames[m.id]}</b><small>${modelNotes[m.id]}</small></span></label>`).join('')}</div></fieldset>
      <label class="intake-note-label">实验备注<textarea id="intake-plan-notes" rows="2" maxlength="4000" placeholder="例如：比较原训练集与加入案例重建数据后的结果，保留固定测试集。"></textarea></label>
      <div id="intake-plan-error" class="error-box" role="alert" hidden></div><div class="intake-submit"><button class="button primary" id="intake-save-plan" type="submit">保存实验方案</button><p id="intake-plan-progress" role="status">数据检查通过后保存方案，再选择是否执行。</p></div></form></section>
      <section class="panel intake-panel"><div class="intake-section-head"><h2>实验方案与运行结果</h2><span class="count-badge" id="intake-plan-count">0</span></div><div id="intake-execution-state" class="notice"></div><div id="intake-job-error" class="error-box" role="alert" hidden></div><div id="intake-plan-list"></div></section>
      <section class="panel intake-panel intake-report"><h2>后续报告按 3.1—3.3 组织证据</h2><div><article><h3>3.1 可核对的完整流程</h3><p>保留导入检查、构图特征、风险排序、关联分析、依据整理和界面截图，用同一账户贯穿各环节。</p></article><article><h3>3.2 GNN 放在什么位置</h3><p>先检查关系信息，再比较同范围基线与 GNN；增强前后分别报告，不预设 GNN 必然更好。</p></article><article><h3>3.3 合作与复用</h3><p>分别记录已有方案、复现、修改和独立核验，标明代码、数据与结果来源；未接入的服务按实际状态说明。</p></article></div></section>`;
    memory.built=true;
    $('intake-import-form').onsubmit=importFiles;
    $('intake-plan-form').onsubmit=savePlan;
    $('intake-mode').onchange=renderMode;
    $('intake-dataset-select').onchange=e=>chooseDataset(e.target.value);
    $('intake-refresh').onclick=()=>refresh().catch(e=>errorBox('intake-import-error',e.message));
    $('intake-augmentation-refresh').onclick=refreshAugmentation;
    $('intake-plan-list').onclick=event=>{const button=event.target.closest('[data-run-plan]');if(button)runPlan(button.dataset.runPlan);};
    for(const key of ['accounts','transactions','labels']) $('intake-'+key).onchange=()=>{
      const file=$('intake-'+key).files[0];
      $('intake-'+key+'-selection').textContent=file?`${file.name} · ${(file.size/1024).toFixed(1)} KB`:'尚未选择文件';
    };
    renderMode();updateDatasets();renderPlans();renderAugmentation();schedulePoll();
  }
  function renderMode() {
    const mode=$('intake-mode').value;
    $('intake-mode-note').textContent=mode==='predict'
      ?'在新数据上调用兼容的已有模型与原特征变换，显示分数和阈值演示。未提供可靠标签时，不计算识别指标；分数不等同于身份认定。'
      :mode==='augmentation'
      ?'新增数据仅作为训练候选，原验证集与测试集保持不变。需核对监督标签、案例分组、跨来源去重和特征兼容性；模拟未标注数据不会自动加入监督训练，也不保证增强后提升。'
      :'在当前数据集内建立独立划分，拟合、选参和测试评价分开。该测试集与原固定测试集不同，指标单列展示，不能直接作为原数据性能提升的证据。';
  }
  function updateDatasets() {
    const old=memory.selected?.id||$('intake-dataset-select').value;
    $('intake-dataset-select').innerHTML='<option value="">请选择已导入的数据集</option>'+memory.datasets.map(d=>`<option value="${esc(d.id)}" ${d.id===old?'selected':''}>${esc(d.name)} · ${esc(sourceNames[d.provenance?.kind]||d.provenance?.kind||'来源待确认')}</option>`).join('');
    if(!memory.selected) renderDataset(null);
  }
  function renderDataset(dataset) {
    memory.selected=dataset;
    $('intake-save-plan').disabled=!dataset||memory.saving;
    $('intake-plan-target').textContent=dataset?.name||'尚未选择';
    if(!dataset){$('intake-dataset-detail').innerHTML='<div class="intake-empty">上传文件并检查后，这里会显示账户规模、标签分布与七项特征。</div>';return;}
    const s=dataset.summary||{},r=s.roles||{},features=dataset.features||Object.keys(featureLabels),sample=dataset.sample_features||[];
    const warnings=(dataset.warnings||[]).map(w=>typeof w==='string'?w:(w.message||JSON.stringify(w)));
    $('intake-dataset-detail').innerHTML=`<div class="intake-validation-head"><span class="quiet-badge">文件检查通过</span><span>${esc(sourceNames[dataset.provenance?.kind]||'')} · ${esc(dataset.provenance?.source_name||'')}</span></div>
      <div class="intake-stats"><div><span>账户</span><b>${fmt(s.accounts)}</b></div><div><span>交易记录</span><b>${fmt(s.transactions)}</b></div><div><span>有交易 / 孤立账户</span><b>${fmt(s.active_accounts)} / ${fmt(s.isolated_accounts)}</b></div><div><span>自转账 / 负金额记录</span><b>${fmt(s.self_transactions)} / ${fmt(s.negative_amount_transactions)}</b></div></div>
      <p class="intake-label-summary">标签分布：嫌疑人 ${fmt(r.suspect)} · 其它 ${fmt(r.other)} · 受害人 ${fmt(r.victim)} · 未知 ${fmt(r.unknown)}</p>
      ${warnings.length?`<div class="notice"><strong>待关注事项</strong><ul>${warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></div>`:''}
      <p class="intake-readiness">监督训练条件：${dataset.training_readiness?.eligible?'具备初步类别条件，仍需确认划分与来源':esc(dataset.training_readiness?.reason||'待复核')}。文件检查本身不会运行模型。</p>
      <div class="intake-preview-heading"><h3>结构特征预览</h3><span>前 ${sample.length} 个账户 · 原始计数</span></div><div class="table-scroll"><table><thead><tr><th>账户 ID</th>${features.map(f=>`<th title="${esc(f)}">${featureLabels[f]||esc(f)}</th>`).join('')}</tr></thead><tbody>${sample.map(row=>`<tr><td>${esc(row.account_id)}</td>${features.map(f=>`<td>${esc(row[f]??'—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div><p class="intake-help">自转账与负金额记录保留并统计。特征描述行为，不是风险原因或模型评分。</p><details><summary>查看数据身份与来源说明</summary><dl><dt>数据集 ID</dt><dd>${esc(dataset.id)}</dd><dt>来源说明</dt><dd>${esc(dataset.provenance?.notes||'未填写')}</dd><dt>来源链接</dt><dd>${esc(dataset.provenance?.source_url||'未填写')}</dd><dt>文件记录</dt><dd><pre>${esc(JSON.stringify(dataset.files,null,2))}</pre></dd></dl></details>`;
  }
  async function chooseDataset(id) {
    errorBox('intake-plan-error','');
    if(!id){renderDataset(null);return;}
    const selection=id;
    $('intake-dataset-detail').innerHTML='<div class="loading">正在读取检查结果…</div>';
    $('intake-save-plan').disabled=true;
    try{const data=await get('/datasets/'+encodeURIComponent(id));if($('intake-dataset-select').value===selection)renderDataset(data.dataset||data);}
    catch(e){if($('intake-dataset-select').value===selection){renderDataset(null);errorBox('intake-plan-error',e.message);}}
  }
  function modeName(mode) { return {predict:'已有模型评分演示',augmentation:'训练集增强对照',new_dataset:'独立数据集实验'}[mode]||'实验'; }
  function latestJob(planId) { return memory.jobs.filter(job=>job.plan_id===planId).sort((a,b)=>String(b.created_at||'').localeCompare(String(a.created_at||'')))[0]; }
  function isActive(job) { return ['queued','running'].includes(job?.status); }
  function runBlockReason(plan) {
    if(!executionAvailable())return executionReason();
    const modes=memory.catalog.execution?.modes;
    if(Array.isArray(modes)&&!modes.includes(plan.mode))return plan.mode==='predict'?'当前环境尚未启用评分执行。':'监督实验尚待标签与实验协议复核；当前已启用的是已有模型评分演示。';
    if(plan.mode!=='predict'&&plan.training_readiness?.eligible===false)return plan.training_readiness.reason||'缺少可靠监督标签，当前不能运行此实验。';
    return '';
  }
  function renderPlans() {
    $('intake-plan-count').textContent=fmt(memory.plans.length);
    $('intake-execution-state').textContent=executionAvailable()?'任务在本机后台运行。页面刷新后可继续查看进度；运行结果按数据来源与实验方式独立保存。':executionReason();
    $('intake-plan-list').innerHTML=memory.plans.length?memory.plans.map(plan=>{
      const job=latestJob(plan.id),busy=isActive(job)||memory.running.has(plan.id),blocked=runBlockReason(plan);
      const result=job?.results||plan.results;
      const status=job?jobStatus[job.status]||job.status:'尚未运行';
      const progress=Number(job?.progress?.percent??job?.progress);
      return `<article class="intake-saved-plan"><div class="intake-plan-heading"><h3>${esc(plan.dataset_name||memory.datasets.find(d=>d.id===plan.dataset_id)?.name||plan.dataset_id)}</h3><span class="quiet-badge intake-status-${esc(job?.status||'saved')}">${esc(status)}</span></div><p>${modeName(plan.mode)} · ${(plan.models||[]).map(m=>esc(modelName(typeof m==='string'?m:m.id))).join('、')}</p><p class="intake-help">方案 ${esc(plan.id)} · ${esc(plan.created_at||'')}${plan.notes?'<br>备注：'+esc(plan.notes):''}</p>
        <div class="intake-run-actions"><button type="button" class="button primary" data-run-plan="${esc(plan.id)}" ${busy||blocked?'disabled':''}>${busy?'任务执行中':job?.status==='failed'?'重新运行所选模型':job?.status==='completed'?'再次运行所选模型':'运行所选模型'}</button><span>${esc(blocked||'根据已保存的数据和方法执行。')}</span></div>
        ${job?`<div class="intake-job-state" role="status"><b>${esc(jobStatus[job.status]||job.status)}</b><span>${esc(job.message||job.progress?.message||'')}</span>${busy?`<progress max="100" ${Number.isFinite(progress)?`value="${Math.max(0,Math.min(100,progress))}"`:''} aria-label="实验运行进度"></progress>`:''}${job.error?`<div class="error-box">${esc(textValue(job.error))}</div>`:''}</div>`:''}
        ${job?.status==='completed'&&result?`<div class="intake-result-downloads"><a href="${base}/jobs/${encodeURIComponent(job.id)}/download?file=results.json" download>下载完整结果 JSON</a>${result.predictions?.length?`<a href="${base}/jobs/${encodeURIComponent(job.id)}/download?file=predictions.csv" download>下载账户评分 CSV</a>`:''}</div>`:''}
        ${result?resultMarkup(result,'plan-'+plan.id,plan.mode):job?.status==='completed'?'<div class="notice">任务已结束，接口尚未提供可展示的结果。</div>':''}
        <details><summary>查看方案与数据条件</summary><ul>${(plan.warnings||[]).map(w=>`<li>${esc(textValue(w))}</li>`).join('')}</ul><p>监督实验需要核对来源与标签依据、跨来源实体去重、案例分组、时间和特征可用性，以及划分后的类别数量。评分演示不替代这些核验。</p></details></article>`;
    }).join(''):'<div class="intake-empty">尚无实验方案。选择数据集与模型，保存方案后即可查看可执行状态。</div>';
    bindResultViews($('intake-plan-list'));
  }
  async function refresh() {
    const [catalog,datasets,plans,jobs]=await Promise.all([get('/catalog'),get('/datasets'),get('/plans'),get('/jobs')]);
    memory.catalog=catalog;memory.datasets=datasets.datasets||[];memory.plans=plans.plans||[];memory.jobs=jobs.jobs||[];
    updateDatasets();renderPlans();schedulePoll();
  }
  async function runPlan(id) {
    if(memory.running.has(id))return;
    const plan=memory.plans.find(p=>p.id===id);if(!plan)return;
    const blocked=runBlockReason(plan);if(blocked){errorBox('intake-job-error',blocked);return;}
    errorBox('intake-job-error','');memory.running.add(id);renderPlans();
    try{
      const response=await post('/plans/'+encodeURIComponent(id)+'/run',{}),job=response.job||response;
      memory.jobs=[{...job,plan_id:job.plan_id||id},...memory.jobs.filter(j=>j.id!==job.id)];
      toast('运行任务已提交，可在此查看进度。');
    }catch(error){errorBox('intake-job-error',error.message);}
    finally{memory.running.delete(id);renderPlans();schedulePoll();}
  }
  function schedulePoll() {
    clearTimeout(memory.pollTimer);
    if(memory.jobs.some(isActive))memory.pollTimer=setTimeout(pollJobs,2500);
  }
  async function pollJobs() {
    if(memory.polling)return;memory.polling=true;
    const active=memory.jobs.filter(isActive);
    try{
      const settled=await Promise.allSettled(active.map(async job=>({previous:job,data:await get('/jobs/'+encodeURIComponent(job.id))})));
      let error='';
      for(const entry of settled){
        if(entry.status==='fulfilled'){
          const {previous,data}=entry.value,job=data.job||data;
          memory.jobs=memory.jobs.map(j=>j.id===previous.id?{...previous,...job}:j);
        }else error=entry.reason.message;
      }
      errorBox('intake-job-error',error?'暂时无法更新进度：'+error+' 已有结果保留，将自动重试。':'');
      renderPlans();
    }finally{memory.polling=false;schedulePoll();}
  }
  function resultMarkup(raw,key,fallbackMode) {
    const result=raw.results||raw,mode=result.mode||fallbackMode||'augmentation';
    resultViews.set(key,result);
    const source=result.source||result.provenance||{},warnings=result.warnings||[];
    const sourceDescription=typeof source==='string'?source:[source.name||source.source_name,source.description||source.notes].filter(Boolean).join(' · ');
    const predictions=Array.isArray(result.predictions)?result.predictions:[];
    let rows=Array.isArray(result.metrics)?result.metrics:[];
    if(Array.isArray(result.comparisons)&&result.comparisons.length)rows=result.comparisons.flatMap(item=>[
      item.before?{...item.before,model:item.model||item.family,variant:'baseline'}:null,
      item.after?{...item.after,model:item.model||item.family,variant:'augmented'}:null
    ].filter(Boolean));
    rows=rows.filter(row=>(!row.split||row.split==='test')&&(!row.group||row.group==='all'));
    const scope={unlabeled_case_simulation:'案例模拟数据 · 全部未知标签 · 仅展示已有模型评分',unlabeled_new_graph:'新图评分演示 · 未知标签不参与效果评价'}[result.evaluation_scope]||result.evaluation_scope||(mode==='augmentation'?'原固定测试集上的增强前后对照':mode==='new_dataset'?'当前导入数据集的独立测试划分':'新数据评分演示；没有标签时不计算识别指标');
    return `<div class="intake-result"><div class="intake-result-title"><h3>${esc(result.title||modeName(mode))}</h3><span class="tag">${mode==='predict'?'评分演示':mode==='augmentation'?'固定原测试集':'独立测试集'}</span></div><p class="intake-result-scope">${esc(typeof scope==='string'?scope:JSON.stringify(scope))}</p>${sourceDescription?`<p class="intake-source-line"><b>数据来源：</b>${esc(sourceDescription)}</p>`:''}
      ${source.kind?`<p class="intake-help">来源类型：${esc(sourceNames[source.kind]||source.kind)}</p>`:''}
      ${warnings.length?`<div class="notice"><ul>${warnings.map(w=>`<li>${esc(textValue(w))}</li>`).join('')}</ul></div>`:''}
      ${mode==='predict'||predictions.length?`<div class="notice">分数由已有模型在新数据上计算。${simulatedSource(result)?'案例模拟账户的标签仍为未知；':''}阈值标记仅用于展示流程，不表示账户确实涉诈。没有可靠标签时不展示 AP、AUC、F1 等效果指标。</div>`:''}
      ${predictions.some(row=>Object.entries(row.scores||{}).some(([id,value])=>modelFamily(id)==='structural_rules'&&value?.threshold===0))?'<p class="intake-help">结构规则沿用的原阈值为 0，零分也可能达到阈值；该演示标记不代表模型成功识别了嫌疑账户。</p>':''}
      ${mode!=='predict'&&rows.length?metricsTable(rows,mode):mode!=='predict'?`<div class="intake-empty">${esc(result.reason||result.message||'尚无符合当前评价口径的已完成指标。')}</div>`:''}
      ${mode==='augmentation'&&rows.length?'<p class="intake-help">增强效果可能上升、持平或下降。两组仅在使用同一原测试集、同一标签定义时可直接比较；阈值由各自验证流程确定。</p>':''}
      ${predictions.length?`<div class="intake-prediction-view" data-prediction-view="${esc(key)}"></div>`:mode==='predict'?'<div class="intake-empty">接口尚未提供账户评分结果。</div>':''}
      ${result.protocol?`<details class="intake-result-protocol"><summary>查看本次实验协议</summary><pre>${esc(JSON.stringify(result.protocol,null,2))}</pre></details>`:''}
    </div>`;
  }
  function metricsTable(rows,mode) {
    const variants={baseline:'增强前',original:'增强前',augmented:'增强后',standalone:'独立实验'};
    return `<div class="table-scroll intake-metric-table"><table><thead><tr><th>模型</th><th>实验组</th><th>样本 / 正类</th>${metricColumns.map(([,label])=>`<th>${label}</th>`).join('')}<th>验证阈值</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${esc(modelName(row.model||row.family))}</td><td>${esc(variants[row.variant]||row.variant||(mode==='new_dataset'?'独立实验':'未标明'))}</td><td>${row.n==null?'—':fmt(row.n)} / ${row.positive_count==null?'—':fmt(row.positive_count)}</td>${metricColumns.map(([field])=>`<td>${metricValue(row[field]??(field==='auc'?row.roc_auc:null),field)}</td>`).join('')}<td>${metricValue(row.threshold,'threshold')}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function renderAugmentation() {
    const data=memory.augmentation,container=$('intake-augmentation-result');
    if(!data){container.innerHTML='<div class="intake-empty">尚未加载案例数据的执行状态。导入数据与保存方案可继续使用。</div>';return;}
    const status=data.status||data.results?.status,augmentationStatus=data.augmentation_status||status;
    const summary=data.summary||data.results?.summary||{},predictionRows=data.results?.predictions||data.predictions||[];
    const unknown=summary.unknown_accounts??summary.unknown??summary.roles?.unknown??(predictionRows.length?predictionRows.filter(row=>row.label===-1||row.label==null).length:null);
    const counts=[['场景',summary.scenarios??summary.cases],['模拟账户',summary.accounts??(predictionRows.length||null)],['模拟交易',summary.transactions],['未知标签',unknown]].filter(([,value])=>value!=null);
    const statusText={completed:data.results?.mode==='predict'?'模拟情境数据已整理':'已完成',blocked_missing_labels:'缺少监督标签 · 未训练增强模型',pending:'等待运行',running:'正在运行',unavailable:'尚无增强结果',awaiting_data_review:'等待数据复核',failed:'运行失败'}[status]||'实验状态待确认';
    const result=data.results||(data.predictions||data.metrics||data.comparisons?data:null);
    container.innerHTML=`<div class="intake-augmentation-status"><span class="quiet-badge">${esc(statusText)}</span>${counts.map(([label,value])=>`<span>${esc(label)} <b>${fmt(value)}</b></span>`).join('')}</div>
      <div class="notice">本批未标注模拟数据以资金流转情境为主视图。可选择情境、逐笔播放、查看箭头方向和结构角色；角色不作为嫌疑标签。<br><a class="intake-scene-link" href="#scenarios">进入资金流转情境 →</a></div>
      ${data.reason||data.message?`<p class="intake-result-scope">${esc(data.reason||data.message)}</p>`:''}
      ${augmentationStatus==='blocked_missing_labels'?'<div class="notice"><strong>增强评价条件不足：当前模拟账户保持未知标签。</strong><br>情景角色不转成嫌疑人或其它账户标签。本次仅完成已有模型评分演示，未训练增强模型；增强后 AP、AUC、F1、Precision、Recall 与混淆矩阵均不适用。</div>':''}
      ${status==='completed'?`<div class="intake-demo-downloads"><h3>下载本次模拟数据与运行结果</h3><p class="intake-help">账户、交易、标签 CSV 已整理为下方导入接口的字段格式。可下载后重新导入，选择模型运行；这些是模拟数据整理文件。</p><div class="intake-result-downloads">${[['accounts.csv','模拟账户 CSV'],['transactions.csv','模拟交易 CSV'],['labels.csv','未知标签 CSV'],['predictions.csv','七模型评分 CSV'],['results.json','完整结果 JSON'],['case_source_audit.json','案例来源核验 JSON']].map(([file,label])=>`<a href="/api/augmentation/download?file=${file}" download>${label}</a>`).join('')}</div></div>`:''}
      ${result?`<details class="intake-previous-scores"><summary>查看此前已生成的评分演示（可选）</summary><p class="intake-help">保留此前产物供追溯。当前任务仅展示资金流转，不据此开展新训练、效果评价或增强结论。</p>${resultMarkup(result,'augmentation',result.mode||'augmentation')}</details>`:status==='completed'?'<div class="notice">任务状态已完成，但尚未提供可展示的结果文件。</div>':''}
      ${Array.isArray(data.baseline_metrics)&&data.baseline_metrics.length?`<details class="intake-baseline-reference"><summary>原固定测试集结果参考（不属于模拟数据成绩）</summary><p class="intake-help">以下是原数据集的模型指标；模拟账户没有监督标签，不能与该表作增强前后性能比较。</p>${metricsTable(data.baseline_metrics.map(row=>({...row,variant:'原固定测试集'})),'baseline')}</details>`:''}`;
    bindResultViews(container);
  }
  async function refreshAugmentation() {
    const button=$('intake-augmentation-refresh');button.disabled=true;
    try{memory.augmentation=await loadAugmentation();renderAugmentation();}
    catch(error){$('intake-augmentation-result').innerHTML=`<div class="error-box" role="alert">${esc(error.message)}</div>`;}
    finally{button.disabled=false;}
  }
  function bindResultViews(root) {
    root.querySelectorAll('[data-prediction-view]').forEach(container=>{
      const key=container.dataset.predictionView,result=resultViews.get(key);
      if(result)renderPredictionView(container,result,key);
    });
  }
  function predictionModels(result) {
    const found=new Set();for(const row of result.predictions||[])Object.keys(row.scores||{}).forEach(id=>found.add(id));
    return [...found].sort((a,b)=>Object.keys(modelNames).indexOf(modelFamily(a))-Object.keys(modelNames).indexOf(modelFamily(b)));
  }
  function predictionScore(row,model) {
    const value=row.scores?.[model];return typeof value==='number'?value:value?.score;
  }
  function renderPredictionView(container,result,key) {
    const available=predictionModels(result),saved=predictionChoices.get(key)||{},selection={account:saved.account||(key==='augmentation'?'SIM-20261123-001-M':''),model:available.includes(saved.model)?saved.model:available.find(id=>modelFamily(id)==='sage')||available[0],query:saved.query||'',hops:saved.hops||1};
    predictionChoices.set(key,selection);
    container.innerHTML=`<div class="intake-preview-heading"><h3>用同一账户核对完整流程</h3><span>${simulatedSource(result)?'模拟数据':'新数据'}评分演示</span></div><div class="intake-prediction-controls"><label>排序模型<select data-prediction-model aria-label="评分排序模型">${available.map(id=>`<option value="${esc(id)}" ${id===selection.model?'selected':''}>${esc(modelName(id))}</option>`).join('')}</select></label><label>查找账户或案例<input type="search" data-prediction-search aria-label="查找账户或案例" placeholder="账户 ID / case_id" value="${esc(selection.query)}"></label><label>查看账户<select data-prediction-select aria-label="选择评分账户"></select></label><label>关联范围<select data-prediction-hops aria-label="关联跳数"><option value="1" ${selection.hops===1?'selected':''}>1 跳邻域</option><option value="2" ${selection.hops===2?'selected':''}>2 跳邻域</option></select></label></div><div data-prediction-ranking></div><div data-prediction-detail></div>`;
    container.querySelector('[data-prediction-model]').onchange=event=>{selection.model=event.target.value;updatePredictionAccountList(container,result,selection);};
    container.querySelector('[data-prediction-search]').oninput=event=>{selection.query=event.target.value;updatePredictionAccountList(container,result,selection);};
    container.querySelector('[data-prediction-select]').onchange=event=>{selection.account=event.target.value;renderPredictionAccount(container,result,selection);};
    container.querySelector('[data-prediction-hops]').onchange=event=>{selection.hops=Number(event.target.value);renderPredictionAccount(container,result,selection);};
    container.querySelector('[data-prediction-ranking]').onclick=event=>{const button=event.target.closest('[data-select-prediction]');if(button){selection.account=button.dataset.selectPrediction;container.querySelector('[data-prediction-select]').value=selection.account;renderPredictionAccount(container,result,selection);}};
    updatePredictionAccountList(container,result,selection);
  }
  function updatePredictionAccountList(container,result,selection) {
    const query=selection.query.trim().toLowerCase();
    const rows=(result.predictions||[]).filter(row=>[row.account_id,row.case_id].some(value=>String(value||'').toLowerCase().includes(query))).sort((a,b)=>(predictionScore(b,selection.model)??-Infinity)-(predictionScore(a,selection.model)??-Infinity));
    if(!rows.some(row=>String(row.account_id)===selection.account))selection.account=String(rows[0]?.account_id||'');
    container.querySelector('[data-prediction-select]').innerHTML=rows.length?rows.map(row=>`<option value="${esc(row.account_id)}" ${String(row.account_id)===selection.account?'selected':''}>${esc(row.account_id)} · ${esc(row.case_id||'未记录案例')}</option>`).join(''):'<option value="">无匹配账户</option>';
    container.querySelector('[data-prediction-ranking]').innerHTML=`<p class="intake-help">按 ${esc(modelName(selection.model))} 分数降序；当前匹配 ${rows.length} 个账户，展示前 ${Math.min(8,rows.length)} 个。点击账户查看同一条证据链。</p>${rows.length?`<div class="intake-ranking">${rows.slice(0,8).map((row,index)=>`<button type="button" data-select-prediction="${esc(row.account_id)}"><span>${index+1}. ${esc(row.account_id)}</span><b>${metricValue(predictionScore(row,selection.model),'score')}</b><small>${esc(row.case_id||'未记录案例')}</small></button>`).join('')}</div>`:''}`;
    renderPredictionAccount(container,result,selection);
  }
  function renderPredictionAccount(container,result,selection) {
    const row=(result.predictions||[]).find(item=>String(item.account_id)===selection.account),detail=container.querySelector('[data-prediction-detail]');
    if(!row){detail.innerHTML='<div class="intake-empty">没有匹配账户，请调整查找条件。</div>';return;}
    const graph=result.graph||{},nodes=graph.nodes||[],edges=graph.edges||[],node=nodes.find(item=>String(item.id??item.account_id)===selection.account)||{};
    const features=row.features||node.features||{},source=row.source||node.source||result.source||{},available=predictionModels(result);
    const sourceText=typeof source==='string'?source:[source.name||source.source_name,source.description||source.notes].filter(Boolean).join(' · ');
    const visited=new Set([selection.account]);let frontier=new Set(visited);
    for(let hop=0;hop<selection.hops;hop++){
      const next=new Set();
      for(const edge of edges){const from=String(edge.source?.id??edge.source),to=String(edge.target?.id??edge.target);if(frontier.has(from)&&!visited.has(to))next.add(to);if(frontier.has(to)&&!visited.has(from))next.add(from);}
      next.forEach(id=>visited.add(id));frontier=next;
    }
    const related=edges.filter(edge=>visited.has(String(edge.source?.id??edge.source))&&visited.has(String(edge.target?.id??edge.target)));
    detail.innerHTML=`<div class="intake-account-heading"><div><h3>账户 ${esc(row.account_id)}</h3><p>案例 ${esc(row.case_id||node.case_id||'未提供')} · ${row.label===-1||row.label==null?(simulatedSource(result)?'模拟未标注':'未知标签'):`标签 ${esc(row.label)}`}</p></div><span class="quiet-badge">${selection.hops} 跳关联 · ${fmt(Math.max(0,visited.size-1))} 个其它账户</span></div><div class="intake-account-grid"><section><h4>账户结构特征</h4><dl class="intake-account-features">${Object.entries(featureLabels).map(([name,label])=>`<div><dt>${label}</dt><dd>${esc(features[name]??row[name]??node[name]??'—')}</dd></div>`).join('')}</dl><p class="intake-help">展示模型输入的原始结构计数；未提供的特征显示为 —。</p></section><section><h4>所选模型分数与阈值</h4><div class="table-scroll intake-score-table"><table><thead><tr><th>方法</th><th>分数</th><th>原验证阈值</th><th>阈值演示</th></tr></thead><tbody>${available.map(model=>{const value=row.scores?.[model],scoreValue=typeof value==='number'?value:value?.score,threshold=value?.threshold,predicted=value?.predicted;return `<tr><td>${esc(modelName(model))}</td><td>${metricValue(scoreValue,'score')}</td><td>${metricValue(threshold,'threshold')}</td><td>${predicted==null?'未提供':predicted?'达到原阈值':'低于原阈值'}</td></tr>`;}).join('')}</tbody></table></div></section></div>
      <div class="intake-evidence"><h4>案例来源与依据</h4><p>${esc(sourceText||'本次结果未提供账户来源说明，请查看导入数据的来源记录。')}</p><p class="intake-help">${esc(row.source_url||source.source_url||source.url||'')} ${esc(row.scenario_name||node.scenario_name||'')}</p><p class="intake-help">${simulatedSource(result)?'关联交易来自模拟记录。':'关联交易来自本次导入记录。'}邻接关系描述资金联系，不等同于因果或涉诈证据。</p></div>
      <div class="intake-preview-heading"><h4>${selection.hops} 跳关联交易</h4><span>共 ${fmt(related.length)} 条 · 最多展示 60 条</span></div><div class="table-scroll intake-relation-table"><table><thead><tr><th>付款账户</th><th>收款账户</th><th>${simulatedSource(result)?'金额（模拟单位）':'金额'}</th><th>时间</th><th>案例</th></tr></thead><tbody>${related.length?related.slice(0,60).map(edge=>`<tr><td>${esc(edge.source?.id??edge.source)}</td><td>${esc(edge.target?.id??edge.target)}</td><td>${edge.amount==null?'未提供':esc(edge.amount)}</td><td>${esc(edge.timestamp||'未提供')}</td><td>${esc(edge.case_id||row.case_id||'未提供')}</td></tr>`).join(''):'<tr><td colspan="5">当前范围未提供关联交易。</td></tr>'}</tbody></table></div>`;
  }
  function encodeFile(file) {
    return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(new Error('无法读取文件：'+file.name));reader.onload=()=>resolve({filename:file.name,content_base64:String(reader.result).split(',')[1]});reader.readAsDataURL(file);});
  }
  async function importFiles(event) {
    event.preventDefault();if(memory.importing)return;
    errorBox('intake-import-error','');
    const chosen=['accounts','transactions','labels'].map(key=>({key,file:$('intake-'+key).files[0]})).filter(x=>x.file);
    if(chosen.reduce((total,x)=>total+x.file.size,0)>maxBytes()){errorBox('intake-import-error',`文件合计超过 ${Math.floor(maxBytes()/1024/1024)} MB，请缩小本次数据范围。`);return;}
    if(chosen.some(x=>!x.file.size)){errorBox('intake-import-error','所选文件为空，请先填写数据。');return;}
    memory.importing=true;$('intake-import-submit').disabled=true;$('intake-import-progress').textContent='正在读取并检查文件，请保持页面打开…';
    try{
      const files=Object.fromEntries(await Promise.all(chosen.map(async({key,file})=>[key,await encodeFile(file)])));
      const payload={name:$('intake-name').value.trim(),provenance:{kind:$('intake-source-kind').value,source_name:$('intake-source-name').value.trim(),source_url:$('intake-source-url').value.trim(),notes:$('intake-source-notes').value.trim()},files};
      const result=await post('/datasets',payload),dataset=result.dataset||result;
      memory.datasets=[dataset,...memory.datasets.filter(d=>d.id!==dataset.id)];memory.selected=dataset;updateDatasets();$('intake-dataset-select').value=dataset.id;renderDataset(dataset);
      $('intake-import-progress').textContent='导入与检查完成。可查看下方特征，选择模型并保存实验方案。';
      errorBox('intake-plan-error','');toast('数据检查通过，已单独保存。');
    }catch(e){errorBox('intake-import-error',e.message);$('intake-import-progress').textContent='本次导入未完成。文件选择和填写内容已保留，请修正后重试。';}
    finally{memory.importing=false;$('intake-import-submit').disabled=false;}
  }
  async function savePlan(event) {
    event.preventDefault();if(memory.saving)return;
    errorBox('intake-plan-error','');
    const selected=Array.from(document.querySelectorAll('input[name="intake-model"]:checked')).map(e=>e.value);
    if(!memory.selected){errorBox('intake-plan-error','请先选择检查通过的数据集。');return;}
    if(!selected.length){errorBox('intake-plan-error','请至少选择一种方法。');return;}
    memory.saving=true;$('intake-save-plan').disabled=true;$('intake-plan-progress').textContent='正在保存实验方案…';
    try{
      const result=await post('/plans',{dataset_id:memory.selected.id,models:selected,mode:$('intake-mode').value,notes:$('intake-plan-notes').value.trim()}),plan=result.plan||result;
      memory.plans=[plan,...memory.plans.filter(p=>p.id!==plan.id)];renderPlans();
      $('intake-plan-progress').textContent='方案已保存。请在下方查看数据条件，点击“运行所选模型”执行可用任务。';toast('实验方案已保存。');
    }catch(e){errorBox('intake-plan-error',e.message);$('intake-plan-progress').textContent='保存未完成，所选数据与模型已保留。';}
    finally{memory.saving=false;$('intake-save-plan').disabled=!memory.selected;}
  }
  async function render() {
    if(memory.built){schedulePoll();return;}
    if(memory.loading)return memory.loading;
    $('intake-page').innerHTML='<div class="loading">正在读取数据接入接口…</div>';
    memory.loading=(async()=>{
      try{
        const [catalog,datasets,plans]=await Promise.all([get('/catalog'),get('/datasets'),get('/plans')]);memory.catalog=catalog;memory.datasets=datasets.datasets||[];memory.plans=plans.plans||[];
        const optional=await Promise.allSettled([get('/jobs'),loadAugmentation()]);
        memory.jobs=optional[0].status==='fulfilled'?(optional[0].value.jobs||[]):[];
        memory.augmentation=optional[1].status==='fulfilled'?optional[1].value:null;
        build();
        if(optional[0].status==='rejected')errorBox('intake-job-error','运行记录暂时无法读取：'+optional[0].reason.message);
        if(optional[1].status==='rejected')$('intake-augmentation-result').innerHTML=`<div class="notice">案例增强状态暂时无法读取：${esc(optional[1].reason.message)}。可稍后点击“刷新结果”。</div>`;
      }
      catch(e){$('intake-page').innerHTML=`<div class="error-box" role="alert">无法读取数据接入接口：${esc(e.message)}</div><button id="intake-retry" class="button secondary">重试加载</button>`;$('intake-retry').onclick=render;}
      finally{memory.loading=null;}
    })();
    return memory.loading;
  }
  return {render};
})();

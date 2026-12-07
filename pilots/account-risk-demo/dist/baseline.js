'use strict';
const BaselineExhibit = (() => {
  let family = 'all';
  const names = {logistic:'逻辑回归',random_forest:'随机森林',extra_trees:'ExtraTrees',structural_rules:'结构规则'};
  const explain = {
    logistic:'线性分类基线。比较正则强度和类别权重，使用七项变换后的节点特征。',
    random_forest:'随机森林。200 棵树，使用 bootstrap 抽样，比较树深、叶节点样本数与类别权重。',
    extra_trees:'极端随机树。200 棵树，与随机森林分别训练、分别选参，不混用方法名称。',
    structural_rules:'本次新增的两条结构规则：有自转账、交易笔数达到监督训练活跃账户的 P99。两条命中标志等权平均。'
  };
  const downloadNames = {'protocol.json':'训练协议','selection.json':'冻结配置与阈值','validation_search.csv':'验证集搜索记录','metrics.csv':'完整指标 CSV','metrics.json':'完整指标 JSON','manifest.json':'来源与环境清单','verification.json':'训练结果核验'};
  function render() {
    const b=state.meta.baseline;
    if(!b){$('baseline-page').innerHTML='<div class="notice">当前快照尚未包含基础模型重训记录。</div>';return;}
    const entries=Object.entries(b.selection.models);
    const primary=entries.filter(([,v])=>v.seed==null || v.seed===42);
    const search=b.search.filter(r=>family==='all'||r.family===family);
    const verified=b.manifest.source_fingerprints || b.manifest.source_verification || {};
    $('baseline-page').innerHTML=`
      <div class="section-intro"><div><h2>与 GNN 同口径的基础方法实验</h2><p>复用同一批账户、七项交易结构特征和固定监督划分。配置只看验证 AP，判定阈值只看验证 F1；冻结选择记录后评价测试集。</p></div><span class="quiet-badge">${esc(b.run)} · 已重训</span></div>
      <div class="baseline-facts"><div><span>监督训练</span><strong>6,953 <small>户</small></strong><p>41 个嫌疑账户</p></div><div><span>验证 / 测试</span><strong>1,490 / 1,491</strong><p>分别含 9 个嫌疑账户</p></div><div><span>基础结果</span><strong>${entries.length} <small>组</small></strong><p>含树模型 seed 43 / 44 重复</p></div><div><span>原始来源</span><strong>3 <small>份 Excel</small></strong><p>SHA-256 与 GNN 来源一致</p></div></div>
      <div class="baseline-models">${primary.map(([id,v])=>`<section class="panel baseline-card"><div class="baseline-card-top"><h2>${names[v.family]||esc(v.family)}</h2><span class="tag">${v.seed==null?'固定规则':'seed '+v.seed}</span></div><p>${explain[v.family]||''}</p><div class="baseline-values"><div><span>验证 AP</span><b>${score(v.validation_ap,5)}</b></div><div><span>固定阈值</span><b>${score(v.threshold,6)}</b></div></div><details><summary>查看已选配置</summary><pre>${esc(JSON.stringify(v.params,null,2))}</pre></details><button class="button secondary baseline-use" data-baseline-use="${esc(id)}">查看账户评分</button></section>`).join('')}</div>
      <section class="panel source-panel baseline-protocol"><h2>为什么重训旧基线</h2><div class="table-scroll"><table><thead><tr><th>比较项</th><th>baseline_4_1 历史结果</th><th>本次与 GNN 对齐</th></tr></thead><tbody>
      <tr><td>正类定义</td><td>A：嫌疑人＋受害人；B：仅嫌疑人</td><td>嫌疑人=1，其它=0；受害人排除监督</td></tr>
      <tr><td>输入特征</td><td>3 / 93 / 94 / 97 项，含静态与金额信息</td><td>固定 7 项结构特征；规则使用其中 2 项</td></tr>
      <tr><td>账户划分</td><td>5 折 × 5 种子 OOF，另有 80/20 留出</td><td>复用 GNN 的训练 / 验证 / 测试掩码</td></tr>
      <tr><td>评价范围</td><td>历史口径单独保存</td><td>全部 / 有交易 / 无交易监督账户分别评价</td></tr></tbody></table></div>
      <div class="notice">旧 R1–R11 依赖金额、客户类型、时间等额外信息，未原样加入本轮七项特征对照。这里的“结构规则”是本次新建的两条规则，规则分数不是校准概率。历史结果未被覆盖。</div></section>
      <section class="panel baseline-search"><div class="panel-heading"><div><h2>验证集选参过程</h2><p class="panel-subtitle">下表仅含验证指标，测试成绩不参与配置选择。重复种子使用 seed 42 选定的配置。</p></div><label>方法 <select id="baseline-family" aria-label="筛选选参方法"><option value="all">全部方法</option>${Object.entries(names).map(([k,v])=>`<option value="${k}" ${family===k?'selected':''}>${v}</option>`).join('')}</select></label></div><div class="table-scroll"><table><thead><tr><th>方法</th><th>种子</th><th>验证 AP</th><th>候选配置</th></tr></thead><tbody>${search.map(r=>`<tr><td class="model-name">${names[r.family]||esc(r.family)}</td><td>${esc(r.seed||'—')}</td><td>${score(Number(r.validation_ap),6)}</td><td class="config-cell">${esc(r.config||r.params||'固定配置')}</td></tr>`).join('')}</tbody></table></div></section>
      <div class="source-grid baseline-notes"><section class="panel source-panel"><h2>复查与下载</h2><p>这些文件对应本次实际训练。下载后可核对配置、数据身份、验证搜索记录与每组指标。</p><div class="baseline-downloads">${b.downloads.map(d=>`<a class="button secondary" href="/api/baseline-download?file=${encodeURIComponent(d.name)}" download="${esc(d.name)}">${downloadNames[d.name]||esc(d.name)}</a>`).join('')}</div></section>
      <section class="panel source-panel"><h2>这些结果能说明什么</h2><p>当前仍是半年快照的回顾性分类。完整监督测试集只有 9 个嫌疑账户，其中仅 1 个有交易；请同时查看实际命中数、误报数和 Top 5% 名单命中。</p><p>GNN 使用图结构，传统模型使用节点特征。高分或较高 AUC 都不能直接证明未来预警能力。</p><details><summary>查看来源校验与运行环境</summary><pre>${esc(JSON.stringify({source:verified,packages:b.manifest.packages},null,2))}</pre></details></section></div>
      <p class="source-strip">基础实验 ${esc(b.run)} · 原 GNN 实验 ${esc(state.meta.run)}<br>测试集可用于模型比较，不能据此回头调整配置、阈值或重复种子。</p>`;
    $('baseline-family').onchange=e=>{family=e.target.value;const y=window.scrollY;render();window.scrollTo(0,y);};
    document.querySelectorAll('[data-baseline-use]').forEach(el=>el.onclick=()=>{
      state.model=el.dataset.baselineUse;$('model-select').value=state.model;
      state.page=1;renderStats();showPage('explore');
      Promise.all([loadList(),selectAccount(state.selected)]).catch(report);
    });
  }
  return {render};
})();

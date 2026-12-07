'use strict';
const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('zh-CN');
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = (n) => number.format(n ?? 0);
const score = (n, digits = 6) => n == null ? '不适用' : (n > 0 && n < 0.000001 ? n.toExponential(2) : Number(n).toFixed(digits));
const percent = (n) => n == null ? '不适用' : (n * 100).toFixed(2) + '%';
const splitName = {train:'训练集',val:'验证集',test:'测试集',all:'全部集合'};
const roleName = {0:'其它',1:'嫌疑人',2:'受害人'};
const featureName = {has_tx:'有交易标志',tx_count:'相关交易笔数',in_tx_count:'外部转入笔数',out_tx_count:'外部转出笔数',self_tx_count:'自转账笔数',in_degree:'外部付款方数',out_degree:'外部收款方数'};
const palette = {sage_seed42:'#347e83',gcn_seed42:'#d39b51',mlp_seed42:'#6486b3',logistic_matched:'#a485b5',logistic_retrained:'#a485b5',extra_trees_matched:'#9eac75',extra_trees_seed42:'#9eac75',random_forest_seed42:'#c66e79',structural_rules_matched:'#718498'};
const state = {meta:null,model:'sage_seed42',selected:null,month:'all',hops:1,page:1,list:null,account:null,graph:null,view:'explore',compareGroup:'all',compareSplit:'test',repeats:false};
let listRequest = 0, detailRequest = 0, searchTimer, toastTimer;

async function api(path, params={}) {
  const response = await fetch(path + '?' + new URLSearchParams(params));
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取数据失败');
  return data;
}
function toast(text) { $('toast').textContent=text; $('toast').hidden=false; clearTimeout(toastTimer); toastTimer=setTimeout(()=>$('toast').hidden=true,3500); }
function report(error) { console.error(error); toast(error.message || '操作失败，请重试'); }
function modelInfo(id=state.model) { return state.meta.models.find(m=>m.id===id); }
function modelLabel(id) { const m=modelInfo(id); return m.name + (m.seed ? ` · seed ${m.seed}` : ''); }
function metric(id=state.model, split='test', group='all') { return state.meta.metrics.find(m=>m.model===id && m.split===split && m.group===group); }
function listParams() { return {model:state.model,split:$('split-filter').value,active:$('activity-filter').value,eligible:$('include-victims').checked?'all':'1',flag:$('flag-filter').value,q:$('search').value.trim(),page:state.page}; }

function renderStats() {
  const m=metric();
  const cards=[
    ['全图账户',fmt(state.meta.statistics.nodes),'户',`${fmt(state.meta.statistics.active_nodes)} 户有交易记录`],
    ['半年交易记录',fmt(state.meta.transactions),'笔',`${fmt(state.meta.pairs)} 个有向账户对`],
    ['监督测试样本',fmt(m.n),'户',`${m.positive_count} 个嫌疑账户 · 受害人排除`],
    ['当前模型测试 AP',m.ap.toFixed(4),'',`${modelInfo().name} · ${modelInfo().seed ? 'seed '+modelInfo().seed : '同口径基线'}`]
  ];
  $('stats').innerHTML=cards.map((c,i)=>`<div class="stat ${i===3?'accent':''}"><div class="stat-label">${c[0]}</div><div class="stat-number">${c[1]}<span>${c[2]}</span></div><div class="stat-note">${c[3]}</div>${i===1?'<svg class="stat-decoration" viewBox="0 0 60 40"><path d="M2 36V26M12 36V20M22 36V25M32 36V14M42 36V18M52 36V6" stroke="#9ebdbb" stroke-width="5" stroke-linecap="round"/></svg>':''}</div>`).join('');
}

async function loadList() {
  const request=++listRequest;
  try {
    const data=await api('/api/accounts',listParams());
    if(request!==listRequest) return;
    state.list=data;
    $('list-total').textContent=fmt(data.total);
    $('page-count').textContent=`${data.page} / ${Math.max(1,Math.ceil(data.total/data.size))}`;
    $('prev-page').disabled=data.page===1; $('next-page').disabled=data.page*data.size>=data.total;
    $('account-list').innerHTML=data.items.length?data.items.map(a=>`<button class="account-row ${a.id===state.selected?'active':''}" data-account="${esc(a.id)}" aria-label="查看账户 ${esc(a.id)}，分数 ${score(a.score)}" aria-pressed="${a.id===state.selected}"><div><div class="account-name"><i class="node-dot ${a.predicted?'flagged':''}"></i># ${esc(a.id)}</div><div class="account-sub">${fmt(a.tx_count)} 笔交易${a.eligible?'':' · 非监督'}</div></div><div><div class="list-score">${score(a.score,4)}</div><div class="mini-meter"><span style="width:${Math.min(100,100*a.score)}%"></span></div></div></button>`).join(''):'<div class="empty-list">当前筛选下没有账户。<br>可调整集合或阈值筛选。</div>';
    $('account-list').scrollTop=0;
  } catch(error) { if(request===listRequest) report(error); }
}

async function selectAccount(id) {
  const request=++detailRequest;
  const previous=state.selected;
  state.selected=String(id);
  $('graph-subtitle').textContent=`正在读取账户 #${id} 的关系…`;
  $('graph-canvas').setAttribute('aria-busy','true');
  document.querySelectorAll('[data-account]').forEach(el=>{el.classList.toggle('active',el.dataset.account===state.selected);el.setAttribute('aria-pressed',String(el.dataset.account===state.selected));});
  $('edge-peek').hidden=true;
  try {
    const [account, graph] = await Promise.all([
      api('/api/account/'+encodeURIComponent(id),{model:state.model,month:state.month}),
      api('/api/graph',{account:id,model:state.model,month:state.month,hops:state.hops,limit:40})
    ]);
    if(request!==detailRequest) return;
    state.account=account; state.graph=graph;
    renderAccount(); renderGraph(); renderEdges();
  } catch(error) { if(request===detailRequest) {state.selected=previous; if(state.graph)renderGraph(); report(error);} }
  finally {if(request===detailRequest)$('graph-canvas').setAttribute('aria-busy','false');}
}

function renderAccount() {
  const a=state.account;
  const months=state.meta.months.map(m=>({label:m.month.slice(5),count:a.monthly.find(x=>x.window===m.month)?.tx_count||0}));
  const max=Math.max(1,...months.map(m=>m.count));
  $('account-detail').innerHTML=`<div class="detail-top"><span class="small">账户详情</span><span class="split-badge">${splitName[a.split]}</span></div>
    <div class="detail-identity"><div class="detail-account"><span class="account-avatar">ID</span># ${esc(a.id)}</div><p class="detail-role">原始标注：${roleName[a.role]}${a.eligible?'':' · 不参与二分类评价'}</p>
    <div class="score-box"><div class="score-top"><span>${modelInfo().name} 分数</span><span class="score-flag ${a.predicted?'flagged':''}">${a.predicted?'达到阈值':'低于阈值'}</span></div><div class="score-value">${score(a.score)}</div><p class="threshold">验证集固定阈值 ${score(a.threshold)}</p></div></div>
    <div class="detail-features"><div class="feature-title"><h3>交易结构特征</h3><span>半年原始值</span></div><dl class="feature-grid"><div><dt>外部转入</dt><dd>${fmt(a.in_tx_count)} <small>笔</small></dd></div><div><dt>外部转出</dt><dd>${fmt(a.out_tx_count)} <small>笔</small></dd></div><div><dt>付款方数量</dt><dd>${fmt(a.in_degree)}</dd></div><div><dt>收款方数量</dt><dd>${fmt(a.out_degree)}</dd></div><div><dt>自转账</dt><dd>${fmt(a.self_tx_count)} <small>笔</small></dd></div><div><dt>相关交易</dt><dd>${fmt(a.tx_count)} <small>笔</small></dd></div><div class="wide"><dt>有交易标志</dt><dd>${a.active?'1 · 有交易':'0 · 无交易'}</dd></div></dl></div>
    <div class="detail-history"><h3 class="monthly-title">月度交易笔数</h3><div class="monthly-chart">${months.map(m=>`<div class="month-bar" title="${m.label}月 ${fmt(m.count)} 笔"><i style="height:${Math.max(2,100*m.count/max)}%"></i><span>${m.label}月</span></div>`).join('')}</div><p class="detail-note"><strong>这些数值描述账户行为。</strong><br>当前实验未输出特征或边的归因结果，不能据此解释单次预测的原因。</p><details><summary>查看来源属性</summary><p>客户类型：${esc(a.customer_type)}<br>开户时长：${a.age.toFixed(2)} 个月<br>地区编码：${esc(a.region)}<br>以上属性未进入本轮模型输入。</p></details></div>`;
}

function renderEdges() {
  const a=state.account;
  $('transaction-summary').textContent=`账户 #${a.id} · ${state.month==='all'?'半年':state.month}窗口共 ${fmt(a.edge_count)} 条关系，按交易笔数展示前 ${a.edges.length} 条。首末时间的时区未确认。`;
  $('edge-table').innerHTML=a.edges.length?a.edges.map(e=>`<tr data-edge="${esc(e.id)}"><td><button data-jump="${esc(e.src)}"># ${esc(e.src)}</button></td><td><button data-jump="${esc(e.dst)}"># ${esc(e.dst)}</button></td><td>${fmt(e.tx_count)}</td><td>${esc(e.first_time)}</td><td>${esc(e.last_time)}</td><td>${e.self_transfer?'<span class="tag">自转账</span> ':''}${e.negative_count?`<span class="tag amber">${e.negative_count} 笔负金额记录</span>`:''}${!e.self_transfer&&!e.negative_count?'<span class="muted">—</span>':''}</td></tr>`).join(''):'<tr><td colspan="6" class="empty-list">当前窗口没有关联交易关系。账户仍保留在数据快照和评分结果中。</td></tr>';
}

let graphDraw=null;
function renderGraph() {
  const g=state.graph,svg=$('graph');
  $('graph-subtitle').textContent=`账户 #${g.center} · ${g.nodes.length} 个节点 · ${g.edges.length} 条聚合关系`;
  const omissions=[];
  if(g.neighbors_omitted) omissions.push(`${g.neighbors_omitted} 个直接邻居未展开`);
  if(g.edges_omitted) omissions.push(`${g.edges_omitted} 条节点间关系未绘制`);
  $('graph-note').textContent=`原始直接邻居 ${fmt(g.direct_neighbors)} 个。按交易笔数选择，最多显示 40 个节点、180 条关系${omissions.length?'；'+omissions.join('，'):''}。邻居可来自任意账户划分。`;
  $('graph-empty').hidden=g.edges.length>0;
  $('graph-empty').innerHTML=state.account.active?'<strong>当前月份未见交易关系</strong><p>可切换半年窗口查看其他月份的联系。</p>':'<strong>该账户在半年窗口内无交易</strong><p>保留真实的孤立节点，不补造交易连线。</p>';
  const nodes=g.nodes.map((n,i)=>({...n,r:n.id===g.center?18:Math.min(12,6+Math.log1p(n.tx_count)*.5),x:360,y:220}));
  const map=new Map(nodes.map(n=>[n.id,n]));
  const neighbors=nodes.filter(n=>n.id!==g.center);
  neighbors.forEach((n,i)=>{const angle=2*Math.PI*i/Math.max(1,neighbors.length)-Math.PI/2;const ring=n.hop===2?184:112+(i%3)*28;n.x=360+Math.cos(angle)*ring*1.3;n.y=220+Math.sin(angle)*ring;});
  for(let step=0;step<160;step++) {
    const forces=new Map(nodes.map(n=>[n.id,{x:0,y:0}]));
    for(let i=0;i<nodes.length;i++) for(let j=i+1;j<nodes.length;j++) {
      const a=nodes[i],b=nodes[j],dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+.1,d=Math.sqrt(d2),f=Math.min(16,1100/d2);
      forces.get(a.id).x+=dx/d*f;forces.get(a.id).y+=dy/d*f;forces.get(b.id).x-=dx/d*f;forces.get(b.id).y-=dy/d*f;
    }
    for(const e of g.edges) {
      if(e.src===e.dst) continue;
      const a=map.get(e.src),b=map.get(e.dst),dx=b.x-a.x,dy=b.y-a.y,d=Math.hypot(dx,dy)||1,f=(d-(a.id===g.center||b.id===g.center?125:95))*.007;
      forces.get(a.id).x+=dx/d*f;forces.get(a.id).y+=dy/d*f;forces.get(b.id).x-=dx/d*f;forces.get(b.id).y-=dy/d*f;
    }
    for(const n of nodes) if(n.id!==g.center){const f=forces.get(n.id),cool=1-step/200;n.x=Math.max(45,Math.min(675,n.x+(f.x+(360-n.x)*.003)*cool));n.y=Math.max(42,Math.min(405,n.y+(f.y+(220-n.y)*.003)*cool));}
  }
  svg.innerHTML=`<defs><marker id="arrow" viewBox="0 -4 8 8" refX="7" refY="0" markerWidth="5" markerHeight="5" orient="auto"><path d="M0,-3 L7,0 L0,3" fill="none" stroke="#99b4c2" stroke-width="1.4"/></marker><filter id="node-shadow"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#507c96" flood-opacity=".15"/></filter></defs><g id="graph-viewport"><g id="graph-edges"></g><g id="graph-nodes"></g></g>`;
  const svgNS='http://www.w3.org/2000/svg',edgeEls=[];
  for(const e of g.edges){const el=document.createElementNS(svgNS,'path');el.setAttribute('class','graph-edge');el.setAttribute('stroke-width',Math.min(3,.7+Math.log1p(e.tx_count)*.25));el.setAttribute('marker-end','url(#arrow)');el.dataset.edge=e.id;const title=document.createElementNS(svgNS,'title');title.textContent=`${e.src} → ${e.dst} · ${fmt(e.tx_count)} 笔`;el.append(title);$('graph-edges').append(el);edgeEls.push([el,e]);el.addEventListener('click',event=>{event.stopPropagation();showEdge(e);});}
  const nodeEls=[];
  for(const n of nodes){const el=document.createElementNS(svgNS,'g');const center=n.id===g.center;el.setAttribute('class','graph-node');el.setAttribute('tabindex','0');el.setAttribute('role','button');el.setAttribute('aria-label',`账户 ${n.id}，${splitName[n.split]}，分数 ${score(n.score)}`);el.dataset.node=n.id;const fill=center?'#426eba':n.predicted?'#d09a52':'#4a9691';
    el.innerHTML=`${center?'<circle r="32" fill="#4474bc" opacity=".07"/><circle r="25" fill="#4474bc" opacity=".09"/>':''}<circle class="node-body" r="${n.r}" fill="${fill}" stroke="white" stroke-width="2.5" filter="url(#node-shadow)"/><text y="${n.r+17}" text-anchor="middle" fill="${center?'#3b6190':'#7794a3'}" font-size="${center?14:12}" font-weight="${center?650:400}">${esc(n.id)}</text><title>账户 ${esc(n.id)} · ${splitName[n.split]} · ${score(n.score)}</title>`;
    $('graph-nodes').append(el);nodeEls.push([el,n]);el.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();selectAccount(n.id);}});
  }
  let zoom=1,dx=0,dy=0,drag=null,moved=false;
  const position=event=>{const rect=svg.getBoundingClientRect();const scale=Math.min(rect.width/720,rect.height/460);return{x:(event.clientX-rect.left-(rect.width-720*scale)/2)/scale,y:(event.clientY-rect.top-(rect.height-460*scale)/2)/scale};};
  const repaint=()=>{
    $('graph-viewport').setAttribute('transform',`translate(${dx} ${dy}) scale(${zoom})`);
    for(const [el,n] of nodeEls) el.setAttribute('transform',`translate(${n.x} ${n.y})`);
    for(const [el,e] of edgeEls){const a=map.get(e.src),b=map.get(e.dst);if(e.src===e.dst){el.setAttribute('d',`M${a.x-5},${a.y-a.r}C${a.x-40},${a.y-58} ${a.x+40},${a.y-58} ${a.x+6},${a.y-a.r-2}`);continue;}const vx=b.x-a.x,vy=b.y-a.y,d=Math.hypot(vx,vy)||1,nx=-vy/d,ny=vx/d,offset=5;el.setAttribute('d',`M${a.x+vx/d*(a.r+3)},${a.y+vy/d*(a.r+3)} Q${(a.x+b.x)/2+nx*offset},${(a.y+b.y)/2+ny*offset} ${b.x-vx/d*(b.r+5)},${b.y-vy/d*(b.r+5)}`);}
  };
  graphDraw={reset(){zoom=1;dx=0;dy=0;repaint();},zoom(factor){const next=Math.max(.45,Math.min(3.5,zoom*factor));dx=360-(360-dx)*next/zoom;dy=230-(230-dy)*next/zoom;zoom=next;repaint();}};
  svg.onpointerdown=event=>{if(event.target.closest('.graph-edge'))return;const pos=position(event),node=event.target.closest('[data-node]');drag=node?{node:map.get(node.dataset.node),start:pos}:{start:pos,dx,dy};moved=false;svg.setPointerCapture(event.pointerId);};
  svg.onpointermove=event=>{if(!drag)return;const p=position(event);if(Math.hypot(p.x-drag.start.x,p.y-drag.start.y)>4)moved=true;if(drag.node){drag.node.x=(p.x-dx)/zoom;drag.node.y=(p.y-dy)/zoom;}else{dx=drag.dx+p.x-drag.start.x;dy=drag.dy+p.y-drag.start.y;}repaint();};
  svg.onpointerup=()=>{if(drag?.node&&!moved)selectAccount(drag.node.id);drag=null;};
  svg.onpointercancel=()=>{drag=null;};
  svg.onwheel=event=>{event.preventDefault();graphDraw.zoom(event.deltaY<0?1.12:1/1.12);};
  repaint();
}

function showEdge(edge) {
  document.querySelectorAll('.graph-edge').forEach(el=>el.classList.toggle('selected',el.dataset.edge===edge.id));
  document.querySelectorAll('#edge-table tr').forEach(el=>el.classList.toggle('edge-selected',el.dataset.edge===edge.id));
  $('edge-peek').hidden=false;
  $('edge-peek').innerHTML=`<strong># ${esc(edge.src)} → # ${esc(edge.dst)}</strong>　${fmt(edge.tx_count)} 笔交易<br>${esc(edge.first_time)} 至 ${esc(edge.last_time)}${edge.negative_count?`<br>其中 ${edge.negative_count} 笔负金额记录，原样保留并标记。`:''}<br><span>此处为交易关系信息，本轮没有交易边异常评分。</span>`;
}

function curveSvg() {
  const models=state.meta.models.filter(m=>m.primary),w=560,h=260,L=49,T=15,W=487,H=208;
  let content='';
  for(let i=0;i<=4;i++){const x=L+W*i/4,y=T+H-H*i/4;content+=`<path d="M${L} ${y}H${L+W}" stroke="#e7edf1"/><text x="${L-9}" y="${y+4}" text-anchor="end" font-size="11" fill="#9bacb7">${i/4}</text><text x="${x}" y="${T+H+18}" text-anchor="middle" font-size="11" fill="#9bacb7">${i/4}</text>`;}
  for(const m of models){const pts=state.meta.curves[m.id],d=pts.map((p,i)=>i?`V${T+(1-p[1])*H} H${L+p[0]*W}`:`M${L+p[0]*W},${T+(1-p[1])*H}`).join(' ');content+=`<path d="${d}" stroke="${palette[m.id]}" stroke-width="1.8" fill="none" opacity=".85"/>`;}
  content+=`<text x="${L+W/2}" y="258" font-size="12" text-anchor="middle" fill="#839aa8">召回率 Recall</text><text x="2" y="10" font-size="12" fill="#839aa8">精确率</text>`;
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${models.length} 个主配置在完整监督测试集的精确率召回率曲线">${content}</svg><div class="curve-legend">${models.map(m=>`<span><i style="background:${palette[m.id]}"></i>${m.name}</span>`).join('')}</div>`;
}

function renderCompare() {
  const group=state.compareGroup,split=state.compareSplit;
  const order={sage:0,gcn:1,mlp:2,logistic:3,random:4,extra:5,structural:6};
  const models=state.meta.models.filter(m=>state.repeats||m.primary).sort((a,b)=>order[a.id.split('_')[0]]-order[b.id.split('_')[0]]||String(a.id).localeCompare(b.id));
  const sample=metric(state.model,split,group),current=sample,maxAP=Math.max(...models.map(m=>metric(m.id,split,group).ap||0),.00001);
  $('compare-page').innerHTML=`<div class="section-intro"><div><h2>同一份数据，同一套评价口径</h2><p>使用 7 项交易结构特征与交接包固定划分。嫌疑人为正类，其它为负类；受害人不参与监督评价。模型按验证 AP 选取，判定阈值按验证 F1 固定。</p></div><span class="quiet-badge">${state.meta.models.length} 组结果已核验</span></div>
  <div class="comparison-toolbar"><label>查看模型 <select id="compare-model">${state.meta.models.map(m=>`<option value="${esc(m.id)}" ${m.id===state.model?'selected':''}>${esc(m.name)}${m.seed?' · seed '+m.seed:''}</option>`).join('')}</select></label><label>评价集合 <select id="compare-split"><option value="test" ${split==='test'?'selected':''}>测试集</option><option value="val" ${split==='val'?'selected':''}>验证集</option><option value="train" ${split==='train'?'selected':''}>训练集</option></select></label><label>账户范围 <select id="compare-group"><option value="all" ${group==='all'?'selected':''}>全部监督账户</option><option value="active" ${group==='active'?'selected':''}>有交易账户</option><option value="inactive" ${group==='inactive'?'selected':''}>无交易账户</option></select></label><span class="count-badge">${fmt(sample.n)} 户 / ${sample.positive_count} 个正例</span><label class="checkbox-label"><input id="show-repeats" type="checkbox" ${state.repeats?'checked':''}>显示重复种子</label></div>
  <section class="panel comparison-table"><div class="table-scroll"><table><thead><tr><th>模型</th><th>AP</th><th>ROC AUC</th><th>精确率</th><th>召回率</th><th>命中 / 误报 / 漏报</th><th>Top 5% 命中</th></tr></thead><tbody>${models.map(m=>{const v=metric(m.id,split,group);return `<tr class="${m.selected?'selected-model':''}"><td><span class="model-name">${m.name}</span>${m.selected?' <span class="quiet-badge">验证选定 GNN</span>':''}<span class="model-seed">${m.seed?'seed '+m.seed:'固定配置'}${m.retrained?' · 本次重训':''} · 阈值 ${score(m.threshold,6)}</span></td><td><div class="ap-track"><b>${score(v.ap,5)}</b><i style="width:${70*(v.ap||0)/maxAP}px"></i></div></td><td>${score(v.roc_auc,4)}</td><td>${percent(v.precision)}</td><td>${percent(v.recall)}</td><td>${v.tp} / ${v.fp} / ${v.fn}</td><td>${v.top5_positive_count} / ${v.top5_k} 户</td></tr>`;}).join('')}</tbody></table></div></section>
  <p class="page-footnote">AP 数值按原结果文件展示。Top 5% 使用向上取整，完整分数相同时按字符串账户 ID 排序。精确率“不适用”表示没有预测为正类的账户。</p>
  <div class="comparison-charts"><section class="panel chart-panel"><h2>精确率与召回率</h2><p class="chart-subtitle">固定展示 ${state.meta.models.filter(m=>m.primary).length} 个主配置的完整监督测试集。曲线来自逐账户预测，按 AP 口径阶梯绘制；并列分数整体处理。</p>${curveSvg()}</section>
  <section class="panel chart-panel"><h2>${modelInfo().name} · ${splitName[split]}判断结果</h2><p class="chart-subtitle">${group==='all'?'全部监督账户':group==='active'?'有交易账户':'无交易账户'} · 固定阈值 ${score(current.threshold)}</p><div class="confusion-grid"><div><span>命中嫌疑账户 TP</span><b>${current.tp}</b></div><div><span>误报其它账户 FP</span><b>${current.fp}</b></div><div class="warn"><span>漏报嫌疑账户 FN</span><b>${current.fn}</b></div><div><span>正确排除其它 TN</span><b>${fmt(current.tn)}</b></div></div><div class="notice">${current.tp+current.fp===current.n?'当前阈值使这个范围内所有账户都被判为阳性，无法有效缩小复核范围。请结合误报数解读。':current.tp+current.fp===0?'当前模型在这个范围内没有产生阳性预测。较高的准确率不能代表找到了嫌疑账户。':`当前范围只有 ${current.positive_count} 个正例。请结合具体命中数和误报数解读指标。`}</div></section></div><p class="page-footnote">基础方法已按 GNN 的固定标签、七项特征和账户划分重训。结构规则只使用其中两项计数；随机森林与 ExtraTrees 是两种不同方法。重复种子记录训练波动，不用于测试集择优。</p>`;
  $('compare-model').onchange=e=>{state.model=e.target.value;$('model-select').value=state.model;renderStats();renderCompare();Promise.all([loadList(),selectAccount(state.selected)]).catch(report);};
  $('compare-split').onchange=e=>{state.compareSplit=e.target.value;renderCompare();};
  $('compare-group').onchange=e=>{state.compareGroup=e.target.value;renderCompare();};
  $('show-repeats').onchange=e=>{state.repeats=e.target.checked;renderCompare();};
}

function renderData() {
  const m=state.meta,s=m.statistics,maxMonth=Math.max(...m.months.map(x=>x.transactions));
  $('data-page').innerHTML=`<div class="section-intro"><div><h2>可追溯的固定实验快照</h2><p>网页读取真实图数据与保存的逐账户预测。数据准备时核对图文件、标签、预处理与实验配置的 SHA-256，原始数据和模型文件保持不变。</p></div><span class="quiet-badge">本地只读</span></div>
  <div class="source-grid"><section class="panel source-panel"><h2>数据范围</h2><dl><dt>账户与交易</dt><dd>${fmt(s.nodes)} 个账户，${fmt(m.transactions)} 笔记录，聚合为 ${fmt(m.pairs)} 个有向账户对。</dd><dt>观察窗口</dt><dd>2025-07-01 至 2025-12-31<br>时间没有经确认的时区信息。</dd><dt>原始角色</dt><dd>嫌疑人 ${fmt(s.roles.suspect)} · 受害人 ${fmt(s.roles.victim)} · 其它 ${fmt(s.roles.other)}<br>“其它”不等于经过调查确认正常。</dd><dt>特殊记录</dt><dd>${m.self_transactions} 笔自转账、${m.negative_transactions} 笔负金额记录保留并标记。没有补造账户、交易或社区。</dd></dl></section>
  <section class="panel source-panel"><h2>六个月度交易窗口</h2><p>月度图用于浏览关系变化。切换月份不会重新计算模型分数，也不是时间外推验证。</p><div class="month-overview">${m.months.map(x=>`<div class="month-bar" title="${x.month}：${fmt(x.transactions)} 笔，${fmt(x.pairs)} 个账户对"><i style="height:${100*x.transactions/maxMonth}%"></i><span>${x.month.slice(5)}月</span></div>`).join('')}</div><div class="source-note"><p>${fmt(s.no_transaction_nodes)} 户在本批数据中没有交易。其中 56 个为嫌疑账户；有交易的嫌疑账户仅 3 个。</p></div></section></div>
  <section class="panel data-table"><div class="panel-heading"><h2>固定账户划分</h2><span class="quiet-badge">seed 20261117</span></div><div class="table-scroll"><table><thead><tr><th>集合</th><th>全角色账户</th><th>参与监督评价</th><th>嫌疑人</th><th>有交易嫌疑人</th><th>用途</th></tr></thead><tbody>${['train','val','test'].map(x=>`<tr><td>${splitName[x]}</td><td>${fmt(s.split_cohort_counts[x])}</td><td>${fmt(s.split_supervised_counts[x])}</td><td>${s.suspects_per_split[x]}</td><td>1</td><td>${{train:'学习模型与预处理参数',val:'选择配置、检查点与阈值',test:'冻结模型后的结果评价'}[x]}</td></tr>`).join('')}</tbody></table></div></section>
  <div class="source-grid"><section class="panel source-panel"><h2>模型实际使用的 7 项输入</h2><div class="feature-chips">${m.features.map(f=>`<span>${featureName[f]}</span>`).join('')}</div><p>6 项计数先做 log1p，再使用监督训练账户拟合的均值与标准差标准化。客户类型、地区、开户时长、原始角色及账户 ID 均不作为本轮输入。</p><div class="source-note"><p>GraphSAGE 分开聚合转入与转出方向。GCN 使用付款至收款方向，以 log1p(交易笔数) 作为边权。MLP、逻辑回归、随机森林与 ExtraTrees 使用相同的七项节点特征。新增结构规则使用自转账数与交易总笔数，阈值只由监督训练账户确定。</p></div></section>
  <section class="panel source-panel"><h2>结果的解释范围</h2><dl><dt>回顾性分类</dt><dd>模型可见同一半年快照的完整特征与拓扑，只有训练账户标签参与学习。标签确认时间未知，当前结果不证明未来预警能力。</dd><dt>关联关系与模型解释</dt><dd>邻居按交易笔数展示，不代表边的重要性。当前无归因结果、交易边异常评分、金额汇总或逐笔流水。</dd><dt>评分与标注</dt><dd>模型分数和原始角色分开呈现。受害人可被查询和评分，但始终排除在二分类监督指标之外。</dd></dl></section></div>
  <div class="source-strip">数据版本 <span class="inline-code">${esc(m.dataset)}</span> · 实验 <span class="inline-code">${esc(m.run)}</span><br>来源：gnn_baseline_handoff_20261117 与 gnn_project_20261119/outputs/${esc(m.run)}${m.baseline?'<br>基础方法重训：matched_baselines_20261126/outputs/'+esc(m.baseline.run):''}<br>当前网页支持固定快照查询与比较；在线重训、新账户推理和模型归因尚未接入。</div>`;
}

function showPage(page) {
  if(!['scenarios','explore','compare','baseline','intake','data'].includes(page)) page='scenarios';
  if(page!=='scenarios' && typeof CaseScenes!=='undefined' && CaseScenes.pause) CaseScenes.pause();
  if(state.view!==page) window.scrollTo({top:0,behavior:'instant'});
  state.view=page;
  for(const name of ['scenarios','explore','compare','baseline','intake','data']) $(name+'-page').hidden=name!==page;
  document.querySelectorAll('[data-page]').forEach(el=>{el.classList.toggle('active',el.dataset.page===page);el.setAttribute('aria-current',el.dataset.page===page?'page':'false');});
  $('page-title').textContent={scenarios:'资金流转情境展示',explore:'账户风险分析',compare:'模型实验对照',baseline:'基础模型重训记录',intake:'数据导入与实验',data:'数据与实验说明'}[page];
  $('page-subtitle').textContent={scenarios:'沿逐笔模拟交易，观察汇入、中转、归集与分散的过程。',explore:'从账户评分出发，查看资金流向与模型表现。',compare:'让指标回到相同的标签、特征与评价范围。',baseline:'从旧基线到同口径实验，每个结果都有据可查。',intake:'导入数据、登记来源并准备模型运行。',data:'理解数据从哪里来，以及当前结果能够说明什么。'}[page];
  $('data-kind-badge').textContent=page==='scenarios'?'全部为模拟数据':page==='intake'?'本机数据工作区':'真实实验快照';
  $('data-period').textContent=page==='scenarios'?'12 场景 · 未用于训练':page==='intake'?'原始数据与模拟数据分别登记':'2025.07 — 2025.12';
  $('run-label').textContent=page==='scenarios'?'case_based_20261123 · 模拟资金流转 · 未用于训练':state.meta.run+(state.meta.baseline?' + '+state.meta.baseline.run:'')+' · 回顾性账户分类';
  $('export').hidden=page!=='explore';
  if(page==='compare') renderCompare();
  if(page==='baseline') BaselineExhibit.render();
  if(page==='intake') IntakeExhibit.render();
  if(page==='scenarios') CaseScenes.render();
  history.replaceState(null,'','#'+page);
}

async function init() {
  try {
    state.meta=await api('/api/meta');state.model=state.meta.selection.selected_gnn;
    const sorted=[...state.meta.models].sort((a,b)=>(b.selected-a.selected)||(b.primary-a.primary)||a.name.localeCompare(b.name)||((a.seed||0)-(b.seed||0)));
    $('model-select').innerHTML=sorted.map(m=>`<option value="${esc(m.id)}" ${m.id===state.model?'selected':''}>${m.name}${m.seed?' · seed '+m.seed:''}${m.selected?'（验证选定）':''}</option>`).join('');
    $('month-select').insertAdjacentHTML('beforeend',state.meta.months.map(m=>`<option value="${m.month}">${m.month.replace('-',' 年 ')} 月</option>`).join(''));
    $('run-label').textContent=state.meta.run+(state.meta.baseline?' + '+state.meta.baseline.run:'')+' · 回顾性账户分类';
    renderStats();renderData();$('loading').hidden=true;showPage(location.hash.slice(1)||'scenarios');
    await Promise.all([loadList(),selectAccount(state.meta.demos.network || state.meta.demos.active)]);
  } catch(error) { $('loading').hidden=true;$('fatal').hidden=false;$('fatal').textContent='无法读取实验数据：'+error.message+'。请使用启动脚本打开网页。'; }
}

document.querySelectorAll('[data-page]').forEach(el=>el.addEventListener('click',()=>showPage(el.dataset.page)));
window.addEventListener('hashchange',()=>showPage(location.hash.slice(1)||'scenarios'));
document.querySelector('.brand').addEventListener('click',event=>{event.preventDefault();showPage('explore');});
$('account-list').addEventListener('click',event=>{const el=event.target.closest('[data-account]');if(el)selectAccount(el.dataset.account);});
$('edge-table').addEventListener('click',event=>{const el=event.target.closest('[data-jump]');if(el)selectAccount(el.dataset.jump);});
$('model-select').onchange=async event=>{state.model=event.target.value;state.page=1;renderStats();await Promise.all([loadList(),selectAccount(state.selected)]);};
for(const id of ['split-filter','activity-filter','flag-filter','include-victims']) $(id).onchange=()=>{state.page=1;loadList();};
$('search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{state.page=1;loadList();},200);};
$('search').onkeydown=event=>{if(event.key==='Enter' && /^\d+$/.test($('search').value.trim()))selectAccount($('search').value.trim());};
$('prev-page').onclick=()=>{state.page--;loadList();};$('next-page').onclick=()=>{state.page++;loadList();};
$('month-select').onchange=event=>{state.month=event.target.value;selectAccount(state.selected);};
document.querySelectorAll('[data-hops]').forEach(el=>el.onclick=()=>{state.hops=Number(el.dataset.hops);document.querySelectorAll('[data-hops]').forEach(b=>b.classList.toggle('active',b===el));selectAccount(state.selected);});
document.querySelectorAll('[data-demo]').forEach(el=>el.onclick=()=>{const id=state.meta.demos[el.dataset.demo];if(!id)return;showPage('explore');selectAccount(id);if(el.dataset.demo==='suspect')toast('测试样例：原始标注为嫌疑人，请对照模型实际分数。');});
$('reset-graph').onclick=()=>graphDraw?.reset();$('zoom-in').onclick=()=>graphDraw?.zoom(1.2);$('zoom-out').onclick=()=>graphDraw?.zoom(1/1.2);
$('export').onclick=async()=>{try{const params=listParams();delete params.page;const response=await fetch('/api/export?'+new URLSearchParams(params));if(!response.ok)throw new Error('名单导出失败，请重试');const url=URL.createObjectURL(await response.blob());const a=document.createElement('a');a.href=url;a.download=state.model+'_accounts.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);toast('已导出当前筛选范围的完整账户名单。');}catch(error){report(error);}};
init();

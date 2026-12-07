'use strict';
const CaseScenes = (() => {
  const local={data:null,scene:null,transactions:[],step:0,overview:true,playing:false,timer:null,speed:1,selected:null,built:false,loading:null};
  const el=id=>document.getElementById(id);
  const html=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const count=value=>new Intl.NumberFormat('zh-CN',{maximumFractionDigits:4}).format(Number(value)||0);
  const roleColors={origin:['#edf4fb','#608eb1'],center:['#dceeea','#37867c'],relay:['#faf1e2','#b49054'],destination:['#eff0f8','#8389b1']};
  function byId(id){return local.scene.nodes.find(node=>String(node.id)===String(id));}
  function short(id){const node=byId(id);return node?.short_id||node?.name||String(id);}
  function current(){return local.overview?null:local.transactions[local.step-1]||null;}
  function pause(){clearTimeout(local.timer);local.timer=null;local.playing=false;if(local.built)renderControls();}
  function choose(id){
    pause();local.scene=local.data.scenarios.find(scene=>scene.id===id)||local.data.scenarios[0];
    local.transactions=[...(local.scene.transactions||[])].sort((a,b)=>Number(a.relative_minute)-Number(b.relative_minute)||String(a.timestamp||'').localeCompare(String(b.timestamp||'')));
    local.step=local.transactions.length;local.overview=true;local.selected=local.scene.center_id||local.scene.nodes[0]?.id;
    el('scene-select').value=local.scene.id;renderScene();
  }
  function build(){
    const s=local.data.summary||{},source=local.data.source||{};
    el('scenarios-page').innerHTML=`
      <div class="scene-intro"><div><p class="scene-kicker">CASE-INSPIRED SIMULATION</p><h2>看清一笔资金如何流转</h2><p>选择一个情境，沿交易时间逐笔观察汇入、归集与转出。账户、流水、金额和时间均为模拟生成。</p></div><span class="scene-simulation-badge">模拟情境 · 无监督标签</span></div>
      <div class="scene-summary"><div><span>资金流转情境</span><strong>${count(s.scenarios??local.data.scenarios.length)}<small>个</small></strong></div><div><span>模拟账户</span><strong>${count(s.accounts)}<small>户</small></strong></div><div><span>模拟交易</span><strong>${count(s.transactions)}<small>笔</small></strong></div><div><span>未知标签</span><strong>${count(s.unknown)}<small>户</small></strong></div></div>
      <div class="scene-boundary"><span aria-hidden="true">i</span><p>一个公开案例仅提供结构启发，这 ${count(s.scenarios??local.data.scenarios.length)} 个情境不等于同等数量的真实案件。图中的角色只说明资金流位置，不代表嫌疑人、受害人或监督标签。</p></div>
      <section class="panel scene-workspace"><div class="scene-toolbar"><label for="scene-select">选择情境<select id="scene-select">${local.data.scenarios.map(scene=>`<option value="${html(scene.id)}">${html(scene.name||scene.pattern||scene.id)}</option>`).join('')}</select></label><div class="scene-toolbar-note" id="scene-facts"></div></div>
        <div class="scene-workspace-grid"><div class="scene-stage"><div class="scene-stage-heading"><div><h2 id="scene-pattern"></h2><p id="scene-graph-description"></p></div><span id="scene-frame-label" class="scene-frame-label"></span></div>
          <div class="scene-graph-wrap"><svg id="scene-graph" viewBox="0 0 920 430" role="group" aria-label="模拟资金流转有向网络"></svg></div>
          <div class="scene-legend"><span><i class="scene-legend-line"></i>已显示交易</span><span><i class="scene-legend-line current"></i>当前一笔</span><span><i class="scene-legend-line future"></i>尚未播放的关系</span><span>箭头：付款 → 收款</span></div>
          <div class="scene-playback"><div class="scene-playback-top"><div class="scene-play-buttons"><button id="scene-back" class="button secondary" type="button" aria-label="上一笔交易">上一笔</button><button id="scene-play" class="button scene-primary" type="button">从头播放</button><button id="scene-next" class="button secondary" type="button" aria-label="下一笔交易">下一笔</button></div><div class="scene-play-options"><button id="scene-start" type="button">回到起点</button><button id="scene-overview" type="button">完整情境</button><label>速度<select id="scene-speed" aria-label="播放速度"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option></select></label></div></div>
          <label class="scene-timeline-label" for="scene-timeline"><span>交易进度</span><strong id="scene-step-label"></strong></label><input id="scene-timeline" type="range" min="0" step="1" value="0" aria-label="按交易笔数调整播放进度"><div class="scene-time-scale"><span>情境起点</span><span id="scene-duration"></span></div><p class="scene-playback-help">按交易顺序逐笔播放；播放间隔不等于情境中的实际时间间隔。连线金额为已显示交易的累计值。</p></div>
        </div><aside class="scene-inspector"><section class="scene-current-transfer"><p class="scene-small-title">当前画面</p><div id="scene-event-detail" role="status" aria-live="polite"></div></section><section class="scene-node-detail"><p class="scene-small-title">点击图中账户，查看资金流角色</p><div id="scene-node-detail"></div></section></aside></div>
      </section>
      <section class="panel scene-transactions"><div class="scene-table-heading"><div><h2>逐笔交易记录</h2><p>点击任一笔，回到该笔交易发生后的画面。金额仅为模拟单位。</p></div><span id="scene-table-count" class="quiet-badge"></span></div><div class="table-scroll"><table><thead><tr><th>步骤</th><th>相对时间</th><th>付款账户</th><th>收款账户</th><th>金额（模拟单位）</th><th>模拟时间</th><th>当前状态</th></tr></thead><tbody id="scene-transactions"></tbody></table></div></section>
      <section class="panel scene-source"><div><h2>数据来源与展示边界</h2><p>${html(source.name||'公开案例结构启发的模拟数据')}</p></div><div><p>${html(source.description||'本页展示项目生成的模拟账户和交易，不是原始案件流水。')}</p>${/^https?:\/\//i.test(source.url||'')?`<a href="${html(source.url)}" target="_blank" rel="noopener noreferrer">查看公开案例来源 ↗</a>`:''}<p class="scene-scope-note">本次仅展示资金流转情境，不进行监督训练、效果评价或增强结论。相关任务等待后续提供有标签数据后再开展。</p></div></section>`;
    local.built=true;
    el('scene-select').onchange=event=>choose(event.target.value);
    el('scene-play').onclick=togglePlayback;
    el('scene-back').onclick=()=>setStep(local.step-1);
    el('scene-next').onclick=()=>setStep(local.step+1);
    el('scene-start').onclick=()=>setStep(0);
    el('scene-overview').onclick=()=>{pause();local.step=local.transactions.length;local.overview=true;renderScene();};
    el('scene-timeline').oninput=event=>setStep(Number(event.target.value));
    el('scene-speed').onchange=event=>{local.speed=Number(event.target.value);if(local.playing){clearTimeout(local.timer);scheduleTick();}};
    el('scene-graph').onclick=event=>{const node=event.target.closest('[data-scene-node]');if(node){local.selected=node.dataset.sceneNode;renderGraph();renderNodeDetail();}};
    el('scene-graph').onkeydown=event=>{if(event.key==='Enter'||event.key===' '){const node=event.target.closest('[data-scene-node]');if(node){event.preventDefault();local.selected=node.dataset.sceneNode;renderGraph();renderNodeDetail();}}};
    el('scene-transactions').onclick=event=>{const step=event.target.closest('[data-scene-step]');if(step)setStep(Number(step.dataset.sceneStep));};
    document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();});
    new MutationObserver(()=>{if(el('scenarios-page').hidden)pause();}).observe(el('scenarios-page'),{attributes:true,attributeFilter:['hidden']});
    choose(local.data.scenarios[0].id);
  }
  function setStep(step){pause();local.step=Math.max(0,Math.min(local.transactions.length,step));local.overview=false;renderScene();}
  function togglePlayback(){
    if(local.playing){pause();return;}
    if(local.step>=local.transactions.length||local.overview){local.step=0;local.overview=false;}
    local.playing=true;tick();
  }
  function scheduleTick(){local.timer=setTimeout(tick,1700/local.speed);}
  function tick(){
    if(el('scenarios-page').hidden||document.hidden){pause();return;}
    if(local.step>=local.transactions.length){pause();return;}
    local.step++;local.overview=false;
    if(local.step===local.transactions.length)local.playing=false;
    renderScene();if(local.playing)scheduleTick();
  }
  function renderControls(){
    el('scene-play').textContent=local.playing?'暂停':local.step===local.transactions.length||local.overview?'从头播放':'播放';
    el('scene-play').setAttribute('aria-pressed',String(local.playing));
    el('scene-back').disabled=local.step===0;el('scene-next').disabled=local.step===local.transactions.length;
    el('scene-timeline').max=local.transactions.length;el('scene-timeline').value=local.step;
    el('scene-step-label').textContent=`${local.step} / ${local.transactions.length} 笔`;
    el('scene-frame-label').textContent=local.overview?'完整情境':local.step===0?'交易尚未开始':`第 ${local.step} 笔 · +${current()?.relative_minute??'—'} 分钟`;
  }
  function renderScene(){
    const scene=local.scene;
    el('scene-pattern').textContent=scene.pattern||scene.name;
    el('scene-facts').textContent=`${scene.nodes.length} 个账户 · ${local.transactions.length} 笔交易 · ${scene.relays??scene.nodes.filter(n=>String(n.role).includes('中间')).length} 个中间账户`;
    el('scene-graph-description').textContent='节点颜色区分资金流位置；连线不代表涉诈认定。';
    el('scene-duration').textContent=`情境跨度 ${scene.duration_minutes??local.transactions.at(-1)?.relative_minute??0} 分钟`;
    renderControls();renderGraph();renderEvent();renderNodeDetail();renderTransactions();
  }
  function nodeKind(node){
    if(node.id===local.scene.center_id||String(node.role).includes('归集'))return 'center';
    if(String(node.role).includes('中间'))return 'relay';
    if(String(node.role).includes('汇入'))return 'origin';
    return 'destination';
  }
  function layout(){
    const groups=[[],[],[],[],[]];
    for(const node of local.scene.nodes){const kind=nodeKind(node);let column=kind==='origin'?0:kind==='center'?2:kind==='destination'?4:String(node.role).includes('上游')?1:String(node.role).includes('下游')?3:local.transactions.some(tx=>tx.source===node.id&&tx.target===local.scene.center_id)?1:3;groups[column].push(node);}
    const hasRelays=groups[1].length||groups[3].length,xs=hasRelays?[100,280,460,640,820]:[130,280,460,640,790],positions=new Map();
    groups.forEach((group,column)=>group.forEach((node,index)=>{const gap=Math.min(95,285/Math.max(1,group.length-1));positions.set(node.id,{x:xs[column],y:218+(index-(group.length-1)/2)*gap,kind:nodeKind(node)});}));
    for(const node of groups[1]){const incoming=local.transactions.find(tx=>tx.target===node.id&&positions.get(tx.source)?.kind==='origin');if(incoming)positions.get(node.id).y=positions.get(incoming.source).y;}
    for(const node of groups[3]){const outgoing=local.transactions.find(tx=>tx.source===node.id&&positions.get(tx.target)?.kind==='destination');if(outgoing)positions.get(node.id).y=positions.get(outgoing.target).y;}
    return {positions,groups,xs};
  }
  function curve(from,to){
    const dx=to.x-from.x,dy=to.y-from.y,distance=Math.hypot(dx,dy)||1;
    const directIn=from.kind==='origin'&&to.kind==='center',directOut=from.kind==='center'&&to.kind==='destination';
    const start=directIn||directOut?{x:from.x+31,y:from.y}:{x:from.x+dx/distance*31,y:from.y+dy/distance*31};
    const end=directIn||directOut?{x:to.x-39,y:to.y}:{x:to.x-dx/distance*39,y:to.y-dy/distance*39};
    const mid=(start.x+end.x)/2;
    // Direct edges cross an intermediate column: keep their bend near M so they do not imply a stop at U or D.
    const firstX=directIn?end.x-30:directOut?start.x+12:mid,secondX=directIn?end.x-12:directOut?start.x+30:mid;
    const t=directIn?0.1:directOut?0.9:0.5,u=1-t;
    const labelX=u*u*u*start.x+3*u*u*t*firstX+3*u*t*t*secondX+t*t*t*end.x;
    const labelY=u*u*u*start.y+3*u*u*t*start.y+3*u*t*t*end.y+t*t*t*end.y-10;
    return {path:`M${start.x.toFixed(1)},${start.y.toFixed(1)} C${firstX.toFixed(1)},${start.y.toFixed(1)} ${secondX.toFixed(1)},${end.y.toFixed(1)} ${end.x.toFixed(1)},${end.y.toFixed(1)}`,labelX,labelY};
  }
  function renderGraph(){
    const {positions,groups,xs}=layout(),pairs=new Map(),event=current();
    local.transactions.forEach((tx,index)=>{const key=tx.source+'\u0000'+tx.target;if(!pairs.has(key))pairs.set(key,{source:tx.source,target:tx.target,total:0,count:0,shown:0,shownCount:0,active:false});const pair=pairs.get(key);pair.total+=Number(tx.amount)||0;pair.count++;if(index<local.step){pair.shown+=Number(tx.amount)||0;pair.shownCount++;}if(event?.id===tx.id)pair.active=true;});
    const edges=[...pairs.values()].map(pair=>{const from=positions.get(pair.source),to=positions.get(pair.target);if(!from||!to)return '';const c=curve(from,to),state=pair.active?'current':pair.shownCount?'shown':'future',width=pair.active?3.2:pair.shownCount?2.4:1.5;return `<g class="scene-edge ${state}"><title>${html(short(pair.source))} → ${html(short(pair.target))}；已显示 ${count(pair.shown)} 模拟单位，${pair.shownCount} 笔；全情境 ${pair.count} 笔</title><path d="${c.path}" stroke-width="${width}" marker-end="url(#scene-arrow-${state})"/><text x="${c.labelX}" y="${c.labelY}" text-anchor="middle">${pair.shownCount?`${count(pair.shown)}${pair.shownCount>1?' · '+pair.shownCount+'笔':''}`:'待播放'}</text>${pair.active&&local.playing?`<circle class="scene-moving-token" r="5"><animateMotion dur="${1.35/local.speed}s" repeatCount="1" path="${c.path}"/></circle>`:''}</g>`;}).join('');
    const nodes=local.scene.nodes.map(node=>{const p=positions.get(node.id),colors=roleColors[p.kind],selected=String(node.id)===String(local.selected),inCurrent=event&&(event.source===node.id||event.target===node.id);return `<g class="scene-graph-node ${selected?'selected':''} ${inCurrent?'in-current':''}" data-scene-node="${html(node.id)}" transform="translate(${p.x},${p.y})" role="button" tabindex="0" aria-label="查看 ${html(node.name||node.id)}，资金流角色：${html(node.role)}" aria-pressed="${selected}"><title>${html(node.id)} · ${html(node.role)}（资金流角色）</title><circle class="scene-node-halo" r="38"/><circle class="scene-node-circle" r="29" fill="${colors[0]}" stroke="${colors[1]}"/><text class="scene-node-id" text-anchor="middle" y="5">${html(node.short_id||node.name||node.id)}</text><text class="scene-node-role" text-anchor="middle" y="52">${html(node.role||'未注明角色')}</text></g>`;}).join('');
    const columns=['汇入方','上游中间账户','归集账户','下游中间账户','收款方'];
    const guides=groups.map((group,index)=>group.length?`<g class="scene-column-guide"><text x="${xs[index]}" y="30" text-anchor="middle">${columns[index]}</text><line x1="${xs[index]}" x2="${xs[index]}" y1="48" y2="400"/></g>`:'').join('');
    el('scene-graph').innerHTML=`<defs><marker id="scene-arrow-shown" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#6b9c9b"/></marker><marker id="scene-arrow-current" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#c78b45"/></marker><marker id="scene-arrow-future" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#cbd6dc"/></marker></defs>${guides}${edges}${nodes}`;
  }
  function renderEvent(){
    const tx=current();
    if(local.overview){el('scene-event-detail').innerHTML=`<h3>完整情境总览</h3><p>已显示全部 ${local.transactions.length} 笔模拟交易。</p><p class="scene-event-hint">点击“从头播放”，逐笔查看资金如何经过不同账户。</p>`;return;}
    if(!tx){el('scene-event-detail').innerHTML='<h3>情境起点</h3><p>尚未显示任何交易。浅灰虚线提示后续会出现的关系。</p>';return;}
    el('scene-event-detail').innerHTML=`<div class="scene-transfer-route"><span>${html(short(tx.source))}</span><b aria-label="流向">→</b><span>${html(short(tx.target))}</span></div><div class="scene-transfer-amount">${count(tx.amount)}<span>模拟单位</span></div><p>第 ${local.step} 笔 · 相对起点 +${html(tx.relative_minute)} 分钟</p><p class="scene-event-hint">${html(String(tx.timestamp||'').replace('T',' '))}</p><p class="scene-event-id">${html(tx.id)}</p>`;
  }
  function renderNodeDetail(){
    const node=byId(local.selected);if(!node){el('scene-node-detail').innerHTML='<p>选择账户查看详情。</p>';return;}
    const shown=local.transactions.slice(0,local.step),incoming=shown.filter(tx=>tx.target===node.id),outgoing=shown.filter(tx=>tx.source===node.id),sum=list=>list.reduce((total,tx)=>total+(Number(tx.amount)||0),0);
    el('scene-node-detail').innerHTML=`<div class="scene-node-identity"><strong>${html(node.name||node.short_id||node.id)}</strong><span>${html(node.role||'未注明角色')}</span></div><p class="scene-account-id">${html(node.id)}</p><dl class="scene-node-totals"><div><dt>已显示流入</dt><dd>${count(sum(incoming))}<small>${incoming.length} 笔</small></dd></div><div><dt>已显示流出</dt><dd>${count(sum(outgoing))}<small>${outgoing.length} 笔</small></dd></div></dl><p class="scene-node-note">金额单位为模拟单位。角色说明在此情境中的资金位置；未知标签保持未知。</p>`;
  }
  function renderTransactions(){
    el('scene-table-count').textContent=`${local.transactions.length} 笔 · ${local.overview?'完整情境':'已显示 '+local.step+' 笔'}`;
    el('scene-transactions').innerHTML=local.transactions.map((tx,index)=>{const active=!local.overview&&index===local.step-1,shown=index<local.step;return `<tr class="${active?'current':shown?'shown':'future'}"><td><button type="button" data-scene-step="${index+1}" aria-label="查看第 ${index+1} 笔交易">${String(index+1).padStart(2,'0')}</button></td><td>+${html(tx.relative_minute)} 分钟</td><td title="${html(tx.source)}">${html(short(tx.source))}</td><td title="${html(tx.target)}">${html(short(tx.target))}</td><td>${count(tx.amount)}</td><td>${html(String(tx.timestamp||'未提供').replace('T',' '))}</td><td><span class="scene-table-status">${active?'当前一笔':shown?'已显示':'待播放'}</span></td></tr>`;}).join('');
  }
  async function render(){
    if(local.built)return;if(local.loading)return local.loading;
    el('scenarios-page').innerHTML='<div class="loading">正在读取模拟资金流转情境…</div>';
    local.loading=(async()=>{try{
      const response=await fetch('/api/case-scenarios',{cache:'no-store'}),data=await response.json();
      if(!response.ok)throw new Error(data.error||'无法读取情境数据。');
      if(!Array.isArray(data.scenarios)||!data.scenarios.length)throw new Error('尚未提供可展示的资金流转情境。');
      local.data=data;build();
    }catch(error){el('scenarios-page').innerHTML=`<div class="error-box" role="alert">${html(error.message)}</div><button class="button secondary" id="scene-retry">重新读取</button>`;el('scene-retry').onclick=render;}finally{local.loading=null;}})();
    return local.loading;
  }
  return {render,pause};
})();

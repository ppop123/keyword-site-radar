// 侧栏与网页分别保留本次打开时的月量表，不持久化用户文件，也不在不同来源间补值。
globalThis.WordFocusUI = function () {
  const {media,levels,intents,bands,create,defaults} = WordFocus;
  const topics = WordFocus.screening();
  let seed = create(WordVolumes,topics), volumeRevision, supplemented=false;
  let index = seed, request = 0, notice = '';
  let root, state, update, getRows;
  function supplement(data) {
    if (!Array.isArray(data.volumes) || !data.volumeRevision || data.volumeRevision===volumeRevision) return false;
    const active = index===seed;
    seed = create(WordVolumes,topics,data.volumes);
    volumeRevision=data.volumeRevision;
    supplemented=data.volumes.length>0;
    if (active) index=seed;
    return active;
  }
  function mount(container, filters, change, rows) {
    root = container;
    state = filters;
    update = change;
    getRows = rows;
    const select = (key,label,options) => `<select aria-label="${label}" data-focus="${key}">${Object.entries(options)
      .map(([v,t])=>`<option value="${v}">${t}</option>`).join('')}</select>`;
    root.innerHTML = `<div class="wf-tabs" role="group" aria-label="创作方向">${Object.entries(media).map(([v,t])=>
        `<button type="button" data-medium="${v}">${t} <span></span></button>`).join('')}</div>
      <div class="wf-fields">${select('level','创作相关性',levels)}${select('intent','创作用途',intents)}
        ${select('band','月搜索量范围',bands)}</div>
      <div class="wf-custom" hidden>
        <input type="text" inputmode="numeric" data-focus="minVolume" aria-label="最低月搜索量（含）" placeholder="最低月量">
        至 <input type="text" inputmode="numeric" data-focus="maxVolume" aria-label="最高月搜索量（含）" placeholder="最高月量">
      </div>
      <div class="wf-tools">
        <button type="button" data-ranking="relevance"></button>
        <button type="button" data-ranking="volume"></button>
        <button type="button" data-focus-clear>清除创作和月量</button>
      </div>
      <details class="wf-source"><summary></summary>
        <div class="wf-help"><div data-source></div>
          <div>1K 是一千，1M 是一百万。未知不等于 0。自定义范围含边界，可只填一侧。相关性按词面和说明判断，图生视频归入生视频。</div>
          <div>导入 UTF-8 CSV / TSV，表头用「关键词」「月搜索量」。请使用同一市场和时段。仅本次在此页面替换，重新打开页面恢复预置。</div>
          <button type="button" data-import-volume>导入月量表</button>
          <input hidden type="file" accept=".csv,.tsv,.txt" aria-label="选择月搜索量文件">
          <button type="button" data-restore-volume>恢复预置</button>
          <div role="status" data-import-status></div>
        </div>
      </details>`;
    root.querySelector('.wf-source').open = !!notice && index!==seed;
    for (const button of root.querySelectorAll('[data-medium]')) {
      button.onclick=()=>{
        const medium = state.medium===button.dataset.medium ? 'all' : button.dataset.medium;
        const choose = state.medium==='all' && medium!=='all' && ['heat','gpts'].includes(state.sort);
        update(choose ? {medium,sort:'relevance',ascending:false} : {medium});
      };
    }
    for (const el of root.querySelectorAll('[data-focus]')) {
      const key = el.dataset.focus;
      el.value = state[key];
      el.oninput = () => update(key==='band' ? {band:el.value,minVolume:'',maxVolume:''} : {[key]:el.value});
    }
    for (const el of root.querySelectorAll('[data-ranking]')) {
      const sort = el.dataset.ranking;
      el.onclick=()=>update({sort,ascending:state.sort===sort && !state.ascending});
    }
    root.querySelector('[data-focus-clear]').onclick=()=>update({...defaults,
      ...(['relevance','volume'].includes(state.sort)?{sort:'heat',ascending:false}:{})});
    const input=root.querySelector('input[type=file]');
    root.querySelector('[data-import-volume]').onclick=()=>input.click();
    input.onchange=async()=>{
      const file=input.files[0];
      if (!file) return;
      input.value='';
      const ticket=++request;
      try {
        if (file.size>5*1024*1024) throw Error('文件不能超过 5 MB。');
        const text = new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
        if (ticket!==request) return;
        const {rows,skipped}=WordVolumeImport.parse(text,getRows().map(w=>w.kw));
        if (!rows.length) throw Error('没有匹配到词库原词，或月量为空。');
        index=create({rows,source:'本次导入 · '+file.name},topics);
        notice=`已匹配 ${rows.length} 个词，跳过 ${skipped} 行。未匹配的词显示未知。`;
      } catch(e) {
        if (ticket!==request) return;
        notice=(e instanceof TypeError?'请将表格另存为 UTF-8 文件。':e.message)+' 原数据保留。';
      }
      update({});
    };
    root.querySelector('[data-restore-volume]').onclick=()=>{
      ++request;
      index=seed;
      notice='已恢复预置月量。';
      update({});
    };
  }
  function paint({counts,bands:totals}) {
    for (const el of root.querySelectorAll('[data-medium]')) {
      el.setAttribute('aria-pressed',el.dataset.medium===state.medium);
      el.querySelector('span').textContent=counts[el.dataset.medium];
    }
    for (const el of root.querySelectorAll('[data-focus]')) {
      const v=state[el.dataset.focus];
      if (el.value!==v) el.value=v;
    }
    for (const opt of root.querySelector('[data-focus=band]').options) {
      const key=opt.value;
      const title=bands[key]+(['all','custom'].includes(key)?'':' ('+(totals[key]||0)+')');
      if (opt.text!==title) opt.text=title;
    }
    root.querySelector('.wf-custom').hidden=state.band!=='custom';
    for (const el of root.querySelectorAll('[data-ranking]')) {
      const key=el.dataset.ranking, active=state.sort===key;
      el.textContent=(key==='volume'?'月搜索量':'相关性')+(active ? state.ascending?' ↑':' ↓':' ↕');
      el.setAttribute('aria-pressed',active);
    }
    root.querySelector('summary').textContent=(index===seed ?
      WordVolumes.market+(supplemented?' · 含新词补查':' · 截至 '+WordVolumes.period.slice(-7)+' 月均') : '本次导入')+
      ' · 已知 '+totals.known+'/'+totals.all+' · 来源与导入';
    root.querySelector('[data-source]').textContent=index.source+(index===seed ?
      ' 通过 DataForSEO 查询的月均搜索量，近似词可能共用数值，请勿相加。'+
      (supplemented?'新词补查的统计期见各词月量旁的日期。':'') : ' 按导入表的月搜索量筛选。')+
      '分母为筛月量前的词数。';
    root.querySelector('[data-restore-volume]').hidden=index===seed;
    root.querySelector('[data-import-status]').textContent=notice;
  }
  return {mount,paint,screen:topics.screen,supplement,get volumeRevision(){return volumeRevision;},get index(){return index;}};
};

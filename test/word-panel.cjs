// 只在独立的临时配置中加载解压扩展。真实域名与本机服务一律拦截。
const assert = require('node:assert/strict');
const path = require('node:path');
const {createHash}=require('node:crypto');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ext=path.resolve(__dirname,'../extension');
const seed=require('../extension/seed/webcafe.json');
const extra=require('../extension/seed/word-signals.json');
const sample=extra.find(([kw,slug,s])=>s.appearDate && s.burstDate && s.week<0 && s.spark);
const capture=process.env.RADAR_EVIDENCE;
(async()=>{
  const context=await chromium.launchPersistentContext('',{channel:'chromium',executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH,
    headless:true,viewport:{width:380,height:890},args:['--disable-extensions-except='+ext,'--load-extension='+ext,
      '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    context.setDefaultTimeout(7000);
    const errors=[];
    await context.route('**/*',r=>r.request().url().startsWith('chrome-extension:') ? r.continue() : r.abort());
    const sw=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page=await context.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    const open=async()=>{
      await page.goto(new URL('panel.html',sw.url()).href);
      await page.locator('#wlist .word').first().waitFor({state:'attached'});
    };
    await open();
    await page.click('[data-return]');
    await page.locator('#wlist .word').first().waitFor();
    const field=k=>page.locator('[data-signal="'+k+'"]');
    const select=(k,v)=>field(k).selectOption(v);
    const search=page.locator('[data-act=w-search]');
    const total=()=>page.locator('#wcount').innerText();
    const photo=async name=>{ if(capture)await page.screenshot({path:path.join(capture,name+'.png')}); };
    assert.equal(await total(),seed.items.length+' 个');
    await photo('panel-default');
    const focus = k=>page.locator('[data-focus="'+k+'"]');
    await page.click('[data-medium=image]');
    await focus('band').selectOption('known');
    const images = await total();
    assert.ok(parseInt(images)>0);
    for (const key of ['held','growing','new','reversed']) {
      const shortcut=page.locator('[data-preset="'+key+'"]');
      await shortcut.click();
      assert.ok(await field('fresh').isChecked());
      const pressed=await shortcut.getAttribute('aria-pressed');
      await shortcut.click();
      assert.equal(await field('shape').inputValue(),'all',key);
      assert.equal(await field('range').inputValue(),'all');
      assert.equal(await field('change').inputValue(),'all');
      assert.equal(await field('fresh').isChecked(),false);
      assert.equal(pressed,'true');
      assert.equal(await shortcut.getAttribute('aria-pressed'),'false');
      assert.equal(await focus('band').inputValue(),'known');
      assert.equal(await page.locator('[data-medium=image]').getAttribute('aria-pressed'),'true');
      assert.equal(await total(),images);
    }
    await page.click('[data-preset=held]');
    await page.click('[data-medium=image]');
    assert.equal(await page.locator('[data-medium][aria-pressed=true]').getAttribute('data-medium'),'all');
    assert.equal(await focus('band').inputValue(),'known');
    assert.equal(await page.locator('[data-preset=held]').getAttribute('aria-pressed'),'true');
    await page.click('[data-preset=new]');
    assert.equal(await page.locator('[data-preset][aria-pressed=true]').getAttribute('data-preset'),'new');
    await page.click('[data-act=w-advanced]');
    await field('minHeat').fill('1');
    assert.equal(await page.locator('[data-preset][aria-pressed=true]').count(),0);
    await page.click('[data-act=w-clear-signals]');
    await page.click('[data-focus-clear]');
    await page.click('[data-medium=video]');
    assert.ok(parseInt(await total())>0 && parseInt(await total())<seed.items.length);
    await focus('intent').selectOption('create');
    await focus('level').selectOption('direct');
    assert.equal(await page.locator('[data-act=w-quick][data-f=all] span').innerText(),String(parseInt(await total())));
    assert.equal(await page.locator('[data-act=w-dir][data-f=all] span').innerText(),String(parseInt(await total())));
    await search.fill('image to video');
    assert.ok((await page.locator('#wlist a.kw').allTextContents()).includes('image to video'));
    await page.click('[data-medium=video]');
    assert.equal(await page.locator('[data-medium=all]').getAttribute('aria-pressed'),'true');
    assert.equal(await focus('intent').inputValue(),'create');
    assert.equal(await focus('level').inputValue(),'direct');
    assert.equal(await search.inputValue(),'image to video');
    await page.click('[data-medium=image]');
    assert.equal(await total(),'0 个');
    await page.click('[data-medium=video]');
    await focus('band').selectOption('custom');
    await focus('minVolume').fill('1000');
    await focus('maxVolume').fill('2');
    assert.match(await page.locator('#ws-error').innerText(),/最低月搜索量/);
    await focus('minVolume').fill('');
    assert.equal(await page.locator('#ws-error').innerText(),'');
    await focus('band').selectOption('unknown');
    assert.equal(await focus('minVolume').isVisible(),false);
    await page.click('[data-preset=growing]');
    assert.equal(await focus('band').inputValue(),'unknown');
    await page.click('[data-act=w-clear-signals]');
    await search.fill('');
    await page.click('[data-focus-clear]');
    assert.equal(await total(),seed.items.length+' 个');
    const duplicates=await page.evaluate(()=>{
      const before=W.items;
      const row=before.find(w=>w.kw==='image to video');
      try {
        W.items=[{...row,dir:'工具'},{...row,dir:'其它',kw:' Image To Video '}];
        W.medium='either';
        const merged=wordResults();
        W.dir='其它';
        const narrowed=wordResults();
        return [merged.shown.map(w=>w.kw), merged.quick.all, merged.counts.dir, narrowed.shown.map(w=>w.kw)];
      } finally {W.items=before;W.medium=W.dir='all';}
    });
    assert.deepEqual(duplicates,[['image to video'],1,{all:1,'工具':1,'其它':1},[' Image To Video ']]);
    const transmitted=[];
    page.on('request',r=>transmitted.push(r.url(),r.postData()));
    await page.click('.wf-source summary');
    await page.setInputFiles('#word-focus input[type=file]',{name:'private-months.csv',mimeType:'text/csv',
      buffer:Buffer.from('关键词,月搜索量\nai image generator,0\nimage to video,8181723')});
    await page.locator('[data-import-status]').filter({hasText:'已匹配 2'}).waitFor();
    await page.click('[data-ranking=volume]');
    assert.deepEqual((await page.locator('#wlist a.kw').allTextContents()).slice(0,2),['image to video','ai image generator']);
    assert.deepEqual((await page.locator('#wlist .wf-row b').allTextContents()).slice(0,3),['月搜 8,181,723','月搜 0','月搜 未知']);
    const local=await page.evaluate(async()=>JSON.stringify([wordSnapshot(),await chrome.storage.local.get(null),localStorage,sessionStorage]));
    assert.doesNotMatch(local,/8181723|private-months/);
    const code='a'.repeat(32);
    await page.evaluate(code=>chrome.storage.local.set({'radar-extension-code-v1':code}),code);
    const mockLocal=async r=>{
      const path=new URL(r.request().url()).pathname;
      if(path==='/health')return r.fulfill({json:{ok:true,app:'keyword-site-radar',
        version:require('../extension/manifest.json').version,extensionId:createHash('sha256').update(code).digest('hex')}});
      if(path==='/webcafe/state'||path==='/webcafe/sync')
        return r.fulfill({json:{at:r.request().postDataJSON().at||0,marks:{},versions:{}}});
      return r.abort();
    };
    await page.route('http://127.0.0.1:18793/**',mockLocal);
    const synced=page.waitForResponse(r=>r.url().endsWith('/webcafe/sync'));
    await page.evaluate(()=>syncWordMarks());
    const sent=(await synced).request().postDataJSON();
    assert.equal(sent.items.length,seed.items.length);
    assert.doesNotMatch(JSON.stringify(sent),/8181723|private-months/);
    assert.equal(await page.locator('#wlist .wf-row b').first().innerText(),'月搜 8,181,723');
    await page.unroute('http://127.0.0.1:18793/**',mockLocal);
    await page.evaluate(()=>applyWordVolumes({volumes:[['trial coral image to video',30000,'2026-01 至 2026-12']],volumeRevision:'demo'}));
    assert.equal(await page.locator('#wlist .wf-row b').first().innerText(),'月搜 8,181,723');
    assert.equal(await page.evaluate(()=>wordFocus.index.volume({kw:'trial coral image to video'})),null);
    const second=await context.newPage();
    await second.goto(page.url());
    await second.locator('#wlist .word').first().waitFor();
    await second.locator('[data-act=w-search]').fill('image to video');
    const exact=second.locator('#wlist .word').filter({has:second.getByText('image to video',{exact:true})});
    assert.equal(await exact.locator('.wf-row b').innerText(),'月搜 27,100');
    assert.equal(await page.locator('#wlist .wf-row b').first().innerText(),'月搜 8,181,723');
    await second.close();
    await page.click('[data-restore-volume]');
    assert.equal(await page.evaluate(()=>wordFocus.index.volume({kw:'trial coral image to video'})),30000);
    await page.setInputFiles('#word-focus input[type=file]',{name:'private-months.csv',mimeType:'text/csv',
      buffer:Buffer.from('关键词,月搜索量\nai image generator,0\nimage to video,8181723')});
    await page.locator('[data-import-status]').filter({hasText:'已匹配 2'}).waitFor();
    await open();
    await page.locator('#wlist .word').first().waitFor();
    await search.fill('ai image generator');
    const loaded=page.locator('#wlist .word').filter({has:page.getByText('ai image generator',{exact:true})});
    assert.equal(await loaded.locator('.wf-row b').first().innerText(),'月搜 673,000');
    assert.doesNotMatch(JSON.stringify(transmitted),/8181723|private-months/);
    await search.fill('');
    const parsed=await page.evaluate(()=>{
      const parse=(text,stamp,svg='')=>{
        const el=document.createElement('li');
        el.innerHTML='<a href="/keywords/sample">sample</a><span>工具</span><p class="text-meta">'+text+'</p>'+svg;
        return parseWebcafeCards([el.firstChild],'new',Date.parse(stamp))[0].signal;
      };
      const curve='<svg viewBox="0 0 96 24"><polyline points="0,22 12,22 24,22 36,22 48,20 60,17 72,10 84,5 96,2"></polyline></svg>';
      const at='2027-01-02T00:00:00+08:00';
      return [parse('12/31 出现（2 天） · 1/1 爆发 · 自身近 7 天 +4,562%',at,curve),
        parse('4/26 出现 · 9/3 爆发 · 自身近 7 天 从 0 起量',at),
        parse('12/8 出现（19 天） · 12/11 爆发 · 自身近 7 天 -43%','2026-12-27T01:00:00Z'),
        parse('2/30 出现（3 天） · 自身近 7 天 0%',at),
        mergeSignal({at:300,week:-43},{at:100,week:70,appearDate:'2025-10-01'})];
    });
    assert.deepEqual(parsed[0],{at:Date.parse('2027-01-02T00:00:00+08:00'),appearDate:'2026-12-31',week:4562,spark:[0,0,0,0,10,25,60,85,100]});
    assert.equal(parsed[1].week,'zero');
    assert.equal(parsed[1].appearDate,undefined);
    assert.equal(parsed[1].burstDate,undefined);
    assert.equal(parsed[2].week,-43);
    assert.equal(parsed[2].burstDate,undefined);
    const corrected=await page.evaluate(()=>{
      const el=document.createElement('li');
      el.innerHTML='<a href="/keywords/sample">sample</a><p class="text-meta">2026-08-01 出现 · 9/3 爆发</p>';
      const [row]=parseWebcafeCards([el.firstChild],'new',Date.parse('2026-12-27T00:00:00Z'));
      return mergeSignal({at:100,burstDate:'2025-09-03'},row.signal);
    });
    assert.equal(corrected.burstDate,'2025-09-03');
    assert.equal(parsed[3].week,0);
    assert.equal(parsed[3].appearDate,undefined);
    assert.deepEqual(parsed[4],{at:300,week:-43,appearDate:'2025-10-01',fieldAt:{appearDate:100}});
    const enriched=await page.evaluate(()=>{
      const card='<li data-ignore-row="word"><a href="/keywords/word">word</a><p class="text-meta">9/3 爆发</p></li>';
      const value={keyword:'word',slug:'word',burst_date:'2026-09-03'};
      const line='d:'+JSON.stringify(['$','component',null,{items:[value,{...value,slug:'unrelated',burst_date:'2025-09-03'}]}])+'\n';
      const html=card+[line.slice(0,30),line.slice(30)].map(s=>'<script>self.__next_f.push('+JSON.stringify([1,s])+')</script>').join('');
      const doc=new DOMParser().parseFromString(html,'text/html');
      const [w]=parseWebcafeCards(doc.querySelectorAll('a'),'resurgence',Date.parse('2026-12-27T04:00:00Z'));
      const previous={kw:'word',groups:['新词'],signal:{at:100,week:0,spark:[1,2,3,4,5,6,7,8,9]}};
      return mergeWordFields(previous,w).signal;
    });
    assert.equal(enriched.burstDate,'2026-09-03');
    assert.equal(enriched.appearDate,undefined);
    assert.equal(enriched.week,0);
    assert.deepEqual(enriched.fieldAt,{week:100,spark:100});
    assert.deepEqual(enriched.spark,[1,2,3,4,5,6,7,8,9]);
    await select('dateField','burstDate');
    await select('range','custom');
    await field('from').fill(sample[2].burstDate);
    await field('to').fill(sample[2].burstDate);
    await select('change','fall');
    const n=extra.filter(([k,s,v])=>v.burstDate===sample[2].burstDate && v.week<0).length;
    assert.equal(await total(),n+' 个');
    await page.click('[data-act=w-advanced]');
    await field('minChange').fill('70');
    await field('maxChange').fill('-20');
    assert.match(await page.locator('#ws-error').innerText(),/最低/);
    for(const width of [300,360,760]) {
      await page.setViewportSize({width,height:850});
      assert.ok(await page.locator('.list').evaluate(el=>el.scrollWidth<=el.clientWidth),'no overflow '+width);
    }
    await page.click('[data-act=w-clear-signals]');
    assert.equal(await total(),seed.items.length+' 个');
    await page.click('[data-act=w-dir][data-f=AI]');
    await select('shape','rising');
    const rising=await total();
    assert.ok(parseInt(rising)>0);
    await page.setViewportSize({width:390,height:900});
    await search.fill('seedance 2.6 flash');
    await page.locator('.ws-summary summary').first().click();
    await photo('panel-rising');
    await search.fill('');
    await page.click('[data-preset=reversed]');
    // 日期随今天移动。用历史词库验证原始曲线时手动展开到所有采样日。
    assert.equal(await field('shape').inputValue(),'cooling');
    assert.equal(await field('change').inputValue(),'rise');
    assert.ok(await field('fresh').isChecked());
    await field('fresh').uncheck();
    await page.click('[data-act=w-order][data-order=week]');
    await page.setViewportSize({width:750,height:900});
    await search.fill('muse 2 video');
    await page.locator('.ws-summary summary').first().click();
    await photo('panel-turn');
    await search.fill('');
    assert.ok(parseInt(await total())>0);
    console.log('AI rising / week positive but cooling',rising,await total());
    const old=await page.evaluate(async kw=>{
      const old=(await chrome.storage.local.get(WC_CACHE))[WC_CACHE];
      delete old.signalRev;
      old.items.forEach(w=>delete w.signal);
      const saved={marks:[[kw,'favorite']],pending:[]};
      await chrome.storage.local.set({[WC_CACHE]:old,[WC_MARKS]:saved});
      return [old.at,old.batch,old.checkedAt,old.history.length];
    },sample[0]);
    await open();
    await page.locator('#wlist .word').first().waitFor();
    const migrated=await page.evaluate(async kw=>{
      const c=await readWords();
      return [[c.at,c.batch,c.checkedAt,c.history.length],c.items.find(w=>w.kw===kw).signal,
        new Map((await chrome.storage.local.get(WC_MARKS))[WC_MARKS].marks).get(kw)];
    },sample[0]);
    assert.deepEqual(migrated,[old,sample[2],'favorite']);
    const replay=await page.evaluate(async kw=>{
      const base=await readWords(), original=base.items.find(w=>w.kw===kw);
      const change={...original,signal:{at:original.signal.at+1,burstDate:'2026-12-27'}};
      const batch={items:[change],batch:base.batch};
      const first=await saveWordChanges(batch,base,Date.now());
      const again=await saveWordChanges(batch,first,Date.now()+1);
      return [first.lastDelta.updated,again.lastDelta.updated,first.at===again.at,
        JSON.stringify(again.history)===JSON.stringify(base.history)];
    },sample[0]);
    assert.deepEqual(replay,[1,0,true,true]);
    const firstLive=await page.evaluate(async kw=>{
      const base=await readWords();
      const word=base.items.find(w=>w.kw===kw);
      await chrome.storage.local.set({[WC_CACHE]:{...base,seed:true,batch:null,items:[word]}});
      const live={...word,gpts:17,observedAt:Date.now()};
      for (const key of ['fieldAt','sourceAt','signal']) delete live[key];
      const saved=await saveWords([live],{new:{found:1}},Date.now());
      return [saved.items[0].signal?.week, new Map(saved.history).get(kw).points.map(p=>p[1])];
    },sample[0]);
    assert.deepEqual(firstLive,[sample[2].week,[17]]);
    // 首次基线不报新增。核对与增量都在搜索框、方向和月量筛选之前检查新词。
    const fresh=await page.evaluate(async()=>{
      const base=await readWords();
      useWordCache(base);
      const start=Date.now()+1;
      const item=(kw,dir)=>({kw,dir,gpts:2,tags:['新词'],groups:['新词'],sourceAt:start,slug:'/keywords/trial'});
      const image=item('trial opal ai image generator','游戏');
      const video=item('trial coral image to video','工具');
      const other=item('trial obsidian arcade game','其它');
      Object.assign(W,{q:'hide new terms',band:'top',dir:'AI'});
      const baseline=W.screened.total;
      const screened=[], screen=wordFocus.screen;
      wordFocus.screen=(rows,keys)=>{screened.push(...rows.map(w=>w.kw));return screen(rows,keys);};
      const hidden=item('hidden archived image generator','工具');
      useWordCache({...base,archive:[hidden],addedKeys:[image.kw],items:[image]});
      if(!screened.includes(hidden.kw) || W.screened.total!==1 || W.screened.image!==1)
        throw Error('归档词需要提前分类，不能计入本批新增');
      wordFocus.screen=screen;
      useWordCache(base);
      const audit=await saveWords([...base.items,image],{new:{found:2}},start);
      useWordCache(audit);
      const full=W.screened;
      const delta={items:[video,other],batch:{at:start}};
      const next=await saveWordChanges(delta,audit,start+1);
      useWordCache(next);
      render({scheduleJudge:false});
      return {baseline,full,delta:W.screened};
    });
    assert.deepEqual(fresh,{baseline:0,full:{total:1,image:1,video:0,either:1},delta:{total:2,image:0,video:1,either:1}});
    assert.equal(await total(),'0 个');
    await page.click('[data-act=w-creative-added]');
    assert.deepEqual(await page.locator('#wlist a.kw').allTextContents(),['trial coral image to video']);
    assert.equal(await page.locator('#wlist .wf-row b').innerText(),'月搜 未知');
    await page.evaluate(async()=>{
      const base=await readWords();
      useWordCache(await saveWordChanges({items:[],batch:base.batch},base,base.startedAt+1));
      render({scheduleJudge:false});
    });
    assert.doesNotMatch(await page.locator('#w-screened').innerText(),/已筛/);
    assert.equal(await total(),'1 个');
    await page.evaluate(()=>changeWords(wordDefaults));
    await page.click('[data-act=w-creative-added]');
    assert.equal(await total(),'1 个');
    await page.click('[data-medium=either]');
    assert.equal(await page.locator('[data-medium=all]').getAttribute('aria-pressed'),'true');
    assert.equal(await total(),'2 个');
    console.log('PASS automatic screening on baseline, full audit, incremental update and unchanged replay; isolated import during sync');
    assert.deepEqual(errors,[]);
    console.log('PASS side panel: preset migration, marks, dates, chart parser, filter/reset, numeric errors, layout');
  } finally { await context.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});

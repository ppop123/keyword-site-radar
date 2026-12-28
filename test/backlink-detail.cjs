// 离线加载独立页。拦截所有请求，不接触本机服务、Chrome 用户配置或站点。
const assert = require('node:assert/strict');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const code = 'e'.repeat(32), origin = 'http://127.0.0.1:18793';
const category = '工具目录与软件清单', action = '先提交';
const classified = Array.from({length:103}, (_,i) => ({
  reportDomain:'test.example', targetUrl:'https://test.example/', sourceSite:'demo.example',
  sourceUrl:'https://demo.example/a/'+i, sourceTitle:'示例', reusable:i===102,
  channelCategory:i===102 ? '待判断' : category, channelAction:i===102 ? '仅参考' : action,
  channelReason:'提交产品简介', channelCondition:'免费', autoReusable:i!==102, peerCount:1,
  entryUrl:i===102 ? '' : 'https://demo.example/submit', entryLabel:'提交入口',entryStatus:'收录于 2026-12-27',
}));
(async () => {
  const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:860}});
    page.setDefaultTimeout(4000);
    const reqs = [], errors = [];
    let unsupported = false, revision = 'a'.repeat(64);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({code,version}) => {
      window.chrome = {runtime:{getManifest:()=>({version})}, storage:{local:{get:async key=>({[key]:code})}}};
    }, {code,version:require('../extension/manifest.json').version});
    await page.route('**/*', route => {
      const req = route.request(), u = new URL(req.url()), p = u.pathname;
      const reply = json => route.fulfill({json});
      if (u.origin!==origin) return route.abort();
      if (/^\/[a-z-]+\.(html|css|js)$/.test(p)) return route.fulfill({path:path.join(__dirname,'../extension',p)});
      if (p==='/health') return reply({ok:true,app:'keyword-site-radar',version:require('../extension/manifest.json').version,
        extensionId:createHash('sha256').update(code).digest('hex')});
      if (p==='/sem-backlinks/sites') return reply({items:[],total:0,through:103});
      const q = req.postDataJSON();
      if (p==='/sem-backlinks/reusable') {
        classified.find(r=>r.sourceUrl===q.sourceUrl).reusable=q.reusable;
        return reply(q);
      }
      if (p!=='/sem-backlinks/rows') return route.abort();
      reqs.push(q);
      const base = classified.filter(r=>!q.onlyReusable || r.reusable);
      const groups = key=>Object.fromEntries([...new Set(base.map(r=>r[key]))].map(v=>[v,base.filter(r=>r[key]===v).length]));
      const analysis = {revision,total:base.length,autoCount:base.filter(r=>r.autoReusable).length,
        categoryCounts:groups('channelCategory'),actionCounts:groups('channelAction')};
      const rows = unsupported ? base : base.filter(r=>(!q.autoReusable || r.autoReusable) &&
        (!q.channelAction || q.channelAction===r.channelAction) && (!q.channelCategory || q.channelCategory===r.channelCategory));
      const items = rows.slice(q.offset,q.offset+q.limit);
      return reply({items:unsupported ? items.map(({sourceUrl,targetUrl,sourceSite,reusable})=>({sourceUrl,targetUrl,sourceSite,reusable})) : items,
        total:rows.length,sourceDomainCount:rows.length ? 1 : 0,through:103,reusableRevision:'d'.repeat(64),
        drRevision:'0',analysis:unsupported ? undefined : analysis});
    });
    const el=id=>page.locator('#bp-'+id);
    const ready=()=>page.locator('.bp-table-wrap[aria-busy="false"]').waitFor();
    const click=async id=>{await el(id).click(); await ready();};
    const filters={channelCategory:category,channelAction:action,autoReusable:'1'};
    await page.goto(origin+'/backlinks.html?q=test.example&'+new URLSearchParams(filters));
    await ready();
    const filtered=()=>{
      const q=reqs.at(-1);
      assert.equal(q.analyze,true);
      assert.equal(q.channelCategory,category); assert.equal(q.channelAction,action);
      assert.equal(q.autoReusable,true); assert.equal(q.onlyReusable,false);
      for (const [k,v] of Object.entries(filters)) assert.equal(new URL(page.url()).searchParams.get(k),v);
    };
    filtered();
    assert.equal(await el('channel-category').inputValue(),category);
    assert.equal(await el('channel-action').inputValue(),action);
    assert.ok(await el('auto-reusable').isChecked());
    assert.match(await el('analysis').innerText(),/102/);
    assert.match(await el('detail-table').locator('tbody tr').first().innerText(),/先提交/);
    assert.equal(await page.locator('.bp-analysis-cell a').first().getAttribute('href'),classified[0].entryUrl);
    assert.ok(await el('detail-table').evaluate(t=>t.scrollWidth<=t.parentNode.clientWidth),'1280px layout fits');
    await page.locator('.bp-analysis-cell summary').first().click();
    assert.match(await page.locator('.bp-analysis-cell details[open]').innerText(),/提交产品简介.*同一来源.*2026-12-27/);
    if (process.env.RADAR_EVIDENCE) await page.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'backlinks-detail.png')});
    await click('next'); filtered(); assert.equal(reqs.at(-1).offset,100);
    assert.equal(reqs.at(-1).analysisRevision,revision);
    revision='b'.repeat(64);
    await click('prev'); assert.match(await el('alert').innerText(),/分析/);
    assert.equal(new URL(page.url()).searchParams.get('page'),'2');
    await click('refresh'); filtered(); assert.ok(!reqs.at(-1).analysisRevision);
    await click('sort'); filtered(); assert.equal(reqs.at(-1).offset,0);
    await click('sites'); assert.ok(await el('analysis').isHidden());
    await click('detail'); filtered();
    const [download]=await Promise.all([page.waitForEvent('download'),el('export').click()]);
    filtered(); assert.equal(reqs.at(-1).limit,500); assert.equal(reqs.at(-1).analysisRevision,revision);
    const csv=require('node:fs').readFileSync(await download.path(),'utf8');
    assert.equal(csv.trim().split('\r\n').length,103); assert.ok(csv.includes(classified[0].entryUrl));
    await page.locator('.bl-reuse').first().click();
    await page.locator('tr:first-child .bl-reuse[aria-pressed="true"]:enabled').waitFor();
    assert.equal(classified[0].reusable,true); filtered();
    await click('reusable'); assert.equal(reqs.at(-1).onlyReusable,true);
    assert.ok(reqs.at(-1).autoReusable); assert.equal(await page.locator('tbody tr:visible').count(),1);
    await click('clear-analysis');
    assert.equal(reqs.at(-1).onlyReusable,true); assert.equal(await page.locator('tbody tr:visible').count(),2);
    for(const k of Object.keys(filters)) assert.ok(!new URL(page.url()).searchParams.has(k));
    await page.setViewportSize({width:380,height:560});
    await el('channel-action').selectOption('仅参考'); await ready(); assert.equal(reqs.at(-1).channelAction,'仅参考');
    assert.ok(await page.locator('.bp-table-wrap').evaluate(t=>t.clientHeight>200));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    if (process.env.RADAR_EVIDENCE) await page.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'backlinks-detail-narrow.png'),fullPage:true});
    await el('channel-category').selectOption(category); await ready(); assert.ok(await el('empty').isVisible());
    await click('clear-analysis'); await click('reusable'); await click('auto-reusable');
    assert.equal(reqs.at(-1).autoReusable,true);
    await page.setViewportSize({width:1024,height:360});
    await click('next'); assert.equal(reqs.at(-1).offset,100);
    await click('auto-reusable'); assert.ok(!reqs.at(-1).autoReusable);
    unsupported=true; await click('refresh');
    assert.ok(await el('analysis').isHidden()); assert.ok(await el('analysis-note').isVisible());
    assert.ok(await el('detail-table').isVisible()); assert.ok(await el('reusable').isEnabled());
    await page.goto(origin+'/backlinks.html?q=test.example&autoReusable=1'); await ready();
    assert.ok(await el('detail-table').isHidden()); assert.ok(await el('export').isDisabled());
    assert.match(await el('alert').innerText(),/筛选/);
    await click('retry-unfiltered');
    assert.ok(await el('detail-table').isVisible()); assert.ok(!reqs.at(-1).autoReusable);
    assert.deepEqual(errors,[]);
    console.log('PASS: backlink detail, handoff, filters, manual marks, pagination, CSV and older service');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

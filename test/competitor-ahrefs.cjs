// Exercise the real DOM reader and IndexedDB using synthetic pages in an isolated browser context.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  const browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL});
  try {
    const errors = [];
    const page = await browser.newPage({timezoneId:'Asia/Shanghai'});
    page.on('pageerror', err => errors.push(err.message));
    const url = 'https://app.ahrefs.com/site-explorer/organic-keywords?target=site.example&country=us&currentDate=2024-01-23&mode=subdomains&offset=0';
    await page.route('**/*', route => {
      if (route.request().url() !== url) {
        errors.push('Unexpected request');
        return route.abort();
      }
      return route.fulfill({contentType:'text/html',body:`<h1>1 keyword</h1>
        <table><thead><tr><th>Keyword</th><th>Previous position</th><th>Position</th><th>URL</th></tr></thead>
        <tbody><tr><td><a href="/keywords-explorer/test">red panda</a></td><td>28</td><td>7</td>
        <td><a href="https://blog.site.example/posts?private=secret#fragment">Post</a></td></tr></tbody></table>`});
    });
    await page.goto(url);
    const script = file => page.addScriptTag({path: path.join(__dirname,'..','extension',file)});
    await script('ahrefs.js');
    await script('ahrefs-store.js');
    const capture = await page.evaluate(async () => {
      const {items, columns, total} = window.__pkAhrefs.keywords();
      window.notices = 0;
      window.addEventListener('competitor-data', () => { notices++; });
      window.record = async (params = {}, extra = {}, data = items) => {
        const u = new URL(location.href);
        for (const [k,v] of Object.entries(params)) u.searchParams.set(k,v);
        const job = await AhrefsStore.save({key:crypto.randomUUID(), runId:crypto.randomUUID(),
          sourceUrl:u.href, ctx:u.href, kind:'keywords', status:'running', total:data.length,
          columns, ...extra}, data.map(r => ({...r,sourceReport:u.href})), true);
        if (extra.status) return job;
        return AhrefsStore.save({...job, status:'done'});
      };
      await record({}, {kind:'links'});
      await record({}, {status:'paused'});
      await record({}, {status:'done_with_errors'});
      const before = notices;
      await record();
      return {total, before, after:notices};
    });
    assert.deepEqual(capture,{total:1,before:0,after:1}, 'notify once, only for completed keyword captures');
    await script('report-suffixes.js');
    await script('report-links.js');
    await script('competitor-ahrefs.js');
    const first = await page.evaluate(() => CompetitorAhrefs.collect());
    assert.deepEqual(first.warnings, []);
    assert.equal(first.reports.length, 1);
    const {id, ...report} = first.reports[0];
    assert.ok(id && id.length <= 120);
    assert.deepEqual(report, {source:'Ahrefs',domain:'site.example',date:'2024-01-23',country:'US',
      rows:[{keyword:'red panda',position:7,url:'https://blog.site.example/posts'}]});
    const skipped = await page.evaluate(async id => {
      const read = AhrefsStore.read;
      AhrefsStore.read = () => { throw Error('known capture should not read rows'); };
      try { return await CompetitorAhrefs.collect([id]); } finally { AhrefsStore.read = read; }
    }, id);
    assert.deepEqual(skipped,{reports:[],warnings:[],repairs:[]});
    await page.evaluate(async () => {
      const {items:[row]} = window.__pkAhrefs.keywords();
      await record({country:'allGlobal'});
      await record({country:'zz'});
      await record({currentDate:'2024-02-31'});
      await record({currentDate:'yesterday'});
      await record({target:'site.example/path',mode:'prefix'});
      await record({target:'site.com',currentDate:'2024-02-12'}, {total:2});
      await record({target:'site.com',currentDate:'2024-02-13'}, {columns:['Keyword','Position','Position (2)','URL']});
      const now = Date.now;
      Date.now = () => Date.UTC(2024, 2, 21, 20);
      try { await record({country:'de',currentDate:'today'}); } finally { Date.now = now; }
      await record({currentDate:'2024-02-20'}, {}, [
        row, {...row,identity:'foreign',rankingUrls:'https://site.example.evil/path'},
        {...row,identity:'many',rankingUrls:'https://site.example/a\nhttps://site.example/b'},
        {...row,identity:'auth',rankingUrls:'https://user:secret@site.example/path'},
        {...row,identity:'change',values:['red panda','28','+5','Post']},
      ]);
      await record({limit:50}, {}, [{...row,values:['red panda','7','2','Post']}]);
    });
    const result = await page.evaluate(() => CompetitorAhrefs.collect());
    const found = result.reports;
    assert.equal(found.length,3, 'one latest complete report per country, domain and day');
    const today = found.find(r=>r.country === 'DE');
    assert.ok(today.observed);
    assert.equal(today.date,'2024-03-22','read the original completion day in the browser, not today');
    const updated = found.find(r=>r.date === '2024-01-23');
    assert.notEqual(updated.id,id);
    assert.equal(updated.rows[0].position,2);
    assert.equal(found.find(r=>r.date === '2024-02-20').rows.length,1);
    assert.match(result.warnings.join(' '),/4 条/);
    assert.ok(result.repairs.some(r=>r.date==='2024-02-12'&&r.country==='US'));
    assert.ok(result.repairs.some(r=>r.date==='2024-02-13'&&r.country==='US'));
    assert.doesNotMatch(JSON.stringify(result),/secret|fragment|site\.example\.evil/);
    await page.evaluate(async () => {
      const {items:[row]} = window.__pkAhrefs.keywords();
      await record({currentDate:'9999-12-31'});
      await record({currentDate:'2024-03-02'}, {columns:['Keyword','Position type','Position','URL']},
        [row, {...row,identity:'paid',values:['red panda','Paid','9','Post']}]);
      const many = Array.from({length:501},(_, n) => ({...row,identity:String(n),keyword:'term ' + n}));
      await record({currentDate:'2024-03-03'}, {}, many);
    });
    const ids = found.map(r=>r.id);
    const extra = await page.evaluate(ids => CompetitorAhrefs.collect(ids),ids);
    assert.deepEqual(extra.reports.map(r=>[r.date,r.rows.length]).sort(),[['2024-03-02',1],['2024-03-03',501]]);
    const broken = await page.evaluate(async ids => {
      const read = AhrefsStore.read;
      AhrefsStore.read = async (...args) => args[1] > 0 ? [] : read(...args);
      try { return await CompetitorAhrefs.collect(ids); } finally { AhrefsStore.read = read; }
    },ids);
    assert.ok(!broken.reports.some(r=>r.date === '2024-03-03'), 'a truncated read must discard the whole snapshot');
    assert.match(broken.warnings.join(' '),/读取不完整/);
    const aliases = await page.evaluate(async () => {
      const {items:[row]} = window.__pkAhrefs.keywords();
      for (const target of ['pages.dev','www.pages.dev','www.co.uk','www.com','www.docs.example.com']) {
        const links = [target];
        if (target === 'pages.dev') links.push('www.pages.dev');
        if (target === 'www.pages.dev') links.push('other.pages.dev','pages.dev');
        await record({target,currentDate:'2024-04-01'}, {}, links.map(h=>({...row,identity:h,rankingUrls:'https://'+h+'/rank'})));
      }
      return (await CompetitorAhrefs.collect()).reports.filter(r=>r.date==='2024-04-01')
        .map(r=>[r.domain,r.rows.map(x=>x.url)]).sort();
    });
    assert.deepEqual(aliases,[
      ['docs.example.com',['https://www.docs.example.com/rank']],
      ['pages.dev',['https://pages.dev/rank']],
      ['www.co.uk',['https://www.co.uk/rank']],
      ['www.com',['https://www.com/rank']],
      ['www.pages.dev',['https://www.pages.dev/rank']],
    ]);
    const scoped = await page.evaluate(async () => {
      const {items:[row]} = window.__pkAhrefs.keywords();
      const target = 'www.www.docs.example.com';
      for (const mode of ['domain','subdomains']) {
        const links = [target,'docs.example.com','assets.'+target,'assets.docs.example.com'];
        await record({target,mode,currentDate:mode==='domain'?'2024-04-02':'2024-04-03'}, {},
          links.map(h=>({...row,identity:h,rankingUrls:'https://'+h+'/rank'})));
      }
      return (await CompetitorAhrefs.collect()).reports.filter(r=>r.date>='2024-04-02' && r.date<='2024-04-03')
        .map(r=>[r.date,r.domain,r.rows.map(x=>new URL(x.url).hostname).sort()]).sort();
    });
    assert.deepEqual(scoped,[
      ['2024-04-02','docs.example.com',['docs.example.com','www.www.docs.example.com']],
      ['2024-04-03','docs.example.com',['assets.www.www.docs.example.com','docs.example.com','www.www.docs.example.com']],
    ]);
    const plans=await page.evaluate(async()=>{
      const params={target:'www.video.com',country:'allGlobal',currentDate:'2024-01-23',secret:'never-copy'};
      await record(params);
      await record(params);
      await record({...params,target:'video.com/path',mode:'prefix',country:'fr'});
      await record({...params,target:'untrusted.com'}, {sourceUrl:'https://evil.com/site-explorer/organic-keywords?target=untrusted.com'});
      await record({...params,target:'empty.com'}, {}, []);
      await record({...params,target:'bad.com'}, {sourceUrl:'https://app.ahrefs.com/site-explorer/organic-keywords?target=bad.com&target=other.com'});
      const plan=(batch,country,ids=[])=>CompetitorAhrefs.plan(batch.repairs,ids,{country})
        .filter(r=>r.domain.endsWith('.com'));
      const batch=await CompetitorAhrefs.collect();
      const {items:[row]}=window.__pkAhrefs.keywords();
      await record({...params,country:'ca'}, {}, [{...row,rankingUrls:'https://video.com/video'}]);
      const newer=await CompetitorAhrefs.collect();
      const id=newer.reports.find(x=>x.domain==='video.com').id;
      return {us:plan(batch,'US'),ww:plan(batch,'WW'),unconfirmed:plan(newer,'CA'),
        ca:plan(newer,'CA',[id]),other:plan(newer,'US',[id])};
    });
    const video=list=>list.filter(r=>r.domain==='video.com');
    assert.equal(video(plans.us).length,2);
    assert.ok(video(plans.us).some(r=>r.target==='www.video.com'&&r.country==='US'&&r.mode==='subdomains'&&r.date==='2024-01-23'));
    assert.ok(video(plans.us).some(r=>r.target==='video.com'&&r.country==='FR'&&r.mode==='domain'));
    assert.ok(plans.us.some(r=>r.domain==='empty.com'));
    assert.doesNotMatch(JSON.stringify(plans),/never-copy|untrusted\.com|bad\.com|other\.com/);
    assert.ok(video(plans.ww).some(r=>!r.country));
    assert.equal(video(plans.unconfirmed).length,2);
    assert.equal(video(plans.ca).length,1);
    assert.equal(video(plans.other).length,2);
    assert.deepEqual(errors,[]);
    console.log('PASS Ahrefs completion event, report history, skip known, source/date/market and row validation');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });

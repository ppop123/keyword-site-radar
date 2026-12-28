// 本地样例，不访问真实账号或站点。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scripts=['report-suffixes.js','report-links.js','competitor-import.js']
  .map(f=>fs.readFileSync(path.join(__dirname,'../extension',f),'utf8')).join('\n');
const {parse} = vm.runInNewContext(scripts+'\nCompetitorImport',
  {URL, TextEncoder, crypto:require('node:crypto').webcrypto});
const defaults = {source:'ahrefs',domain:'www.Example.com',date:'2026-04-30',country:'US'};
const read = async (text, options=defaults) => structuredClone(await parse(text,options));

test('Ahrefs: current fields, escaped quotes, embedded delimiters and newlines, explicit country',async()=>{
  const header='\uFEFFKeyword\tCountry\tVolume\tPrevious position\tCurrent position\tPrevious URL\tCurrent URL\tCurrent organic traffic\tBranded\tUpdated';
  const row='"a, ""quoted""\nterm"\tUnited States\t300\t90\t4\thttps://example.com/old\thttps://www.example.com/a?q=1,2\t22\tFalse\t2025-01-01';
  const out=await read(header+'\r\n'+row+'\r\n',{...defaults,country:'WW'});
  const {id,...report}=out.reports[0];
  assert.ok(id);
  assert.deepEqual(report,{source:'Ahrefs',domain:'example.com',date:'2026-04-30',country:'US',
    rows:[{keyword:'a, "quoted" term',position:4,url:'https://www.example.com/a?q=1,2',brand:false}]});
  assert.deepEqual(out.traffic,[]);
});

test('Semrush: no inference of visits, date or brand from per-keyword metrics and timestamps',async()=>{
  const text='Keyword;Position;Previous position;Search Volume;URL;Traffic;Traffic (%);Timestamp;Keyword Intents\n'+
    'desk;15;16;12000;https://blog.example.com/desk;800;60;2026-04-28;Commercial';
  const out=await read(text,{source:'semrush',date:'2026-04-30',country:'ww'});
  assert.deepEqual(out.traffic,[]);
  const report=out.reports[0];
  assert.equal(report.source,'Semrush');
  assert.equal(report.country,'WW');
  assert.equal(report.domain,'blog.example.com');
  assert.deepEqual(report.rows,[{keyword:'desk',position:15,url:'https://blog.example.com/desk'}]);
  await assert.rejects(read(text,{...defaults,date:''}),/日期/);
});

test('CSV keeps independent www sites separate and strips only genuine aliases',async()=>{
  const header='domain,keyword,position,url\n';
  const hosts=['www.pages.dev','pages.dev','www.co.uk','www.com','www.docs.example.com','docs.example.com'];
  const out=await read(header+hosts.map((h,i)=>h+',term'+i+',1,https://'+h+'/p').join('\n'));
  assert.deepEqual(out.reports.map(r=>r.domain),['www.pages.dev','pages.dev','www.co.uk','www.com','docs.example.com']);
  assert.equal(out.reports.at(-1).rows.length,2);
  const repeated=await read(header+'www.www.example.com,x,1,https://www.example.com/p\nwww.www.pages.dev,y,2,https://www.pages.dev/y');
  assert.deepEqual(repeated.reports.map(r=>r.domain),['example.com','www.pages.dev']);
  const visits=await read('domain,month,organic_visits\nwww.pages.dev,2026-01,15\npages.dev,2026-01,45');
  assert.deepEqual(visits.traffic.map(r=>r.domain),['www.pages.dev','pages.dev']);
  await assert.rejects(read(header+'pages.dev,term,1,https://www.pages.dev/p'),/不属于指定域名/);
  await assert.rejects(read(header+'www.pages.dev,term,1,https://other.pages.dev/p'),/不属于指定域名/);
});

test('reports split by date, source, domain and market; hash ignores row order and changes with ranking',async()=>{
  const header='来源,市场,域名,日期,关键词,排名,落地页,品牌词\n';
  const a='Ahrefs,美国,a.example,2026-04-30,"paper, red",1,https://a.example/r,是';
  const b='Ahrefs,US,a.example,2026-04-30,blue,6,https://a.example/b,否';
  const more=[a.replace('美国','DE'),a.replace('美国','全球'),a.replace('04-30','05-01'),
    a.replace('Ahrefs','Semrush'),a.replaceAll('a.example','b.example')];
  const out=await read(header+[a,b,...more].join('\n'),{});
  assert.equal(out.reports.length,6);
  assert.equal(new Set(out.reports.map(r=>r.id)).size,6);
  const first=out.reports.find(r=>r.rows.length===2);
  assert.equal(first.rows.find(r=>r.position===1).brand,true);
  assert.equal(first.id,(await read(header+b+'\n'+a)).reports[0].id);
  assert.notEqual(first.id,(await read(header+a+'\n'+b.replace(',6,',',7,'))).reports[0].id);
});

test('monthly organic visits preserve page and domain scope and real zeros; conflicting repeats fail',async()=>{
  const csv='Source,Country,Domain,Month,Organic Search Visits,URL\n'+
    'Semrush,US,a.example,2026-02,"1,234",\nSemrush,US,a.example,2026-02,0,https://a.example/page';
  const out=await read(csv,{});
  const meta={source:'Semrush',country:'US',domain:'a.example',month:'2026-02'};
  assert.deepEqual(out,{reports:[],traffic:[{...meta,visits:1234},{...meta,visits:0,url:'https://a.example/page'}],warnings:[]});
  await assert.rejects(read(csv+'\nSemrush,US,a.example,2026-02,234,'),/冲突/);
  const cn=await read('月份\t自然搜索访问量\n2026-01\t35');
  assert.equal(cn.traffic[0].month,'2026-01');
  assert.equal(cn.traffic[0].visits,35);
});

test('a ranking export may repeat explicit domain or page totals, without summing or treating keyword traffic as visits',async()=>{
  const out=await read('keyword,position,url,domain_organic_visits,page_organic_visits,Organic Traffic\n'+
    'desk,1,https://example.com/a,550,300,120\nbook,3,https://example.com/a,550,300,50');
  assert.equal(out.reports[0].rows.length,2);
  assert.deepEqual(out.traffic.map(r=>[r.month,r.visits,r.url]),[['2026-04',550,undefined],['2026-04',300,'https://example.com/a']]);
  const kw=await read('keyword,position,url,organic_visits\npaper,5,https://example.com/c,250');
  assert.deepEqual(kw.traffic,[]);
  assert.ok(kw.warnings.length);
});

test('unranked lost rows with an old position never become current rankings',async()=>{
  const out=await read('Keyword,Previous position,Position,URL\nold,2,0,\nlost,1,,\nnow,10,3,https://example.com/x');
  assert.equal(out.reports[0].rows.length,1);
  assert.equal(out.reports[0].rows[0].keyword,'now');
  assert.ok(out.warnings.length);
});

test('do not ingest ads into organic positions or visits from a mixed export',async()=>{
  const table='Keyword,Position,Position Type,URL,domain_organic_visits\n'+
    'ad,1,Paid,https://example.com/ad,700\nresult,10,Organic,https://example.com/result,450';
  const out=await read(table);
  assert.equal(out.reports[0].rows.length,1);
  assert.equal(out.reports[0].rows[0].keyword,'result');
  assert.deepEqual(out.traffic.map(x=>x.visits),[450]);
  assert.ok(out.warnings.length);
  await assert.rejects(read('Keyword,Position,URL,Ad Title,Ad Description\nad,1,https://example.com/ads,Title,Body'),/广告|付费/);
});

test('single monthly value with explicit metadata; support Excel separator preamble and unknown brand',async()=>{
  const defaults2={...defaults,date:'2026-03'};
  const one=await read('organic_visits\n"1,234"',defaults2);
  assert.equal(one.traffic[0].visits,1234);
  assert.equal(one.traffic[0].month,'2026-03');
  const out=await read('\uFEFFsep=;\r\nKeyword;Position;URL;Branded\r\nx;1;https://example.com/a;\r\n');
  assert.equal(Object.hasOwn(out.reports[0].rows[0],'brand'),false);
});

test('reject ambiguous, unsafe or incomplete data with a useful error',async()=>{
  const good='keyword,position,url\nx,1,https://example.com/a';
  for (const [field,pattern] of [['country',/国家|市场/],['source',/来源/],['date',/日期/]]) {
    await assert.rejects(read(good,{...defaults,[field]:''}),pattern);
  }
  for (const header of ['Search Volume','Traffic','Traffic (%)','Visits','Clicks','Organic traffic change','点击量变动','月搜索量']) {
    await assert.rejects(read('month,'+header+'\n2026-02,200'),/自然/);
  }
  for (const bad of ['-1','3.5','25K','12%','"1,2"','','9007199254740992']) {
    await assert.rejects(read('month,organic_visits\n2026-02,'+bad),/访问量/);
  }
  for (const url of ['javascript:alert(1)','https://example.com.evil.test/','https://name:password@example.com/','//example.com','']) {
    await assert.rejects(read('keyword,position,url\nx,1,'+url),/第 2 行.*(URL|域名)/);
  }
  for (const [text,pattern] of [
    [good.replace(',1,',',0,'),/排名/], [good.replace('position','Previous position'),/排名/],
    [good.replace('position','position,rank'),/重复/], [good.replace('x,','"x,'),/引号/],
    [good+',z',/列数/], ['keyword,position,url',/数据/], ['month,organic_visits\n2026-13,5',/月份/],
    ['日期,自然搜索访问量\n2026-02-29,12',/日期/], ['domain,organic_visits\nnot_a_domain,42',/域名/],
    ['keyword,position,url,brand\nx,1,https://example.com/a,maybe',/品牌/],
  ]) await assert.rejects(read(text),pattern);
});

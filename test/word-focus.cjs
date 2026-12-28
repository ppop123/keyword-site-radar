const {test} = require('node:test');
const assert = require('node:assert/strict');
require('../extension/word-creative.js');
const {create,defaults,screening} = require('../extension/word-focus.js');
const terms = ['ai image generator','image to video','seedance 2.6','photo editor ai','ai video generator',
  'ai image generator free','free video generator','video prompt','block','shots ai photo and video maker'];
const rows = terms.map(kw=>({kw,dir:'工具',gpts:9999}));
const index = create({rows:terms.slice(0,5).map((s,i)=>[s,[0,99,100,999,1000][i]]).concat([['video prompt',10000]])});
const select = opts => index.filter(rows,opts).shown.map(w=>w.kw);

test('增补只补新词，保留各自统计期，真实零与缺失分开，预置值不被覆盖',()=>{
  const period='2026-01 至 2026-12';
  const added=create({rows:[[terms[0],500]]},screening(),
    [[terms[0],12345,period],[terms[1],0,period],[terms[2],100000,period],[terms[3],2,'坏日期']]);
  assert.equal(added.volume(rows[0]),500);
  assert.equal(added.label(rows[1]).amount,'0');
  assert.equal(added.label(rows[2]).period,period);
  assert.equal(added.volume(rows[3]),null);
  assert.deepEqual(added.filter(rows,{band:'large'}).shown,[rows[2]]);
});

test('每次入库先筛全部新词，换月量表、重复拉取和热度更新复用判断，说明变更重判',()=>{
  const seen=[];
  const topics=screening(w=>{seen.push(w.kw);return WordCreative.classify(w);});
  const fresh=[{kw:'trial coral image to video',dir:'工具'}, {kw:'trial opal ai image generator',dir:'游戏'},
    {kw:'trial obsidian',dir:'其它'}, {kw:'trial krea ai',dir:'AI'}];
  const keys=fresh.map(w=>w.kw);
  const first=create({rows:[]},topics);
  assert.deepEqual(topics.screen(fresh,keys),{total:4,image:2,video:2,either:3});
  assert.deepEqual(seen,keys);
  assert.deepEqual(first.filter(fresh,{medium:'video',band:'large'}).shown,[]);
  const changed=fresh.map(w=>({...w,gpts:9}));
  assert.equal(topics.screen(changed).total,0);
  const imported=create({rows:[[keys[1],1000000]]},topics);
  assert.deepEqual(imported.filter(changed,{medium:'image',band:'large'}).shown,[changed[1]]);
  assert.deepEqual(seen,keys);
  changed[2].desc='图片生成工具';
  const extra={kw:'trial sky t2v'};
  assert.deepEqual(topics.screen([...changed,extra],[extra.kw]),{total:1,image:0,video:1,either:1});
  assert.deepEqual(seen,[...keys,keys[2],extra.kw]);
  assert.ok(imported.label(changed[2]).tags.includes('生图'));
  assert.equal(first.filter([...changed,extra],{medium:'either',band:'unknown'}).shown.length,5);
  assert.deepEqual(seen,[...keys,keys[2],extra.kw]);
});

test('按创作方向和意图交叉筛选，双向词只出现一次，保留其他方向',()=>{
  assert.deepEqual(select({}),terms);
  assert.deepEqual(select({medium:'image',intent:'edit'}),['photo editor ai']);
  assert.deepEqual(select({medium:'video',intent:'create',level:'direct',band:'known'}),['image to video','ai video generator']);
  const both=select({medium:'either'});
  assert.equal(both.length,9);
  assert.ok(!both.includes('block'));
  assert.ok(!select({medium:'image'}).includes('image to video'));
  assert.equal(select({medium:'video',level:'related'}).includes('seedance 2.6'),true);
  assert.deepEqual(select({intent:'prompt'}),['video prompt']);
});
test('原词月搜索量不套用主词，0 和未知分开，分档不重不漏',()=>{
  assert.equal(index.volume({kw:' AI Image Generator '}),0);
  for (const kw of ['ai image generator free','AI-Image-Generator','ai  image generator']) assert.equal(index.volume({kw}),null);
  assert.deepEqual(select({band:'small'}),terms.slice(0,5));
  assert.deepEqual(select({band:'mid'}),[terms[7]]);
  const boundary = create({rows:[0,9999,10000,99999,100000,999999,1000000,1000001].map((n,i)=>[terms[i],n])});
  for (const [band,want] of Object.entries({small:[0,1],mid:[2,3],large:[4,5,6],top:[7],unknown:[8,9]})) {
    assert.deepEqual(boundary.filter(rows,{band}).shown,want.map(i=>rows[i]));
  }
  assert.deepEqual(select({band:'unknown'}),[terms[5],terms[6],terms[8],terms[9]]);
  const {bands,counts}=index.filter(rows,{medium:'video',band:'small'});
  assert.deepEqual(select({medium:'video'}),[1,2,4,6,7,9].map(i=>terms[i]));
  assert.equal(bands.all,6);
  assert.equal(bands.known,4);
  assert.equal(counts.video,3);
  assert.equal(counts.image,2);
});
test('自定义月量含边界，单边有效，非法输入不悄悄放宽',()=>{
  const custom={band:'custom'};
  assert.deepEqual(select({...custom,minVolume:'99',maxVolume:'100'}),[terms[1],terms[2]]);
  assert.deepEqual(select({...custom,maxVolume:'0'}),[terms[0]]);
  assert.deepEqual(select({...custom,minVolume:'10000'}),[terms[7]]);
  assert.deepEqual(select({...custom,minVolume:'1,000'}),[terms[4],terms[7]]);
  for(const range of [{},{minVolume:'100',maxVolume:'10'},{maxVolume:'-1'},{minVolume:'2.8'},{maxVolume:'0x10'},{maxVolume:'1,05'}]){
    const f = index.filter(rows,{...custom,...range});
    assert.ok(f.error);
    assert.deepEqual(f.shown,[]);
  }
  assert.deepEqual(select({...defaults,minVolume:'10'}),terms);
});
test('缺值在两个方向都排最后，按相关性优先具体任务，同一档再按月量',()=>{
  for(const ascending of [true,false]){
    const sorted=[...rows].sort(index.compare('volume',ascending));
    assert.equal(sorted[0].kw,ascending?terms[0]:terms[7]);
    assert.equal(index.volume(sorted.at(-1)),null);
    const ranked=[...rows].sort(index.compare('relevance',ascending));
    assert.equal(ranked.at(-1).kw,'block');
    if(!ascending)assert.equal(ranked[0].kw,'video prompt');
  }
});

test('合看按原词去重，筛选后保留第一个符合条件的原始对象，其他范围不吞掉独立标记',()=>{
  const variant={kw:' AI Image Generator ',desc:'另一条原始说明'};
  const a=rows[0], b=rows[1], list=[variant,a,b];
  const merged=index.filter(list,{medium:'either'});
  assert.deepEqual(merged.shown,[variant,b]);
  assert.equal(merged.shown[0],variant);
  assert.equal(merged.bands.all,2);
  assert.equal(merged.bands.small,2);
  assert.equal(merged.counts.either,2);
  assert.equal(merged.counts.image,2);
  assert.equal(index.filter(list,{}).counts.either,2);
  assert.deepEqual(index.filter(list,{}).shown,list);
  assert.deepEqual(index.filter(list.slice(1),{medium:'either'}).shown,[a,b]);
  assert.deepEqual(index.filter([{kw:'video ai',desc:'可能指其他东西'},{kw:'Video AI',desc:'视频生成工具'}],
    {level:'related',medium:'either'}).shown.map(x=>x.kw),['Video AI']);
});

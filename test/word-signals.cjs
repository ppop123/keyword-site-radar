const {test} = require('node:test');
const assert = require('node:assert/strict');
const S = require('../extension/word-signals.js');
const at = Date.parse('2026-12-27T00:00:00+08:00');
const day = 86400000;
const signal = {at, appearDate:'2026-12-08', burstDate:'2026-12-11', week:-43};
const check = (filter,w={signal},growth=125) => S.compile(filter,at).matches(w,growth);

test('preset state follows the active trend conditions only', () => {
  assert.equal(S.activePreset(S.defaults),undefined);
  for (const [key, preset] of Object.entries(S.presets)) {
    const filters={...S.defaults,...preset,medium:'image',band:'known',sort:'volume'};
    assert.equal(S.activePreset(filters),key);
    assert.equal(S.activePreset({...filters,fresh:false}),undefined);
    assert.equal(S.activePreset({...filters,minHeat:'1'}),undefined);
    assert.equal(S.activePreset({...filters,range:'30'}),undefined);
  }
});

test('inclusive date and numeric bounds, CST midnight, unknown ≠ zero', () => {
  assert.equal(S.asOf({signal}),'2026-12-27');
  const date = {range:'custom',from:'2026-12-11',to:'2026-12-11'};
  assert.ok(!check(date));
  assert.ok(check({...date,dateField:'burstDate',change:'fall',minChange:'-43',maxChange:'-43'}));
  assert.ok(check({range:'7'},{signal:{appearDate:'2026-12-21'}}));
  assert.ok(!check({range:'7'},{signal:{appearDate:'2026-12-20'}}));
  assert.ok(!check({range:'today'},{day:'2026-12-27',sourceAt:at}));
  assert.ok(check({range:'unknown'},{day:'2026-12-27',sourceAt:at}));
  assert.ok(!check({fresh:true},{signal:{...signal,at:at-day*7}}));
  assert.ok(check({shape:'unknown',fresh:true},{signal}));
  assert.ok(check({metric:'growth',change:'rise'}));
  assert.ok(check({metric:'growth',minChange:'20'},{},(1.2-1)*100));
  assert.ok(!check({change:'rise'}));
  assert.ok(check({change:'flat'},{signal:{week:0}}));
  assert.ok(!check({change:'flat'},{}));
  assert.ok(!check({minHeat:'0'},{gpts:null}));
  assert.ok(check({minHeat:'0'},{gpts:0}));
  assert.ok(check({change:'zero'},{signal:{week:'zero'}}));
  assert.ok(!check({minChange:'0'},{signal:{week:'zero'}}));
  for (const f of [{...date,from:'2026-12-12'},{range:'custom'},{range:'custom',to:'2026-02-30'},{minHeat:'-1'},{minChange:45,maxChange:0}]) {
    assert.ok(S.compile(f).error);
    assert.ok(!check(f));
  }
});

test('multi-point paths with the same final heat produce distinct results', () => {
  const cases = [
    ['rising',[4,6,8,10,13,14,18,19,20,22,23,24]],
    ['rising',[1,2,3,5,7,10,15,23,35,50,70,100]],
    ['cooling',[9,9,10,11,12,13,18,56,100,92,83,71]],
    ['cooling',[0,0,0,0,0,0,20,60,100,94,86,78]],
    ['cooling',[0,0,0,0,0,0,0,0,100,94,86,78]],
    ['held',[0,0,0,0,0,0,13,58,92,100,94,83]],
    ['cooling',[20,19,18,21,21,26,80,100,84,73,65,61]],
    ['cooling',[0,0,0,0,1,2,17,64,100,91,81,68]],
    ['mixed',[0,0,0,0,0,0,0,0,0,0,0,2]],
    ['surge',[2,2,3,3,2,2,2,2,3,2,2,24]],
    ['cooling',[2,3,6,10,24,65,92,90,57,39,29,24]],
    ['falling',[82,73,71,69,63,57,55,47,38,28,26,24]],
    ['steady',[24,23,25,24,23,24,23,24,25,24,24,24]],
    ['mixed',[24,2,19,40,4,24,2,22,33,8,30,24]],
    ['unknown',[24]], ['unknown',[0,0,0,0,0,0,0,0,0]],
    ['unknown',[0,0,0,0,0,0,0,null,24]],
    ['surge',[0,0,0,0,0,0,0,0,24]],
    ['cooling',[0,0,0,0,90,0,0,0,0]],
    ['steady',[24,24,24,24,24,24,24,24,23,25,24,29]],
  ];
  for (const [key,spark] of cases) {
    const w = {gpts:50,signal:{at,spark}};
    const result = S.pattern(w);
    assert.equal(result.key,key,JSON.stringify({spark,result}));
    assert.ok(check({shape:key},w));
    assert.ok(result.reason);
  }
});

test('weekly growth can remain positive after the peak', () => {
  const filters = S.presets.reversed;
  const w = {signal:{at,week:223,spark:[0,0,0,5,100,97,64,44,39,34,33,28]}};
  assert.ok(check(filters,w));
  assert.ok(!check(filters,{signal:{...w.signal,week:-13}}));
  assert.ok(!check(filters,{signal:{...w.signal,at:at-day*8}}));
});

test('partial rechecks retain the age of each older metric', () => {
  const w={signal:{at,week:40,burstDate:'2026-12-27',spark:[1,2,3,5,7,10,15,23,35,50,70,100],
    fieldAt:{spark:at-9*day,week:at-8*day}}};
  assert.equal(S.asOf(w),'2026-12-19');
  assert.equal(S.pattern(w).asOf,'2026-12-18');
  assert.ok(!check({change:'rise',fresh:true},w));
  assert.ok(!check(S.presets.growing,w));
  assert.ok(!check({shape:'rising',fresh:true},{signal:{...w.signal,fieldAt:{spark:at-10*day}}}));
  assert.ok(check({range:'today',dateField:'burstDate'},w));
});

test('history uses one observation per day, no interpolation or spliced sources', () => {
  const points = Array.from({length:12},(_,i)=>[at-day*(11-i),i+1]);
  assert.equal(S.pattern({points}).key,'rising');
  assert.equal(S.pattern({points:points.map(([t,v])=>[at+v,v])}).key,'unknown');
  assert.equal(S.pattern({points:points.filter((p,i)=>i!==6)}).key,'unknown');
  assert.equal(S.pattern({points,signal:{at:at-day*40,spark:[90,88,83,75,70,63,55,43,34]}}).key,'rising');
  assert.equal(S.pattern({points,signal:{at,spark:[90,88,83,75,70,63,55,43,34]}}).key,'falling');
});

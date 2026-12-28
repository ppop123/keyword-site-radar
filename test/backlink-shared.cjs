const assert = require('node:assert/strict');
global.window = {};
require('../extension/report-suffixes.js');
require('../extension/report-links.js');
require('../extension/sem-backlinks-shared.js');
const {csvValue,columns,channelHTML} = window.SemBacklinksShared;
const row={channelCategory:'工具目录',channelAction:'先提交',channelReason:'<img src=x>',entryUrl:'https://www.demo.example/submit',entryLabel:'提交工具',channelCondition:'免费',peerCount:3,autoReusable:true,reusable:false,sourceSite:'demo.example'};
assert.equal(csvValue(row,'autoReusable'),1);
assert.equal(csvValue(row,'reusable'),0);
assert.equal(csvValue({},'autoReusable'),'');
assert.equal(csvValue({sourceSite:'pages.dev',entryUrl:'https://www.pages.dev/submit'},'entryUrl'),'');
assert.equal(csvValue({sourceSite:'www.pages.dev',entryUrl:'https://www.pages.dev/submit'},'entryUrl'),'https://www.pages.dev/submit');
assert.ok(columns.find(([k])=>k==='entryUrl'));
assert.match(channelHTML(row),/https:\/\/www\.demo\.example\/submit/);
assert.match(channelHTML(row),/先提交/);
assert.match(channelHTML(row),/3 个/);
assert.doesNotMatch(channelHTML(row),/<img/);
for(const entryUrl of ['javascript:alert(1)','https://demo.example.evil/','https://name@demo.example/','https://demo.example:81/','http://demo.example/', 'https://evil.example/']){
  assert.doesNotMatch(channelHTML({...row,entryUrl}),/<a /);
  assert.equal(csvValue({...row,entryUrl},'entryUrl'),'');
}
assert.equal(channelHTML({}),'');
console.log('PASS: shared channel markup, safe entry, independent marks and CSV');

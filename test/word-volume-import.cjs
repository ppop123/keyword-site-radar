const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '../extension/word-volume-import.js');
const allowed = [' Image To Video ', 'photo editor', '图像生成', 'a, "b"'];
const read = text => require(file).parse(text, new Set(allowed));

test('Google Ads metadata, BOM and quoted thousands use the monthly column only', () => {
  const sheet = '\uFEFFKeyword Stats 2026-07-31\r\nJuly 1, 2025 - June 30, 2026\r\n' +
    '"Keyword","Currency","Avg. monthly searches","Three month change","Searches: Jun 2026"\r\n' +
    '" IMAGE TO VIDEO ",USD,"18,100",25%,24000\r\nphoto editor,USD,0,,500\r\n';
  assert.deepEqual(read(sheet), {rows:[['image to video',18100],['photo editor',0]],skipped:0});
});

test('TSV preserves exact phrases and counts unmatched, blank and duplicate rows', () => {
  const sheet = '月搜索量\t关键词\n1,500\t图像生成\n1500\t 图像生成  \n\tphoto editor\n' +
    '1200\tImage  To Video\n12\timage to video pro\n1K\tunknown\n3\t\n\n';
  assert.deepEqual(read(sheet), {rows:[['图像生成',1500]],skipped:6});
  assert.deepEqual(read('Keyword,Volume\nunknown,1200\nphoto editor,'), {rows:[],skipped:2});
});

test('Excel and Semrush separators, embedded quotes and multiline notes', () => {
  assert.deepEqual(read('sep=;\r\nKeyword;Search Volume;Traffic\r\n"a, ""b""";34;"5;\n10"'),
    {rows:[['a, "b"',34]],skipped:0});
  assert.deepEqual(read('关键字,平均每月搜索量\n图像生成,12'), {rows:[['图像生成',12]],skipped:0});
});

test('selects the delimiter that exposes both header labels, ignoring punctuation in notes', () => {
  for (const [separator,note] of [['\t','Notes, optional'],[',','Notes; optional'],[';','Notes, optional']]) {
    const header = [note,'Keyword','Volume'].join(separator);
    const row = ['note','photo editor','"2,500"'].join(separator);
    const sheet = 'Keyword Stats\nJul 1, 2025 - Jun 30, 2026\n'+header+'\n'+row;
    assert.deepEqual(read(sheet), {rows:[['photo editor',2500]],skipped:0});
  }
  assert.deepEqual(read('Notes; optional,"Keyword","Volume"\n"a; b",photo editor,4'),
    {rows:[['photo editor',4]],skipped:0});
  assert.throws(() => read('Notes; optional,Keyword,Volume,Volume\nx,photo editor,5,6'), /重复/);
  assert.throws(() => read('Notes, optional\tKeyword\tVolume\nx\tphoto editor\t"1'), /引号/);
  assert.throws(() => read('Keyword,Volume,Notes\tKeyword\tVolume\nphoto editor,1,foo\tphoto editor\t2'), /分隔符/);
});

test('ambiguous metrics, malformed CSV and conflicting volumes are rejected', () => {
  for (const header of ['Keyword,Traffic','Keyword,Volume Change','Keyword,Global Volume','Keyword,搜索趋势']) {
    assert.throws(() => read(header+'\nphoto editor,123'), /表头/);
  }
  assert.throws(() => read('Keyword,Volume,Search Volume\nphoto editor,10,20'), /重复|多列/);
  assert.throws(() => read('Keyword,关键词,Volume\nphoto editor,图像生成,20'), /重复|多列/);
  assert.throws(() => read('Keyword,Volume\nphoto editor,1,234'), /第 2 行.*列数/);
  assert.throws(() => read('Keyword,Volume\nphoto editor,"2'), /引号/);
  assert.throws(() => read('Keyword,Volume\nphoto editor,"2"1'), /引号/);
  assert.throws(() => read('Keyword,Volume\nphoto editor,0\n PHOTO EDITOR ,12'), /第 3 行.*冲突/);
});

test('uses consistent data widths only when several delimiters expose header labels', () => {
  const header = 'Keyword,Volume,Notes; Keyword; Volume\n';
  assert.deepEqual(read(header+'photo editor,10,x'), {rows:[['photo editor',10]],skipped:0});
  assert.deepEqual(read(header+'x;photo editor;12'), {rows:[['photo editor',12]],skipped:0});
  assert.deepEqual(read(header+'photo editor,10,x;图像生成;20\n图像生成,30,"x;\ny"'),
    {rows:[['photo editor',10],['图像生成',30]],skipped:0});
  assert.throws(() => read(header+'photo editor,10,x;图像生成;20'), /分隔符/);
  assert.throws(() => read(header+'photo editor,10'), /列数/);
  assert.throws(() => read(header+'photo editor,10,x\n'.repeat(50001)), /50000/);
  assert.throws(() => read(header+'photo editor,10,x\nphoto editor,15,y'), /第 3 行.*冲突/);
});

test('duplicate headers cannot compete with a unique valid header', () => {
  assert.deepEqual(read('Keyword,Volume,Notes; Keyword; Keyword; Volume\nphoto editor,10,x;y;z;w'),
    {rows:[['photo editor',10]],skipped:0});
  assert.deepEqual(read('Keyword,Volume,Volume,Notes; Keyword; Volume\nx,y,z,w;photo editor;15'),
    {rows:[['photo editor',15]],skipped:0});
  assert.throws(() => read('Keyword,Volume,Volume,Notes; Keyword; Keyword; Volume\nx,y,z,w;a;b;c'), /重复/);
});

test('never guesses numeric values from ranges, decimals, malformed groups or formulas', () => {
  for (const value of ['-1','1.5','12.0','10 – 100','<50','--','1K','1e3','+5','1,00','1,234,56',
    '9 000','9007199254740992','=SUM(A2:A3)']) {
    assert.throws(() => read('Keyword,Volume\nphoto editor,"'+value+'"'), /第 2 行.*整数/, value);
  }
});

test('rejects non UTF-8 data and oversized tables', () => {
  assert.throws(() => read('Keyword,\0Volume'), /UTF-8/);
  assert.throws(() => read('Keyword,Volume\n图像生成,\uFFFD'), /UTF-8/);
  assert.throws(() => read('中'.repeat(1800000)), /5 MB/);
  assert.throws(() => read('Keyword,Volume\n'+'unknown,1\n'.repeat(50001)), /50000/);
  assert.throws(() => read('Keyword,Volume'+',x'.repeat(255)), /256/);
});

test('loads as a standalone browser script and accepts a single-use iterable', () => {
  assert.ok(fs.existsSync(file), 'missing browser importer');
  const context = {TextEncoder};
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context);
  const parsed = context.WordVolumeImport.parse('Keyword,Volume\nphoto editor,50', allowed.values());
  assert.deepEqual(structuredClone(parsed), {rows:[['photo editor',50]],skipped:0});
});

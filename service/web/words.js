'use strict';
const $ = id => document.getElementById(id);
const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, c =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const heat = value => value == null ? '—' : value + '×';
const date = t => new Date(t).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
const pageSize = 100;
let rows = [], marks = new Map(), quick = 'all', sort = 'gpts', ascending = false, page = 1;
const filters = {
  dir: ['AI','工具','游戏','其它'],
  type: ['新词','二次爆火','老词','未标注'],
  trend: ['上升中','高位','回落中','已明显回落','未标注'],
  verdict: ['值得做','可以试试','未判断','不值得做'],
  group: ['新词','二次爆火','长期大词','游戏','全部可选','不值得做']
};
for (const [id, labels] of Object.entries(filters)) {
  for (const label of labels) $(id).add(new Option(label,label));
  $(id).onchange = () => render(1);
}
async function api(name, body = {}) {
  const r = await window.radarPost('/app/api/words/' + name, body);
  const data = await r.json();
  if (!r.ok) throw Error(data.error || '本机服务错误');
  return data;
}
function row(w, i) {
  const kw = escapeHtml(w.kw), term = encodeURIComponent(w.kw);
  const growth = w.growth;
  const mark = marks.get(w.kw);
  const link = (url,label) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  const trends = 'https://trends.google.com/explore?geo=Worldwide&q=' + encodeURIComponent(term + ',gpts') + '&date=today%201-m';
  const history = (w.points || []).slice().reverse().map(([at,v]) => `<div>${date(at)}<br>${heat(v)}</div>`).join('');
  return `<tr>
    <td>${i+1}</td>
    <td><strong>${kw}</strong>${w.archived ? ' · 历史' : ''}
      <span class="links">${link(trends,'Trends')}${link('https://sem.3ue.co/analytics/keyword-explorer/research/?q='+term,'Semrush')}
        ${w.slug?.startsWith('/keywords/') ? link('https://new.web.cafe'+w.slug,'哥飞') : ''}</span></td>
    <td>${escapeHtml(w.desc || '—')}</td>
    <td title="${escapeHtml('原方向 ' + (w.rawDir || w.dir) + ' · ' + w.groups.join(' / '))}">${escapeHtml([w.dir,...w.tags].join(' · '))}
      <span class="muted">${escapeHtml(w.verdict || '未判断')}</span></td>
    <td>${history ? `<details><summary>${heat(w.gpts)}</summary>${history}</details>` : heat(w.gpts)}</td>
    <td class="${growth > 0 ? 'up' : ''}">${growth == null ? '—' : (growth > 0 ? '+' : '') + growth.toFixed(1) + '%'}</td>
    <td><button data-kw="${kw}" data-mark="favorite" aria-pressed="${mark === 'favorite'}">${mark === 'favorite' ? '已收藏' : '收藏'}</button>
      <button data-kw="${kw}" data-mark="ignored">${mark === 'ignored' ? '恢复' : '忽略'}</button></td>
  </tr>`;
}
function hasTag(tags, field, value) {
  if (!value) return true;
  return value === '未标注' ? !tags.some(tag => filters[field].includes(tag)) : tags.includes(value);
}
let renderedDay, versions = new Map(), lastResults;
function render(toPage, resetScroll = true, paging = false) {
  const wrap = document.querySelector('.table-wrap');
  if (resetScroll) wrap.scrollTop = 0;
  const day = new Date().toLocaleDateString('sv');

  const q = $('q').value.trim().toLowerCase();
  const {dir,type,trend,verdict,group} = Object.fromEntries(Object.keys(filters).map(k => [k,$(k).value]));
  const visible = paging && renderedDay === day && lastResults ? lastResults : rows.filter(w => {
    const mark = marks.get(w.kw);
    if (quick === 'favorite' || quick === 'ignored') {
      if (mark !== quick) return false;
    } else if (mark === 'ignored' || !!w.archived !== (quick === 'archive') || (quick === 'today' && w.day !== day)) return false;
    if (dir && dir !== w.dir || group && !w.groups.includes(group) ||
        !hasTag(w.tags,'type',type) || !hasTag(w.tags,'trend',trend)) return false;
    if (verdict && verdict !== (!w.verdict || w.verdict === '还没判断' ? '未判断' : w.verdict)) return false;
    return !q || [w.kw,w.desc,w.verdict,...w.tags].some(s => s?.toLowerCase().includes(q));
  }).sort((a,b) => {
    const x = a[sort], y = b[sort];
    return x == null || y == null ? Number(x == null) - Number(y == null) : ascending ? x-y : y-x;
  });
  renderedDay = day;
  lastResults = visible;
  for (const el of document.querySelectorAll('[data-key]')) el.setAttribute('aria-pressed', el.dataset.key === quick);
  for (const el of document.querySelectorAll('[data-sort]')) {
    const active = sort === el.dataset.sort;
    el.closest('th').setAttribute('aria-sort', active ? ascending ? 'ascending' : 'descending' : 'none');
    el.setAttribute('aria-pressed', active);
    el.textContent = (el.dataset.sort === 'growth' ? '增长' : '热度÷GPTs') + (active ? ascending ? ' ↑' : ' ↓' : ' ↕');
  }
  const pages = Math.max(1, Math.ceil(visible.length/pageSize));
  page = Math.max(1, Math.min(toPage, pages));
  const start = (page-1)*pageSize;
  $('rows').innerHTML = visible.slice(start,start+pageSize).map((w,i)=>row(w,start+i)).join('') ||
    '<tr><td colspan="7" class="empty-state">没有符合条件的词。</td></tr>';
  $('total').textContent = `共 ${visible.length} 个词`;
  const picker = $('page');
  if (picker.options.length !== pages)
    picker.replaceChildren(...Array.from({length:pages}, (_,i)=>new Option(`${i+1} / ${pages}`, i+1)));
  picker.value = page;
  picker.disabled = pages === 1;
  $('prev').disabled = page === 1;
  $('next').disabled = page === pages;
}
let revision, queue = Promise.resolve();
function load(change) {
  // 页面重新获得焦点和用户连续标记都按顺序执行。
  $('refresh').disabled = true;
  queue = queue.then(() => update(change));
  const current = queue;
  current.then(() => { if (queue === current) $('refresh').disabled = false; });
  return current;
}
async function update(change) {
  try {
    const data = change ? await api('mark', change) : await api('list', {revision});
    if (data.items) {
      revision = data.revision;
      rows = data.items;
      for (const w of rows) {
        const prev = w.points?.at(-2)?.[1];
        w.growth = prev > 0 && w.gpts != null ? (w.gpts/prev-1)*100 : null;
      }
      $('time').textContent = data.at ? date(data.at) + ' · ' + data.coverage : '';
    }
    const next = new Map(Object.entries(data.marks));
    const changed = marks.size !== next.size || [...next].some(([k,v]) => marks.get(k) !== v);
    marks = next;
    versions = new Map(Object.entries(data.versions || {}));
    $('message').textContent = rows.length ? '' : '在插件中打开「Sem → 找词」，词表会自动同步到这里。随后点「刷新」。';
    if (data.conflicts?.length) $('message').textContent = '其他窗口已更新，保留最新标记，请核对 ' + change.kw;
    if (data.items || changed || renderedDay !== new Date().toLocaleDateString('sv')) render(page, false);
  } catch (e) {
    $('message').textContent = '操作失败，请刷新核对。' + e.message;
  }
}
$('rows').onclick = e => {
  const button = e.target.closest('[data-mark]');
  if (!button) return;
  const {kw, mark} = button.dataset;
  button.disabled = true;
  load({kw, version: versions.get(kw) ?? 0, mark: marks.get(kw) === mark ? '' : mark}).finally(() => { button.disabled = false; });
};
$('q').oninput = () => render(1);
$('refresh').onclick = () => load();
$('prev').onclick = () => render(page-1,true,true);
$('next').onclick = () => render(page+1,true,true);
$('page').onchange = () => render(Number($('page').value),true,true);
$('reset').onclick = () => {
  for (const id of ['q',...Object.keys(filters)]) $(id).value = '';
  quick = 'all'; sort = 'gpts'; ascending = false; render(1);
};
for (const el of document.querySelectorAll('[data-key]')) el.onclick = () => { quick = el.dataset.key; render(1); };
for (const el of document.querySelectorAll('[data-sort]')) el.onclick = () => {
  ascending = sort === el.dataset.sort && !ascending;
  sort = el.dataset.sort;
  render(1);
};
window.addEventListener('focus', () => { if (!$('refresh').disabled) load(); });
load();

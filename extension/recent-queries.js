// 侧栏和独立页同属一个扩展。不同查询类型分别保存，只存最近使用的文本。
window.createRecentQueries = function (key, normalize, onChange) {
  const limit = 10;
  let items = [], temporary = false;
  function read() {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    let saved;
    try { saved = JSON.parse(raw); } catch { return []; }
    if (!Array.isArray(saved)) return [];
    const unique = new Map();
    for (const value of saved) {
      const id = typeof value === 'string' && normalize(value);
      if (id && !unique.has(id)) unique.set(id, value);
      if (unique.size === limit) break;
    }
    return [...unique.values()];
  }
  function sync() {
    try {
      items = read();
      temporary = false;
    } catch { temporary = true; }
  }
  sync();
  window.addEventListener('storage', ev => {
    if (ev.key !== key && ev.key !== null) return;
    sync();
    onChange();
  });

  async function save(value) {
    const id = normalize(value);
    if (value && !id) return;
    const update = list => id ? [value, ...list.filter(v => normalize(v) !== id)].slice(0, limit) : [];
    try {
      // 消息可能晚于另一窗口的提交或清空。锁内重读，避免用过期的列表覆盖。
      await navigator.locks.request(key, () => {
        const next = update(read());
        if (id) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
        items = next;
        temporary = false;
      });
    } catch {
      items = update(items);
      temporary = true;
    }
    onChange();
  }
  return {save, get items() { return items; }, get temporary() { return temporary; }};
};

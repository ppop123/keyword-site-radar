"""手动更新竞对站点地图。首次采集建立基线，后续按日期比较增删和修改。
数据保存在当前用户的数据目录。只有启用 TypeSafe 后才会请求页面分类。
"""
import runtime
from contextlib import ExitStack
import fcntl
import json
import re
import sqlite3
import sys
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from html import unescape
from pathlib import Path
from urllib.parse import urlsplit

from site_domains import same_site, without_www

ROOT = Path(__file__).resolve().parent.parent
VAR = runtime.DATA_DIR
SEED = ROOT / "data" / "watch-seed.json"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36"
TITLES_PER_DOMAIN = 30   # 新增页每站每天最多抓多少页标题
KEEP_URLS = 500          # 新增 / 删掉的网址每天最多存多少条（数量照实记）
KEEP_SNAPS = 7           # 每个域名留最近几份完整网址集合（另外总留着最后一份读到了的，当基线）
KEEP_DAYS = 90           # 每天的增删、新增页的标题留多少天
KEEP_RUNS = 200

KIND = {  # Jev 判页面类型
    "tool": "an interactive tool or converter page (upload, convert, generate, edit, calculate)",
    "article": "a blog post, guide, tutorial or news article",
    "landing": "a marketing, feature, pricing or comparison landing page",
    "listing": "a category, tag, directory or list page linking to other pages",
    "legal_account": "legal, privacy, terms, login, signup or account page",
    "other": "anything else",
}


def connect():
    VAR.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(VAR / "cache.sqlite", timeout=30, check_same_thread=False)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS watch_project (domain TEXT PRIMARY KEY, focus TEXT, note TEXT, added_at INTEGER);
        CREATE TABLE IF NOT EXISTS watch_competitor (project TEXT, domain TEXT, line TEXT, note TEXT, added_at INTEGER,
            PRIMARY KEY (project, domain));
        CREATE TABLE IF NOT EXISTS watch_snap (domain TEXT, day TEXT, at INTEGER, n INTEGER, files INTEGER, truncated INTEGER,
            errors TEXT, urls BLOB, PRIMARY KEY (domain, day));
        CREATE TABLE IF NOT EXISTS watch_change (domain TEXT, day TEXT, base_day TEXT, added INTEGER, removed INTEGER,
            relastmod INTEGER, sections TEXT, langs TEXT, added_urls TEXT, removed_urls TEXT, PRIMARY KEY (domain, day));
        CREATE TABLE IF NOT EXISTS watch_page (url TEXT PRIMARY KEY, domain TEXT, day TEXT, title TEXT, kind TEXT,
            relevant REAL, err TEXT);
        CREATE TABLE IF NOT EXISTS watch_run (id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER, finished INTEGER,
            ok INTEGER, log TEXT);
        CREATE TABLE IF NOT EXISTS watch_meta (k TEXT PRIMARY KEY, v TEXT);
    """)
    if "final" not in [r[1] for r in db.execute("PRAGMA table_info(watch_page)")]:
        db.execute("ALTER TABLE watch_page ADD COLUMN final TEXT")  # 重定向到了哪（和原网址不同才记）
    # 草稿只导入一次：用户把项目全删了，也不再导回来
    seeded = db.execute("SELECT 1 FROM watch_meta WHERE k='seeded'").fetchone()
    if not seeded and db.execute("SELECT 1 FROM watch_project LIMIT 1").fetchone():
        db.execute("INSERT INTO watch_meta VALUES ('seeded', '1')")
        db.commit()
    elif not seeded and SEED.exists():
        seed = json.loads(SEED.read_text())
        now = int(time.time())
        for p in seed.get("projects", []):
            db.execute("INSERT OR IGNORE INTO watch_project VALUES (?,?,?,?)", (p["domain"], p.get("focus", ""), p.get("note", ""), now))
            for c in p.get("competitors", []):
                db.execute("INSERT OR IGNORE INTO watch_competitor VALUES (?,?,?,?,?)",
                           (p["domain"], c["domain"], c.get("line", ""), c.get("note", ""), now))
        db.execute("INSERT INTO watch_meta VALUES ('seeded', '1')")
        db.commit()
    return db


def today():
    return time.strftime("%Y-%m-%d")


# ---------- 资料库 ----------

def norm_domain(d):
    d = str(d or "").strip().lower()
    d = re.sub(r"^[a-z]+://", "", d).split("/")[0].split(":")[0].rstrip(".")
    return without_www(d) if re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", d) else ""


def edit(db, op, **a):
    """增删改：add_project / remove_project / add_competitor / remove_competitor / note。返回错误说明，成功返回空串"""
    now = int(time.time())
    if op == "add_project":
        d = norm_domain(a.get("domain"))
        if not d:
            return "域名不对"
        db.execute("INSERT OR IGNORE INTO watch_project VALUES (?,?,?,?)", (d, str(a.get("focus") or "")[:500], "", now))
    elif op == "remove_project":
        db.execute("DELETE FROM watch_project WHERE domain=?", (a.get("domain"),))
        db.execute("DELETE FROM watch_competitor WHERE project=?", (a.get("domain"),))
    elif op == "add_competitor":
        d = norm_domain(a.get("domain"))
        if not d or not db.execute("SELECT 1 FROM watch_project WHERE domain=?", (a.get("project"),)).fetchone():
            return "域名或项目不对"
        db.execute("INSERT OR IGNORE INTO watch_competitor VALUES (?,?,?,?,?)",
                   (a["project"], d, str(a.get("line") or "")[:40], str(a.get("note") or "")[:200], now))
    elif op == "remove_competitor":
        db.execute("DELETE FROM watch_competitor WHERE project=? AND domain=?", (a.get("project"), a.get("domain")))
    elif op == "note":
        db.execute("UPDATE watch_competitor SET note=?, line=COALESCE(?, line) WHERE project=? AND domain=?",
                   (str(a.get("note") or "")[:200], a.get("line"), a.get("project"), a.get("domain")))
    else:
        return "不认识的操作"
    db.commit()
    return ""


def tracked_domains(db):
    """要跟踪的域名：所有竞对，加上我们自己的项目（看自己的 sitemap 变化当参照）"""
    rows = db.execute("SELECT domain FROM watch_project UNION SELECT domain FROM watch_competitor").fetchall()
    return sorted({r[0] for r in rows})


# ---------- sitemap 快照和比对 ----------

def _pack(urls):
    return zlib.compress(json.dumps(urls, separators=(",", ":")).encode(), 6)


def _unpack(blob):
    return json.loads(zlib.decompress(blob)) if blob else {}


def partial(domain, errors):
    """有 sitemap 文件没读到（robots.txt 和两个默认地址的「没有」不算）"""
    probes = tuple(f"https://{domain}/{n}:" for n in ("robots.txt", "sitemap.xml", "sitemap_index.xml"))
    return any(not (e.startswith(probes) and re.search(r": HTTPError: (?:HTTP Error )?(?:404|410)\b", e))
               for e in errors)


def snapshot(db, domain, day, r):
    """读一次 sitemap、存快照、和今天以前最近一份读到了的比；返回这次的变化行（第一次只记基线）。
    有文件没读到（超时、被拦）或读到上限的那天：上一份里这次没读到的网址照旧留着，不算「删掉」，第二天也不会被当成「新增」"""
    import sitemap
    urls = r.get("urls") or {}
    errors = r.get("errors") or []
    key = 'sitemap:' + domain
    row = db.execute("SELECT v FROM watch_meta WHERE k=?", (key,)).fetchone()
    meta = json.loads(row[0]) if row else {}
    prev = db.execute("SELECT day, urls FROM watch_snap WHERE domain=? AND day<? AND n>0 ORDER BY day DESC LIMIT 1",
                      (domain, day)).fetchone()
    same = db.execute("SELECT urls, n FROM watch_snap WHERE domain=? AND day=?", (domain, day)).fetchone()
    # robots.txt 是发现入口。只有确认仍读到原来那组根文件，才能忽略入口的访问限制。
    roots = r.get('roots', r.get('sitemaps', []))
    if urls and roots and (meta.get('roots') == roots or not (prev or same)):
        errors = [e for e in errors if not e.startswith(f'https://{domain}/robots.txt:')]
    incomplete = bool(r.get("truncated")) or partial(domain, errors)
    if urls and not incomplete:
        meta['roots'] = roots
    retry_failed = not urls and same and same[1]
    meta['retryErrors'] = (errors[:3] or ['未读到有效网址']) if retry_failed else []
    db.execute("INSERT OR REPLACE INTO watch_meta (k,v) VALUES (?,?)", (key, json.dumps(meta)))
    if retry_failed:
        db.commit()
        return None  # 保留今天早些时候的成功快照，并单独报告最新一次的失败
    errors = errors[:20]
    prev_urls = sitemap.site_pages(_unpack(prev[1]), domain) if prev else {}
    if urls and incomplete:
        carry = sitemap.site_pages(_unpack(same[0]), domain) if same and same[1] else prev_urls
        urls = {**{u: m for u, m in carry.items() if u not in urls}, **urls}
    db.execute("INSERT OR REPLACE INTO watch_snap VALUES (?,?,?,?,?,?,?,?)",
               (domain, day, int(time.time()), len(urls), len(r.get("sitemaps") or []), int(bool(r.get("truncated"))),
                json.dumps(errors, ensure_ascii=False), _pack(urls)))
    change = None
    if prev_urls and urls:
        d = sitemap.diff(prev_urls, urls)
        sec = sitemap.sections(d["added"])
        change = (domain, day, prev[0], len(d["added"]), len(d["removed"]), len(d["relastmod"]),
                  json.dumps(sec["by_section"][:20], ensure_ascii=False), json.dumps(sec["by_lang"][:20], ensure_ascii=False),
                  json.dumps(d["added"][:KEEP_URLS]), json.dumps(d["removed"][:KEEP_URLS]))
        db.execute("INSERT OR REPLACE INTO watch_change VALUES (?,?,?,?,?,?,?,?,?,?)", change)
    # 保留今天之前最近的成功基线，连续失败后恢复的当天再次更新仍可重算。
    db.execute("""DELETE FROM watch_snap WHERE domain=? AND day NOT IN (SELECT day FROM watch_snap WHERE domain=? ORDER BY day DESC LIMIT ?)
                  AND day != ?""", (domain, domain, KEEP_SNAPS, prev[0] if prev else ''))
    db.commit()
    return change


def pick_for_titles(added, n=TITLES_PER_DOMAIN):
    """按栏目轮着挑：一批 300 页的多语言副本不该占满 30 个名额"""
    import sitemap
    groups = {}
    for u in added:
        sec = sitemap.sections([u])["by_section"]
        groups.setdefault(sec[0][0] if sec else "/", []).append(u)
    out, lists = [], sorted(groups.values(), key=len)
    while len(out) < n and any(lists):
        for lst in lists:
            if lst and len(out) < n:
                out.append(lst.pop(0))
    return out


def _same_page(a, b):
    def key(url):
        parts = urlsplit(url.rstrip("/"))
        host = without_www((parts.hostname or "").rstrip("."))
        port = parts.port
        if port == {'https':443, 'http':80}.get(parts.scheme):
            port = None
        return host, port, parts.path, parts.query, parts.fragment
    return key(a) == key(b)


def fetch_title(url, timeout=10):
    """(标题, 出错原因, 重定向到的网址或 None)；只访问公网地址"""
    import sitemap
    try:
        with sitemap.open_public(url, timeout=timeout, headers={"User-Agent": UA, "Accept": "text/html"}) as r:
            final = r.geturl()
            html = r.read(300_000).decode(r.headers.get_content_charset() or "utf-8", "replace")
    except Exception as e:
        return None, f"{type(e).__name__}"[:80], None
    m = re.search(r"<title[^>]*>(.*?)</title>", html, re.S | re.I) or \
        re.search(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)', html, re.I)
    title = unescape(re.sub(r"\s+", " ", m.group(1))).strip()[:200] if m else ""
    return title, None, (None if _same_page(url, final) else final)


def classify_pages(pages, focus):
    """Jev：页面类型 + 跟我们项目相不相关；没配 key 就不分（返回空）"""
    import ai
    key = ai.jev_key()
    if not key or not pages:
        return {}

    def one(p):
        q = {"kind": {"type": "choice", "instructions": "What kind of page is this, judging from its URL and title?", "criteria": KIND},
             "relevant": {"type": "noul", "instructions": {"our_product": focus,
                          "question": "Does this page offer or target the same thing as `our_product` (a direct competitor page)?"}}}
        try:
            a = ai._post(ai.JEV_URL, {"model": "jev-latest", "state": {"url": p["url"], "title": p.get("title") or ""}, "questions": q},
                         {"Authorization": f"Bearer {key}"}, 60).get("answers") or {}
            return p["url"], (a.get("kind") or {}).get("choice"), (a.get("relevant") or {}).get("noul")
        except ai.AIError:
            return p["url"], None, None
    with ThreadPoolExecutor(8) as ex:
        return {u: (k, r) for u, k, r in ex.map(one, pages)}


def prune(db):
    """各表的保留期限：变化和标题 90 天、运行记录 200 次"""
    old = time.strftime("%Y-%m-%d", time.localtime(time.time() - KEEP_DAYS * 86400))
    db.execute("DELETE FROM watch_change WHERE day<?", (old,))
    db.execute("DELETE FROM watch_page WHERE day<?", (old,))
    db.execute("DELETE FROM watch_run WHERE id NOT IN (SELECT id FROM watch_run ORDER BY id DESC LIMIT ?)", (KEEP_RUNS,))
    db.commit()


# ---------- 手动刷新 ----------

_lock = threading.Lock()


def running():
    """本进程在跑，或者别的进程拿着文件锁"""
    if _lock.locked():
        return True
    try:
        with open(VAR / "watch.lock", "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(f, fcntl.LOCK_UN)
        return False
    except OSError:
        return True


def collect_sitemaps(domain):
    # 单站缓存独立写入。仅保存本站、其子域及 www 的近期公网地址，不存第三方 URL。
    import sitemap
    host = norm_domain(domain)
    if not host:
        raise ValueError('域名无效')
    path = VAR / 'sitemap-dns' / (host + '.json')
    try:
        saved = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        saved = {}
    except (ValueError, OSError) as e:
        print('站点地图地址缓存读取失败', type(e).__name__, file=sys.stderr)
        saved = {}
    def belongs(key):
        return key == host or (key.endswith('.'+host) and same_site(host, key))

    addresses = {k:v for k,v in (saved.items() if isinstance(saved,dict) else [])
                 if belongs(k) and isinstance(v,dict)
                 and isinstance(v.get('ip'),str) and type(v.get('at')) is int and 0 <= time.time()-v['at'] < 7*86400}
    result = sitemap.collect(domain, user_agent=UA, addresses=addresses)
    result = {**result, 'urls':sitemap.site_pages(result['urls'], host)}
    current = {k:v for k,v in addresses.items() if belongs(k)}
    if result['urls'] and current and current != saved:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix('.tmp')
            temp.write_text(json.dumps(current), encoding='utf-8')
            temp.replace(path)
        except OSError as e:
            print('站点地图地址缓存保存失败', type(e).__name__, file=sys.stderr)
    return result


def run(log=print, collect=None, only=None):
    """跑一遍；同一时间只跑一个（进程内锁 + watch.lock 文件锁，其他进程和「立即更新」不会撞）"""
    collect = collect or collect_sitemaps
    if not _lock.acquire(blocking=False):
        return False
    with ExitStack() as resources:
        resources.callback(_lock.release)
        VAR.mkdir(mode=0o700, parents=True, exist_ok=True)
        lockf = resources.enter_context(open(VAR / "watch.lock", "w"))
        try:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return False
        db = connect()
        resources.callback(db.close)
        rid = db.execute("INSERT INTO watch_run (started, ok, log) VALUES (?, 0, '')", (int(time.time()),)).lastrowid
        db.commit()
        lines, day = [], today()

        def say(s):
            lines.append(s)
            log(s)
        domains = only or tracked_domains(db)
        focus = {c: f for c, f in db.execute(
            "SELECT c.domain, p.focus FROM watch_competitor c JOIN watch_project p ON p.domain=c.project")}
        focus.update({p: f for p, f in db.execute("SELECT domain, focus FROM watch_project")})
        failed = 0
        for d in domains:
            try:
                result = collect(d)
                ch = snapshot(db, d, day, result)
            except Exception as e:  # 一个站出错不影响别的
                db.rollback()
                failed += 1
                say(f"{d}: 出错 {type(e).__name__}")
                continue
            if not result.get('urls'):
                failed += 1
                reason = (result.get('errors') or ['未读到有效网址'])[0]
                say(f"{d}: 读取失败，{reason}")
                continue
            snap = db.execute("SELECT n, errors FROM watch_snap WHERE domain=? AND day=?", (d, day)).fetchone()
            if not ch:
                say(f"{d}: {snap[0]} 个网址（基线或今天以前没有可比的）")
                continue
            say(f"{d}: {snap[0]} 个网址，新增 {ch[3]}，删掉 {ch[4]}")
            added = [u for u in json.loads(ch[8]) if not db.execute("SELECT 1 FROM watch_page WHERE url=?", (u,)).fetchone()]
            # 每站每天合计最多抓 30 页（同一天点了几次「立即更新」也一样）
            left = TITLES_PER_DOMAIN - db.execute("SELECT count(*) FROM watch_page WHERE domain=? AND day=?", (d, day)).fetchone()[0]
            pages = []
            for u in pick_for_titles(added, max(left, 0)):
                t, err, final = fetch_title(u)
                pages.append({"url": u, "title": t, "err": err, "final": final})
                time.sleep(0.3)
            # 跳到别处的（比如跳回产品页），标题是目标页的，不拿去判类型
            cls = classify_pages([p for p in pages if not p["err"] and not p["final"]], focus.get(d) or "")
            for p in pages:
                k, rel = cls.get(p["url"], (None, None))
                db.execute("INSERT OR REPLACE INTO watch_page (url, domain, day, title, kind, relevant, err, final) VALUES (?,?,?,?,?,?,?,?)",
                           (p["url"], d, day, p["title"], k, rel, p["err"], p["final"]))
            db.commit()
        say(f"站点地图 {len(domains)-failed}/{len(domains)} 个站读到网址")
        prune(db)
        db.execute("UPDATE watch_run SET finished=?, ok=?, log=? WHERE id=?", (int(time.time()), int(not failed or failed < len(domains)), "\n".join(lines)[-20000:], rid))
        db.commit()
        return True


# ---------- 给侧边栏的 ----------

def state(db):
    """页签首页：项目 → 竞对 → 最近一次的变化"""
    out = []
    for proj, focus, note in db.execute("SELECT domain, focus, note FROM watch_project ORDER BY added_at, domain").fetchall():
        comps = []  # 按加进来的先后排：分组顺序和草稿一样
        for d, line, cnote in db.execute("SELECT domain, line, note FROM watch_competitor WHERE project=? ORDER BY rowid", (proj,)).fetchall():
            comps.append({"domain": d, "line": line, "note": cnote, **summary(db, d)})
        out.append({"domain": proj, "focus": focus, "note": note, "self": summary(db, proj), "competitors": comps})
    last = db.execute("SELECT started, finished, ok FROM watch_run ORDER BY id DESC LIMIT 1").fetchone()
    return {"projects": out, "lastRun": last and {"started": last[0], "finished": last[1], "ok": bool(last[2])},
            "running": running()}


def summary(db, d):
    snap = db.execute("SELECT day, n, truncated, errors FROM watch_snap WHERE domain=? ORDER BY day DESC LIMIT 1", (d,)).fetchone()
    meta = db.execute("SELECT v FROM watch_meta WHERE k=?", ('sitemap:' + d,)).fetchone()
    retry_errors = json.loads(meta[0]).get('retryErrors', []) if meta else []
    last_good = None
    if snap and (not snap[1] or retry_errors):
        row = db.execute("SELECT day, n FROM watch_snap WHERE domain=? AND n>0 ORDER BY day DESC LIMIT 1", (d,)).fetchone()
        if row:
            last_good = {"day": row[0], "n": row[1]}
    ch = db.execute("SELECT day, base_day, added, removed, relastmod, sections, langs FROM watch_change WHERE domain=? "
                    "ORDER BY day DESC LIMIT 1", (d,)).fetchone()
    since = time.strftime("%Y-%m-%d", time.localtime(time.time() - 6 * 86400))  # 近 7 天（含今天），按本地日期
    week = db.execute("SELECT COALESCE(SUM(added),0), COALESCE(SUM(removed),0) FROM watch_change WHERE domain=? AND day>=?",
                      (d, since)).fetchone()
    return {
        "snap": snap and {"day": snap[0], "n": snap[1], "truncated": bool(snap[2]), "errors": json.loads(snap[3] or "[]"),
                          "partial": partial(d, json.loads(snap[3] or "[]")), "lastGood": last_good, "retryErrors": retry_errors},
        "change": ch and {"day": ch[0], "base": ch[1], "added": ch[2], "removed": ch[3], "relastmod": ch[4],
                          "sections": json.loads(ch[5] or "[]"), "langs": json.loads(ch[6] or "[]")},
        "week": {"added": week[0], "removed": week[1]},
    }


def detail(db, d, day=None):
    """一个域名最近一次变化的明细：新增页（带标题、类型、相关度）、删掉的网址、最近 14 天每天的增删"""
    ch = db.execute("SELECT day, base_day, added_urls, removed_urls FROM watch_change WHERE domain=? AND (? IS NULL OR day=?) "
                    "ORDER BY day DESC LIMIT 1", (d, day, day)).fetchone()
    added = json.loads(ch[2]) if ch else []
    pages = {}
    for i in range(0, len(added), 400):  # 按这次新增的网址取（以前抓过标题的也算上）
        part = added[i:i + 400]
        for u, t, k, rel, err, final in db.execute(f"SELECT url, title, kind, relevant, err, final FROM watch_page WHERE url IN ({','.join('?' * len(part))})", part):
            pages[u] = {"title": t, "kind": k, "relevant": rel, "err": err, "final": final}
    hist = db.execute("SELECT day, added, removed FROM watch_change WHERE domain=? ORDER BY day DESC LIMIT 14", (d,)).fetchall()
    return {"day": ch and ch[0], "base": ch and ch[1],
            "added": [{"url": u, **pages.get(u, {})} for u in added],
            "removed": json.loads(ch[3]) if ch else [],
            "history": [{"day": a, "added": b, "removed": c} for a, b, c in hist]}

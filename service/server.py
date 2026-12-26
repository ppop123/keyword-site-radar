#!/usr/bin/env python3
"""浏览助手本机服务：把页面上的主机名归并成可注册域名，再查注册日。

查询顺序：RDAP（IANA 引导表）→ whois 43 端口（先问 IANA 该问哪台）。
不用 AITDK 兜底：两者都查不到时多半是注册局不公开注册日（如 .de），这时 AITDK 的
「注册日」是最后修改日（spiegel.de 给 2021-07-26 = DENIC Changed），会冒充新域名。
查到的注册日永久缓存；查不到的 3 天后重查；网络出错的不缓存。
只监听 127.0.0.1，manage.py 在分派 POST 之前分别校验扩展和网页的配对码。
"""
import datetime
import json
import re
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, Future
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import ai  # 选配的品牌识别和域名建议接口
import apiconfig
import watch  # 竞对资料库与手动站点地图更新
import trends  # 当前 Google Trends 关键词的一句需求说明
import kd  # DataForSEO 关键词难度；密钥只留本机
import sem_backlinks
import ahrefs_dr
import competitors
import backlinks_web
import words
import runtime

ROOT = Path(__file__).resolve().parent.parent
VAR = runtime.DATA_DIR
PSL_FILE = ROOT / "data" / "public_suffix_list.dat"
PORT = runtime.PORT
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36")
MISS_TTL = 3 * 86400
BOOT_TTL = 7 * 86400
# 只在正文文字里出现、后缀又像文件扩展名的，多半是 readme.md / app.py 这类文件名
FILE_EXT_TLDS = {"md", "py", "zip", "mov"}


# ---------- 公共后缀表 ----------

NORMAL, WILD, EXC = {}, {}, {}


def _puny(rule):
    out = []
    for label in rule.split("."):
        if label.isascii():
            out.append(label)
        else:
            try:
                out.append(label.encode("idna").decode())
            except UnicodeError:
                return None
    return ".".join(out)


def _load_psl():
    private = False
    for line in PSL_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("// ===BEGIN PRIVATE DOMAINS==="):
            private = True
        if not line or line.startswith("//"):
            continue
        rule = line.split()[0].lower()
        table = NORMAL
        if rule.startswith("!"):
            table, rule = EXC, rule[1:]
        elif rule.startswith("*."):
            table, rule = WILD, rule[2:]
        rule = _puny(rule)
        if rule:
            table[rule] = private


def _suffix_len(labels, allow_private):
    """公共后缀占几个标签；没有任何规则匹配返回 0（即不认这个后缀）。"""
    def hit(table, key):
        return key in table and (allow_private or not table[key])
    n = len(labels)
    for i in range(n):
        cand = ".".join(labels[i:])
        if hit(EXC, cand):
            return n - i - 1
        if hit(NORMAL, cand):
            return n - i
        if i + 1 < n and hit(WILD, ".".join(labels[i + 1:])):
            return n - i
    return 0


def classify(host):
    """主机名 → (归并键, 托管平台或 None)；不是合法域名返回 None。

    普通站归并到可注册域名（tools.foo.com → foo.com）。
    托管子域（foo.vercel.app）单独成键，平台写在第二项，不查注册日。
    """
    host = _puny((host or "").strip().lower().rstrip("."))
    if not host:
        return None
    labels = host.split(".")
    if len(labels) < 2 or any(not x for x in labels):
        return None
    n = _suffix_len(labels, False)
    if n == 0 or n >= len(labels):
        return None
    m = _suffix_len(labels, True)
    if n < m < len(labels):
        return ".".join(labels[-(m + 1):]), ".".join(labels[-m:])
    if m == len(labels) and m > n + 1:
        # 主机名本身就是私有后缀（如 *.oaiusercontent.com 下的 demo.oaiusercontent.com）：
        # 算托管，平台记成它的可注册域名
        return host, ".".join(labels[-(n + 1):])
    return ".".join(labels[-(n + 1):]), None


def normalize(hosts, page_host):
    self_key = (classify(page_host) or (None,))[0]
    items = {}
    for x in hosts[:3000]:
        if not isinstance(x, dict) or not isinstance(x.get("h"), str):
            continue
        r = classify(x.get("h"))
        if not r:
            continue
        key, platform = r
        it = items.setdefault(key, {"domain": key, "hosted": platform,
                                    "hosts": set(), "via": set(), "n": 0})
        it["hosts"].add(x["h"].lower())
        it["via"].add(x.get("via") or "text")
        it["n"] += int(x.get("n") or 1)
    out = []
    for it in items.values():
        if it["via"] == {"text"} and not it["hosted"] and \
                it["domain"].rsplit(".", 1)[1] in FILE_EXT_TLDS:
            continue
        out.append({"domain": it["domain"], "hosted": it["hosted"],
                    "self": it["domain"] == self_key, "n": it["n"],
                    "via": sorted(it["via"]), "hosts": sorted(it["hosts"])[:8]})
    return out


# ---------- 缓存 ----------

_db_lock = threading.Lock()
_sem_backlinks_store = None
_db = None


def _conn():
    global _db
    if _db is None:
        VAR.mkdir(parents=True, exist_ok=True)
        _db = sqlite3.connect(VAR / "cache.sqlite", check_same_thread=False)
        _db.execute("CREATE TABLE IF NOT EXISTS reg (domain TEXT PRIMARY KEY, "
                    "reg TEXT, source TEXT, checked_at INTEGER)")
    return _db


def cache_get(domain):
    with _db_lock:
        row = _conn().execute("SELECT reg, source, checked_at FROM reg WHERE domain=?",
                              (domain,)).fetchone()
    return row and {"reg": row[0], "source": row[1], "checked_at": row[2]}


def cache_put(domain, reg, source):
    with _db_lock:
        _conn().execute("INSERT OR REPLACE INTO reg VALUES (?,?,?,?)",
                        (domain, reg, source, int(time.time())))
        _conn().commit()


# ---------- 模型判定的缓存：同一个词只判一次（问题改了就把版本号加一，旧的自动作废） ----------

JUDGE_V = 9  # 9：去掉「值不值得看」打分，只判品牌（用户 10-13 定）；
# 8：无审查 / unfiltered 这类暗语算成人内容（用户 10-13 定）；7：AI 模型名不算品牌、点名模型的算需求（用户 10-13 定）；
# 6：认出品牌就给去品牌的写法（剩一个词也给）、打分看去掉品牌后的需求（用户 10-13 定）；5：热门网址只给去品牌那题；
# 4：拼写错误不扣分（按需求打分）；3：去品牌改成「只删不改」的候选里让 Jev 挑、守住原词用意（用户 10-13 定）
SUGGEST_V = 1
SUGGEST_TTL = 7 * 86400


def _ai_tables():
    _conn().execute("CREATE TABLE IF NOT EXISTS judge (kw TEXT, label TEXT, worth INTEGER, v INTEGER, data TEXT, at INTEGER, "
                    "PRIMARY KEY (kw, label, worth, v))")
    _conn().execute("CREATE TABLE IF NOT EXISTS suggest (kw TEXT PRIMARY KEY, v INTEGER, data TEXT, at INTEGER)")


def _host_label(host):
    """热门网址的站名：ilovepdf.com → ilovepdf，tools.pdf24.org → pdf24"""
    r = classify(host or "")
    return r[0].split(".")[0] if r else ""


def judge_cached(items, *, key):
    """[{kw, host}] → {kw: {brand, stripped}}；没判过的才问 Jev"""
    rows, todo = {}, []
    with _db_lock:
        _ai_tables()
        for it in items:
            kw, host = it["kw"], it.get("host") or ""
            label = _host_label(host)
            row = _conn().execute("SELECT data FROM judge WHERE kw=? AND label=? AND worth=? AND v=?",
                                  (kw, label, 0, JUDGE_V)).fetchone()
            if row:
                rows[kw] = json.loads(row[0])
            else:
                todo.append({"kw": kw, "host": host or None, "label": label})
    if todo:
        got = ai.judge_many(todo, key=key)  # 和 todo 一一对应：同一个词配不同的站，各存各的
        with _db_lock:
            for it, res in zip(todo, got):
                if res:
                    _conn().execute("INSERT OR REPLACE INTO judge VALUES (?,?,?,?,?,?)",
                                    (it["kw"], it["label"], 0, JUDGE_V, json.dumps(res), int(time.time())))
                    rows[it["kw"]] = res
            _conn().commit()
    return rows


def suggest_cached(kw, *, conf):
    with _db_lock:
        _ai_tables()
        row = _conn().execute("SELECT data, at FROM suggest WHERE kw=? AND v=?", (kw, SUGGEST_V)).fetchone()
    if row and time.time() - row[1] < SUGGEST_TTL:
        return json.loads(row[0])
    domains = ai.suggest_domains(kw, conf=conf)
    with _db_lock:
        _conn().execute("INSERT OR REPLACE INTO suggest VALUES (?,?,?,?)", (kw, SUGGEST_V, json.dumps(domains), int(time.time())))
        _conn().commit()
    return domains


# ---------- 竞对资料库（service/watch.py）----------

_competitors = competitors.Store(VAR,classify)
_watch_db = None
_watch_db_lock = threading.Lock()


def _watch_api(path, req):
    global _watch_db
    with _watch_db_lock:  # 多线程服务共用一个连接：串行用
        if _watch_db is None:
            _watch_db = watch.connect()
        db = _watch_db
        if path == "/watch/state":
            return watch.state(db)
        if path == "/watch/domain":
            return watch.detail(db, str(req.get("domain") or ""), req.get("day"))
        if path == "/watch/edit":
            args = {k: v for k, v in req.items() if k in ("domain", "project", "line", "note", "focus") and isinstance(v, str)}
            err = watch.edit(db, str(req.get("op") or ""), **args)
            return {"ok": not err, "error": err}
    if path == "/watch/run":  # 立即更新：后台线程跑一遍（已经在跑就不再开）
        if watch.running():
            return {"started": False, "running": True}
        d = watch.norm_domain(req.get("domain"))  # 刚添加的竞对：只读它一个，马上有基线
        threading.Thread(target=watch.run, kwargs={"log": lambda s: None, "only": [d] if d else None}, daemon=True).start()
        return {"started": True}
    return {"error": "not found"}


# ---------- 快照：每次查完存一份，下次拿来对比「上次以来的变化」 ----------

SNAP_KINDS = {"hot", "hotkd", "domains", "hosted"}  # hotkd 仅供旧快照查询
SNAP_KEEP = 30  # 每张表（kind + key）保留最近 30 份；同一天只留最后一份


def _snap_table():
    _conn().execute("CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, "
                    "kind TEXT, key TEXT, family TEXT, label TEXT, created_at INTEGER, day TEXT, "
                    "coverage INTEGER, n INTEGER, items TEXT)")
    _conn().execute("CREATE INDEX IF NOT EXISTS snapshots_key ON snapshots (kind, key, created_at)")
    _conn().execute("CREATE INDEX IF NOT EXISTS snapshots_family ON snapshots (kind, family, created_at)")
    _conn().execute("CREATE TABLE IF NOT EXISTS seen (domain TEXT PRIMARY KEY, first_seen INTEGER)")


def snap_save(kind, key, family, label, coverage, items):
    """同一张表同一天只留最后一份（「再翻 50 页」收完会替换当天那份）。"""
    now = int(time.time())
    day = time.strftime("%Y-%m-%d", time.localtime(now))
    with _db_lock:
        _snap_table()
        try:  # 替换 = 删旧 + 插新，要么都成要么都不成
            _conn().execute("DELETE FROM snapshots WHERE kind=? AND key=? AND day=?", (kind, key, day))
            cur = _conn().execute(
                "INSERT INTO snapshots (kind, key, family, label, created_at, day, coverage, n, items) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (kind, key, family, label, now, day, coverage, len(items), json.dumps(items, ensure_ascii=False)))
            _conn().execute("DELETE FROM snapshots WHERE kind=? AND key=? AND id NOT IN "
                            "(SELECT id FROM snapshots WHERE kind=? AND key=? ORDER BY created_at DESC, id DESC LIMIT ?)",
                            (kind, key, kind, key, SNAP_KEEP))
            _conn().commit()
        except Exception:
            _conn().rollback()
            raise
        return cur.lastrowid


def _snap_rows(rows):
    return [{"id": r[0], "label": r[1], "created_at": r[2], "day": r[3], "coverage": r[4], "n": r[5]} for r in rows]


def snap_list(kind, key, family=None):
    """同一张表的快照（新→旧）；另附同一 family 下别的表（比如排序不同）的最近几份，用来提示「不能比」。"""
    with _db_lock:
        _snap_table()
        same = _conn().execute("SELECT id, label, created_at, day, coverage, n FROM snapshots "
                               "WHERE kind=? AND key=? ORDER BY created_at DESC, id DESC", (kind, key)).fetchall()
        other = []
        if family:
            other = _conn().execute("SELECT id, label, created_at, day, coverage, n FROM snapshots "
                                    "WHERE kind=? AND family=? AND key<>? ORDER BY created_at DESC LIMIT 5",
                                    (kind, family, key)).fetchall()
    return {"snapshots": _snap_rows(same), "others": _snap_rows(other)}


def snap_get(snap_id):
    with _db_lock:
        _snap_table()
        row = _conn().execute("SELECT items FROM snapshots WHERE id=?", (snap_id,)).fetchone()
    return json.loads(row[0]) if row else None


def snap_page(snap_id, offset, limit):
    """只在 Python 中解码当前批次，避免每取一批就重建整份快照对象。"""
    with _db_lock:
        _snap_table()
        meta = _conn().execute("SELECT n FROM snapshots WHERE id=?", (snap_id,)).fetchone()
        if meta is None:
            return None
        rows = _conn().execute(
            "SELECT j.value FROM snapshots AS s, json_each(s.items) AS j "
            "WHERE s.id=? LIMIT ? OFFSET ?", (snap_id, limit, offset)).fetchall()
    return {"items": [json.loads(row[0]) for row in rows], "total": meta[0]}


def seen_mark(domains):
    """记下每个域名第一次被看到的时间；返回 ({domain: first_seen}, 整张表最早的记录时间)。"""
    now = int(time.time())
    with _db_lock:
        _snap_table()
        try:
            for d in domains:
                _conn().execute("INSERT OR IGNORE INTO seen VALUES (?,?)", (d, now))
            _conn().commit()
        except Exception:
            _conn().rollback()
            raise
        q = ",".join("?" * len(domains))
        rows = _conn().execute(f"SELECT domain, first_seen FROM seen WHERE domain IN ({q})", domains).fetchall() \
            if domains else []
        since = _conn().execute("SELECT MIN(first_seen) FROM seen").fetchone()[0]
    return dict(rows), since


def _snap_args(req):
    kind, key = req.get("kind"), req.get("key")
    if kind not in SNAP_KINDS or not isinstance(key, str) or not 0 < len(key) <= 4000:
        raise ValueError("bad kind/key")
    family = req.get("family")
    if family is not None and (not isinstance(family, str) or len(family) > 4000):
        raise ValueError("bad family")
    return kind, key, family


# ---------- 数据源 ----------

class Transient(Exception):
    """网络出错、限流之类，下次还该重查，不进缓存。"""


def _get(url, timeout, accept=None):
    headers = {"User-Agent": UA}
    if accept:
        headers["Accept"] = accept
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers),
                                timeout=timeout) as r:
        return r.read()


_boot = None
_boot_at = 0.0
_boot_lock = threading.Lock()


def _bootstrap():
    """IANA RDAP 引导表；常驻进程里每 7 天刷新一次，刷新失败沿用旧表。"""
    global _boot, _boot_at
    with _boot_lock:
        if _boot is not None and time.time() - _boot_at < BOOT_TTL:
            return _boot
        f = VAR / "rdap_dns.json"
        if not f.exists() or time.time() - f.stat().st_mtime > BOOT_TTL:
            try:
                data = _get("https://data.iana.org/rdap/dns.json", 30)
                json.loads(data)["services"]  # 先验形状再落盘
                f.write_bytes(data)
            except (OSError, ValueError, KeyError, TypeError) as e:
                if _boot is None and not f.exists():
                    raise Transient(f"RDAP 引导表下载失败 {type(e).__name__}")
        try:
            boot = {}
            for tlds, urls in json.loads(f.read_text())["services"]:
                url = next((u for u in urls if u.startswith("https:")), urls[0])
                for t in tlds:
                    boot[t.lower()] = url.rstrip("/") + "/"
        except (OSError, ValueError, KeyError, TypeError, IndexError) as e:
            if _boot is None:
                raise Transient(f"RDAP 引导表损坏 {type(e).__name__}")
            boot = _boot
        _boot, _boot_at = boot, time.time()
        return _boot


def _valid_date(y, mo, d):
    try:
        dt = datetime.date(y, mo, d)
    except (TypeError, ValueError):
        return None
    return dt.isoformat() if 1985 <= y <= 2100 else None


def rdap(domain):
    base = _bootstrap().get(domain.rsplit(".", 1)[1])
    if not base:
        return None, "RDAP 不覆盖该后缀"
    try:
        j = json.loads(_get(base + "domain/" + domain, 10, "application/rdap+json"))
    except urllib.error.HTTPError as e:
        e.close()
        if e.code == 404:
            return None, "RDAP 404"
        raise Transient(f"RDAP HTTP {e.code}")
    except (OSError, ValueError) as e:
        raise Transient(f"RDAP {type(e).__name__}")
    if not isinstance(j, dict):
        raise Transient("RDAP 返回格式异常")
    events = j.get("events")
    for ev in events if isinstance(events, list) else []:
        if not isinstance(ev, dict) or ev.get("eventAction") != "registration":
            continue
        m = re.match(r"(\d{4})-(\d{2})-(\d{2})", str(ev.get("eventDate") or ""))
        d = m and _valid_date(*map(int, m.groups()))
        if d:
            return d, "RDAP"
    return None, "RDAP 无注册日"


_refer = {}
_refer_lock = threading.Lock()

# 字段名和日期必须在同一行：[ \t] 不跨行，免得空字段吞掉下一行的到期日
_CREATED = re.compile(
    r"(?im)^[ \t]*(?:creation date|created(?: on| date)?|registered(?: on| date)?|"
    r"registration (?:time|date)|domain registration date|record created|"
    r"domain record activated|commencement date)[ \t]*[.:]+[ \t]*(\S.*?)[ \t]*$")
# 不带冒号的写法（10-16：找站里这几类后缀一直查不出、每分钟重查一遍）：
# .gg「Registered on 06th August 2024 at …」、.tw「Record created on 2023-07-20 …」、.jp「[登録年月日] 2007/08/25」「[Created on] …」
_CREATED_LOOSE = re.compile(
    r"(?im)^[ \t]*(?:registered on|record created on|\[(?:登録年月日|created on)\])[ \t]+(\S.*?)[ \t]*$")
_MON = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}
# 明确「没有这个域名」：只认回答开头几行、出现在行首的说法（Verisign「No match for」、PIR / .ai / .io「Domain not found.」、
# DENIC「Status: free」）。页脚条款里的「... is available ...」不算（Codex 10-12 第四轮 P1：有记录的回答被它判成没注册）
_NO_MATCH = re.compile(
    r"(?im)^[ \t]*(?:no match|(?:domain )?not found|no data found|no entries found|no object found|"
    r"status:[ \t]*(?:free|available)|the queried object does not exist|domain not exist|not registered)")
# 弱一点的说法（.nl「foo.nl is free」）：只在回答里没有域名记录行时才算「没有」
_IS_FREE = re.compile(r"(?im)^[ \t]*\S+[ \t]+is[ \t]+(?:free|available)\b")
# 明确是一条域名记录（只是没公开注册日，如 .de）；.gg 把域名写在下一行，.jp 写成「[Domain Name] 名字」
_IS_RECORD = re.compile(r"(?im)^[ \t]*(?:domain(?: name)?[ \t]*:[ \t]*(?:\S|\n[ \t]+\S)|\[domain name\][ \t]*\S)")
# whois 服务器不给我们查（.ch「Requests of this client are not permitted」）：结论不会变，当成查过了
_REFUSED = re.compile(r"(?i)not permitted|not allowed|access denied|permission denied|please use https?://")
# 限流：过会儿再查
_RATE_LIMIT = re.compile(r"(?i)rate limit|limit exceeded|too many|try again|quota")


def _whois_query(server, q, timeout=10):
    """整次查询（连接 + 读完）最多 timeout 秒，超时抛 OSError。"""
    deadline = time.monotonic() + timeout
    chunks, size = [], 0
    with socket.create_connection((server, 43), timeout=timeout) as s:
        s.sendall((q + "\r\n").encode())
        while size < 200_000:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"whois {server} 超过 {timeout}s")
            s.settimeout(left)
            b = s.recv(8192)
            if not b:
                break
            chunks.append(b)
            size += len(b)
    return b"".join(chunks).decode("utf-8", "replace")


def _whois_server(tld):
    """问 IANA 该后缀的 whois 服务器。串行查、只缓存像样的回答，坏回答抛 Transient。"""
    with _refer_lock:
        if tld in _refer:
            return _refer[tld]
        txt = _whois_query("whois.iana.org", tld)
        if not re.search(rf"(?im)^domain:[ \t]*{re.escape(tld)}[ \t]*$", txt):
            raise Transient("IANA whois 回答异常")
        m = re.search(r"(?im)^[ \t]*(?:refer|whois):[ \t]*(\S+)", txt)
        _refer[tld] = m.group(1) if m else None
        return _refer[tld]


def _parse_date(s):
    m = re.search(r"(\d{4})[-./](\d{1,2})[-./](\d{1,2})", s)
    if m:
        return _valid_date(*map(int, m.groups()))
    m = re.search(r"(\d{1,2})(?:st|nd|rd|th)?[-./ ]([A-Za-z]{3})[a-z]*[-./ ,]+(\d{4})", s)  # 06th August 2024
    if m:
        return _valid_date(int(m.group(3)), _MON.get(m.group(2).lower()), int(m.group(1)))
    m = re.search(r"(\d{1,2})[-./](\d{1,2})[-./](\d{4})", s)  # 日.月.年
    if m:
        return _valid_date(int(m.group(3)), int(m.group(2)), int(m.group(1)))
    return None


def whois(domain):
    try:
        server = _whois_server(domain.rsplit(".", 1)[1])
        if not server:
            return None, "whois 无服务器"
        txt = _whois_query(server, domain)
    except OSError as e:
        raise Transient(f"whois {type(e).__name__}")
    for pat in (_CREATED, _CREATED_LOOSE):
        for m in pat.finditer(txt):
            d = _parse_date(m.group(1))
            if d:
                return d, "whois"
    head = "\n".join([ln for ln in txt.splitlines() if ln.strip()][:15])
    record = _IS_RECORD.search(txt)
    if _NO_MATCH.search(head) or (not record and _IS_FREE.search(head)):
        return None, "whois 无此域名"
    if record:
        return None, "whois 不公开注册日"
    # 既不是记录也不是「无此域名」：只有像限流的才当临时错误、过会儿再查；
    # 其余（.es 空回答、.ch 不给查、没见过的格式）每次回的都一样，照普通「没查到」缓存 3 天，
    # 不然这些域名永远不进缓存、找站每分钟重查一遍（10-16 用户：「在查注册日 967 / 969」一直挂着）
    if _RATE_LIMIT.search(head):
        raise Transient("whois 限流")
    if not txt.strip():
        return None, "whois 回答为空"
    if _REFUSED.search(head):
        return None, "whois 不对外开放"
    return None, "whois 回答无法识别"


def _one(domain):
    notes, transient = [], False
    for fn in (rdap, whois):
        try:
            reg, note = fn(domain)
        except Transient as e:
            transient, reg, note = True, None, str(e)
        except Exception as e:  # 解析里没料到的情况：当临时错误，不缓存
            print(f"{fn.__name__}({domain}) 出错: {e!r}", file=sys.stderr)
            transient, reg, note = True, None, f"{fn.__name__} 出错"
        if reg:
            return domain, reg, note, False
        notes.append(note)
    return domain, None, "；".join(notes), transient


def _free(reg, note):
    """没注册：RDAP 404 或 whois 明说没有这个域名，而且哪边都没说「有记录、不公开」"""
    note = note or ""
    return not reg and ("RDAP 404" in note or "whois 无此域名" in note) and "不公开" not in note and "无注册日" not in note


_inflight = {}
_inflight_lock = threading.Lock()


def _one_shared(domain):
    """同一个域名同时只真查一次：已经有人在查就等它的结果，并由查的那个写缓存"""
    with _inflight_lock:
        fut = _inflight.get(domain)
        owner = fut is None
        if owner:
            fut = _inflight[domain] = Future()
    if not owner:
        return fut.result(), False
    try:
        # 排在后面的请求：刚有人查到注册日（1 分钟内）就直接用，不再查一次、免得盖掉它（Codex 10-12 第五轮 #2）
        row = cache_get(domain)
        if row and row["reg"] and time.time() - row["checked_at"] < 60:
            res = (domain, row["reg"], row["source"], False)
            fut.set_result(res)
            return res, False
        res = _one(domain)
        d, reg, note, transient = res
        if reg or not transient:
            cache_put(d, reg, note)
        fut.set_result(res)
        return res, True
    except BaseException as e:
        fut.set_exception(e)
        raise
    finally:
        with _inflight_lock:
            _inflight.pop(domain, None)


# 查过、结论不会变的「没注册日」：注册局明说不公开日期（.de .eu …）、whois 不给我们查（.ch）。
# 和有注册日的一样一直用缓存，不再联网（用户 10-16：有数据的就不要再查了）；查域名（recheck）照旧重查
_SETTLED = ("不公开", "无注册日", "不对外开放")


def _settled(row):
    return bool(row["reg"]) or any(k in (row["source"] or "") for k in _SETTLED)


def lookup(domains, cached_only=False, recheck=False):
    """cached_only：只回本机已经查过的，没查过的不联网、也不出现在结果里（找站先秒出已知的域龄）。
    recheck：没查到注册日的不用缓存、重新查（查域名能不能注册时，3 天前的「没有」不算数）"""
    out, todo, now = {}, [], time.time()
    for d in domains:
        row = cache_get(d)
        if row and (row["reg"] or (not recheck and (_settled(row) or now - row["checked_at"] < MISS_TTL))):
            out[d] = {"reg": row["reg"], "source": row["source"], "cached": True, "free": _free(row["reg"], row["source"])}
        else:
            todo.append(d)
    if cached_only:
        return out
    with ThreadPoolExecutor(6) as ex:
        for (d, reg, note, transient), _ in ex.map(_one_shared, todo):
            # transient：限流、超时这类临时错误（没写缓存），侧边栏要当成没查成、过会儿再查（第五轮 #5）
            out[d] = {"reg": reg, "source": note, "cached": False, "free": not transient and _free(reg, note), "transient": transient}
    return out


# ---------- HTTP ----------

SETTINGS_BODY_LIMIT = 8192
SETTINGS_ERRORS = {
    "invalid": (400, "请检查设置字段"),
    "dr_busy": (409, "DR4 查询进行中，请稍后再保存"),
    "key_required": (400, "接口地址已更改，请重新填写 API 密钥"),
    "stale": (409, "设置已在另一侧栏更改"),
    "file_invalid": (409, apiconfig.CONFIG_READ_ERRORS["config_error"]),
    "save_failed": (500, "保存失败，修改未保存"),
}


class Handler(BaseHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if not getattr(self, "path", "").startswith("/settings/"):
            super().log_request(code, size)

    def _cors(self):
        # 插件页面有 host_permissions 时一般不走 CORS；万一发了预检，也只放行插件来源
        if self.path.startswith("/settings/") and len(self.headers.get_all("Origin", [])) > 1:
            return
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Page-Helper, X-Radar-Key")
            self.send_header("Access-Control-Allow-Methods", "POST")

    def _send(self, code, obj):
        settings = self.path.startswith("/settings/")
        body = json.dumps(obj, ensure_ascii=settings).encode()
        self.send_response(code)
        self._cors()
        if settings or self.path == "/health" or code == 401:
            self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        if backlinks_web.is_app(self.path):
            return backlinks_web.dispatch(self, VAR / "sem-backlinks.sqlite", lambda h: (classify(h) or (None,))[0])
        settings = self.path.startswith("/settings/")
        origin = self.headers.get("Origin", "")
        if settings and (len(self.headers.get_all("Origin", [])) > 1
                         or (origin and not origin.startswith("chrome-extension://"))):
            return self._send(403, {"error": "forbidden"})
        self.send_response(204)
        self._cors()
        if settings:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def do_GET(self):
        if backlinks_web.is_app(self.path):
            return backlinks_web.dispatch(self, VAR / "sem-backlinks.sqlite", lambda h: (classify(h) or (None,))[0])
        if self.path == "/health":
            return self._send(200, {"ok": True, "app": "keyword-site-radar", "version": runtime.VERSION,
                                    **getattr(self, "pairing_ids", {})})
        self._send(404, {"error": "not found"})

    def _settings_post(self):
        if len(self.headers.get_all("Origin", [])) > 1:
            return self._send(403, {"error": "forbidden"})
        route = self.path.rsplit("/", 1)[-1]
        if route not in ("state", "save", "check") or self.path != "/settings/api/" + route:
            return self._send(404, {"error": "not found"})
        lengths = self.headers.get_all("Content-Length", [])
        if (self.headers.defects or "Transfer-Encoding" in self.headers or len(lengths) != 1
                or not re.fullmatch("[0-9]+", lengths[0])):
            return self._send(400, {"error": "invalid", "message": "请求长度无效"})
        digits = lengths[0].lstrip("0") or "0"
        if len(digits) > len(str(SETTINGS_BODY_LIMIT)) or int(digits) > SETTINGS_BODY_LIMIT:
            return self._send(413, {"error": "too large"})
        size = int(digits)
        try:
            raw = self.rfile.read(size)
            req = json.loads(raw or b"{}")
            if len(raw) != size or not isinstance(req, dict) or (route == "state" and req):
                raise ValueError()
        except (OSError, ValueError, RecursionError):
            return self._send(400, {"error": "invalid", "message": "请求内容无效"})
        try:
            if route == "state":
                body = apiconfig.state()
            elif route == "save":
                body = apiconfig.save(req)
            else:
                body = apiconfig.check(req)
            status = 200
        except apiconfig.ConfigError as error:
            status, message = SETTINGS_ERRORS[error.code]
            body = {"error": error.code, "message": message}
            if error.field:
                body["field"] = error.field
        except Exception as error:
            print(f"settings {route}: {type(error).__name__}", file=sys.stderr)
            if route == "save":
                status, message = SETTINGS_ERRORS["save_failed"]
                body = {"error": "save_failed", "message": message}
            else:
                status, body = 500, {"error": "internal"}
        return self._send(status, body)

    def do_POST(self):
        if backlinks_web.is_app(self.path):
            return backlinks_web.dispatch(self, VAR / "sem-backlinks.sqlite", lambda h: (classify(h) or (None,))[0])
        origin = self.headers.get("Origin", "")
        if self.headers.get("X-Page-Helper") != "1" or \
                (origin and not origin.startswith("chrome-extension://")):
            return self._send(403, {"error": "forbidden"})
        if self.path.startswith("/settings/"):
            return self._settings_post()
        n = int(self.headers.get("Content-Length") or 0)
        limit = {"/snapshot/save": 64_000_000, "/webcafe/sync": 128_000_000}.get(self.path, 16_000_000)
        if n > limit:
            return self._send(413, {"error": "too large"})
        try:
            req = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self._send(400, {"error": "bad json"})
        if not isinstance(req, dict):
            return self._send(400, {"error": "bad json"})
        try:
            if self.path.startswith("/sem-backlinks/"):
                action = self.path.removeprefix("/sem-backlinks/")
                methods = {"start": "start", "page": "append", "verify": "verify", "get": "get", "runs": "runs", "rows": "query", "targets": "targets", "sites": "sites", "reusable": "mark_reusable"}
                if action not in methods and action != "dr4":
                    return self._send(404, {"error": "unknown backlink action"})
                global _sem_backlinks_store
                try:
                    with _db_lock:
                        store = _sem_backlinks_store
                        cold_verify = store is None and action == "verify"
                        if store is None:
                            def site_key(host):
                                result = classify(host)
                                return result[0] if result else None
                            store = sem_backlinks.Store(VAR / "sem-backlinks.sqlite", site_key, initialize=not cold_verify)
                            if not cold_verify:
                                _sem_backlinks_store = store
                        if cold_verify:
                            result = store.verify(req)
                    if not cold_verify:
                        if action == "dr4":
                            return self._send(200, ahrefs_dr.fill(store, req))
                        method = getattr(store, methods[action])
                        if action == "rows":
                            result = method(req, ratings_path=VAR / sem_backlinks.DR_CACHE_NAME)
                        else:
                            result = method(req.get("id") if action == "get" else req)
                    return self._send(200, result)
                except ValueError as error:
                    return self._send(400, {"error": str(error)})
            if self.path == "/trends/config":
                return self._send(200, {**trends.config(), "kdConfigured": apiconfig.dataforseo()["state"] == "ready"})
            if self.path == "/trends/kd":
                try:
                    return self._send(200, kd.lookup(req))
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
                except kd.KDError as e:
                    body = {"error": str(e), "kind": e.kind, "receipts": e.receipts,
                            "sharedReceipts": e.sharedReceipts, "costState": e.costState, "cost": e.cost}
                    if e.kind == "payment_required":
                        body["stop"] = e.kind
                    return self._send(200, body)
            if self.path == "/trends/analyze":
                return self._send(410, {"error": "已简化为关键词需求说明，请更新插件"})
            if self.path == "/trends/needs":
                try:
                    return self._send(200, trends.needs(req))
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
                except ai.AIError as e:
                    return self._send(200, {"error": str(e)})
            if self.path == "/normalize":
                return self._send(200, {"items": normalize(req.get("hosts") or [],
                                                           req.get("pageHost") or "")})
            if self.path == "/lookup":
                domains = [d for d in req.get("domains") or [] if isinstance(d, str)][:20]
                return self._send(200, {"results": lookup(domains, req.get("cachedOnly") is True, req.get("recheck") is True)})
            if self.path in ("/webcafe/sync", "/webcafe/state", "/webcafe/mark"):
                try:
                    return self._send(200, words.action(VAR, self.path.split('/')[-1], req))
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
            if self.path == "/webcafe/directions":
                try:
                    return self._send(200, ai.word_directions(req.get("items")))
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
                except ai.AIError as e:
                    return self._send(200, {"error": str(e)})
            if self.path.startswith("/competitor/"):
                try:
                    result = _competitors.action(self.path.removeprefix("/competitor/"),req)
                except (ValueError, KeyError, TypeError, AttributeError, OverflowError) as error:
                    reason = str(error) if type(error) is ValueError else '请检查项目是否存在及报表字段是否正确'
                    return self._send(200, {"error":reason})
                return self._send(200, result)
            if self.path.startswith("/watch/"):
                return self._send(200, _watch_api(self.path, req))
            if self.path == "/judge":
                # 关键词判定：品牌词（Trends 同时比去掉品牌后的词）
                conf = apiconfig.typesafe()
                if not conf["key"]:
                    reason = apiconfig.CONFIG_READ_ERRORS.get(conf["state"],
                        apiconfig.TYPESAFE_DISABLED if conf["state"] == "disabled" else "没配 TypeSafe key")
                    return self._send(200, {"results": {}, "disabled": reason})
                # 关键词原样（只合并多余空格）：拼写错误、大小写都不动，要看的是用户原始输入
                # 太长的（> 120 字）不判，也不截断：截断后的词跟侧边栏对不上，还会和同样开头的词撞
                items = [{"kw": kw, "host": str(it.get("host") or "")[:253]} for it in (req.get("items") or [])[:200]
                         if isinstance(it, dict) and 0 < len(kw := " ".join(str(it.get("kw") or "").split())) <= 120]
                return self._send(200, {"results": judge_cached(items, key=conf["key"])})
            if self.path == "/names/suggest":
                conf = ai.ccpa_settings()
                if conf["state"] != "ready" or not conf["suggest"]:
                    reason = apiconfig.CONFIG_READ_ERRORS.get(conf["state"],
                        apiconfig.GATEWAY_DISABLED if conf["state"] == "disabled" else "请在接口设置中填写模型网关地址、密钥和域名建议模型")
                    return self._send(200, {"domains": [], "disabled": reason})
                kw = " ".join(str(req.get("keyword") or "").lower().split())[:120]
                if not kw:
                    return self._send(400, {"error": "bad keyword"})
                try:
                    return self._send(200, {"domains": suggest_cached(kw, conf=conf)})
                except ai.AIError as e:  # 只有类别（HTTP 状态码 / 异常名），不带请求头
                    return self._send(200, {"domains": [], "error": str(e)})
            if self.path.startswith("/snapshot/"):
                try:
                    if self.path == "/snapshot/get":
                        if not isinstance(req.get("id"), int):
                            raise ValueError("bad id")
                        if "offset" in req or "limit" in req:
                            offset, limit = req.get("offset", 0), req.get("limit", 500)
                            if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 500:
                                raise ValueError("bad snapshot page")
                            page = snap_page(req["id"], offset, limit)
                            if page is None:
                                raise ValueError("snapshot not found")
                            return self._send(200, page)
                        return self._send(200, {"items": snap_get(req["id"])})
                    if self.path == "/snapshot/seen":
                        domains = [d for d in req.get("domains") or [] if isinstance(d, str) and len(d) <= 300][:3000]
                        seen, since = seen_mark(domains)
                        return self._send(200, {"seen": seen, "since": since})
                    kind, key, family = _snap_args(req)
                    if self.path == "/snapshot/list":
                        return self._send(200, snap_list(kind, key, family))
                    if self.path == "/snapshot/save":
                        if kind == "hotkd":
                            raise ValueError("legacy snapshot kind is read-only")
                        items, coverage = req.get("items"), req.get("coverage")
                        if not isinstance(items, list) or len(items) > 100000 or \
                                not all(isinstance(x, dict) for x in items):
                            raise ValueError("bad items")
                        label = str(req.get("label") or "")[:300]
                        ok_int = isinstance(coverage, int) and not isinstance(coverage, bool) and 0 <= coverage < 2**31
                        return self._send(200, {"id": snap_save(kind, key, family, label,
                                                                 coverage if ok_int else None, items)})
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
        except Exception as e:
            print(f"{self.path} 出错: {e!r}", file=sys.stderr)
            return self._send(500, {"error": "internal"})
        self._send(404, {"error": "not found"})


if __name__ == "__main__":
    raise SystemExit("请在源码根目录运行 python3 manage.py start，以便安全停止和重启服务。")

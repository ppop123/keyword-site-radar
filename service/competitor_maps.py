"""对标站独立的站点地图记录。仅手动读取公开地图，不读取网页、旧项目或分类设置。"""
from contextlib import closing
import fcntl
import json
from pathlib import Path
import re
import sqlite3
import threading
import time
from urllib.parse import urlsplit
import zlib

import runtime
import sitemap


_pending = threading.Lock()
_aborted = {}
_DB = "competitor-maps-v1.sqlite"
_LOCK = "competitor-maps.lock"
_UNFINISHED = "最近一次检查未完成，请重试。"


def _day():
    return time.strftime("%Y-%m-%d")


def _empty(day=None, error=""):
    return dict(day=day, base=None, n=None, added=None, removed=None, urls=[], removedUrls=[],
                relastmod=None, error=error)


def _site_url(url, domain):
    try:
        parts = urlsplit(url)
        return (parts.scheme in ("http", "https") and parts.username is None and not parts.port
                and "\\" not in url and not any(c.isspace() for c in url)
                and (parts.hostname == domain or (parts.hostname or "").endswith("." + domain)))
    except ValueError:
        return False


def _record(db, domain, day, result):
    urls = {u:m for u,m in result["urls"].items() if _site_url(u, domain)}
    if not urls:
        return _empty(day, "最近一次未读到有效网址。")
    probes = tuple("https://" + domain + "/" + name + ":" for name in ("robots.txt", "sitemap.xml", "sitemap_index.xml"))
    incomplete = result.get("truncated") or any(
        not (e.startswith(probes) and re.search(r": HTTPError: (?:HTTP Error )?(404|410)\b", e))
        for e in result.get("errors", []))
    previous = db.execute("SELECT day, urls FROM snapshots WHERE domain=? AND day<? ORDER BY day DESC LIMIT 1",
                          (domain, day)).fetchone()
    # 不完整的日期只留标记，绝不将缺失页面计作删除。失败重试保留当天已完成的快照。
    if incomplete:
        db.execute("INSERT OR IGNORE INTO snapshots VALUES (?,?,NULL)", (domain, day))
        return _empty(day, "本次站点地图未读完整，无法确认增删。")
    item = _empty(day)
    item["n"] = len(urls)
    if previous and previous[1] is None:
        item["error"] = "上次基线不完整，本次仅记录基线。"
    elif previous:
        diff = sitemap.diff(json.loads(zlib.decompress(previous[1])), urls)
        item.update(base=previous[0], added=len(diff["added"]), removed=len(diff["removed"]),
                    relastmod=len(diff["relastmod"]), urls=diff["added"][:30], removedUrls=diff["removed"][:30])
    packed = zlib.compress(json.dumps(urls, separators=(",", ":")).encode())
    db.execute("INSERT OR REPLACE INTO snapshots VALUES (?,?,?)", (domain, day, packed))
    return item


def _scan(domains, root, lock):
    day = _day()
    try:
        with closing(sqlite3.connect(root / _DB)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS snapshots(domain TEXT, day TEXT, urls BLOB, PRIMARY KEY(domain,day));
                CREATE TABLE IF NOT EXISTS latest(domain TEXT PRIMARY KEY, summary TEXT);
            """)
            # 新一轮开始先作废画面上的旧结果，中途退出也不能显示上次的数字。
            with db:
                db.executemany("INSERT OR REPLACE INTO latest VALUES (?,?)",
                               [(d, json.dumps(_empty(day, _UNFINISHED))) for d in domains])
            for d in domains:
                try:
                    result = sitemap.collect(d)
                except Exception:
                    item = _empty(day, "站点地图读取失败，请重试。")
                else:
                    item = _record(db, d, day, result)
                with db:
                    db.execute("UPDATE latest SET summary=? WHERE domain=?", (json.dumps(item), d))
                    db.execute("""DELETE FROM snapshots WHERE domain=? AND day NOT IN
                                  (SELECT day FROM snapshots WHERE domain=? ORDER BY day DESC LIMIT 2)""", (d, d))
                _aborted.pop((root, d), None)
    except (OSError, sqlite3.Error, ValueError, zlib.error):
        for d in domains:
            _aborted[root, d] = day
    finally:
        lock.close()
        _pending.release()


def _busy(root):
    if _pending.locked():
        return True
    try:
        with (root / _LOCK).open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except FileNotFoundError:
        return False
    except BlockingIOError:
        return True
    return False


def start(domains, *, root=None):
    root = Path(root or runtime.DATA_DIR)
    targets = list(dict.fromkeys(d for d in domains if re.fullmatch(r"(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{1,62}", d)))
    if not targets or not _pending.acquire(blocking=False):
        return {"started": False, "running": _busy(root)}
    lock = None
    try:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock = (root / _LOCK).open("ab")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        threading.Thread(target=_scan, args=(targets, root, lock), daemon=True).start()
    except Exception as error:
        if lock:
            lock.close()
        _pending.release()
        if isinstance(error, BlockingIOError):
            return {"started": False, "running": True}
        raise
    return {"started": True, "running": True}


def summaries(domains, *, root=None):
    root = Path(root or runtime.DATA_DIR)
    running = _busy(root)
    items = {d:_empty() for d in domains}
    path = root / _DB
    if items and path.is_file():
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as db:
            db.execute("BEGIN")
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='latest'").fetchone():
                for d in domains:
                    row = db.execute("SELECT summary FROM latest WHERE domain=?", (d,)).fetchone()
                    if row:
                        items[d] = json.loads(row[0])
    for d in domains:
        if (day := _aborted.get((root, d))):
            items[d] = _empty(day, _UNFINISHED)
    return {"running": running or _busy(root), "items": items}

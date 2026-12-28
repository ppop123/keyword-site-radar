"""按用户当前的外链查询补齐来源域名 DR4，评分与外链历史分开存储。"""
from contextlib import closing
from http.client import HTTPException
import hashlib
import ipaddress
import json
import sqlite3
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, build_opener

import apiconfig
import sem_backlinks
import backlink_analysis
from site_domains import without_www

ENDPOINT = 'https://api.ahrefs.com/v3/public/domain-rating-free'
BATCH = 1000
_lock = threading.Lock()


def fetch(domains, key):
    request = Request(ENDPOINT, data=json.dumps({'targets':domains, 'version':'dr4'}).encode(),
                      headers={'Content-Type':'application/json', 'Accept':'application/json'})
    request.add_unredirected_header('Authorization', 'Bearer ' + key)
    try:
        with build_opener(apiconfig.NoRedirect).open(request, timeout=18) as response:
            raw = response.read(1_000_001)
        records = json.loads(raw)['domain_rating']['targets']
        if len(raw) > 1_000_000 or not isinstance(records, list):
            raise ValueError()
    except HTTPError as exc:
        exc.close()
        if exc.code == 401:
            raise ValueError('Ahrefs 密钥无效，请在设置中检查') from None
        if exc.code == 403:
            raise ValueError('Ahrefs 拒绝查询（403），请检查密钥所属工作区的套餐和权限。已保留原评分。') from None
        if exc.code == 429:
            raise ValueError('Ahrefs 请求过于频繁，请稍后重试') from None
        raise ValueError(f'Ahrefs 查询失败（HTTP {exc.code}）') from None
    except (ValueError, TypeError, KeyError, RecursionError, HTTPException, OSError):
        raise ValueError('未能读取 Ahrefs 评分，请检查网络和接口设置') from None
    requested, scores = set(domains), {}
    for row in records:
        if not isinstance(row, dict):
            continue
        try:
            domain = sem_backlinks.host(row.get('target'))
        except ValueError:
            continue
        score = row.get('domain_rating')
        if type(score) not in (int, float) or not 0 <= score <= 100:
            continue
        if domain in requested:
            scores[domain] = score
        else:
            alias = without_www(domain)
            if alias in requested:
                scores.setdefault(alias, score)  # 精确返回优先，包括 0 分
    return scores


def _save(path, scores):
    # 旧版离线缓存可能没有时间列。更新分数和分页版本必须在同一事务中完成。
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS ratings(domain TEXT PRIMARY KEY, score REAL NOT NULL, fetchedAt INTEGER)')
        db.execute('CREATE TABLE IF NOT EXISTS metadata(revision TEXT NOT NULL)')
        if 'fetchedAt' not in {r[1] for r in db.execute('PRAGMA table_info(ratings)')}:
            db.execute('ALTER TABLE ratings ADD COLUMN fetchedAt INTEGER')
        now = time.time_ns()
        db.executemany('INSERT OR REPLACE INTO ratings(domain,score,fetchedAt) VALUES (?,?,?)',
                       [(d,s,now) for d,s in scores.items()])
        digest = hashlib.sha256()
        for row in db.execute('SELECT domain,score FROM ratings ORDER BY domain'):
            digest.update(json.dumps(row).encode())
        db.execute('DELETE FROM metadata')
        db.execute('INSERT INTO metadata VALUES (?)', (digest.hexdigest(),))


def _eligible(site):
    try:
        ipaddress.ip_address(site)
    except ValueError:
        return sem_backlinks.host(site) == site
    return False


def fill(store, req):
    if req.keys() - {'domain','sourceSite','sourceUrl','runId','through','onlyReusable','reusableRevision','after'} - backlink_analysis.FILTER_KEYS:
        raise ValueError('外链查询范围无效')
    reusable = req.get('onlyReusable', False)
    if type(reusable) is not bool:
        raise ValueError('可复用筛选无效')
    after = req.get('after','')
    if not isinstance(after, str) or (after and not _eligible(after)):
        raise ValueError('DR4 批次无效')
    if not _lock.acquire(blocking=False):
        raise ValueError('正在补齐 DR4，请稍后刷新')
    try:
        path = store.path.with_name(sem_backlinks.DR_CACHE_NAME)
        cte, args, _ = store._unique(req, reusable)
        with store.db(read_only=True) as db:
            sql = 'SELECT DISTINCT sourceSite FROM '
            cache_clause = ''
            cache_args = []
            if path.is_file():
                db.execute('ATTACH DATABASE ? AS cache', (path.resolve().as_uri() + '?mode=ro',))
                # 历史导入记录没有查询时间，只对有时间戳的记录判断过期。
                recent = ''
                if 'fetchedAt' in {r[1] for r in db.execute('PRAGMA cache.table_info(ratings)')}:
                    recent = 'AND (r.fetchedAt IS NULL OR r.fetchedAt>=?)'
                    cache_args.append(time.time_ns() - 7 * 86400 * 10**9)
                cache_clause = f""" WHERE NOT EXISTS (SELECT 1 FROM cache.ratings r WHERE r.domain=sourceSite
                          AND typeof(r.score) IN ('integer','real') AND r.score BETWEEN 0 AND 100 {recent})"""
            db.execute('BEGIN')
            if reusable and req.get('reusableRevision') != store.marker_revision(db):
                raise ValueError('可复用标记已更新，请刷新后重试')
            if req.keys() & backlink_analysis.FILTER_KEYS:
                cte, _, _ = backlink_analysis.analyze(db,store.channels,req,cte,args)
                sql += 'channel_rows'
            else:
                sql += 'unique_rows'
            missing = [r[0] for r in db.execute(cte+sql+cache_clause+' ORDER BY sourceSite',args+cache_args) if _eligible(r[0])]
        # 未返回评分的域名仍是未知值，下一批从上次尝试的位置继续。
        remaining = [site for site in missing if site > after]
        batch = remaining[:BATCH]
        scores = {}
        if batch:
            with apiconfig.ahrefs_lock:
                conf = apiconfig.ahrefs()
                if conf['state'] == 'config_error':
                    raise ValueError(apiconfig.CONFIG_READ_ERRORS['config_error'])
                if not conf['key']:
                    raise ValueError('请在「设置」里启用 Ahrefs DR4 并保存密钥，然后再点「补齐 DR4」')
                scores = fetch(batch, conf['key'])
        if scores:
            _save(path, scores)
        result = {'updated':len(scores), 'missing':len(missing)-len(scores), 'queried':len(batch)}
        if len(remaining) > BATCH:
            result['nextAfter'] = batch[-1]
        return result
    except sqlite3.Error:
        raise ValueError('读写本机 DR4 缓存失败，外链记录仍保留') from None
    finally:
        _lock.release()

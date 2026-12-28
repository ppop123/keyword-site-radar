"""Loopback Web adapter. Reads never initialize the native library or its schema."""
import datetime as dt
import hashlib
import json
import re
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote, urlsplit

import sem_backlinks
import words
import word_volumes

WORD_API = ('/app/api/words/list', '/app/api/words/mark')
STATIC = {
    '/app/pairing.js': ('pairing.js', 'text/javascript; charset=utf-8'),
    '/app/words': ('words.html', 'text/html; charset=utf-8'),
    '/app/words.js': ('words.js', 'text/javascript; charset=utf-8'),
    '/app/words.css': ('words.css', 'text/css; charset=utf-8'),
    '/app/': ('index.html', 'text/html; charset=utf-8'),
    '/app/app.css': ('app.css', 'text/css; charset=utf-8'),
    '/app/app.js': ('app.js', 'text/javascript; charset=utf-8'),
}
PREFIX = '/app/api/backlinks/'
ACTIONS = ('rows', 'sites', 'targets', 'reusable-pages', 'mark')
BODY_LIMIT = 65536
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
       "img-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'; "
       "object-src 'none'; frame-ancestors 'none'")
ROW_FIELDS = ('sourceUrl', 'sourceSite', 'sourceTitle', 'pageAs', 'anchorText',
              'firstSeenDate', 'firstSeenTs', 'firstSeenText', 'targetUrl', 'reusable', 'sourceDr')
PAGE_FIELDS = {'offset', 'limit', 'through', 'reusableRevision'}
STALE_MARKERS = '可复用标记已更新，请刷新后重试'
STALE_DR = 'DR4 已更新，请刷新后重试'


class Stale(ValueError):
    pass


def is_app(path):
    # 编码或绝对形式的伪装请求也进入隔离边界，但只有原样白名单路径能通过。
    try:
        candidate = unquote(urlsplit(path).path)
    except ValueError:
        return path.startswith('/app')
    return candidate == '/app' or candidate.startswith('/app/')


def revision(db):
    rows = db.execute('SELECT sourceUrl,createdAt FROM reusable_sources ORDER BY sourceUrl')
    return hashlib.sha256(json.dumps([tuple(r) for r in rows], ensure_ascii=False).encode()).hexdigest()


class WebStore(sem_backlinks.Store):
    def __init__(self, path, site_key, *, write=False):
        super().__init__(path, site_key, initialize=False)
        self.write = write

    @contextmanager
    def db(self, *, read_only=False):
        # rw 不创建数据库，也允许 SQLite 管理既有 WAL 的临时侧文件。
        # 读取连接由 query_only 禁止数据/结构写入；只有 mark 能执行原生写事务。
        db = sqlite3.connect(self.path.resolve().as_uri() + '?mode=rw', uri=True, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        if not self.write or read_only:
            db.execute('PRAGMA query_only=ON')
        try:
            with db:
                yield db
        finally:
            db.close()


def validate(action, req, store):
    allowed = ({'sourceUrl', 'reusable', 'reusableRevision', 'restoreCreatedAt'} if action == 'mark' else PAGE_FIELDS |
               ({'domain', 'sourceSite', 'sourceUrl', 'onlyReusable', 'firstSeenOrder', 'drOrder', 'drRevision'} if action == 'rows'
                else {'minDomains'} if action == 'sites' else set()))
    if not isinstance(req, dict) or set(req) - allowed:
        raise ValueError('请求字段无效')
    out = dict(req)
    if 'reusableRevision' in req and (not isinstance(req['reusableRevision'], str)
            or not re.fullmatch('[a-f0-9]{64}', req['reusableRevision'])):
        raise ValueError('标记版本无效')
    if action == 'mark':
        if not {'sourceUrl', 'reusable', 'reusableRevision'} <= set(req) or type(req['reusable']) is not bool:
            raise ValueError('标记字段无效')
        if sem_backlinks.clean_url(req['sourceUrl']) != req['sourceUrl']:
            raise ValueError('请使用原样的来源页面网址')
        if 'restoreCreatedAt' in req:
            value = req['restoreCreatedAt']
            if (not req['reusable'] or not isinstance(value, str)
                    or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00', value)):
                raise ValueError('原标记时间无效')
            dt.datetime.fromisoformat(value)
        return out
    out['offset'] = sem_backlinks.integer(req.get('offset', 0), 0, 100000000, '偏移')
    out['limit'] = sem_backlinks.integer(req.get('limit', 100), 1, 1000, '每次数量')
    if 'through' in req:
        sem_backlinks.integer(req['through'], 0, 9223372036854775807, '读取范围')
    if ('through' in req) != ('reusableRevision' in req):
        raise ValueError('读取范围与标记版本必须一起提供')
    for key, normalize in [('domain', store.domain), ('sourceSite', store.site),
                           ('sourceUrl', sem_backlinks.clean_url)]:
        if key in req:
            if not sem_backlinks.text(req[key], 8192, key).strip():
                raise ValueError('查询条件不能为空')
            out[key] = normalize(req[key])
    if 'onlyReusable' in req and type(req['onlyReusable']) is not bool:
        raise ValueError('可复用筛选无效')
    if 'firstSeenOrder' in req and req['firstSeenOrder'] not in ('asc', 'desc'):
        raise ValueError('首次发现日期排序无效')
    if 'drOrder' in req and req['drOrder'] not in ('asc', 'desc'):
        raise ValueError('DR4 排序无效')
    if 'drRevision' in req and (not isinstance(req['drRevision'], str)
            or not re.fullmatch(r'0|[a-f0-9]{64}', req['drRevision'])):
        raise ValueError('DR4 排序版本无效')
    if 'minDomains' in req:
        sem_backlinks.integer(req['minDomains'], 1, 1000, '目标域名数')
    return out


def read_library(store, action, req):
    with store.db(read_only=True) as db:
        db.execute('BEGIN')
        through = req.get('through')
        if through is None:
            through = db.execute('SELECT COALESCE(MAX(rowid),0) FROM observations').fetchone()[0]
        marker_revision = revision(db)
        if req.get('reusableRevision', marker_revision) != marker_revision:
            raise Stale(STALE_MARKERS)
        pinned = {**req, 'through': through, 'reusableRevision': marker_revision}
        cte, args, _ = store._unique({'through': through}, False)
        counts = db.execute(cte + '''SELECT COUNT(*) links, COUNT(DISTINCT reportDomain) targets,
            COUNT(DISTINCT sourceSite) sites FROM unique_rows''', args).fetchone()
        common = {'through': through, 'reusableRevision': marker_revision,
                  'counts': {'links': counts['links'], 'targetSites': counts['targets'], 'sourceSites': counts['sites']}}
        if action == 'targets':
            total = counts['targets']
            items = [dict(r) for r in db.execute(cte + '''SELECT reportDomain targetDomain,COUNT(*) linkCount
                FROM unique_rows GROUP BY reportDomain ORDER BY reportDomain LIMIT ? OFFSET ?''',
                [*args, req['limit'], req['offset']])]
            meta = db.execute('SELECT COUNT(*) n,MAX(updatedAt) latest FROM captures').fetchone()
            captures = [dict(r) for r in db.execute('''SELECT domain targetDomain,createdAt,updatedAt,
                savedPages,totalPages,rowCount,state FROM captures ORDER BY seq DESC LIMIT 100''')]
            common['diagnostics'] = {'captureCount': meta['n'], 'latestUpdatedAt': meta['latest'], 'captures': captures}
        elif action == 'reusable-pages':
            grouped = cte + ''' , reusable_pages AS (
                SELECT u.sourceUrl,MIN(u.sourceSite) sourceSite,COUNT(*) linkCount,
                GROUP_CONCAT(DISTINCT u.reportDomain) domains,r.createdAt markedAt
                FROM unique_rows u JOIN reusable_sources r ON r.sourceUrl=u.sourceUrl GROUP BY u.sourceUrl) '''
            total = db.execute(grouped + 'SELECT COUNT(*) FROM reusable_pages', args).fetchone()[0]
            items = []
            for row in db.execute(grouped + 'SELECT * FROM reusable_pages ORDER BY markedAt DESC,sourceUrl LIMIT ? OFFSET ?',
                                  [*args, req['limit'], req['offset']]):
                item = dict(row)
                item['targetDomains'] = sorted(item.pop('domains').split(','))
                items.append(item)
        elif action == 'sites':
            # 沿用原生 sites 的分组与排序，在计数、标记版本所在的快照内完成。
            minimum = req.get('minDomains', 1)
            total = db.execute(cte + '''SELECT COUNT(*) FROM (
                SELECT sourceSite FROM unique_rows GROUP BY sourceSite
                HAVING COUNT(DISTINCT reportDomain) >= ?)''', [*args, minimum]).fetchone()[0]
            rows = db.execute(cte + '''SELECT sourceSite, COUNT(DISTINCT reportDomain) d,
                GROUP_CONCAT(DISTINCT reportDomain) dl, COUNT(*) links, COUNT(DISTINCT sourceUrl) pages,
                COUNT(DISTINCT CASE WHEN reusable THEN sourceUrl END) rp
                FROM unique_rows GROUP BY sourceSite HAVING COUNT(DISTINCT reportDomain) >= ?
                ORDER BY d DESC, links DESC, sourceSite ASC LIMIT ? OFFSET ?''',
                [*args, minimum, req['limit'], req['offset']])
            items = [{'sourceSite': row['sourceSite'], 'targetDomainCount': row['d'],
                      'targetDomains': sorted(row['dl'].split(',')), 'linkCount': row['links'],
                      'sourcePageCount': row['pages'], 'reusablePageCount': row['rp']} for row in rows]
        if action in ('targets', 'reusable-pages', 'sites'):
            return {**common, 'items': items, 'total': total, 'offset': req['offset']}

    # 原生查询另开连接；先释放计数事务，避免阻塞写者提交后又等待它释放新读者。
    if action == 'rows':
        try:
            result = store.query(pinned, ratings_path=store.path.with_name(sem_backlinks.DR_CACHE_NAME))
        except ValueError as exc:
            if str(exc) in (STALE_MARKERS, STALE_DR):
                raise Stale(str(exc)) from exc
            raise
        if result['reusableRevision'] != marker_revision:
            raise Stale(STALE_MARKERS)
        # 显式字段映射，不泄露原生 reportUrl、采集 ID 或无关 SQLite 字段。
        items = [{**{k: row[k] for k in ROW_FIELDS}, 'targetDomain': row['reportDomain']}
                 for row in result['items']]
        return {**common, 'items': items, 'total': result['total'], 'offset': req['offset'],
                'drRevision': result['drRevision']}


def mark_page(store, req):
    url, enabled = req['sourceUrl'], req['reusable']
    with store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        if revision(db) != req['reusableRevision']:
            raise Stale(STALE_MARKERS)
        if not db.execute('SELECT 1 FROM observations WHERE sourceUrl=? LIMIT 1', (url,)).fetchone():
            raise ValueError('找不到这个来源页面的采集记录')
        existing = db.execute('SELECT createdAt FROM reusable_sources WHERE sourceUrl=?', (url,)).fetchone()
        old = existing['createdAt'] if existing else None
        changed = enabled != (existing is not None)
        if changed:
            if enabled:
                created = req.get('restoreCreatedAt') or dt.datetime.now(dt.timezone.utc).isoformat(timespec='microseconds')
                db.execute('INSERT INTO reusable_sources VALUES(?,?)', (url, created))
            else:
                db.execute('DELETE FROM reusable_sources WHERE sourceUrl=?', (url,))
        new_revision = revision(db)
    return {'sourceUrl': url, 'reusable': enabled, 'changed': changed,
            'oldCreatedAt': old, 'reusableRevision': new_revision}


def api(path, site_key, action, req):
    store = WebStore(path, site_key, write=action == 'mark')
    req = validate(action, req, store)
    if not store.path.exists():
        if action == 'mark':
            raise ValueError('本机还没有保存这个来源页面')
        empty_revision = hashlib.sha256(b'[]').hexdigest()
        if req.get('reusableRevision', empty_revision) != empty_revision or req.get('through', 0) != 0:
            raise Stale('外链库已变化，请刷新后重试')
        if req.get('drRevision', '0') != '0':
            raise Stale(STALE_DR)
        return {'items': [], 'total': 0, 'offset': req['offset'], 'through': 0,
                'reusableRevision': empty_revision, 'counts': {'links': 0, 'targetSites': 0, 'sourceSites': 0},
                **({'drRevision': '0'} if action == 'rows' else {}),
                'diagnostics': {'captureCount': 0, 'latestUpdatedAt': None, 'captures': []}}
    if action == 'mark':
        return mark_page(store, req)
    return read_library(store, action, req)


def send(handler, code, body, content_type='application/json; charset=utf-8', location=None):
    if not isinstance(body, bytes):
        body = json.dumps(body, ensure_ascii=False).encode()
    handler.send_response(code)
    handler.send_header('Content-Type', content_type)
    handler.send_header('Content-Length', str(len(body)))
    handler.send_header('Cache-Control', 'no-store, no-cache, max-age=0')
    handler.send_header('Content-Security-Policy', CSP)
    handler.send_header('X-Content-Type-Options', 'nosniff')
    handler.send_header('Referrer-Policy', 'no-referrer')
    if location:
        handler.send_header('Location', location)
    handler.end_headers()
    handler.wfile.write(body)


def single(handler, name, expected):
    return handler.headers.get_all(name, []) == [expected]


def object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('请求含重复字段')
        result[key] = value
    return result


def dispatch(handler, path, site_key):
    def error(code, message):
        return send(handler, code, {'error': message})
    # 信任监听端口，不信任请求提供的 Host 或绝对 URL。
    authority = '127.0.0.1:' + str(handler.server.server_address[1])
    origin = 'http://' + authority
    raw_target = handler.requestline.split()[1]
    if (handler.headers.defects or not single(handler, 'Host', authority)
            or handler.path != raw_target
            or handler.headers.get_all('Origin', []) not in ([], [origin])):
        return error(403, '请求来源不受允许')
    if handler.path not in (*STATIC, *WORD_API, '/app', *(PREFIX + a for a in ACTIONS)):
        return error(403, '请求路径不受允许')
    if handler.command == 'GET':
        if handler.path == '/app':
            return send(handler, 302, b'', location='/app/')
        if handler.path not in STATIC:
            return error(405, '此接口只接受 POST')
        name, mime = STATIC[handler.path]
        try:
            body = (Path(__file__).parent / 'web' / name).read_bytes()
        except OSError:
            return error(500, '无法读取页面资源')
        return send(handler, 200, body, mime)
    if handler.command != 'POST':
        return error(403, '请求方法不受允许')
    if handler.path not in WORD_API and handler.path not in (PREFIX + a for a in ACTIONS):
        return error(405, '此路径只接受 GET')
    if (not single(handler, 'Origin', origin) or not single(handler, 'X-Page-Helper-Web', '1')
            or not single(handler, 'Content-Type', 'application/json')):
        return error(403, '请求来源或请求头不受允许')
    lengths = handler.headers.get_all('Content-Length', [])
    if ('Transfer-Encoding' in handler.headers or len(lengths) != 1
            or not re.fullmatch('[0-9]+', lengths[0])):
        return error(400, '请求长度无效')
    digits = lengths[0].lstrip('0') or '0'
    if len(digits) > len(str(BODY_LIMIT)) or int(digits) > BODY_LIMIT:
        return error(413, '请求过大')
    try:
        handler.connection.settimeout(5)
        raw = handler.rfile.read(int(digits))
        if len(raw) != int(digits):
            raise ValueError('请求不完整')
        req = json.loads(raw, object_pairs_hook=object_pairs)
    except (OSError, ValueError, RecursionError):
        return error(400, '请求内容无效')
    try:
        if handler.path in WORD_API:
            if not isinstance(req, dict) or 'changes' in req:
                raise ValueError('网页仅支持单词标记')
            result = words.action(path.parent, handler.path.rsplit('/', 1)[1], req)
            if handler.path.endswith('/list'):
                result.update(word_volumes.cached(path.parent, req))
            return send(handler, 200, result)
        result = api(path, site_key, handler.path[len(PREFIX):], req)
    except Stale as exc:
        return error(409, str(exc))
    except ValueError as exc:
        return error(400, str(exc))
    except Exception:
        if handler.path in WORD_API:
            return error(500, '无法读写本机词表')
        return error(500, '无法完成外链操作，请重试；若刚提交了标记，请刷新核实状态')
    return send(handler, 200, result)

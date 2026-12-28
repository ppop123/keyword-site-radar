"""Semrush 页面采集的本地历史。独立文件，不迁移或清理旧数据库。"""
import datetime as dt
import hashlib
import json
import ipaddress
import re
import sqlite3
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit, unquote
import backlink_analysis


def host(value):
    if not isinstance(value, str) or len(value) > 8192:
        raise ValueError('请输入有效域名或网址')
    try:
        try:
            return ipaddress.ip_address(value.strip()).compressed
        except ValueError:
            pass
        parsed = urlsplit(value.strip() if '://' in value else 'https://' + value.strip())
        name = (parsed.hostname or '').rstrip('.').lower().encode('idna').decode()
        if parsed.username or parsed.password:
            raise ValueError()
        try:
            return ipaddress.ip_address(name).compressed
        except ValueError:
            pass
        if not re.fullmatch(r'(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)+[a-z0-9-]+', name):
            raise ValueError()
        return name
    except (ValueError, UnicodeError):
        raise ValueError('请输入有效域名或网址') from None


def clean_url(value):
    host(value)
    p = urlsplit(value)
    if p.scheme not in ('http', 'https') or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError('链接必须是有效的 http 或 https 网址')
    try:
        p.port
    except ValueError:
        raise ValueError('网址端口无效') from None
    # 不把查询串解析后重编码：%20、+、空参数等都可能由来源网站作不同解释。
    base, marker, fragment = value.partition('#')
    if '?' not in base:
        return value
    prefix, query = base.split('?', 1)
    parts = [part for part in query.split('&') if unquote(part.split('=',1)[0]) != '__gmitm']
    return prefix + ('?'+'&'.join(parts) if parts else '') + (marker+fragment if marker else '')



def report_url(value):
    url = clean_url(value)
    p = urlsplit(url)
    pairs = parse_qsl(p.query, keep_blank_values=True)
    if len({k for k,v in pairs}) != len(pairs):
        raise ValueError('报表含重复筛选参数，请刷新报表后重试')
    params = dict(pairs)
    if p.scheme != 'https' or p.hostname != 'sem.3ue.co' or p.path != '/analytics/backlinks/backlinks/' or params.get('searchType') != 'domain':
        raise ValueError('请打开 Semrush 域名外链报表')
    domain = host(params.get('q', ''))
    params['q'] = domain
    for key in ('page', 'offset'):
        params.pop(key, None)
    return urlunsplit((p.scheme, p.netloc, p.path, urlencode(sorted(params.items())), '')), domain


def integer(value, low, high, label):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(label + '无效')
    return value


def text(value, limit, label):
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError(label + '无效')
    return value


FIELDS = ('pageAs', 'sourceTitle', 'sourceUrl', 'sourceHost', 'sourceSite', 'anchorText',
          'targetUrl', 'targetHost', 'targetSite', 'redirectUrl', 'redirectCode',
          'firstSeenTs', 'firstSeenDate', 'firstSeenText')
DR_CACHE_NAME = "ahrefs-dr4.sqlite"
INPUT_FIELDS = set(FIELDS) - {'sourceHost', 'sourceSite', 'targetHost', 'targetSite'}


class Store:
    def __init__(self, path, site_key, *, initialize=True):
        self.path = Path(path)
        self.site_key = site_key
        self.channels = backlink_analysis.Channels(self.path)
        if not initialize:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.db() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS captures (
                  seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, domain TEXT NOT NULL,
                  url TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
                  totalPages INTEGER NOT NULL, totalRows INTEGER NOT NULL, pageSize INTEGER NOT NULL, savedPages INTEGER NOT NULL DEFAULT 0,
                  revision INTEGER NOT NULL DEFAULT 0, rowCount INTEGER NOT NULL DEFAULT 0,
                  state TEXT NOT NULL DEFAULT 'paused');
                CREATE INDEX IF NOT EXISTS capture_domain ON captures(domain, seq);
                CREATE TABLE IF NOT EXISTS pages (
                  capture TEXT NOT NULL REFERENCES captures(id), page INTEGER NOT NULL,
                  digest TEXT NOT NULL, PRIMARY KEY(capture,page));
                CREATE TABLE IF NOT EXISTS observations (
                  capture TEXT NOT NULL REFERENCES captures(id), ordinal INTEGER NOT NULL,
                  page INTEGER NOT NULL, linkKey TEXT NOT NULL,
                  pageAs INTEGER, sourceTitle TEXT NOT NULL, sourceUrl TEXT NOT NULL,
                  sourceHost TEXT NOT NULL, sourceSite TEXT NOT NULL, anchorText TEXT NOT NULL,
                  targetUrl TEXT NOT NULL, targetHost TEXT NOT NULL, targetSite TEXT NOT NULL,
                  redirectUrl TEXT NOT NULL, redirectCode INTEGER, firstSeenTs INTEGER,
                  firstSeenDate TEXT NOT NULL, firstSeenText TEXT NOT NULL, capturedAt TEXT NOT NULL,
                  PRIMARY KEY(capture,ordinal));
                CREATE INDEX IF NOT EXISTS observation_source ON observations(sourceSite,sourceUrl);
                CREATE INDEX IF NOT EXISTS observation_page ON observations(sourceUrl);
                CREATE INDEX IF NOT EXISTS observation_link ON observations(linkKey,capture);
                CREATE TABLE IF NOT EXISTS reusable_sources (
                  sourceUrl TEXT PRIMARY KEY, createdAt TEXT NOT NULL);
            ''')

    @contextmanager
    def db(self, *, read_only=False):
        if read_only and not self.path.is_file():
            raise ValueError('找不到这次采集记录')
        location = self.path.resolve().as_uri() + '?mode=ro' if read_only else self.path
        db = sqlite3.connect(location, timeout=10, uri=read_only)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            with db:
                yield db
        finally:
            db.close()

    def site(self, value):
        name = host(value)
        return self.site_key(name) or name

    def domain(self, value):
        result = self.site_key(host(value))
        if not result:
            raise ValueError('域名后缀无效')
        return result

    @staticmethod
    def meta(row):
        if row is None:
            raise ValueError('找不到这次采集记录')
        out = dict(row)
        out.pop('seq', None)
        return out

    def get(self, capture):
        capture = text(capture, 64, '采集 ID')
        with self.db() as db:
            return self.meta(db.execute('SELECT * FROM captures WHERE id=?', (capture,)).fetchone())

    def start(self, req):
        url, domain = report_url(req.get('url'))
        pages = integer(req.get('totalPages'), 1, 100000, '总页数')
        count = integer(req.get('totalRows'), 0, 100000000, '结果总数')
        size = integer(req.get('pageSize'), 1, 1000, '每页条数')
        if pages != max(1, (count + size - 1) // size):
            raise ValueError('结果总数与总页数不一致')
        now = dt.datetime.now(dt.timezone.utc).isoformat(timespec='microseconds')
        capture = uuid.uuid4().hex
        with self.db() as db:
            db.execute('INSERT INTO captures(id,domain,url,createdAt,updatedAt,totalPages,totalRows,pageSize) VALUES(?,?,?,?,?,?,?,?)',
                       (capture, self.domain(domain), url, now, now, pages, count, size))
        return self.get(capture)

    def row(self, raw, domain):
        if not isinstance(raw, dict) or set(raw) - INPUT_FIELDS:
            raise ValueError('外链字段无效')
        out = {}
        out['pageAs'] = None if raw.get('pageAs') is None else integer(raw['pageAs'], 0, 100, '页面 AS')
        for field, size in [('sourceTitle', 10000), ('anchorText', 10000), ('firstSeenText', 300)]:
            out[field] = text(raw.get(field, ''), size, field)
        for prefix in ('source', 'target'):
            out[prefix+'Url'] = clean_url(raw.get(prefix+'Url'))
            out[prefix+'Host'] = host(out[prefix+'Url'])
            out[prefix+'Site'] = self.site(out[prefix+'Url'])
        if out['targetSite'] != domain:
            raise ValueError('目标网址与采集域名不一致，已暂停')
        out['redirectUrl'] = clean_url(raw['redirectUrl']) if raw.get('redirectUrl') else ''
        out['redirectCode'] = None if raw.get('redirectCode') is None else integer(raw['redirectCode'], 100, 599, '跳转状态')
        out['firstSeenTs'] = None if raw.get('firstSeenTs') is None else integer(raw['firstSeenTs'], 0, 32503680000, '首次发现时间')
        date = raw.get('firstSeenDate', '')
        if not isinstance(date, str):
            raise ValueError('首次发现日期无效')
        if date:
            try:
                if dt.date.fromisoformat(date).isoformat() != date:
                    raise ValueError()
            except ValueError:
                raise ValueError('首次发现日期无效') from None
        if out['firstSeenTs'] is not None and not date:
            raise ValueError('首次发现时间缺少页面日期')
        out['firstSeenDate'] = dt.datetime.fromtimestamp(out['firstSeenTs'],dt.timezone.utc).date().isoformat() if out['firstSeenTs'] is not None else date
        return out

    def append(self, req):
        if type(req.get('discoverEntries', False)) is not bool:
            raise ValueError('入口查找选项无效')
        capture = text(req.get('id'), 64, '采集 ID')
        page = integer(req.get('page'), 1, 100000, '页码')
        revision = integer(req.get('revision'), 0, 100000, '进度版本')
        pages = integer(req.get('totalPages'), 1, 100000, '总页数')
        integer(req.get('totalRows'),0,100000000,'结果总数')
        integer(req.get('pageSize'),1,1000,'每页条数')
        integer(req.get('rangeStart'),0,100000000,'本页起点')
        integer(req.get('rangeEnd'),0,100000000,'本页终点')
        url, _ = report_url(req.get('url'))
        raw = req.get('rows')
        if not isinstance(raw, list) or len(raw) > 1000 or (not raw and pages > 1):
            raise ValueError('本页没有可保存的外链，已暂停')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            run = self.meta(db.execute('SELECT * FROM captures WHERE id=?', (capture,)).fetchone())
            if url != run['url'] or pages != run['totalPages'] or req.get('totalRows') != run['totalRows'] or req.get('pageSize') != run['pageSize']:
                raise ValueError('报表筛选或总页数变化，请重新采集；已有数据保留')
            start = (page-1)*run['pageSize']+1 if run['totalRows'] else 0
            end = min(page*run['pageSize'],run['totalRows'])
            if req.get('rangeStart') != start or req.get('rangeEnd') != end or len(raw) != end-start+(1 if end else 0):
                raise ValueError('本页数据未加载完整，已暂停，未推进断点')
            rows = [self.row(r, run['domain']) for r in raw]
            fingerprint = [{k:v for k,v in row.items() if k not in ('firstSeenText', 'firstSeenDate')} for row in rows]
            serialized = json.dumps(fingerprint, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
            digest = hashlib.sha256(serialized.encode()).hexdigest()
            old = db.execute('SELECT digest FROM pages WHERE capture=? AND page=?', (capture, page)).fetchone()
            if old:
                if old['digest'] != digest:
                    raise ValueError('已保存页面的数据已变化，请重新采集；已有数据保留')
                return run
            if revision != run['revision'] or page != run['savedPages'] + 1 or page > pages:
                raise ValueError('采集进度发生冲突，请刷新后继续')
            observed = dt.datetime.now(dt.timezone.utc).isoformat(timespec='microseconds')
            for i, row in enumerate(rows, run['rowCount']):
                key = hashlib.sha256(json.dumps([row[k] for k in ('sourceUrl','targetUrl','anchorText','redirectUrl')],
                                               ensure_ascii=False).encode()).hexdigest()
                values = (capture, i, page, key, *(row[k] for k in FIELDS), observed)
                db.execute('INSERT INTO observations VALUES(' + ','.join('?' for _ in values) + ')', values)
            db.execute('INSERT INTO pages VALUES(?,?,?)', (capture, page, digest))
            db.execute('UPDATE captures SET savedPages=?,revision=revision+1,rowCount=rowCount+?,state=?,updatedAt=? WHERE id=?',
                       (page, len(rows), 'complete' if page == pages else 'paused',
                        observed, capture))
            saved = self.meta(db.execute('SELECT * FROM captures WHERE id=?', (capture,)).fetchone())
        # 整批最后一页提交成功后才找入口。入口补充不参与断点事务。
        if saved['state']=='complete' and req.get('discoverEntries') and saved['rowCount']:
            try:
                self.find_entries({'runId': capture})
            except (sqlite3.Error, ValueError, RuntimeError):
                saved['entryWarning'] = '自动查找入口未启动，可在外链列表重试。'
        return saved

    def entry_status(self, req):
        _, pending, _, generation = self.channels.snapshot()
        return {'pending':len(pending), 'generation':generation}

    def find_entries(self, req):
        if set(req) == {'domain','through'}:
            cte, args, _ = self._unique(req, False, completed=True)
            with self.db(read_only=True) as db:
                return self.channels.start(backlink_analysis.candidate_rows(db,cte,args))
        if set(req) != {'runId'}:
            raise ValueError('请选择已完成的采集记录')
        run = self.get(req['runId'])
        if run['state'] != 'complete':
            raise ValueError('请完成采集后再找入口')
        with self.db(read_only=True) as db:
            rows = db.execute('''SELECT sourceSite,sourceHost,sourceUrl,sourceTitle,anchorText
                               FROM observations WHERE capture=? ORDER BY ordinal''',(run['id'],))
            return self.channels.start(rows)

    def verify(self, req):
        """续采只核对已存页的来源集合；源站改选链接时也不重写旧观测。"""
        capture = text(req.get('id'),64,'采集 ID')
        page = integer(req.get('page'),1,100000,'页码')
        revision = integer(req.get('revision'),0,100000,'进度版本')
        url, _ = report_url(req.get('url'))
        for field, low, high in [('totalPages',1,100000),('totalRows',0,100000000),
                                 ('pageSize',1,1000),('rangeStart',0,100000000),('rangeEnd',0,100000000)]:
            integer(req.get(field),low,high,field)
        raw = req.get('rows')
        if not isinstance(raw,list) or len(raw)>1000:
            raise ValueError('本页数据无效')
        with self.db(read_only=True) as db:
            db.execute('BEGIN')
            run = self.meta(db.execute('SELECT * FROM captures WHERE id=?',(capture,)).fetchone())
            if revision!=run['revision'] or page!=run['savedPages']:
                raise ValueError('采集进度已变化，请刷新后继续')
            if url!=run['url'] or any(req[k]!=run[k] for k in ('totalPages','totalRows','pageSize')):
                raise ValueError('报表筛选或总数已变化，请重新采集；已有数据保留')
            start=(page-1)*run['pageSize']+1 if run['totalRows'] else 0
            end=min(page*run['pageSize'],run['totalRows'])
            if req['rangeStart']!=start or req['rangeEnd']!=end or len(raw)!=end-start+(1 if end else 0):
                raise ValueError('本页数据未加载完整，已暂停')
            rows=[self.row(row,run['domain']) for row in raw]
            saved=[r[0] for r in db.execute('SELECT sourceUrl FROM observations WHERE capture=? AND page=?',(capture,page))]
            if sorted(saved)!=sorted(row['sourceUrl'] for row in rows):
                raise ValueError('已保存页的来源已变化，请重新采集；已有数据保留')
            return run

    def _domain_filter(self, req, column):
        if 'domainMatch' not in req:
            if 'domain' in req:
                return column+'=?', [self.domain(text(req['domain'],8192,'域名'))]
            return '', []
        if req['domainMatch'] != 'contains' or 'domain' not in req:
            raise ValueError('域名匹配条件无效')

        fragment = text(req['domain'],8192,'域名').strip().lower()
        if not re.fullmatch(r'[a-z0-9_.-]{1,253}', fragment) or not any(c.isalnum() for c in fragment):
            try:
                name = host(fragment)
            except ValueError:
                raise ValueError('请输入域名或域名片段') from None
            if len(name) > 253:
                raise ValueError('域名过长')
            fragment = (self.site_key(name) or name) if '/' in fragment else name
        return f'instr({column}, ?) > 0', [fragment]

    def targets(self, req):
        query = text(req.get('query', ''), 8192, '域名片段').strip()
        predicate, args = self._domain_filter({'domain': query, 'domainMatch': 'contains'}, 'domain') if query else ('', [])
        where = 'rowCount>0' + (' AND ' + predicate if predicate else '')
        with self.db(read_only=True) as db:
            domains = db.execute('SELECT DISTINCT domain FROM captures WHERE ' + where + ' ORDER BY domain', args)
            return {'items': [row['domain'] for row in domains]}

    def runs(self, req):
        offset = integer(req.get('offset', 0), 0, 100000000, '偏移')
        limit = integer(req.get('limit', 100), 1, 1000, '每次数量')
        predicate, args = self._domain_filter(req, 'domain')
        if 'reportUrl' in req:
            url, _ = report_url(req['reportUrl'])
            predicate = predicate+' AND url=?' if predicate else 'url=?'
            args.append(url)
        where = ' WHERE '+predicate if predicate else ''
        with self.db() as db:
            total = db.execute('SELECT COUNT(*) FROM captures'+where, args).fetchone()[0]
            rows = db.execute('SELECT * FROM captures'+where+' ORDER BY seq DESC LIMIT ? OFFSET ?', [*args,limit,offset])
            return {'items':[self.meta(r) for r in rows], 'total':total}

    def mark_reusable(self, req):
        url = clean_url(req.get('sourceUrl'))
        enabled = req.get('reusable')
        if type(enabled) is not bool:
            raise ValueError('可复用标记无效')
        with self.db() as db:
            if not db.execute('SELECT 1 FROM observations WHERE sourceUrl=? LIMIT 1',(url,)).fetchone():
                raise ValueError('找不到这个来源页面的采集记录')
            if enabled:
                db.execute('INSERT OR IGNORE INTO reusable_sources VALUES(?,?)',
                           (url,dt.datetime.now(dt.timezone.utc).isoformat(timespec='microseconds')))
            else:
                db.execute('DELETE FROM reusable_sources WHERE sourceUrl=?',(url,))
        return {'sourceUrl':url,'reusable':enabled}

    def _unique(self, req, only_reusable, *, completed=False):
        predicate, args = self._domain_filter(req, 'c.domain')
        terms = [predicate] if predicate else []
        if completed:
            terms.append("c.state='complete'")
        reusable = 'EXISTS(SELECT 1 FROM reusable_sources r WHERE r.sourceUrl=o.sourceUrl)'
        if only_reusable:
            terms.append(reusable)
        for key, column, normalize in [('sourceSite','o.sourceSite',self.site),
                                       ('sourceUrl','o.sourceUrl',clean_url), ('runId','o.capture',lambda v: text(v,64,'采集 ID'))]:
            if key in req:
                if not text(req[key],8192,key).strip():
                    raise ValueError('查询条件不能为空')
                terms.append(column+'=?')
                args.append(normalize(req[key]))
        through = req.get('through')
        if through is not None:
            through = integer(through, 0, 9223372036854775807, '导出范围')
        else:
            with self.db() as db:
                through = db.execute('SELECT COALESCE(MAX(rowid),0) FROM observations').fetchone()[0]
        terms.append('o.rowid<=?')
        args.append(through)
        where = ' WHERE ' + ' AND '.join(terms)
        # 原始观测不改写；聚合仅选择同一链接最新的一条，并保留观测次数和范围。
        partition = 'o.capture,o.ordinal' if req.get('runId') else 'c.domain,o.linkKey'
        cte = f'''WITH matched AS (
          SELECT o.*, c.domain reportDomain,c.state,c.url reportUrl,c.seq,{reusable} reusable,
            ROW_NUMBER() OVER(PARTITION BY {partition} ORDER BY o.capturedAt DESC,c.seq DESC,o.ordinal DESC) rn,
            COUNT(*) OVER(PARTITION BY {partition}) captureCount,
            MIN(o.capturedAt) OVER(PARTITION BY {partition}) firstCollectedAt,
            MAX(o.capturedAt) OVER(PARTITION BY {partition}) lastCollectedAt
          FROM observations o JOIN captures c ON c.id=o.capture{where}
        ), unique_rows AS (SELECT * FROM matched WHERE rn=1) '''
        return cte, args, through

    @staticmethod
    def marker_revision(db):
        markers = db.execute('SELECT sourceUrl,createdAt FROM reusable_sources ORDER BY sourceUrl').fetchall()
        return hashlib.sha256(json.dumps([tuple(r) for r in markers],ensure_ascii=False).encode()).hexdigest()

    def query(self, req, *, ratings_path=None):
        with_dr = ratings_path is not None or 'drOrder' in req or 'drRevision' in req
        try:
            return self._query(req, ratings_path, with_dr)
        except sqlite3.Error:
            if ratings_path is None:
                raise
            # DR4 只影响展示。缓存不可读时仍能查外链；已固定的排序版本会提示刷新。
            return self._query(req, None, with_dr)

    def _query(self, req, ratings_path, with_dr):
        offset = integer(req.get('offset', 0), 0, 100000000, '偏移')
        limit = integer(req.get('limit', 100), 1, 1000, '每次数量')
        order = req.get('firstSeenOrder','')
        if 'firstSeenOrder' in req and order not in ('asc','desc'):
            raise ValueError('首次发现日期排序无效')
        only_reusable = req.get('onlyReusable',False)
        if type(only_reusable) is not bool:
            raise ValueError('可复用筛选无效')
        revision = req.get('reusableRevision')
        if 'reusableRevision' in req and (not isinstance(revision,str) or not re.fullmatch(r'[a-f0-9]{64}',revision)):
            raise ValueError('可复用标记版本无效')
        ordering = f"(firstSeenDate='') ASC,firstSeenDate {order.upper()},seq DESC,ordinal" if order else 'seq DESC,ordinal'
        dr_order = req.get('drOrder')
        dr_pin = req.get('drRevision')
        if 'drOrder' in req and dr_order not in ('asc', 'desc'):
            raise ValueError('DR4 排序无效')
        if 'drRevision' in req and (not isinstance(dr_pin, str)
                                    or not re.fullmatch(r'0|[0-9a-f]{64}', dr_pin)):
            raise ValueError('DR4 排序版本无效')
        cte, args, through = self._unique(req, only_reusable)
        with self.db(read_only=True) as db:
            has_ratings = ratings_path is not None and ratings_path.is_file()
            if has_ratings:
                db.execute('ATTACH DATABASE ? AS dr_cache', (ratings_path.resolve().as_uri() + '?mode=ro',))
            db.execute('BEGIN')
            dr_revision = '0'
            if has_ratings:
                metadata = db.execute('SELECT revision FROM dr_cache.metadata').fetchone()
                if not metadata or not isinstance(metadata[0], str) or not re.fullmatch(r'[0-9a-f]{64}', metadata[0]):
                    raise sqlite3.DatabaseError('Invalid DR4 cache revision')
                dr_revision = metadata[0]
            if dr_pin is not None and dr_pin != dr_revision:
                raise ValueError('DR4 已更新，请刷新后重试')
            if dr_order:
                ordering = f'(sourceDr IS NULL) ASC,sourceDr {dr_order.upper()},seq DESC,ordinal'
            # 标记可变；同一批导出若遇到改动就停止，避免分页边界移动后漏行。
            marker_revision = self.marker_revision(db)
            if revision is not None and revision != marker_revision:
                raise ValueError('可复用标记已更新，请刷新后重试')
            analysis = None
            table = 'unique_rows'
            if req.keys() & backlink_analysis.FILTER_KEYS:
                # 暂停批次仍可查看，补查只针对已完成批次。先筛完成状态再去重。
                complete_scope = None
                if req.get('domain') and not only_reusable and not req.get('runId'):
                    complete_scope = self._unique({**req, 'through': through},False,completed=True)[:2]
                cte, selected, analysis = backlink_analysis.analyze(db,self.channels,req,cte,args,complete_scope)
                table = 'channel_rows'
            total, domains = db.execute(cte+f'SELECT COUNT(*),COUNT(DISTINCT reportDomain) FROM {table}', args).fetchone()
            select = f'SELECT * FROM {table}'
            if has_ratings:
                timed = 'fetchedAt' in {r[1] for r in db.execute('PRAGMA dr_cache.table_info(ratings)')}
                stamp = ("CASE WHEN typeof(dr.fetchedAt)='integer' AND dr.fetchedAt>0 "
                         "THEN dr.fetchedAt/1000000 END") if timed else 'NULL'
                select = (f"SELECT u.*,{stamp} AS sourceDrAt,CASE WHEN typeof(dr.score) IN ('integer','real') "
                          f'AND dr.score BETWEEN 0 AND 100 THEN dr.score END AS sourceDr FROM {table} u '
                          'LEFT JOIN dr_cache.ratings dr ON dr.domain=u.sourceSite')
            elif with_dr:
                select = f'SELECT *,NULL AS sourceDr FROM {table}'
            rows = db.execute(cte + select + f' ORDER BY {ordering} LIMIT ? OFFSET ?', [*args,limit,offset])
            items = [{k:v for k,v in dict(row).items() if k not in ('seq','rn','linkKey')} for row in rows]
            for item in items:
                item['reusable'] = bool(item['reusable'])
            if analysis:
                backlink_analysis.enrich(db,items,through,selected)
        return {'items':items, 'total':total, 'sourceDomainCount':domains, 'offset':offset, 'through':through,
                **({'analysis':analysis} if analysis else {}),
                'reusableRevision':marker_revision, **({'drRevision':dr_revision} if with_dr else {})}

    def sites(self, req):
        offset = integer(req.get('offset', 0), 0, 100000000, '偏移')
        limit = integer(req.get('limit', 100), 1, 1000, '每次数量')
        minimum = integer(req.get('minDomains', 1), 1, 1000, '目标域名数')
        cte, args, through = self._unique({'through': req['through']} if 'through' in req else {}, False)
        with self.db() as db:
            db.execute('BEGIN')
            total = db.execute(cte+'''SELECT COUNT(*) FROM (
              SELECT sourceSite FROM unique_rows GROUP BY sourceSite
              HAVING COUNT(DISTINCT reportDomain) >= ?)''', [*args,minimum]).fetchone()[0]
            rows = db.execute(cte+'''SELECT sourceSite, COUNT(DISTINCT reportDomain) d,
              GROUP_CONCAT(DISTINCT reportDomain) dl, COUNT(*) links, COUNT(DISTINCT sourceUrl) pages,
              COUNT(DISTINCT CASE WHEN reusable THEN sourceUrl END) rp
              FROM unique_rows GROUP BY sourceSite HAVING COUNT(DISTINCT reportDomain) >= ?
              ORDER BY d DESC, links DESC, sourceSite ASC LIMIT ? OFFSET ?''', [*args,minimum,limit,offset])
            items = [{'sourceSite':row['sourceSite'], 'targetDomainCount':int(row['d']),
                      'targetDomains':sorted(row['dl'].split(',')), 'linkCount':int(row['links']),
                      'sourcePageCount':int(row['pages']), 'reusablePageCount':int(row['rp'])} for row in rows]
        return {'items':items, 'total':int(total), 'offset':offset, 'through':through}

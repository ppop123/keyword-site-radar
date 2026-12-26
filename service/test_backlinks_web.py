"""Real Handler on an ephemeral loopback port; only synthetic, temporary SQLite."""
import hashlib
import http.client
import json
from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import backlinks_web
import sem_backlinks
import server


def sample(index=0, domain='one-example.com', **changes):
    return dict(sourceUrl=f'https://blog.directory-example.com/post{index}?a=x%20y&flag#part',
                sourceTitle='=1+1 <script>never run</script>', anchorText=' \t@command',
                targetUrl=f'https://{domain}/?a=x+y&flag=', pageAs=0,
                firstSeenTs=None, firstSeenDate='2026-12-04', firstSeenText='2 天前', **changes)


class BacklinksWebTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='backlinks-web-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.path = self.root / 'sem-backlinks.sqlite'
        server._load_psl()
        self.store = sem_backlinks.Store(self.path, lambda h: (server.classify(h) or (h,))[0])
        for name, value in [('VAR', self.root), ('_sem_backlinks_store', None)]:
            mocked = patch.object(server, name, value)
            mocked.start(); self.addCleanup(mocked.stop)
        quiet = patch.object(server.Handler, 'log_message', lambda *a: None)
        quiet.start(); self.addCleanup(quiet.stop)
        self.start_http()
        self.addCleanup(self.stop_http)

    def test_words_conditional_read_and_rapid_marks(self):
        import words
        snap = dict(at=123, items=[dict(kw='word',dir='工具',tags=[],groups=[],gpts=1)])
        words.action(self.root, 'sync', snap)
        first = words.action(self.root, 'list', {})
        check = {'revision':first['revision']}
        with patch.object(words, '_read', wraps=words._read) as read:
            words.action(self.root,'mark',{'kw':'word','mark':'favorite'})
            self.assertEqual(words.action(self.root,'state',{})['at'],123)
            same = words.action(self.root,'list',check)
            self.assertNotIn('items',same)
            self.assertEqual(same['marks'],{'word':'favorite'})
            self.assertNotIn(self.root/'words.json',[c.args[0] for c in read.call_args_list])
        # 同一批方向纠正也须让网页拿到最新快照。
        words.action(self.root,'sync',dict(at=123,items=[dict(snap['items'][0],dir='AI')]))
        self.assertEqual(words.action(self.root,'list',check)['items'][0]['dir'],'AI')

    def test_mark_versions_and_stale_archive(self):
        import words
        def sync(at, heat, archived=False):
            row = dict(kw='w',dir='工具',tags=[],groups=[],gpts=heat,points=[[1 if archived else at,heat]],archived=archived)
            return words.action(self.root,'sync',dict(at=at,items=[row]))
        sync(1,10)
        sync(2,20)
        snap=sync(3,10,True)
        item=words.action(self.root,'list',{})['items'][0]
        self.assertEqual((item['gpts'],item['points'],item['archived']),(20,[[1,10],[2,20]],True))
        self.assertEqual(sync(3,10,True)['revision'],snap['revision'])
        words.action(self.root,'mark',dict(kw='w',mark='ignored'))
        op=dict(kw='w',mark='favorite',id='offline',version=0)
        result=words.action(self.root,'mark',dict(changes=[op]))
        self.assertEqual(result['marks'],{'w':'ignored'})
        self.assertEqual(result['conflicts'],['w'])
        self.assertEqual(words.action(self.root,'mark',dict(changes=[op]))['conflicts'],['w'])
        version=result['versions']['w']
        cleared=words.action(self.root,'mark',dict(kw='w',mark='',version=version))
        self.assertGreater(cleared['versions']['w'],version)
        self.assertEqual(words.action(self.root,'mark',dict(kw='w',mark='favorite',version=version))['marks'],{})

    def test_lost_mark_response_then_undo(self):
        import words
        row = dict(kw='w',dir='AI',rawDir='AI',tags=[],groups=[],gpts=1,points=[[1,1]])
        words.action(self.root,'sync',dict(at=1,items=[row]))
        def mark(op, version, value, after=None):
            change = dict(kw='w',mark=value,id=op,version=version,after=after or [])
            return words.action(self.root,'mark',dict(changes=[change]))
        mark('first',0,'favorite')
        self.assertEqual(mark('undo',0,'',['first'])['marks'],{})
        mark('again',2,'favorite')
        words.action(self.root,'mark',dict(kw='w',mark='ignored'))
        self.assertEqual(mark('late',2,'',['again'])['marks'],{'w':'ignored'})
        words.action(self.root,'sync',dict(at=2,items=[dict(row,archived=True,dir='游戏')]))
        self.assertEqual(words.action(self.root,'list',{})['items'][0]['dir'],'游戏')
        words.action(self.root,'sync',dict(at=3,items=[dict(row,archived=True)]))
        self.assertEqual(words.action(self.root,'list',{})['items'][0]['dir'],'游戏')

    def test_word_library(self):
        before = self.path.read_bytes()
        api = '/app/api/words/'
        ext = [('Host', self.host), ('X-Page-Helper', '1'), ('Content-Type', 'application/json')]
        def send(path, data, headers=None, status=200):
            code, _, raw = self.request(path=path, body=json.dumps(data).encode(), headers=headers)
            self.assertEqual(code, status, raw)
            return json.loads(raw)
        self.assertEqual(send(api+'list', {})['items'], [])
        snap = dict(at=1700000000000, items=[dict(kw='abc', gpts=3, dir='工具', groups=['新词'], tags=[],
                                                   points=[[1699000000000, 1],[1700000000000,3]])])
        send('/webcafe/sync', snap, ext)
        send('/webcafe/sync', dict(snap,at=snap['at']-1,items=[dict(snap['items'][0],kw='late')]), ext)
        self.assertEqual(send(api+'list', {})['items'][0]['kw'], 'abc')
        send(api+'mark', dict(kw='abc', mark='favorite'))
        self.assertEqual(send('/webcafe/state', {}, ext)['marks'], {'abc':'favorite'})
        send('/webcafe/mark', dict(kw='abc', mark='ignored'), ext)
        self.assertEqual(send(api+'list', {})['marks'], {'abc':'ignored'})
        batch = {'changes': [dict(kw='unavailable',mark='ignored',id='bad'),
                             dict(kw='abc',mark='favorite',id='keep')]}
        # 早期回执按词记录，模拟上次已写入、响应丢失后升级重试。
        flags = self.root / 'word-marks.json'
        flags.write_text(json.dumps({'marks':{'abc':'ignored'},'receipts':{'abc':'keep'}}))
        replay = send('/webcafe/mark', batch, ext)
        self.assertEqual(replay['accepted'], ['abc'])
        self.assertEqual(replay['marks'], {'abc':'ignored'})
        send(api+'mark', dict(kw='abc', mark=''))
        self.assertEqual(send('/webcafe/mark', batch, ext)['marks'], {})
        second = {'changes': [dict(kw='abc',mark='ignored',id='profile-b')]}
        send('/webcafe/mark', second, ext)
        self.assertEqual(send('/webcafe/mark', batch, ext)['marks'], {'abc':'ignored'})
        fresh = dict(kw='other',gpts=6,groups=['新词'],tags=[])
        send('/webcafe/sync',dict(at=snap['at']+1,items=[fresh]),ext)
        rows = send(api+'list', {})['items']
        self.assertTrue(rows[1]['archived'])
        self.assertEqual(rows[1]['points'],snap['items'][0]['points'])
        send('/webcafe/sync',dict(at=snap['at']+2,items=[dict(fresh,kw='abc')]),ext)
        self.assertEqual(len(send(api+'list',{})['items'][0]['points']),3)
        send(api+'mark', batch, status=400)
        send(api+'mark', dict(kw='abc', mark='invalid'), status=400)
        send(api+'mark', dict(kw='abc', mark=''), ext, 403)
        send('/webcafe/sync', dict(snap,items=[{'kw':'bad','gpts':'xyz'}]), ext, 400)
        self.assertEqual(self.request('GET','/app/words',b'',[('Host',self.host)])[0],200)
        self.assertEqual(self.path.read_bytes(), before)

    def start_http(self):
        self.http = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.thread = threading.Thread(target=self.http.serve_forever, kwargs={'poll_interval': .05}, daemon=True)
        self.thread.start()
        self.host = '127.0.0.1:' + str(self.http.server_port)
        self.origin = 'http://' + self.host

    def stop_http(self):
        self.http.shutdown(); self.http.server_close(); self.thread.join(timeout=5)
        self.assertFalse(self.thread.is_alive())

    def save(self, domain='one-example.com', rows=None):
        rows = [sample(domain=domain)] if rows is None else rows
        run = self.store.start({'url': 'https://sem.3ue.co/analytics/backlinks/backlinks/?searchType=domain&q=' + domain + '&private=do-not-return',
                                'totalPages': 1, 'totalRows': len(rows), 'pageSize': max(1, len(rows))})
        return self.store.append({**run, 'page': 1, 'rangeStart': 1 if rows else 0,
                                  'rangeEnd': len(rows), 'rows': rows})

    def headers(self):
        return [('Host', self.host), ('Origin', self.origin),
                ('X-Page-Helper-Web', '1'), ('Content-Type', 'application/json')]

    def request(self, method='POST', path='/app/api/backlinks/rows', body=b'{}', headers=None):
        headers = self.headers() if headers is None else headers
        if not any(k.lower() == 'content-length' for k, _ in headers) and method == 'POST':
            headers = [*headers, ('Content-Length', str(len(body)))]
        connection = http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=7)
        try:
            connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            for key, value in headers:
                connection.putheader(key, value)
            connection.endheaders(body)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def post(self, action, req=None, code=200):
        status, headers, raw = self.request(path=backlinks_web.PREFIX + action, body=json.dumps(req or {}).encode())
        self.assertEqual(status, code, raw)
        self.assertNotIn('Access-Control-Allow-Origin', headers)
        self.assertIn('no-store', headers['Cache-Control'])
        return json.loads(raw)

    def mark(self, url, reusable):
        current = self.post('targets')['reusableRevision']
        return self.post('mark', {'sourceUrl': url, 'reusable': reusable,
                                  'reusableRevision': current})

    @staticmethod
    def pin(result):
        return {k: result[k] for k in ('through', 'reusableRevision')}

    def history(self):
        with self.store.db(read_only=True) as db:
            return {name: [tuple(r) for r in db.execute('SELECT * FROM ' + name + ' ORDER BY rowid')]
                    for name in ('captures', 'pages', 'observations', 'sqlite_master')}

    def test_static_exact_map_gate_and_framing(self):
        for path, mime in [('/app/', 'text/html'), ('/app/app.js', 'text/javascript'), ('/app/app.css', 'text/css')]:
            code, headers, body = self.request('GET', path, b'', [('Host', self.host)])
            self.assertEqual(code, 200)
            self.assertTrue(headers['Content-Type'].startswith(mime))
            self.assertIn('no-store', headers['Cache-Control'])
            self.assertIn("frame-ancestors 'none'", headers['Content-Security-Policy'])
            self.assertIn("connect-src 'self'", headers['Content-Security-Policy'])
            self.assertNotIn('Access-Control-Allow-Origin', headers)
            self.assertTrue(body)
        code, headers, _ = self.request('GET', '/app', b'', [('Host', self.host)])
        self.assertEqual((code, headers['Location']), (302, '/app/'))
        html = self.request('GET', '/app/', b'', [('Host', self.host)])[2].decode()
        self.assertIn('本机外链库', html)
        self.assertIn('id="refresh"', html)
        self.assertNotIn('snapshot.js', html)
        self.assertNotIn('fixture.js', html)
        for path in ('/app/snapshot.js', '/app/fixture.js', '/app/../server.py', '/app/%2e%2e/server.py',
                     '/%61pp/', '/app%2fapp.js', '/app/?x=1', '//app/', self.origin + '/app/'):
            with self.subTest(path=path):
                self.assertEqual(self.request('GET', path, b'', [('Host', self.host)])[0], 403)

    def test_required_headers_are_exact_unambiguous_and_bound_to_listener(self):
        self.save()
        for key in ('Host', 'Origin', 'X-Page-Helper-Web', 'Content-Type'):
            for replacement in ([], [(key, 'foreign')], [(key, dict(self.headers())[key])] * 2):
                headers = [(k, v) for k, v in self.headers() if k != key] + replacement
                with self.subTest(key=key, replacement=replacement):
                    self.assertEqual(self.request(headers=headers)[0], 403)
        for authority in ('localhost:' + str(self.http.server_port), '127.0.0.1:18793',
                          self.host + '.evil-example.com', self.host + ', ' + self.host):
            if authority == self.host:
                continue
            self.assertEqual(self.request(headers=[(k, v) for k, v in self.headers() if k not in ('Host', 'Origin')]
                                          + [('Host', authority), ('Origin', 'http://' + authority)])[0], 403)
        for origins in ([('Origin', 'https://evil-example.com')], [('Origin', self.origin)] * 2,
                        [('Origin', 'chrome-extension://fixture')]):
            code, headers, _ = self.request('GET', '/app/', b'', [('Host', self.host), *origins])
            self.assertEqual(code, 403)
            self.assertNotIn('Access-Control-Allow-Origin', headers)
        for method, path, code in [('OPTIONS', '/app/api/backlinks/rows', 403),
                                   ('GET', '/app/api/backlinks/rows', 405),
                                   ('POST', '/app/', 405), ('POST', '/app/api/backlinks/not-found', 403)]:
            self.assertEqual(self.request(method, path)[0], code)

    def test_bad_lengths_json_and_field_boundaries_never_write(self):
        self.save()
        before = self.history()
        for extra, code in [([('Content-Length', '2'), ('Content-Length', '2')], 400),
                            ([('Content-Length', '-1')], 400), ([('Content-Length', '65537')], 413),
                            ([('Content-Length', '2'), ('Transfer-Encoding', 'chunked')], 400)]:
            self.assertEqual(self.request(headers=self.headers() + extra)[0], code)
        for body in (b'', b'[]', b'null', b'{', b'{"limit":1,"limit":2}', b'{"limit":NaN}'):
            self.assertEqual(self.request(body=body)[0], 400)
        for req in ({'limit': True}, {'limit': 1001}, {'offset': -1}, {'firstSeenOrder': []},
                    {'sourceUrl': 'javascript:alert(1)'}, {'sourceSite': ''}, {'reportUrl': 'secret'},
                    {'through': 1}, {'onlyReusable': 1}):
            self.post('rows', req, 400)
        current = self.post('targets')['reusableRevision']
        self.post('mark', {'sourceUrl': sample()['sourceUrl'], 'reusable': True}, 400)
        self.post('mark', {'sourceUrl': sample()['sourceUrl'], 'reusable': True, 'reusableRevision': 'invalid'}, 400)
        self.post('mark', {'sourceUrl': sample()['sourceUrl'], 'reusable': 'yes', 'reusableRevision': current}, 400)
        self.post('mark', {'sourceUrl': 'https://directory-example.com/missing', 'reusable': True,
                          'reusableRevision': current}, 400)
        self.assertEqual(self.history(), before)

    def test_live_save_after_initial_load_and_native_dedup_counts(self):
        self.request('GET', '/app/', b'', [('Host', self.host)])
        self.assertEqual(self.post('rows')['total'], 0)
        initial = self.save()
        self.save(rows=[dict(sample(), pageAs=57)])
        self.save('two-example.com')
        self.save('empty-example.com', [])
        before = self.history()
        inventory = self.post('targets')
        self.assertEqual(inventory['items'], [{'targetDomain': 'one-example.com', 'linkCount': 1}, {'targetDomain': 'two-example.com', 'linkCount': 1}])
        self.assertEqual(inventory['counts'], {'links': 2, 'sourceSites': 1, 'targetSites': 2})
        self.assertEqual(inventory['diagnostics']['captureCount'], 4)
        native = self.store.query({})
        rows = self.post('rows')
        self.assertEqual(rows['total'], native['total'])
        self.assertEqual(self.post('rows', {'domain': 'one-example.com'})['items'][0]['pageAs'], 57)
        self.assertEqual(self.store.query({'runId': initial['id']})['items'][0]['pageAs'], 0)
        self.assertEqual(self.post('sites')['items'], self.store.sites({})['items'])
        self.assertEqual(self.post('sites', {'minDomains': 2})['total'], 1)
        for action in ('rows', 'sites', 'targets', 'reusable-pages'):
            body = json.dumps(self.post(action))
            for forbidden in ('reportUrl', 'private=do-not-return', str(self.root), 'linkKey', 'digest'):
                self.assertNotIn(forbidden, body)
        self.assertEqual(self.history(), before)

    def test_exact_mark_remove_shared_plugin_restart_and_history(self):
        urls = ['https://directory-example.com/page?a=x%20y&flag', 'https://directory-example.com/page?a=x+y&flag=',
                'https://directory-example.com/page#part?a=x+y&flag=']
        self.save(rows=[dict(sample(i), sourceUrl=url) for i, url in enumerate(urls)])
        self.save('two-example.com', [dict(sample(domain='two-example.com'), sourceUrl=urls[0])])
        before = self.history()
        self.mark(urls[0], True)
        pages = self.post('reusable-pages')
        self.assertEqual(pages['total'], 1)
        self.assertEqual(pages['items'][0]['linkCount'], 2)
        self.assertEqual(pages['items'][0]['targetDomains'], ['one-example.com', 'two-example.com'])
        marked_at = pages['items'][0]['markedAt']
        self.mark(urls[0], True)
        self.assertEqual(self.post('reusable-pages')['items'][0]['markedAt'], marked_at)
        self.assertEqual(self.post('rows', {'sourceUrl': urls[0]})['total'], 2)
        self.assertEqual(self.post('rows', {'sourceUrl': urls[1], 'onlyReusable': True})['total'], 0)
        self.stop_http(); self.start_http()
        self.store = sem_backlinks.Store(self.path, self.store.site_key, initialize=False)
        self.assertEqual(self.post('reusable-pages')['items'][0]['markedAt'], marked_at)
        legacy = [('Host', self.host), ('X-Page-Helper', '1'), ('Origin', 'chrome-extension://fixture')]
        status, headers, raw = self.request(path='/sem-backlinks/rows', headers=legacy)
        self.assertEqual(status, 200, raw)
        self.assertEqual(headers['Access-Control-Allow-Origin'], 'chrome-extension://fixture')
        self.assertEqual(sum(r['reusable'] for r in json.loads(raw)['items']), 2)
        self.store.mark_reusable({'sourceUrl': urls[1], 'reusable': True})
        self.assertEqual(self.post('reusable-pages')['total'], 2)
        self.mark(urls[0], False)
        self.assertEqual(self.post('rows', {'onlyReusable': True})['total'], 1)
        # 撤销取消标记也走同一个持久事务。
        self.mark(urls[0], True)
        self.assertEqual(self.post('reusable-pages')['total'], 2)
        self.assertEqual(self.history(), before)

    def test_legacy_guard_health_and_cors_unchanged(self):
        self.save()
        for action in ('rows', 'sites', 'reusable'):
            code, _, _ = self.request(path='/sem-backlinks/' + action,
                                      headers=self.headers() + [('X-Page-Helper', '1')])
            self.assertEqual(code, 403)
        headers = [('Host', self.host), ('Origin', 'chrome-extension://fixture'), ('X-Page-Helper', '1')]
        self.assertEqual(self.request(path='/sem-backlinks/rows', headers=headers)[0], 200)
        code, response, _ = self.request('OPTIONS', '/sem-backlinks/rows', b'', headers)
        self.assertEqual((code, response['Access-Control-Allow-Origin']), (204, 'chrome-extension://fixture'))
        self.assertEqual(self.request('GET', '/health', b'', [('Host', self.host)])[0], 200)

    def test_pages_export_pin_dates_and_marker_revision_for_every_list(self):
        self.save(rows=[dict(sample(i), firstSeenDate='' if i == 10 else '2026-01-01' if i % 2 else '2026-12-04') for i in range(1000)])
        self.save(rows=[sample(i) for i in range(1000, 1003)])
        first = self.post('rows', {'limit': 1000, 'firstSeenOrder': 'asc'})
        self.save('new-example.com')
        second = self.post('rows', {'offset': 1000, 'limit': 1000, 'firstSeenOrder': 'asc', **self.pin(first)})
        combined = first['items'] + second['items']
        self.assertEqual(len(combined), 1003)
        self.assertEqual(len({r['sourceUrl'] for r in combined}), 1003)
        self.assertEqual(combined[-1]['firstSeenDate'], '')
        self.assertEqual(combined[0]['firstSeenDate'], '2026-01-01')
        self.assertEqual(second['counts']['targetSites'], 1)
        self.assertEqual(self.post('targets')['total'], 2)
        self.mark(sample()['sourceUrl'], True)
        for action in ('rows', 'sites', 'targets', 'reusable-pages'):
            self.post(action, self.pin(first), 409)

    def test_sites_grouping_counts_and_revision_share_one_wal_snapshot(self):
        self.save()
        initial = self.post('sites')
        with self.store.db() as db:
            db.execute('PRAGMA journal_mode=WAL')
        native_revision = backlinks_web.revision
        reads = []

        def changing(db):
            self.assertTrue(db.in_transaction)
            reads.append(db)
            if len(reads) == 1:
                value = native_revision(db)
                self.store.mark_reusable({'sourceUrl': sample()['sourceUrl'], 'reusable': True})
                self.save('new-example.com', [sample(1, 'new-example.com')])
                return value
            # 旧实现的两侧版本检查会漏掉中间出现过的标记。
            self.store.mark_reusable({'sourceUrl': sample()['sourceUrl'], 'reusable': False})
            return native_revision(db)

        with patch.object(backlinks_web, 'revision', changing):
            result = self.post('sites')
        self.assertEqual(len(reads), 1)
        self.assertEqual(result, initial)
        self.assertEqual(result['items'][0]['reusablePageCount'], 0)
        self.assertEqual(self.post('sites')['items'][0]['reusablePageCount'], 1)
        self.assertEqual(self.post('sites')['counts']['links'], 2)

    def test_counter_transaction_closes_before_native_rows_and_collection(self):
        self.save()
        first = self.post('targets')
        native_db = backlinks_web.WebStore.db
        native_query = sem_backlinks.Store.query
        active = []

        @contextmanager
        def tracked_db(store, *, read_only=False):
            with native_db(store, read_only=read_only) as db:
                active.append(db)
                try:
                    yield db
                finally:
                    active.remove(db)

        def reading(store, req, **kwargs):
            self.assertEqual(active, [])
            self.assertEqual(self.pin(req), self.pin(first))
            self.save('new-example.com')
            return native_query(store, req, **kwargs)

        with patch.object(backlinks_web.WebStore, 'db', tracked_db), \
                patch.object(sem_backlinks.Store, 'query', reading):
            result = self.post('rows', self.pin(first))
        self.assertEqual(active, [])
        self.assertEqual(result['total'], 1)
        self.assertEqual(result['counts'], first['counts'])
        self.assertEqual(self.pin(result), self.pin(first))
        self.assertEqual(self.post('targets')['total'], 2)

    def test_rollback_journal_waiting_writer_commits_before_native_rows_read(self):
        self.save()
        with self.store.db() as db:
            self.assertEqual(db.execute('PRAGMA journal_mode=DELETE').fetchone()[0], 'delete')
        commit_started = threading.Event()
        writer_errors = []

        def write():
            try:
                with closing(sqlite3.connect(self.path, timeout=2)) as db:
                    db.execute('BEGIN IMMEDIATE')
                    db.execute('UPDATE captures SET updatedAt=updatedAt')
                    db.set_trace_callback(lambda sql: commit_started.set() if sql == 'COMMIT' else None)
                    db.commit()
            except Exception as exc:
                writer_errors.append(exc)

        writer = threading.Thread(target=write)
        native_revision = backlinks_web.revision

        def while_reading(db):
            value = native_revision(db)
            writer.start()
            self.assertTrue(commit_started.wait(2))
            # 明确观察 PENDING 阻止新读者，避免靠延时猜测写者状态。
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                with closing(sqlite3.connect(self.path, timeout=0)) as probe:
                    try:
                        probe.execute('SELECT COUNT(*) FROM observations').fetchone()
                    except sqlite3.OperationalError as exc:
                        if str(exc) != 'database is locked':
                            raise
                        return value
            self.fail('writer never blocked new readers')

        try:
            with patch.object(backlinks_web, 'revision', while_reading):
                result = self.post('rows')
        finally:
            if writer.ident is not None:
                writer.join(timeout=3)
        self.assertFalse(writer.is_alive())
        self.assertEqual(writer_errors, [])
        self.assertEqual(result['total'], 1)

    def test_marker_change_between_counters_and_native_rows_is_conflict(self):
        self.save()
        native = sem_backlinks.Store.query

        def changing(store, req, **kwargs):
            self.store.mark_reusable({'sourceUrl': sample()['sourceUrl'], 'reusable': True})
            return native(store, req, **kwargs)

        with patch.object(sem_backlinks.Store, 'query', changing):
            self.assertEqual(self.post('rows', {}, 409)['error'], backlinks_web.STALE_MARKERS)

    def test_stale_web_mark_and_undo_cannot_change_legacy_writer_mark(self):
        self.save()
        url = sample()['sourceUrl']
        stale = self.post('rows')['reusableRevision']
        self.assertEqual(self.store.mark_reusable({'sourceUrl': url, 'reusable': True}),
                         {'sourceUrl': url, 'reusable': True})
        original = self.post('reusable-pages')['items'][0]['markedAt']
        for enabled in (True, False):
            self.post('mark', {'sourceUrl': url, 'reusable': enabled, 'reusableRevision': stale}, 409)
        self.assertEqual(self.post('reusable-pages')['items'][0]['markedAt'], original)
        unchanged = self.mark(url, True)
        self.assertFalse(unchanged['changed'])
        self.assertEqual(unchanged['oldCreatedAt'], original)
        removed = self.mark(url, False)
        self.assertTrue(removed['changed'])
        self.assertEqual(removed['oldCreatedAt'], original)
        self.store.mark_reusable({'sourceUrl': url, 'reusable': True})
        competing = self.post('reusable-pages')['items'][0]['markedAt']
        self.post('mark', {'sourceUrl': url, 'reusable': True,
                          'reusableRevision': removed['reusableRevision'], 'restoreCreatedAt': original}, 409)
        self.assertEqual(self.post('reusable-pages')['items'][0]['markedAt'], competing)
        removed = self.mark(url, False)
        restored = self.post('mark', {'sourceUrl': url, 'reusable': True,
                                     'reusableRevision': removed['reusableRevision'],
                                     'restoreCreatedAt': removed['oldCreatedAt']})
        self.assertTrue(restored['changed'])
        self.assertIsNone(restored['oldCreatedAt'])
        self.assertEqual(self.post('reusable-pages')['items'][0]['markedAt'], competing)
        self.assertEqual(self.post('targets')['reusableRevision'], restored['reusableRevision'])
        self.mark(url, False)
        unchanged = self.mark(url, False)
        self.assertFalse(unchanged['changed'])
        self.assertIsNone(unchanged['oldCreatedAt'])

    def test_web_undo_unmark_restores_exact_timestamp_and_validates_it(self):
        self.save()
        url = sample()['sourceUrl']
        marked = self.mark(url, True)
        original = self.post('reusable-pages')['items'][0]['markedAt']
        removed = self.post('mark', {'sourceUrl': url, 'reusable': False,
                                     'reusableRevision': marked['reusableRevision']})
        for value in (None, 123, {}, '2026-12-04', '2026-12-04T00:00:00.000000+01:00',
                      '2026-02-31T00:00:00.000000+00:00'):
            self.post('mark', {'sourceUrl': url, 'reusable': True,
                              'reusableRevision': removed['reusableRevision'], 'restoreCreatedAt': value}, 400)
        self.post('mark', {'sourceUrl': url, 'reusable': False,
                          'reusableRevision': removed['reusableRevision'], 'restoreCreatedAt': original}, 400)
        self.post('mark', {'sourceUrl': url, 'reusable': True,
                          'reusableRevision': removed['reusableRevision'], 'restoreCreatedAt': original})
        self.assertEqual(self.post('reusable-pages')['items'][0]['markedAt'], original)
        self.assertEqual(self.post('targets')['reusableRevision'], marked['reusableRevision'])

    def test_native_busy_and_internal_errors_are_not_marker_conflicts(self):
        self.save()
        for error in (sqlite3.OperationalError('database is locked'), RuntimeError('internal detail')):
            with self.subTest(error=error), patch.object(sem_backlinks.Store, 'query', side_effect=error):
                result = self.post('rows', {}, 500)
                self.assertIn('重试', result['error'])
                self.assertNotIn(str(error), result['error'])

    def test_dr4_is_sorted_before_paging_and_pinned(self):
        self.save(rows=[dict(sample(i), sourceUrl=f'https://{site}.com/') for i, site in
                        enumerate(('unknown-rating', 'zero-rating', 'high-rating', 'mid-rating'))])
        absent = self.post('rows', {'drOrder': 'desc'})
        self.assertEqual(absent['drRevision'], '0')
        self.assertEqual([row['sourceDr'] for row in absent['items']], [None] * 4)
        cache = self.root / sem_backlinks.DR_CACHE_NAME
        with closing(sqlite3.connect(cache)) as db, db:
            db.execute('CREATE TABLE ratings (domain TEXT PRIMARY KEY, score REAL)')
            db.execute('CREATE TABLE metadata (revision TEXT NOT NULL)')
            db.executemany('INSERT INTO ratings VALUES (?,?)',
                           [('zero-rating.com', 0), ('high-rating.com', 73.5), ('mid-rating.com', 42)])
            db.execute('INSERT INTO metadata VALUES (?)', ('a' * 64,))
        first = self.post('rows', {'drOrder': 'desc', 'limit': 2})
        pin = {**self.pin(first), 'drRevision': first['drRevision']}
        second = self.post('rows', {'drOrder': 'desc', 'limit': 2, 'offset': 2, **pin})
        self.assertEqual([row['sourceDr'] for row in first['items'] + second['items']], [73.5, 42, 0, None])
        asc = self.post('rows', {'drOrder': 'asc', **pin})
        self.assertEqual([row['sourceSite'] for row in asc['items']],
                         ['zero-rating.com', 'mid-rating.com', 'high-rating.com', 'unknown-rating.com'])
        self.post('rows', {'drOrder': 'sideways'}, 400)
        self.post('targets', {'drRevision': pin['drRevision']}, 400)
        with closing(sqlite3.connect(cache)) as db, db:
            db.execute('UPDATE metadata SET revision=?', ('b' * 64,))
        self.assertEqual(self.post('rows', {'drOrder': 'desc', 'offset': 2, **pin}, 409)['error'],
                         backlinks_web.STALE_DR)

    def test_empty_missing_database_never_initializes_and_later_collection_appears(self):
        absent = self.root / 'missing-library'
        with patch.object(server, 'VAR', absent):
            for action in ('rows', 'sites', 'targets', 'reusable-pages'):
                self.assertEqual(self.post(action)['total'], 0)
            self.post('mark', {'sourceUrl': sample()['sourceUrl'], 'reusable': True,
                              'reusableRevision': hashlib.sha256(b'[]').hexdigest()}, 400)
            self.assertFalse(absent.exists())
            self.store = sem_backlinks.Store(absent / 'sem-backlinks.sqlite', self.store.site_key)
            self.save()
            self.assertEqual(self.post('rows')['total'], 1)

    def test_unexpected_sqlite_errors_are_generic_and_do_not_repair_schema(self):
        self.path.write_bytes(b'not a database')
        digest = hashlib.sha256(self.path.read_bytes()).hexdigest()
        result = self.post('rows', {}, 500)
        self.assertIn('重试', result['error'])
        self.assertNotIn(str(self.root), json.dumps(result))
        self.assertEqual(hashlib.sha256(self.path.read_bytes()).hexdigest(), digest)


if __name__ == '__main__':
    if sys.argv[1:] == ['--serve-smoke']:
        harness = BacklinksWebTests()
        harness.setUp()
        try:
            print(json.dumps({'port': harness.http.server_port}), flush=True)
            for line in sys.stdin:
                command = json.loads(line)
                if command['action'] == 'seed':
                    domain = command.get('domain', 'one-example.com')
                    harness.save(domain, [sample(i, domain) for i in range(command.get('count', 1))])
                elif command['action'] == 'mark':
                    harness.store.mark_reusable(command['request'])
                elif command['action'] == 'restart':
                    harness.stop_http(); harness.start_http()
                else:
                    raise ValueError('Unknown smoke command')
                print(json.dumps({'port': harness.http.server_port}), flush=True)
        finally:
            harness.doCleanups()
    else:
        unittest.main()

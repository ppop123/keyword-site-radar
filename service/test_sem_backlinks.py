"""Temporary SQLite only: page durability, history and reverse source queries."""
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))


class BacklinksTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(importlib.util.find_spec('sem_backlinks'), 'backlink local store is not implemented')
        import sem_backlinks
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'links.sqlite'
        self.Store = sem_backlinks.Store
        self.store = self.Store(self.path, site_key=lambda h: '.'.join(h.split('.')[-2:]))
        self.url = 'https://sem.3ue.co/analytics/backlinks/backlinks/?q=ONE.test/&searchType=domain&ba_rel=follow&__gmitm=secret'

    def row(self, suffix='', anchor='Product', **extra):
        return dict(sourceTitle='A blog', sourceUrl='https://blog.directory.test/post'+suffix,
                    targetUrl='https://one.test/', anchorText=anchor, pageAs=0,
                    firstSeenTs=1796414039, firstSeenDate='2026-12-04', firstSeenText='2 天前', **extra)

    def start(self, url=None, size=1):
        return self.store.start({'url':url or self.url,'totalPages':2,'pageSize':size,'totalRows':size*2})

    def save(self, run, page, rows, total=2):
        return self.store.append(dict(id=run['id'], revision=run['revision'], url=run['url'], page=page,
                                      totalPages=total, totalRows=run.get('totalRows',2), pageSize=run.get('pageSize',1),
                                      rangeStart=(page-1)*run.get('pageSize',1)+1, rangeEnd=page*run.get('pageSize',1), rows=rows))

    def test_underscore_source_host_saves_and_queries_across_pages(self):
        item = dict(self.row(), sourceUrl='https://my_blog.directory.test/post')
        saved = self.save(self.start(), 1, [item])
        done = self.save(saved, 2, [self.row('/second')])
        self.assertEqual(done['state'], 'complete')
        found = self.store.query({'sourceUrl': item['sourceUrl']})
        self.assertEqual(found['total'], 1)
        self.assertEqual(found['items'][0]['sourceHost'], 'my_blog.directory.test')
        self.assertEqual(found['items'][0]['sourceUrl'], item['sourceUrl'])

    def test_site_history_keeps_original_report_scope(self):
        from site_domains import classify
        self.store = self.Store(self.path, site_key=lambda h:(classify(h) or (None,))[0])
        for target in ['www.example.org','example.org','www.pages.dev','pages.dev']:
            run = self.start(self.url.replace('ONE.test/',target))
            self.save(run,1,[dict(self.row(),targetUrl='https://'+target+'/',sourceUrl='https://www.pages.dev/post')])
        history = self.store.runs({'domain':'www.example.org'})
        self.assertEqual(history['total'],2)
        self.assertEqual(len({r['url'] for r in history['items']}),2)
        for target in ['www.pages.dev','pages.dev']:
            self.assertEqual(self.store.runs({'domain':target})['total'],1)
            row = self.store.query({'domain':target})['items'][0]
            self.assertEqual((row['sourceSite'], row['targetSite']), ('www.pages.dev', target))

    def test_page_retry_restart_and_atomic_checkpoint(self):
        run = self.start()
        saved = self.save(run, 1, [self.row()])
        self.assertEqual((saved['savedPages'], saved['rowCount'], saved['state']), (1, 1, 'paused'))
        self.assertEqual(self.save(run, 1, [self.row()]), saved)
        self.store = self.Store(self.path, site_key=lambda h: '.'.join(h.split('.')[-2:]))
        self.assertEqual(self.store.get(run['id']), saved)
        with self.assertRaises(ValueError): self.save(run, 2, [self.row('/second')])
        with self.assertRaises(ValueError): self.save(saved, 3, [self.row()])
        with self.assertRaises(ValueError): self.save(saved, 2, [self.row('/bad', bad='field')])
        self.assertEqual(self.store.get(run['id'])['savedPages'], 1)
        done = self.save(saved, 2, [self.row('/second')])
        self.assertEqual((done['state'], done['rowCount']), ('complete', 2))

    def test_repeated_domain_keeps_raw_history_and_latest_deduplicated(self):
        first = self.save(self.start(), 1, [self.row()])
        second = self.save(self.start(), 1, [dict(self.row(), pageAs=57)])
        q = self.store.query({'domain':'https://WWW.ONE.test/path'})
        self.assertEqual(q['total'], 1)
        self.assertEqual(q['items'][0]['pageAs'], 57)
        self.assertEqual(q['items'][0]['captureCount'], 2)
        raw = self.store.query({'runId':first['id']})
        self.assertEqual(raw['items'][0]['pageAs'], 0)
        self.assertEqual(len(self.store.runs({'domain':'one.test'})['items']), 2)
        self.assertNotEqual(first['id'], second['id'])
        self.assertNotIn('secret', self.path.read_bytes().decode('utf8', errors='ignore'))

    def test_reverse_source_page_and_site_find_multiple_target_domains(self):
        self.save(self.start(size=2), 1, [self.row(), self.row('/other', anchor='Other')])
        other = self.start(self.url.replace('ONE.test/', 'two.test'))
        self.save(other, 1, [dict(self.row(), targetUrl='https://two.test/')])
        q = self.store.query({'sourceUrl':'https://blog.directory.test/post'})
        self.assertEqual(q['total'], 2)
        self.assertEqual({x['reportDomain'] for x in q['items']}, {'one.test','two.test'})
        self.assertEqual(q['sourceDomainCount'], 2)
        self.assertEqual(self.store.query({'sourceSite':'directory.test'})['total'], 3)
        self.assertEqual(self.store.query({'domain':'one.test','sourceSite':'directory.test'})['total'], 2)
        self.assertEqual(self.store.query({'sourceUrl':'https://blog.directory.test/post/'})['total'], 0)
        # A directory's subdomains group together; exact source host remains available.
        self.assertEqual(q['items'][0]['sourceHost'], 'blog.directory.test')
        self.assertEqual(q['items'][0]['sourceSite'], 'directory.test')

    def test_resume_ignores_relative_date_label_but_not_actual_time_changes(self):
        run = self.start()
        saved = self.save(run, 1, [self.row()])
        same = dict(self.row(), firstSeenText='3 天前')
        self.assertEqual(self.save(run, 1, [same]), saved)
        with self.assertRaises(ValueError):
            self.save(run, 1, [dict(same, firstSeenTs=1796414040)])

    def test_scope_change_incomplete_data_and_input_boundaries(self):
        run = self.start()
        for change, expected in [(dict(url=self.url.replace('follow','nofollow')), '筛选'),
                                 (dict(totalPages=3),'筛选'), (dict(page=2,rangeStart=2,rangeEnd=2),'进度发生冲突')]:
            req = dict(id=run['id'], revision=0, url=run['url'], page=1, totalPages=2,
                       totalRows=2,pageSize=1,rangeStart=1,rangeEnd=1,rows=[self.row()])
            req.update(change)
            with self.assertRaisesRegex(ValueError, expected): self.store.append(req)
            self.assertEqual(self.store.get(run['id'])['savedPages'],0)
        for row in [dict(self.row(), pageAs=True), dict(self.row(), sourceUrl='javascript:alert(1)'),
                    dict(self.row(), firstSeenTs='yesterday'), dict(self.row(), targetUrl='https://wrong.test')]:
            with self.assertRaises(ValueError): self.save(run, 1, [row])
        self.assertEqual(self.store.get(run['id'])['rowCount'], 0)
        saved = self.save(run, 1, [self.row()])
        with self.assertRaises(ValueError): self.save(run, 1, [self.row('/changed')])
        done = self.save(saved, 2, [self.row()]) # distinct pages may contain identical observations
        self.assertEqual(done['rowCount'], 2)
        self.assertEqual(self.store.query({'domain':'one.test'})['items'][0]['state'], 'complete')
        for req in [{'limit':1001}, {'offset':-1}, {'sourceSite':'bad'}, {'domain':"' OR 1=1"}]:
            with self.assertRaises(ValueError): self.store.query(req)

    def test_query_snapshot_is_stable_when_another_capture_arrives(self):
        self.save(self.start(size=2), 1, [self.row('/1'), self.row('/2')])
        first = self.store.query({'domain':'one.test', 'limit':1})
        self.assertIn('through', first)
        self.save(self.start(size=2), 1, [self.row('/3'), self.row('/4')])
        second = self.store.query({'domain':'one.test', 'limit':1, 'offset':1, 'through':first['through']})
        self.assertEqual(second['total'], 2)
        self.assertEqual(second['items'][0]['sourceUrl'], 'https://blog.directory.test/post/2')

    def test_export_windows_have_no_gaps_and_preserve_separate_fields(self):
        run = self.save(self.start(size=2), 1, [self.row('/1', '=SUM(1)'), self.row('/2', 'two')])
        one = self.store.query({'runId':run['id'], 'limit':1, 'offset':0})
        two = self.store.query({'runId':run['id'], 'limit':1, 'offset':1})
        self.assertEqual(one['total'], 2)
        self.assertNotEqual(one['items'][0]['sourceUrl'], two['items'][0]['sourceUrl'])
        self.assertEqual(one['items'][0]['anchorText'], '=SUM(1)') # CSV escapes at export boundary
        self.assertEqual(one['items'][0]['firstSeenDate'], '2026-12-04')
        self.assertEqual(one['items'][0]['firstSeenTs'], 1796414039)
        self.assertEqual(one['items'][0]['targetUrl'], 'https://one.test/')

    def test_first_seen_sort_orders_the_full_query_before_pagination_with_unknown_dates_last(self):
        def dated(suffix, date):
            return dict(self.row('/'+suffix), firstSeenTs=None, firstSeenDate=date)
        saved=self.save(self.start(size=3),1,[dated('late','2026-12-03'),dated('unknown-a',''),dated('early','2026-01-05')])
        self.save(saved,2,[dated('middle','2026-06-10'),dated('same-day','2026-12-03'),dated('unknown-b','')])
        for order,expected in [('desc',['late','same-day','middle','early','unknown-a','unknown-b']),
                               ('asc',['early','middle','late','same-day','unknown-a','unknown-b'])]:
            for scope in [{'domain':'one.test'}, {'runId':saved['id']}, {'sourceSite':'directory.test'}]:
                result=[]
                for offset in [0,2,4]:
                    q=self.store.query({**scope,'firstSeenOrder':order,'offset':offset,'limit':2})
                    self.assertEqual(q['total'],6)
                    result.extend(r['sourceUrl'].rsplit('/',1)[-1] for r in q['items'])
                self.assertEqual(result,expected)
        for bad in ['',None,False,[], 'desc; DROP TABLE observations']:
            with self.assertRaises(ValueError):self.store.query({'firstSeenOrder':bad})

    def test_reusable_source_marker_survives_repeat_captures_and_other_target_domains(self):
        first=self.save(self.start(),1,[self.row()])
        self.assertTrue(hasattr(self.store,'mark_reusable'),'a source needs a persisted reuse marker')
        marked=self.store.mark_reusable({'sourceUrl':self.row()['sourceUrl'],'reusable':True})
        self.assertTrue(marked['reusable'])
        self.store=self.Store(self.path,site_key=lambda h:'.'.join(h.split('.')[-2:]))
        self.save(self.start(),1,[self.row()])
        other=self.start(self.url.replace('ONE.test/','two.test'))
        self.save(other,1,[dict(self.row(),targetUrl='https://two.test/')])
        q=self.store.query({'onlyReusable':True})
        self.assertEqual(q['total'],2)
        self.assertEqual(q['sourceDomainCount'],2)
        self.assertTrue(all(r['reusable'] for r in q['items']))
        self.assertTrue(self.store.query({'runId':first['id']})['items'][0]['reusable'])
        self.store.mark_reusable({'sourceUrl':self.row()['sourceUrl'],'reusable':False})
        self.assertEqual(self.store.query({'onlyReusable':True})['total'],0)
        self.assertEqual(self.store.query({})['total'],2,'unmarking must retain collected links')
        with self.assertRaises(ValueError):self.store.mark_reusable({'sourceUrl':'https://unknown.test/','reusable':True})
        with self.assertRaises(ValueError):self.store.mark_reusable({'sourceUrl':self.row()['sourceUrl'],'reusable':'yes'})
        with self.assertRaises(ValueError):self.store.query({'onlyReusable':'yes'})

    def test_marker_revision_rejects_equal_count_membership_changes_between_batches(self):
        self.save(self.start(size=3),1,[self.row('/a'),self.row('/b'),self.row('/c')])
        for suffix in ['/a','/b']:
            self.store.mark_reusable({'sourceUrl':self.row(suffix)['sourceUrl'],'reusable':True})
        first=self.store.query({'onlyReusable':True,'limit':1})
        self.assertIn('reusableRevision',first)
        self.store.mark_reusable({'sourceUrl':self.row('/a')['sourceUrl'],'reusable':False})
        self.store.mark_reusable({'sourceUrl':self.row('/c')['sourceUrl'],'reusable':True})
        self.assertEqual(self.store.query({'onlyReusable':True})['total'],2)
        with self.assertRaisesRegex(ValueError,'标记'):
            self.store.query({'onlyReusable':True,'offset':1,'limit':1,'through':first['through'],'reusableRevision':first['reusableRevision']})

    def test_filtered_count_and_page_share_one_read_snapshot_during_unmark(self):
        from contextlib import contextmanager
        from unittest.mock import patch
        self.save(self.start(size=3),1,[self.row('/a'),self.row('/b'),self.row('/c')])
        for suffix in ['/a','/b','/c']:
            self.store.mark_reusable({'sourceUrl':self.row(suffix)['sourceUrl'],'reusable':True})
        original_db=self.store.db
        with original_db() as db:db.execute('PRAGMA journal_mode=WAL')
        changed=[]
        def trace(sql):
            if 'SELECT * FROM unique_rows ORDER BY' in sql and not changed:
                changed.append(True)
                self.store.mark_reusable({'sourceUrl':self.row('/c')['sourceUrl'],'reusable':False})
        @contextmanager
        def hooked_db(**kwargs):
            with original_db(**kwargs) as db:
                db.set_trace_callback(trace)
                yield db
        with patch.object(self.store,'db',hooked_db):
            q=self.store.query({'onlyReusable':True,'offset':2,'limit':1})
        self.assertTrue(changed)
        self.assertEqual(q['total'],3)
        self.assertEqual(len(q['items']),1)
        self.assertEqual(self.store.query({'onlyReusable':True})['total'],2)

    def test_raw_urls_are_preserved_and_exact_queries_do_not_merge(self):
        run = self.start(size=3)
        urls = ['https://directory.test/post?ref=a%20b&flag', 'https://directory.test/post?ref=a+b&flag=', 'https://directory.test/post#fragment?ref=a+b&flag=']
        self.save(run, 1, [dict(self.row(), sourceUrl=url) for url in urls])
        self.assertEqual(self.store.query({'domain':'one.test'})['total'], 3)
        for url in urls:
            q = self.store.query({'sourceUrl':url})
            self.assertEqual(q['total'], 1)
            self.assertEqual(q['items'][0]['sourceUrl'], url)

    def test_late_resume_uses_observation_time_and_ip_sources_are_retained(self):
        a = self.save(self.start(), 1, [self.row('/first')])
        self.save(self.start(), 1, [dict(self.row('/second'),pageAs=10)])
        self.save(a, 2, [dict(self.row('/second'),pageAs=99)])
        q = self.store.query({'sourceUrl':self.row('/second')['sourceUrl']})
        self.assertEqual(q['items'][0]['pageAs'], 99)
        self.store.site_key = lambda h: None if h[0].isdigit() else '.'.join(h.split('.')[-2:])
        ip = dict(self.row(), sourceUrl='https://192.0.2.1/post')
        self.save(self.start(), 1, [ip])
        self.assertEqual(self.store.query({'sourceSite':'192.0.2.1'})['total'], 1)
        ipv6=dict(self.row(),sourceUrl='https://[2001:db8::1]/from')
        self.save(self.start(),1,[ipv6])
        self.assertEqual(self.store.query({'sourceSite':'2001:db8::1'})['total'],1)

    def test_scope_values_repeated_filters_and_page_completeness(self):
        self.save(self.start(), 1, [self.row()])
        for val in [[], False, {}, 0, '', None]:
            for key in ['domain','sourceSite','sourceUrl','runId']:
                with self.assertRaises(ValueError): self.store.query({key:val})
            with self.assertRaises(ValueError): self.store.runs({'domain':val})
        run = self.start(size=2)
        with self.assertRaises(ValueError): self.save(run, 1, [self.row()])
        with self.assertRaises(ValueError): self.start(self.url+'&ba_rel=nofollow')
        saved = self.save(self.start(), 1, [self.row()])
        self.assertEqual(self.save(saved, 1, [dict(self.row(),firstSeenDate='2026-12-05')]), saved)

    def test_sql_failure_mid_page_preserves_previous_rows_and_checkpoint(self):
        import sqlite3
        self.save(self.start(),1,[self.row('/previous')])
        run=self.start(size=2)
        with self.store.db() as db:
            db.execute("CREATE TRIGGER test_write_fault BEFORE INSERT ON observations WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT,'test write fault'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.save(run,1,[self.row('/a'),self.row('/b')])
        meta=self.store.get(run['id'])
        self.assertEqual((meta['savedPages'],meta['rowCount'],meta['revision']),(0,0,0))
        self.assertEqual(self.store.query({'domain':'one.test'})['total'],1)

    def test_resume_verifies_source_page_membership_without_rewriting_old_observations(self):
        run=self.save(self.start(size=2),1,[self.row('/a'),self.row('/b')])
        self.assertTrue(hasattr(self.store,'verify'), 'resume needs source-page verification distinct from idempotent writes')
        rows=[dict(self.row('/b'),anchorText='Changed anchor',targetUrl='https://one.test/new',pageAs=99),self.row('/a')]
        req=dict(id=run['id'],revision=run['revision'],url=run['url'],totalPages=2,totalRows=4,pageSize=2,page=1,rangeStart=1,rangeEnd=2,rows=rows)
        self.assertEqual(self.store.verify(req),run)
        stored=self.store.query({'runId':run['id']})['items']
        self.assertEqual(stored[1]['anchorText'],'Product')
        self.assertEqual(stored[1]['pageAs'],0)
        req['rows']=[self.row('/a'),self.row('/shifted')]
        with self.assertRaisesRegex(ValueError,'来源'):self.store.verify(req)
        self.assertEqual(self.store.get(run['id']),run)
        req['rows']=[self.row('/a'),self.row('/a')]
        with self.assertRaises(ValueError):self.store.verify(req)
        req['rows']=[self.row('/a'),self.row('/b')];req['revision']=0
        with self.assertRaisesRegex(ValueError,'进度'):self.store.verify(req)
        import sqlite3
        with self.store.db(read_only=True) as db:
            with self.assertRaisesRegex(sqlite3.OperationalError,'readonly'):
                db.execute('DELETE FROM observations')

    def test_http_wiring_and_rejected_request_does_not_write(self):
        import json
        import threading
        import urllib.request
        import urllib.error
        from http.server import ThreadingHTTPServer
        import server
        old = getattr(server, '_sem_backlinks_store', None)
        old_var = server.VAR
        server._sem_backlinks_store = self.store
        http = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        try:
            def post(action, body, headers=None):
                req = urllib.request.Request(f'http://127.0.0.1:{http.server_port}/sem-backlinks/{action}',
                    data=json.dumps(body).encode(), headers=headers or {'X-Page-Helper':'1'})
                with urllib.request.urlopen(req, timeout=5) as r: return json.load(r)
            run = post('start', {'url':self.url,'totalPages':2,'totalRows':2,'pageSize':1})
            saved = post('page', dict(id=run['id'],revision=0,url=run['url'],page=1,totalPages=2,totalRows=2,pageSize=1,rangeStart=1,rangeEnd=1,rows=[self.row()]))
            self.assertEqual(post('get', {'id':run['id']}), saved)
            self.assertEqual(post('verify',dict(saved,page=1,rangeStart=1,rangeEnd=1,rows=[dict(self.row(),anchorText='New provider choice')])),saved)
            self.assertEqual(post('rows', {'domain':'one.test'})['total'], 1)
            self.assertEqual(post('runs', {'domain':'one.test'})['total'], 1)
            for action, body, headers, code in [
                ('start', {'url':self.url,'totalPages':0}, None, 400),
                ('rows', {}, {'X-Page-Helper':'1','Origin':'https://evil.test'}, 403),
                ('unknown', {}, None, 404)]:
                with self.assertRaises(urllib.error.HTTPError) as err: post(action, body, headers)
                self.assertEqual(err.exception.code, code)
                err.exception.close()
            server._sem_backlinks_store = None
            server.VAR = self.path.parent / 'fresh-service'
            from unittest.mock import patch
            verify = self.Store.verify
            def cold_verify(store, req):
                # 首次 start 不能在核对期间创建半个 schema。
                unlocked = server._db_lock.acquire(blocking=False)
                if unlocked:
                    server._db_lock.release()
                self.assertFalse(unlocked,'cold verification must hold the database initialization lock')
                return verify(store,req)
            with patch.object(self.Store,'verify',cold_verify):
                with self.assertRaises(urllib.error.HTTPError) as err:
                    post('verify',dict(saved,page=1,rangeStart=1,rangeEnd=1,rows=[self.row()]))
            self.assertEqual(err.exception.code,400)
            self.assertIn('找不到',err.exception.read().decode('utf8'))
            err.exception.close()
            self.assertFalse(server.VAR.exists(),'verification must not create a new database or directory')
        finally:
            http.shutdown(); http.server_close(); thread.join()
            server._sem_backlinks_store = old
            server.VAR = old_var

    def sites_fixture(self):
        # A: 2 links / 2 targets; B: 4 / 1; C: 3 / 3, plus a repeated C observation.
        rows = {domain:[] for domain in ('x.test', 'y.test', 'z.test')}
        for site, targets in [('a.test', ['x.test','y.test']),
                              ('b.test', ['x.test']*4), ('c.test', ['x.test','y.test','z.test'])]:
            for index, domain in enumerate(targets):
                rows[domain].append(dict(self.row(), sourceUrl=f'https://blog.{site}/{index}',
                                         targetUrl=f'https://{domain}/'))
        def capture(domain, items):
            run = self.store.start({'url':self.url.replace('ONE.test/',domain), 'totalPages':1,
                                    'totalRows':len(items), 'pageSize':len(items)})
            return self.store.append(dict(run, page=1, rangeStart=1, rangeEnd=len(items), rows=items))
        for domain, items in rows.items():
            capture(domain, items)
        capture('x.test', [rows['x.test'][-1]])
        self.store.mark_reusable({'sourceUrl':'https://blog.a.test/0', 'reusable':True})
        return capture

    def test_sites_order_counts_domains_and_deduplicated_invariant(self):
        self.sites_fixture()
        result = self.store.sites({})
        self.assertEqual(result['total'], 3)
        self.assertEqual([row['sourceSite'] for row in result['items']], ['c.test','a.test','b.test'])
        expected = [('c.test',3,['x.test','y.test','z.test'],3,3,0),
                    ('a.test',2,['x.test','y.test'],2,2,1), ('b.test',1,['x.test'],4,4,0)]
        for row, values in zip(result['items'], expected):
            self.assertEqual(tuple(row[key] for key in ('sourceSite','targetDomainCount','targetDomains',
                                                        'linkCount','sourcePageCount','reusablePageCount')), values)
            for key in ('targetDomainCount','linkCount','sourcePageCount','reusablePageCount'):
                self.assertIs(type(row[key]), int)
        self.assertEqual(sum(row['linkCount'] for row in result['items']), 9)
        self.assertEqual(sum(row['linkCount'] for row in result['items']), self.store.query({})['total'])

    def test_sites_common_filter_paging_snapshot_and_ignored_malformed_keys(self):
        capture = self.sites_fixture()
        common = self.store.sites({'minDomains':2})
        self.assertEqual([row['sourceSite'] for row in common['items']], ['c.test','a.test'])
        self.assertEqual(common['total'], 2)
        baseline = self.store.sites({})
        self.assertEqual(self.store.sites({'domain':123,'onlyReusable':'x',
                                          'reusableRevision':'bad','runId':5}), baseline)
        for offset, site in enumerate(['c.test','a.test','b.test']):
            page = self.store.sites({'limit':1,'offset':offset,'through':baseline['through']})
            self.assertEqual(page['total'], 3)
            self.assertEqual(page['offset'], offset)
            self.assertEqual([row['sourceSite'] for row in page['items']], [site])
        self.assertEqual(self.store.sites({'domain':123,'sourceSite':False,'sourceUrl':[],
                                          'onlyReusable':'x','reusableRevision':'bad','runId':5}), baseline)
        capture('z.test', [dict(self.row(),sourceUrl='https://new.test/page',targetUrl='https://z.test/')])
        self.assertEqual(self.store.sites({'through':baseline['through']}), baseline)
        self.assertEqual(self.store.sites({})['total'], 4)
        for value in [0,'2',True,1001]:
            with self.assertRaises(ValueError): self.store.sites({'minDomains':value})
        for req in [{'offset':-1},{'limit':1001},{'through':True},{'through':-1}]:
            with self.assertRaises(ValueError): self.store.sites(req)
        self.assertEqual(self.store.sites({'through':0})['total'], 0)

    def test_sites_count_and_page_share_one_read_transaction(self):
        from contextlib import contextmanager
        from unittest.mock import patch
        self.sites_fixture()
        original_db = self.store.db
        with original_db() as db: db.execute('PRAGMA journal_mode=WAL')
        changed = []
        def trace(sql):
            if 'GROUP_CONCAT(DISTINCT reportDomain)' in sql and not changed:
                changed.append(True)
                self.store.mark_reusable({'sourceUrl':'https://blog.a.test/0','reusable':False})
        @contextmanager
        def hooked_db(**kwargs):
            with original_db(**kwargs) as db:
                db.set_trace_callback(trace)
                yield db
        with patch.object(self.store,'db',hooked_db):
            result = self.store.sites({'minDomains':2})
        self.assertTrue(changed)
        self.assertEqual(result['total'], 2)
        self.assertEqual(result['items'][1]['reusablePageCount'], 1)
        self.assertEqual(self.store.sites({'minDomains':2})['items'][1]['reusablePageCount'], 0)

    def test_sites_http_wiring(self):
        import json
        import threading
        import urllib.request
        from http.server import ThreadingHTTPServer
        import server
        self.sites_fixture()
        old = getattr(server, '_sem_backlinks_store', None)
        try:
            server._sem_backlinks_store = self.store
            with ThreadingHTTPServer(('127.0.0.1',0), server.Handler) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    req = urllib.request.Request(f'http://127.0.0.1:{http.server_port}/sem-backlinks/sites',
                        data=json.dumps({'minDomains':2}).encode(), headers={'X-Page-Helper':'1'})
                    with urllib.request.urlopen(req, timeout=5) as response:
                        self.assertEqual(response.status, 200)
                        result = json.load(response)
                    self.assertEqual([row['sourceSite'] for row in result['items']], ['c.test','a.test'])
                finally:
                    http.shutdown(); thread.join()
        finally:
            server._sem_backlinks_store = old


if __name__ == '__main__': unittest.main()

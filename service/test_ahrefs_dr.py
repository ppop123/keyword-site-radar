"""DR4 cache, provider boundary and paging. Only temporary files and mocked upstream."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from unittest.mock import patch
import apiconfig
import sem_backlinks
import ahrefs_dr


class AhrefsDrTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = self.root / sem_backlinks.DR_CACHE_NAME
        config = patch.object(apiconfig,'PATH',self.root / 'config.json')
        config.start()
        self.addCleanup(config.stop)
        apiconfig.save({'provider':'ahrefs','enabled':True,'key':'test-key','rev':0})
        self.store = sem_backlinks.Store(self.root / "backlinks.sqlite", lambda host: ".".join(host.split(".")[-2:]))
        shape = {"url":"https://sem.3ue.co/analytics/backlinks/backlinks/?q=example.org&searchType=domain",
                 "totalPages": 1, "totalRows": 3, "pageSize": 3}
        run = self.store.start(shape)
        self.store.append({**shape, "id":run["id"], "revision":run["revision"], "page":1,
                           "rangeStart":1, "rangeEnd":3, "rows":[
            {"sourceUrl":f"https://{domain}/link", "targetUrl":"https://example.org/"}
            for domain in ("unknown.net", "zero.net", "high.net")]})

    def set_scores(self, scores):
        payload = sorted(scores.items())
        stamp = hashlib.sha256(json.dumps(payload).encode()).hexdigest()
        with closing(sqlite3.connect(self.cache)) as db:
            with db:
                db.execute("CREATE TABLE IF NOT EXISTS ratings(domain TEXT PRIMARY KEY, score REAL NOT NULL)")
                db.execute("CREATE TABLE IF NOT EXISTS metadata(revision TEXT NOT NULL)")
                db.execute("DELETE FROM ratings")
                db.execute("DELETE FROM metadata")
                db.executemany("INSERT INTO ratings VALUES (?, ?)", payload)
                db.execute("INSERT INTO metadata VALUES (?)", (stamp,))

    def test_fill_missing_scores_uses_real_source_scope_and_keeps_zero(self):
        self.set_scores({'zero.net': 0, 'extra.net': 12})
        before = self.store.path.read_bytes()
        with patch.object(ahrefs_dr, 'fetch', return_value={'high.net': 71}) as fetch:
            result = ahrefs_dr.fill(self.store, {'domain':'example.org'})
            fetch.assert_called_once_with(['high.net', 'unknown.net'], 'test-key')
            self.assertEqual((result['updated'],result['missing']), (1,1))
            self.assertEqual(self.store.path.read_bytes(), before)
            rows = self.store.query({'drOrder':'desc'}, ratings_path=self.cache)
            self.assertEqual([r['sourceDr'] for r in rows['items']], [71,0,None])
            with closing(sqlite3.connect(self.cache)) as db:
                self.assertEqual(db.execute("SELECT score FROM ratings WHERE domain='extra.net'").fetchone()[0],12)
            ahrefs_dr.fill(self.store, {'sourceSite':'high.net'})
            self.assertEqual(fetch.call_count,1)
            with self.assertRaises(ValueError):
                ahrefs_dr.fill(self.store, {'targets':['other.net']})
            apiconfig.save({'provider':'ahrefs','enabled':False,'rev':1})
            with self.assertRaisesRegex(ValueError, '设置'):
                ahrefs_dr.fill(self.store, {'domain':'example.org'})
            self.assertEqual(fetch.call_count,1)

    def test_stale_reusable_scope_and_disabled_config_stop_before_network(self):
        query = self.store.query({'onlyReusable':True})
        self.store.mark_reusable({'sourceUrl':'https://high.net/link','reusable':True})
        with apiconfig.ahrefs_lock:
            with self.assertRaises(apiconfig.ConfigError) as error:
                apiconfig.save({'provider':'ahrefs','rev':1,'enabled':False})
            self.assertEqual(error.exception.code,'dr_busy')
        with patch.object(ahrefs_dr,'fetch') as fetch:
            with self.assertRaisesRegex(ValueError,'标记已更新'):
                ahrefs_dr.fill(self.store, {'through':query['through'],'onlyReusable':True,
                    'reusableRevision':query['reusableRevision']})
            with patch.object(apiconfig,'ahrefs',return_value={'state':'disabled','key':None}):
                with self.assertRaisesRegex(ValueError,'设置'):
                    ahrefs_dr.fill(self.store,{'domain':'example.org'})
            fetch.assert_not_called()

    def test_partial_batches_reach_later_domains(self):
        with patch.object(ahrefs_dr,'BATCH',2), patch.object(ahrefs_dr,'fetch',side_effect=[{}, {'zero.net':0}]) as fetch, \
                patch.object(apiconfig,'ahrefs',return_value={'state':'ready','key':'key'}):
            first=ahrefs_dr.fill(self.store,{})
            self.assertEqual(first['nextAfter'],'unknown.net')
            second=ahrefs_dr.fill(self.store,{'after':first['nextAfter']})
            fetch.assert_called_with(['zero.net'],'key')
            self.assertNotIn('nextAfter',second)
            self.assertEqual(second['missing'],2)

    def test_only_stale_scores_refresh_and_errors_keep_old_data(self):
        ahrefs_dr._save(self.cache, {'zero.net':0,'high.net':50,'unknown.net':6})
        with closing(sqlite3.connect(self.cache)) as db, db:
            db.execute("UPDATE ratings SET fetchedAt=1 WHERE domain='high.net'")
        req = {'domain':'example.org'}
        before = self.store.query(req, ratings_path=self.cache)
        with patch.object(ahrefs_dr,'fetch',side_effect=ValueError('denied')) as fetch:
            with self.assertRaisesRegex(ValueError, 'denied'):
                ahrefs_dr.fill(self.store,req)
            fetch.assert_called_once_with(['high.net'],'test-key')
        self.assertEqual(before,self.store.query(req,ratings_path=self.cache))
        with patch.object(ahrefs_dr,'fetch',return_value={'high.net':57.5}):
            self.assertEqual(ahrefs_dr.fill(self.store,req)['updated'],1)
        rows = self.store.query(req,ratings_path=self.cache)
        self.assertGreater(rows['items'][0]['sourceDrAt'],0)
        self.assertNotEqual(before['drRevision'],rows['drRevision'])

    def test_ready_cache_needs_no_key_and_network_only_receives_selected_sources(self):
        import server
        import io
        ahrefs_dr._save(self.cache, {'zero.net':0})
        self.assertEqual(ahrefs_dr.fill(self.store,{'sourceSite':'zero.net'})['queried'],0)
        body = json.dumps({'sourceSite':'high.net','domain':'example.org'}).encode()
        handler=server.Handler.__new__(server.Handler)
        handler.path='/sem-backlinks/dr4'
        handler.headers={'X-Page-Helper':'1','Origin':'chrome-extension://fixture','Content-Length':str(len(body))}
        handler.rfile=io.BytesIO(body)
        with patch.object(server,'_sem_backlinks_store',self.store), patch.object(handler,'_send') as send, \
                patch.object(apiconfig,'ahrefs',return_value={'state':'ready','key':'only-for-test'}), \
                patch.object(ahrefs_dr,'fetch',return_value={'high.net':10}) as fetch:
            handler.do_POST()
            fetch.assert_called_once_with(['high.net'],'only-for-test')
            send.assert_called_once_with(200, {'queried':1,'updated':1,'missing':0})
        self.assertEqual(self.store.query({'sourceSite':'high.net'},ratings_path=self.cache)['items'][0]['sourceDr'],10)

    def test_dr4_request_and_response_boundaries(self):
        with patch.object(ahrefs_dr,'build_opener') as build:
            reply = build.return_value.open.return_value.__enter__.return_value
            reply.read.return_value = json.dumps({'domain_rating':{'targets':[
                {'target':'zero.net/','domain_rating':0}, {'target':'https://high.net/','domain_rating':72.5},
                {'target':'other.net','domain_rating':11}, {'target':'unknown.net','domain_rating':False},
                {'target':'unknown.net','domain_rating':101}]}}).encode()
            domains = ['high.net','unknown.net','zero.net']
            self.assertEqual(ahrefs_dr.fetch(domains,'test-key'),{'zero.net':0,'high.net':72.5})
            req = build.return_value.open.call_args.args[0]
            self.assertEqual(req.full_url,'https://api.ahrefs.com/v3/public/domain-rating-free')
            self.assertEqual(json.loads(req.data),{'targets':domains,'version':'dr4'})
            self.assertEqual(req.get_header('Authorization'),'Bearer test-key')
            reply.read.return_value = json.dumps({'domain_rating':{'targets':[
                {'target':'www.pages.dev','domain_rating':8},
                {'target':'www.rival.com','domain_rating':24},
                {'target':'zero.net','domain_rating':0},
                {'target':'www.zero.net','domain_rating':90},
                {'target':'blog.other.org','domain_rating':53}]}}).encode()
            self.assertEqual(ahrefs_dr.fetch(['pages.dev','rival.com','zero.net','other.org'],'test-key'),
                             {'rival.com':24, 'zero.net':0})
            reply.read.return_value = b'{}'
            with self.assertRaisesRegex(ValueError, 'Ahrefs'):
                ahrefs_dr.fetch(domains,'test-key')

    def test_global_sort_uses_source_domain_and_pins_cache_content(self):
        before = self.store.path.read_bytes()
        self.set_scores({"zero.net":0, "high.net":42.5})
        first = self.store.query({"drOrder":"desc", "limit":1}, ratings_path=self.cache)
        self.assertEqual(first["items"][0]["sourceSite"], "high.net")
        pin = {"drOrder":"desc", "limit":2, "offset":1, "through":first["through"], "drRevision":first["drRevision"]}
        second = self.store.query(pin, ratings_path=self.cache)
        self.assertEqual([row["sourceDr"] for row in second["items"]], [0, None])
        self.assertEqual([row["sourceDr"] for row in self.store.query(
            {"drOrder":"asc"}, ratings_path=self.cache)["items"]], [0, 42.5, None])
        self.set_scores({"zero.net":0, "high.net":42.5, "unknown.net":70})
        with self.assertRaisesRegex(ValueError, "DR4 已更新"):
            self.store.query(pin, ratings_path=self.cache)
        self.assertEqual(self.store.path.read_bytes(), before)

    def test_cache_failure_keeps_regular_query_and_stops_a_pinned_sort(self):
        self.set_scores({"high.net":42.5})
        page = self.store.query({"drOrder":"desc", "limit":1}, ratings_path=self.cache)
        self.cache.write_bytes(b"corrupt cache fixture")
        regular = self.store.query({}, ratings_path=self.cache)
        self.assertEqual(regular["total"], 3)
        self.assertTrue(all(item.get("sourceDr") is None for item in regular["items"]))
        with self.assertRaisesRegex(ValueError, "DR4 已更新"):
            self.store.query({"drOrder":"desc", "offset":1, "drRevision":page["drRevision"]},
                             ratings_path=self.cache)

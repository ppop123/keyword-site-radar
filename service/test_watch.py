"""watch.py：资料库增删、快照比对、读不到的那天、给侧边栏的汇总。不联网（sitemap、标题、Jev 都换成假的）"""
import fcntl
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import watch

DAY = 86400


def day(n):
    return time.strftime("%Y-%m-%d", time.localtime(time.time() - n * DAY))


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        seed = root / "seed.json"
        seed.write_text(json.dumps({"projects": [{"domain": "ours.com", "focus": "pdf tools", "competitors": [
            {"domain": "rival.com", "line": "A", "note": "n1"}, {"domain": "other.io", "line": "B"}]}]}))
        for name, value in (("VAR", root / "var"), ("SEED", seed)):
            p = patch.object(watch, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.redirects = {}
        p = patch.object(watch, "fetch_title", lambda u: (f"title of {u.rsplit('/', 1)[-1]}", None, self.redirects.get(u)))
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(watch, "classify_pages", lambda pages, focus: {x["url"]: ("tool", 0.9) for x in pages})
        p.start()
        self.addCleanup(p.stop)
        self.sites = {}
        self.errors = {}

    def connect(self):
        db = watch.connect()
        self.addCleanup(db.close)
        return db

    def collect(self, d):
        errs = self.errors.get(d) or ([] if self.sites.get(d) else [f"https://{d}/robots.txt: HTTPError: 403"])
        return {"sitemaps": ["s"], "urls": dict.fromkeys(self.sites.get(d, []), None), "truncated": False, "errors": errs}

    def run_on(self, n, sites, errors=None):
        self.sites, self.errors = sites, errors or {}
        with patch.object(watch, "today", lambda: day(n)), patch.object(watch.time, "sleep", lambda s: None):
            self.assertTrue(watch.run(log=lambda s: None, collect=self.collect))

    def test_seed_import_and_edit(self):
        db = self.connect()
        self.assertEqual(watch.tracked_domains(db), ["other.io", "ours.com", "rival.com"])
        self.assertEqual(watch.edit(db, "add_competitor", project="ours.com", domain="https://www.New-Site.COM/x?y", line="A"), "")
        self.assertEqual(watch.edit(db, "add_competitor", project="ours.com", domain="not a domain"), "域名或项目不对")
        self.assertEqual(watch.edit(db, "add_competitor", project="nope.com", domain="x.com"), "域名或项目不对")
        self.assertEqual(watch.edit(db, "remove_competitor", project="ours.com", domain="other.io"), "")
        comps = [c["domain"] for c in watch.state(db)["projects"][0]["competitors"]]
        self.assertEqual(comps, ["rival.com", "new-site.com"])
        # 再连一次不会重新导入草稿（已经有项目了）
        self.assertEqual(len(watch.state(self.connect())["projects"][0]["competitors"]), 2)

    def test_baseline_then_changes_with_titles(self):
        u = "https://rival.com/"
        self.run_on(1, {"rival.com": [u + "a", u + "tools/b"]})
        db = self.connect()
        s = watch.summary(db, "rival.com")
        self.assertEqual(s["snap"]["n"], 2)
        self.assertIsNone(s["change"])  # 第一次只记基线
        self.run_on(0, {"rival.com": [u + "tools/b", u + "tools/c", u + "es/tools/d"]})
        s = watch.summary(db, "rival.com")
        self.assertEqual((s["change"]["added"], s["change"]["removed"], s["change"]["base"]), (2, 1, day(1)))
        self.assertEqual(s["change"]["sections"], [["/tools/", 2]])
        self.assertEqual(s["change"]["langs"], [["", 1], ["es", 1]])
        self.assertEqual(s["week"], {"added": 2, "removed": 1})
        det = watch.detail(db, "rival.com")
        self.assertEqual(det["removed"], [u + "a"])
        self.assertEqual({p["url"]: (p["title"], p["kind"], p["relevant"]) for p in det["added"]},
                         {u + "tools/c": ("title of c", "tool", 0.9), u + "es/tools/d": ("title of d", "tool", 0.9)})
        self.assertEqual([h["day"] for h in det["history"]], [day(0)])
        st = watch.state(db)
        self.assertTrue(st["lastRun"]["ok"])
        self.assertFalse(st["running"])

    def test_unreadable_day_is_not_all_removed_and_next_day_compares_with_last_good(self):
        u = "https://rival.com/"
        self.run_on(2, {"rival.com": [u + "a", u + "b"]})
        self.run_on(1, {})  # 这天读不到
        db = self.connect()
        self.assertEqual(watch.summary(db, "rival.com")["snap"]["n"], 0)
        self.assertIsNone(watch.summary(db, "rival.com")["change"])
        self.assertEqual(watch.summary(db, "rival.com")["snap"]["lastGood"], {"day":day(2), "n":2})
        self.run_on(0, {"rival.com": [u + "b", u + "c"]})
        ch = watch.summary(db, "rival.com")["change"]
        self.assertEqual((ch["added"], ch["removed"], ch["base"]), (1, 1, day(2)))

    def test_partial_read_keeps_unseen_pages_and_counts_no_removals(self):
        u = "https://rival.com/"
        self.run_on(1, {"rival.com": [u + "a", u + "b", u + "c"]})
        self.run_on(0, {"rival.com": [u + "a", u + "d"]}, {"rival.com": ["https://rival.com/blog-sitemap.xml: TimeoutError: timed out"]})
        db = self.connect()
        s = watch.summary(db, "rival.com")
        self.assertEqual((s["change"]["added"], s["change"]["removed"], s["snap"]["n"]), (1, 0, 4))
        # 默认地址的 404 不算没读全
        self.assertFalse(watch.partial("x.com", ["https://x.com/robots.txt: HTTPError: 404", "https://x.com/sitemap.xml: HTTPError: 404"]))

    def test_failed_monitoring_is_not_reported_as_success(self):
        self.run_on(0,{})
        self.assertFalse(watch.state(self.connect())['lastRun']['ok'])

    def test_partial_retry_preserves_confirmed_removal(self):
        u = "https://rival.com/"
        self.run_on(1, {"rival.com": [u+"a", u+"b"]})
        self.run_on(0, {"rival.com": [u+"a"]})
        self.run_on(0, {"rival.com": [u+"a"]}, {"rival.com": [u+"blog.xml: TimeoutError"]})
        result = watch.summary(self.connect(), "rival.com")
        self.assertEqual((result["snap"]["n"], result["change"]["removed"]), (1, 1))

    def test_failed_retry_same_day_keeps_the_good_snapshot(self):
        self.run_on(0, {"rival.com": ["https://rival.com/a", "https://rival.com/b"]})
        self.run_on(0, {})
        db = self.connect()
        snap = watch.summary(db, "rival.com")["snap"]
        self.assertEqual(snap["n"], 2)
        self.assertIn('403', snap['retryErrors'][0])
        self.run_on(0, {"rival.com": ["https://rival.com/a"]})
        self.assertFalse(watch.summary(db, "rival.com")["snap"].get("retryErrors"))

    def test_unknown_legacy_roots_never_learn_from_repeated_forbidden_robots(self):
        self.run_on(3, {"rival.com": ["https://rival.com/a", "https://rival.com/blog"]})
        db = self.connect()
        db.execute("DELETE FROM watch_meta WHERE k='sitemap:rival.com'")
        db.commit()
        for n in (2, 1):
            self.run_on(n, {"rival.com": ["https://rival.com/a"]},
                        {"rival.com": ["https://rival.com/robots.txt: HTTPError: 403"]})
            self.assertEqual(watch.detail(db, 'rival.com')['removed'], [])

    def test_robots_failure_with_same_sitemap_allows_removals(self):
        errors = {"rival.com": ["https://rival.com/robots.txt: HTTPError: 403"]}
        self.run_on(1, {"rival.com": ["https://rival.com/a", "https://rival.com/b"]}, errors)
        self.run_on(0, {"rival.com": ["https://rival.com/a"]}, errors)
        db = self.connect()
        self.assertEqual(watch.detail(db, 'rival.com')['removed'], ['https://rival.com/b'])
        watch.snapshot(db, 'rival.com', day(0), dict(self.collect('rival.com'), sitemaps=['another']))
        self.assertTrue(watch.summary(db, 'rival.com')['snap']['partial'])

    def test_many_unreadable_days_do_not_push_out_the_last_baseline(self):
        u = "https://rival.com/"
        self.run_on(watch.KEEP_SNAPS + 2, {"rival.com": [u + "a"]})
        for n in range(watch.KEEP_SNAPS + 1, 0, -1):
            self.run_on(n, {})
        self.run_on(0, {"rival.com": [u + "a", u + "b"]})
        ch = watch.summary(self.connect(), "rival.com")["change"]
        self.assertEqual((ch["added"], ch["removed"], ch["base"]), (1, 0, day(watch.KEEP_SNAPS + 2)))
        self.run_on(0, {"rival.com": [u + "a", u + "b", u + "c"]})
        ch = watch.summary(self.connect(), "rival.com")["change"]
        self.assertEqual((ch["added"], ch["removed"], ch["base"]), (2, 0, day(watch.KEEP_SNAPS + 2)))

    def test_redirected_pages_are_marked_and_not_classified(self):
        u = "https://rival.com/"
        self.redirects = {u + "blog/old": u + "product"}
        self.run_on(1, {"rival.com": [u + "x"]})
        self.run_on(0, {"rival.com": [u + "x", u + "blog/old", u + "tools/new"]})
        got = {p["url"]: (p["kind"], p["final"]) for p in watch.detail(self.connect(), "rival.com")["added"]}
        self.assertEqual(got, {u + "blog/old": (None, u + "product"), u + "tools/new": ("tool", None)})

    def test_titles_capped_per_day_across_runs(self):
        u = "https://rival.com/"
        with patch.object(watch, "TITLES_PER_DOMAIN", 2):
            self.run_on(1, {"rival.com": [u + "x"]})
            self.run_on(0, {"rival.com": [u + "x", u + "a1", u + "b1", u + "c1"]})
            self.run_on(0, {"rival.com": [u + "x", u + "a1", u + "b1", u + "c1", u + "d1", u + "e1"]})
        db = self.connect()
        self.assertEqual(db.execute("SELECT count(*) FROM watch_page WHERE domain='rival.com'").fetchone()[0], 2)

    def test_reappearing_page_shows_its_earlier_title(self):
        u = "https://rival.com/"
        self.run_on(3, {"rival.com": [u + "a"]})
        self.run_on(2, {"rival.com": [u + "a", u + "b"]})
        self.run_on(1, {"rival.com": [u + "a"]})
        self.run_on(0, {"rival.com": [u + "a", u + "b"]})
        det = watch.detail(self.connect(), "rival.com")
        self.assertEqual([(p["url"], p.get("title")) for p in det["added"]], [(u + "b", "title of b")])

    def test_seed_is_imported_only_once(self):
        db = self.connect()
        self.assertEqual(watch.edit(db, "remove_project", domain="ours.com"), "")
        self.assertEqual(watch.state(self.connect())["projects"], [])

    def test_default_sitemap_timeout_does_not_delete_unseen_pages(self):
        self.run_on(1, {'rival.com':['https://rival.com/old']})
        self.run_on(0, {'rival.com':['https://rival.com/new']},
                    {'rival.com':['https://rival.com/sitemap.xml: TimeoutError: timed out']})
        db = self.connect()
        self.assertTrue(watch.summary(db,'rival.com')['snap']['partial'])
        self.assertEqual(watch.detail(db,'rival.com')['removed'], [])
        self.assertFalse(watch.partial('rival.com',['https://rival.com/sitemap.xml: HTTPError: HTTP Error 404: Not Found']))

    def test_run_releases_lock_and_connection_on_errors(self):
        import sqlite3
        with patch.object(watch, '_lock', watch.threading.Lock()):
            with patch('builtins.open', side_effect=PermissionError), self.assertRaises(PermissionError):
                watch.run(collect=self.collect)
            self.assertFalse(watch._lock.locked())
            db = self.connect()
            with patch.object(watch, 'connect', return_value=db), patch.object(watch,'prune',side_effect=OSError):
                with self.assertRaises(OSError):
                    watch.run(log=lambda s:None,collect=self.collect)
            with self.assertRaises(sqlite3.ProgrammingError):
                db.execute('SELECT 1')
            self.assertFalse(watch.running())

    def test_running_sees_another_process_lock(self):
        self.connect()
        self.assertFalse(watch.running())
        with open(watch.VAR / "watch.lock", "w") as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertTrue(watch.running())
            self.assertFalse(watch.run(log=lambda s: None, collect=self.collect))  # 别处在跑：这次不跑
        self.assertFalse(watch.running())


if __name__ == "__main__":
    unittest.main()

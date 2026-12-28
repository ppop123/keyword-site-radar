"""竞对页站点地图接口。测试只用临时目录和本地快照。"""
import fcntl
import sqlite3
import sys
import tempfile
import threading
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import competitor_maps as maps
import runtime
import sitemap

SITE = "rival.example"
ROOT = "https://" + SITE + "/"
DAY = date.today()


class CompetitorMapsTests(unittest.TestCase):
    def test_www_tenant_is_not_a_platform_page(self):
        urls = dict.fromkeys(['https://www.pages.dev/one', 'https://other.pages.dev/one',
                              'https://www.app.pages.dev/one', 'https://www.example.com/one'])
        self.assertFalse(sitemap.site_pages(urls, 'pages.dev'))
        for name in ['www.pages.dev', 'app.pages.dev', 'example.com']:
            self.assertEqual(len(sitemap.site_pages(urls, name)),1)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "test #１"
        self.cache = self.root / "competitor-maps-v1.sqlite"
        self.enterContext(patch.object(runtime, "DATA_DIR", self.root))
        self.enterContext(patch.object(maps, "_aborted", {}))
        self.collect = self.enterContext(patch.object(sitemap, "collect"))
        self.enterContext(patch.object(sitemap, "open_public", side_effect=AssertionError))

    def snapshot(self, ago, paths, **opts):
        day = (DAY - timedelta(days=ago)).isoformat()
        self.collect.return_value = {"urls": {ROOT + p: "" for p in paths}, **opts}
        with patch.object(maps, "_day", return_value=day):
            self.assertTrue(maps.start([SITE])["started"])
            self.assertTrue(maps._pending.acquire(timeout=2))
            maps._pending.release()
        return day

    def read(self):
        return maps.summaries([SITE])["items"][SITE]

    def test_missing_database_or_tables_create_nothing(self):
        self.assertIsNone(self.read()["day"])
        self.assertFalse(self.root.exists())
        self.root.mkdir()
        sqlite3.connect(self.cache).close()
        self.assertIsNone(self.read()["n"])
        self.assertEqual(list(self.root.iterdir()), [self.cache])
        self.assertEqual(self.cache.stat().st_size, 0)
        self.collect.assert_not_called()

    def test_first_baseline_change_sample_and_zero(self):
        first = self.snapshot(2, ["old"])
        self.assertEqual(self.read(), dict(day=first, base=None, n=1, added=None, removed=None, urls=[],
                                           removedUrls=[], relastmod=None, error=""))
        pages = [str(i) for i in range(34)]
        second = self.snapshot(1, pages)
        state = maps.summaries([SITE, "other.example"])
        self.assertFalse(state["running"])
        self.assertIsNone(state["items"]["other.example"]["day"])
        self.assertEqual(state["items"][SITE], dict(day=second, base=first, n=34, added=34,
                         removed=1, urls=sorted(ROOT+p for p in pages)[:30], removedUrls=[ROOT+"old"], relastmod=0, error=""))
        self.snapshot(0, pages)
        self.assertEqual((self.read()["added"], self.read()["removed"]), (0, 0))

    def assert_unknown(self):
        item = self.read()
        self.assertTrue(item["error"])
        self.assertEqual((item["added"], item["removed"], item["urls"]), (None, None, []))

    def test_same_day_retry_failure_next_day_failure_and_recovery(self):
        self.snapshot(3, ["a"])
        day = self.snapshot(2, ["b"])
        self.snapshot(2, [], errors=["TimeoutError"])
        self.assert_unknown()
        self.assertIsNone(self.read()["n"])
        self.snapshot(1, [], errors=["HTTP 403"])
        self.assert_unknown()
        self.snapshot(0, ["b", "c"], errors=[ROOT + "robots.txt: HTTPError: 404"])
        self.assertEqual((self.read()["base"], self.read()["added"]), (day, 1))

    def test_incomplete_scan_or_incomplete_base_cannot_establish_changes(self):
        self.snapshot(3, ["a"])
        self.snapshot(2, ["b"], truncated=True)
        self.assert_unknown()
        self.snapshot(1, ["c"], errors=[ROOT + "part.xml: TimeoutError"])
        self.assert_unknown()
        self.snapshot(0, ["d"])
        self.assert_unknown()
        self.assertEqual(self.read()["n"], 1)

    def test_no_implicit_all_sites_or_overlapping_runs(self):
        self.assertEqual(maps.start([]), {"started": False, "running": False})
        self.root.mkdir()
        with (self.root/"competitor-maps.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(maps.start([SITE]), {"started": False, "running": True})
        self.collect.assert_not_called()

    def test_startup_failure_without_database_is_not_an_empty_baseline(self):
        with patch.object(maps.sqlite3, "connect", side_effect=sqlite3.OperationalError) as connect:
            self.assertTrue(maps.start([SITE])["started"])
            self.assertTrue(maps._pending.acquire(timeout=2))
            maps._pending.release()
            connect.assert_called_once()
        self.assert_unknown()
        self.assertFalse(self.cache.exists())

    def test_failed_attempt_day_and_no_unsafe_links(self):
        self.snapshot(2, ["old"])
        urls = [ROOT + "new", "https://other.example/no", "javascript:alert(1)", "https://login@rival.example/"]
        self.snapshot(1, [], urls=dict.fromkeys(urls))
        self.assertEqual(self.read()["urls"], [ROOT + "new"])
        self.assertEqual(self.read()["added"], 1)
        self.snapshot(0, [])
        self.assert_unknown()
        self.assertEqual(self.read()["day"], DAY.isoformat())

    def test_explicit_start_only_selected_domains_and_exception_hides_old_change(self):
        self.snapshot(1, ["a"])
        self.snapshot(0, ["b"])
        self.collect.reset_mock()
        entered = threading.Event()
        release = threading.Event()
        workers = []

        def collect(domain):
            workers.append(threading.current_thread())
            entered.set()
            release.wait(3)
            raise ValueError("simulated failure")

        self.collect.side_effect = collect
        try:
            self.assertEqual(maps.start([SITE, SITE]), {"started": True, "running": True})
            self.assertTrue(entered.wait(2))
            self.assertTrue(maps.summaries([SITE])["running"])
            self.assertEqual(maps.start(["other.example"]), {"started": False, "running": True})
        finally:
            release.set()
            if workers:
                workers[0].join(3)
        self.assertFalse(maps.summaries([SITE])["running"])
        self.collect.assert_called_once_with(SITE)
        self.assert_unknown()

    def test_isolated_even_if_old_service_is_running_and_classification_enabled(self):
        self.root.mkdir()
        legacy, ai = Mock(), Mock()
        ai.jev_key.return_value = "enabled-test-only"
        with (self.root/"watch.lock").open("w") as lock, patch.dict(sys.modules, {"ai": ai, "watch": legacy}):
            fcntl.flock(lock, fcntl.LOCK_EX)
            # 旧库是不可读取的占位目录。新功能不得打开它或读取旧项目的关注内容。
            (self.root/"cache.sqlite").mkdir()
            self.snapshot(1, [], urls={ROOT+"a":"2026-01-01", ROOT+"old":None})
            self.snapshot(0, [], urls={ROOT+"a":"2026-01-02", ROOT+"new":None})
            item = self.read()
            self.assertEqual((item["added"],item["removed"],item["relastmod"]), (1,1,1))
            self.assertEqual(item["removedUrls"], [ROOT+"old"])
            self.assertEqual(self.collect.call_count, 2)
            self.assertEqual(legacy.mock_calls, [])
            self.assertEqual(ai.mock_calls, [])
            self.assertEqual(set(p.name for p in self.root.iterdir()),
                             {"cache.sqlite", "watch.lock", "competitor-maps.lock", self.cache.name})

    def test_store_root_selects_only_its_own_snapshots(self):
        other = self.root.parent / "store"
        self.collect.return_value = {"urls": {ROOT+"a": None}}
        self.assertTrue(maps.start([SITE], root=other)["started"])
        self.assertTrue(maps._pending.acquire(timeout=2))
        maps._pending.release()
        self.assertEqual(maps.summaries([SITE], root=other)["items"][SITE]["n"], 1)
        self.assertIsNone(self.read()["n"])
        self.assertFalse(self.root.exists())


if __name__ == "__main__":
    unittest.main()

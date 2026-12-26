import gzip
import sys
import tempfile
import threading
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sitemap


FIXTURES = Path(__file__).resolve().parent / "testdata" / "sitemap"
PAGES = {
    "https://example.com/": "2026-01-01",
    "https://example.com/tools/one": None,
    "https://example.com/tools/two": None,
    "https://example.com/gzip/page": "2026-02-02",
    "https://example.com/text/one": None,
    "http://example.com/text/two": None,
}


class FixtureHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append((self.path, self.headers.get("User-Agent")))
        super().do_GET()

    def log_message(self, format, *args):
        pass


class CollectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sitemap._allow_private = True  # 假站点在 127.0.0.1 上
        cls.addClassCleanup(setattr, sitemap, "_allow_private", False)
        cls.temp = tempfile.TemporaryDirectory(dir=FIXTURES)
        cls.addClassCleanup(cls.temp.cleanup)
        directory = Path(cls.temp.name)
        cls.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(FixtureHandler, directory=str(directory))
        )
        cls.addClassCleanup(cls.server.server_close)
        cls.root = f"http://127.0.0.1:{cls.server.server_port}"
        for name in ("robots.txt", "index.xml", "urls.xml", "pages.txt"):
            text = (FIXTURES / name).read_text().replace("{root}", cls.root)
            (directory / name).write_text(text)
        compressed = (
            '<urlset><url><loc>https://example.com/gzip/page</loc>'
            '<lastmod>2026-02-02</lastmod></url></urlset>'
        )
        (directory / "packed.bin").write_bytes(gzip.compress(compressed.encode()))
        (directory / "broken.xml").write_text("<urlset><url>")
        (directory / "broken-gzip.bin").write_bytes(b"\x1f\x8bbroken")
        for name in ("fallback", "index-fallback", "empty-robots", "html-fallback"):
            (directory / name).mkdir()
        urlset = (FIXTURES / "urls.xml").read_bytes()
        (directory / "fallback" / "sitemap.xml").write_bytes(urlset)
        (directory / "empty-robots" / "robots.txt").write_text("User-agent: *\n")
        (directory / "empty-robots" / "sitemap.xml").write_bytes(urlset)
        index = f"<sitemapindex><sitemap><loc>{cls.root}/pages.txt</loc></sitemap></sitemapindex>"
        (directory / "index-fallback" / "sitemap_index.xml").write_text(index)
        (directory / "html-fallback" / "sitemap.xml").write_text("<html><body>Not found</body></html>")
        (directory / "html-fallback" / "sitemap_index.xml").write_text(index)
        thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        self.server.requests = []

    def collect(self, **kwargs):
        return sitemap.collect("example.com", root=self.root, delay=0, **kwargs)

    def test_http_errors_close_responses_and_preserve_failure_details(self):
        responses = []
        errors = []

        def failed(url, **kwargs):
            body = BytesIO(b'not found')
            responses.append(body)
            error = HTTPError(url, 404, 'Not Found', {}, body)
            errors.append(error)
            self.addCleanup(error.close)
            raise error

        with patch.object(sitemap, 'open_public', side_effect=failed):
            result = self.collect()
        self.assertTrue(responses)
        self.assertTrue(all(body.closed for body in responses))
        self.assertEqual(result['urls'], {})
        self.assertEqual(len(result['errors']), len(responses))
        self.assertTrue(all('HTTPError' in error and '404' in error for error in result['errors']))

    def test_index_gzip_text_cycles_and_errors(self):
        result = self.collect(user_agent="Sitemap test agent")
        self.assertEqual(result["urls"], PAGES)
        read_names = ("index.xml", "urls.xml", "packed.bin", "pages.txt", "broken.xml", "broken-gzip.bin")
        self.assertEqual(result["sitemaps"], [f"{self.root}/{name}" for name in read_names])
        self.assertFalse(result["truncated"])
        self.assertEqual(len(result["errors"]), 3)
        for name in ("missing.xml", "broken.xml", "broken-gzip.bin"):
            self.assertTrue(any(name in error for error in result["errors"]))
        paths = [path for path, _ in self.server.requests]
        self.assertEqual(paths.count("/index.xml"), 1)
        self.assertEqual(len(paths), 8)
        self.assertTrue(all(agent == "Sitemap test agent" for _, agent in self.server.requests))

    def test_declared_sitemap_missing_is_not_an_optional_probe(self):
        import watch
        def read(url, **kwargs):
            if url.endswith('robots.txt'):
                return BytesIO(b'Sitemap: https://example.com/sitemap.xml')
            raise HTTPError(url, 404, 'Not Found', {}, BytesIO())
        with patch.object(sitemap, 'open_public', side_effect=read):
            result = sitemap.collect('example.com', delay=0)
        self.assertTrue(watch.partial('example.com', result['errors']))

    def test_missing_or_empty_robots_falls_back_to_sitemap(self):
        for name in ("fallback", "empty-robots"):
            with self.subTest(name=name):
                result = sitemap.collect("example.com", root=f"{self.root}/{name}/", delay=0)
                self.assertEqual(result["urls"], dict(list(PAGES.items())[:3]))
                self.assertEqual(result["sitemaps"], [f"{self.root}/{name}/sitemap.xml"])
                self.assertFalse(result["truncated"])

    def test_second_fallback_is_an_index(self):
        result = sitemap.collect("example.com", root=f"{self.root}/index-fallback", delay=0)
        self.assertEqual(result["urls"], dict(list(PAGES.items())[-2:]))
        self.assertEqual(result["sitemaps"], [f"{self.root}/index-fallback/sitemap_index.xml", f"{self.root}/pages.txt"])
        self.assertEqual([path for path, _ in self.server.requests], [
            "/index-fallback/robots.txt", "/index-fallback/sitemap.xml",
            "/index-fallback/sitemap_index.xml", "/pages.txt",
        ])

    def test_max_files_stops_requests_including_failed_files(self):
        result = self.collect(max_files=5)
        self.assertTrue(result["truncated"])
        self.assertEqual(len(self.server.requests), 6)
        self.assertEqual(len(result["sitemaps"]), 4)
        self.assertEqual(len(result["errors"]), 1)
        self.assertIn("missing.xml", result["errors"][0])

    def test_max_urls_limits_unique_pages(self):
        result = self.collect(max_urls=2)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["urls"], dict(list(PAGES.items())[:2]))
        # 读满就停：robots、index、第一个 urlset 之后不再下载
        self.assertEqual([path for path, _ in self.server.requests], ["/robots.txt", "/index.xml", "/urls.xml"])

    def test_sitemap_xml_found_skips_sitemap_index(self):
        sitemap.collect("example.com", root=f"{self.root}/fallback", delay=0)
        self.assertEqual([path for path, _ in self.server.requests], ["/fallback/robots.txt", "/fallback/sitemap.xml"])

    def test_html_error_page_at_sitemap_xml_still_tries_sitemap_index(self):
        result = sitemap.collect("example.com", root=f"{self.root}/html-fallback", delay=0)
        self.assertEqual(result["urls"], dict(list(PAGES.items())[-2:]))
        self.assertTrue(any("html-fallback/sitemap.xml" in e for e in result["errors"]))

    def test_private_addresses_are_not_fetched(self):
        with patch.object(sitemap, "_allow_private", False):
            result = self.collect()
        self.assertEqual(self.server.requests, [])
        self.assertEqual(result["urls"], {})
        self.assertIn("not a public address", result["errors"][0])

    def test_oversized_file_and_gzip_bomb_are_errors(self):
        with patch.object(sitemap, "MAX_BYTES", 60):
            result = sitemap.collect("example.com", root=f"{self.root}/fallback", delay=0)
            self.assertEqual(result["urls"], {})
            self.assertTrue(any("sitemap.xml: ValueError: too large" in e for e in result["errors"]))
            with self.assertRaises(ValueError):
                sitemap._parse(gzip.compress(b"<urlset>" + b" " * 1000 + b"</urlset>"))

    def test_zero_limits(self):
        for option in ("max_files", "max_urls"):
            with self.subTest(option=option):
                result = self.collect(**{option: 0})
                self.assertEqual(result["urls"], {})
                self.assertTrue(result["truncated"])

    def test_delay_between_requests_and_default_user_agent(self):
        with patch.object(sitemap.time, "sleep") as sleep:
            sitemap.collect("example.com", root=self.root, delay=0.125)
        self.assertEqual(sleep.call_count, len(self.server.requests) - 1)
        self.assertTrue(all(call.args == (0.125,) for call in sleep.call_args_list))
        self.assertTrue(all(agent == sitemap.UA for _, agent in self.server.requests))


class HelperTests(unittest.TestCase):
    def test_public_url_checks_every_resolved_address(self):
        def fake(host, *a, **k):
            ips = {"pub.example": ["93.184.216.34"], "lan.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "127.0.0.1"]}[host]
            return [(2, 1, 6, "", (ip, 80)) for ip in ips]
        with patch.object(sitemap.socket, "getaddrinfo", fake):
            self.assertTrue(sitemap.public_url("https://pub.example/a"))
            self.assertFalse(sitemap.public_url("http://lan.example/admin"))
            self.assertFalse(sitemap.public_url("http://mixed.example/"))
        self.assertFalse(sitemap.public_url("http://127.0.0.1:18793/watch/run"))
        self.assertFalse(sitemap.public_url("http://[::1]/"))
        self.assertFalse(sitemap.public_url("file:///etc/passwd"))

    def test_dns_retry_and_cached_https_only_for_known_public_sites(self):
        def resolved(ip):
            return [(2, 1, 6, '', (ip,443))]
        host = 'pub.example'
        url = 'https://pub.example/sitemap.xml'
        saved = {}
        with patch.object(sitemap.socket, 'getaddrinfo', side_effect=[sitemap.socket.gaierror(), resolved('93.184.216.34')]), \
                patch.object(sitemap.time, 'sleep'), patch.object(sitemap,'_request_ip',return_value=BytesIO(b'ok')):
            with sitemap.open_public(url, timeout=3, headers={}, addresses=saved) as r:
                self.assertEqual(r.read(),b'ok')
        self.assertIn(host, saved)
        with patch.object(sitemap.socket,'getaddrinfo',return_value=resolved('198.18.0.11')), \
                patch.object(sitemap,'_request_ip',return_value=BytesIO(b'safe')) as alt:
            with sitemap.open_public(url, timeout=3, headers={}, addresses=saved) as r:
                self.assertEqual(r.read(),b'safe')
            self.assertEqual(alt.call_count,1)
            for other in ['https://other.example/', 'http://pub.example/', 'https://pub.example:444/', 'https://u@pub.example/']:
                with self.assertRaises(ValueError):
                    sitemap.open_public(other,timeout=3,headers={},addresses=saved)
            with patch.object(sitemap.time,'time',return_value=saved[host]['at']+8*86400):
                with self.assertRaises(ValueError):
                    sitemap.open_public(url,timeout=3,headers={},addresses=saved)
            self.assertEqual(alt.call_count,1)
        for ips in [resolved('127.0.0.1'), resolved('192.168.1.1'), resolved('198.18.1.1') + resolved('10.0.0.1')]:
            with patch.object(sitemap.socket,'getaddrinfo',return_value=ips), patch.object(sitemap,'_request_ip') as alt:
                with self.assertRaises(ValueError):
                    sitemap.open_public(url,timeout=3,headers={},addresses=saved)
                alt.assert_not_called()

    def test_address_cache_includes_redirect_hosts_but_never_private_targets(self):
        url = 'https://pub.example/sitemap.xml'
        addresses = {}
        def resolve(host,*args,**kwargs):
            return [(2,1,6,'',('93.184.216.34' if host.endswith('.example') else '127.0.0.1',443))]
        def moved(host):
            return HTTPError(url,301,'Moved',{'Location':'https://'+host+'/'},BytesIO())
        with patch.object(sitemap.socket,'getaddrinfo',side_effect=resolve), \
                patch.object(sitemap,'_request_ip',side_effect=[moved('www.pub.example'),BytesIO(b'ok'),moved('localhost')]) as get:
            with sitemap.open_public(url,timeout=2,headers={},addresses=addresses) as r:
                self.assertEqual(r.read(),b'ok')
            self.assertEqual(set(addresses),{'pub.example','www.pub.example'})
            with self.assertRaises(ValueError):
                sitemap.open_public(url,timeout=2,headers={},addresses=addresses)
            self.assertEqual(get.call_count,3)

    def test_addresses_deduplicate_and_try_both_families_with_a_deadline(self):
        infos = [(2,1,6,'',(ip,443)) for ip in ['1.1.1.1','1.1.1.1','8.8.8.8','2606:4700:4700::1111']]
        addresses = {}
        with patch.object(sitemap.socket, 'getaddrinfo', return_value=infos), \
                patch.object(sitemap, '_request_ip', side_effect=[OSError(), OSError(), BytesIO(b'ok')]) as req:
            with sitemap.open_public('https://x.example/', timeout=12, headers={}, addresses=addresses) as stream:
                self.assertEqual(stream.read(), b'ok')
            calls = req.call_args_list
            self.assertEqual([str(c.args[1]) for c in calls], ['1.1.1.1','2606:4700:4700::1111','8.8.8.8'])
            self.assertLessEqual(calls[0].args[2],4)
            self.assertEqual(calls[0].kwargs['read_timeout'],12)
            self.assertEqual(addresses['x.example']['ip'], '8.8.8.8')

    def test_http_proxy_preserves_host_inside_tunnel(self):
        with patch.object(sitemap.socket, 'getaddrinfo', return_value=[(2,1,6,'',('1.1.1.1',80))]), \
                patch.object(sitemap.urllib.request, 'getproxies', return_value={'http':'http://proxy.example:8080'}), \
                patch.object(sitemap.urllib.request, 'proxy_bypass', return_value=False), \
                patch.object(sitemap, 'HTTPConnection') as client:
            conn = client.return_value
            conn.getresponse.return_value.status = 200
            with sitemap.open_public('http://blog.example/map', timeout=5, headers={}):
                self.assertEqual(conn.request.call_args.kwargs['headers']['Host'],'blog.example')
                conn.set_tunnel.assert_called_once_with('1.1.1.1',80)
                self.assertEqual(conn.request.call_args.args[1],'/map')

    def test_normal_lookup_connects_to_checked_address_and_quotes_redirect(self):
        from unittest.mock import MagicMock
        first, second = MagicMock(status=302), MagicMock(status=200)
        second.geturl.side_effect = lambda: second.url
        second.__enter__.return_value = second
        first.headers = {'Location': '/my files/map%20one.xml'}
        with patch.object(sitemap.socket,'getaddrinfo',return_value=[(2,1,6,'',('93.184.216.34',443))]), \
                patch.object(sitemap.urllib.request, 'getproxies', return_value={}), \
                patch.object(sitemap, 'HTTPConnection') as client, patch.object(sitemap.ssl,'create_default_context') as tls:
            conn = client.return_value
            conn.getresponse.side_effect = [first,second]
            with sitemap.open_public('https://pub.example/', timeout=5, headers={}, addresses={}) as response:
                self.assertEqual(response.geturl(), 'https://pub.example/my%20files/map%20one.xml')
            self.assertEqual(client.call_args.args, ('93.184.216.34',443))
            self.assertEqual(conn.request.call_args.args[1],'/my%20files/map%20one.xml')
            self.assertEqual(conn.request.call_args.kwargs['headers']['Host'],'pub.example')
            self.assertEqual(tls.return_value.wrap_socket.call_args.kwargs['server_hostname'],'pub.example')

    def test_redirect_to_private_address_is_refused(self):
        url = 'https://93.184.216.34/a'
        redirect = HTTPError(url, 302, 'Found', {'Location':'http://192.168.50.9/admin/reset'}, BytesIO())
        with patch.object(sitemap, '_request_ip', side_effect=redirect) as request:
            with self.assertRaisesRegex(ValueError, 'not a public address'):
                sitemap.open_public(url, timeout=3, headers={})
            request.assert_called_once()

    def test_multi_member_gzip_keeps_every_member_and_truncated_gzip_fails(self):
        data = gzip.compress(b"https://example.com/a\n") + gzip.compress(b"https://example.com/b\n")
        is_index, entries = sitemap._parse(data)
        self.assertEqual([u for u, _ in entries if u], ["https://example.com/a", "https://example.com/b"])
        with self.assertRaises(EOFError):
            sitemap._parse(gzip.compress(b"<urlset></urlset>" * 50)[:-8])

    def test_parse_xml_gzip_text_and_namespaced_index(self):
        xml = (FIXTURES / "urls.xml").read_bytes()
        text = (FIXTURES / "pages.txt").read_bytes()
        for data, expected in ((xml, dict(list(PAGES.items())[:3])),
                               (gzip.compress(xml), dict(list(PAGES.items())[:3])),
                               (text, dict(list(PAGES.items())[-2:]))):
            is_index, entries = sitemap._parse(data)
            self.assertFalse(is_index)
            self.assertEqual({url: lastmod for url, lastmod in entries if sitemap._http_url(url)}, expected)
        index = (FIXTURES / "index.xml").read_bytes().replace(b"{root}", b"http://127.0.0.1")
        is_index, entries = sitemap._parse(index)
        self.assertTrue(is_index)
        self.assertEqual(next(entries), ("http://127.0.0.1/urls.xml", None))

    def test_collect_continues_after_unknown_xml_encoding(self):
        robots = b"Sitemap: http://127.0.0.1/bad.xml\nSitemap: http://127.0.0.1/good.xml\n"
        bad = b'<?xml version="1.0" encoding="unknown-encoding"?><urlset />'
        good = (FIXTURES / "urls.xml").read_bytes()
        with patch.object(sitemap, "_allow_private", True), \
                patch.object(sitemap, "open_public", side_effect=[BytesIO(data) for data in (robots, bad, good)]):
            result = sitemap.collect("example.com", root="http://127.0.0.1", delay=0)
        self.assertEqual(result["urls"], dict(list(PAGES.items())[:3]))
        self.assertEqual(result["sitemaps"], ["http://127.0.0.1/bad.xml", "http://127.0.0.1/good.xml"])
        self.assertEqual(len(result["errors"]), 1)
        self.assertIn("bad.xml: LookupError", result["errors"][0])

    def test_diff_sorted_changes_and_missing_lastmod(self):
        prev = {"z": "old", "a": "old", "gone-z": None, "gone-a": None, "unknown": None, "lost": "old"}
        cur = {"z": "new", "a": "new", "new-z": None, "new-a": None, "unknown": "new", "lost": None}
        self.assertEqual(sitemap.diff(prev, cur), {
            "added": ["new-a", "new-z"], "removed": ["gone-a", "gone-z"], "relastmod": ["a", "z"],
        })
        self.assertEqual(sitemap.diff(cur, cur), {"added": [], "removed": [], "relastmod": []})

    def test_sections_languages_regions_home_and_single_segments(self):
        paths = ("/", "/about", "/tools/x", "/pt-br/tools/x", "/ES/tools/y", "/zh-cn/tools/z",
                 "/ai/", "/en/", "/pt/hello", "/ae/news/post", "/xx/blog/item")
        urls = {f"https://example.com{path}?query=ignored": None for path in paths}
        self.assertEqual(sitemap.sections(urls), {
            "by_section": [("/", 5), ("/tools/", 4), ("/news/", 1), ("/xx/", 1)],
            "by_lang": [("", 5), ("ae", 1), ("en", 1), ("es", 1), ("pt", 1), ("pt-br", 1), ("zh-cn", 1)],
        })
        self.assertEqual(sitemap.sections([]), {"by_section": [], "by_lang": []})


if __name__ == "__main__":
    unittest.main()

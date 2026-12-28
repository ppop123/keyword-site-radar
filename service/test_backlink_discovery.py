import io
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import backlink_discovery as discovery


def page(html):
    response = io.BytesIO(html.encode())
    response.headers = {"Content-Type": "text/html"}
    return response


class DiscoveryTests(unittest.TestCase):
    def test_cached_tenant_is_not_a_platform_entry(self):
        self.assertFalse(discovery.valid_entry("pages.dev", "https://www.pages.dev/submit"))
        self.assertTrue(discovery.valid_entry("www.pages.dev", "https://www.pages.dev/submit"))

    def setUp(self):
        self.dns = self.enterContext(patch("sitemap.socket.getaddrinfo", return_value=[(0, 0, 0, "", ("1.1.1.1", 443))]))
        self.request = self.enterContext(patch("sitemap._request_ip"))

    def test_only_public_hostnames_and_cache_urls_without_dns(self):
        for host in (None, "", "localhost", "127.0.0.1", "::1", "10.0.0.4", "1.1.1.1", "ai.invalid",
                     "a.local", "user@sample.org", "example.org/submit", "a.test", "server.home.arpa"):
            with self.subTest(host=host):
                self.assertIs(discovery.eligible_site(host), False)
                with self.assertRaises(ValueError):
                    discovery.discover(host)
        self.assertTrue(discovery.eligible_site("sample.org"))
        self.assertTrue(discovery.valid_entry("sample.org", "https://www.sample.org/en/submit-tool/"))
        self.assertFalse(discovery.valid_entry("sample.org", None))
        self.assertFalse(discovery.valid_entry("127.0.0.1", "https://127.0.0.1/submit"))
        self.dns.assert_not_called()

    def test_same_site_public_homepage_uses_actual_anchor_only(self):
        self.request.side_effect = [
            HTTPError("", 301, "", {"Location": "https://www.sample.org/en/"}, None),
            page('''<a href="/contact">Contact Us</a><a href="/write-for-us">Write for us</a>
                <footer><a href="apply"><span>List</span> your AI tool</a></footer>''')]
        result = discovery.discover("sample.org")
        self.assertEqual(result, {
            '提交线索':dict(url="https://www.sample.org/en/apply",explicit=False),
            '投稿线索':dict(url="https://www.sample.org/write-for-us",explicit=True),
            '联系线索':dict(url="https://www.sample.org/contact",explicit=False),
        })
        self.assertEqual([c.args[0] for c in self.request.call_args_list],
                         ["https://sample.org/", "https://www.sample.org/en/"])
        for call in self.request.call_args_list:
            self.assertEqual(str(call.args[1]), "1.1.1.1")
            self.assertLessEqual(call.kwargs["read_timeout"], 12)
            self.assertNotRegex(str(call.args[3]).lower(), "cookie|authorization|referer")

    def test_labels_paths_and_priority(self):
        for html, kind in [
            ('<a href="/contact">Contact</a><a href="/write-for-us">Guidelines</a>', '投稿'),
            ('<a href="/contact">Contact</a><a href="/editor">我要投稿</a>', '投稿'),
            ('<a href="/de/submit-tool">Einreichen</a>', '提交'),
            ('<a href="/add">提交网站</a>', '提交'),
            ('<a href="/list">Submit a product</a>', '提交'),
            ('<a href="/start">Submit your AI tool for free</a>', '提交'),
            ('<a href="/start">Add a listing</a>', '提交'),
            ('<a href="/editor">Submit a guest post</a>', '投稿'),
            ('<a href="/help" aria-label="Contact us"></a>', '联系'),
            ('<a href="/contact">Contact us</a><a href="/sponsor">Advertise with us</a>', '推广'),
            ('<a href="/apply">Submit a sponsored article</a>', '推广'),
        ]:
            with self.subTest(html=html):
                self.request.return_value = page(html)
                self.assertEqual(next(iter(discovery.discover("sample.org"))), kind + "线索")

    def test_explicit_requires_agreement_between_text_and_path(self):
        for path, label, explicit in [
            ('/submit-tool','Submit your AI tool',True),('/en/submit','提交产品',True),
            ('/write-for-us/','Write for us',True),('/apply','Submit a tool',False),
            ('/submit','Learn more',False),('/contact','Contact us',False),
            ('/pricing/submit','Submit your tool',False),('/advertise','Advertise',False),
            ('/write-for-us','Submit an app',False),('/paid/submit','Submit an app',False)]:
            self.request.return_value=page(f'<a href="{path}">{label}</a>')
            self.assertEqual(next(iter(discovery.discover("sample.org").values()))["explicit"],explicit,path)

    def test_reject_unsafe_links_in_cache_and_on_page(self):
        for url in ("https://sample.org:99/submit", "https://sample.org:bad/submit",
                    "https://name@sample.org/submit", "https://sample.org.evil.biz/submit",
                    "https://sub.sample.org/submit", "http://sample.org/submit",
                    "https://sample.org/submit?key=x", "https://sample.org/submit#secret",
                    "https://sample.org/log%2569n/submit", "https://sample.org/admin/add",
                    "https://sample.org/redirect/submit", "https://sample.org/\\submit",
                    "https://sample.org/%2f%2foutside.org/submit", "https://[bad/submit",
                    "javascript:alert(1)", "https://sample.org/"):
            with self.subTest(url=url):
                self.assertFalse(discovery.valid_entry("sample.org", url))
                self.request.return_value = page(f'<a href="{url}">Submit a tool</a>')
                self.assertEqual(discovery.discover("sample.org"), {})

    def test_unknown_page_has_no_fabricated_entry(self):
        self.request.return_value = page('''<a href="/submit">Submit a comment</a>
            <a href="/blog/how-to-submit-an-article">How to submit an article</a>
            <a href="/feedback">Submit feedback</a><a href="/pricing">Pricing</a>
            <template><a href="/submit-tool">Submit a tool</a></template>
            <div hidden><a href="/submit-tool">Submit a tool</a></div>
            <script>"<a href='/write-for-us'>Write for us</a>"</script>
            <!-- <a href="/contact">Contact Us</a> -->''')
        self.assertEqual(discovery.discover("sample.org"), {})
        self.request.return_value = page('<base href="https://other.org/"><a href="/submit">Submit a tool</a>')
        self.assertEqual(discovery.discover("sample.org"), {})
        self.request.return_value = page('''<a href="///outside.org/submit">Submit tool</a>
            <a href="https:///submit">Submit a product</a>
            <a href="https://other.org" href="/submit-tool">List your product</a>
            <a href="/comment/new">Submit tool</a>''')
        self.assertEqual(discovery.discover("sample.org"), {})
        self.assertEqual(self.request.call_count, 3)

    def test_relative_double_slash_does_not_change_path(self):
        for html in ('<a href="forms//submit-tool">Submit a tool</a>',
                     '<base href="forms//new/"><a href="submit-tool">Submit a tool</a>',
                     '<base href="forms/%2e%2e/../"><a href="submit-tool">Submit a tool</a>',
                     '<a href="forms/%2e%2e/../submit-tool">Submit a tool</a>',
                     '<a href="forms/%2E./../submit-tool">Submit a tool</a>',
                     '<a href="forms/%2e%2e/submit-tool">Submit a tool</a>'):
            self.request.return_value=page(html)
            self.assertEqual(discovery.discover("sample.org"),{})

    def test_first_base_applies_to_earlier_and_later_links(self):
        for html, expected in [
            ('<a href="submit">Submit tool</a><base href="/de/">', "/de/submit"),
            ('<a href="/v1%2E0/submit-tool">Submit tool</a>', "/v1%2E0/submit-tool"),
            ('<base href="/v1%2e0/"><a href="submit-tool">Submit tool</a>', "/v1%2e0/submit-tool"),
            ('<base target="_blank"><base href="/en/"><base href="/de/"><a href="submit">Submit tool</a>', "/en/submit"),
            ('<base href=""><base href="/de/"><a href="submit">Submit tool</a>', "/submit"),
            ('<base style="display:none" href="/en/"><a href="submit">Submit tool</a>', "/en/submit"),
            ('<template><base href="/other/"></template><a href="submit">Submit tool</a>', "/submit"),
        ]:
            with self.subTest(html=html):
                self.request.return_value = page(html)
                result = discovery.discover("sample.org")
                self.assertEqual(result["提交线索"]["url"], "https://sample.org" + expected)

    def test_unsafe_base_never_falls_back_to_origin_or_second_base(self):
        for base in ("//other.org/", "https://[bad/", "///outside.org/", "https:///other.org",
                     "/private/", "/?token=secret", "https://user@sample.org/", "/%2f%2foutside.org/",
                     "javascript:noop", "\\\\outside.org\\", "https://"):
            with self.subTest(base=base):
                self.request.return_value = page(f'<a href="submit">Submit tool</a><base href="{base}">'
                                                 '<base href="/en/"><a href="write-for-us">Contribute</a>')
                self.assertEqual(discovery.discover("sample.org"), {})

    def test_failures_are_distinct_from_no_entry(self):
        for failure in (TimeoutError(), HTTPError("", 302, "", {"Location": "//other.org/"}, None)):
            self.request.side_effect = failure
            with self.assertRaises(ValueError):
                discovery.discover("sample.org")
        self.assertEqual(self.request.call_count, 2)
        self.dns.return_value = [(0, 0, 0, "", ("192.168.0.1", 443))]
        with self.assertRaises(ValueError):
            discovery.discover("sample.org")
        self.assertEqual(self.request.call_count, 2)

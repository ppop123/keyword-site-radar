import json
from pathlib import Path
import runpy
import subprocess
import unittest
import site_domains as sites


class HostRules(unittest.TestCase):
    def test_extension_suffix_snapshot_and_host_rules_match_service(self):
        root = Path(__file__).resolve().parents[1]
        bundle = runpy.run_path(str(root/'test/bundle_report_suffixes.py'))['bundle']
        self.assertEqual((root/'extension/report-suffixes.js').read_text(encoding='utf-8'), bundle())
        # 按后缀表逐条核对普通规则、通配符、例外和托管平台。
        cases = ['WWW.Example.com.', 'www.tools.example.com', 'www.sample.test', 'www.com',
                 'www.ck', 'www.example.ck', 'www.www.pages.dev', 'www.city.kawasaki.jp']
        for table in (sites.NORMAL, sites.WILD, sites.EXC):
            cases.extend('www.' + name for name in table)
            cases.extend('www.studio.' + name for name in table)
        js = """
            require('./extension/report-suffixes.js');
            require('./extension/report-links.js');
            const hosts=JSON.parse(require('fs').readFileSync(0,'utf8'));
            process.stdout.write(JSON.stringify(hosts.map(h=>[ReportHost.siteKey(h),ReportHost.withoutWww(h)])));
        """
        results = json.loads(subprocess.check_output(['node','-e',js], cwd=root,
                                                     input=json.dumps(cases), text=True, timeout=45))
        self.assertEqual(len(results),len(cases))
        for h,actual in zip(cases,results):
            self.assertEqual(actual,[(sites.classify(h) or (None,))[0],sites.without_www(h)],h)

    def test_www_name_or_alias(self):
        for host,expected in [
            ('www.example.com','example.com'),('www.docs.example.com','docs.example.com'),
            ('www.www.example.com','example.com'),('www.www.www.pages.dev','www.pages.dev'),
            ('www.www.co.uk','www.co.uk'),('www.www.com','www.com'),
            ('www.pages.dev','www.pages.dev'),('www.demo.pages.dev','demo.pages.dev'),
            ('www.co.uk','www.co.uk'),('www.com','www.com'),('www.ck','www.ck'),
            ('www.city.kawasaki.jp','city.kawasaki.jp'),('www.example.ck','www.example.ck'),
        ]:
            with self.subTest(host=host):
                self.assertEqual(sites.without_www(host),expected)
                self.assertEqual(sites.without_www(expected),expected)

    def test_same_site(self):
        self.assertTrue(sites.same_site('www.blog.example.com','example.com'))
        self.assertTrue(sites.same_site('www.studio.pages.dev','studio.pages.dev'))
        self.assertFalse(sites.same_site('www.pages.dev','pages.dev'))
        self.assertFalse(sites.same_site('studio.pages.dev','other.pages.dev'))
        self.assertFalse(sites.same_site('pages.dev','pages.dev.example.org'))

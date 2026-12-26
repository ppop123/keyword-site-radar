"""Release invariants independent of Chrome and external accounts."""
import json
from pathlib import Path
import re
import unittest
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / 'extension'


class SourceTests(unittest.TestCase):
    def test_hosted_snapshot_schema(self):
        hosted = json.loads((EXT / 'seed/hosted.json').read_text())
        self.assertIsInstance(hosted, dict)
        self.assertEqual(set(hosted), {'vercel.app', 'github.io', 'netlify.app', 'pages.dev',
                                       'lovable.app', 'onrender.com', 'replit.app'})
        for platform, snapshot in hosted.items():
            with self.subTest(platform=platform):
                self.assertIsInstance(snapshot, dict)
                self.assertEqual(set(snapshot), {'at', 'coverage', 'total', 'items'})
                for field in ('at', 'coverage', 'total'):
                    self.assertIs(type(snapshot[field]), int)
                self.assertGreater(snapshot['at'], 0, 'Expected a positive timestamp in milliseconds')
                self.assertGreaterEqual(snapshot['total'], 0)
                self.assertEqual(snapshot['coverage'], min(300, snapshot['total']))
                self.assertIsInstance(snapshot['items'], list)
                seen, pages = set(), 0
                for row in snapshot['items']:
                    self.assertIsInstance(row, dict)
                    self.assertEqual(set(row), {'d', 'clicks', 'share', 'kws', 'pages', 'tops', 'url'})
                    domain = row['d'].lower()
                    self.assertRegex(domain, r'^(?:[a-z0-9_-]+\.)+' + re.escape(platform) + r'\Z')
                    self.assertNotIn(domain, seen)
                    seen.add(domain)
                    self.assertNotRegex(row['url'], r'[?#\s\\]')
                    url = urlsplit(row['url'])
                    self.assertIn(url.scheme, ('http', 'https'))
                    self.assertIsNone(url.username)
                    self.assertIsNone(url.password)
                    self.assertIn(url.hostname, (domain, 'www.' + domain))
                    for field in ('clicks', 'share'):
                        value = row[field]
                        if value is not None:
                            self.assertIn(type(value), (int, float))
                            self.assertTrue(0 <= value < float('inf'))
                    self.assertIs(type(row['kws']), int)
                    self.assertGreaterEqual(row['kws'], 0)
                    self.assertIs(type(row['pages']), int)
                    self.assertGreater(row['pages'], 0)
                    pages += row['pages']
                    self.assertIsInstance(row['tops'], list)
                    self.assertTrue(all(isinstance(word, str) and word.strip() for word in row['tops']))
                # The source coverage includes pages excluded by the subdomain filter.
                self.assertLessEqual(pages, snapshot['coverage'])

    def test_single_service_identity(self):
        import runtime
        import server
        import watch
        import apiconfig
        import trends
        import kd
        manifest = json.loads((EXT / 'manifest.json').read_text())
        self.assertEqual(manifest['version'], runtime.VERSION)
        self.assertEqual(server.PORT, runtime.PORT)
        api = f'http://127.0.0.1:{runtime.PORT}'
        self.assertIn(api + '/*', manifest['host_permissions'])
        for file in ('panel.js', 'backlinks-page.js'):
            self.assertIn(api, (EXT / file).read_text())
        self.assertEqual(runtime.DATA_DIR, Path.home() / 'Library/Application Support/KeywordSiteRadar')
        for root in (server.VAR, watch.VAR, apiconfig.PATH.parent, trends.CACHE.parent, kd.CACHE.parent):
            self.assertEqual(root, runtime.DATA_DIR)

    def test_no_personal_service_or_autosync(self):
        self.assertNotIn('alarms', json.loads((EXT / 'manifest.json').read_text())['permissions'])
        self.assertNotIn('fetch(', (EXT / 'sw.js').read_text())
        for pattern in ('extension/*.js', 'extension/*.json', 'service/web/*.js', 'service/*.py'):
            for path in ROOT.glob(pattern):
                if path.name.startswith('test_'):
                    continue
                self.assertNotRegex(path.read_text(), r'127\.0\.0\.1:8793\b|launchctl|/Users/|启动服务\.command|\bfid[=:]|kwscout|/webcafe/updates', str(path.name))

    def test_clean_active_snapshots_and_assets(self):
        import words
        wc = json.loads((EXT / 'seed/webcafe.json').read_text())
        self.assertEqual(set(wc), {'items', 'at', 'fullAt', 'batch', 'checkedAt', 'meta'})
        self.assertTrue(wc['batch']['at'] > 0 and wc['items'])
        self.assertEqual(set(wc['batch']), {'at', 'id'})
        self.assertTrue(all(set(row) == {'found', 'pages'} for row in wc['meta'].values()))
        words._validate(wc)
        for row in wc['items']:
            self.assertFalse(set(row) - {'kw','slug','gpts','desc','groups','tags','verdict','dir','fieldAt','sourceAt'})
        refs = json.loads((EXT / 'seed/stripe-ref.json').read_text())
        self.assertEqual(set(refs), {'items','at','total'})
        self.assertTrue(refs['items'])
        self.assertEqual(len(refs['items']), refs['total'])
        self.assertEqual(len({row['d'] for row in refs['items']}), refs['total'])
        for item in refs['items']:
            self.assertEqual(set(item), {'d','share','industry','rank','grank','sub'})
            self.assertRegex(item['d'], r'^[A-Za-z0-9._-]+$')
        self.assertEqual(json.loads((ROOT / 'data/watch-seed.json').read_text()), {'projects': []})
        for page in ('panel.html', 'backlinks.html'):
            for asset in re.findall(r'(?:src|href)="([^"]+\.(?:js|css))"', (EXT / page).read_text()):
                self.assertTrue((EXT / asset).is_file(), asset)

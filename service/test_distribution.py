"""Release invariants independent of Chrome and external accounts."""
import json
from pathlib import Path
import re
import unittest
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / 'extension'


class SourceTests(unittest.TestCase):
    def test_bundled_word_classifier_matches_extension(self):
        # 网页脚本必须能在还未重启的旧版服务白名单上直接加载。
        expected = ''.join((EXT / name).read_text() for name in
                           ('word-signals.js', 'word-creative.js', 'word-volumes.js', 'word-focus.js', 'word-volume-import.js', 'word-focus-ui.js'))
        web = (ROOT / 'service/web/words.js').read_text()
        self.assertEqual(web.split('// END word-signals.js\n', 1)[0], expected,
                         '修改趋势算法后运行 python3 -B test/bundle_word_signals.py')

    def test_monthly_volume_original_keywords_only(self):
        keys = {w['kw'].strip().lower() for w in json.loads((EXT / 'seed/webcafe.json').read_text())['items']}
        text = (EXT / 'word-volumes.js').read_text().strip()
        data = json.loads(text.removeprefix('globalThis.WordVolumes = ').removesuffix(';'))
        self.assertEqual(set(data), {'source', 'market', 'at', 'period', 'rows'})
        self.assertEqual((data['source'], data['market']), ('Google Ads', '美国英语'))
        self.assertRegex(data['period'], r'^\d{4}-\d{2} 至 \d{4}-\d{2}$')
        self.assertTrue(data['rows'])
        self.assertEqual(len(data['rows']), len(dict(data['rows'])))
        for keyword, n in data['rows']:
            self.assertIn(keyword, keys)
            self.assertIs(type(n), int)
            self.assertGreaterEqual(n, 0)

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
        identities = {r['kw']: r['slug'] for r in wc['items']}
        signals = json.loads((EXT / 'seed/word-signals.json').read_text())
        self.assertTrue(signals)
        self.assertEqual(len(signals), len(set(r[0] for r in signals)))
        for kw, slug, signal in signals:
            self.assertEqual(identities[kw],slug)
            words._validate_signal(signal)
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

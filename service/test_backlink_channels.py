"""只用公开渠道与虚构的来源页测试外链分类，不发起网络请求。"""
import sys
import unittest
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).parent))
import backlink_channels as channels


class ChannelTests(unittest.TestCase):
    def test_platform_cannot_claim_tenant(self):
        for host in ('www.pages.dev','app.pages.dev'):
            row = channels.classify('pages.dev', 'https://'+host+'/tools/post', '', '')
            self.assertEqual(row['category'], channels.UNKNOWN)
            self.assertEqual(row['action'], '暂不投入')

    def test_priority_directory_and_editor_routes(self):
        cases = {
            'saashub.com': 'https://www.saashub.com/services/submit',
            'findaikit.com': 'https://findaikit.com/submit-tool',
            'aitoolsdirectory.com': 'https://aitoolsdirectory.com/submit-tool',
            'finderlaunch.com': 'https://finderlaunch.com/submit',
            'toolnaviq.com': 'https://toolnaviq.com/submit',
            'ai1379.com': 'https://ai1379.com/de/submit',
            'aiknow.cc': 'https://www.aiknow.cc/submit',
            'techpilot.ai': 'https://techpilot.ai/contact/',
            'ourcodeworld.com': 'https://ourcodeworld.com/write-for-us',
            'geekvibesnation.com': 'https://geekvibesnation.com/contact/',
            'techbullion.com': 'https://techbullion.com/contact/',
            'findarticles.com': 'https://www.findarticles.com/write-for-us/',
            'nerdbot.com': 'https://nerdbot.com/about-us/',
            'dgmnews.com': 'https://dgmnews.com/write-for-us/',
        }
        for index, (site, entry) in enumerate(cases.items()):
            with self.subTest(site=site):
                row = channels.classify(site, 'https://www.' + site + '/show/sample', '', '')
                self.assertEqual(row['entryUrl'], entry)
                self.assertEqual(row['action'], '先提交' if index < 7 else '联系编辑')
                self.assertTrue(row['entryLabel'])
                self.assertTrue(row['reason'])

    def test_catalog_consistency(self):
        for site, row in channels.CATALOG.items():
            with self.subTest(site=site):
                self.assertIn(row['category'], channels.CATEGORIES)
                self.assertIn(row['action'], channels.ACTIONS)
                self.assertEqual(set(row), {'action','category','condition','entryUrl','entryLabel','reason'})
                self.assertTrue(all(isinstance(field, str) and field for field in row.values()))
                address = urlsplit(row['entryUrl'])
                self.assertEqual(address.scheme, 'https')
                self.assertIn(address.netloc, (site, 'www.' + site))
        first = channels.classify('saashub.com', 'https://saashub.com/services/demo', '', '')
        first['entryUrl'] = 'replaced'
        self.assertNotEqual(channels.classify('saashub.com', 'https://saashub.com/services/demo', '', '')['entryUrl'], 'replaced')

    def test_no_promotion_for_payment_conditions_and_unconfirmed_channels(self):
        for site, action, condition in [
            ('fazier.com', '有条件再投', '需回链'), ('topaihubs.com', '有条件再投', '需回链'),
            ('aicatalog.com.ua', '有条件再投', '免费'), ('xueai.cc', '有条件再投', '登录后核对'),
            ('aipure.ai', '评估付费', '一次性'), ('goodmenproject.com', '评估付费', '赞助咨询'),
        ]:
            with self.subTest(site=site):
                row = channels.classify(site, f'https://{site}/showcase/one', '', '')
                self.assertEqual((row['action'], row['condition']), (action, condition))
                self.assertTrue(row['entryUrl'])
        for site in ('taofai.com', 'vibecrowd.ai', 'ravereviews.org', 'example.test'):
            row = channels.classify(site, f'https://{site}/products/free', 'Submit a free tool', 'https://findaikit.com/submit-tool')
            self.assertNotIn(row['action'], channels.ACTIONS[:2])
            self.assertFalse(row['entryUrl'] or row['entryLabel'])

    def test_metadata_labels_do_not_imply_an_open_submission(self):
        for path, title, category in [
            ('/en/ai-tools/demo', '', '工具目录与软件清单'),
            ('/tool/demo', 'Reviews, Features & Alternatives | Site', '工具目录与软件清单'),
            ('/tools/daily.html', 'Daily', '工具目录与软件清单'),
            ('/blog/ubuntu', 'Node.js 20 tested on Ubuntu 24.04', '媒体文章与教程'),
            ('/best/ai-paint', 'Best AI Paint Tools', '工具目录与软件清单'),
            ('/de/category/ai', 'Pricing & Reviews', '工具目录与软件清单'),
            ('/blog/test', '9 free tools compared', '同类产品与对比评测'),
            ('/blog/best-editor', 'Best editor: 9 tested', '同类产品与对比评测'),
            ('/dag/2026-01-22', 'AI News — 2026-01-22', '榜单监测与内容聚合'),
            ('/c/123', '好用的 AI 工具导航', '工具目录与软件清单'),
            ('/startups/demo', 'New launch', '产品发布与创业社区'),
            ('/2026/04/10/story', 'How creators work', '媒体文章与教程'),
            ('/blog/photo-processing', '修图案例', '媒体文章与教程'),
            ('/article/worldnewswire-2026-06-new-tool', 'New tool', '通稿分发'),
            ('/blog/tool-a-vs-tool-b', 'Comparison', '同类产品与对比评测'),
            ('/alternatives/demo', 'Alternatives', '同类产品与对比评测'),
            ('/en/rankings', 'Ranking', '榜单监测与内容聚合'),
            ('/products/demo', 'Website Traffic & Related Products', '榜单监测与内容聚合'),
            ('/profile/demo', '', '用户内容与自建页面'),
            ('/deals/photo-week', 'Photo challenge', '创作活动与优惠'),
            ('/?next=/tools/submit', '', '待判断'),
            ('/', 'Submit tool for free', '待判断'),
        ]:
            with self.subTest(path=path):
                row = channels.classify('source.test', 'https://source.test'+path, title, 'submit a tool')
                self.assertEqual(row['category'], category)
                self.assertNotIn(row['action'], channels.ACTIONS[:2])
                self.assertFalse(row['entryUrl'])

    def test_specific_pages_on_curated_sites_override_channel_defaults(self):
        for site, path, title, category in [
            ('saashub.com', '/compare-foo-vs-bar', '', channels.COMPARISON),
            ('saashub.com', '/compare/foo/bar', '', channels.COMPARISON),
            ('saashub.com', '/alternatives/foo', '', channels.COMPARISON),
            ('saashub.com', '/alternative-to/foo', '', channels.COMPARISON),
            ('saashub.com', '/foo-alternatives', '', channels.COMPARISON),
            ('saashub.com', '/alternatives.html', '', channels.COMPARISON),
            ('saashub.com', '/foo-alternatives.HTM', '', channels.COMPARISON),
            ('saashub.com', '/compare.php', '', channels.COMPARISON),
            ('saashub.com', '/blog/tools/new', '', channels.ARTICLE),
            ('techbullion.com', '/blog/editors', 'Best Video Editors: 9 Tested', channels.COMPARISON),
            ('techbullion.com', '/profile.php?id=123', 'Jane Doe', channels.COMMUNITY),
            ('techbullion.com', '/comments.html', 'Discussion', channels.COMMUNITY),
            ('saashub.com', '/forum.aspx?post=7', '', channels.COMMUNITY),
            ('saashub.com', '/other', 'Foo vs Bar', channels.COMPARISON),
            ('techbullion.com', '/en/rankings/demo', '', channels.RANKING),
            ('findaikit.com', '/deals/spring', '', channels.EVENT),
            ('aitoolsdirectory.com', '/blog/tutorial', '', channels.ARTICLE),
            ('finderlaunch.com', '/news/releases', '', channels.ARTICLE),
            ('techbullion.com', '/tools/alpha', '', channels.DIRECTORY),
            ('techbullion.com', '/launches/beta', '', channels.LAUNCH),
            ('saashub.com', '/launches/beta', '', channels.LAUNCH),
            ('saashub.com', '/some-tools-compared', '9 tools compared', channels.COMPARISON),
        ]:
            with self.subTest(site=site, path=path):
                row = channels.classify(site, f'https://{site}{path}', title, '')
                self.assertEqual(row['category'], category)
                self.assertNotIn(row['action'], channels.ACTIONS[:2])
                self.assertFalse(row['entryUrl'])
        row = channels.classify('meetnewai.com', 'https://meetnewai.com/compare/foo-vs-bar', 'Foo vs Bar', '')
        self.assertEqual(row['category'], channels.COMPARISON)
        self.assertEqual(row['action'], '有条件再投')
        self.assertEqual(row['entryLabel'], '提交产品')
        self.assertEqual(row['entryUrl'], 'https://meetnewai.com/submit')
        self.assertIn('不能直接提交对比页', row['reason'])
        for site in ['aicatalog.com.ua','toolatlas.io']:
            row=channels.classify(site,f'https://{site}/alternatives.html','Sample alternatives','')
            self.assertEqual(row['category'],channels.COMPARISON)
            self.assertEqual(row['entryUrl'],channels.CATALOG[site]['entryUrl'])
            self.assertEqual(row['action'],'有条件再投')
            self.assertIn('不能直接提交对比页',row['reason'])

    def test_listing_titles_and_editorial_topics_keep_matching_routes(self):
        for site, path, title in [
            ('saashub.com', '/startups/region', 'Top startups'),
            ('toolnaviq.com', '/tools/sample', 'Pricing & Alternatives'),
            ('finderlaunch.com', '/products/sample', 'Product launch'),
            ('fazier.com', '/launches/sample', 'Demo'),
            ('aicatalog.com.ua', '/tools/sample', 'Sample alternatives'),
            ('techbullion.com', '/blog/new', 'How a product launch grows website traffic'),
            ('techbullion.com', '/blog/tools/guide', 'AI tool overview'),
            ('techbullion.com', '/blog/ubuntu', 'Node.js 20 tested on Ubuntu 24.04'),
            ('saashub.com', '/tools/daily.html', 'Daily'),
            ('ourcodeworld.com', '/articles/read/123', 'AI tools directory tutorial'),
        ]:
            with self.subTest(site=site):
                self.assertEqual(channels.classify(site, f'https://{site}{path}', title, ''), channels.CATALOG[site])

    def test_host_boundaries_and_overrides(self):
        row = channels.classify('xn--bcher-kva.test', 'https://bücher.test/tools/abc', '', '')
        self.assertEqual(row['category'], '工具目录与软件清单')
        for u in ['https://saashub.com.evil.test/', 'https://fake-saashub.com/',
                  'https://alice.saashub.com/', 'https://evil.test@saashub.com/',
                  'https://saashub.com:1234/', 'https://saaßhub.com/', 'file://saashub.com/', 'https://[invalid']:
            with self.subTest(url=u):
                row = channels.classify('saashub.com', u, '', '')
                self.assertFalse(row['entryUrl'])
                self.assertNotIn(row['action'], channels.ACTIONS[:2])
        for path in ['/tools/demo#comment-17', '/blog/demo#comments', '/demo#disqus_thread', '/u/someone', '/comments/123', '/forums/post/14', '/article/?replytocom=42']:
            with self.subTest(path=path):
                row = channels.classify('saashub.com', 'https://saashub.com'+path, '', '')
                self.assertEqual(row['category'], '用户内容与自建页面')
                self.assertEqual(row['action'], '暂不投入')
                self.assertFalse(row['entryUrl'])
        row = channels.classify('techbullion.com', 'https://techbullion.com/press-releases/post', '', '')
        self.assertEqual(row['category'], '通稿分发')
        self.assertFalse(row['entryUrl'])
        row = channels.classify('techbullion.com', 'https://techbullion.com/example', '404 Not Found', '')
        self.assertEqual(row['action'], '暂不投入')
        self.assertFalse(row['entryUrl'])

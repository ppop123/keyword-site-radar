"""自动分类只派生信息，采集和手动标记仍使用原有语义。"""
from pathlib import Path
import tempfile
from threading import Event
import unittest
from unittest.mock import patch
import ahrefs_dr
import backlink_analysis
import sem_backlinks
import backlink_discovery
from backlink_discovery import discover as discover_from_fixture


class AnalysisTests(unittest.TestCase):
    def test_legacy_www_tenant_cannot_trigger_platform_discovery(self):
        row = dict(sourceSite='pages.dev', sourceHost='www.pages.dev')
        hint = dict(category=backlink_analysis.rules.UNKNOWN, action='仅参考', entryUrl='')
        self.assertFalse(backlink_analysis.eligible(row, hint))

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = sem_backlinks.Store(self.root/'links.sqlite', lambda h: '.'.join(h.split('.')[-2:]))
        self.home = self.enterContext(patch.object(backlink_discovery, 'discover', side_effect=AssertionError))
        self.src = ['https://fresh.net/tools/a', 'https://saashub.com/services/a', 'https://techbullion.com/blog/demo',
                    'https://fazier.com/launches/a', 'https://dessign.net/tools/a', 'https://saashub.com/user/x']

    def capture(self, target='one.com', sources=None, enabled=False):
        urls = sources or self.src
        shape = dict(url=f'https://sem.3ue.co/analytics/backlinks/backlinks/?q={target}&searchType=domain',
                     totalRows=len(urls), totalPages=1, pageSize=len(urls))
        run = self.store.start(shape)
        req = dict(shape,id=run['id'],revision=0,page=1,rangeStart=1,rangeEnd=len(urls),discoverEntries=enabled,
                   rows=[dict(sourceUrl=u,targetUrl=f'https://{target}/') for u in urls])
        return self.store.append(req)

    def query(self, **extra):
        return self.store.query(dict(analyze=True, domain='one.com', **extra))

    def test_full_history_filters_paging_manual_marks_and_no_mutation(self):
        run = self.capture()
        self.capture()
        self.store.mark_reusable(dict(sourceUrl=self.src[0],reusable=True))
        before = self.store.path.read_bytes()
        first = self.query(limit=1)
        self.assertEqual(first['analysis']['total'],6)
        self.assertEqual(first['analysis']['autoCount'],2)
        self.assertEqual(first['analysis']['actionCounts']['联系编辑'],1)
        self.assertEqual(first['analysis']['categoryCounts']['工具目录与软件清单'],3)
        self.assertTrue(first['items'][0]['reusable'])
        self.assertFalse(first['items'][0]['autoReusable'])
        self.assertEqual(self.query(onlyReusable=True,autoReusable=True)['total'],0)
        self.assertEqual(self.query(runId=run['id'],channelAction='有条件再投')['items'][0]['channelCondition'],'需回链')
        self.assertEqual(self.query(channelCategory='媒体文章与教程',autoReusable=True)['total'],1)
        self.assertEqual(self.query(autoReusable=True,offset=1)['items'][0]['entryUrl'],'https://techbullion.com/contact/')
        self.assertEqual(self.store.path.read_bytes(),before)
        self.capture('two.com',[self.src[1]])
        row=self.query(autoReusable=True)['items'][0]
        self.assertFalse(row['reusable'])
        self.assertEqual(row['peerCount'],1)
        self.assertEqual(self.query(through=first['through'],autoReusable=True)['items'][0]['peerCount'],0)
        self.home.assert_not_called()
        for req in [dict(autoReusable=1),dict(channelCategory='abc'),dict(channelAction=[]),dict(analysisRevision='0'*64)]:
            with self.assertRaises(ValueError):
                self.query(**req)

    def test_dr_scope(self):
        self.capture()
        with patch('apiconfig.ahrefs',return_value={'state':'ready','key':'test'}), patch('ahrefs_dr.fetch',return_value={}) as fetch:
            ahrefs_dr.fill(self.store,dict(analyze=True,autoReusable=True,channelAction='先提交'))
            fetch.assert_called_once_with(['saashub.com'],'test')

    def test_async_completion_only_dedupes_and_records_leads_without_confirming(self):
        entered, release = Event(), Event()
        self.addCleanup(release.set)
        def check(site):
            entered.set()
            if not release.wait(5):
                raise TimeoutError()
            return {'提交线索':dict(url='https://fresh.net/submit',explicit=False)}
        self.home.side_effect=check
        old=self.capture()
        self.home.assert_not_called()
        self.capture(sources=self.src+['https://fresh.net/tools/b'],enabled=True)
        self.assertTrue(entered.wait(2))
        snap=self.query()
        self.assertEqual(snap['analysis']['pending'],1)
        self.store.find_entries(dict(runId=old['id']))
        release.set()
        self.assertTrue(self.store.channels.done.wait(5))
        self.home.assert_called_once_with('fresh.net')
        item=self.query(channelAction='有条件再投')['items'][0]
        self.assertEqual(item['entryUrl'],'https://fresh.net/submit')
        self.assertFalse(item['autoReusable'])
        self.assertEqual(item['channelCondition'],'待核实')
        with self.assertRaises(ValueError):
            self.query(analysisRevision=snap['analysis']['revision'])
        restart=sem_backlinks.Store(self.store.path,self.store.site_key,initialize=False)
        self.assertEqual(restart.query(dict(analyze=True,sourceUrl=self.src[0]))['items'][0]['entryUrl'],item['entryUrl'])
        self.assertEqual(restart.find_entries(dict(runId=old['id']))['queued'],0)
        self.home.assert_called_once()

    def test_cache_miss_and_failure_recover(self):
        self.home.side_effect=ValueError('offline')
        run=self.capture(enabled=True)
        self.assertTrue(self.store.channels.done.wait(5))
        self.assertIn('失败',self.query()['items'][0]['entryStatus'])
        self.assertEqual(self.query()['total'],6)
        with self.assertRaises(ValueError):
            self.store.find_entries(dict(runId='unknown'))
        self.home.assert_called_once_with('fresh.net')

    def test_new_same_purpose_explicit_entries_are_suggested_with_verification_label(self):
        self.home.side_effect=None
        self.home.return_value={'提交线索':dict(url='https://fresh.net/submit-tool',explicit=True)}
        self.capture(sources=['https://fresh.net/tools/image','https://fresh.net/blog/edit',
                              'https://fresh.net/unknown'],enabled=True)
        self.assertTrue(self.store.channels.done.wait(5))
        rows=self.query(autoReusable=True)['items']
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]['channelAction'],'优先核实')
        self.assertEqual(rows[0]['channelCondition'],'待核实')
        self.assertFalse(rows[0]['reusable'])
        self.assertEqual(self.query()['analysis']['autoCount'],1)
        self.assertEqual(self.query(channelAction='优先核实')['total'],1)
        self.assertEqual(self.query(channelAction='仅参考')['total'],1)
        saved=sem_backlinks.Store(self.store.path,self.store.site_key,initialize=False)
        self.assertEqual(saved.query(dict(analyze=True,autoReusable=True))['total'],1)

    def test_two_routes_one_fetch_different_submission_types(self):
        self.home.side_effect=discover_from_fixture
        html='<a href="/submit-tool">Submit a tool</a><a href="/write-for-us">Write for us</a>'
        with patch('competitor_profile._homepage',return_value=(html,'https://fresh.net/')) as home:
            self.capture(sources=['https://fresh.net/tools/item','https://fresh.net/blog/new',
                                  'https://fresh.net/blog/tools/photo-editing','https://fresh.net/tools/blog/photo',
                                  'https://fresh.net/articles/launches/demo'],enabled=True)
            self.assertTrue(self.store.channels.done.wait(5))
            home.assert_called_once_with('fresh.net')
        saved=sem_backlinks.Store(self.store.path,self.store.site_key,initialize=False)
        rows=saved.query(dict(analyze=True,autoReusable=True))['items']
        self.assertEqual([r['entryUrl'] for r in rows],['https://fresh.net/'+slug for slug in
                         ('submit-tool','write-for-us','write-for-us','submit-tool','write-for-us')])
        for row in rows:
            self.assertEqual(row['channelAction'],'优先核实')
            self.assertEqual(row['channelCondition'],'待核实')

    def test_overlapping_captures_queue_distinct_sites_without_dropping_second(self):
        entered, release = Event(), Event()
        self.addCleanup(release.set)
        def check(site):
            entered.set()
            release.wait(4)
            return {}
        self.home.side_effect=check
        self.capture(enabled=True)
        self.assertTrue(entered.wait(2))
        self.capture('two.com',['https://fresh.net/tools/b','https://another.org/blog/item'],True)
        pending = self.store.entry_status({})['pending']
        release.set()
        self.assertTrue(self.store.channels.done.wait(5))
        self.assertEqual(pending,2)
        self.assertEqual(sorted(x.args[0] for x in self.home.call_args_list),['another.org','fresh.net'])
        self.assertIn('未见',self.query()['items'][0]['entryStatus'])

    def test_incomplete_and_retry_do_not_run_discovery(self):
        run=self.store.start(dict(url='https://sem.3ue.co/analytics/backlinks/backlinks/?q=one.com&searchType=domain',
                                  totalRows=2,totalPages=2,pageSize=1))
        page=dict(run,page=1,rows=[dict(sourceUrl=self.src[0],targetUrl='https://one.com/')],
                  rangeStart=1,rangeEnd=1,discoverEntries=True)
        part=self.store.append(page)
        self.store.append(page)
        self.home.assert_not_called()
        with self.assertRaises(ValueError):
            self.store.find_entries(dict(runId=run['id']))
        self.home.side_effect=lambda site:{}
        last=dict(page,page=2,rangeStart=2,rangeEnd=2,revision=part['revision'])
        self.store.append(last)
        self.assertTrue(self.store.channels.done.wait(5))
        self.store.append(last)
        self.home.assert_called_once_with('fresh.net')

    def test_history_discovery_stays_within_displayed_scope(self):
        self.home.side_effect=lambda site:{}
        self.capture(sources=['https://first.net/tools/old'])
        self.capture(sources=['https://second.org/blog/item'])
        self.capture('two.com',['https://outside.org/tools/other'])
        snap=self.query()
        self.assertEqual(self.store.find_entries(dict(domain='one.com',through=snap['through']))['queued'],2)
        self.assertTrue(self.store.channels.done.wait(5))
        self.assertEqual(sorted(x.args[0] for x in self.home.call_args_list),['first.net','second.org'])
        with self.assertRaises(ValueError):
            self.store.find_entries({})

    def test_partial_history_does_not_replace_completed_rows_for_discovery(self):
        self.home.side_effect=lambda site:{}
        self.capture(sources=[self.src[0]])
        run=self.store.start(dict(url='https://sem.3ue.co/analytics/backlinks/backlinks/?q=one.com&searchType=domain',
                                  totalRows=3,totalPages=2,pageSize=2))
        self.store.append(dict(run,page=1,rangeStart=1,rangeEnd=2,revision=0,rows=[
            dict(sourceUrl=src,targetUrl='https://one.com/') for src in [self.src[0],'https://paused.org/tools/new']]))
        snap=self.query()
        self.assertEqual(snap['total'],2)
        self.assertEqual(snap['analysis']['available'],1)
        self.assertEqual(self.query(runId=run['id'])['analysis']['available'],0)
        self.assertEqual(self.store.find_entries(dict(domain='one.com',through=snap['through']))['queued'],1)
        self.assertTrue(self.store.channels.done.wait(5))
        self.home.assert_called_once_with('fresh.net')
        self.assertEqual(self.query()['analysis']['available'],0)

    def test_maximum_one_batch_and_remainder(self):
        self.home.side_effect=lambda site:{}
        self.capture(sources=[f'https://host{i}.net/tools/example' for i in range(81)],enabled=True)
        self.assertTrue(self.store.channels.done.wait(5))
        self.assertEqual(self.home.call_count,80)
        snap=self.query()
        self.assertEqual(snap['analysis']['available'],1)
        self.assertEqual(self.store.find_entries(dict(domain='one.com',through=snap['through']))['queued'],1)
        self.assertTrue(self.store.channels.done.wait(5))
        self.assertEqual(len({call.args[0] for call in self.home.call_args_list}),81)

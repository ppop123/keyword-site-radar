import datetime as dt
import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch
import competitor_live as live

class ProviderTests(unittest.TestCase):
    def test_www_label_is_not_the_hosting_platform_brand(self):
        self.assertEqual(live.public_query('convert pdf pages', 'www.pages.dev'), 'convert pdf pages')
        self.assertEqual(live.public_query('paperbox editor', 'www.paperbox.com'), '')

    def test_www_competitor_targets_and_returned_aliases(self):
        def send(path, body, credentials):
            items = []
            if path == live.SERP:
                items = [{'domain':host,'keywords_positions':{'generate videos':[rank]}}
                         for rank,host in enumerate(('www.pages.dev','www.rival.org','www.site.com',
                                                     'www.support.helpdesk.org'),1)]
            if path == live.BULK:
                self.assertEqual(body['targets'],['www.pages.dev','rival.org'])
                items = [{'target':host,'metrics':{'organic':[{'year':2025,'month':1,'etv':value}]}}
                         for host,value in [('pages.dev',999),(42,100),('www.pages.dev',17),
                                            ('blog.rival.org',300),('www.rival.org',23)]]
            return {'status_code':20000,'cost':0.01,'tasks':[{'status_code':20000,'result':[{'items':items}]}]}
        with patch.object(live,'request',side_effect=send):
            result = live.discover('site.com',['generate videos'],True,day=dt.date(2025,4,15),credentials={'state':'ready'})
        self.assertEqual([(item['domain'],item['visits']) for item in result['traffic']],
                         [('www.pages.dev',17),('rival.org',23)])

    def test_generic_labels_keep_task_queries_but_not_brand_navigation(self):
        for label in ('pdf', 'photo', 'image', 'video', 'audio', 'editor', 'tools', 'text', 'ai'):
            with self.subTest(label=label):
                query = label + ' background remover'
                self.assertEqual(live.public_query(query, label+'.com'), query)
        for query, domain in [('Photo.com editor', 'photo.com'), ('photo login', 'photo.com'),
                              ('My Studio crop tool', 'mystudio.com'), ('my-studio pricing', 'mystudio.com'),
                              ('mystudio reviews', 'my-studio.com')]:
            with self.subTest(query=query):
                self.assertEqual(live.public_query(query, domain), '')

    def test_private_terms_do_not_reach_serp_or_the_returned_queries(self):
        blocked = ['alice smith 212 555 0123', 'call 212-555-0123', '+44 20 7946 0018',
                   'phone 212.555.0123', '私信 1234567', 'photo sk-test-abc123',
                   'token abcdef', 'api-key abcd', 'ghp_example', 'password abc',
                   'secret foo', 'bearer abcdef', 'id aabbccddeeff001122334455']
        for query in blocked:
            with self.subTest(query=query):
                self.assertEqual(live.public_query(query, 'photo.com'), '')

        def fake(path, body, credentials):
            items = []
            if path == live.RANKED:
                items = [dict(keyword_data={'keyword':q}, ranked_serp_element={
                    'serp_item':{'type':'organic', 'url':'https://photo.com/editor'}})
                         for q in blocked + ['photo editor 2025']]
            else:
                self.assertEqual(path, live.SERP)
                self.assertEqual(body['keywords'], ['photo background remover', 'photo editor 2025'])
            return {'status_code':20000,'cost':0.01,'tasks':[{'status_code':20000,'result':[{'items':items}]}]}

        with patch.object(live, 'request', side_effect=fake):
            result = live.discover('photo.com', blocked + ['Photo  Background Remover'],
                                   True, credentials={'state':'ready'})
        self.assertEqual(result['queries'], ['photo background remover', 'photo editor 2025'])
        self.assertEqual(result['rankedCount'], 1)

    def test_no_ranking_uses_extracted_phrases_without_manual_prompts(self):
        def fake(path, body, credentials):
            self.assertIn(path,[live.RANKED,live.SERP])
            if path==live.SERP:
                self.assertEqual(body['keywords'],['merge pdf','compress pdf'])
            return {'status_code':20000,'cost':0.01,'tasks':[{'status_code':20000,'result':[{'items':[]}]}]}
        with patch.object(live,'request',side_effect=fake):
            result=live.discover('site.com',['merge pdf','compress pdf'],True,credentials={'state':'ready'})
        self.assertEqual(result['queries'],['merge pdf','compress pdf'])
        self.assertNotIn('填写',''.join(result['warnings']))

    def test_competitor_credentials_are_opt_in_and_separate_from_trends(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(live.apiconfig,'PATH',Path(tmp)/'cfg.json'):
            cfg=live.apiconfig
            draft=dict(provider='dataforseo',enabled=False,competitorEnabled=True,rev=0,login='fake',password='dummy')
            state=cfg.save(draft)['state']['dataforseo']
            self.assertEqual(state['competitorState'],'ready')
            self.assertEqual(cfg.dataforseo()['state'],'disabled')
            self.assertIsNone(cfg.dataforseo()['password'])
            self.assertEqual(cfg.dataforseo(competitors=True)['state'],'ready')
            cfg.save(dict(draft,enabled=True,competitorEnabled=False,rev=1))
            self.assertEqual(cfg.dataforseo()['state'],'ready')
            self.assertEqual(cfg.dataforseo(competitors=True)['state'],'disabled')
            with self.assertRaises(cfg.ConfigError):
                cfg.save(dict(draft,competitorEnabled='true',rev=2))

    def test_disabled_and_unconfirmed_never_bill(self):
        with patch.object(live.apiconfig, 'dataforseo', return_value={'state':'disabled'}), patch.object(live, 'request') as send:
            with self.assertRaises(ValueError):
                live.discover('site.com', [], False)
            with self.assertRaises(ValueError):
                live.discover('site.com', [], True)
            send.assert_not_called()

    def test_valid_data_only(self):
        def send(path, body, credentials):
            if 'ranked_keywords' in path:
                items=[{'keyword_data':{'keyword':'merge pdf'},'ranked_serp_element':{'serp_item':{'type':'organic','url':'https://site.com/merge','rank_group':7}}}]
            elif 'historical_bulk' in path:
                items=[{'target':'rival.com','metrics':{'organic':[
                    {'year':2025,'month':m,'etv':v} for m,v in [(1,30),(2,55),(3,80),(4,110),(5,None)]
                ]}}]
            elif path==live.SERP:
                self.assertEqual(body['item_types'],['organic'])
                items=[{'domain':d,'keywords_positions':{'merge pdf':[r]}} for d,r in [('site.com',12),('rival.com',3),('youtube.com',1)]]
            else:
                self.assertEqual(path,live.PAIR)
                items=[dict(keyword_data={'keyword':'merge pdf'},first_domain_serp_element={'type':'organic','url':'https://site.com/merge','rank_group':12},
                            second_domain_serp_element={'type':'organic','url':'https://rival.com/pdf','rank_group':3})]
            return {'status_code':20000,'cost':0.01,'tasks':[{'status_code':20000,'result':[{'items':items}]}]}
        with patch.object(live,'request',side_effect=send),patch.object(live.apiconfig,'dataforseo',return_value={'state':'ready'}):
            result=live.discover('site.com',['compress pdf'],True,day=dt.date(2025,4,15))
        self.assertSetEqual(set(r['domain'] for r in result['reports']),{'rival.com','site.com'})
        self.assertEqual([t['visits'] for t in result['traffic']],[30,55,80])
        self.assertEqual(result['cost'],0.04)
        self.assertEqual(result['reports'][0]['country'],'US')
        self.assertEqual(result['queries'],['compress pdf','merge pdf'])

    def test_no_retry_if_missing_receipt(self):
        with patch.object(live,'request',return_value={'status_code':20000}),patch.object(live.apiconfig,'dataforseo',return_value={'state':'ready'}):
            result=live.discover('site.com',['merge pdf'],True)
            self.assertIsNone(result['cost'])
            self.assertTrue(result['warnings'])
            self.assertEqual(live.request.call_count,1)

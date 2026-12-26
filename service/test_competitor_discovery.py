import datetime as dt
import tempfile
import unittest
from unittest.mock import patch
import competitors as c
import server


def report(domain, *terms, country='US'):
    return dict(domain=domain, source='Ahrefs', date=dt.date.today().isoformat(), country=country,
                rows=[dict(keyword=k, position=i+1, url='https://'+domain+'/tools') for i,k in enumerate(terms)])


class AutoDiscovery(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server._load_psl()

    def setUp(self):
        base=tempfile.TemporaryDirectory()
        self.addCleanup(base.cleanup)
        self.db=c.Store(base.name,server.classify)
        self.call=self.db.action
        self.call('add',{'domain':'mysite.com'})

    def site(self):
        return self.call('state',{})['sites'][0]

    def discover(self, ai=False):
        return self.call('discover',dict(domain='mysite.com',confirmed=True,useAi=ai))

    def test_discover_uses_original_hostname_after_save_and_edit(self):
        result=self.call('add',dict(domain='https://Tools.Product.com/path?q=secret'))
        self.assertEqual(result['domain'],'product.com')
        self.call('edit',dict(domain='product.com',name='Product'))
        with patch('competitor_profile.discover',return_value=dict(terms=['merge pdf'],source='homepage',warning='')) as read:
            self.call('discover',dict(domain=result['domain'],confirmed=True))
            read.assert_called_once_with('tools.product.com',use_ai=False)
        self.assertNotIn('secret',self.db.path.read_text())

    def test_direction_matters_for_hosted_and_stripe_sites(self):
        clues=c.competitor_clues
        index={clues._tokens('jpg to pdf'):[('reverse.org','jpg to pdf',1)],
               clues._tokens('pdf to jpg'):[('forward.org','pdf to jpg',1)]}
        with patch.object(clues,'_index',return_value=(index, [('jpg2pdf.com','jpg2pdf'),('pdf2jpg.com','pdf2jpg')],1)):
            rows=clues.find(['pdf to jpg'],[],set(),self.db.key)
        self.assertEqual([r['d'] for r in rows],['forward.org','pdf2jpg.com'])

    def test_generic_words_are_not_brands_and_personal_numbers_not_suggested(self):
        terms=['photo background remover','photo editor','alice smith 212 555 0123']
        self.call('add',dict(domain='photo.com'))
        self.call('import',dict(reports=[report('photo.com',*terms),report('studio.org',*terms[:2])]))
        site=next(s for s in self.call('state',{})['sites'] if s['d']=='photo.com')
        self.assertEqual(site['rankTerms'],terms[:2])
        self.assertEqual(site['rows'][0]['shared'],2)

    def test_domain_only_without_gateway_or_payments(self):
        with patch('competitor_profile.discover') as read, patch.object(c.competitor_live,'discover') as paid:
            read.return_value=dict(terms=['merge pdf','edit pdf'],source='homepage',warning='')
            self.assertRaises(ValueError,self.call,'discover',{'domain':'mysite.com'})
            read.assert_not_called()
            self.discover()
            self.call('import',{'reports':[report('rival.org','merge pdf','edit pdf')]})
            self.assertEqual(self.site()['seeds'],[])
            self.assertEqual(self.site()['profile']['terms'],['merge pdf','edit pdf'])
            row=self.site()['rows'][0]
            self.assertEqual((row['d'],row['shared'],row['group']),('rival.org',0,'direct'))
            self.assertTrue(all(m['mine'] is None for m in row['matches']))
            read.assert_called_once_with('mysite.com',use_ai=False)
            paid.assert_not_called()

    def test_never_publish_guessed_rankings_or_send_guessed_domains(self):
        self.call('add',{'domain':'second.com'})
        terms=['merge pdf','edit pdf']
        predictions=[dict(domain=d,term=terms[0]) for d in ['mysite.com','second.com','www.rival.org','rival.org','invalid','x.com','https://bad.com/secret']]
        with patch('competitor_profile.discover',return_value=dict(terms=terms,source='model',warning='',suggestions=predictions)) as run:
            self.discover(True)
            run.assert_called_once_with('mysite.com',use_ai=True)
        state=self.site()
        self.assertEqual(state['rows'],[])
        self.assertEqual([i['d'] for i in state['clues'] if i['source']=='AI'],['rival.org'])
        with patch.object(c.competitor_live,'discover',return_value=dict(cost=0,date='2026-01-01',warnings=[],receipts=[],queries=[])) as query:
            self.call('live',dict(domain='mysite.com',confirmed=True))
            self.assertEqual(query.call_args.args[:2],('mysite.com',terms))
        self.call('add',{'domain':'rival.org'})
        self.assertNotIn('rival.org',[i['d'] for i in self.site()['clues']])

    def test_free_snapshot_finds_site_by_search_task(self):
        with patch('competitor_profile.discover',return_value=dict(terms=['ai image generator'],source='homepage',warning='')):
            self.discover()
        clue=next(r for r in self.site()['clues'] if r['d']=='imagesgeneratorai.netlify.app')
        self.assertEqual(clue['source'],'托管站')
        self.assertEqual(clue['term'],'ai image generator free')
        self.assertEqual(self.site()['rows'],[])

    def test_old_project_recovery_and_change_market(self):
        self.call('edit',dict(domain='mysite.com',name='A',country='US',seeds=['legacy']))
        with patch('competitor_profile.discover',return_value=dict(terms=['pdf editor'],source='homepage',warning='')):
            self.discover()
        with patch('competitor_profile.discover',side_effect=ValueError('首页读取失败')):
            self.assertRaises(ValueError,self.discover)
        self.assertEqual(self.site()['profile']['terms'],['pdf editor'])
        self.assertEqual(self.site()['seeds'],['legacy'])
        self.call('edit',dict(domain='mysite.com',country='FR',seeds=['legacy']))
        self.assertFalse(self.site().get('profile'))

    def test_local_keywords_and_no_cross_market_or_false_comparisons(self):
        self.call('import',dict(reports=[report('mysite.com','merge pdf','edit pdf','mysite login'),
            report('mysite.com','france',country='FR'),report('rival.com','merge pdf','edit pdf')]))
        self.assertEqual(self.site()['rankTerms'],['merge pdf','edit pdf'])
        self.assertEqual(self.site()['rows'][0]['shared'],2)
        with patch.object(c.competitor_live,'discover',return_value=dict(cost=0,date='2026-01-01',warnings=[],receipts=[],queries=[])) as query:
            self.call('live',dict(domain='mysite.com',confirmed=True))
            self.assertEqual(query.call_args.args[1],['merge pdf','edit pdf'])

    def test_paid_auto_words_match_without_my_own_serp_position(self):
        live=c.competitor_live
        def send(path,body,credentials):
            if path==live.RANKED:
                items=[{'keyword_data':{'keyword':kw},'ranked_serp_element':{'serp_item':{
                    'type':'organic','url':'https://mysite.com/convert','rank_group':7}}} for kw in ['merge pdf','edit pdf']]
            elif path==live.SERP:
                items=[{'domain':'rival.com','keywords_positions':{k:[4] for k in body['keywords']}}]
            else:
                items=[]
            return {'status_code':20000,'cost':.01,'tasks':[{'status_code':20000,'result':[{'items':items}]}]}
        with patch.object(live,'request',side_effect=send),patch.object(live.apiconfig,'dataforseo',return_value={'state':'ready'}):
            self.call('live',dict(domain='mysite.com',confirmed=True))
        self.assertEqual(self.site()['rows'][0]['shared'],0)
        self.assertEqual(self.site()['rows'][0]['d'],'rival.com')
        self.assertEqual(self.site()['onlineTerms'],['merge pdf','edit pdf'])


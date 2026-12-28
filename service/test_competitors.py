import datetime as dt
import json
from pathlib import Path
import tempfile
import unittest
import competitors as c
import server

class Discovery(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server._load_psl()

    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store=c.Store(Path(tmp.name),server.classify)
        self.call=self.store.action
        for d in ['mine.com','second.com']:
            self.call('add',dict(domain=d,country='US',seeds=['edit pdf','merge pdf']))

    def rows(self,i=0):
        return self.call('state',{})['sites'][i]['rows']

    def report(self,d,keys=('edit pdf','merge pdf'),day='2026-03-01',market='US',source='Ahrefs'):
        return dict(domain=d,source=source,date=day,country=market,rows=[
            dict(keyword=k,position=i+1,url='https://'+d+'/page?token=123') for i,k in enumerate(keys)])

    def test_comparable_pairs_and_project_scope(self):
        self.call('import',dict(reports=[self.report(d) for d in ('mine.com','other.com','second.com','reddit.com')]))
        self.assertEqual([r['d'] for r in self.rows()],['other.com'])
        self.assertEqual(self.rows()[0]['shared'],2)
        self.assertNotIn('?',self.rows()[0]['matches'][0]['url'])
        self.call('mark',dict(project='mine.com',domain='other.com',status='ignored',group='direct'))
        self.assertEqual(self.rows()[0]['status'],'ignored')
        self.assertEqual(self.rows(1)[0]['status'],'pending')
        self.assertRaises(ValueError,self.call,'mark',dict(project='mine.com',domain='second.com',status='tracked',group='direct'))
        self.call('add',dict(domain='other.com',country='US'))
        self.assertEqual(self.rows(),[])

    def test_no_market_source_date_leakage(self):
        self.call('import',dict(reports=[self.report('mine.com'),self.report('same.com',market='FR'),
            self.report('other.com',day='2026-03-02'),self.report('more.com',source='Other')]))
        self.assertEqual({r['d'] for r in self.rows()},{'other.com','more.com'})
        self.assertTrue(all(r['shared']==0 for r in self.rows()))
        self.call('edit',dict(domain='mine.com',country='US',seeds=[]))
        self.assertEqual(self.rows(),[])

    def test_track_many_preserves_groups_and_other_projects(self):
        from unittest.mock import patch
        self.call('import',dict(reports=[self.report('auto.com')]))
        for d,status in [('kept.com','tracked'),('skip.com','ignored'),('manual.com','pending')]:
            self.call('mark',dict(project='mine.com',domain=d,status=status,group='direct',manual=True))
        body=dict(project='mine.com',group='growth',domains=[
            'other.second.com','mine.com','kept.com','skip.com','bad host','127.0.0.1',
            'WWW.AUTO.COM','blog.auto.com','manual.com','a.pages.dev','b.pages.dev'])
        with patch.object(self.store,'save',wraps=self.store.save) as save:
            result=self.call('track-many',body)
            self.assertEqual(result,dict(ok=True,added=4,first='auto.com',duplicate=1,
                                         own=2,tracked=1,ignored=1,invalid=2))
            repeat=self.call('track-many',body)
            self.assertEqual(repeat,dict(result,added=0,tracked=5,first=''))
            self.assertEqual(save.call_count,1)
        projects=self.store.read()['projects']
        self.assertEqual(projects['second.com']['links'],{})
        links=projects['mine.com']['links']
        self.assertEqual(set(links),{'auto.com','manual.com','a.pages.dev','b.pages.dev','kept.com','skip.com'})
        self.assertEqual(links['auto.com'],dict(status='tracked',group='direct',manual=False))
        self.assertEqual(links['skip.com'],dict(status='ignored',group='direct',manual=True))
        for d in ('manual.com','kept.com','a.pages.dev','b.pages.dev'):
            group='growth' if d.endswith('.pages.dev') else 'direct'
            self.assertEqual(links[d],dict(status='tracked',group=group,manual=True))

    def test_www_as_site_label_is_preserved_for_domain_reports(self):
        domains=['www.pages.dev','www.co.uk','www.docs.example.com']
        self.call('track-many',dict(project='mine.com',group='direct',domains=domains))
        keys={r['d'] for r in self.rows()}
        self.assertEqual(keys,{'www.pages.dev','www.co.uk','example.com'})
        for host in domains:
            result=server.normalize([dict(h=host,via='link')],'')[0]
            self.assertEqual(result['domain'],self.store.key(host))

    def test_track_many_requires_project_group_and_domain_list(self):
        body=dict(project='mine.com',group='direct',domains=['other.com'])
        before=self.store.read()
        for change in [dict(project='missing.com'),dict(group='invalid'),dict(domains='other.com'),dict(domains=[])]:
            with self.subTest(change=change):
                self.assertRaises(ValueError,self.call,'track-many',dict(body,**change))
        self.assertEqual(self.store.read(),before)

    def test_growth_requires_consecutive_months_and_real_related_word(self):
        last=dt.date.today().replace(day=1)
        months=[]
        for _ in range(3):
            last=(last-dt.timedelta(days=1)).replace(day=1)
            months.insert(0,last.isoformat()[:7])
        tr=[dict(domain='other.com',source='Ahrefs',country='US',month=m,visits=v) for m,v in zip(months,[15,60,300])]
        self.call('import',dict(reports=[self.report('other.com',['edit pdf'],dt.date.today().isoformat())],traffic=tr[1:]))
        self.assertEqual(self.rows(),[])
        self.call('import',dict(traffic=[dict(tr[0],country='FR'),dict(tr[0],source='Other')]))
        self.assertEqual(self.rows(),[])
        self.call('import',dict(traffic=tr[:1]))
        self.assertEqual(self.rows()[0]['group'],'growth')
        self.assertEqual(self.rows()[0]['trend']['pct'],400)
        self.call('mark',dict(project='mine.com',domain='other.com',status='tracked',group='growth'))
        self.call('edit',dict(domain='mine.com',country='US',seeds=[]))
        self.assertEqual(self.rows()[0]['status'],'tracked')
        self.assertFalse(self.rows()[0]['matches'])
        self.call('mark',dict(project='mine.com',domain='other.com',status='pending',group='growth'))
        self.assertEqual(self.rows()[0]['status'],'pending')

    def test_validation_rollback(self):
        self.assertRaises(ValueError,self.call,'import',dict(reports=[self.report('other.com'),dict(self.report('bad.com'),date='2099-01-01')]))
        self.assertEqual(self.rows(),[])
        self.assertRaises(ValueError,self.call,'add',dict(domain='127.0.0.1'))
        self.assertRaises(ValueError,self.call,'add',dict(domain='www.mine.com'))
        self.call('add',dict(domain='a.pages.dev',country='US'))
        self.call('add',dict(domain='b.pages.dev',country='US'))
        self.assertEqual(len(self.call('state',{})['sites']),4)

    def test_receipt_survives_invalid_response(self):
        self.call('import',dict(reports=[self.report('other.com')]))
        bad=self.report('other.com',['word'])
        bad['rows'][0]['url']='https://other.com:9090/bad'
        live=dict(cost=.04,receipts=[{'cost':.01}]*4,queries=['word'],date='2026-01-01',
                  reports=[bad],warnings=[])
        self.store.accept_live('mine.com',live)
        state=self.call('state',{})
        self.assertEqual(state['receipt']['cost'],.04)
        self.assertTrue(state['receipt']['warnings'])
        self.assertEqual(state['sites'][0]['rows'][0]['matched'],2)

    def test_keep_latest_comparable_snapshot_during_refresh(self):
        self.call('import',dict(reports=[self.report('mine.com'),self.report('other.com')]))
        self.call('import',dict(reports=[self.report('mine.com',['edit pdf'],day='2026-03-02')]))
        self.assertEqual(self.rows()[0]['shared'],2)
        self.call('import',dict(reports=[self.report('other.com',['edit pdf'],day='2026-03-02')]))
        self.assertEqual(self.rows(),[])

    def test_shorter_alternate_series_does_not_suppress_growth(self):
        tr={'A':{'':{'2026-01':10,'2026-02':20,'2026-03':30}},
            'B':{'':{'2026-03':40,'2026-04':50}}}
        self.assertEqual(c.best_trend(tr,dt.date(2026,5,15))['source'],'A')

    def test_www_tenant_report_does_not_replace_platform(self):
        domains=['www.pages.dev','pages.dev','www.co.uk','www.com','www.docs.example.com','docs.example.com']
        self.call('import',dict(reports=[self.report(d) for d in domains]))
        reports=self.store.read()['reports']
        self.assertEqual(len(reports),5)
        self.assertEqual({r['target']:r['domain'] for r in reports.values()},{
            'www.pages.dev':'www.pages.dev','pages.dev':'pages.dev','www.co.uk':'www.co.uk',
            'www.com':'www.com','docs.example.com':'example.com'})

    def test_legacy_www_tenant_slot_is_not_overwritten_by_platform(self):
        old=self.report('www.pages.dev',['stale'])
        self.call('import',dict(reports=[old]))
        data=self.store.read()
        tenant=data['reports'].popitem()[1]
        tenant['target']='pages.dev'
        legacy_key=json.dumps(['','pages.dev','Ahrefs','US',old['date']])
        data['reports'][legacy_key]=tenant
        self.store.save(data)
        self.call('import',dict(reports=[self.report('pages.dev',['platform'])]))
        self.assertEqual(self.store.read()['reports'][legacy_key],tenant)
        self.call('import',dict(reports=[self.report('www.pages.dev',['fresh'])]))
        reports=self.store.read()['reports']
        self.assertEqual(len(reports),2)
        self.assertEqual({r['domain']:list(r['rows']) for r in reports.values()},
                         {'pages.dev':['platform'],'www.pages.dev':['fresh']})

    def test_reimport_cleans_both_www_tenant_slots_without_losing_platform(self):
        tenant='www.pages.dev'
        old=self.report(tenant,['stale'])
        self.call('import',dict(reports=[old]))
        data=self.store.read()
        key=lambda host:json.dumps(['',host,'Ahrefs','US',old['date']])
        data['reports'][key('pages.dev')]=dict(data['reports'][key(tenant)],target='pages.dev')
        self.store.save(data)
        def check():
            reports=self.store.read()['reports']
            self.assertEqual(len(reports),2)
            self.assertEqual(list(reports[key(tenant)]['rows']),['fresh'])
            self.assertEqual({r['domain']:list(r['rows']) for r in reports.values()},
                             {'pages.dev':['platform'],'www.pages.dev':['fresh']})
        self.call('import',dict(reports=[self.report('pages.dev',['platform']),self.report(tenant,['fresh'])]))
        check()
        self.call('import',dict(reports=[self.report('pages.dev',['platform'])]))
        check()

    def test_reimport_replaces_only_matching_legacy_www_targets(self):
        data=self.store.read()
        def legacy(target, day='2026-03-01', source='Ahrefs', country='US', batch=''):
            key=json.dumps([batch,target,source,country,day])
            data['reports'][key]=dict(domain='other.com', target=target, batch=batch, date=day,
                                      source=source, country=country, rows={'stale':[1,'']})
            return key
        replaced=[legacy('www.other.com'),legacy('www.www.other.com')]
        kept=[legacy('www.blog.other.com'),legacy('www.other.com',day='2026-02-28'),
              legacy('www.other.com',source='Semrush'),legacy('www.other.com',country='DE'),
              legacy('www.other.com',batch='mine.com')]
        self.store.save(data)
        self.call('import',dict(reports=[self.report('www.www.www.other.com',['fresh'])]))
        saved=self.store.read()['reports']
        self.assertTrue(all(k not in saved for k in replaced))
        self.assertTrue(all(saved[k]==data['reports'][k] for k in kept))
        self.assertEqual(len(saved),len(kept)+1)
        self.assertEqual(list(saved[json.dumps(['','other.com','Ahrefs','US','2026-03-01'])]['rows']),['fresh'])

    def test_subdomain_does_not_replace_entire_site(self):
        self.call('import',dict(reports=[self.report(d) for d in ('mine.com','other.com')]))
        self.call('import',dict(reports=[self.report('blog.other.com',['merge pdf'])]))
        self.assertEqual(self.rows()[0]['shared'],2)
        self.call('edit',dict(domain='mine.com',country='US',seeds=['sign pdf']))
        self.call('import',dict(reports=[self.report('other.com',['sign pdf'])]))
        self.assertEqual(self.rows()[0]['shared'],1)
        self.assertEqual({m['kw'] for m in self.rows()[0]['matches']},{'merge pdf','sign pdf'})

    def test_legacy_subdomain_reimport_discards_removed_words(self):
        self.call('import',dict(reports=[self.report('mine.com'),self.report('blog.other.com')]))
        data=self.store.read()
        key=lambda host:json.dumps(['',host,'Ahrefs','US','2026-03-01'])
        report=data['reports'].pop(key('blog.other.com'))
        report.pop('target',None)
        data['reports'][key('other.com')]=report
        self.store.save(data)
        self.call('import',dict(reports=[self.report('blog.other.com',['merge pdf'])]))
        self.assertEqual(self.rows(),[])

    def test_explicit_root_scope_survives_blog_only_landing_pages(self):
        root=self.report('blog.other.com')
        root['domain']='other.com'
        self.call('import',dict(reports=[self.report('mine.com'),root]))
        self.call('import',dict(reports=[self.report('blog.other.com',['merge pdf'])]))
        self.assertEqual(self.rows()[0]['shared'],2)

    def test_historical_pair_does_not_hide_current_growth(self):
        today=dt.date.today()
        old=(today-dt.timedelta(days=120)).isoformat()
        month=today.replace(day=1)
        tr=[]
        for v in [30,20,10]:
            month=(month-dt.timedelta(days=1)).replace(day=1)
            tr.append(dict(domain='other.com',source='Ahrefs',country='US',month=month.isoformat()[:7],visits=v))
        reports=[self.report(d,['edit pdf'],old) for d in ['mine.com','other.com']]
        reports.append(self.report('other.com',['edit pdf'],today.isoformat()))
        self.call('import',dict(reports=reports,traffic=tr))
        self.assertEqual(self.rows()[0]['group'],'growth')
        self.assertEqual(self.rows()[0]['matches'][0]['date'],today.isoformat())

    def test_no_paid_enrichment_of_my_other_sites(self):
        from unittest.mock import patch
        live=c.competitor_live
        def send(path,body,credentials):
            self.assertIn(path,[live.RANKED,live.SERP])
            items=[] if path==live.RANKED else [{'domain':'blog.second.com','keywords_positions':{'merge pdf':[1]}}]
            return {'status_code':20000,'cost':.01,'tasks':[{'status_code':20000,'result':[{'items':items}]}]}
        with patch.object(live,'request',side_effect=send) as req,patch.object(live.apiconfig,'dataforseo',return_value={'state':'ready'}):
            receipt=self.call('live',dict(domain='mine.com',confirmed=True))
        self.assertEqual(receipt['cost'],.02)
        self.assertEqual(req.call_count,2)


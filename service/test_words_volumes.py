"""新词付费补量只用临时镜像与模拟回执。"""
import json
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from threading import Event
import tempfile
import unittest
from unittest.mock import patch

import words
import word_volumes as volumes


def reply(body, values):
    months = [dict(year=2026, month=m) for m in range(12, 0, -1)]
    rows = [dict(keyword=k, spell=None, search_volume=n, monthly_searches=months, **volumes.MARKET)
            for k, n in values.items()]
    return dict(status_code=20000, cost=.09, tasks=[dict(status_code=20000, data=body, result=rows)])


class AutoVolumes(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = self.enterContext(patch.object(volumes.apiconfig, 'dataforseo', return_value={'state':'ready','savedAt':'enabled'}))
        self.factory = self.enterContext(patch.object(volumes, 'HTTPSConnection'))
        self.conn = self.factory.return_value
        self.query = self.conn.request
        self.response = self.conn.getresponse.return_value.__enter__.return_value
        self.response.status = 200
        self.config.return_value.update(login='fixture',password='fixture')
        self.keys = ['coral image to video', 'OPAL image', 'opal image', 'no data', 'image to video',
                     'test@domain.com', 'secret token', 'thing', 'archived term']
        self.req = dict(at=100, keys=self.keys + ['not in library'])
        snap = dict(at=100, items=[dict(kw=k,slug='/keywords/fixture',desc='private description',
                    archived=k=='archived term',tags=[],groups=['新词'],gpts=1) for k in self.keys])
        self.snap=snap
        words.action(self.root, 'sync', snap, volume_epoch='enabled')

    def test_only_new_normalized_terms_in_enabled_sync_qualify(self):
        root=self.root/'old'
        old=dict(kw=' Cedar Photo Maker ',gpts=1,tags=[],groups=['新词'])
        words.action(root,'sync',dict(at=101,items=[old]))
        volumes.fill(root,{'at':101,'keys':[old['kw']]})
        later={**old,'kw':'cedar photo maker'}
        words.action(root,'sync',dict(at=102,items=[later]),volume_epoch='enabled')
        volumes.fill(root,{'at':102,'keys':[later['kw']]})
        self.query.assert_not_called()
        self.config.return_value={'state':'ready','savedAt':'re-enabled'}
        volumes.fill(self.root,self.req)
        self.query.assert_not_called()

    def test_disable_between_registration_and_dispatch(self):
        write=words._write
        def save(path, data):
            write(path,data)
            self.config.return_value={'state':'disabled'}
        with patch.object(words,'_write',side_effect=save):
            self.assertIn('error',volumes.fill(self.root,self.req))
        self.query.assert_not_called()

    def test_paid_call_and_config_save_share_a_lock(self):
        def query(method,path,data,headers):
            self.assertTrue(volumes.apiconfig.volume_lock.locked())
            self.response.read.return_value=json.dumps(reply(json.loads(data)[0],{'opal image':1})).encode()
        self.query.side_effect=query
        self.assertEqual(volumes.fill(self.root,self.req)['known'],1)
        with patch.object(volumes.apiconfig,'_save',
                          side_effect=lambda req:volumes.apiconfig.volume_lock.locked()):
            self.assertTrue(volumes.apiconfig.save({'provider':'dataforseo'}))

    def test_disable_while_waiting_for_reply_cancels_next_batch(self):
        keys=['opal video generator '+str(i) for i in range(1001)]
        words.action(self.root,'sync',dict(at=101,items=[dict(kw=k,tags=[],groups=[]) for k in keys]),
                     volume_epoch='enabled')
        reading, release = Event(), Event()
        def wait_for_reply(limit):
            reading.set()
            self.assertTrue(release.wait(5))
            return json.dumps(reply(json.loads(self.query.call_args.args[2])[0],{keys[0]:0})).encode()
        self.response.read.side_effect=wait_for_reply
        def disable(req):
            self.config.return_value={'state':'disabled'}
        with patch.object(volumes.apiconfig,'_save',side_effect=disable), ThreadPoolExecutor(max_workers=2) as pool:
            result=pool.submit(volumes.fill,self.root,dict(at=101,keys=keys))
            try:
                self.assertTrue(reading.wait(5))
                pool.submit(volumes.apiconfig.save,dict(provider='dataforseo',volumeEnabled=False)).result(3)
            finally:
                release.set()
            self.assertEqual(result.result(5)['queried'],1000)
        self.query.assert_called_once()
        self.conn.close.assert_called_once()

    def test_off_and_stale_do_not_submit(self):
        self.config.return_value={'state':'disabled'}
        self.assertEqual(volumes.fill(self.root, self.req),{})
        self.config.return_value={'state':'ready','savedAt':'enabled'}
        self.assertIn('error',volumes.fill(self.root,dict(self.req,at=99)))
        self.query.assert_not_called()
        self.config.assert_called_with(volumes=True)

    def test_exact_terms_only_remember_missing_zero_and_conditional_reads(self):
        def query(method, path, data, headers):
            self.assertEqual((method,path),('POST','/v3/keywords_data/google_ads/search_volume/live'))
            self.factory.assert_called_once_with('api.dataforseo.com',timeout=5)
            body, = json.loads(data)
            self.assertEqual(body,dict(keywords=['coral image to video','opal image','no data','thing'],
                                        location_code=2840,language_code='en',search_partners=False))
            result=reply(body,{'coral image to video':1000000,'opal image':0,'no data':None,'thing':50})
            result['tasks'][0]['result'][-1]['spell']='things'
            self.response.read.return_value=json.dumps(result).encode()
        self.query.side_effect=query
        result=volumes.fill(self.root,self.req)
        self.assertEqual(result['cost'],.09)
        self.assertEqual(result['known'],2)
        self.assertEqual(result['queried'],4)
        self.assertEqual(volumes.fill(self.root,self.req),{})
        self.query.assert_called_once()
        rows=volumes.read(self.root, '')
        self.assertEqual(rows['volumes'],[['coral image to video',1000000,'2026-01 至 2026-12'],['opal image',0,'2026-01 至 2026-12']])
        self.assertEqual(volumes.read(self.root,rows['volumeRevision']),{})
        self.assertNotIn('private description',json.dumps(rows))

    def test_wrong_market_or_no_receipt_never_promotes_numbers_or_pays_twice(self):
        for field in ('country','timeout','cost'):
            with self.subTest(field=field):
                root=self.root/field
                words.action(root,'sync',self.snap,volume_epoch='enabled')
                def bad(method,path,data,headers):
                    body,=json.loads(data)
                    if field=='timeout':
                        raise TimeoutError()
                    data=reply(body,{'opal image':1})
                    if field=='country':
                        data['tasks'][0]['result'][0]['location_code']=1
                    else:
                        del data['cost']
                    self.response.read.return_value=json.dumps(data).encode()
                self.query.reset_mock()
                self.query.side_effect=bad
                self.assertIn('error',volumes.fill(root,self.req))
                self.assertEqual(volumes.read(root,'')['volumes'],[])
                volumes.fill(root,self.req)
                self.query.assert_called_once()

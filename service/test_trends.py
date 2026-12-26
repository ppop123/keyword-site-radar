"""关键词只生成需求说明；校验文本模式、逐词对应、缓存及失败重试。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import errno
import hashlib
import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parent))
import trends

class NeedsTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
  self.cache=patch.object(trends,'CACHE',Path(self.tmp.name));self.cache.start();self.addCleanup(self.cache.stop)
  self.fixture_model = "fixture-model"
  self.conf={'state':'ready','base':'http://local.invalid/v1','key':'secret','needs':self.fixture_model}
  self.auth=patch.object(trends.ai,'ccpa_settings',return_value=self.conf);self.auth.start();self.addCleanup(self.auth.stop)
  self.req={'context':{'url':'https://trends.google.com/explore?q=ai','seed':'ai video generator','geo':'Worldwide','date':'now 7-d','searchType':'web'},'items':[{'kw':'ai free video generator'}]}
 def reply(self,kw='ai free video generator',need='用户想找免费的 AI 视频生成工具，生成视频。'):
  return {'choices':[{'message':{'content':json.dumps({'results':[{'kw':kw,'need':need}]},ensure_ascii=False)}}]}
 def request(self,*words,**context):
  return {'context':{**self.req['context'],**context},'items':[{'kw':kw} for kw in words]}
 def model_payload(self,body):
  return json.loads(body['messages'][1]['content'])
 def model(self,url,body,headers,timeout):
  return self.model_reply(*self.model_payload(body)['keywords'])
 def model_reply(self,*words):
  rows=[{'kw':kw,'need':'用户想搜索 '+kw} for kw in reversed(words)]
  return {'choices':[{'message':{'content':json.dumps({'results':rows},ensure_ascii=False)}}]}
 def legacy_file(self,req,reply):
  payload={'seed':req['context']['seed'],'keywords':[row['kw'] for row in req['items']]}
  old_key=hashlib.sha256(json.dumps([trends.VERSION,self.fixture_model,payload],ensure_ascii=False,sort_keys=True).encode()).hexdigest()
  target=trends.CACHE/(old_key+'.json')
  target.write_text(json.dumps(reply,ensure_ascii=False),encoding='utf-8')
  return target
 def request_logs(self):
  return {p.stem:json.loads(p.read_text()) for p in (trends.CACHE/'requests').glob('*.json')}
 def signal_waiters(self,events):
  result=trends.Future.result
  def observe(future,timeout=None):
   name=threading.current_thread().name
   if timeout is not None and name in events:
    events[name].set()
   return result(future,timeout=timeout)
  return patch.object(trends.Future,'result',observe)
 def test_need_only_text_request_and_cached_retry(self):
  with patch.object(trends.ai,'_post',return_value=self.reply()) as post:
   one=trends.needs(self.req);two=trends.needs(self.req)
  self.assertEqual(one,two);self.assertEqual(post.call_count,1)
  self.assertEqual(one['basis'],'keyword_need');self.assertEqual(set(one['results'][0]),{'kw','need'})
  body=post.call_args.args[1];self.assertEqual(body['response_format'],{'type':'json_object'});self.assertEqual(body['tool_choice'],'none');self.assertEqual(body['tools'],[])
  self.assertNotIn('verdict',body['messages'][1]['content'])
 def test_bad_mapping_empty_or_extra_judgements_are_not_success(self):
  bad=[self.reply('other'),self.reply(need=''),{'choices':[]},{'choices':[{'message':{'content':'{"results":[{"kw":"ai free video generator","need":"找工具","verdict":"worth"}]}'}}]}, {'choices':[{'message':{'content':'![generated image](data:image/png;base64,fixture)'}}]}]
  for reply in bad:
   with self.subTest(reply=reply),patch.object(trends.ai,'_post',return_value=reply),self.assertRaises(trends.ai.AIError):trends.needs(self.req)
  self.assertEqual(list(trends.CACHE.glob('*.json')),[])
  self.assertEqual(list((trends.CACHE/'words').glob('*.json')),[])
  self.assertEqual([row['outcome'] for row in self.request_logs().values()],['invalid_reply']*len(bad))
 def test_failed_request_is_not_cached_and_can_resume(self):
  with patch.object(trends.ai,'_post',side_effect=trends.ai.AIError('fixture unavailable')):
   with self.assertRaises(trends.ai.AIError):trends.needs(self.req)
  with patch.object(trends.ai,'_post',return_value=self.reply()) as post:trends.needs(self.req)
  self.assertEqual(post.call_count,1)
 def test_batch_and_source_limits_fail_before_model(self):
  for req in [{**self.req,'items':self.req['items']*11},{**self.req,'items':[{'kw':''}]},{**self.req,'context':{**self.req['context'],'url':'https://evil.example/'}},{**self.req,'items':[{'kw':'same'},{'kw':'same'}]}]:
   with self.subTest(req=req),patch.object(trends.ai,'_post') as post,self.assertRaises(ValueError):trends.needs(req)
   post.assert_not_called()
 def test_invalid_cache_preserved_without_relaxing_validation(self):
  with patch.object(trends.ai,'_post',return_value=self.reply()) as post:
   trends.needs(self.req);target=next((trends.CACHE/'words').glob('*.json'));target.write_text('[]');trends.needs(self.req)
  self.assertEqual(post.call_count,2);self.assertTrue(list((trends.CACHE/'words').glob('*.invalid-*')))

 def test_repeated_word_in_other_batch_hits(self):
  with patch.object(trends.ai,'_post',side_effect=self.model) as post:
   first=trends.needs(self.request('a','b'))
   second=trends.needs(self.request('b','c',geo='US',date='today 3-m'))
  self.assertEqual([self.model_payload(c.args[1]) for c in post.call_args_list],[
   {'seed':self.req['context']['seed'],'keywords':['a','b']},
   {'seed':self.req['context']['seed'],'keywords':['c']}])
  self.assertTrue(second['promptVerified'])
  self.assertEqual(second['results'],[first['results'][1],{'kw':'c','need':'用户想搜索 c'}])
  seed=self.req['context']['seed']
  b_key,c_key=(trends.need_key(seed,kw,model=self.fixture_model) for kw in ('b','c'))
  log=next(row for row in self.request_logs().values() if c_key in row['keys'])
  self.assertEqual({key:row['origin'] for key,row in log['origins'].items()},{b_key:'cache',c_key:'fetched'})

 def test_batch_order_independent(self):
  with patch.object(trends.ai,'_post',side_effect=self.model) as post:
   first=trends.needs(self.request('a','b'))
   second=trends.needs(self.request('b','a'))
  post.assert_called_once()
  self.assertEqual(second['results'],first['results'][::-1])

 def test_different_seed_misses(self):
  with patch.object(trends.ai,'_post',side_effect=self.model) as post:
   for seed in ('Seed','seed'):
    trends.needs(self.request('a','b',seed=seed))
  self.assertEqual([self.model_payload(c.args[1])['seed'] for c in post.call_args_list],['Seed','seed'])
  self.assertEqual(len(list((trends.CACHE/'words').glob('*.json'))),4)

 def test_exact_input_identity(self):
  words=['US','us','IT','it',' a ','a']
  with patch.object(trends.ai,'_post',side_effect=self.model) as post:
   first=trends.needs(self.request(*words,seed='AI  Video'))
   trends.needs(self.request(*words,seed='ai video'))
  self.assertEqual([row['kw'] for row in first['results']],words)
  self.assertEqual([self.model_payload(c.args[1]) for c in post.call_args_list],[
   {'seed':'AI  Video','keywords':words},{'seed':'ai video','keywords':words}])
  self.assertEqual(len(list((trends.CACHE/'words').glob('*.json'))),12)

 def test_prompt_change_invalidates(self):
  with patch.object(trends.ai,'_post',side_effect=self.model) as post:
   first=trends.needs(self.req)
   with patch.object(trends,'SYSTEM',trends.SYSTEM+' Fixture prompt change'):
    second=trends.needs(self.req)
  self.assertEqual(first,second)
  self.assertEqual(post.call_count,2)
  records={p.stem:json.loads(p.read_text()) for p in (trends.CACHE/'words').glob('*.json')}
  logs=self.request_logs()
  seed,kw=self.req['context']['seed'],self.req['items'][0]['kw']
  for call in post.call_args_list:
   prompt=call.args[1]['messages'][0]['content']
   sha=hashlib.sha256(prompt.encode()).hexdigest()[:16]
   identity=['need-word-v2',self.fixture_model,trends.VERSION,sha,seed,kw]
   key=hashlib.sha256(json.dumps(identity,ensure_ascii=False).encode()).hexdigest()
   row=records.pop(key)
   log=logs[row['receipt']]
   self.assertLessEqual(log['startedAt'],row['createdAt'])
   self.assertLessEqual(row['createdAt'],log['finishedAt'])
   self.assertEqual(row,{'schema':2,'model':self.fixture_model,'version':trends.VERSION,'promptSha':sha,
                         'seed':seed,'kw':kw,'need':first['results'][0]['need'],
                         'createdAt':row['createdAt'],'receipt':row['receipt']})
   self.assertEqual(log['origins'][key],{'origin':'fetched','receipt':row['receipt']})
  self.assertEqual(records,{})

 def test_legacy_batch_served_labelled_not_harvested(self):
  req=self.request('a','b')
  legacy=self.legacy_file(req,self.model_reply('a','b'))
  raw=legacy.read_bytes()
  with patch.object(trends.ai,'_post',side_effect=self.model) as post:
   first=trends.needs(req)
   with patch.object(trends,'SYSTEM','replacement prompt'):
    self.assertEqual(trends.needs(req),first)
   self.assertFalse(first['promptVerified'])
   self.assertEqual([row['kw'] for row in first['results']],['a','b'])
   post.assert_not_called()
   self.assertFalse((trends.CACHE/'words').exists())
   for log in self.request_logs().values():
    self.assertEqual([row['origin'] for row in log['origins'].values()],['legacy','legacy'])
   self.assertTrue(trends.needs(self.request('b'))['promptVerified'])
   self.assertEqual(trends.needs(req),first)
   self.assertTrue(trends.needs(self.request('b','a'))['promptVerified'])
   self.assertTrue(trends.needs(self.request('a','c'))['promptVerified'])
   self.assertTrue(trends.needs(req)['promptVerified'])
  self.assertEqual([self.model_payload(c.args[1])['keywords'] for c in post.call_args_list],[['b'],['a'],['c']])
  self.assertEqual(legacy.read_bytes(),raw)

 def test_invalid_legacy_batch_renamed_and_requeried(self):
  legacy=self.legacy_file(self.req,self.reply('wrong word'))
  raw=legacy.read_bytes()
  with patch.object(trends.ai,'_post',return_value=self.reply()) as post:
   self.assertTrue(trends.needs(self.req)['promptVerified'])
  post.assert_called_once()
  self.assertFalse(legacy.exists())
  preserved,=legacy.parent.glob(legacy.stem+'.invalid-*')
  self.assertEqual(preserved.read_bytes(),raw)
  self.assertEqual(len(list((trends.CACHE/'words').glob('*.json'))),1)

 def test_recheck_race_resolves_registered_futures(self):
  b_missed,b_resume,b_registered,b_recheck=(threading.Event() for _ in range(4))
  c_missed,c_resume,c_waiting=(threading.Event() for _ in range(3))
  misses={'b_0':(b_missed,b_resume),'c_0':(c_missed,c_resume)}
  read,complete=trends._read_word,trends._complete_owned
  def read_word(key,identity,invalid_id=None):
   record=read(key,identity,invalid_id)
   thread=threading.current_thread().name
   if invalid_id is None and thread in misses:
    self.assertIsNone(record)
    arrived,resume=misses[thread]
    arrived.set()
    self.assertTrue(resume.wait(5))
   return record
  def complete_owned(*args):
   if threading.current_thread().name=='b_0':
    b_registered.set()
    self.assertTrue(b_recheck.wait(5))
   return complete(*args)
  with (patch.object(trends,'_read_word',side_effect=read_word),
        patch.object(trends,'_complete_owned',side_effect=complete_owned),
        self.signal_waiters({'c_0':c_waiting}),
        patch.object(trends.ai,'_post',return_value=self.reply()) as post,
        ThreadPoolExecutor(1,thread_name_prefix='b') as b_pool,
        ThreadPoolExecutor(1,thread_name_prefix='c') as c_pool):
   b=b_pool.submit(trends.needs,self.req)
   c=c_pool.submit(trends.needs,self.req)
   self.assertTrue(b_missed.wait(5))
   self.assertTrue(c_missed.wait(5))
   a=trends.needs(self.req)
   a_receipt,=self.request_logs()
   self.assertEqual(trends._inflight,{})
   b_resume.set()
   self.assertTrue(b_registered.wait(5))
   c_resume.set()
   self.assertTrue(c_waiting.wait(5))
   b_recheck.set()
   self.assertEqual(b.result(5),a)
   self.assertEqual(c.result(5),a)
  post.assert_called_once()
  self.assertEqual(trends._inflight,{})
  key=trends.need_key(self.req['context']['seed'],self.req['items'][0]['kw'],model=self.fixture_model)
  self.assertEqual(set(a['results'][0]),{'kw','need'})
  logs=self.request_logs()
  self.assertEqual(logs.pop(a_receipt)['origins'],{key:{'origin':'fetched','receipt':a_receipt}})
  self.assertEqual(len(logs),2)
  for log in logs.values():
   self.assertEqual(log['origins'],{key:{'origin':'cache','receipt':a_receipt}})

 def test_stale_invalid_reader_cannot_rename_replacement(self):
  key=trends.need_key(self.req['context']['seed'],self.req['items'][0]['kw'],model=self.fixture_model)
  target=trends.CACHE/'words'/(key+'.json')
  target.parent.mkdir()
  target.write_text('[]')
  b_missed,b_resume=threading.Event(),threading.Event()
  read=trends._read_word
  def read_word(key,identity,invalid_id=None):
   record=read(key,identity,invalid_id)
   if invalid_id is None and threading.current_thread().name=='b_0':
    self.assertIsNone(record)
    b_missed.set()
    self.assertTrue(b_resume.wait(5))
   return record
  with (patch.object(trends,'_read_word',side_effect=read_word),
        patch.object(trends.ai,'_post',return_value=self.reply()) as post,
        ThreadPoolExecutor(1,thread_name_prefix='b') as pool):
   b=pool.submit(trends.needs,self.req)
   self.assertTrue(b_missed.wait(5))
   self.assertEqual(target.read_text(),'[]')
   a=trends.needs(self.req)
   replacement=target.read_bytes()
   b_resume.set()
   self.assertEqual(b.result(5),a)
  post.assert_called_once()
  self.assertEqual(target.read_bytes(),replacement)
  preserved,=target.parent.glob(key+'.invalid-*')
  self.assertEqual(preserved.read_text(),'[]')

 def test_concurrent_overlap_single_call_per_key(self):
  barrier=threading.Barrier(2,timeout=5)
  def model(*args):
   barrier.wait()
   return self.model(*args)
  with patch.object(trends.ai,'_post',side_effect=model) as post,ThreadPoolExecutor(2) as pool:
   one=pool.submit(trends.needs,self.request('a','b'))
   two=pool.submit(trends.needs,self.request('b','c'))
   first,second=one.result(5),two.result(5)
  self.assertEqual(post.call_count,2)
  self.assertCountEqual([kw for c in post.call_args_list for kw in self.model_payload(c.args[1])['keywords']],['a','b','c'])
  self.assertEqual([row['kw'] for row in first['results']],['a','b'])
  self.assertEqual([row['kw'] for row in second['results']],['b','c'])
  self.assertEqual(first['results'][1],second['results'][0])
  key=trends.need_key(self.req['context']['seed'],'b',model=self.fixture_model)
  logs=self.request_logs()
  owner,= [receipt for receipt,row in logs.items() if row['origins'][key]['origin']=='fetched']
  shared,= [row for row in logs.values() if row['origins'][key]['origin']=='shared']
  self.assertEqual(shared['origins'][key]['receipt'],owner)

 def test_owner_failure_propagates_to_all_claimed_keys(self):
  entered,release,a_waiting,b_waiting=(threading.Event() for _ in range(4))
  error=trends.ai.AIError('fixture failed')
  def fail(*args):
   entered.set()
   self.assertTrue(release.wait(5))
   raise error
  with (patch.object(trends.ai,'_post',side_effect=fail) as post,
        self.signal_waiters({'a_0':a_waiting,'b_0':b_waiting}),
        ThreadPoolExecutor(1) as owner_pool,
        ThreadPoolExecutor(1,thread_name_prefix='a') as a_pool,
        ThreadPoolExecutor(1,thread_name_prefix='b') as b_pool):
   owner=owner_pool.submit(trends.needs,self.request('a','b'))
   self.assertTrue(entered.wait(5))
   a=a_pool.submit(trends.needs,self.request('a'))
   b=b_pool.submit(trends.needs,self.request('b'))
   self.assertTrue(a_waiting.wait(5))
   self.assertTrue(b_waiting.wait(5))
   release.set()
   for future in (owner,a,b):
    self.assertIs(future.exception(5),error)
  post.assert_called_once()
  self.assertEqual(list((trends.CACHE/'words').glob('*.json')),[])
  self.assertEqual(trends._inflight,{})
  logs=self.request_logs()
  receipt,=[receipt for receipt,log in logs.items() if len(log['keys'])==2]
  for log in logs.values():
   self.assertEqual((log['outcome'],log['costState']),('error','not_reported'))
   origin='fetched' if len(log['keys'])==2 else 'shared'
   self.assertEqual(log['origins'],{key:{'origin':origin,'receipt':receipt} for key in log['keys']})

 def test_pre_dispatch_failure_does_not_create_shared_model_receipt(self):
  for stage in ('config','pending_log'):
   with self.subTest(stage=stage):
    entered,waiting,release=(threading.Event() for _ in range(3))
    req=self.request(stage)
    before=set(self.request_logs())
    atomic,post_needs=trends._atomic,trends._post_needs
    def dispatch(*args):
     if stage=='config':
      entered.set()
      self.assertTrue(release.wait(5))
     return post_needs(*args)
    def write(path,data):
     if data.get('outcome')=='pending':
      entered.set()
      self.assertTrue(release.wait(5))
      raise PermissionError('fixture denied pending request log')
     atomic(path,data)
    conf={**self.conf,'state':'missing' if stage=='config' else 'ready'}
    with (patch.object(trends.ai,'ccpa_settings',return_value=conf),
          patch.object(trends,'_post_needs',side_effect=dispatch),
          patch.object(trends,'_atomic',side_effect=write),
          patch.object(trends.ai,'_post') as post,
          self.signal_waiters({'waiter_0':waiting}),
          ThreadPoolExecutor(1,thread_name_prefix='waiter') as waiters,
          ThreadPoolExecutor(1) as owners):
     owner=owners.submit(trends.needs,req)
     try:
      self.assertTrue(entered.wait(5))
      waiter=waiters.submit(trends.needs,req)
      self.assertTrue(waiting.wait(5))
     finally:
      release.set()
     error=owner.exception(5)
     self.assertIsInstance(error,trends.ai.AIError if stage=='config' else PermissionError)
     self.assertIs(waiter.exception(5),error)
    post.assert_not_called()
    self.assertEqual(trends._inflight,{})
    self.assertFalse((trends.CACHE/'words').exists())
    logs=[log for receipt,log in self.request_logs().items() if receipt not in before]
    self.assertEqual(len(logs),2)
    for log in logs:
     self.assertEqual((log['outcome'],log['costState'],log['origins']),('error','not_reported',{}))

 def test_write_failure_keeps_written_key_and_releases_waiter(self):
  entered,release,waiting=(threading.Event() for _ in range(3))
  seed=self.req['context']['seed']
  a_key,b_key=(trends.need_key(seed,kw,model=self.fixture_model) for kw in ('a','b'))
  atomic=trends._atomic
  error=OSError('fixture write failure')
  def model(*args):
   entered.set()
   self.assertTrue(release.wait(5))
   return self.model(*args)
  def write(path,data):
   if path==trends.CACHE/'words'/(b_key+'.json'):
    raise error
   atomic(path,data)
  with (patch.object(trends.ai,'_post',side_effect=model) as post,
        patch.object(trends,'_atomic',side_effect=write),self.signal_waiters({'b_0':waiting}),
        ThreadPoolExecutor(1) as owner_pool,ThreadPoolExecutor(1,thread_name_prefix='b') as waiter_pool):
   owner=owner_pool.submit(trends.needs,self.request('a','b'))
   self.assertTrue(entered.wait(5))
   b=waiter_pool.submit(trends.needs,self.request('b'))
   self.assertTrue(waiting.wait(5))
   release.set()
   self.assertIs(owner.exception(5),error)
   self.assertIs(b.exception(5),error)
   self.assertEqual(trends.needs(self.request('a'))['results'],[{'kw':'a','need':'用户想搜索 a'}])
  post.assert_called_once()
  self.assertEqual([p.stem for p in (trends.CACHE/'words').glob('*.json')],[a_key])
  self.assertEqual(trends._inflight,{})

 def test_shared_failure_preserves_owned_receipt(self):
  entered,release,waiting=(threading.Event() for _ in range(3))
  error=trends.ai.AIError('fixture failed')
  def model(url,body,headers,timeout):
   if self.model_payload(body)['keywords']==['a']:
    entered.set()
    self.assertTrue(release.wait(5))
    raise error
   return self.model(url,body,headers,timeout)
  with (patch.object(trends.ai,'_post',side_effect=model) as post,self.signal_waiters({'b_0':waiting}),
        ThreadPoolExecutor(1) as owner_pool,ThreadPoolExecutor(1,thread_name_prefix='b') as waiter_pool):
   owner=owner_pool.submit(trends.needs,self.request('a'))
   self.assertTrue(entered.wait(5))
   waiter=waiter_pool.submit(trends.needs,self.request('a','b'))
   self.assertTrue(waiting.wait(5))
   release.set()
   self.assertIs(owner.exception(5),error)
   self.assertIs(waiter.exception(5),error)
   self.assertEqual(trends.needs(self.request('b'))['results'],[{'kw':'b','need':'用户想搜索 b'}])
  self.assertEqual([self.model_payload(c.args[1])['keywords'] for c in post.call_args_list],[['a'],['b']])
  a_key,b_key=(trends.need_key(self.req['context']['seed'],kw,model=self.fixture_model) for kw in ('a','b'))
  logs=self.request_logs()
  a_receipt,= [receipt for receipt,log in logs.items() if log['keys']==[a_key]]
  b_receipt,= [receipt for receipt,log in logs.items() if log['keys']==[a_key,b_key]]
  self.assertEqual(logs[b_receipt]['outcome'],'error')
  self.assertEqual(logs[b_receipt]['origins'],{
   a_key:{'origin':'shared','receipt':a_receipt},b_key:{'origin':'fetched','receipt':b_receipt}})

 def test_waiter_timeout_does_not_requery(self):
  entered,release=threading.Event(),threading.Event()
  def model(*args):
   entered.set()
   self.assertTrue(release.wait(5))
   return self.model(*args)
  with patch.object(trends.ai,'_post',side_effect=model) as post,ThreadPoolExecutor(1) as pool:
   owner=pool.submit(trends.needs,self.req)
   try:
    self.assertTrue(entered.wait(5))
    with patch.object(trends,'WAIT',0),self.assertRaisesRegex(trends.ai.AIError,'等待需求说明超时'):
     trends.needs(self.req)
    self.assertEqual(len(trends._inflight),1)
   finally:
    release.set()
   self.assertTrue(owner.result(5)['promptVerified'])
  post.assert_called_once()
  self.assertEqual(trends._inflight,{})

 def test_timeout_logged_unknown(self):
  pending={}
  def timeout(*args):
   pending.update(self.request_logs())
   raise trends.ai.AIError('TimeoutError')
  with patch.object(trends.ai,'_post',side_effect=timeout) as post,self.assertRaisesRegex(trends.ai.AIError,'TimeoutError'):
   trends.needs(self.req)
  post.assert_called_once()
  receipt,=pending
  before,after=pending[receipt],self.request_logs()[receipt]
  self.assertEqual(before['outcome'],'pending')
  self.assertIsNone(before['finishedAt'])
  self.assertEqual(after['bootId'],trends.BOOT_ID)
  self.assertEqual(after['startedAt'],before['startedAt'])
  self.assertTrue(after['finishedAt'])
  self.assertEqual(after['outcome'],'timeout_unknown')
  self.assertEqual(after['costState'],'not_reported')
  self.assertEqual(list((trends.CACHE/'words').glob('*.json')),[])

 @contextmanager
 def needs_handler(self):
  import server
  try:
   httpd=server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler)
  except OSError as error:
   if error.errno in (errno.EPERM,errno.EACCES):
    self.skipTest('Sandbox denied loopback bind')
   raise
  def request(req):
   conn=http.client.HTTPConnection('127.0.0.1',httpd.server_port,timeout=5)
   try:
    conn.request('POST','/trends/needs',json.dumps(req),{'X-Page-Helper':'1','Content-Type':'application/json'})
    response=conn.getresponse()
    return response.status,json.load(response)
   finally:
    conn.close()
  with (httpd,patch.object(server,'VAR',trends.CACHE),patch.object(server.watch,'VAR',trends.CACHE),
        ThreadPoolExecutor(1) as pool):
   serving=pool.submit(httpd.serve_forever)
   try:
    yield request
   finally:
    httpd.shutdown()
    serving.result(5)

 def test_needs_handler_returns_results_and_verification(self):
  with self.needs_handler() as request,patch.object(trends.ai,'_post',return_value=self.reply()) as post:
   status,body=request(self.req)
   self.assertEqual(status,200)
   self.assertEqual(body,{'basis':'keyword_need','model':self.fixture_model,'promptVerified':True,
                          **json.loads(self.reply()['choices'][0]['message']['content'])})
  post.assert_called_once()

 def test_needs_handler_cache_only_survives_request_log_write_failure(self):
  legacy_req=self.request('legacy')
  legacy_reply=self.model_reply('legacy')
  legacy=self.legacy_file(legacy_req,legacy_reply)
  before=legacy.read_bytes()
  atomic=trends._atomic
  def deny_request_log(path,data):
   if path.parent==trends.CACHE/'requests':
    raise PermissionError('fixture private request-log path')
   atomic(path,data)
  with self.needs_handler() as request,patch.object(trends.ai,'_post',return_value=self.reply()) as post:
   status,warm=request(self.req)
   self.assertEqual(status,200)
   post.assert_called_once()
   post.reset_mock()
   logs=self.request_logs()
   expected_legacy={'basis':'keyword_need','model':self.fixture_model,'promptVerified':False,
                    **json.loads(legacy_reply['choices'][0]['message']['content'])}
   with patch.object(trends,'_atomic',side_effect=deny_request_log):
    for req,body in [(legacy_req,expected_legacy),(self.req,warm)]:
     with self.subTest(promptVerified=body['promptVerified']):
      self.assertEqual(request(req),(200,{**body,'loggingDiagnostic':'request_log_write_failed'}))
    self.assertEqual(request(self.request('uncached')),(500,{'error':'internal'}))
   post.assert_not_called()
   self.assertEqual(self.request_logs(),logs)
   self.assertEqual(legacy.read_bytes(),before)

 def test_needs_handler_exact_legacy_fallback_after_word_read_error(self):
  req=self.request('a','b')
  reply=self.model_reply('a','b')
  legacy=self.legacy_file(req,reply)
  before=legacy.read_bytes()
  invalid=self.legacy_file(self.request('invalid'),self.model_reply('wrong word'))
  read=Path.read_text
  def deny_word_read(path,*args,**kwargs):
   if path.parent==trends.CACHE/'words':
    raise PermissionError('fixture denied word cache read')
   return read(path,*args,**kwargs)
  with (self.needs_handler() as request, patch.object(Path,'read_text',deny_word_read),
        patch.object(trends.ai,'_post') as post):
   self.assertEqual(request(req),(200,{
    'basis':'keyword_need','model':self.fixture_model,'promptVerified':False,
    'results':[{'kw':'a','need':'用户想搜索 a'},{'kw':'b','need':'用户想搜索 b'}]}))
   for no_hit in (self.request('b','a'),self.request('invalid')):
    self.assertEqual(request(no_hit),(200,{'error':'本机缓存无法读取，原始关键词保留'}))
  post.assert_not_called()
  self.assertFalse((trends.CACHE/'words').exists())
  self.assertEqual(legacy.read_bytes(),before)
  self.assertFalse(invalid.exists())
  preserved,=invalid.parent.glob(invalid.stem+'.invalid-*')
  self.assertEqual(json.loads(preserved.read_text()),self.model_reply('wrong word'))
  logs=list(self.request_logs().values())
  ok,=[log for log in logs if log['outcome']=='ok']
  self.assertEqual(ok['origins'],{key:{'origin':'legacy'} for key in ok['keys']})
  self.assertEqual([(log['outcome'],log['origins']) for log in logs if log is not ok],[('error',{})]*2)

 def test_request_log_failures_keep_cached_answer_and_prevent_dispatch(self):
  with patch.object(trends.ai,'_post',return_value=self.reply()) as post:
   warm=trends.needs(self.req)
  post.assert_called_once()
  for method in ('_request_path','_atomic'):
   with self.subTest(method=method),patch.object(trends,method,side_effect=PermissionError), \
        patch.object(trends.ai,'_post') as post:
    self.assertEqual(trends.needs(self.req),{**warm,'loggingDiagnostic':'request_log_write_failed'})
    with self.assertRaises(PermissionError):
     trends.needs(self.request('uncached'))
    post.assert_not_called()
if __name__=='__main__':unittest.main()

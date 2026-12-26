"""KD来源、地区、零值、缺值、缓存、费用与错误契约。"""
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import ExitStack
import copy
from datetime import datetime, timedelta, timezone
import errno
import hashlib
import http.client
import io
import json
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent))
import kd


def batch(*words):
    return {'items': [{'kw': word} for word in words]}


def observed_future(waiting):
    class ObservedFuture(Future):
        def result(self, timeout=None):
            waiting.set()
            return super().result(timeout)
    return ObservedFuture


class KDTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.cache = patch.object(kd, 'CACHE', Path(self.tmp.name)); self.cache.start(); self.addCleanup(self.cache.stop)
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(kd, 'credentials', return_value=('fixture', 'fixture')))
        stack.enter_context(patch.object(kd.urllib.request, 'build_opener', side_effect=AssertionError('Unexpected network call')))
        self.req = {'items': [{'kw': 'AI free video generator'}, {'kw': 'unseen'}]}
        self.reply = {'status_code': 20000, 'cost': .0102, 'tasks': [{'id': 'fixture-id', 'status_code': 20000, 'result': [{'location_code': 2840, 'language_code': 'en', 'items': [{'keyword': 'ai free video generator', 'keyword_difficulty': 0}]}]}]}
    def test_zero_missing_source_cost_and_cached_reuse(self):
        with patch.object(kd, '_post', return_value=self.reply) as post:
            one = kd.lookup(self.req); two = kd.lookup(self.req)
        self.assertEqual(post.call_count, 1)
        self.assertEqual(one['results'][0]['value'], 0)
        self.assertIsNone(one['results'][1]['value'])
        self.assertEqual(one['results'][0]['source'], 'DataForSEO')
        self.assertEqual(one['results'][0]['locationCode'], 2840)
        self.assertEqual(one['results'][0]['languageCode'], 'en')
        self.assertEqual(one['results'], two['results'])
        self.assertEqual(one['cost'], .0102); self.assertEqual(two['cost'], 0)
        self.assertEqual(post.call_args.args[0][0]['keywords'], ['ai free video generator', 'unseen'])
        self.assertEqual(len(list((kd.CACHE/'receipts').glob('*.json'))), 1)
    def test_upstream_failures_never_become_zero_or_cache(self):
        replies = [dict(self.reply, status_code=40200), dict(self.reply, tasks=[{'status_code':40200}])]
        for value in [101, -1, '42', True]:
            r = copy.deepcopy(self.reply); r['tasks'][0]['result'][0]['items'][0]['keyword_difficulty'] = value; replies.append(r)
        r = copy.deepcopy(self.reply); r['tasks'][0]['result'][0]['location_code'] = 2826; replies.append(r)
        for reply in replies:
            with patch.object(kd, '_post', return_value=reply), self.assertRaises(kd.KDError): kd.lookup(self.req)
        self.assertFalse(list((kd.CACHE/'words').glob('*.json')))
    def test_only_cache_missing_words_and_normalize_duplicate_input(self):
        with patch.object(kd, '_post', return_value=self.reply) as post:
            kd.lookup(self.req)
            kd.lookup({'items': [{'kw':'AI free video generator'}, {'kw':'ai free video generator'}]})
        self.assertEqual(post.call_count, 1)
    def test_stale_and_invalid_cache_are_requeried(self):
        with patch.object(kd, '_post', return_value=self.reply) as post:
            kd.lookup(self.req)
            for target in (kd.CACHE/'words').glob('*.json'):
                row = json.loads(target.read_text()); row['value'] = 'wrong'; target.write_text(json.dumps(row))
            kd.lookup(self.req)
        self.assertEqual(post.call_count, 2)
    def test_invalid_inputs_do_not_spend(self):
        for req in [{}, {'items':[]}, {'items':[{'kw':'x'}]*101}, {'items':[{'kw':''}]}, {'items':[{'kw':'x'*201}]}]:
            with patch.object(kd, '_post') as post, self.assertRaises(ValueError): kd.lookup(req)
            post.assert_not_called()

    def test_cached_only_reads_valid_hits_without_touching_paid_path_or_files(self):
        checked = datetime.now(timezone.utc)
        base = {'source': 'DataForSEO', 'locationCode': 2840, 'languageCode': 'en',
                'checkedAt': checked.isoformat()}
        zero = {**base, 'key': 'zero', 'value': 0, 'state': 'value', 'receipt': 'old-receipt'}
        no_data = {**base, 'key': 'empty', 'value': None, 'state': 'no_data', 'receipt': 'old-receipt'}
        kd.target('zero').parent.mkdir()
        for key, record in (
                ('zero', zero), ('empty', no_data),
                ('expired', {**zero, 'key': 'expired', 'checkedAt': (checked - timedelta(days=8)).isoformat()}),
                ('unrequested', {**zero, 'key': 'unrequested'})):
            kd.target(key).write_text(json.dumps(record), encoding='utf-8')
        kd.target('corrupt').write_text('{', encoding='utf-8')
        before = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in kd.CACHE.rglob('*.json')}
        hits = [{'kw': 'ZERO', **zero}, {'kw': 'empty', **no_data}]
        accounting = {'receipts': [], 'sharedReceipts': [], 'costState': 'none', 'cost': 0}
        for credentials in (None, ('fixture', 'fixture')):
            with self.subTest(credentials_enabled=credentials is not None), ExitStack() as stack:
                get_credentials = stack.enter_context(patch.object(kd, 'credentials', return_value=credentials))
                for name in ('_lookup', '_post', '_receipt_path', '_atomic', '_inflight_lock'):
                    stack.enter_context(patch.object(kd, name, side_effect=AssertionError(name)))
                for words, expected in [
                        (('ZERO', 'empty'), hits),
                        (('missing', 'ZERO', 'expired', 'empty', 'corrupt'), hits),
                        (('missing', 'expired', 'corrupt'), []),
                ]:
                    self.assertEqual(kd.lookup({**batch(*words), 'cachedOnly': True}),
                                     {'results': expected, **accounting})
                get_credentials.assert_not_called()
        self.assertEqual(set(kd.CACHE.rglob('*')), {kd.target('zero').parent, *before})
        self.assertEqual({path: (path.read_bytes(), path.stat().st_mtime_ns) for path in before}, before)
        self.assertEqual(kd._inflight, {})

    def test_cached_only_requires_boolean_before_dispatch(self):
        for invalid in (None, 0, 1, 'false', [], {}):
            with self.subTest(value=invalid), patch.object(kd, '_lookup', return_value={'fixture word': {}}) as full, \
                    patch.object(kd, '_read_word') as cached:
                with self.assertRaisesRegex(ValueError, 'cachedOnly'):
                    kd.lookup({**batch('fixture word'), 'cachedOnly': invalid})
                full.assert_not_called()
                cached.assert_not_called()

    def test_explicit_false_preserves_full_lookup(self):
        with patch.object(kd, '_post', return_value=self.reply) as post:
            result = kd.lookup({**self.req, 'cachedOnly': False})
        post.assert_called_once()
        self.assertEqual(len(result['results']), 2)
        self.assertEqual(result['cost'], self.reply['cost'])
        self.assertEqual(len(result['receipts']), 1)

    def receipts(self):
        return {path.stem: json.loads(path.read_text()) for path in (kd.CACHE/'receipts').glob('*.json')}

    def reply_for(self, *pairs):
        reply = copy.deepcopy(self.reply)
        reply['tasks'][0]['result'][0]['items'] = [
            {'keyword': word, 'keyword_difficulty': value} for word, value in pairs]
        return reply

    def assert_no_words(self):
        self.assertFalse(list((kd.CACHE/'words').glob('*.json')))

    def test_explicit_null_vs_omitted_vs_zero(self):
        req = batch('Zero', 'null', 'absent', 'ZERO')
        start = 1_800_000_000
        with patch.object(kd.time, 'time', return_value=start) as clock, \
                patch.object(kd, '_post', return_value=self.reply_for(('zero', 0), ('null', None))) as post:
            one = kd.lookup(req)
            self.assertEqual([(r['kw'], r['key'], r['state'], r['value']) for r in one['results']],
                             [('Zero', 'zero', 'value', 0), ('null', 'null', 'no_data', None),
                              ('absent', 'absent', 'omitted', None), ('ZERO', 'zero', 'value', 0)])
            self.assertEqual(post.call_args.args[0][0]['keywords'], ['zero', 'null', 'absent'])
            clock.return_value = start + 86399
            self.assertEqual(kd.lookup(req)['results'], one['results'])
            post.assert_called_once()
            clock.return_value = start + 86400
            post.return_value = self.reply_for(('null', 19))
            two = kd.lookup(req)
            self.assertEqual(post.call_args.args[0][0]['keywords'], ['null', 'absent'])
            self.assertEqual(two['results'][0], one['results'][0])
            self.assertEqual(two['results'][1]['value'], 19)
            clock.return_value = start + 7 * 86400 - 1
            self.assertEqual(kd.lookup(batch('Zero'))['results'][0], one['results'][0])
            self.assertEqual(post.call_count, 2)
            clock.return_value += 1
            post.return_value = self.reply_for(('zero', 42))
            self.assertEqual(kd.lookup(batch('Zero'))['results'][0]['value'], 42)
            self.assertEqual(post.call_count, 3)

    def test_omitted_expires_after_ttl_and_requeried(self):
        req = batch('missing')
        with patch.object(kd.time, 'time', return_value=1_800_000_000) as clock, \
                patch.object(kd, '_post', return_value=self.reply_for()) as post:
            self.assertEqual(kd.lookup(req)['results'][0]['state'], 'omitted')
            clock.return_value += 86399
            self.assertEqual(kd.lookup(req)['receipts'], [])
            post.assert_called_once()
            clock.return_value += 1
            post.return_value = self.reply_for(('missing', 1))
            self.assertEqual(kd.lookup(req)['results'][0]['state'], 'value')
            self.assertEqual(post.call_count, 2)

    def test_legacy_null_record_read_as_no_data_legacy(self):
        files = {}
        for key, value in [('legacy', None), ('zero', 0)]:
            digest = hashlib.sha256(f'[2840, "en", "{key}"]'.encode()).hexdigest()
            path = kd.CACHE/'words'/f'{digest}.json'
            path.parent.mkdir(exist_ok=True)
            files[path] = json.dumps({'value': value, 'source': 'DataForSEO', 'locationCode': 2840,
                                      'languageCode': 'en', 'checkedAt': kd._now()})
            path.write_text(files[path])
        with patch.object(kd, '_post') as post, patch.object(kd, 'credentials') as auth:
            result = kd.lookup(batch(' Legacy ', 'Zero'))
        post.assert_not_called()
        auth.assert_not_called()
        self.assertEqual([(row['kw'], row['key'], row['state'], row['value'], row['receipt'])
                          for row in result['results']],
                         [('Legacy', 'legacy', 'no_data_legacy', None, None), ('Zero', 'zero', 'value', 0, None)])
        self.assertEqual({path: path.read_text() for path in files}, files)
        self.assertEqual(self.receipts(), {})

    def test_concurrent_overlap_single_call_per_key(self):
        started, waiting, release = (threading.Event() for _ in range(3))
        pending = {}

        def provider(*args):
            pending.update(self.receipts())
            started.set()
            self.assertTrue(release.wait(5))
            return self.reply

        with patch.object(kd, '_post', side_effect=provider) as post, \
                patch.object(kd, 'Future', observed_future(waiting)), ThreadPoolExecutor(2) as pool:
            owner = pool.submit(kd.lookup, self.req)
            try:
                self.assertTrue(started.wait(5))
                waiter = pool.submit(kd.lookup, batch('unseen', 'AI FREE VIDEO GENERATOR'))
                self.assertTrue(waiting.wait(5))
            finally:
                release.set()
            one, two = owner.result(5), waiter.result(5)
        post.assert_called_once()
        receipt, = pending
        self.assertEqual((pending[receipt]['bootId'], pending[receipt]['outcome']), (kd.BOOT_ID, 'pending'))
        self.assertEqual((pending[receipt]['location'], pending[receipt]['language']), (2840, 'en'))
        self.assertEqual(pending[receipt]['keys'], ['ai free video generator', 'unseen'])
        self.assertEqual(post.call_args.args[0][0]['keywords'], pending[receipt]['keys'])
        self.assertEqual(one['receipts'], [receipt])
        self.assertEqual((one['costState'], one['cost']), ('reported', .0102))
        self.assertEqual((two['receipts'], two['sharedReceipts'], two['costState'], two['cost']),
                         ([], [receipt], 'none', 0))
        self.assertEqual([row['key'] for row in two['results']], ['unseen', 'ai free video generator'])
        self.assertEqual(two['results'][1]['kw'], 'AI FREE VIDEO GENERATOR')
        self.assertEqual(set(self.receipts()), {receipt})
        finished = self.receipts()[receipt]
        self.assertEqual(finished['outcome'], 'ok')
        self.assertTrue(finished['startedAt'])
        self.assertEqual(finished['startedAt'], pending[receipt]['startedAt'])
        self.assertEqual(kd._inflight, {})

    def test_recheck_race_resolves_registered_futures(self):
        path = kd.target('race')
        path.parent.mkdir()
        path.write_text('invalid legacy bytes')
        b_miss, c_miss, b_register, c_register, recheck, allow_recheck, waiting = (
            threading.Event() for _ in range(7))
        read = kd._read_word
        role = threading.local()

        def read_word(key, invalid_id=None):
            is_b = getattr(role, 'name', '') == 'B'
            if invalid_id is not None and is_b:
                recheck.set()
                self.assertTrue(allow_recheck.wait(5))
            row = read(key, invalid_id)
            if invalid_id is None and hasattr(role, 'name'):
                self.assertIsNone(row)
                (b_miss if is_b else c_miss).set()
                self.assertTrue((b_register if is_b else c_register).wait(5))
            return row

        def lookup_as(name):
            role.name = name
            return kd.lookup(batch('race'))

        with patch.object(kd, '_post', return_value=self.reply_for(('race', 8))) as post, \
                patch.object(kd, '_read_word', side_effect=read_word), \
                patch.object(kd, 'Future', observed_future(waiting)), ThreadPoolExecutor(2) as pool:
            b, c = pool.submit(lookup_as, 'B'), pool.submit(lookup_as, 'C')
            try:
                self.assertTrue(b_miss.wait(5) and c_miss.wait(5))
                self.assertEqual(path.read_text(), 'invalid legacy bytes')
                self.assertFalse(list(path.parent.glob('*.invalid-*')))
                a = kd.lookup(batch('race'))
                b_register.set()
                self.assertTrue(recheck.wait(5))
                c_register.set()
                self.assertTrue(waiting.wait(5))
            finally:
                b_register.set()
                c_register.set()
                allow_recheck.set()
            for result in (b.result(5), c.result(5)):
                self.assertEqual(result['results'], a['results'])
                self.assertEqual((result['receipts'], result['sharedReceipts'], result['cost']), ([], [], 0))
        post.assert_called_once()
        preserved, = path.parent.glob('*.invalid-*')
        self.assertEqual(preserved.read_text(), 'invalid legacy bytes')
        self.assertEqual(kd._inflight, {})

    def check_shared_failure(self, *, own_word):
        started, waiting, release = (threading.Event() for _ in range(3))
        calls = []

        def provider(body, auth):
            keys = body[0]['keywords']
            calls.append(keys)
            if keys == ['shared']:
                started.set()
                self.assertTrue(release.wait(5))
                return {'status_code': 40200}
            return self.reply_for(('owned', 22))

        with patch.object(kd, '_post', side_effect=provider), \
                patch.object(kd, 'Future', observed_future(waiting)), ThreadPoolExecutor(2) as pool:
            owner = pool.submit(kd.lookup, batch('shared'))
            try:
                self.assertTrue(started.wait(5))
                words = ['shared', 'owned'] if own_word else ['shared']
                waiter = pool.submit(kd.lookup, batch(*words))
                self.assertTrue(waiting.wait(5))
                self.assertEqual(kd.target('owned').exists(), own_word)
            finally:
                release.set()
            with self.assertRaises(kd.KDError) as owner_error:
                owner.result(5)
            with self.assertRaises(kd.KDError) as waiter_error:
                waiter.result(5)
        upstream, downstream = owner_error.exception, waiter_error.exception
        self.assertEqual(calls, [['shared'], ['owned']] if own_word else [['shared']])
        self.assertEqual((downstream.kind, str(downstream)), ('payment_required', str(upstream)))
        self.assertEqual(downstream.sharedReceipts, upstream.receipts)
        self.assertEqual(upstream.sharedReceipts, [])
        self.assertEqual((upstream.costState, upstream.cost), ('unknown', 0))
        self.assertEqual(len(upstream.receipts), 1)
        self.assertEqual(self.receipts()[upstream.receipts[0]]['outcome'], 'payment_required')
        if own_word:
            owned, = downstream.receipts
            self.assertEqual(self.receipts()[owned]['keys'], ['owned'])
            self.assertEqual((downstream.costState, downstream.cost), ('reported', .0102))
        else:
            self.assertEqual((downstream.receipts, downstream.costState, downstream.cost), ([], 'none', 0))
        self.assertFalse(kd.target('shared').exists())
        self.assertEqual(kd._inflight, {})

    def test_waiter_gets_owner_error_no_second_post(self):
        self.check_shared_failure(own_word=False)

    def test_owned_success_then_shared_failure_preserves_receipt(self):
        self.check_shared_failure(own_word=True)

    def test_waiter_timeout_keeps_pending_shared_receipt(self):
        started, release = threading.Event(), threading.Event()

        def provider(*args):
            started.set()
            self.assertTrue(release.wait(5))
            return self.reply

        with patch.object(kd, '_post', side_effect=provider) as post, \
                patch.object(kd, 'WAIT', 0), ThreadPoolExecutor(1) as pool:
            owner = pool.submit(kd.lookup, self.req)
            try:
                self.assertTrue(started.wait(5))
                with self.assertRaises(kd.KDError) as caught:
                    kd.lookup(self.req)
                error = caught.exception
                self.assertEqual((error.kind, error.receipts, error.costState), ('timeout', [], 'none'))
                receipt, = error.sharedReceipts
                self.assertEqual(self.receipts()[receipt]['outcome'], 'pending')
            finally:
                release.set()
            self.assertEqual(owner.result(5)['receipts'], [receipt])
        post.assert_called_once()
        self.assertEqual(kd._inflight, {})

    def test_shared_payment_after_wait_budget_is_spent(self):
        waits = []

        class PendingFuture(Future):
            def result(self, timeout=None):
                waits.append(timeout)
                raise TimeoutError()

        transport, payment = Future(), Future()
        transport.set_exception(kd.KDError(kd.UNAVAILABLE_MESSAGE, 'transport'))
        payment.set_exception(kd.KDError(kd.PAYMENT_MESSAGE, 'payment_required'))
        owners = {'transport': (transport, {'transport': '100'}),
                  'slow': (PendingFuture(), {'slow': '101'}),
                  'other': (PendingFuture(), {'other': '102'}),
                  'payment': (payment, {'payment': '103'})}
        with patch.dict(kd._inflight, owners), patch.object(kd, 'WAIT', 5), \
                patch.object(kd.time, 'monotonic', side_effect=[10, 10, 11, 15, 15]), \
                patch.object(kd, '_post') as post, self.assertRaises(kd.KDError) as caught:
            kd.lookup(batch('transport', 'slow', 'other', 'payment'))
        self.assertEqual(waits, [4, 0])
        self.assertEqual(caught.exception.kind, 'payment_required')
        self.assertEqual(caught.exception.sharedReceipts, ['100', '101', '102', '103'])
        post.assert_not_called()

    def test_wrapped_timeout_receipt_unknown_not_cached(self):
        with patch.object(kd.urllib.request, 'build_opener') as opener:
            opener.return_value.open.side_effect = socket.timeout()
            with self.assertRaises(kd.KDError) as caught:
                kd.lookup(self.req)
        error = caught.exception
        self.assertEqual((str(error), error.kind), ('DataForSEO 未返回可用结果，关键词已保存，可稍后重试', 'timeout'))
        self.assertEqual(error.costState, 'unknown')
        receipt, = self.receipts().values()
        self.assertEqual((receipt['outcome'], receipt['costState']), ('timeout_unknown', 'unknown'))
        self.assertNotIn('cost', receipt)
        self.assert_no_words()

    def test_402_and_40200_payment_required(self):
        for code, top_status in [(402, None), (40200, 20000), (40200, 40000)]:
            with self.subTest(code=code, top_status=top_status), self.assertRaises(kd.KDError) as caught:
                if code == 402:
                    http_error = urllib.error.HTTPError('https://example.invalid', 402, 'Payment Required', {},
                                                        io.BytesIO(b'{"cost": 0.02}'))
                    with patch.object(kd.urllib.request, 'build_opener') as opener:
                        opener.return_value.open.side_effect = http_error
                        kd.lookup(self.req)
                else:
                    reply = {'status_code': top_status, 'tasks': [{'status_code': code}], 'cost': .02}
                    with patch.object(kd, '_post', return_value=reply):
                        kd.lookup(self.req)
            error = caught.exception
            self.assertEqual((error.kind, str(error)), ('payment_required', 'DataForSEO 余额不足，已停止 KD 查询'))
            self.assertEqual((error.costState, error.cost), ('reported', .02))
            receipt, = error.receipts
            self.assertEqual(self.receipts()[receipt]['outcome'], 'payment_required')
        self.assert_no_words()

    def test_top_level_payment_empty_tasks(self):
        for reply in ({'status_code': 40200}, {'status_code': 40200, 'tasks': []}):
            with self.subTest(reply=reply), patch.object(kd, '_post', return_value=reply), \
                    self.assertRaises(kd.KDError) as caught:
                kd.lookup(self.req)
            error = caught.exception
            self.assertEqual((error.kind, error.costState), ('payment_required', 'unknown'))
            receipt, = error.receipts
            saved = self.receipts()[receipt]
            self.assertEqual(saved['outcome'], 'payment_required')
            self.assertNotIn('response', saved)
        self.assert_no_words()

    @staticmethod
    def http_error(reply, status=400):
        return urllib.error.HTTPError('https://example.invalid', status, 'HTTP error', {},
                                      io.BytesIO(json.dumps(reply).encode()))

    def test_http_error_preserves_failure_and_cost(self):
        for reply, kind in [({'status_code': 40200}, 'payment_required'),
                            ({'tasks': [{'status_code': 40200}]}, 'payment_required'),
                            (self.reply, 'http')]:
            with self.subTest(reply=reply), patch.object(kd.urllib.request, 'build_opener') as opener, \
                    self.assertRaises(kd.KDError) as caught:
                opener.return_value.open.side_effect = self.http_error(reply)
                kd.lookup(self.req)
            error = caught.exception
            receipt, = error.receipts
            cost = reply.get('cost')
            self.assertEqual((error.kind, error.costState, error.cost),
                             (kind, 'unknown' if cost is None else 'reported', cost or 0))
            saved = self.receipts()[receipt]
            if kind == 'payment_required':
                self.assertEqual(saved['outcome'], 'payment_required')
                self.assertNotIn('response', saved)
            else:
                self.assertEqual(saved['response'], reply)
        self.assert_no_words()

    def malformed_statuses(self):
        for value in ('fixture private diagnostic 40200', True, 40200.0, 20000.0):
            outer = dict(self.reply, status_code=value)
            yield outer
            yield dict(self.reply, tasks=[dict(self.reply['tasks'][0], status_code=value)])
        yield dict(self.reply, status_code=40000, tasks=[{'status_code': 'fixture private diagnostic'}])

    def assert_accounting_only(self, receipt, outcome, cost):
        saved = self.receipts()[receipt]
        keys = [row['kw'].lower() for row in self.req['items']]
        self.assertEqual(set(saved), {'bootId', 'startedAt', 'checkedAt', 'keys', 'location', 'language',
                                     'outcome', 'costState', 'cost', 'origins'})
        self.assertEqual((saved['keys'], saved['origins']), (keys, dict.fromkeys(keys, 'fetched')))
        self.assertEqual((saved['outcome'], saved['costState'], saved['cost']), (outcome, 'reported', cost))

    def test_malformed_status_uses_safe_invalid_reply(self):
        for reply in self.malformed_statuses():
            with patch.object(kd, '_post', return_value=reply), self.assertRaises(kd.KDError) as caught:
                kd.lookup(self.req)
            error = caught.exception
            self.assertEqual((error.kind, str(error)), ('invalid', 'DataForSEO KD 数据格式异常，未保存为成功结果'))
            self.assertEqual((error.costState, error.cost), ('reported', self.reply['cost']))
            receipt, = error.receipts
            self.assert_accounting_only(receipt, 'invalid_reply', self.reply['cost'])
            with patch.object(kd.urllib.request, 'build_opener') as opener, self.assertRaises(kd.KDError) as caught:
                opener.return_value.open.side_effect = self.http_error(reply)
                kd.lookup(self.req)
            error = caught.exception
            self.assertEqual((error.kind, str(error)), ('http', 'DataForSEO 查询失败（HTTP 400），可稍后重试'))
            self.assertEqual((error.costState, error.cost), ('reported', self.reply['cost']))
            receipt, = error.receipts
            self.assert_accounting_only(receipt, 'error', self.reply['cost'])
        self.assert_no_words()

    def test_handler_returns_typed_stop(self):
        import server
        try:
            httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        except OSError as error:
            if error.errno in (errno.EPERM, errno.EACCES):
                self.skipTest('Sandbox denied loopback bind')
            raise
        cases = []
        replies = [{'status_code': 40200}, {'status_code': 40000, 'tasks': [{'status_code': 40200}], 'cost': .02}]
        with httpd, patch.object(server, 'VAR', kd.CACHE), patch.object(server.watch, 'VAR', kd.CACHE), \
                patch.object(kd.urllib.request, 'build_opener') as opener, ThreadPoolExecutor(1) as pool:
            serving = pool.submit(httpd.serve_forever)
            conn = http.client.HTTPConnection('127.0.0.1', httpd.server_port, timeout=5)
            try:
                for reply in replies:
                    opener.return_value.open.side_effect = self.http_error(reply)
                    conn.request('POST', '/trends/kd', json.dumps(self.req), {'X-Page-Helper': '1'})
                    response = conn.getresponse()
                    body = json.load(response)
                    receipt, = body['receipts']
                    cost = reply.get('cost')
                    self.assertEqual((response.status, body), (200, {
                        'error': kd.PAYMENT_MESSAGE, 'kind': 'payment_required', 'stop': 'payment_required',
                        'receipts': [receipt], 'sharedReceipts': [],
                        'costState': 'unknown' if cost is None else 'reported', 'cost': cost or 0}))
                    saved = self.receipts()[receipt]
                    self.assertEqual(saved['outcome'], 'payment_required')
                    with self.subTest(reply=reply):
                        if 'tasks' in reply:
                            self.assertEqual(saved['response'], reply)
                        else:
                            self.assertNotIn('response', saved)
                    cases.append({'words': [row['kw'] for row in self.req['items']], 'response': body})
                self.assertEqual(len(self.receipts()), 2)
                malformed = [(status, reply, 'invalid' if status == 200 else 'http')
                             for reply in self.malformed_statuses() for status in (200, 400)]
                diagnostic = 'fixture private diagnostic'
                malformed.extend((
                    (402, dict(self.reply, status_code=diagnostic), 'payment_required'),
                    (400, dict(self.reply, status_code=40200, tasks=[{'status_code': diagnostic}]), 'payment_required'),
                    (200, dict(self.reply, status_code=diagnostic, tasks=[{'status_code': 40200}]), 'payment_required'),
                ))
                errors = {'invalid': ('DataForSEO KD 数据格式异常，未保存为成功结果', 'invalid_reply'),
                          'http': ('DataForSEO 查询失败（HTTP 400），可稍后重试', 'error'),
                          'payment_required': (kd.PAYMENT_MESSAGE, 'payment_required')}
                for status, reply, kind in malformed:
                    with self.subTest(status=status, kind=kind, reply=reply):
                        if status == 200:
                            opener.return_value.open.side_effect = None
                            opener.return_value.open.return_value = io.BytesIO(json.dumps(reply).encode())
                        else:
                            opener.return_value.open.side_effect = self.http_error(reply, status)
                        conn.request('POST', '/trends/kd', json.dumps(self.req), {'X-Page-Helper': '1'})
                        response = conn.getresponse()
                        body = json.load(response)
                        message, outcome = errors[kind]
                        self.assertEqual((response.status, body['kind'], body['error']), (200, kind, message))
                        self.assertEqual(body.get('stop'), 'payment_required' if kind == 'payment_required' else None)
                        self.assertNotIn(diagnostic, json.dumps(body))
                        self.assertEqual((body['costState'], body['cost']), ('reported', self.reply['cost']))
                        receipt, = body['receipts']
                        self.assert_accounting_only(receipt, outcome, self.reply['cost'])
                        cases.append({'words': [row['kw'] for row in self.req['items']], 'response': body})

                cost = self.reply['cost']
                outer = {'status_code': 40000, 'status_message': diagnostic, 'cost': cost}
                task = {'status_code': 40000, 'status_message': diagnostic}
                incomplete = (
                    (500, {'cost': cost, 'status_message': diagnostic, 'tasks': [task]}, 'http',
                     'DataForSEO 查询失败（HTTP 500），可稍后重试', 'error'),
                    (500, {**outer, 'tasks': [{'status_message': diagnostic}]}, 'http',
                     'DataForSEO 查询失败（HTTP 500），可稍后重试', 'error'),
                    (200, outer, 'status', 'DataForSEO 查询未成功（40000），关键词已保存', 'error'),
                    (402, {'cost': cost, 'tasks': [task]}, 'payment_required', kd.PAYMENT_MESSAGE, 'payment_required'),
                )
                with patch.object(kd, '_atomic', wraps=kd._atomic) as writer:
                    for status, reply, kind, message, outcome in incomplete:
                        with self.subTest(status=status, reply=reply):
                            opener.return_value.open.side_effect = None if status == 200 else self.http_error(reply, status)
                            opener.return_value.open.return_value = io.BytesIO(json.dumps(reply).encode())
                            conn.request('POST', '/trends/kd', json.dumps(self.req), {'X-Page-Helper': '1'})
                            response = conn.getresponse()
                            body = json.load(response)
                            receipt, = body['receipts']
                            expected = {'error': message, 'kind': kind, 'receipts': [receipt], 'sharedReceipts': [],
                                        'costState': 'reported', 'cost': cost}
                            if status == 402:
                                expected['stop'] = 'payment_required'
                            self.assertEqual((response.status, body), (200, expected))
                            path, payload = writer.call_args.args
                            self.assertEqual(path, kd.CACHE / 'receipts' / (receipt + '.json'))
                            self.assertEqual(payload, json.loads(path.read_bytes()))
                            self.assert_accounting_only(receipt, outcome, cost)
                            self.assertNotIn(diagnostic, path.read_text())
            finally:
                conn.close()
                httpd.shutdown()
                serving.result(5)
        self.assert_no_words()
        self.check_panel_kd_replies(cases)

    def test_handler_payment_stop_takes_precedence_in_both_shared_key_orders(self):
        import server
        try:
            httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        except OSError as error:
            if error.errno in (errno.EPERM, errno.EACCES):
                self.skipTest('Sandbox denied loopback bind')
            raise

        def request(*words):
            conn = http.client.HTTPConnection('127.0.0.1', httpd.server_port, timeout=8)
            try:
                conn.request('POST', '/trends/kd', json.dumps(batch(*words)), {'X-Page-Helper': '1'})
                response = conn.getresponse()
                return response.status, json.load(response)
            finally:
                conn.close()

        with httpd, patch.object(server, 'VAR', kd.CACHE), patch.object(server.watch, 'VAR', kd.CACHE), \
                ThreadPoolExecutor(1) as pool:
            serving = pool.submit(httpd.serve_forever)
            try:
                for index, order in enumerate([('transport', 'payment'), ('payment', 'transport')]):
                    with self.subTest(order=order):
                        owned = f'owned-{index}'
                        started, waiting, release = ({key: threading.Event() for key in order} for _ in range(3))

                        def provider(body, auth):
                            key, = body[0]['keywords']
                            if key in started:
                                started[key].set()
                                self.assertTrue(release[key].wait(5))
                                if key == 'transport':
                                    raise kd.KDError(kd.UNAVAILABLE_MESSAGE, 'transport')
                                return {'status_code': 40200, 'tasks': []}
                            self.assertEqual(key, owned)
                            return self.reply_for((owned, 22))

                        futures = [observed_future(waiting[key])() for key in ('transport', 'payment')] + [Future()]
                        with patch.object(kd, 'Future', side_effect=futures), \
                                patch.object(kd, '_post', side_effect=provider) as post, ThreadPoolExecutor(3) as clients:
                            try:
                                transport = clients.submit(request, 'transport')
                                self.assertTrue(started['transport'].wait(5))
                                payment = clients.submit(request, 'payment')
                                self.assertTrue(started['payment'].wait(5))
                                waiter = clients.submit(request, *order, owned)
                                self.assertTrue(waiting[order[0]].wait(5))
                                self.assertTrue(kd.target(owned).exists())
                                release['transport'].set()
                                transport_status, transport_body = transport.result(5)
                                self.assertTrue(waiting['payment'].wait(5))
                            finally:
                                for event in release.values():
                                    event.set()
                            payment_status, payment_body = payment.result(5)
                            status, body = waiter.result(5)

                        self.assertEqual((transport_status, transport_body['kind']), (200, 'transport'))
                        self.assertEqual((payment_status, payment_body['stop']), (200, 'payment_required'))
                        shared = {'transport': transport_body['receipts'][0], 'payment': payment_body['receipts'][0]}
                        receipt, = body['receipts']
                        self.assertEqual((status, body), (200, {
                            'error': kd.PAYMENT_MESSAGE, 'kind': 'payment_required', 'stop': 'payment_required',
                            'receipts': [receipt], 'sharedReceipts': [shared[key] for key in order],
                            'costState': 'reported', 'cost': .0102}))
                        saved = self.receipts()[receipt]
                        self.assertEqual((saved['keys'], saved['outcome'], saved['cost']), ([owned], 'ok', .0102))
                        self.assertEqual([call.args[0][0]['keywords'] for call in post.call_args_list],
                                         [['transport'], ['payment'], [owned]])
                        self.assertEqual(kd._inflight, {})
            finally:
                httpd.shutdown()
                serving.result(5)

    def test_handler_owned_transport_and_shared_payment_stop_panel_needs(self):
        import server
        try:
            httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        except OSError as error:
            if error.errno in (errno.EPERM, errno.EACCES):
                self.skipTest('Sandbox denied loopback bind')
            raise

        def request(*words):
            conn = http.client.HTTPConnection('127.0.0.1', httpd.server_port, timeout=8)
            try:
                conn.request('POST', '/trends/kd', json.dumps(batch(*words)), {'X-Page-Helper': '1'})
                response = conn.getresponse()
                return response.status, json.load(response)
            finally:
                conn.close()

        panel_cases = []
        with httpd, patch.object(server, 'VAR', kd.CACHE), patch.object(server.watch, 'VAR', kd.CACHE), \
                ThreadPoolExecutor(1) as pool:
            serving = pool.submit(httpd.serve_forever)
            try:
                for shared_first in (True, False):
                    for shared_key_first in (True, False):
                        with self.subTest(shared_first=shared_first, shared_key_first=shared_key_first):
                            panel_cases.append(self.check_owned_transport_and_shared_payment(
                                request, shared_first, shared_key_first))
            finally:
                httpd.shutdown()
                serving.result(5)
        self.assertEqual(len(panel_cases), 4)
        self.check_panel_kd_replies(panel_cases)

    def check_owned_transport_and_shared_payment(self, request, shared_first, shared_key_first):
        shared, owned = 'shared', 'owned'
        order = (shared, owned) if shared_key_first else (owned, shared)
        shared_started, owned_started, waiting, release_shared, release_owned = (
            threading.Event() for _ in range(5))

        def provider(body, auth):
            key, = body[0]['keywords']
            if key == shared:
                shared_started.set()
                self.assertTrue(release_shared.wait(5))
                return {'status_code': 40200, 'tasks': []}
            self.assertEqual(key, owned)
            owned_started.set()
            self.assertTrue(release_owned.wait(5))
            raise kd.KDError(kd.UNAVAILABLE_MESSAGE, 'transport')

        futures = [observed_future(waiting)(), Future()]
        with patch.object(kd, 'Future', side_effect=futures), patch.object(kd, '_post', side_effect=provider) as post, \
                patch.object(kd, 'WAIT', 0 if shared_first else 5), ThreadPoolExecutor(2) as clients:
            try:
                owner = clients.submit(request, shared)
                self.assertTrue(shared_started.wait(5))
                mixed = clients.submit(request, *order)
                self.assertTrue(owned_started.wait(5))
                if shared_first:
                    release_shared.set()
                    owner.result(5)
                    release_owned.set()
                else:
                    release_owned.set()
                    self.assertTrue(waiting.wait(5))
                    self.assertFalse(mixed.done())
                    release_shared.set()
                owner_status, owner_body = owner.result(5)
                status, body = mixed.result(5)
            finally:
                release_shared.set()
                release_owned.set()

        self.assertEqual((owner_status, owner_body['stop']), (200, 'payment_required'))
        shared_receipt, = owner_body['receipts']
        receipt, = body['receipts']
        self.assertEqual((status, body), (200, {
            'error': kd.PAYMENT_MESSAGE, 'kind': 'payment_required', 'stop': 'payment_required',
            'receipts': [receipt], 'sharedReceipts': [shared_receipt],
            'costState': 'unknown', 'cost': 0}))
        receipts = self.receipts()
        self.assertNotEqual(receipt, shared_receipt)
        self.assertEqual(receipts[shared_receipt]['outcome'], 'payment_required')
        saved = receipts[receipt]
        self.assertEqual((saved['keys'], saved['outcome'], saved['costState']), ([owned], 'error', 'unknown'))
        self.assertEqual([call.args[0][0]['keywords'] for call in post.call_args_list], [[shared], [owned]])
        self.assert_no_words()
        self.assertEqual(kd._inflight, {})
        return {'words': order, 'response': body}

    def check_panel_kd_replies(self, cases):
        panel = Path(__file__).resolve().parents[1] / 'extension' / 'trends-panel.js'
        result = subprocess.run(['node', '-e', """
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const panel = fs.readFileSync(process.argv[1], 'utf8');
async function check({words, response}) {
  const key = 'pk-trends-job-v1-fixture';
  const memory = {[key]: {id: 'fixture', rev: 1, context: {seed: 'fixture'}, status: 'done',
    rows: words.map(kw => ({kw, sources: []}))}};
  const handlers = {}, requests = [];
  const sandbox = {
    window: {}, document: {activeElement: null}, S: {view: 'words'},
    $: () => ({}), setInterval: () => {}, clearTimeout,
    MutationObserver: class { observe() {} },
    view: {addEventListener: (name, fn) => { handlers[name] = fn; }},
    navigator: {locks: {request: async (name, options, fn) => fn({})}},
    chrome: {storage: {local: {
      get: async name => ({[name]: memory[name]}),
      set: async changed => Object.assign(memory, changed),
    }}},
    api: async (path, body) => {
      requests.push(path);
      if (path === '/trends/kd') {
        assert.deepEqual(JSON.parse(JSON.stringify(body.items)), words.map(kw => ({kw})));
        return response;
      }
      return {configured: true, kdConfigured: true, basis: 'keyword_need'};
    },
  };
  vm.runInNewContext(panel, sandbox);
  await handlers.change({target: {dataset: {tr: 'history'}, value: 'fixture'}});
  const tr = response.stop ? 'update' : 'kd-all';
  if (tr === 'update') await sandbox.window.TrendsPanel.invalidateConfig();
  const result = await handlers.click({target: {closest: () => ({dataset: {tr}})}});
  assert.deepEqual(requests, tr === 'update'
    ? ['/trends/config', '/trends/config', '/trends/kd']
    : ['/trends/kd']);
  assert.equal(result.stop, response.kind === 'payment_required' ? 'payment_required' : undefined);
  if (['invalid', 'http'].includes(response.kind)) {
    assert.equal(memory[key].kdError, response.error);
  }
  assert.deepEqual(Array.from(memory[key].kdReceipts), response.receipts);
  assert.equal(memory[key].kdCostUnknown, response.costState === 'unknown' ? true : undefined);
  if (response.costState === 'reported') assert.equal(memory[key].kdCost, response.cost);
}
(async () => {
  for (const item of JSON.parse(fs.readFileSync(0, 'utf8'))) await check(item);
})().catch(error => { console.error(error); process.exitCode = 1; });
""", str(panel)], input=json.dumps(cases), capture_output=True, text=True, timeout=8)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_missing_cost_is_unknown_not_zero(self):
        reply = dict(self.reply)
        del reply['cost']
        with patch.object(kd, '_post', return_value=reply) as post:
            result = kd.lookup(self.req)
            retry = kd.lookup(self.req)
        post.assert_called_once()
        self.assertEqual(result['costState'], 'unknown')
        self.assertEqual(result['results'], retry['results'])
        receipt, = self.receipts().values()
        self.assertEqual((receipt['outcome'], receipt['costState']), ('ok', 'unknown'))
        self.assertNotIn('cost', receipt)

    def test_invalid_cost_keeps_success_and_unknown_receipt(self):
        def reject_constant(token):
            self.fail(f'Nonfinite JSON constant in receipt: {token}')

        for index, cost in enumerate([None, '0.01', float('nan'), float('inf'), float('-inf'), True, -0.01]):
            key = f'zero-{index}'
            req = batch(key)
            reply = dict(self.reply_for((key, 0)), cost=cost)
            reply['tasks'][0]['metadata'] = [json.loads('1e999'), {'ratio': float('nan')}]
            before = json.dumps(reply)
            with self.subTest(cost=cost), patch.object(kd, '_post', return_value=reply) as post:
                result = kd.lookup(req)
                retry = kd.lookup(req)
                post.assert_called_once()
                self.assertEqual(result['costState'], 'unknown')
                self.assertEqual((result['results'][0]['state'], result['results'][0]['value']), ('value', 0))
                self.assertEqual((retry['results'], retry['receipts'], retry['costState']), (result['results'], [], 'none'))
                receipt_id, = result['receipts']
                path = kd.CACHE / 'receipts' / f'{receipt_id}.json'
                receipt = json.loads(path.read_text(), parse_constant=reject_constant)
                self.assertEqual((receipt['outcome'], receipt['costState']), ('ok', 'unknown'))
                self.assertNotIn('cost', receipt)
                self.assertEqual(receipt['response']['cost'], None if index in (2, 3, 4) else cost)
                self.assertEqual(receipt['response']['tasks'][0]['metadata'], [None, {'ratio': None}])
                self.assertEqual(json.dumps(reply), before)

    def test_missing_credentials_creates_no_receipt(self):
        with patch.object(kd, 'credentials', return_value=None), patch.object(kd, '_post') as post, \
                self.assertRaises(kd.KDError) as caught:
            kd.lookup(self.req)
        post.assert_not_called()
        self.assertEqual((caught.exception.kind, caught.exception.costState), ('config', 'none'))
        self.assertEqual(self.receipts(), {})
        self.assert_no_words()

    def test_receipt_finalize_failure_keeps_stop_and_pending(self):
        atomic = kd._atomic

        def fail_finalize(path, data):
            if data['outcome'] != 'pending':
                raise OSError('fixture write failure')
            atomic(path, data)

        with patch.object(kd, '_atomic', side_effect=fail_finalize), \
                patch.object(kd, '_post', return_value={'status_code': 40200}) as post, \
                self.assertRaises(kd.KDError) as caught:
            kd.lookup(self.req)
        post.assert_called_once()
        error = caught.exception
        self.assertEqual((error.kind, error.costState), ('payment_required', 'unknown'))
        self.assertIsInstance(error.__cause__.__cause__, OSError)
        receipt, = error.receipts
        self.assertEqual(self.receipts()[receipt]['outcome'], 'pending')
        self.assert_no_words()
        self.assertEqual(kd._inflight, {})

    def test_pending_receipt_from_previous_boot_reported_unknown(self):
        path = kd.CACHE/'old.json'
        before = '{"bootId":"a-previous-boot","outcome":"pending"}'
        path.write_text(before)
        self.assertEqual(kd.receipt_state(path, kd.BOOT_ID), 'interrupted_unknown')
        self.assertEqual(kd.receipt_state(path, 'a-previous-boot'), 'pending')
        self.assertEqual(path.read_text(), before)

if __name__ == '__main__': unittest.main()

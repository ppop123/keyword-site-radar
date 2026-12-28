"""接口配置与现有调用路径的本机回归，只用临时文件和假的上游。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from email.message import Message
import base64
from datetime import datetime
import errno
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
from threading import Barrier, Event, Thread
import unittest
from unittest.mock import patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ai
import apiconfig
import kd
import server
import trends


class ConfigFixture(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.path = self.root / 'var' / 'api-config.json'
        stack.enter_context(patch.object(apiconfig, 'PATH', self.path))
        stack.enter_context(patch.dict(os.environ, {'HOME': str(self.root)}, clear=True))
        stack.enter_context(patch.object(trends, 'CACHE', self.root / 'needs'))
        stack.enter_context(patch.object(kd, 'CACHE', self.root / 'kd'))
        stack.enter_context(patch.object(ai.urllib.request, 'urlopen', side_effect=AssertionError('unexpected network')))
        for handler in (ai.urllib.request.HTTPHandler, ai.urllib.request.HTTPSHandler):
            stack.enter_context(patch.object(handler, 'do_open', side_effect=AssertionError('unexpected network')))

    def save(self, provider, rev, *, enabled=True, **fields):
        return apiconfig.save(dict(provider=provider, rev=rev, enabled=enabled, **fields))['state']


class ConfigTests(ConfigFixture):
    def test_volume_is_disabled_by_default_and_independent_of_paid_kd_and_competitors(self):
        def verify(kd_enabled, competitor, volume):
            public = apiconfig.state()['dataforseo']
            self.assertNotIn('fixture-password', json.dumps(public))
            for flag, state, kwargs, enabled in (
                ('enabled', 'state', {}, kd_enabled),
                ('competitorEnabled', 'competitorState', {'competitors':True}, competitor),
                ('volumeEnabled', 'volumeState', {'volumes':True}, volume),
            ):
                private = apiconfig.dataforseo(**kwargs)
                self.assertIs(public[flag], enabled)
                self.assertEqual(public[state], 'ready' if enabled else 'disabled')
                self.assertEqual(private['state'], public[state])
                self.assertEqual(private['password'], 'fixture-password' if enabled else None)

        verify(False, False, False)
        self.save('dataforseo', 0, competitorEnabled=True, login='fixture-login', password='fixture-password')
        self.assertNotIn('volumeEnabled', json.loads(self.path.read_text())['providers']['dataforseo'])
        verify(True, True, False)
        saved = self.save('dataforseo', 1, enabled=False, competitorEnabled=False, volumeEnabled=True)
        self.assertEqual(saved, apiconfig.state())
        verify(False, False, True)
        self.assertIsNone(kd.credentials())
        self.save('dataforseo', 2, password='')
        verify(True, False, True)
        self.save('dataforseo', 3, competitorEnabled=True, volumeEnabled=False)
        verify(True, True, False)

    def test_volume_only_test_connection_uses_account_probe_without_saving(self):
        draft = dict(provider='dataforseo', rev=0, enabled=False, volumeEnabled=True)
        with patch.object(apiconfig, '_probe', return_value=({}, {'result':'auth_failed'})) as probe:
            self.assertEqual(apiconfig.check(draft)['result'], 'missing')
            probe.assert_not_called()
            draft.update(login='fixture-login', password='fixture-password')
            self.assertEqual(apiconfig.check(draft)['result'], 'auth_failed')
            probe.assert_called_once()
            self.assertEqual(probe.call_args.args[:2], ('dataforseo', apiconfig.DATAFORSEO_CHECK_URL))
            self.assertFalse(self.path.exists())

    def test_volume_invalid_flags_fail_closed(self):
        for bad in ('true', 1, None):
            with self.assertRaises(apiconfig.ConfigError):
                self.save('dataforseo', 0, enabled=False, volumeEnabled=bad)
        with self.assertRaises(apiconfig.ConfigError):
            self.save('typesafe', 0, volumeEnabled=True)
        self.assertFalse(self.path.exists())
        saved = self.save('dataforseo', 0, enabled=False, volumeEnabled=True)
        self.assertEqual(saved['dataforseo']['volumeState'], 'missing')
        data = json.loads(self.path.read_text())
        data['providers']['dataforseo']['volumeEnabled'] = 1
        self.path.write_text(json.dumps(data))
        self.assertEqual(apiconfig.state()['dataforseo']['volumeState'], 'config_error')
        self.assertIsNone(apiconfig.dataforseo(volumes=True)['password'])

    def test_ahrefs_key_is_local_optional_and_not_exposed(self):
        os.environ['AHREFS_API_KEY'] = 'ambient-key'
        self.assertIsNone(apiconfig.ahrefs()['key'])
        state = self.save('ahrefs', 0, key='fixture-ahrefs')
        self.assertEqual(state['ahrefs']['state'], 'ready')
        self.assertNotIn('fixture-ahrefs', json.dumps(state))
        self.assertEqual(apiconfig.ahrefs()['key'], 'fixture-ahrefs')
        self.assertEqual(apiconfig.check({'provider':'ahrefs','rev':1,'enabled':True})['result'],'local_only')
        self.save('ahrefs', 1, enabled=False)
        self.assertIsNone(apiconfig.ahrefs()['key'])

    def test_trends_config_handler_reports_independent_flags_without_dispatch(self):
        handler = server.Handler.__new__(server.Handler)
        handler.path = '/trends/config'
        handler.headers = {'Origin': 'chrome-extension://fixture', 'X-Page-Helper': '1'}
        handler.rfile = io.BytesIO()

        with patch.object(handler, '_send') as send, patch.object(kd, 'lookup') as difficulty, \
                patch.object(trends, 'needs') as needs, patch.object(ai, '_post') as model, \
                patch.object(apiconfig, '_probe') as probe:
            def check_flags(ai_enabled, kd_enabled):
                send.reset_mock()
                handler.do_POST()
                send.assert_called_once_with(200, {**trends.config(), 'kdConfigured': kd_enabled})
                self.assertIs(send.call_args.args[1]['configured'], ai_enabled)
                self.assertIs(send.call_args.args[1]['kdConfigured'], kd_enabled)

            check_flags(False, False)
            self.assertFalse(self.path.exists())
            self.save('dataforseo', 0, login='fixture-login', password='fixture-password')
            check_flags(False, True)
            self.save('gateway', 1, base='https://fixture.invalid/v1', key='fixture-gateway-key', needsModel='fixture-model')
            check_flags(True, True)
            self.save('dataforseo', 2, enabled=False)
            check_flags(True, False)
            self.save('gateway', 3, enabled=False)
            before = self.path.read_bytes()
            check_flags(False, False)
            self.assertEqual(self.path.read_bytes(), before)
            difficulty.assert_not_called()
            needs.assert_not_called()
            model.assert_not_called()
            probe.assert_not_called()

    def test_clean_install_ignores_ambient_accounts_and_models(self):
        os.environ.update(CCPA_BASE='https://external.invalid/v1', CCPA_KEY='external-gateway',
                          CCPA_MODEL='external-suggestion', CCPA_FALLBACK_MODEL='external-model',
                          TYPESAFE_API_KEY='external-typesafe', DATAFORSEO_LOGIN='external-login',
                          DATAFORSEO_PASSWORD='external-password')
        with patch.object(Path, 'expanduser', side_effect=AssertionError('unexpected credential lookup')), \
                patch.object(ai, '_post') as post, patch.object(kd, '_post') as difficulty, \
                patch.object(apiconfig, '_probe') as probe:
            for ambient in (True, False):
                if not ambient:
                    os.environ.clear()
                    os.environ['HOME'] = str(self.root)
                state = apiconfig.state()
                self.assertNotIn('external-', json.dumps(state))
                for name in ('gateway', 'typesafe', 'dataforseo'):
                    self.assertEqual((state[name]['state'], state[name]['enabled']), ('disabled', False))
                    req = {'provider': name, 'rev': 0, 'enabled': True}
                    response = apiconfig.check(req)
                    self.assertEqual(response.get('localCheck', response['result']), 'missing')
                self.assertEqual((state['gateway']['needsModel'], state['gateway']['suggestModel']), ('', ''))
                self.assertEqual(ai.ccpa_conf(), (None, None))
                self.assertIsNone(ai.jev_key())
                self.assertIsNone(kd.credentials())
                self.assertFalse(trends.config()['configured'])
                self.assertEqual(ai.word_directions([{'kw': 'example', 'desc': ''}]), {'disabled': True})
                self.assertEqual(ai.judge_many([{'kw': 'fixture keyword'}]), [None])
                with self.assertRaises(ai.AIError):
                    ai.suggest_domains('fixture')
                with self.assertRaises(ai.AIError):
                    trends.needs(self.needs_request('fixture'))
                with self.assertRaises(kd.KDError):
                    kd.lookup({'items': [{'kw': 'fixture'}]})
            post.assert_not_called()
            difficulty.assert_not_called()
            probe.assert_not_called()
        self.assertFalse(self.path.exists())

    def test_choose_gateway_features_independently_without_implicit_models(self):
        os.environ.update(CCPA_MODEL='external-model', CCPA_FALLBACK_MODEL='external-fallback')
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True,
                 'base': 'https://fixture.invalid/v1', 'key': 'fixture-secret'}
        with patch.object(ai, '_post') as post, patch.object(apiconfig, '_probe', return_value=({'data': []}, None)) as probe:
            self.assertEqual(apiconfig.check(draft)['result'], 'ok')
            probe.assert_called_once_with('gateway', draft['base'] + '/models', 'Bearer ' + draft['key'])
            self.assertFalse(self.path.exists())
            state = apiconfig.save(draft)['state']
            self.assertEqual(state['gateway']['state'], 'missing')
            self.assertEqual(ai.ccpa_conf(), (None, None))
            self.assertFalse(trends.config()['configured'])
            self.assertEqual(self.save('gateway', 1, suggestModel='suggest-only')['gateway']['state'], 'ready')
            self.assertFalse(trends.config()['configured'])
            with self.assertRaises(ai.AIError):
                trends.needs(self.needs_request('no needs model'))
            self.assertEqual(ai.word_directions([{'kw': 'test', 'desc': ''}]), {'disabled': True})
            self.save('gateway', 2, suggestModel='', needsModel='needs-only')
            self.assertTrue(trends.config()['configured'])
            with self.assertRaises(ai.AIError):
                ai.suggest_domains('no suggestion model')
            post.assert_not_called()

    def test_saved_models_remain_visible_before_credentials_are_added(self):
        row = self.save('gateway', 0, enabled=False, needsModel='gpt-selected', suggestModel='selected')['gateway']
        self.assertEqual(row['state'], 'disabled')
        # 用户打开设置后，能在输入密钥前看到即将启用的两项能力。
        self.assertEqual(row, apiconfig.state()['gateway'])
        self.assertEqual((row['needsModel'], row['suggestModel']), ('gpt-selected', 'selected'))
        self.assertFalse(trends.config()['configured'])
        self.assertIsNone(ai.ccpa_settings()['key'])
        self.assertEqual(ai.word_directions([{'kw': 'example', 'desc': ''}]), {'disabled': True})
        self.save('gateway', 1, enabled=True, base='https://gateway.invalid/v1', key='fixture-key', needsModel='')
        self.assertFalse(trends.config()['configured'])
        self.assertEqual(ai.ccpa_settings()['suggest'], 'selected')

    def test_explicit_enable_required_even_for_complete_credentials(self):
        disabled = self.save('gateway', 0, enabled=False, base='https://fixture.invalid/v1',
                             key='fixture-gateway', needsModel='model')
        self.assertEqual(disabled['gateway']['state'], 'disabled')
        self.save('typesafe', 1, enabled=False, key='fixture-jev')
        self.save('dataforseo', 2, enabled=False, login='fixture', password='fixture-password')
        with patch.object(apiconfig, '_probe') as probe:
            for provider in apiconfig.FIELDS:
                draft = {'provider': provider, 'enabled': False, 'rev': 3}
                self.assertEqual(apiconfig.check(draft)['result'], 'disabled')
            probe.assert_not_called()
        self.assertIsNone(ai.jev_key())
        self.assertIsNone(kd.credentials())
        self.assertIsNone(ai.ccpa_settings()['key'])
        self.assertEqual(self.save('typesafe', 3)['typesafe']['state'], 'ready')
        self.assertEqual(ai.jev_key(), 'fixture-jev')
        self.assertFalse(trends.config()['configured'])
        self.assertIsNone(kd.credentials())
        self.assertEqual(self.save('gateway', 4)['gateway']['state'], 'ready')
        self.assertTrue(trends.config()['configured'])
        self.assertIsNone(kd.credentials())

    def test_partial_save_preserves_slots_and_blank_secret(self):
        os.environ.update(CCPA_BASE='https://legacy.invalid/v1', CCPA_KEY='legacy-gw-secret', CCPA_MODEL='legacy-model',
                          DATAFORSEO_PASSWORD='legacy-dfs-secret')
        self.assertIsNone(kd.credentials())
        meta = self.save('gateway', 0, key='saved-gw-secret', base='https://fixture.invalid/v1')
        self.assertEqual((meta['gateway']['baseFrom'], meta['gateway']['keyFrom']), ('saved', 'saved'))
        self.assertEqual(meta['gateway']['suggestModel'], '')
        self.save('gateway', 1, key='', needsModel='needs-x', suggestModel='suggest-x')
        self.save('gateway', 2, suggestModel='')
        conf = ai.ccpa_settings()
        self.assertEqual((conf['key'], conf['needs'], conf['suggest']), ('saved-gw-secret', 'needs-x', ''))
        meta = self.save('dataforseo', 3, login='saved-login')
        self.assertIsNone(kd.credentials())
        self.assertEqual((meta['dataforseo']['loginFrom'], meta['dataforseo']['passwordFrom']), ('saved', 'none'))
        self.save('dataforseo', 4, password='saved-dfs-secret')
        self.save('dataforseo', 5, password='')
        self.assertEqual(kd.credentials(), ('saved-login', 'saved-dfs-secret'))
        self.save('typesafe', 6, key='saved-jev-secret')
        meta = self.save('typesafe', 7, key='')
        self.assertEqual(ai.jev_key(), 'saved-jev-secret')
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertEqual(meta, apiconfig.state())
        raw = json.loads(self.path.read_bytes())
        self.assertEqual(set(raw['providers']['gateway']), {'enabled', 'base', 'key', 'keyAuthority', 'needsModel', 'savedAt'})
        for secret in ('saved-gw-secret', 'saved-dfs-secret', 'saved-jev-secret', 'legacy-dfs-secret'):
            self.assertNotIn(secret, json.dumps(meta))
        self.assertEqual(os.environ['CCPA_KEY'], 'legacy-gw-secret')

    def test_partially_filled_provider_is_not_completed_from_environment(self):
        os.environ.update(CCPA_BASE='https://external.invalid/v1', CCPA_KEY='external-key',
                          DATAFORSEO_LOGIN='external-login', DATAFORSEO_PASSWORD='external-password',
                          TYPESAFE_API_KEY='external-jev')
        self.assertEqual(self.save('dataforseo', 0, password='saved-password')['dataforseo']['state'], 'missing')
        self.assertEqual(self.save('typesafe', 1)['typesafe']['state'], 'missing')
        self.assertEqual(self.save('gateway', 2, needsModel='example-model')['gateway']['state'], 'missing')
        self.assertIsNone(kd.credentials())
        self.assertIsNone(ai.jev_key())
        self.assertEqual(ai.ccpa_conf(), (None, None))
        before = self.path.read_bytes()
        for fields, reason in (({'key': 'saved-key'}, 'invalid'), ({'base': 'https://fixture.invalid/v1'}, 'key_required')):
            with self.subTest(fields=fields), self.assertRaisesRegex(apiconfig.ConfigError, '^' + reason + '$'):
                self.save('gateway', 3, **fields)
            self.assertEqual(self.path.read_bytes(), before)
        self.assertNotIn('external-', json.dumps(apiconfig.state()) + before.decode())

    def test_failed_write_preserves_file_and_removes_own_temp(self):
        self.save('gateway', 0, base='https://first.invalid/v1', key='initial-key', needsModel='fixture-model')
        before = self.path.read_bytes()
        for name in ('fsync', 'replace'):
            with self.subTest(name=name), patch.object(apiconfig.os, name, side_effect=OSError('fake-secret')):
                with self.assertRaises(apiconfig.ConfigError) as error:
                    self.save('gateway', 1, key='changed-key')
                self.assertEqual(str(error.exception), 'save_failed')
                self.assertEqual(self.path.read_bytes(), before)
                self.assertEqual(list(self.path.parent.iterdir()), [self.path])
                self.assertEqual(ai.ccpa_conf(), ('https://first.invalid/v1', 'initial-key'))

    def test_two_writers_commit_same_snapshot_and_merge_on_retry(self):
        ready = Barrier(2, timeout=5)

        def writer(provider, fields):
            ready.wait()
            try:
                return provider, self.save(provider, 0, **fields)
            except apiconfig.ConfigError as error:
                return provider, error.code

        drafts = {'typesafe': {'key': 'jev-concurrent-key'},
                  'dataforseo': {'login': 'dfs-login', 'password': 'dfs-concurrent-pw'}}
        with ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(writer, provider, fields) for provider, fields in drafts.items()]
            replies = [future.result(5) for future in futures]
        (winner, committed), = [(provider, result) for provider, result in replies if isinstance(result, dict)]
        loser, = [provider for provider, result in replies if result == 'stale']
        self.assertEqual(committed, apiconfig.state())
        self.assertEqual((committed['rev'], committed[winner]['state'], committed[loser]['override']), (1, 'ready', False))
        retried = self.save(loser, 1, **drafts[loser])
        self.assertEqual((retried['rev'], retried[winner], retried[loser]['state']), (2, committed[winner], 'ready'))

    def test_save_projects_before_commit_and_reads_config_once(self):
        os.environ.update(CCPA_BASE='https://legacy.invalid/v1', CCPA_KEY='legacy-key', CCPA_MODEL='before-commit')
        replace = os.replace

        def commit(src, dest):
            replace(src, dest)
            os.environ['CCPA_MODEL'] = 'after-commit'

        with patch.object(apiconfig, '_load', wraps=apiconfig._load) as load, \
                patch.object(apiconfig.os, 'replace', side_effect=commit):
            meta = self.save('gateway', 0, key='saved-key', base='https://fixture.invalid/v1', suggestModel='chosen')
        load.assert_called_once_with()
        self.assertEqual(meta['gateway']['suggestModel'], 'chosen')
        self.assertEqual(apiconfig.state()['gateway']['suggestModel'], 'chosen')

    def test_invalid_files_fail_closed_without_legacy_reads(self):
        self.path.parent.mkdir()
        corrupt = (b'{invalid', b'{"v":1,"rev":0,"rev":1,"providers":{}}',
                   b'{"v":2,"rev":0,"providers":{}}', b'{"v":1,"rev":false,"providers":{}}',
                   b'{"v":1,"rev":0,"providers":{"unknown":{}}}',
                   b'{"v":1,"rev":0,"providers":{"gateway":{"enabled":true,"key":"untethered","savedAt":"2026-11-28T00:00:00Z"}}}',
                   b' ' * (apiconfig.MAX_FILE + 1))
        for raw in corrupt:
            with self.subTest(raw=raw[:140]):
                self.path.write_bytes(raw)
                self.assert_file_error()
                self.assertEqual(self.path.read_bytes(), raw)
        with patch.object(apiconfig.os, 'open', side_effect=PermissionError('fixture denied config read')):
            self.assert_file_error()

    def assert_file_error(self):
        state = apiconfig.state()
        self.assertEqual(state['fileError'], 'file_invalid')
        for provider in ('gateway', 'dataforseo', 'typesafe'):
            self.assertEqual((state[provider]['state'], state[provider]['enabled']), ('config_error', False))
        self.assertEqual(ai.ccpa_conf(), (None, None))
        self.assertIsNone(kd.credentials())
        self.assertIsNone(ai.jev_key())
        reason = '设置文件无法读取，可选接口已停用'
        self.assertEqual(trends.config()['disabled'], reason + '，关键词已保存')
        with self.assertRaisesRegex(ai.AIError, '^' + reason + '$'):
            ai.suggest_domains('fixture')
        with self.assertRaisesRegex(ai.AIError, '^' + reason + '，关键词已保存$'):
            trends.needs(self.needs_request('fixture'))
        with self.assertRaisesRegex(kd.KDError, '^' + reason + '，关键词已保存$') as error:
            kd.lookup({'items': [{'kw': 'fixture'}]})
        self.assertEqual((error.exception.kind, error.exception.receipts), ('config', []))
        with self.assertRaisesRegex(apiconfig.ConfigError, '^file_invalid$'):
            self.save('gateway', 0, key='replacement-key')

    def test_symlinked_configuration_cannot_import_another_account(self):
        self.path.parent.mkdir()
        target = self.root / 'other-config.json'
        target.write_text(json.dumps({'v': 1, 'rev': 1, 'providers': {'typesafe': {
            'enabled': True, 'key': 'external-key', 'savedAt': '2026-01-01T00:00:00Z'}}}))
        self.path.symlink_to(target)
        self.assert_file_error()
        self.assertEqual(self.path.readlink(), target)

    def test_dangling_managed_symlink_blocks_fallback_and_replacement(self):
        os.environ.update(CCPA_BASE='https://fixture.invalid/v1', CCPA_KEY='legacy-fixture-key')
        self.path.parent.mkdir()
        target = self.root / 'missing.json'
        self.path.symlink_to(target)
        self.assert_file_error()
        self.assertEqual(self.path.readlink(), target)
        self.assertFalse(target.exists())

    def test_invalid_drafts_do_not_create_file(self):
        common = {'provider': 'gateway', 'rev': 0, 'enabled': True}
        for fields, field in (({'provider': []}, 'provider'), ({'other': 'fake-secret'}, None),
                              ({'rev': True}, 'rev'), ({'enabled': 1}, 'enabled'), ({'key': 'a b'}, 'key'),
                              ({'base': 'http://remote.invalid/v1'}, 'base'), ({'base': 'https://x.invalid:99999'}, 'base'),
                              ({'base': 'https://x.invalid/v1?'}, 'base'), ({'needsModel': 'bad id'}, 'needsModel'),
                              ({'provider': 'dataforseo', 'password': 'x\x85y'}, 'password')):
            with self.subTest(fields=fields), self.assertRaises(apiconfig.ConfigError) as error:
                apiconfig.save({**common, **fields})
            self.assertEqual((error.exception.code, error.exception.field), ('invalid', field))
        self.assertFalse(self.path.exists())

    def test_gateway_authority_compares_merged_draft_and_binds_fresh_key(self):
        os.environ.update(CCPA_BASE='https://legacy.invalid/v1', CCPA_KEY='legacy-gw-secret')
        self.save('gateway', 0, base='https://GATEWAY.invalid:443/v1', key='saved-gw-secret', suggestModel='chosen')
        self.save('gateway', 1, base='https://gateway.invalid/v2/')
        self.assertEqual(ai.ccpa_conf(), ('https://gateway.invalid/v2', 'saved-gw-secret'))
        self.assertEqual(apiconfig.authority('http://[0:0:0:0:0:0:0:1]:80/v1'), 'http://[::1]')
        self.assertEqual(apiconfig.authority('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
        before = self.path.read_bytes()
        for base in ('https://other.invalid/v1', 'https://gateway.invalid:444/v1', '', 'http://127.0.0.1'):
            with self.subTest(base=base), self.assertRaisesRegex(apiconfig.ConfigError, '^key_required$'):
                self.save('gateway', 2, base=base)
            self.assertEqual(self.path.read_bytes(), before)
        with self.assertRaisesRegex(apiconfig.ConfigError, '^invalid$'):
            self.save('gateway', 2, base='', key='replacement')
        self.save('gateway', 2, base='https://other.invalid/v1', key='replacement')
        self.assertEqual(ai.ccpa_conf(), ('https://other.invalid/v1', 'replacement'))
        self.save('gateway', 3, enabled=False)
        os.environ['CCPA_BASE'] = 'https://unrelated.invalid/v1'
        enabled = self.save('gateway', 4)
        self.assertEqual(enabled['gateway']['state'], 'ready')
        self.assertEqual(ai.ccpa_conf(), ('https://other.invalid/v1', 'replacement'))
        snapshot = json.loads(self.path.read_bytes())
        snapshot['providers']['gateway']['base'] = 'https://other.invalid:444/v1'
        self.path.write_text(json.dumps(snapshot))
        self.assertEqual(apiconfig.state()['gateway']['state'], 'key_renewal')
        self.assertEqual(ai.ccpa_conf(), (None, None))
        with patch.object(ai, '_post') as post, self.assertRaises(ai.AIError):
            ai.suggest_domains('fixture keyword')
        post.assert_not_called()

    def needs_request(self, word):
        return {'context': {'url': 'https://trends.google.com/explore', 'seed': 'fixture seed'},
                'items': [{'kw': word}]}

    def needs_reply(self, word, note):
        return {'choices': [{'message': {'content': json.dumps({'results': [{'kw': word, 'need': note}]})}}]}

    def test_disable_blocks_new_dispatch_while_caches_survive(self):
        self.save('gateway', 0, base='https://gateway.invalid/v1', key='gateway-key', needsModel='cached-model')
        self.save('typesafe', 1, key='fixture-typesafe-key')
        self.save('dataforseo', 2, login='fixture-login', password='fixture-password')
        saved_req = self.needs_request('cached word')
        with patch.object(ai, '_post', return_value=self.needs_reply('cached word', 'cached answer')):
            cached_needs = trends.needs(saved_req)
        reply = {'status_code': 20000, 'cost': 0.01, 'tasks': [{'status_code': 20000, 'result': [
            {'location_code': 2840, 'language_code': 'en', 'items': [{'keyword': 'cached word', 'keyword_difficulty': 0}]}]}]}
        with patch.object(kd, '_post', return_value=reply):
            cached_kd = kd.lookup({'items': [{'kw': 'cached word'}]})['results']
        cache_files = {path: path.read_bytes() for root in (trends.CACHE / 'words', kd.CACHE)
                       for path in root.rglob('*.json')}
        for rev, provider in enumerate(('gateway', 'dataforseo', 'typesafe'), start=3):
            self.save(provider, rev, enabled=False)
        with patch.object(ai, '_post') as model_post, patch.object(kd, '_post') as kd_post:
            self.assertEqual(ai.ccpa_conf(), (None, None))
            self.assertIsNone(ai.jev_key())
            self.assertIsNone(kd.credentials())
            self.assertEqual(trends.config()['disabled'], '模型网关已在设置中停用，关键词已保存')
            self.assertEqual(trends.needs(saved_req), cached_needs)
            self.assertEqual(kd.lookup({'items': [{'kw': 'cached word'}]})['results'], cached_kd)
            self.assertEqual(ai.judge_many([{'kw': 'new word'}]), [None])
            with self.assertRaisesRegex(ai.AIError, '^模型网关已在设置中停用$'):
                ai.suggest_domains('new word')
            with self.assertRaisesRegex(ai.AIError, '^模型网关已在设置中停用，关键词已保存$'):
                trends.needs(self.needs_request('new word'))
            with self.assertRaisesRegex(kd.KDError, '^DataForSEO 已在设置中停用，关键词已保存$') as error:
                kd.lookup({'items': [{'kw': 'new word'}]})
            self.assertEqual((error.exception.kind, error.exception.receipts), ('config', []))
            model_post.assert_not_called()
            kd_post.assert_not_called()
        self.assertEqual({path: path.read_bytes() for root in (trends.CACHE / 'words', kd.CACHE)
                          for path in root.rglob('*.json')}, cache_files)

    def test_needs_save_during_dispatch_keeps_entire_snapshot_and_cache_identity(self):
        req = self.needs_request('same word')
        seed, word = req['context']['seed'], req['items'][0]['kw']
        self.save('gateway', 0, base='https://gateway-x.invalid/v1', key='snapshot-secret-x', needsModel='model-x')
        ready, release = Event(), Event()
        dispatch = trends._post_needs

        def gate(*args):
            if args[-1]['needs'] == 'model-x':
                ready.set()
                self.assertTrue(release.wait(5))
            return dispatch(*args)

        def upstream(url, body, headers, timeout):
            return self.needs_reply(word, body['model'] + ' answer')

        with patch.object(trends, '_post_needs', side_effect=gate), patch.object(ai, '_post', side_effect=upstream) as post, \
                ThreadPoolExecutor(1) as pool:
            first = pool.submit(trends.needs, req)
            try:
                self.assertTrue(ready.wait(5))
                legacy_identity = [trends.VERSION, 'model-x', {'seed': seed, 'keywords': [word]}]
                legacy_key = hashlib.sha256(json.dumps(legacy_identity, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                legacy = trends.CACHE / (legacy_key + '.json')
                legacy.parent.mkdir(exist_ok=True)
                legacy.write_text(json.dumps(self.needs_reply(word, 'old legacy answer')))
                original = legacy.read_bytes()
                self.save('gateway', 1, base='https://gateway-y.invalid/v1', key='snapshot-secret-y', needsModel='model-y')
                second = trends.needs(req)
                self.assertEqual(trends.config(), {'configured': True, 'basis': 'keyword_need', 'model': 'model-y'})
                self.assertEqual(trends.needs(req), second)
            finally:
                release.set()
            results = {'x': first.result(5), 'y': second}
        self.assertEqual(legacy.read_bytes(), original)
        self.assertEqual([(call.args[0], call.args[1]['model'], call.args[2]['Authorization']) for call in post.call_args_list],
                         [(f'https://gateway-{tag}.invalid/v1/chat/completions', f'model-{tag}', f'Bearer snapshot-secret-{tag}')
                          for tag in ('y', 'x')])
        sha = hashlib.sha256(trends.SYSTEM.encode()).hexdigest()[:16]
        for tag, result in results.items():
            model = f'model-{tag}'
            self.assertEqual((result['model'], result['results'], result['promptVerified']),
                             (model, [{'kw': word, 'need': model + ' answer'}], True))
            key = hashlib.sha256(json.dumps(['need-word-v2', model, trends.VERSION, sha, seed, word], ensure_ascii=False).encode()).hexdigest()
            row = json.loads((trends.CACHE / 'words' / (key + '.json')).read_bytes())
            receipt = row['receipt']
            recorded = (trends.CACHE / 'requests' / (receipt + '.json')).read_text()
            log = json.loads(recorded)
            self.assertEqual((row['model'], row['seed'], row['kw'], row['need']), (model, seed, word, model + ' answer'))
            self.assertEqual((log['model'], log['keys'], log['origins'][key], log['outcome']),
                             (model, [key], {'origin': 'fetched', 'receipt': receipt}, 'ok'))
            self.assertNotIn('snapshot-secret-', recorded)

    def test_needs_model_change_misses_previous_word_cache(self):
        req = self.needs_request('cached word')
        self.save('gateway', 0, base='https://gateway.invalid/v1', key='model-change-key', needsModel='model-x')
        with patch.object(ai, '_post', return_value=self.needs_reply('cached word', 'first answer')) as post:
            self.assertEqual(trends.needs(req)['model'], 'model-x')
            post.assert_called_once()
        old_path, = (trends.CACHE / 'words').glob('*.json')
        before = old_path.read_bytes()
        self.save('gateway', 1, needsModel='model-y')
        with patch.object(ai, '_post', return_value=self.needs_reply('cached word', 'second answer')) as post:
            result = trends.needs(req)
            self.assertEqual(trends.needs(req), result)
            post.assert_called_once()
            self.assertEqual(post.call_args.args[1]['model'], 'model-y')
        self.assertEqual(result['results'], [{'kw': 'cached word', 'need': 'second answer'}])
        self.assertEqual(result['model'], 'model-y')
        self.assertEqual(old_path.read_bytes(), before)

    def test_gateway_redirect_never_forwards_auth_or_echoes_location(self):
        self.save('gateway', 0, base='http://127.0.0.1:6101/v1', key='redirect-secret', needsModel='fixture-model')
        request_log = []

        def upstream(handler, request):
            request_log.append((request.full_url, request.get_header('Authorization')))
            headers = Message()
            headers['Location'] = 'http://127.0.0.1:6102/redirect-secret'
            return handler.parent.error('http', request, io.BytesIO(), 302, 'Found', headers)

        with patch.object(ai.urllib.request.HTTPHandler, 'http_open', upstream), self.assertRaises(ai.AIError) as error:
            trends.needs(self.needs_request('redirect case'))
        self.assertEqual(str(error.exception), 'HTTP 302')
        self.assertEqual(request_log, [('http://127.0.0.1:6101/v1/chat/completions', 'Bearer redirect-secret')])

    def test_no_fallback_after_model_failure_across_save(self):
        os.environ.update(CCPA_MODEL='suggest-x', CCPA_FALLBACK_MODEL='fallback-x')
        self.save('gateway', 0, base='https://gateway-x.invalid/v1', key='suggest-secret-x', suggestModel='suggest-x')
        captured = ai.ccpa_settings()
        reply = {'choices': [{'message': {'content': '["fixture.app"]'}}]}

        def upstream(url, body, headers, timeout):
            if body['model'] == 'suggest-x':
                self.save('gateway', 1, base='https://gateway-y.invalid/v1', key='suggest-secret-y', suggestModel='suggest-y')
                os.environ['CCPA_FALLBACK_MODEL'] = 'fallback-y'
                raise ai.AIError('HTTP 503')
            return reply

        with patch.object(ai, '_post', side_effect=upstream) as post, patch.object(sys, 'stderr', new=io.StringIO()) as stderr:
            with self.assertRaisesRegex(ai.AIError, '^HTTP 503$'):
                ai.suggest_domains('fixture', conf=captured)
            self.assertEqual(ai.suggest_domains('fixture'), ['fixture.app'])
        self.assertEqual([(call.args[0], call.args[1]['model'], call.args[2]['Authorization']) for call in post.call_args_list], [
            ('https://gateway-x.invalid/v1/chat/completions', 'suggest-x', 'Bearer suggest-secret-x'),
            ('https://gateway-y.invalid/v1/chat/completions', 'suggest-y', 'Bearer suggest-secret-y'),
        ])
        self.assertNotIn('suggest-secret-', stderr.getvalue())

    def test_judge_workers_use_admitted_key_after_save(self):
        self.save('typesafe', 0, key='judge-secret-x')

        def upstream(url, body, headers, timeout):
            if body['state']['keyword'] == 'brand alpha':
                self.save('typesafe', 1, key='judge-secret-y')
            return {'answers': {'debrand': {'probabilities': {ai.NO_BRAND: 1}}}}

        items = [{'kw': 'brand alpha'}, {'kw': 'brand beta'}]
        with patch.object(ai, '_post', side_effect=upstream) as post:
            self.assertEqual(ai.judge_many(items, workers=1, key=ai.jev_key()), [{'brand': None, 'stripped': None}] * 2)
            ai.judge_many(items[1:], workers=1)
        self.assertEqual([call.args[2]['Authorization'] for call in post.call_args_list],
                         ['Bearer judge-secret-x', 'Bearer judge-secret-x', 'Bearer judge-secret-y'])


class HandlerFixture(ConfigFixture):
    def setUp(self):
        super().setUp()
        self.httpd = self.start_server(server.Handler)
        db = sqlite3.connect(':memory:', check_same_thread=False)
        self.addCleanup(db.close)
        database = patch.object(server, '_db', db)
        database.start()
        self.addCleanup(database.stop)

    def start_server(self, handler):
        try:
            httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        except PermissionError as error:
            if error.errno not in (errno.EACCES, errno.EPERM):
                raise
            self.skipTest('ephemeral loopback bind denied by the sandbox')
        self.addCleanup(httpd.server_close)
        thread = Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()

        def stop():
            httpd.shutdown()
            thread.join(2)
            self.assertFalse(thread.is_alive())

        self.addCleanup(stop)
        return httpd

    def exchange(self, method, path, headers=(), body=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.httpd.server_port, timeout=3)
        try:
            conn.putrequest(method, path)
            for name, value in headers:
                conn.putheader(name, value)
            conn.endheaders(body)
            with conn.getresponse() as response:
                raw = response.read()
                return response.status, response.headers, raw
        finally:
            conn.close()

    def post(self, path, draft=None, status=200):
        body = json.dumps({} if draft is None else draft).encode()
        code, headers, raw = self.exchange('POST', path, [
            ('X-Page-Helper', '1'), ('Origin', 'chrome-extension://fixture'),
            ('Content-Type', 'application/json'), ('Content-Length', str(len(body)))], body)
        self.assertEqual(code, status, raw)
        if path.startswith('/settings/'):
            self.assertEqual(headers['Cache-Control'], 'no-store')
            self.assertEqual(headers['Access-Control-Allow-Origin'], 'chrome-extension://fixture')
        return json.loads(raw)

    def settings(self, action, draft=None, status=200):
        return self.post('/settings/api/' + action, draft, status)


class SettingsHandlerTests(HandlerFixture):
    def test_boundary_and_bounds(self):
        helper = [('X-Page-Helper', '1')]
        zero = [('Content-Length', '0')]
        origins = [('Origin', 'chrome-extension://fixture'), ('Origin', 'https://web.invalid')]
        malformed = ([], [('Content-Length', '-1')], [('Content-Length', '+2')],
                     [('Content-Length', 'two')], [('Content-Length', b'\xb2')],
                     [('Content-Length', '2, 2')],
                     [('Content-Length', '2'), ('Content-Length', '2')],
                     [('Content-Length', '2'), ('Transfer-Encoding', 'chunked')],
                     [('Content-Length', '2'), ('Transfer-Encoding ', 'chunked')])
        for route in ('state', 'save', 'check'):
            path = '/settings/api/' + route
            cases = [('POST', zero, 403), ('POST', helper + [('Origin', 'https://web.invalid')] + zero, 403),
                     ('POST', helper + origins + zero, 403), ('OPTIONS', origins, 403),
                     ('GET', helper, 404), ('OPTIONS', [('Origin', 'https://web.invalid')], 403),
                     ('POST', helper + [('Content-Length', '9000')], 413),
                     ('POST', helper + [('Content-Length', '9' * 5000)], 413)]
            cases.extend(('POST', helper + lengths, 400) for lengths in malformed)
            for method, headers, expected in cases:
                with self.subTest(route=route, method=method, expected=expected, headers=str(headers)[:100]):
                    # 不发送请求体：读了无效或过大的长度会等到客户端超时。
                    status, reply_headers, raw = self.exchange(method, path, headers)
                    self.assertEqual(status, expected, raw)
                    self.assertEqual(reply_headers['Cache-Control'], 'no-store')
                    self.assertIsNone(reply_headers['Access-Control-Allow-Origin'])
                    self.assertLess(len(raw), 512)
        path = '/settings/api/state'
        code, headers, _ = self.exchange('OPTIONS', path, [('Origin', 'chrome-extension://fixture')])
        self.assertEqual((code, headers['Access-Control-Allow-Origin'], headers['Cache-Control']),
                         (204, 'chrome-extension://fixture', 'no-store'))
        body = b'{}' + b' ' * 8190
        self.assertEqual(self.exchange('POST', path, helper + [('Content-Length', '08192')], body)[0], 200)
        for raw in (b'[1]', b'{{', b'\xff', b'[' * 1800 + b']' * 1800):
            self.assertEqual(self.exchange('POST', path, helper + [('Content-Length', str(len(raw)))], raw)[0], 400)
        self.assertEqual(self.settings('state')['rev'], 0)
        self.assertEqual(self.settings('state', {'extra': 'fixture'}, 400)['error'], 'invalid')
        self.assertFalse(self.path.exists())

    def test_invalid_drafts_and_file_at_http_boundary(self):
        draft = {'provider': 'typesafe', 'rev': 0, 'enabled': True}
        for action in ('save', 'check'):
            for fields in ({'unknown': 'value'}, {'provider': 'unknown'}, {'rev': True}, {'enabled': 1}):
                self.assertEqual(self.settings(action, {**draft, **fields}, 400)['error'], 'invalid')
            self.assertEqual(self.settings(action, {**draft, 'rev': 1}, 409)['error'], 'stale')
        self.assertFalse(self.path.exists())
        self.path.parent.mkdir()
        self.path.write_bytes(b'broken config')
        state = self.settings('state')
        self.assertEqual(state['fileError'], 'file_invalid')
        for provider in ('gateway', 'dataforseo', 'typesafe'):
            self.assertEqual((state[provider]['state'], state[provider]['enabled']), ('config_error', False))
        for action in ('save', 'check'):
            self.assertEqual(self.settings(action, draft, 409)['error'], 'file_invalid')
        self.assertEqual(self.path.read_bytes(), b'broken config')

    def test_save_failure_keeps_previous_file(self):
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True,
                 'base': 'https://fixture.invalid/v1', 'key': 'old-fake-gateway-key'}
        with patch.object(apiconfig, 'build_opener') as opener:
            saved = self.settings('save', draft)['state']
            blank = self.settings('save', {**draft, 'rev': 1, 'key': '', 'needsModel': 'test-model'})['state']
            self.assertEqual(blank['gateway']['keyFrom'], 'saved')
            self.assertEqual(ai.ccpa_conf(), (draft['base'], draft['key']))
            before = self.path.read_bytes()
            self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
            with patch.object(apiconfig.os, 'replace', side_effect=OSError('new-fake-gateway-key')):
                failed = self.settings('save', {**draft, 'rev': 2, 'key': 'new-fake-gateway-key'}, 500)
            self.assertEqual(failed['error'], 'save_failed')
            self.assertEqual(self.settings('state'), blank)
            opener.assert_not_called()
        self.assertEqual((saved['rev'], blank['rev']), (1, 2))
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])
        self.assertEqual(ai.ccpa_conf(), (draft['base'], draft['key']))

    def test_concurrent_saves_return_committed_revision_and_retry_merges(self):
        drafts = (
            {'provider': 'typesafe', 'rev': 0, 'enabled': True, 'key': 'fixture-typesafe-key'},
            {'provider': 'dataforseo', 'rev': 0, 'enabled': True, 'login': 'fixture-user', 'password': 'fixture-password'},
        )
        barrier = Barrier(2)

        def submit(draft):
            raw = json.dumps(draft).encode()
            barrier.wait(2)
            code, headers, response = self.exchange('POST', '/settings/api/save', [
                ('X-Page-Helper', '1'), ('Content-Length', str(len(raw)))], raw)
            self.assertEqual(headers['Cache-Control'], 'no-store')
            return code, json.loads(response), draft

        with ThreadPoolExecutor(2) as pool:
            results = sorted(pool.map(submit, drafts), key=lambda item: item[0])
        (ok, success, winner), (conflict, failure, loser) = results
        self.assertEqual((ok, conflict, failure['error']), (200, 409, 'stale'))
        committed = success['state']
        first, second = winner['provider'], loser['provider']
        self.assertEqual((committed['rev'], committed[first]['state'], committed[second]['override']), (1, 'ready', False))
        self.assertEqual(self.settings('state'), committed)
        retry = self.settings('save', {**loser, 'rev': 1})['state']
        self.assertEqual((retry['rev'], retry[first], retry[second]['state']), (2, committed[first], 'ready'))


class ProbeUpstream(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append((self.command, self.path, self.headers.get('Authorization')))
        status, headers, body = self.server.reply
        self.send_response(status)
        self.send_header('Content-Length', str(len(body)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET

    def log_message(self, *_):
        pass


class ProbeHandlerTests(HandlerFixture):
    def setUp(self):
        super().setUp()
        self.upstream = self.start_server(ProbeUpstream)
        self.upstream.requests = []
        self.origin = f'http://127.0.0.1:{self.upstream.server_port}'
        self.user_data = '/v3/appendix/user_data'
        self.gateway_key = 'fake-probe-gateway-key'
        self.gateway = {'provider': 'gateway', 'rev': 0, 'enabled': True,
                        'base': self.origin + '/v1', 'key': self.gateway_key, 'suggestModel': 'selected'}
        self.dfs = {'provider': 'dataforseo', 'rev': 0, 'enabled': True,
                    'login': 'fake-probe-login', 'password': 'fake-probe-password'}

        def loopback_only(handler, request):
            self.assertEqual(request.host, self.origin.removeprefix('http://'))
            self.assertEqual(request.timeout, 10)
            return ai.urllib.request.AbstractHTTPHandler.do_open(handler, http.client.HTTPConnection, request)

        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(ai.urllib.request, 'getproxies', return_value={}))
        stack.enter_context(patch.object(ai.urllib.request.HTTPHandler, 'http_open', loopback_only))
        stack.enter_context(patch.object(apiconfig, 'DATAFORSEO_CHECK_URL', self.origin + self.user_data))

    def reply(self, data, status=200, **headers):
        self.upstream.reply = (status, headers, data if isinstance(data, bytes) else json.dumps(data).encode())

    def envelope(self, *, outer=20000, task=20000, result=None):
        return {'status_code': outer, 'tasks': [{'status_code': task, 'result': result}]}

    def test_checks_are_read_only_and_bounded(self):
        saved = self.settings('save', self.gateway)['state']
        before = self.path.read_bytes()
        draft = {**self.gateway, 'base': self.origin + '/draft', 'rev': 1, 'key': 'unsaved-gateway-key'}
        models = [f'probe-model-{i}' for i in range(201)]
        rows = [{'id': 'prefix-unsaved-gateway-key'}, {'id': 'x' * 101}, *({'id': model} for model in models)]
        self.reply({'data': rows})
        self.assertEqual(self.upstream.requests, [])
        with patch.object(apiconfig, '_load', wraps=apiconfig._load) as load:
            reply = self.settings('check', draft)
        load.assert_called_once_with()
        self.assertEqual((reply['provider'], reply['result'], reply['models']), ('gateway', 'ok', models[:200]))
        self.assertIsNotNone(datetime.fromisoformat(reply['at']).tzinfo)
        self.reply(self.envelope(result=[{'secret_account_data': 'fixture-only'}]))
        self.assertEqual(self.settings('check', {**self.dfs, 'rev': 1})['result'], 'ok')
        self.reply(b'x' * (apiconfig.MAX_CHECK_REPLY + 1))
        self.assertEqual(self.settings('check', draft)['result'], 'invalid_reply')
        dfs_auth = base64.b64encode(f"{self.dfs['login']}:{self.dfs['password']}".encode()).decode()
        self.assertEqual(self.upstream.requests, [
            ('GET', '/draft/models', 'Bearer unsaved-gateway-key'),
            ('GET', self.user_data, 'Basic ' + dfs_auth),
            ('GET', '/draft/models', 'Bearer unsaved-gateway-key'),
        ])
        self.assertEqual(self.settings('state'), saved)
        self.assertEqual(ai.ccpa_conf(), (self.gateway['base'], self.gateway_key))
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.root.rglob('*.json')), [self.path])
        self.assertIsNone(kd.credentials())

    def test_probe_http_failures_and_redirect(self):
        self.settings('save', self.gateway)
        draft = {**self.gateway, 'rev': 1, 'key': ''}
        for status, expected in ((401, 'auth_failed'), (403, 'auth_failed'), (404, 'unsupported'),
                                 (405, 'unsupported'), (501, 'unsupported'), (429, 'http_error'),
                                 (502, 'http_error')):
            self.reply({'error': self.gateway_key}, status=status)
            reply = self.settings('check', draft)
            self.assertEqual(reply['result'], expected)
            self.assertEqual(reply.get('status'), status if expected == 'http_error' else None)
        self.assertEqual(ai.ccpa_conf(), (self.gateway['base'], self.gateway_key))
        with patch.object(ai, '_post', return_value={'choices': [{'message': {'content': '["fixture.app"]'}}]}) as post:
            self.assertEqual(self.post('/names/suggest', {'keyword': 'fixture'}), {'domains': ['fixture.app']})
            self.assertEqual(post.call_args.args[2]['Authorization'], 'Bearer ' + self.gateway_key)
        for provider_draft in (draft, {**self.dfs, 'rev': 1}):
            before = len(self.upstream.requests)
            redirect = f'http://127.0.0.1:{self.httpd.server_port}/redirect/{self.gateway_key}'
            self.reply({}, status=302, Location=redirect)
            self.assertEqual(self.settings('check', provider_draft)['result'], 'redirect_refused')
            self.assertEqual(len(self.upstream.requests), before + 1)
        for raw in (b'{', b'[]', b'{"data":123}', b'{"data":[{"id":123}]}'):
            self.reply(raw)
            self.assertEqual(self.settings('check', draft)['result'], 'invalid_reply')

    def test_dataforseo_requires_outer_task_and_result_success(self):
        account = {'private_account': self.dfs['password']}
        for envelope, expected in (
            (self.envelope(outer=40101, result=[account]), 'auth_failed'),
            (self.envelope(task=40102, result=[account]), 'auth_failed'),
            (self.envelope(outer=50000, result=[account]), 'invalid_reply'),
            (self.envelope(task=40200, result=[account]), 'invalid_reply'),
            (self.envelope(result=account), 'invalid_reply'),
            (self.envelope(result=[self.dfs['password']]), 'invalid_reply'),
            (self.envelope(result=[]), 'invalid_reply'),
            (self.envelope(result=[account]), 'ok'),
        ):
            with self.subTest(expected=expected):
                self.reply(envelope)
                response = self.settings('check', self.dfs)
                self.assertEqual(response['result'], expected)
                self.assertEqual(set(response), {'provider', 'result', 'at'})
        self.assertFalse(self.path.exists())

    def test_no_secret_in_any_response_or_log(self):
        jev = {'provider': 'typesafe', 'rev': 2, 'enabled': True, 'key': 'fake-probe-jev-key'}
        with patch.object(sys, 'stderr', new=io.StringIO()) as log:
            responses = [self.settings('state'), self.settings('save', self.gateway),
                         self.settings('save', {**self.dfs, 'rev': 1}), self.settings('save', jev)]
            self.reply({'data': [{'id': self.gateway_key}, {'id': 'echo-' + self.gateway_key}, {'id': 'safe-model'}]})
            responses.append(self.settings('check', {**self.gateway, 'rev': 3, 'key': ''}))
            self.assertEqual(responses[-1]['models'], ['safe-model'])
            self.reply(self.envelope(result=[{'account_password': self.dfs['password']}]))
            responses.append(self.settings('check', {**self.dfs, 'rev': 3, 'password': ''}))
            responses.append(self.settings('check', {**jev, 'rev': 3, 'key': ''}))
            responses.append(self.settings('state'))
            for error, result in ((TimeoutError(self.gateway_key), 'timeout'),
                                  (URLError(TimeoutError(self.gateway_key)), 'timeout'),
                                  (URLError(OSError(self.gateway_key)), 'unreachable')):
                with patch.object(apiconfig, 'build_opener') as opener:
                    opener.return_value.open.side_effect = error
                    responses.append(self.settings('check', {**self.gateway, 'rev': 3}))
                    self.assertEqual(responses[-1]['result'], result)
            with patch.object(apiconfig, 'build_opener', side_effect=RuntimeError(self.gateway_key)):
                responses.append(self.settings('check', {**self.gateway, 'rev': 3}, 500))
            self.assertEqual(log.getvalue(), 'settings check: RuntimeError\n')
        evidence = json.dumps(responses) + log.getvalue()
        for secret in (self.gateway_key, self.dfs['password'], jev['key']):
            self.assertNotIn(secret, evidence)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)

    def test_authority_change_requires_fresh_key(self):
        os.environ.update(CCPA_BASE='https://legacy.invalid/v1', CCPA_KEY='fake-legacy-key')
        self.settings('save', self.gateway)
        before = self.path.read_bytes()
        draft = {'provider': 'gateway', 'rev': 1, 'enabled': True}
        for action in ('save', 'check'):
            for base in ('', 'https://' + self.origin.split('://')[1], 'http://localhost:80/v1',
                         'http://127.0.0.1/v1'):
                self.assertEqual(self.settings(action, {**draft, 'base': base}, 400)['error'], 'key_required')
        self.assertEqual(self.upstream.requests, [])
        self.assertEqual(self.path.read_bytes(), before)
        self.reply({'data': []})
        self.assertEqual(self.settings('check', {**draft, 'base': self.origin + '/same-origin'})['result'], 'ok')
        self.assertEqual(self.upstream.requests, [('GET', '/same-origin/models', 'Bearer ' + self.gateway_key)])
        with patch.dict(os.environ, {'CCPA_BASE': 'https://other.invalid/v1'}):
            self.assertEqual(self.settings('check', {**draft, 'base': '', 'key': 'new-key'}, 400)['error'], 'invalid')
            self.assertEqual(self.settings('check', {**draft, 'enabled': False})['result'], 'disabled')
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(len(self.upstream.requests), 1)

    def test_only_supplied_gateway_address_and_typesafe_key_are_checked(self):
        gateway = {'provider': 'gateway', 'rev': 0, 'enabled': True}
        jev = {'provider': 'typesafe', 'rev': 0, 'enabled': True}
        os.environ.update(CCPA_KEY='external-key', TYPESAFE_API_KEY='external-jev')
        with patch.object(apiconfig, 'build_opener') as opener, patch.object(sys, 'stderr', new=io.StringIO()) as log:
            for base in ('https://user:fake-secret@fixture.invalid/v1',
                         'https://fixture.invalid/v1?token=fake-secret',
                         'https://fixture.invalid/v1#fake-secret', 'http://public.invalid/v1'):
                os.environ['CCPA_BASE'] = base
                state = self.settings('state')
                self.assertEqual(self.settings('check', gateway)['result'], 'missing')
                error = self.settings('check', {**gateway, 'base': base}, 400)
                self.assertEqual((error['error'], error['field']), ('invalid', 'base'))
                self.assertNotIn('fake-secret', json.dumps([state, error]))
            for key, expected in (('', 'missing'), ('fixture-valid', 'ok')):
                result = self.settings('check', {**jev, 'key': key})
                self.assertEqual((result['result'], result['localCheck']), ('local_only', expected))
                self.assertIsNone(ai.jev_key())
            for key in ('a b', 'a' * 401):
                self.assertEqual(self.settings('check', {**jev, 'key': key}, 400)['field'], 'key')
            self.assertEqual(self.settings('check', {**jev, 'enabled': False})['result'], 'disabled')
            self.assertFalse(self.path.exists())
            saved = self.settings('save', {**jev, 'key': 'fixture-key'})
            self.assertEqual(saved['state']['gateway']['state'], 'disabled')
            self.assertNotIn('fake-secret', json.dumps(saved) + log.getvalue())
            opener.assert_not_called()


class RuntimeHandlerTests(HandlerFixture):
    def test_each_unspecified_model_prevents_its_route_from_dispatching(self):
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True, 'base': 'https://fixture.invalid/v1',
                 'key': 'fixture-selected-key'}
        req = {'context': {'url': 'https://trends.google.com/explore', 'seed': 'fixture'},
               'items': [{'kw': 'keyword'}]}
        with patch.object(ai, '_post') as post:
            self.settings('save', {**draft, 'suggestModel': 'suggest-only'})
            self.assertFalse(self.post('/trends/config')['configured'])
            self.assertIn('error', self.post('/trends/needs', req))
            self.settings('save', {**draft, 'rev': 1, 'suggestModel': '', 'needsModel': 'needs-only'})
            self.assertTrue(self.post('/trends/config')['configured'])
            self.assertIn('disabled', self.post('/names/suggest', {'keyword': 'fixture'}))
            post.assert_not_called()

    def test_saved_key_rotation_checks_old_base_and_writes_only_a_safe_base(self):
        old, new = 'fixture-previous-key', 'fixture-rotated-key'
        base = 'https://saved.invalid/v1'
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True, 'base': base, 'key': old}
        self.settings('save', draft)
        fixture = json.loads(self.path.read_bytes())
        fixture['providers']['gateway']['base'] = f'{base}/{old}'
        self.path.write_text(json.dumps(fixture))
        rotate = {'provider': 'gateway', 'rev': 1, 'enabled': True, 'key': new}
        with patch.object(apiconfig, '_write', wraps=apiconfig._write) as writer, patch.object(apiconfig, '_probe') as probe:
            for action in ('save', 'check'):
                for change in ({}, {'base': f'{base}/{new}'}):
                    result = self.settings(action, {**rotate, **change}, 400)
                    self.assertEqual((result['error'], result['field']), ('invalid', 'base'))
                    for key in (old, new):
                        self.assertNotIn(key, json.dumps(result))
            writer.assert_not_called()
            probe.assert_not_called()
            self.assertEqual(json.loads(self.path.read_bytes()), fixture)

            probe.return_value = ({'data': [{'id': new}, {'id': 'safe-model'}]}, None)
            check = self.settings('check', {**rotate, 'base': base})
            self.assertEqual((check['result'], check['models']), ('ok', ['safe-model']))
            probe.assert_called_once_with('gateway', base + '/models', 'Bearer ' + new)
            saved = self.settings('save', {**rotate, 'base': base})['state']
            writer.assert_called_once()
            payload = writer.call_args.args[0]
            self.assertEqual(payload, json.loads(self.path.read_bytes()))
            self.assertEqual((payload['providers']['gateway']['base'], payload['providers']['gateway']['key']), (base, new))
            self.assertNotIn(old, json.dumps(payload))
            self.assertEqual(saved, self.settings('state'))
            self.assertEqual(saved['gateway']['base'], base)
            for key in (old, new, 'redactionKey'):
                self.assertNotIn(key, json.dumps([check, saved]))

    def test_gateway_rotation_rejects_old_or_new_key_in_new_base(self):
        old, new = 'fixture-previous-key', 'fixture-replacement-key'
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True,
                 'base': 'https://saved.invalid/v1', 'key': old}
        self.settings('save', draft)
        rotate = {**draft, 'rev': 1, 'key': new}
        with patch.object(apiconfig, '_write', wraps=apiconfig._write) as writer, \
                patch.object(apiconfig, '_probe', return_value=({'data': [{'id': 'safe-model'}]}, None)) as probe:
            for action in ('check', 'save'):
                for key in (old, new):
                    for path in (key, '%66' + key[1:]):
                        with self.subTest(action=action, path=path):
                            error = self.assert_gateway_rejected(action, {**rotate, 'base': 'https://new.invalid/' + path}, 'base')
                            self.assertNotIn(key, json.dumps(error))
            probe.assert_not_called()
            writer.assert_not_called()

    def test_rotation_check_filters_previous_and_current_model_ids(self):
        old, new = 'fixture-previous-key', 'fixture-rotated-key'
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True, 'key': old, 'base': 'https://saved.invalid/v1'}
        self.settings('save', draft)
        before = self.path.read_bytes()
        base = 'https://new.invalid/v1'
        rotate = {**draft, 'rev': 1, 'base': base, 'key': new}
        data = {'data': [{'id': 'private/' + key} for key in (old, new)] + [{'id': 'safe-model'}]}
        with patch.object(apiconfig, 'build_opener') as upstream, \
                patch.object(apiconfig, '_write', wraps=apiconfig._write) as writer:
            open_request = upstream.return_value.open
            open_request.return_value = io.BytesIO(json.dumps(data).encode())
            check = self.settings('check', rotate)
            self.assertEqual((check['result'], check['models']), ('ok', ['safe-model']))
            request, = open_request.call_args.args
            self.assertEqual((request.full_url, request.get_header('Authorization')), (base + '/models', 'Bearer ' + new))
            writer.assert_not_called()
            self.assertEqual(self.path.read_bytes(), before)

            saved = self.settings('save', rotate)['state']
            writer.assert_called_once_with(json.loads(self.path.read_bytes()))
            self.assertEqual(saved, self.settings('state'))
            stored = json.loads(self.path.read_bytes())['providers']['gateway']
            self.assertEqual(stored.pop('key'), new)
            self.assertEqual(stored, {'enabled': True, 'base': base, 'keyAuthority': 'https://new.invalid',
                                      'savedAt': saved['gateway']['savedAt']})
            for key in (old, new):
                self.assertNotIn(key, json.dumps([check, saved, stored]))

    def test_gateway_base_rejects_keys_introduced_by_authority_normalization(self):
        old, new = 'fixture-previous-key', 'fixture-replacement-key'
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True, 'key': old,
                 'base': 'https://legacy.invalid/v1', 'suggestModel': 'selected'}
        self.settings('save', draft)
        before = self.path.read_bytes()
        rotate = {**draft, 'rev': 1, 'key': new}
        public = []
        with patch.object(apiconfig, '_write', wraps=apiconfig._write) as writer, \
                patch.object(apiconfig, '_probe', return_value=({'data': []}, None)) as probe:
            for action in ('check', 'save'):
                for key in (old, new):
                    with self.subTest(action=action, key=key):
                        base = f'https://{key.upper()}.invalid:443/v1'
                        self.assertNotIn(key, base)
                        self.assertIn(key, apiconfig.authority(base))
                        public.append(self.assert_gateway_rejected(action, {**rotate, 'base': base}, 'base'))
            probe.assert_not_called()
            writer.assert_not_called()
            self.assertEqual(self.path.read_bytes(), before)

            same_base = 'https://LEGACY.invalid:443/v2'
            same = {**rotate, 'base': same_base, 'key': ''}
            new_base = 'https://REPLACEMENT.invalid:443/v1'
            changed = {**rotate, 'rev': 2, 'base': new_base}
            for candidate, key, origin in ((same, old, 'https://legacy.invalid'),
                                           (changed, new, 'https://replacement.invalid')):
                checked = self.settings('check', candidate)
                saved = self.settings('save', candidate)['state']
                stored = json.loads(self.path.read_bytes())
                self.assertEqual(checked['result'], 'ok')
                self.assertEqual((saved['gateway']['state'], saved['gateway']['base']), ('ready', candidate['base']))
                self.assertEqual(stored['providers']['gateway']['keyAuthority'], origin)
                self.assertEqual(stored['providers']['gateway']['key'], key)
                public.extend((checked, saved))
            self.assertEqual(writer.call_count, 2)
            self.assertEqual([call.args for call in probe.call_args_list], [
                ('gateway', same_base + '/models', 'Bearer ' + old),
                ('gateway', new_base + '/models', 'Bearer ' + new),
            ])
        for key in (old, new):
            self.assertNotIn(key, json.dumps(public))

    def test_dataforseo_password_not_echoed_as_login_on_rotation(self):
        draft = {'provider': 'dataforseo', 'rev': 0, 'enabled': True,
                 'login': 'fixture-login', 'password': 'private-password'}
        self.settings('save', draft)
        before = self.path.read_bytes()
        with patch.object(apiconfig, '_probe') as probe:
            for action in ('check', 'save'):
                for field in ('private-password', 'replacement-password'):
                    bad = {**draft, 'rev': 1, 'login': field, 'password': 'replacement-password'}
                    response = self.settings(action, bad, 400)
                    self.assertEqual((response['field'], response['error']), ('login', 'invalid'))
                    self.assertNotIn(field, json.dumps(response))
            probe.assert_not_called()
        self.assertEqual(self.path.read_bytes(), before)

    def assert_gateway_rejected(self, action, draft, field):
        before = self.path.read_bytes()
        try:
            error = self.settings(action, draft, 400)
            self.assertEqual((error['error'], error['field']), ('invalid', field))
            self.assertEqual(self.path.read_bytes(), before)
            return error
        finally:
            # 还原失败的负对照，以便用同一份配置验证下一种输入。
            if self.path.read_bytes() != before:
                self.path.write_bytes(before)

    def test_disabling_gateway_rejects_explicit_models_containing_old_or_new_key(self):
        old, new = 'fixture-previous-key', 'fixture-new-disable-key'
        self.settings('save', {'provider': 'gateway', 'rev': 0, 'enabled': True, 'key': old,
                               'base': 'https://fixture.invalid/v1', 'needsModel': 'saved-model'})
        before = self.path.read_bytes()
        disable = {'provider': 'gateway', 'rev': 1, 'enabled': False}
        responses = []
        with patch.object(sys, 'stderr', new=io.StringIO()) as log, patch.object(ai, '_post') as post, \
                patch.object(apiconfig, '_write', wraps=apiconfig._write) as writer, \
                patch.object(trends, 'need_key', wraps=trends.need_key) as identity:
            for field in ('suggestModel', 'needsModel'):
                for secret, key in ((old, ''), (old, new), (new, new)):
                    error = self.settings('save', {**disable, 'key': key, field: 'private/' + secret}, 400)
                    self.assertEqual((error['error'], error['field']), ('invalid', field))
                    responses.append(error)
            writer.assert_not_called()
            self.assertEqual(self.path.read_bytes(), before)
            responses.extend((self.settings('save', disable), self.settings('state'), self.post('/trends/config'),
                              self.post('/names/suggest', {'keyword': 'fixture word'}),
                              self.post('/trends/needs', {'context': {'url': 'https://trends.google.com/explore',
                                                                     'seed': 'fixture'}, 'items': [{'kw': 'fixture word'}]})))
            writer.assert_called_once()
            self.assertEqual(writer.call_args.args[0], json.loads(self.path.read_bytes()))
            self.assertEqual(responses[-2], {'domains': [], 'disabled': apiconfig.GATEWAY_DISABLED})
            identity.assert_called_once()
            self.assertEqual(identity.call_args.kwargs['model'], 'saved-model')
            post.assert_not_called()
        for secret in (old, new):
            self.assertNotIn(secret, json.dumps(responses) + log.getvalue())
            for path in self.root.rglob('*'):
                if path.is_file() and path != self.path:
                    self.assertNotIn(secret.encode(), path.read_bytes())

    def test_gateway_model_rejects_credentials_and_repairs_without_key_rotation(self):
        secret = 'fixture-active-secret'
        draft = {'provider': 'gateway', 'rev': 0, 'enabled': True, 'key': secret, 'base': 'https://gateway.invalid/v1'}
        req = {'context': {'url': 'https://trends.google.com/explore', 'seed': 'fixture seed'},
               'items': [{'kw': 'fixture word'}]}
        reason = '模型设置无效，请重新填写'
        responses = []
        with patch.object(sys, 'stderr', new=io.StringIO()) as log, patch.object(ai, '_post') as post:
            for field in ('needsModel', 'suggestModel'):
                error = self.settings('save', {**draft, field: 'private/' + secret}, 400)
                self.assertEqual((error['error'], error['field']), ('invalid', field))
                responses.append(error)
                self.assertFalse(self.path.parent.exists())

            self.settings('save', {**draft, 'suggestModel': 'replacement-suggestion'})
            self.settings('save', {'provider': 'typesafe', 'rev': 1, 'key': 'fixture-jev', 'enabled': True})
            snapshot = json.loads(self.path.read_bytes())
            snapshot['providers']['gateway']['needsModel'] = 'private/' + secret
            self.path.write_text(json.dumps(snapshot))  # 复现已存在的手动配置。
            with patch.object(trends, 'need_key', side_effect=AssertionError('unsafe cache identity')), \
                    patch.object(server, 'suggest_cached', side_effect=AssertionError('unsafe suggestion')):
                row = self.settings('state')
                self.assertEqual((row['gateway']['state'], row['gateway']['needsModel']), ('model_error', ''))
                self.assertEqual(row['typesafe']['state'], 'ready')
                self.assertIsNone(apiconfig.gateway()['key'])
                cfg = self.post('/trends/config')
                need = self.post('/trends/needs', req)
                suggest = self.post('/names/suggest', {'keyword': 'fixture word'})
                self.assertEqual((cfg['configured'], cfg['model'], cfg['disabled']), (False, '', reason + '，关键词已保存'))
                self.assertEqual(need, {'error': reason + '，关键词已保存'})
                self.assertEqual(suggest, {'domains': [], 'disabled': reason})
                responses.extend((row, cfg, need, suggest))
            post.assert_not_called()
            self.assertEqual(list(trends.CACHE.rglob('*')), [])

            repaired = self.settings('save', {**draft, 'key': '', 'rev': 2, 'needsModel': 'replacement-needs'})['state']['gateway']
            self.assertEqual((repaired['state'], repaired['keyFrom']), ('ready', 'saved'))
            self.assertEqual(json.loads(self.path.read_bytes())['providers']['gateway']['key'], secret)
            post.return_value = {'choices': [{'message': {'content': json.dumps({
                'results': [{'kw': 'fixture word', 'need': 'fixture answer'}]})}}]}
            result = self.post('/trends/needs', req)
            self.assertEqual((result['model'], result['results'][0]['need']), ('replacement-needs', 'fixture answer'))
            self.assertEqual(post.call_args.args[2], {'Authorization': 'Bearer ' + secret})
            responses.extend((repaired, result))
            post.assert_called_once()
        self.assertNotIn(secret, json.dumps(responses) + log.getvalue())
        for path in self.root.rglob('*'):
            if path.is_file() and path != self.path:
                self.assertNotIn(secret.encode(), path.read_bytes())

    def test_managed_config_error_is_reported_by_all_business_routes(self):
        os.environ.update(CCPA_BASE='https://legacy.invalid/v1', CCPA_KEY='fixture-gateway',
                          TYPESAFE_API_KEY='fixture-typesafe', DATAFORSEO_LOGIN='fixture-login',
                          DATAFORSEO_PASSWORD='fixture-password')
        self.path.parent.mkdir()
        raw = b'{"private fixture data":'
        self.path.write_bytes(raw)
        req = {'items': [{'kw': 'fixture word'}]}
        reason = '设置文件无法读取，可选接口已停用'
        with patch.object(ai, '_post') as model, patch.object(kd, '_post') as difficulty:
            self.assertEqual(self.post('/judge', req), {'results': {}, 'disabled': reason})
            self.assertEqual(self.post('/names/suggest', {'keyword': 'fixture word'}),
                             {'domains': [], 'disabled': reason})
            self.assertEqual(self.post('/trends/config'), {'configured': False, 'basis': 'keyword_need',
                             'model': '', 'disabled': reason + '，关键词已保存', 'kdConfigured': False})
            needs = {**req, 'context': {'url': 'https://trends.google.com/explore', 'seed': 'fixture seed'}}
            self.assertEqual(self.post('/trends/needs', needs), {'error': reason + '，关键词已保存'})
            self.assertEqual(self.post('/trends/kd', req), {'error': reason + '，关键词已保存', 'kind': 'config',
                             'receipts': [], 'sharedReceipts': [], 'costState': 'none', 'cost': 0})
            self.assertEqual(self.settings('save', {'provider': 'typesafe', 'rev': 0, 'enabled': True,
                             'key': 'new-fixture-key'}, status=409), {'error': 'file_invalid', 'message': reason})
            model.assert_not_called()
            difficulty.assert_not_called()
        self.assertEqual(self.path.read_bytes(), raw)

    def call_across_save(self, cached, path, req, save_and_call_next):
        entered, release = Event(), Event()
        run = getattr(server, cached)

        def pause_first(*args, **kwargs):
            if not entered.is_set():
                entered.set()
                self.assertTrue(release.wait(5))
            return run(*args, **kwargs)

        with patch.object(server, cached, side_effect=pause_first), ThreadPoolExecutor(1) as pool:
            first = pool.submit(self.post, path, req)
            try:
                self.assertTrue(entered.wait(2))
                save_and_call_next()
            finally:
                release.set()
            return first.result(5)

    def test_names_suggest_captures_gateway_before_cache_miss(self):
        first = {'provider': 'gateway', 'rev': 0, 'enabled': True, 'base': 'https://fixture-a.invalid/v1',
                 'key': 'runtime-gateway-a', 'suggestModel': 'suggest-a'}
        self.settings('save', first)
        path = '/names/suggest'
        request_a = {'keyword': 'fixture A'}

        def save_b_and_dispatch():
            self.settings('save', {**first, 'rev': 1, 'base': 'https://fixture-b.invalid/v1',
                                   'key': 'runtime-gateway-b', 'suggestModel': 'suggest-b'})
            self.assertEqual(self.post(path, {'keyword': 'fixture B'}), {'domains': ['fixtureb.app']})

        def upstream(_url, body, _headers, _timeout):
            domain = 'fixturea.app' if body['model'] == 'suggest-a' else 'fixtureb.app'
            return {'choices': [{'message': {'content': json.dumps([domain])}}]}

        with patch.object(ai, '_post', side_effect=upstream) as post:
            response = self.call_across_save('suggest_cached', path, request_a, save_b_and_dispatch)
            self.assertEqual(response, {'domains': ['fixturea.app']})
            self.assertEqual(self.post(path, request_a), response)
        self.assertEqual([(call.args[0], call.args[1]['model'], call.args[2]['Authorization'])
                          for call in post.call_args_list], [
            ('https://fixture-b.invalid/v1/chat/completions', 'suggest-b', 'Bearer runtime-gateway-b'),
            ('https://fixture-a.invalid/v1/chat/completions', 'suggest-a', 'Bearer runtime-gateway-a'),
        ])

    def test_judge_passes_admitted_key_to_all_cache_miss_workers(self):
        draft = {'provider': 'typesafe', 'rev': 0, 'enabled': True, 'key': 'runtime-typesafe-a'}
        self.settings('save', draft)
        path = '/judge'
        alpha, beta, gamma = 'brand alpha', 'brand beta', 'brand gamma'
        items = {'items': [{'kw': alpha}, {'kw': beta}]}

        def save_b_and_dispatch():
            self.settings('save', {**draft, 'rev': 1, 'key': 'runtime-typesafe-b'})
            got = self.post(path, {'items': [{'kw': gamma}]})
            self.assertEqual(got, {'results': {gamma: {'brand': 'brand', 'stripped': 'gamma'}}})

        def upstream(_url, body, headers, _timeout):
            word = body['state']['keyword'].split()[-1]
            probabilities = {ai.NO_BRAND: 1} if headers['Authorization'].endswith('-a') else {ai.NO_BRAND: 0, word: 1}
            return {'answers': {'debrand': {'probabilities': probabilities}}}

        with patch.object(ai, '_post', side_effect=upstream) as post:
            response = self.call_across_save('judge_cached', path, items, save_b_and_dispatch)
            self.assertEqual(response, {'results': {kw: {'brand': None, 'stripped': None} for kw in (alpha, beta)}})
            self.assertEqual(self.post(path, items), response)
        self.assertCountEqual([(call.args[0], call.args[1]['state']['keyword'], call.args[2]['Authorization'])
                               for call in post.call_args_list], [
            (ai.JEV_URL, alpha, 'Bearer runtime-typesafe-a'),
            (ai.JEV_URL, beta, 'Bearer runtime-typesafe-a'),
            (ai.JEV_URL, gamma, 'Bearer runtime-typesafe-b'),
        ])

    def test_disabled_routes_and_kd_are_independent(self):
        os.environ.update(CCPA_BASE='https://legacy.invalid/v1', CCPA_KEY='runtime-legacy-gateway',
                          TYPESAFE_API_KEY='runtime-legacy-jev', DATAFORSEO_LOGIN='fixture-login',
                          DATAFORSEO_PASSWORD='runtime-legacy-dfs')
        self.settings('save', {'provider': 'gateway', 'rev': 0, 'enabled': False})
        self.settings('save', {'provider': 'typesafe', 'rev': 1, 'enabled': False})
        self.settings('save', {'provider': 'dataforseo', 'rev': 2, 'enabled': True,
                               'login': 'fixture-login', 'password': 'selected-password'})
        req = {'items': [{'kw': 'fixture word'}]}
        reply = {'status_code': 20000, 'cost': 0, 'tasks': [{'status_code': 20000, 'result': [
            {'location_code': 2840, 'language_code': 'en', 'items': [{'keyword': 'fixture word', 'keyword_difficulty': 0}]}]}]}
        with patch.object(ai, '_post') as model, patch.object(kd, '_post', return_value=reply) as difficulty:
            self.assertEqual(self.post('/names/suggest', {'keyword': 'new word'}),
                             {'domains': [], 'disabled': '模型网关已在设置中停用'})
            self.assertEqual(self.post('/judge', req), {'results': {}, 'disabled': 'TypeSafe 已在设置中停用'})
            self.assertEqual(self.post('/trends/config')['disabled'], '模型网关已在设置中停用，关键词已保存')
            needs = self.post('/trends/needs', {**req, 'context': {
                'url': 'https://trends.google.com/explore', 'seed': 'fixture seed'}})
            self.assertEqual(needs, {'error': '模型网关已在设置中停用，关键词已保存'})
            self.assertEqual(self.post('/trends/kd', req)['results'][0]['value'], 0)
            self.assertEqual(difficulty.call_args.args[1], ('fixture-login', 'selected-password'))
            self.settings('save', {'provider': 'dataforseo', 'rev': 3, 'enabled': False})
            cached = self.post('/trends/kd', req)
            self.assertEqual(cached['results'][0]['value'], 0)
            disabled = self.post('/trends/kd', {'items': [{'kw': 'not in cache'}]})
            self.assertEqual((disabled['kind'], disabled['error'], disabled['receipts']),
                             ('config', 'DataForSEO 已在设置中停用，关键词已保存', []))
            difficulty.assert_called_once()
            model.assert_not_called()

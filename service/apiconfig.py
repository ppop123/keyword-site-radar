"""可选接口只使用用户在本工具内明确保存并启用的配置。"""
import base64
from datetime import datetime, timezone
from http.client import HTTPException
import ipaddress
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import unicodedata
from urllib.parse import unquote, urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

import runtime

PATH = runtime.DATA_DIR / 'api-config.json'
GATEWAY_DISABLED = '模型网关已在设置中停用'
TYPESAFE_DISABLED = 'TypeSafe 已在设置中停用'
CONFIG_READ_ERRORS = {'model_error': '模型设置无效，请重新填写',
                      'config_error': '设置文件无法读取，可选接口已停用'}
FIELDS = {'gateway': ('base', 'key', 'needsModel', 'suggestModel'),
          'dataforseo': ('login', 'password'), 'typesafe': ('key',), 'ahrefs': ('key',)}
_DATAFORSEO_FLAGS = {'competitorEnabled', 'volumeEnabled'}
MAX_FILE = 16_384
DATAFORSEO_CHECK_URL = 'https://api.dataforseo.com/v3/appendix/user_data'
MAX_CHECK_REPLY = 2_000_000
_cfg_lock = threading.Lock()
ahrefs_lock = threading.Lock()
volume_lock = threading.Lock()
_private_lan = tuple(ipaddress.ip_network(net) for net in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'))


class ConfigError(Exception):
    def __init__(self, code, field=None):
        super().__init__(code)
        self.code = code
        self.field = field


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _controls(value):
    return any(unicodedata.category(char) in ('Cc', 'Cs') for char in value)


def authority(url):
    if not url or any(char in url for char in '?#\\') or _controls(url) or any(char.isspace() for char in url):
        return None
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
        if parts.scheme not in ('http', 'https') or not host or len(host) > 253 or port == 0:
            return None
        if ':' in host:
            if not re.fullmatch(r'\[[0-9a-fA-F:.]+\](?::[0-9]*)?', parts.netloc):
                return None
            host = '[' + ipaddress.IPv6Address(host).compressed + ']'
        elif not re.fullmatch(r'[A-Za-z0-9._-]+(?::[0-9]*)?', parts.netloc):
            return None
        suffix = f':{port}' if port and port != {'http': 80, 'https': 443}[parts.scheme] else ''
        return f'{parts.scheme}://{host}{suffix}'
    except ValueError:
        return None


def _valid_base(value):
    origin = authority(value)
    if not origin or len(value) > 300:
        return False
    host = urlsplit(origin).hostname
    if origin.startswith('https:') or host == 'localhost':
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return addr.is_loopback or any(addr in network for network in _private_lan)


def _contains_key(value, keys):
    return bool(value) and any(key and key in value for key in keys)


def _base_contains_key(base, keys):
    return bool(base) and (_contains_key(base, keys) or _contains_key(unquote(base), keys)
                           or _contains_key(authority(base), keys))


def _valid_field(field, value):
    if not isinstance(value, str) or not value:
        return False
    if field == 'base':
        return _valid_base(value)
    if field == 'key':
        return re.fullmatch(r'[!-~]{1,400}', value) is not None
    if field in ('needsModel', 'suggestModel'):
        return re.fullmatch(r'[A-Za-z0-9._:/@-]{1,100}', value) is not None
    return len(value) <= 200 and not _controls(value)


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError()
    return obj


def _load():
    try:
        with os.fdopen(os.open(PATH, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
            raw = f.read(MAX_FILE + 1)
        if len(raw) > MAX_FILE:
            raise ValueError()
        data = json.loads(raw, object_pairs_hook=_unique_object)
        if (not isinstance(data, dict) or set(data) != {'v', 'rev', 'providers'}
                or type(data['v']) is not int or data['v'] != 1
                or type(data['rev']) is not int or data['rev'] < 0
                or not isinstance(data['providers'], dict)):
            raise ValueError()
        for provider, section in data['providers'].items():
            fields = FIELDS[provider]
            extra = {'keyAuthority'} if provider == 'gateway' else set()
            if provider == 'dataforseo':
                extra = _DATAFORSEO_FLAGS
            if (not isinstance(section, dict) or set(section) - {'enabled', 'savedAt', *fields} - extra
                    or type(section.get('enabled')) is not bool):
                raise ValueError()
            if provider == 'dataforseo' and any(type(section.get(flag, False)) is not bool for flag in extra):
                raise ValueError()
            saved_at = section['savedAt']
            if (not isinstance(saved_at, str) or len(saved_at) > 35
                    or datetime.fromisoformat(saved_at.replace('Z', '+00:00')).tzinfo is None):
                raise ValueError()
            if any(not _valid_field(field, section[field]) for field in fields if field in section):
                raise ValueError()
            if provider == 'gateway' and ('key' in section or 'keyAuthority' in section):
                origin = section.get('keyAuthority')
                if 'key' not in section or not isinstance(origin, str) or authority(origin) != origin:
                    raise ValueError()
        return data
    except FileNotFoundError:
        return {'v': 1, 'rev': 0, 'providers': {}}
    except (OSError, ValueError, KeyError, RecursionError, OverflowError):
        raise ConfigError('file_invalid') from None


def _gateway(section, *, check=False):
    section = section or {}
    enabled = section.get('enabled', False)
    base = section.get('base', '').rstrip('/') or None
    key = section.get('key')
    keys = (key,)
    target = authority(base)
    needs = section.get('needsModel', '')
    suggest = section.get('suggestModel', '')
    if not enabled:
        mode = 'disabled'
    elif _contains_key(needs, keys) or _contains_key(suggest, keys):
        mode = 'model_error'
    elif not (target and key):
        mode = 'missing'
    elif target != section.get('keyAuthority'):
        mode = 'key_renewal'
    else:
        # 用户点测试时可以先获取模型列表，业务请求必须先选定模型。
        mode = 'ready' if check or needs or suggest else 'missing'
    return {'enabled': enabled, 'state': mode, 'base': base, 'key': key if mode == 'ready' else None,
            'baseFrom': 'saved' if base else 'none', 'keyFrom': 'saved' if key else 'none',
            'publicBase': base if target and key and not _base_contains_key(section.get('base'), keys) else '',
            'needs': _public_text(needs, keys),
            'suggest': _public_text(suggest, keys),
            'modelFrom': {field: 'saved' if field in section else 'none'
                          for field in ('needsModel', 'suggestModel')}}


def _dataforseo(section, *, competitors=False, volumes=False):
    section = section or {}
    if competitors and volumes:
        raise ValueError('请分别读取竞对或月量设置')
    flag = 'volumeEnabled' if volumes else 'competitorEnabled' if competitors else 'enabled'
    enabled = section.get(flag, False)
    login, password = section.get('login', ''), section.get('password')
    mode = ('ready' if login and password else 'missing') if enabled else 'disabled'
    return {'enabled': enabled, 'state': mode, 'login': login, 'loginFrom': 'saved' if login else 'none',
            'password': password if mode == 'ready' else None, 'passwordFrom': 'saved' if password else 'none'}


def _key_config(section):
    section = section or {}
    enabled = section.get('enabled', False)
    key = section.get('key')
    mode = ('ready' if key else 'missing') if enabled else 'disabled'
    return {'enabled': enabled, 'state': mode,
            'key': key if enabled else None, 'keyFrom': 'saved' if key else 'none'}


def gateway():
    try:
        section = _load()['providers'].get('gateway')
    except ConfigError:
        return {**_gateway(None), 'state': 'config_error'}
    return _gateway(section)


def dataforseo(*, competitors=False, volumes=False):
    try:
        section = _load()['providers'].get('dataforseo')
    except ConfigError:
        return {**_dataforseo({'enabled': False}), 'state': 'config_error'}
    result = _dataforseo(section, competitors=competitors, volumes=volumes)
    if volumes and result['state']=='ready':
        result['savedAt'] = section['savedAt']
    return result


def typesafe():
    try:
        section = _load()['providers'].get('typesafe')
    except ConfigError:
        return {**_key_config({'enabled': False}), 'state': 'config_error'}
    return _key_config(section)


def ahrefs():
    try:
        return _key_config(_load()['providers'].get('ahrefs'))
    except ConfigError:
        return {**_key_config(None), 'state': 'config_error'}


def _public_text(value, keys):
    return value if value and not _contains_key(value, keys) else ''


def _state(data, resolved=None):
    providers = data['providers']
    result = {'v': 1, 'rev': data['rev']}
    for provider, resolve in (('gateway', _gateway), ('dataforseo', _dataforseo), ('typesafe', _key_config), ('ahrefs', _key_config)):
        section = providers.get(provider)
        conf = resolved[1] if resolved and resolved[0] == provider else resolve(section)
        row = {'enabled': conf['enabled'], 'state': conf['state'], 'override': section is not None}
        if section and 'savedAt' in section:
            row['savedAt'] = section['savedAt']
        if provider in ('gateway', 'typesafe', 'ahrefs'):
            row.update(keySet=conf['keyFrom'] != 'none', keyFrom=conf['keyFrom'])
        if provider == 'gateway':
            base = conf['publicBase']
            row.update(base=base, baseFrom=conf['baseFrom'], needsModel=conf['needs'],
                       suggestModel=conf['suggest'], modelFrom=conf['modelFrom'])
            if conf['base'] and not base:
                row['baseRedacted'] = True
        if provider == 'dataforseo':
            discovery = _dataforseo(section, competitors=True)
            volume = _dataforseo(section, volumes=True)
            row.update(competitorEnabled=discovery['enabled'], competitorState=discovery['state'])
            row.update(volumeEnabled=volume['enabled'], volumeState=volume['state'])
            secret = (section or {}).get('password') or conf['password']
            row.update(login=_public_text(conf['login'], (secret,)), loginFrom=conf['loginFrom'],
                       passwordSet=conf['passwordFrom'] != 'none', passwordFrom=conf['passwordFrom'],
                       fixed={'location': 2840, 'language': 'en'})
        result[provider] = row
    return result


def state():
    try:
        data = _load()
    except ConfigError:
        result = _state({'rev': 0, 'providers': {provider: {'enabled': False} for provider in FIELDS}})
        result['fileError'] = 'file_invalid'
        for provider in FIELDS:
            result[provider].update(state='config_error', override=False)
        result['dataforseo'].update(competitorState='config_error', volumeState='config_error')
        return result
    return _state(data)


def _draft(data, req, *, check=False):
    provider = req.get('provider') if isinstance(req, dict) else None
    if not isinstance(provider, str) or provider not in FIELDS:
        raise ConfigError('invalid', 'provider')
    extra = _DATAFORSEO_FLAGS if provider == 'dataforseo' else set()
    if req.keys() - {'provider', 'rev', 'enabled', *FIELDS[provider]} - extra:
        raise ConfigError('invalid')
    if type(req.get('rev')) is not int or req['rev'] < 0:
        raise ConfigError('invalid', 'rev')
    if type(req.get('enabled')) is not bool:
        raise ConfigError('invalid', 'enabled')
    if req['rev'] != data['rev']:
        raise ConfigError('stale')

    old = data['providers'].get(provider, {})
    section = {**old, 'enabled': req['enabled']}
    for flag in extra & req.keys():
        if type(req[flag]) is not bool:
            raise ConfigError('invalid', flag)
        section[flag] = req[flag]
    for field in FIELDS[provider]:
        if field not in req:
            continue
        value = req[field]
        if value == '':
            if field not in ('key', 'password'):
                section.pop(field, None)
            continue
        if not _valid_field(field, value):
            raise ConfigError('invalid', field)
        section[field] = value.rstrip('/') if field == 'base' else value

    if provider != 'gateway':
        conf = _dataforseo(section) if provider == 'dataforseo' else _key_config(section)
        if provider == 'dataforseo':
            if check and section.get('competitorEnabled'):
                conf = _dataforseo(section, competitors=True)
            elif check and section.get('volumeEnabled'):
                conf = _dataforseo(section, volumes=True)
            secrets = (old.get('password'), section.get('password'))
            if _contains_key(section.get('login'), secrets):
                raise ConfigError('invalid', 'login')
        return provider, section, conf, ()

    keys = {key for key in (old.get('key'), section.get('key')) if key}
    if section['enabled'] or req.get('key') or any(field in req for field in ('base', 'needsModel', 'suggestModel')):
        base = section.get('base')
        if _base_contains_key(req.get('base') or base, keys):
            raise ConfigError('invalid', 'base')
        for field in ('needsModel', 'suggestModel'):
            if _contains_key(section.get(field), keys):
                raise ConfigError('invalid', field)
        origin = authority(base)
        if req.get('key'):
            if not origin:
                raise ConfigError('invalid', 'base')
            section['keyAuthority'] = origin
        elif origin != old.get('keyAuthority'):
            raise ConfigError('key_required', 'key')
    return provider, section, _gateway(section, check=check), keys


def _write(data):
    payload = json.dumps(data).encode('utf-8')
    if len(payload) > MAX_FILE:
        raise ConfigError('save_failed')
    PATH.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix='.api-config-', suffix='.tmp', dir=PATH.parent)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, PATH)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


def save(req):
    if isinstance(req, dict) and req.get('provider') == 'dataforseo':
        # 仅与补量的授权校验及发送互斥，不等待上游返回。
        with volume_lock:
            return _save(req)
    if isinstance(req, dict) and req.get('provider') == 'ahrefs':
        # 避免保存成功后仍有旧密钥请求发出，也不阻塞其他接口的设置。
        if not ahrefs_lock.acquire(blocking=False):
            raise ConfigError('dr_busy')
        try:
            return _save(req)
        finally:
            ahrefs_lock.release()
    return _save(req)


def _save(req):
    with _cfg_lock:
        data = _load()
        try:
            provider, section, conf, _ = _draft(data, req)
            section['savedAt'] = datetime.now(timezone.utc).isoformat()
            candidate = {'v': 1, 'rev': data['rev'] + 1, 'providers': {**data['providers'], provider: section}}
            public = _state(candidate, (provider, conf))
            _write(candidate)
        except (OSError, UnicodeError):
            raise ConfigError('save_failed') from None
        return {'ok': True, 'state': public}


def _probe(provider, url, authorization):
    handlers = [NoRedirect]
    if provider == 'gateway':
        handlers.append(ProxyHandler({}))  # 与网关业务请求一致，本机地址不走代理。
    try:
        request = Request(url, headers={'Authorization': authorization}, method='GET')
        with build_opener(*handlers).open(request, timeout=10) as response:
            raw = response.read(MAX_CHECK_REPLY + 1)
        if len(raw) <= MAX_CHECK_REPLY:
            reply = json.loads(raw)
            if isinstance(reply, dict):
                return reply, None
    except HTTPError as error:
        with error:
            status = error.code
        if 300 <= status < 400:
            return None, {'result': 'redirect_refused'}
        if status in (401, 403):
            return None, {'result': 'auth_failed'}
        if provider == 'gateway' and status in (404, 405, 501):
            return None, {'result': 'unsupported'}
        return None, {'result': 'http_error', 'status': status}
    except URLError as error:
        return None, {'result': 'timeout' if isinstance(error.reason, TimeoutError) else 'unreachable'}
    except TimeoutError:
        return None, {'result': 'timeout'}
    except (OSError, HTTPException):
        return None, {'result': 'unreachable'}
    except (ValueError, RecursionError):
        pass
    return None, {'result': 'invalid_reply'}


def _gateway_reply(reply, keys):
    rows = reply.get('data')
    if not isinstance(rows, list):
        return {'result': 'invalid_reply'}
    models = []
    for row in rows:
        model = row.get('id') if isinstance(row, dict) else None
        if not isinstance(model, str):
            return {'result': 'invalid_reply'}
        if 0 < len(model) <= 100 and not _controls(model) and not _contains_key(model, keys):
            models.append(model)
            if len(models) == 200:
                break
    return {'result': 'ok', 'models': models}


def _dataforseo_reply(reply):
    tasks = reply.get('tasks')
    task = tasks[0] if isinstance(tasks, list) and tasks and isinstance(tasks[0], dict) else {}
    statuses = (reply.get('status_code'), task.get('status_code'))
    if any(type(status) is int and 40100 <= status <= 40199 for status in statuses):
        return {'result': 'auth_failed'}
    results = task.get('result')
    if (all(type(status) is int and status == 20000 for status in statuses)
            and isinstance(results, list) and results
            and all(isinstance(result, dict) and result for result in results)):
        return {'result': 'ok'}
    return {'result': 'invalid_reply'}


def check(req):
    provider, _, conf, keys = _draft(_load(), req, check=True)
    response = {'provider': provider, 'at': datetime.now(timezone.utc).isoformat()}
    if conf['state'] == 'disabled':
        return {**response, 'result': 'disabled'}
    if provider in ('typesafe','ahrefs'):
        key = conf['key']
        local = 'missing' if not key else ('ok' if _valid_field('key', key) else 'invalid')
        return {**response, 'result': 'local_only', 'localCheck': local}
    if provider == 'gateway' and conf['base'] and not _valid_base(conf['base']):
        raise ConfigError('invalid', 'base')
    if conf['state'] != 'ready':
        return {**response, 'result': conf['state']}
    if provider == 'gateway':
        key = conf['key']
        reply, error = _probe(provider, conf['base'] + '/models', 'Bearer ' + key)
        outcome = error if error else _gateway_reply(reply, keys)
    else:
        token = base64.b64encode(f"{conf['login']}:{conf['password']}".encode()).decode()
        reply, error = _probe(provider, DATAFORSEO_CHECK_URL, 'Basic ' + token)
        outcome = error if error else _dataforseo_reply(reply)
    return {**response, **outcome}

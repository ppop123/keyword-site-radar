"""只读 DataForSEO KD；固定美国/英语口径，缓存并保存费用回执。"""
import base64
from concurrent.futures import Future, TimeoutError as FutureTimeout
from datetime import datetime, timezone
import hashlib
from http.client import HTTPException
import json
import math
import os
import socket
import threading
import time
import urllib.error
import urllib.request
from uuid import uuid4
import apiconfig
import runtime

CACHE = runtime.DATA_DIR / 'trends-kd'
LOCATION, LANGUAGE = 2840, 'en'
ENDPOINT = 'https://api.dataforseo.com/v3/dataforseo_labs/google/bulk_keyword_difficulty/live'
WAIT = 60
BOOT_ID = uuid4().hex
MAX_REPLY = 2_000_000
NETWORK_TIMEOUTS = (TimeoutError, socket.timeout)
PAYMENT_MESSAGE = 'DataForSEO 余额不足，已停止 KD 查询'
UNAVAILABLE_MESSAGE = 'DataForSEO 未返回可用结果，关键词已保存，可稍后重试'
_inflight = {}
_inflight_lock = threading.Lock()
_file_lock = threading.Lock()
_last_receipt_ns = 0

class KDError(Exception):
    def __init__(self, message, kind, *, receipts=(), sharedReceipts=(), costState='none', cost=0):
        super().__init__(message)
        self.kind = kind
        self.receipts = list(receipts)
        self.sharedReceipts = list(sharedReceipts)
        self.costState = costState
        self.cost = cost
        self.response = None


def credentials(*, report_disabled=False):
    conf = apiconfig.dataforseo()
    if report_disabled:
        if conf['state'] == 'disabled':
            raise KDError('DataForSEO 已在设置中停用，关键词已保存', 'config')
        if reason := apiconfig.CONFIG_READ_ERRORS.get(conf['state']):
            raise KDError(reason + '，关键词已保存', 'config')
    return (conf['login'], conf['password']) if conf['state'] == 'ready' else None


def _post(body, auth):
    token = base64.b64encode(':'.join(auth).encode()).decode()
    req = urllib.request.Request(ENDPOINT, data=json.dumps(body).encode(),
        headers={'Authorization': 'Basic ' + token, 'Content-Type': 'application/json'})
    try:
        with urllib.request.build_opener(apiconfig.NoRedirect).open(req, timeout=45) as response:
            raw = response.read(MAX_REPLY + 1)
        if len(raw) > MAX_REPLY:
            raise KDError('DataForSEO 返回内容过大，未保存为 KD', 'oversize')
        return json.loads(raw)
    except urllib.error.HTTPError as e:
        reply = None
        try:
            with e:
                raw = e.read(MAX_REPLY + 1)
            if len(raw) <= MAX_REPLY:
                reply = json.loads(raw)
        except (OSError, HTTPException, ValueError, RecursionError):
            pass  # 无法读取费用时保留原 HTTP 错误。
        error = (KDError(PAYMENT_MESSAGE, 'payment_required') if e.code == 402 or _payment_required(reply) else
                 KDError(f'DataForSEO 查询失败（HTTP {e.code}），可稍后重试', 'http'))
        error.response = reply
        raise error from None
    except urllib.error.URLError as e:
        kind = 'timeout' if isinstance(e.reason, NETWORK_TIMEOUTS) else 'transport'
        raise KDError(UNAVAILABLE_MESSAGE, kind) from None
    except NETWORK_TIMEOUTS:
        raise KDError(UNAVAILABLE_MESSAGE, 'timeout') from None
    except (OSError, HTTPException):
        raise KDError(UNAVAILABLE_MESSAGE, 'transport') from None
    except (ValueError, RecursionError):
        raise KDError(UNAVAILABLE_MESSAGE, 'invalid') from None


def _atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(data, allow_nan=False), encoding='utf-8')
    with _file_lock:
        os.replace(temp, path)


def _statuses(reply):
    if not isinstance(reply, dict):
        return ()
    tasks = reply.get('tasks')
    task = tasks[0] if isinstance(tasks, list) and tasks else None
    return tuple(row['status_code'] for row in (reply, task) if isinstance(row, dict) and 'status_code' in row)


def _payment_required(reply):
    return any(type(status) is int and status == 40200 for status in _statuses(reply))


def _check_status(status):
    if type(status) is not int:
        raise ValueError()
    if status != 20000:
        raise KDError(f'DataForSEO 查询未成功（{status}），关键词已保存', 'status')


def _valid_value(value):
    return type(value) is int and 0 <= value <= 100


def _parse(reply, words):
    if _payment_required(reply):
        raise KDError(PAYMENT_MESSAGE, 'payment_required')
    try:
        status = reply['status_code']
        tasks = reply.get('tasks')
        task = tasks[0] if isinstance(tasks, list) and tasks else None
        if any(type(status) is not int for status in _statuses(reply)):
            raise ValueError()
        _check_status(status)
        _check_status(task['status_code'])
        result = task['result'][0]
        if result['location_code'] != LOCATION or result['language_code'] != LANGUAGE:
            raise ValueError()
        items = result['items']
        if items is None and result.get('items_count') == 0:
            items = []
        if not isinstance(items, list):
            raise ValueError()
        requested = set(words)
        by_word = {}
        for row in items:
            key, value = row['keyword'], row['keyword_difficulty']
            if key not in requested or key in by_word or (value is not None and not _valid_value(value)):
                raise ValueError()
            by_word[key] = ('no_data' if value is None else 'value', value)
        return {word: by_word.get(word, ('omitted', None)) for word in words}
    except (KeyError, IndexError, TypeError, ValueError):
        raise KDError('DataForSEO KD 数据格式异常，未保存为成功结果', 'invalid') from None


def target(key):
    digest = hashlib.sha256(json.dumps([LOCATION, LANGUAGE, key]).encode()).hexdigest()
    return CACHE / 'words' / (digest + '.json')


def _read_word(key, invalid_id=None):
    path = target(key)
    try:
        row = json.loads(path.read_text(encoding='utf-8'))
        value, checked = row['value'], row['checkedAt']
        age = time.time() - datetime.fromisoformat(checked).timestamp()
        if ((value is not None and not _valid_value(value)) or row['source'] != 'DataForSEO'
                or row['locationCode'] != LOCATION or row['languageCode'] != LANGUAGE):
            raise ValueError()
        state, receipt = ('no_data_legacy' if value is None else 'value'), None
        if {'key', 'state', 'receipt'}.intersection(row):
            state, receipt = row['state'], row['receipt']
            states = ('no_data', 'omitted') if value is None else ('value',)
            if row['key'] != key or state not in states or not isinstance(receipt, str) or not receipt:
                raise ValueError()
        ttl = 7 * 86400 if state == 'value' else 86400
        if 0 <= age < ttl:
            return {'key': key, 'state': state, 'value': value, 'source': row['source'],
                    'locationCode': row['locationCode'], 'languageCode': row['languageCode'],
                    'checkedAt': checked, 'receipt': receipt}
    except FileNotFoundError:
        pass
    except (ValueError, KeyError, TypeError, OverflowError, RecursionError):
        if invalid_id is not None:
            # 仅持有文件锁的所有者可移走刚校验过的无效文件。
            ns = int(invalid_id)
            while (invalid := path.with_suffix(f'.invalid-{ns}')).exists():
                ns += 1
            path.rename(invalid)
    return None


def _receipt_path():
    global _last_receipt_ns
    with _file_lock:
        ns = max(time.time_ns(), _last_receipt_ns + 1)
        while (path := CACHE / 'receipts' / f'{ns}.json').exists():
            ns += 1
        _last_receipt_ns = ns
        return path


def receipt_state(path, boot_id):
    record = json.loads(path.read_text(encoding='utf-8'))
    outcome = record['outcome']
    if outcome == 'pending' and record['bootId'] != boot_id:
        return 'interrupted_unknown'
    return outcome


def _reported_cost(reply):
    cost = reply.get('cost') if isinstance(reply, dict) else None
    if type(cost) in (int, float) and 0 <= cost <= 100:
        return cost
    return None


def _receipt_response(value):
    if isinstance(value, dict):
        return {key: _receipt_response(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_receipt_response(item) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _now():
    return datetime.fromtimestamp(time.time(), timezone.utc).isoformat()


def _fetch(keys, path, dispatched, account):
    auth = credentials(report_disabled=True)
    if not auth:
        raise KDError('DataForSEO 尚未配置，关键词已保存', 'config')
    receipt = {'bootId': BOOT_ID, 'startedAt': _now(), 'keys': keys,
               'location': LOCATION, 'language': LANGUAGE, 'outcome': 'pending'}
    _atomic(path, receipt)
    account['receipts'].append(path.stem)
    account['costState'] = 'unknown'
    with _inflight_lock:
        dispatched.update(dict.fromkeys(keys, path.stem))
    reply, error = None, None
    try:
        reply = _post([{'keywords': keys, 'location_code': LOCATION, 'language_code': LANGUAGE}], auth)
        scores = _parse(reply, keys)
    except Exception as exc:
        error = exc
        if reply is None and isinstance(exc, KDError):
            reply = exc.response

    outcomes = {'payment_required': 'payment_required', 'timeout': 'timeout_unknown', 'invalid': 'invalid_reply'}
    cost = _reported_cost(reply)
    receipt.update(outcome=outcomes.get(getattr(error, 'kind', None), 'error' if error else 'ok'),
                   checkedAt=_now(), costState='unknown' if cost is None else 'reported',
                   origins=dict.fromkeys(keys, 'fetched'))
    if cost is not None:
        receipt['cost'] = cost
        account['cost'] += cost
    try:
        statuses = _statuses(reply)
        if (receipt['outcome'] != 'invalid_reply' and len(statuses) == 2
                and all(type(status) is int for status in statuses)):
            receipt['response'] = _receipt_response(reply)
        _atomic(path, receipt)
    except (OSError, ValueError, RecursionError) as exc:
        if error is not None:
            raise error from exc
        raise KDError('DataForSEO 回执保存失败，关键词已保存', 'storage') from exc
    account['costState'] = receipt['costState']
    if error is not None:
        raise error
    return scores, receipt['checkedAt']


def _complete_owned(mine, dispatched, records, account):
    try:
        path = _receipt_path()
        missing = []
        for key, future in mine.items():
            with _file_lock:
                row = _read_word(key, path.stem)
            if row is None:
                missing.append(key)
            else:
                records[key] = row
                future.set_result(row)
        if missing:
            scores, checked = _fetch(missing, path, dispatched, account)
            for key, (state, value) in scores.items():
                row = {'key': key, 'state': state, 'value': value, 'source': 'DataForSEO',
                       'locationCode': LOCATION, 'languageCode': LANGUAGE, 'checkedAt': checked,
                       'receipt': path.stem}
                _atomic(target(key), row)
                records[key] = row
                mine[key].set_result(row)
    except BaseException as error:
        for future in mine.values():
            if not future.done():
                future.set_exception(error)
        raise
    finally:
        with _inflight_lock:
            for key, future in mine.items():
                if _inflight.get(key, (None,))[0] is future:
                    del _inflight[key]


def _lookup(keys, account):
    records = {key: row for key in keys if (row := _read_word(key)) is not None}
    mine, theirs, dispatched = {}, {}, {}
    with _inflight_lock:
        for key in keys:
            if key in records:
                continue
            if key in _inflight:
                theirs[key] = _inflight[key]
            else:
                mine[key] = Future()
                _inflight[key] = mine[key], dispatched
    failure = None
    try:
        if mine:
            try:
                _complete_owned(mine, dispatched, records, account)
            except Exception as error:
                failure = error
        deadline = time.monotonic() + WAIT
        for key, (future, _) in theirs.items():
            try:
                try:
                    records[key] = future.result(timeout=max(0, deadline - time.monotonic()))
                except FutureTimeout:
                    if not future.done():
                        raise KDError('等待 DataForSEO KD 超时，关键词已保存，可稍后重试', 'timeout') from None
                    records[key] = future.result(timeout=0)
            except Exception as error:
                # 在同一等待期限内检查所有共享结果，余额不足优先停止补全。
                if failure is None or (isinstance(error, KDError) and error.kind == 'payment_required'):
                    failure = error
        if failure is not None:
            raise failure
        return records
    finally:
        with _inflight_lock:
            account['sharedReceipts'] = list(dict.fromkeys(
                receipts[key] for key, (_, receipts) in theirs.items() if key in receipts))


def lookup(req):
    cached_only = req.get('cachedOnly', False)
    if not isinstance(cached_only, bool):
        raise ValueError('cachedOnly 必须是布尔值')
    items = req.get('items')
    if not isinstance(items, list) or not 1 <= len(items) <= 100:
        raise ValueError('每批需为 1 至 100 个关键词')
    words = []
    for item in items:
        word = item.get('kw') if isinstance(item, dict) else None
        if not isinstance(word, str) or not word.strip() or len(word) > 200:
            raise ValueError('无效关键词，最长 200 个字符')
        words.append(word.strip())
    keys = list(dict.fromkeys(w.lower() for w in words))
    account = {'receipts': [], 'sharedReceipts': [], 'costState': 'none', 'cost': 0}
    try:
        if cached_only:
            records = {key: row for key in keys if (row := _read_word(key)) is not None}
        else:
            records = _lookup(keys, account)
    except KDError as error:
        # Future 内的异常可能有多个等待者，请求账目各自独立。
        raise KDError(str(error), error.kind, **account) from error
    except OSError as error:
        raise KDError('DataForSEO 本机缓存或回执读写失败，关键词已保存', 'storage', **account) from error
    return {'results': [{'kw': word, **records[word.lower()]} for word in words
                        if not cached_only or word.lower() in records], **account}

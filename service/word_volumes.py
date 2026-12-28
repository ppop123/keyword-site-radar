"""新词的美国英语月均搜索量。独立于词库、收藏和会话内导入表。"""
import base64
from contextlib import closing
import datetime
from functools import lru_cache
from http.client import HTTPException, HTTPSConnection
import json
import math
from pathlib import Path
import re
import threading

import apiconfig
from competitor_live import _PRIVATE_QUERY
import words

MARKET = dict(location_code=2840, language_code='en', search_partners=False)
_busy = threading.Lock()
_file = 'word-volumes.json'


def _send(conn, body, config):
    basic = base64.b64encode((config['login']+':'+config['password']).encode()).decode()
    conn.request('POST','/v3/keywords_data/google_ads/search_volume/live',json.dumps([body]).encode(),
                 {'Authorization':'Basic '+basic, 'Content-Type':'application/json'})


def _receive(conn):
    conn.sock.settimeout(45)
    with conn.getresponse() as response:
        if response.status != 200:
            raise ValueError()
        data = response.read(8_000_001)
    if len(data) > 8_000_000:
        raise ValueError()
    return json.loads(data)


@lru_cache(maxsize=1)
def _seed():
    path = Path(__file__).resolve().parents[1]/'extension/seed/webcafe.json'
    return {w['kw'].strip().lower() for w in words._read(path, {})['items']}


def read(root, revision):
    path = root / _file
    current = words._revision(path)
    if current == revision:
        return {}
    values = words._read(path, {}).get('values', {})
    return dict(volumeRevision=current, volumes=[[k, *v] for k, v in values.items() if v is not None])


def cached(root, req):
    try:
        return read(root, req.get('volumeRevision'))
    except (ValueError, OSError, KeyError, TypeError, AttributeError):
        return {'volumeError':'无法读取本机新增词月量'}


def _allowed(key):
    return (0 < len(key) <= 80 and len(key.split()) <= 10 and key not in _seed()
            and re.fullmatch(r"[\w .'-]+", key) and not _PRIVATE_QUERY.search(key))


def _extract(reply, body):
    task, = reply['tasks']
    if reply['status_code'] != 20000 or task['status_code'] != 20000 or not isinstance(task['result'], list):
        raise ValueError()
    if any(task['data'][k] != v for k, v in body.items()):
        raise ValueError()
    values = {}
    allowed = set(body['keywords'])
    for row in task['result']:
        key, n = row['keyword'], row['search_volume']
        if key not in allowed or n is None or row.get('spell') not in (None, '', key):
            continue
        if type(n) is not int or not 0 <= n < 2**53 or any(row[k] != v for k,v in MARKET.items()):
            raise ValueError()
        months = sorted(datetime.date(m['year'], m['month'], 1) for m in row['monthly_searches'])
        if (len(set(months)) != 12 or len(months) != 12 or
                (months[-1].year-months[0].year)*12 + months[-1].month-months[0].month != 11):
            continue
        entry = [n, f'{months[0]:%Y-%m} 至 {months[-1]:%Y-%m}']
        if values.setdefault(key,entry) != entry:
            raise ValueError()
    return values


def fill(root, req):
    config = apiconfig.dataforseo(volumes=True)
    if config['state']=='disabled':
        return {}
    if config['state']!='ready':
        return {'error':'请检查 DataForSEO 月量设置'}
    keys = req.get('keys')
    if not isinstance(keys,list) or not all(words._keyword(k) for k in keys):
        raise ValueError('新增词列表无效')
    # 与标记和同步使用不同的锁。只接受本机镜像内尚未查过的原词。
    with _busy:
        epoch = config['savedAt']
        at = req.get('at')
        active = words.volume_terms(root,at,epoch)
        if active is None:
            return {'error':'词库版本已变化，未提交月量查询'}
        path = root / _file
        saved = words._read(path, {'values':{}, 'receipts':[]})
        values = saved['values']
        pending = list(dict.fromkeys(k.strip().lower() for k in keys if k in active))
        pending = [k for k in pending if k not in values and _allowed(k)]
        if not pending:
            return {}
        result = dict(queried=0, known=0, cost=0)
        for start in range(0, len(pending), 1000):
            config = apiconfig.dataforseo(volumes=True)
            if config.get('savedAt')!=epoch:
                return {**result,'error':'月量设置已变更，停止补查'}
            batch = pending[start:start+1000]
            body = dict(keywords=batch, **MARKET)
            # 发送前原子登记。即使进程中断、回执丢失或月量为空，也不自动重复付费。
            values.update(dict.fromkeys(batch))
            receipt = dict(at=at,count=len(batch),status='pending',cost=None)
            saved['receipts'].append(receipt)
            words._write(path,saved)
            try:
                # 建连和等待回执都不阻塞设置保存。授权复核与发送之间不能切换账号或停用。
                with closing(HTTPSConnection('api.dataforseo.com',timeout=5)) as conn:
                    conn.connect()
                    with apiconfig.volume_lock:
                        config = apiconfig.dataforseo(volumes=True)
                        if config.get('savedAt')!=epoch or words.volume_terms(root,at,epoch) is not active:
                            for key in batch:
                                values.pop(key)
                            saved['receipts'].pop()
                            words._write(path,saved)
                            return {**result,'error':'月量设置或词库已变化，本批未提交'}
                        result['queried'] += len(batch)
                        _send(conn,body,config)
                    reply = _receive(conn)
                charge = reply['cost']
                if type(charge) not in (float,int) or not math.isfinite(charge) or charge<0:
                    raise ValueError()
                receipt['cost'] = charge
                result['cost'] = round(result['cost']+charge,8)
                entries = _extract(reply,body)
            except (ValueError, AttributeError, KeyError, TypeError, OSError, OverflowError, HTTPException, RecursionError):
                receipt['status'] = 'failed'
                words._write(path,saved)
                return {**result,'error':'月量回执异常，已停止。请核对账单，本批不会自动重试。'}
            receipt.update(status='ok',known=len(entries))
            values.update(entries)
            result['known'] += len(entries)
            words._write(path,saved)
        return result

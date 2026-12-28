"""DataForSEO 付费发现。仅用户确认后发起，禁用跳转、并发重复、未知扣费重试。"""
import base64
import datetime as dt
import json
import math
import re
import threading
import urllib.request
from http.client import HTTPException
from urllib.parse import urlsplit

import apiconfig
from site_domains import without_www

_busy = threading.Lock()
EXCLUDE = {'youtube.com','facebook.com','reddit.com','linkedin.com','wikipedia.org','tiktok.com',
           'pinterest.com','instagram.com','quora.com','x.com','google.com','apple.com','github.com',
           'pngtree.com','vecteezy.com','gettyimages.com','medium.com','shutterstock.com','dreamstime.com','alamy.com','istockphoto.com','vectorstock.com',
           'amazon.com','slideshare.net','researchgate.net','123rf.com','producthunt.com','g2.com','capterra.com'}
RANKED = 'dataforseo_labs/google/ranked_keywords/live'
SERP = 'dataforseo_labs/google/serp_competitors/live'
PAIR = 'dataforseo_labs/google/domain_intersection/live'
BULK = 'dataforseo_labs/google/historical_bulk_traffic_estimation/live'
MAX_COST = .50
MAX_QUERIES = 20
MAX_DOMAINS = 70
GENERIC_LABELS = frozenset({'pdf', 'photo', 'image', 'video', 'audio', 'editor', 'tools', 'text', 'ai'})
# 用户输入、首页短语和已有排名词都可能被发到外部查询接口。
_PRIVATE_QUERY = re.compile(
    r"\d(?:[ .+'’\-]*\d){6}|[a-z0-9]{23}|_"
    r"|\b(?:password|passwd|secret|token|bearer|api[ -]?key|access[ -]?key|private[ -]?key)\b"
    r"|\b(?:sk|pk|rk|ghp|github|xox[baprs])-[a-z0-9-]{6,}|\bakia[a-z0-9]{16}\b"
    r"|密码|验证码|密钥")


def request(path, body, credentials):
    basic = base64.b64encode((credentials['login'] + ':' + credentials['password']).encode()).decode()
    req = urllib.request.Request('https://api.dataforseo.com/v3/' + path,
        data=json.dumps([body]).encode(), headers={'Authorization':'Basic '+basic,'Content-Type':'application/json'})
    with urllib.request.build_opener(apiconfig.NoRedirect).open(req, timeout=45) as response:
        raw = response.read(8_000_001)
    if len(raw) > 8_000_000:
        raise ValueError('报表过大')
    return json.loads(raw)


def public_query(text, domain):
    if not isinstance(text, str):
        return ''
    text = ' '.join(text.lower().split())
    if not 2 <= len(text) <= 100 or not re.fullmatch(r"[\w \-+.'’]+", text):
        return ''
    if _PRIVATE_QUERY.search(text) or re.search(r'\b(log ?in|sign in|customer service)\b', text):
        return ''
    domain = without_www(domain)
    label = domain.split('.')[0]
    if domain in text or (label not in GENERIC_LABELS and label.replace('-', '') in re.sub(r'[ -]', '', text)):
        return ''
    return text


def discover(domain, seeds, confirmed=False, *, day=None, credentials=None, site_key=None):
    if confirmed is not True:
        raise ValueError('请先确认本次付费查询')
    credentials = credentials or apiconfig.dataforseo(competitors=True)
    if credentials.get('state') != 'ready':
        raise ValueError('请在设置中填写 DataForSEO 账号并勾选「竞对在线发现」，或使用本地报表')
    if not _busy.acquire(blocking=False):
        raise ValueError('已有发现任务在运行，请勿重复提交')
    try:
        return _run(without_www(domain), seeds, day or dt.date.today(), credentials, site_key or without_www)
    finally:
        _busy.release()


def _run(domain, seeds, day, credentials, site_key):
    result = dict(reports=[], traffic=[], queries=[], warnings=[], cost=0, receipts=[], date=day.isoformat())
    market = {'location_code':2840, 'language_code':'en'}
    gathered = {}
    queries = list(dict.fromkeys(k for s in seeds if (k := public_query(s, domain))))
    def fetch(path, fields, allowance):
        if result['cost'] + allowance > MAX_COST:
            raise ValueError('本次预算已用完，已停止查询')
        # 请求发出后中断，不能假定未扣费。
        paid, result['cost'] = result['cost'], None
        reply = request(path, {**market, **fields}, credentials)
        charge = reply.get('cost')
        if type(charge) not in (float,int) or charge < 0 or not math.isfinite(charge):
            raise ValueError('费用回执缺失，已停止')
        result['cost'] = round(paid+charge, 8)
        result['receipts'].append({'endpoint':path,'cost':charge})
        tasks = reply.get('tasks')
        task = tasks[0] if tasks else {}
        if reply.get('status_code') != 20000 or task.get('status_code') != 20000:
            raise ValueError('DataForSEO 返回错误 '+str(task.get('status_code') or reply.get('status_code')))
        if charge > allowance:
            raise ValueError('本次单项费用超预估，已停止')
        block = (task.get('result') or [{}])[0]
        if block.get('location_code',2840) != 2840 or block.get('language_code','en') != 'en':
            raise ValueError('返回市场与请求不一致')
        return block.get('items') or []

    try:
        own = fetch(RANKED, {'target':domain,'limit':100,'item_types':['organic'],
                             'order_by':['ranked_serp_element.serp_item.rank_group,asc']}, .03)
        ranked = []
        for item in own:
            kw = public_query(item.get('keyword_data',{}).get('keyword'),domain)
            hit = item.get('ranked_serp_element',{}).get('serp_item') or {}
            if kw and hit.get('type') == 'organic' and hit.get('url') and kw not in ranked:
                ranked.append(kw)
        result['rankedCount'] = len(ranked)
        if not ranked:
            result['warnings'].append('本站未查到非品牌排名，继续按已识别的词找同行。' if queries
                                      else '本站暂无可用排名词。请检查公开首页能否访问，再点「重新发现」。')
        requested = list(dict.fromkeys(queries[:8] + ranked + queries[8:]))[:MAX_QUERIES]
        if not requested:
            return result
        positions = fetch(SERP, {'keywords':requested,'item_types':['organic'],'include_subdomains':True,'limit':100}, .03)
        result['queries'] = requested
        for item in positions:
            host = item.get('domain') or ''
            d = site_key(host)
            if not d or d in EXCLUDE or without_www(host).startswith(('stock.','apps.','support.','community.')):
                continue
            for kw, ranks in (item.get('keywords_positions') or {}).items():
                if kw not in requested or not isinstance(ranks, list):
                    continue
                pos = min((x for x in ranks if type(x) is int and x > 0), default=None)
                if pos is None:
                    continue
                by_word = gathered.setdefault(d,{})
                if kw not in by_word or pos < by_word[kw]['position']:
                    by_word[kw] = {'keyword':kw, 'position':pos, 'url':''}
        targets = sorted((d for d in gathered if d != domain),
                         key=lambda d: (-len(gathered[d]), min(r['position'] for r in gathered[d].values())))[:MAX_DOMAINS]
        # 交集端点才提供配对的真实网址。其他搜索词只保留有依据的排名。
        for other in targets[:6]:
            intersections = fetch(PAIR, {'target1':domain, 'target2':other, 'intersections':True,
                                         'item_types':['organic'],'limit':15}, .016)
            for row in intersections:
                kw = public_query(row.get('keyword_data',{}).get('keyword'), domain)
                both = []
                for name, key in ((domain,'first_domain_serp_element'),(other,'second_domain_serp_element')):
                    item = row.get(key) or {}
                    url = urlsplit(item.get('url') or '')
                    pos = item.get('rank_group')
                    if (not kw or item.get('type')!='organic' or type(pos)!=int or pos<1
                            or url.scheme not in ('https','http') or not url.hostname or url.username is not None
                            or url.port not in (None,443 if url.scheme=='https' else 80)
                            or site_key(url.hostname)!=name):
                        break
                    both.append((name, {'keyword':kw, 'position':pos, 'url':url._replace(netloc=url.hostname,query='',fragment='').geturl()}))
                if len(both)==2:
                    for name, hit in both:
                        gathered.setdefault(name,{})[kw] = hit
        if targets:
            # 按完整月比较，不使用当月预估。
            items = fetch(BULK, {'targets':targets,'item_types':['organic']}, .21)
            for item in items:
                # 只对齐 www 别名，不能把子域流量当作整站流量。
                target = item.get('target')
                if not isinstance(target, str):
                    continue
                d = without_www(target)
                if d not in targets:
                    continue
                for point in (item.get('metrics') or {}).get('organic') or []:
                    value = point.get('etv')
                    if type(value) not in (float,int) or value < 0 or not math.isfinite(value):
                        continue
                    month = dt.date(point['year'],point['month'],1)
                    if month < day.replace(day=1):
                        result['traffic'].append({'domain':d,'source':'DataForSEO','country':'US',
                            'month':month.isoformat()[:7],'visits':round(value,3)})
            if not result['traffic']:
                result['warnings'].append('没有取得可比较的整月自然流量。')
        elif requested:
            result['warnings'].append('未发现符合条件的自然结果')
    except (OSError, HTTPException, ValueError, AttributeError, KeyError, TypeError, IndexError, OverflowError) as exc:
        reason = str(exc) if type(exc) is ValueError and str(exc).startswith(('费用','本次','DataForSEO','返回市场','报表')) else '连接中断或返回格式异常'
        result['warnings'].append(reason+'，本轮未完成，未替换已有报表。')
        result['incomplete'] = True
        result['traffic'] = []
        return result
    result['reports'] = [{'source':'DataForSEO','country':'US','date':day.isoformat(),
                          'domain':d,'rows':list(by_word.values())} for d,by_word in gathered.items()]
    return result


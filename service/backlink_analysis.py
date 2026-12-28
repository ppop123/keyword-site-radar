"""本机判定与公开首页线索分开保存。绝不改写观测或用户手动标记。"""
from collections import Counter, deque
import hashlib
import json
import logging
import os
import threading
import time

import backlink_channels as rules
import backlink_discovery as discovery
from site_domains import same_site

FILTER_KEYS = {'analyze', 'autoReusable', 'channelCategory', 'channelAction', 'analysisRevision'}
BATCH = 80
_RECHECK = {'found': 30*86400, 'absent': 7*86400, 'failed': 3600}
# 规则升级后也要使旧分页失效，即使内置入口表未改。
_RULES = hashlib.sha256(json.dumps([2, rules.CHECKED_ON, rules.CATALOG], sort_keys=True).encode()).digest()


def eligible(row, hint):
    return (hint['category'] in (rules.DIRECTORY, rules.LAUNCH, rules.ARTICLE, rules.UNKNOWN, rules.EVENT)
            and hint['action'] == '仅参考' and not hint['entryUrl']
            and (row['sourceHost'] == row['sourceSite'] or
                 (row['sourceHost'] == 'www.' + row['sourceSite'] and same_site(row['sourceHost'], row['sourceSite'])))
            and discovery.eligible_site(row['sourceSite']))


def classify(row):
    return rules.classify(row['sourceSite'],row['sourceUrl'],row['sourceTitle'],row['anchorText'])


def candidate_rows(db, cte, args):
    return db.execute(cte+'''SELECT sourceSite,sourceHost,sourceUrl,sourceTitle,anchorText
                          FROM unique_rows ORDER BY seq DESC,ordinal''', args)


def _probe(site):
    try:
        routes = discovery.discover(site)
        return dict(at=int(time.time()),state='found' if routes else 'absent',routes=routes)
    except (ValueError, OSError, AssertionError, RecursionError):
        return dict(at=int(time.time()), state='failed',routes={})


def _valid(site, info):
    if not (isinstance(info,dict) and type(info.get('at')) is int and 0 < info['at'] <= time.time()
            and info.get('state') in ('found','absent','failed')):
        return False
    if info['state'] != 'found':
        return True
    routes = info.get('routes')
    return (isinstance(routes,dict) and bool(routes)
            and all(label in discovery.LABELS and isinstance(route,dict) and type(route.get('explicit')) is bool
                    and discovery.valid_entry(site,route.get('url')) for label,route in routes.items()))


class Channels:
    def __init__(self, path):
        self.file = path.with_name('backlink-entries.json')
        self.entries = {}
        self.pending = set()
        self.queue = deque()
        self.generation = 0
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.done.set()
        self.warning = ''
        if self.file.is_file():
            try:
                data = json.loads(self.file.read_text(encoding='utf-8'))
                if not isinstance(data,dict):
                    raise ValueError()
                self.entries = {k:v for k,v in data.items() if _valid(k,v)}
            except (OSError, ValueError, RecursionError):
                self.warning = '入口缓存不可读，已保留本机分类。'

    def snapshot(self):
        with self.lock:
            return self.entries, self.pending.copy(), self.warning, self.generation

    def start(self, rows):
        priority = {}
        for row in rows:
            hint = classify(row)
            if eligible(row, hint):
                priority[row['sourceSite']] = min(priority.get(row['sourceSite'], 2),
                    0 if hint['category'] in (rules.DIRECTORY,rules.LAUNCH) else
                    2 if hint['category'] == rules.UNKNOWN else 1)
        with self.lock:
            sites = [s for s in sorted(priority,key=priority.get)
                     if s not in self.pending and not fresh(self.entries.get(s))][:BATCH]
            if sites:
                idle = not self.pending
                self.pending.update(sites)
                self.queue.append(sites)
                self.done.clear()
                if idle:
                    try:
                        threading.Thread(target=self._work,daemon=True).start()
                    except RuntimeError:
                        self.queue.clear()
                        self.pending.clear()
                        self.done.set()
                        raise
            return dict(queued=len(sites),pending=len(self.pending))

    def _work(self):
        # 一个写入者按批次串行提交。只读请求用守护线程，关闭服务不必等所有慢站。
        while True:
            with self.lock:
                sites = self.queue.popleft()
            results = {}
            def check(group, output):
                for site in group:
                    output[site] = _probe(site)
            try:
                workers = [threading.Thread(target=check,args=(sites[i::4],results),daemon=True)
                           for i in range(min(4,len(sites)))]
                for worker in workers:
                    worker.start()
                for worker in workers:
                    worker.join()
                if len(results) != len(sites):
                    raise RuntimeError('入口查找未完成')
                combined = {**self.entries,**results}
                temp = self.file.with_suffix('.json.tmp')
                temp.write_text(json.dumps(combined,ensure_ascii=False),encoding='utf-8')
                os.replace(temp,self.file)
                with self.lock:
                    self.entries, self.warning = combined, ''
            except (RuntimeError, OSError):
                logging.exception('公开首页入口查找失败')
                with self.lock:
                    self.warning = '入口查找或缓存保存失败，外链记录已保留。'
            with self.lock:
                self.pending.difference_update(sites)
                self.generation += 1
                if not self.queue:
                    self.done.set()
                    return


def fresh(info):
    return info and time.time()-info['at'] < _RECHECK[info['state']]


def describe(hint, info):
    status = '入口资料更新于 ' + rules.CHECKED_ON if hint['entryUrl'] else ''
    if info:
        day = time.strftime('%Y-%m-%d', time.localtime(info['at']))
        status = {'failed':'首页访问失败','found':'首页入口待核实','absent':'首页未见明确入口'}[info['state']]+' · '+day
        if info['state']=='found':
            kind = hint['category']
            preferred = {rules.DIRECTORY:'提交线索',rules.LAUNCH:'提交线索',rules.ARTICLE:'投稿线索'}.get(kind)
            routes = info['routes']
            # 没有相符入口时，联系页比用途不符的表单更有参考价值。
            order = (preferred,'联系线索','推广线索',*discovery.LABELS) if preferred else discovery.LABELS
            label = next(k for k in order if k in routes)
            route = routes[label]
            relevant = label==preferred
            action = {'联系线索':'仅参考','推广线索':'评估付费'}.get(label,'有条件再投')
            reason = '来源站首页有此链接。请先确认适用范围、费用和回链要求。'
            if relevant and route['explicit']:
                action = '优先核实'
                reason = '首页按钮和网址都指向与这条外链类型相符的入口。请打开核实投稿范围、费用和回链要求。'
            elif label in ('提交线索','投稿线索') and not relevant and kind!=rules.UNKNOWN:
                action = '仅参考'
                reason = '首页有入口，但用途与当前来源页不同。请先确认站方接受哪种内容。'
            hint = dict(hint,entryUrl=route['url'],entryLabel=label,condition='待核实',
                        action=action, reason=reason)
    return dict(channelCategory=hint['category'],channelAction=hint['action'],channelReason=hint['reason'],
                channelCondition=hint['condition'],entryLabel=hint['entryLabel'],entryUrl=hint['entryUrl'],
                autoReusable=hint['action'] in rules.RECOMMENDED,entryStatus=status)


def analyze(db, channels, req, cte, args, complete_scope=None):
    """在历史去重后、排序分页前做全范围筛选。通过连接局部函数复用原查询的排序、DR4 和导出。"""
    category, action, auto = req.get('channelCategory',''), req.get('channelAction',''), req.get('autoReusable',False)
    if (req.get('analyze') is not True or type(auto) is not bool or category not in ('',*rules.CATEGORIES)
            or action not in ('',*rules.ACTIONS)):
        raise ValueError('外链分析筛选无效')
    entries, pending, warning, generation = channels.snapshot()
    cats, actions = Counter(), Counter()
    available, queued, failed, hits, checked = set(), set(), set(), set(), set()
    selected = {}
    digest = hashlib.sha256(_RULES)
    paused = False
    rows = db.execute(cte+'''SELECT capture,ordinal,state,sourceSite,sourceHost,sourceUrl,sourceTitle,anchorText
                          FROM unique_rows''',args)
    for row in rows:
        if row['state'] != 'complete':
            paused = True
        site = row['sourceSite']
        hint = classify(row)
        info = None
        if eligible(row,hint):
            info = entries.get(site)
            if info:
                checked.add(site)
            if site in pending:
                queued.add(site)
            elif row['state']=='complete' and not fresh(info):
                available.add(site)
            if info and info['state']=='failed':
                failed.add(site)
            if info and info['state']=='found':
                hits.add(site)
        item = describe(hint,info)
        kind, act = item['channelCategory'],item['channelAction']
        cats[kind]+=1
        actions[act]+=1
        if (not category or kind==category) and (not action or action==act) and (not auto or item['autoReusable']):
            selected[row['capture'],row['ordinal']] = item
    if paused and complete_scope:
        for row in candidate_rows(db,*complete_scope):
            site = row['sourceSite']
            if site not in available and not fresh(entries.get(site)) and eligible(row,classify(row)):
                (queued if site in pending else available).add(site)
    # 仅锁定本查询涉及的入口缓存，其他站在后台完成不会影响分页。
    for site in sorted(checked):
        digest.update(json.dumps([site,entries[site]],sort_keys=True).encode())
    revision = digest.hexdigest()
    if 'analysisRevision' in req and req['analysisRevision'] != revision:
        raise ValueError('外链分析已更新，请刷新后重试')
    stats = dict(total=sum(cats.values()),autoCount=sum(actions[a] for a in rules.RECOMMENDED),
                 categoryCounts={k:cats[k] for k in rules.CATEGORIES if cats[k]},
                 actionCounts={a:actions[a] for a in rules.ACTIONS if actions[a]},
                 pending=len(queued),available=len(available),failed=len(failed),discovered=len(hits),
                 revision=revision,warning=warning,batch=BATCH,generation=generation)
    if category or action or auto:
        db.create_function('channel_match',2,lambda c,i: (c,i) in selected)
        cte += ', channel_rows AS (SELECT * FROM unique_rows WHERE channel_match(capture,ordinal)) '
    else:
        cte += ', channel_rows AS (SELECT * FROM unique_rows) '
    return cte,selected,stats


def enrich(db, items, through, selected):
    if not items:
        return
    sites = {item['sourceSite'] for item in items}
    bind = ','.join('?' for site in sites)
    counts = dict(db.execute(f'''SELECT sourceSite, COUNT(DISTINCT c.domain) FROM observations o
      JOIN captures c ON c.id=o.capture WHERE o.rowid<=? AND sourceSite IN ({bind}) GROUP BY sourceSite''',
                             [through,*sites]))
    for item in items:
        item.update(selected[item['capture'],item['ordinal']],peerCount=counts[item['sourceSite']]-1)

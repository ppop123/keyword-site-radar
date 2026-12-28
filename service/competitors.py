"""独立试用版的竞对项目、自然排名证据与完整月流量。仅在本机匹配。"""
from collections import defaultdict
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import tempfile
import threading
from urllib.parse import urlsplit

import competitor_live
import competitor_maps
import competitor_profile
import competitor_clues
import apiconfig
import sem_backlinks
from site_domains import without_www


def text(x, size):
    if not isinstance(x,str) or len(x)>size or any(ord(c)<32 for c in x):
        raise ValueError('字段过长或包含无效字符')
    return x.strip()


def market(code):
    if not isinstance(code,str) or not re.fullmatch('[A-Z]{2}',code):
        raise ValueError('市场请填写两位大写地区代码')
    return code


def keyword(s):
    return ' '.join(text(s,300).lower().split())


def brands(kw, domains):
    compact = re.sub(r'[\W_]+','',kw)
    for domain in domains:
        brand = domain.split('.')[0].replace('-','')
        if len(brand) >= 4 and brand not in competitor_live.GENERIC_LABELS and brand in compact:
            return True
    return False


def unsuitable(url):
    return bool(re.search(r'\.(pdf|jpg|png|webp|gif|zip)$|/(free-photos-vectors|stock-photo|stock-photos|images/search|forum|forums|jobs)/',url.lower()))


def month_num(month):
    return int(month[:4])*12 + int(month[5:7])


def best_trend(entries, today):
    # 同来源、同市场、相邻完整月。允许上一个月的报表尚未发布，明确展示截至月份。
    choices=[]
    for source,series in entries.items():
        hist = sorted(series.get('',{}).items())
        if len(hist)<2 or month_num(str(today))-month_num(hist[-1][0]) not in (1,2):
            continue
        cur=hist[-1]
        last=[cur]
        for row in reversed(hist[:-1]):
            if month_num(last[0][0])-month_num(row[0])!=1:
                break
            last.insert(0,row)
        if len(last)<2:
            continue
        m,v=cur
        before,base=last[-2]
        delta=v-base
        pct=round(100*delta/base,1) if base else None
        up=len(last)>=3 and v>base>last[-3][1] and base>0
        pages=[]
        for page,counts in series.items():
            if page and before in counts and m in counts and counts[m]>counts[before]:
                pages.append(dict(url=page,prev=counts[before],now=counts[m]))
        pages.sort(key=lambda x:x['prev']-x['now'])
        choices.append(dict(source=source,month=m,history=last[-6:],pct=pct,delta=round(delta,3),up=up,pages=pages[:4]))
    return max(choices,key=lambda t:(t['up'],t['month'],len(t['history']),t['source']),default=None)


def rank_terms(data, project, country):
    reports=[r for r in data['reports'].values() if r['domain']==project and r['country']==country]
    latest=max((r['date'] for r in reports),default=None)
    ranked={}
    for report in reports:
        if report['date']!=latest:
            continue
        for kw,(pos,url) in report['rows'].items():
            clean=competitor_live.public_query(kw,project)
            if clean and not unsuitable(url):
                ranked[clean]=min(ranked.get(clean,pos),pos)
    return sorted(ranked,key=ranked.get)[:12]


def discovery_terms(project):
    page=project.get('profile',{}).get('terms',[])
    return list(dict.fromkeys(page + project['seeds'] + project.get('onlineTerms',[])))


def compare(data,*,only_project=None):
    by_market=defaultdict(lambda:defaultdict(dict))
    for item in data['traffic'].values():
        key=(item['country'],item['domain'])
        store=by_market[key][item['source']]
        store.setdefault(item['url'],{})[item['month']]=item['visits']
    today=dt.date.today()
    cutoff=(today-dt.timedelta(days=90)).isoformat()
    def priority(row):
        # 最近 90 天内优先比较双方，历史排名不可挤掉近期的关注词证据。
        return (row['date']>=cutoff,bool(row['mine']),row['date'],bool(row['url']))
    trends={k:best_trend(entries,today) for k,entries in by_market.items()}
    own=set(data['projects'])
    # 同一来源、日期和批次才能对比排名。只按关注词命中时绝不猜本站排名。
    sources=defaultdict(dict)
    for report in data['reports'].values():
        key=(report['country'],report['source'],report['date'],report['batch'])
        # 每个报表目标单独保留。汇总至注册域时按词取最佳排名，子域更新不会清掉主站。
        merged=sources[key].setdefault(report['domain'],{})
        for kw,hit in report['rows'].items():
            old=merged.get(kw)
            if not old or (hit[0],not hit[1])<(old[0],not old[1]):
                merged[kw]=hit
    result=[]
    for project,p in data['projects'].items():
        if only_project is not None and project!=only_project:
            continue
        matches=defaultdict(dict)
        seeds=set(discovery_terms(p))
        # 分开导入双方报表时保留最近可比较的一对。新一期双方都齐了就不用旧词补数。
        paired=set()
        seen=set()
        for (country,source,day,batch),domains in sorted(sources.items(),reverse=True):
            if country!=p['country']:
                continue
            mine=domains.get(project,{})
            wanted=seeds | mine.keys()
            if not wanted:
                continue
            for domain,rows in domains.items():
                if domain in own or domain in competitor_live.EXCLUDE:
                    continue
                context=(source,batch,domain)
                if context in paired or (not mine and context in seen):
                    continue
                seen.add(context)
                if mine:
                    paired.add(context)
                # 已有落地页全是静态附件或素材库时，不用其他缺页关键词把它重新推荐回来。
                known_urls=[u for _,u in rows.values() if u]
                if known_urls and all(unsuitable(u) for u in known_urls):
                    continue
                for kw in wanted & rows.keys():
                    pos,url=rows[kw]
                    if brands(kw,(project,domain)) or unsuitable(url):
                        continue
                    own_pos,own_url=mine.get(kw,(None,''))
                    m=dict(kw=kw,position=pos,url=url,mine=own_pos,ownUrl=own_url,source=source,date=day)
                    old=matches[domain].get(kw)
                    if not old or priority(m)>priority(old):
                        matches[domain][kw]=m
        rows=[]
        for d in sorted((matches.keys()|p['links'].keys())-own):
            link=p['links'].get(d,{})
            items=sorted(matches[d].values(),key=lambda x:(not x['mine'],not x['url'],x['position'],x['kw']))
            shared=sum(bool(x['mine']) for x in items)
            leading=sum(bool(x['mine'] and x['position']<x['mine']) for x in items)
            trend=trends.get((p['country'],d))
            current=any(x['date']>=cutoff for x in items)
            growing=bool(trend and trend['up'] and current)
            # 有共同排名的优先放直接竞对；只有关注词的同类站优先展示已证实的连续增长。
            auto='direct' if shared>=2 else 'growth' if growing else 'direct' if len(items)>=2 else None
            if not link and not auto:
                continue
            rows.append(dict(d=d,group=link.get('group') or auto,status=link.get('status','pending'),
                             manual=link.get('manual',False),qualified=bool(auto),trend=trend,shared=shared,
                             leading=leading,matched=len(items),matches=items[:100]))
        def order(row):
            t=row['trend'] or {}
            if row['group']=='growth':
                return (1,not t.get('up'),-t.get('delta',0),row['d'])
            return (0,-row['shared'],-row['matched'],-row['leading'],row['d'])
        result.append({k:v for k,v in p.items() if k!='links'} |
                      {'rows':sorted(rows,key=order), 'rankTerms':rank_terms(data,project,p['country'])})
    return result


class Store:
    def __init__(self,root,classify):
        self.path=Path(root)/'competitors-v1.json'
        self.classify=classify
        self.lock=threading.RLock()
        self.discovering=set()

    def key(self,raw):
        host=sem_backlinks.host(raw)
        info=self.classify(host)
        if not info or len(host)>253 or not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]+',host):
            raise ValueError('请使用有效的公开域名')
        return info[0]

    def page(self,raw,d):
        if not raw:
            return ''
        u=urlsplit(text(raw,3000))
        if (u.scheme not in ('http','https') or not u.hostname or u.port or u.username is not None or
                '\\' in raw or self.key(u.hostname)!=d):
            raise ValueError('排名网址与域名不一致')
        return u._replace(query='',fragment='').geturl()

    def read(self):
        if not self.path.exists():
            return dict(projects={},reports={},traffic={},known=[],receipts=[])
        return json.loads(self.path.read_text(encoding='utf-8'))

    def save(self,data):
        with tempfile.NamedTemporaryFile(mode='w',dir=self.path.parent,encoding='utf-8',delete=False) as tmp:
            json.dump(data,tmp,ensure_ascii=False,allow_nan=False,separators=(',',':'))
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name,self.path)

    def ingest(self,data,body,batch=''):
        today=dt.date.today().isoformat()
        # 只在收到同一范围的新报表时替换旧别名，保留来源、日期或子域不同的快照。
        aliases=defaultdict(list)
        for old_key,old in data['reports'].items():
            raw=old.get('target')
            if old['batch']!=batch or not raw:
                continue
            # 旧版可能把 www.pages.dev 放在 pages.dev 的位置。以保留下来的站点归属为准。
            site=old['domain']
            normalized=site if site=='www.'+raw else without_www(raw)
            if normalized!=raw:
                aliases[(site,normalized,old['source'],old['country'],old['date'])].append(old_key)
        def index(entry):
            s=text(entry['source'],70)
            if not s:
                raise ValueError('缺少来源')
            return self.key(entry['domain']),s,market(entry['country'])
        for r in body.get('reports',[]):
            d,source,country=index(r)
            day=dt.date.fromisoformat(r['date']).isoformat()
            if day>today:
                raise ValueError('拒绝未来日期的报表')
            rows={}
            for entry in r['rows']:
                kw=keyword(entry['keyword'])
                pos=entry['position']
                if not kw or entry.get('brand'):
                    continue
                if type(pos)!=int or pos<1:
                    raise ValueError('自然排名必须为正整数')
                url=self.page(entry.get('url'),d)
                if kw not in rows or pos<rows[kw][0]:
                    rows[kw]=[pos,url]
            if r.get('id'):
                uid=text(r['id'],120)
                if uid not in data['known']:
                    data['known'].append(uid)
            if not rows:
                continue
            target=without_www(sem_backlinks.host(r['domain']))
            for old_key in aliases.pop((d,target,source,country,day),()):
                data['reports'].pop(old_key)
            key=json.dumps([batch,target,source,country,day])
            # 平台与租户并存时保护旧租户。位置腾出后，重导平台也只留一份报表。
            alternate=json.dumps([batch,target,source,country,day,d])
            if data['reports'].get(key,{}).get('domain',d)!=d:
                key=alternate
            else:
                data['reports'].pop(alternate,None)
            # 早期试用报表只存注册域。仅同日、全部页面明确属于重导子域时替换旧快照。
            if target!=d and not batch:
                for suffix in ([day],[]):
                    old_key=json.dumps([batch,d,source,country,*suffix])
                    old=data['reports'].get(old_key)
                    if (old and 'target' not in old and old['date']==day and old['rows'] and
                            all(url and without_www(sem_backlinks.host(url))==target
                                for _,url in old['rows'].values())):
                        data['reports'].pop(old_key)
            data['reports'][key]=dict(batch=batch,domain=d,target=target,source=source,country=country,date=day,rows=rows)
        for t in body.get('traffic',[]):
            d,source,country=index(t)
            month=t['month']
            if dt.date.fromisoformat(month+'-01').isoformat()[:7]!=month or month>=today[:7]:
                raise ValueError('只接受完整月份的自然流量')
            url=self.page(t.get('url'),d)
            visits=t['visits']
            if type(visits) not in (int,float) or not math.isfinite(visits) or not 0<=visits<1e16:
                raise ValueError('访问量无效')
            data['traffic'][json.dumps([d,source,country,month,url])]=dict(domain=d,source=source,country=country,
                url=url,month=month,visits=visits)

    def discover(self,body):
        if body.get('confirmed') is not True or type(body.get('useAi',False)) is not bool:
            raise ValueError('请确认读取本站公开首页')
        d=self.key(body['domain'])
        with self.lock:
            project=self.read()['projects'][d]
            country=project['country']
            # 报表按注册域合并。识别功能时仍要读用户添加的那个子域。
            homepage=project.get('homepage',d)
            if d in self.discovering:
                raise ValueError('正在识别该站，请稍后刷新')
            self.discovering.add(d)
        try:
            profile=competitor_profile.discover(homepage,use_ai=body.get('useAi',False))
            profile['date']=dt.date.today().isoformat()
            with self.lock:
                data=self.read()
                if data['projects'][d]['country']!=country:
                    raise ValueError('市场已切换，未写入本次识别结果')
                data['projects'][d]['profile']=profile
                self.save(data)
            return {'warning':profile['warning']}
        finally:
            with self.lock:
                self.discovering.discard(d)

    def accept_live(self,project,result):
        with self.lock:
            data=self.read()
            receipt={k:result[k] for k in ('cost','date','warnings','receipts','queries')}
            receipt['project']=project
            data['receipts']=(data['receipts']+[receipt])[-30:]
            if result.get('reports') and not result.get('incomplete'):
                # 校验完再替换。上游已经扣费，即使报表无法导入也要留下回执。
                staged=dict(reports={},traffic={},known=[])
                try:
                    self.ingest(staged,result,project)
                except (ValueError,KeyError,TypeError,AttributeError,OverflowError):
                    receipt['warnings'].append('返回数据未通过校验，已保留原报表和本次费用记录。')
                else:
                    if staged['reports']:
                        data['reports']={k:r for k,r in data['reports'].items() if r['batch']!=project}
                        data['reports'].update(staged['reports'])
                        data['traffic'].update(staged['traffic'])
                        if data['projects'][project]['country']=='US':
                            # 搜索结果里可能只有同行。保留检索词来匹配，不能补写本站排名。
                            data['projects'][project]['onlineTerms']=result['queries']
            self.save(data)
            return receipt

    def _track_many(self,data,body):
        projects=data['projects']
        project=self.key(body.get('project'))
        if project not in projects:
            raise ValueError('站点不存在')
        domains=body.get('domains')
        group=body.get('group')
        if not isinstance(domains,list) or not domains or group not in ('direct','growth'):
            raise ValueError('请选择对标站分组并提供域名列表')
        links=projects[project]['links']
        # 自动推荐可能尚未落盘。按当前报表保留待确认的分组和来源。
        rows=compare(data,only_project=project)[0]['rows']
        existing={row['d']:row for row in rows}
        result=dict(ok=True,added=0,first='',duplicate=0,own=0,tracked=0,ignored=0,invalid=0)
        seen=set()
        for raw in domains:
            try:
                d=self.key(raw)
            except ValueError:
                result['invalid']+=1
                continue
            if d in seen:
                result['duplicate']+=1
                continue
            seen.add(d)
            if d in projects:
                result['own']+=1
                continue
            row=existing.get(d,{})
            if row.get('status') in ('tracked','ignored'):
                result[row['status']]+=1
                continue
            links[d]=dict(status='tracked',group=row.get('group',group),manual=row.get('manual',True))
            result['first']=result['first'] or d
            result['added']+=1
        if result['added']:
            self.save(data)
        return result

    def action(self,op,body):
        if op=='discover':
            return self.discover(body)
        if op=='live':
            with self.lock:
                d=self.key(body['domain'])
                data=self.read()
                projects=data['projects']
                p=projects[d]
                if p['country']!='US':
                    raise ValueError('在线发现当前支持美国，其他市场可导入报表')
            def eligible(host):
                key=(self.classify(host) or (None,))[0]
                return key if key==d or key not in projects else None
            terms=rank_terms(data,d,p['country'])[:6]+discovery_terms(p)
            result=competitor_live.discover(d,terms,body.get('confirmed'),site_key=eligible)
            return self.accept_live(d,result)
        with self.lock:
            data=self.read()
            projects=data['projects']
            if op=='track-many':
                return self._track_many(data,body)
            if op=='state':
                sites=compare(data)
                targets={r['d'] for s in sites for r in s['rows'] if r['status']=='tracked'}
                maps=competitor_maps.summaries(sorted(targets),root=self.path.parent)
                for s in sites:
                    profile=s.get('profile',{})
                    excluded=projects.keys() | competitor_live.EXCLUDE | {r['d'] for r in s['rows']}
                    s['clues']=competitor_clues.find(s['rankTerms']+discovery_terms(s),
                        profile.get('suggestions',[]),excluded,self.key)
                    for row in s['rows']:
                        if row['status']=='tracked':
                            row['map']=maps['items'].get(row['d'])
                conf=apiconfig.gateway()
                return dict(sites=sites,aiReady=bool(conf['state']=='ready' and conf.get('needs')),
                            running=maps['running'],known=data['known'],receipt=(data['receipts'] or [None])[-1],
                            reports=len(data['reports']),months=len(data['traffic']))
            if op=='import':
                self.ingest(data,body)
            elif op in ('add','edit'):
                d=self.key(body['domain'])
                if (d in projects)!=(op=='edit'):
                    raise ValueError('站点已存在' if op=='add' else '站点不存在')
                seeds=body.get('seeds',[])
                if not isinstance(seeds,list) or len(seeds)>100:
                    raise ValueError('最多填写 100 个关注词')
                p=projects.setdefault(d,{'links':{}})
                if op=='add':
                    p['homepage']=sem_backlinks.host(body['domain'])
                country=market(body.get('country','US'))
                if p.get('country')!=country:
                    p.pop('profile',None)
                    p.pop('onlineTerms',None)
                p.update(d=d,name=text(body.get('name',''),70),country=country,
                         seeds=list(dict.fromkeys(k for raw in seeds if (k:=keyword(raw)))))
            elif op in ('mark','scan'):
                d=self.key(body['domain'])
                p=projects[self.key(body['project'])]
                if d in projects:
                    raise ValueError('不能将自己的站加入对标站')
                link=p['links'].get(d,{})
                if op=='scan':
                    if link.get('status')!='tracked' or body.get('confirmed') is not True:
                        raise ValueError('请先加入跟踪并确认更新')
                    return competitor_maps.start([d],root=self.path.parent)
                if body['status'] not in ('pending','tracked','ignored') or body['group'] not in ('direct','growth'):
                    raise ValueError('对标站状态无效')
                p['links'][d]=dict(status=body['status'],group=body['group'],manual=body.get('manual') is True or link.get('manual',False))
            else:
                raise ValueError('不支持的操作')
            self.save(data)
            return {'ok':True, **({'domain':d} if op in ('add','edit','mark') else {})}


"""按来源页识别外链渠道。只读本机规则，不访问来源网站，不写手动标记。"""
import json
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit
from site_domains import same_site

CHECKED_ON = '2026-12-27'
DIRECTORY, LAUNCH, ARTICLE, PRESS, COMPARISON, RANKING, COMMUNITY, EVENT, UNKNOWN = CATEGORIES = (
    '工具目录与软件清单', '产品发布与创业社区', '媒体文章与教程', '通稿分发',
    '同类产品与对比评测', '榜单监测与内容聚合', '用户内容与自建页面', '创作活动与优惠', '待判断')
RECOMMENDED = ('先提交', '联系编辑', '优先核实')
ACTIONS = (*RECOMMENDED, '有条件再投', '评估付费', '仅参考', '暂不投入')


def _catalog():
    # 入口只取随包核对过的公开页面。套餐、说明页和表单用不同按钮文字。
    catalog = json.loads(Path(__file__).with_suffix('.json').read_text(encoding='utf-8'))
    for site, row in catalog.items():
        address = urlsplit(row['entryUrl'])
        if (address.scheme != 'https' or address.netloc not in (site, 'www.' + site)
                or not same_site(address.hostname, site)
                or row['action'] not in ACTIONS or row['category'] not in CATEGORIES):
            raise ValueError(f'外链渠道配置无效：{site}')
    return catalog


CATALOG = _catalog()


def _hint(category, reason, action='仅参考'):
    return dict(category=category, action=action, reason=reason, entryUrl='', entryLabel='', condition='未确认')


def classify(site, source_url, title, anchor):
    """锚文本由发布者控制，不能据此认定来源网站允许投稿。"""
    try:
        parts = urlsplit(source_url)
        host = (parts.hostname or '').lower().rstrip('.')
        site = site.lower().rstrip('.')
        normalized_host = host if host.isascii() else host.encode('idna').decode()
        if (parts.scheme not in ('http', 'https') or not host or not site or parts.username is not None
                or parts.port not in (None, 443 if parts.scheme == 'https' else 80)
                or not (normalized_host == site or
                        (normalized_host.endswith('.' + site) and same_site(normalized_host, site)))):
            raise ValueError
    except ValueError:
        return _hint(UNKNOWN, '来源网址与站点无法匹配，先检查原始记录。', '暂不投入')
    path = unquote(parts.path).casefold()
    page_path = re.sub(r'\.(?:s?html?|xhtml|php\d*|aspx?|jsp)(?=/|$)', '', path)
    heading = title.casefold().strip()
    if re.search(r'^(?:404\b|410 gone|page not found|access denied|页面不存在|访问受限)', heading):
        return _hint(UNKNOWN, '采集到错误页标题，请先核对原页。', '暂不投入')
    # 评论、个人资料和通稿可能与正常的投稿渠道共用同一域名。
    if (re.search(r'/(?:users?|u|profiles?|members?|forum(?:-posts|s)?|comments?|threads?|community)(?:/|$)', page_path)
            or re.match(r'(?:comments?|reply|disqus_thread)(?:$|[-_\d])', unquote(parts.fragment).lower())
            or re.search(r'(?:^|&)(?:replytocom|comment_id)=', parts.query.casefold())
            or heading.startswith('public profile') or site in ('testimonial.to', 'webnode.fi')):
        return _hint(COMMUNITY, '可能是评论、论坛、用户资料或自建页，避免无关留言。', '暂不投入')
    if (re.search(r'/(?:press[-_]?releases?|worldnewswire|globeprwire|globenewswire|prnewswire|businesswire)(?:[-/]|$)', path)
            or site in ('prnewswire.com', 'globenewswire.com', 'businesswire.com')
            or re.search(r'^(?:press release\b|新闻通稿)', heading)):
        return _hint(PRESS, '有新闻通稿或转载特征，先查原始发布方，避免把转载当作独立投稿机会。')
    channel = CATALOG.get(site) if host in (site, 'www.' + site) else None
    # 单页用途优先。标题中描述流量、发布或替代品的字眼，也可能只是文章话题或产品元数据。
    # 同时出现多个栏目名时，最外层栏目更能说明用途，如 /blog/tools/...。
    section = re.search(r'/(?:(?P<media>blog|articles?|posts?|single-post|news|guides?|tutorials?|\d{4}/\d{1,2})'
                        r'|(?P<listing>tools?|ai-tools?|ai-catalog|directory|ai-creation-tools|products?|sites|aiproductdetail\.html)'
                        r'|(?P<launch>launch(?:es)?|prelaunch)|(?P<startup>startups?|showcase))(?:/|$)', path)
    purpose = section.lastgroup if section else None
    media = purpose == 'media'
    listing = purpose == 'listing'
    if (re.search(r'/(?:compare|comparisons?|alternatives?)(?:[-_/]|$)|[-_]vs[-_/]|[-_]alternatives?(?:[-_/]|$)', page_path)
            or re.search(r'\bvs\.?\s|\bcompared\b|对比评测', heading)
            or re.search(r'\b(?:best|top|roundup)\b.*\b\d+ tested\b', heading)):
        if channel and channel['category']==DIRECTORY and channel['action']=='有条件再投' and channel['condition']=='免费':
            return dict(channel, category=COMPARISON, entryLabel='提交产品', action='有条件再投',
                        reason='不能直接提交对比页，只能申请产品收录。' + channel['reason'])
        return _hint(COMPARISON, '可能是竞品比较页，可研究比较维度，是否收录由对方决定。')
    if (re.search(r'/(?:rankings?|traffic|stats|status|hashtag|feeds?|daily|digest)(?:/|$)', path)
            or not media and re.search(r'domain rating|website traffic|traffic & (?:stats|market rank)|tech stack & analysis|流量排名|网站监测|^ai news .+20[0-9]{2}-[0-9]{2}| – telegram$', heading)):
        return _hint(RANKING, '有监测、榜单或聚合特征，先查数据来源，可能由上游自动收录。')
    if (re.search(r'/(?:deals?|offers?|challenges?|events?|coupons?|contests?)(?:/|$)', path)
            or not media and re.search(r'创作挑战|创作大赛|优惠活动', heading)):
        return _hint(EVENT, '适合有真实优惠或创作活动时参考，先核实活动规则和有效期。')
    if channel:
        if channel['category'] != LAUNCH and purpose=='launch':
            return _hint(LAUNCH, '这是产品发布页，尚未确认该站的常规入口是否支持独立发布。')
        if media and channel['category'] != ARTICLE:
            return _hint(ARTICLE, '该站提供产品收录，但这条来自文章，需单独确认投稿方式。')
        if listing and channel['category'] == ARTICLE:
            return _hint(DIRECTORY, '该站有编辑联系方式，未确认能否提交工具条目。')
        return channel.copy()
    if media:
        return _hint(ARTICLE, '可能是媒体文章或教程，可借鉴选题，尚未核实投稿方式。')
    if (purpose in ('launch','startup') or not listing and
            ('product launch' in heading or '产品发布平台' in heading or host.startswith('launches.'))):
        return _hint(LAUNCH, '可能是产品发布社区，先确认是否需要排期、积分或付费。')
    if (listing
            or re.search(r'/(?:best/ai-|[a-z]{2}/ai/)', path)
            or re.search(r'\b(?:ai tools? directory|ai tool overview|software directory|pricing & reviews|ferramentas de ia|i migliori tool ai)|工具导航|ai\s*导航|工具详情', heading)):
        return _hint(DIRECTORY, '有工具目录特征，先查站内是否已有条目，尚未核实提交方式。')
    if re.search(r'\balternatives?(?:\s|$)|替代品', heading):
        return _hint(COMPARISON, '可能是竞品比较页，可研究比较维度，是否收录由对方决定。')
    if (re.search(r'^(?:how (?:to |[a-z])|教程)|实用指南', heading)
            or (len(heading) >= 25 and path.rstrip('/').split('/')[-1].count('-') >= 5)):
        return _hint(ARTICLE, '可能是媒体文章或教程，可借鉴选题，尚未核实投稿方式。')
    return _hint(UNKNOWN, '来源页信息不足，先打开原页确认链接位置和收录条件。')

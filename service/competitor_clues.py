"""用预置快照补充站点线索。线索和排名证据分别返回。"""
from functools import lru_cache
import json
from pathlib import Path
import re


_SEED = Path(__file__).resolve().parent.parent / 'extension' / 'seed'
_SKIP = frozenset('a an the for in of to and with online best free app tools tool ai'.split())


def _tokens(term):
    # 保留词序，避免把 PDF 转图片匹配到图片转 PDF。
    return tuple(t for t in re.findall(r'[a-z0-9]+|[\u4e00-\u9fff]+', term.lower()) if t not in _SKIP)


def _ordered_match(label, tokens):
    start = 0
    for token in tokens:
        found = label.find(token, start)
        if found == -1:
            return False
        start = found + len(token)
    return True


@lru_cache(maxsize=1)
def _index():
    # 只读随包快照。一个任务词可能在同一子域名下出现多次。
    hosted = json.loads((_SEED/'hosted.json').read_text())
    referrals = json.loads((_SEED/'stripe-ref.json').read_text())
    phrases = {}
    for platform in hosted.values():
        for item in platform['items']:
            for term in item['tops']:
                tokens = _tokens(term)
                if len(tokens) >= 2:
                    phrases.setdefault(tokens, []).append((item['d'], term, platform['at']))
    stripe = [(s['d'], s['d'].split('.')[0].replace('-', '')) for s in referrals['items']]
    return phrases, stripe, referrals['at']


def find(terms, suggestions, exclude, site_key):
    matches = {}
    def record(domain, term, source, at=None):
        if not isinstance(domain, str) or not re.fullmatch(r'[a-z0-9.-]+', domain):
            return
        try:
            d = site_key(domain)
        except ValueError:
            return
        if d not in exclude and d not in matches:
            matches[d] = dict(d=d, term=term, source=source, at=at)

    if not terms:
        return []
    try:
        phrases, stripe, stamp = _index()
    except (OSError,ValueError,KeyError,TypeError):
        phrases, stripe, stamp = {}, [], None
    for term in terms:
        tokens = _tokens(term)
        if len(tokens) < 2:
            continue
        for host, query, ts in phrases.get(tokens, ()):
            record(host, query, '托管站', ts)
        # Stripe 只有域名与行业。至少两个有区分度的单词同现才展示。
        if all(len(t)>=3 for t in tokens):
            for host, label in stripe:
                if _ordered_match(label, tokens):
                    record(host, term, 'Stripe 站', stamp)
    for item in suggestions:
        if item['term'] in terms:
            record(item['domain'], item['term'], 'AI')
    return list(matches.values())[:12]

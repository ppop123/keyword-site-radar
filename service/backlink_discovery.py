"""只读来源网站的公开首页。发现的链接只作线索，不自动确认收录或收费条件。"""
from html.parser import HTMLParser
from http.client import HTTPException
import re
from urllib.parse import unquote, urljoin, urlsplit

import competitor_profile as profile


def eligible_site(site):
    """不解析 DNS。真正连接前由 sitemap 再检查并固定所有候选公网地址。"""
    return bool(profile._public_name(site) and not site.endswith((".arpa", ".lan", ".home", ".corp")))


def valid_entry(site, url):
    if not eligible_site(site) or not isinstance(url, str):
        return False
    try:
        if not profile._same_site(url, site) or "?" in url or "#" in url:
            return False
        raw_path = urlsplit(url).path
        path = unquote(raw_path, errors="strict")
    except ValueError:
        return False
    return bool(re.fullmatch(r"/(?:[\w.-]{1,80}/){0,5}[\w.-]{1,80}/?", path)
                and not re.search(r"(?i)/(?:\.{1,2}|redirect|out|go|callback|api|logout|delete)(?:/|$)", path)
                and not re.search(r"(?i)%2f|[a-z0-9]{30}", raw_path))


# 按入口用途排序。只访问首页，无法从首页的用词推断是否免费或一定接受投稿。
_LABELS = (
    ("提交线索", r"(?:submit|add|list|suggest|launch) (?:a |an |your )?(?:ai )?"
                  r"(?:tool|product|app|software|site|website|startup|listing)(?: for free)?|(?:提交|收录|推荐)(?:网站|工具|产品|应用|网址)"),
    ("投稿线索", r"write for us|guest (?:post|article|blogging)|contribute|submit (?:an? )?(?:article|story|guest post)|(?:我要|欢迎)?投稿(?:须知|指南)?"),
    ("推广线索", r"advertis(?:e|ing)(?: with us)?|sponsor(?:ship|ships)?|promote(?: your (?:tool|product))?|广告合作|商务合作"),
    ("联系线索", r"contact(?: us)?|get in touch|联系我们"),
)
_SKIP = {"script", "style", "noscript", "template", "iframe", "object", "form", "textarea", "select"}
LABELS = tuple(label for label, _ in _LABELS)


def _ambiguous_path(href):
    # urljoin 可能压缩重复斜线或先消掉编码点段。解析前跳过有歧义的路径。
    path = urlsplit(href).path
    return ('//' in path or bool(re.search(r'(?i)%(?:2f|5c)',path))
            or any('%' in part and unquote(part) in ('.','..') for part in path.split('/')))


def _label(url, text):
    path = unquote(urlsplit(url).path).rstrip("/").lower()
    slug = path.rsplit("/", 1)[-1].replace("-", " ").replace("_", " ")
    text = " ".join(text.lower().split()).strip(" +›→↗")
    if re.search(r"\b(?:comments?|feedback|bugs?|support|report|reviews?|tickets?)\b|评论|反馈|举报", text + " " + path):
        return None
    if re.search(r"\b(?:sponsored|sponsorship|advertise)\b|付费|广告", text):
        return 2, False
    paid = re.search(r"(?:^|[/_-])(?:paid|sponsor(?:ed|ship)?|advertis(?:e|ing)|pricing|checkout)(?:$|[/_-])", path)
    for i, (_, pattern) in enumerate(_LABELS):
        by_text = re.fullmatch(pattern, text)
        by_path = re.fullmatch(pattern, slug)
        if by_text or by_path:
            if paid:
                return 2, False
            return i, bool(i < 2 and by_text and (by_path or slug == 'submit'))
    if slug == "submit":
        return (2 if paid else 0), False
    return None


class _Links(HTMLParser):
    def __init__(self, site, base):
        super().__init__()
        self.site, self.base = site, base
        self.stack = []
        self.anchor = None
        self.base_href = None
        self.links = []

    def routes(self):
        # 首个带 href 的 base 作用于整篇文档，包括出现在它之前的链接。
        base = self.base
        if _ambiguous_path(base):
            return {}
        if self.base_href is not None:
            href = self.base_href
            try:
                if (len(href) > 2048 or re.search(r"[\s\\?#\x00-\x1f\x7f]", href) or _ambiguous_path(href)
                        or re.match(r"(?i)^(?:https?:)?//(?:/|$)|^https?:(?!//)", href)):
                    return {}
                base = urljoin(base, href)
                if not profile._same_site(base, self.site) or (
                        urlsplit(base).path not in ("", "/") and not valid_entry(self.site, base)):
                    return {}
            except ValueError:
                return {}
        best = {}
        for href, text in self.links:
            try:
                if _ambiguous_path(href):
                    continue
                url = urljoin(base, href)
            except ValueError:
                continue
            if not valid_entry(self.site, url):
                continue
            match = _label(url, text)
            if match is None:
                continue
            priority, explicit = match
            label = LABELS[priority]
            if label not in best or (explicit and not best[label]['explicit']):
                best[label] = {'url':url, 'explicit':explicit}
        return {label:best[label] for label in LABELS if label in best}

    def handle_starttag(self, tag, attrs):
        if len(self.stack) >= 128:
            raise ValueError("来源首页嵌套过深")
        # 浏览器采用首个同名属性，重复的 href 不得覆盖实际跳转地址。
        a = {k: v or "" for k, v in reversed(attrs)}
        if (tag == "base" and self.base_href is None and "href" in a
                and not any(t in ("template", "noscript", "iframe", "textarea") for t, _ in self.stack)):
            self.base_href = a["href"]
        hidden = (tag in _SKIP or bool(self.stack and self.stack[-1][1]) or "hidden" in a
                  or a.get("aria-hidden") == "true" or "display:none" in "".join(a.get("style", "").lower().split()))
        if tag not in profile._VOID:
            self.stack.append((tag, hidden))
        if hidden:
            return
        href = a.get("href", "")
        if tag == "a":
            self.anchor = None
            if (not href or len(href) > 2048 or re.search(r"[\s\\?#\x00-\x1f\x7f]", href)
                    or re.match(r"(?i)(?:https?:)?///|https?:(?!//)", href)):
                return
            self.anchor = (len(self.stack), href, [], a.get("aria-label", "")[:100])

    def handle_data(self, data):
        if self.anchor and not self.stack[-1][1] and len(self.anchor[2]) < 12:
            self.anchor[2].append(data[:100])

    def handle_endtag(self, tag):
        for i in range(len(self.stack)-1, -1, -1):
            if self.stack[i][0] != tag:
                continue
            del self.stack[i:]
            if self.anchor and self.anchor[0] > i:
                _, href, words, label = self.anchor
                self.anchor = None
                self.links.append((href, " ".join(words).strip() or label))
            break


def discover(site):
    if not eligible_site(site):
        raise ValueError("无效的来源网站")
    try:
        html, base = profile._homepage(site)
        parser = _Links(site, base)
        parser.feed(html)
        parser.close()
    except (OSError, ValueError, HTTPException) as error:
        raise ValueError("未能读取来源网站公开首页") from error
    return parser.routes()

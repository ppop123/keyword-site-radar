"""用标准库发现和读取站点地图，并比较、汇总页面 URL。"""
import gzip
import ipaddress
import re
import socket
import ssl
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zlib
from collections import Counter, deque
from http.client import HTTPConnection, HTTPException
from io import BytesIO
from itertools import zip_longest
from urllib.parse import quote, urljoin, urlsplit
from site_domains import same_site

MAX_BYTES = 50 * 1024 * 1024  # 单个文件（压缩前、解压后都算）最多 50MB，同 sitemap 协议的上限；文件来自第三方
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36")
_LANGUAGES = set("""
aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy
da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz
ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv
mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu
rm rn ro ru rw sa sc sd se sg sh si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty
ug uk ur uz ve vi vo wa wo xh yi yo za zh zu
""".split())


def _http_url(url):
    try:
        parts = urlsplit(url)
        return parts.scheme in ("http", "https") and bool(parts.netloc)
    except ValueError:
        return False


# 网址来自第三方的 sitemap：只访问公网地址（本机服务不该替别人去敲内网，比如 http://192.168.x.x/admin），重定向每一跳都查
_allow_private = False  # 测试用本机的假站点时打开


class ResolutionError(ValueError):
    """域名解析失败，或代理只给出了保留的虚拟地址。"""


def _public_addresses(url):
    parts = urlsplit(url)
    host, port = parts.hostname, parts.port
    if parts.scheme not in ('http', 'https') or not host or parts.username is not None:
        raise ValueError("not a public address")
    for attempt in range(2):
        try:
            infos = socket.getaddrinfo(host, port or (443 if parts.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
            break
        except OSError as exc:
            if attempt:
                raise ResolutionError("DNS lookup failed") from exc
            time.sleep(0.35)
    ips = [ipaddress.ip_address(info[4][0].split("%")[0]) for info in infos]
    if not ips or all(ip in ipaddress.ip_network('198.18.0.0/15') for ip in ips):
        raise ResolutionError("DNS returned no public address")
    if not _allow_private and any(not ip.is_global or ip.is_multicast for ip in ips):
        raise ValueError("not a public address")
    return ips


def public_url(url):
    try:
        _public_addresses(url)
        return True
    except (ValueError, UnicodeError):
        return False


def _request_ip(url, ip, timeout, headers, *, read_timeout):
    """连接刚校验的地址，保留原站 Host 与证书校验，避免连接时重新解析。"""
    parts = urlsplit(url)
    host = parts.hostname
    secure = parts.scheme == 'https'
    port = parts.port or (443 if secure else 80)
    path = quote((parts.path or '/') + ('?' + parts.query if parts.query else ''), safe="/?%:;,@!$&'()*+=-._~")
    proxy = urllib.request.getproxies().get(parts.scheme)
    if proxy and not urllib.request.proxy_bypass(host):
        p = urlsplit(proxy)
        if p.scheme != 'http' or not p.hostname or p.username is not None:
            raise ValueError('unsupported proxy')
        conn = HTTPConnection(p.hostname, p.port or 80, timeout=timeout)
        # HTTP 也经隧道发送原始 Host，防止代理按绝对 URL 中的 IP 改写虚拟主机。
        conn.set_tunnel(str(ip), port)
    else:
        conn = HTTPConnection(str(ip), port, timeout=timeout)
    try:
        conn.connect()
        if secure:
            conn.sock = ssl.create_default_context().wrap_socket(conn.sock, server_hostname=host)
        # 多个地址只平分建连时间，大文件仍使用原来的读取超时。
        conn.sock.settimeout(read_timeout)
        conn.request('GET', path, headers={**headers, 'Host': parts.netloc, 'Connection': 'close'})
        response = conn.getresponse()
        response.url = url.replace(" ", "%20")
        if response.status != 200:
            response.close()
            raise urllib.error.HTTPError(url, response.status, response.reason, response.headers, None)
        return response
    finally:
        # 和 urllib 一样将读端交给调用方，由 with 释放。
        if conn.sock:
            conn.sock.close()
            conn.sock = None


def open_public(url, *, timeout, headers, addresses=None, hops=0):
    """站点地图只在 DNS 异常时复用同主机近期成功的公网地址。逐跳重新校验。"""
    parts = urlsplit(url)
    host = parts.hostname
    eligible = addresses is not None and parts.scheme == 'https' and parts.port in (443, None)
    try:
        unique = dict.fromkeys(_public_addresses(url))
        v4 = [ip for ip in unique if ip.version == 4]
        v6 = [ip for ip in unique if ip.version == 6]
        ips = [ip for pair in zip_longest(v4, v6) for ip in pair if ip is not None]
    except ResolutionError:
        cached = addresses.get(host) if eligible else None
        if not isinstance(cached, dict) or not 0 <= time.time() - cached.get('at', 0) < 7 * 86400:
            raise
        ip = ipaddress.ip_address(cached['ip'])
        if not ip.is_global or ip.is_multicast:
            raise
        ips = [ip]
        eligible = False  # 使用缓存时不延长有效期
    deadline = time.monotonic() + timeout
    for index, ip in enumerate(ips):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("address attempts timed out")
        try:
            response = _request_ip(url, ip, remaining / (len(ips) - index), headers, read_timeout=timeout)
        except urllib.error.HTTPError as exc:
            location = exc.headers.get('Location') if exc.headers else None
            if hops >= 5 or exc.code not in (301, 302, 303, 307, 308) or not location:
                raise
            exc.close()
            target = urljoin(url, location.strip())
            response = open_public(target, timeout=timeout, headers=headers, addresses=addresses, hops=hops + 1)
        except OSError:
            if index + 1 == len(ips):
                raise
            continue
        if eligible:
            addresses[host] = {'ip': str(ip), 'at': int(time.time())}
        return response


def _local_name(tag):
    return tag.rsplit("}", 1)[-1]


def _child_text(element, name):
    for child in element:
        if _local_name(child.tag) == name:
            return (child.text or "").strip() or None
    return None


def _parse(data):
    if data.startswith(b"\x1f\x8b"):
        data = gzip.GzipFile(fileobj=BytesIO(data)).read(MAX_BYTES + 1)  # 解压也封顶，防压缩炸弹；多段和截断照常处理
        if len(data) > MAX_BYTES:
            raise ValueError("too large after gunzip")
    try:
        document = ET.fromstring(data)
    except ET.ParseError:
        text = data.decode("utf-8-sig")
        if text.lstrip().startswith("<"):
            raise
        return False, ((line.strip(), None) for line in text.splitlines())
    kind = _local_name(document.tag)
    if kind not in ("sitemapindex", "urlset"):
        raise ValueError("expected sitemapindex or urlset")
    child_name = "sitemap" if kind == "sitemapindex" else "url"
    entries = (
        (_child_text(child, "loc"), _child_text(child, "lastmod"))
        for child in document if _local_name(child.tag) == child_name
    )
    return kind == "sitemapindex", entries


def collect(domain, *, root=None, max_files=300, max_urls=200_000, timeout=20, delay=0.5, user_agent=UA, addresses=None) -> dict:
    """发现站点地图；文件错误单独记录，达到文件数或页面数上限时标记 truncated。"""
    root = (root if root is not None else f"https://{domain}").rstrip("/")
    result = {"sitemaps": [], "urls": {}, "truncated": False, "errors": []}
    requested = False

    def record_error(url, error):
        result["errors"].append(f"{url}: {type(error).__name__}: {str(error)[:100]}")

    def fetch(url, *, declared=False):
        nonlocal requested
        if requested and delay:
            time.sleep(delay)
        requested = True
        try:
            with open_public(url, timeout=timeout, headers={"User-Agent": user_agent}, addresses=addresses) as response:
                data = response.read(MAX_BYTES + 1)
            if len(data) > MAX_BYTES:
                raise ValueError("too large")
            return data
        except (OSError, ValueError, HTTPException) as error:
            if isinstance(error, urllib.error.HTTPError):
                error.close()
            record_error(('已声明 ' if declared else '') + url, error)
            return None

    robots = fetch(f"{root}/robots.txt")
    starts = []
    if robots is not None:
        for line in robots.decode("utf-8-sig", errors="replace").splitlines():
            match = re.match(r"^\s*Sitemap\s*:\s*(\S+)\s*$", line, re.IGNORECASE)
            if match and _http_url(match[1]):
                starts.append(match[1])
    result['roots'] = sorted(set(starts)) or [f"{root}/sitemap.xml"]
    declared = set(starts)
    pending = deque(starts or [f"{root}/sitemap.xml"])
    fallback = None if starts else f"{root}/sitemap_index.xml"  # /sitemap.xml 一个网址都没读出来才试它
    seen = set()
    while pending or fallback:
        if not pending:
            if result["urls"]:
                break
            result['roots'] = [fallback]
            pending.append(fallback)
            fallback = None
        url = pending.popleft()
        if url in seen or not _http_url(url):
            continue
        if len(seen) >= max_files:
            result["truncated"] = True
            break
        seen.add(url)
        if len(seen) >= max_files:
            result["truncated"] = True
        data = fetch(url, declared=url in declared)
        if data is None:
            continue
        result["sitemaps"].append(url)
        try:
            is_index, entries = _parse(data)
            for loc, lastmod in entries:
                if not loc or not _http_url(loc):
                    continue
                if is_index:
                    declared.add(loc)
                    pending.append(loc)
                elif loc in result["urls"] or len(result["urls"]) < max_urls:
                    result["urls"][loc] = lastmod
                else:
                    result["truncated"] = True
                    break
        except (OSError, ValueError, LookupError, EOFError, ET.ParseError, zlib.error) as error:
            record_error(url, error)
        if result["truncated"] and len(result["urls"]) >= max_urls:
            break  # 网址读满了：剩下的文件不再下载
    return result


def site_pages(urls, domain):
    """只把本站页面算入快照，保留实际的 URL 和更新时间。"""
    def belongs(url):
        try:
            parts = urlsplit(url)
            host = (parts.hostname or '').rstrip('.')
            return (parts.scheme in ("http", "https") and parts.username is None
                    and parts.port in (None, 443 if parts.scheme == "https" else 80)
                    and "\\" not in url and not any(c.isspace() for c in url)
                    and (host == domain or (host.endswith("." + domain) and same_site(host, domain))))
        except ValueError:
            return False
    return {u:m for u,m in urls.items() if belongs(u)}


def diff(prev, cur) -> dict:
    """比较页面集合；仅在两次 lastmod 均已知时报告日期变化。"""
    return {
        "added": sorted(cur.keys() - prev.keys()),
        "removed": sorted(prev.keys() - cur.keys()),
        "relastmod": sorted(url for url in prev.keys() & cur.keys()
                            if prev[url] is not None and cur[url] is not None and prev[url] != cur[url]),
    }


def sections(urls) -> dict:
    """按首层目录与 ISO 639-1 语言前缀统计，单段页面归入首页。"""
    by_section, by_lang = Counter(), Counter()
    for url in urls:
        parts = [part for part in urlsplit(url).path.split("/") if part]
        lang = ""
        if parts:
            candidate = parts[0].lower()
            if re.fullmatch(r"[a-z]{2}(?:-[a-z]{2})?", candidate) and candidate[:2] in _LANGUAGES:
                lang = candidate
                parts = parts[1:]
        section = f"/{parts[0]}/" if len(parts) > 1 else "/"
        by_section[section] += 1
        by_lang[lang] += 1
    return {
        "by_section": sorted(by_section.items(), key=lambda item: (-item[1], item[0])),
        "by_lang": sorted(by_lang.items(), key=lambda item: (-item[1], item[0])),
    }

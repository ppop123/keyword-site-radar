"""本机域名规则。普通 www 别名、报表主机和站点归并键用途各异。"""
from functools import lru_cache
from pathlib import Path

PSL_FILE = Path(__file__).resolve().parents[1] / "data" / "public_suffix_list.dat"

# ---------- 公共后缀表 ----------

NORMAL, WILD, EXC = {}, {}, {}


def _puny(rule):
    out = []
    for label in rule.split("."):
        if label.isascii():
            out.append(label)
        else:
            try:
                out.append(label.encode("idna").decode())
            except UnicodeError:
                return None
    return ".".join(out)


@lru_cache(maxsize=1)
def load_psl():
    private = False
    for line in PSL_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("// ===BEGIN PRIVATE DOMAINS==="):
            private = True
        if not line or line.startswith("//"):
            continue
        rule = line.split()[0].lower()
        table = NORMAL
        if rule.startswith("!"):
            table, rule = EXC, rule[1:]
        elif rule.startswith("*."):
            table, rule = WILD, rule[2:]
        rule = _puny(rule)
        if rule:
            table[rule] = private


def _suffix_len(labels, allow_private):
    """公共后缀占几个标签；没有任何规则匹配返回 0（即不认这个后缀）。"""
    def hit(table, key):
        return key in table and (allow_private or not table[key])
    n = len(labels)
    for i in range(n):
        cand = ".".join(labels[i:])
        if hit(EXC, cand):
            return n - i - 1
        if hit(NORMAL, cand):
            return n - i
        if i + 1 < n and hit(WILD, ".".join(labels[i + 1:])):
            return n - i
    return 0


def classify(host):
    """主机名 → (归并键, 托管平台或 None)；不是合法域名返回 None。

    普通站归并到可注册域名（tools.foo.com → foo.com）。
    托管子域（foo.vercel.app）单独成键，平台写在第二项，不查注册日。
    """
    load_psl()
    host = _puny((host or "").strip().lower().rstrip("."))
    if not host:
        return None
    labels = host.split(".")
    if len(labels) < 2 or any(not x for x in labels):
        return None
    n = _suffix_len(labels, False)
    if n == 0 or n >= len(labels):
        return None
    m = _suffix_len(labels, True)
    if n < m < len(labels):
        return ".".join(labels[-(m + 1):]), ".".join(labels[-m:])
    if m == len(labels) and m > n + 1:
        # 主机名本身就是私有后缀（如 *.oaiusercontent.com 下的 demo.oaiusercontent.com）：
        # 算托管，平台记成它的可注册域名
        return host, ".".join(labels[-(n + 1):])
    return ".".join(labels[-(n + 1):]), None


def same_site(a, b):
    """供已核过主机或子域关系的调用方，额外排除不同托管租户。"""
    return (classify(a) or (None,))[0] == (classify(b) or (None,))[0]


def without_www(host):
    """多次调用结果相同。到独立站名或其他子域为止。"""
    host = host.lower().rstrip('.')
    while host.startswith('www.') and host.count('.') >= 2:
        parent = host[4:]
        if not same_site(host, parent):
            break
        host = parent
    return host

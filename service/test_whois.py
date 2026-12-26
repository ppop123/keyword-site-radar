"""server.py 的 whois 解析和查注册日缓存：不联网（whois 服务器和回答都换成假的），数据库放临时目录。
格式照 10-16 实测的真实回答（.gg / .jp / .tw / .es / .ch），人名地址换成假的。"""
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server

GG = """Domain:
     example.gg

Domain Status:
     Active

Registrar:
     Example Registrar (https://registrar.example)

Relevant dates:
     Registered on 06th August 2024 at 22:05:46.906
     Registry fee due on 06th August each year
"""
JP = """[ JPRS database provides information on network administration. ]
Domain Information: [ドメイン情報]
[Domain Name]                   EXAMPLE.JP
[登録者名]                      テスト 太郎
[Name Server]                   ns1.example.net
[登録年月日]                    2007/08/25
[有効期限]                      2027/08/31
[状態]                          Active
"""
JP_EN = """Domain Information:
[Domain Name]                   EXAMPLE.JP
[Created on]                    2011/03/01
[Expires on]                    2027/03/31
"""
TW = """Domain Name: example.tw
   Domain Status: clientTransferProhibited
   Record expires on 2027-07-20 20:42:13 (UTC+8)
   Record created on 2023-07-20 20:42:13 (UTC+8)
"""
CH = "Requests of this client are not permitted. Please use https://www.nic.ch/whois/ for queries.\n"
STD = "Domain Name: EXAMPLE.COM\nCreation Date: 2015-03-04T10:00:00Z\n"
DE = "Domain: example.de\nStatus: connect\n"
NOMATCH = 'No match for "EXAMPLE-FREE.COM".\n'
LIMIT = "Your connection limit exceeded. Please slow down and try again later.\n"
ODD = "%% something this parser has never seen\n"


def fake_whois(answer):
    return patch.multiple(server, _whois_server=lambda tld: "whois.example", _whois_query=lambda srv, q, timeout=10: answer)


class WhoisParseTests(unittest.TestCase):
    def check(self, answer, want):
        with fake_whois(answer):
            self.assertEqual(server.whois("example.x"), want)

    def test_formats_without_colon(self):
        self.check(GG, ("2024-08-06", "whois"))
        self.check(JP, ("2007-08-25", "whois"))
        self.check(JP_EN, ("2011-03-01", "whois"))
        self.check(TW, ("2023-07-20", "whois"))

    def test_existing_formats_unchanged(self):
        self.check(STD, ("2015-03-04", "whois"))
        self.check(DE, (None, "whois 不公开注册日"))
        self.check(NOMATCH, (None, "whois 无此域名"))

    def test_refused_and_empty_are_answers_not_temporary(self):
        self.check(CH, (None, "whois 不对外开放"))
        self.check("", (None, "whois 回答为空"))
        self.check(ODD, (None, "whois 回答无法识别"))

    def test_rate_limit_is_temporary(self):
        with fake_whois(LIMIT):
            with self.assertRaises(server.Transient):
                server.whois("example.x")


class LookupCacheTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for name, value in (("VAR", Path(self.tmp.name)), ("_db", None)):
            p = patch.object(server, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(lambda: server._db.close() if server._db is not None else None)
        self.calls = []

        def one(d):
            self.calls.append(d)
            return (d, None, "RDAP 不覆盖该后缀；whois 回答无法识别", False), True
        p = patch.object(server, "_one_shared", one)
        p.start()
        self.addCleanup(p.stop)

    def put(self, d, reg, source, days_ago):
        server.cache_put(d, reg, source)
        with server._db_lock:
            server._conn().execute("UPDATE reg SET checked_at=? WHERE domain=?", (int(time.time() - days_ago * 86400), d))
            server._conn().commit()

    def test_settled_answers_are_not_asked_again(self):
        # 有注册日的、注册局明说不公开日期的、whois 不对外开放的：过了 3 天也不再联网问（用户 10-16：有数据的不要再查）
        self.put("dated.com", "2020-01-01", "RDAP", 30)
        self.put("hidden.de", None, "RDAP 不覆盖该后缀；whois 不公开注册日", 30)
        self.put("nodate.eu", None, "RDAP 无注册日；whois 不公开注册日", 30)
        self.put("closed.ch", None, "RDAP 不覆盖该后缀；whois 不对外开放", 30)
        out = server.lookup(["dated.com", "hidden.de", "nodate.eu", "closed.ch"])
        self.assertEqual(self.calls, [])
        self.assertTrue(all(v["cached"] for v in out.values()))

    def test_other_misses_still_expire_after_3_days(self):
        self.put("odd.gg", None, "RDAP 不覆盖该后缀；whois 回答无法识别", 4)
        self.put("fresh.gg", None, "RDAP 不覆盖该后缀；whois 回答无法识别", 1)
        server.lookup(["odd.gg", "fresh.gg"])
        self.assertEqual(self.calls, ["odd.gg"])

    def test_recheck_still_asks_settled_misses(self):
        # 查域名（能不能注册）照旧要重查：不公开日期的域名可能已经过期放出来了
        self.put("hidden.de", None, "RDAP 不覆盖该后缀；whois 不公开注册日", 30)
        server.lookup(["hidden.de"], recheck=True)
        self.assertEqual(self.calls, ["hidden.de"])


if __name__ == "__main__":
    unittest.main()

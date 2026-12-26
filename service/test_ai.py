"""ai.py：Jev 返回格式不对时逐个算没判成、出错信息不带密钥、批量结果按序号对应。不联网（_post 换成假的）"""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ai


def answers(probs=None):
    a = {}
    if probs is not None:
        a["debrand"] = {"type": "choice", "probabilities": probs}
    return {"answers": a}


class JudgeTests(unittest.TestCase):
    def setUp(self):
        p = patch.object(ai, "jev_key", lambda: "test-key")
        p.start()
        self.addCleanup(p.stop)

    def judge(self, resp, kw="google docs to pdf"):
        with patch.object(ai, "_post", lambda *a, **k: resp):
            return ai.judge(kw)

    def test_normal_answer(self):
        resp = answers({"docs to pdf": 0.9, ai.NO_BRAND: 0.05, "google to pdf": 0.05})
        with patch.object(ai, "_post", return_value=resp) as post:
            r = ai.judge("google docs to pdf", "google.com")
        self.assertEqual(r, {"brand": "google", "stripped": "docs to pdf"})
        body = post.call_args.args[1]
        self.assertEqual(set(body["questions"]), {"debrand"})
        self.assertEqual(body["questions"]["debrand"]["instructions"]["top_site"], "google.com")

    def test_one_word_left_is_still_given_and_label_drops_connectors(self):
        r = self.judge(answers({"raindance": 0.95, ai.NO_BRAND: 0.01, "higgsfield": 0.04}), kw="higgsfield raindance")
        self.assertEqual((r["brand"], r["stripped"]), ("higgsfield", "raindance"))
        r = self.judge(answers({"transformar pdf em jpg": 0.9, ai.NO_BRAND: 0.0, "transformar pdf jpg da ilovepdf": 0.1}),
                       kw="transformar pdf em jpg da ilovepdf")
        self.assertEqual((r["brand"], r["stripped"]), ("ilovepdf", "transformar pdf em jpg"))
        r = self.judge(answers({"spil pdf": 0.0, ai.NO_BRAND: 0.6, "pdf": 0.4}), kw="spil pdf")
        self.assertEqual((r["brand"], r["stripped"]), (None, None))

    def test_fewer_than_two_words_need_no_http_call(self):
        for kw in ("pdf", ""):
            with self.subTest(kw=kw), patch.object(ai, "_post") as post:
                self.assertEqual(ai.judge(kw), {"brand": None, "stripped": None})
                post.assert_not_called()

    def test_bad_answers_are_errors_not_results(self):
        for resp in ({}, {"answers": {}}, [], {"answers": None}, {"answers": {"debrand": []}},
                     answers({"docs to pdf": "x"}), answers({"docs to pdf": float("nan")}),
                     answers({"docs to pdf": float("inf")}), answers({"docs to pdf": float("-inf")})):
            with self.subTest(resp=resp), self.assertRaises(ai.AIError):
                self.judge(resp)

    def test_judge_many_keeps_order_and_isolates_failures(self):
        def fake(kw, host=None, *, key):
            if kw == "bad":
                raise ai.AIError("x")
            return {"brand": None, "stripped": None, "host": host}
        with patch.object(ai, "judge", fake):
            got = ai.judge_many([{"kw": "a", "host": "alpha.com"}, {"kw": "bad"}, {"kw": "a", "host": "beta.com"}])
        self.assertEqual([g and g["host"] for g in got], ["alpha.com", None, "beta.com"])

    def test_post_errors_do_not_echo_the_request(self):
        class Opener:
            def open(self, req, timeout):
                raise ValueError("Invalid header value b'Bearer sk-secret\\nX: y'")
        with patch.object(ai.urllib.request, "build_opener", lambda *a: Opener()):
            with self.assertRaises(ai.AIError) as cm:
                ai._post("http://127.0.0.1:1/x", {}, {"Authorization": "Bearer sk-secret"}, 1)
        self.assertEqual(str(cm.exception), "ValueError")


class SuggestDomainsTests(unittest.TestCase):
    def test_only_requested_domain_model_used_even_when_it_fails(self):
        reply = {"choices": [{"message": {"content": '["PDF2JPG.APP", "pdf2jpg.app", "bad domain"]'}}]}
        unusable = {"choices": [{"message": {"content": '["bad domain", "bad--name.app"]'}}]}
        for response, error in ((reply, None), (ai.AIError("HTTP 503"), "HTTP 503"),
                                (unusable, "模型没给出能用的域名")):
            conf = {"state": "ready", "base": "https://gateway.invalid/v1", "key": "test-key",
                    "suggest": "selected-model", "fallback": "different-model"}
            with self.subTest(error=error), patch.object(ai, "_post", side_effect=[response]) as post:
                if error is None:
                    self.assertEqual(ai.suggest_domains("pdf to jpg", conf=conf), ["pdf2jpg.app"])
                else:
                    with self.assertRaises(ai.AIError) as cm:
                        ai.suggest_domains("pdf to jpg", conf=conf)
                    self.assertEqual(str(cm.exception), error)
                post.assert_called_once()
                self.assertEqual(post.call_args.args[1]["model"], "selected-model")


class WordDirectionTests(unittest.TestCase):
    conf = {"state": "ready", "base": "http://example.invalid", "needs": "gpt-test", "key": "mock"}
    words = [{"kw": "abc", "desc": "可能是游戏或工具"}, {"kw": "xyz", "desc": "多义词"}]

    def test_directions(self):
        response = {"choices": [{"message": {"content": '{"1":"保留","0":"游戏"}'}}]}
        with patch.object(ai, "ccpa_settings", return_value=self.conf), patch.object(ai, "_post", return_value=response) as post:
            self.assertEqual(ai.word_directions(self.words), {"results": ["游戏", "保留"]})
            self.assertEqual(post.call_args.args[1]["model"], "gpt-test")
            for bad in ['{"0":"游戏"}', '{"0":"游戏","1":"xxx"}', '[]', 'not json']:
                response["choices"][0]["message"]["content"] = bad
                with self.assertRaises(ai.AIError):
                    ai.word_directions(self.words)

    def test_no_implicit_model(self):
        with patch.object(ai, "ccpa_settings", return_value={**self.conf, "needs": ""}), patch.object(ai, "_post") as post:
            self.assertTrue(ai.word_directions(self.words)["disabled"])
            post.assert_not_called()

    def test_directions_no_network(self):
        with patch.object(ai, "ccpa_settings", return_value={"state": "disabled"}), patch.object(ai, "_post") as post:
            for bad in [None, [], self.words * 11, [{"kw":"x","desc":123}], [{"kw":"a"*200,"desc":"x"}]]:
                with self.assertRaises(ValueError):
                    ai.word_directions(bad)
            self.assertTrue(ai.word_directions(self.words)["disabled"])
            with patch.object(ai, "ccpa_settings", return_value={**self.conf, "needs":"claude-test", "suggest":"grok-4"}):
                self.assertTrue(ai.word_directions(self.words)["disabled"])
            post.assert_not_called()


if __name__ == "__main__":
    unittest.main()

// URL identity: the share and statistics parameters each platform appends must not split one article
// into two identities, while a parameter that carries a content id or a page position must never be
// stripped (two different articles would normalise to one key, and the second is silently dropped).
import assert from "node:assert/strict";
import { test } from "node:test";
import { identityKeyForUrl, normalizeUrl } from "@aihot/backend/lib/url";

const plain = (url: string) => identityKeyForUrl(url);

test("Toutiao and Sina share parameters do not change identity", () => {
  assert.equal(
    plain("https://www.toutiao.com/article/7412345678901234567/?wid=1690000000000&isappinstalled=0&tt_from=weixin"),
    plain("https://www.toutiao.com/article/7412345678901234567/"),
  );
  assert.equal(
    normalizeUrl("https://www.toutiao.com/article/7412345678901234567/?wid=1690000000000&isappinstalled=0&tt_from=weixin"),
    "https://toutiao.com/article/7412345678901234567",
  );
  assert.equal(
    plain("https://news.sina.com.cn/c/2026-11-01/doc-imxya1234567.shtml?subch=onews&from=wap"),
    plain("https://news.sina.com.cn/c/2026-11-01/doc-imxya1234567.shtml"),
  );
});

test("Weibo and Bilibili share parameters are all stripped", () => {
  const weibo = "https://weibo.com/1234567890/ABCdef";
  assert.equal(
    plain(`${weibo}?share_from=weibo&share_source=copy_web&share_medium=android&share_plat=android&share_session_id=abc-123&share_tag=s_i&share_times=1&wfr=spider&timestamp=1690000000&isappinstalled=0`),
    plain(weibo),
  );
  const bilibili = "https://www.bilibili.com/video/BV1xx411c7mD";
  assert.equal(
    plain(`${bilibili}?vd_source=abc&spm_id_from=333.788&from_source=webtop_search&from_spmid=search.search-result.0.0&buvid=XYZ&seid=123&unique_k=abc&share_medium=android&share_plat=android&share_session_id=x&share_tag=s_i&share_times=1&timestamp=169`),
    plain(bilibili),
  );
  assert.equal(normalizeUrl(`${bilibili}?vd_source=abc&unique_k=abc`), "https://bilibili.com/video/BV1xx411c7mD");
});

test("a parameter carrying a content id or a page position survives normalisation", () => {
  // `?id=42&wid=9`: only the share parameter goes; the id still tells two articles apart.
  assert.equal(normalizeUrl("https://example.com/item?id=42&wid=9"), "https://example.com/item?id=42");
  assert.equal(plain("https://example.com/item?id=42&wid=9"), plain("https://example.com/item?id=42"));
  assert.notEqual(plain("https://example.com/item?id=42&wid=9"), plain("https://example.com/item?id=43&wid=9"));
  for (const key of ["id", "p", "aid", "docId", "articleId", "page", "s", "t", "v", "code", "key", "token", "for"]) {
    const url = `https://example.com/read?${key}=7`;
    assert.equal(normalizeUrl(url), url, `${key} must not be treated as tracking`);
  }
  assert.notEqual(plain("https://example.com/read?page=1"), plain("https://example.com/read?page=2"));
});

test("the WeChat branch still keeps only __biz/mid/idx/sn", () => {
  assert.equal(
    normalizeUrl("https://mp.weixin.qq.com/s?__biz=MzA5MTI0&mid=2650000001&idx=1&sn=abcdef0123456789&chksm=1234abcd&scene=21&share_source=timeline#rd"),
    "https://mp.weixin.qq.com/s?__biz=MzA5MTI0&mid=2650000001&idx=1&sn=abcdef0123456789",
  );
  // A different sn is a different article, whatever else is attached.
  assert.notEqual(
    plain("https://mp.weixin.qq.com/s?__biz=MzA5MTI0&mid=2650000001&idx=1&sn=abcdef0123456789"),
    plain("https://mp.weixin.qq.com/s?__biz=MzA5MTI0&mid=2650000001&idx=1&sn=0000000000000000"),
  );
});

test("the older campaign parameters keep working", () => {
  assert.equal(normalizeUrl("https://example.com/post?utm_source=x&utm_campaign=y&utm_medium=z"), "https://example.com/post");
  assert.equal(normalizeUrl("https://example.com/post?spm=1.2.3&ref=abc&gclid=xyz&fbclid=1"), "https://example.com/post");
  // `spm` stays an exact match: `spm_id_from` is listed on its own, not swallowed by a prefix rule.
  assert.equal(normalizeUrl("https://example.com/post?spm_id_from=333.788"), "https://example.com/post");
  assert.equal(plain("https://example.com/post?utm_source=x"), plain("https://example.com/post"));
});

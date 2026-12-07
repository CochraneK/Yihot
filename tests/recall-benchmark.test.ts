// The recall benchmark's pure parts: seed parsing, the Beijing month window, a verdict, and the
// summary. Reading the database is the CLI's job; these run without one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { monthWindow, parseSeed, summarize, verdict, type RecallSeed, type SeedHit } from "../scripts/recall-benchmark.ts";

const seed = (over: Partial<RecallSeed> = {}): RecallSeed => ({
  eventId: "e-1", month: "2026-11", title: "某基金会启动阅读计划", aliases: [], urls: [], must: true, ...over,
});
const hit = (over: Partial<SeedHit> = {}): SeedHit => ({ articleId: "a-1", selected: false, via: "keyword", ...over });

test("parseSeed skips blank lines and comments, and names the line that is wrong", () => {
  const seeds = parseSeed([
    "// 一行一个事件",
    "",
    '{"eventId":"e-1","month":"2026-11","title":"甲","aliases":["甲计划"],"urls":["https://example.invalid/1"],"must":false}',
    "   ",
    '{"eventId":"e-2","month":"2026-12","title":"乙"}',
  ].join("\n"));
  assert.deepEqual(seeds.map((s) => s.eventId), ["e-1", "e-2"]);
  assert.deepEqual(seeds[0], {
    eventId: "e-1", month: "2026-11", title: "甲", aliases: ["甲计划"], urls: ["https://example.invalid/1"], must: false,
  });
  assert.deepEqual([seeds[1]!.aliases, seeds[1]!.urls, seeds[1]!.must], [[], [], true], "omitted fields default");
  for (const [line, text, pattern] of [
    [2, '{"month":"2026-11","title":"甲"}', /line 2: missing eventId/],
    [3, '{"eventId":"e-1","title":"甲"}', /line 3: missing month/],
    [4, '{"eventId":"e-1","month":"2026-11"}', /line 4: missing title/],
    [5, '{"eventId":"e-1","month":"2026-13","title":"甲"}', /line 5: month must be YYYY-MM/],
    [6, "not json", /line 6: not valid JSON/],
  ] as const) {
    const rows = Array.from({ length: line - 1 }, () => "").concat(text);
    assert.throws(() => parseSeed(rows.join("\n")), pattern);
  }
});

test("monthWindow is the Beijing month, half-open", () => {
  const november = monthWindow("2026-11");
  assert.equal(november.start.toISOString(), "2026-10-31T16:00:00.000Z");
  assert.equal(november.end.toISOString(), "2026-11-30T16:00:00.000Z");
  const december = monthWindow("2026-12");
  assert.equal(december.start.toISOString(), "2026-11-30T16:00:00.000Z");
  assert.equal(december.end.toISOString(), "2026-12-31T16:00:00.000Z", "December rolls into the next year");
  assert.equal(monthWindow("2026-02").end.toISOString(), "2026-02-28T16:00:00.000Z");
  for (const bad of ["2026-13", "2026-00", "2026-1", "202611", ""]) assert.throws(() => monthWindow(bad), /month must be YYYY-MM/);
});

test("a URL hit outranks a keyword hit", () => {
  assert.equal(verdict([]), "missing");
  assert.equal(verdict([hit()]), "listed");
  assert.equal(verdict([hit({ selected: true })]), "selected");
  // The seed named the original URL and the site has it: an unrelated keyword match must not decide.
  assert.equal(verdict([hit({ via: "url" }), hit({ articleId: "a-2", selected: true })]), "listed");
  assert.equal(verdict([hit({ via: "url", selected: true }), hit({ articleId: "a-2" })]), "selected");
  // No URL match: keyword hits decide, selected first.
  assert.equal(verdict([hit(), hit({ articleId: "a-2", selected: true })]), "selected");
});

test("summarize counts a seed once and keeps non-must seeds out of the must denominator", () => {
  const results = [
    { seed: seed({ eventId: "e-1" }), verdict: "selected" as const },
    { seed: seed({ eventId: "e-2" }), verdict: "listed" as const },
    { seed: seed({ eventId: "e-3" }), verdict: "missing" as const },
    { seed: seed({ eventId: "e-4", must: false }), verdict: "missing" as const },
  ];
  assert.deepEqual(summarize(results), {
    total: 4, selected: 1, listed: 1, missing: 2, recall: 0.5, selectedRecall: 0.25, mustRecall: 0.6667,
  });
  assert.equal(summarize([]).total, 0);
  assert.equal(summarize([]).mustRecall, null, "no must seed: no must recall to report");
});

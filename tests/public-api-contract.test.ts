// The v1 items contract: a fixed Beijing-day range instead of the rolling window, and the source
// evidence markers (tier, firstParty) that every item now carries.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { queryBinding } from "@aihot/backend/lib/cursor";
import { publishArticle } from "@aihot/backend/publication/publish";
import { buildApp } from "../apps/api/src/app.ts";
import { tag } from "./setup.ts";

const T = tag();
// Each group of items carries its own search token, so one test's rows never reach another's results.
const R = `${T}r`;
const C = `${T}c`;
const SOURCE_T1 = `test-contract-t1-${T}`;
const SOURCE_T2 = `test-contract-t2-${T}`;
const SOURCE_MP = `test-contract-mp-${T}`;
const BODY = `CONTRACT-${T} `.repeat(20);
const app = await buildApp();

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, first_party, site_fulltext, syndicate_fulltext, next_fetch_at)
            VALUES (${SOURCE_T1}, ${`一手来源 ${T}`}, 'rss', 'T1', 'editorial', true, true, true, '2100-01-01'),
                   (${SOURCE_T2}, ${`转载媒体 ${T}`}, 'rss', 'T2', 'editorial', false, true, true, '2100-01-01'),
                   (${SOURCE_MP}, ${`公众号 ${T}`}, 'mp_account', 'EXCLUDE_MP', 'editorial', false, true, true, '2100-01-01')`;
});
after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
});

let n = 0;
/** A published, eligible item on `sourceId`, its timeline pinned to one instant. */
async function item(sourceId: string, timelineAt: Date, token = T): Promise<{ id: string; url: string }> {
  n += 1;
  const url = `https://example.com/${token}-${n}`;
  const { articleId } = await upsertMaterial({
    sourceId, url, title: `契约 ${n} ${token}`,
    bodyText: BODY, bodyHtml: `<p>${BODY}</p>`, bodyStatus: "ok", via: "fetch", publishedAt: timelineAt,
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'policy', ${`标题${n}-${token}`}, ${`SUMMARY-${n}-${token}`}, '理由', 90, true)`;
  // Pin the timeline on the article first: publishing copies it into the public projection.
  await sql`UPDATE articles SET timeline_at = ${timelineAt}, published_at = ${timelineAt} WHERE id = ${articleId}`;
  await publishArticle(articleId, { releasedAt: new Date(Date.now() - 60_000) });
  return { id: articleId, url };
}

async function get(url: string) {
  const res = await app.inject({ method: "GET", url });
  return { status: res.statusCode, body: res.body, json: res.statusCode === 200 ? JSON.parse(res.body) : null };
}

const at = (iso: string) => new Date(iso);
const OCT = "2026-10-15T12:00:00+08:00";
const NOV_EARLY = "2026-11-05T12:00:00+08:00";
const NOV_LATE = "2026-11-20T12:00:00+08:00";
const DEC = "2026-12-02T12:00:00+08:00";
const SEP = "2026-09-10T12:00:00+08:00";
const ids = (body: { items: Array<{ id: string }> }) => body.items.map((i) => i.id);

let octItem = "";
let novEarly = "";
let novLate = "";

test("a fixed range answers only its own Beijing days and echoes the range", async () => {
  octItem = (await item(SOURCE_T1, at(OCT))).id;
  novEarly = (await item(SOURCE_T1, at(NOV_EARLY))).id;
  novLate = (await item(SOURCE_T1, at(NOV_LATE))).id;
  const decItem = (await item(SOURCE_T1, at(DEC))).id;

  const res = await get(`/api/v1/items?mode=all&by=timeline&q=${T}&from=2026-11-01&to=2026-11-30&limit=100`);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(ids(res.json), [novLate, novEarly], "November only");
  assert.ok(!ids(res.json).includes(decItem) && !ids(res.json).includes(octItem));
  assert.equal(res.json.query.window, "range");
  assert.deepEqual([res.json.query.from, res.json.query.to], ["2026-11-01", "2026-11-30"]);
});

test("a query without from/to keeps the rolling window, its response shape and its old cursor binding", async () => {
  const first = (await item(SOURCE_T1, new Date(Date.now() - 3600_000), R)).id;
  const second = (await item(SOURCE_T1, new Date(Date.now() - 7200_000), R)).id;
  const res = await get(`/api/v1/items?mode=all&by=timeline&q=${R}&limit=1`);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(Object.keys(res.json.query).filter((k) => k === "from" || k === "to"), [], "no range keys without a range");
  assert.equal(res.json.query.window, "7d");
  assert.deepEqual(ids(res.json), [first]);

  // A cursor issued before this change carries exactly this binding: the hash input is unchanged.
  const cursor = res.json.page.nextCursor as string;
  const payload = JSON.parse(Buffer.from(cursor.slice("it3.".length), "base64url").toString("utf8"));
  assert.equal(payload.c, queryBinding({ m: "all", w: "7d", b: "timeline", c: null, q: R }));
  const next = await get(`/api/v1/items?mode=all&by=timeline&q=${R}&limit=1&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(next.status, 200, "an old cursor still pages");
  assert.deepEqual(ids(next.json), [second]);
});

test("a range pages with limit=1 without repeats or gaps", async () => {
  const full = await get(`/api/v1/items?mode=all&by=timeline&q=${T}&from=2026-11-01&to=2026-11-30&limit=100`);
  const walked: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const page: string = `/api/v1/items?mode=all&by=timeline&q=${T}&from=2026-11-01&to=2026-11-30&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await get(page);
    assert.equal(res.status, 200, res.body);
    walked.push(...ids(res.json));
    cursor = res.json.page.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(walked, ids(full.json));
  assert.equal(new Set(walked).size, walked.length, "no item twice");
});

test("a range ending in November still sees older items when only `to` is given", async () => {
  const res = await get(`/api/v1/items?mode=all&by=timeline&q=${T}&to=2026-11-30&limit=100`);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(ids(res.json), [novLate, novEarly, octItem], "the lower bound is open, December stays out");
  assert.deepEqual([res.json.query.from, res.json.query.to], [undefined, "2026-11-30"]);
  assert.ok(!("from" in res.json.query), "an end that was not requested has no key");
});

test("a rolling-window cursor is refused by a range query", async () => {
  const res = await get(`/api/v1/items?mode=all&by=timeline&q=${R}&limit=1`);
  const cursor = res.json.page.nextCursor as string;
  const mismatched = await get(`/api/v1/items?mode=all&by=timeline&q=${R}&from=2026-11-01&to=2026-11-30&limit=1&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(mismatched.status, 400);
  assert.equal(JSON.parse(mismatched.body).code, "invalid_cursor");
});

test("range validation rejects contradictory or impossible requests", async () => {
  const rejected: Array<[string, RegExp | null]> = [
    ["?mode=all&window=7d&from=2026-11-01", /window cannot be combined/],
    ["?mode=all&from=2026-11-30&to=2026-11-01", null],
    ["?mode=all&from=2025-12-30&to=2026-12-31", /at most 366 days/],
    ["?mode=all&from=2026-11-31", null],
    ["?mode=all&from=2026-02-30", null],
    ["?mode=all&to=not-a-date", null],
  ];
  for (const [query, pattern] of rejected) {
    const res = await get(`/api/v1/items${query}`);
    assert.equal(res.status, 400, query);
    const problem = JSON.parse(res.body);
    assert.equal(problem.code, "invalid_request", query);
    if (pattern) assert.match(problem.detail, pattern, query);
  }
  // 366 calendar days inclusive is the boundary the limit allows.
  const boundary = await get("/api/v1/items?mode=all&from=2025-12-31&to=2026-12-31");
  assert.equal(boundary.status, 200, boundary.body);
});

test("source evidence markers reach every item, and no internal tier leaks", async () => {
  const firstParty = await item(SOURCE_T1, at(SEP), C);
  const syndicated = await item(SOURCE_T2, at(SEP), C);
  const excluded = await item(SOURCE_MP, at(SEP), C);

  const res = await get(`/api/v1/items?mode=all&by=timeline&q=${C}&from=2026-09-01&to=2026-09-30&limit=100`);
  assert.equal(res.status, 200, res.body);
  const byId = new Map<string, { source: { name: string; firstParty?: boolean; tier?: string | null }; links: { aihot: string; original: string } }>(
    res.json.items.map((i: { id: string }) => [i.id, i]),
  );
  const pick = (id: string) => byId.get(id)!;

  const t1 = pick(firstParty.id);
  assert.deepEqual([t1.source.name, t1.source.firstParty, t1.source.tier], [`一手来源 ${T}`, true, "T1"]);
  assert.equal(t1.links.aihot, `${config.siteUrl}/items/${firstParty.id}`);
  assert.equal(t1.links.original, firstParty.url);

  const t2 = pick(syndicated.id);
  assert.deepEqual([t2.source.name, t2.source.firstParty, t2.source.tier], [`转载媒体 ${T}`, false, "T2"]);
  assert.equal(t2.links.original, syndicated.url);

  const mp = pick(excluded.id);
  assert.equal(mp.source.tier, null, "EXCLUDE_MP is never named in public JSON");
  assert.equal(mp.source.firstParty, false);
  assert.ok(!res.body.includes("EXCLUDE_MP"), "the internal tier string stays inside");
});

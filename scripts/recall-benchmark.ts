// 召回基准：拿人工标注的「事件种子」，量站内到底收进了多少。
//
// `eval-selection.ts` 量的是**单条判断**准不准（这一篇该不该选）；这里量的是**事件召回**：
// 这个月发生的这件事，站内有没有、有没有进精选。种子由人按事件写，一个事件一行，见
// industry/recall.seed.example.jsonl 与 docs/recall-benchmark.md。
//
// 匹配复用站内自己的检索口径（`searchTerms` + `publicMatchCondition`，即 /all 与 v1 q 用的那套），
// 不另写 LIKE：基准要和站点同进同退，站内检索改了，这里量到的数才跟着变。
// 只读：不写库、不调模型、不发网络请求。
//
// node --env-file-if-exists=.env scripts/recall-benchmark.ts --month 2026-11 [--seed .data/recall.jsonl]
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { identityKeyForUrl } from "@aihot/backend/lib/url";
import { listedCondition } from "@aihot/backend/publication/items";
import { publicMatchCondition, searchTerms } from "@aihot/backend/publication/pool";
import { beijingMidnight } from "@aihot/contracts/time";
/** 一个人工标注的事件：这个月这件事，站内应该有。 */
export interface RecallSeed {
  eventId: string;
  /** YYYY-MM，北京日历月。 */
  month: string;
  title: string;
  /** 同一事件在站内的其他叫法（机构名、项目名、简称）；与 title 一起进检索词。 */
  aliases: string[];
  /** 原文地址；命中即认定这个事件被收进来了，优先于关键词命中。 */
  urls: string[];
  /** 必收事件：`mustRecall` 只统计这些。缺省为 true。 */
  must: boolean;
}

export type RecallVerdict = "selected" | "listed" | "missing";

/** 一条命中：哪篇文章，是否精选，靠 URL 还是关键词命中。 */
export interface SeedHit {
  articleId: string;
  selected: boolean;
  via: "url" | "keyword";
}

export interface SeedResult {
  seed: RecallSeed;
  verdict: RecallVerdict;
}

export interface RecallSummary {
  total: number;
  selected: number;
  listed: number;
  missing: number;
  /** 进池率（精选 + 仅进全部）/ 种子数。 */
  recall: number;
  /** 精选率。 */
  selectedRecall: number;
  /** 必收事件的进池率；没有 must 种子时为 null。 */
  mustRecall: number | null;
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** 读种子文件：空行与 `//` 开头的注释跳过；缺字段带着行号报错，不猜。 */
export function parseSeed(text: string): RecallSeed[] {
  const seeds: RecallSeed[] = [];
  text.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//")) return;
    const where = `line ${index + 1}`;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error(`${where}: not valid JSON`);
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`${where}: not a JSON object`);
    for (const key of ["eventId", "month", "title"] as const) {
      if (typeof row[key] !== "string" || !(row[key] as string).trim()) throw new Error(`${where}: missing ${key}`);
    }
    const month = row.month as string;
    if (!MONTH.test(month)) throw new Error(`${where}: month must be YYYY-MM (got "${month}")`);
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
    seeds.push({
      eventId: (row.eventId as string).trim(),
      month,
      title: (row.title as string).trim(),
      aliases: strings(row.aliases),
      urls: strings(row.urls),
      must: row.must !== false,
    });
  });
  return seeds;
}

/** 北京日历月的半开区间：monthWindow("2026-11") → [2026-10-31T16:00:00Z, 2026-11-30T16:00:00Z)。 */
export function monthWindow(month: string): { start: Date; end: Date } {
  const m = MONTH.exec(month);
  if (!m) throw new Error(`month must be YYYY-MM (got "${month}")`);
  const [year, mon] = [Number(m[1]), Number(m[2])];
  const next = mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, "0")}`;
  return { start: beijingMidnight(`${month}-01`), end: beijingMidnight(`${next}-01`) };
}

/**
 * 一条种子的结论。URL 命中优先：种子里给了原文地址且站内有这篇，就以它为准，不再看关键词命中
 * （关键词会带进同一机构的其它稿子）。命中里有精选 → selected；只有普通条目 → listed；没命中 → missing。
 */
export function verdict(hits: SeedHit[]): RecallVerdict {
  const byUrl = hits.filter((h) => h.via === "url");
  const scope = byUrl.length > 0 ? byUrl : hits;
  if (scope.some((h) => h.selected)) return "selected";
  return scope.length > 0 ? "listed" : "missing";
}

const ratio = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 10000) / 10000);

/** 汇总。分母只算实际参与的事件：没标 must 的种子不进 mustRecall 的分母。 */
export function summarize(results: SeedResult[]): RecallSummary {
  const count = (v: RecallVerdict) => results.filter((r) => r.verdict === v).length;
  const selected = count("selected");
  const listed = count("listed");
  const must = results.filter((r) => r.seed.must);
  const mustHit = must.filter((r) => r.verdict !== "missing").length;
  return {
    total: results.length,
    selected,
    listed,
    missing: count("missing"),
    recall: ratio(selected + listed, results.length) ?? 0,
    selectedRecall: ratio(selected, results.length) ?? 0,
    mustRecall: ratio(mustHit, must.length),
  };
}

/** 一条种子在库内的命中，只读公开池（与 v1 mode=all 同一批条目）。 */
async function hitsFor(seed: RecallSeed, window: { start: Date; end: Date }, now: Date): Promise<SeedHit[]> {
  const keys = seed.urls.map((url) => identityKeyForUrl(url)).filter((key): key is string => key !== null);
  const terms = searchTerms([seed.title, ...seed.aliases].join(" "));
  const urlMatch = keys.length
    ? sql`EXISTS (SELECT 1 FROM articles a WHERE a.id = p.article_id AND a.identity_key = ANY(${keys}))`
    : null;
  const keywordMatch = terms.length ? publicMatchCondition(terms) : null;
  if (!urlMatch && !keywordMatch) return [];
  // publicMatchCondition 每段都以 AND 开头，套进 OR 里前面补一个 TRUE。
  const match = urlMatch && keywordMatch
    ? sql`(${urlMatch} OR (TRUE ${keywordMatch}))`
    : (urlMatch ?? sql`(TRUE ${keywordMatch})`);
  const rows = await sql<{ article_id: string; selected: boolean; url_hit: boolean }[]>`
    SELECT p.article_id, p.selected, ${urlMatch ?? sql`false`} AS url_hit
    FROM publications p
    WHERE ${listedCondition(now)} AND p.eligible
      AND coalesce(p.published_at, p.timeline_at) >= ${window.start}
      AND coalesce(p.published_at, p.timeline_at) < ${window.end}
      AND ${match}
    ORDER BY p.selected DESC, coalesce(p.published_at, p.timeline_at) DESC
    LIMIT 20`;
  return rows.map((row) => ({
    articleId: row.article_id,
    selected: row.selected,
    via: row.url_hit ? ("url" as const) : ("keyword" as const),
  }));
}

const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      seed: { type: "string", default: ".data/recall.jsonl" },
      month: { type: "string" },
    },
  });
  // 没有 --all-months：一次只量一个月，避免对着全库跑一遍再读一堆不可比的数。
  if (!values.month) throw new Error("--month YYYY-MM is required (this tool measures one month at a time)");
  const seedPath = values.seed ?? ".data/recall.jsonl";
  const window = monthWindow(values.month);
  const seeds = parseSeed(readFileSync(path.resolve(REPO_ROOT, seedPath), "utf8")).filter((s) => s.month === values.month);
  if (seeds.length === 0) throw new Error(`no seed for ${values.month} in ${seedPath}`);

  const now = new Date();
  const results: SeedResult[] = [];
  for (const seed of seeds) results.push({ seed, verdict: verdict(await hitsFor(seed, window, now)) });
  const summary = summarize(results);

  console.log(`${values.month} 召回基准：种子 ${summary.total} 条（${seedPath}）`);
  console.log(`  精选      ${String(summary.selected).padStart(4)}  ${pct(summary.selectedRecall)}`);
  console.log(`  仅进全部  ${String(summary.listed).padStart(4)}  ${pct(ratio(summary.listed, summary.total))}`);
  console.log(`  缺失      ${String(summary.missing).padStart(4)}`);
  console.log(`召回率 ${pct(summary.recall)} · 必收事件召回 ${pct(summary.mustRecall)}（${results.filter((r) => r.seed.must).length} 条必收）`);
  const missing = results.filter((r) => r.verdict === "missing");
  if (missing.length > 0) {
    console.log("\n缺失事件：");
    for (const { seed } of missing) console.log(`  - ${seed.eventId}  ${seed.title}${seed.must ? "（必收）" : ""}`);
  }
  console.log(JSON.stringify(summary));
  await closeDb();
}

// 只有直接运行时才查库；被测试 import 时只拿纯函数。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

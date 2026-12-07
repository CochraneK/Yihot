# 召回基准：这个月发生的事，站内收进来了吗

## 目的

`scripts/recall-benchmark.ts` 按月回答一个问题：**这个月人工记下的事件，站内有没有、有没有进精选。**
它输出进池率（召回）、精选率和必收事件召回，并列出缺失的事件编号，方便逐条回查是没采到、没判过、还是判成不合格。

## 与 `scripts/eval-selection.ts` 的分工

| | `eval-selection.ts` | `recall-benchmark.ts` |
|---|---|---|
| 单位 | 一条资料 | 一个事件 |
| 问的问题 | 这一篇该不该选，模型判得对不对 | 这个月这件事，站内有没有、有没有进精选 |
| 用什么标 | `gold.decision`：`select` / `reject` / `either` | 事件标题、别名、原文地址 |
| 会调模型吗 | 会（重跑预筛与两次评分，有回执可复用） | 不会，只读库 |
| 输出 | 准确率、混淆矩阵、门槛扫描 | 召回率、精选率、必收召回、缺失清单 |

两者互补：召回掉了（这个事件压根没进来），准确率再高也救不回来；准确率掉了，召回里那些"进池但选错"的条目会看得出来。

## 种子怎么造

每月 **50 条**，人工挑当月真正值得收录的事件（政策发布、机构项目、判决、行业数据），一条一行写进 `.data/recall.jsonl`（`.data/` 不进 Git）：

```json
{"eventId":"2026-11-001","month":"2026-11","title":"某基金会启动乡村儿童阅读计划","aliases":["乡村儿童阅读计划","阅读包"],"urls":["https://example.invalid/news/reading-plan-2026"],"must":true}
```

| 字段 | 说明 |
|---|---|
| `eventId` | 唯一编号，缺失事件清单里原样打印，方便回查 |
| `month` | `YYYY-MM`，北京日历月。`--month` 只取同月的种子 |
| `title` | 事件的一句话说法 |
| `aliases` | 可选。同一事件在站内的其他叫法（机构名、项目名、简称），与 `title` 一起当检索词 |
| `urls` | 可选。原文地址；命中即认定收录，优先于关键词命中 |
| `must` | 可选，缺省 `true`。`false` 的种子只算总召回，不进 `mustRecall` 的分母 |

造种子时注意：

- **按事件写，不按稿子写。** 一件事被十家媒体报道仍是一个事件；种子写多了会把同一件事重复计入分母。
- **别只挑站内已有的。** 从站外视角挑（当月新闻、机构官网、政策库），否则召回率天然接近 100%。
- **`urls` 尽量给。** 有关键词没 URL 时，命中可能来自同一机构的其它稿子，结论会偏乐观。
- 种子一旦用来对比历史版本，**不要中途改**：改了之后两个月的数不可比。

`industry/recall.seed.example.jsonl` 有两条假数据，格式照它写。

## 命令

```bash
# 量某一个月（默认种子 .data/recall.jsonl）
node --env-file-if-exists=.env scripts/recall-benchmark.ts --month 2026-11

# 换一份种子
node --env-file-if-exists=.env scripts/recall-benchmark.ts --month 2026-11 --seed .data/recall-holdout.jsonl
```

输出示例：

```
2026-11 召回基准：种子 50 条（.data/recall.jsonl）
  精选        31  62.0%
  仅进全部     9  18.0%
  缺失        10
召回率 80.0% · 必收事件召回 91.3%（23 条必收）

缺失事件：
  - 2026-11-007  某省发布困境儿童保障实施细则（必收）
{"total":50,"selected":31,"listed":9,"missing":10,"recall":0.8,"selectedRecall":0.62,"mustRecall":0.913}
```

最后一行是给脚本读的 `summary`（`total` / `selected` / `listed` / `missing` / `recall` / `selectedRecall` / `mustRecall`）。
没有 `--all-months`：一次只量一个月，避免对着全库跑一遍再读一堆不可比的数。

## 匹配口径

- **事件落在哪个月**：按 `coalesce(p.published_at, p.timeline_at)` 落在北京月界半开区间内（`[月初 00:00, 次月初 00:00)`，UTC 上是 `T-1 16:00Z`）。
- **只数公开池**：`listedCondition(now) AND p.eligible`，与 `/api/v1/items?mode=all` 同一批条目。被撤稿、未过发布闸门的条目不算命中。
- **关键词命中复用站内检索**：`searchTerms` + `publicMatchCondition`（`publication/pool.ts`），和 `/all`、v1 的 `q` 同一套。站内检索改了，这里量到的数跟着变——这是有意的。
- **URL 命中优先**：种子里给了地址且 `articles.identity_key` 对得上，就只看这条，不再看关键词命中。

## 口径限制

- **它只反映种子质量。** 种子挑偏了（只挑大事件、只挑站内已有的），数字会好看但不是真实召回率。
- **关键词命中会带进噪声。** 一个宽泛的别名（比如"未成年人保护"）能把同一机构的十篇稿子都算成命中；URL 命中优先就是为了压住这一点。
- **不是全网召回率。** 分母是"人工认为该收的事件"，不是"当月全部事件"。它回答"该收的收进来了多少"，不回答"漏了多少没人知道的事"。
- **同一个月的历史对比才有效。** 种子集、匹配口径、`listedCondition` 任何一处变了，跨月比较就没意义。
- **召回高不等于内容好。** 进池但判成不合格的条目会算在 `listed` 里，是否值得读仍要看 `eval-selection.ts` 的准确率。

import type { BoardCloseoutCandidate, BoardCloseoutCandidateGroups } from '../../shared/board-protocol'

/**
 * 结项候选 · **解析与逐条校验**（纯函数，无 IO，可被 probe 直接单测）。
 *
 * 模型输出一段 JSON（方案 §3.3.1 的形状），这里把它提取、解析、逐条校验成
 * `BoardCloseoutCandidateGroups`。**不合格只丢那一条，不整份作废**——除了最外层的
 * 「四组键齐、值是数组」不成立时才整体判失败（返回 `null`，由 `board-closeout-ai.ts` 映射成
 * `parse-failed`，渲染层据此降级）。
 *
 * ## 为什么只取首尾大括号再 parse（方案 §3.3.3）
 *
 * 照 `memory-consolidate.ts:224-234` 的手法：模型常在 JSON 前后带「好的，以下是结果：」，
 * 取 `indexOf('{') … lastIndexOf('}')` 即可。**不做更复杂的修复**（不补引号、不修逗号）——
 * 修一个坏 JSON 的成功率低，修错了会静默产出错内容。
 *
 * ## 逐条校验（方案 §3.3.4）
 *
 * | 检查 | 处理 |
 * | --- | --- |
 * | `text` 非空、trim 后 ≤ 200 字符 | 丢 |
 * | `text` 内换行 | **换成空格，不丢**（内容有用，只是形式不合——见下方与派单口径的差异说明） |
 * | `text` 含 `[一级]` / `[回复 …]` 层级标记 | 丢（那是输入给数据加的记号，不该入库） |
 * | `src.kind` ∈ {decision, commit, verify, comment}（**显式排除 manual**） | 丢 |
 * | `comment` 的 `ref` 非空且 ∈ 输入作者集合 | 丢（空 / 编造作者名都是假出处） |
 * | `decision` 的 `ref` ∈ 输入决策 scope（空串算没出处） | 丢 |
 * | `commit` 的 `ref` 是 7 位十六进制且 ∈ 输入提交 sha 前 7 位 | 丢 |
 * | `reply` 只出现在 `comment` 上 | 非 comment 一律归 `false` |
 * | 组内 trim 后重复 | 保留第一条 |
 * | `stable1` 与 `improve1` 同一句 | 从 `improve1` 删（事实优先，`stable1` 保留） |
 * | 某组超过 5 条 | 截断到 5（每组 1–5，方案 §3.3.2） |
 * | 某组一条没剩 | 给空数组，**不整次失败**（三组有货一组空仍是可用结果） |
 *
 * ## 与派单口径的一处差异（已在此说明，不静默）
 *
 * 派单里「必须挡住」列了「单条含换行」。但方案 §3.3.4 的表格写的是「把换行换成空格（**不丢**，
 * 内容有用只是形式不合）」。两者冲突时以方案（唯一依据）为准——换行换空格、不丢。
 * 若确实要按「含换行即丢」办，改这一处即可（把 `replace(/\r?\n/g,' ')` 改成判存在即 `return null`）。
 *
 * `BoardCloseoutCandidateGroups` 里的 `src.reply` **必有 `boolean`**（`shared/AGENTS.md`），
 * 这里对缺省一律补 `false` 再传出。
 */

const MAX_TEXT = 200
const MAX_PER_GROUP = 5
/** 7 位十六进制（提交 sha 前 7 位）。模型可能回全 40 位或抄成 message 片段，都会被这里挡掉。 */
const SHA7 = /^[0-9a-f]{7}$/i
/** 模型可用的来源种类。**`manual` 不在内**：那是用户手动加条目的标记，模型产出它等于自己给自己盖章。 */
const ALLOWED_KINDS = new Set(['decision', 'commit', 'verify', 'comment'])

/** 输入里真实出现过的出处集合，用来挡「编造的 ref」。 */
export interface CloseoutParseContext {
  /** 输入里出现过的决策 scope（去空、去重由调用方做或这里再过滤）。 */
  decisionScopes: string[]
  /** 输入里出现过的提交 sha 前 7 位（小写）。 */
  commitShas: string[]
  /** 输入里出现过的评论作者名：卡评论 `authorName` ∪ 提交评论 `author`。 */
  commentAuthors: string[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 校验并归一单条；不合格返回 `null`（只丢这一条）。 */
function normalizeItem(
  item: unknown,
  scopeSet: Set<string>,
  shaSet: Set<string>,
  authorSet: Set<string>
): BoardCloseoutCandidate | null {
  if (!isRecord(item)) return null

  /* text：换行换空格（不丢），再 trim；空或超 200 丢。 */
  if (typeof item.text !== 'string') return null
  const text = item.text.replace(/\r?\n/g, ' ').trim()
  if (!text || text.length > MAX_TEXT) return null
  /* 层级标记不该入库（[一级] / [回复 @x] / [回复] 都挡）。 */
  if (text.includes('[一级]') || text.includes('[回复')) return null

  const src = item.src
  if (!isRecord(src)) return null
  const kind = src.kind
  if (typeof kind !== 'string' || !ALLOWED_KINDS.has(kind)) return null

  const rawRef = typeof src.ref === 'string' ? src.ref.trim() : ''
  let ref: string | undefined
  let reply = false

  if (kind === 'comment') {
    /* 评论的出处就是作者名，必须非空且在输入作者集合里。 */
    if (!rawRef || !authorSet.has(rawRef)) return null
    ref = rawRef
    /* reply 只在 comment 上有意义，缺省按 false。 */
    reply = src.reply === true
  } else if (kind === 'decision') {
    /* scope 必有 string 但值可能是空串，空串同样算没出处。 */
    if (!rawRef || !scopeSet.has(rawRef)) return null
    ref = rawRef
  } else if (kind === 'commit') {
    /* 必须 7 位十六进制，且在输入提交 sha 集合里（防编造）。 */
    if (!SHA7.test(rawRef) || !shaSet.has(rawRef.toLowerCase())) return null
    ref = rawRef
  }
  /* verify：无 ref（不校验也无值）。 */

  const out: BoardCloseoutCandidate = {
    text,
    src: { kind: kind as BoardCloseoutCandidate['src']['kind'], reply }
  }
  if (ref !== undefined) out.src.ref = ref
  return out
}

/**
 * 解析模型输出为四组候选。
 *
 * @returns 成功 → 四组（某组可能是空数组）；最外层不是合法 JSON / 缺组键 / 值非数组 → `null`
 *          （调用方映射成 `parse-failed`）。
 */
export function parseCloseoutCandidates(
  text: string,
  ctx: CloseoutParseContext
): BoardCloseoutCandidateGroups | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (!isRecord(raw)) return null

  const fields = ['stable1', 'stable2', 'improve1', 'improve2'] as const
  /* 最外层形状：四组键齐、值是数组。不满足 → 整次判失败（不是逐条丢）。 */
  for (const f of fields) if (!Array.isArray(raw[f])) return null

  const scopeSet = new Set(ctx.decisionScopes.filter((s) => s && s.trim()))
  const shaSet = new Set(ctx.commitShas.map((s) => s.toLowerCase()))
  const authorSet = new Set(ctx.commentAuthors.filter((s) => s && s.trim()))

  const out: BoardCloseoutCandidateGroups = { stable1: [], stable2: [], improve1: [], improve2: [] }
  for (const f of fields) {
    const seen = new Set<string>()
    for (const item of raw[f] as unknown[]) {
      const c = normalizeItem(item, scopeSet, shaSet, authorSet)
      if (!c) continue
      if (seen.has(c.text)) continue
      seen.add(c.text)
      out[f].push(c)
      if (out[f].length >= MAX_PER_GROUP) break
    }
  }

  /* 同句不得同时出现在 stable1 与 improve1：事实组优先，从 improve1 删掉。 */
  const stable1Texts = new Set(out.stable1.map((c) => c.text))
  out.improve1 = out.improve1.filter((c) => !stable1Texts.has(c.text))

  return out
}

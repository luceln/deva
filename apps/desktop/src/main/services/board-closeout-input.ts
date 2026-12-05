import type { BoardCard } from '../../shared/board-protocol'
import type { CloseoutParseContext } from './board-closeout-parse'

/**
 * 结项候选 · **输入白名单构造**（纯函数，无 IO）。
 *
 * 把一张卡的留痕裁剪成一份有预算的纯文本，喂给 `board-closeout-ai.ts` 的模型调用。
 * 单独成一个文件，是因为它是**输入白名单**：将来加 / 减喂给模型的字段只改这里；
 * 同时它是判据的断言目标（`.deva/qa/probe-board-split.cjs` 的 closeoutInput 段）。
 *
 * ## 给什么、不给什么（方案 §3.2）
 *
 * **给**：`title` / `description`（截 3000）/ 全部决策（含 `rejected` 与 `reason`，那是「走了弯路」
 * 的一等材料）/ 提交 `message` 与 `sha` 前 7 位 / 提交下的评论 / 验收 `title·result·command·evidence`
 * （evidence 截 1000、command 截 300）/ 一级 + 二级评论。
 *
 * **不给**：`milestones`（**既有硬规则**，见 `board-shared.ts:333-338`：里程碑是 AI 自动回刷的流程
 * 事件时间线，喂进去等于「AI 自己给自己喂素材」）/ `verifications.history` / `additions`·`deletions` /
 * `kind === 'event'` 的评论 / `claims` / `owner` / `projectId` / `priority` / `tags`。
 *
 * ## 作者字段有两套，别取错（方案 §3.2.3b）
 *
 * - 卡评论是 `BoardComment.authorName`（`board-protocol.ts:425`）
 * - 提交评论是 `BoardCommitComment.author`（`board-protocol.ts:205`）
 *
 * 两套都是 `string`，**取错不会报类型错，只会静默变成 `undefined`**，于是模型拿不到作者名，
 * 输出的 `src.ref` 校验把它当「编造出处」丢掉。判据用哨兵串 `__AUTH_CARD__` / `__AUTH_COMMIT__`
 * 断这条（`probe-board-split.cjs` 验证 5b）——常见名会假绿。
 *
 * ## 预算（方案 §3.2.2，照 `compaction.ts:374-376` 的算式）
 *
 * 常量在本模块**自己声明一份**并在此指向 `compaction.ts:370-371`（同源，但不 import、不改 compaction）。
 * 单条按上面四个字段上限截断；超总预算时**丢最旧的评论**并明写「更早的评论已省略 N 条」——
 * 不丢的话，一张攒了几百条评论的卡会把模型窗口撑爆。评论数组在协议里没有条数上限，预算是必需的。
 */

/**
 * token 估算 / 预算常量。**同源于 `compaction.ts:370-371`**（那边是
 * `MIN_TRANSCRIPT_CHARS = 48_000`、`TRANSCRIPT_WINDOW_RATIO = 0.25`，配 `:183` 的 `CHARS_PER_TOKEN = 3.5`）。
 * 这里复制一份而不是 import：compaction 本轮明确不改（方案 §6），跨模块借常量会把两个功能焊死。
 */
const CHARS_PER_TOKEN = 3.5
const MIN_CLOSEOUT_CHARS = 48_000
const TRANSCRIPT_WINDOW_RATIO = 0.25

/** 逐字段裁断上限（方案 §3.2.2）。 */
const MAX_DESCRIPTION = 3_000
const MAX_COMMENT = 2_000
const MAX_EVIDENCE = 1_000
const MAX_COMMAND = 300

/** 超长加省略号，同 `compaction.ts:389` 的 `clip`。 */
function clip(s: string | undefined, max: number): string {
  const t = (s ?? '').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

/**
 * 结项输入的总字符预算。给了模型窗口就按 compaction 同一算式抬到窗口比例，
 * 没给就用下限 48K（结项是「人等着」的单次调用，48K 已足够装下典型卡）。
 */
function closeoutBudget(window?: number): number {
  if (typeof window === 'number' && Number.isFinite(window) && window > 0) {
    return Math.max(MIN_CLOSEOUT_CHARS, Math.round(window * TRANSCRIPT_WINDOW_RATIO * CHARS_PER_TOKEN))
  }
  return MIN_CLOSEOUT_CHARS
}

/**
 * 渲染一段评论（卡评论或提交评论）的一行。层级标记固定用中文方括号（结构记号，不随 locale 变）：
 * - 一级：`[一级] {author}：{body}`
 * - 二级：`[回复 @{父作者}] {author}：{body}`（父作者已知才带 `@`）
 * - 父被预算裁掉或父本就不存在：`[回复] {author}：{body}` —— **不降级成 `[一级]`**（方案 §3.2.4）
 *
 * `parentId` 的 uuid **绝不出现**：它无信息量，还会诱使模型把 uuid 抄进 `src.ref`（那正是要丢的）。
 */
function renderComment(author: string, body: string, parentAuthor: string | null): string {
  const who = author || '（未署名）'
  const text = clip(body, MAX_COMMENT)
  if (parentAuthor === null) return `[一级] ${who}：${text}`
  /* `parentAuthor` 为空串 = 是回复，但父作者不可知（父被裁掉 / 不存在）→ 仍标 `[回复]`，不降级成 `[一级]`。 */
  if (!parentAuthor) return `[回复] ${who}：${text}`
  return `[回复 @${parentAuthor}] ${who}：${text}`
}

/**
 * 构造喂给结项模型的输入文本。
 *
 * @param card   卡的全量数据（调用方 `getCard` 取到，**不信渲染层传的内容**）
 * @param locale 界面语言（`zh` / `en`），只影响章节标题，不影响层级标记
 * @param window 可选模型上下文窗口，用于抬预算（不给就用 48K 下限）
 */
export function buildCloseoutInput(card: BoardCard, locale: string, window?: number): string {
  const zh = locale !== 'en'
  const budget = closeoutBudget(window)
  const lines: string[] = []

  const L = {
    title: zh ? '标题' : 'Title',
    desc: zh ? '需求正文' : 'Description',
    decisions: zh ? '决策（含被否方案与理由）' : 'Decisions (incl. rejected options & reasons)',
    commits: zh ? '提交' : 'Commits',
    verifications: zh ? '验收' : 'Verifications',
    comments: zh ? '评论' : 'Comments',
    commitComments: zh ? '提交评论' : 'Commit comments',
    omitted: (n: number): string => (zh ? `（更早的评论已省略 ${n} 条）` : `(${n} earlier comments omitted)`)
  }

  /* ── 标题 ── */
  lines.push(`## ${L.title}`, card.title.trim() || '(无)', '')

  /* ── 需求正文（截 3000） ── */
  if (card.description && card.description.trim()) {
    lines.push(`## ${L.desc}`, clip(card.description, MAX_DESCRIPTION), '')
  }

  /* ── 决策：conclusion / rejected / reason / scope / status 全给（含被取代的） ── */
  const decisions = card.decisions ?? []
  if (decisions.length) {
    lines.push(`## ${L.decisions}`)
    for (const d of decisions) {
      const parts = [`- [${d.status}] ${d.conclusion.trim()}`]
      if (d.rejected && d.rejected.trim()) parts.push(zh ? `  否掉的方案：${d.rejected.trim()}` : `  Rejected option: ${d.rejected.trim()}`)
      if (d.reason && d.reason.trim()) parts.push(zh ? `  理由：${d.reason.trim()}` : `  Reason: ${d.reason.trim()}`)
      if (d.scope && d.scope.trim()) parts.push(zh ? `  范围：${d.scope.trim()}` : `  Scope: ${d.scope.trim()}`)
      lines.push(...parts)
    }
    lines.push('')
  }

  /* ── 提交：message + sha 前 7 位 + 提交下的评论（作者字段是 author！） ── */
  const commits = card.commits ?? []
  if (commits.length) {
    lines.push(`## ${L.commits}`)
    for (const c of commits) {
      const sha7 = c.sha.slice(0, 7)
      lines.push(`- ${sha7} ${(c.message ?? '').trim()}`)
      const commitComments = c.comments ?? []
      if (commitComments.length) {
        /* 提交评论的父作者映射：用整份提交评论建立，供层级标记查父作者名。 */
        const cmtAuthorById = new Map<string, string>()
        for (const cc of commitComments) cmtAuthorById.set(cc.id, cc.author)
        lines.push(`  ${L.commitComments}：`)
        for (const cc of commitComments) {
          /* 提交评论的 parentId 也分两级；父作者未知（父不存在）时用空串走「[回复]」分支。 */
          const parentAuthor = cc.parentId ? cmtAuthorById.get(cc.parentId) ?? '' : null
          lines.push(`  ${renderComment(cc.author, cc.body, parentAuthor)}`)
        }
      }
    }
    lines.push('')
  }

  /* ── 验收：title / result / command(截 300) / evidence(截 1000)；history 不给 ── */
  const verifications = card.verifications ?? []
  if (verifications.length) {
    lines.push(`## ${L.verifications}`)
    for (const v of verifications) {
      let line = `- [${v.result}] ${v.title.trim()}`
      if (v.command && v.command.trim()) line += zh ? `（命令：${clip(v.command, MAX_COMMAND)}）` : ` (command: ${clip(v.command, MAX_COMMAND)})`
      lines.push(line)
      if (v.evidence && v.evidence.trim()) lines.push(`  ${zh ? '证据' : 'evidence'}：${clip(v.evidence, MAX_EVIDENCE)}`)
    }
    lines.push('')
  }

  /* ── 评论（主力材料）：过滤 event 类，按预算丢最旧 ── */
  const allComments = card.comments ?? []
  const humanComments = allComments.filter((c) => c.kind !== 'event')
  if (humanComments.length) {
    lines.push(`## ${L.comments}`)
    /* 父作者映射用**全部**（未被预算裁的）评论建立，保证被保留的回复能标出 @父作者。 */
    const authorById = new Map<string, string>()
    for (const c of allComments) authorById.set(c.id, c.authorName)

    const baseLen = lines.join('\n').length
    let remaining = budget - baseLen

    /* 按时间倒序（最新在前）取到预算为止——结项看的是「学到了什么」，丢最旧的即可。 */
    const ordered = [...humanComments].sort((a, b) => a.createdAt - b.createdAt)
    const keptReverse: typeof ordered = []
    for (let i = ordered.length - 1; i >= 0; i--) {
      const c = ordered[i]
      const parentAuthor = c.parentId ? authorById.get(c.parentId) ?? '' : null
      const rendered = renderComment(c.authorName, c.body, parentAuthor)
      if (rendered.length + 1 > remaining && keptReverse.length > 0) break
      keptReverse.push(c)
      remaining -= rendered.length + 1
    }
    const kept = keptReverse.reverse() /* 回到时间正序，读起来自然 */
    const keptIds = new Set(kept.map((c) => c.id))
    const omitted = humanComments.length - kept.length
    if (omitted > 0) lines.push(L.omitted(omitted))

    for (const c of kept) {
      /* 父评论被裁掉（保留集合里没有）→ 不带 @作者，仍标 [回复]，不降级成 [一级]。 */
      const parentInKept = c.parentId ? keptIds.has(c.parentId) : false
      const parentAuthor = c.parentId && parentInKept ? authorById.get(c.parentId) ?? '' : c.parentId ? '' : null
      lines.push(renderComment(c.authorName, c.body, parentAuthor))
    }
    lines.push('')
  }

  return lines.join('\n').trim()
}

/**
 * 构造解析时用的「真实出处集合」，**严格对齐 `buildCloseoutInput` 喂进去的材料**。
 *
 * 为什么必须从同一份卡导出而不是各处各取：解析层要用这些集合挡「编造的 `ref`」（方案 §3.3.4）。
 * 若集合比喂进去的宽（比如把被预算裁掉的评论作者也算进作者集合），模型从输入里根本看不到那条，
 * 却能编出一个「合法」的 `ref` 蒙混过关。所以这里的过滤条件与 `buildCloseoutInput` 里逐条喂料的
 * 条件一一对应（`kind !== 'event'` 的评论、有值的 scope、sha 前 7 位）。
 *
 * 注意：`decisionScopes` 会含空串以外的**全部** scope（决策是「全给」的，不裁剪）；
 * `commitShas` 是**全部**提交的 sha 前 7 位（提交也是「全给」的，不裁剪）；
 * `commentAuthors` 只含会进输入的评论作者（卡评论 `authorName` ∪ 提交评论 `author`），
 * 且**排除 `kind === 'event'` 的系统代笔**——它们整条不进输入。
 */
export function closeoutParseContext(card: BoardCard): CloseoutParseContext {
  const decisionScopes = (card.decisions ?? []).map((d) => d.scope).filter((s): s is string => !!s && !!s.trim())
  const commitShas = (card.commits ?? []).map((c) => c.sha.slice(0, 7))
  const authors = new Set<string>()
  for (const c of card.comments ?? []) if (c.kind !== 'event' && c.authorName) authors.add(c.authorName)
  for (const commit of card.commits ?? []) for (const cc of commit.comments ?? []) if (cc.author) authors.add(cc.author)
  return { decisionScopes, commitShas, commentAuthors: [...authors] }
}

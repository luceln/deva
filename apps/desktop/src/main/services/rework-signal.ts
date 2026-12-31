/**
 * 返工信号：从本会话的消息序列里数「用户对上一轮返工表达否定反馈」的次数（2026-12-31 补的缺口）。
 *
 * ## 为什么要有它
 *
 * `classifyBriefTier()`（`research-brief.ts`）早就能按「返工次数 ≥ 阈值 → 档 2（自动联网调研）」升档，
 * 但 `repeatCount` 原来是 `knowledge_brief` 的**入参**、要靠模型自己想起来填——#76 那条缝被用户连续报
 * 「还是没消除 / 还是能隐隐看到 / 还是没有消除」多次，每次 repeatCount 都是 undefined，档位一直按本地
 * 命中算档 1，联网调研从没被触发。这里让服务端自己数，模型不填也能升档。
 *
 * ## 计数规则（保守：宁可少算，不把普通对话算成返工）
 *
 * - 只看用户说的话：`role === 'user'` **且带文本块**的消息。工具结果也是 `role === 'user'`（见
 *   `providers/types.ts` 的 ToolResultPart），它没有文本块，跳过；只带图片附件的也跳过。
 * - **上一轮 AI 动过手才算**：自上一段用户发言以来，assistant 消息里出现过 `tool_use` 块（即 AI 确实改了
 *   东西），这条用户消息里的否定才算一次返工；纯聊天回合（assistant 只回了文字）之后的否定、开场白、
 *   普通提问、寒暄都不计。
 * - 每条用户消息最多计 1 次；没有匹配任何否定模式的不计。
 * - 只认下面这组**中文口语否定模式**（外加几条英文），不把「用 A 还是 B？」这类选择问句、以及「行不行」
 *   「对不对」这类征询句算进去（靠 lookbehind 与短语级匹配规避，见各条注释）。
 *
 * ## 阈值不在这里
 *
 * 「几次算返工到顶」是 `shared/limits.ts` 的 `REWORK_RESEARCH_AT`（= 2，用户 2026-12-31 拍板），
 * `classifyBriefTier()` 用它；这里只返回次数。**不要用 `REPEAT_WARN`**（= 3，那是 agent-loop 原地打转提醒）。
 */
import type { Message } from '../providers/types'

/**
 * 否定式反馈模式（按条给理由，新增前先想清楚会不会把正常对话算进去）：
 *
 * 1. `还是 + 否定 / 复现`：「还是没消除」「还是没有」「还是不行」「还是能看到」「还是能隐隐看到」「还是这样」
 *    —— 不匹配裸的「还是」（「用 A 还是 B」是选择问句，不算）。
 * 2. `仍然 / 依然 / 依旧 / 仍旧`：这两个词单用基本就是对上一版的否定（「依然存在」「仍然有」）。
 * 3. `又 + 复现`：「又出现了」「又坏了」「又报错」。
 * 4. `没(有) + 结果词`：「没修好」「没解决」「没变化」「没生效」「没改对」「没消除」——「没有问题了」这类
 *    好消息不匹配（「问题」不在结果词里）。
 * 5. 短语级否定：「不行 / 不对 / 不生效 / 未解决 / 并未…」——`(?<!行)不行` 排除「行不行」的征询，
 *    `(?<!对)不对` 排除「对不对」。
 * 6. 英文少量对照（面向英文用户）：still not / not fixed / doesn't work。
 */
const REWORK_PATTERNS: readonly RegExp[] = [
  /还是(?:没|未|不|有|在|这样|那样|一样|老样|如此|显示|出现|存在|报错|失败|卡住|卡顿|闪退|闪烁|坏|能看|能隐隐|能感觉|能听到)/,
  /仍然|依然|依旧|仍旧/,
  /又(?:出现|复发|坏了|不行|报错|卡住|闪了|这样)/,
  /没(?:有)?(?:修好|改好|解决|变化|生效|改对|修掉|消除|去掉|起作用|改善|恢复)/,
  /(?<!行)不行|(?<!对)不对|不生效|不起作用|未(?:解决|修好|生效|变化)|并未/,
  /\bstill\s+(?:not|no|broken|same|fails?|doesn'?t|isn'?t|shows?)\b/i,
  /\bnot\s+fixed\b|\bdoesn'?t\s+work\b|\bcomes?\s+back\b/i
]

/** 一条用户消息的文本（字符串直接给；数组只取文本块，取 `display` 原话优先于被展开的 `text`）。没有文本块 → null。 */
function userTextOf(content: Message['content']): string | null {
  if (typeof content === 'string') {
    const t = content.trim()
    return t ? t : null
  }
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const p of content) {
    if (p && p.type === 'text') {
      const t = typeof p.display === 'string' && p.display ? p.display : p.text
      if (typeof t === 'string' && t.trim()) parts.push(t)
    }
  }
  return parts.length ? parts.join('\n') : null
}

/** 该条 assistant 消息里有没有工具调用（= 这次 AI 动过手）。 */
function hasToolUse(content: Message['content']): boolean {
  if (!Array.isArray(content)) return false
  return content.some((p) => p && p.type === 'tool_use')
}

/** 文本是不是否定式反馈（用户对上一轮结果不满）。 */
export function isNegativeFeedback(text: string): boolean {
  if (!text || !text.trim()) return false
  return REWORK_PATTERNS.some((re) => re.test(text))
}

/**
 * 本会话消息里的返工次数（见文件头「计数规则」）。
 * 纯函数、只读入参：不读盘、不看时间，判据可直调。
 */
export function countSessionRework(messages: ReadonlyArray<Message>): number {
  let count = 0
  /** 自上一段用户发言以来，assistant 是否调过工具。 */
  let assistantDidWork = false
  for (const m of messages) {
    if (!m) continue
    if (m.role === 'assistant') {
      if (hasToolUse(m.content)) assistantDidWork = true
      continue
    }
    if (m.role !== 'user') continue
    const text = userTextOf(m.content)
    /* 工具结果 / 仅附件这类 user 消息不是用户说话：跳过，且不重置「助手动过手」标记（它正夹在工具调用中间）。 */
    if (text === null) continue
    if (assistantDidWork && isNegativeFeedback(text)) count++
    /* 新的一段用户发言，重新起算下一轮的助手是否动过手。 */
    assistantDidWork = false
  }
  return count
}

/** 入参 `repeatCount` 归一：非数字 / NaN / null → undefined（按未传）；否则归 0 并向下取整。 */
export function parseRepeatCount(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  return Math.max(0, Math.floor(raw))
}

/**
 * 生效的返工次数：显式传入与自动统计**取较大者**（模型主动填了更大的数就听它的；没填或填小了，用自动值兜住）。
 * 两者皆 0 且没显式传过 → undefined（与旧行为一致：不参加强制升档）。
 */
export function resolveRepeatCount(raw: unknown, auto: number): number | undefined {
  const explicit = parseRepeatCount(raw)
  if (explicit !== undefined) return Math.max(explicit, auto)
  return auto > 0 ? auto : undefined
}

/**
 * 需求卡处置结果的**回灌**与**延后注入**（决策 E 的「段 2」）。
 *
 * ## 为什么把回灌从 `req-resolve.ts` 里搬出来
 *
 * `req-resolve` 的段 1 是「写 `board.json` + 更新这笔提议的 `status`」——用户点了按钮，卡就该
 * **立刻**变，这一段不许被任何锁拦住（`busySessions` 已在那里放行）。段 2 是「把用户的选择回灌进
 * `messages` 里那条 `tool_result`」，它改写的是**会话历史**，有两个不同性质的约束：
 *
 *  - **回合正在跑**：那一轮 AI 早就读过原有的 `tool_result`，此刻改 `content` 它也看不到，
 *    所以「立刻改」没有收益，只有和历史追加交错的风险。这类延后**不牺牲任何东西**。
 *  - **压缩 / 回滚**：那是真的在换 `messages`（压缩切边界、回滚截断），此时改写会互相覆盖。
 *    `req-resolve.ts` 的入口锁仍然照拦（用户已拍板：那几秒拒一下可接受）。
 *
 * 于是策略是：**空闲时立即改**（用户点完，AI 下一轮就读到，与原来一致）；**忙时入队**，
 * 在「本轮结束」与「下一轮开始前」两处统一注入（`chat-turns.ts`）。
 *
 * ## 队列为什么只活在内存里
 *
 * 它是「还没兑现的一次写入」，不是会话数据。进程重启后那条 `tool_result` 仍是原来的
 * 「已提交申请」文案——AI 重读一遍也不会因此做错事（`board.json` 里的真实状态已经变了），
 * 而往 `StoredSession` 加字段要跨版本迁移，收益不抵成本。
 *
 * ## 为什么注入要按会话串行
 *
 * 同一条 `tool_result` 被两次处置（重试 / 连点）时，后一次直接覆盖前一次的队列项
 * （`Map<toolUseId, text>`）——注入的永远是「用户最后那一下」，不会出现两条互相矛盾的文案。
 */
import type { ContentPart } from '../providers/types'
import { historyLocked } from './chat-locks'
import { getSession, save as saveProject, type StoredSession } from './chat-store'

/** 待注入队列：会话 id → (toolUseId → 新回灌正文)。 */
const pending = new Map<string, Map<string, string>>()

/**
 * 把结果**就地写回**那条 `tool_use` 对应的 `tool_result`（AI 下一轮据此得知用户做了什么）。
 *
 * 为什么是「改写已有」而不是「新追加」：那条 `tool_use` 在原回合早已有一条 `tool_result`。
 * 同 `toolUseId` 出现两条会让 OpenAI（`tool_call_id` 重复）/ Anthropic（`tool_use_id` 重复）直接 400，
 * 故只能找到它改 `content`。
 *
 * 定位方式：先从 `tool_use` 找到它所在的 assistant 消息下标 `i`，再看 `i+1` 这条 user 消息里
 * 有没有该 `toolUseId` 的 `tool_result`（标准布局：assistant(tool_use) 紧跟 user(tool_result)）。
 * 找不到（被压缩 / 结构异常）就**放弃回灌**，绝不新追加一条游离的 result 去破坏结构——
 * 拿不准时保持结构合法比「尽力回灌」更重要。
 */
export function writeBackResult(s: StoredSession, toolUseId: string, text: string): void {
  const msgs = s.messages
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    const hasUse = m.content.some((p) => p.type === 'tool_use' && p.id === toolUseId)
    if (!hasUse) continue
    const next = msgs[i + 1]
    if (!next || next.role !== 'user' || !Array.isArray(next.content)) return
    const idx = next.content.findIndex((p) => p.type === 'tool_result' && p.toolUseId === toolUseId)
    if (idx < 0) return
    const part = next.content[idx] as Extract<ContentPart, { type: 'tool_result' }>
    /* 就地替换成新对象（不原地改 part，保持历史更新走「换引用」的惯例）。isError: false——这是用户的选择，不是错误。 */
    next.content = [
      ...next.content.slice(0, idx),
      { ...part, content: text, isError: false },
      ...next.content.slice(idx + 1)
    ]
    return
  }
}

/**
 * 回灌一次处置结果：**空闲立即写回，忙则入队**。
 *
 * 返回 `'queued'` 时 `messages` 一个字都没动（判据 `check-board-conversation-sync.cjs` 的 L1 段靠这个）。
 */
export function injectResult(
  s: StoredSession,
  toolUseId: string,
  text: string
): 'injected' | 'queued' {
  if (!historyLocked(s.id)) {
    writeBackResult(s, toolUseId, text)
    return 'injected'
  }
  const q = pending.get(s.id) ?? new Map<string, string>()
  q.set(toolUseId, text)
  pending.set(s.id, q)
  return 'queued'
}

/** 这个会话还有几条没注入（0 = 队列空）。 */
export function pendingResultInjectCount(sessionId: string): number {
  return pending.get(sessionId)?.size ?? 0
}

/** 队列内容（判据读用；主流程不读它，只走 `flushPendingResultInject`）。 */
export function pendingResultInject(sessionId: string): { toolUseId: string; text: string }[] {
  const q = pending.get(sessionId)
  return q ? [...q].map(([toolUseId, text]) => ({ toolUseId, text })) : []
}

/**
 * 把队列排空：**在会话空闲时调用**（本轮结束 / 下一轮开始前）。
 *
 * 返回真注入了几条（0 表示没有队列项，或此刻仍被压缩 / 回滚拦着——那两类情况什么都不做，
 * 等下一次空闲再试）。注入完才落盘：没改东西就不该产生一次整文件重写。
 */
export function flushPendingResultInject(sessionId: string): number {
  const q = pending.get(sessionId)
  if (!q || q.size === 0) return 0
  const s = getSession(sessionId)
  if (!s) {
    /* 会话不在了（被删）：队列跟着作废，别让它永远挂着。 */
    pending.delete(sessionId)
    return 0
  }
  if (historyLocked(sessionId)) return 0
  for (const [toolUseId, text] of q) writeBackResult(s, toolUseId, text)
  const n = q.size
  pending.delete(sessionId)
  saveProject(sessionId)
  return n
}
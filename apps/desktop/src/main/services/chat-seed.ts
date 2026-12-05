import { createHash } from 'crypto'
import type { Message } from '../providers/types'
import type { ChatSeedItem } from '../../shared/chat-protocol'
import { isAutoNudge, isCompactionSummary, isGenuineUserTurn } from './model-view'
import { NOTIFY_MARKER } from './compaction'
import { MEMBER_NOTICE_TAG, MEMBER_TASK_MARKER } from './members'
import { isTaskNotification } from './compaction'
import { shownText } from './skill-invoke'

/**
 * 「带着讨论结论开新对话」的条目提取与首条消息拼装（W3）。
 *
 * ## 这里只做两件纯事
 *
 * 1. `extractSeedItems`：从一段会话历史里取出**用户可以逐句取消**的结论条目；
 * 2. `buildSeedMessage`：按用户取消掉的 id 重新拼出首条 user 消息。
 *
 * 不碰 IPC、不写盘、不排队唤醒——调用方是 `chat.ts` 的 `chat:seed-preview` 与
 * `chat:create-session`。**不复用 `handoff.ts` 的 `deliverResult` 流程**：那是给「已有会话」
 * 排队唤醒的（消费者是主对话的待处理交接队列），与「给新建会话写首条消息」在对象、时机、
 * 失败语义上都不同，复用会把两条流程的语义搅在一起。
 *
 * W3 的边界：`chat-task-handoff.ts` 里那三套交接状态机（提交 / 待处理 / 本轮）本模块
 * 一行都不涉及，也不得改动它们。
 */

/** 上限：最多列 12 条。超出部分不列，但必须让用户知道「还有 N 条」。 */
export const SEED_MAX_ITEMS = 12

/** 单条上限：200 字。超出截断并在 `fullLength` 里留原长，界面据此画省略号。 */
export const SEED_ITEM_MAX_CHARS = 200

/**
 * 首条消息的来源标注。
 *
 * **必须有**：新会话里的模型看到一堆现成结论，若没有标注会当成「用户刚说完这些话」，
 * 于是要么反问「你需要我做什么」，要么宣称「我已经知道了」——两种都错。标注要同时说清
 * 「这些是从另一个对话带过来的」与「原对话仍可继续」（后者防止它以为那是唯一的上下文来源）。
 */
export const SEED_MARKER = '⟦deva:seed⟧'

/** 首条消息的说明行（中英各一，跟随会话语言）。 */
function seedPreamble(en: boolean): string {
  return en
    ? '(The lines below are conclusions carried over from another conversation, not something the user just said. The original conversation is still there and can continue; treat these as agreed starting context for this new task.)'
    : '（以下是你与用户在另一个对话里已经谈定的结论，不是用户刚刚说的话。原对话仍然保留、可以继续；请把它们当作本次任务已确认的起点。）'
}

/**
 * 首条消息的完整文本：来源标注 + 说明 + 按轮列出的结论。
 *
 * 用户取消一条 = 从首条消息里去掉一行，所以每条必须是**独立可摘除的行**，
 * 不能把几条并成一段（并了就摘不掉其中一句）。
 */
export function buildSeedMessage(items: readonly ChatSeedItem[], en: boolean): string {
  const lines = [SEED_MARKER + seedPreamble(en), '']
  for (const it of items) lines.push(`- ${it.text}`)
  return lines.join('\n')
}

/** 该消息是否是「带结论开新对话」注入的首条消息（用于展示层识别，不参与任何判定）。 */
export function isSeedMessage(m: Message): boolean {
  return m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(SEED_MARKER)
}

/** 一条候选条目（内部用，带轮/消息/块坐标以便生成稳定 id）。 */
interface Candidate {
  turnIndex: number
  msgIndex: number
  blockIndex: number
  text: string
}

/**
 * 把一段文本切成「结论性」的短行。
 *
 * ## 为什么要按行切，而不是整条消息当一个条目
 *
 * 助手一条消息常常几百字：先说「我看了一下」，中间贴代码块或列表，最后才给结论。
 * 整条抓进来既超过 200 字上限（截断后连结论都被切掉），也让「逐句取消」失去意义
 * （用户想取消的是某一句，不是整段）。所以条目单位是**行**。
 *
 * ## 哪些行不要（每条都有具体理由，别图省事放开）
 *
 * - 代码块内（``` 之间）：那是实现细节，不是讨论结论；
 * - Markdown 结构行（标题、表格、分隔线、引用）：读起来是排版不是结论；
 * - 过短的行（<4 字）：多半是「好的」「可以」这类应答；
 * - 明显的过程话开头（「我先」「接下来我」「稍等」）：它们在描述动作，不在陈述结论。
 *
 * 判据刻意保持**宽进**：宁可多列一行让用户自己取消，也不要漏掉真正的结论——
 * 用户看不见的结论他没法勾，而多出来的一条点一下就去掉了。
 */
function conclusionLines(text: string): string[] {
  const out: string[] = []
  let inFence = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (!line) continue
    // Markdown 结构行
    if (/^#{1,6}\s/.test(line)) continue
    if (/^\|/.test(line)) continue
    if (/^([-*_])\1{2,}$/.test(line)) continue
    if (line.startsWith('>')) continue
    // 太短：应答词、语气词
    const plain = line.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '')
    if (plain.replace(/\s/g, '').length < 4) continue
    // 过程话开头：在描述动作而不是给结论
    if (/^(我先|让我|接下来我|下面我|稍等|好的[，,]?\s*(我|那|这)|我先看|我来看)/.test(plain)) continue
    out.push(plain)
  }
  return out
}

/**
 * 从消息里取出**用户可见的文本行**，附带坐标。
 *
 * 排除的东西：
 * - 工具调用 / 工具结果：那是执行细节，不是结论；
 * - 通知类 user 消息（`NOTIFY_MARKER` 后台通知、`MEMBER_NOTICE_TAG` 成员通知）：系统注入的；
 * - 压缩摘要（`isCompactionSummary`）与自愈引导（`isAutoNudge`）：引擎自己要用的；
 * - 成员交差原文（`MEMBER_TASK_MARKER` 开头）：那是派出去的任务描述，不是结论。
 */
function textBlocksOf(m: Message, turnIndex: number, msgIndex: number): Candidate[] {
  const out: Candidate[] = []
  if (typeof m.content === 'string') {
    const t = m.content
    // 系统注入的 user 消息整条排除：它们不是讨论内容
    if (t.startsWith(NOTIFY_MARKER) || t.startsWith(MEMBER_NOTICE_TAG)) return out
    if (isCompactionSummary(m) || isAutoNudge(m) || isTaskNotification(m)) return out
    if (t.startsWith(MEMBER_TASK_MARKER)) return out
    conclusionLines(t).forEach((line, i) => out.push({ turnIndex, msgIndex, blockIndex: i, text: line }))
    return out
  }
  m.content.forEach((p, bi) => {
    // 只要 text 块：tool_use / tool_result / image / document 全部跳过
    if (p.type !== 'text') return
    /*
     * 块内继续按行切。blockIndex 用 `块号 * 100 + 行号`：同一块里可能有多行结论，
     * 只用块号会让它们撞成同一个 id（与「同轮多条消息只留第一条」是同一个坑）。
     */
    conclusionLines(shownText(p)).forEach((line, li) =>
      out.push({ turnIndex, msgIndex, blockIndex: bi * 100 + li, text: line })
    )
  })
  return out
}

/**
 * 条目 id：`<turnIndex>:<msgIndex>:<blockIndex>`，**内容无关**。
 *
 * ⚠️ **不要改成文本哈希**。用户取消几条后重新开卡时，历史里同一句话可能出现两次
 * （比如模型复述了用户的请求），哈希会把两条映到同一个 id —— 取消一条等于取消两条，
 * 而没取消的那条又会因为 id 相同被误放行。三段时间坐标在「历史只追加」的前提下稳定，
 * 内容不稳定。
 *
 * 必须带 `msgIndex`：同一轮里往往有多条消息（用户问 + 助手答 + 助手总结），
 * 只靠 `turnIndex:blockIndex` 的话，字符串消息的 blockIndex 恒为 0，同轮多条会撞成同一个 id，
 * 后到的被去重掉 —— 实测过，只留得下用户第一句，助手的结论全丢。
 */
function idOf(c: Candidate): string {
  return `${c.turnIndex}:${c.msgIndex}:${c.blockIndex}`
}

/**
 * 从会话历史里提取候选条目。
 *
 * ## 按「轮」分组，但输出的仍是可单条取消的行
 *
 * `turnIndex` 用 `isGenuineUserTurn` 数真实用户轮（与压缩、界面轮下标同口径），
 * 这样同一轮的助手短句与用户陈述共享一个 turnIndex，`id` 天然不撞。
 *
 * ## 上限在**最后**统一施加
 *
 * 先按轮取满再截，才能正确给出 `droppedCount`；边取边截会让 `droppedCount` 取决于遍历顺序。
 */
export function extractSeedItems(messages: readonly Message[]): {
  items: ChatSeedItem[]
  droppedCount: number
} {
  const all: Candidate[] = []
  let turnIndex = -1
  messages.forEach((m, msgIndex) => {
    if (isGenuineUserTurn(m)) turnIndex += 1
    // 还没遇到真实用户轮之前的系统消息一律不要（例如注入的开场提示）
    if (turnIndex < 0) return
    all.push(...textBlocksOf(m, turnIndex, msgIndex))
  })

  const kept = all.slice(0, SEED_MAX_ITEMS)
  const droppedCount = Math.max(0, all.length - kept.length)

  const items: ChatSeedItem[] = []
  const seen = new Set<string>()
  for (const c of kept) {
    const id = idOf(c)
    // 同 (turnIndex, blockIndex) 理论上只出现一次；真撞了就跳过后一条，保证 id 唯一
    if (seen.has(id)) continue
    seen.add(id)
    const fullLength = c.text.length
    const text = fullLength > SEED_ITEM_MAX_CHARS ? c.text.slice(0, SEED_ITEM_MAX_CHARS) : c.text
    items.push({ id, text, fullLength })
  }
  return { items, droppedCount }
}

/**
 * 按用户取消掉的 id 拼出首条消息用的最终条目：**主进程重新从历史取、自行排除**。
 *
 * 为什么不直接用界面回传的条目文本：界面传回来的东西可以篡改/过期，而这里是新建会话的
 * 「首条上下文」，必须以主进程此刻看到的历史为准。界面只需传 `excludeIds`。
 *
 * 未知 id（历史已经变了、或界面传了脏数据）**静默忽略**：多排除一条比让新会话起不来好，
 * 而且并发防护另有 `revision` 把关（见 `seedRevision`）。
 */
export function selectSeedItems(
  messages: readonly Message[],
  excludeIds: readonly string[]
): { items: ChatSeedItem[]; droppedCount: number } {
  const all = extractSeedItems(messages)
  const ex = new Set(excludeIds)
  return { items: all.items.filter((it) => !ex.has(it.id)), droppedCount: all.droppedCount }
}

/**
 * 会话历史的 revision：并发防护用。
 *
 * **不是 `updatedAt`**：同一毫秒内跑完两轮，`updatedAt` 相同，用户勾选期间历史已经变了却查不出来，
 * 会按错位的 `turnIndex` 排除。
 *
 * 用「消息条数 + 全文指纹」：条数挡住「追加了一轮」，指纹挡住「条数没变但内容被改写」
 * （压缩、回滚、编辑重发）。两者都进了哈希，任何一个变了 revision 就变。
 */
export function seedRevision(messages: readonly Message[]): number {
  const h = createHash('sha1')
  h.update(String(messages.length))
  for (const m of messages) {
    h.update(m.role)
    h.update('\u0000')
    if (typeof m.content === 'string') {
      h.update(m.content)
    } else {
      for (const p of m.content) {
        if (p.type === 'text') h.update(p.text)
        else if (p.type === 'tool_use') h.update(`tu:${p.id}:${p.name}`)
        else if (p.type === 'tool_result') h.update(`tr:${p.toolUseId}:${p.isError ? 'E' : 'O'}`)
        else h.update(p.type)
      }
    }
    h.update('\u0001')
  }
  // 取 32 位足够：它只用于「同一份历史在两次调用间是否变过」，不是安全token
  return parseInt(h.digest('hex').slice(0, 8), 16)
}

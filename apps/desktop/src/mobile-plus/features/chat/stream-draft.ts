import type { WebMessage, WebPart } from '../../../shared/remote-web'
import type { PlusChatStreamTool } from '../../../shared/remote-web-plus'
import type { MsgLevel } from './display-level'

/**
 * #121 手机端流式草稿（消费 `plus_chat_stream` 的纯模型）。
 *
 * ## 口径（与 `main/services/remote/web/chat-stream.ts` 与 adapter 的 onStepSaved 对齐）
 *  - 一帧 `k: 'delta'`：`text` / `think` 是**增量文本**（追加）；`tool` 是该工具调用的**整帧快照**
 *    （running → ok/error 各一次，字段 name / command / args / summary / status），按 `id` 整帧替换，不拼接；
 *    `reset: true` = 这一轮被重置（重连 / 自愈重发本步），丢掉这条正在写的消息已画出的内容。
 *  - `rev` 整数单调（整个适配器一个计数器）：同一 `mid` 只接受比手上更大的 rev，同号或更小的丢弃（重复帧不重复追加）。
 *  - 整轮 live 帧（`history` / `plus_member_history` 带 `live: true`）：**替换**——live 帧的那条消息由原版手机端
 *    对话页从历史里画出来，草稿内容整份清空（`rev` / `mid` 保留、不删草稿），其后的同 `mid` delta 在
 *    「替换后的空白」上继续追加。多步回合每步落盘都会推一次整轮 live 帧，live 之后仍有同 `mid` 的下一步 /
 *    工具结果增量，所以不能把 live 当成这一轮的终点。
 *  - `done` / `error` 不新增帧：只更新状态行（会话 / 成员的 busy 状态），终态由 live 帧带过来（尾量在 live 之前已 flush）。
 *
 * 这份模型不认识协议帧本身（帧的解析在 `plus-real.ts`），只做「一帧怎么并进草稿」的纯数据，方便单独测。
 */

/** 草稿里的一步：思考块 / 工具调用（`thinking` / `tool` 两种过程块，显隐按档位走 `partVisible`）。 */
export interface DraftStep {
  /** 同一工具调用（`tool.id`）重发整帧时沿用同一个键，不换行。 */
  key: string
  kind: 'thinking' | 'tool'
  text?: string
  tool?: PlusChatStreamTool
}

/** 一个 `mid` 正在写的消息。 */
export interface StreamDraft {
  mid: string
  /** 已接受的最大 rev（乱序 / 重复丢弃用）。 */
  rev: number
  /** 正文增量拼出的全文。 */
  text: string
  /** 思考 / 工具步（按出现顺序）。 */
  steps: DraftStep[]
}

/** `plus_chat_stream` 的增量载荷（判别字段 `k: 'delta'`，形状与 `shared/remote-web-plus.ts` 同）。 */
export interface ChatStreamDelta {
  mid: string
  rev: number
  k: 'delta'
  text?: string
  think?: string
  tool?: PlusChatStreamTool
  reset?: true
}

/** 一份空草稿（新一轮 / `reset` 之后）。 */
export function emptyDraft(mid: string, rev = 0): StreamDraft {
  return { mid, rev, text: '', steps: [] }
}

/**
 * 把一帧增量并进当前草稿。
 * - 同一 `mid` 且 `rev` 不大于手上的：返回**同一个对象**（调用方据此跳过重渲染）；
 * - 换了 `mid`（新一轮）从头起一份；
 * - `reset: true` 清掉这一轮已画出的正文与步骤，再按同帧的其余载荷写（主进程的 reset 帧不带载荷）。
 */
export function applyStreamDelta(cur: StreamDraft | undefined, f: ChatStreamDelta): StreamDraft {
  const same = !!cur && cur.mid === f.mid
  if (same && f.rev <= cur.rev) return cur
  const reset = f.reset === true || !same
  const prevText = reset ? '' : cur!.text
  const prevSteps = reset ? [] : cur!.steps
  let steps = prevSteps.slice()
  if (f.think) {
    const last = steps[steps.length - 1]
    if (last && last.kind === 'thinking') steps[steps.length - 1] = { ...last, text: (last.text ?? '') + f.think }
    else steps.push({ key: `think_${steps.length}`, kind: 'thinking', text: f.think })
  }
  if (f.tool) {
    const tool = { ...f.tool }
    const at = steps.findIndex((s) => s.kind === 'tool' && s.tool?.id === tool.id)
    if (at >= 0) steps[at] = { ...steps[at], tool }
    else steps.push({ key: `tool_${tool.id}`, kind: 'tool', tool })
  }
  return { mid: f.mid, rev: f.rev, text: prevText + (f.text ?? ''), steps }
}

/**
 * 整轮 live 帧到达后的草稿（#121 契约「live 整轮替换、其后的 delta 追加」）：
 * 内容整份清空（live 帧那条消息由原版对话页从历史里画），`mid` / `rev` 保留——
 * 后续同 `mid` 的 delta 要认得出是同一轮，且 rev 不能回退，否则会被当旧帧丢掉。
 */
export function draftAfterLive(draft: StreamDraft): StreamDraft {
  return { mid: draft.mid, rev: draft.rev, text: '', steps: [] }
}

/**
 * 草稿 → 一条正在进行中的助手消息（交原版 `Reply` 同一套 Part 渲染）。
 * 顺序：过程块（思考 / 工具，按档位 `partVisible` 显隐）在前，正文在后——与投影里「先出思考块再出正文」一致；
 * 档位全藏过程块时只剩正文；都没有返回 null（调用方不渲染空气泡，让原版的三个点接着跳）。
 */
export function draftMessage(
  d: StreamDraft,
  level: MsgLevel,
  visible: (level: MsgLevel, kind: 'thinking' | 'tool') => boolean
): WebMessage | null {
  const parts: WebPart[] = []
  for (const s of d.steps) {
    if (s.kind === 'thinking') {
      if (!visible(level, 'thinking') || !s.text) continue
      parts.push({ k: 'thinking', text: s.text })
    } else if (s.tool) {
      if (!visible(level, 'tool')) continue
      const text = s.tool.summary ?? ''
      parts.push({
        k: 'tool',
        name: s.tool.name,
        ...(s.tool.command ? { command: s.tool.command } : {}),
        ...(text ? { text } : {})
      })
    }
  }
  if (d.text) parts.push({ k: 'text', text: d.text })
  if (!parts.length) return null
  return { id: `__draft_${d.mid}`, role: 'assistant', parts }
}

import { existsSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DisplayBlock, DisplayMessage, NoticeCode } from '../../../../shared/chat-protocol'
import type { MessageLevel } from '../../../../shared/remote-web-plus'
import { partVisible, toolBodyText, toolCommandOf } from '../../../../shared/remote-web-plus'
import { agentReceipt, askReceipt, autotaskReceipt, planReceipt } from '../../../../shared/remote-receipts'
import type { PromptView } from '../../../../shared/remote-views'
import type {
  WebAttachment,
  WebDelivered,
  WebDeliveredPreview,
  WebMessage,
  WebModel,
  WebPart,
  WebPersona,
  WebPromptMember,
  WebReceipt,
  WebSpeaker,
  WebPartSrc
} from '../../../../shared/remote-web'
import { THINKING_INLINE_CHARS, TOOL_COMMAND_PREVIEW_CHARS } from '../../../../shared/remote-web'
import { listTasks } from '../../tasks'
import { previewIndexBySourceSync, previewDir } from '../../previews'
import { deliveredEntries, usablePath } from '../../deliverables'
import type { ContentPart } from '../../../providers/types'
import { getSession, type ChatSessionMeta, type StoredSession } from '../../chat-store'
import { thinkingTailAnchor } from '../../thinking-anchor'
import type { MemberRef } from '../../members'
import { AUTO_SHAPE, isAvatarShape } from '../../../../shared/avatar-shape'
import { ATTACHMENTS_ONLY_QUESTION } from '../../attachments'
import { getConfig } from '../../config'
import { resolveDefaultModel, resolveModelRefOrNull } from '../../model-resolve'
import { getPersona, listPersonas } from '../../personas'
import { readDisplayLevel } from './display'

/**
 * 电脑端数据 → 手机端视图：消息归约（只留正文、附件、交付文件与提示）、列表摘要、角色、成员。
 */

const PREVIEW_CHARS = 80

const NOTICE_TEXT: Record<NoticeCode, string> = {
  truncated: '回复达到长度上限被截断',
  empty: '本轮没有产生回复',
  refused: '模型拒绝回答或被内容策略拦截',
  restored: '已回滚了代码改动',
  aborted: '已停止',
  step_limit: '达到单次运行的步数上限',
  repeated: '相同的工具调用连续多次没有进展，已停止',
  degenerate: '模型输出陷入重复，已停止'
}

/**
 * 压缩提示给旧手机兜底的一整句（新手机用 `summary` / `steps` / `first` 自己拼）。措辞与电脑端
 * `chat.notice.compacted*` 同一口径：进行中压缩按步数，两轮之间压缩看是不是前面什么都没剩（`first`）。
 */
function compactionText(b: Extract<DisplayBlock, { kind: 'compaction' }>): string {
  if (b.steps !== undefined) return b.steps > 0 ? `此前 ${b.steps} 步已压缩为摘要` : '此前的步骤已压缩为摘要'
  return b.first ? '较早的对话已压缩为摘要' : '以上对话已压缩为摘要'
}

/**
 * 交付物的真实路径与大小（#121 阶段 3）：只认交付记录里解析好的那个路径，且磁盘上确实是文件才给；
 * 取不到（没记录 / 已删 / 不是文件）就都不给，不造。与 `deliverables:inspect` 的 path / size 同一口径。
 */
function deliveredStat(abs: string | undefined): { path: string; size: number } | undefined {
  if (!abs) return undefined
  try {
    const st = statSync(abs)
    return st.isFile() ? { path: abs, size: st.size } : undefined
  } catch {
    return undefined
  }
}

/**
 * 该次 present_files 交付的可用绝对路径：直接查桌面 `deliverables.ts` 的 `deliveredEntries` / `usablePath`
 *（会话边车 `delivered` 优先、缺边车回落历史入参；会话不存在 / 查不到这次调用 / 入参无效时不给任何路径，
 * 与 `deliverables:inspect` 回 []、`reveal` 回 invalid / not-found 同一口径，不另从手头的块 args 兜一层）。
 * 返回数组**与原始下标对齐**（`WebDelivered.index` / `reveal` 同口径）：缺项 / 非绝对路径留 `undefined` 占位、
 * 不滤掉，滤掉会让后面的项前移、挂错文件。
 */
function deliveredAbsolutePaths(sid: string | undefined, toolId: string): (string | undefined)[] {
  const r = deliveredEntries(sid, toolId)
  return typeof r === 'string' ? [] : r.entries.map((x) => (usablePath(x) ? x : undefined))
}

/** 某会话已登记预览按「交付物绝对路径」索引，供交付文件投影时挂 preview；只读本会话，读盘失败当作没有。 */
function previewsBySource(sid: string): Map<string, WebDeliveredPreview> {
  const map = new Map<string, WebDeliveredPreview>()
  try {
    for (const [source, p] of previewIndexBySourceSync(sid)) {
      const dir = previewDir(sid, p.id)
      map.set(source, {
        id: p.id,
        kind: p.kind,
        lanUrl: p.lanUrl,
        poster: dir ? existsSync(join(dir, 'poster.png')) : false,
        gzip: p.gzip === true
      })
    }
  } catch {
    /* 读不出预览：当作没有，不影响消息 */
  }
  return map
}

/* 过程块可见性（档位 → thinking / tool）：判定在 `shared/remote-web-plus.ts` 的 `partVisible`（与手机端共用）。 */

/**
 * 工具块 → 手机折叠行 part（#137）：命令取 `toolCommandOf(args.command)`（与流式 tool 帧同一口径），不下发完整入参与结果。
 * #203 命令与摘要都不再内联：`command` 只留折叠行显示的前 `TOOL_COMMAND_PREVIEW_CHARS` 字符，`chars` 是展开正文
 * （`toolBodyText(完整命令, 摘要)`）的长度，`id` = tool_use id（与展示下标无关），手机点开时按 `(sid, 'tool', id)` 拉。
 * 既没有命令也没有摘要（如只回了个 ok 的调用）没什么可拉的，照旧只带 name。
 */
function toolPart(b: Extract<DisplayBlock, { kind: 'tool' }>): WebPart {
  const command = toolCommandOf(b.args)
  const summary = b.summary?.trim() || undefined
  const head = command ? command.slice(0, TOOL_COMMAND_PREVIEW_CHARS) : undefined
  if (!command && !summary) return { k: 'tool', name: b.name }
  return {
    k: 'tool',
    name: b.name,
    ...(head ? { command: head } : {}),
    chars: toolBodyText(command, summary).length,
    id: b.id
  }
}

/**
 * 思考块 → 手机端 part（#203）：不超过 `THINKING_INLINE_CHARS` 的整段内联在 `text` 里（不拉取）；
 * 超过的出占位块——`text` 是空串（旧手机落到 `note` 只出一行空行，不再带预览），正文等手机点开时按
 * `(sid, src, id)` 发 `plus_thinking` 拉（见 thinking.ts）。`id` 是边车里的键，不用展示下标（会随删轮漂移）。
 */
function thinkingPart(text: string, src: WebPartSrc, id: string): WebPart {
  if (text.length <= THINKING_INLINE_CHARS) return { k: 'thinking', text }
  return { k: 'thinking', text: '', chars: text.length, src, id }
}

/**
 * 展示投影 → 手机端消息。助手的一轮只留最后那段正文（工作过程见 endReply），交付的文件、提示、处理过的交互卡的回执
 * 跟在它出现的位置；进行中插入的消息拆成一条用户消息排在中间。什么都不剩的返回空数组。
 * running = 这是进行中的那一轮：还没处理的计划在投影里和「审阅已结束」长得一样（都没有决定），这时不出回执。
 * sid / previews = 该会话的预览索引（toWebRange 传入）：present_files 交付的绝对路径命中时给 file 项挂 preview。
 * level = 消息显示档位（#137）：工具调用过程块只在 noThink / all 档下发，思考块只在 noTools / all 档下发（#121 起
 * 思考从 StoredSession.thinking 边车按 tool_use id 还原，旧会话无该字段就不产思考块）。
 */
export function toWebMessages(
  m: DisplayMessage,
  index: number,
  running = false,
  sid?: string,
  previews?: Map<string, WebDeliveredPreview>,
  level: MessageLevel = readDisplayLevel()
): WebMessage[] {
  const out: WebMessage[] = []
  const id = (): string => (out.length ? `${index}.${out.length}` : String(index))
  if (m.role === 'user') {
    if (m.quiet) return out
    // 成员会话里主智能体派来的任务：标题 + 「你的原话」（旧记录才有）+ 任务说明（note）。顺序与 PC 一致
    // （`ConvMessage.tsx` 的 task 分支：标题在 meta 行，正文是 note）；漏了 note 手机上就只剩一行标题。
    let text = m.task ? [m.task.title, m.task.quote, m.task.note].filter(Boolean).join('\n\n') || m.text : m.text
    // 只发了附件：代填的那句提问不是用户说的，不显示（同手机上发出时的样子）。
    if (m.attachments.length && text === ATTACHMENTS_ONLY_QUESTION) text = ''
    if (!text.trim() && !m.attachments.length) return out
    const attachments: WebAttachment[] = m.attachments.map((a) => ({ name: a.name, kind: a.kind, ref: a.ref }))
    out.push({ id: id(), role: 'user', text, attachments: attachments.length ? attachments : undefined, notify: m.notify })
    return out
  }
  let parts: WebPart[] = []
  let texts: string[] = []
  // 思考边车（#121）：按 tool_use id 取本步思考全文；旧会话无该字段 → 不产思考块。
  const thinking = sid ? getSession(sid)?.thinking : undefined
  // 收尾步思考边车（#195）：没有工具调用的最终回答那一步，思考按正文锚点记（见 services/thinking-anchor.ts）。
  const thinkingTail = sid ? getSession(sid)?.thinkingTail : undefined
  const endText = (): void => {
    const text = texts.join('\n\n').trim()
    texts = []
    if (text) parts.push({ k: 'text', text })
  }

  /** 只留最后那段正文，其余旁白丢掉（交付的文件、提示、回执照看）。 */
  const keepLastText = (list: WebPart[]): WebPart[] => {
    const keep = list.map((p) => p.k).lastIndexOf('text')
    return list.filter((p, i) => p.k !== 'text' || i === keep)
  }

  // 收尾步思考（#195）：按最后一个 text 块的原文查 thinkingTail。不用拼接后的整段——写入侧记的是单步
  // assistant 正文（截断续写时两段会被拼成一段，「最后一块的原文」才与它对得上）。
  let lastText = ''
  /**
   * 收尾这一段回复：只留最后那段正文，之前的旁白都是工作过程，不显示（见 WebMessage 的注释）。
   *
   * 进行中也一样：手机每收到一次推送都把这一轮重新归约一遍，写出新的一段就替换掉上一段（像电脑端的思考行）。
   * 已经结束的那一轮，最后那段就是最终回复；若最后一次工具调用之后一句话都没写（中断在工具调用上、
   * 只交付了文件），留的就是中断前那段旁白，别把仅有的内容也藏掉。交付的文件、提示、回执照看。
   */
  const endReply = (last: boolean): void => {
    endText()
    const next = keepLastText(parts)
    // 收尾步思考（#195）：没有工具调用的那一步，思考按最终回答正文的锚点记在 thinkingTail 边车
    // （见 services/thinking-anchor.ts）。保留下来的这段正文命中锚点就把它插在正文前（按档位可见）；
    // 命不中（旧会话、正文后来改写过）就不出块，宁可少一块也不张冠李戴。
    const at = next.map((p) => p.k).lastIndexOf('text')
    if (at >= 0 && lastText.trim() && partVisible(level, 'thinking')) {
      const anchor = thinkingTailAnchor(lastText)
      const think = thinkingTail?.[anchor]
      if (think) next.splice(at, 0, thinkingPart(think, 'tail', anchor))
    }
    if (next.length) out.push({ id: id(), role: 'assistant', parts: next, durationMs: last ? m.durationMs : undefined })
    parts = []
    lastText = ''
  }
  // 还没处理的卡片不出回执：手机上显示的是那张卡本身（对话末尾）。
  const receipt = (r: WebReceipt | null): void => {
    endText()
    if (r) parts.push(r)
  }
  for (const b of m.blocks) {
    if (b.kind === 'text') {
      texts.push(b.text)
      lastText = b.text
    } else if (b.kind === 'insert') {
      endReply(false)
      // 只带附件的插入（正文为空）也要出这一条：原先按正文判空整条丢掉，手机端就看不到它，
      // 发件箱里那条永远对不上回执，回合结束会误报「这一轮已结束，消息没有送达」。
      const attachments: WebAttachment[] = (b.attachments ?? []).map((a) => ({ name: a.name, kind: a.kind, ref: a.ref }))
      if (b.text.trim() || attachments.length) {
        out.push({ id: id(), role: 'user', text: b.text, attachments: attachments.length ? attachments : undefined })
      }
    } else if (b.kind === 'tool') {
      endText()
      // 思考块（#121）：本步思考记在该步首个 tool_use 的 id 上，遇到它就先出思考块（按档位可见）。
      const think = thinking?.[b.id]
      if (think && partVisible(level, 'thinking')) parts.push(thinkingPart(think, 'step', b.id))
      if (b.name === 'present_files' && b.status === 'ok') {
        const paths = (b.args as { paths?: unknown } | null)?.paths
        if (Array.isArray(paths)) {
          const resolved = deliveredAbsolutePaths(sid, b.id)
          // 每一项都占原始下标（与桌面交付卡 inspect 的数组下标、`reveal` 的 index 同一口径）：早期会话入参里的
          // 相对路径 / 非字符串项也出一块，只是不带 path / size——不挪后面的项，也不一边留占位一边跳过。
          paths.forEach((p, i) => {
            const abs = resolved[i]
            const pv = abs ? previews?.get(abs) : undefined
            const real = deliveredStat(abs)
            const file: WebDelivered = {
              tool: b.id,
              index: i,
              name: typeof p === 'string' ? basename(p) : '',
              ...(pv ? { preview: pv } : {}),
              ...(real ? { path: real.path, size: real.size } : {})
            }
            parts.push({ k: 'file', file })
          })
        }
      } else if (partVisible(level, 'tool')) parts.push(toolPart(b))
    } else if (b.kind === 'notice') {
      // 新块（#121 阶段 3）：`code` 定样式 / 图标，`text` 是算好的一整句——必填，旧手机走 `note` 兜底。
      endText()
      parts.push({ k: 'notice', code: b.code, text: NOTICE_TEXT[b.code] ?? b.code })
    } else if (b.kind === 'error') {
      // `text` 是原始 message（手机端自己配图标 / 样式，不加「出错：」前缀）。
      endText()
      parts.push({ k: 'error', text: b.message })
    } else if (b.kind === 'compaction') {
      endText()
      parts.push({
        k: 'compaction',
        text: compactionText(b),
        summary: b.summary,
        ...(b.first ? { first: true } : {}),
        ...(b.steps !== undefined ? { steps: b.steps } : {})
      })
    } else if (b.kind === 'agentcard') receipt(b.status === 'pending' ? null : agentReceipt(b.draft.name, b.status === 'accepted'))
    else if (b.kind === 'autotaskcard')
      receipt(b.status === 'pending' ? null : autotaskReceipt(b.draft.title, b.status === 'created'))
    // answers 缺省 = 还没回答（进行中）或从没回答过（旧记录），都不出回执。
    else if (b.kind === 'ask') receipt(b.answers === undefined ? null : askReceipt(b.questions, b.answers))
    else if (b.kind === 'plan') receipt(running && b.decision === 'cancelled' ? null : planReceipt(b.plan, b.decision))
    else endText()
  }
  endReply(true)
  return out
}

/** 展示投影 [start, end) → 手机端消息。running = 对话正在进行（投影的最后一条就是进行中的那一轮）。 */
export function toWebRange(all: DisplayMessage[], start: number, end: number, running: boolean, sid?: string): WebMessage[] {
  const previews = sid ? previewsBySource(sid) : undefined
  // 档位在一次投影里只读一次：同一页里的每条消息按同一个档位决定发不发过程块。
  const level = readDisplayLevel()
  const out: WebMessage[] = []
  for (let i = start; i < end; i++) {
    const report = sid ? reportOf(all, i, sid) : undefined
    const list = toWebMessages(report?.msg ?? all[i], i, running && i === all.length - 1, sid, previews, level)
    if (report) for (const m of list) if (m.role === 'assistant') m.from = report.from
    out.push(...list)
  }
  return out
}

/** 一页消息的密封后字符预算（#203）：中转单帧 1MiB、内网 1.5MiB，留 100k 余量给信封与估偏。 */
const PAGE_SEALED_BUDGET = 900_000

/**
 * 明文 UTF-8 字节 → 密封帧字符数的估算（`shared/remote-crypto.ts` 的 seal：base64 展开 4/3，外加约 80 字符的信封）。
 * 实测 454,093 对估算 454,084，偏小一点点但同一量级。
 */
export function sealedCharsEstimate(plainBytes: number): number {
  return Math.ceil((plainBytes * 4) / 3) + 80
}

/** `fitToBudget` 的结果：裁过的消息与它们对应的展示投影起始下标。 */
export interface FittedPage {
  messages: WebMessage[]
  /** 裁页后第一条消息对应的展示投影下标（没裁就是原 start）。 */
  start: number
}

/**
 * 把一页消息裁进封包预算（#203）：超预算就从页头按「展示投影下标」整组丢消息（同一条消息拆出来的「序号.1」
 * 一起丢，新 start 才对得上），直到估算的密封长度 ≤ 预算；至少留最新的一组（单条超预算也照发，交给 secure.ts 兜底）。
 * `shell` = 最终帧去掉 `messages` 的那层（t / sid / start / end / total …），用来估固定开销。
 */
export function fitToBudget(messages: WebMessage[], start: number, shell: Record<string, unknown>): FittedPage {
  const base = Buffer.byteLength(JSON.stringify({ ...shell, messages: [] })) - 2
  const sizes = messages.map((m) => Buffer.byteLength(JSON.stringify(m)))
  const suffix = new Array<number>(sizes.length + 1).fill(0)
  for (let i = sizes.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + sizes[i]
  /** 从第 from 条起到末尾装进帧里的明文字节数（[ + 各项 + 逗号 + ]）。 */
  const plainBytes = (from: number): number => {
    const n = sizes.length - from
    return n <= 0 ? base + 2 : base + 2 + suffix[from] + n - 1
  }
  const groupOf = (m: WebMessage): string => m.id.split('.')[0]
  let cut = 0
  while (cut < messages.length && sealedCharsEstimate(plainBytes(cut)) > PAGE_SEALED_BUDGET) {
    const key = groupOf(messages[cut])
    let next = cut
    while (next < messages.length && groupOf(messages[next]) === key) next++
    if (next >= messages.length) break
    cut = next
  }
  if (cut === 0) return { messages, start }
  const kept = messages.slice(cut)
  const newStart = Number(groupOf(kept[0]))
  return { messages: kept, start: Number.isFinite(newStart) ? newStart : start }
}

/**
 * 成员交差的回复（同电脑端 Conversation reportOf）：前一条是不显示的成员通知、本条正文以通知的标题（「前端已完成：任务」）
 * 开头。手机上画成该成员说的话——去掉标题行，带上成员的名字和头像；成员按标题开头的名字认（名单里最长的那个前缀，
 * 含已移除的）。绑定的定时任务只是告知的那条同理，以任务的身份显示。认不出是谁、或其后是主角色自己写的回复
 * （开头对不上标题）时返回 undefined，照常显示。成员对话里不这样处理（那里的通知不是成员交差）。
 */
function reportOf(all: DisplayMessage[], i: number, sid: string): { msg: DisplayMessage; from: WebSpeaker } | undefined {
  const m = all[i]
  const prev = all[i - 1]
  if (m?.role !== 'assistant' || prev?.role !== 'user' || !prev.quiet) return undefined
  const headline = prev.text.trim()
  const first = m.blocks[0]
  if (!headline || first?.kind !== 'text' || !first.text.startsWith(headline)) return undefined
  const s = getSession(sid)
  if (!s || s.parentId) return undefined
  let from: WebSpeaker | undefined
  if (prev.handoff && !prev.handoff.needsAction) {
    const title = prev.handoff.title.trim()
    const tasks = listTasks()
    const task = tasks.find((x) => x.ownerSessionId === sid && x.title === title) ?? tasks.find((x) => x.title === title)
    from = { name: title, personaId: task?.auth.personaId || 'general', task: true }
  } else {
    const lower = headline.toLowerCase()
    const who = (s.members ?? [])
      .filter((x) => lower.startsWith(x.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length)[0]
    if (who) from = memberFace(who)
  }
  if (!from) return undefined
  const text = first.text.slice(headline.length).replace(/^\s+/, '')
  // 只有标题、没有结论：留着标题那句，不出一条空回复。
  if (!text && m.blocks.length === 1) return { msg: m, from }
  return { msg: { ...m, blocks: text ? [{ ...first, text }, ...m.blocks.slice(1)] : m.blocks.slice(1) }, from }
}

/**
 * 刚发出的那条用户消息在手机端消息里的 id（发送回执带给手机，手机按它把先显示出来的那条换成真的，不按内容去猜）。
 * 刚起的这一轮，展示投影里最后一条用户消息就是它；用户消息不拆分，id 就是它的序号。
 */
export function lastUserMessageId(all: DisplayMessage[]): string | undefined {
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]
    if (m.role === 'user' && !m.notify && !m.quiet) return String(i)
  }
  return undefined
}

/** 进行中这一轮在展示投影里从哪条起：最后一条用户消息（含后台通知起的一轮）。 */
export function turnStartIndex(all: DisplayMessage[]): number {
  for (let i = all.length - 1; i >= 0; i--) if (all[i].role === 'user') return i
  return Math.max(0, all.length - 1)
}

/** 列表第二行：最近一条有正文的消息（用户或助手），去掉标记与多余空白。 */
export function previewOf(s: StoredSession): { text: string; role?: 'user' | 'assistant' } {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i]
    const parts: ContentPart[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
    const text = parts
      .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text' && !p.listing)
      .map((p) => p.text)
      .join(' ')
      .replace(/<[^>]{1,80}>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    return { text: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text, role: m.role }
  }
  return { text: '' }
}

type WebMember = { id: string; name: string; avatar?: string; personaId?: string }

/**
 * 挂载的文件夹名与项目成员（列表的群组头像、对话页标题下的说明），同电脑端 memberPersona：
 * 已移除的成员不算；用户 @ 加入的角色用角色本身的名字与头像；主智能体创建的成员以成员会话 id 为种子，
 * 形状用创建时存下的（老成员没存，按旧取法 'auto'）。
 */
export function sessionExtras(m: ChatSessionMeta): { folder?: string; members?: WebMember[] } {
  const folder = typeof m.focusRoot === 'string' && m.focusRoot.trim() ? basename(m.focusRoot.replace(/[\\/]+$/, '')) : undefined
  const members = (m.members ?? []).filter((x) => !x.removed).map(memberFace)
  return { folder, members: members.length ? members : undefined }
}

function memberFace(x: MemberRef): WebMember {
  const own = x.origin === 'mention' ? getPersona(x.personaId) : null
  if (own) return { id: own.id, name: own.name, avatar: own.avatar, personaId: own.id }
  return { id: x.sessionId, name: x.name, avatar: JSON.stringify({ shape: isAvatarShape(x.shape) ? x.shape : AUTO_SHAPE }) }
}

/**
 * 成员在等你处理的卡该显示在哪个主对话、署谁的名（同电脑端 MemberAsks）：成员会话里的提问 / 计划 / 选文件夹 → 它的主对话；
 * 主角色建成员时为新成员选文件夹（主对话自己的卡，带成员名）→ isNew。其余的卡返回 undefined（照常显示在自己的对话里）。
 */
export function promptMember(view: PromptView): WebPromptMember | undefined {
  const s = getSession(view.sessionId)
  if (s?.parentId) {
    const main = getSession(s.parentId)
    const ref = main?.members?.find((x) => x.sessionId === s.id)
    if (!main) return undefined
    if (!ref) return { sid: main.id, name: s.title || '成员', id: s.id }
    return { sid: main.id, ...memberFace(ref) }
  }
  if (view.kind === 'mount' && view.member) return { sid: view.sessionId, name: view.member, isNew: true }
  return undefined
}

/**
 * 交互卡最终归属的显示会话：成员会话产生的卡归它的主对话；父会话已不存在（孤儿成员）时归成员会话自身。
 * 与 promptMember 的口径一致，但 promptMember 只服务「成员在等你处理」的展示分支，孤儿会返回 undefined。
 */
export function promptOwnerSid(view: Pick<PromptView, 'sessionId'>): string {
  const own = view.sessionId
  const parent = getSession(own)?.parentId
  return parent && getSession(parent) ? parent : own
}

/**
 * 这张卡是否该出现在指定会话的界面里。两种会话 id 都算：
 *  · 卡自己的会话 id（手机打开成员页时，成员会话产生的卡仍要补发给它）；
 *  · 卡最终归属的显示会话 id（手机打开主对话时，成员会话的卡要补发到主对话）。
 * 只用于补发匹配；桌面 / 手机各自原有的投影分支不变。
 */
export function promptBelongsToSession(view: Pick<PromptView, 'sessionId'>, sessionId: string): boolean {
  return view.sessionId === sessionId || promptOwnerSid(view) === sessionId
}

/** 推送通知与胶囊同一句：只写谁在等什么（同电脑端，不写问题的具体内容）。 */
export function memberWaitText(view: PromptView, m: WebPromptMember): string {
  if (view.kind === 'ask') return `${m.name}在等你回答`
  if (view.kind === 'plan') return `${m.name}在等你批准计划`
  return m.isNew ? `新成员${m.name}在等你选择文件夹` : `${m.name}在等你选择文件夹`
}

/** 手机端能看到的角色：已启用的全部角色（手机版是主人自己的设备，不按回复范围过滤）。 */
export function personaList(): WebPersona[] {
  return listPersonas(true).map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    model: p.model,
    avatar: p.avatar,
    avatarImage: p.avatarImage,
    enabled: p.enabled
  }))
}

interface ConfigProvider {
  id?: unknown
  name?: unknown
  enabled?: unknown
  purpose?: unknown
  models?: unknown
}
interface ConfigModel {
  id?: unknown
  name?: unknown
  enabled?: unknown
}

/** 可在对话里选用的模型：已启用的对话服务商 × 已启用的模型（同电脑端输入框的模型选择器）。 */
export function modelList(): WebModel[] {
  const out: WebModel[] = []
  try {
    const raw = (getConfig().models ?? {}) as { providers?: unknown }
    const providers = Array.isArray(raw.providers) ? (raw.providers as ConfigProvider[]) : []
    for (const p of providers) {
      if (!p || typeof p.id !== 'string' || p.enabled !== true || (p.purpose ?? 'llm') !== 'llm') continue
      const provider = typeof p.name === 'string' && p.name ? p.name : p.id
      for (const m of Array.isArray(p.models) ? (p.models as ConfigModel[]) : []) {
        if (!m || typeof m.id !== 'string' || !m.id || m.enabled !== true) continue
        out.push({ ref: `${p.id}:${m.id}`, name: typeof m.name === 'string' && m.name ? m.name : m.id, provider })
      }
    }
  } catch {
    /* 配置读不出：当作没有可选的模型 */
  }
  return out
}

/** 对话发消息时实际用的模型（同 adapter.sendText 的取法：对话自己的 → 角色的 → 最近使用的）及其显示名。 */
export function sessionModel(m: ChatSessionMeta, models: WebModel[] = modelList()): { model?: string; modelName?: string } {
  const persona = m.personaId ? getPersona(m.personaId) : null
  const r = resolveModelRefOrNull(m.model) ?? resolveModelRefOrNull(persona?.model) ?? resolveDefaultModel()
  if (!r) return {}
  const ref = `${r.providerId}:${r.model}`
  return { model: ref, modelName: models.find((x) => x.ref === ref)?.name ?? r.model }
}

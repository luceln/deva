/**
 * 把 provider 消息记录归约成渲染层的展示消息（重开对话时重建对话流）。
 */
import type {
  AttachmentChip,
  DisplayBlock,
  DisplayMessage,
  PendingMemberReq,
  PendingReqBlock
} from '../../shared/chat-protocol'
import { basename } from 'node:path'
import { type ContentPart, type Message } from '../providers/types'
import { TOOL_SEARCH, USAGE_SUMMARY, isUsageGateResult } from './tool-search'
import { MEMBER_NOTICE_TAG, MEMBER_TASK_MARKER, parseReportBlock, parseTaskMessage } from './members'
import { normalizeAgentDraft, normalizeAutotaskDraft } from '../../shared/drafts'
import {
  GENERAL_SUBAGENT
} from './subagents'
import { getSubagentMeta, subagentIdFor } from './subagent-store'
import {
  parseHandoff
} from './handoff'
import {
  type TodoEntry
} from './todos'
import {
  cachedSession,
  getSession,
  listSessions,
  markPendingReq,
  peekPendingReq,
  persistIndex,
  save as saveProject,
  sessionStamp,
  type StoredNotice,
  type StoredSession
} from './chat-store'
/*
 * 只看一张卡（不列全表）：草稿转正卡的状态要以**卡本身**为准，见 `reqCardBlock` 的 reqdraft 分支。
 * 这里依赖方向是 display → store → chat-store，与 chat-store 无环。
 */
import { getCard, onBoardChanged } from './board-store'
import {
  ATTACH_FOLDER_PREFIX,
  ATTACH_PATH_PREFIX,
  ATTACH_TEXT_PREFIX
} from './attachments'
import { isEn } from '../locale'
import {
  displaySummary,
  insertBody,
  isAutoNudge,
  isClearedMarker,
  isCompactionSummary,
  isTaskNotification,
  NOTIFY_MARKER
} from './compaction'
import { parseAskQuestions } from './ask-questions'
import { shownText } from './skill-invoke'
import { repairDanglingToolUses } from './chat-history'
import {
  TRUNCATED_FLAG
} from './loop-support'
import { busySessions, backgroundSubagents } from './chat-state'

/** base64 串解码后的字节数。 */
function base64Bytes(b64: string): number {
  return Math.max(0, Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0))
}

/**
 * 图片附件的 ref。按轮删除后后面的消息下标会前移，同一个「下标:块下标」可能换成另一张图——带上内容指纹
 * （长度 + 中段几个字符，不必整串哈希），取图时对不上就不给，界面按 ref 缓存的缩略图也不会张冠李戴。
 */
export function imageRef(msgIndex: number, partIndex: number, data: string): string {
  const mid = Math.floor(data.length / 2)
  return `${msgIndex}:${partIndex}:${data.length.toString(36)}${data.slice(mid, mid + 8)}`
}

/**
 * 一条消息里的附件贴片：图片 / 文档块在前，带附件前缀的文本块（文本文件、文件夹、只给位置的文件）在后。
 * skip = 不当附件看的那个文本块（用户消息的提问正文：它即便以附件前缀开头也是用户的话）。
 */
function attachmentChips(
  parts: ContentPart[],
  msgIndex: number,
  skip?: Extract<ContentPart, { type: 'text' }>,
  partOffset = 0
): AttachmentChip[] {
  const atts: AttachmentChip[] = []
  parts.forEach((p, pi) => {
    if (p.type === 'image')
      atts.push({
        name: p.name ?? '图片',
        kind: 'image',
        size: base64Bytes(p.data),
        ref: imageRef(msgIndex, pi + partOffset, p.data)
      })
    else if (p.type === 'document') atts.push({ name: p.name ?? '文档', kind: 'document', size: base64Bytes(p.data) })
  })
  for (const tp of parts) {
    if (tp.type !== 'text' || tp === skip) continue
    if (tp.text.startsWith(ATTACH_TEXT_PREFIX)) {
      // 注入形如「前缀 + 文件名\n```\n正文\n```」，大小按正文算。
      const body = tp.text.slice(tp.text.indexOf('\n') + 1).replace(/^```\n/, '').replace(/\n```$/, '')
      atts.push({
        name: tp.text.slice(ATTACH_TEXT_PREFIX.length).split('\n')[0].trim(),
        kind: 'text',
        size: Buffer.byteLength(body, 'utf8')
      })
    } else if (tp.text.startsWith(ATTACH_FOLDER_PREFIX)) {
      const dir = tp.text.slice(ATTACH_FOLDER_PREFIX.length).split('\n')[0].trim()
      atts.push({ name: basename(dir) || dir, kind: 'folder', path: dir })
    } else if (tp.text.startsWith(ATTACH_PATH_PREFIX)) {
      const file = tp.text.slice(ATTACH_PATH_PREFIX.length).split('\n')[0].trim()
      atts.push({ name: basename(file) || file, kind: 'file', path: file })
    }
  }
  return atts
}

/**
 * 随插入消息送达的附件贴片（见 chat-inserts.ts）：parts 是那条工具结果回灌消息的内容块，msgIndex 是它在对话
 * 记录里的下标。回灌消息里别的文本块（工具结果之外的通知、插入消息正文）都不以附件前缀开头，不会被误认。
 */
export function insertAttachmentChips(parts: ContentPart[], msgIndex: number, partOffset = 0): AttachmentChip[] {
  return attachmentChips(parts, msgIndex, undefined, partOffset)
}

/** 插入成员当前工作的任务消息（见 members.ts）：执行步骤里显示时去掉标记前缀。 */
export function plainTaskText(text: string): string {
  return text.startsWith(MEMBER_TASK_MARKER) ? text.slice(MEMBER_TASK_MARKER.length) : text
}

/** 一条真实用户消息的展示：成员会话里主智能体派来的任务另带 task（见 members.ts），其余原样。 */
function userDisplay(text: string, attachments: AttachmentChip[]): DisplayMessage {
  const t = parseTaskMessage(text)
  if (!t) return { role: 'user', text, attachments }
  return {
    role: 'user',
    text: t.note,
    attachments,
    task: { owner: t.owner, title: t.task, quote: t.quote, note: t.note }
  }
}

/** StoredNotice → 展示块（错误红框 / 弱化提示）。 */
function noticeToBlock(nt: StoredNotice): DisplayBlock {
  if (nt.kind === 'error') return { kind: 'error', message: nt.message ?? (isEn() ? 'Request failed.' : '请求失败。') }
  return { kind: 'notice', code: nt.code ?? 'empty' }
}

/**
 * 重建展示气泡时可选的边车来源。
 *
 * **为什么收成一个对象**：这里原有 12 个位置参数（`proposals` / `notices` / `asks` / `autotasks` /
 * `plans` / `reqproposals` …），其中好几个是同一形状的 `Record<string, …>`。按位置传时**插错位 TS 不报错**
 * —— 运行期表现是「问答卡的答案显示到定时任务卡上」这种静默错位。改用具名对象后，加边车不可能再错位。
 *
 * 每个字段的语义与 `StoredSession` 上同名边车一致（见 `chat-store.ts`）。
 */
export interface DisplaySources {
  proposals?: Record<string, 'accepted' | 'rejected'>
  notices?: StoredNotice[]
  asks?: Record<string, { answers: string[] | null }>
  summaries?: Record<string, string>
  plans?: NonNullable<StoredSession['plans']>
  autotasks?: Record<string, { status: 'created' | 'dismissed'; taskId?: string }>
  todos?: TodoEntry[]
  /** 子智能体 id → 类型与任务标题（来自子智能体记录索引），给续聊卡补标题。 */
  subagentLookup?: (id: string) => { agent: string; description: string } | undefined
  background?: Record<string, 'running' | 'ok' | 'error'>
  durations?: Record<string, number>
  /** messages[0] 在整份对话记录里的下标：只转换末尾几条时（如 emitTurnStart）图片的 ref 仍指向记录里的真实位置。 */
  indexBase?: number
  /** 成员交差回传的判断与拍板边车（W4，见 StoredSession.reports）。 */
  reports?: NonNullable<StoredSession['reports']>
  /** 会话内需求卡的终态边车（M1，见 StoredSession.reqproposals）。 */
  reqproposals?: NonNullable<StoredSession['reqproposals']>
}

/**
 * provider Message[] → 展示消息序列（供切换/重开会话时重建气泡）。
 * 工具结果回灌消息不单独成气泡，而是回填上一条 assistant 的工具卡状态；
 * 附件仅重建为「名称 + 类型」的贴片（不回传 base64）。思考块为易逝态，不重建。
 * `notices` 边车（错误红框 / 截断 / 空回合）按 after 位置就地插回——它们不在 messages 里
 * （不属于模型上下文），此处还原后重开对话即可再见，而不再只剩自己发的消息。
 */
export function toDisplayMessages(messages: Message[], sources: DisplaySources = {}): DisplayMessage[] {
  const {
    proposals = {},
    notices = [],
    asks = {},
    summaries = {},
    plans = {},
    autotasks = {},
    todos = [],
    subagentLookup,
    background = {},
    durations = {},
    indexBase = 0,
    reports = {},
    reqproposals = {}
  } = sources
  const out: DisplayMessage[] = []
  /** 正在处理的消息在整份对话记录里的下标（图片附件的 ref 用）。 */
  let curIndex = indexBase
  let lastAssistant: Extract<DisplayMessage, { role: 'assistant' }> | null = null

  // 预扫：收集所有已存在 tool_result 的 toolUseId。用于判定 ask_user 是否「曾被答复过」——
  // 旧数据（本次修复前建的对话）无 asks 边车但有 tool_result，据此仍渲染为已答态（逐题回落「未作答」），
  // 而非误显为一张可再次点选的交互卡。真正从未答复的（无 result 无边车）才留作交互态。
  // 顺带收集每次 run_subagent 派出的子智能体（id 由调用 id 确定性派生），记录已被清理时续聊卡仍能取到标题。
  const resultIds = new Set<string>()
  // 没查用法就调用、被拦下的按需加载工具（见 tool-search.ts）：画成一步「查看用法」（同流式），不画失败、不铸名片。
  const gatedIds = new Set<string>()
  const subagentOrigins = new Map<string, { agent: string; description: string }>()
  for (const m of messages) {
    if (typeof m.content === 'string') continue
    for (const p of m.content) {
      if (p.type === 'tool_result') {
        resultIds.add(p.toolUseId)
        if (isUsageGateResult(p.content)) gatedIds.add(p.toolUseId)
      } else if (p.type === 'tool_use' && p.name === 'run_subagent') {
        const input = (p.input ?? {}) as { agent?: unknown; description?: unknown }
        subagentOrigins.set(subagentIdFor(p.id), {
          agent: typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : GENERAL_SUBAGENT.name,
          description: typeof input.description === 'string' ? input.description.trim() : ''
        })
      }
    }
  }
  const lookupSubagent = (id: string): { agent: string; description: string } | undefined =>
    subagentLookup?.(id) ?? subagentOrigins.get(id)
  const todoById = new Map(todos.map((e) => [e.id, e]))

  // after → 该位置应插入的提示（一轮通常至多一条，用数组以防同位置多条）。
  const noticesAfter = new Map<number, StoredNotice[]>()
  for (const nt of notices) {
    const arr = noticesAfter.get(nt.after)
    if (arr) arr.push(nt)
    else noticesAfter.set(nt.after, [nt])
  }
  const flushNotices = (n: number): void => {
    const arr = noticesAfter.get(n)
    if (!arr) return
    for (const nt of arr) {
      // 与流式同形（渲染层把终态提示追加进本轮 assistant 气泡）：前一条展示消息是 assistant 即并入其末尾，
      // 不另起气泡（否则重开后多出一个头像，像一条新回复）；本轮无任何 assistant 输出（前一条是用户气泡）
      // 时才自成一条，同流式那条仅含提示的占位气泡。
      const prev = out[out.length - 1]
      if (prev?.role === 'assistant') prev.blocks.push(noticeToBlock(nt))
      else out.push({ role: 'assistant', blocks: [noticeToBlock(nt)] })
      // 提示锚在回合末，其后紧随新用户轮——断开 tool_result 回填链，避免误填。
      lastAssistant = null
    }
  }

  // 处理单条消息（早退用 return 代替原 for...of 的 continue，以便每条处理完统一 flush 提示）。
  // next = 下一条消息（压缩摘要据此分辨两轮之间 / 一轮进行中）。
  const processOne = (m: Message, next: Message | undefined): void => {
    if (m.role === 'assistant') {
      const parts: ContentPart[] =
        typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
      const blocks: DisplayBlock[] = []
      for (const p of parts) {
        if (p.type === 'text' && p.text) blocks.push({ kind: 'text', text: p.text })
        else if (p.type === 'tool_use') {
          // propose_agent 铸成角色名片（惰性提议）；ask_user 铸成提问卡（含答复回填）；其余工具照常铸工具卡。
          // 被输出上限截断的调用一律是普通工具卡（与流式一致）：它参数残缺、从未执行，不是能答复的卡。
          const kind = (p.input as Record<string, unknown> | null)?.[TRUNCATED_FLAG] === true ? '' : p.name
          // 会话内需求卡（M1）：由 `reqproposals` 边车里的重建种子还原，终态一并合回。
          // 与 `agentcard` / `autotaskcard` 同构——卡片本体来自 tool_use 入参，边车只补之后才产生的部分。
          const reqCard = reqCardBlock(p.id, kind, p.input, reqproposals)
          if (reqCard) blocks.push(reqCard)
          else if (gatedIds.has(p.id))
            blocks.push({
              kind: 'tool',
              id: p.id,
              name: TOOL_SEARCH,
              args: { names: [p.name] },
              status: 'ok',
              summary: USAGE_SUMMARY
            })
          else if (kind === 'propose_agent')
            blocks.push({
              kind: 'agentcard',
              id: p.id,
              draft: normalizeAgentDraft(p.input),
              status: proposals[p.id] ?? 'pending'
            })
          else if (kind === 'create_task')
            blocks.push({
              kind: 'autotaskcard',
              id: p.id,
              draft: normalizeAutotaskDraft(p.input),
              status: autotasks[p.id]?.status ?? 'pending',
              taskId: autotasks[p.id]?.taskId
            })
          else if (kind === 'ask_user')
            blocks.push({
              kind: 'ask',
              id: p.id,
              questions: parseAskQuestions(p.input),
              // 有边车 → 用边车答复（null=取消）；无边车但有 tool_result（旧数据）→ 空数组占位，
              // 逐题回落「未作答」；两者皆无（真正未答复）→ undefined，重开后仍是可交互卡。
              answers: asks[p.id] ? asks[p.id].answers : resultIds.has(p.id) ? [] : undefined
            })
          else if (kind === 'exit_plan')
            blocks.push({
              kind: 'plan',
              id: p.id,
              plan: typeof (p.input as { plan?: unknown })?.plan === 'string'
                ? ((p.input as { plan: string }).plan)
                : '',
              // 有边车 → 用边车决定（null = 中止/取消 → cancelled）；无边车但有 tool_result（旧数据）→
              // 视为已决（keep）占位；两者皆无（回合半途夭折）→ cancelled。一律终态、只读。
              decision: plans[p.id]
                ? (plans[p.id].decision ?? 'cancelled')
                : resultIds.has(p.id)
                  ? 'keep'
                  : 'cancelled',
              ...(plans[p.id]?.feedback ? { feedback: plans[p.id].feedback } : {})
            })
          else if (kind === 'todo_write') {
            // 只有令清单全部完成的那次写入落成「已完成清单」卡；其余写入不画（进度在胶囊里）。
            const e = todoById.get(p.id)
            if (e?.done) blocks.push({ kind: 'todolist', id: p.id, title: e.title, items: e.items })
          } else
            blocks.push({
              kind: 'tool',
              id: p.id,
              name: p.name,
              args:
                kind === 'run_subagent' || kind === 'send_to_subagent'
                  ? subagentDisplayArgs(kind, p.input, lookupSubagent, background[p.id] !== undefined)
                  : p.input,
              status: 'ok',
              summary: summaries[p.id]
            })
        }
      }
      // 同一轮内、仅被 tool_result 隔开的连续 assistant 段并入上一条展示气泡（与流式「一轮一头像」对齐）：
      // 有工具调用时，一轮在持久化历史里是多条 assistant 被 tool_result(user) 隔开，逐条成气泡会让重开后
      // 每段各显一个头像（像输出了多次）。lastAssistant 非空即代表「自上条 assistant 起只隔了 tool_result
      // 回灌」——真实用户轮 / 压缩摘要 / 提示气泡都会把它置空，从而使其后的 assistant 另起新气泡（新头像）。
      if (lastAssistant) {
        lastAssistant.blocks.push(...blocks)
      } else {
        const msg: Extract<DisplayMessage, { role: 'assistant' }> = { role: 'assistant', blocks }
        out.push(msg)
        lastAssistant = msg
      }
      // 耗时记在本轮第一个 tool_use 上，落到它所在的展示气泡（一轮一气泡）。
      for (const p of parts)
        if (p.type === 'tool_use' && durations[p.id] !== undefined) lastAssistant.durationMs = durations[p.id]
      return
    }

    // user

    // 压缩摘要（带标记的 user 消息）：被压的消息照常显示，这里只在边界画一条提示（摘要正文默认折叠）。
    if (isCompactionSummary(m) && typeof m.content === 'string') {
      const summary = displaySummary(m.content)
      // 一轮进行中压缩（其后紧跟助手消息）：画成这一轮执行步骤里的一个节点，不断开合并链——其后的步骤仍并入
      // 同一个气泡。步数同折叠条的算法（工具调用 / 提问 / 计划各一步）。旧版压缩把本轮请求挪到了摘要前、
      // 删掉了已完成的步骤，这时还没有气泡，节点开一个新气泡、步数为 0。
      if (next?.role === 'assistant') {
        const steps = lastAssistant
          ? lastAssistant.blocks.filter((b) => b.kind === 'tool' || b.kind === 'ask' || b.kind === 'plan').length
          : 0
        const block: DisplayBlock = { kind: 'compaction', summary, steps }
        if (lastAssistant) lastAssistant.blocks.push(block)
        else {
          const msg: Extract<DisplayMessage, { role: 'assistant' }> = { role: 'assistant', blocks: [block] }
          out.push(msg)
          lastAssistant = msg
        }
        return
      }
      // 两轮之间：自成一条（不画头像与角色名），其后紧跟真实用户轮。
      out.push({
        role: 'assistant',
        blocks: [{ kind: 'compaction', summary, ...(out.length === 0 ? { first: true } : {}) }]
      })
      lastAssistant = null
      return
    }

    // 清空上下文标记（带标记的 user 消息）：不删任何消息，只在边界画一条分隔线。
    // `count` = 该标记之前的消息条数（界面文案「之上 N 条不再发给模型」用它）。
    // 与压缩摘要不同：这里**不**把后续步骤并进同一气泡——清空之后的助手回复属于新的上下文，必须自己开一条。
    if (isClearedMarker(m)) {
      const block: DisplayBlock = { kind: 'cleared', count: curIndex }
      out.push({ role: 'assistant', blocks: [block] })
      lastAssistant = null
      return
    }

    // 引擎注入的自愈引导（截断续写 / 空回合追问）：不是用户说的话，不成气泡，也不断开合并链——
    // 其后的助手续写并入同一个气泡，看起来就是一次连贯的回复。
    if (isAutoNudge(m)) return

    // 后台任务通知：一轮的起点（与 isTurnStart 同义，轮下标照常对齐），展示为一行系统通知（取标记后的首行）。
    if (isTaskNotification(m) && typeof m.content === 'string') {
      const handoff = parseHandoff(m.content)
      /*
       * 成员交差的结构化回传（W4，见 chat-members.ts）：正文里编码了按步骤、要不要拍板、改动清单。
       * 界面据此画回传卡。缺省字段（判断 / 拍板）从边车取——它们是**交差之后**才产生的，
       * 不写在消息里（压缩重排不影响 id，见 StoredSession.reports）。
       */
      const parsed = parseReportBlock(m.content)
      const report = parsed
        ? {
            ...parsed,
            ...(reports[parsed.id]?.verdict ? { verdict: reports[parsed.id]?.verdict } : {}),
            ...(reports[parsed.id]?.decision ? { decision: reports[parsed.id]?.decision } : {})
          }
        : undefined
      out.push({
        role: 'user',
        text: noticeHeadline(m.content),
        attachments: [],
        notify: true,
        // 成员交差的轮起点不显示（其后那条回复以成员身份呈现）；带回传卡的也不显示这一行——卡片自己就是它。
        ...(m.content.includes(MEMBER_NOTICE_TAG) || (handoff && !handoff.needsAction) ? { quiet: true as const } : {}),
        ...(handoff ? { handoff } : {}),
        ...(report ? { report } : {})
      })
      lastAssistant = null
      return
    }

    if (typeof m.content === 'string') {
      out.push(userDisplay(shownText(m.content), []))
      // 真实用户轮：断开 assistant 合并链，其后的 assistant 段另起新气泡（新头像）。
      lastAssistant = null
      return
    }
    const parts = m.content
    if (parts.some((p) => p.type === 'tool_result')) {
      // 工具结果回灌：回填上一条 assistant 的工具卡状态，不生成气泡
      if (lastAssistant) {
        for (const p of parts) {
          if (p.type !== 'tool_result') continue
          const b = lastAssistant.blocks.find(
            (x): x is Extract<DisplayBlock, { kind: 'tool' }> => x.kind === 'tool' && x.id === p.toolUseId
          )
          if (!b) continue
          b.status = p.isError && !gatedIds.has(b.id) ? 'error' : 'ok'
          // 后台子智能体：这条结果只是「已在后台启动」，Task 卡的真实状态看运行表与 background 边车。
          const bg = background[b.id]
          if (backgroundSubagents.has(b.id)) b.status = 'running'
          else if (bg === 'running') {
            // 边车停在 running 却已不在运行：派出后应用退出过（或回滚撤销复活了被中止的那次派发），它没能跑完。
            b.status = 'error'
            b.summary = '后台运行已中断'
          } else if (bg) b.status = bg
        }
        // 随这步工具结果交给模型的插入消息：执行步骤里的一个节点，排在本步之后。
        // 连发多条时每条各自成一个块（见 takeInsertsList）；每条只带自己那段附件（上一段之后、本条正文之前）。
        let segStart = 0
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i]
          if (p.type !== 'text') continue
          const inserted = insertBody(p.text)
          if (inserted === null) continue
          const attachments = insertAttachmentChips(parts.slice(segStart, i), curIndex, segStart)
          segStart = i + 1
          lastAssistant.blocks.push({
            kind: 'insert',
            text: plainTaskText(inserted),
            ...(attachments.length ? { attachments } : {})
          })
        }
      }
      return
    }

    // 真实用户消息（可能带附件）：附件在前、提问正文在最后一个 text 块
    const textParts = parts.filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
    const atts = attachmentChips(parts, curIndex, textParts[textParts.length - 1])
    const question = textParts.length ? shownText(textParts[textParts.length - 1]) : ''
    out.push(userDisplay(question, atts))
    // 真实用户轮：断开 assistant 合并链，其后的 assistant 段另起新气泡（新头像）。
    lastAssistant = null
  }

  // 提示可能锚在最前（after=0，几乎不出现）、任意消息之后、或全部消息之后（after=length，最常见）。
  flushNotices(0)
  for (let i = 0; i < messages.length; i++) {
    curIndex = indexBase + i
    processOne(messages[i], messages[i + 1])
    flushNotices(i + 1)
  }
  return out
}

/** 通知消息（NOTIFY_MARKER 开头）的展示标题：标记之后的首行。 */
function noticeHeadline(content: string): string {
  return content.slice(NOTIFY_MARKER.length).split('\n')[0].trim()
}

/**
 * 需求卡的重建（M1）：把 `reqproposals` 边车里的种子还原成七种 `DisplayBlock` 之一
 * （reqdraft / reqcard / reqdecision / reqadvance / reqcloseout / reqknowledge / reqresearch）。
 *
 * 与 `agentcard` / `autotaskcard` 同一套做法——**入参 + 边车**：
 *  · 卡片正文里能从 `tool_use` 入参拿到的（决策结论、stage、推进依据）就现取；
 *  · 只有「之后才产生的」（卡号、标题快照、用户终态）从边车取。
 *
 * 返回 `null` = 这个调用不出卡（不是需求卡的调用，或边车没有它——后者说明是 M1 之前的旧数据）。
 * 不出的情形要**老老实实退回普通工具卡**，不能凭工具名猜着造一张卡：那会造出空卡（读不到的字段）。
 */
function reqCardBlock(
  toolUseId: string,
  name: string,
  input: unknown,
  reqproposals: NonNullable<DisplaySources['reqproposals']>
): DisplayBlock | null {
  const entry = reqproposals[toolUseId]
  // 没有记录，或记录里缺 `seed`（旧数据 / 边车被别的东西串进来）→ 退回普通工具卡，不造半张卡。
  if (!entry || !entry.seed) return null
  const { seed, status } = entry
  const a = (input ?? {}) as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')

  if (seed.kind === 'reqdraft') {
    /*
     * 终态**以卡本身为准**，边车只当「用户当时点过什么」的记录。
     *
     * 草稿转正有两条路，只有一条会回写边车：
     *  · 点会话里的 C 卡 → 走 `req-resolve` 的 `resolveDraft`，边车标 `accepted`；
     *  · 在看板上点「确认成立」→ 走 `board-card.ts` 的 `confirmDraft`，**只改 `card.draft`**，
     *    会话边车停在 `pending`（`board-notice.ts` 明写领域写操作不该知道会话，所以那边不写）。
     *
     * 后一条路会让停靠区一直挂着一张「草稿，尚未确认」的死卡：卡早已是正式卡，点下去只会
     * 回「已经是正式卡了」。所以 `pending` 时补问一次卡：卡已转正就按 `accepted` 呈现。
     *
     * 只覆盖 `pending`：`accepted` / `rejected` 是用户当时的真实动作，不复算、不覆盖。
     * 卡被删了（`getCard` 返回 null）就保持 `pending`——那时该让用户点「取消」，不是替她判定。
     */
    const live = status === 'pending' && seed.cardId ? getCard(seed.cardId) : null
    const resolved = live && live.draft === false ? 'accepted' : status
    return {
      kind: 'reqdraft',
      id: toolUseId,
      seq: seed.seq,
      title: seed.title,
      columnLabel: seed.columnLabel,
      sessionTitle: seed.sessionTitle,
      status: resolved === 'pending' ? 'pending' : resolved === 'accepted' ? 'accepted' : 'rejected',
      cardId: seed.cardId,
      ...(seed.claim === false ? { claim: false } : {}),
      ...(entry.error ? { error: entry.error } : {})
    }
  }

  /*
   * B 建卡确认卡（M2）：板上没有卡，卡面（标题 / 正文 / 类型）**全部从工具入参重解析**
   * ——边车只存定格项（项目 id / 会话名 / 判重命中），见 `ReqProposalSeed` 的 `reqcard` 分支。
   *
   * `status` 的映射：`accepted` = 已建卡（界面显示「已创建并认领」），`rejected` = 不建；
   * 其余（`held` 等 F 卡的终态）对 B 卡不该出现，一律当 `pending`（可继续点）而不是当成已处置
   * ——那会让卡永远点不动而用户不知道发生了什么。
   */
  if (seed.kind === 'reqcard')
    return {
      kind: 'reqcard',
      id: toolUseId,
      title: str(a.title),
      /* 描述优先读种子（#216），缺则回落工具入参：老边车没有 `description`，只读种子会让老对话里
         的 B 卡描述变空白（同 `reqdecision` 的 conclusion 口径）。 */
      desc: typeof seed.description === 'string' ? seed.description : str(a.description),
      cardKind: a.kind === 'bug' ? 'bug' : 'req',
      sessionTitle: seed.sessionTitle,
      /* 判重命中才带 `dup`（与 `entry.error` 同一写法：命中才带、没命中不带键，不是 undefined）。
         只搬数据，句子由界面按 `draft` / `closed` 选 i18n 词条组装。 */
      ...(seed.dup ? { dup: seed.dup } : {}),
      status: status === 'accepted' ? 'accepted' : status === 'rejected' ? 'rejected' : 'pending'
    }

  if (seed.kind === 'reqdecision')
    return {
      kind: 'reqdecision',
      id: toolUseId,
      /*
       * 结论与 stage **优先读种子**（M2 起种子自带这两项），缺则回落工具入参。
       *
       * 为什么两条来源都要，而不是只留种子：
       *  - 种子是**唯一真源**：流式铸卡（`tool_result` 事件）与重开重建（这里）都读它，
       *    两处形状天然一致，不会出现「流式显示的结论对、重开变成空」；
       *  - 回落入参是为了**兼容 M1 时期写下的旧边车**：那些 `reqdecision` 种子没有这两项，
       *    若只读种子，老对话一重开，D 卡结论就变成空白（用户以为决策丢了）。
       *
       * 形状上统一按「缺则回落」写，而不是「有就拼两处」：两处合并写法在字段改名时只改一边。
       */
      conclusion: seed.conclusion || str(a.conclusion),
      /*
       * 理由：同 `conclusion` 的两处来源口径——种子是唯一真源，缺则回落工具入参
       * （兼容 M1 / M2 早期写下的、没有 `reason` 的旧边车）。老数据两处都没有时给空串，
       * 保证协议里的 `reason: string` 恒有值（渲染层不再写缺省分支）。
       */
      reason: seed.reason || str(a.reason),
      // 三档与后端 `BoardDecision.stage` 同一套；入参非法时落最后一档（工具侧也是这个兜底）。
      stage: seed.stage ?? (a.stage === 'semantic' || a.stage === 'scope' ? a.stage : 'detail'),
      seq: seed.seq,
      cardTitle: seed.cardTitle,
      status: status === 'pending' ? 'pending' : status === 'accepted' ? 'accepted' : 'rejected',
      cardId: seed.cardId,
      /* 取代对象是种子里存好的快照，原样搬（没有就整个键不出现）；见 `ReqDecisionReplaces`。 */
      ...(seed.replaces ? { replaces: seed.replaces } : {}),
      ...(entry.error ? { error: entry.error } : {})
    }

  if (seed.kind === 'reqadvance' && seed.title && seed.seq !== undefined)
    return {
      kind: 'reqadvance',
      id: toolUseId,
      cardId: seed.cardId,
      seq: seed.seq,
      title: seed.title,
      from: seed.from,
      to: seed.to,
      basis: seed.basis,
      /* #51 逐门证据与合法目标：块上**恒有这两个键**；旧边车没有就补空数组，
         让读方（`ReqAdvanceCard` 的 gates / 下拉）不必再分支「键在不在」。 */
      gates: seed.gates ?? [],
      targets: seed.targets ?? [],
      status: status === 'pending' ? 'pending' : status === 'done' ? 'done' : 'held',
      ...(entry.error ? { error: entry.error } : {})
    }

  /*
   * G 结项卡：四组候选**只能来自种子**（工具入参里也有 `groups`，但边车种子是唯一真源——流式与重开
   * 两处读同一份，避免数据源漂移；同 `reqdecision` 的结论进种子）。
   *
   * status 映射（目标 DisplayBlock 的 `'pending'|'done'|'held'|'stale'`）：
   *  · `pending` → `pending`（含写盘失败 `pending + error`：仍可再点，界面据 `error` 显示「未保存」）；
   *  · `done` → `done`（已结项入库，与 F 卡 `done` 同档——前端 `resolveReq` 回执按 done 收终态）；
   *  · `held` + 有 error → `stale`（stale 收尾写 `held + error`，界面显示「已过期」而非「已取消」）；
   *  · `held` 无 error → `held`（用户点了取消）。
   */
  if (seed.kind === 'reqcloseout')
    return {
      kind: 'reqcloseout',
      id: toolUseId,
      cardId: seed.cardId,
      seq: seed.seq,
      title: seed.title,
      status:
        status === 'pending'
          ? 'pending'
          : status === 'done'
            ? 'done'
            : entry.error
              ? 'stale'
              : 'held',
      groups: seed.groups,
      ...(entry.error ? { error: entry.error } : {})
    }

  /*
   * H 知识入库确认卡（#106）：内容**只来自种子**（同 `reqdecision`，工具入参里也有同一份）。
   * status 映射：`pending` → `pending`（含写盘失败 `pending + error`：仍可再点）；
   * `accepted` → `accepted`；`rejected` → `rejected`；`held` + 有 error → `stale`（确认时撞版本 / 撞重，
   * 不覆盖）；`held` 无 error → `rejected`。
   */
  if (seed.kind === 'reqknowledge')
    return {
      kind: 'reqknowledge',
      id: toolUseId,
      title: seed.title,
      body: seed.body,
      tags: seed.tags,
      source: seed.source,
      ...(seed.dupOf ? { dupOf: seed.dupOf } : {}),
      ...(seed.baseVersion !== undefined ? { baseVersion: seed.baseVersion } : {}),
      ...(seed.itemId ? { itemId: seed.itemId } : {}),
      ...(seed.supersedes ? { supersedes: seed.supersedes } : {}),
      status:
        status === 'pending'
          ? 'pending'
          : status === 'accepted'
            ? 'accepted'
            : status === 'rejected'
              ? 'rejected'
              : entry.error
                ? 'stale'
                : 'rejected',
      ...(entry.error ? { error: entry.error } : {})
    }

  /* I 联网调研确认卡（#106）：内容只来自种子（同 H 卡）；终态只有 pending / accepted / rejected 三档。 */
  if (seed.kind === 'reqresearch')
    return {
      kind: 'reqresearch',
      id: toolUseId,
      query: seed.query,
      found: seed.found,
      gaps: seed.gaps,
      queries: seed.queries,
      maxRounds: seed.maxRounds,
      status: status === 'pending' ? 'pending' : status === 'accepted' ? 'accepted' : 'rejected',
      ...(entry.error ? { error: entry.error } : {})
    }

  // 不该到这里（种子一定会补齐 seq/title）；到了就退回普通工具卡，别造半张卡。
  void name
  return null
}

const PENDING_REQ_KINDS = new Set<string>([
  'reqcard',
  'reqdraft',
  'reqdecision',
  'reqadvance',
  'reqcloseout',
  'reqknowledge',
  'reqresearch'
])

/**
 * 会话里仍待用户确认的需求卡（`reqproposals` 边车 → req 块，只留 `status === 'pending'` 的，顺序同消息先后）。
 * 与 `displayOf` 共用 `reqCardBlock`（同一份重建口径，含 C 卡以卡本身是否转正为准）；只扫 tool_use、不建整份展示
 * ——会话可能很大，手机端 `plus_requests` 每次去抖后都要重算。
 */
export function pendingReqBlocks(s: Pick<StoredSession, 'messages' | 'reqproposals'>): PendingReqBlock[] {
  const props = s.reqproposals ?? {}
  if (!Object.keys(props).length) return []
  const out: PendingReqBlock[] = []
  for (const m of s.messages) {
    if (typeof m.content === 'string') continue
    for (const p of m.content) {
      if (p.type !== 'tool_use' || !props[p.id]) continue
      const b = reqCardBlock(p.id, p.name, p.input, props)
      // 以块上的 status 为准（C 卡会按卡本身是否转正复算），不只信边车里的 pending。
      if (b && PENDING_REQ_KINDS.has(b.kind) && (b as { status?: string }).status === 'pending') out.push(b as PendingReqBlock)
    }
  }
  return out
}

/**
 * 主对话可见的成员会话待决需求卡投影（#144）：按 `meta.parentId === mainSessionId` 归属匹配，
 * 而不是只看 `p.sessionId === sessionId`。返回项带成员会话 `sid`，处置与回执仍落原成员会话。
 *
 * 主对话的成员名单与各成员有没有待决卡都取自**会话索引**（`listSessions`），不为它们载入主对话 / 读盘：
 * 索引里 `pendingReq === false` 且不在 `sessionCache` 里的成员会话**一个文件都不开**（同
 * `remote/web/requests.ts` 的 #193 口径）；`undefined`（旧索引 / 还没回填）与 `true` 才走读盘 / 载入。
 * 旧索引缺 `pendingReq` 时读一次盘回填进索引（`markPendingReq` + 末尾 `persistIndex()` 一次），
 * 读不出来的不回填、下次再试（`undefined` 不能当成「没有」）。在内存里的会话不能按索引跳过：
 * `registerReqProposal` 只改内存边车，新登记的卡要等这一轮保存才刷进索引。
 */
export function pendingMemberReqBlocks(mainSessionId: string): PendingMemberReq[] {
  const all = listSessions()
  const main = all.find((m) => m.id === mainSessionId)
  const names = new Map((main?.members ?? []).map((m) => [m.sessionId, m.name]))
  const out: PendingMemberReq[] = []
  let backfilled = false
  for (const meta of all) {
    if (meta.parentId !== mainSessionId) continue
    const cached = cachedSession(meta.id)
    // 索引已确定没有待确认卡、且这条会话也不在内存里 → 不必开文件。
    if (meta.pendingReq === false && !cached) continue
    // 索引说「有」就直接载入重建（省一次整份读盘的探测）；没回填 / 说没有时先只读边车判一次。
    if (meta.pendingReq !== true) {
      const pending = peekPendingReq(meta.id)
      // 读不出来（文件不在 / 解析失败）：跳过且不回填，下次仍会重试（同 #193）。
      if (pending === undefined) continue
      if (markPendingReq(meta.id, pending)) backfilled = true
      if (!pending) continue
    }
    const s = cached ?? getSession(meta.id)
    if (!s?.reqproposals) continue
    const memberName = names.get(meta.id) || meta.title || meta.id
    for (const block of pendingReqBlocks(s)) out.push({ sid: meta.id, memberName, block })
  }
  if (backfilled) persistIndex()
  return out
}

/**
 * send_to_subagent 的展示参数：补上原子智能体的类型（agent）与任务标题（description，本次未给时沿用
 * 原标题），让续聊卡与原 Task 卡同名。只用于展示（实时事件 / 重开重建），不改写入历史的原参数。
 */
function withSubagentMeta(
  args: unknown,
  lookup: (id: string) => { agent: string; description: string } | undefined
): unknown {
  const a = (args ?? {}) as Record<string, unknown>
  const to = typeof a.to === 'string' ? a.to.trim() : ''
  const meta = to ? lookup(to) : undefined
  if (!meta) return args
  const own = typeof a.description === 'string' ? a.description.trim() : ''
  return { ...a, agent: meta.agent, description: own || meta.description }
}

/**
 * run_subagent / send_to_subagent 的展示参数：续聊卡补原标题（withSubagentMeta），后台运行的再标上
 * background，渲染层据此给 Task 卡挂「后台」徽标。后台与否看不出自调用参数（默认后台，定时任务与成员会话
 * 一律前台；旧对话里前台的调用又不带参数），由调用方给出：实时看这次实际怎么派，重开看 background 边车
 * （只有后台派出的才有）。只用于展示，不改写入历史的原参数。
 */
export function subagentDisplayArgs(
  name: string,
  args: unknown,
  lookup: (id: string) => { agent: string; description: string } | undefined,
  background: boolean
): unknown {
  const shown = name === 'send_to_subagent' ? withSubagentMeta(args, lookup) : args
  return background ? { ...((shown ?? {}) as Record<string, unknown>), background: true } : shown
}

// 载入某会话的历史（重建展示气泡）。id 全局唯一 → 无需 workspaceRoot（IPC 仍传，忽略即可）。
export function loadDisplay(sessionId: string): DisplayMessage[] {
  const s = getSession(sessionId)
  // 载入即自愈并落盘：崩溃 / 强退遗留的悬空 tool_use 补成「未完成」，工具卡随之定格而不是永远转圈。
  // 回合进行中不碰（那时的悬空是工具正在执行）。
  if (s && !busySessions.has(sessionId) && repairDanglingToolUses(s)) saveProject(sessionId)
  return s ? displayOf(s) : []
}

/**
 * 展示投影缓存（#219）：同一份会话对象、同一改动戳、同一外部版本时，`displayOf` 复用上次算出的结果。
 *
 * 为什么要有：一份 7 千条展示气泡的会话投影一次 0.4–0.5 秒（实测）；手机端开对话、翻页，电脑端切会话、
 * 每次「重开对话」都要一份，而结果只随会话本身（或看板 / 子智能体元数据）变化。
 *
 * 失效判定（下面几条都相等才算命中，缺一条就重算）：
 *  - `sessionStamp(s)`：chat-store 的 `saveOutcome` 每次保存换一个新号——回合中每一步落盘、删轮、回滚、
 *    修复悬空 tool_use、导入替换都会走到；写盘失败也算（内存已经变了，投影要跟着变）。
 *  - 键是会话对象本身：删会话 / 清空缓存后重新载入的是新对象，自然不命中，不需要额外清理。
 *  - `externalEpoch`：看板变了就全量作废——C 草稿转正卡的终态以卡本身为准（`reqCardBlock` 里 `getCard`），
 *    在看板上点「确认成立」不改会话边车、不触发保存。
 *  - 消息条数与最后一条消息的对象身份：兜住「改了内存还没保存」就来看的调用方。
 *  - `sidecarSig(s)`：各边车的条目数。回合里 `onTodoWrite` / `onAskAnswered` / `registerReqProposal`
 *    都是**先改内存、等这一步落盘才保存**（chat-turns.ts），只靠改动戳的话这一步之间读到的投影
 *    会少掉刚加的卡；条目数变了就重算，不必等保存。
 * 子智能体元数据（`getSubagentMeta`）在派生子智能体的那一步随保存刷新，由 `sessionStamp` 覆盖。
 * 不用 TTL：投影不会自己过期，只会在上面这些改动后变。
 *
 * 上限 8 条（LRU）：缓存条目与 `sessionCache` 里的会话对象同寿命，不设上限的话开过的会话越多占得越多。
 */
interface DisplayCacheEntry {
  stamp: number
  epoch: number
  count: number
  last: unknown
  sig: string
  out: DisplayMessage[]
}

/**
 * 各展示边车的条目数指纹（只数条数：够抓「这一步刚加了东西还没保存」）。
 * 用 for-in 数而不是 `Object.keys(o).length`（后者每次分配一个等长数组）。
 *
 * **`summaries` 与 `durations` 不在里面**：它们按 tool_use id 记，长会话有三万多条（实测），
 * 每命中一次就数一遍要 20 多毫秒，把缓存命中的收益吃掉一半；这两份只在一步落盘时随 `saveOutcome`
 * 的改动戳刷新（它们的内容本来也只在保存后才对外可见）。
 */
function sidecarSig(s: StoredSession): string {
  const n = (o: object | undefined): number => {
    if (!o) return 0
    let c = 0
    for (const _k in o) c++
    return c
  }
  return [
    n(s.proposals),
    n(s.asks),
    n(s.plans),
    n(s.autotasks),
    n(s.reports),
    n(s.reqproposals),
    n(s.background),
    s.todos?.length ?? 0,
    s.todoCancelled?.length ?? 0,
    s.notices?.length ?? 0
  ].join(',')
}
const DISPLAY_CACHE_MAX = 8
const displayCache = new Map<StoredSession, DisplayCacheEntry>()
/** 外部数据（看板）的版本：变了就让全部缓存失效。 */
let externalEpoch = 0
onBoardChanged(() => {
  externalEpoch++
})

/**
 * 会话 → 展示气泡（载入 / 按轮删除 / 回滚后回传渲染层）：消息 + 各展示边车。
 *
 * **这里不搬任何块**（`loadDisplay`、按轮删除、回滚走的都是这一个入口，改一处三处一致）。
 *
 * 待确认的结项卡（`reqcloseout`）与 C 草稿转正 / D 决策候选 / F 列推进确认一样，进输入框上方的停靠区：
 * 渲染层从消息里按 `block.status` 挑出待确认的那些（`PendingDock` 的 `closeouts`），原位靠
 * `floatingCardIds` 隐藏。停靠区是**唯一**显示位，主进程再把它挪到末尾就会出现两张同一张卡。
 *
 * 这里曾经有个 `floatPendingCloseouts`，把 `pending` 的 `reqcloseout` 挪到末尾气泡——那是停靠区还
 * 没收 G 卡时的过渡做法。要再挪某种卡，先确认停靠区没接它，否则会重复。
 */
export function displayOf(s: StoredSession): DisplayMessage[] {
  const messages = s.messages ?? []
  const last = messages[messages.length - 1]
  const stamp = sessionStamp(s)
  const sig = sidecarSig(s)
  const hit = displayCache.get(s)
  if (
    hit &&
    hit.stamp === stamp &&
    hit.epoch === externalEpoch &&
    hit.count === messages.length &&
    hit.last === last &&
    hit.sig === sig
  ) {
    // 命中：把这一条挪到队尾（队首是最久没用的，超上限时淘汰它）。
    displayCache.delete(s)
    displayCache.set(s, hit)
    return hit.out
  }
  const out = toDisplayMessages(messages, {
    proposals: s.proposals ?? {},
    notices: s.notices ?? [],
    asks: s.asks ?? {},
    summaries: s.summaries ?? {},
    plans: s.plans ?? {},
    autotasks: s.autotasks ?? {},
    todos: s.todos ?? [],
    subagentLookup: (to) => getSubagentMeta(s.id, to),
    background: s.background ?? {},
    durations: s.durations ?? {},
    indexBase: 0,
    reports: s.reports ?? {},
    reqproposals: s.reqproposals ?? {}
  })
  displayCache.delete(s)
  displayCache.set(s, { stamp, epoch: externalEpoch, count: messages.length, last, sig, out })
  if (displayCache.size > DISPLAY_CACHE_MAX) {
    const oldest = displayCache.keys().next().value
    if (oldest) displayCache.delete(oldest)
  }
  return out
}

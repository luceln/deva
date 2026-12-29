/**
 * 回合编排：发起一轮（用户发送 / 定时任务 / 通知唤醒）、轮前与轮中压缩、进行中插话、中止与收尾落盘。
 */
import type {
  AvailabilityKind,
  ChatInsertRequest,
  ChatInsertResult,
  ChatModelConfig,
  ChatSendRequest,
  InsertAttachment,
  TakenInserts
} from '../../shared/chat-protocol'
import { buildInsertDelivery, cleanInsertAttachments } from './chat-inserts'
import {
  isEffortLevel,
  type ContentPart,
  type Message,
  type StopReason,
  type ToolSpec
} from '../providers/types'
import { REPEAT_STOP, TASK_MAX_STEPS } from '../../shared/limits'
import {
  toolSpecs,
  buildPlanTool,
  buildTodoTool,
  flushTurnGapNotices,
  type ToolContext
} from './tools'
import { loadSkillInstructionsByName } from './skills'
import { buildToolSearchTool, fitToolSearch, skillToolUsages, unknownUsages } from './tool-search'
import { MAIN_MEMBER_TOOLS, askMainTool, readMainTool, replyTaskTool, reportToMainTool, rootLabel } from './members'
import { roleCapabilities, roleOfSession } from './member-role'
import { MEMBER_EXCLUDED, MEMBER_FOLDER_ONLY, UNATTENDED_EXCLUDED } from './tool-catalog'
import { slashTokens } from '../../shared/slash'
import { skillInvocationText } from './skill-invoke'
import type { MemoryAccess, MemoryScope } from './memory'
import { memoryPromptSection } from './memory-prompt'
import { tidyPendingMemories } from './memory-tidy'
import { loadProjectDocChain, projectDocPromptSection } from './project-doc'
import { DEFAULT_PERSONA_ID, getPersona, resolvePersonaId } from './personas'
import {
  resolveDefaultEffort,
  resolveDefaultModel,
  resolveModelRef,
  resolveModelRefOrNull
} from './model-resolve'
import { resolveAvailability } from './model-availability'
import { briefForFocusRoot } from './worktree/brief'
import { projectMemoryRootOf } from './worktree/scope'
import {
  findTaskBySession
} from './tasks'
import type { TaskRecord } from './tasks-types'
import {
  handoffTool
} from './handoff'
import { getMcpToolSpecs } from './mcp'
import { notifyReplyDone } from './reply-notify'
import { applyTodoWrite, todoReminderText, todoResultText, todoState } from './todos'
import {
  deriveTitle,
  ensureSession,
  getSession,
  save as saveProject,
  setSessionArchived,
  type StoredSession
} from './chat-store'
import {
  ATTACHMENTS_ONLY_QUESTION,
  buildAttachmentPart
} from './attachments'
import { isEn } from '../locale'
import { clearBrowserOperating, markBrowserTurnEnded } from './browser'
import {
  createRecorder,
  enforceCap
} from './checkpoints'
import {
  compactSession,
  lapStartOf,
  lastTurnStart,
  modelMessages,
  modelStart,
  needsCompaction,
  type CompactModelConfig
} from './compaction'
import { clearStaleToolResults } from './tool-results'
import { promptShape } from './context-breakdown'
import { repairDanglingToolUses, turnToolIds } from './chat-history'
import {
  degenerateMessage
} from './loop-support'
import {
  activeTurns,
  turnWaitMs,
  turnUserTexts,
  clearAskMainUsed,
  recordTurnDuration,
  busySessions,
  busySince,
  backgroundSubagents,
  releasePending,
  shuttingDown,
  pendingUndo,
  collectBlobs,
  genId,
  personaName,
  getWindow,
  emit,
  historyLocked,
  remoteTurns,
  notifyTitle,
  notifyPending
} from './chat-state'
import { toDisplayMessages } from './chat-display'
import { flushPendingResultInject } from './chat-result-inject'
import { releaseTurnBudget } from './network-research-gate'
import {
  systemPrompt,
  sealedSystemPrompt,
  memberSystemPrompt,
  buildSkillTool,
  buildSubagentTool,
  buildSendToSubagentTool,
  mainTurnMemberTools,
  skillDirNote
} from './chat-prompts'
import { pendingNotices, takeNotices, wakeForNotices, commitReportNotices } from './background-tasks'
import { roleHome } from './role-home'
import { buildOfferDispatchTool } from './dispatch-offer'
import { buildGroupDispatchTool } from './team-worktree'
import { buildGroupMergeTool } from './group-merge'
import { buildMountTool } from './workspace-mount'
import { pendingHandoffs, deliverResult, finishInform, taskAsks, reportTaskAsk } from './chat-task-handoff'
import {
  memberDispatches,
  markDispatchesDelivered,
  deliveredDispatchIds,
  memberToMain,
  pendingMemberReports,
  commitMemberReports,
  memberListing,
  resumeMemberTask,
  noteMemberDirectTask,
  mainMemberTool,
  memberSideTool,
  reportMemberTurn,
  handleMentions
} from './chat-members'
import { runAgentLoop } from './agent-loop'
import { publishStepSaved } from './chat-bus'

/**
 * 回合进行中用户插入、还没交给模型的消息（键 = sessionId，按插入先后）。去向：
 *  · 回合还有下一步 → 当前步骤结束后随工具结果一并交给模型，**逐条各自成一个 insert 块**（见 INSERT_MARKER；
 *    不再拼成一条——刷新后仍是几条独立的用户消息）；
 *  · 回合正常结束时仍未送达（模型已在写最后的回复）→ 第一条按普通消息发出、其余插进刚起的那一轮，各自成块；
 *  · 回合被停止或出错 → 不再发出，原文退回渲染层的输入框（inserts_returned，退回时合并成一段放回输入框）。
 * 用户也可以在送达前撤回（chat:withdraw-inserts，同样合并放回输入框）。附件只存路径，送达时才读（见 chat-inserts.ts）。
 */
interface PendingInsert {
  text: string
  attachments: InsertAttachment[]
  /** 插入时的模型：来不及送达、改作下一轮发出时，本对话模型解析不了就用它（同 chat:send）。 */
  model: ChatModelConfig
  /** 从手机端插入的（改作下一轮发出时，全是手机端的才按手机端发起处理）。 */
  fromRemote: boolean
  /** 主智能体派给成员、插进它当前工作的任务：member_send 的调用 id（取走时据此记为已送达，见 markDispatchesDelivered）。 */
  dispatchId?: string
}

const pendingInserts = new Map<string, PendingInsert[]>()

/**
 * 测试专用：把某个会话标成「有一轮在接受插入」，用完调 `clearInsertableForTest` 复位。
 *
 * 存在的理由：`insertableTurns` 只有 `runTurn` 内部会 add，而跑一个真实回合要拉起 provider 流
 * （联网 + 不可控时延）。要独立验证「插话的附件怎么入队 / 怎么取走 / 怎么退回」，
 * 需要能直接把这条状态摆出来。生产代码不调用（`grep -rn markInsertableForTest src/main` 只应命中本处）。
 *
 * 连 `busySince` 一起摆：`runTurn` 起轮时 busySessions 与 busySince 是一对（见 runTurn 里紧挨着的那两行），
 * 调度表（`scheduleOf` 的 `since`）与 member_status 的「已用 N 分钟」都读它；只摆 busySessions 的话
 * 这个「正在跑的会话」就没有开始时间。
 */
export function markInsertableForTest(sessionId: string, turnId: string): void {
  busySessions.set(sessionId, turnId)
  busySince.set(sessionId, Date.now())
  insertableTurns.add(turnId)
}

/** 测试专用：清掉 `markInsertableForTest` 摆出的状态。 */
export function clearInsertableForTest(sessionId: string, turnId: string): void {
  if (busySessions.get(sessionId) === turnId) {
    busySessions.delete(sessionId)
    busySince.delete(sessionId)
  }
  insertableTurns.delete(turnId)
}

/** 回合由谁发起：桌面输入框 / 手机端 / 调度器（定时任务）。只有调度器发起的是无人值守（见 runTurn）。 */
/**
 * 一轮由谁发起：desktop 桌面 / remote 手机端 / schedule 定时任务调度器 / member 主智能体给成员派任务（见 members.ts）。
 * 成员会话的轮次不论由谁发起，一律按无人值守处理（见 runTurn 的 isMember）。
 */
type TurnTrigger = 'desktop' | 'remote' | 'schedule' | 'member'

/** 一轮的结果（runTurn 返回；定时任务据此记运行历史）。 */
export interface TurnOutcome {
  stopReason: StopReason
  /** 最后一段助手正文。 */
  text: string
  /** 失败原因（出错时）。 */
  errorMessage?: string
  /** 被中止的原因（只记能区分的：对话被删除 / 被插入的消息打断）；手动停止与退出应用不记，后者看 shuttingDown。 */
  abortCause?: 'deleted' | 'interrupt'
  /** 绑定任务的定时运行轮：本轮交给主角色的结果（见 handoff.ts）；没交接则缺省。 */
  handoff?: { summary: string; needsAction: boolean }
}

/** 定时任务运行一次的结果（返回给 scheduler 以构造运行记录）。 */
export interface ScheduledTurnResult {
  stopReason: StopReason
  /** 末轮可见文本（供 scheduler 派生运行摘要）。 */
  text: string
  /** 失败原因（stopReason 为 'error'、'step_limit'、'repeated' 或 'degenerate' 时）；被中止时为中止说明（记进运行历史的摘要）。 */
  errorMessage?: string
  /** 绑定任务这次交给主角色的结果（见 handoff.ts）；没交接（没有新情况）则缺省。 */
  handoff?: { summary: string; needsAction: boolean }
}

/** 两个工作目录是否同一处（去掉末尾分隔符、不分大小写）。 */
function sameRoot(a: string | null, b: string | null): boolean {
  const norm = (p: string | null): string => (p ?? '').replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** 广播回合开始：本轮用户消息（历史末条）按展示形态带出，与重载后看到的气泡一致。 */
export function emitTurnStart(turnId: string, sessionId: string, history: Message[]): void {
  // 已归档的对话开始新一轮（发消息 / 定时任务运行 / 后台任务通知）即移回列表：渲染层收到 turn_start
  // 会重拉列表，故须在发出前落盘。
  if (getSession(sessionId)?.archived) setSessionArchived(sessionId, false)
  // 只转换末条，但图片 ref 要指向它在整份记录里的位置（末条下标）。
  const [user] = toDisplayMessages(history.slice(-1), { indexBase: history.length - 1 })
  if (user?.role === 'user') emit(turnId, sessionId, { type: 'turn_start', user })
}

/** 接受插入的回合（对话的主轮，见 runTurn）。定时任务、压缩、回滚期间都不在其中。 */
const insertableTurns = new Set<string>()

/** 推送某会话待送达的插入消息（插入 / 送达 / 撤回 / 回合结束后）。 */
function emitInserts(sessionId: string): void {
  emit('', sessionId, {
    type: 'inserts',
    pending: (pendingInserts.get(sessionId) ?? []).map((e) => ({
      text: e.text,
      attachments: e.attachments.map((a) => a.name)
    }))
  })
}

/**
 * 回合进行中插入一条消息（桌面 chat:insert 与手机端共用）。见 ChatInsertRequest / pendingInserts。
 * dispatchId：主智能体派给成员的任务插进成员当前的工作（见 chat-members.ts sendToMember）。
 * immediate：不等当前步骤结束，直接中断本轮、把这条消息作为下一轮立刻发出（见 flushInserts）。
 */
export function insertMessage(req: ChatInsertRequest, fromRemote = false, dispatchId?: string): ChatInsertResult {
  const text = req.text.trim()
  const attachments = cleanInsertAttachments(req.attachments)
  if (!text && !attachments.length) return { ok: false, reason: 'empty' }
  const turnId = busySessions.get(req.sessionId)
  if (!turnId) return { ok: false, reason: 'idle' }
  if (!insertableTurns.has(turnId)) return { ok: false, reason: 'busy' }
  const entry: PendingInsert = {
    text,
    attachments,
    model: req.model,
    fromRemote,
    ...(dispatchId ? { dispatchId } : {})
  }
  const queue = pendingInserts.get(req.sessionId)
  if (queue) queue.push(entry)
  else pendingInserts.set(req.sessionId, [entry])
  emitInserts(req.sessionId)
  // 立即插入：排在队里的消息照常由本轮收尾接力发出（flushInserts 认 abortCause === 'interrupt'），
  // 这里只负责把正在进行的这一轮停掉——与按停止键同一条链路（取消流、杀命令进程树、给未执行的工具补占位）。
  if (req.immediate) abortTurn(turnId, 'interrupt')
  return { ok: true }
}

/** 取走某会话全部待送达的插入消息（逐条，未合并）；没有则 null。发事件、记派发送达都在这做一处。 */
function drainInserts(sessionId: string): PendingInsert[] | null {
  const queue = pendingInserts.get(sessionId)
  if (!queue?.length) return null
  pendingInserts.delete(sessionId)
  emitInserts(sessionId)
  const dispatched = queue.flatMap((e) => (e.dispatchId ? [e.dispatchId] : []))
  if (dispatched.length) markDispatchesDelivered(sessionId, dispatched)
  return queue
}

/** 取走某会话全部待送达的插入消息：原文合并成一段，附件按插入先后排、按路径去重（**撤回 / 退回输入框**用）。 */
export function takeInserts(sessionId: string): TakenInserts | null {
  const queue = drainInserts(sessionId)
  if (!queue) return null
  return {
    text: queue
      .map((e) => e.text)
      .filter(Boolean)
      .join('\n\n'),
    attachments: cleanInsertAttachments(queue.flatMap((e) => e.attachments))
  }
}

/**
 * 取走某会话待送达的插入消息，**逐条**返回（不合并）：agent 循环据此每条各出一个 `insert` 块，
 * 保证回合中连发的两条消息刷新后仍是两条独立的用户消息（不再是 `A\n\nB` 一条）。
 */
export function takeInsertsList(sessionId: string): TakenInserts[] | null {
  const queue = drainInserts(sessionId)
  if (!queue) return null
  return queue.map((e) => ({ text: e.text, attachments: cleanInsertAttachments(e.attachments) }))
}

/**
 * 回合收尾时仍未送达的插入消息：正常结束 → 第一条按普通消息发出（自动开始下一轮），其余的插进刚起的这一轮，
 * 各自成块；被停止 / 出错 / 正在退出 → 合并后退回输入框。须在解除忙状态之后调用（发出走的是 sendMessage）。
 * interrupted：本轮是被「立即插入」打断的（abortCause === 'interrupt'，见 insertMessage）——照常接着发出，
 * 不把消息退回输入框。
 */
function flushInserts(sessionId: string, endReason: StopReason, interrupted: boolean): boolean {
  const queue = drainInserts(sessionId)
  if (!queue?.length) return false
  const giveBack = (): void =>
    emit('', sessionId, {
      type: 'inserts_returned',
      text: queue
        .map((e) => e.text)
        .filter(Boolean)
        .join('\n\n'),
      attachments: cleanInsertAttachments(queue.flatMap((e) => e.attachments))
    })
  if (endReason === 'error' || shuttingDown || (endReason === 'aborted' && !interrupted)) {
    giveBack()
    return false
  }
  const [first, ...rest] = queue
  const firstAtts = cleanInsertAttachments(first.attachments)
  // 没有附件时 sendMessage 在起轮之前不会让出执行权：返回时下一轮已经开始，会话又是忙的，余下的正好插进去；
  // 带附件时要先读文件，这一小段会话是空闲的：期间别处抢先起了一轮的话，sendMessage 报「对话正忙」，全部退回输入框。
  sendMessage(
    {
      sessionId,
      text: first.text,
      model: first.model,
      workspaceRoot: null,
      ...(firstAtts.length ? { attachments: firstAtts.map((a) => a.path) } : {})
    },
    queue.every((e) => e.fromRemote)
  )
    .then(() => {
      // 余下的逐条插进刚起的这一轮，交给它按插入节奏各自成块（不再并成一条）。
      for (const e of rest)
        insertMessage(
          {
            sessionId,
            text: e.text,
            model: e.model,
            ...(e.attachments.length ? { attachments: e.attachments } : {})
          },
          e.fromRemote
        )
    })
    .catch(giveBack)
  return true
}

/**
 * compactSession + 「正在压缩」状态：真正开始请求摘要时发 compacting(active)，结束不论结果补发收尾；
 * 无可压的那次什么都不发（轮中每步都可能查一次，界面不该跟着闪）。
 */
export async function compactWithStatus(
  turnId: string,
  sessionId: string,
  args: Parameters<typeof compactSession>[0]
): ReturnType<typeof compactSession> {
  let started = false
  try {
    return await compactSession({
      ...args,
      onStart: () => {
        started = true
        emit(turnId, sessionId, { type: 'compacting', active: true })
      }
    })
  } finally {
    if (started) emit(turnId, sessionId, { type: 'compacting', active: false })
  }
}

/**
 * 轮中压缩钩子（AgentLoopArgs.compact）：主轮与定时任务共用。compactSession 只往
 * session.messages 里插入一条摘要（不删消息），循环手里的 history 仍是同一个数组。
 *  · 无可压（none）静默返回——判定便宜，下一步照常再查；
 *  · 失败：发事件供渲染层弱提示 + 记日志，且本轮不再尝试（每步都重试摘要会反复白付费用、拖慢每一步）；
 *  · 中止：什么都不发，交给循环自己收尾。
 * 成功后回调 onCompacted 供调用方复位本轮的用量读数 / 轮起点。
 */
function midTurnCompactor(
  turnId: string,
  sessionId: string,
  session: StoredSession,
  model: CompactModelConfig,
  controller: AbortController,
  onCompacted: () => void
): () => Promise<boolean> {
  let gaveUp = false
  return async () => {
    if (gaveUp) return false
    try {
      const r = await compactWithStatus(turnId, sessionId, {
        session,
        model,
        signal: controller.signal,
        midTurn: true
      })
      if (r.status === 'none') return false
      if (r.status === 'failed') {
        if (controller.signal.aborted) return false
        emit(turnId, sessionId, { type: 'compacted', scope: 'auto', status: r.status, message: r.message })
        console.warn('[compaction] 轮中自动压缩失败：', r.message)
        gaveUp = true
        return false
      }
      emit(turnId, sessionId, { type: 'compacted', scope: 'auto', status: r.status })
      onCompacted()
      return true
    } catch (e) {
      /* 压缩自身抛错（极少）：历史未动，本轮照常，且不再尝试 */
      console.warn('[compaction] 轮中自动压缩异常：', (e as Error)?.message ?? e)
      gaveUp = true
      return false
    }
  }
}

/**
 * 主轮（depth 0）薄封装：建控制器/上下文、定格技能快照、调 runAgentLoop，
 * 由本封装发终态 `done`（嵌套子轮不发 done），并在 finally 落盘。
 */
/**
 * 模型不可用时的用户提示（同一句，两处共用）。
 *
 * 为什么单独抽出来：`startTurn`（正常发送入口）与 `runTurn`（定时任务 / 成员 / 交接的入口）都要拦失效模型，
 * 文案若各写一份，迟早一处更新一处忘——而这类提示正是用户唯一能看到的解释。
 *
 * 每个 kind 给一句**指向动作**的说明，别一句「模型不可用」打发了事：
 *  - nokey / keyunreadable 的处置不同（还没填 vs 填过但读不出来：换账户 / 换机器 / 无加密存储）；
 *  - disabled / model-disabled 是**用户自己关掉的**，最省事的解法是去启用，而不是白换一个模型；
 *  - missing / malformed 才是真的「换一个」。
 */
function unavailableModelMessage(kind: AvailabilityKind | undefined): string {
  const T = isEn()
  const why = (() => {
    switch (kind) {
      case 'nokey':
        return T ? 'its provider is missing an API key' : '所在服务商还没有配置密钥'
      case 'keyunreadable':
        return T
          ? 'its provider’s key can’t be read (it may have been saved under a different account or machine)'
          : '所在服务商的密钥读不出来（可能是在别的账户或机器上保存的）'
      case 'disabled':
        return T
          ? 'its provider is turned off in Settings › Models'
          : '所在服务商在「设置 › 模型」里被停用了'
      case 'model-disabled':
        return T ? 'this model is turned off in Settings › Models' : '这个模型在「设置 › 模型」里被停用了'
      case 'missing':
        return T ? 'the model no longer exists in your settings' : '这个模型在配置里已经不存在了'
      default:
        return T ? 'the model is no longer available' : '这个模型已不可用'
    }
  })()
  // 只是「被停用」的那两种，收尾该引导去启用（换模型不是唯一出路）
  const tail =
    kind === 'disabled' || kind === 'model-disabled'
      ? T
        ? 'Turn it back on in Settings › Models (or pick another model above), then send again.'
        : '请到「设置 › 模型」把它重新启用（也可以在上方换一个模型）后再发送。'
      : T
        ? 'Pick another model above (or fill in the key), then send again.'
        : '请在上方输入框换一个模型（或填好密钥）后再发送。'
  return T ? `This chat's model can't be used — ${why}. ${tail}` : `本对话的模型用不了——${why}。${tail}`
}

export async function runTurn(
  sessionId: string,
  turnId: string,
  config: ChatModelConfig,
  workspaceRoot: string | null,
  trigger: TurnTrigger = 'desktop'
): Promise<TurnOutcome> {
  const fromRemote = trigger === 'remote'
  // 调度器发起（定时任务）：无人值守，不能停下等用户——工具表、系统提示词、步数上限随之调整，其余与普通对话完全相同。
  const scheduled = trigger === 'schedule'
  const controller = new AbortController()
  const startedAt = Date.now()
  // 登记为忙之前只取收尾（catch / finally）也要用的几项，它们都不会抛错：ensureSession 读盘失败自行容错，
  // resolveModelRef 解析不了即回落。其余准备（角色、工具表、项目说明、压缩……）一律放在登记之后的 try 里——
  // 登记后在 try 外抛错，finally 不执行，这个对话会一直停在「正在进行中」，渲染层也收不到 done。
  const session = ensureSession(sessionId)
  // 成员会话（见 members.ts）：身份、职责与文件夹取主对话名单里的那一项。成员可以直接问用户、提交计划（卡片在主对话里
  // 以通知行出现），结论在本轮结束时交回主对话（见 reportMemberTurn）。
  // 会话在「谁管谁」上的角色（见 member-role.ts）：main 主对话 / team 群里的团队 / member 普通子成员或 fork。
  // team 与 member 都带 parentId，但团队还要管自己那一套班子，不能按普通成员收窄工具。
  const role = roleOfSession(session)
  const caps = roleCapabilities(role)
  const isMember = role !== 'main'
  const isTeam = role === 'team'
  // 主角色用 member_send 转给定时任务的问题（见 askTask）：任务在自己的对话里回答，本轮结束时交回主对话
  // （见 reportTaskAsk）。用户在任务对话里插话、接着起的那一轮仍算在内（看登记，不看 trigger）。
  const taskAsk = !isMember && !scheduled ? taskAsks.get(sessionId) : undefined
  // 无人值守：定时任务，以及它回答转来的问题（用户不在任务对话里）。不弹提问 / 计划 / 挂载卡，不提醒回复完成。
  // 成员会话不提醒回复完成（结论交回主对话）。
  const unattended = scheduled || !!taskAsk
  // 本轮实际模型（对话优先外壳·快照固定/只改当前对话）：以**本对话**存的 model 为准（新建时快照角色偏好、
  // 聊天中切换即更新），经 resolveModelRef 解析——空/非法/模型已被删除都回落 config（chat:send 带上的全局
  // 默认）。故：同角色的多个对话可各用不同模型，改角色偏好模型不影响已建对话，删模型自动回归默认。
  // 提前解析，以便压缩按本轮实际模型的上下文窗口判定/摘要。角色不参与模型选择（快照已固定于会话）。
  const turnModel = resolveModelRef(session.model, config)

  // 完整对话记录：本轮的消息都追加在它末尾；发给模型的部分由 runAgentLoop 每步用 modelMessages 截取。
  // 压缩只往里插入摘要，轮前 / 轮中压缩后 history 依然是同一个数组，所以可以在压缩之前就取。
  const history = session.messages
  // 本轮起点：用于判定本轮是否产出可见回复。轮前压缩后重取（见下方 try）；轮中压缩会在本轮中间插入摘要，
  // 届时重新定位（见 compact）。
  let turnStart = history.length
  // 本轮真实输入 token（用于压缩触发判定）：runAgentLoop 每收到一次 usage 即回调，取最后一次。
  let lastInput = 0
  // 本轮提示缓存命中 / 写入量（纯观测，不参与判定），同样取最后一次。
  let lastCacheRead = 0
  let lastCacheWrite = 0
  // 本轮如何结束（finally 据此决定要不要为排队的后台任务通知接着起一轮、要不要提醒回复已完成）。
  let endReason: StopReason = 'error'
  // 本轮最后一段助手正文 / 失败原因：回复完成提醒的通知正文。
  let replyText = ''
  let replyError: string | undefined

  // 本轮是否产出「可见回复」：本轮新增的任一 assistant 消息含非空正文或工具调用即算。
  // 与渲染层 hasVisibleAnswer 同义——决定自然结束却空回合时是否补「空回合」提示。
  const turnProducedVisible = (): boolean => {
    for (let i = turnStart; i < history.length; i++) {
      const m = history[i]
      if (m.role !== 'assistant') continue
      const parts: ContentPart[] =
        typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
      for (const p of parts) {
        if (p.type === 'text' && p.text.trim() !== '') return true
        if (p.type === 'tool_use') return true
      }
    }
    return false
  }

  // #59：本轮**调过工具**（任意 assistant 消息里含 tool_use）。收尾据此决定要不要刷新会话的最近活动时间。
  const turnUsedTools = (): boolean => {
    for (let i = turnStart; i < history.length; i++) {
      const m = history[i]
      if (m.role !== 'assistant' || typeof m.content === 'string') continue
      if (m.content.some((p) => p.type === 'tool_use')) return true
    }
    return false
  }

  // 终态提示持久化（错误红框 / 截断 / 空回合）→ session.notices 边车，重开对话即可重建。
  // 镜像渲染层的 error 事件 + appendTerminalNotice：error 只记红框（不再叠空回合提示），
  // max_tokens 记截断，refusal（模型拒绝 / 内容策略拦截）无正文时记「被拒绝」——绝不并进空回合，
  // 否则会把一次拒绝谎报成「上下文接近上限」；自然结束却无可见回复才记空回合；
  // aborted（用户主动停止）记「已中止」——中止前产出的半截内容已随历史落盘，重开后须看得出
  // 这一轮是被打断的，而不是模型只答了这么多（被「立即插入」打断的不记：用户马上就看到下一轮，
  // 历史里也已有插话那条消息）；repeated（原地打转被停下）记一条说明。
  const recordTurnNotice = (stopReason: StopReason, errorMessage?: string): void => {
    const after = history.length
    const notices = (session.notices ??= [])
    if (stopReason === 'error') notices.push({ after, kind: 'error', message: errorMessage })
    else if (stopReason === 'aborted' && abortCauses.get(turnId) !== 'interrupt')
      notices.push({ after, kind: 'notice', code: 'aborted' })
    else if (stopReason === 'repeated') notices.push({ after, kind: 'notice', code: 'repeated' })
    else if (stopReason === 'degenerate') notices.push({ after, kind: 'notice', code: 'degenerate' })
    else if (stopReason === 'step_limit') notices.push({ after, kind: 'notice', code: 'step_limit' })
    else if (stopReason === 'max_tokens') notices.push({ after, kind: 'notice', code: 'truncated' })
    // 拒绝：模型给了拒绝正文就无须再加提示（正文自己解释了），只在通篇为空时补一条。
    else if (stopReason === 'refusal') {
      if (!turnProducedVisible()) notices.push({ after, kind: 'notice', code: 'refused' })
    }
    else if ((stopReason === 'end_turn' || stopReason === 'stop') && !turnProducedVisible())
      notices.push({ after, kind: 'notice', code: 'empty' })
  }

  // 本轮耗时：起轮到此刻，扣掉等用户处置的时间；记进 durations 边车（finally 一并落盘）并随 done 发出。
  const finishDuration = (): number => {
    const ms = Math.max(0, Date.now() - startedAt - (turnWaitMs.get(turnId) ?? 0))
    turnWaitMs.delete(turnId)
    recordTurnDuration(session, turnStart, ms)
    return ms
  }

  // 上一轮没走到收尾（进程崩溃 / 被强杀 / 关窗途中被中止）：它留下的 turnOpen 仍是 true。
  // 给那一段的**末尾**（= 崩溃时历史的长度）补一条「已中止」提示，让「继续」被认成同一轮次
  // （见 model-view.ts 的 lapStartOf）——否则「轮次内保留思考」会在崩溃后把同一件事当成新一轮、把思考丢掉。
  if (session.turnOpen) {
    // 锚点 = 新一条用户消息的下标（`after` 的语义是「前方的消息条数」）。
    // 起轮时新消息已经 push 进 history 了，故取 lastTurnStart 而不是 history.length。
    const at = lastTurnStart(history)
    const notices = (session.notices ??= [])
    const dup = notices.some((nt) => nt.after === at && (nt.kind === 'error' || nt.code === 'aborted'))
    if (at > 0 && !dup) {
      notices.push({ after: at, kind: 'notice', code: 'aborted' })
      session.notices = notices
    }
  }
  // 本轮进行中标记（收尾时清掉，见 finally）：崩溃后下一次开轮据此知道「上一轮没答完」。
  session.turnOpen = true
  saveProject(sessionId)

  activeTurns.set(turnId, controller)
  busySessions.set(sessionId, turnId)
  busySince.set(sessionId, startedAt)
  insertableTurns.add(turnId)
  if (fromRemote) remoteTurns.add(turnId)

  /*
   * 「这一轮根本没开始」的标记：轮前体检拦下之后，这一轮没有调模型、没有产生任何历史、没有新内容。
   *
   * 存在的理由（A29/A30）：catch 里会 `recordTurnNotice('error')` 把错误**持久化**进 `session.notices`，
   * finally 里会无条件 `session.updatedAt = Date.now()` 把这条对话顶到左侧列表最前。用户看到的是
   * 「我没发出去，它怎么跳上去了」，而且那条 error 记录重启后还在。
   *
   * 提示不能丢（A31 要求拦截时要告诉用户为什么）：错误仍通过 `emit(turnId, …{type:'error'})` 送到界面，
   * 那是一次性的 UI 反馈、不落盘。
   */
  let blockedBeforeStart = false

  try {
    /*
     * 兜底（真机 bug）：若本对话的模型引用与 `config` 回落**都**解析不出（理论上 startTurn 已兜过；
     * schedule 等旁路仍可能空），`turnModel` 会是 undefined。早先它一路带到 provider 层读 `.providerId`
     * 崩成 `Cannot read properties of undefined`。这里在本轮**任何副作用之前**按下「本轮没开始」处理：
     * 一次性 emit error 让界面收占位、`blockedBeforeStart` 拦住 recordTurnNotice，不落会话消息 / notices。
     */
    if (!turnModel) {
      blockedBeforeStart = true
      throw new Error('还没有可用的模型：请在「设置 › 模型」里配置并选择一个模型。')
    }
    // 轮前体检：本对话存的模型引用若已失效（模型被删 / 服务商被禁用 / 密钥丢了），这一轮注定发不出去。与其让
    // provider 层抛一句 400/401，不如先拦下来、说清是哪一类，把用户引到输入框上方那个标红的模型胶囊去换模型。
    // 只管「本对话自己存的引用」——空串（尚未定格，跟随全局默认）交给下面的 resolveModelRef 兜底，不算失效。
    // 定时任务不在此列：它无人值守、没人能当场换模型，拦下来只会让任务静默失败，仍按原路回落（见 resolveDefaultModel）。
    if (!scheduled && session.model) {
      const avail = await resolveAvailability(session.model)
      if (!avail.ok) {
        // 标记打在抛错**之前**：catch/finally 据此决定不写 notices、不动 updatedAt
        blockedBeforeStart = true
        throw new Error(unavailableModelMessage(avail.kind))
      }
    }
    const parentSession = session.parentId ? getSession(session.parentId) : undefined
    const memberRef = parentSession?.members?.find((m) => m.sessionId === sessionId)
    const mainRoot = parentSession?.focusRoot ?? null
    const askOwner = taskAsk ? getSession(taskAsk.mainId) : undefined
    // 绑定了主对话的定时任务（见 handoff.ts）：本轮提供交接工具，系统提示词说明结果交给谁。主对话已删则按独立任务跑。
    const boundTask = scheduled ? findTaskBySession(sessionId) : null
    const ownerSession = boundTask?.ownerSessionId ? getSession(boundTask.ownerSessionId) : undefined
    const handoffOwner = ownerSession ? personaName(ownerSession) : null
    // 聚焦工作区：本对话若挂载文件夹，用它作有效根（受信/在工作区内判定、终端 cwd、系统提示词聚焦、
    // 权限模式键均据此）；未挂载 → 回落 workspaceRoot（对话优先外壳恒 null，即全机通用助手）。
    const effectiveRoot = session.focusRoot ?? workspaceRoot
    /*
     * **项目记忆根**（spec §1.4 的 M2）：worktree 会话里是主仓库根，其余情况恒等于 effectiveRoot。
     *
     * 不新增 `runTurn` 参数（M16）：在这里由 effectiveRoot 现算，避免穿透 4 层签名。
     * 解析只用 `projectMemoryRootOf`（同步查内存表，不读盘）。
     */
    const memoryScopeRoot = projectMemoryRootOf(effectiveRoot)
    // signal 随 chat:abort 触发 → run_command 中止并杀掉子进程树。
    // canPromptUser：手机端发起的对话与定时任务，用户不在电脑前，不能弹窗请他在网页上亲自操作（browser 的 handoff）。
    // 成员会话可以请（同成员提问）：不弹浏览器窗口，主对话输入框上方出一行「前端 需要你登录 · 去处理」，用户没在看
    // Deva 时弹系统通知（点开主对话）。
    const ctx: ToolContext = {
      workspaceRoot: effectiveRoot,
      // 项目记忆根：worktree 会话下是主仓库（spec §1.4，G5 那条 P1）
      memoryScopeRoot,
      signal: controller.signal,
      sessionId,
      /* #100：写前拦截 / 上下文简报校验按 turnId 切轮（与 `runTurn` 的 turnId 同一粒度）。 */
      turnId,
      canPromptUser: !taskAsk && (trigger === 'desktop' || trigger === 'member'),
      // 成员会话：浏览器交接由主对话提醒（记忆的读写方式见下方 memoryAccess）。
      ...(isMember
        ? {
            memberHandoff: {
              name: memberRef?.name ?? notifyTitle(sessionId),
              notify: (reason: string) => notifyPending(turnId, sessionId, { kind: 'browser', reason })
            }
          }
        : {})
    }

    // 本轮的角色：决定注入哪条角色设定、能用哪些技能 / MCP（未绑定、或绑定的角色已不存在 = 默认角色）。
    // persona 只用于系统提示词单身份注入，不参与模型选择。
    const rolePersonaId = resolvePersonaId(session.personaId)
    ctx.personaId = rolePersonaId
    const persona = getPersona(rolePersonaId)
    /*
     * 角色**显示名**，给需要人读的地方（看板评论署名）用。与 `personaId` 分开：
     * id 是身份标识（`general`），不能拿名字替代；但把它当显示名用，
     * 用户在看板上会看到「general」而不是「Deva」。
     * `personaName()` 是全仓唯一的取名口径（未绑定时回落默认角色），这里复用它，
     * 不另写 `getPersona(...)?.name ?? 'Deva'`——两份写法迟早漂。
     */
    ctx.personaName = personaName(session)
    // 没挂载工作区时的相对路径基准与 run_command 工作目录：本角色的默认工作区（见 role-home.ts）。
    ctx.homeDir = roleHome(rolePersonaId)
    // 各层记忆的读写方式（方案 design/memory-v2-plan.html）：主对话全可写；项目成员全局与角色记忆只读（用户本人的偏好与
    // 角色的经验由主对话里的角色来记）、项目记忆可写；定时任务等无人值守的回合全只读。
    const memoryAccess: MemoryAccess = {
      global: isMember || unattended ? 'ro' : 'rw',
      role: { personaId: rolePersonaId, name: persona?.name ?? 'Deva', mode: isMember || unattended ? 'ro' : 'rw' },
      project: unattended ? 'ro' : 'rw'
    }
    ctx.memoryAccess = memoryAccess
    // 旧版记忆待整理时，后台用本轮模型补上类型与标题（不等它，见 memory-tidy.ts）。
    tidyPendingMemories(
      [
        { kind: 'global' },
        { kind: 'role', personaId: rolePersonaId },
        ...(effectiveRoot ? [{ kind: 'project', root: effectiveRoot } as MemoryScope] : [])
      ],
      turnModel
    )
    const workDir = { root: effectiveRoot, home: ctx.homeDir }

    // 提示缓存已过期：先把较早的大块工具结果换成占位（原文存文件，不调模型）。缓存反正要重建，此时改写历史
    // 不多花钱；缓存还热时不动（见 tool-results.ts）。清掉的往往足以让下面的摘要压缩不必发生。
    try {
      const cleared = clearStaleToolResults(session, turnModel, modelStart(session.messages))
      if (cleared)
        console.info(`[context] 缓存已过期，清理了 ${cleared.cleared} 个较早的工具结果（约 ${cleared.tokens} token）`)
    } catch (e) {
      /* 清理失败（极少）：历史可能只改了一部分，均为合法内容，本轮照常 */
      console.warn('[context] 清理旧工具结果异常：', (e as Error)?.message ?? e)
    }

    // 自动压缩：接近上下文窗口时，先把较早历史摘要替换，再进入本轮（一轮进行中另有逐步检查，见 compact）。
    // 失败 / 无需压缩都发事件供渲染层弱提示，且绝不阻断本轮（宁可这一轮不压也要照常回答）。
    if (!controller.signal.aborted && needsCompaction(session, turnModel)) {
      try {
        const r = await compactWithStatus(turnId, sessionId, { session, model: turnModel, signal: controller.signal })
        // 失败原因落主进程日志：渲染层虽已展示，但后台回合（定时任务）无人盯着，日志是唯一痕迹。
        if (r.status === 'failed') console.warn('[compaction] 自动压缩失败：', r.message)
        if (r.status !== 'none')
          emit(turnId, sessionId, {
            type: 'compacted',
            scope: 'auto',
            status: r.status,
            message: r.message
          })
      } catch (e) {
        /* 压缩自身抛错（极少）：忽略，历史未动，本轮照常 */
        console.warn('[compaction] 自动压缩异常：', (e as Error)?.message ?? e)
      }
    }
    // 轮前压缩把摘要插在本轮请求之前：轮起点随之后移。
    turnStart = history.length

    // 本轮 persona 快照（仅主智能体）：只注入本对话角色**这一条**身份提示词——未绑定的旧对话、或绑定的角色
    // 已不存在，都用默认角色（与对话列表显示一致），不叠加其它角色。子智能体一律不注入（有自己的系统提示词，避免串味）。
    const personas = persona && persona.prompt.trim() ? [{ name: persona.name, prompt: persona.prompt }] : []
    // run_subagent 恒提供：内置子智能体（通用 / Explore / Plan）枚举进工具描述，无需任何用户配置。
    const subagentTool = buildSubagentTool()
    // 每轮定格：内置工具 + exit_plan（计划先行）+ skill（描述固定，技能清单随消息下发）+
    // run_subagent / send_to_subagent + 当前已连接、对本角色开放的 MCP 工具。exit_plan 仅主轮提供（子智能体的 buildSubagentTools 不含它）。
    // 内置工具不按角色收窄：所有角色均可按需调用（每个调用仍照常过同一道权限闸门，零提权）；按角色收窄的只有技能与 MCP。
    const turnTools: ToolSpec[] = [
      ...toolSpecs,
      buildPlanTool(),
      buildTodoTool(),
      buildSkillTool(),
      // 请用户挂载工作区（见 workspace-mount.ts）；定时任务的工具表按目录表剔除它。
      buildMountTool(),
      // 提议派发（见 dispatch-offer.ts）：只是提议，用户点按钮才建会话。
      buildOfferDispatchTool(),
      // 查看按需加载工具（browser、create_* 等，见 tool-search.ts）的完整用法；这几个工具在各类对话里至少剩 browser。
      buildToolSearchTool(),
      subagentTool,
      buildSendToSubagentTool(),
      // 项目成员工具（见 member-role.ts 的角色能力表）：
      //  · 成员侧（read_main / report_to_main / reply_task / ask_main）：普通成员、fork、团队都有；
      //  · 主成员工具（create_member / member_send / …管自己的班子）：主对话与**团队**有（团队管自己原班子）；
      //  · 群分发 group_dispatch：只有「是团队群的主对话」才有；
      //  · 定时任务：只给 handoff。
      ...(caps.memberSide ? [readMainTool(), reportToMainTool(), replyTaskTool(), askMainTool()] : []),
      ...(role === 'member'
        ? []
        : unattended
          ? handoffOwner
            ? [handoffTool(handoffOwner)]
            : []
          : [
              ...mainTurnMemberTools(),
              // 团队群的群管理：群分发判定（建草稿卡 / 追加 / 不建卡）与统一发起合并 / 回灌（逐团队）。
              // 只在团队群会话提供（见 team-worktree.ts / group-merge.ts）。
              ...(role === 'main' && session.group === true ? [buildGroupDispatchTool(), buildGroupMergeTool()] : [])
            ]),
      ...getMcpToolSpecs(rolePersonaId)
    ]
    // tool_search 的可选工具名按筛选后的工具表收窄（普通成员 / fork 没有 create_* 等，团队不收窄）。
    const tools = fitToolSearch(
      caps.restrictMemberTools
        ? turnTools.filter(
            (t) => !MEMBER_EXCLUDED.has(t.name) && (effectiveRoot !== null || !MEMBER_FOLDER_ONLY.has(t.name))
          )
        : unattended
          ? turnTools.filter((t) => !UNATTENDED_EXCLUDED.has(t.name))
          : turnTools
    )
    // 项目说明在轮开头快照进 system：本轮中途改 AGENTS.md 不改 system（提示缓存前缀稳定），下一轮生效。
    // 成员负责子文件夹时，项目根目录（主对话工作目录）的 AGENTS.md 也一并读入，近者在后。
    // 每一份都按所在目录的整条链取（根 → 子目录），所以子目录里的说明现在会真的进提示词。
    const projectDoc = [
      ...(isMember && mainRoot && !sameRoot(mainRoot, effectiveRoot)
        ? projectDocPromptSection(loadProjectDocChain(mainRoot))
        : []),
      ...projectDocPromptSection(loadProjectDocChain(effectiveRoot))
    ]

    // 会话是否挂在独立工作区（git worktree）里 —— 按 focusRoot 反查已登记记录（spec §1.6 的关联口径）。
    // 查不到就是普通目录，行为完全不变；命中则把边界说明追加到三处【环境】段后面（A36）。
    const wtBrief = await briefForFocusRoot(effectiveRoot)

    // 记忆在 system 里只有固定的规则段，条目随消息下发（见 listing.ts），记忆增删改不动 system。
    // 定时任务换用无人值守版（不提问、不等确认），记忆只读。
    const system = isMember
      ? memberSystemPrompt({
          member: memberRef ?? {
            sessionId,
            name: session.title || '成员',
            origin: 'created',
            personaId: rolePersonaId,
            root: null,
            duty: '',
            addedAt: 0
          },
          owner: personaName(parentSession),
          dir: workDir,
          folder: effectiveRoot ? rootLabel(effectiveRoot, mainRoot) : '未指定（需要时调用 mount_workspace 请用户选择，或使用绝对路径）',
          personas,
          // 全局与角色记忆只读；有文件夹时可读写该文件夹的项目记忆。
          // 传 memoryScopeRoot（项目记忆根）：worktree 会话里它是主仓库根，与写入路径同一口径。
          memory: memoryPromptSection(memoryAccess, memoryScopeRoot),
          projectDoc,
          // 会话挂在独立工作区里时，把边界交代给成员（A36）
          worktree: wtBrief,
          // 团队（群里的团队）：它自己还带一套班子，要交代「管理自己的成员 + 交差回流给群管理」，
          // 而不是按普通成员那样「没有建成员的工具」。
          isTeam
        })
      : unattended
      ? sealedSystemPrompt(
          workDir,
          personas,
          memoryPromptSection(memoryAccess, memoryScopeRoot),
          projectDoc,
          handoffOwner
            ? { owner: handoffOwner }
            : taskAsk
              ? { owner: askOwner ? personaName(askOwner) : 'Deva', asked: true }
              : undefined,
          wtBrief
        )
      : systemPrompt(
          workDir,
          personas,
          memoryPromptSection(memoryAccess, memoryScopeRoot),
          projectDoc,
          wtBrief,
          // 团队群上下文（#154）：群管理那一轮才带，行为指引见 chat-prompts.ts 的 GROUP_NOTE_154
          session.group === true ? { baseRepo: session.baseRepo ?? '' } : null
        )
    // 上下文卡片的分项：本轮系统提示词与工具表的大小（纯观测，随本轮收尾落盘）。
    session.promptShape = promptShape(system, tools)

    // 主轮 = depth 0：可问询（定时任务除外）、可派生子智能体、由本封装发终态 done（嵌套调用不发 done）。
    const { stopReason, errorMessage, text } = await runAgentLoop({
      turnId,
      sessionId,
      history,
      system,
      tools,
      personaId: rolePersonaId,
      model: turnModel,
      effort: session.effort,
      ctx,
      controller,
      // 定时任务无人值守：设步数上限，免得兜圈子一直跑（见 shared/limits.ts）。成员不设上限（同子智能体），
      // 原地打转检测照常生效。
      maxSteps: unattended ? TASK_MAX_STEPS : undefined,
      depth: 0,
      interactive: !unattended,
      allowAskUser: !unattended,
      allowSubagents: true,
      // 「轮次内保留思考」的边界（见 model-view.ts 的 lapStartOf）：每步现算，轮中压缩会改下标。
      lapStart: () => lapStartOf(history, session.notices ?? []),
      // 项目成员：主对话 / 团队附成员名单、受理成员工具；普通成员 / fork 受理 read_main / report_to_main / reply_task。
      listMembers: !unattended && caps.listMembers ? () => memberListing(sessionId) : undefined,
      memberTool: isMember
        ? isTeam
          ? (tc) =>
              MAIN_MEMBER_TOOLS.has(tc.name) || tc.name === 'set_member_model'
                ? mainMemberTool(sessionId, tc, turnModel, turnId)
                : memberSideTool(sessionId, tc, turnId)
          : (tc) => memberSideTool(sessionId, tc, turnId)
        : !unattended
          ? (tc) => mainMemberTool(sessionId, tc, turnModel, turnId)
          : boundTask && ownerSession
            ? (tc) => Promise.resolve(deliverResult(boundTask, ownerSession.id, tc, turnModel, turnId))
            : undefined,
      onUsage: (n, read, write) => {
        if (n > 0) lastInput = n
        lastCacheRead = read
        lastCacheWrite = write
        // 缓存最后一次被用到的时刻：下一轮据此判断缓存是否已过期（随本轮收尾落盘）。
        session.lastRequestAt = Date.now()
      },
      // ask_user 答复 / 工具摘要 → 展示边车（按 toolUseId），供重开还原问答卡与工具卡摘要。
      // 只挂主轮：子智能体的嵌套调用不传这两个回调，其工具/问询不会污染父对话边车。
      // 在内存 session 上就地累积，本轮 finally 的 saveProject 一并落盘。
      onAskAnswered: (id, answers) => {
        ;(session.asks ??= {})[id] = { answers }
      },
      onToolSummary: (id, summary) => {
        ;(session.summaries ??= {})[id] = summary
      },
      // exit_plan 决定 → plans 边车（按 toolUseId），供重开还原计划卡的已决态。
      onPlanDecided: (id, decision, feedback) => {
        ;(session.plans ??= {})[id] = { decision, ...(feedback ? { feedback } : {}) }
      },
      // todo_write → todos 边车（写入日志），推送进度；令清单全部完成的那次另发 todo_done 落卡。
      // cancel → 记进已取消集合，胶囊收起。字段一律整体重新赋值（不原地改）：回滚撤销快照存的是引用。
      onTodoWrite: (id, input) => {
        const r = applyTodoWrite(session.todos, session.todoCancelled, id, input, Date.now())
        if ('error' in r) return { content: r.error, isError: true }
        if ('cancel' in r) {
          if (!r.cancel) return { content: '当前没有进行中的待办清单，无需取消。', isError: false }
          session.todoCancelled = [...(session.todoCancelled ?? []), r.cancel]
          emit(turnId, sessionId, { type: 'todos', state: todoState(session.todos, session.todoCancelled) })
          return { content: '已取消当前待办清单。', isError: false }
        }
        session.todos = [...(session.todos ?? []), r]
        // 已取消的清单又被写入（条目有重合）：模型恢复了这项任务，重新显示。
        if (session.todoCancelled?.includes(r.listId))
          session.todoCancelled = session.todoCancelled.filter((x) => x !== r.listId)
        emit(turnId, sessionId, { type: 'todos', state: todoState(session.todos, session.todoCancelled) })
        if (r.done) emit(turnId, sessionId, { type: 'todo_done', id, title: r.title, items: r.items })
        return { content: todoResultText(r), isError: false }
      },
      // 文件检查点（供回滚）：同一个记录器透传给子智能体，seq 全局递增。
      recorder: createRecorder(session),
      // 后台子智能体在本轮期间结束：通知随下一步的工具结果交给模型。
      takeNotices: () => takeNotices(sessionId),
      // 忙碌回合里被 takeNotices 摘出来的「带回传块的通知」：本步工具结果落进历史之后落成正式消息
      // （否则回传块被折成纯文本丢掉，界面画不出回传卡、report_merge_verdict / resolveReport 也找不到它）。
      commitReportNotices: () => commitReportNotices(sessionId),
      // 用户在本轮进行中插入的消息：同样随下一步的工具结果交给模型。逐条返回，每条各自成一个 insert 块。
      takeInserts: async () => {
        const taken = takeInsertsList(sessionId)
        if (!taken) return null
        return Promise.all(taken.map((t) => buildInsertDelivery(t, turnModel.adapter)))
      },
      // 逐步落盘：长回合中途崩溃 / 强退，已完成的步骤仍在磁盘上。
      // 落盘后通知远程端（手机按对话记录补拉这一轮新写完的回复）。
      onStep: () => {
        saveProject(sessionId)
        publishStepSaved(sessionId)
      },
      // 轮中压缩：旧读数作废（别让 finally 把压缩前的大数存成下轮触发依据）；轮起点重新定位到本轮请求之后
      // （摘要插在本轮中间，不是轮起点；被并入摘要的步骤都带工具调用，不影响「是否产出可见回复」的判定）。
      compact: midTurnCompactor(turnId, sessionId, session, turnModel, controller, () => {
        lastInput = 0
        turnStart = lastTurnStart(history) + 1
      })
    })
    emit(turnId, sessionId, {
      type: 'done',
      stopReason,
      durationMs: finishDuration(),
      ...(stopReason === 'aborted' && abortCauses.get(turnId) === 'interrupt' ? { interrupted: true } : {})
    })
    // 终态提示持久化（须在 finally 落盘前执行）：错误红框 / 截断 / 空回合入 notices 边车。
    recordTurnNotice(stopReason, errorMessage)
    endReason = stopReason
    replyText = text
    replyError = errorMessage
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    emit(turnId, sessionId, { type: 'error', kind: 'unknown', message })
    emit(turnId, sessionId, { type: 'done', stopReason: 'error', durationMs: finishDuration() })
    /*
     * 被轮前体检拦下的那一轮不写 notices（A29）：这一轮**没有发生**，把它记成会话里的一条错误记录，
     * 用户重启后还会看到一条「上一轮失败了」，而实际上什么都没发出去。错误已经通过上面的 emit 送到界面，
     * 那是一次性反馈、不落盘。
     */
    if (!blockedBeforeStart) recordTurnNotice('error', message)
    replyError = message
  } finally {
    // 本轮走到收尾：清掉「进行中」标记（见开轮时 session.turnOpen = true）。
    session.turnOpen = undefined
    activeTurns.delete(turnId)
    remoteTurns.delete(turnId)
    turnWaitMs.delete(turnId)
    // #144 联网调研按回合计预算：回合结束释放，避免 count 随回合数累积。
    releaseTurnBudget(turnId)
    // ask_main 的「一轮只许一次」计数同样按轮清理（键是 turnId，不清理会随回合数一直涨）。
    clearAskMainUsed(turnId)
    // 记录本轮真实输入 token 作为下轮压缩触发依据（比字符估算准，天然覆盖图片/工具）。
    // 缓存命中/写入量是纯观测字段（不参与任何判定），与 token 数同源同步——本轮没拿到真实
    // 用量（如秒中止）就整体不动，免得用 0 覆盖掉上一轮的有效读数。
    if (lastInput > 0) {
      session.lastInputTokens = lastInput
      session.lastCacheRead = lastCacheRead
      session.lastCacheWrite = lastCacheWrite
    }
    // 检查点保留上限：只保留最近若干轮的备份，更早的释放 blob（元信息保留，回滚时如实显示备份缺失）。
    enforceCap(session, turnToolIds(session.messages))
    // 兜底：循环抛异常跳出时，历史里可能留着没有结果的 tool_use（正常 / 中止路径已在循环内补齐）。
    // 落盘前补上，别把一条下一次请求必 400 的会话写进磁盘。
    repairDanglingToolUses(session)
    // 本轮对 history 的原地改写落盘（一对话一文件：只重写这一条）；更新时间用于左侧列表排序
    //
    // 被体检拦下的那一轮**不动 updatedAt、不落盘**（A30）：这一轮没产生任何内容，刷新时间只会把它顶到左侧
    // 列表最前，用户会以为「没发出去的对话怎么跳上去了」。会话本身没有任何改动要保存（history 未追加、
    // notices 未新增），跳过 saveProject 同时省掉一次无意义的整文件重写。
    if (!blockedBeforeStart) {
      session.updatedAt = Date.now()
      // #59：本轮**调过工具**才算「有动作」——刷会话的最近活动时间与当时用户原话摘要（总览用它让刚发生的
      // 动作浮上来）。纯聊天的普通问答不刷新这次活动时间，免得每个问答都算「在推进」。
      if (turnUsedTools()) {
        session.lastActivityAt = Date.now()
        const said = turnUserTexts.get(turnId)
        if (said) session.lastActivityText = said
      }
      saveProject(sessionId)
    }
    turnUserTexts.delete(turnId)
    busySessions.delete(sessionId)
    busySince.delete(sessionId)
    /*
     * 段 2 的落点之二（决策 E）：本轮期间被延后的「需求卡回灌」在这里兑现——回合已结束，
     * 历史不再被追加，正好该动它。漏了这一处不影响正确性（下一轮开头还会注入），
     * 只是会话文件会晚一步才反映「用户已确认」。
     */
    if (!blockedBeforeStart) flushPendingResultInject(sessionId)
    // 本轮结束：浏览器窗口 / 胶囊上的「正在操作」立即收起（不等空闲计时）；后台网页从此刻起按短时限计时
    clearBrowserOperating(sessionId)
    markBrowserTurnEnded(sessionId)
    insertableTurns.delete(turnId)
    collectBlobs(session)
    // 本轮被「立即插入」打断（见 insertMessage）：接着把插话作为下一轮立刻发出，不留「已中止」提示。
    const interrupted = abortCauses.get(turnId) === 'interrupt'
    // 还有来不及送达的插入消息、本轮又是正常结束（或被立即插入打断）：马上作为下一轮发出（见 flushInserts），
    // 这一轮不算回复完成。
    const continues =
      (endReason !== 'aborted' || interrupted) &&
      endReason !== 'error' &&
      !shuttingDown &&
      (pendingInserts.get(sessionId)?.length ?? 0) > 0
    // 一件事只提醒一次：本轮派出的成员还在做（结论或汇总到了再提醒）、还有后台子智能体在跑（它结束后起的那一轮
    // 再提醒）、已有要唤醒的通知（马上接着汇总）、有排着的成员交差（记进对话时自带提醒）——这一轮结束都不提醒。
    // 出错照常提醒。
    const awaitsFollowUp =
      endReason !== 'error' &&
      ([...memberDispatches.values()].some((list) => list.some((d) => d.group === turnId)) ||
        [...backgroundSubagents.values()].some(
          (b) => b.sessionId === sessionId && !b.silent && !b.stoppedByUser
        ) ||
        (pendingNotices.get(sessionId)?.some((n) => n.wake) ?? false) ||
        (pendingMemberReports.get(sessionId)?.length ?? 0) > 0 ||
        (pendingHandoffs.get(sessionId)?.length ?? 0) > 0)
    // 用户没在看 Deva 时弹系统通知提醒回复已完成。不提醒：手机端发起的（回复已推到手机）、定时任务（调度器
    // 按任务另发通知）、用户按了停止的、退出途中被中止的、马上接着下一轮的。
    if (
      endReason !== 'aborted' &&
      !fromRemote &&
      !unattended &&
      !isMember &&
      !shuttingDown &&
      !continues &&
      !awaitsFollowUp
    )
      notifyReplyDone(getWindow, {
        sessionId,
        title: notifyTitle(sessionId),
        text: replyText,
        error: endReason === 'error' ? (replyError ?? '') : undefined
      })
    // 成员会话：本轮已送达的派发（须在 flushInserts 取走插入之前看：来不及送达的派来的任务，改作下一轮发出，
    // 留给下一轮的最终回复交差）。
    const memberDelivered = isMember ? deliveredDispatchIds(sessionId) : null
    // 来不及送达的插入消息：正常结束就接着发出，停止 / 出错则退回输入框（被立即插入打断的照常发出）。
    const continued = flushInserts(sessionId, endReason, interrupted)
    // 本轮进行中交差的成员：现在把那几行记进主对话（排在本轮回复之后）。
    if (!continued) commitMemberReports(sessionId)
    // 回合收尾兜底：若本步把带块通知摘出来却因异常没落成消息（正常每步末尾已落），在这里补落，不丢。
    if (!continued) commitReportNotices(sessionId)
    // 本轮最后一步之后才结束的后台子智能体：它们的通知还在队列里，现在为它们起一轮（插入消息已起了一轮的，
    // 通知随那条消息一并带上）。用户刚按了停止就不起——通知留着，随下一条消息带给模型。
    if (endReason !== 'aborted' && !continued) wakeForNotices(sessionId)
    /*
     * 留痕缺口差集（#35 S4）：本轮碰过的卡与「上次提醒时的缺口」比一比，变了才入队。
     *
     * **必须排在 `wakeForNotices` 之后**：`wake:false` 只是不主动起轮，它照样参与 `takeNotices`
     * 的合成——放在前面的话，若这一轮正好是为某个后台通知起的，缺口行会插进那次合成的消息里，
     * 而它本该等用户下一次真实输入。放后面，队列里没有别的通知时它静静躺着，等下次输入带入。
     */
    if (endReason !== 'aborted' && !continued) flushTurnGapNotices(sessionId)
    // 成员会话：结论交回主对话（会话被删的不交）。插入的消息接着起了一轮的：本轮已送达的派发由本轮的最终回复交差，
    // 其余的（含用户直接说的话）等那一轮结束再交。
    if (isMember && !continued) {
      if (abortCauses.get(turnId) !== 'deleted') reportMemberTurn(session, endReason, replyText, replyError, turnModel)
      else memberToMain.delete(sessionId)
    } else if (isMember && memberDelivered?.size)
      reportMemberTurn(session, endReason, replyText, replyError, turnModel, memberDelivered)
    // 定时任务回答完转来的问题：回答交回主对话（任务对话被删的不交）。
    if (taskAsk && !continued) {
      if (abortCauses.get(turnId) !== 'deleted') reportTaskAsk(session, endReason, replyText, replyError)
      else taskAsks.delete(sessionId)
    }
  }
  const abortCause = abortCauses.get(turnId)
  abortCauses.delete(turnId)
  const handoff = finishInform(turnId, endReason, replyText)
  return { stopReason: endReason, text: replyText, errorMessage: replyError, abortCause, handoff }
}

/**
 * 定时任务运行一次 = 由调度器代用户发出任务指令，回合本身就是普通对话的回合（startTurn → runTurn，
 * trigger 'schedule' 只开关无人值守必需的差异，见 runTurn）。这里只做调度器特有的准备与结果换算：
 *  · 模型：任务的模型（严格解析）→ 回落全局默认；两者皆无则记错误、不建对话；
 *  · 对话正忙（用户正在任务对话里聊、或手机端发起的回合未完）→ 本次不运行，记错误（照常退避重试）；
 *  · 角色 / 模型以任务为准写进对话（两边同步，见 tasks.ts updateTask 与 chat:set-model）；首次运行用任务标题作对话标题；
 *  · 思考等级以对话为准，对话从没定格过（从没打开过）→ 用全局最近使用，同手机端发起；
 *  · 步数上限 / 原地打转被停下 → 换算成失败原因，供 scheduler 记运行历史。
 */
export async function runScheduledTurn(task: TaskRecord): Promise<ScheduledTurnResult> {
  const { auth, sessionId } = task
  const fail = (message: string): ScheduledTurnResult => ({ stopReason: 'error', text: '', errorMessage: message })

  // 先于 ensureSession 检查：首次运行时就此返回的话，不必在内存里留一条空对话。
  const turnModel = resolveModelRefOrNull(auth.modelRef) ?? resolveDefaultModel()
  if (!turnModel)
    return fail(
      isEn()
        ? 'No default model is available, so the scheduled task could not run. Choose a default model in Settings.'
        : '未配置可用的默认模型，无法执行定时任务（请在设置中选定默认模型）。'
    )
  if (historyLocked(sessionId))
    return fail(
      isEn()
        ? 'The task’s chat was busy with another reply, so this run was skipped.'
        : '任务对话正在进行中，本次未运行。'
    )

  // 角色：任务未指定或角色已删 → 默认角色 Deva（删角色时任务已改绑 Deva，这里兜旧数据与手动删文件）。
  const personaId =
    ((auth.personaId ? getPersona(auth.personaId) : null) ?? getPersona(DEFAULT_PERSONA_ID))?.id ??
    DEFAULT_PERSONA_ID
  // 空串 = 跟随全局默认（任务的 modelRef 为 null）。
  const session = ensureSession(sessionId, { personaId, model: auth.modelRef ?? '' })
  // 对话的角色一次性绑定（ensureSession 不覆盖）；任务改过角色时以任务为准。
  if (session.personaId !== personaId) session.personaId = personaId
  if (!session.title) session.title = task.title || deriveTitle(task.prompt)

  let out: TurnOutcome
  try {
    const { done } = await startTurn(
      {
        sessionId,
        text: task.prompt,
        model: turnModel,
        workspaceRoot: null,
        effort: session.effort ?? resolveDefaultEffort()
      },
      'schedule'
    )
    out = await done
  } catch (e) {
    return fail((e as Error)?.message ?? String(e))
  }
  // 被中止：写一句说明进运行历史（否则那一行只有图标）。
  if (out.stopReason === 'aborted')
    return {
      ...out,
      errorMessage:
        out.abortCause === 'deleted'
          ? isEn()
            ? 'The task’s chat was deleted, so this run was stopped.'
            : '任务对话已删除，本次运行已停止。'
          : shuttingDown
            ? isEn()
              ? 'The app quit, so this run was interrupted.'
              : '应用退出，本次运行被中断。'
            : isEn()
              ? 'Stopped manually.'
              : '已手动停止本次运行。'
    }
  if (out.stopReason === 'step_limit')
    return {
      ...out,
      errorMessage: isEn()
        ? `Reached the step limit for a single run (${TASK_MAX_STEPS} steps); the task may be unfinished.`
        : `已达到单次运行的步数上限（${TASK_MAX_STEPS} 步），任务可能未完成。`
    }
  if (out.stopReason === 'repeated')
    return {
      ...out,
      errorMessage: isEn()
        ? `The same tool was called ${REPEAT_STOP} times in a row with identical arguments and results, so the run was stopped; the task may be unfinished.`
        : `同一工具以相同参数连续调用 ${REPEAT_STOP} 次且结果不变，已停止，任务可能未完成。`
    }
  if (out.stopReason === 'degenerate') return { ...out, errorMessage: degenerateMessage() }
  return out
}

/**
 * 发送用户消息 → 启动一轮（fire-and-forget），返回 turnId。桌面（chat:send）与远程通道共用此入口。
 * 同一会话同时只能有一轮：两轮并发会交错改写同一份 messages。桌面层本就不会在流式中再发，
 * 这道闸主要拦「手机端正在跑、桌面又发了一条」（或反过来）——抛错由调用方转成提示。
 */
export async function sendMessage(payload: ChatSendRequest, fromRemote = false): Promise<{ turnId: string }> {
  const { turnId } = await startTurn(payload, fromRemote ? 'remote' : 'desktop')
  return { turnId }
}

/**
 * 发出一条用户消息并起一轮（sendMessage 与定时任务共用）：消息组装、标题、落盘、turn_start 都在这里。
 * 返回 turnId 与本轮结束时兑现的结果（定时任务据此记运行历史；桌面 / 手机端不等它）。
 */
async function startTurn(
  payload: ChatSendRequest,
  trigger: TurnTrigger
): Promise<{ turnId: string; done: Promise<TurnOutcome> }> {
  const busyError = (): Error => new Error('这个对话正在进行中（可能由手机端或定时任务发起），请等它结束后再发。')
  if (historyLocked(payload.sessionId)) throw busyError()
  const {
    sessionId,
    text,
    model,
    workspaceRoot,
    attachments,
    personaId,
    focusRoot,
    modelRef,
    effort
  } = payload
  // 首发绑定 persona / 聚焦工作区 / 本对话模型与思考等级（ensureSession：personaId 一次性绑定，focusRoot、
  // model 与 effort 可后续更新——model 承载「新建快照角色偏好 + 聊天中切换」，显式提供即落库，仅影响本对话）。
  const session = ensureSession(sessionId, {
    personaId,
    focusRoot,
    model: modelRef,
    effort: isEffortLevel(effort) ? effort : undefined
  })
  // 发送前自愈：旧版本 / 崩溃遗留的悬空 tool_use 会让这次请求直接 400（此后每次都 400）。
  // 回合进行中不碰——那时的「悬空」是工具正在执行，不是残缺。
  if (!busySessions.has(sessionId)) repairDanglingToolUses(session)
  /*
   * 轮前体检放在**这里**，而不是 runTurn 内部——这是 A29/A30 的正解。
   *
   * 为什么必须提前：runTurn 被调之前，本函数已经把用户消息 `history.push` 进去并 `saveProject` 落盘、
   * 还刷新了 `session.updatedAt`。若体检在 runTurn 里才拦，用户看到的是「消息发出去了、报错、但对话被顶到
   * 列表最前」，而这一轮其实什么都没开始；更糟的是那条消息已经进历史，模型下一轮会看到它。
   *
   * 提前到这里之后：拦下的这一轮**不动任何持久化状态**——不 push、不 save、不动 updatedAt、不写 notices。
   * 提示仍走一次性事件（chat-bus 的 error），不落盘。
   *
   * 边界：只管「本对话自己存的引用」；空串交给下面的 resolveModelRef 兜底；定时任务不在此列（无人值守，
   * 拦下只会让任务静默失败，见 runTurn 里保留的同一判断）。
   */
  if (trigger !== 'schedule') {
    /*
     * 模型兜底（真机 bug）：`modelRef` 在协议里**可选**，远程通道 / 脚本入口可能不带它，惰性建档的会话
     * `session.model` 就是空串。空串早先被「跳过体检」、一路带到 runTurn 的 `resolveModelRef('', config)`，
     * `config` 又缺省时得 undefined → 读 `.providerId` 崩。这里在**落用户消息之前**把空 model 回退到全局
     * 默认（activeModelId），连默认都没有就按「不可用」一次性报错返回（不 push、不落盘、不写 notices）。
     */
    if (!session.model) {
      const def = resolveDefaultModel()
      if (def) session.model = `${def.providerId}:${def.model}`
    }
    let blockMessage: string | null
    if (!session.model) {
      blockMessage = '还没有可用的模型：请先在「设置 › 模型」里配置并选择一个模型。'
    } else {
      const avail = await resolveAvailability(session.model)
      blockMessage = avail.ok ? null : unavailableModelMessage(avail.kind)
    }
    if (blockMessage !== null) {
      /*
       * 一次性反馈：发 error + done 事件让界面收掉占位并显示原因，然后**直接返回**。
       * 不复用 runTurn 的 catch 那条路——它会把错误记进 notices 并落盘（正是要避免的）。
       */
      const turnId = genId('turn')
      emit(turnId, sessionId, { type: 'error', kind: 'unknown', message: blockMessage })
      emit(turnId, sessionId, { type: 'done', stopReason: 'error', durationMs: 0 })
      return {
        turnId,
        done: Promise.resolve({ stopReason: 'error', text: '', errorMessage: blockMessage })
      }
    }
  }
  /*
   * 段 2 的落点之一（决策 E）：上一轮里被延后的「需求卡回灌」在这里兑现——模型这一轮读到的历史
   * 就已经是「用户确认了」，而不是「已提交申请」。
   *
   * 放在体检**之后**：被体检拦下的那一轮不该产生任何落盘（A30），而注入会 `saveProject`。
   */
  flushPendingResultInject(sessionId)
  const history = session.messages

  // 「/技能名」显式触发（消息开头或正文中间，认法见 shared/slash.ts）：命中本对话角色可用的技能 → 把完整正文
  // 预置进本条消息（这一轮即生效）；开头的那个从原话里剥掉（同以前），正文中间的留在原话里（是句子的一部分）。
  // 未命中的原样保留（用户可能只是打了个斜杠），不做任何处理。
  let effectiveText = text
  // 技能接着要用的按需加载工具的用法（见 tool-search.ts）：作为正文之前的独立块一并带上，省得模型再查一步。
  let slashUsages: ReturnType<typeof skillToolUsages> = null
  const activated: { loaded: NonNullable<ReturnType<typeof loadSkillInstructionsByName>>; start: number; end: number }[] =
    []
  for (const tk of slashTokens(text)) {
    // 普通成员 / fork 没有创建类工具：/create-agent 等不展开（团队与主对话照旧；同技能清单，见 runAgentLoop 的 hasTool）。
    const loaded = loadSkillInstructionsByName(
      tk.name,
      resolvePersonaId(session.personaId),
      roleOfSession(session) === 'member' ? (n) => !MEMBER_EXCLUDED.has(n) : undefined
    )
    if (loaded && !activated.some((x) => x.loaded.name === loaded.name)) activated.push({ loaded, ...tk })
  }
  if (activated.length) {
    const lead = activated.find((x) => x.start === text.length - text.trimStart().length)
    const rest = (lead ? text.slice(0, lead.start) + text.slice(lead.end) : text).trim()
    effectiveText = skillInvocationText(
      activated.map(({ loaded }) => ({ name: loaded.name, body: skillDirNote(loaded.dir) + loaded.instructions })),
      rest,
      !!lead
    )
    // 普通成员 / fork 不提供创建类工具，那几个的用法不附。
    const usable = [...new Set(activated.flatMap((x) => x.loaded.allowedTools))].filter(
      (n) => roleOfSession(session) !== 'member' || !MEMBER_EXCLUDED.has(n)
    )
    slashUsages = skillToolUsages(usable, unknownUsages(modelMessages(history), new Set(usable)))
  }

  // 构建本条用户消息：附件内容块在前，提问正文（最后一个 text 块）在后
  const parts: ContentPart[] = []
  const notes: string[] = []
  if (attachments?.length) {
    for (const path of attachments) {
      const { part, note } = await buildAttachmentPart(path, model.adapter)
      if (part) parts.push(part)
      if (note) notes.push(note)
    }
  }
  // 读附件期间另一端可能抢先起了一轮：落历史前再确认一次。
  if (historyLocked(sessionId)) throw busyError()
  const question = effectiveText.trim() || (parts.length ? ATTACHMENTS_ONLY_QUESTION : '')
  const withNotes = (s: string): string => (notes.length ? `${s}\n（${notes.join('；')}）` : s)
  const questionText = withNotes(question)
  // 技能展开改写了正文：气泡仍显示用户的原话（重开对话、手机端、成员读主对话都按它），技能全文只给模型。
  const shown = effectiveText !== text ? withNotes(text.trim()) : undefined
  // 「仅恢复代码」后的首条消息：把回滚说明作为**第一个**独立 text 块带给模型（展示层只取最后一个
  // text 块作气泡正文，故用户看不到它），用一次即清。
  if (session.restoreNote) {
    parts.unshift({ type: 'text', text: session.restoreNote })
    session.restoreNote = undefined
  }
  // 待办清单的两类提醒，同样作为问题正文之前的独立 text 块（气泡里看不到）：用户在面板里手动取消过清单
  // → 告知模型别再写回它（用一次即清）；上一轮留下未完成的清单（多为任务被暂停）→ 提醒模型继续就更新、
  // 不再进行就传 cancel 取消。
  if (session.todoCancelNote) {
    parts.push({ type: 'text', text: session.todoCancelNote })
    session.todoCancelNote = undefined
  }
  const todoNote = todoReminderText(session.todos, session.todoCancelled)
  if (todoNote) parts.push({ type: 'text', text: todoNote })
  // 还没投递的后台任务通知（用户亲手停止的子智能体，或上一轮被中止后留下的）：同样是正文之前的独立 text 块。
  const bgNote = takeNotices(sessionId)
  if (bgNote) parts.push({ type: 'text', text: bgNote })
  // 带结构化回传块的通知不能折进正文（回传块会丢）：落成一条正式通知消息，排在这条用户消息之前。
  commitReportNotices(sessionId)
  // 用户 @ 了角色或成员（主对话的交互轮）：还不是成员的角色加入名单，并请主智能体把这条消息交给它们。
  const mentionNote = !session.parentId && trigger !== 'schedule' ? handleMentions(session, text) : null
  if (mentionNote) parts.push(mentionNote)
  if (slashUsages) parts.push({ type: 'text', text: slashUsages.text, listing: slashUsages.listing })
  // 用户直接在成员会话里交代事情：名单上记下它在做什么（成员卡片显示任务标题）。派来的上一项任务还没做完的，
  // 这一轮算接着做它（任务标题不变，完成后交回主对话，见 resumeMemberTask）。
  if (session.parentId && !resumeMemberTask(session, model)) noteMemberDirectTask(session, text)
  if (parts.length || shown !== undefined) {
    parts.push(shown !== undefined ? { type: 'text', text: questionText, display: shown } : { type: 'text', text: questionText })
    history.push({ role: 'user', content: parts })
  } else {
    history.push({ role: 'user', content: questionText })
  }
  // 新消息落进历史后，撤销上次回滚会把它一并抹掉——撤销快照就此失效。
  pendingUndo.delete(sessionId)

  // 首条用户文本派生会话标题
  if (!session.title) session.title = deriveTitle(text) || deriveTitle(questionText)
  session.updatedAt = Date.now()
  saveProject(sessionId)

  const turnId = genId('turn')
  /* 本轮用户原话摘要（截断，见 `deriveTitle` 同口径）：总览「进行中」要让刚发生的动作浮上来，
     用它给会话标一句「在做什么」。定时任务不暂存（那是任务 prompt，不是用户在推进的事）。 */
  if (trigger !== 'schedule') turnUserTexts.set(turnId, deriveTitle(text))
  emitTurnStart(turnId, sessionId, history)
  const done = runTurn(sessionId, turnId, model, workspaceRoot, trigger)
  return { turnId, done }
}

// 中止某一轮的原因（键 = turnId）：随 runTurn 的结果交出（定时任务据此写运行历史的说明），交出即删。
// interrupt = 被「立即插入」的消息打断（见 insertMessage）：收尾时把插话接着发出，不留「已中止」提示。
const abortCauses = new Map<string, 'deleted' | 'interrupt'>()

// 中止某一轮：取消流并把该轮的待决问答/计划审阅一律按取消解开
export function abortTurn(turnId: string, cause?: 'deleted' | 'interrupt'): void {
  if (cause && activeTurns.has(turnId)) abortCauses.set(turnId, cause)
  activeTurns.get(turnId)?.abort()
  // 待决问答回灌「用户取消了本次询问」，计划审阅记取消，挂载请求按「未挂载」解开。
  releasePending(turnId)
}

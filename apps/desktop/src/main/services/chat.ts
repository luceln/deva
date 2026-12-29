import type {
  AskOption,
  AskQuestion,
  AskResponse,
  AttachmentChip,
  AutoRetryReason,
  ChatCompactRequest,
  ChatCreateSessionRequest,
  ChatInsertRequest,
  ChatInsertResult,
  ChatModelConfig,
  ChatModelSwapApplyRequest,
  ChatModelSwapScanRequest,
  ChatMemberModelAutonomySetRequest,
  ChatMemberWakeReportSetRequest,
  ChatMemberWakeReportDefaultSetRequest,
  ChatRenameSessionRequest,
  ChatResolveReqPayload,
  ChatRewindApplyRequest,
  ChatSeedPreviewRequest,
  ChatSeedPreviewResult,
  ChatSendRequest,
  ChatAddTeamRequest,
  ChatAddTeamResult,
  ChatGroupRoute,
  ChatSetArchivedRequest,
  ChatSetEffortRequest,
  ChatSetFocusRequest,
  ChatSetGroupRequest,
  ChatSetGroupResult,
  ChatStopMemberResult,
  ChatRenameTeamRequest,
  ChatRenameTeamResult,
  ChatSetGroupPersonaRequest,
  ChatSetGroupPersonaResult,
  ChatSetGroupTeamLimitRequest,
  ChatSetGroupTeamLimitResult,
  ChatSetModelRequest,
  ChatStreamEvent,
  BlockedProviderRef,
  BrokenRef,
  DisplayMessage,
  DispatchResponse,
  ModelSwapResult,
  MountResponse,
  PendingMemberReq,
  PlanResponse,
  ResolveAutotaskResult,
  RewindApplyResult,
  RewindUndoResult,
  TakenInserts
} from '../../shared/chat-protocol'
import { ipcMain, type BrowserWindow } from 'electron'
import { onChatEvent, onSessionsChanged, publishRemoteChange, publishSessionsChanged } from './chat-bus'
import { forgetRead } from './read-sync'
import { statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import {
  isEffortLevel,
  type Message
} from '../providers/types'
import {
  pruneSubagents,
  removeSessionSubagents
} from './subagent-store'
import {
  resolveModelRef,
  resolveDefaultModel,
  resolveModelRefOrNull
} from './model-resolve'
import { applyModelSwap, scanSessionsByModel } from './model-swap'
import { getMemberModelAutonomy, setMemberModelAutonomy } from './member-model-autonomy'
import {
  getMemberWakeReportSetting,
  readMemberWakeReportDefault,
  setMemberWakeReport,
  setMemberWakeReportDefault
} from './member-wake-report'
import { listProvidersWithUnusableKey } from './model-availability'
import {
  createTask,
  releaseTasksOwnedBy,
  setTaskSessionPurger,
  syncTaskModel,
  type CreateTaskResult
} from './tasks'
import type { TaskCreateInput, TaskRecord } from './tasks-types'
import { trustRoot } from './fs-guard'
import { personaWorkspace } from './role-home'
import { activeTodoList, todoUserCancelNote, todoState, type TodoState } from './todos'
import {
  deriveTitle,
  ensureSession,
  getSession,
  deleteSession as deleteStoredSession,
  listSessions,
  save as saveProject,
  setSessionArchived,
  type ChatSessionMeta,
  type StoredSession
} from './chat-store'
import { attachmentImage } from './attachment-image'
import { isEn } from '../locale'
import { buildSeedMessage, extractSeedItems, seedRevision, selectSeedItems } from './chat-seed'
import { verifyDispatchSession } from './dispatch-offer'
import { checkWorkspaceFree } from './worktree/occupancy'
import { closeSessionPages, setBrowserSessionBusyCheck, setSessionAborter } from './browser'
import {
  applyFiles,
  buildRestoreNote,
  planRewind,
  publicPreview,
  removeSessionCheckpoints,
  summarizeTurns,
  undoFiles,
  type RewindFile,
  type RewindStatus,
  type RewindTurnStat
} from './checkpoints'
import { CLEAR_MARKER, isClearedMarker, isCompactionSummary, type CompactStatus } from './compaction'
import { clearMarkerIndexAt } from './model-view'
import { turnRanges, turnToolIds } from './chat-history'
import {
  activeTurns,
  pendingAsk,
  pendingPlan,
  pendingMount,
  pendingDispatch,
  busySessions,
  busySince,
  backgroundSubagents,
  type RewindUndo,
  pendingUndo,
  collectBlobs,
  genId,
  getWindow,
  setWindowGetter,
  emit,
  compacting,
  rewinding,
  historyLocked
} from './chat-state'
import { loadDisplay, displayOf, pendingMemberReqBlocks } from './chat-display'
import { resolveReqWithTestGate, type ReqDecision, type ResolveReqResult } from './req-resolve'
import { cancelBackground, stopBackgroundSubagent, wakeForNotices } from './background-tasks'
import { pendingHandoffs } from './chat-task-handoff'
import { memberDispatches, memberGroupDone, markMemberSetting, resolveReport, setMemberFolder, setOpenTasks } from './chat-members'
// 团队群（#154）：加入团队即开工作副本 / 转为团队群 / 群分发建草稿卡（落点见 team-worktree.ts 文件头）
import { detachTeamSessions, joinTeam, planGroupDispatch, setSessionGroup, checkBaseRepo } from './team-worktree'
// 群管理动作（改名 / 换群管理角色 / 改团队数上限）：处理函数在 group-admin.ts，这里只注册 IPC 转调。
import { renameTeamInGroup, setGroupPersona, setGroupTeamLimit } from './group-admin'
// 回传块解析：pruneReports 按「消息正文里还解析得出这个交差 id」判断记录是否还该留着。
import { parseReportBlock } from './members'
// 收尾步思考边车的键（#195）：剪记录时按消息里的 text 块重算锚点。
import { thinkingTailAnchor } from './thinking-anchor'
import {
  type ScheduledTurnResult,
  insertMessage,
  takeInserts,
  compactWithStatus,
  runScheduledTurn,
  sendMessage,
  abortTurn
} from './chat-turns'
export { hasActiveTurns, settleActiveTurns } from './chat-state'
export type { ScheduledTurnResult } from './chat-turns'

/**
 * 会话编排（Agent 主循环）。
 * 流式生成 → 收集工具调用 → 过权限闸门 → 执行 → 结果回灌 → 继续，直至模型不再调用工具
 * （主轮、子智能体与定时任务都不设步数上限，对标 Claude Code 的 agentic loop）。
 * 对话历史只存主进程（sessions），渲染层仅发新用户文本；工具/密钥/文件访问都在主进程内闭环。
 */

// 聊天 IPC 协议类型定义在 shared/chat-protocol.ts；其它主进程模块仍可从这里取。
export type {
  AskOption,
  AskQuestion,
  AskResponse,
  AttachmentChip,
  AutoRetryReason,
  ChatInsertRequest,
  ChatInsertResult,
  ChatModelConfig,
  ChatSendRequest,
  ChatStreamEvent,
  DisplayMessage,
  MountResponse,
  PlanResponse,
  ResolveAutotaskResult
}

/** 用户自定的对话标题上限（列表里单行省略显示，再长也看不全）。 */
const TITLE_MAX = 100

/** 最后一条清空标记的下标；没有（或本会话从未清空过）为 -1。 */
function lastClearedIndex(messages: { role: string; content: unknown }[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (isClearedMarker(messages[i] as never)) return i
  return -1
}

/** 分支会话的标题：「原标题 · 分支」，按 TITLE_MAX 截断（名字太长列表里会被省略号吃掉后缀）。 */
function branchTitle(title: string): string {
  const base = title.trim() || '未命名对话'
  return `${base} · 分支`.slice(0, TITLE_MAX)
}

/** 归档会话的标题：「原标题 · 已归档」，按 TITLE_MAX 截断。 */
function archivedTitle(title: string): string {
  const base = title.trim() || '未命名对话'
  return `${base} · 已归档`.slice(0, TITLE_MAX)
}

/** 消息里所有 tool_use 的 id（按 toolUseId 记录的边车只保留这些）。 */
function toolUseIdsOf(messages: Message[]): Set<string> {
  const ids = new Set<string>()
  for (const m of messages) {
    if (typeof m.content === 'string') continue
    for (const p of m.content) if (p.type === 'tool_use') ids.add(p.id)
  }
  return ids
}

/**
 * 按存活 tool_use 修剪按 toolUseId 记录的边车，并中止 / 清理被删记录里派出的子智能体。
 * 按轮删除、归档 / 删除清空前的记录共用。
 */
function pruneToolUseSidecars(s: StoredSession, liveUseIds: Set<string>): void {
  const prune = <T>(rec?: Record<string, T>): Record<string, T> | undefined => {
    if (!rec) return rec
    const out: Record<string, T> = {}
    for (const [k, v] of Object.entries(rec)) if (liveUseIds.has(k)) out[k] = v
    return out
  }
  s.proposals = prune(s.proposals)
  s.asks = prune(s.asks)
  s.summaries = prune(s.summaries)
  s.delivered = prune(s.delivered)
  s.plans = prune(s.plans)
  // autotasks 边车随名片 tool_use 存活；删除对话轮不删已创建的定时任务本体（任务独立生命周期，经「定时任务」页管理）。
  s.autotasks = prune(s.autotasks)
  // 被删轮的检查点记录随之丢弃：它们的文件改动留在磁盘上，此后不再能经回滚撤回。
  s.checkpoints = prune(s.checkpoints)
  s.background = prune(s.background)
  s.durations = prune(s.durations)
  // 以下是二开新增的边车（上游没有），同样随删轮 / 清空一并处理：
  //  · reports：键是交差 id（rp_ 前缀）不是 tool_use id，套不进上面的 prune，按正文重算（见 pruneReports）；
  //  · reqproposals：需求卡的提议边车（M1），键同样是 toolUseId；
  //  · thinking / thinkingTail：思考边车（#121 / #195），前者按 toolUseId、后者按正文锚点（见 pruneThinkingTail）。
  s.reports = pruneReports(s.messages, s.reports)
  s.reqproposals = prune(s.reqproposals)
  s.thinking = prune(s.thinking)
  s.thinkingTail = pruneThinkingTail(s.messages, s.thinkingTail)
  // 派发在被删轮次里、仍在后台跑的子智能体就地中止（不再通知）；创建或续聊发生在被删轮次的子智能体整条删除：
  // 删掉的内容模型不再看到，子智能体的上下文里也不该留着。
  cancelBackground(s.id, liveUseIds)
  pruneSubagents(s.id, liveUseIds)
}

/**
 * 用某条清空标记之前的历史（slice(0, idx)）建一条新会话：继承角色 / 工作区 / 模型 / 思考等级与边车。
 * branch-from-clear 与 archive-before-clear 共用；标题、是否归档、是否切换由调用方决定。
 */
function createSessionFromClearPrefix(s: StoredSession, idx: number, title: string): StoredSession {
  const id = genId('sess')
  // ⚠ 必须判空：边车字段大多是「有才写」的可选字段，`JSON.parse(JSON.stringify(undefined))` 会抛
  //   「"undefined" is not valid JSON」→ 按钮对没有该边车的会话会直接报错。
  const clone = <T,>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T))
  const ns = ensureSession(id, {
    ...(s.personaId ? { personaId: s.personaId } : {}),
    ...(s.focusRoot ? { focusRoot: s.focusRoot } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {})
  })
  ns.title = title
  ns.messages = clone(s.messages.slice(0, idx))
  ns.asks = clone(s.asks)
  ns.plans = clone(s.plans)
  ns.proposals = clone(s.proposals)
  ns.summaries = clone(s.summaries)
  ns.durations = clone(s.durations)
  ns.autotasks = clone(s.autotasks)
  ns.notices = clone(s.notices?.filter((nt) => nt.after <= idx))
  ns.todos = clone(s.todos)
  return ns
}

/**
 * 移除某条清空标记及其之前的全部记录（归档 / 删除清空前的记录后，当前对话只保留清空之后的内容）。
 * messages 删掉 0..idx（含标记）；边车随删：todos 去掉被删消息里的写入、notices 丢弃锚在已删段的并前移、
 * 按 toolUseId 的记录只留存活 tool_use（同 deleteTurns）。
 */
function dropHistoryThroughClear(s: StoredSession, idx: number): void {
  const old = s.messages
  const cut = idx + 1
  const removed = old.slice(0, cut)
  s.messages = old.slice(cut)
  // 上一轮的真实输入量描述的是旧历史；清掉即回落字符估算。
  s.lastInputTokens = undefined
  // 待办清单：删掉被删消息里那几次写入的快照，折叠结果即回到删除前（同 deleteTurns）。
  if (s.todos?.length) {
    const gone = new Set<string>()
    for (const m of removed) {
      if (typeof m.content !== 'string') for (const p of m.content) if (p.type === 'tool_use') gone.add(p.id)
    }
    s.todos = s.todos.filter((e) => !gone.has(e.id))
    if (s.todoCancelled?.length) {
      const live = new Set(s.todos.map((e) => e.listId))
      s.todoCancelled = s.todoCancelled.filter((x) => live.has(x))
    }
  }
  // 重锚 notices：after 语义 = 提示前方的消息条数。锚点落在被删段（after <= cut）的丢弃，其余整体前移 cut。
  if (s.notices?.length) {
    s.notices = s.notices.filter((nt) => nt.after > cut).map((nt) => ({ ...nt, after: nt.after - cut }))
  }
  pruneToolUseSidecars(s, toolUseIdsOf(s.messages))
  s.updatedAt = Date.now()
}

/**
 * 清空一段对话的全部轮次：messages 与所有按轮 / 按 toolUseId 记的边车一并清空，回到刚建档的空对话。
 * 按轮删除删到一轮不剩时走这里，「全部清除」也走这里（见 chat:clear-context）——两者清的就是同一批东西。
 */
function clearAllTurns(s: StoredSession): void {
  s.messages = []
  s.notices = []
  s.proposals = {}
  s.asks = {}
  s.summaries = {}
  s.delivered = {}
  s.plans = {}
  s.autotasks = {}
  s.todos = []
  s.todoCancelled = []
  s.todoCancelNote = undefined
  // 检查点记录同样按 toolUseId 归属，随轮一并清空（lastKnown / baselines 描述的是磁盘现状，保留）。
  s.checkpoints = {}
  s.background = {}
  s.durations = {}
  // 二开新增的边车（上游的 clearAllTurns 没有）：需求卡提议、思考（按 tool_use id 与正文锚点两份）、
  // 成员交差的判断 / 拍板。不清空就是「删空 / 全部清除」漏边车，记录跟着会话文件永远留着。
  s.reqproposals = {}
  s.thinking = {}
  s.thinkingTail = {}
  s.reports = {}
  cancelBackground(s.id)
  pruneSubagents(s.id, new Set())
  // 上一轮的用量读数描述的是清空前的那份历史：留着上下文卡片还会显示旧占用。
  s.lastInputTokens = undefined
  s.lastCacheRead = undefined
  s.lastCacheWrite = undefined
  s.updatedAt = Date.now()
}

/**
 * 剪掉那些「回传块已随消息一起被删掉」的交差边车记录。
 *
 * `s.reports` 的键是交差 id（`rp_` 前缀，见 members.ts buildReportBlock），不是 tool_use id，
 * 所以套不进 deleteTurns 里那个按 `liveUseIds` 过滤的 `prune`。这里的存活判据是：
 * 消息正文里还解析得出这个 id。删轮 / 删空之后回传块没了，`parseReportBlock` 再也找不到它，
 * 这条记录就永远读不到——留着只是跟着会话文件无界累积（审查 HIGH-2）。
 *
 * 与 proposals/asks 等九个同类边车同样的处理，只是键的语义不同。
 */
function pruneReports(
  messages: Message[],
  reports?: StoredSession['reports']
): StoredSession['reports'] {
  if (!reports) return reports
  const live = new Set<string>()
  for (const m of messages) {
    if (typeof m.content !== 'string') continue
    const r = parseReportBlock(m.content)
    if (r) live.add(r.id)
  }
  const out: NonNullable<StoredSession['reports']> = {}
  for (const [k, v] of Object.entries(reports)) if (live.has(k)) out[k] = v
  return out
}

/**
 * 剪掉「正文已被删掉」的收尾步思考边车记录（#195）。
 *
 * `s.thinkingTail` 的键是最终回答正文的锚点（`thinkingTailAnchor`，见 services/thinking-anchor.ts），不是 tool_use id，
 * 套不进 deleteTurns 里那个按 `liveUseIds` 过滤的 `prune`。存活判据同 pruneReports：按存活消息里的 text 块重算锚点，
 * 只留命中的。删轮之后那段正文没了，记录就永远读不到——留着只是跟着会话文件无界累积。
 */
function pruneThinkingTail(
  messages: Message[],
  tail?: StoredSession['thinkingTail']
): StoredSession['thinkingTail'] {
  if (!tail) return tail
  const live = new Set<string>()
  for (const m of messages) {
    if (typeof m.content === 'string') {
      if (m.content.trim()) live.add(thinkingTailAnchor(m.content))
      continue
    }
    for (const p of m.content) if (p.type === 'text' && p.text.trim()) live.add(thinkingTailAnchor(p.text))
  }
  const out: NonNullable<StoredSession['thinkingTail']> = {}
  for (const [k, v] of Object.entries(tail)) if (live.has(k)) out[k] = v
  return out
}

/**
 * 按「轮」删除对话（同步删除模型上下文）。turnIndices 为 0 基轮下标集合（越界者忽略）。
 * 就地重写 s.messages，并同步：① 重锚/丢弃 notices 边车；② 清理按 toolUseId 记录的边车
 * （proposals/asks/summaries）——只保留仍存活的 tool_use。压缩摘要保留（全部轮都删时才一并清空）。
 * **边界安全**：整轮删除天然不切断 tool_use↔tool_result（一轮的工具调用与其结果同处该轮区间内），
 * 故删除后剩余序列不会出现「有 tool_use 无 tool_result」或反之的悬挂对。
 */
function deleteTurns(s: StoredSession, turnIndices: number[]): void {
  const ranges = turnRanges(s.messages)
  const del = new Set(turnIndices.filter((k) => Number.isInteger(k) && k >= 0 && k < ranges.length))
  if (del.size === 0) return
  // 实测输入量描述的是删轮前的长历史，留着会让下一轮误触发压缩、上下文占用也显示旧值；清掉即回落字符估算。
  s.lastInputTokens = undefined

  const old = s.messages
  // 压缩摘要不随轮删除：它概括的是此前全部内容（两轮之间的摘要落在上一轮的区间末尾，轮内的在本轮中间），
  // 删掉会让模型退回去看更早、更长的原文。删轮只删原文，摘要不动。
  const toDelete = new Set<number>()
  for (const k of del)
    for (let i = ranges[k].start; i < ranges[k].end; i++)
      if (!isCompactionSummary(old[i]) && !isClearedMarker(old[i])) toDelete.add(i)

  // 删空全部轮：连同前言（压缩摘要等预备区，不属任何轮）一并清空——否则残留孤立前言。
  // 仅「全部轮均被删」才清前言；否则前言随其后仍存活的首轮保留。
  if (del.size === ranges.length) {
    clearAllTurns(s)
    return
  }

  s.messages = old.filter((_, i) => !toDelete.has(i))

  // 待办清单：删掉被删轮里那几次写入的快照，折叠结果即回到删轮前。不能像其余边车那样「只留存活
  // tool_use」——被压缩掉的写入仍是清单现状，那样一删轮就把它们误清了。
  if (s.todos?.length) {
    const gone = new Set<string>()
    for (const i of toDelete) {
      const c = old[i].content
      if (typeof c !== 'string') for (const p of c) if (p.type === 'tool_use') gone.add(p.id)
    }
    s.todos = s.todos.filter((e) => !gone.has(e.id))
    if (s.todoCancelled?.length) {
      const live = new Set(s.todos.map((e) => e.listId))
      s.todoCancelled = s.todoCancelled.filter((x) => live.has(x))
    }
  }

  // 重锚 notices：after 语义 = 提示前方的消息条数（锚点消息下标 = after-1）。
  //  after=0（锚在最前）恒保留；锚点消息被删 → 丢弃该提示；否则新 after = 存活消息中「旧下标 < after」的条数。
  if (s.notices?.length) {
    const survivingBefore = (afterOld: number): number => {
      let c = 0
      for (let i = 0; i < afterOld && i < old.length; i++) if (!toDelete.has(i)) c++
      return c
    }
    s.notices = s.notices
      .filter((nt) => nt.after === 0 || !toDelete.has(nt.after - 1))
      .map((nt) => (nt.after === 0 ? nt : { ...nt, after: survivingBefore(nt.after) }))
  }

  // 清理按 toolUseId 的边车：只保留仍存活消息里出现的 tool_use id。
  // （二开新增的 reports / reqproposals / thinking / thinkingTail 也一并由它按各自键的语义剪掉。）
  pruneToolUseSidecars(s, toolUseIdsOf(s.messages))
  s.updatedAt = Date.now()
}

/**
 * 定时任务密封执行器（模块级桥接）：scheduler 经 runScheduledTask 跨模块直调。registerChatIpc 运行时
 * 才挂上 chat-turns.ts 的 runScheduledTurn——此前事件订阅与窗口尚未就绪，调用即抛错，
 * 由 scheduler 捕获记一次错误运行（绝不崩）。
 */
let scheduledRunner: ((task: TaskRecord) => Promise<ScheduledTurnResult>) | null = null
export function runScheduledTask(task: TaskRecord): Promise<ScheduledTurnResult> {
  if (!scheduledRunner)
    return Promise.reject(new Error('chat runtime 尚未就绪（registerChatIpc 未运行）'))
  return scheduledRunner(task)
}

/**
 * 会话编排的对外入口（模块级桥接，同 scheduledRunner）：桌面 IPC 处理器与远程通道调用的是同一组函数，
 * 故手机端发起的回合、作答的问答卡，与桌面端走完全相同的路径（落盘 / 检查点 / 权限闸门一致）。
 */
export interface ChatRuntime {
  send(req: ChatSendRequest): Promise<{ turnId: string }>
  /** 回合进行中插入一条消息（见 ChatInsertRequest）。 */
  insert(req: ChatInsertRequest): ChatInsertResult
  abort(turnId: string): void
  answerAsk(r: AskResponse): boolean
  decidePlan(r: PlanResponse): boolean
  answerMount(r: MountResponse): boolean
  /** 用户对「提议派发」卡的答复（见 dispatch-offer.ts）。 */
  answerDispatch(r: DispatchResponse): boolean
  /** 角色名片终态（接受时角色本体由调用方先行创建）。 */
  resolveProposal(sessionId: string, toolUseId: string, status: 'accepted' | 'rejected'): boolean
  /** 成员回传卡拍板（W4）：只记决定，不跑 git merge。 */
  resolveReport(sessionId: string, reportId: string, kind: 'merge' | 'hold'): { ok: boolean; error?: string }
  /** 定时任务确认名片：create 即授权建任务，dismiss 忽略。 */
  resolveAutotask(
    sessionId: string,
    toolUseId: string,
    action: 'create' | 'dismiss',
    input?: TaskCreateInput
  ): ResolveAutotaskResult
  /** 会话是否正有回合在跑（对话 / 定时任务）。 */
  isBusy(sessionId: string): boolean
  /** 以下三项由远程端（手机）调用，改完通知渲染层同步（正开着被删 / 归档的对话就离开，改了模型就以对话里存的为准）。 */
  setModel(sessionId: string, modelRef: string): boolean
  setArchived(sessionId: string, archived: boolean): boolean
  deleteSession(sessionId: string): void
  /**
   * #121：会话动作（撤回插入 / 压缩 / 删轮 / 回滚四件套）。桌面 IPC 与手机 `plus_chat_act` 共用这一组
   * 服务层入口（锁 / 历史改写闸门一视同仁），逻辑只写一份（见文件下方「对话框服务层入口」一节）。
   */
  rewindList(sessionId: string): { turns: RewindTurnStat[]; canUndo: boolean }
  rewindPreview(sessionId: string, turn: number): Promise<{ files: RewindFile[]; commands: string[] } | null>
  rewindApply(req: ChatRewindApplyRequest): Promise<RewindApplyResult>
  rewindUndo(sessionId: string): Promise<RewindUndoResult>
  deleteTurns(sessionId: string, turns: number[]): DisplayMessage[] | null
  withdrawInserts(sessionId: string): TakenInserts
  compact(sessionId: string): Promise<{ turnId: string; status: CompactStatus; message?: string }>
  /** 停掉该会话的一个后台子智能体（#121 阶段 3 手机 `plus_chat_act` 的 `stop-subagent`，与 `chat:stop-subagent` 同一函数）。 */
  stopSubagent(sessionId: string, toolUseId: string): boolean
}
let chatRuntime: ChatRuntime | null = null
export function getChatRuntime(): ChatRuntime | null {
  return chatRuntime
}

/** 推送某会话待办清单的状态（按轮删除 / 回滚 / 用户手动取消之后；不属于任何回合步骤，turnId 为空串）。 */
function emitTodos(s: StoredSession): void {
  emit('', s.id, { type: 'todos', state: todoState(s.todos, s.todoCancelled) })
}

// 持久化角色名片的终态（接受/拒绝）。名片本体随 Message[] 存活，但终态无处落，
// 故用 StoredSession.proposals 边车按 toolUseId 记录——重开不再退回 pending、不会重复建角色。
// 桌面与手机端（remote/hub.ts）共用；决议后广播 card_resolved，另一端据此把名片收成终态。
function resolveProposal(sessionId: string, toolUseId: string, status: 'accepted' | 'rejected'): boolean {
  const s = getSession(sessionId)
  if (!s) return false
  s.proposals = { ...s.proposals, [toolUseId]: status }
  saveProject(sessionId)
  emit('', sessionId, { type: 'card_resolved', card: 'agent', toolUseId, status })
  return true
}

// 定时任务确认名片的决议——**唯一的授权时刻**（对标 chat:resolve-proposal，但兼建任务本体）。
// create：即在此刻用用户在名片里议定的完整信封调 createTask（创建=授权，此后触发零交互）；成功才落 autotasks
//         边车 {created, taskId} 并存会话；失败不落边车（名片留待用户修正后重试）。
// dismiss：记 {dismissed}，名片转紧凑「已忽略」态，不建任何任务。
// 幂等：同名片重复 create 直接回已建任务（防双提交造双任务）。任务本体持久化于主进程 tasks.json（渲染层写不进）。
function resolveAutotask(
  sessionId: string,
  toolUseId: string,
  action: 'create' | 'dismiss',
  taskInput?: TaskCreateInput
): ResolveAutotaskResult {
  const s = getSession(sessionId)
  if (!s) return { ok: false, error: 'no-session' }

  // 幂等：已创建过则回既有 taskId，绝不重复建任务。
  const prior = s.autotasks?.[toolUseId]
  if (prior?.status === 'created' && prior.taskId)
    return { ok: true, status: 'created', taskId: prior.taskId }

  if (action === 'dismiss') {
    s.autotasks = { ...s.autotasks, [toolUseId]: { status: 'dismissed' } }
    saveProject(sessionId)
    emit('', sessionId, { type: 'card_resolved', card: 'autotask', toolUseId, status: 'dismissed' })
    return { ok: true, status: 'dismissed' }
  }

  // action === 'create'
  if (!taskInput || typeof taskInput !== 'object') return { ok: false, error: 'no-input' }
  // 记下在哪个对话里创建；创建出来独立运行，不绑定这个对话。
  const res: CreateTaskResult = createTask({ ...taskInput, originSessionId: sessionId })
  if (!res.ok) return { ok: false, error: res.error }
  s.autotasks = { ...s.autotasks, [toolUseId]: { status: 'created', taskId: res.task.id } }
  saveProject(sessionId)
  emit('', sessionId, {
    type: 'card_resolved',
    card: 'autotask',
    toolUseId,
    status: 'created',
    taskId: res.task.id
  })
  return { ok: true, status: 'created', taskId: res.task.id }
}

// 以下改对话属性的操作电脑与手机共用；改完都发 publishSessionsChanged，另一端（渲染层 / 手机）据此刷新列表。

/** 切换对话的模型并落库；任务对话同步改任务的模型。对话还没建档返回 false。 */
function setSessionModel(sessionId: string, modelRef: string): boolean {
  const session = getSession(sessionId)
  if (!session) return false
  session.model = modelRef
  saveProject(sessionId)
  syncTaskModel(sessionId, modelRef)
  // 成员会话：用户亲自选了模型，此后派任务不再按主对话覆盖。
  markMemberSetting(session, 'modelSet')
  publishSessionsChanged()
  return true
}

/** 归档 / 取消归档。进行中的对话不能归档（界面上已灰显，这里兜住点下去时回合才开始的情形）。 */
function setArchived(sessionId: string, archived: boolean): boolean {
  const ok = !(archived && busySessions.has(sessionId)) && setSessionArchived(sessionId, archived)
  if (ok) publishSessionsChanged()
  return ok
}

/**
 * 删除对话：主对话连同成员会话一并删除；在它里面运行的定时任务改为独立运行（任务与任务对话保留）。
 *
 * **团队群例外（#154，用户 2026-12-27 拍板）**：删群**不连带删团队会话**——只把团队会话的
 * `parentId` 清掉（从群里摘掉），会话文件、它的历史与它绑的 worktree 都保留。
 * 理由：团队会话是「一个团队 + 一份独立工作副本」，删群只是不想要这个群了，不该顺手销毁
 * 还在分支上没合并走的工作。
 */
function deleteSessionAll(sessionId: string): void {
  const session = getSession(sessionId)
  const members = session?.members ?? []
  const isGroupSession = session?.group === true
  if (isGroupSession) {
    detachTeamSessions(session ?? { id: sessionId })
  }
  purgeSession(sessionId)
  if (!isGroupSession) for (const m of members) purgeSession(m.sessionId)
  releaseTasksOwnedBy(sessionId)
  publishSessionsChanged()
}

/** 删除一个会话的全部痕迹：中止进行中的回合、后台子智能体、网页，删对话文件、检查点与子智能体记录。 */
function purgeSession(sessionId: string): void {
  // 正在进行的回合先中止（本机发起 / 手机端 / 定时任务一视同仁）：不然它在后台照常调模型、执行工具，
  // 结果却写不回已删除的对话。渲染层不必先发 abort——没打开过的对话它根本不知道回合 id。
  const turnId = busySessions.get(sessionId)
  if (turnId) abortTurn(turnId, 'deleted')
  cancelBackground(sessionId)
  closeSessionPages(sessionId)
  deleteStoredSession(sessionId)
  pendingUndo.delete(sessionId)
  removeSessionCheckpoints(sessionId)
  removeSessionSubagents(sessionId)
  forgetRead(sessionId)
  memberDispatches.delete(sessionId)
  pendingHandoffs.delete(sessionId)
  for (const [g, rec] of memberGroupDone) if (rec.mainId === sessionId) memberGroupDone.delete(g)
}

// 用户对权限请求的答复
// 用户对 ask_user 询问的答复（每题的选中项标签或自由输入；null 视为取消）
// 三类答复：先到者生效（键随即删除，后到的一律 false），并广播 interaction_resolved 让其余端收卡。
function answerAsk(payload: AskResponse): boolean {
  const p = pendingAsk.get(payload.key)
  if (!p) return false
  pendingAsk.delete(payload.key)
  p.resolve(payload.answers)
  emit(p.turnId, p.sessionId, {
    type: 'interaction_resolved',
    key: payload.key,
    kind: 'ask',
    answers: payload.answers
  })
  return true
}

function decidePlan(payload: PlanResponse): boolean {
  const p = pendingPlan.get(payload.key)
  if (!p) return false
  pendingPlan.delete(payload.key)
  // 回复要回灌进模型上下文：只认「继续完善」附带的非空字符串。
  const feedback =
    payload.decision === 'keep' && typeof payload.feedback === 'string'
      ? payload.feedback.trim() || undefined
      : undefined
  p.resolve({ decision: payload.decision, ...(feedback ? { feedback } : {}) })
  emit(p.turnId, p.sessionId, {
    type: 'interaction_resolved',
    key: payload.key,
    kind: 'plan',
    decision: payload.decision,
    ...(feedback ? { feedback } : {})
  })
  return true
}

// 用户对「请求挂载工作区」的回应：path=已选目录 / null=暂不挂载。
// 只认真实存在的目录，并（幂等）登记受信根。渲染层传来的路径出自 fs.openFolder（系统目录对话框，
// 已 trustRoot），这里的 trustRoot 只是兜底。拿不到有效目录一律按「暂不挂载」处置。
// 远程通道只会传 null（目录只能在桌面的系统对话框里选，手机端无从提供可信路径）。
function answerMount(payload: MountResponse): boolean {
  const p = pendingMount.get(payload.key)
  if (!p) return false
  pendingMount.delete(payload.key)
  const raw = typeof payload.path === 'string' ? payload.path.trim() : ''
  let dir: string | null = null
  if (raw) {
    const abs = resolvePath(raw)
    try {
      if (statSync(abs).isDirectory()) {
        trustRoot(abs)
        dir = abs
      }
    } catch {
      dir = null
    }
  }
  p.resolve(dir)
  emit(p.turnId, p.sessionId, { type: 'interaction_resolved', key: payload.key, kind: 'mount', path: dir })
  return true
}

/**
 * 用户对「提议派发」的回应：newSessionId=已建好的新会话 / null=先不用。
 *
 * ## 为什么光核「会话存在」不够
 *
 * 审查报的 LOW：`getSession(raw)` 只要非空就放行，于是界面传一个「上次建的空会话」或
 * 任意已存在会话都能糊过去——模型以为派出去了、那边其实没有讨论结论（AC5 静默失效）。
 * 所以这里逐项核，任一项不过就回 `failed` 并说清原因（不静默）：
 *
 * 1. **存在**：会话在缓存/磁盘里（界面传错、或建完又被删）；
 * 2. **晚于提议**：`createdAt` 必须不早于这次提议的 `askedAt`。这一条把「拿旧会话顶替」挡掉；
 * 3. **带讨论结论**：首条消息是 `SEED_MARKER` 开头的 seed 消息（`isSeedMessage`）。
 *
 * 第 3 条有一个合法例外：用户在卡上把条目全取消了，`chat:create-session` 就不再写 seed
 * 消息（`picked.items.length === 0` → 不写）。那是用户自己的选择（界面显示「不带结论」），
 * 不是回执造假，所以此时只认第 1、2 条——判定为「带了空 seed」，仍算派发成功，
 * 但要在回给模型的话里说清「新对话是空白起点」。两者靠 `messages.length` 区分：
 * 空会话 = 用户全取消；有别的消息但没有 seed = 回执对不上。
 */
function answerDispatch(payload: DispatchResponse): boolean {
  const p = pendingDispatch.get(payload.key)
  if (!p) return false
  pendingDispatch.delete(payload.key)
  const raw = typeof payload.newSessionId === 'string' ? payload.newSessionId.trim() : ''
  const found = raw ? getSession(raw) : undefined
  const reason = typeof payload.reason === 'string' ? payload.reason : ''
  const outcome = verifyDispatchSession({ raw, reason, askedAt: p.askedAt, found })
  p.resolve(outcome)
  /*
   * 广播给各端（桌面 / 手机 / 飞书 / Telegram）。三态的呈现必须能分开，
   * 否则手机上「派发失败」会显示成「已跳过」——用户会以为是自己没点，而实际是环境出了问题。
   *   · 派成了   → newSessionId 有值
   *   · 失败     → newSessionId null + reason 有值
   *   · 用户拒绝 → newSessionId null + 无 reason
   */
  emit(p.turnId, p.sessionId, {
    type: 'interaction_resolved',
    key: payload.key,
    kind: 'dispatch',
    // 只有真派出去了才带 id：failed 与 declined 都对界面呈现「没新建」。
    newSessionId: outcome.ok === 'dispatched' ? outcome.newSessionId : null,
    // failed 才带原因；其它态缺省（缺省语义 = 用户拒绝，见 chat-protocol 的注释）。
    ...(outcome.ok === 'failed' ? { reason: outcome.reason } : {})
  })
  return true
}

/* ───────── 对话框服务层入口（#121）：桌面 IPC 与手机 `plus_chat_act` 共用这一组函数，逻辑只写一份 ───────── */

/** 回滚面板列表屏：每轮自身的改动量 + 能否撤销上次回滚。 */
function rewindListOf(sessionId: string): { turns: RewindTurnStat[]; canUndo: boolean } {
  const s = getSession(sessionId)
  if (!s) return { turns: [], canUndo: false }
  return { turns: summarizeTurns(s, turnToolIds(s.messages)), canUndo: pendingUndo.has(sessionId) }
}

/** 回滚面板详情屏：回到第 turn 轮之前要动哪些文件与哪些命令的影响撤不回。 */
async function rewindPreviewOf(
  sessionId: string,
  turn: number
): Promise<{ files: RewindFile[]; commands: string[] } | null> {
  const s = getSession(sessionId)
  if (!s) return null
  const turns = turnToolIds(s.messages)
  if (!Number.isInteger(turn) || turn < 0 || turn >= turns.length) return null
  return publicPreview(await planRewind(s, turns.slice(turn).flat(), s.focusRoot ?? null))
}

/** 执行回滚：回到第 turn 轮开始之前（代码类恢复文件，对话类删掉第 turn 轮起的全部轮）。 */
async function rewindApplyTo(req: ChatRewindApplyRequest): Promise<RewindApplyResult> {
  const s = getSession(req.sessionId)
  if (!s) return { ok: false, error: 'no-session' }
  if (historyLocked(s.id)) return { ok: false, error: 'busy' }
  const turns = turnToolIds(s.messages)
  const k = req.turn
  if (!Number.isInteger(k) || k < 0 || k >= turns.length) return { ok: false, error: 'bad-turn' }
  const withCode = req.mode === 'both' || req.mode === 'code'
  const withConversation = req.mode === 'both' || req.mode === 'conversation'

  rewinding.add(s.id)
  try {
    // 撤销快照：deleteTurns 对这些字段一律整体重新赋值（不原地改），故存引用即可；
    // lastKnown 会被 applyFiles 原地更新，须拷一份。
    const undo: RewindUndo = {
      files: [],
      state: {
        messages: s.messages,
        notices: s.notices,
        proposals: s.proposals,
        asks: s.asks,
        summaries: s.summaries,
        delivered: s.delivered,
        background: s.background,
        durations: s.durations,
        thinking: s.thinking,
        thinkingTail: s.thinkingTail,
        plans: s.plans,
        autotasks: s.autotasks,
        todos: s.todos,
        todoCancelled: s.todoCancelled,
        checkpoints: s.checkpoints,
        lastKnown: s.lastKnown ? { ...s.lastKnown } : undefined,
        restoreNote: s.restoreNote,
        lastInputTokens: s.lastInputTokens
      }
    }

    let restored: string[] = []
    let skipped: { rel: string; reason: RewindStatus | 'error' }[] = []
    if (withCode) {
      const plan = await planRewind(s, turns.slice(k).flat(), s.focusRoot ?? null)
      const force = new Set((req.force ?? []).filter((p): p is string => typeof p === 'string'))
      const r = await applyFiles(s, plan, force)
      restored = r.restored
      skipped = r.skipped
      undo.files = r.undo
    }

    if (withConversation) {
      deleteTurns(
        s,
        Array.from({ length: turns.length - k }, (_, i) => k + i)
      )
      // 实测输入量描述的是删轮前的长历史，留着会让下一轮误触发压缩；清掉即回落字符估算。
      s.lastInputTokens = undefined
    } else if (restored.length) {
      // 仅恢复代码：对话还记着被撤销的改动——下一条消息把回滚说明带给模型，并在对话流里留一条提示。
      const note = buildRestoreNote(restored)
      s.restoreNote = s.restoreNote ? `${s.restoreNote}\n\n${note}` : note
      s.notices = [
        ...(s.notices ?? []),
        { after: s.messages.length, kind: 'notice', code: 'restored' }
      ]
    }

    if (withConversation || restored.length) pendingUndo.set(s.id, undo)
    s.updatedAt = Date.now()
    saveProject(s.id)
    if (withConversation) emitTodos(s)
    return { ok: true, messages: displayOf(s), restored, skipped }
  } finally {
    rewinding.delete(s.id)
    // 回滚期间结束的后台子智能体：此刻再为它们起轮。推迟一拍，让回滚结果先于新一轮的事件到达渲染层
    //（渲染层拿到结果会整份替换气泡）。
    setTimeout(() => wakeForNotices(s.id), 0)
  }
}

/** 撤销上次回滚：文件写回回滚前的字节（只动回滚后未再被改过的），对话状态整体换回快照。 */
async function rewindUndoOf(sessionId: string): Promise<RewindUndoResult> {
  const s = getSession(sessionId)
  const undo = pendingUndo.get(sessionId)
  if (!s || !undo) return { ok: false, error: 'no-undo' }
  if (historyLocked(sessionId)) return { ok: false, error: 'busy' }
  rewinding.add(sessionId)
  try {
    pendingUndo.delete(sessionId)
    const r = await undoFiles(undo.files)
    Object.assign(s, undo.state)
    s.updatedAt = Date.now()
    saveProject(sessionId)
    collectBlobs(s)
    emitTodos(s)
    return { ok: true, messages: displayOf(s), restored: r.restored, skipped: r.skipped }
  } finally {
    rewinding.delete(sessionId)
    setTimeout(() => wakeForNotices(sessionId), 0)
  }
}

/** 按「轮」删除对话（同步删上下文）；历史被锁时返回 null。 */
function deleteTurnsOf(sessionId: string, turns: number[]): DisplayMessage[] | null {
  const s = getSession(sessionId)
  if (!s) return []
  if (historyLocked(sessionId)) return null
  deleteTurns(s, Array.isArray(turns) ? turns : [])
  // 撤销上次回滚会把刚删掉的轮复活，快照就此失效；被删轮的 blob 随之可回收。
  pendingUndo.delete(sessionId)
  saveProject(sessionId)
  collectBlobs(s)
  emitTodos(s)
  return displayOf(s)
}

/** 撤回本会话全部待送达的插入消息（合并后的原文 + 附件）。 */
function withdrawInsertsOf(sessionId: string): TakenInserts {
  return takeInserts(sessionId) ?? { text: '', attachments: [] }
}

/**
 * 手动压缩（桌面输入框 /compact 与手机 `plus_chat_act` 的 compact 共用）：立即压缩历史，只回发 compacted + done。
 * 返回压缩结果（status / message）与此次的 turnId。
 */
async function compactSessionOf(
  sessionId: string,
  model?: ChatModelConfig
): Promise<{ turnId: string; status: CompactStatus; message?: string }> {
  // 历史正被改写（见 historyLocked）：不压，请求直接失败，渲染层撤掉占位并提示原因。
  if (historyLocked(sessionId))
    throw new Error(
      isEn()
        ? 'This chat is busy right now. Try compacting again when it finishes.'
        : '这个对话正在进行中，请等它结束后再压缩。'
    )
  const turnId = genId('turn')
  const controller = new AbortController()
  activeTurns.set(turnId, controller)
  compacting.add(sessionId)
  let status: CompactStatus = 'none'
  let message: string | undefined
  try {
    const session = getSession(sessionId)
    if (session) {
      // 桌面端传渲染层的同名模型；手机端没有这一份，回落到当前默认模型（与 runTurn 的回落同源）。
      const fallback = model ?? resolveDefaultModel()
      if (!fallback)
        throw new Error(
          isEn()
            ? 'No model is available yet. Configure one in Settings → Models.'
            : '还没有可用的模型，请先在设置里配置并选定模型。'
        )
      // 与 runTurn 同源：按**本对话**模型（快照固定）压缩——窗口与摘要模型都用它，删除则回落 model。
      const r = await compactWithStatus(turnId, sessionId, {
        session,
        model: resolveModelRef(session.model, fallback),
        signal: controller.signal
      })
      status = r.status
      message = r.message
      if (status === 'failed') console.warn('[compaction] 手动压缩失败：', message)
      if (status === 'compacted') {
        // 压缩不删消息，被压的轮照样能回滚（检查点保留）；撤销快照是改写前的整份历史，随之作废。
        pendingUndo.delete(sessionId)
        saveProject(sessionId)
      }
    }
    emit(turnId, sessionId, { type: 'compacted', scope: 'manual', status, message })
  } catch (e) {
    status = 'failed'
    message = (e as Error)?.message ?? String(e)
    emit(turnId, sessionId, { type: 'compacted', scope: 'manual', status, message })
  } finally {
    activeTurns.delete(turnId)
    compacting.delete(sessionId)
    emit(turnId, sessionId, { type: 'done', stopReason: 'end_turn' })
    // 压缩期间结束的后台子智能体：此刻再为它们起轮。
    wakeForNotices(sessionId)
  }
  return { turnId, status, message }
}

export function registerChatIpc(getWin: () => BrowserWindow | null): void {
  setWindowGetter(getWin)
  // 渲染层只是总线的一个订阅者（远程通道是另一个，见 remote/hub.ts）。
  // 退出收尾期间窗口可能已销毁：此时回合仍在补结果 / 落盘，事件丢掉即可，绝不能因 send 抛错打断收尾。
  onChatEvent((p) => {
    const win = getWindow()
    if (!win || win.isDestroyed()) return
    win.webContents.send('chat:event', p)
  })
  onSessionsChanged(() => {
    const win = getWindow()
    if (!win || win.isDestroyed()) return
    win.webContents.send('chat:sessions-changed')
  })
  // 挂上模块级桥接，供 scheduler.ts 经 runScheduledTask 跨模块直调（registerChatIpc 运行即就绪）。
  scheduledRunner = runScheduledTurn

  /*
   * 首发前也挡一次占用（W2 / AC2）。
   *
   * 为什么需要这一处：`chat:send` 是「惰性会话第一次落盘」的入口 —— 渲染层新建对话时
   * 若没带 personaId，`startFresh` 不会调 `create-session`，而是把 focusRoot 放在覆盖层里随首发带过来。
   * 那条道不经过 `chat:set-focus`，`ensureSession` 又对**新建**会话跳过校验（成员建档要靠它跳过，
   * 见 chat-store 里 ensureSession 的注释），所以只能在这里挡。
   *
   * ## `sessionId` 必须先校验非空（否则「排除自己」失效 → 误判）
   *
   * 占用判定靠 `m.id === sessionId` 把自己从占用者里排掉。渲染层的 `sessionIdRef` 初值是 `''`，
   * `send` 没有空串守卫，所以理论上存在「带着空 id 首发」的窗口。此时排除自己失效：
   * 若该目录上已有会话，本会话会被判成被占用 → 明明是自己挂的目录却发不出去。
   * 实测确认过（`.loop/artifacts/W2/probe-send.cjs`：`checkWorkspaceFree(ROOT, '')` 返回 ok=false，
   * 占用者正是本会话自己）。
   *
   * 不只为了占用检查：空 id 本身是坏请求 —— `safeId('')` 得空串，`ensureSession('')` 会写出
   * `chats/.json` 这条垃圾会话文件。所以这里直接拒绝，而不是给占用检查开特例。
   *
   * 抛错而不是返回 `{ok:false}`：与 sendMessage 既有的失败方式一致
   * （`historyLocked` 那条也是抛错），渲染层已按异常显示。
   */
  ipcMain.handle('chat:send', (_e, payload: ChatSendRequest) => {
    if (!payload.sessionId) throw new Error('会话标识缺失，无法发送。请重新选择对话后再试。')
    const free = checkWorkspaceFree(payload.focusRoot ?? null, payload.sessionId)
    if (!free.ok) throw new Error(free.message)
    return sendMessage(payload)
  })

  // 回合进行中插入消息（见 insertMessage）；撤回全部待送达的，返回合并后的原文与附件供放回输入框。
  ipcMain.handle('chat:insert', (_e, payload: ChatInsertRequest): ChatInsertResult => insertMessage(payload))
  ipcMain.handle(
    'chat:withdraw-inserts',
    (_e, sessionId: string): TakenInserts => withdrawInsertsOf(sessionId)
  )

  /* 说明：persona 绑定与聚焦工作区都已由 ensureSession 落在 session 上，runTurn 内直接读取 —— 见其实现。 */

  // 手动压缩（输入框 /compact）：立即压缩历史，只回发 compacted + done，无后续模型轮。
  ipcMain.handle(
    'chat:compact',
    async (_e, payload: ChatCompactRequest): Promise<{ turnId: string }> => {
      const { turnId } = await compactSessionOf(payload.sessionId, payload.model)
      return { turnId }
    }
  )

  // 立即建档一条空对话（对话优先外壳：与角色开启新对话时即落盘，重启仍在）。
  // 与 chat:send 的惰性建档同源（ensureSession + saveProject），差别只在「首发前就落盘」——
  // 让空对话作为真实持久化会话进入左侧列表、跨重启存活。旧 AppShell 不调用此接口，仍走惰性路径。
  ipcMain.handle(
    'chat:create-session',
    (_e, payload: ChatCreateSessionRequest): { ok: true } | { ok: false; error: string } => {
      const { sessionId, personaId, focusRoot, modelRef, seed, revision } = payload
      /*
       * 空 id 是坏请求：`safeId('')` 得空串，落盘会写出 `chats/.json` 这条垃圾会话文件，
       * 而 `ensureSession('')` 也确实会造出一个 `id: ''` 的会话对象（实测过）。
       * 占用检查同样靠 id 排除自己，空 id 会让它失效。所以在这里一并拒掉。
       */
      if (!sessionId) return { ok: false, error: '会话标识缺失，无法新建对话。' }
      /*
       * 工作区三态（W3 / AC6）：
       *   undefined = 调用方没指定 → 可以回落角色默认工作区
       *   null      = **明确不挂** → 不能回落
       *   string    = 指定了这个目录
       *
       * ⚠️ 这里必须是显式判 `undefined`，不能写 `focusRoot ?? personaWorkspace(...)`。
       * `??` 把 null 当成「没指定」，于是「随时开」传 `focusRoot: null` 时，角色若配过默认
       * 工作区，新会话会**静默挂上那个目录**——用户看到的是空白开局，实际带着工作区。
       */
      const target =
        focusRoot === undefined
          ? personaWorkspace(personaId)
          : focusRoot
      /*
       * 团队群（#154）：新建时就能建群（界面「新建会话菜单 › 团队群」）。群**不绑工作目录**
       * （`focusRoot` 空），只引用 `baseRepo` 作团队分支的起点，所以：
       *  - 仓库校验（git 仓库 + 有 `dev` 分支）在建会话**之前**做完，不合格直接拒、不留半条会话（X4）；
       *  - 跳过下面那道路径占用检查（没有路径可占）。
       */
      const wantGroup = payload.group === true
      const groupRepo = (payload.baseRepo ?? '').trim()
      if (wantGroup) {
        if (!groupRepo)
          return {
            ok: false,
            error: isEn()
              ? 'Pick a project repository for the team group (team branches start from its `dev`).'
              : '请为团队群选一个项目仓库：团队分支从它的 dev 分支切出。'
          }
        const chk = checkBaseRepo(groupRepo)
        if (!chk.ok) return { ok: false, error: chk.message }
      }
      /*
       * 建会话时带的路径同样要过占用检查（W2 / AC2）：这是「界面新建对话并直接指定工作区」的入口，
       * 与 `chat:set-focus` 是两条独立通道，只堵后者会从这里漏过去。
       * 新建的会话自己还不存在，`sessionId` 传进去只用于「排除自己」，此时它本来也不在列表里。
       */
      if (!wantGroup) {
        const free = checkWorkspaceFree(target ?? null, sessionId)
        if (!free.ok) return { ok: false, error: free.message }
      }
      /*
       * 模型回退（真机 bug）：协议里 `modelRef` 是**可选**的，UI 路径必传所以界面不触发，但远程通道 / 脚本
       * 这类入口可能不带它。早先直接把 `model: modelRef` 塞进 ensureSession，空串落库 → 之后每轮
       * `resolveModelRef('', config)` 解析不出、`config` 又缺省时得 undefined → 读 `.providerId` 崩。
       * 这里保证**落库的 model 一定是可解析的引用**：
       *   - 有传 → 必须指向存在的模型，否则直接报错**不建档**（不建出一个注定跑不起来的会话）；
       *   - 没传 / 空 → 回退当前 `activeModelId`（唯一源；`resolveDefaultModel` 就是它的解析，别新造）；
       *   - 连默认模型都没有 → 报错**不建档**。
       */
      const requestedModelRef = typeof modelRef === 'string' ? modelRef.trim() : ''
      let effectiveModelRef: string
      if (requestedModelRef) {
        if (!resolveModelRefOrNull(requestedModelRef))
          return {
            ok: false,
            error: `指定的模型不可用（${requestedModelRef}）：可能已被删除或停用。请在「设置 › 模型」里换一个。`
          }
        effectiveModelRef = requestedModelRef
      } else {
        const def = resolveDefaultModel()
        if (!def)
          return {
            ok: false,
            error: '还没有可用的模型：请先在「设置 › 模型」里配置并选择一个模型，再新建对话。'
          }
        effectiveModelRef = `${def.providerId}:${def.model}`
      }
      /*
       * 带结论开局（W3 / AC4）：主进程**重新**从来源会话取条目、按 excludeIds 自行排除，
       * 再把结果拼成首条 user 消息写进新会话。
       *
       * 不用界面回传的条目文本：那是可以篡改/过期的；这里是新建会话的首条上下文，
       * 必须以主进程此刻看到的历史为准。
       */
      let seedMessages: Message[] = []
      if (seed.kind === 'dispatch') {
        const src = getSession(seed.sourceSessionId)
        if (!src) return { ok: false, error: '来源对话不存在，无法带结论新建。' }
        // 并发防护：勾选期间根会话又跑了一轮 → turnIndex 偏移，按旧 id 排除会静默删错条目
        const now = seedRevision(src.messages)
        if (now !== revision)
          return {
            ok: false,
            error: '原对话在这期间又有新进展，带过来的结论已经对不上了。请重新打开卡片再选一次。'
          }
        const picked = selectSeedItems(src.messages, seed.excludeIds)
        if (picked.items.length > 0) {
          seedMessages = [
            { role: 'user', content: buildSeedMessage(picked.items, isEn()) }
          ]
        }
      }
      // 上面已经挡过一次，这里仍挂 guard：ensureSession 之后还可能被别的路径（首发）改挂，
      // 而它是「建档 + 绑定工作区」的唯一收口，挡在收口上才不会漏。
      ensureSession(sessionId, {
        personaId,
        // 群会话不挂目录（群自己不干活，团队各有自己的 worktree）
        focusRoot: wantGroup ? null : target,
        model: effectiveModelRef,
        focusRootGuard: (root) => {
          const r = checkWorkspaceFree(root, sessionId)
          return r.ok ? null : r.message
        }
      })
      // 群标记与分支起点仓库：与「转为团队群」（chat:set-group）同一套字段落盘（M3）
      if (wantGroup) {
        const gs = getSession(sessionId)
        if (gs) {
          gs.group = true
          gs.baseRepo = groupRepo
          gs.focusRoot = null
        }
      }
      /*
       * 首条消息在 ensureSession 之后写入：ensureSession 会按需要建档/改名/绑工作区，
       * 提前写 messages 会被它对空会话的初始化覆盖掉。
       */
      if (seedMessages.length > 0) {
        const s = getSession(sessionId)
        if (s && s.messages.length === 0) {
          s.messages.push(...seedMessages)
          saveProject(sessionId)
        }
      }
      saveProject(sessionId)
      return { ok: true }
    }
  )

  /*
   * 带结论开新对话的预览（W3 / AC4）：只读，不写盘、不改会话。
   *
   * 之所以单独一条而不是让界面自己从消息里挑：条目口径（哪些算结论、上限、id 怎么生成）
   * 必须与 `chat:create-session` 落地时**完全一致**，两边各写一份迟早漂移，
   * 用户看到 10 条、实际写进去 8 条这种问题查起来极难。
   */
  ipcMain.handle(
    'chat:seed-preview',
    (_e, payload: ChatSeedPreviewRequest): ChatSeedPreviewResult => {
      const src = getSession(payload?.sourceSessionId)
      if (!src) return { items: [], droppedCount: 0, revision: 0 }
      const { items, droppedCount } = extractSeedItems(src.messages)
      return { items, droppedCount, revision: seedRevision(src.messages) }
    }
  )

  // 对话输入框切换模型：立即落库到本对话（此前只写渲染层覆盖层、随下一次发送才落库，切了没发重启即丢）。
  // 尚未建档的惰性会话查不到 → 不建档，模型仍由覆盖层随首发落库。不改 updatedAt（换模型不算新活动）。
  // ok = 对话已建档、已落库（渲染层据此撤掉本地覆盖层，此后以主进程为准）；惰性未建档的返回 false。
  // 任务对话里切换模型 = 改任务的模型（两边同步，见 tasks.ts syncTaskModel）。
  ipcMain.handle('chat:set-model', (_e, payload: ChatSetModelRequest): { ok: boolean } => ({
    ok: setSessionModel(payload.sessionId, payload.modelRef)
  }))

  // 模型引用体检：本对话（主对话 + 未移除成员）里引用已失效的会话清单。只读，界面挂载 / 切对话时调。
  // 判定只在主进程做（model-availability.ts），渲染层不复算——两套规则迟早漂移。会话不存在回空数组，不抛。
  ipcMain.handle(
    'chat:model-swap-scan',
    (_e, payload: ChatModelSwapScanRequest): Promise<BrokenRef[]> => scanSessionsByModel(payload?.mainId)
  )
  /*
   * **全量**服务商里密钥用不了的那些（不论有没有会话引用它）。
   *
   * 为什么不塞进上面 scan 的返回：scan 的语义是「本对话里哪些会话的引用坏了」，加一坨没有会话的服务商
   * 会让那个形状说不清自己的意思；这里单独一条，调用方按需取。候选集要的是「所有可用模型」，
   * 排除依据也就该来自「所有服务商的密钥状态」而不是「恰好有会话引用的那些」（B4）。
   */
  ipcMain.handle(
    'chat:model-swap-blocked-providers',
    (): Promise<BlockedProviderRef[]> => listProvidersWithUnusableKey()
  )

  // 批量替换：把本对话里所有引用 fromRef 的会话改成 toRef（引用不同的原样跳过）。目标不可用则整批拒绝，
  // 回 { error }（错误文案在主进程按界面语言出，渲染层直接显示）。改完发会话变更，列表与其它窗口随之刷新。
  ipcMain.handle(
    'chat:model-swap-apply',
    async (
      _e,
      payload: ChatModelSwapApplyRequest
    ): Promise<ModelSwapResult | { error: string }> => {
      const r = await applyModelSwap({
        mainId: payload?.mainId,
        fromRef: payload?.fromRef,
        toRef: payload?.toRef
      })
      if (!('error' in r) && r.changed.length) publishSessionsChanged()
      return r
    }
  )

  /*
   * #44「允许 AI 自主切换成员模型」的会话级授权开关（界面读写这一格布尔）。
   *
   * 这是**授权**，不是动作：set 只改布尔并落盘，不触发任何换模（开启不代表立刻批量改）。
   * 真正的切换由主智能体调 set_member_model 工具，服务层在这里读同一个布尔做守卫（见 member-model-autonomy.ts）。
   * 判定不放渲染层：界面态可被伪造，必须是主进程这一格。
   */
  ipcMain.handle('chat:member-model-autonomy-get', (_e, payload: { mainId?: string }): boolean =>
    getMemberModelAutonomy(payload?.mainId ?? '')
  )
  ipcMain.handle(
    'chat:member-model-autonomy-set',
    (_e, payload: ChatMemberModelAutonomySetRequest): { ok: boolean } => ({
      ok: setMemberModelAutonomy(payload?.mainId ?? '', payload?.enabled === true)
    })
  )

  /*
   * #201「成员交差回流主智能体」开关：会话级那一个是真正生效的一层，全局那一个是「新建会话默认」。
   *
   * 判定只在主进程（`member-wake-report.ts` / `chat-members.ts` 的 `effectiveWake`）——界面只读写这一格。
   * get 回的是**会话层显式设置的三态**（`null` = 没设过、跟随全局默认），界面据此显示「跟随全局 / 开 / 关」；
   * 有效值（会话值 ?? 全局默认）由主进程在交付时算，界面不复算。
   */
  ipcMain.handle(
    'chat:member-wake-report-get',
    (_e, payload: { mainId?: string }): boolean | null => getMemberWakeReportSetting(payload?.mainId ?? '')
  )
  ipcMain.handle(
    'chat:member-wake-report-set',
    (_e, payload: ChatMemberWakeReportSetRequest): { ok: boolean } => ({
      // enabled 传 null（或没传）= 恢复跟随全局默认（删掉会话属性）。
      ok: setMemberWakeReport(payload?.mainId ?? '', payload?.enabled ?? null)
    })
  )
  ipcMain.handle('chat:member-wake-report-default-get', (): boolean => readMemberWakeReportDefault())
  ipcMain.handle(
    'chat:member-wake-report-default-set',
    (_e, payload: ChatMemberWakeReportDefaultSetRequest): { ok: boolean } => ({
      ok: setMemberWakeReportDefault(payload?.enabled === true)
    })
  )

  // 对话输入框切换思考等级：同 set-model——立即落库到本对话，惰性未建档的会话跳过（随首发落库），不改 updatedAt。
  ipcMain.handle('chat:set-effort', (_e, payload: ChatSetEffortRequest): { ok: true } => {
    const session = getSession(payload.sessionId)
    if (session && isEffortLevel(payload.effort)) {
      session.effort = payload.effort
      saveProject(payload.sessionId)
      markMemberSetting(session, 'effortSet')
    }
    return { ok: true }
  })

  // 挂载 / 卸载聚焦工作区：立即落库到本对话。此前只写渲染层覆盖层、随下一次桌面发送才落库——
  // 挂载后首条消息若来自远程通道（飞书等，不带 focusRoot），这一轮就读不到工作区；切了没发重启也会丢。
  // 惰性会话同 set-model：查不到则不建档，仍由覆盖层随首发落库。不改 updatedAt。
  //
  // **一个工作区只归一个会话**（W2 / AC2 / AC3）：挂到已被别的会话占用的目录时挡下，并点名是谁在占。
  // 挡在这里而不是界面层：这是唯一的手动改挂通道，界面层拦不住远程通道与直接调 IPC 的路径。
  // 卸载（focusRoot 为 null）永远放行——否则用户被占住时连自己卸下来都做不到。
  ipcMain.handle(
    'chat:set-focus',
    (_e, payload: ChatSetFocusRequest): { ok: true } | { ok: false; error: string } => {
      const session = getSession(payload.sessionId)
      const free = checkWorkspaceFree(payload.focusRoot, payload.sessionId)
      if (!free.ok) return { ok: false, error: free.message }
      if (session?.parentId) {
        setMemberFolder(session, payload.focusRoot)
        return { ok: true }
      }
      if (session) {
        session.focusRoot = payload.focusRoot
        saveProject(payload.sessionId)
      }
      return { ok: true }
    }
  )

  // 重命名对话：写入标题并落盘（索引随之刷新），回传最终标题。清空即恢复自动标题——同首发时的派生规则，
  // 取首条用户消息（展示用原文，不含随消息附带的提醒）。会话对象全局缓存为同一份，回合进行中改名也不会被
  // 这一轮后续落盘冲掉；自动派生只在标题为空时写，不会覆盖用户起的名字。不改 updatedAt（改名不算新活动，
  // 列表顺序不变）。尚未建档的惰性会话查不到 → null。
  ipcMain.handle(
    'chat:rename-session',
    (_e, payload: ChatRenameSessionRequest): { title: string } | null => {
      const session = getSession(payload.sessionId)
      if (!session) return null
      let title = String(payload.title ?? '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX)
      if (!title) {
        const first = displayOf(session).find((m) => m.role === 'user' && !m.notify)
        if (first?.role === 'user')
          title = deriveTitle(first.text) || deriveTitle(first.attachments.map((a) => a.name).join(' '))
      }
      session.title = title
      saveProject(payload.sessionId)
      publishSessionsChanged()
      return { title }
    }
  )

  // 归档 / 取消归档：只改这一个标记并落盘，不动 updatedAt（列表顺序不变）。尚未建档的惰性会话回 ok:false。
  // 进行中的对话不能归档（界面上菜单已灰显；这里兜住菜单打开后回合才开始的情形，返回 false 渲染层即按清单复原）。
  ipcMain.handle('chat:set-archived', (_e, payload: ChatSetArchivedRequest): { ok: boolean } => ({
    ok: setArchived(payload.sessionId, payload.archived === true)
  }))

  // 左侧会话列表：一次列全部（对话无项目/分桶概念）。IPC 仍收 workspaceRoot 以兼容渲染层调用签名，忽略即可。
  ipcMain.handle(
    'chat:list-sessions',
    (_e, _workspaceRoot: string | null): ChatSessionMeta[] => {
      // 成员会话（见 members.ts，带 parentId）也一并交出：渲染层不列进左侧列表，但打开成员对话时要读它的模型、
      // 思考等级与文件夹；它的文件夹同样要在下面登记受信根（输入框的 git 小部件要用）。
      const list = listSessions()
      // 重开后恢复「已挂载项目」的受信根：trustRoot 是内存态、随重启清空（见 fs-guard），而 focusRoot 是
      // 持久化的对话属性——若不在此重新登记，重启后带挂载目录的会话一渲染就调 git:status / fs:*，其首行
      // assertInside 因根未受信而抛「拒绝访问」，表现为「git 丢失 + Error occurred in handler for 'git:status'」。
      // 这是渲染层能拿到 focusRoot 的最早时刻（渲染任何对话 / GitWidget 前必先经此列表），在此登记即无竞态。
      // 语义等同 IDE 重开时恢复已打开的项目文件夹（受信根只约束渲染层 IPC，与 Agent 文件工具无关）。
      for (const m of list) {
        if (typeof m.focusRoot === 'string' && m.focusRoot.trim()) trustRoot(m.focusRoot)
      }
      return list
    }
  )

  ipcMain.handle(
    'chat:load-session',
    (_e, sessionId: string, _workspaceRoot: string | null): DisplayMessage[] => loadDisplay(sessionId)
  )

  /*
   * 主会话可见的成员会话待决需求卡（#144）：传**主会话 id**，按成员会话 `parentId` 归属匹配。
   * 返回项的 `sid` 是成员会话 id，处置（`chat:resolve-req`）与回执都落回该成员会话。
   */
  ipcMain.handle(
    'chat:pending-member-reqs',
    (_e, sessionId: string): PendingMemberReq[] => pendingMemberReqBlocks(sessionId)
  )

  // 对话记录里的图片附件：缩略图或原图（见 attachment-image.ts）。
  ipcMain.handle('chat:attachment-image', (_e, sessionId: unknown, ref: unknown, full: unknown): string | null =>
    attachmentImage(sessionId, ref, full)
  )

  // 载入历史 + 进行中回合的 turnId（无则 null），同一时刻取出：渲染层据此接上别处发起、仍在跑的一轮——
  // 此后到达的流事件都晚于这份快照，不会漏掉 done 而永远停在「进行中」。
  ipcMain.handle(
    'chat:attach-session',
    (
      _e,
      sessionId: string
    ): { messages: DisplayMessage[]; turnId: string | null; startedAt: number | null } => ({
      messages: loadDisplay(sessionId),
      turnId: busySessions.get(sessionId) ?? null,
      // 进行中这一轮的开始时刻：渲染层中途接上时据此续上计时，而不是从接上那一刻重新算。
      startedAt: busySince.get(sessionId) ?? null
    })
  )

  ipcMain.handle(
    'chat:resolve-proposal',
    (_e, sessionId: string, toolUseId: string, status: 'accepted' | 'rejected'): { ok: boolean } => ({
      ok: resolveProposal(sessionId, toolUseId, status)
    })
  )

  /*
   * 成员回传卡的拍板（W4）：用户在卡上点「合并 / 先不合」。逻辑在 chat-members.ts 的 resolveReport
   * ——回传那一整套跟着它走。点「合并」在本进程只**记决定 + 唤醒主会话**（enqueueNotice），
   * 由主智能体在回合内用 git 工具执行合并；主进程不直接跑 git merge。
   */
  ipcMain.handle(
    'chat:resolve-report',
    (_e, sessionId: string, reportId: string, kind: 'merge' | 'hold'): { ok: boolean; error?: string } =>
      resolveReport(sessionId, reportId, kind)
  )

  ipcMain.handle(
    'chat:resolve-autotask',
    (
      _e,
      sessionId: string,
      toolUseId: string,
      action: 'create' | 'dismiss',
      taskInput?: TaskCreateInput
    ): ResolveAutotaskResult => resolveAutotask(sessionId, toolUseId, action, taskInput)
  )

  /*
   * 会话需求卡（B/C/D/F）的确认写入（M2）：用户在卡上点按钮 → 以 `confirmed` 身份真实落板。
   *
   * ## 为什么是**一条**通道而不是四条
   *
   * 四张卡的处置动作形状完全一致（`sessionId + toolUseId + decision`），差别只在
   * 「哪个工具提的、算不算确认」。四条的后果是同一段「查边车 / 查锁 / 分派」写四遍，
   * 而四份分派迟早会漂成「D 卡查锁了、F 卡忘了」。
   *
   * ## `decision` 取值按卡固定（界面按钮与这里的字符串一一对应）
   *
   * | 卡 | 确认 | 不确认 |
   * | --- | --- | --- |
   * | B `reqcard` | `create` | `dismiss` |
   * | C `reqdraft` | `confirm` | `cancel` |
   * | D `reqdecision` | `accept` | `reject` |
   * | F `reqadvance` | `advance` | `hold` |
   *
   * 这里**刻意不把四种动作统一成 accept/reject**：`create` / `confirm` / `advance` 三者
   * 在回执、幂等、终态名上各不相同，统一命名会让 `resolveReq` 里到处是「这是哪种卡」的判断。
   *
   * 逻辑全在 `req-resolve.ts`（`chat.ts` 已 1200+ 行，新功能放新模块）；本处只做参数转交。
   * 那条链上真正的看板写入是**两个组合入口**（都在 `board-claim.ts`，各自一次落盘 + 失败整体回滚）：
   *
   *  - `confirmCreateAndClaim`：B 卡「创建并认领」= 建正式卡 + 认领，取代「调用方连调两步」；
   *  - `confirmDraftAndClaim`：C 卡「确认成立」= 草稿转正 + 认领，同上。
   *
   * 为什么它们**不是** `taskboard:*` 通道：`taskboard:*` 是「人在看板界面上直接操作」，而这两个
   * 入口的前提是「会话里出过一张确认卡、用户点了它」。做成 `taskboard:*` 会多出一条
   * 「不经会话确认就能建正式卡」的路，正好绕过「正式卡只能由人确认产生」这条设计。
   *
   * 锁检查在 `resolveReq` 内——**入口那一层的检查在它里面**，不在这个 `ipcMain.handle` 回调里，
   * 因为真正的「改写会话数据」发生在它内部。它只拦**压缩 / 回滚**（`compacting` / `rewinding`），
   * 不拦回合进行中：这几张卡就是在那一轮里弹出来的，用 `historyLocked()` 会让「确认入库」在整轮跑完前
   * 一律被拒、还谎报「正在压缩或回滚」（判据见 `.deva/qa/check-req-lock-scope.cjs`）。
   */
  ipcMain.handle(
    'chat:resolve-req',
    async (
      _e,
      sessionId: string,
      toolUseId: string,
      decision: ReqDecision,
      payload?: ChatResolveReqPayload
    ): Promise<ResolveReqResult> =>
      /* 结项测试门预跑与处置本体都在 `resolveReqWithTestGate`（手机端 `plus_resolve_req` 走同一个入口）。 */
      resolveReqWithTestGate(sessionId, toolUseId, decision, payload)
  )
  // 删绑定任务时连任务对话一起删（tasks.ts deleteTask）：正在跑的一轮由 purgeSession 中止。
  setTaskSessionPurger(purgeSession)

  // 删除某会话（含会话级授权）。id 全局唯一 → 按 id 删。主对话连同它的成员会话一并删除；在它里面运行的定时任务
  // 改为独立运行（任务与任务对话保留，任务对话回到左侧列表）。
  ipcMain.handle(
    'chat:delete-session',
    (_e, sessionId: string, _workspaceRoot: string | null): { ok: true } => {
      deleteSessionAll(sessionId)
      return { ok: true }
    }
  )

  // 移除成员（成员卡片的「移除成员」）：不再派任务给它，正在进行的任务中止；成员会话保留（可从名单里恢复）。
  // 主智能体经下一次随消息下发的名单更新得知。
  // 被移除的会话**回到顶层列表**：清掉 `parentId`（它不再是这条主对话名下的成员 / 团队）。
  ipcMain.handle(
    'chat:remove-member',
    (_e, sessionId: string, memberSessionId: string): { ok: boolean } => {
      const main = getSession(sessionId)
      const ref = main?.members?.find((m) => m.sessionId === memberSessionId && !m.removed)
      if (!main || !ref) return { ok: false }
      ref.removed = true
      setOpenTasks(ref, [])
      saveProject(sessionId)
      const sub = getSession(memberSessionId)
      if (sub && sub.parentId === sessionId) {
        sub.parentId = undefined
        saveProject(sub.id)
      }
      const turnId = busySessions.get(memberSessionId)
      if (turnId) abortTurn(turnId)
      publishSessionsChanged()
      return { ok: true }
    }
  )

  // 停掉某个成员 / 团队（#154 群聊 P0-5：群里直接停掉某个团队）：中止该成员会话在跑的这一轮，
  // 并把它的后台子任务一并停掉（走 background-tasks 的 stopBackgroundSubagent 同一条，不另写一套）。
  // 停止 ≠ 移除：不动 `removed`，团队还在群里；手上的任务照 member_stop 的语义作废。
  // 返回的是**回读**的实际状态（不是假设值）：回合是否被中止、后台任务停掉几个、停完后还有几个没叫停。
  ipcMain.handle(
    'chat:stop-member',
    (_e, sessionId: string, memberSessionId: string): ChatStopMemberResult => {
      const main = getSession(sessionId)
      const ref = main?.members?.find((m) => m.sessionId === memberSessionId && !m.removed)
      if (!main || !ref) return { ok: false, turnAborted: false, tasks: { total: 0, stopped: 0, remaining: 0 } }
      const turnId = busySessions.get(memberSessionId)
      if (turnId) abortTurn(turnId)
      if (ref.openTasks?.length || ref.openTask) {
        setOpenTasks(ref, [])
        saveProject(sessionId)
      }
      const mine = [...backgroundSubagents.entries()].filter(([, b]) => b.sessionId === memberSessionId)
      let stopped = 0
      for (const [toolUseId] of mine) if (stopBackgroundSubagent(memberSessionId, toolUseId)) stopped++
      // 回读：停在停完之后，数 backgroundSubagents 里该会话还没被叫停（仍在跑）的条数，不拿 total - stopped 顶替。
      const remaining = [...backgroundSubagents.values()].filter(
        (b) => b.sessionId === memberSessionId && !b.stoppedByUser
      ).length
      publishSessionsChanged()
      return { ok: true, turnAborted: !!turnId, tasks: { total: mine.length, stopped, remaining } }
    }
  )

  // 内置浏览器：对话有进行中的回合或后台子智能体时，后台网页不按短时限回收（见 browser/pages.ts BACKGROUND_CLOSE_MS）
  setBrowserSessionBusyCheck(
    (sessionId) => busySessions.has(sessionId) || [...backgroundSubagents.values()].some((b) => b.sessionId === sessionId)
  )

  // 内置浏览器窗口里的「停止」：按对话停止它正在进行的回合
  setSessionAborter((sessionId) => {
    const turnId = busySessions.get(sessionId)
    if (!turnId) return false
    abortTurn(turnId)
    return true
  })

  ipcMain.handle('chat:abort', (_e, turnId: string): { ok: true } => {
    abortTurn(turnId)
    return { ok: true }
  })

  // 停止一个后台运行的子智能体（Task 卡上的停止键）。toolUseId = 开出它的那次调用 id（即卡片 id）。
  // 它照常收尾：Task 卡定格「已停止」，结论（含停止前的输出）随下一轮交给模型，但不为此自动起一轮。
  // 逻辑在 background-tasks.ts 的 stopBackgroundSubagent（手机 plus_chat_act 的 stop-subagent 走同一处）。
  ipcMain.handle(
    'chat:stop-subagent',
    (_e, sessionId: string, toolUseId: string): { ok: boolean } => ({
      ok: stopBackgroundSubagent(sessionId, toolUseId)
    })
  )

  // 按「轮」删除对话（同步删上下文）。id 全局唯一 → 按 id。turnIndices 为 0 基轮下标集合。
  // 返回删除后重建的展示气泡，供渲染层就地替换——保证展示与落盘一致、重启不变。
  // 历史正被改写（见 historyLocked）时不删，回 null，渲染层提示稍后再删。
  ipcMain.handle(
    'chat:delete-turns',
    (
      _e,
      sessionId: string,
      _workspaceRoot: string | null,
      turnIndices: number[]
    ): DisplayMessage[] | null => deleteTurnsOf(sessionId, turnIndices)
  )

  // 全部清除：清空这一段对话的全部上下文，对话本身留着（相当于把这段对话倒空继续用，替代为每件事新建
  // 一个临时对话）。模型上下文、待办、边车、检查点一并清空；标题回到自动标题（由下一条用户消息重新派生）。
  // 历史正被改写（进行中 / 压缩 / 回滚）时不清，回 null，渲染层提示稍后再说——与按轮删除同一道闸。
  ipcMain.handle(
    'chat:clear-all-context',
    (_e, sessionId: string, _workspaceRoot: string | null): DisplayMessage[] | null => {
      const s = getSession(sessionId)
      if (!s) return []
      if (historyLocked(sessionId)) return null
      clearAllTurns(s)
      // 标题随之清空：它是由首条消息派生的，消息没了标题留着就成了空对话顶着旧名。
      s.title = ''
      // 撤销上次回滚会把刚清掉的轮复活，快照就此失效；被清轮的 blob 随之可回收。
      pendingUndo.delete(sessionId)
      saveProject(sessionId)
      collectBlobs(s)
      emitTodos(s)
      publishSessionsChanged()
      return displayOf(s)
    }
  )

  // 待办清单：渲染层切到某会话时拉取当前状态（此后的变化都走 todos 事件推送）。
  ipcMain.handle('chat:todos', (_e, sessionId: string): TodoState => {
    const s = getSession(sessionId)
    return todoState(s?.todos, s?.todoCancelled)
  })

  // ───────────── 清空上下文（不删消息，只插一条边界标记；模型从标记之后开始看）─────────────
  // 三个 IPC 都返回重建后的展示气泡（渲染层就地替换），与 delete-turns 同一套约定。
  // 历史正被改写（historyLocked 在跑）时不改，回 null，渲染层提示稍后再来。

  /** 在末尾插一条清空标记：模型之后的请求只看到这之后的全部内容。 */
  ipcMain.handle('chat:clear-context', (_e, sessionId: string): DisplayMessage[] | null => {
    const s = getSession(sessionId)
    if (!s) return null
    if (historyLocked(sessionId)) return null
    // 空对话或上次清空后还没产生新消息：不再插一条空边界（连续两条标记之间没有任何内容）。
    if (s.messages.length === 0 || isClearedMarker(s.messages[s.messages.length - 1])) return displayOf(s)
    s.messages.push({ role: 'user', content: CLEAR_MARKER })
    // 上一轮的真实输入量描述的是「清空前」的长历史，留着会让下一轮误触发压缩、上下文占用也显示旧值。
    s.lastInputTokens = undefined
    // 撤销回滚的快照描述的是旧的模型视图，清空后失效。
    pendingUndo.delete(sessionId)
    saveProject(sessionId)
    return displayOf(s)
  })

  /** 撤销最后一次清空：把那条标记从记录里摘掉，模型视图随之退回清理前。 */
  ipcMain.handle('chat:undo-clear', (_e, sessionId: string): DisplayMessage[] | null => {
    const s = getSession(sessionId)
    if (!s) return null
    if (historyLocked(sessionId)) return null
    const idx = lastClearedIndex(s.messages)
    if (idx < 0) return null
    s.messages.splice(idx, 1)
    s.lastInputTokens = undefined
    saveProject(sessionId)
    return displayOf(s)
  })

  /**
   * 从某一条清空处分出一条新会话：新会话继承「那次清空之前」的全部历史（不含该标记本身），
   * 于是用户能回到那条时间线上继续原先的对话；当前会话保持已清空的状态不变。
   *
   * `at` = 清空标记在记录里的绝对下标（界面的 cleared 块的 `count`）；不传 / 无效 → 最后一条清空。
   * 切片里更早的清空标记仍在 → 新会话的模型视图从那条更早的标记之后开始，即「第 k 次清空之前」的状态。
   *
   * 边车（asks/plans/…）跟着一起深拷贝：`slice(0, idx)` 是清空前的完整历史，其中所有 toolUseId 都在，
   * 所以这些按 toolUseId 归属的记录可以直接带过去。**不带**的几项（requestLog / compactLog / compacted /
   * checkpoints 等）要么描述当前会话的度量，要么指向旧会话的磁盘文件，带过去只会显示别人的数字或找不到文件。
   * notices 按锚点过滤：`after` 落在切片之外的丢掉（否则分支会话里带着指向不存在位置的提示）。
   */
  ipcMain.handle('chat:branch-from-clear', (_e, sessionId: string, at?: number): { id: string } | null => {
    const s = getSession(sessionId)
    if (!s) return null
    const idx = clearMarkerIndexAt(s.messages, at)
    if (idx < 0) return null
    const ns = createSessionFromClearPrefix(s, idx, branchTitle(s.title))
    saveProject(ns.id)
    return { id: ns.id }
  })

  /**
   * 归档清空前的记录：把最后一次清空之前的全部历史另存为一条「已归档」的新对话，
   * 同时把这段历史从当前对话移除（当前对话只保留清空之后的内容）。
   * 不切换当前对话；新对话出现在「已归档对话」里。返回新对话 id 与当前会话重建后的展示气泡。
   */
  ipcMain.handle(
    'chat:archive-before-clear',
    (_e, sessionId: string): { id: string; messages: DisplayMessage[] } | null => {
      const s = getSession(sessionId)
      if (!s) return null
      if (historyLocked(sessionId)) return null
      const idx = lastClearedIndex(s.messages)
      if (idx < 0) return null
      const ns = createSessionFromClearPrefix(s, idx, archivedTitle(s.title))
      ns.archived = true
      saveProject(ns.id)
      dropHistoryThroughClear(s, idx)
      pendingUndo.delete(sessionId)
      saveProject(sessionId)
      collectBlobs(s)
      emitTodos(s)
      publishSessionsChanged()
      return { id: ns.id, messages: displayOf(s) }
    }
  )

  /**
   * 删除清空前的记录：永久移除最后一次清空之前的全部消息与该清空标记，当前对话只保留清空之后的内容。
   * 这是破坏性操作（渲染层另有二次确认）；返回重建后的展示气泡；历史正被改写时不删，回 null。
   */
  ipcMain.handle('chat:delete-before-clear', (_e, sessionId: string): DisplayMessage[] | null => {
    const s = getSession(sessionId)
    if (!s) return null
    if (historyLocked(sessionId)) return null
    const idx = lastClearedIndex(s.messages)
    if (idx < 0) return null
    dropHistoryThroughClear(s, idx)
    pendingUndo.delete(sessionId)
    saveProject(sessionId)
    collectBlobs(s)
    emitTodos(s)
    publishSessionsChanged()
    return displayOf(s)
  })

  // 用户在面板里手动取消当前清单（不再进行）：胶囊收起，并在下一条消息里告知模型（todoCancelNote）。
  // 回合进行中不受理——模型正在推进它，取消了也会被立刻写回；界面上此时按钮不可点，先停止任务再取消。
  ipcMain.handle('chat:todo-cancel', (_e, sessionId: string): TodoState => {
    const s = getSession(sessionId)
    if (!s) return { active: null }
    const cur = activeTodoList(s.todos, s.todoCancelled)
    if (cur && !busySessions.has(sessionId)) {
      s.todoCancelled = [...(s.todoCancelled ?? []), cur.id]
      s.todoCancelNote = todoUserCancelNote(cur)
      saveProject(sessionId)
      emitTodos(s)
    }
    return todoState(s.todos, s.todoCancelled)
  })

  // ───────── 检查点回滚（对标 Claude Code /rewind）─────────
  // 只由用户在回滚面板里触发、不经工具闸门，故自守两条：路径只来自记录、链接跳过
  // （见 checkpoints.planRewind）。每次执行都在主进程重算计划，不信任渲染层回传的预览。

  // 回滚面板列表屏：每轮自身的改动量（文件数 / +N −M / 是否跑过命令）+ 能否撤销上次回滚。
  ipcMain.handle(
    'chat:rewind-list',
    (_e, sessionId: string): { turns: RewindTurnStat[]; canUndo: boolean } => rewindListOf(sessionId)
  )

  // 回滚面板详情屏：回到第 turn 轮之前要动哪些文件（动作 / 状态 / +N −M）与哪些命令的影响撤不回。
  ipcMain.handle(
    'chat:rewind-preview',
    async (_e, sessionId: string, turn: number): Promise<{ files: RewindFile[]; commands: string[] } | null> =>
      rewindPreviewOf(sessionId, turn)
  )

  // 执行回滚：回到第 turn 轮开始之前。代码类模式恢复文件，对话类模式删掉第 turn 轮起的全部轮。
  ipcMain.handle('chat:rewind-apply', async (_e, req: ChatRewindApplyRequest): Promise<RewindApplyResult> => rewindApplyTo(req))

  // 撤销上次回滚：文件写回回滚前的字节（只动回滚后未再被改过的），对话状态整体换回快照。
  ipcMain.handle('chat:rewind-undo', async (_e, sessionId: string): Promise<RewindUndoResult> => rewindUndoOf(sessionId))

  ipcMain.handle('chat:ask-response', (_e, payload: AskResponse): { ok: boolean } => ({
    ok: answerAsk(payload)
  }))

  ipcMain.handle('chat:plan-response', (_e, payload: PlanResponse): { ok: boolean } => ({
    ok: decidePlan(payload)
  }))

  ipcMain.handle('chat:mount-response', (_e, payload: MountResponse): { ok: boolean } => ({
    ok: answerMount(payload)
  }))

  ipcMain.handle('chat:dispatch-response', (_e, payload: DispatchResponse): { ok: boolean } => ({
    ok: answerDispatch(payload)
  }))

  // ── 团队群（#154）──
  // 转为团队群（新模型）：新建一条群会话、原会话整体成为它的第一个团队（入群即开工作副本）。
  // 返回新群会话的 id（渲染层据此切过去）；非 git 项目 / 没有 dev 分支在改字段之前就拒（不留半成品）。
  ipcMain.handle(
    'chat:set-group',
    async (_e, payload: ChatSetGroupRequest): Promise<ChatSetGroupResult> =>
      setSessionGroup(payload.sessionId, payload.group === true, payload.baseRepo)
  )
  // 加入团队（入群即开工作副本）：建 worktree + 绑定目录；失败已回滚、可重试；重复点幂等（回 already）。
  // 结果要**过一遍协议形状**（MemberRef 是主进程内部类型，不进 shared），别把内部对象整份扔给渲染层。
  ipcMain.handle('chat:add-team', async (_e, payload: ChatAddTeamRequest): Promise<ChatAddTeamResult> => {
    const r = await joinTeam(payload.sessionId, payload)
    if (!r.ok) return { ok: false, message: r.message }
    return {
      ok: true,
      memberId: r.member.sessionId,
      name: r.member.name,
      branch: r.branch,
      path: r.path,
      ...(r.already ? { already: true as const } : {})
    }
  })
  // 群分发的一句判定落点：建草稿卡 / 判重命中按「追加」/ 纯聊天讨论不建卡 / 空群回提示（唯一判定处）。
  ipcMain.handle(
    'chat:group-dispatch',
    (
      _e,
      payload: { sessionId: string; route: ChatGroupRoute; team?: string; text?: string; title?: string }
    ) => planGroupDispatch(payload)
  )

  // 改群里的一个团队名（群头部团队胶囊上的铅笔）：只改台账名字与团队会话标题，不动 team/<slug> 分支。
  ipcMain.handle(
    'chat:rename-team',
    (_e, payload: ChatRenameTeamRequest): ChatRenameTeamResult =>
      renameTeamInGroup(payload.sessionId, payload.memberSessionId, payload.name)
  )
  // 换群管理角色（群设置）：只改群会话自己的 personaId，不动成员、不动历史。
  ipcMain.handle(
    'chat:set-group-persona',
    (_e, payload: ChatSetGroupPersonaRequest): ChatSetGroupPersonaResult =>
      setGroupPersona(payload.sessionId, payload.personaId)
  )
  // 改团队数上限（群设置）：群会话自己的 teamLimit，取值 1..MAX_MEMBERS 的整数，超界 / 小数一律拒。
  ipcMain.handle(
    'chat:set-group-team-limit',
    (_e, payload: ChatSetGroupTeamLimitRequest): ChatSetGroupTeamLimitResult =>
      setGroupTeamLimit(payload.sessionId, payload.teamLimit)
  )

  // 挂上模块级桥接，供远程通道（remote/hub.ts）跨模块直调——与桌面 IPC 走同一套入口。
  chatRuntime = {
    send: (req) => sendMessage(req, true),
    insert: (req) => insertMessage(req, true),
    abort: abortTurn,
    answerAsk,
    decidePlan,
    answerMount,
    answerDispatch,
    resolveProposal,
    resolveAutotask,
    resolveReport,
    isBusy: (sessionId) => busySessions.has(sessionId),
    setModel: (sessionId, modelRef) => {
      const ok = setSessionModel(sessionId, modelRef)
      if (ok) publishRemoteChange({ sessionId, kind: 'model' })
      return ok
    },
    setArchived: (sessionId, archived) => {
      const ok = setArchived(sessionId, archived)
      if (ok && archived) publishRemoteChange({ sessionId, kind: 'archived' })
      return ok
    },
    deleteSession: (sessionId) => {
      deleteSessionAll(sessionId)
      publishRemoteChange({ sessionId, kind: 'deleted' })
    },
    rewindList: rewindListOf,
    rewindPreview: rewindPreviewOf,
    rewindApply: rewindApplyTo,
    rewindUndo: rewindUndoOf,
    deleteTurns: deleteTurnsOf,
    withdrawInserts: withdrawInsertsOf,
    compact: (sessionId) => compactSessionOf(sessionId),
    stopSubagent: stopBackgroundSubagent
  }
}

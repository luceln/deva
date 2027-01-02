import {
  BOARD_COLUMN_LABEL,
  type BoardAdvanceGate,
  type BoardCard,
  type BoardCloseoutLaunchResult,
  type BoardColumn,
  type BoardProject
} from '../shared/board-protocol'
import type { PendingInsertInfo, ResolveReqResult } from '../shared/chat-protocol'
import type { EffortLevel } from '../shared/effort'
import {
  PLUS_PROTOCOL_VERSION,
  type GuardLevel,
  type MessageLevel,
  type PlusChatAct,
  type PlusChatActError,
  type PlusChatStreamTool,
  type PlusActRequest,
  type PlusActResult,
  type PlusBoardTestGate,
  type PlusDisplayActResult,
  type PlusMemberEntry,
  type PlusModelsAct,
  type PlusModelsActResult,
  type PlusPreviewItem,
  type PlusProvider,
  type PlusThinkingError,
  type PlusUpdateActResult,
  type PlusUpdateOp
} from '../shared/remote-web-plus'
import type { TodoState } from '../shared/chat-protocol'
import type { UpdateMode, UpdateRelease, UpdateState } from '../shared/update'
import type { WebClientFrame, WebPartSrc, WebServerFrame } from '../shared/remote-web'
import { mergeHistory } from '../mobile/history-merge'
import { t } from './strings'
import type {
  PlusActOutcome,
  PlusBoardAct,
  PlusBoardData,
  PlusChatActApi,
  PlusChatActOutcome,
  PlusChatBgFrame,
  PlusChatBgTask,
  PlusChatLive,
  PlusChatReturned,
  PlusChatAction,
  PlusDisplayAct,
  PlusDisplayActOutcome,
  PlusMember,
  PlusMemberHistory,
  PlusModelAct,
  PlusModelPatch,
  PlusModelSource,
  PlusReqAct,
  PlusReqChoice,
  PlusReqPayload,
  PlusRequest,
  PlusRuntime,
  PlusSource,
  PlusThinkingOutcome,
  PlusUpdateAct,
  PlusUpdateActOutcome,
  PlusUpdateSource,
  StreamDraft
} from './plus-types'
import { applyStreamDelta, draftAfterLive } from './features/chat/stream-draft'
import { clearThinkingCache, resetThinkingInflight } from './features/chat/thinking-cache'

/**
 * 真实连接（`mobile-plus/` 消费侧）的看板数据源。
 *
 * 电脑端在 `ok` 之后先发 `plus_caps` 声明能力，再发 `plus_board` 头帧 + `plus_board_chunk` 分批快照；
 * 之后看板变化只推 `plus_board_delta`。这里按 `rev` 组装 / 覆盖 / 丢弃乱序帧；写操作走 `plus_act`
 * 并按 `rid` 等 `plus_act_result`。是否开放写入口由 `plus_caps.features` 是否包含 `board-write` 决定：
 * 旧电脑端只声明 `board` 时保持只读（界面隐藏 / 置灰写入口，`act` 为空实现）。
 *
 * 写操作不做乐观改本地：等电脑端推送 `plus_board_delta` 再更新界面；失败（`ok:false` / 门禁拒绝 /
 * `reason:'error'`）把电脑端原文 toast 出来，不静默吞。
 */

type BoardSnapshot = {
  projects: BoardProject[]
  cards: BoardCard[]
  testGate: Record<string, PlusBoardTestGate>
}

type PendingSnapshot = {
  rev: number
  projects: BoardProject[]
  total: number
  chunks: number
  testGate: Record<string, PlusBoardTestGate>
  parts: (BoardCard[] | undefined)[]
  got: number
}

type PendingAct = {
  resolve: (result: PlusActOutcome) => void
}

const READ_ONLY_FAIL = (): Promise<PlusActOutcome> =>
  Promise.resolve({ ok: false, message: t('plusReadOnly') })

/** 回滚相关动作（`plus_chat_act`）：电脑端没声明 `rewind` 能力时不发帧，直接按「不认识这个操作」收口。 */
const REWIND_ACTS: ReadonlySet<PlusChatAct['k']> = new Set(['rewind-list', 'rewind-preview', 'rewind-apply', 'rewind-undo', 'delete-turns'])

/** 真实连接没有 `board-write` 能力时的空实现：所有写操作直接回只读失败，界面同时按 `readOnly` 隐藏写控件。 */
export function createReadOnlyBoardAct(): PlusBoardAct {
  return {
    create: READ_ONLY_FAIL,
    confirmDraft: READ_ONLY_FAIL,
    discardDraft: READ_ONLY_FAIL,
    advance: READ_ONLY_FAIL,
    advanceForce: READ_ONLY_FAIL,
    confirmColumn: READ_ONLY_FAIL,
    setColumn: READ_ONLY_FAIL,
    setPriority: READ_ONLY_FAIL,
    setTags: READ_ONLY_FAIL,
    setDescription: READ_ONLY_FAIL,
    featureWrite: READ_ONLY_FAIL,
    trash: READ_ONLY_FAIL,
    restore: READ_ONLY_FAIL,
    reopenCancelled: READ_ONLY_FAIL,
    reopenClosed: READ_ONLY_FAIL,
    moveToCancel: READ_ONLY_FAIL,
    detach: READ_ONLY_FAIL,
    assignParent: READ_ONLY_FAIL,
    setChildState: READ_ONLY_FAIL,
    setShelved: READ_ONLY_FAIL,
    claim: READ_ONLY_FAIL,
    unclaim: READ_ONLY_FAIL,
    decisionConfirm: READ_ONLY_FAIL,
    decisionReject: READ_ONLY_FAIL,
    decisionReconsider: READ_ONLY_FAIL,
    decisionSetStatus: READ_ONLY_FAIL,
    decisionSetStage: READ_ONLY_FAIL,
    decisionSetRejectReason: READ_ONLY_FAIL,
    decisionRemove: READ_ONLY_FAIL,
    commentAdd: READ_ONLY_FAIL,
    commentResolve: READ_ONLY_FAIL,
    commentSetBlocking: READ_ONLY_FAIL,
    commentDelete: READ_ONLY_FAIL,
    closeout: READ_ONLY_FAIL
  }
}

const READ_ONLY_ACT = createReadOnlyBoardAct()
const EMPTY_BOARD: PlusBoardData = { projects: [], cards: [], testGate: {} }

const NEXT_COLUMN: Partial<Record<BoardColumn, BoardColumn>> = {
  clarify: 'clarified',
  clarified: 'planned',
  planned: 'building'
}

/** 失败回执的展示文案：优先用电脑端原文，没有原文时把逐门结果拼出来。 */
function failureText(result: Extract<PlusActResult, { ok: false }>): string {
  const raw = result.message?.trim()
  if (raw) return raw
  if (result.gates?.length) {
    const lines = result.gates.map((g: BoardAdvanceGate) => {
      const label = BOARD_COLUMN_LABEL[g.column] ?? g.column
      const facts = g.ok ? g.evidence : g.missing
      return `${g.ok ? '✓' : '✗'} ${label}${facts.length ? `：${facts.join('；')}` : ''}`
    })
    return lines.join('\n')
  }
  return t('reqErrUnknown')
}

function outcomeOf(result: PlusActResult): PlusActOutcome {
  const out: PlusActOutcome = { ...result }
  if (!result.ok) out.message = failureText(result)
  else if (result.card?.id) out.cardId = result.card.id
  return out
}

/** `plus_resolve_req_result` 的失败原因：电脑端给了人话就原文显示，没给再按错误码查表。 */
function resolveFailureText(result: ResolveReqResult): string {
  const raw = result.message?.trim()
  if (raw) return raw
  switch (result.error) {
    case 'stale':
      return t('reqErrStale')
    case 'locked':
      return t('reqErrLocked')
    case 'no-proposal':
      return t('reqErrNoProposal')
    case 'write-failed':
      return t('reqErrWriteFailed')
    case 'bad-action':
      return t('reqErrBadAction')
    case 'busy':
      return t('reqErrBusy')
    case 'invalid':
      return t('reqErrInvalid')
    case 'not-found':
      return t('reqErrNotFound')
    case 'forbidden':
      return t('reqErrForbidden')
    case 'no-session':
      return t('reqErrNoSession')
    default:
      return t('reqErrUnknown')
  }
}

/** `plus_closeout_launch_result` 的失败原因：优先电脑端原文，缺省按 reason 给可操作提示。 */
function closeoutFailureText(result: Extract<BoardCloseoutLaunchResult, { ok: false }>): string {
  const raw = result.message?.trim()
  if (raw) return raw
  switch (result.reason) {
    case 'no-model':
      return t('boardCloseoutNoModel')
    case 'not-found':
      return t('boardNoCard')
    default:
      return t('boardCloseoutUnavailable')
  }
}

/** `plus_models_act_result` 的失败原因：电脑端给了人话就原文显示，没给再按错误码查表。 */
function modelFailureText(result: Extract<PlusModelsActResult, { ok: false }>): string {
  const raw = result.message?.trim()
  if (raw) return raw
  switch (result.error) {
    case 'bad-action':
      return t('modelErrBadAction')
    case 'not-found':
      return t('modelErrNotFound')
    case 'invalid':
      return t('modelErrInvalid')
    case 'unavailable':
      return t('modelErrUnavailable')
    case 'store-unreadable':
      return t('modelErrStoreUnreadable')
    case 'busy':
      return t('modelErrBusy')
    case 'write-failed':
      return t('modelErrWriteFailed')
    default:
      return t('modelErrUnknown')
  }
}

/** `plus_display_act_result` 的失败原因：电脑端给了人话就原文显示，没给再按错误码查表。 */
function displayFailureText(result: Extract<PlusDisplayActResult, { ok: false }>): string {
  const raw = result.message?.trim()
  if (raw) return raw
  switch (result.error) {
    case 'bad-action':
      return t('displayErrBadAction')
    case 'invalid':
      return t('displayErrInvalid')
    case 'busy':
      return t('displayErrBusy')
    case 'write-failed':
      return t('displayErrWriteFailed')
    default:
      return t('displayErrUnknown')
  }
}

/**
 * `plus_chat_act_result` 的失败原因（#121）：优先电脑端原文（带具体会话 / 轮号），没给再按 `PlusChatActError` 七码查表。
 * 七个码里没有 forbidden / conflict：它们不属于本动作集，状态未知一律给「操作没有成功，请重试」并保留可重试。
 */
function chatActFailureText(result: { error: PlusChatActError; message?: string }): string {
  const raw = result.message?.trim()
  if (raw) return raw
  switch (result.error) {
    case 'bad-action':
      return t('chatErrBadAction')
    case 'invalid':
      return t('chatErrInvalid')
    case 'not-found':
      return t('chatErrNotFound')
    case 'busy':
      return t('chatErrBusy')
    case 'no-undo':
      return t('chatErrNoUndo')
    case 'bad-turn':
      return t('chatErrBadTurn')
    default:
      return t('chatErrUnknown')
  }
}

/** `plus_update_act_result` 的失败原因：优先电脑端原文，没有原文时按错误码给可操作提示。 */
function updateFailureText(result: Extract<PlusUpdateActResult, { ok: false }>): string {
  const raw = result.message?.trim()
  if (raw) return raw
  return result.error === 'unsupported' ? t('updManual') : t('updFailed')
}

/** `plus_update_act` 请求超时：电脑端 20s 内没回执（连线假活 / 电脑卡住）就按失败收口，界面可重试。 */
const UPDATE_ACT_TIMEOUT_MS = 20_000
/** #203 占位块拉取（`plus_thinking`）等头帧 + 全部分块的上限：超时按失败收口（界面可重试）。 */
const THINKING_TIMEOUT_MS = 20_000

/** 合法的电脑端安装方式 / 更新状态（帧可能来自旧或异常电脑端，落库前先挡掉）。 */
const UPDATE_MODES: readonly UpdateMode[] = ['auto', 'manual', 'portable']
function isUpdateMode(v: unknown): v is UpdateMode {
  return typeof v === 'string' && (UPDATE_MODES as readonly string[]).includes(v)
}
function isUpdateRelease(v: unknown): v is UpdateRelease {
  if (!v || typeof v !== 'object') return false
  const r = v as { version?: unknown; pageUrl?: unknown }
  return typeof r.version === 'string' && r.version.length > 0 && typeof r.pageUrl === 'string'
}
function isUpdateState(v: unknown): v is UpdateState {
  if (!v || typeof v !== 'object') return false
  const s = v as { phase?: unknown; acceptPreview?: unknown; [k: string]: unknown }
  // #155：「接收预览版更新」形态是布尔；旧电脑端不带这个字段时按关闭处理（开关不能凭空亮起）。
  if (s.acceptPreview !== undefined && typeof s.acceptPreview !== 'boolean') return false
  switch (s.phase) {
    case 'idle':
    case 'checking':
    case 'latest':
      return true
    case 'available':
      return isUpdateRelease(s.release) && isUpdateMode(s.mode) && (s.file === null || typeof s.file === 'string')
    case 'downloading':
      return isUpdateRelease(s.release) && typeof s.percent === 'number' && Number.isFinite(s.percent)
    case 'downloaded':
      return isUpdateRelease(s.release)
    case 'error':
      return (
        (s.stage === 'check' || s.stage === 'download') &&
        typeof s.message === 'string' &&
        (s.release === undefined || isUpdateRelease(s.release))
      )
    default:
      return false
  }
}

/** 是不是合法的档位取值（帧可能来自旧 / 异常电脑端，落库前先挡掉）。 */
const MSG_LEVELS: readonly MessageLevel[] = ['brief', 'noTools', 'noThink', 'all']
function isMessageLevel(v: unknown): v is MessageLevel {
  return typeof v === 'string' && (MSG_LEVELS as readonly string[]).includes(v)
}

/**
 * 质量护栏档位（`plus_guard` / `plus_guard_delta` 的 `level`）的合法取值，与 `GuardLevel` 同域。
 * 用 `Record<GuardLevel, true>` 而不是数组：值域加了新档位时这里不跟着加会编译不过。
 */
const GUARD_LEVELS: Record<GuardLevel, true> = { off: true, standard: true, strict: true }
function isGuardLevel(v: unknown): v is GuardLevel {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(GUARD_LEVELS, v)
}

/**
 * 原型清单帧里的一项 → `PlusPreviewItem`；字段不合法（缺 id/title/status/updatedAt）返回 null，
 * 顶层在 `onPreview` 里过滤掉这些项，宁可少显示也不让脏数据把界面弄崩。
 */
/** `plus_chat_todos` 的 `state` 做最小归一：`active` 缺省或形状不对按无清单（`{ active: null }`），不把帧里的空值写进状态。 */
export function normalizeTodoState(v: TodoState | undefined | null): TodoState {
  const a = v && typeof v === 'object' ? (v as TodoState).active : null
  if (!a || typeof a !== 'object') return { active: null }
  const items = Array.isArray(a.items) ? a.items.filter((i) => i && typeof i.content === 'string') : []
  return { active: { ...a, items } }
}

/** `plus_chat_inserts` 的 `pending` 做最小归一：非数组按空；每项只认 `text` 字符串与附件名数组，空的整项丢掉。 */
export function normalizeInserts(v: PendingInsertInfo[] | undefined | null): PendingInsertInfo[] {
  if (!Array.isArray(v)) return []
  const out: PendingInsertInfo[] = []
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue
    const text = typeof raw.text === 'string' ? raw.text : ''
    const attachments = Array.isArray(raw.attachments) ? raw.attachments.filter((a): a is string => typeof a === 'string') : []
    if (text || attachments.length) out.push({ text, attachments })
  }
  return out
}

/**
 * `plus_chat_bg` 的 `list` 做最小归一（#121 阶段 3）：非数组按空；缺 `id` 的整项丢掉，
 * `agent` / `title` 非字符串按空串，`running` 只认 true，`step` 空串按缺省。脏项宁可少显示也不让胶囊崩掉。
 */
export function normalizeBgTasks(v: PlusChatBgTask[] | undefined | null): PlusChatBgTask[] {
  if (!Array.isArray(v)) return []
  const out: PlusChatBgTask[] = []
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as unknown as Record<string, unknown>
    if (typeof r.id !== 'string' || !r.id) continue
    const step = typeof r.step === 'string' && r.step ? r.step : undefined
    out.push({
      id: r.id,
      agent: typeof r.agent === 'string' ? r.agent : '',
      title: typeof r.title === 'string' ? r.title : '',
      running: r.running === true,
      ...(step ? { step } : {})
    })
  }
  return out
}

function toPreviewItem(v: unknown): PlusPreviewItem | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id) return null
  if (typeof o.title !== 'string') return null
  if (o.status !== 'building' && o.status !== 'ready' && o.status !== 'failed') return null
  if (typeof o.updatedAt !== 'number' || !Number.isFinite(o.updatedAt)) return null
  const item: PlusPreviewItem = { id: o.id, title: o.title, status: o.status, updatedAt: o.updatedAt }
  if (typeof o.error === 'string' && o.error) item.error = o.error
  if (typeof o.sid === 'string' && o.sid) item.sid = o.sid
  if (typeof o.tool === 'string' && o.tool) item.tool = o.tool
  if (typeof o.index === 'number' && Number.isInteger(o.index) && o.index >= 0) item.index = o.index
  if (o.kind === 'mobile' || o.kind === 'pc') item.kind = o.kind
  return item
}

/** 电脑端成员条目 → 手机端成员元数据（字段名与 mock 的 `PlusMember` 一致）。 */
function toPlusMember(e: PlusMemberEntry): PlusMember {
  return {
    id: e.id,
    name: e.name,
    ...(e.duty ? { duty: e.duty } : {}),
    ...(e.task ? { task: e.task } : {}),
    ...(e.last ? { last: { ...e.last } } : {}),
    parentSid: e.parentSid,
    parentName: e.parentName,
    ...(e.removed ? { removed: true as const } : {})
  }
}

/** 电脑端运行态 → 手机端 `PlusRuntime`（在等用户 > 工作中 > 空闲，优先级已由电脑端定好）。 */
function runtimeOf(e: PlusMemberEntry): PlusRuntime {
  const r = e.runtime
  if (!r || r.state === 'idle') return { busy: false }
  const task = r.task ?? e.task
  if (r.state === 'waiting-user') {
    return { busy: false, waiting: true, ...(task ? { task } : {}) }
  }
  return {
    busy: true,
    ...(r.since !== undefined ? { since: r.since } : {}),
    ...(task ? { task } : {})
  }
}

/**
 * 连接内的 plus 帧消费者。每次连接（`ok` / 切换电脑）先 `reset()`，避免旧连接或电脑重启后
 * 递增的 `rev` 把新快照当成过期帧丢掉；未完成的写请求在重置时一并失败回执，避免 Promise 悬着。
 */
export class RealPlusClient {
  private supported = false
  private writable = false
  private membersSupported = false
  private requestsSupported = false
  private modelsSupported = false
  private rev = 0
  private membersRev = 0
  private membersLoaded = false
  private requestsRev = 0
  private requestsLoaded = false
  private modelsRev = 0
  private modelsLoaded = false
  private displaySupported = false
  private displayRev = 0
  private displayLoaded = false
  private displayLevel: MessageLevel = 'brief'
  /** 质量护栏档位（`plus_guard` / `plus_guard_delta`，只读）：`guardSupported` 来自 caps 的 `guard`。 */
  private guardSupported = false
  private guardRev = 0
  private guardLoaded = false
  private guardLevel: GuardLevel = 'off'
  private updateSupported = false
  private updateRev = 0
  private updateLoaded = false
  private updateVersion = ''
  private updateInstallMode: UpdateMode = 'manual'
  private updateState: UpdateState = { phase: 'idle', acceptPreview: false }
  /** #155：电脑端是否接收预览版更新（`plus_update` 的 `state.acceptPreview`），默认关闭。 */
  private updateAcceptPreview = false
  private previewSupported = false
  private previewRev = 0
  private previewItems: PlusPreviewItem[] = []
  private chatSupported = false
  /** 电脑端 `plus_caps.features` 含 `rewind`：回滚与按轮删除可用（只声明 `chat` 时菜单只留压缩 / 撤回）。 */
  private rewindSupported = false
  /** #121 阶段 3 电脑端 `plus_caps.features` 含 `chat-bg`：后台任务胶囊可用（没声明时不收 `plus_chat_bg`）。 */
  private chatBgSupported = false
  /** #121 每会话一条正在写的流式草稿（键 = sid；按 mid 归并，新一轮换 mid 就从头起一份）。 */
  private chatDrafts = new Map<string, StreamDraft>()
  /** #121 每会话的待办清单状态（整份替换；收到过才有）。 */
  private chatTodos = new Map<string, TodoState>()
  /** #121 阶段 2 每会话待送达的插入消息（`plus_chat_inserts` 整份快照；空数组 = 没有，直接删键）。 */
  private chatInserts = new Map<string, PendingInsertInfo[]>()
  /** #121 阶段 3 每会话的后台任务（`plus_chat_bg` 整份快照；空列表 = 没有，直接删键）。 */
  private chatBg = new Map<string, PlusChatBgTask[]>()
  /** #121 阶段 2 退回输入框的订阅者（`plus_chat_returned` 一次性事件，不进状态、不重放）。 */
  private readonly returnedListeners = new Set<(ev: PlusChatReturned) => void>()
  private readonly pendingChatActs = new Map<string, { sid: string; resolve: (out: PlusChatActOutcome) => void }>()
  private chatSeq = 0
  /** #203 电脑端 `plus_caps.features` 含 `thinking`：思考块 / 工具块占位可按需拉取（没声明时不发 `plus_thinking`）。 */
  private thinkingSupported = false
  /**
   * #203 在途的占位块拉取（键 = rid）：收齐 `chunks` 块 `plus_thinking_chunk` 后拼起来收口。
   * 断线 / 能力收回一律按失败收口（`failPendingThinking`）；`clearChat` 同时清掉 thinking-cache 的在途与缓存。
   */
  private readonly pendingThinking = new Map<
    string,
    { sid: string; chunks: number; got: Map<number, string>; resolve: (out: PlusThinkingOutcome) => void; timer: number }
  >()
  private thinkingSeq = 0
  private board: BoardSnapshot | null = null
  private pending: PendingSnapshot | null = null
  private memberEntries: PlusMemberEntry[] = []
  private memberHistories = new Map<string, PlusMemberHistory>()
  private requestEntries: PlusRequest[] = []
  private modelProviders: PlusProvider[] = []
  private activeModelId: string | null = null
  private activeEffort: EffortLevel = 'default'
  private secretsAvailable = false
  private source: PlusSource | undefined
  private readonly listeners = new Set<() => void>()

  private sender: ((frame: WebClientFrame) => boolean) | null = null
  private toastFn: ((text: string, ok?: boolean) => void) | null = null
  private openSessionFn: ((sid: string) => void) | null = null
  private readonly pendingActs = new Map<string, PendingAct>()
  private readonly pendingResolves = new Map<string, { resolve: (out: { ok: boolean; message?: string }) => void }>()
  private readonly pendingLaunches = new Set<string>()
  private readonly pendingModelActs = new Map<string, { resolve: (ok: boolean) => void }>()
  private readonly pendingDisplayActs = new Map<string, { resolve: (out: PlusDisplayActOutcome) => void }>()
  private readonly pendingUpdateActs = new Map<string, { resolve: (out: PlusUpdateActOutcome) => void; timer: number }>()
  private actSeq = 0
  private reqSeq = 0
  private modelSeq = 0
  private displaySeq = 0
  private updateSeq = 0

  private mainSid = ''
  private mainTitle = ''

  private readonly act: PlusBoardAct = {
    create: (input) =>
      this.request({
        act: 'create',
        input: {
          title: input.title,
          kind: input.kind,
          cardType: input.cardType,
          draft: input.draft,
          ...(input.owner.trim() ? { owner: { id: 'owner', name: input.owner.trim() } } : {}),
          ...(input.parentId ? { parentId: input.parentId } : {})
        }
      }),
    confirmDraft: (id) => this.request({ act: 'confirm-draft', id }),
    discardDraft: (id) => this.request({ act: 'remove', id }),
    advance: (id) => {
      const card = this.board?.cards.find((c) => c.id === id)
      if (!card) return this.fail(t('boardNoCard'))
      const next = NEXT_COLUMN[card.column]
      if (!next) return this.fail(t('reqErrUnknown'))
      return this.request({ act: 'set-column', id, column: next, dragged: false })
    },
    advanceForce: (id, to, dragged = false) =>
      this.request({ act: 'advance-force', id, column: to, dragged }),
    confirmColumn: (id) => this.request({ act: 'update', id, patch: { dragged: false } }),
    setColumn: (id, column, dragged = false) =>
      this.request({ act: 'set-column', id, column, dragged }),
    setPriority: (id, priority) =>
      this.request({ act: 'save-detail', id, patch: { priority: priority ?? null } }),
    setTags: (id, tags) => this.request({ act: 'save-detail', id, patch: { tags } }),
    setDescription: (id, text) =>
      this.request({ act: 'save-detail', id, patch: { description: text } }),
    featureWrite: (id, action) => this.request({ act: 'feature-write', id, action }),
    trash: (id) => this.request({ act: 'remove', id }),
    restore: (id) => this.request({ act: 'restore', id }),
    reopenCancelled: (id) =>
      this.request({ act: 'set-column', id, column: 'clarify', dragged: false }),
    reopenClosed: (id) => this.request({ act: 'reopen', id }),
    moveToCancel: (id) =>
      this.request({ act: 'set-column', id, column: 'cancel', dragged: false }),
    detach: (id) => this.request({ act: 'assign-child', id, parentId: null }),
    assignParent: (id, parentId) => this.request({ act: 'assign-child', id, parentId }),
    setChildState: (id, state) => this.request({ act: 'child-state', id, state }),
    setShelved: (id, shelved) => this.request({ act: 'child-state', id, shelved }),
    claim: (id, sessionId, sessionName) =>
      this.request({
        act: 'claim',
        id,
        sessionId,
        ...(sessionName !== undefined ? { sessionName } : {})
      }),
    unclaim: (id, sessionId) => this.request({ act: 'unclaim', id, sessionId }),
    decisionConfirm: (id, decisionId) =>
      this.request({ act: 'decision-status', id, decisionId, input: { status: 'confirmed' } }),
    decisionReject: (id, decisionId, reason) =>
      this.request({
        act: 'decision-status',
        id,
        decisionId,
        input: { status: 'rejected', ...(reason ? { rejectReason: reason } : {}) }
      }),
    decisionReconsider: (id, decisionId) =>
      this.request({ act: 'decision-status', id, decisionId, input: { status: 'proposed' } }),
    decisionSetStatus: (id, decisionId, status, supersedes, replace) =>
      this.request({
        act: 'decision-status',
        id,
        decisionId,
        input: {
          status,
          ...(supersedes !== undefined ? { supersedes } : {}),
          ...(replace !== undefined ? { replace } : {})
        }
      }),
    decisionSetStage: (id, decisionId, stage) =>
      this.request({ act: 'decision-stage', id, decisionId, stage }),
    decisionSetRejectReason: (id, decisionId, reason) =>
      this.request({ act: 'decision-reject-reason', id, decisionId, reason: reason ?? '' }),
    decisionRemove: (id, decisionId) =>
      this.request({ act: 'decision-remove', id, decisionId }),
    commentAdd: (id, body, input) =>
      this.request({ act: 'comment-add', id, body, ...(input ? { input } : {}) }),
    commentResolve: (id, commentId, resolved) =>
      this.request({ act: 'comment-resolve', id, commentId, resolved }),
    commentSetBlocking: (id, commentId, blocking) =>
      this.request({ act: 'comment-blocking', id, commentId, blocking }),
    commentDelete: (id, commentId) =>
      this.request({ act: 'comment-remove', id, commentId }),
    closeout: (id, values) =>
      this.request({
        act: 'closeout',
        id,
        values: {
          stable1: values.stable1.join('\n'),
          stable2: values.stable2.join('\n'),
          improve1: values.improve1.join('\n'),
          improve2: values.improve2.join('\n')
        }
      })
  }

  private readonly reqAct: PlusReqAct = async (item, choice, payload) => {
    const out = await this.resolveReq(item, choice, payload)
    if (!out.ok) {
      const message = out.message ?? t('reqErrUnknown')
      this.toastFn?.(message, false)
      return { ok: false, message }
    }
    const b = item.block
    if (b.kind === 'reqcloseout') {
      this.toastFn?.(choice === 'reject' ? t('boardCloseoutCanceled') : t('boardCloseoutDone'), true)
    } else if (b.kind === 'reqknowledge' && choice === 'accept') {
      this.toastFn?.(t('knowledgeDone'), true)
    } else if (b.kind === 'reqresearch' && choice === 'accept') {
      this.toastFn?.(t('researchDone'), true)
    }
    return { ok: true }
  }

  /** 发 `plus_resolve_req` 并等 `plus_resolve_req_result`；选择到决策的映射由电脑端按卡种做。 */
  private resolveReq(
    item: PlusRequest,
    choice: PlusReqChoice,
    payload?: PlusReqPayload
  ): Promise<{ ok: boolean; message?: string }> {
    if (!this.supported || !this.requestsSupported) {
      return Promise.resolve({ ok: false, message: t('plusReadOnly') })
    }
    const sender = this.sender
    if (!sender) return Promise.resolve({ ok: false, message: t('plusActDisconnected') })
    const rid = `pr_${Date.now().toString(36)}_${++this.reqSeq}`
    return new Promise((resolve) => {
      this.pendingResolves.set(rid, { resolve })
      let sent = false
      try {
        sent = sender({
          t: 'plus_resolve_req',
          rid,
          sid: item.sid,
          reqId: item.block.id,
          choice,
          ...(payload ? { payload } : {})
        })
      } catch {
        sent = false
      }
      if (!sent) {
        this.pendingResolves.delete(rid)
        resolve({ ok: false, message: t('plusActDisconnected') })
      }
    })
  }

  private readonly readOnlyReqAct: PlusReqAct = async () => ({
    ok: false,
    message: t('plusReadOnly')
  })

  /** 模型设置写操作：每条映射成一条 `plus_models_act`，等 `plus_models_act_result` 后按 ok 返回。 */
  private readonly modelAct: PlusModelAct = {
    addProvider: async (name) => {
      const id = `custom-${Date.now().toString(36)}-${++this.modelSeq}`
      const ok = await this.modelRequest({
        op: 'provider.save',
        provider: {
          id,
          name: name.trim() || t('modelNewProviderName'),
          kind: 'custom',
          purpose: 'llm',
          adapter: 'openai',
          apiHost: 'https://',
          accent: '#8a8a94',
          enabled: false
        }
      })
      return ok ? id : null
    },
    removeProvider: (id) => this.modelRequest({ op: 'provider.remove', id }),
    renameProvider: (id, name) => {
      const next = name.trim()
      if (!next) return Promise.resolve(false)
      return this.modelRequest({ op: 'provider.save', provider: { id, name: next } })
    },
    toggleProvider: (id, enabled) =>
      this.modelRequest({ op: 'provider.save', provider: { id, enabled } }),
    setAdapter: (id, adapter) =>
      this.modelRequest({ op: 'provider.save', provider: { id, adapter } }),
    setBaseUrl: (id, url) =>
      this.modelRequest({ op: 'provider.save', provider: { id, apiHost: url.trim() } }),
    setKey: (id, key) => {
      // 空白 = 不修改，不发送（清空走 deleteKey）。
      const value = key.trim()
      if (!value) return Promise.resolve(true)
      return this.modelRequest({ op: 'secret.set', providerId: id, key: value })
    },
    deleteKey: (id) => this.modelRequest({ op: 'secret.delete', providerId: id }),
    toggleModel: (providerId, modelId, enabled) =>
      this.modelRequest({ op: 'model.save', providerId, models: [{ id: modelId, enabled }] }),
    addModel: (input) => {
      const modelId = input.modelId.trim()
      if (!modelId) return Promise.resolve(false)
      return this.modelRequest({
        op: 'model.save',
        providerId: input.providerId,
        models: [{ id: modelId, name: modelId, enabled: true }]
      })
    },
    updateModel: (providerId, modelId, patch: PlusModelPatch) => {
      const model: { id: string; name?: string; contextWindow?: number | null; maxOutput?: number | null } = {
        id: modelId
      }
      if (patch.name !== undefined) model.name = patch.name
      if ('contextWindow' in patch) model.contextWindow = patch.contextWindow ?? null
      if ('maxOutput' in patch) model.maxOutput = patch.maxOutput ?? null
      return this.modelRequest({ op: 'model.save', providerId, models: [model] })
    },
    removeModel: (providerId, modelId) =>
      this.modelRequest({ op: 'model.remove', providerId, modelIds: [modelId] })
  }

  private modelRequest(act: PlusModelsAct): Promise<boolean> {
    if (!this.supported || !this.modelsSupported) {
      this.toastFn?.(t('plusReadOnly'), false)
      return Promise.resolve(false)
    }
    const sender = this.sender
    if (!sender) {
      this.toastFn?.(t('plusActDisconnected'), false)
      return Promise.resolve(false)
    }
    const rid = `pm_${Date.now().toString(36)}_${++this.modelSeq}`
    return new Promise<boolean>((resolve) => {
      this.pendingModelActs.set(rid, { resolve })
      let sent = false
      try {
        sent = sender({ t: 'plus_models_act', rid, act })
      } catch {
        sent = false
      }
      if (!sent) {
        this.pendingModelActs.delete(rid)
        this.toastFn?.(t('plusActDisconnected'), false)
        resolve(false)
      }
    })
  }

  /** 消息显示档位写操作：映射成 `plus_display_act`，等 `plus_display_act_result` 按 ok 返回最终档位。 */
  private readonly displayAct: PlusDisplayAct = {
    set: (level) => this.displaySet(level)
  }

  private displaySet(level: MessageLevel): Promise<PlusDisplayActOutcome> {
    if (!this.supported || !this.displaySupported) {
      return Promise.resolve({ ok: false, message: t('plusReadOnly') })
    }
    // 还没收到快照就不发 act（界面在 display 出现前也拿不到 act；这里防住旧闭包）。
    if (!this.displayLoaded) return Promise.resolve({ ok: false, message: t('plusActDisconnected') })
    const sender = this.sender
    if (!sender) return Promise.resolve({ ok: false, message: t('plusActDisconnected') })
    const rid = `pd_${Date.now().toString(36)}_${++this.displaySeq}`
    return new Promise<PlusDisplayActOutcome>((resolve) => {
      this.pendingDisplayActs.set(rid, { resolve })
      let sent = false
      try {
        sent = sender({ t: 'plus_display_act', rid, act: { op: 'set', level } })
      } catch {
        sent = false
      }
      if (!sent) {
        this.pendingDisplayActs.delete(rid)
        resolve({ ok: false, message: t('plusActDisconnected') })
      }
    })
  }

  /** 电脑端更新操作：映射成 `plus_update_act`，等 `plus_update_act_result` 按 ok 返回（20s 无回执按超时失败）。 */
  private readonly updateAct: PlusUpdateAct = {
    check: () => this.updateRequest('check'),
    download: () => this.updateRequest('download'),
    install: () => this.updateRequest('install'),
    // #285：取消下载（状态变化由电脑端随后的 `plus_update` 推回 idle，回执只代表已受理）。
    cancel: () => this.updateRequest('cancel'),
    setAcceptPreview: (next) => this.updateRequest('set-accept-preview', next)
  }

  private updateRequest(op: PlusUpdateOp, acceptPreview?: boolean): Promise<PlusUpdateActOutcome> {
    if (!this.supported || !this.updateSupported) {
      return Promise.resolve({ ok: false, message: t('plusActDisconnected') })
    }
    // 还没收到快照就不发 act（界面在 update 快照出现前按钮也禁用；这里防住旧闭包）。
    if (!this.updateLoaded) return Promise.resolve({ ok: false, message: t('plusActDisconnected') })
    const sender = this.sender
    if (!sender) return Promise.resolve({ ok: false, message: t('plusActDisconnected') })
    const rid = `pu_${Date.now().toString(36)}_${++this.updateSeq}`
    return new Promise<PlusUpdateActOutcome>((resolve) => {
      const timer = window.setTimeout(() => {
        if (!this.pendingUpdateActs.delete(rid)) return
        resolve({ ok: false, message: t('updTimeout') })
      }, UPDATE_ACT_TIMEOUT_MS)
      this.pendingUpdateActs.set(rid, { resolve, timer })
      let sent = false
      try {
        // #155：只有 set-accept-preview 带 acceptPreview（该 op 必填），其余 op 不带。
        sent = sender({
          t: 'plus_update_act',
          rid,
          op,
          ...(acceptPreview !== undefined ? { acceptPreview } : {})
        })
      } catch {
        sent = false
      }
      if (!sent) {
        window.clearTimeout(timer)
        this.pendingUpdateActs.delete(rid)
        resolve({ ok: false, message: t('plusActDisconnected') })
      }
    })
  }

  /** 进入成员会话 / 往前翻页：真实连接发 `plus_member_session`，结果走 `plus_member_history` 帧。 */
  private readonly loadMemberHistory = (memberId: string, opts: { before?: number } = {}): void => {
    if (!this.supported || !this.membersSupported) return
    const sender = this.sender
    if (!sender) return
    const frame: WebClientFrame = {
      t: 'plus_member_session',
      memberId,
      ...(opts.before !== undefined ? { before: opts.before } : {})
    }
    try {
      sender(frame)
    } catch {
      /* 断线：重新连上后再进入会话时重拉 */
    }
  }

  private readonly closeoutLaunch = (id: string): boolean => {
    if (!this.supported || !this.requestsSupported) {
      this.toastFn?.(t('plusReadOnly'), false)
      return false
    }
    const sender = this.sender
    if (!sender) {
      this.toastFn?.(t('plusActDisconnected'), false)
      return false
    }
    const rid = `pc_${Date.now().toString(36)}_${++this.reqSeq}`
    this.pendingLaunches.add(rid)
    let sent = false
    try {
      sent = sender({ t: 'plus_closeout_launch', rid, cardId: id })
    } catch {
      sent = false
    }
    if (!sent) {
      this.pendingLaunches.delete(rid)
      this.toastFn?.(t('plusActDisconnected'), false)
      return false
    }
    return true
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getPlus = (): PlusSource | undefined => this.source

  /** 当前连接：写请求通过它发出去（`App` 在创建 Link 后注入）。 */
  setSender(sender: ((frame: WebClientFrame) => boolean) | null): void {
    this.sender = sender
  }

  /** 结果提示走原版顶部 toast（`App` 的 `toast`）。 */
  setToast(toast: ((text: string, ok?: boolean) => void) | null): void {
    this.toastFn = toast
  }

  /** 结项发起成功后切到电脑端返回的会话（`App` 注入导航）。 */
  setOpenSession(open: ((sid: string) => void) | null): void {
    this.openSessionFn = open
  }

  /** 主对话会话：成员会话的返回目标。 */
  setMainChat(sid: string, title: string): void {
    if (this.mainSid === sid && this.mainTitle === title) return
    this.mainSid = sid
    this.mainTitle = title
    if (this.source) this.rebuild()
  }

  /** 新连接开始 / 断开：清掉能力、快照与待组装的半份快照，并让未完成的写请求失败收口。 */
  reset(): void {
    const had = this.source !== undefined
    this.failPending(t('plusActDisconnected'))
    this.failPendingUpdateActs(t('plusActDisconnected'))
    this.clearSnapshot()
    if (had) this.emit()
  }

  /** 清空能力标志、快照与各子模块缓存（断开与能力收回共用）。 */
  private clearSnapshot(): void {
    this.supported = false
    this.writable = false
    this.rev = 0
    this.board = null
    this.pending = null
    this.clearRequests()
    this.clearMembers()
    this.clearModels()
    this.clearDisplay()
    this.clearGuard()
    this.clearUpdate()
    this.clearPreviews()
    this.clearChat()
    this.source = undefined
  }

  /** 喂一帧；非 plus 帧忽略。 */
  handleFrame(f: WebServerFrame): void {
    switch (f.t) {
      case 'plus_caps':
        this.onCaps(f)
        return
      case 'plus_board':
        this.onBoard(f)
        return
      case 'plus_board_chunk':
        this.onChunk(f)
        return
      case 'plus_board_delta':
        this.onDelta(f)
        return
      case 'plus_act_result':
        this.onActResult(f)
        return
      case 'plus_members':
        this.onMembers(f)
        return
      case 'plus_members_delta':
        this.onMembersDelta(f)
        return
      case 'plus_member_history':
        this.onMemberHistory(f)
        return
      case 'plus_requests':
        this.onRequests(f)
        return
      case 'plus_requests_delta':
        this.onRequestsDelta(f)
        return
      case 'plus_resolve_req_result':
        this.onResolveResult(f)
        return
      case 'plus_closeout_launch_result':
        this.onCloseoutResult(f)
        return
      case 'plus_models':
        this.onModels(f)
        return
      case 'plus_models_delta':
        this.onModelsDelta(f)
        return
      case 'plus_models_act_result':
        this.onModelActResult(f)
        return
      case 'plus_display':
        this.onDisplay(f)
        return
      case 'plus_display_delta':
        this.onDisplayDelta(f)
        return
      case 'plus_display_act_result':
        this.onDisplayActResult(f)
        return
      case 'plus_guard':
        this.onGuard(f)
        return
      case 'plus_guard_delta':
        this.onGuardDelta(f)
        return
      case 'plus_update':
        this.onUpdate(f)
        return
      case 'plus_update_act_result':
        this.onUpdateActResult(f)
        return
      case 'plus_preview':
        this.onPreview(f)
        return
      case 'plus_chat_stream':
        this.onChatStream(f)
        return
      case 'plus_chat_todos':
        this.onChatTodos(f)
        return
      case 'plus_chat_inserts':
        this.onChatInserts(f)
        return
      case 'plus_chat_returned':
        this.onChatReturned(f)
        return
      case 'plus_chat_bg':
        this.onChatBg(f)
        return
      case 'plus_chat_act_result':
        this.onChatActResult(f)
        return
      case 'plus_thinking':
        this.onThinking(f)
        return
      case 'plus_thinking_chunk':
        this.onThinkingChunk(f)
        return
      case 'session_gone':
        if (typeof f.sid === 'string') this.forgetChat(f.sid)
        return
      case 'session':
        // 会话转空闲（一轮结束 / 停止）：这一轮不再有正在写的草稿（终态已由 live 帧收下）。
        if (f.s && f.s.id && !f.s.busy && !f.s.waiting) this.syncIdleSessions([f.s.id])
        return
      case 'sessions':
        if (Array.isArray(f.list)) this.syncIdleSessions(f.list.filter((x) => !x.busy && !x.waiting).map((x) => x.id))
        return
      default:
        return
    }
  }

  private onCaps(f: Extract<WebServerFrame, { t: 'plus_caps' }>): void {
    const ok = f.v === PLUS_PROTOCOL_VERSION && f.features.includes('board')
    if (!ok) {
      // 旧电脑端 / 未声明 board：入口保持隐藏；若此前已显示，则整份收回。
      if (this.supported || this.source) {
        this.failPending(t('plusReadOnly'))
        this.clearSnapshot()
        this.emit()
      }
      return
    }
    const writable = f.features.includes('board-write')
    const members = f.features.includes('members')
    const requests = f.features.includes('requests')
    const models = f.features.includes('models')
    const display = f.features.includes('display')
    const guard = f.features.includes('guard')
    const update = f.features.includes('update')
    const preview = f.features.includes('preview')
    const chat = f.features.includes('chat')
    const rewind = f.features.includes('rewind')
    const chatBg = f.features.includes('chat-bg')
    const thinking = f.features.includes('thinking')
    const changed =
      !this.supported ||
      this.writable !== writable ||
      this.membersSupported !== members ||
      this.requestsSupported !== requests ||
      this.modelsSupported !== models ||
      this.displaySupported !== display ||
      this.guardSupported !== guard ||
      this.updateSupported !== update ||
      this.previewSupported !== preview ||
      this.chatSupported !== chat ||
      this.rewindSupported !== rewind ||
      this.chatBgSupported !== chatBg ||
      this.thinkingSupported !== thinking
    this.supported = true
    this.writable = writable
    this.membersSupported = members
    this.requestsSupported = requests
    this.modelsSupported = models
    this.displaySupported = display
    this.guardSupported = guard
    this.updateSupported = update
    this.previewSupported = preview
    this.chatSupported = chat
    this.rewindSupported = rewind
    this.chatBgSupported = chatBg
    this.thinkingSupported = thinking
    // 能力收回：后台任务胶囊随之收起（快照直接清掉，重新声明后由电脑端补发）。
    if (!chatBg && this.chatBg.size) this.chatBg = new Map()
    // #203 能力收回（或重连换了电脑端）：在途的占位拉取按失败收口，界面显示可重试。
    if (!thinking) this.failPendingThinking(t('plusActDisconnected'))
    if (!writable) {
      const had = this.pendingActs.size > 0
      this.failPendingActs(t('plusReadOnly'))
      if (had) this.toastFn?.(t('plusReadOnly'), false)
    }
    if (!members) {
      this.membersRev = 0
      this.membersLoaded = false
      this.memberEntries = []
      this.memberHistories = new Map()
    }
    if (!requests) {
      const had = this.pendingResolves.size > 0 || this.pendingLaunches.size > 0
      this.failPendingReqs(t('plusReadOnly'))
      if (had) this.toastFn?.(t('plusReadOnly'), false)
      this.clearRequests()
    }
    if (!models) {
      const had = this.pendingModelActs.size > 0
      this.failPendingModels()
      if (had) this.toastFn?.(t('plusReadOnly'), false)
      this.clearModels()
    }
    if (!display) {
      const had = this.pendingDisplayActs.size > 0
      this.failPendingDisplay()
      if (had) this.toastFn?.(t('plusReadOnly'), false)
      this.clearDisplay()
    } else if (!this.displayLoaded) {
      // 可选：caps 声明了 display 但还没收到快照，主动要一次（hello / refresh 也会自动推）。
      this.requestDisplay()
    }
    /* 质量护栏档位只读（没有写操作帧）：caps 不含 `guard` 的老电脑端清掉，按 `off` 算门；
       声明了但快照还没到，主动要一次（hello / refresh 也会自动推）。 */
    if (!guard) {
      this.clearGuard()
    } else if (!this.guardLoaded) {
      this.requestGuard()
    }
    if (!update) {
      const had = this.pendingUpdateActs.size > 0
      this.failPendingUpdateActs(t('plusReadOnly'))
      if (had) this.toastFn?.(t('plusReadOnly'), false)
      this.clearUpdate()
    }
    if (!preview) this.clearPreviews()
    if (!chat) this.clearChat()
    if (changed || !this.source) this.rebuild()
  }

  private onBoard(f: Extract<WebServerFrame, { t: 'plus_board' }>): void {
    if (!this.supported) return
    if (!Number.isInteger(f.rev) || f.rev <= this.rev) return
    if (this.pending && f.rev <= this.pending.rev) return
    const chunks = Number.isInteger(f.chunks) && f.chunks >= 0 ? f.chunks : 0
    const pending: PendingSnapshot = {
      rev: f.rev,
      projects: f.projects,
      total: f.total,
      chunks,
      testGate: f.testGate,
      parts: new Array<BoardCard[] | undefined>(chunks),
      got: 0
    }
    this.pending = pending
    if (chunks === 0) this.finish(pending)
  }

  private onChunk(f: Extract<WebServerFrame, { t: 'plus_board_chunk' }>): void {
    if (!this.supported) return
    const p = this.pending
    if (!p || f.rev !== p.rev || f.rev <= this.rev) return
    if (!Number.isInteger(f.i) || f.i < 0 || f.i >= p.chunks) return
    if (p.parts[f.i]) return
    if (!Array.isArray(f.cards)) return
    p.parts[f.i] = f.cards
    p.got += 1
    if (p.got === p.chunks) this.finish(p)
  }

  private onDelta(f: Extract<WebServerFrame, { t: 'plus_board_delta' }>): void {
    if (!this.supported || !this.board) return
    // 快照还没组装完时不把增量叠到旧板上：等完整快照落地，下一帧增量会基于新 rev 再来。
    if (this.pending) return
    if (!Number.isInteger(f.rev) || f.rev <= this.rev) return
    const byId = new Map(this.board.cards.map((c) => [c.id, c]))
    for (const c of f.changed) byId.set(c.id, c)
    for (const id of f.removed) byId.delete(id)
    this.rev = f.rev
    this.board = { projects: f.projects, cards: [...byId.values()], testGate: f.testGate }
    this.rebuild()
  }

  private onActResult(f: Extract<WebServerFrame, { t: 'plus_act_result' }>): void {
    const pending = this.pendingActs.get(f.rid)
    if (!pending) return
    this.pendingActs.delete(f.rid)
    const out = outcomeOf(f.result)
    if (!out.ok) this.toastFn?.(out.message ?? t('reqErrUnknown'), false)
    pending.resolve(out)
  }

  /** 成员列表快照：rev 比手上大才应用，整份替换。 */
  private onMembers(f: Extract<WebServerFrame, { t: 'plus_members' }>): void {
    if (!this.supported || !this.membersSupported) return
    if (!Number.isInteger(f.rev) || f.rev <= this.membersRev) return
    this.membersRev = f.rev
    this.membersLoaded = true
    this.memberEntries = Array.isArray(f.members) ? f.members : []
    const ids = new Set(this.memberEntries.map((m) => m.id))
    const next = new Map(this.memberHistories)
    const gone: string[] = []
    for (const id of next.keys()) {
      if (ids.has(id)) continue
      next.delete(id)
      gone.push(id)
    }
    this.memberHistories = next
    // 成员条目消失（主对话被删）：它名下的草稿与待办一并清掉，不能留到下次连上。
    if (gone.length) this.dropChat(gone)
    this.rebuild()
    this.syncMemberIdle()
  }

  /** 成员增量：changed 按 id 整项覆盖，gone 删除整项（含其历史）；rev 比手上大才应用。 */
  private onMembersDelta(f: Extract<WebServerFrame, { t: 'plus_members_delta' }>): void {
    if (!this.supported || !this.membersSupported || !this.membersLoaded) return
    if (!Number.isInteger(f.rev) || f.rev <= this.membersRev) return
    const byId = new Map(this.memberEntries.map((m) => [m.id, m]))
    for (const m of Array.isArray(f.changed) ? f.changed : []) byId.set(m.id, m)
    const gone = Array.isArray(f.gone) ? f.gone : []
    for (const id of gone) byId.delete(id)
    this.membersRev = f.rev
    this.memberEntries = [...byId.values()]
    if (gone.length) {
      const next = new Map(this.memberHistories)
      for (const id of gone) next.delete(id)
      this.memberHistories = next
      this.dropChat(gone)
    }
    this.rebuild()
    this.syncMemberIdle()
  }

  /** 成员会话空闲了（不在工作中也不在等用户）：丢掉那一轮草稿（`done` / `error` 之后的收尾）。 */
  private syncMemberIdle(): void {
    if (!this.chatDrafts.size) return
    const idle: string[] = []
    for (const m of this.memberEntries) {
      if (!this.chatDrafts.has(m.id)) continue
      const rt = runtimeOf(m)
      if (!rt.busy && !rt.waiting) idle.push(m.id)
    }
    if (idle.length) this.syncIdleSessions(idle)
  }

  /** 成员会话一页 / 进行中这一轮：与主对话 history 同一套合并口径，live 接不上已有区间就丢掉。 */
  private onMemberHistory(f: Extract<WebServerFrame, { t: 'plus_member_history' }>): void {
    if (!this.supported || !this.membersSupported) return
    if (typeof f.memberId !== 'string' || !f.memberId) return
    const cur = this.memberHistories.get(f.memberId)
    if (f.live && (!cur || f.start > cur.total)) return
    const h = mergeHistory(cur, {
      messages: Array.isArray(f.messages) ? f.messages : [],
      start: f.start,
      end: f.end,
      total: f.total,
      ...(f.live ? { live: true as const } : {})
    })
    const next = new Map(this.memberHistories)
    next.set(f.memberId, h)
    this.memberHistories = next
    // #121 成员会话的整轮 live 帧 / 最新一页：草稿**替换**（内容清空，mid / rev 保留），
    // 之后的同 mid delta 在替换后的空白上继续追加（live 那条消息由对话页从成员历史里画）。
    if ((f.live || f.end >= f.total) && this.chatDrafts.has(f.memberId)) {
      this.chatDrafts = new Map(this.chatDrafts).set(f.memberId, draftAfterLive(this.chatDrafts.get(f.memberId)!))
    }
    this.rebuild()
  }

  private onRequests(f: Extract<WebServerFrame, { t: 'plus_requests' }>): void {
    if (!this.supported || !this.requestsSupported) return
    if (!Number.isInteger(f.rev) || f.rev <= this.requestsRev) return
    this.requestsRev = f.rev
    this.requestsLoaded = true
    this.requestEntries = Array.isArray(f.requests) ? f.requests : []
    this.rebuild()
  }

  private onRequestsDelta(f: Extract<WebServerFrame, { t: 'plus_requests_delta' }>): void {
    if (!this.supported || !this.requestsSupported || !this.requestsLoaded) return
    if (!Number.isInteger(f.rev) || f.rev <= this.requestsRev) return
    const byId = new Map(this.requestEntries.map((r) => [r.block.id, r]))
    for (const r of Array.isArray(f.changed) ? f.changed : []) byId.set(r.block.id, r)
    for (const id of Array.isArray(f.removed) ? f.removed : []) byId.delete(id)
    this.requestsRev = f.rev
    this.requestEntries = [...byId.values()]
    this.rebuild()
  }

  private onResolveResult(f: Extract<WebServerFrame, { t: 'plus_resolve_req_result' }>): void {
    const p = this.pendingResolves.get(f.rid)
    if (!p) return
    this.pendingResolves.delete(f.rid)
    p.resolve(f.result.ok ? { ok: true } : { ok: false, message: resolveFailureText(f.result) })
  }

  private onCloseoutResult(f: Extract<WebServerFrame, { t: 'plus_closeout_launch_result' }>): void {
    if (!this.pendingLaunches.delete(f.rid)) return
    const r = f.result
    if (!r.ok) {
      this.toastFn?.(closeoutFailureText(r), false)
      return
    }
    if (typeof r.sessionId === 'string' && r.sessionId) this.openSessionFn?.(r.sessionId)
  }

  /** 模型设置快照：rev 比手上大才应用，整份替换。 */
  private onModels(f: Extract<WebServerFrame, { t: 'plus_models' }>): void {
    if (!this.supported || !this.modelsSupported) return
    if (!Number.isInteger(f.rev) || f.rev <= this.modelsRev) return
    this.modelsRev = f.rev
    this.modelsLoaded = true
    this.modelProviders = Array.isArray(f.providers) ? f.providers : []
    this.activeModelId = typeof f.activeModelId === 'string' && f.activeModelId ? f.activeModelId : null
    this.activeEffort = f.activeEffort
    this.secretsAvailable = f.secretsAvailable === true
    this.rebuild()
  }

  /** 模型设置增量：changed 按 id 整项覆盖、removed 删除；元字段全量替换。rev 比手上大才应用。 */
  private onModelsDelta(f: Extract<WebServerFrame, { t: 'plus_models_delta' }>): void {
    if (!this.supported || !this.modelsSupported || !this.modelsLoaded) return
    if (!Number.isInteger(f.rev) || f.rev <= this.modelsRev) return
    const byId = new Map(this.modelProviders.map((p) => [p.id, p]))
    for (const p of Array.isArray(f.changed) ? f.changed : []) byId.set(p.id, p)
    for (const id of Array.isArray(f.removed) ? f.removed : []) byId.delete(id)
    this.modelsRev = f.rev
    this.modelProviders = [...byId.values()]
    this.activeModelId = typeof f.activeModelId === 'string' && f.activeModelId ? f.activeModelId : null
    this.activeEffort = f.activeEffort
    this.secretsAvailable = f.secretsAvailable === true
    this.rebuild()
  }

  private onModelActResult(f: Extract<WebServerFrame, { t: 'plus_models_act_result' }>): void {
    const pending = this.pendingModelActs.get(f.rid)
    if (!pending) return
    this.pendingModelActs.delete(f.rid)
    if (!f.result.ok) {
      this.toastFn?.(modelFailureText(f.result), false)
      pending.resolve(false)
      return
    }
    pending.resolve(true)
  }

  private clearModels(): void {
    this.modelsSupported = false
    this.modelsRev = 0
    this.modelsLoaded = false
    this.modelProviders = []
    this.activeModelId = null
    this.activeEffort = 'default'
    this.secretsAvailable = false
  }

  /** 消息显示档位快照：rev 比手上大才应用；值不合法整帧忽略（保持旧值）。 */
  private onDisplay(f: Extract<WebServerFrame, { t: 'plus_display' }>): void {
    if (!this.supported || !this.displaySupported) return
    if (!isMessageLevel(f.level)) return
    if (!Number.isInteger(f.rev) || f.rev <= this.displayRev) return
    this.displayRev = f.rev
    this.displayLoaded = true
    this.displayLevel = f.level
    this.rebuild()
  }

  /** 消息显示档位增量：rev 比手上大才应用（丢弃过期 / 重复增量）。 */
  private onDisplayDelta(f: Extract<WebServerFrame, { t: 'plus_display_delta' }>): void {
    if (!this.supported || !this.displaySupported || !this.displayLoaded) return
    if (!isMessageLevel(f.level)) return
    if (!Number.isInteger(f.rev) || f.rev <= this.displayRev) return
    this.displayRev = f.rev
    this.displayLevel = f.level
    this.rebuild()
  }

  /** 档位写回执：成功以返回的 level 为准（立即生效，随后 delta 同值会被 rev 规则接受但无变化）。 */
  private onDisplayActResult(f: Extract<WebServerFrame, { t: 'plus_display_act_result' }>): void {
    const pending = this.pendingDisplayActs.get(f.rid)
    if (!pending) return
    this.pendingDisplayActs.delete(f.rid)
    if (!f.result.ok) {
      pending.resolve({ ok: false, message: displayFailureText(f.result) })
      return
    }
    if (isMessageLevel(f.result.level)) {
      this.displayLoaded = true
      this.displayLevel = f.result.level
      this.rebuild()
      pending.resolve({ ok: true, level: f.result.level })
      return
    }
    pending.resolve({ ok: true })
  }

  /**
   * 质量护栏档位快照（`plus_guard`）：rev 比手上大才应用；`level` 不合法整帧忽略（保持旧值）。
   * 只读，没有回执帧要等。
   */
  private onGuard(f: Extract<WebServerFrame, { t: 'plus_guard' }>): void {
    if (!this.supported || !this.guardSupported) return
    if (!isGuardLevel(f.level)) return
    if (!Number.isInteger(f.rev) || f.rev <= this.guardRev) return
    this.guardRev = f.rev
    this.guardLoaded = true
    this.guardLevel = f.level
    this.rebuild()
  }

  /** 质量护栏档位增量（`plus_guard_delta`）：只在已有快照之后应用，rev 比手上大才收。 */
  private onGuardDelta(f: Extract<WebServerFrame, { t: 'plus_guard_delta' }>): void {
    if (!this.supported || !this.guardSupported || !this.guardLoaded) return
    if (!isGuardLevel(f.level)) return
    if (!Number.isInteger(f.rev) || f.rev <= this.guardRev) return
    this.guardRev = f.rev
    this.guardLevel = f.level
    this.rebuild()
  }

  /** 电脑端更新快照 / 增量（同型，按 rev 丢弃过期帧）：版本、安装方式与更新状态。 */
  private onUpdate(f: Extract<WebServerFrame, { t: 'plus_update' }>): void {
    if (!this.supported || !this.updateSupported) return
    if (typeof f.version !== 'string' || !f.version) return
    if (!isUpdateMode(f.installMode) || !isUpdateState(f.state)) return
    if (!Number.isInteger(f.rev) || f.rev <= this.updateRev) return
    this.updateRev = f.rev
    this.updateLoaded = true
    this.updateVersion = f.version
    this.updateInstallMode = f.installMode
    this.updateState = f.state
    // #155：老电脑端的 state 不带 acceptPreview，按关闭处理。
    this.updateAcceptPreview = f.state.acceptPreview === true
    this.rebuild()
  }

  /** 更新操作回执：成功只代表电脑端受理（状态变化随后由 `plus_update` 推送）；失败优先给电脑端原文。 */
  private onUpdateActResult(f: Extract<WebServerFrame, { t: 'plus_update_act_result' }>): void {
    const pending = this.pendingUpdateActs.get(f.rid)
    if (!pending) return
    window.clearTimeout(pending.timer)
    this.pendingUpdateActs.delete(f.rid)
    if (!f.result.ok) {
      // #285：失败码原样带给界面（`busy` 时按无操作处理、不报错）。
      pending.resolve({ ok: false, message: updateFailureText(f.result), error: f.result.error })
      return
    }
    pending.resolve({ ok: true })
  }

  /**
   * 原型清单（#138 阶段 4）：整份替换，不做增量追加；`rev` 可选，带了就只接受比手上大的（丢弃重复/过期帧）。
   * 逐项过滤非法项；`items` 缺失按空清单处理（显示空态，而不是退回本地默认）。收到即视为已加载。
   */
  private onPreview(f: Extract<WebServerFrame, { t: 'plus_preview' }>): void {
    if (!this.supported || !this.previewSupported) return
    if (f.k !== 'list') return
    if (f.rev !== undefined) {
      if (!Number.isInteger(f.rev) || f.rev <= this.previewRev) return
      this.previewRev = f.rev
    }
    const items = Array.isArray(f.items) ? f.items : []
    this.previewItems = items.map(toPreviewItem).filter((x): x is PlusPreviewItem => x !== null)
    this.rebuild()
  }

  /** 主动要一份档位快照（rid 省略：快照不需要关联回执）。 */
  private requestDisplay(): void {
    const sender = this.sender
    if (!sender) return
    try {
      sender({ t: 'plus_display' })
    } catch {
      /* 断线：重连后 hello 会再推快照 */
    }
  }

  /** 主动要一份质量护栏档位快照（同 display：rid 省略，不需要关联回执）。 */
  private requestGuard(): void {
    const sender = this.sender
    if (!sender) return
    try {
      sender({ t: 'plus_guard' })
    } catch {
      /* 断线：重连后 hello 会再推快照 */
    }
  }

  private clearDisplay(): void {
    this.displaySupported = false
    this.displayRev = 0
    this.displayLoaded = false
    this.displayLevel = 'brief'
  }

  private clearGuard(): void {
    this.guardSupported = false
    this.guardRev = 0
    this.guardLoaded = false
    this.guardLevel = 'off'
  }

  private clearUpdate(): void {
    this.updateSupported = false
    this.updateRev = 0
    this.updateLoaded = false
    this.updateVersion = ''
    this.updateInstallMode = 'manual'
    this.updateState = { phase: 'idle', acceptPreview: false }
    this.updateAcceptPreview = false
  }

  private clearPreviews(): void {
    this.previewSupported = false
    this.previewRev = 0
    this.previewItems = []
  }

  /**
   * 能力收回（`plus_caps` 不再含 `chat`）/ 连接重置（`clearSnapshot`）：草稿、待办一并清掉，
   * 在途的会话动作按失败收口（`failPendingChatActs` 给可读提示并回执，界面保持可重试）。
   */
  private clearChat(): void {
    this.chatSupported = false
    this.rewindSupported = false
    this.chatBgSupported = false
    this.thinkingSupported = false
    this.chatDrafts = new Map()
    this.chatTodos = new Map()
    this.chatInserts = new Map()
    this.chatBg = new Map()
    this.failPendingThinking(t('plusActDisconnected'))
    resetThinkingInflight()
    this.failPendingChatActs(t('plusActDisconnected'))
  }

  /**
   * 流式草稿（#121，`plus_chat_stream`）：一帧 delta 并进该会话的草稿。
   *  - 按 `rev` 单调丢弃重复 / 乱序帧（同号或更小的直接丢）；
   *  - 同一 `mid` 的增量在现有草稿上继续追加；新一轮（换 mid）从头起；
   *  - `reset` 清空这一轮已画出的内容重来；
   *  - `tool` 是整帧快照（按 `id` 整项替换，不拼接）。
   */
  private onChatStream(f: Extract<WebServerFrame, { t: 'plus_chat_stream' }>): void {
    if (!this.supported || !this.chatSupported) return
    if (typeof f.sid !== 'string' || !f.sid || typeof f.mid !== 'string' || !f.mid) return
    if (f.k !== 'delta') return
    if (!Number.isInteger(f.rev)) return
    const cur = this.chatDrafts.get(f.sid)
    const next = applyStreamDelta(cur, {
      mid: f.mid,
      rev: f.rev,
      k: 'delta',
      ...(typeof f.text === 'string' ? { text: f.text } : {}),
      ...(typeof f.think === 'string' ? { think: f.think } : {}),
      ...(f.tool ? { tool: f.tool as PlusChatStreamTool } : {}),
      ...(f.reset === true ? { reset: true as const } : {})
    })
    if (next === cur) return
    this.chatDrafts = new Map(this.chatDrafts).set(f.sid, next)
    this.rebuild()
  }

  /** 待办清单状态（#121，`plus_chat_todos`）：整份替换该会话的 `state`（不按档位过滤）。 */
  private onChatTodos(f: Extract<WebServerFrame, { t: 'plus_chat_todos' }>): void {
    if (!this.supported || !this.chatSupported) return
    if (typeof f.sid !== 'string' || !f.sid) return
    const state = f.state ?? { active: null }
    const next = normalizeTodoState(state)
    if (JSON.stringify(this.chatTodos.get(f.sid)) === JSON.stringify(next)) return
    this.chatTodos = new Map(this.chatTodos).set(f.sid, next)
    this.rebuild()
  }

  /** 待送达的插入消息（#121 阶段 2，`plus_chat_inserts`）：整份快照替换，空数组 = 没有（删键，胶囊随之收起）。 */
  private onChatInserts(f: Extract<WebServerFrame, { t: 'plus_chat_inserts' }>): void {
    if (!this.supported || !this.chatSupported) return
    if (typeof f.sid !== 'string' || !f.sid) return
    const next = normalizeInserts(f.pending)
    if (JSON.stringify(this.chatInserts.get(f.sid) ?? []) === JSON.stringify(next)) return
    const map = new Map(this.chatInserts)
    if (next.length) map.set(f.sid, next)
    else map.delete(f.sid)
    this.chatInserts = map
    this.rebuild()
  }

  /**
   * 后台任务（#121 阶段 3，`plus_chat_bg`）：整份快照替换该会话的列表——新 sid 键进来、已有 sid 键整份换掉，不合并；
   * 空列表 = 没有后台任务（删键，胶囊收起）。电脑端没声明 `chat-bg` 能力时不收这条帧（退回原样，不显示胶囊）。
   */
  private onChatBg(f: PlusChatBgFrame): void {
    if (!this.supported || !this.chatBgSupported) return
    if (typeof f.sid !== 'string' || !f.sid) return
    const next = normalizeBgTasks(f.list)
    if (JSON.stringify(this.chatBg.get(f.sid) ?? []) === JSON.stringify(next)) return
    const map = new Map(this.chatBg)
    if (next.length) map.set(f.sid, next)
    else map.delete(f.sid)
    this.chatBg = map
    this.rebuild()
  }

  /**
   * 退回输入框（#121 阶段 2，`plus_chat_returned`）：一次性事件，不分发给状态、不进快照。
   * 订阅者在 `plus-bridge` 里把正文放回该会话的草稿（见 `composer-draft.ts`）。
   */
  private onChatReturned(f: Extract<WebServerFrame, { t: 'plus_chat_returned' }>): void {
    if (!this.supported || !this.chatSupported) return
    if (typeof f.sid !== 'string' || !f.sid) return
    const text = typeof f.text === 'string' ? f.text : ''
    const attachments = Array.isArray(f.attachments) ? f.attachments.filter((a): a is string => typeof a === 'string') : []
    if (!text.trim() && !attachments.length) return
    for (const cb of [...this.returnedListeners]) cb({ sid: f.sid, text, attachments })
  }

  /** 订阅退回输入框事件；返回取消订阅。 */
  private readonly onReturned = (cb: (ev: PlusChatReturned) => void): (() => void) => {
    this.returnedListeners.add(cb)
    return () => {
      this.returnedListeners.delete(cb)
    }
  }

  /** `plus_chat_act_result`：按 rid 找到发起方并收口（成功带 data，失败带错误码 + 可读文案）。 */
  private onChatActResult(f: Extract<WebServerFrame, { t: 'plus_chat_act_result' }>): void {
    const pending = this.pendingChatActs.get(f.rid)
    if (!pending) return
    this.pendingChatActs.delete(f.rid)
    if (f.ok) {
      pending.resolve({ ok: true, k: f.k, data: f.data })
      return
    }
    pending.resolve({ ok: false, error: f.error, message: chatActFailureText(f) })
  }

  /**
   * 整轮 live 帧 / 最新一页历史到达后（原版 `App` 已把它并进 `hist`）：把该会话的草稿**替换**掉。
   *
   * 口径（#121）：「live 整轮替换、其后的 delta 追加」。live 帧那条消息由原版对话页从历史里画出来
   * （`history` 帧 / `plus_member_history` 帧都进了原版渲染的历史），所以这里把草稿内容清空、
   * `mid` 与 `rev` 保留：后续同 `mid` 的 delta 仍被认作同一轮、继续追加，不会因 rev 回退被丢。
   * 多步回合每步落盘都会推一次整轮 live 帧，live 之后还有下一步 / 工具结果的同 mid 增量，所以不清掉草稿。
   */
  noteHistoryApplied(sid: string): void {
    const cur = this.chatDrafts.get(sid)
    if (!cur) return
    const next = draftAfterLive(cur)
    if (next.text === cur.text && next.steps.length === cur.steps.length) return
    this.chatDrafts = new Map(this.chatDrafts).set(sid, next)
    this.rebuild()
  }

  /** `session` / `sessions` 帧：空闲的会话不再有正在写的草稿（`done` / `error` 后的状态行由会话帧给）。 */
  private syncIdleSessions(ids: string[]): void {
    if (!this.chatDrafts.size) return
    let changed = false
    const next = new Map(this.chatDrafts)
    for (const id of ids) if (next.delete(id)) changed = true
    if (!changed) return
    this.chatDrafts = next
    this.rebuild()
  }

  /** 删除会话 / 成员条目消失时清掉它的草稿与待办（`session_gone`、成员快照差集、成员增量 gone）。 */
  forgetChat(sid: string): void {
    if (!this.dropChat([sid])) return
    this.rebuild()
  }

  /** 从草稿 / 待办 / 待送达插入表里删掉这些 id（不动渲染）；有变化返回 true。批量清（成员快照差集）时只 rebuild 一次。 */
  private dropChat(ids: string[]): boolean {
    let changed = false
    for (const id of ids) {
      // #203 会话没了（`session_gone` / 成员条目消失）：这个 sid 的占位块缓存与在途一并清掉。
      clearThinkingCache(id)
      if (!this.chatDrafts.has(id) && !this.chatTodos.has(id) && !this.chatInserts.has(id)) continue
      if (this.chatDrafts.has(id)) {
        const drafts = new Map(this.chatDrafts)
        drafts.delete(id)
        this.chatDrafts = drafts
      }
      if (this.chatTodos.has(id)) {
        const todos = new Map(this.chatTodos)
        todos.delete(id)
        this.chatTodos = todos
      }
      if (this.chatInserts.has(id)) {
        const ins = new Map(this.chatInserts)
        ins.delete(id)
        this.chatInserts = ins
      }
      if (this.chatBg.has(id)) {
        const bg = new Map(this.chatBg)
        bg.delete(id)
        this.chatBg = bg
      }
      changed = true
    }
    return changed
  }

  /** 该会话的实时状态（流式草稿 + 待办清单 + 待送达插入 + 后台任务）；没有任何状态返回 undefined。 */
  private readonly chatLive = (sid: string): PlusChatLive => {
    const out: PlusChatLive = {}
    const d = this.chatDrafts.get(sid)
    if (d) out.stream = d
    const td = this.chatTodos.get(sid)
    if (td) out.todos = td
    const ins = this.chatInserts.get(sid)
    if (ins?.length) out.inserts = ins
    const bg = this.chatBg.get(sid)
    if (bg?.length) out.bg = bg
    return out
  }

  /** 会话动作（#121，`plus_chat_act`）：发帧并等 `plus_chat_act_result`（rid 关联，断线立即失败）。 */
  private readonly chatAct: PlusChatActApi = {
    run: (sid, act) => this.requestChatAct(sid, act)
  }

  private requestChatAct(sid: string, act: PlusChatAction): Promise<PlusChatActOutcome> {
    const sender = this.sender
    if (!this.supported || !this.chatSupported) {
      return Promise.resolve({ ok: false, error: 'bad-action', message: t('plusReadOnly') })
    }
    if (REWIND_ACTS.has(act.k) && !this.rewindSupported) {
      return Promise.resolve({ ok: false, error: 'bad-action', message: t('chatErrBadAction') })
    }
    // #170 原型重试依赖预览能力：电脑端没声明 preview 时不发帧（界面也不会出现这个按钮）。
    if (act.k === 'preview-retry' && !this.previewSupported) {
      return Promise.resolve({ ok: false, error: 'bad-action', message: t('chatErrBadAction') })
    }
    if (!sender) return Promise.resolve({ ok: false, error: 'error', message: t('plusActDisconnected') })
    const rid = `pc_${Date.now().toString(36)}_${++this.chatSeq}`
    return new Promise<PlusChatActOutcome>((resolve) => {
      this.pendingChatActs.set(rid, { sid, resolve })
      let sent = false
      try {
        sent = sender({ t: 'plus_chat_act', rid, sid, act })
      } catch {
        sent = false
      }
      if (!sent) {
        this.pendingChatActs.delete(rid)
        resolve({ ok: false, error: 'error', message: t('plusActDisconnected') })
      }
    })
  }

  /**
   * #203 占位块按需拉取（`plus_thinking`）：发帧并按 rid 等头帧 + 分块（见 `onThinking` / `onThinkingChunk`）。
   * 超时 20 秒、断线立即失败（`failPendingThinking`），失败一律回 `{ ok:false, error:'failed' }`，界面可重试。
   * 电脑端没声明 `thinking` 能力（旧版）/ 没有连接时直接失败，不发帧。
   */
  private requestThinking(sid: string, src: WebPartSrc, id: string): Promise<PlusThinkingOutcome> {
    const sender = this.sender
    if (!this.supported || !this.thinkingSupported || !sender) return Promise.resolve({ ok: false, error: 'failed' })
    const rid = `pt_${Date.now().toString(36)}_${++this.thinkingSeq}`
    return new Promise<PlusThinkingOutcome>((resolve) => {
      const timer = window.setTimeout(() => {
        const p = this.pendingThinking.get(rid)
        if (!p) return
        this.pendingThinking.delete(rid)
        p.resolve({ ok: false, error: 'failed' })
      }, THINKING_TIMEOUT_MS)
      this.pendingThinking.set(rid, { sid, chunks: 0, got: new Map(), resolve, timer })
      let sent = false
      try {
        sent = sender({ t: 'plus_thinking', rid, sid, src, id })
      } catch {
        sent = false
      }
      if (!sent) {
        window.clearTimeout(timer)
        this.pendingThinking.delete(rid)
        resolve({ ok: false, error: 'failed' })
      }
    })
  }

  private finishThinking(rid: string, out: PlusThinkingOutcome): void {
    const p = this.pendingThinking.get(rid)
    if (!p) return
    this.pendingThinking.delete(rid)
    window.clearTimeout(p.timer)
    p.resolve(out)
  }

  /**
   * `plus_thinking` 头帧：`ok: true` 且 `chunks === 0` 就直接是全文（放得下），否则记下分块数等 `plus_thinking_chunk`；
   * `ok: false` 带错误码（`not-found` / `too-large` / `invalid` / `error`）收口，界面据此显示提示或可重试。
   */
  private onThinking(f: Extract<WebServerFrame, { t: 'plus_thinking' }>): void {
    const p = this.pendingThinking.get(f.rid)
    if (!p) return
    if (!f.ok) {
      this.finishThinking(f.rid, { ok: false, error: f.error as PlusThinkingError, ...(f.message ? { message: f.message } : {}) })
      return
    }
    const chunks = Number.isInteger(f.chunks) && f.chunks > 0 ? f.chunks : 0
    if (chunks === 0) {
      this.finishThinking(f.rid, { ok: true, text: typeof f.text === 'string' ? f.text : '' })
      return
    }
    // 超长分块：只把分块数记下，等块帧收齐（同 rid）。
    this.pendingThinking.set(f.rid, { ...p, chunks })
  }

  /** `plus_thinking_chunk`：按 `i` 去重收块，收齐后按 i 升序拼成全文收口（乱序到达也能拼对）。 */
  private onThinkingChunk(f: Extract<WebServerFrame, { t: 'plus_thinking_chunk' }>): void {
    const p = this.pendingThinking.get(f.rid)
    if (!p || p.chunks <= 0) return
    if (!Number.isInteger(f.i) || f.i < 0 || f.i >= p.chunks) return
    if (p.got.has(f.i)) return
    if (typeof f.text !== 'string') return
    p.got.set(f.i, f.text)
    if (p.got.size < p.chunks) return
    let text = ''
    for (let i = 0; i < p.chunks; i++) text += p.got.get(i) ?? ''
    this.finishThinking(f.rid, { ok: true, text })
  }

  /** 在途的占位块拉取按失败收口（断线 / 重置 / 能力收回）。不弹 toast：展开的那一行自己显示「失败可重试」。 */
  private failPendingThinking(_message: string): void {
    if (!this.pendingThinking.size) return
    for (const rid of [...this.pendingThinking.keys()]) this.finishThinking(rid, { ok: false, error: 'failed' })
  }

  private readonly chatThinking = (sid: string, src: WebPartSrc, id: string): Promise<PlusThinkingOutcome> =>
    this.requestThinking(sid, src, id)

  /**
   * 在途会话动作的收口（断线 / 重置 / 能力收回）：一律按失败回执并弹可读提示，界面保持可重试。
   * 由 `clearChat` 调（`reset()` 经 `clearSnapshot` 到它），是这条路唯一的一处；
   * 失败提示由这里自己弹（`failPending` 的 `had` 不算它），所以收口没做时界面上没有任何可读反馈。
   */
  private failPendingChatActs(message: string): void {
    if (!this.pendingChatActs.size) return
    const pending = [...this.pendingChatActs.values()]
    this.pendingChatActs.clear()
    this.toastFn?.(message, false)
    for (const p of pending) p.resolve({ ok: false, error: 'error', message })
  }

  private clearRequests(): void {
    this.requestsSupported = false
    this.requestsRev = 0
    this.requestsLoaded = false
    this.requestEntries = []
  }

  private clearMembers(): void {
    this.membersSupported = false
    this.membersRev = 0
    this.membersLoaded = false
    this.memberEntries = []
    this.memberHistories = new Map()
  }

  private request(act: PlusActRequest): Promise<PlusActOutcome> {
    const sender = this.sender
    if (!sender) return this.fail(t('plusActDisconnected'))
    const rid = `pa_${Date.now().toString(36)}_${++this.actSeq}`
    return new Promise<PlusActOutcome>((resolve) => {
      this.pendingActs.set(rid, { resolve })
      let sent = false
      try {
        sent = sender({ t: 'plus_act', rid, act })
      } catch {
        sent = false
      }
      if (!sent) {
        this.pendingActs.delete(rid)
        const out: PlusActOutcome = { ok: false, message: t('plusActDisconnected') }
        this.toastFn?.(out.message ?? '', false)
        resolve(out)
      }
    })
  }

  private fail(message: string): Promise<PlusActOutcome> {
    const out: PlusActOutcome = { ok: false, message }
    this.toastFn?.(message, false)
    return Promise.resolve(out)
  }

  private failPending(message: string): void {
    const had =
      this.pendingActs.size > 0 ||
      this.pendingResolves.size > 0 ||
      this.pendingLaunches.size > 0 ||
      this.pendingModelActs.size > 0 ||
      this.pendingDisplayActs.size > 0 ||
      this.pendingUpdateActs.size > 0
    this.failPendingActs(message)
    this.failPendingReqs(message)
    this.failPendingModels()
    this.failPendingDisplay()
    this.failPendingUpdateActs(message)
    if (had) this.toastFn?.(message, false)
  }

  private failPendingActs(message: string): void {
    if (!this.pendingActs.size) return
    const pending = [...this.pendingActs.values()]
    this.pendingActs.clear()
    for (const p of pending) p.resolve({ ok: false, message })
  }

  private failPendingReqs(message: string): void {
    const pending = [...this.pendingResolves.values()]
    this.pendingResolves.clear()
    this.pendingLaunches.clear()
    for (const p of pending) p.resolve({ ok: false, message })
  }

  private failPendingModels(): void {
    const pending = [...this.pendingModelActs.values()]
    this.pendingModelActs.clear()
    for (const p of pending) p.resolve(false)
  }

  private failPendingDisplay(): void {
    if (!this.pendingDisplayActs.size) return
    const pending = [...this.pendingDisplayActs.values()]
    this.pendingDisplayActs.clear()
    for (const p of pending) p.resolve({ ok: false, message: t('plusActDisconnected') })
  }

  private failPendingUpdateActs(message: string): void {
    if (!this.pendingUpdateActs.size) return
    const pending = [...this.pendingUpdateActs.values()]
    this.pendingUpdateActs.clear()
    for (const p of pending) {
      window.clearTimeout(p.timer)
      p.resolve({ ok: false, message })
    }
  }

  private finish(p: PendingSnapshot): void {
    const cards = p.parts.flatMap((part) => part ?? [])
    // 分块数量对上了但总卡数不符：快照不完整，丢掉等下一份，不拿半份覆盖界面。
    if (cards.length !== p.total) {
      if (this.pending === p) this.pending = null
      return
    }
    this.rev = p.rev
    this.board = { projects: p.projects, cards, testGate: p.testGate }
    this.pending = null
    this.rebuild()
  }

  private buildSource(): PlusSource {
    const writable = this.supported && this.writable
    const members = this.supported && this.membersSupported
    const requests = this.supported && this.requestsSupported
    const models = this.supported && this.modelsSupported
    return {
      board: this.board ?? EMPTY_BOARD,
      act: writable ? this.act : READ_ONLY_ACT,
      requestsEnabled: requests,
      requests: requests ? this.requestEntries : [],
      reqAct: requests ? this.reqAct : this.readOnlyReqAct,
      members: members ? this.memberEntries.map(toPlusMember) : [],
      membersLoaded: members && this.membersLoaded,
      runtime: members
        ? new Map(this.memberEntries.map((m) => [m.id, runtimeOf(m)]))
        : new Map(),
      ...(members
        ? {
            memberHistories: this.memberHistories,
            loadMemberHistory: this.loadMemberHistory
          }
        : {}),
      mainSid: this.mainSid,
      mainTitle: this.mainTitle,
      closeoutLaunch: requests ? this.closeoutLaunch : () => false,
      ...(models ? { modelSettings: this.buildModelSource() } : {}),
      ...(this.supported && this.displaySupported && this.displayLoaded
        ? { display: { level: this.displayLevel, act: this.displayAct } }
        : {}),
      /* 老电脑端（caps 没 `guard`）或快照还没到：不给 `guardLevel`，界面按 `off` 算门（见 gateOptsOf）。 */
      ...(this.supported && this.guardSupported && this.guardLoaded ? { guardLevel: this.guardLevel } : {}),
      ...(this.supported && this.updateSupported ? { update: this.buildUpdateSource() } : {}),
      ...(this.supported && this.previewSupported ? { previews: { items: this.previewItems } } : {}),
      ...(this.supported && this.chatSupported
        ? { chatLive: this.chatLive, chatAct: this.chatAct, chatRewind: this.rewindSupported, chatReturned: this.onReturned }
        : {}),
      ...(this.supported && this.thinkingSupported ? { chatThinking: this.chatThinking } : {}),
      readOnly: !writable
    }
  }

  private buildUpdateSource(): PlusUpdateSource {
    return {
      version: this.updateVersion,
      installMode: this.updateInstallMode,
      state: this.updateState,
      acceptPreview: this.updateAcceptPreview,
      act: this.updateAct
    }
  }

  private buildModelSource(): PlusModelSource {
    return {
      providers: this.modelProviders,
      activeModelId: this.activeModelId,
      activeEffort: this.activeEffort,
      secretsAvailable: this.secretsAvailable,
      act: this.modelAct
    }
  }

  private rebuild(): void {
    this.source = this.supported ? this.buildSource() : undefined
    this.emit()
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

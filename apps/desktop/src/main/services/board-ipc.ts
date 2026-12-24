import { BrowserWindow, ipcMain } from 'electron'
import { boardCommentQueueState, onQueueChanged } from './board-comments-queue'
import { readCommitFiles, resolveCommitRef } from './board-commits'
import { listClosed, listTrash, reopenCard, restoreDiscarded } from './board-archive'
import { addComment, removeComment, setCommentBlocking, setCommentResolved } from './board-comment'
import { confirmBoardCorrection, listBoardCorrections } from './board-correction'
import { addDecision, removeDecision, setDecisionRejectReason, setDecisionStage, setDecisionStatus } from './board-decision'
import { ensureLoaded, getCard, getWriteFailure, isClosed, isDiscarded, listCards, reloadBoardFromDisk, setBoardWindow } from './board-store'
import { onWriteFailureChanged } from './board-write-state'
import { readBoardSettings, writeBoardSettings } from './board-settings'
import { addCommit, addCommitComment, removeCommit } from './board-commits'
import {
  confirmDraft,
  createCard,
  deleteCard,
  restoreColumn,
  saveDetail,
  setColumn,
  setColumnWithNote,
  updateCard
} from './board-card'
import { claimCardByHuman, unclaimCard } from './board-claim'
import { advanceCard, advancePreview } from './board-advance'
import { assignChild, setChildShelved, setChildState } from './board-child'
import { cardTestCommand, ensureTestCheck, getTestGateState } from './board-checks'
import { addFeature, removeFeature, setFeatureStatus, setFeatureText, toggleFeature } from './board-features'
import { getSession } from './chat-store'
import {
  queueBoardNotice,
  textAssignChild,
  textCardFields,
  textChildShelved,
  textChildState,
  textCommentAdded,
  textCommentBlocking,
  textCommentRemoved,
  textCommentResolved,
  textCommitAdded,
  textCommitComment,
  textCommitRemoved,
  textDecisionAdded,
  textDecisionRemoved,
  textDecisionStage,
  textDecisionRejectReason,
  textDiscarded,
  textReopened,
  textRestored,
  textConfirmDraft,
  textDecision,
  textMove,
  textMoveTo,
  textUnclaim
} from './board-notice'
import { launchCloseoutConversation } from './board-closeout-launch'
import { closeoutWithTestGate } from './board-closeout-run'
import {
  archiveProject,
  createProject,
  deleteProject,
  getProject,
  listProjects,
  unarchiveProject,
  updateProject
} from './board-project'
import {
  BOARD_COLUMN_ORDER,
  BOARD_HUMAN_CALLER,
  type BoardAdvancePreview,
  type BoardAdvanceResult,
  type BoardCard,
  type BoardCardCreate,
  type BoardCardDetailPatch,
  type BoardCardUpdate,
  type BoardCloseoutLaunchResult,
  type BoardCloseoutValues,
  type BoardColumn,
  type BoardCommentInput,
  type BoardCommitFile,
  type BoardCommitRef,
  type BoardDecision,
  type BoardDecisionInput,
  type BoardDecisionStatusInput,
  type BoardFeatureWriteAction,
  type BoardProject,
  type BoardProjectCreate,
  type BoardProjectDeleteMode,
  type BoardProjectUpdate,
  type BoardQueueState,
  type BoardReloadResult,
  type BoardSettings,
  type BoardTestGateState,
  type BoardWriteFailure,
  type BoardWriteResult
} from '../../shared/board-protocol'

/**
 * 看板 · IPC（`taskboard:*` 通道注册）。
 *
 * ## 为什么单独一个文件
 *
 * 从原 3451 行 `board.ts` 里按职责切出来的「通道」这一块。依赖方向单向：
 * **本文件 → 各业务模块 → `board-store`**，反向不成立。
 *
 * 这里**只做注册与转发**：不写校验、不改数据、不落盘。业务口径全在被调用的服务函数里——
 * 两份口径迟早漂，漂的方向是「某条通道放行了别的入口不放行的东西」。
 *
 * 唯一的例外是身份注入（见下），那是「这条通道代表谁」的一部分，不属于业务函数。
 */

/**
 * 看板读写 IPC（全局；持久化于 `~/.deva-plus/board.json`）。
 *
 * 前缀一律 `taskboard:`：`tasks:` 已被定时任务占满，两者**不能**合并到一个命名空间
 * （`tasks-types.ts` 头注释明确警告过复用「任务 / Task」词面的危害）。
 *
 * 命名照 `<域>:<动词>-<名词>`；首参 `_e`，其余参数平铺，不包成一个大对象
 * （与 `tasks:` 一致，preload 里逐条对应）。
 *
 * ## 这里所有写操作的身份恒为「人」
 *
 * 渲染层 IPC 只由用户在界面上点击触发，所以每条写都传 `BOARD_HUMAN_CALLER`。
 * **不要**在这里接收渲染层传来的 caller——那等于让渲染层自封身份。
 * AI 走的是 `board_*` 工具，那边由 `tools.ts` 从 `ToolContext` 构造 `{kind:'ai'}`。
 */
/**
 * 写成功后记一条「用户在界面上做了什么」的看板动作通知（#24）。
 *
 * **只在板上真变了之后才发**：`ok` 与 `write-failed` 都算（后者内存已改、只是盘没写成，
 * 同结项那段 `r.ok || r.reason === 'write-failed'` 的口径）；被 `invalid` / `stale` 拦下时
 * 板上零变化，发出去反而误导 AI「用户动了」。
 *
 * 没有 `sessionId`（卡没人管 / 会话已删）→ `queueBoardNotice` 自己返回 `false`，无副作用。
 *
 * 导出给手机端中转（`remote/web/board-act.ts`）复用：手机上的写操作走同一套「写成功才通知」口径。
 */
export function noticeAfter<T extends { ok: boolean; card?: BoardCard; reason?: string }>(
  r: T,
  build: (card: BoardCard) => { text: string; wake: boolean }
): T {
  const card = r.card
  const reason = r.reason
  if (card && (r.ok || reason === 'write-failed')) queueBoardNotice(card.sessionId, build(card))
  return r
}

/** 详情字段的中文名（`taskboard:update` / `save-detail` 的补丁里出现什么就报什么）。 */
export const FIELD_LABELS: Record<string, string> = {
  title: '标题',
  description: '描述',
  priority: '优先级',
  tags: '标签',
  kind: '类型',
  dueDate: '截止时间',
  projectId: '所属项目',
  column: '列',
  /* #29 功能点独立成字段：不加这一行，功能点写入口的通知文案里字段名会退回键名 `features`。 */
  features: '功能点',
  /*
   * #58 测试门字段：**不在本通道的可写范围里**（`taskboard:create` / `taskboard:update` 入口直接拒，
   * 见 `testGateFieldError()`）。保留标签只为拒绝消息里报中文名（报「测试命令」而不是键名 `testCommand`）。
   * 唯一写入口是 AI 工具 `board_set_test_command` → `board-checks.ts` 的 `setTestCommand`；界面只读展示。
   */
  testCommand: '测试命令',
  testTimeoutMs: '测试超时'
}

export function fieldLabels(patch: object | null | undefined): string[] {
  const p = (patch ?? {}) as Record<string, unknown>
  return Object.keys(p)
    .filter((k) => p[k] !== undefined)
    .map((k) => FIELD_LABELS[k] ?? k)
}

/** #58：测试门字段（本通道不可写，见下方 `testGateFieldError()`）。 */
const TEST_GATE_FIELDS = ['testCommand', 'testTimeoutMs'] as const

/**
 * #58：测试门字段（`testCommand` / `testTimeoutMs`）**只能由 AI 工具设置，界面只读**。
 *
 * 为什么在 IPC 层拒、而不是让 `updateCard` 自己忽略：
 *  - IPC 是「渲染层不可信」的边界（本文件头：身份一律当用户本人）。服务层保留这两个字段的写入能力，
 *    是给脚本 / 迁移这类主进程内部路径用的；能看到的只有主进程代码，不经过这条通道。所以这里拒掉，
 *    既守住了「界面只读」，又不用砍掉服务层能力。
 *  - 拒整次写、不静默忽略：静默丢字段会让用户以为改了（界面那边收 `ok: true` 却什么都没变），
 *    这种「看起来生效、其实没有」比报错更难查。渲染层真要改命令，正确路径是让 AI 调
 *    `board_set_test_command`（卡详情里那块只读展示带的说明也是这个口径）。
 *
 * 检查的是**键存在且非 undefined**：`{ testCommand: undefined }` 等价于没传（界面「只发改动字段」的
 * 补丁里可能带 undefined），不能因此误拒一次正常编辑。
 */
export function testGateFieldError(patch: object | null | undefined): { ok: false; reason: 'invalid'; message: string } | null {
  const p = (patch ?? {}) as Record<string, unknown>
  const hit = TEST_GATE_FIELDS.filter((k) => p[k] !== undefined)
  if (!hit.length) return null
  return {
    ok: false,
    reason: 'invalid',
    message:
      `${hit.map((k) => `「${FIELD_LABELS[k]}」`).join('、')}只能由 AI 通过 board_set_test_command 设置，` +
      '界面只读；本次写入已拒绝（卡的其它字段也没有改动）。'
  }
}

/**
 * 功能点写入口的分派（#29）。放在这里而不是塞进 IPC 回调里，是为了让 `registerBoardIpc`
 * 那一段保持「每条通道一行」的形状；同时让 `default` 分支能明确回一句 `invalid`。
 */
export function featureWrite(cardId: string, action: BoardFeatureWriteAction): BoardWriteResult<BoardCard> {
  switch (action?.action) {
    case 'add':
      return addFeature(cardId, action.text)
    case 'toggle':
      return toggleFeature(cardId, action.id)
    case 'remove':
      return removeFeature(cardId, action.id)
    case 'set-text':
      return setFeatureText(cardId, action.id, action.text)
    case 'set-status':
      return setFeatureStatus(cardId, action.id, action.status, action.dropReason)
    default:
      /*
       * 不静默返回 `ok`：渲染层与主进程版本不一致时（旧界面调新通道 / 新界面调旧通道），
       * 静默成功会让用户以为点了生效，而板上什么都没变。
       */
      return {
        ok: false,
        reason: 'invalid',
        message: `不认识的功能点操作：${String((action as { action?: unknown })?.action)}`
      }
  }
}

/**
 * `taskboard:child-state` 的分派（#36）。
 *
 * 参数形状按 `preload/index.ts` 的 `childState({ cardId, state? | shelved? })`。
 * `state`（做到哪）与 `shelved`（先不做）**只能给一个**：都缺或都给一律 `invalid`，不猜优先级
 * （与 `board_child_state` 工具同口径）。这里只管分派与参数形状，边界校验仍在 `board-child.ts`。
 */
export function childStateWrite(arg: unknown): BoardWriteResult<BoardCard> {
  const o = (arg ?? {}) as { cardId?: unknown; state?: unknown; shelved?: unknown }
  const cardId = typeof o.cardId === 'string' ? o.cardId.trim() : ''
  if (!cardId) return { ok: false, reason: 'invalid', message: '缺少 cardId' }
  const hasState = o.state !== undefined
  const hasShelved = o.shelved !== undefined
  if (!hasState && !hasShelved) {
    return {
      ok: false,
      reason: 'invalid',
      message: '要给 state（pending / doing / done / dropped）或 shelved（true / false）之一'
    }
  }
  if (hasState && hasShelved) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'state 与 shelved 只能给一个：state 是「做到哪」，shelved 是「先不做」，请分开调'
    }
  }
  if (hasShelved) {
    if (typeof o.shelved !== 'boolean') {
      return { ok: false, reason: 'invalid', message: `shelved 必须是 true 或 false，收到：${String(o.shelved)}` }
    }
    return setChildShelved(cardId, o.shelved)
  }
  const state = o.state
  if (state !== 'pending' && state !== 'doing' && state !== 'done' && state !== 'dropped') {
    return {
      ok: false,
      reason: 'invalid',
      message: `状态只能是 pending / doing / done / dropped 之一，收到：${String(state)}`
    }
  }
  return setChildState(cardId, state)
}

/**
 * `taskboard:assign-child` 的分派（#36）。
 *
 * `parentId` 省略 / `null` / 空串都表示**移出归类**；传了别的类型就拒绝，不猜。
 * 归类在写之前先取一份：通知文案要「挂到了哪个归类下」，而写成功后卡上只剩 id。
 *
 * `noop`：这次是幂等空操作（已在同一归类下，或独立卡再传移出）——服务层照旧返回 ok，
 * handler 据此**不发通知**（状态一个字没变，发了只会让 AI 以为用户又挂了一次）。
 */
export function assignChildWrite(arg: unknown): {
  r: BoardWriteResult<BoardCard>
  parent: BoardCard | null
  noop: boolean
} {
  const o = (arg ?? {}) as { cardId?: unknown; parentId?: unknown }
  const cardId = typeof o.cardId === 'string' ? o.cardId.trim() : ''
  if (!cardId) return { r: { ok: false, reason: 'invalid', message: '缺少 cardId' }, parent: null, noop: false }
  const raw = o.parentId
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return {
      r: { ok: false, reason: 'invalid', message: `parentId 必须是卡 id 或 null，收到：${String(raw)}` },
      parent: null,
      noop: false
    }
  }
  const pid = typeof raw === 'string' ? raw.trim() : ''
  const before = getCard(cardId)
  const parent = pid ? getCard(pid) : null
  const noop = !!before && (before.parentId ?? '') === pid
  return { r: assignChild(cardId, pid || null), parent, noop }
}

/**
 * 这次 `child-state` 调用是不是幂等空操作（同值改状态 / 重复搁置 / 重复解冻）。
 *
 * 必须在写之前调（读的是写前的卡）：空操作服务层照旧返回 ok，但 handler 不发通知——
 * 否则同值改一次状态就给 AI 起一轮，平白唤醒。老数据 `childState` 缺省视为 `pending`（协议口径）。
 */
export function childStateNoop(arg: unknown): boolean {
  const o = (arg ?? {}) as { cardId?: unknown; state?: unknown; shelved?: unknown }
  const cardId = typeof o.cardId === 'string' ? o.cardId.trim() : ''
  const before = cardId ? getCard(cardId) : null
  if (!before) return false
  if (typeof o.shelved === 'boolean') {
    const isShelved = typeof before.shelvedAt === 'number' && before.shelvedAt > 0
    return isShelved === o.shelved
  }
  if (typeof o.state === 'string') return (before.childState ?? 'pending') === o.state
  return false
}

/** 撤回认领时文案里的会话名（取不到就写「一个会话」，不把 uuid 甩给 AI）。 */
export function sessionTitle(sessionId: string): string {
  return getSession(sessionId)?.title?.trim() || '一个会话'
}

/**
 * 队列状态推送的取消订阅句柄（模块级：`registerBoardIpc` 可能被重复调用，
 * 每次调都要先撤掉上一次的订阅，否则同一个窗口会收到重复事件）。
 */
let queuePushOff: (() => void) | null = null

/**
 * 写盘失败状态推送的取消订阅句柄（#152，同 `queuePushOff`：重复调用 `registerBoardIpc` 时先撤旧的）。
 * 推 `taskboard:write-failure-changed`，载荷 = `BoardWriteFailure | null`（写成功 / 重新载入成功后为 null）。
 */
let writeFailurePushOff: (() => void) | null = null

export function registerBoardIpc(getWindow: () => BrowserWindow | null): void {
  setBoardWindow(getWindow)

  /*
   * 队列状态推送：`taskboard:queue-changed`，载荷 = `BoardQueueState` 全量快照，
   * 与 `taskboard:queue-state` 拉取到的**同一个形状**（`shared/board-protocol.ts` 的
   * `BoardQueueState`），界面订阅一次后不必再 5 秒轮询。
   *
   * 为什么不在 `taskboard:changed` 上加第三个参数：那条是「卡/项目变了」的广播，
   * 队列变化并不写盘、卡也没变，硬塞进去会让每个消费方为它多接一个参数；
   * 单独一条事件名，载荷直接复用现有快照类型，两边各不打扰。
   *
   * 合批窗口（`QUEUE_BROADCAST_DEBOUNCE_MS` = 60ms）在队列模块里，这里只发。
   */
  queuePushOff?.()
  queuePushOff = onQueueChanged((state) => {
    try {
      getWindow()?.webContents.send('taskboard:queue-changed', state)
    } catch {
      /* 窗口已销毁 / 正在关闭：广播失败不影响队列本身 */
    }
  })

  /*
   * 写盘失败状态推送（#152）：`taskboard:write-failure-changed`，载荷 = `BoardWriteFailure | null`。
   * 失败时推原因（冲突 / IO / 载入失败），写盘成功或「重新载入看板」成功后推 null 让界面收起提示。
   * 界面也可用 `taskboard:write-failure` 拉一次当前值（窗口晚于失败发生打开的场合）。
   */
  writeFailurePushOff?.()
  writeFailurePushOff = onWriteFailureChanged((state) => {
    try {
      getWindow()?.webContents.send('taskboard:write-failure-changed', state)
    } catch {
      /* 窗口已销毁 / 正在关闭：广播失败不影响写盘本身 */
    }
  })

  ipcMain.handle('taskboard:list', (): BoardCard[] => listCards())
  ipcMain.handle('taskboard:get', (_e, id: string): BoardCard | null => getCard(id))

  /*
   * #152：写盘失败状态的读取与「重新载入看板」出口。
   *
   * - `taskboard:write-failure`：最近一次写盘失败状态（无失败 / 已恢复时 null）；
   * - `taskboard:reload`：丢内存态、以盘上 board.json 为准重新载入（等价重启；冲突拒写后靠它恢复）。
   *
   * 两者都不写盘、不改盘上文件（重载只在文件损坏时按既有 quarantine 语义改名保留原文件）。
   */
  ipcMain.handle('taskboard:write-failure', (): BoardWriteFailure | null => getWriteFailure())
  ipcMain.handle('taskboard:reload', (): BoardReloadResult => reloadBoardFromDisk())

  /* ── 项目 CRUD 七个通道 ───────────────────────────────────────────────────────
   *
   * 通道名以 `preload/index.ts` 的声明为准（那边先落的、渲染层已经在调），
   * 参数形状逐条对应，不要自己发明。
   *
   * 为什么读也要走 IPC 而不让渲染层直接看广播：广播只在**写**之后发。
   * 应用启动时列表是空的，第一个 `listProjects` 必须能主动取到值。
   */
  ipcMain.handle('taskboard:projects', (_e, includeArchived: boolean): BoardProject[] =>
    listProjects(!!includeArchived)
  )
  ipcMain.handle('taskboard:project-get', (_e, id: string): BoardProject | null => getProject(id))
  ipcMain.handle('taskboard:project-create', (_e, input: BoardProjectCreate): BoardWriteResult<BoardProject> =>
    createProject(input)
  )
  ipcMain.handle(
    'taskboard:project-update',
    (_e, id: string, patch: BoardProjectUpdate): BoardWriteResult<BoardProject> => updateProject(id, patch)
  )
  ipcMain.handle('taskboard:project-archive', (_e, id: string): BoardWriteResult<BoardProject> =>
    archiveProject(id)
  )
  ipcMain.handle('taskboard:project-unarchive', (_e, id: string): BoardWriteResult<BoardProject> =>
    unarchiveProject(id)
  )
  /*
   * 删项目。第三个参数是「项目下那些卡怎么办」，**必须显式给**（有卡时）。
   * 返回里额外带 `moved`（迁卡明细），形状见 `deleteProject` 的注释——
   * 注意当前实现里 `seq` 全局唯一，`from === to`。
   */
  ipcMain.handle(
    'taskboard:project-delete',
    (
      _e,
      id: string,
      del?: BoardProjectDeleteMode
    ): BoardWriteResult<null> & { moved?: Array<{ id: string; from: number; to: number }> } =>
      deleteProject(id, del, BOARD_HUMAN_CALLER)
  )

  ipcMain.handle('taskboard:create', (_e, input: BoardCardCreate): BoardWriteResult<BoardCard> => {
    /* #58：界面不能在建卡时顺手配测试命令（唯一写入口是 AI 工具）。 */
    const denied = testGateFieldError(input)
    if (denied) return denied
    return createCard(input)
  })
  ipcMain.handle('taskboard:update', (_e, input: BoardCardUpdate): BoardWriteResult<BoardCard> => {
    /* #58：同上，界面不能经 update 改测试命令 / 超时（卡详情那块只读）。 */
    const denied = testGateFieldError(input)
    if (denied) return denied
    return noticeAfter(updateCard(input, BOARD_HUMAN_CALLER), (card) => ({ text: textCardFields(card, fieldLabels(input)), wake: false }))
  })
  ipcMain.handle('taskboard:remove', (_e, id: string): BoardWriteResult<null> => {
    /*
     * 删卡（移进回收站）返回的是 `card: null`，所以不能走 `noticeAfter`——先取一份删除前的卡面
     * 用来拼文案与找会话。写在**落盘之后**（`ok || write-failed` 同既有口径）：被 `invalid` 拦下
     * （已结项 / 已在回收站）时板上零变化，不发通知。
     */
    const before = getCard(id)
    const r = deleteCard(id, BOARD_HUMAN_CALLER)
    if (before && (r.ok || r.reason === 'write-failed')) {
      queueBoardNotice(before.sessionId, { text: textDiscarded(before), wake: true })
    }
    return r
  })
  ipcMain.handle('taskboard:confirm-draft', (_e, id: string): BoardWriteResult<BoardCard> =>
    noticeAfter(confirmDraft(id, BOARD_HUMAN_CALLER), (card) => ({ text: textConfirmDraft(card), wake: true }))
  )
  /*
   * 人工指派认领会话：`sessionId` 由界面从会话列表里选（**不是**主进程猜的）。
   * 身份恒为人类——认领只能由人指派或 AI 写入自动维护，没有第三条路。
   */
  ipcMain.handle(
    'taskboard:claim',
    (_e, cardId: string, sessionId: string, sessionName?: string): BoardWriteResult<BoardCard> =>
      claimCardByHuman(cardId, sessionId, sessionName, BOARD_HUMAN_CALLER)
  )
  /*
   * 撤回一条认领（界面「这个会话不用管了」）。走 IPC 时身份恒为人类。
   *
   * AI 侧也能撤回（见 `unclaimCard` 的权限说明），但那个入口**不在 IPC 里**
   * ——它属于工具面，这轮没有对应工具（AI 真要退出目前只能靠改认领的其它写入）。
   */
  ipcMain.handle(
    'taskboard:unclaim',
    (_e, cardId: string, sessionId: string): BoardWriteResult<BoardCard> =>
      noticeAfter(unclaimCard(cardId, sessionId, BOARD_HUMAN_CALLER), (card) => ({
        text: textUnclaim(card, sessionTitle(sessionId)),
        wake: false
      }))
  )
  ipcMain.handle(
    'taskboard:add-comment',
    (_e, cardId: string, input: BoardCommentInput): BoardWriteResult<BoardCard> =>
      noticeAfter(addComment(cardId, input, BOARD_HUMAN_CALLER), (card) => ({
        text: textCommentAdded(card, input.body),
        wake: true
      }))
  )
  /*
   * 删一条评论（人专用；AI 那边没有对应工具，见 `removeComment` 的权限说明）。
   *
   * 返回里带 `removed`：连同二级回复一起删时，界面能说清「删了几条」，
   * 而不是让用户数一遍才发现少了两条。
   */
  ipcMain.handle(
    'taskboard:remove-comment',
    (_e, cardId: string, commentId: string): BoardWriteResult<BoardCard> & { removed?: number } =>
      noticeAfter(removeComment(cardId, commentId, BOARD_HUMAN_CALLER), (card) => ({
        text: textCommentRemoved(card),
        wake: true
      }))
  )
  /*
   * 标记 / 取消标记某条一级评论「已解决」。
   *
   * 走 IPC 时身份恒为人类（`BOARD_HUMAN_CALLER`）：人能解任意评论，包括 AI 写的
   * 和别的成员的——「AI 标错了我来纠正」正是这个入口的用途。
   */
  ipcMain.handle(
    'taskboard:set-comment-resolved',
    (_e, cardId: string, commentId: string, resolved: boolean): BoardWriteResult<BoardCard> =>
      noticeAfter(setCommentResolved(cardId, commentId, resolved, BOARD_HUMAN_CALLER), (card) => ({
        text: textCommentResolved(card, resolved),
        wake: false
      }))
  )
  /*
   * 切换一条一级评论「待处理 / 记录」（#79）。**只有人能切**（`setCommentBlocking` 里 `requireHuman`）：
   * 待处理会挡「待澄清 → 澄清确认」的门，是人对「这条我要处理」的承诺，AI 没有对应工具。
   *
   * 与 `set-comment-resolved` 同形（同一 `noticeAfter`、同样 `wake:false`、同一个返回类型），
   * 界面拿到的拒绝原因与成功回执不需要两套处理。
   */
  ipcMain.handle(
    'taskboard:set-comment-blocking',
    (_e, cardId: string, commentId: string, blocking: boolean): BoardWriteResult<BoardCard> =>
      noticeAfter(setCommentBlocking(cardId, commentId, blocking, BOARD_HUMAN_CALLER), (card) => {
        /*
         * 文案取**写回后卡里那条评论**的值，不用 IPC 入参：入参可能被归一化
         * （`blocking === true`）或根本没落盘，用入参会让通知与界面上看到的相反。
         */
        const actual = card.comments.find((x) => x.id === commentId)?.blocking === true
        return { text: textCommentBlocking(card, actual), wake: false }
      })
  )
  ipcMain.handle(
    'taskboard:set-column',
    (_e, cardId: string, column: BoardColumn, dragged: boolean): BoardWriteResult<BoardCard> => {
      const from = getCard(cardId)?.column
      const fromIdx = from ? BOARD_COLUMN_ORDER.indexOf(from) : -1
      const toIdx = BOARD_COLUMN_ORDER.indexOf(column)
      /*
       * #51：所有**向前推进**统一走 `advanceCard`（逐门证据 + 一次落盘；证据不齐整体拒绝，
       * 返回的 message 已含每道门 ✓/✗、缺口事实与 `maxReachable`）。回退 / 取消 / 同列仍走
       * `setColumn`（旧调用口径）。
       */
      const r =
        from && fromIdx >= 0 && toIdx > fromIdx
          ? advanceCard(cardId, column, BOARD_HUMAN_CALLER, { dragged })
          : setColumn(cardId, column, dragged, BOARD_HUMAN_CALLER)
      return noticeAfter(r, (card) => ({
        text: from ? textMove(card, from, column) : textMoveTo(card, column),
        wake: false
      }))
    }
  )
  /*
   * 推进预检（#51，只读）：给界面列出当前卡的逐门证据、所有 `> 当前列` 的合法目标
   * （`targets`）与 `maxReachable`，不写盘、不出卡。与 `set-column` 拖动失败时的 message
   * 同口径（都来自 `board-gates.ts`）。
   */
  ipcMain.handle(
    'taskboard:advance-check',
    (_e, cardId: string, to?: BoardColumn): BoardAdvancePreview => advancePreview(cardId, to)
  )
  /*
   * 人类带缺口强推（#51）：界面先展示缺口、用户确认后再调这里。
   *
   * 与 `taskboard:set-column` 必须分开：普通拖动不允许带缺口，强推要显式表达「用户看过缺口
   * 仍然确认」，服务层 `advanceCard(force:true)` 会把这次缺口写进一条 `systemNote: 'advance-force'`
   * 的系统记录并一次性落盘。caller 恒为人类（`BOARD_HUMAN_CALLER`）。
   */
  ipcMain.handle(
    'taskboard:advance-force',
    (
      _e,
      cardId: string,
      column: BoardColumn,
      dragged = false
    ): BoardAdvanceResult => {
      const from = getCard(cardId)?.column
      const r = advanceCard(cardId, column, BOARD_HUMAN_CALLER, { dragged, force: true })
      return noticeAfter(r, (card) => ({
        text: from ? textMove(card, from, column) : textMoveTo(card, column),
        wake: false
      }))
    }
  )
  /*
   * 换列 + 记一条退回依据，**一次落盘、一次广播**。
   *
   * 为什么需要这条通道：界面上的「按建议退回」原先自己连调 `addComment` + `setColumn`，
   * 中间会落盘 + 广播一次，别的窗口会先看到「列没变但有依据」；顺序反过来又会留下
   * 「有依据但没退」的孤儿评论。合成到服务层就没有这个窗口。
   *
   * **只用于退回 / 取消方向**（#51）：向前目标会被 `setColumnWithNote` 直接拒绝（向前唯一入口是
   * `advanceCard`，逐门证据与里程碑在那里强制）；界面「按建议退回」只会传更靠前的列。
   *
   * **`caller` 必须显式传 `BOARD_HUMAN_CALLER`**，不能省略：
   * `isHuman(undefined) === false`（`board-store.ts` 的 `isHuman`），省了就会被当成 AI——
   * 退回依据会被记成 AI 写的，且调用方身份还会影响其他判定（如 AI 不能用「已取消」）。
   * 同口径见上面 `taskboard:set-column`：人操作通道一律显式传身份。
   *
   * `note` 的 `authorId` 由渲染层给（人名 / 本机用户），这里不代填——
   * 它是「谁写的这条依据」，只有渲染层知道当时是谁点的。
   */
  ipcMain.handle(
    'taskboard:set-column-with-note',
    (
      _e,
      cardId: string,
      column: BoardColumn,
      note: { authorId: string; authorName: string; body: string }
    ): BoardWriteResult<BoardCard> => {
      const from = getCard(cardId)?.column
      const r = setColumnWithNote(cardId, column, note, BOARD_HUMAN_CALLER)
      return noticeAfter(r, (card) => ({
        text: from ? textMove(card, from, column) : textMoveTo(card, column),
        wake: false
      }))
    }
  )
  /*
   * 撤销一次「推进到下一列」：还原列 / 进列时刻 / 待确认标记。
   * `expectColumn` 是竞态安全阀 —— 期间用户若又动过这张卡，当前列就对不上，直接拒绝
   * （见 `restoreColumn` 的注释）。只在渲染层的「撤销」toast 上用。
   */
  ipcMain.handle(
    'taskboard:restore-column',
    (
      _e,
      cardId: string,
      snapshot: { column: BoardColumn; enteredColumnAt?: number; dragged?: boolean },
      expectColumn?: BoardColumn
    ): BoardWriteResult<BoardCard> =>
      noticeAfter(restoreColumn(cardId, snapshot, expectColumn), (card) => ({
        text: textMoveTo(card, snapshot.column),
        wake: false
      }))
  )
  ipcMain.handle(
    'taskboard:add-decision',
    (_e, cardId: string, input: BoardDecisionInput): BoardWriteResult<BoardCard> =>
      noticeAfter(addDecision(cardId, input, BOARD_HUMAN_CALLER), (card) => ({
        text: textDecisionAdded(card, input.conclusion),
        wake: true
      }))
  )
  ipcMain.handle(
    'taskboard:set-decision-status',
    (_e, cardId: string, decisionId: string, input: BoardDecisionStatusInput): BoardWriteResult<BoardCard> =>
      noticeAfter(setDecisionStatus(cardId, decisionId, input, BOARD_HUMAN_CALLER), (card) => {
        const d = card.decisions?.find((x) => x.id === decisionId)
        return { text: textDecision(card, input.status === 'confirmed', d?.conclusion ?? ''), wake: true }
      })
  )
  /*
   * 给一条已被驳回的决策补 / 改「驳回理由」（复盘时补「当时为什么否掉」）。
   *
   * `wake:false`：改一句理由不值得起一轮，下次用户输入时由 takeNotices 一并带进去即可。
   */
  ipcMain.handle(
    'taskboard:set-decision-reject-reason',
    (_e, cardId: string, decisionId: string, rejectReason: string): BoardWriteResult<BoardCard> =>
      noticeAfter(setDecisionRejectReason(cardId, decisionId, rejectReason, BOARD_HUMAN_CALLER), (card) => {
        const d = card.decisions?.find((x) => x.id === decisionId)
        return { text: textDecisionRejectReason(card, d?.conclusion ?? ''), wake: false }
      })
  )
  ipcMain.handle(
    'taskboard:set-decision-stage',
    (_e, cardId: string, decisionId: string, stage: BoardDecision['stage']): BoardWriteResult<BoardCard> =>
      noticeAfter(setDecisionStage(cardId, decisionId, stage), (card) => ({
        text: textDecisionStage(card, stage),
        wake: true
      }))
  )
  ipcMain.handle(
    'taskboard:remove-decision',
    (_e, cardId: string, decisionId: string): BoardWriteResult<BoardCard> =>
      noticeAfter(removeDecision(cardId, decisionId, BOARD_HUMAN_CALLER), (card) => ({
        text: textDecisionRemoved(card),
        wake: true
      }))
  )
  ipcMain.handle(
    'taskboard:add-commit',
    (_e, cardId: string, commit: BoardCommitRef): BoardWriteResult<BoardCard> | Promise<BoardWriteResult<BoardCard>> => {
      /*
       * #58 测试门：人类手动挂提交也走同一道门（与 AI 的 `board_link_commit` 对齐）。卡上配了测试
       * 命令时由服务层自动在当前 HEAD 跑一次，未通过则拒绝；未配命令 / 已结项 / 回收站 / 卡不存在
       * 交给 `addCommit` 给出原本的拒绝原因，不在这里抢话。
       *
       * **未配命令的卡走同步快路径**：既有判据与调用点按同步取返回值断言 `r.ok`（人挂提交不配
       * 测试命令时不应被迫改成异步）；只有真要自动跑测试时才返回 Promise。
       */
      ensureLoaded()
      const card = getCard(cardId)
      const needsTestRun = !!card && cardTestCommand(card) !== null && !isClosed(card) && !isDiscarded(card)
      if (!needsTestRun) {
        return noticeAfter(addCommit(cardId, commit), (c) => ({
          text: textCommitAdded(c, commit.sha),
          wake: true
        }))
      }
      return (async (): Promise<BoardWriteResult<BoardCard>> => {
        const gate = await ensureTestCheck(cardId)
        if (!gate.ok) {
          return {
            ok: false,
            reason: 'invalid',
            message: gate.message ?? '测试门未通过，提交没有挂到卡上',
            card
          }
        }
        return noticeAfter(addCommit(cardId, commit), (c) => ({
          text: textCommitAdded(c, commit.sha),
          wake: true
        }))
      })()
    }
  )
  ipcMain.handle(
    'taskboard:remove-commit',
    (_e, cardId: string, sha: string): BoardWriteResult<BoardCard> =>
      noticeAfter(removeCommit(cardId, sha), (card) => ({
        text: textCommitRemoved(card, sha),
        wake: true
      }))
  )
  /*
   * 提交评论：**第 4 个参数是可选的 `parentId`**（二级回复）。
   * 三个参数的既有调用点不受影响（渲染层的一级评论就是这么调的）。
   *
   * 为什么不新增一条 `addCommitReply` 通道：前端 `commitReplyChannel()` 要的是
   * 「回复某人」这个能力，而回复与评论在本函数里是同一段逻辑（`parentId` 走不走区别而已）。
   * 两条通道会变成两个 handler、两处权限与校验，将来必然分叉。
   */
  ipcMain.handle(
    'taskboard:add-commit-comment',
    (_e, cardId: string, sha: string, body: string, parentId?: string): BoardWriteResult<BoardCard> =>
      noticeAfter(addCommitComment(cardId, sha, body, BOARD_HUMAN_CALLER.name, parentId), (card) => ({
        text: textCommitComment(card, sha, body),
        wake: true
      }))
  )
  ipcMain.handle(
    'taskboard:correction-confirm',
    (_e, proposalId: string) => confirmBoardCorrection(proposalId)
  )
  ipcMain.handle(
    'taskboard:correction-list',
    (_e, sessionId: string) => listBoardCorrections(sessionId)
  )
  /*
   * 结项（测试门 → 结项门 → 4 项落盘 → 结项回流）整段在 `board-closeout-run.ts` 的
   * `closeoutWithTestGate` 里：手机端 `plus_act` 的 `closeout` 走同一份，免得两条通道
   * 漏掉测试门预跑。这里只做转交。
   */
  ipcMain.handle(
    'taskboard:closeout',
    async (_e, cardId: string, values: BoardCloseoutValues): Promise<BoardWriteResult<BoardCard>> =>
      closeoutWithTestGate(cardId, values)
  )
  /*
   * #58 测试门只读视图：给详情页展示卡上的测试命令、最近一次检查结果与当前判定（含过期 / 未跑过）。
   * **只读**——不运行测试、不写卡；运行与写结果只在挂提交 / 结项的服务层入口里做。
   */
  ipcMain.handle(
    'taskboard:test-gate-state',
    (_e, cardId: string): BoardTestGateState | null => getTestGateState(cardId)
  )
  /*
   * 「结项」按钮 → 打开这张卡的结项对话（不再有全屏结项页 / AI 候选通道）。
   *
   * 逻辑与「结项由会话内 AI 调工具出卡、人确认后写板」的方向一致：本通道**不产候选、不写板**，
   * 只负责把用户送到一个会话，让会话里的 AI 用 `board_get` 读卡、`board_propose_closeout` 出结项卡。
   *
   * - 卡有 `sessionId` 且会话还在 → 就往那个会话投一条 `enqueueNotice(wake:true)`，由它起一轮；
   * - 无会话（或会话已删）→ **新建一个会话**（标题「结项 #N 标题」，模型取卡来源会话 / 全局默认），
   *   建好后同样投通知起一轮。
   *
   * 返回 `{ ok:true, sessionId }`，前端据此切到该会话；失败返回 `{ ok:false, reason }`。
   * 业务实现在 `board-closeout-launch.ts`（`board-ipc.ts` 只做转交，同既有硬约定）。
   */
  ipcMain.handle(
    'taskboard:launch-closeout',
    (_e, cardId: string): BoardCloseoutLaunchResult => launchCloseoutConversation(cardId)
  )
  /*
   * 回收站与归档四条。实现都在 `board-archive.ts`（原 `board.ts` 已超 800 行硬线，
   * 这一整块搬了出去）；这里只做通道注册。
   *
   * 全部只读或走 `persist()`，没有绕过原子写的地方。
   */
  ipcMain.handle('taskboard:trash', (): BoardCard[] => listTrash())
  ipcMain.handle('taskboard:restore-discarded', (_e, id: string): BoardWriteResult<BoardCard> =>
    noticeAfter(restoreDiscarded(id), (card) => ({ text: textRestored(card), wake: true }))
  )
  ipcMain.handle('taskboard:closed', (): BoardCard[] => listClosed())
  ipcMain.handle('taskboard:reopen', (_e, id: string): BoardWriteResult<BoardCard> =>
    noticeAfter(reopenCard(id), (card) => ({ text: textReopened(card), wake: true }))
  )
  ipcMain.handle('taskboard:get-settings', (): BoardSettings => readBoardSettings())
  ipcMain.handle('taskboard:set-settings', (_e, patch: Partial<BoardSettings>): BoardWriteResult<BoardSettings> =>
    writeBoardSettings(patch)
  )
  /*
   * 下面三条依赖 git（不碰 board.json）：
   *  - `save-detail` 转给 `saveDetail`（就是 updateCard 的子集）；
   *  - `resolve-commit` / `commit-files` 交给 board-commits.ts（只读查询，结果不落盘）。
   *
   * `resolve-commit` 与 `commit-files` 是**只读**的，但走 IPC 仍要 `assertInside` 那类校验——
   * 由 board-commits.ts 内部限制在 `fs-guard` 的受信根内，不接受渲染层传路径。
   */
  ipcMain.handle(
    'taskboard:save-detail',
    (_e, cardId: string, patch: BoardCardDetailPatch): BoardWriteResult<BoardCard> =>
      noticeAfter(saveDetail(cardId, patch), (card) => ({ text: textCardFields(card, fieldLabels(patch)), wake: false }))
  )
  /*
   * 功能点的**局部**写入口（#29）。五件事都走这一条通道、按 `id` 定位：
   * 新增 / 勾选 / 删除 / 改文本 / 改状态（含「不做」+ 原因）。
   *
   * 为什么不复用 `taskboard:save-detail`：那是「详情表单整段存」，一次覆盖全部功能点，
   * 两个人各改一条时后保存的把先保存的抹掉。这里每一条只动数组里的一个元素。
   *
   * `wake: true`：功能点变了 AI 下次读卡看到的内容就变了（与「人在卡上写评论」同一档）。
   */
  ipcMain.handle(
    'taskboard:feature-write',
    (_e, cardId: string, action: BoardFeatureWriteAction): BoardWriteResult<BoardCard> =>
      noticeAfter(featureWrite(cardId, action), (card) => ({
        text: textCardFields(card, [FIELD_LABELS.features]),
        wake: true
      }))
  )
  /*
   * 工作项状态 / 搁置与改归属（#36 的两条人工写通道）。
   *
   * 身份恒为人类：服务层不接 caller、只记认领来源，**不接受渲染层传的 caller**。
   * 文案与 wake 档：改状态 `wake:true`（进度变了，AI 读卡会看到，归类聚合也依赖它）；
   * 搁置 / 解冻与改归属 `wake:false`（同「先不做」与字段编辑，不值得为它起一轮）。
   */
  ipcMain.handle('taskboard:child-state', (_e, arg: unknown): BoardWriteResult<BoardCard> => {
    /* 先判空操作（读写前的卡），再写：同值改状态 / 重复搁置解冻不发通知，也不唤醒 AI。 */
    const noop = childStateNoop(arg)
    const r = childStateWrite(arg)
    if (!r.ok || noop) return r
    const shelved = (arg as { shelved?: unknown } | null | undefined)?.shelved
    return noticeAfter(r, (card) =>
      typeof shelved === 'boolean'
        ? { text: textChildShelved(card, shelved), wake: false }
        : { text: textChildState(card, String((arg as { state?: unknown } | null | undefined)?.state ?? '')), wake: true }
    )
  })
  ipcMain.handle('taskboard:assign-child', (_e, arg: unknown): BoardWriteResult<BoardCard> => {
    const { r, parent, noop } = assignChildWrite(arg)
    /* 幂等空操作（同父重复挂 / 独立卡再传移出）不发通知：卡上一个字没变。 */
    if (!r.ok || noop) return r
    return noticeAfter(r, (card) => ({
      text: textAssignChild(card, parent ? { seq: parent.seq, title: parent.title } : null),
      wake: false
    }))
  })
  ipcMain.handle(
    'taskboard:resolve-commit',
    (_e, shaPrefix: string): Promise<BoardCommitRef | null> => resolveCommitRef(shaPrefix)
  )
  ipcMain.handle(
    'taskboard:commit-files',
    (_e, sha: string): Promise<BoardCommitFile[]> => readCommitFiles(sha)
  )
  /*
   * 队列状态快照（界面据此在卡上显示「有评论在等 AI 处理」的橙/红点）。
   *
   * **为什么不复用 `taskboard:changed` 广播**：那个只在 `persist()` 时发（卡数据变更），
   * 队列进出不触发它。为它再补一条广播要绕一次 `board ↔ queue` 的循环依赖，而判「卡住」
   * 的粒度本来就是 30 秒窗口——**界面 5 秒轮询一次足够**（用户定的方案 A）。
   */
  ipcMain.handle('taskboard:queue-state', (): BoardQueueState => boardCommentQueueState())
}

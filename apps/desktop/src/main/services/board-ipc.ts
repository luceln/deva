import { BrowserWindow, ipcMain } from 'electron'
import { boardCommentQueueState } from './board-comments-queue'
import { readCommitFiles, resolveCommitRef } from './board-commits'
import { listClosed, listTrash, purgeCard, reopenCard, restoreDiscarded } from './board-archive'
import { addComment, removeComment, setCommentResolved } from './board-comment'
import { addDecision, removeDecision, setDecisionStage, setDecisionStatus } from './board-decision'
import { getCard, listCards, listCardsPaged, rollbackSuggestion, setBoardWindow } from './board-store'
import { readBoardSettings, writeBoardSettings } from './board-settings'
import { addCommit, addCommitComment, removeCommit } from './board-commits'
import {
  closeoutCard,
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
  BOARD_HUMAN_CALLER,
  type BoardCard,
  type BoardCardCreate,
  type BoardCardDetailPatch,
  type BoardCardUpdate,
  type BoardCloseoutValues,
  type BoardColumn,
  type BoardCommentInput,
  type BoardCommitFile,
  type BoardCommitRef,
  type BoardDecision,
  type BoardDecisionInput,
  type BoardDecisionStatusInput,
  type BoardListQuery,
  type BoardListResult,
  type BoardProject,
  type BoardProjectCreate,
  type BoardProjectDeleteMode,
  type BoardProjectUpdate,
  type BoardQueueState,
  type BoardRollbackSuggestion,
  type BoardSettings,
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
export function registerBoardIpc(getWindow: () => BrowserWindow | null): void {
  setBoardWindow(getWindow)

  ipcMain.handle('taskboard:list', (_e, q?: BoardListQuery): BoardCard[] | BoardListResult =>
    q ? listCardsPaged(q) : listCards()
  )
  ipcMain.handle('taskboard:get', (_e, id: string): BoardCard | null => getCard(id))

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

  ipcMain.handle('taskboard:create', (_e, input: BoardCardCreate): BoardWriteResult<BoardCard> =>
    createCard(input)
  )
  ipcMain.handle('taskboard:update', (_e, input: BoardCardUpdate): BoardWriteResult<BoardCard> =>
    updateCard(input)
  )
  ipcMain.handle('taskboard:remove', (_e, id: string): BoardWriteResult<null> =>
    deleteCard(id, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle('taskboard:confirm-draft', (_e, id: string): BoardWriteResult<BoardCard> =>
    confirmDraft(id, BOARD_HUMAN_CALLER)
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
      unclaimCard(cardId, sessionId, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-comment',
    (_e, cardId: string, input: BoardCommentInput): BoardWriteResult<BoardCard> =>
      addComment(cardId, input, BOARD_HUMAN_CALLER)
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
      removeComment(cardId, commentId, BOARD_HUMAN_CALLER)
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
      setCommentResolved(cardId, commentId, resolved, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-column',
    (_e, cardId: string, column: BoardColumn, dragged: boolean): BoardWriteResult<BoardCard> =>
      setColumn(cardId, column, dragged, BOARD_HUMAN_CALLER)
  )
  /*
   * 换列 + 记一条退回依据，**一次落盘、一次广播**。
   *
   * 为什么需要这条通道：界面上的「按建议退回」原先自己连调 `addComment` + `setColumn`，
   * 中间会落盘 + 广播一次，别的窗口会先看到「列没变但有依据」；顺序反过来又会留下
   * 「有依据但没退」的孤儿评论。合成到服务层就没有这个窗口。
   *
   * **`caller` 必须显式传 `BOARD_HUMAN_CALLER`**，不能省略：
   * `isHuman(undefined) === false`（`board-store.ts` 的 `isHuman`），省了就会被当成 AI——
   * 于是 `setColumnWithNote` 里那条「AI 往前只能推一格」的 `forbidden` 会误拦
   * **人的**退回操作，而且消息还说「AI 往前只能推一格」，用户会莫名其妙。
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
    ): BoardWriteResult<BoardCard> => setColumnWithNote(cardId, column, note, BOARD_HUMAN_CALLER)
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
    ): BoardWriteResult<BoardCard> => restoreColumn(cardId, snapshot, expectColumn)
  )
  ipcMain.handle(
    'taskboard:add-decision',
    (_e, cardId: string, input: BoardDecisionInput): BoardWriteResult<BoardCard> =>
      addDecision(cardId, input, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-decision-status',
    (_e, cardId: string, decisionId: string, input: BoardDecisionStatusInput): BoardWriteResult<BoardCard> =>
      setDecisionStatus(cardId, decisionId, input, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-decision-stage',
    (_e, cardId: string, decisionId: string, stage: BoardDecision['stage']): BoardWriteResult<BoardCard> =>
      setDecisionStage(cardId, decisionId, stage)
  )
  ipcMain.handle(
    'taskboard:remove-decision',
    (_e, cardId: string, decisionId: string): BoardWriteResult<BoardCard> =>
      removeDecision(cardId, decisionId, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-commit',
    (_e, cardId: string, commit: BoardCommitRef): BoardWriteResult<BoardCard> => addCommit(cardId, commit)
  )
  ipcMain.handle('taskboard:remove-commit', (_e, cardId: string, sha: string): BoardWriteResult<BoardCard> =>
    removeCommit(cardId, sha)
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
      addCommitComment(cardId, sha, body, BOARD_HUMAN_CALLER.name, parentId)
  )
  ipcMain.handle(
    'taskboard:closeout',
    (_e, cardId: string, values: BoardCloseoutValues): BoardWriteResult<BoardCard> => closeoutCard(cardId, values)
  )
  /*
   * 回收站与归档四条。实现都在 `board-archive.ts`（原 `board.ts` 已超 800 行硬线，
   * 这一整块搬了出去）；这里只做通道注册。
   *
   * 全部只读或走 `persist()`，没有绕过原子写的地方。
   */
  ipcMain.handle('taskboard:trash', (): BoardCard[] => listTrash())
  ipcMain.handle('taskboard:restore-discarded', (_e, id: string): BoardWriteResult<BoardCard> => restoreDiscarded(id))
  ipcMain.handle('taskboard:closed', (): BoardCard[] => listClosed())
  ipcMain.handle('taskboard:reopen', (_e, id: string): BoardWriteResult<BoardCard> => reopenCard(id))
  /*
   * 永久删除（§13-T11）。`remove` 只软删，这条才是真删。
   * 只有人能做（同 `deleteCard`）；只放行「回收站里」或「已结项」的卡，正常在看的卡拒绝——
   * 不能让 purge 成为绕过软删语义的删除路径。实现见 `board-archive.ts` 的 `purgeCard`。
   */
  ipcMain.handle('taskboard:purge-card', (_e, id: string): BoardWriteResult<null> =>
    purgeCard(id, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle('taskboard:get-settings', (): BoardSettings => readBoardSettings())
  /*
   * 回退建议（只读）：某张卡的决策失效后建议退回哪一列 + 依据是哪些决策。
   * 不改卡、不写盘、不广播。规则见 `rollbackSuggestion` 的注释。
   */
  ipcMain.handle('taskboard:rollback-suggestion', (_e, cardId: string): BoardRollbackSuggestion =>
    rollbackSuggestion(cardId)
  )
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
    (_e, cardId: string, patch: BoardCardDetailPatch): BoardWriteResult<BoardCard> => saveDetail(cardId, patch)
  )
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

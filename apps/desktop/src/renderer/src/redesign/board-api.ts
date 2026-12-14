/**
 * 看板 API 入口 + 渲染层用的类型转发。
 *
 * ## 这个文件为什么还在（原计划是删掉）
 *
 * 它最早是**临时垫片**：界面先行、`preload` 还没提供看板方法时，在这里把缺的方法声明出来，
 * 让界面能编译。文件头写着「三者到位后删掉本文件，把 `boardApi()` 换回 `window.deva.board`」。
 *
 * W6/W7 后 preload 已就绪，垫片的方法声明已经全部删掉（真源是 `preload/index.ts` 的 `board`）。
 * 但文件本身留下来，只做两件仍有价值的事：
 *
 * 1. **`boardApi()` 一个入口**。26 处调用点不必改写成 `window.deva.board`；
 *    更重要的是预览态（`vite`，无 Electron）由 `dev-mock/install.ts` 往 `window.deva` 挂假桥，
 *    只有一个入口才保证「真机 / 预览取同一个对象」这件事只在一处判断。
 * 2. **类型从协议转发**，组件不直接跨三层目录 import `shared/`。
 *
 * ## 类型唯一来源是协议
 *
 * `BoardCard` / `BoardDecision` / `BoardSettings` / `BoardCloseoutValues` / `BoardWriteResult`
 * 全部定义在 `shared/board-protocol.ts`。本文件**不再自持任何类型定义**——
 * 曾经自持的形状（`BoardCardFull` / `BoardCardDetailFields` / `BoardPendingWriteResult`）
 * 在协议补齐后逐字重复，各自留一份的后果是改一处忘另一处。
 */
import type { DevaApi } from '../../../preload'
import type {
  BoardCard,
  BoardCardDetailPatch,
  BoardCloseoutValues,
  BoardCommitComment,
  BoardCommitFile,
  BoardCommitRef,
  BoardDecision,
  BoardDecisionInput,
  BoardDiffLine,
  BoardFeaturePoint,
  BoardFeatureStatus,
  BoardFeatureWriteAction,
  BoardPriority,
  BoardQueueState,
  BoardSettings,
  BoardTargetSnapshot
} from '../../../shared/board-protocol'

/* ══════════════════════ 类型转发 ══════════════════════
 *
 * `export type { … } from` 只导出、不把名字带进本文件作用域，所以下面用到
 * `BoardCard` 这类名字时另有一条 `import type`（上面）。两条都要写。
 */
export type {
  BoardCloseoutValues,
  BoardCommitComment,
  BoardCommitFile,
  BoardCommitRef,
  BoardDecision,
  BoardDecisionInput,
  BoardDiffLine,
  BoardFeaturePoint,
  BoardFeatureStatus,
  BoardFeatureWriteAction,
  BoardPriority,
  BoardTargetSnapshot
}

/**
 * 卡「详情」那组字段（描述 / 优先级 / 标签）。
 *
 * 现在就是协议里的 `BoardCardDetailPatch`（`commits` / `sessionId` 那些不归它管），
 * 保留这个别名是因为 5 处 import 用的都是这个名字。
 */
export type BoardCardDetailFields = BoardCardDetailPatch

/**
 * 卡。**就是协议里那个 `BoardCard`**，没有第二个形状。
 *
 * 曾经叫 `BoardCardFull = BoardCard & BoardCardDetailFields`（详情字段在渲染层自持）；
 * 协议补上这些字段后别名只剩历史意义，保留是为了不动 6 处 import 与 22 处 `BoardCard` 引用。
 */
export type BoardCardFull = BoardCard

/** 看板设置。定义在协议里，这里只转发。 */
export type BoardSettingsValue = BoardSettings

/*
 * `BoardQueueState` 由协议定义（`shared/board-protocol.ts`），这里只转发。
 *
 * **不要在这里再写一份**：主进程的 `boardCommentQueueState()` 返回的就是协议那个类型，
 * 两边各写一份必然漂移（曾经写过 `{cards:[{cardId,comments,since}]}`，与实际实现的
 * `{entries:[{sessionId,cardId,comments,dueAt}]}` 差了三处：外层键、会话字段、时间语义）。
 */
export type { BoardQueueState } from '../../../shared/board-protocol'

/**
 * 取看板 API。**所有看板调用都走这里**，不直接写 `window.deva.board`。
 *
 * W7 起后端（`preload/index.ts` 的 `board` 命名空间）已就绪：
 * `DevaApi['board']` 就是完整形状，缺方法会在编译期报错，运行时不再有垫片。
 *
 * 为什么不绕开它直接写 `window.deva.board`：26 处调用点已经都走这里，
 * 改回去是纯 diff 无收益；且预览态靠 `dev-mock/install.ts` 往 `window.deva` 挂假桥，
 * 单一入口才能保证「真机 / 预览取同一个对象」只在一处判断。
 */
export function boardApi(): DevaApi['board'] {
  return window.deva.board
}

/* ══════════════════════ #57 误挂纠正 ══════════════════════
 *
 * AI 通过 `board_propose_correction` 提议「把某张卡上的几条记录迁到另一张卡」，提议只活在主进程
 * 内存里（`main/services/board-correction.ts`），**不改 board.json**。界面在这里列出来、由用户点确认。
 *
 * ## 为什么这几个类型写在本文件、而不是从 shared 转发
 *
 * `preload/index.ts` 给 `correctionList` / `correctionConfirm` 的返回类型是 `unknown[]` / `unknown`
 * （主进程那侧的形状还没提到共享协议）。渲染层不能 import `main/`，所以在这里**照主进程的形状
 * 先本地声明一份**：唯一真源是 `main/services/board-correction.ts` 的 `BoardCorrectionProposal` /
 * `ConfirmCorrectionResult`。等协议补齐后再像上面那批一样改成 `export type { … } from`。
 *
 * `source` / `target` 用的是协议里的 `BoardTargetSnapshot`（**只有身份字段：cardId / revision 等，
 * 没有 seq / 标题**）——所以卡片标题、记录摘要要另外按 cardId 去 `get()` 卡来查，不能指望提议自带。
 */
export type BoardCorrectionKind = 'comment' | 'decision' | 'verification' | 'milestone' | 'commit'

export interface BoardCorrectionRecordRef {
  kind: BoardCorrectionKind
  /** 记录 id（评论 / 决策 / 验收 / 里程碑用 id；提交用 sha）。 */
  recordId: string
}

export interface BoardCorrectionProposal {
  proposalId: string
  sessionId: string
  createdAt: number
  reason?: string
  source: BoardTargetSnapshot
  target: BoardTargetSnapshot
  records: BoardCorrectionRecordRef[]
  appliedAt?: number
}

/** 确认结果（服务层复核 revision 后原子迁移；失败给出人话 `message` 与原因码）。 */
export interface BoardCorrectionConfirmResult {
  ok: boolean
  reason?: 'not-found' | 'stale' | 'invalid' | 'write-failed'
  message: string
}

/** 列出某会话待确认的纠正提议（只读，不写板）。 */
export function listBoardCorrections(sessionId: string): Promise<BoardCorrectionProposal[]> {
  return boardApi().correctionList(sessionId) as Promise<BoardCorrectionProposal[]>
}

/** 用户确认后执行迁移：服务层复核 source / target revision，原子搬运并追加审计评论（按 proposalId 幂等）。 */
export function confirmBoardCorrection(proposalId: string): Promise<BoardCorrectionConfirmResult> {
  return boardApi().correctionConfirm(proposalId) as Promise<BoardCorrectionConfirmResult>
}

/* ══════════════════════ 预览期专用通道（仅 dev-mock 有实现） ══════════════════════
 *
 * 这里**只剩 `resetToSeed`**：它是预览态专用的调试功能（清 localStorage 键 + 各状态回种子），
 * 真机本来就不该有实现——调它走 `notImplemented`（reject），界面据此提示「仅预览可用」。
 *
 * 归档 / 回收站那四个方法（`listTrash` / `listClosed` / `reopen` / `restoreDiscarded`）
 * 原本也挂在这里，**后端 M1 补齐后已全部搬回 preload 的 `board` 命名空间**，调用点改走
 * `boardApi()`，不再经过本接口。
 */
export interface BoardMockApi {
  /**
   * 重置为种子数据（清 localStorage 键 + 各状态回种子 + 广播）。
   * **仅预览态 mock 实现**：真机调它会走 `notImplemented`（reject），界面据此提示「仅预览可用」。
   */
  resetToSeed: () => Promise<{ ok: boolean }>
}

/**
 * 「回复某条**提交**评论」这条通道的形状。
 *
 * **单独一个类型、不进 `BoardMockApi`**：`BoardMockApi` 那一组是「归档视图要用的、
 * 调不到会 reject」的通道；这一条要问的是**有没有**（没有就不渲染按钮）。
 * 塞进同一组会让 `boardMockApi()` 的 fail-fast 语义和它混在一起。
 */
export interface BoardCommitReplyChannel {
  (cardId: string, sha: string, parentId: string, body: string): Promise<{
    ok: boolean
    card?: BoardCard
    reason?: string
  }>
}

/**
 * 取「提交评论回复」这条通道。**现在恒返回可用实现**（复用 `boardApi().addCommitComment`）。
 *
 * ## 为什么单独一个函数、不进 `boardMockApi()`
 *
 * `boardMockApi()` 的语义是「调不到会 reject 并说明原因」；这里需要的是
 * **「先问有没有」**——没有能力的按钮不该渲染出来。调用方仍按「取不到就不渲染回复按钮」
 * 判断（`BoardPane:748` / `:916`），返回类型保留 `| null` 以免波及其它调用点。
 *
 * ## 后端已就绪
 *
 * preload 的 `board.addCommitComment(cardId, sha, body, parentId?)` 第 4 个参数即二级回复
 * （parentId 非空 → 挂到同一次提交下的一级父，最多两级）。这里复用它、不新增通道，
 * 只做一次**参数顺序转换**：本函数的入参是 `(cardId, sha, parentId, body)`，
 * 而 `addCommitComment` 是 `(cardId, sha, body, parentId)`——别接反。
 */
export function commitReplyChannel(): BoardCommitReplyChannel | null {
  return (cardId, sha, parentId, body) =>
    boardApi().addCommitComment(cardId, sha, body, parentId)
}

/**
 * 归档视图里用到的卡：协议 `BoardCard` + 预览期软删标记 `discardedAt`。
 *
 * **`discardedAt` 不进 shared 协议**：它是本阶段 mock 内部的软删标记，主进程还没这套语义。
 * 为了让渲染层类型安全地读它（`card.discardedAt`），在渲染层本地扩一个可选字段，
 * 不污染 `BoardCard`（否则等于对四方声明一个主进程并不处理的字段）。等主进程真做软删，
 * 再把 `discardedAt` 提到协议、这里删掉这个别名。
 */
export type BoardArchiveCard = BoardCard & { discardedAt?: number }

/**
 * 预览期专用的两条**写**通道：子卡状态 / 搁置、改归属。
 *
 * ## 为什么单独一个接口、不进 `BoardMockApi`
 *
 * `BoardMockApi` 那一组的语义是「真机调它会 reject，界面据此说明『仅预览可用』」。
 * 这两条是**真功能**——界面按最终形态写好了，只是主进程还没建这两个 IPC
 * （`board_child_state` 工具已有、通道没有；改归属完全没有）。它们接上真后端后，
 * 调用点只换一个取法，界面一行不改。
 *
 * ## 接真后端时要做的两件事（已列进 Deva-36 交付说明）
 *
 * 1. `preload/index.ts` 的 `board` 加 `childState({ cardId, state? | shelved? })` 与
 *    `assignChild({ cardId, parentId | null })`，各自转发 `taskboard:child-state` /
 *    `taskboard:assign-child`；
 * 2. 主进程把 `board-child.ts` 的 `setChildState` / `setChildShelved` 与一个改 `parentId` 的
 *    写函数挂到这两个通道上（校验已在 `board-child.ts` 里，mock 是照抄的）。
 *
 * 接上之后 `boardWindowApi()` 里把 `.childState` / `.assignChild` 的来源换成
 * `boardApi().childState` 即可，`BoardPane` 的调用点不用动。
 */
export interface BoardWindowChannelApi {
  childState: (arg: {
    cardId: string
    state?: 'pending' | 'doing' | 'done' | 'dropped'
    shelved?: boolean
  }) => Promise<{ ok: boolean; card?: BoardCard; reason?: string; message?: string }>
  assignChild: (arg: {
    cardId: string
    parentId?: string | null
  }) => Promise<{ ok: boolean; card?: BoardCard; reason?: string; message?: string }>
}

/**
 * 取「子卡状态 / 改归属」这两条通道。
 *
 * 现在**恒返回可用实现**（运行期只有 dev-mock 提供），与 `commitReplyChannel()` 同一个套路：
 * 取不到就不渲染入口的做法会让用户在真机上看不到这两个动作，而它们本来就该有——
 * 所以这里先按有实现写，接真后端时换来源即可。
 */
export function boardWindowApi(): BoardWindowChannelApi {
  /* 类型上 `board` 没有这两条（preload 未定义），运行期 dev-mock 才有。
     用 `as unknown as` 取宽松视图，缺了就回一个明确的 reject —— 不静默当成成功。 */
  const raw = window.deva.board as unknown as Partial<BoardWindowChannelApi>
  const missing = (name: string) =>
    () => Promise.reject(new Error(`board.${name} 还没接：预览态由 dev-mock 提供，真机待主进程建通道`))
  return {
    childState: raw.childState ?? missing('childState'),
    assignChild: raw.assignChild ?? missing('assignChild')
  }
}

export function boardMockApi(): BoardMockApi {
  /* `window.deva.board` 类型上没有 `resetToSeed`，运行期 dev-mock 才有。
     用 `as unknown as` 取一个宽松视图：真机没有就落到下面的「未实现」兜底。 */
  const raw = window.deva.board as unknown as Partial<BoardMockApi>
  const notImplemented = (name: string) => () =>
    Promise.reject(new Error(`board.${name} 只在预览态（dev-mock）实现，主进程尚未接`))
  return {
    resetToSeed: raw.resetToSeed ?? notImplemented('resetToSeed')
  }
}

/**
 * 看板评论队列状态（会话头「认领胶囊」用它判橙 / 红态）。
 *
 * ## 为什么返回 `null` 而不是空数组
 *
 * 空数组会被调用方当成「队列是空的」→ 显示出看起来正常的**灰点**。
 * 但「读失败了」和「确实没有待处理」是两件事：前者说明**你看不到真相**，
 * 后者说明**一切正常**。混成一个就是让界面替失败打掩护 —— 正是这个胶囊要防的病
 * （队列机制静默失效时，从界面完全看不出来）。
 *
 * 所以读失败返回 `null`，调用方据此**不显示橙 / 红，也不显示成正常灰点**。
 *
 * 通道本身已就绪（`preload` 的 `board.queueState` → `taskboard:queue-state`）。
 */
export async function readQueueState(): Promise<BoardQueueState | null> {
  try {
    return await boardApi().queueState()
  } catch {
    return null
  }
}
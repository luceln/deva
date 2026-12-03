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
  BoardPriority,
  BoardQueueState,
  BoardSettings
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
  BoardPriority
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

/* ══════════════════════ 预览期专用通道（仅 dev-mock 有实现） ══════════════════════
 *
 * 「已取消列 / 回收站 / 已结项」这三块在 2026 预览阶段只做了**前端 + mock**，
 * 主进程/ preload 还没有对应通道（用户明确「只想要前端mock」）。所以这些方法不在
 * `DevaApi['board']` 的类型里 —— 真机上调用没有实现。为了：
 *   1. 渲染层能编译过（不然 `boardApi().listTrash()` 报「属性不存在」）；
 *   2. 真机上误调时**明确暴露**「还没接后端」，而不是静默 undefined；
 * 这里给它们一个窄接口 + 一个取用函数 `boardMockApi()`：
 *   - 预览态：`window.deva.board` 由 `dev-mock/bridge.ts` 实现了这几个方法，直接用；
 *   - 真机：`window.deva.board` 上没有，取用函数返回的代理方法会 reject 一条带原因的错，
 *     调用方（归档视图）按「读失败」处理即可，不会白屏。
 *
 * 这是**临时形态**：等主进程补了真通道，把这几个方法搬回 preload 的 `board` 命名空间，
 * 删掉本段、改用 `boardApi()` 即可（调用点都是一行，替换成本极低）。
 */
export interface BoardMockApi {
  /** 回收站：带 `discardedAt` 且未结项的卡。 */
  listTrash: () => Promise<BoardArchiveCard[]>
  /** 从回收站恢复（回到原列、卡号不变）。 */
  restoreDiscarded: (id: string) => Promise<{ ok: boolean; card?: BoardCard; reason?: string }>
  /** 已结项列表。 */
  listClosed: () => Promise<BoardArchiveCard[]>
  /** 重新打开一张已结项卡（回到原列）。 */
  reopen: (id: string) => Promise<{ ok: boolean; card?: BoardCard; reason?: string }>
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

export function boardMockApi(): BoardMockApi {
  /* `window.deva.board` 类型上没有这几个方法，运行期 dev-mock 才有。
     用 `as unknown as` 取一个宽松视图：真机没有就落到下面的「未实现」兜底。 */
  const raw = window.deva.board as unknown as Partial<BoardMockApi>
  const notImplemented = (name: string) => () =>
    Promise.reject(new Error(`board.${name} 只在预览态（dev-mock）实现，主进程尚未接`))
  return {
    listTrash: raw.listTrash ?? notImplemented('listTrash'),
    restoreDiscarded: raw.restoreDiscarded ?? notImplemented('restoreDiscarded'),
    listClosed: raw.listClosed ?? notImplemented('listClosed'),
    reopen: raw.reopen ?? notImplemented('reopen'),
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
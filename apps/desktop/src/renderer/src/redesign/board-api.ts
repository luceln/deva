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
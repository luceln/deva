/**
 * 事项总览（`items:overview`）的协议类型。
 *
 * ## 它是什么
 *
 * 用户同时推进几件事，切到别的会话后前面那几件就看不见了。这条 IPC 把「最近 7 天在动的事」
 * 一次拼好：卡（看板）、会话（对话）、待决请求。**只读聚合**：不落盘、不改任何存储、不进模型上下文。
 *
 * ## 边界
 *
 * - **没有可选字段**（`shared/AGENTS.md`）：没值的用 `''` / `0` / `[]`，不用 `undefined`。
 *   消费方是主进程、preload、渲染层三方（`mobile/` 不 import 这里，它连 `chat-protocol` 都不 import）。
 * - **窗口与分组只在主进程算**（#59）：`windowDays` 是唯一的窗口（7 天），「活动时间」取四者最大值
 *   （`updatedAt` / `enteredColumnAt` / 最新 milestone / 最新 commit），分组「等你处理 / 进行中 / 刚完成」
 *   也由主进程切好。渲染层拿到的是现成三组与算好的 `daysAgo`，别再自己按时间戳算一遍——两套口径
 *   迟早会给出两个数。
 * - **待决请求是「等你处理」的权威来源**：`pendingAsk` / `pendingPlan` / `pendingMount` /
 *   `pendingDispatch`（`chat-state.ts`）按 `sessionId` 归到会话上，不再用渲染层的
 *   `sessionStates[].attention`（那只看本次运行打开过的会话）。
 * - **不新增存储**（#59 定案）：最近事项 = 现有卡 / 会话 / 待决请求的「最近 7 天有活动」视图，
 *   状态实时读，不在列表里存副本。也不做意图识别、不调模型。
 */
import type { BoardColumn, BoardKind, BoardPriority } from './board-protocol'
import type { TodoItem } from './chat-protocol'

/** 一条只读聚合的结果。 */
export interface ItemsOverview {
  /** 生成时刻（epoch ms）。渲染层显示「N 分钟前」统一用它，不要在渲染时再取一次 `Date.now()`。 */
  at: number
  /**
   * 最近活动窗口天数（#59 定案 7 天）。窗口内外的判定在主进程做完：窗口外的卡与会话
   * 根本不出现在本结构里。界面文案需要「7」时用它，不要写死。
   */
  windowDays: number
  /** 「进行中」最多露这么多条（其余折成「还有 N 条」，渲染层按 `activeTotal - active.length` 算）。 */
  activeLimit: number
  /**
   * 入口徽标数：**等你处理 + 进行中**（不含刚完成）。Rail 顶行与入口行直接用它，
   * 别再自己按组算一遍（口径必须与主进程一致）。
   */
  badge: number
  /** 等你处理：待决请求 + 关联卡停在 `clarify` 列且窗口内有活动。 */
  wait: OverviewWait[]
  /** 进行中：在跑回合 / 有未完成清单会话 / 卡在后续列且有近期活动。最多 `activeLimit` 条。 */
  active: OverviewActive[]
  /** 进行中总条数（含被 `activeLimit` 折掉的）。界面用它算出「还有 N 条」。 */
  activeTotal: number
  /** 刚完成：窗口内结项卡 / 完成清单 / 刚交差的成员。默认折叠，界面先露 3 条。 */
  done: OverviewDone[]
}

/** 「等你处理」的一条。 */
export interface OverviewWait {
  /** 行键，全局唯一：`card:<id>` / `session:<id>`。界面直接用，不要自己拼。 */
  key: string
  /** 卡行还是会话行。 */
  kind: 'card' | 'session'
  /** 关联的卡（卡行）；会话行为空形状（见 `OVERVIEW_EMPTY_CARD`）。 */
  card: OverviewCard
  /** 关联的会话（会话行）；卡行按需带认领会话名时为空形状（见 `OVERVIEW_EMPTY_SESSION`）。 */
  session: OverviewSession
  /** 这条为什么在「等你处理」：`pending` = 会话有待决请求；`clarify` = 卡停在待澄清列。 */
  reason: 'pending' | 'clarify'
  /** 待决请求的种类（`reason === 'pending'` 时非空）：ask / plan / mount / dispatch；否则空串。 */
  pendingKind: '' | 'ask' | 'plan' | 'mount' | 'dispatch'
  /** 距「最近一次动」的天数，向下取整、最小 0（主进程算好的）。 */
  daysAgo: number
}

/** 「进行中」的一条。 */
export interface OverviewActive {
  /** 行键，全局唯一：`card:<id>` / `session:<id>`。 */
  key: string
  kind: 'card' | 'session'
  card: OverviewCard
  session: OverviewSession
  /** 行内小标（不超过 2 个，给界面直接渲染）：如 `running` / `todos` / 列名。 */
  chips: string[]
  /** 距「最近一次动」的天数，向下取整、最小 0。 */
  daysAgo: number
}

/** 「刚完成」的一条。 */
export interface OverviewDone {
  /** 行键，全局唯一：`card:<id>` / `session:<id>`。 */
  key: string
  kind: 'card' | 'session'
  card: OverviewCard
  session: OverviewSession
  /** 完成方式：`closed` = 结项卡；`todos` = 清单完成；`member` = 成员刚交差。 */
  via: 'closed' | 'todos' | 'member'
  /** 距完成的天数，向下取整、最小 0。 */
  daysAgo: number
}

/** 一个会话在总览里的样子。 */
export interface OverviewSession {
  id: string
  title: string
  updatedAt: number
  /**
   * 最近一次「有动作」的时刻（#59：回合里调过工具的收尾刷新）；没有则为 0。
   * 与 `updatedAt` 取最大值就是界面显示的「多久没动」依据（见 `daysAgo`）。
   */
  lastActivityAt: number
  /** 最近一次动作时用户的原话摘要（截断）；没有则为空串。行内给一句「在做什么」。 */
  activityText: string
  /** 距 `max(updatedAt, lastActivityAt)` 的天数，向下取整、最小 0（主进程算好的）。 */
  daysAgo: number
  /** 所属主对话 id；空串 = 这就是主对话。成员会话非空（界面可据此折叠或单列）。 */
  parentId: string
  /** 有回合在跑（用户轮、成员轮、后台通知轮都算）。 */
  running: boolean
  /** 本会话有待决请求（ask/plan/mount/dispatch），是「等你处理」的权威来源。 */
  pending: boolean
  /** 待决请求的种类（多个同时存在时取最要紧的一个：ask > plan > mount > dispatch）；没有为空串。 */
  pendingKind: '' | 'ask' | 'plan' | 'mount' | 'dispatch'
  /** 当前清单；没有就是空形状（`id` 为 `''`、`items` 为 `[]`），不用 null。 */
  todos: OverviewTodos
}

/**
 * 当前清单（`todos.ts` 的 `activeTodoList()` 折叠结果）。
 *
 * 为什么不是整份 `TodoList`：总览只要「还有哪些没做完」，`createdAt` / `updatedAt` 这些没人看。
 * 全部完成的清单、被取消的清单**不在这里**（折叠逻辑与对话流里的胶囊同一处实现）。
 */
export interface OverviewTodos {
  /** 清单 id；空串 = 这个会话没有在推的清单。 */
  id: string
  title: string
  items: TodoItem[]
}

/** 一张卡在总览里的样子（未结卡与最近结项共用）。 */
export interface OverviewCard {
  id: string
  seq: number
  title: string
  kind: BoardKind
  /** 所在列。`cancel` 列的卡也是「未结项」，要不要显示由界面决定，主进程不替你滤。 */
  column: BoardColumn
  /** 优先级；没设为空串。 */
  priority: BoardPriority | ''
  /** 父卡 id；空串 = 顶层卡。子卡也是卡，界面按它归到父卡下面，别当两件事。 */
  parentId: string
  /**
   * `closedAt` 距离 `at` 的天数；没结项时为 0。主进程算好，界面别自己写。
   */
  daysAgo: number
  /**
   * 最近活动时刻（epoch ms）：`max(updatedAt, enteredColumnAt, 最新 milestone.at, 最新 commit.at)`；
   * 一个时间都没有时为 0。**不能只看 `updatedAt`**（评论刷新会让老卡永远显示刚更新，见
   * `board-protocol.ts:791-814`）。窗口过滤与排序都以它为准。
   */
  lastActivityAt: number
  /** 距 `lastActivityAt` 的天数（向下取整、最小 0）；没有时间时 0。 */
  activityDaysAgo: number
  /** 超过 `windowDays` 天没活动（按 `lastActivityAt` 算）；结项卡恒为 false。 */
  stale: boolean
  /** 结项时刻（epoch ms）；未结项为 0。 */
  closedAt: number
  /** 认领这张卡的会话（空数组 = 还没人管）。按 `lastActiveAt` 降序。 */
  claims: OverviewClaim[]
}

/** 一条认领。 */
export interface OverviewClaim {
  sessionId: string
  /** 会话名；取不到时为空串（界面回落显示 id 前 8 位，不要伪造名字）。 */
  name: string
  lastActiveAt: number
}

/** 空卡（占位用；消费方判断 `id === ''`）。 */
export const OVERVIEW_EMPTY_CARD: OverviewCard = {
  id: '',
  seq: 0,
  title: '',
  kind: 'req',
  column: 'clarify',
  priority: '',
  parentId: '',
  daysAgo: 0,
  lastActivityAt: 0,
  activityDaysAgo: 0,
  stale: false,
  closedAt: 0,
  claims: []
}

/** 空会话（占位用；消费方判断 `id === ''`）。 */
export const OVERVIEW_EMPTY_TODOS: OverviewTodos = { id: '', title: '', items: [] }

export const OVERVIEW_EMPTY_SESSION: OverviewSession = {
  id: '',
  title: '',
  updatedAt: 0,
  lastActivityAt: 0,
  activityText: '',
  daysAgo: 0,
  parentId: '',
  running: false,
  pending: false,
  pendingKind: '',
  todos: OVERVIEW_EMPTY_TODOS
}

/**
 * 事项总览（`items:overview`）的协议类型。
 *
 * ## 它是什么
 *
 * 用户同时推进几件事，切到别的会话后前面那几件就看不见了。这条 IPC 把「现在都在推什么」一次拼好：
 * 各会话的当前清单、看板未结卡、最近结项。**只读聚合**：不落盘、不改任何存储、不进模型上下文。
 *
 * ## 边界
 *
 * - **没有可选字段**（`shared/AGENTS.md`）：没值的用 `''` / `0` / `[]`，不用 `undefined`。
 *   消费方是主进程、preload、渲染层三方（`mobile/` 不 import 这里，它连 `chat-protocol` 都不 import）。
 * - **口径只在主进程算**：「多久没动」由 `board-record-gaps.ts` 的 `cardLastAt()` 算，阈值是同一个
 *   `STALE_DAYS`。渲染层拿 `daysAgo` / `stale` / `staleDays` 直接用，别再自己按时间戳算一遍——
 *   两套口径迟早会给出两个数。
 * - **分组交给渲染层**：主进程只按数据来源分段（会话 / 未结卡 / 最近结项），不按
 *   「等你处理 → 进行中 → 最近完成 → 7 天没动」切好——「等你处理」的真实来源是各会话里待用户拍板的
 *   卡（C/D/F/G、ask、plan），不在本结构里，主进程硬分只会造出一个半真组。见 `OverviewCard` 里
 *   带齐的 `column` / `stale` / `running` 三个判据字段。
 */
import type { BoardColumn, BoardKind, BoardPriority } from './board-protocol'
import type { TodoItem } from './chat-protocol'

/** 一条只读聚合的结果。 */
export interface ItemsOverview {
  /** 生成时刻（epoch ms）。渲染层显示「N 分钟前」统一用它，不要在渲染时再取一次 `Date.now()`。 */
  at: number
  /** 「很久没动」的阈值天数（`STALE_DAYS`）。界面的分组与文案都用它，不要写死 7。 */
  staleDays: number
  /** 有东西可看的会话（在跑回合，或带一份未完成的清单）。按「在跑的在前、其次更新时间倒序」。 */
  sessions: OverviewSession[]
  /** 看板未结卡（未结项、不在回收站），按 `seq` 升序。含 `cancel` 列与子卡，见字段说明。 */
  openCards: OverviewCard[]
  /** 最近结项（`closedAt` 在 `staleDays` 天以内），按结项时间降序。 */
  closedCards: OverviewCard[]
}

/** 一个会话在总览里的样子。 */
export interface OverviewSession {
  id: string
  title: string
  updatedAt: number
  /** 所属主对话 id；空串 = 这就是主对话。成员会话非空（界面可据此折叠或单列）。 */
  parentId: string
  /** 有回合在跑（用户轮、成员轮、后台通知轮都算）。 */
  running: boolean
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
   * 距「最近一次动」的天数，向下取整、最小 0。
   *
   * 未结卡按 `cardLastAt()`（严格取 `updatedAt`，缺了才退 `createdAt`）；最近结项按 `closedAt`
   * ——对已结项的卡来说，「多久之前做完的」才有意义。
   */
  daysAgo: number
  /** 超过 `staleDays` 天没动。只看未结卡；结项卡恒为 false。 */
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

/**
 * 事项总览（`items:overview`）的协议类型：左栏「最近事项」的**事实活动流**（#76）。
 *
 * ## 它是什么
 *
 * 左栏「最近事项」面板一次拿到的数据：最近 7 天有活动的看板卡与会话（#59 定案窗口），
 * **一条事项 = 一个对象**——一个状态位（`state`）+ 原因（`reason` / `reasons`）+ 关联的卡与会话。
 * 主进程产出（`main/services/items-overview.ts` 聚合、`items-merge.ts` 去重合并），preload 透传，
 * 渲染层消费。**只读聚合**：不落盘、不改任何存储、不进模型上下文。
 *
 * ## 改版（#76 定稿）：不调模型，标题全由事实拼
 *
 * - **没有一句话摘要**：`sentence` / `summary` 已删除，主进程不请求模型、没有「正在整理…」占位；
 *   行标题由渲染层按事实拼（有卡取第一张卡的 `#seq title`，纯会话取会话名）。
 * - **三组**（`state`）：`doing` 正在做 / `prep` 准备做 / `done` 已完成；`items` 按此顺序输出，
 *   组内已排好序（渲染层按同一口径再排一次时顺序不变）。
 *     - 正在做：在跑会话置顶（`reasons` 含 `running`），其余按最近活动倒序（`daysAgo` 升序）；
 *     - 准备做：按卡的创建时间倒序（`cards[0].createdDaysAgo` 升序），无创建时间的（纯会话）排最后、
 *       按最近活动倒序；
 *     - 已完成：按完成 / 最近活动的天数倒序（`daysAgo` 升序）；含普通主对话（有对话、无未完成清单、
 *       不在跑），它的 `reason` 是空串（无原因标记）。
 * - **等用户回答的条目不进列表**：待决请求（`pendingAsk` / `pendingPlan` / `pendingMount` /
 *   `pendingDispatch`）整条丢弃（停靠区已有入口），所以 `state` 不再有「等你处理」这一档，
 *   `reasons` 里也不再出现 `ask` / `plan` / `mount` / `dispatch` / `pending`。
 * - **徽标**（`badge`）= 正在做条数（合并后）。入口徽标与面板段头计数同一个数。
 *
 * ## 字段口径（改字段前先 grep 四方消费方：main / preload / renderer / mobile）
 *
 * - **没有可选字段**（`shared/AGENTS.md`）：没值的用 `''` / `0` / `[]`，不用 `undefined` / `null`。
 * - **窗口、状态位与天数只在主进程算**：7 天窗口（`windowDays`）、`state`、`daysAgo`、
 *   `activityDaysAgo`、`createdDaysAgo` 都由主进程算好，渲染层不再自己按时间戳算一遍——两套口径迟早给两个数。
 * - **`reasons` 是全部原因、`reason` 只是行上显示的那个**（= `reasons[0]`）：去重、按「所属组的紧急度」
 *   排序——跨组 `doing` 的原因在前、其次 `prep`、最后 `done`；`doing` 内部
 *   `running > todos > building > planned`，`prep` 内部 `clarify > clarified > todos`，
 *   `done` 内部 `closed > todos > member`。合并后原因一个都不丢。
 * - **去重合并（同一张卡 / 同一个会话只算一条事项）由主进程做**，规则见 `items-merge.ts` 的 R1–R7：
 *   身份键只有 `card:<id>` / `session:<id>`（标题相近、内容相近、`claims` 认领都不算身份键）；
 *   共享身份键的多条事项并成一条（并查集 / 传递闭包）；状态取最紧急 `doing > prep > done`；
 *   关联卡与会话按 id 去重取并集；`daysAgo` 取成员最小值；不做语义合并。
 *   渲染层按主进程给的顺序与分组渲染，不再做第二次（两处规则迟早不一致）。
 * - **`key` 的来历**：单条事项 = `card:<id>` / `session:<id>`；多条合并 = `merge:` + 成员 key
 *   排序后用 `+` 连接（`merge:card:a+card:b`，确定性，成员变化时随之变化）。界面直接用，不要自己拼。
 * - **只含类型**（`shared/AGENTS.md`）：不 import electron / fs，不碰 window / document。
 */
import type { BoardColumn } from './board-protocol'

/** 事项所属组：正在做 / 准备做 / 已完成（列表按此顺序输出）。 */
export type SentenceState = 'doing' | 'prep' | 'done'

/** 一条事项关联的看板卡（展开后的小行，点开卡详情）。 */
export interface SentenceCardRef {
  id: string
  seq: number
  title: string
  /** 所在列（界面按 `cf.board.col_*` 翻成列名）。 */
  column: BoardColumn
  /** 距这张卡最近一次活动的天数（主进程算好，界面不自己算）。 */
  activityDaysAgo: number
  /** 距这张卡创建的天数（0 = 今天）。准备做按它倒序排，行上的天数也用它。 */
  createdDaysAgo: number
}

/** 一条事项关联的会话（展开后的小行，点过去切会话）。 */
export interface SentenceSessionRef {
  id: string
  title: string
  /** 距这个会话最近一次活动的天数（主进程算好）。 */
  activityDaysAgo: number
}

/** 一条事项：组别 + 原因 + 关联的卡与会话。 */
export interface SentenceItem {
  /**
   * 行键，全局唯一。单条事项 = `card:<id>` / `session:<id>`；多条合并 = `merge:` + 排序后的成员 key
   * 用 `+` 连接（确定性；成员变化时 key 变化）。界面直接用，不要自己拼。
   */
  key: string
  /** 所属组：`doing` 正在做 / `prep` 准备做 / `done` 已完成。 */
  state: SentenceState
  /**
   * 行上显示的原因 = `reasons[0]`（最紧急的一个）。是 `cf.items.*` 与 `cf.board.col_*` 的词条后缀：
   * doing → `running` / `todos` / 列名；prep → `clarify` / `clarified` / `todos`；done → `closed` /
   * `todos` / `member`。空串 = 不显示（普通主对话：有对话、没有清单、已跑完）。
   */
  reason: string
  /**
   * 全部原因（必有字段；没有原因时显式 `[]`）：去重、按紧急度排序——跨组 `doing` 的原因在前，
   * 其次 `prep`，最后 `done`；`doing` 内部 `running > todos > building > planned`，`prep` 内部
   * `clarify > clarified > todos`，`done` 内部 `closed > todos > member`。
   * 行上显示 `reason`，展开后可见其余（合并后原因不丢）。
   */
  reasons: string[]
  /** 关联的卡（同一条事项里每张卡只出现一次；合并时取并集）。没有则为 `[]`。 */
  cards: SentenceCardRef[]
  /** 关联的会话（同一条事项里每个会话只出现一次；合并时取并集）。没有则为 `[]`。 */
  sessions: SentenceSessionRef[]
  /** 距「最近一次动」的天数（向下取整、最小 0；已完成组按结项 / 完成时刻；合并后取成员最小值）。 */
  daysAgo: number
}

/** `items:overview` 的返回值。 */
export interface SentenceOverview {
  /** 聚合时刻（epoch ms）。渲染层显示「N 分钟前」统一用它，不要在渲染时再取一次 `Date.now()`。 */
  at: number
  /**
   * 最近活动窗口天数（#59 定案 7 天）。窗口外的卡与会话根本不出现在本结构里。
   * 界面文案需要「7」时用它，不要写死。
   */
  windowDays: number
  /** 入口徽标数：**合并后**正在做（`state === 'doing'`）的条数。直接用它，别再自己按 `items` 算一遍。 */
  badge: number
  /**
   * 事项列表：主进程已按「正在做 → 准备做 → 已完成」排好序、组内也排好序。
   */
  items: SentenceItem[]
}

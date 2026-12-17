/**
 * 事项总览（`items:overview`）的协议类型：「一句话事项」（#76，见
 * `notes/proposed/2026-12-17-items-sentence-overview-phase-a.md`）。
 *
 * ## 它是什么
 *
 * 左栏「最近事项」面板一次拿到的数据：最近 7 天在动的事项，**一条事项 = 一个对象**——
 * 一句人话（`sentence`）+ 一个状态位（`state` + `reasons`）+ 关联的卡与会话。
 * 主进程产出（`main/services/items-overview.ts` 聚合、`items-merge.ts` 去重合并、
 * `items-summarize.ts` 填一句话），preload 透传，渲染层消费。
 * **只读聚合**：不落盘、不改任何存储、不进模型上下文。
 *
 * ## 字段口径（改字段前先 grep 四方消费方）
 *
 * - **没有可选字段**（`shared/AGENTS.md`）：没值的用 `''` / `0` / `[]`，不用 `undefined` / `null`。
 *   消费方是主进程、preload、渲染层三方（`mobile/` 不 import 这里）。
 * - **窗口、状态位与天数只在主进程算**：7 天窗口（`windowDays`）、`wait` / `active` / `done`、
 *   `daysAgo`、`activityDaysAgo` 都由主进程算好，渲染层不再自己按时间戳算一遍——两套口径迟早给两个数。
 * - **`sentence` 是 AI 归纳的一句话；空串 = 没有**：界面按 `summary` 决定出「正在整理」占位还是
 *   规则文案。规则文案（拿关联卡 / 会话拼一句）**不在数据里传**，由界面拼——两处各拼一份迟早两种说法。
 * - **`summary` 是整份总览的生成态**（整份一个值，不是每条一个）：
 *   `ok` = 每条都有 AI 一句话；`pending` = 首次打开 / 事项变了、还在生成（界面出占位，不是出错）；
 *   `unavailable` = 生成失败（界面出规则文案）；`modelUnavailable` = 没有可用模型（规则文案 + 提示）。
 * - **`reasons` 是全部原因、`reason` 只是行上显示的那个**：`reasons: string[]` 是必有字段（没原因
 *   显式 `[]`），去重并按紧急度排序——跨状态 `wait` 的原因在前、其次 `active`、最后 `done`；
 *   `wait` 内部 `ask > plan > mount > dispatch > clarify > pending`，`active` 内部
 *   `running > todos > 列名`，`done` 内部 `closed > todos > member`。行上显示 `reason` = `reasons[0]`，
 *   展开后看其余（合并后原因一个都不丢）。
 * - **去重合并（同一张卡 / 同一个会话只算一条事项）由主进程做**，规则见
 *   `notes/proposed/2026-12-17-items-dedup-industry.md` 的 R1–R7：身份键只有 `card:<id>` /
 *   `session:<id>`（标题 / 内容相近不算同一对象，`claims` 认领关系也不算身份键）；共享身份键的多条
 *   事项并成一条（并查集 / 传递闭包）；状态取最紧急 `wait > active > done`（`wait` 内部按上面的
 *   顺序）；关联卡与会话按 id 去重取并集；`daysAgo` 取成员最小值；不做语义合并。
 *   渲染层按主进程给的顺序与分组渲染，不再做第二次（两处规则迟早不一致）。
 * - **`key` 的来历**：单条事项 = `card:<id>` / `session:<id>`；多条合并 = `merge:` + 成员 key
 *   排序后用 `+` 连接（`merge:card:a+card:b`，确定性，成员变化时随之变化）。界面直接用，不要自己拼。
 * - **`signature` 不在这里传**：它只用于主进程内一句话缓存的指纹（成员 `(id, updatedAt)` 排序集合，
 *   见 `items-overview.ts` 的 `entries[].signature` 与 `items-summarize.ts` 的 `fingerprintOf`），
 *   不进协议。
 * - **只含类型**（`shared/AGENTS.md`）：不 import electron / fs，不碰 window / document。
 */
import type { BoardColumn } from './board-protocol'

/** 事项状态位：等你处理 / 进行中 / 已完成（旧的三组退场为状态位）。 */
export type SentenceState = 'wait' | 'active' | 'done'

/**
 * 一句话摘要的生成态（整份总览一个值）：
 *  - `ok`：AI 一句话可用（每条 `sentence` 非空）；
 *  - `pending`：首次打开、还没生成过（界面出「正在整理」占位，不是出错）；
 *  - `unavailable`：有事项结构但 AI 一句话还没回来 / 失败（界面出规则文案）；
 *  - `modelUnavailable`：生成用的模型不可用（规则文案 + 「模型不可用」提示）。
 */
export type SentenceSummaryState = 'ok' | 'pending' | 'unavailable' | 'modelUnavailable'

/** 一条事项关联的看板卡（展开后的小行，点开卡详情）。 */
export interface SentenceCardRef {
  id: string
  seq: number
  title: string
  /** 所在列（界面按 `cf.board.col_*` 翻成列名）。 */
  column: BoardColumn
  /** 距这张卡最近一次活动的天数（主进程算好，界面不自己算）。 */
  activityDaysAgo: number
}

/** 一条事项关联的会话（展开后的小行，点过去切会话）。 */
export interface SentenceSessionRef {
  id: string
  title: string
  /** 距这个会话最近一次活动的天数（主进程算好）。 */
  activityDaysAgo: number
}

/** 一条事项：一句人话 + 状态位 + 关联的卡与会话。 */
export interface SentenceItem {
  /**
   * 行键，全局唯一。单条事项 = `card:<id>` / `session:<id>`；多条合并 = `merge:` + 排序后的成员 key
   * 用 `+` 连接（确定性；成员变化时 key 变化）。界面直接用，不要自己拼。
   */
  key: string
  /** AI 归纳的一句话；空串 = 还没生成 / 不可用 → 界面出规则文案（`summary === 'pending'` 时出占位）。 */
  sentence: string
  state: SentenceState
  /**
   * 行上显示的原因 = `reasons[0]`（最紧急的一个）。是 `cf.items.*` 与 `cf.board.col_*` 的词条后缀：
   * wait → `ask` / `plan` / `mount` / `dispatch` / `clarify`；
   * active → `running` / `todos` / 列名；done → `closed` / `todos` / `member`。空串 = 不显示。
   */
  reason: string
  /**
   * 全部原因（必有字段；没有原因时显式 `[]`）：去重、按紧急度排序——跨状态 `wait` 的原因在前，
   * 其次 `active`，最后 `done`；`wait` 内部 `ask > plan > mount > dispatch > clarify > pending`，
   * `active` 内部 `running > todos > 列名`，`done` 内部 `closed > todos > member`。
   * 行上显示 `reason`，展开后可见其余（合并后原因不丢）。
   */
  reasons: string[]
  /** 关联的卡（同一条事项里每张卡只出现一次；合并时取并集）。没有则为 `[]`。 */
  cards: SentenceCardRef[]
  /** 关联的会话（同一条事项里每个会话只出现一次；合并时取并集）。没有则为 `[]`。 */
  sessions: SentenceSessionRef[]
  /** 距「最近一次动」的天数（向下取整、最小 0；合并后取成员最小值）。 */
  daysAgo: number
}

/** `items:overview` 的返回值。 */
export interface SentenceOverview {
  /** 生成时刻（epoch ms）。渲染层显示「N 分钟前」统一用它，不要在渲染时再取一次 `Date.now()`。 */
  at: number
  /**
   * 最近活动窗口天数（#59 定案 7 天）。窗口外的卡与会话根本不出现在本结构里。
   * 界面文案需要「7」时用它，不要写死。
   */
  windowDays: number
  /** 入口徽标数：**合并后的**等你处理 + 进行中（不含已完成）。直接用它，别再自己按 `items` 算一遍。 */
  badge: number
  /** 整份总览的生成态（见 `SentenceSummaryState`）。 */
  summary: SentenceSummaryState
  /**
   * 事项列表：主进程已排好序（等你处理 → 进行中 → 已完成，组内按最近活动倒序）。
   * 界面只按 `state` 把「已完成」收进可折叠区，其余按数据顺序渲染。
   */
  items: SentenceItem[]
}

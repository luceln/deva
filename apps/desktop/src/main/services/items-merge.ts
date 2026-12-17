/**
 * 最近事项的**去重合并**（#76 阶段 B · 架构 R1–R7，见
 * `notes/proposed/2026-12-17-items-dedup-industry.md` 第 0 节）。
 *
 * 纯函数、无 IO、无 electron：只吃事项列表、只吐合并后的事项列表。聚合在 `items-overview.ts`，
 * 这里只管「同一对象只留一条」（R6：渲染层不再去重）。
 *
 * ## 规则
 *
 * - **R1 身份键只有对象 id**：`card:<id>` / `session:<id>`，只取自事项自己携带的 `cards[].id` /
 *   `sessions[].id`。标题相近、内容相近、认领（`claims`）都不是身份键——不做语义合并（R8）。
 * - **R2 并查集（传递闭包）**：共享任一身份键的事项合成一条（A 与 B 共享卡、B 与 C 共享会话 →
 *   A + B + C 一条），不是「只删重复引用、留两行」。
 * - **R3 状态取最紧急**：`wait > active > done`，不按最近活动选。
 * - **R4 原因全部保留**：`reasons` 去重、按紧急度排序（跨状态：`wait` 的原因在前，其次 `active`，
 *   最后 `done`）；`reason` = `reasons[0]`（界面行上显示的那个）。没有原因 → `reasons: []`、`reason: ''`。
 *   `wait` 内部 `ask > plan > mount > dispatch > clarify > pending`（沿用 `pendingKind` 优先级）；
 *   `active` 内部 `running > todos > 列名`（列名按看板列顺序）；`done` 内部 `closed > todos > member`。
 * - **R5 引用并集**：`cards` / `sessions` 按 id 去重；胜出成员的引用在前，其余按最近活动倒序
 *   （`activityDaysAgo` 小的在前）追加；`daysAgo` 取成员最小值。
 * - **R7 幂等**：不改入参，同一输入连调两次逐字段一致；输出还能再喂回 `mergeItems`（单成员组原样保留）。
 *
 * ## `key` 的稳定性
 *
 * 只有一条成员 → 保留它原来的 `card:<id>` / `session:<id>`；合并了多条 → `merge:` + 成员 key
 * 字典序排序后 `+` 连接（确定性，不随机；成员变化时 key 变化是可接受的——内容本来就变了）。
 * 成员 key 以 `merge:` 开头的（上一轮的合并结果再喂回来）拆出它原来的成员 key 参与拼接——
 * 这样 `mergeItems(mergeItems(x))` 与 `mergeItems(x)` 的 key 一致，幂等也覆盖 key。
 */
import type { BoardColumn } from '../../shared/board-protocol'
import { BOARD_COLUMN_ORDER } from '../../shared/board-protocol'
import type { TodoItem } from '../../shared/chat-protocol'
import type { SentenceState } from '../../shared/items-overview'

/** 会话的当前清单（总览只要「还有哪些没做完」：清单名与条目）。 */
export interface MergeTodos {
  id: string
  title: string
  items: TodoItem[]
}

/** 合并前后共用的一张关联卡（`updatedAt` 是缓存指纹的成员戳）。 */
export interface MergeCard {
  id: string
  seq: number
  title: string
  column: BoardColumn
  /** 归类 id；空串 = 顶层卡。只用于「工作项不单独成行」的归类。 */
  parentId: string
  /** 已结项时 = 距结项的天数；未结项 0。 */
  daysAgo: number
  /** 距最近一次活动的天数（`cardActivityAt` 四者最大值）。 */
  activityDaysAgo: number
  /** 卡自身的 `updatedAt`（缓存指纹的成员戳，R5）。 */
  updatedAt: number
}

/** 合并前后共用的一个关联会话（`updatedAt` 是缓存指纹的成员戳）。 */
export interface MergeSession {
  id: string
  title: string
  /** 最近一次动作时用户的原话摘要（截断）；没有则为空串。只给模型物料用，不进协议。 */
  activityText: string
  /** 距 `max(updatedAt, lastActivityAt)` 的天数，向下取整、最小 0。 */
  daysAgo: number
  /** 所属主对话 id；空串 = 这就是主对话。成员会话非空。 */
  parentId: string
  /** 有回合在跑（用户轮、成员轮、后台通知轮都算）。 */
  running: boolean
  /** 本会话有待决请求（ask/plan/mount/dispatch），是「等你处理」的权威来源。 */
  pending: boolean
  /** 待决请求的种类；没有为空串。 */
  pendingKind: string
  /** 当前清单；没有就是空形状（`id` 为 `''`、`items` 为 `[]`）。 */
  todos: MergeTodos
  /** 会话自身的 `updatedAt`（缓存指纹的成员戳，R5）。 */
  updatedAt: number
}

/** 一条事项（合并前是聚合行，合并后是同形状的输出——所以输出可再喂回 `mergeItems`）。 */
export interface MergeItem {
  key: string
  state: SentenceState
  /** 最紧急的原因（= `reasons[0]`；没有原因时为空串）。 */
  reason: string
  /** 全部原因，去重并按紧急度排序；没有时为空数组。 */
  reasons: string[]
  cards: MergeCard[]
  sessions: MergeSession[]
  daysAgo: number
}

const STATE_RANK: Record<SentenceState, number> = { wait: 0, active: 1, done: 2 }

/** 同一状态内的原因优先级（小 = 更紧急）。表外的原因排后面、按字典序兜底。 */
const REASON_RANK: Record<SentenceState, Record<string, number>> = {
  wait: { ask: 0, plan: 1, mount: 2, dispatch: 3, clarify: 4, pending: 5 },
  active: { running: 0, todos: 1 },
  done: { closed: 0, todos: 1, member: 2 }
}

/** 原因在所属状态里的优先级；进行中的「列名」原因按看板列顺序排（`running` / `todos` 之后）。 */
function reasonRank(state: SentenceState, reason: string): number {
  const hit = REASON_RANK[state][reason]
  if (hit !== undefined) return hit
  if (state === 'active') {
    const idx = BOARD_COLUMN_ORDER.indexOf(reason as BoardColumn)
    if (idx >= 0) return 2 + idx
  }
  return 99
}

/** 原因排序：先看所属状态（wait → active → done），同状态按优先级，再按字典序兜底（确定性）。 */
function compareReasons(
  a: { state: SentenceState; reason: string },
  b: { state: SentenceState; reason: string }
): number {
  const sa = STATE_RANK[a.state]
  const sb = STATE_RANK[b.state]
  if (sa !== sb) return sa - sb
  const ra = reasonRank(a.state, a.reason)
  const rb = reasonRank(b.state, b.reason)
  if (ra !== rb) return ra - rb
  return a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0
}

/** 从任一成员键拆出原始成员键：`merge:a+b` → `[a, b]`；`card:x` → `[card:x]`。 */
function memberKeysOf(key: string): string[] {
  if (!key.startsWith('merge:')) return [key]
  const body = key.slice('merge:'.length)
  return body ? body.split('+') : [key]
}

/** 一条事项的身份键（R1）：只来自它自己携带的 `cards[].id` / `sessions[].id`。 */
function identityKeys(item: MergeItem): string[] {
  const keys: string[] = []
  for (const c of item.cards) keys.push(`card:${c.id}`)
  for (const s of item.sessions) keys.push(`session:${s.id}`)
  return keys
}

/**
 * 合并共享身份键的事项（R2 并查集 / 传递闭包）。输出顺序 = 各组第一个成员在输入里的顺序
 * （输入已按显示顺序排好，所以胜出成员所在组的位置就是它该在的位置）。
 */
export function mergeItems(items: MergeItem[]): MergeItem[] {
  const parent = items.map((_, i) => i)
  const find = (i: number): number => {
    let root = i
    while (parent[root] !== root) root = parent[root]
    let x = i
    while (parent[x] !== root) {
      const next = parent[x]
      parent[x] = root
      x = next
    }
    return root
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }

  const owner = new Map<string, number>()
  items.forEach((item, i) => {
    for (const k of identityKeys(item)) {
      const prev = owner.get(k)
      if (prev === undefined) owner.set(k, i)
      else union(prev, i)
    }
  })

  const groups = new Map<number, number[]>()
  items.forEach((_, i) => {
    const root = find(i)
    const list = groups.get(root)
    if (list) list.push(i)
    else groups.set(root, [i])
  })
  return [...groups.values()].map((idxs) => mergeGroup(idxs.map((i) => items[i])))
}

/** 一个连通分量 → 一条事项。 */
function mergeGroup(members: MergeItem[]): MergeItem {
  if (members.length === 1) return copyItem(members[0])

  /* R3：状态取最紧急，不按最近活动选。 */
  const state = members.reduce<SentenceState>(
    (best, m) => (STATE_RANK[m.state] < STATE_RANK[best] ? m.state : best),
    members[0].state
  )

  /* R4：原因全留——所有成员的 reasons（缺了就用 reason 兜底）去重、按紧急度排序。 */
  const tagged: Array<{ state: SentenceState; reason: string }> = []
  for (const m of members) {
    const list = m.reasons.length > 0 ? m.reasons : m.reason ? [m.reason] : []
    for (const r of list) tagged.push({ state: m.state, reason: r })
  }
  tagged.sort(compareReasons)
  const reasons: string[] = []
  for (const t of tagged) if (!reasons.includes(t.reason)) reasons.push(t.reason)
  const reason = reasons[0] ?? ''

  /* 胜出成员 = 第一个「状态最紧急且带最紧急原因」的成员（同状态内按输入顺序）；
     它的引用排最前（R5），其余按最近活动倒序追加。 */
  const hasReason = (m: MergeItem, r: string): boolean =>
    (m.reasons.length > 0 ? m.reasons : m.reason ? [m.reason] : []).includes(r)
  const winner =
    members.find((m) => m.state === state && hasReason(m, reason)) ??
    members.find((m) => m.state === state) ??
    members[0]
  const rest = members.filter((m) => m !== winner)

  const cards = unionRefs(
    winner.cards,
    rest.flatMap((m) => m.cards),
    (c) => c.id,
    (a, b) => (a.activityDaysAgo !== b.activityDaysAgo ? a.activityDaysAgo - b.activityDaysAgo : a.seq - b.seq)
  )
  const sessions = unionRefs(
    winner.sessions,
    rest.flatMap((m) => m.sessions),
    (s) => s.id,
    (a, b) => (a.daysAgo !== b.daysAgo ? a.daysAgo - b.daysAgo : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )

  const daysAgo = Math.min(...members.map((m) => m.daysAgo))
  const keys = [...new Set(members.flatMap((m) => memberKeysOf(m.key)))].sort()

  return {
    key: `merge:${keys.join('+')}`,
    state,
    reason,
    reasons,
    cards,
    sessions,
    daysAgo
  }
}

/** 胜出成员的引用在前（保持原顺序），其余按 `compare` 排序追加；按 `idOf` 去重（首次出现为准）。 */
function unionRefs<T>(first: T[], rest: T[], idOf: (x: T) => string, compare: (a: T, b: T) => number): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  const push = (x: T): void => {
    const id = idOf(x)
    if (seen.has(id)) return
    seen.add(id)
    out.push(x)
  }
  for (const x of first) push(x)
  for (const x of [...rest].sort(compare)) push(x)
  return out
}

function copyItem(item: MergeItem): MergeItem {
  return {
    key: item.key,
    state: item.state,
    reason: item.reason,
    reasons: [...item.reasons],
    cards: [...item.cards],
    sessions: [...item.sessions],
    daysAgo: item.daysAgo
  }
}

/**
 * 缓存指纹的成员戳（R5）：合并后成员的 `(id, updatedAt)` 排序集合。
 * 成员变化（增删对象、对象被写入刷了 `updatedAt`）→ 指纹变 → 一句话重新生成。
 */
export function membersSignature(item: MergeItem): string {
  const stamps: string[] = []
  for (const c of item.cards) stamps.push(`card:${c.id}@${c.updatedAt}`)
  for (const s of item.sessions) stamps.push(`session:${s.id}@${s.updatedAt}`)
  return [...new Set(stamps)].sort().join(',')
}

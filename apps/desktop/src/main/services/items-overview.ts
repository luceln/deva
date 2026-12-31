/**
 * 事项总览：一条**只读**聚合（`items:overview`）——「最近事项」的事实活动流（#76）。
 *
 * ## 它解决什么
 *
 * 用户同时推进几件事，切到别的会话后前面那几件就看不见了。这里把这些线索一次拼好：最近 7 天有活动的
 * 看板卡与会话。**不落盘、不改任何存储、不调模型、不新增协议存储**——零写入就能回答「最近在做什么」。
 *
 * ## #76 定稿口径
 *
 * - **去 AI 摘要**：不再拼「给模型看的物料」、不再请求模型、没有缓存指纹；一条事项的文案由渲染层
 *   按事实拼（有卡取第一张卡 `#seq title`，纯会话取会话名）。**没有任何对模型的调用**，所以
 *   失效的 `items.modelRef` 不会再触发几十个报错请求（用户 2026-12-31 的要求）。
 * - **三组**：`doing` 正在做 / `prep` 准备做 / `done` 已完成，`items` 按此顺序输出。
 *     - 正在做：在跑回合的会话（`reasons` 带 `running`，置顶）；已动工的卡（`building` / `planned` 列）。
 *       组内在跑的置顶、其余按最近活动倒序（`daysAgo` 升序，并列按 `key` 稳定）。
 *     - 准备做：还没动工的卡（`clarify` / `clarified` 列）与带未完成清单的会话。组内按卡的创建时间倒序
 *       （`cards[0].createdDaysAgo` 升序）；无创建时间的纯会话排最后、按最近活动倒序。
 *     - 已完成：窗口内结项卡、清单全部完成的会话、刚交差且正常结束的成员会话，以及**普通主对话**
 *       （有对话、无未完成清单、不在跑；这一轮跑完不消失）。组内按完成 / 最近活动天数倒序
 *       （`daysAgo` 升序）。
 * - **等用户回答的条目不进列表**：待决请求（`pendingAsk` / `pendingPlan` / `pendingMount` /
 *   `pendingDispatch`）整条丢弃（停靠区已有入口），也绝不归入正在做。
 * - **徽标 `badge`** = 合并后 `state === 'doing'` 的条数（未截断；#76 起不再限 12 条下发）。
 *
 * ## #59 口径（仍有效）
 *
 * - **窗口 7 天**（`WINDOW_DAYS = STALE_DAYS`，唯一的「7」）：卡与会话都只留窗口内有活动的。
 * - **卡的活动时间**：取 `max(updatedAt, enteredColumnAt, 最新 milestone.at, 最新 commit.at)` 四者最大值。
 *   任何写入（含评论）刷新 `updatedAt` 都算活动；`enteredColumnAt` / milestone / commit 补上「往前推进」的
 *   信号，也是老数据缺 `updatedAt` 时的兜底。不能只看 `updatedAt` 一个字段
 *   （协议见 `shared/board-protocol.ts`）。
 * - **天数在主进程算好**：`activityDaysAgo` / `createdDaysAgo` / `daysAgo`，渲染层不再自己 `Date.now()` 算。
 * - **在跑**按 `busySessions`（`chat-locks.ts`）查。
 *
 * ## 工作项归类
 *
 * 归类卡是容器，不单独成行——归类事项的 `cards` 带上它的全部子孙卡（递归，`cancel` 列不算）；
 * 归类不在未结列表（已结项 / 已删 / 已移除）时工作项自己成行，否则它会凭空消失。
 *
 * ## 去重合并（`items-merge.ts`，架构 R1–R7）
 *
 * 共享 `card:<id>` / `session:<id>` 的多条事项并查集合成一条：状态取最紧急（`doing > prep > done`）、
 * 原因全留、引用并集去重、`daysAgo` 取最小。**合并只在这一层做**，渲染层不再去重（R6）。
 * 合并后按组重新排一次序（合并会吸走更近的活动时间，不排会破坏组内顺序）。
 *
 * ## 三条不能违反的约束（都被人踩过）
 *
 * 1. **不用 `listCards()`**：它在 `board-store.ts:768` 有两道过滤，其中 `!isClosed(c)` 把结项卡剔掉，
 *    而「最近做完的事」正是用户要看的。未结卡用 `allCards()` 自己筛，已结项用 `listClosed()`。
 * 2. **阈值只有一个**：`STALE_DAYS`（`board-record-gaps.ts:46`）。这里不再出现第二个「7」——
 *    窗口天数直接用 `WINDOW_DAYS = STALE_DAYS`。
 * 3. **已移除的卡（回收站 `discardedAt`）不进任何组**；`cancel` 列的卡不进任何组。
 *
 * ## 为什么不读整个会话文件
 *
 * `chat:list-sessions` 只回 `ChatSessionMeta`（`chat-store.ts:261`），**不含 todos**；清单在会话文件里。
 * 所以只能在主进程逐个读。读的是 `peekTodos()` / `peekSessionLite()` 而不是 `getSession()`：
 * 后者会把整条对话塞进 `sessionCache` 常驻，几百条会话就是几百 MB。解析结果按 `<会话 id>@<updatedAt>`
 * 记在 `todoMemo` 里，只有会话真的变了才重读；没被本轮用到的键当场清掉。
 */
import { ipcMain } from 'electron'
import type { BoardCard, BoardColumn } from '../../shared/board-protocol'
import type {
  SentenceCardRef,
  SentenceItem,
  SentenceOverview,
  SentenceSessionRef
} from '../../shared/items-overview'
import { listClosed } from './board-archive'
import { STALE_DAYS } from './board-record-gaps'
import { allCards, isClosed } from './board-store'
import { busySessions } from './chat-locks'
import { listSessions, peekSessionLite, peekTodos } from './chat-store'
import { pendingAsk, pendingDispatch, pendingMount, pendingPlan } from './chat-state'
import {
  mergeItems,
  type MergeCard,
  type MergeItem,
  type MergeSession,
  type MergeTodos
} from './items-merge'
import { findTaskBySession } from './tasks'
import { activeTodoList } from './todos'

const DAY_MS = 24 * 60 * 60 * 1000

/** 最近活动窗口（天）。`STALE_DAYS` 是唯一的「7」：窗口与停滞判定必须同一个数。 */
const WINDOW_DAYS = STALE_DAYS

/** 已动工的看板列（进「正在做」）；其余未结未取消的列（待澄清 / 澄清确认）进「准备做」。 */
const DOING_COLUMNS: ReadonlySet<BoardColumn> = new Set<BoardColumn>(['planned', 'building'])

/**
 * `<会话 id>@<updatedAt>` → 折叠出的清单。
 *
 * 为什么键里带 `updatedAt`：会话每次保存都会刷它，所以「键还在」就等于「清单没变」；
 * 会话一变，旧键自然失效、下一轮被清掉。不用 `mtime` 是因为索引里已经有 `updatedAt`，不必多一次 stat。
 */
const todoMemo = new Map<string, MergeTodos>()

/** 折叠清单：**复用 `todos.ts` 的 `activeTodoList()`**，与对话流里那枚胶囊同一处实现。 */
function todosOf(sessionId: string, updatedAt: number, used: Set<string>): MergeTodos {
  const key = `${sessionId}@${updatedAt}`
  used.add(key)
  const hit = todoMemo.get(key)
  if (hit) return hit
  const { todos, cancelled } = peekTodos(sessionId)
  const list = activeTodoList(todos, cancelled)
  /* 只下发展示要用的两样：清单名与条目（`createdAt` / `updatedAt` 总览里没人看）。 */
  const out: MergeTodos = list
    ? { id: list.id, title: list.title, items: list.items.map((x) => ({ content: x.content, status: x.status })) }
    : { id: '', title: '', items: [] }
  todoMemo.set(key, out)
  return out
}

/**
 * 整卡「最近活动」时刻（epoch ms）——**四者的最大值**：
 * `updatedAt`、`enteredColumnAt`、最新 `milestone.at`、最新 `commit.at`（#59 定案）。
 *
 * `updatedAt` 被任何写入刷新（含评论），算活动；但它只回答「有没有人在管」，不回答「这件事在往前走」——
 * 换列（`enteredColumnAt`）、里程碑、挂提交才是推进证据。四者取最大，任一种信号新都算这张卡在窗口内；
 * 老数据缺 `updatedAt` 时也由 `enteredColumnAt` / milestone / commit 兜底。
 *
 * 一个时间都没有（老卡）时返回 0。
 */
function cardActivityAt(c: BoardCard): number {
  let at = typeof c.updatedAt === 'number' ? c.updatedAt : 0
  if (typeof c.enteredColumnAt === 'number' && c.enteredColumnAt > at) at = c.enteredColumnAt
  for (const m of c.milestones ?? []) if (typeof m.at === 'number' && m.at > at) at = m.at
  for (const cm of c.commits ?? []) if (typeof cm.at === 'number' && cm.at > at) at = cm.at
  return at
}

/** 距 `at`（epoch ms）的天数，向下取整、最小 0；`at` 为 0（没有时间）时返回 0。 */
function daysAgoOf(at: number, now: number): number {
  return at > 0 ? Math.max(0, Math.floor((now - at) / DAY_MS)) : 0
}

/**
 * 卡 → 聚合行。
 *
 * `daysAgo` 对未结卡是 0（不用），对已结项卡是「距结项」（`closedAt`）——对一张做完的卡，
 * 「多久之前做完的」才有意义；「最近一次活动」统一看 `activityDaysAgo`。
 */
function toCardRow(c: BoardCard, now: number): MergeCard {
  const closedAt = isClosed(c) ? (c.closedAt as number) : 0
  return {
    id: c.id,
    seq: c.seq,
    title: c.title,
    column: c.column,
    parentId: c.parentId ?? '',
    daysAgo: closedAt > 0 ? daysAgoOf(closedAt, now) : 0,
    activityDaysAgo: daysAgoOf(cardActivityAt(c), now),
    createdDaysAgo: daysAgoOf(typeof c.createdAt === 'number' ? c.createdAt : 0, now)
  }
}

/** 这个会话有没有待决请求（ask / plan / mount / dispatch 任一）——待决会话整条不进列表。 */
function hasPendingRequest(sessionId: string): boolean {
  for (const p of pendingAsk.values()) if (p.sessionId === sessionId) return true
  for (const p of pendingPlan.values()) if (p.sessionId === sessionId) return true
  for (const p of pendingMount.values()) if (p.sessionId === sessionId) return true
  for (const p of pendingDispatch.values()) if (p.sessionId === sessionId) return true
  return false
}

/**
 * 会话的「最近动」= `max(updatedAt, lastActivityAt)`。
 *
 * #59 复核：窗口过滤与显示的天数必须用**同一个数**。以前过滤只看 `updatedAt`、`daysAgo` 却取两者最大，
 * 于是「`updatedAt` 8 天前、`lastActivityAt` 1 天前」的会话会被窗口直接踢掉——与「有动作就算」自相矛盾。
 */
function sessionActivityAt(m: { updatedAt: number; lastActivityAt?: number }): number {
  const activity = typeof m.lastActivityAt === 'number' && m.lastActivityAt > 0 ? m.lastActivityAt : 0
  return Math.max(m.updatedAt, activity)
}

/**
 * 一个会话是否「有东西可看」：窗口内（按 `sessionActivityAt`）有活动、且至少有一轮用户或助手消息。
 *
 * 为什么排除定时任务（`findTaskBySession` 非 null 的会话）：任务会话每跑一次就刷一次 `updatedAt`，
 * 留在最近事项里等于把自动跑的任务冒充成「你在推进的事」。
 */
function isVisibleSession(m: { id: string; updatedAt: number; lastActivityAt?: number }, now: number): boolean {
  if (now - sessionActivityAt(m) > WINDOW_DAYS * DAY_MS) return false
  if (findTaskBySession(m.id)) return false
  return peekSessionLite(m.id).hasDialogue
}

/** 一行事项的键：`card:<id>` / `session:<id>`（全局唯一，界面直接用）。 */
const cardKey = (id: string): string => `card:${id}`
const sessionKey = (id: string): string => `session:${id}`

/** 组内并列时的确定性次序（`key` 字典序）。 */
function compareKey(a: MergeItem, b: MergeItem): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/** 在跑 = `reasons` 带 `running`（合并后也保留）。 */
function isLiveItem(it: MergeItem): boolean {
  return it.reasons.includes('running')
}

/** 正在做：在跑的置顶，其余按最近活动倒序（并列按 `key`）。 */
function compareDoing(a: MergeItem, b: MergeItem): number {
  const lr = Number(isLiveItem(b)) - Number(isLiveItem(a))
  if (lr !== 0) return lr
  return a.daysAgo - b.daysAgo || compareKey(a, b)
}

/** 准备做的排序键：第一张卡的创建天数；没有卡（纯会话）是 `Infinity`（排最后）。 */
function prepCreatedKey(it: MergeItem): number {
  const c = it.cards[0]
  return c ? c.createdDaysAgo : Number.POSITIVE_INFINITY
}

/** 准备做：按创建时间倒序（`createdDaysAgo` 升序），无创建时间的排最后、按最近活动倒序。 */
function comparePrep(a: MergeItem, b: MergeItem): number {
  const ka = prepCreatedKey(a)
  const kb = prepCreatedKey(b)
  const dk = ka === kb ? 0 : ka < kb ? -1 : 1
  if (dk !== 0) return dk
  return a.daysAgo - b.daysAgo || compareKey(a, b)
}

/** 已完成：按完成 / 最近活动的天数倒序。 */
function compareDone(a: MergeItem, b: MergeItem): number {
  return a.daysAgo - b.daysAgo || compareKey(a, b)
}

/**
 * 一条会话 → 事项（只有「待决请求」与「没交差的成员会话」返回 null）。**一个会话只进一组**。
 *
 * 普通主对话兜底进「已完成」——只要它出现在可见会话里（窗口内、有对话、非定时任务、未归档），
 * 就必须有行；详见函数末尾的注释。
 */
function sessionItemOf(
  s: MergeSession,
  memberLast: Map<string, { at: number; status: string }>,
  now: number
): MergeItem | null {
  if (s.pending) return null
  const hasOpenTodos = s.todos.id !== '' && s.todos.items.some((x) => x.status !== 'completed')
  if (s.running) {
    return {
      key: sessionKey(s.id),
      state: 'doing',
      reason: 'running',
      reasons: hasOpenTodos ? ['running', 'todos'] : ['running'],
      cards: [],
      sessions: [s],
      daysAgo: s.daysAgo
    }
  }
  if (hasOpenTodos) {
    return {
      key: sessionKey(s.id),
      state: 'prep',
      reason: 'todos',
      reasons: ['todos'],
      cards: [],
      sessions: [s],
      daysAgo: s.daysAgo
    }
  }
  if (s.parentId !== '') {
    /*
     * 成员会话的「刚交差」**不靠 `parentId` 猜**，读主对话里的成员条目：`recordConclusion()`
     * （`chat-members.ts`）在每轮成员回合收尾时把 `last = { text, at, status }` 写进**主对话**的
     * `members[]` 并落盘——这是唯一「可重算、不靠猜」的交差信号（比从消息里找工具调用稳，也不受压缩影响）。
     * 三条同时满足才算：`last.status === 'done'`（正常结束才叫交差）、`last.at` 在窗口内、不在前两组里。
     */
    const last = memberLast.get(s.id)
    if (!last || last.status !== 'done' || now - last.at > WINDOW_DAYS * DAY_MS) return null
    return {
      key: sessionKey(s.id),
      state: 'done',
      reason: 'member',
      reasons: ['member'],
      cards: [],
      sessions: [s],
      daysAgo: daysAgoOf(last.at, now)
    }
  }
  if (s.todos.id === '' && peekTodosDone(s.id)) {
    return {
      key: sessionKey(s.id),
      state: 'done',
      reason: 'todos',
      reasons: ['todos'],
      cards: [],
      sessions: [s],
      daysAgo: s.daysAgo
    }
  }
  /*
   * 普通主对话（没有清单、不在跑、不是成员会话）：**它也是「最近做完的事」**，不能丢。
   *
   * 真实 smoke 暴露的缺口：一条正常对话跑完一轮后（有消息、没有清单、busySessions 已释放），
   * 上面三个分支都不命中，整条被丢掉 → 总览变成空数组，入口 badge=0、面板显示「最近没有在推进的事」，
   * 可用户刚刚就在这里完成了一轮（#76 卡面验收「近 7 天活动的卡、会话…按三组输出」）。
   * 它已有消息（`isVisibleSession` 的 `hasDialogue` 保证）、在窗口内、非定时任务，就该有行：
   * 落「已完成」，没有原因标记（`reason: ''` / `reasons: []`，界面行上只显示标题与天数）。
   */
  return {
    key: sessionKey(s.id),
    state: 'done',
    reason: '',
    reasons: [],
    cards: [],
    sessions: [s],
    daysAgo: s.daysAgo
  }
}

/** 会话里有没有一份「已全部完成」的清单（`activeTodoList` 为 null 且有清单日志、最近一份清单全完成）。 */
function peekTodosDone(sessionId: string): boolean {
  const { todos, cancelled } = peekTodos(sessionId)
  /* `activeTodoList` 非 null = 有未完成清单（那是「准备做」）；为 null 且日志非空 = 要么清单全完成、
     要么被取消。被取消的不算「刚完成」。`cancelled` 记的是取消掉的清单 id，最后一份清单若在 cancelled
     里就不是「完成」。 */
  if (activeTodoList(todos, cancelled) !== null) return false
  const last = [...todos].reverse().find((t) => typeof t.id === 'string' && t.id !== '')
  if (!last) return false
  if (cancelled.includes(last.id)) return false
  return (last.items ?? []).length > 0 && (last.items ?? []).every((x) => x.status === 'completed')
}

/** 卡 → 事项（`cards` 由调用方给出：归类事项带全部子孙卡）。 */
function cardItemOf(c: MergeCard, state: 'doing' | 'prep' | 'done', cards: MergeCard[]): MergeItem {
  const reason = state === 'done' ? 'closed' : c.column
  return {
    key: cardKey(c.id),
    state,
    reason,
    reasons: [reason],
    cards,
    sessions: [],
    daysAgo: state === 'done' ? c.daysAgo : c.activityDaysAgo
  }
}

/**
 * 按 `parentId` 建「父 → 直接子卡」表（窗口内全部卡：未结 + 结项）。
 *
 * `cancel` 列的卡不进任何事项（也不当关联卡）；这张表只建一次，子孙卡自己去重（`seen`）防脏数据里的环。
 */
function childrenTable(openCards: MergeCard[], closedCards: MergeCard[]): Map<string, MergeCard[]> {
  const out = new Map<string, MergeCard[]>()
  for (const c of [...openCards, ...closedCards]) {
    if (!c.parentId || c.column === 'cancel') continue
    const list = out.get(c.parentId)
    if (list) list.push(c)
    else out.set(c.parentId, [c])
  }
  return out
}

/** 一条卡事项的 `cards` = 自己 + 全部子孙卡（递归）。 */
function cardsOf(root: MergeCard, children: Map<string, MergeCard[]>): MergeCard[] {
  const out: MergeCard[] = [root]
  const seen = new Set<string>([root.id])
  const queue = [...(children.get(root.id) ?? [])]
  while (queue.length > 0) {
    const c = queue.shift() as MergeCard
    if (seen.has(c.id)) continue
    seen.add(c.id)
    out.push(c)
    for (const child of children.get(c.id) ?? []) queue.push(child)
  }
  return out
}

/**
 * 聚合最近 7 天的事项。`now` 可注入（判据要把时间推后验证「7 天」这条线）。
 *
 * 纯读取：只读看板 / 会话 / 清单与内存态（`busySessions` / `pending*`），不写任何文件、不发任何模型请求；
 * 同一事实输入连调两次结果逐字段一致。
 */
export function collectItemsOverview(now: number = Date.now()): SentenceOverview {
  const used = new Set<string>()
  const allSessions = listSessions()

  /*
   * 成员会话的「刚交差」唯一来源：主对话 `members[].last`（`recordConclusion()` 每轮成员回合收尾写的
   * `{ text, at, status }`，落在主对话文件里、压缩 / 删轮都不动它）。一次扫描建表，别在循环里反复读盘。
   */
  const memberLast = new Map<string, { at: number; status: string }>()
  for (const m of allSessions) {
    for (const ref of m.members ?? []) {
      if (ref.last) memberLast.set(ref.sessionId, { at: ref.last.at, status: ref.last.status })
    }
  }

  /* ── 会话 ──────────────────────────────────────────────────────────────── */
  const sessions: MergeSession[] = allSessions
    .filter((m) => m.archived !== true)
    .filter((m) => isVisibleSession(m, now))
    .map((m) => ({
      id: m.id,
      title: m.title,
      daysAgo: daysAgoOf(sessionActivityAt(m), now),
      parentId: m.parentId ?? '',
      /* 「有回合在跑」按**会话**查：`activeTurns` 的键是 turnId（`chat-turns.ts:530`），
         按会话取不到；`busySessions` 就是它的 sessionId → turnId 那一层（`chat-turns.ts:531`），
         两者是同一套状态。 */
      running: busySessions.has(m.id),
      pending: hasPendingRequest(m.id),
      todos: todosOf(m.id, m.updatedAt, used)
    }))

  /* ── 卡 ────────────────────────────────────────────────────────────────── */
  const openCards: MergeCard[] = allCards()
    .filter((c) => !isClosed(c) && typeof c.discardedAt !== 'number')
    /* 窗口过滤：只留最近 activity 在窗口内的（`cardActivityAt` 四者最大值，不是只看 updatedAt）。 */
    .filter((c) => cardActivityAt(c) > 0 && now - cardActivityAt(c) <= WINDOW_DAYS * DAY_MS)
    .map((c) => toCardRow(c, now))

  const closedCards: MergeCard[] = listClosed()
    .filter((c) => {
      const at = c.closedAt
      return typeof at === 'number' && now - at <= WINDOW_DAYS * DAY_MS
    })
    .map((c) => toCardRow(c, now))

  /*
   * 工作项归类：归类在未结列表里 → 工作项不单独成行（作为归类事项的关联卡）；归类不在
   * （已结项 / 已删 / 已移除）时工作项自己成行，否则它会凭空消失。
   */
  const openById = new Map(openCards.map((c) => [c.id, c]))
  const topCards = openCards.filter((c) => c.column !== 'cancel' && !(c.parentId && openById.has(c.parentId)))
  const children = childrenTable(openCards, closedCards)

  /* ── 分三组 ────────────────────────────────────────────────────────────── */
  const doing: MergeItem[] = []
  const prep: MergeItem[] = []
  const done: MergeItem[] = []

  for (const s of sessions) {
    const item = sessionItemOf(s, memberLast, now)
    if (!item) continue
    if (item.state === 'doing') doing.push(item)
    else if (item.state === 'prep') prep.push(item)
    else done.push(item)
  }
  for (const c of topCards) {
    const item = cardItemOf(c, DOING_COLUMNS.has(c.column) ? 'doing' : 'prep', cardsOf(c, children))
    if (item.state === 'doing') doing.push(item)
    else prep.push(item)
  }
  for (const c of closedCards) done.push(cardItemOf(c, 'done', cardsOf(c, children)))

  /* 本轮没碰到的记忆键（会话被删 / 又变了一次）清掉，别让这张表跟着进程无界长大。 */
  for (const k of todoMemo.keys()) if (!used.has(k)) todoMemo.delete(k)

  /* ── 去重合并（R1–R7），再按组排序 ────────────────────────────────────────
   * 共享 `card:<id>` / `session:<id>` 的事项用并查集合成一条（传递闭包）：状态取最紧急
   * （`doing > prep > done`）、原因全留、引用并集去重、`daysAgo` 取最小。**合并只在主进程这一层做**（R6）。
   * 例：归类结项（done 行带工作项）而工作项还在做（工作项自己成 doing 行）→ 两行共享工作项 id → 合成一条。
   * 合并会吸走更近的活动时间与创建时间，所以合并完按组重新排一次（`key` 兜底，确定性）。
   */
  const merged = mergeItems([...doing, ...prep, ...done])
  const doingItems = merged.filter((x) => x.state === 'doing').sort(compareDoing)
  const prepItems = merged.filter((x) => x.state === 'prep').sort(comparePrep)
  const doneItems = merged.filter((x) => x.state === 'done').sort(compareDone)
  const items = [...doingItems, ...prepItems, ...doneItems].map(toProtocol)

  return { at: now, windowDays: WINDOW_DAYS, badge: doingItems.length, items }
}

const cardRefOf = (c: MergeCard): SentenceCardRef => ({
  id: c.id,
  seq: c.seq,
  title: c.title,
  column: c.column,
  activityDaysAgo: c.activityDaysAgo,
  createdDaysAgo: c.createdDaysAgo
})

const sessionRefOf = (s: MergeSession): SentenceSessionRef => ({
  id: s.id,
  title: s.title,
  activityDaysAgo: s.daysAgo
})

/** 合并后的事项 → 协议事项。 */
function toProtocol(item: MergeItem): SentenceItem {
  return {
    key: item.key,
    state: item.state,
    reason: item.reason,
    reasons: item.reasons,
    cards: item.cards.map(cardRefOf),
    sessions: item.sessions.map(sessionRefOf),
    daysAgo: item.daysAgo
  }
}

/**
 * 注册 `items:overview`。
 *
 * 不注入窗口、不带参数：总览是全局视角（跨会话、跨项目），没有「看哪个」这一说；也不再有「生成完成后
 * 推送刷新」的通道（去 AI 摘要后没有后台生成，界面按挂载 / 打开面板 / 回合跑完三个时机重取）。
 */
export function registerItemsOverviewIpc(): void {
  ipcMain.handle('items:overview', (): SentenceOverview => collectItemsOverview())
}

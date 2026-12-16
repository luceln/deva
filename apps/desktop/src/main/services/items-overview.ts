/**
 * 事项总览：一条**只读**聚合（`items:overview`）。
 *
 * ## 它解决什么
 *
 * 用户同时推进几件事，切到别的会话后前面那几件就看不见了。这里把这些线索一次拼好：最近 7 天有活动的
 * 看板卡、会话、待决请求。**不落盘、不改任何存储、不新增协议存储**——零写入就能回答「最近在做什么」。
 *
 * ## #59 重做的口径（用户已定案）
 *
 * - **窗口 7 天**（`WINDOW_DAYS`）：卡与会话都只留窗口内有活动的；窗口外的根本不进结果。
 * - **卡的活动时间**：取 `max(updatedAt, enteredColumnAt, 最新 milestone.at, 最新 commit.at)` 四者最大值。
 *   任何写入（含评论）刷新 `updatedAt` 都算活动；`enteredColumnAt` / milestone / commit 补上「往前推进」的
 *   信号，也是老数据缺 `updatedAt` 时的兜底。不能只看 `updatedAt` 一个字段
 *   （协议见 `shared/board-protocol.ts:791-814`）。
 * - **分组在主进程切好**（`wait` / `active` / `done`）：渲染层拿到的是现成三组与算好的天数，不再自己
 *   `Date.now()` 算一遍。去掉「7 天以上没动」组。
 * - **待决请求是「等你处理」的权威来源**：`chat-state.ts` 的 `pendingAsk` / `pendingPlan` /
 *   `pendingMount` / `pendingDispatch` 按 `sessionId` 归到会话上；不再依赖渲染层
 *   `sessionStates[].attention`（那只覆盖本次运行打开过的会话）。
 * - **在跑**按 `busySessions`（`chat-locks.ts`，`activeTurns` 的 sessionId → turnId 那一层）查。
 * - **入口徽标** = 「等你处理 + 进行中」条数（`badge`），放在本结构里，不新增 IPC。
 *
 * ## 三条不能违反的约束（都被人踩过）
 *
 * 1. **不用 `listCards()`**：它在 `board-store.ts:768` 有两道过滤，其中 `!isClosed(c)` 把结项卡剔掉，
 *    而「最近做完的事」正是用户要看的。未结卡用 `allCards()` 自己筛，已结项用 `listClosed()`。
 * 2. **阈值只有一个**：`STALE_DAYS`（`board-record-gaps.ts:46`）。这里不再出现第二个「7」——
 *    窗口天数直接用 `WINDOW_DAYS = STALE_DAYS`。
 * 3. **「多久没动」在主进程算**：卡按本文件的 `cardActivityAt()` 算（四者最大值），会话按 `updatedAt`。
 *    渲染层那个 `cardLastAt` 只是它的转导出，别再另算一遍。
 *
 * ## 为什么不读整个会话文件
 *
 * `chat:list-sessions` 只回 `ChatSessionMeta`（`chat-store.ts:261`），**不含 todos**；清单在会话文件里。
 * 所以只能在主进程逐个读。读的是 `peekTodos()` / `peekSessionLite()` 而不是 `getSession()`：
 * 后者会把整条对话塞进 `sessionCache` 常驻，几百条会话就是几百 MB。解析结果按 `<会话 id>@<updatedAt>`
 * 记在 `todoMemo` 里，只有会话真的变了才重读；没被本轮用到的键当场清掉。
 */
import { ipcMain } from 'electron'
import type { BoardCard } from '../../shared/board-protocol'
import type {
  ItemsOverview,
  OverviewActive,
  OverviewCard,
  OverviewDone,
  OverviewSession,
  OverviewTodos,
  OverviewWait
} from '../../shared/items-overview'
import { OVERVIEW_EMPTY_CARD, OVERVIEW_EMPTY_SESSION } from '../../shared/items-overview'
import { listClosed } from './board-archive'
import { STALE_DAYS } from './board-record-gaps'
import { allCards, isClosed } from './board-store'
import { busySessions } from './chat-locks'
import { listSessions, peekSessionLite, peekTodos } from './chat-store'
import {
  pendingAsk,
  pendingDispatch,
  pendingMount,
  pendingPlan
} from './chat-state'
import { findTaskBySession } from './tasks'
import { activeTodoList } from './todos'

const DAY_MS = 24 * 60 * 60 * 1000

/** 最近活动窗口（天）。`STALE_DAYS` 是唯一的「7」：窗口与停滞判定必须同一个数。 */
const WINDOW_DAYS = STALE_DAYS

/** 「进行中」最多露这么多条（其余折成「还有 N 条」）。 */
const ACTIVE_LIMIT = 12

/**
 * `<会话 id>@<updatedAt>` → 折叠出的清单。
 *
 * 为什么键里带 `updatedAt`：会话每次保存都会刷它，所以「键还在」就等于「清单没变」；
 * 会话一变，旧键自然失效、下一轮被清掉。不用 `mtime` 是因为索引里已经有 `updatedAt`，不必多一次 stat。
 */
const todoMemo = new Map<string, OverviewTodos>()

/** 折叠清单：**复用 `todos.ts` 的 `activeTodoList()`**，与对话流里那枚胶囊同一处实现。 */
function todosOf(sessionId: string, updatedAt: number, used: Set<string>): OverviewTodos {
  const key = `${sessionId}@${updatedAt}`
  used.add(key)
  const hit = todoMemo.get(key)
  if (hit) return hit
  const { todos, cancelled } = peekTodos(sessionId)
  const list = activeTodoList(todos, cancelled)
  /* 只下发展示要用的两样：清单名与条目（`createdAt` / `updatedAt` 总览里没人看）。 */
  const out: OverviewTodos = list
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
export function cardActivityAt(c: BoardCard): number {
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
 * 卡 → 总览里的样子。
 *
 * `daysAgo` 对未结卡是「距最近一次活动」（`cardActivityAt`，四者最大值），对已结项卡是「距结项」
 * （`closedAt`）——对一张做完的卡，「多久之前做完的」才有意义。`stale` 只看未结卡，且判据与界面显示的
 * `activityDaysAgo` 是**同一个数**（`activityDaysAgo >= WINDOW_DAYS`），不另算一遍毫秒差，免得出现
 * 「显示 7 天但没标停滞」这种自相矛盾。
 */
function toOverviewCard(c: BoardCard, now: number): OverviewCard {
  const closedAt = isClosed(c) ? (c.closedAt as number) : 0
  const lastActivityAt = cardActivityAt(c)
  const daysAgo = closedAt > 0 ? daysAgoOf(closedAt, now) : 0
  const activityDaysAgo = daysAgoOf(lastActivityAt, now)
  return {
    id: c.id,
    seq: c.seq,
    title: c.title,
    kind: c.kind,
    column: c.column,
    priority: c.priority ?? '',
    parentId: c.parentId ?? '',
    daysAgo,
    lastActivityAt,
    activityDaysAgo,
    /* 老卡可能两个时间戳都缺（`lastActivityAt === 0`）：那时说「0 天前动过」是假的，只能说不知道，故不算停滞。 */
    stale: closedAt === 0 && lastActivityAt > 0 && activityDaysAgo >= WINDOW_DAYS,
    closedAt,
    claims: (c.claims ?? [])
      .map((x) => ({ sessionId: x.sessionId, name: x.name ?? '', lastActiveAt: x.lastActiveAt }))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }
}

type PendingKind = '' | 'ask' | 'plan' | 'mount' | 'dispatch'

/** 一个会话的待决请求种类（多个同时存在时取最要紧的一个：ask > plan > mount > dispatch）。 */
function pendingKindOf(sessionId: string): PendingKind {
  for (const p of pendingAsk.values()) if (p.sessionId === sessionId) return 'ask'
  for (const p of pendingPlan.values()) if (p.sessionId === sessionId) return 'plan'
  for (const p of pendingMount.values()) if (p.sessionId === sessionId) return 'mount'
  for (const p of pendingDispatch.values()) if (p.sessionId === sessionId) return 'dispatch'
  return ''
}

/**
 * 一个会话是否「有东西可看」：7 天内在窗口内、且至少有一轮用户或助手消息。
 *
 * 为什么排除定时任务（`findTaskBySession` 非 null 的会话）：任务会话每跑一次就刷一次 `updatedAt`，
 * 留在最近事项里等于把自动跑的任务冒充成「你在推进的事」。
 */
function isVisibleSession(m: { id: string; updatedAt: number }, now: number): boolean {
  if (now - m.updatedAt > WINDOW_DAYS * DAY_MS) return false
  if (findTaskBySession(m.id)) return false
  return peekSessionLite(m.id).hasDialogue
}

/** 一轮里的行键：`card:<id>` / `session:<id>`（全局唯一，界面直接用）。 */
const cardKey = (id: string): string => `card:${id}`
const sessionKey = (id: string): string => `session:${id}`

/**
 * 拼一份总览。`now` 可注入（判据要把时间推后验证「7 天」这条线）。
 *
 * 三组：
 *  - **等你处理（`wait`）**：待决请求（会话行）+ 停在 `clarify` 列且窗口内有活动的卡（卡行）。
 *    子卡不单独成行（归到父卡下面），`cancel` 列的卡不进任何一组。
 *  - **进行中（`active`）**：在跑回合 / 有未完成清单的会话、在后续列且窗口内有活动的卡。
 *    最多 `ACTIVE_LIMIT` 条（`activeTotal` 给总数）。
 *  - **刚完成（`done`）**：窗口内结项卡、清单已全部完成的会话、刚交差的成员会话（`parentId` 非空）。
 */
export function itemsOverview(now: number = Date.now()): ItemsOverview {
  const used = new Set<string>()

  /* ── 会话 ──────────────────────────────────────────────────────────────── */
  const sessionRows: OverviewSession[] = listSessions()
    .filter((m) => m.archived !== true)
    .filter((m) => isVisibleSession(m, now))
    .map((m) => {
      const pendingKind = pendingKindOf(m.id)
      const lastActivityAt = typeof m.lastActivityAt === 'number' && m.lastActivityAt > 0 ? m.lastActivityAt : 0
      /* 会话的「最近动」= max(updatedAt, 带工具调用的收尾时刻)——任务要求「刚发生的动作能浮上来」。 */
      const last = Math.max(m.updatedAt, lastActivityAt)
      return {
        id: m.id,
        title: m.title,
        updatedAt: m.updatedAt,
        lastActivityAt,
        activityText: m.lastActivityText ?? '',
        daysAgo: daysAgoOf(last, now),
        parentId: m.parentId ?? '',
        /* 「有回合在跑」按**会话**查：`activeTurns` 的键是 turnId（`chat-turns.ts:530`），
           按会话取不到；`busySessions` 就是它的 sessionId → turnId 那一层（`chat-turns.ts:531`），
           两者是同一套状态。 */
        running: busySessions.has(m.id),
        pending: pendingKind !== '',
        pendingKind,
        todos: todosOf(m.id, m.updatedAt, used)
      }
    })

  /* ── 卡 ────────────────────────────────────────────────────────────────── */
  const openCards = allCards()
    .filter((c) => !isClosed(c) && typeof c.discardedAt !== 'number')
    /* 窗口过滤：只留最近 activity 在窗口内的（`cardActivityAt` 四者最大值，不是只看 updatedAt）。 */
    .filter((c) => cardActivityAt(c) > 0 && now - cardActivityAt(c) <= WINDOW_DAYS * DAY_MS)
    .map((c) => toOverviewCard(c, now))

  const closedCards = listClosed()
    .filter((c) => {
      const at = c.closedAt
      return typeof at === 'number' && now - at <= WINDOW_DAYS * DAY_MS
    })
    .map((c) => toOverviewCard(c, now))

  /* 子卡归类：父卡在未结列表里 → 子卡不单独成行（只在父卡行上标「N 个子卡」）；
     父卡不在（已结项 / 已删）时子卡自己成行，否则它会凭空消失。 */
  const openById = new Map(openCards.map((c) => [c.id, c]))
  const topCards: OverviewCard[] = []
  for (const c of openCards) {
    if (c.parentId && openById.has(c.parentId)) continue
    if (c.column === 'cancel') continue
    topCards.push(c)
  }

  const waitCards = topCards
    .filter((c) => c.column === 'clarify')
    .sort((a, b) => a.activityDaysAgo - b.activityDaysAgo)
  const movingCards = topCards
    .filter((c) => c.column !== 'clarify')
    .sort((a, b) => a.activityDaysAgo - b.activityDaysAgo)

  /* ── 等你处理 ──────────────────────────────────────────────────────────── */
  const wait: OverviewWait[] = []
  for (const s of sessionRows) {
    if (!s.pending) continue
    wait.push({
      key: sessionKey(s.id),
      kind: 'session',
      card: OVERVIEW_EMPTY_CARD,
      session: s,
      reason: 'pending',
      pendingKind: s.pendingKind,
      daysAgo: s.daysAgo
    })
  }
  for (const c of waitCards) {
    wait.push({
      key: cardKey(c.id),
      kind: 'card',
      card: c,
      session: OVERVIEW_EMPTY_SESSION,
      reason: 'clarify',
      pendingKind: '',
      daysAgo: c.activityDaysAgo
    })
  }
  /* 待决请求（会话）在前，clarify 卡在后；组内按「最近动」倒序（越新越靠前）。 */
  wait.sort((a, b) => {
    if ((a.kind === 'session') !== (b.kind === 'session')) return a.kind === 'session' ? -1 : 1
    return a.daysAgo - b.daysAgo
  })

  /* ── 进行中 ────────────────────────────────────────────────────────────── */
  const activeAll: OverviewActive[] = []
  for (const s of sessionRows) {
    if (s.pending) continue
    const hasTodos = s.todos.id !== '' && s.todos.items.some((x) => x.status !== 'completed')
    if (!s.running && !hasTodos) continue
    const chips: string[] = []
    if (s.running) chips.push('running')
    if (hasTodos) chips.push('todos')
    activeAll.push({
      key: sessionKey(s.id),
      kind: 'session',
      card: OVERVIEW_EMPTY_CARD,
      session: s,
      chips,
      daysAgo: s.daysAgo
    })
  }
  for (const c of movingCards) {
    activeAll.push({
      key: cardKey(c.id),
      kind: 'card',
      card: c,
      session: OVERVIEW_EMPTY_SESSION,
      chips: [c.column],
      daysAgo: c.activityDaysAgo
    })
  }
  activeAll.sort((a, b) => {
    /* 在跑的排前面，其余按「最近动」倒序——总览第一眼要看到「正在动的那几件」。 */
    const ar = a.kind === 'session' && a.session.running
    const br = b.kind === 'session' && b.session.running
    if (ar !== br) return ar ? -1 : 1
    return a.daysAgo - b.daysAgo
  })
  const activeTotal = activeAll.length
  const active = activeAll.slice(0, ACTIVE_LIMIT)

  /* ── 刚完成 ────────────────────────────────────────────────────────────── */
  const done: OverviewDone[] = []
  for (const c of closedCards) {
    done.push({
      key: cardKey(c.id),
      kind: 'card',
      card: c,
      session: OVERVIEW_EMPTY_SESSION,
      via: 'closed',
      daysAgo: c.daysAgo
    })
  }
  for (const s of sessionRows) {
    if (s.pending || s.running) continue
    if (s.parentId !== '') {
      /* 成员会话（`parentId` 非空）且刚有交差：近 7 天有活动的成员会话算「刚交差的成员」。 */
      done.push({
        key: sessionKey(s.id),
        kind: 'session',
        card: OVERVIEW_EMPTY_CARD,
        session: s,
        via: 'member',
        daysAgo: s.daysAgo
      })
      continue
    }
    if (s.todos.id === '' && peekTodosDone(s.id)) {
      done.push({
        key: sessionKey(s.id),
        kind: 'session',
        card: OVERVIEW_EMPTY_CARD,
        session: s,
        via: 'todos',
        daysAgo: s.daysAgo
      })
    }
  }
  done.sort((a, b) => a.daysAgo - b.daysAgo)

  /* 本轮没碰到的记忆键（会话被删 / 又变了一次）清掉，别让这张表跟着进程无界长大。 */
  for (const k of todoMemo.keys()) if (!used.has(k)) todoMemo.delete(k)

  const badge = wait.length + activeTotal

  return {
    at: now,
    windowDays: WINDOW_DAYS,
    activeLimit: ACTIVE_LIMIT,
    badge,
    wait,
    active,
    activeTotal,
    done
  }
}

/** 会话里有没有一份「已全部完成」的清单（`activeTodoList` 为 null 且有清单日志、最近一份清单全完成）。 */
function peekTodosDone(sessionId: string): boolean {
  const { todos, cancelled } = peekTodos(sessionId)
  /* `activeTodoList` 非 null = 有未完成清单（那是「进行中」）；为 null 且日志非空 = 要么清单全完成、
     要么被取消。被取消的不算「刚完成」。`cancelled` 记的是取消掉的清单 id，最后一份清单若在 cancelled
     里就不是「完成」。 */
  if (activeTodoList(todos, cancelled) !== null) return false
  const last = [...todos].reverse().find((t) => typeof t.id === 'string' && t.id !== '')
  if (!last) return false
  if (cancelled.includes(last.id)) return false
  return (last.items ?? []).length > 0 && (last.items ?? []).every((x) => x.status === 'completed')
}

/**
 * 注册 `items:overview`。
 *
 * 不注入窗口、不广播：这条通道**只读**，没有「变了」这回事——界面自己决定何时重取。
 * 也不带参数：总览是全局视角（跨会话、跨项目），没有「看哪个」这一说。
 */
export function registerItemsOverviewIpc(): void {
  ipcMain.handle('items:overview', (): ItemsOverview => itemsOverview())
}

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
 * （`closedAt`）——对一张做完的卡，「多久之前做完的」才有意义。
 *
 * 这里**不再出 `stale` 字段**（#59 复核删掉）：窗口过滤是「毫秒级 `now - lastActivityAt <= WINDOW_DAYS * DAY_MS`」，
 * 而 `stale` 用的是「向下取整的天数 >= WINDOW_DAYS」，两者在边界上不一致（会出现「在列表里且 stale」并存）；
 * 且没有任何消费方读它。要表达「快停滞了」，界面用 `activityDaysAgo` 自己判即可，别在协议里留第二个口径。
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

/** 一轮里的行键：`card:<id>` / `session:<id>`（全局唯一，界面直接用）。 */
const cardKey = (id: string): string => `card:${id}`
const sessionKey = (id: string): string => `session:${id}`

/**
 * 拼一份总览。`now` 可注入（判据要把时间推后验证「7 天」这条线）。
 *
 * 三组（**一个会话只进一组**，`wait` / `active` 已收的不再进 `done`）：
 *  - **等你处理（`wait`）**：待决请求（会话行）+ 停在 `clarify` 列且窗口内有活动的卡（卡行）。
 *    子卡不单独成行（归到父卡下面），`cancel` 列的卡不进任何一组。
 *  - **进行中（`active`）**：在跑回合 / 有未完成清单的会话、在后续列且窗口内有活动的卡。
 *    最多 `ACTIVE_LIMIT` 条（`activeTotal` 给总数）。
 *  - **刚完成（`done`）**：窗口内结项卡、清单已全部完成的会话、刚交差且正常结束的成员会话
 *    （按主对话 `members[].last` 判，见下面执行处的注释）。
 */
export function itemsOverview(now: number = Date.now()): ItemsOverview {
  const used = new Set<string>()

  /* ── 会话 ──────────────────────────────────────────────────────────────── */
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
  const sessionRows: OverviewSession[] = allSessions
    .filter((m) => m.archived !== true)
    .filter((m) => isVisibleSession(m, now))
    .map((m) => {
      const pendingKind = pendingKindOf(m.id)
      const lastActivityAt = typeof m.lastActivityAt === 'number' && m.lastActivityAt > 0 ? m.lastActivityAt : 0
      /* 会话的「最近动」= max(updatedAt, 带工具调用的收尾时刻)——任务要求「刚发生的动作能浮上来」。 */
      const last = sessionActivityAt(m)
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
  /*
   * **一个会话只进一组**（#59 复核）：`wait` / `active` 已经收走的会话不再进 `done`。
   * 这两组已经覆盖了全部「有待决 / 在跑 / 有未完成清单」的会话，所以下面不再单独判 `pending` / `running`。
   * 以前没这条：`mem-with-todos`（成员会话 + 未完成清单）会同时出现在「进行中」与「刚完成」，
   * 同一件事两行、一处说在做一处说做完了。注意用 `activeAll` 而不是截断后的 `active`——
   * 超出 `ACTIVE_LIMIT` 的会话只是没露出来，它仍在「进行中」里。
   */
  const taken = new Set<string>([...wait.map((x) => x.key), ...activeAll.map((x) => x.key)])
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
  /*
   * 成员会话的「刚交差」**不靠 `parentId` 猜**，读主对话里的成员条目：`recordConclusion()`
   * （`chat-members.ts`）在每轮成员回合收尾时把 `last = { text, at, status }` 写进**主对话**的
   * `members[]` 并落盘——这是唯一「可重算、不靠猜」的交差信号（比从消息里找工具调用稳，也不受压缩影响）。
   * 三条同时满足才算：
   *  - `last.status === 'done'`：正常结束才叫交差；`failed`（出错）/ `stopped`（被叫停）不是；
   *  - `last.at` 在窗口内：刚交的；
   *  - 会话不在 `taken` 里：还在跑 / 有待决 / 还有未完成清单的不算做完。
   * 只判 `parentId !== ''` 会把「建了还没跑过」「只跟用户聊了一句」「任务没做完」的成员全算成刚完成。
   */
  for (const s of sessionRows) {
    if (taken.has(sessionKey(s.id))) continue
    if (s.parentId !== '') {
      const last = memberLast.get(s.id)
      if (!last || last.status !== 'done' || now - last.at > WINDOW_DAYS * DAY_MS) continue
      done.push({
        key: sessionKey(s.id),
        kind: 'session',
        card: OVERVIEW_EMPTY_CARD,
        session: s,
        via: 'member',
        daysAgo: daysAgoOf(last.at, now)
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

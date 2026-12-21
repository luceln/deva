/**
 * 事项总览：一条**只读**聚合（`items:overview`）——「一句话事项」形状（#76）。
 *
 * ## 它解决什么
 *
 * 用户同时推进几件事，切到别的会话后前面那几件就看不见了。这里把这些线索一次拼好：最近 7 天有活动的
 * 看板卡、会话、待决请求。**不落盘、不改任何存储、不新增协议存储**——零写入就能回答「最近在做什么」。
 *
 * ## #59 重做的口径（用户已定案，仍有效）
 *
 * - **窗口 7 天**（`WINDOW_DAYS`）：卡与会话都只留窗口内有活动的；窗口外的根本不进结果。
 * - **卡的活动时间**：取 `max(updatedAt, enteredColumnAt, 最新 milestone.at, 最新 commit.at)` 四者最大值。
 *   任何写入（含评论）刷新 `updatedAt` 都算活动；`enteredColumnAt` / milestone / commit 补上「往前推进」的
 *   信号，也是老数据缺 `updatedAt` 时的兜底。不能只看 `updatedAt` 一个字段
 *   （协议见 `shared/board-protocol.ts`）。
 * - **状态位与天数在主进程算好**（`wait` / `active` / `done`）：渲染层拿到的是现成的事项与算好的天数，
 *   不再自己 `Date.now()` 算一遍。去掉「7 天以上没动」那一组。
 * - **待决请求是「等你处理」的权威来源**：`chat-state.ts` 的 `pendingAsk` / `pendingPlan` /
 *   `pendingMount` / `pendingDispatch` 按 `sessionId` 归到会话上；不再依赖渲染层
 *   `sessionStates[].attention`（那只覆盖本次运行打开过的会话）。
 * - **在跑**按 `busySessions`（`chat-locks.ts`，`activeTurns` 的 sessionId → turnId 那一层）查。
 * - **入口徽标** = 「等你处理 + 进行中」条数（`badge`），放在本结构里，不新增 IPC。
 *
 * ## 阶段 B 的形状（#76）
 *
 * - **一条事项 = 一个对象**（`SentenceItem`）：状态位 `state`（wait / active / done）+ 原因 `reason` /
 *   全部原因 `reasons` + 关联的卡 `cards` / 会话 `sessions`。旧的三组（`wait` / `active` / `done` 各自带
 *   整张卡 / 整个会话）退场成状态位，本文件只把每行收成一条事项，**不再下发整张卡 / 整个会话**。
 * - **工作项归到归类事项的关联卡**：归类卡是容器，不单独成行——归类事项的 `cards` 带上它的全部子孙卡
 *   （递归，`cancel` 列不算）；归类不在未结列表（已结项 / 已删）时工作项自己成行，否则它会凭空消失。
 * - **去重合并**（架构 R1–R7，`items-merge.ts`）：共享 `card:<id>` / `session:<id>` 的多条事项用并查集
 *   合成一条，状态取最紧急、原因全留、引用并集去重、`daysAgo` 取最小；`badge` 用合并后的
 *   `wait + active` 条数。**合并只在这一层做**，渲染层不再去重（R6）。
 * - **AI 一句话不在这里生成**：本文件只产出事项与「给模型看的物料」（`material`，不进协议）以及
 *   缓存指纹的成员戳（`signature`），由 `items-summarize.ts` 的 `attachSentences()` 补 `sentence`
 *   与 `summary` 生成态。物料基于**合并后**的事实拼（R5 / R7）。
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
import type { BrowserWindow } from 'electron'
import type { BoardCard, BoardColumn } from '../../shared/board-protocol'
import { BOARD_COLUMN_LABEL } from '../../shared/board-protocol'
import type {
  SentenceCardRef,
  SentenceItem,
  SentenceOverview,
  SentenceSessionRef,
  SentenceState
} from '../../shared/items-overview'
import { listClosed } from './board-archive'
import { STALE_DAYS } from './board-record-gaps'
import { allCards, isClosed } from './board-store'
import { busySessions } from './chat-locks'
import { listSessions, peekSessionLite, peekTodos } from './chat-store'
import { pendingAsk, pendingDispatch, pendingMount, pendingPlan } from './chat-state'
import { getConfig } from './config'
import { attachSentences, setItemsWindow } from './items-summarize'
import {
  membersSignature,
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

/** 「进行中」最多露这么多条（其余只计入 `badge`，不逐条下发）。 */
const ACTIVE_LIMIT = 12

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
 * 卡 → 聚合行。
 *
 * `daysAgo` 对未结卡是 0（不用），对已结项卡是「距结项」（`closedAt`）——对一张做完的卡，
 * 「多久之前做完的」才有意义；「最近一次活动」统一看 `activityDaysAgo`。
 *
 * 这里**不再出 `stale` 字段**（#59 复核删掉）：窗口过滤是「毫秒级 `now - lastActivityAt <= WINDOW_DAYS * DAY_MS`」，
 * 而 `stale` 用的是「向下取整的天数 >= WINDOW_DAYS」，两者在边界上不一致（会出现「在列表里且 stale」并存）；
 * 且没有任何消费方读它。要表达「快停滞了」，界面用 `activityDaysAgo` 自己判即可，别在协议里留第二个口径。
 */
function toCardRow(c: BoardCard, now: number): MergeCard {
  const closedAt = isClosed(c) ? (c.closedAt as number) : 0
  const lastActivityAt = cardActivityAt(c)
  return {
    id: c.id,
    seq: c.seq,
    title: c.title,
    column: c.column,
    parentId: c.parentId ?? '',
    daysAgo: closedAt > 0 ? daysAgoOf(closedAt, now) : 0,
    activityDaysAgo: daysAgoOf(lastActivityAt, now),
    updatedAt: typeof c.updatedAt === 'number' ? c.updatedAt : 0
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

/** 一行事项的键：`card:<id>` / `session:<id>`（全局唯一，界面直接用）。 */
const cardKey = (id: string): string => `card:${id}`
const sessionKey = (id: string): string => `session:${id}`

/** 一条聚合出的事项 + 给模型看的物料 + 缓存指纹的成员戳（后两者不进协议）。 */
export interface ItemsOverviewEntry {
  item: SentenceItem
  material: string
  /** 合并后成员的 `(id, updatedAt)` 排序集合（R5）：`items-summarize` 用它做缓存指纹的一部分。 */
  signature: string
}

/** 聚合结果草稿：`sentence` 全为空串、`summary` 还没定，由 `items-summarize.attachSentences()` 补上。 */
export interface ItemsOverviewDraft {
  at: number
  windowDays: number
  badge: number
  entries: ItemsOverviewEntry[]
}

/**
 * 拼一份总览（不含 AI 一句话）。`now` 可注入（判据要把时间推后验证「7 天」这条线）。
 *
 * 状态位三档（**一个会话只进一档**，`wait` / `active` 已收的不再进 `done`）：
 *  - **等你处理（`wait`）**：待决请求（会话行）+ 停在 `clarify` 列且窗口内有活动的卡（卡行）。
 *    工作项不单独成行（归到归类事项的 `cards` 里），`cancel` 列的卡不进任何一档。
 *  - **进行中（`active`）**：在跑回合 / 有未完成清单的会话、在后续列且窗口内有活动的卡。
 *    最多 `ACTIVE_LIMIT` 条（`badge` 仍按合并后的总数算）。
 *  - **刚完成（`done`）**：窗口内结项卡、清单已全部完成的会话、刚交差且正常结束的成员会话
 *    （按主对话 `members[].last` 判，见下面执行处的注释）。
 *
 * 返回顺序就是界面渲染顺序：等你处理 → 进行中 → 已完成，组内按「最近动」倒序；
 * 最后经 `mergeItems()` 合并共享身份键的事项（合并后顺序 = 胜出成员所在组的位置）。
 */
export function collectItemsOverview(now: number = Date.now()): ItemsOverviewDraft {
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
  const sessionRows: MergeSession[] = allSessions
    .filter((m) => m.archived !== true)
    .filter((m) => isVisibleSession(m, now))
    .map((m) => {
      const pendingKind = pendingKindOf(m.id)
      /* 会话的「最近动」= max(updatedAt, 带工具调用的收尾时刻)——任务要求「刚发生的动作能浮上来」。 */
      const last = sessionActivityAt(m)
      return {
        id: m.id,
        title: m.title,
        activityText: m.lastActivityText ?? '',
        daysAgo: daysAgoOf(last, now),
        parentId: m.parentId ?? '',
        /* 「有回合在跑」按**会话**查：`activeTurns` 的键是 turnId（`chat-turns.ts:530`），
           按会话取不到；`busySessions` 就是它的 sessionId → turnId 那一层（`chat-turns.ts:531`），
           两者是同一套状态。 */
        running: busySessions.has(m.id),
        pending: pendingKind !== '',
        pendingKind,
        todos: todosOf(m.id, m.updatedAt, used),
        updatedAt: m.updatedAt
      }
    })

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

  /* 工作项归类：归类在未结列表里 → 工作项不单独成行（作为归类事项的关联卡出现，见下面的 `cardsOf`）；
     归类不在（已结项 / 已删）时工作项自己成行，否则它会凭空消失。 */
  const openById = new Map(openCards.map((c) => [c.id, c]))
  const topCards: MergeCard[] = []
  for (const c of openCards) {
    if (c.parentId && openById.has(c.parentId)) continue
    if (c.column === 'cancel') continue
    topCards.push(c)
  }

  /*
   * 窗口内全部卡（未结 + 结项）按 `parentId` 建表：一条卡事项的 `cards` = 自己 + 全部子孙卡（递归），
   * 对应 phase-a「归类卡是容器，只作为容器被并入事项的关联卡」。`cancel` 列的卡不进任何事项（也不当关联卡）。
   * 这张表只建一次；子孙卡自己去重（`seen`）防脏数据里的环。
   */
  const childrenByParent = new Map<string, MergeCard[]>()
  for (const c of [...openCards, ...closedCards]) {
    if (!c.parentId || c.column === 'cancel') continue
    const list = childrenByParent.get(c.parentId)
    if (list) list.push(c)
    else childrenByParent.set(c.parentId, [c])
  }
  const cardsOf = (root: MergeCard): MergeCard[] => {
    const out: MergeCard[] = [root]
    const seen = new Set<string>([root.id])
    const queue = [...(childrenByParent.get(root.id) ?? [])]
    while (queue.length > 0) {
      const c = queue.shift() as MergeCard
      if (seen.has(c.id)) continue
      seen.add(c.id)
      out.push(c)
      for (const child of childrenByParent.get(c.id) ?? []) queue.push(child)
    }
    return out
  }

  const waitCards = topCards
    .filter((c) => c.column === 'clarify')
    .sort((a, b) => a.activityDaysAgo - b.activityDaysAgo)
  const movingCards = topCards
    .filter((c) => c.column !== 'clarify')
    .sort((a, b) => a.activityDaysAgo - b.activityDaysAgo)

  const sessionRowOf = (s: MergeSession, state: SentenceState, reason: string, daysAgo: number): MergeItem => ({
    key: sessionKey(s.id),
    state,
    reason,
    reasons: [reason],
    cards: [],
    sessions: [s],
    daysAgo
  })
  const cardRowOf = (c: MergeCard, state: SentenceState, reason: string, daysAgo: number): MergeItem => ({
    key: cardKey(c.id),
    state,
    reason,
    reasons: [reason],
    cards: cardsOf(c),
    sessions: [],
    daysAgo
  })

  /* ── 等你处理 ──────────────────────────────────────────────────────────── */
  const wait: MergeItem[] = []
  for (const s of sessionRows) {
    if (!s.pending) continue
    wait.push(sessionRowOf(s, 'wait', s.pendingKind, s.daysAgo))
  }
  for (const c of waitCards) {
    wait.push(cardRowOf(c, 'wait', 'clarify', c.activityDaysAgo))
  }
  /* 待决请求（会话）在前，clarify 卡在后；组内按「最近动」倒序（越新越靠前）。 */
  wait.sort((a, b) => {
    const as = a.sessions.length > 0
    const bs = b.sessions.length > 0
    if (as !== bs) return as ? -1 : 1
    return a.daysAgo - b.daysAgo
  })

  /* ── 进行中 ────────────────────────────────────────────────────────────── */
  const activeAll: MergeItem[] = []
  for (const s of sessionRows) {
    if (s.pending) continue
    const hasTodos = s.todos.id !== '' && s.todos.items.some((x) => x.status !== 'completed')
    if (!s.running && !hasTodos) continue
    activeAll.push(sessionRowOf(s, 'active', s.running ? 'running' : 'todos', s.daysAgo))
  }
  for (const c of movingCards) {
    activeAll.push(cardRowOf(c, 'active', c.column, c.activityDaysAgo))
  }
  activeAll.sort((a, b) => {
    /* 在跑的排前面，其余按「最近动」倒序——总览第一眼要看到「正在动的那几件」。 */
    const ar = a.sessions.some((s) => s.running)
    const br = b.sessions.some((s) => s.running)
    if (ar !== br) return ar ? -1 : 1
    return a.daysAgo - b.daysAgo
  })

  /* ── 刚完成 ────────────────────────────────────────────────────────────── */
  /*
   * **一个会话只进一档**（#59 复核）：`wait` / `active` 已经收走的会话不再进 `done`。
   * 这两档已经覆盖了全部「有待决 / 在跑 / 有未完成清单」的会话，所以下面不再单独判 `pending` / `running`。
   * 以前没这条：`mem-with-todos`（成员会话 + 未完成清单）会同时出现在「进行中」与「刚完成」，
   * 同一件事两行、一处说在做一处说做完了。注意用 `activeAll` 而不是截断后的 `active`——
   * 超出 `ACTIVE_LIMIT` 的会话只是没露出来，它仍在「进行中」里。
   */
  const taken = new Set<string>([...wait.map((x) => x.key), ...activeAll.map((x) => x.key)])
  const done: MergeItem[] = []
  for (const c of closedCards) {
    done.push(cardRowOf(c, 'done', 'closed', c.daysAgo))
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
      done.push(sessionRowOf(s, 'done', 'member', daysAgoOf(last.at, now)))
      continue
    }
    if (s.todos.id === '' && peekTodosDone(s.id)) {
      done.push(sessionRowOf(s, 'done', 'todos', s.daysAgo))
    }
  }
  done.sort((a, b) => a.daysAgo - b.daysAgo)

  /* 本轮没碰到的记忆键（会话被删 / 又变了一次）清掉，别让这张表跟着进程无界长大。 */
  for (const k of todoMemo.keys()) if (!used.has(k)) todoMemo.delete(k)

  /* ── 去重合并（架构 R1–R7）────────────────────────────────────────────────
   * 共享 `card:<id>` / `session:<id>` 的事项用并查集合成一条（传递闭包）：状态取最紧急、原因全留、
   * 引用并集去重、`daysAgo` 取最小。**合并只在主进程这一层做**（R6），渲染层不再去重。
   * 例：归类结项（done 行带工作项）而工作项还在做（工作项自己成 active 行）→ 两行共享工作项 id → 合成一条。
   */
  const merged = mergeItems([...wait, ...activeAll, ...done])
  const waitItems = merged.filter((x) => x.state === 'wait')
  const activeItems = merged.filter((x) => x.state === 'active')
  const doneItems = merged.filter((x) => x.state === 'done')
  /* R6：`badge` 用**合并后**的「等你处理 + 进行中」条数（未截断的总数）。 */
  const badge = waitItems.length + activeItems.length
  const zh = String(getConfig().locale ?? 'zh-CN') !== 'en'
  const entries = [...waitItems, ...activeItems.slice(0, ACTIVE_LIMIT), ...doneItems].map((it) => toEntry(it, zh))

  return { at: now, windowDays: WINDOW_DAYS, badge, entries }
}

const cardRefOf = (c: MergeCard): SentenceCardRef => ({
  id: c.id,
  seq: c.seq,
  title: c.title,
  column: c.column,
  activityDaysAgo: c.activityDaysAgo
})

const sessionRefOf = (s: MergeSession): SentenceSessionRef => ({
  id: s.id,
  title: s.title,
  activityDaysAgo: s.daysAgo
})

/** 合并后的事项 → 协议事项 + 模型物料 + 缓存指纹的成员戳。 */
function toEntry(item: MergeItem, zh: boolean): ItemsOverviewEntry {
  return {
    item: {
      key: item.key,
      sentence: '',
      state: item.state,
      reason: item.reason,
      reasons: item.reasons,
      cards: item.cards.map(cardRefOf),
      sessions: item.sessions.map(sessionRefOf),
      daysAgo: item.daysAgo
    },
    material: materialOf(item, zh),
    signature: membersSignature(item)
  }
}

/** 原因 token → 物料里的一句人话（`reason` 是给界面查词条用的 token，模型看不懂）。 */
function reasonText(state: SentenceState, r: string, zh: boolean): string {
  if (r === 'closed') return zh ? '卡已结项' : 'card closed'
  if (r === 'member') return zh ? '成员刚交差' : 'delivered by a member'
  if (r === 'ask') return zh ? '等你回答' : 'waiting for your answer'
  if (r === 'plan') return zh ? '等你确认方案' : 'waiting for plan approval'
  if (r === 'mount') return zh ? '等你挂载工作区' : 'waiting for a workspace'
  if (r === 'dispatch') return zh ? '等你派发成员' : 'waiting for dispatch'
  if (r === 'clarify') return zh ? '卡在待澄清列' : 'stuck in the to-clarify column'
  if (r === 'running') return zh ? '正在跑回合' : 'turn running'
  if (r === 'todos') {
    if (state === 'done') return zh ? '清单已全部完成' : 'todo list completed'
    return zh ? '清单还有未完成项' : 'todo list has open items'
  }
  if (r === 'pending') return zh ? '等你处理' : 'waiting on you'
  const col = BOARD_COLUMN_LABEL[r as BoardColumn]
  if (col) return zh ? `在「${col}」列` : `in the ${r} column`
  return r
}

/**
 * 给模型看的物料：**合并后**一条事项的事实（状态 + 全部原因 + 全部关联卡 + 全部关联会话 + 最近原话 + 清单）。
 * 合并后的事实只写一遍（R5 / R7：先合并再生成，同一事实不说两遍）。
 *
 * **不放「几天前」这类相对时间**：它天天变，放进物料会让缓存指纹天天失效、每条事项每天重调一次模型；
 * 「多久之前」由界面用 `daysAgo` 显示，不需要模型复述。
 */
function materialOf(item: MergeItem, zh: boolean): string {
  const lines: string[] = []
  const stateText = zh
    ? item.state === 'wait'
      ? '等你处理'
      : item.state === 'active'
        ? '进行中'
        : '已完成'
    : item.state === 'wait'
      ? 'waiting on the user'
      : item.state === 'active'
        ? 'in progress'
        : 'done'
  const why = item.reasons.map((r) => reasonText(item.state, r, zh)).join(zh ? '；' : '; ')
  lines.push(zh ? `状态：${stateText}${why ? `（${why}）` : ''}` : `State: ${stateText}${why ? ` (${why})` : ''}`)
  for (const c of item.cards) {
    const col = zh ? BOARD_COLUMN_LABEL[c.column] : c.column
    lines.push(
      zh ? `看板卡：#${c.seq} ${c.title}（所在列：${col}）` : `Board card: #${c.seq} ${c.title} (column: ${col})`
    )
  }
  for (const s of item.sessions) {
    lines.push(zh ? `会话：${s.title || '（未命名）'}` : `Session: ${s.title || '(untitled)'}`)
    if (s.activityText) lines.push(zh ? `最近用户原话：${s.activityText}` : `Latest user message: ${s.activityText}`)
    if (s.todos.id !== '') {
      const done = s.todos.items.filter((x) => x.status === 'completed').length
      const rest = s.todos.items
        .filter((x) => x.status !== 'completed')
        .map((x) => x.content)
        .slice(0, 3)
      const head = zh
        ? `清单「${s.todos.title}」：${done}/${s.todos.items.length} 已完成`
        : `Todo list "${s.todos.title}": ${done}/${s.todos.items.length} done`
      lines.push(rest.length > 0 ? `${head}${zh ? `；未完成：${rest.join('、')}` : `; remaining: ${rest.join('; ')}`}` : head)
    }
  }
  return lines.join('\n')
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
 * 不注入窗口、不带参数：总览是全局视角（跨会话、跨项目），没有「看哪个」这一说。
 * 首次取数时 AI 一句话还没生成 → `summary: 'pending'`，主进程在后台生成（`items-summarize.ts`），
 * 每个指纹生成完（成功或失败）会推一次 `items:overview-changed`（无载荷），界面据此重取
 * 即可拿到 `ok` / `unavailable`，不必轮询、也不必重开面板。
 *
 * `getWindow` 只用于上面那条推送（生成通知）；窗口不存在 / 已销毁时静默跳过。
 */
export function registerItemsOverviewIpc(getWindow?: () => BrowserWindow | null): void {
  if (getWindow) setItemsWindow(getWindow)
  ipcMain.handle('items:overview', (): SentenceOverview => attachSentences(collectItemsOverview()))
}

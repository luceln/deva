/**
 * 事项总览：一条**只读**聚合（`items:overview`）。
 *
 * ## 它解决什么
 *
 * 用户同时推进几件事，切到别的会话后前面那几件就看不见了。这里把这些线索一次拼好：各会话的当前清单、
 * 看板未结卡、最近结项。**不落盘、不改任何存储、不新增协议**——零写入就能回答七成问题，先验证视角对不对。
 *
 * ## 三条不能违反的约束（都被人踩过）
 *
 * 1. **不用 `listCards()`**：它在 `board-store.ts:768` 有两道过滤，其中 `!isClosed(c)` 把结项卡剔掉，
 *    而「最近做完的事」正是用户要看的。未结卡用 `allCards()` 自己筛，已结项用 `listClosed()`。
 * 2. **阈值只有一个**：`STALE_DAYS`（`board-record-gaps.ts:46`）。这里不再出现第二个「7」。
 * 3. **「多久没动」在主进程算**：`cardLastAt()` 的主进程原件在 `board-record-gaps.ts:173`，渲染层那个是
 *    转导出。让渲染层再算一遍就是两套口径，迟早给出两个数。
 *
 * ## 为什么要读每个会话的待办
 *
 * `chat:list-sessions` 只回 `ChatSessionMeta`（`chat-store.ts:261`），**不含 todos**——清单在会话文件里。
 * 所以只能在主进程逐个读。读的是 `peekTodos()` 而不是 `getSession()`：后者会把整条对话塞进
 * `sessionCache` 常驻，几百条会话就是几百 MB。解析结果按 `<会话 id>@<updatedAt>` 记在
 * `todoMemo` 里，只有会话真的变了才重读；没被本轮用到的键当场清掉。
 */
import { ipcMain } from 'electron'
import type { BoardCard } from '../../shared/board-protocol'
import type { ItemsOverview, OverviewCard, OverviewSession, OverviewTodos } from '../../shared/items-overview'
import { listClosed } from './board-archive'
import { STALE_DAYS, cardLastAt } from './board-record-gaps'
import { allCards, isClosed } from './board-store'
import { busySessions } from './chat-locks'
import { listSessions, peekTodos } from './chat-store'
import { activeTodoList } from './todos'

const DAY_MS = 24 * 60 * 60 * 1000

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
 * 卡 → 总览里的样子。
 *
 * `daysAgo` 对未结卡算「距最近一次动」（`cardLastAt`），对已结项卡算「距做完」——对一张做完的卡，
 * 「多久之前做完的」才有意义。`stale` 只看未结卡，且判据与界面显示的 `daysAgo` 是**同一个数**
 * （`daysAgo >= STALE_DAYS`），不另算一遍毫秒差，免得出现「显示 7 天但没标停滞」这种自相矛盾。
 */
function toOverviewCard(c: BoardCard, now: number): OverviewCard {
  const closedAt = isClosed(c) ? (c.closedAt as number) : 0
  const last = closedAt > 0 ? closedAt : cardLastAt(c)
  /* 老卡可能两个时间戳都缺（`last === 0`）：那时说「0 天前动过」是假的，只能说不知道，故不算停滞。 */
  const daysAgo = last > 0 ? Math.max(0, Math.floor((now - last) / DAY_MS)) : 0
  return {
    id: c.id,
    seq: c.seq,
    title: c.title,
    kind: c.kind,
    column: c.column,
    priority: c.priority ?? '',
    parentId: c.parentId ?? '',
    daysAgo,
    stale: closedAt === 0 && last > 0 && daysAgo >= STALE_DAYS,
    closedAt,
    claims: (c.claims ?? [])
      .map((x) => ({ sessionId: x.sessionId, name: x.name ?? '', lastActiveAt: x.lastActiveAt }))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }
}

/**
 * 拼一份总览。`now` 可注入（判据要把时间推后验证「7 天」这条线）。
 *
 * 三段的取数口径：
 *  - **会话**：跳过已归档的；只留「有东西可看」的（在跑回合，或带一份未完成的清单）。
 *    既没在跑、也没清单的会话没有可看的东西——把整份会话列表再抄一遍不叫总览。
 *  - **未结卡**：`allCards()` 里排除已结项与回收站（回收站的卡不该出现在任何「在做的事」里）。
 *    `cancel` 列与子卡**不过滤**，各自带 `column` / `parentId` 由界面决定怎么摆。
 *  - **最近结项**：`listClosed()`（已按结项时间降序）里取 `staleDays` 天以内的。
 */
export function itemsOverview(now: number = Date.now()): ItemsOverview {
  const used = new Set<string>()
  const sessions: OverviewSession[] = listSessions()
    .filter((m) => m.archived !== true)
    .map((m) => ({
      id: m.id,
      title: m.title,
      updatedAt: m.updatedAt,
      parentId: m.parentId ?? '',
      /* 「有回合在跑」按**会话**查：`activeTurns` 的键是 turnId（`chat-turns.ts:530`），
         按会话取不到；`busySessions` 就是它的 sessionId → turnId 那一层（`chat-turns.ts:531`），
         两者是同一套状态。 */
      running: busySessions.has(m.id),
      todos: todosOf(m.id, m.updatedAt, used)
    }))
    .filter((s) => s.running || s.todos.id !== '')
    /* 在跑的排前面，其余按更新时间倒序——总览第一眼要看到「正在动的那几件」。 */
    .sort((a, b) => (a.running === b.running ? b.updatedAt - a.updatedAt : a.running ? -1 : 1))

  const openCards = allCards()
    .filter((c) => !isClosed(c) && typeof c.discardedAt !== 'number')
    .map((c) => toOverviewCard(c, now))

  const closedCards = listClosed()
    .filter((c) => {
      const at = c.closedAt
      return typeof at === 'number' && now - at <= STALE_DAYS * DAY_MS
    })
    .map((c) => toOverviewCard(c, now))

  /* 本轮没碰到的记忆键（会话被删 / 又变了一次）清掉，别让这张表跟着进程无界长大。 */
  for (const k of todoMemo.keys()) if (!used.has(k)) todoMemo.delete(k)

  return { at: now, staleDays: STALE_DAYS, sessions, openCards, closedCards }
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

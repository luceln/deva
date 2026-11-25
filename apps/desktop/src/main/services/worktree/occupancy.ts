import { listSessions, type ChatSessionMeta } from '../chat-store'
import { compareKeyOfPath } from './paths'

/**
 * 会话与工作区的**一对一占用**判定（W2 / AC2 / AC3）。
 *
 * ## 为什么需要它
 *
 * 用户拍板「工作区就是一个 worktree，一个会话一个 worktree」（本包任务书 §已经定了的）：
 * 同一个工作区被两个会话同时写，是「两边各自 commit、互相看不到对方改动」这类静默写坏的来源。
 * 之前没有任何占用概念 —— 两个会话挂同一个 `focusRoot` 完全合法，改到冲突为止。
 *
 * ## 为什么占用关系是**反查**出来的，不是存下来的
 *
 * `brief.ts:9-12` 已拍板：会话与 worktree 的关联只按「`focusRoot` 是否等于 worktree 路径」判定，
 * **不在 `WorktreeRecord` 上反向记 sessionId 列表**（列表会漂、要维护）。
 * 占用同理：以 `focusRoot` 归一化后的 compareKey 为键反查会话，改挂后占用自然消失，无需清理。
 * 存一份占用表反而要处理「会话被删 / 被归档 / 改挂」三种失同步。
 *
 * ## 为什么不复用 `lock.ts` 的 `withGitLock`
 *
 * 那是 **git 写操作**的锁：进程内 Promise、不落盘、禁止嵌套（`lock.ts:47`）。
 * 它是「同一时刻只能跑一条 git 命令」，不是「这个目录归哪个会话」——后者要跨重启存活、
 * 要在用户选目录的瞬间就给出答案，与 git 命令是否在跑无关。
 *
 * ## 为什么成员会话不算占用（这条最要紧）
 *
 * 成员天然与主对话共用目录：`createMember` 的 `resolveMemberFolder(folder, mainRoot)` 在
 * 「成员负责整个工作区」时解析结果**就等于** `mainRoot`。若按 `focusRoot` 无差别判占用，
 * **每一个成员都会被自己的主对话挡住**，成员功能直接不可用。
 * 主对话与它自己的成员属于同一棵协作树（`parentId` 指回主对话），内部共享目录是设计如此，
 * 要挡的是「两棵互不相干的树同时写同一个目录」。
 */

/** 占用者：谁在占这个工作区（AC3 要点名，所以必须带可读标题）。 */
export interface WorkspaceOccupant {
  sessionId: string
  /** 会话标题；空标题的会话用 id 兜底，保证提示里永远有可指认的东西。 */
  title: string
}

/** 一次占用判定的结果。`ok: true` = 没人占，可以挂。 */
export type OccupancyCheck =
  | { ok: true }
  | { ok: false; occupant: WorkspaceOccupant; message: string }

/**
 * 把一个会话标题整理成提示里可读的样子。
 *
 * 为什么空标题要退到 id 而不是写「未命名会话」：用户有多个空标题会话时，
 * 「未命名会话在占」等于没说清是谁 —— 而 AC3 要求的正是点名。
 */
function occupantOf(m: ChatSessionMeta): WorkspaceOccupant {
  const title = (m.title ?? '').trim()
  return { sessionId: m.id, title: title || m.id }
}

/**
 * 两个**不同**会话是否属于同一棵协作树（同一主对话 + 它的全部成员）。
 *
 * ## 判据：树根相同，不只看直接父子
 *
 * 成员的 `parentId` 指回主对话，主对话本身没有 `parentId`，所以「树根」= `parentId ?? id`。
 * 根相同即同树。
 *
 * ⚠️ **这里必须判树根，不能只判直接父子**。只判 `a.parentId === b.id || b.parentId === a.id`
 * 会把同一主对话下的两个成员（兄弟）判成两棵不同的树，于是：
 *   · 主对话派第二个成员时，第一个成员会被当成「外部占用者」把它挡住 —— **正常用法被堵死**。
 *
 * 产品语义是「一个会话一个 worktree」：**会话之间的冲突**，不是成员之间的。
 * 主对话和它的全部成员共用同一个 worktree 是设计目的（`resolveMemberFolder('.', mainRoot)`
 * 解析结果就等于 `mainRoot`），成员本来就是这棵树内部的并行分工，不该互相挡。
 * 真正要拦的是**两棵不同的协作树**绑到同一个 worktree 上。
 *
 * 「是不是自己」不在这里判：那由调用方显式 `continue`，两件事分开写，
 * 否则「排除自己」那条规则会被这里的 `a.id === b.id` 悄悄覆盖、删掉了也测不出来（判据空转）。
 */
function sameTree(a: ChatSessionMeta, b: ChatSessionMeta): boolean {
  return (a.parentId ?? a.id) === (b.parentId ?? b.id)
}

/**
 * 反查某个工作区当前被哪个会话占用。
 *
 * `sessionId` 是**发起本次挂载的会话**：它自己本来挂在这个目录上时不算冲突
 * （重新挂同一个目录、或只是把当前会话再确认一次，都不该被自己挡住）。
 *
 * 排除三类不算占用：
 * - 发起方自己（重新挂同一个目录）；
 * - 同一棵协作树里的会话（主对话与它的成员共用目录是设计如此，见文件头）；
 * - 已归档会话（归档等于「这条对话收起来不用了」，不该继续霸着目录，否则用户归档后
 *   想在新会话里用同一个目录，会被一条自己看不见的会话挡住）。
 */
export function findOccupant(root: string | null, sessionId: string): WorkspaceOccupant | null {
  if (!root) return null
  let key: string
  try {
    key = compareKeyOfPath(root)
  } catch {
    // 归一化失败的畸形路径：交给后续的目录校验去报，不在这里判占用
    return null
  }
  let sessions: ChatSessionMeta[]
  try {
    sessions = listSessions()
  } catch {
    // 列表读不出来时**放行**：占用检查是新增的保护，不能因为它自己失败而让用户挂不上任何目录
    return null
  }
  const self = sessions.find((m) => m.id === sessionId)
  for (const m of sessions) {
    if (m.id === sessionId) continue
    if (m.archived) continue
    // 发起方存在且与它同树：主/成员内部共享目录，合法
    if (self && sameTree(self, m)) continue
    const own = m.focusRoot
    if (!own) continue
    try {
      if (compareKeyOfPath(own) === key) return occupantOf(m)
    } catch {
      /* 畸形路径跳过 */
    }
  }
  return null
}

/**
 * 挂载前调用：能挂返回 `{ ok: true }`，被占则返回占用者与可直接展示的提示（AC3）。
 *
 * 提示里同时给标题和 id：标题是给人看的，id 用于在界面里定位（标题可能重复）。
 */
export function checkWorkspaceFree(root: string | null, sessionId: string): OccupancyCheck {
  const occupant = findOccupant(root, sessionId)
  if (!occupant) return { ok: true }
  return {
    ok: false,
    occupant,
    message: `「${root}」已被会话「${occupant.title}」（${occupant.sessionId}）占用。一个工作区只能归一个会话使用，请换一个工作区，或先在那边卸载。`
  }
}

/** 一个目录上会话的统计口径。 */
export interface WorkspaceSessionCount {
  /** 关联会话数：`focusRoot` 指向本目录的会话条数（主对话与它自己的成员各算一条）。界面「N 个会话」用它。 */
  total: number
  /**
   * **独立写入者数**：按协作树去重后的数量。
   *
   * - `1` = 正常：没人用，或只有一棵协作树在用（主对话 + 它的**全部**成员都算这一棵）
   * - `≥2` = **违规**：两棵互不相干的协作树绑到了同一个 worktree 上
   *
   * ## 为什么不能直接判 `total > 1`
   *
   * 成员用 `folder='.'` 时 `resolveMemberFolder('.', mainRoot)` 解析结果**就等于** `mainRoot`，
   * 所以「主对话 + 一个成员」天然是 `total === 2` —— 这是设计内的正常用法，不是冲突。
   * 按 `total > 1` 判违规，会把所有用成员的场景全误报。
   *
   * ## 口径与 `sameTree` 严格一致
   *
   * 去重直接用 `sameTree`（树根相同即同树），不另写一套。两处口径一分叉就会出现
   * 「界面说违规、挂载却放行」这种自相矛盾。
   */
  independent: number
}

/**
 * 按工作区统计会话数：`compareKey` → `{ total, independent }`。
 *
 * ## 两个数的口径**故意不同**，不是笔误
 *
 * - `total`（关联会话数）：**全部**会话，含已归档。这是界面上「N 个会话」既有口径，
 *   改动前 `sessionCounts()` 就是这么遍历的（任务书 preserve_behaviors 第 3 条要求不变）。
 *   已归档的会话仍然挂在那个目录上，用户看列表时它还在，数进去才对。
 * - `independent`（独立写入者数）：只数**还会往目录里写**的会话，归档的不算 ——
 *   归档等于「这条对话收起来不用了」，与 `findOccupant` 的口径一致。
 *
 * 两个数各算各的，不要为了统一口径把 `total` 也去掉归档，那会让界面数字变小（既有行为回归）。
 */
export function countSessionsByWorkspace(): Map<string, WorkspaceSessionCount> {
  const out = new Map<string, WorkspaceSessionCount>()
  let sessions: ChatSessionMeta[]
  try {
    sessions = listSessions()
  } catch {
    // 列表读不出来：返回空表（调用方按 0 展示）。计数失败不该让整份工作区列表崩掉
    return out
  }
  // 类型保证是数组，但它要读盘解析索引；真出问题时 `for..of` 会抛在本函数外，把列表带崩
  if (!Array.isArray(sessions)) return out

  const byKey = new Map<string, { total: number; roots: Set<string> }>()
  for (const s of sessions) {
    const root = s.focusRoot
    if (!root) continue
    let key: string
    try {
      key = compareKeyOfPath(root)
    } catch {
      continue // 畸形路径跳过，与 findOccupant 一致
    }
    let agg = byKey.get(key)
    if (!agg) {
      agg = { total: 0, roots: new Set() }
      byKey.set(key, agg)
    }
    // total：全量，含归档（界面「N 个会话」的既有口径）
    agg.total += 1
    // independent：只数还在用的，归档的不再算写入者
    if (s.archived) continue
    // 树根：成员指回主对话，主对话自己没有 parentId → 用自己的 id
    agg.roots.add(s.parentId ?? s.id)
  }
  for (const [key, agg] of byKey) out.set(key, { total: agg.total, independent: agg.roots.size })
  return out
}

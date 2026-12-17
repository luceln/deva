/**
 * 看板评论的**后台唤醒队列**（方案第二步）。
 *
 * ## 这套东西解决什么
 *
 * 人在看板上给某张卡写了评论，管这张卡的会话应该在**空闲后**自动读一遍、逐条处理。
 * 人不该去会话里再喊一声「看看 94」。
 *
 * ## 三个关键决定（都有具体理由，不要「优化」掉）
 *
 * ### 1. 只收**人写、待处理（blocking）的一级评论**（#79）
 *
 * 两个门一起挡：
 *  - `authorId === 'user'`——AI 自己写的评论**永不入队**，不堵这个会出现死循环
 *    （AI 回复 → 触发唤醒 → AI 又读到新评论 → 再回复一次）；
 *  - `isBlockingComment(comment)`——只数「待处理」的一级评论。人在界面上写了**记录型**
 *    评论（`blocking: false`）是留痕，不该单独唤醒一轮 AI；AI 下次读卡时照样看得到。
 *    这一门同时挡掉了二级回复（协议：二级不承载 blocking）与系统留痕。
 *
 * **二级回复怎么办**：`addComment` 里人回复一条待处理评论时，入队的是**被回复的那条
 * 一级评论**（不是二级本身）——「有人在这条待处理评论下补充了说明」需要 AI 再看一眼。
 * 队列与摘要仍按一级评论计数，所以这个文件收的永远是一级评论对象。
 *
 * ### 2. 没有认领会话 → 不触发（不是回落到来源会话）
 *
 * 唤醒谁都是猜的。而且用户可以在会话里说一句「看看 94」，AI 一写就认领了。
 * 回落到「来源会话」看着更主动，实际是把评论投给一个早已不管这张卡的会话。
 *
 * ### 3. 会话忙时**不丢触发**
 *
 * `flushBoardComments` 从队列里**读**，只有在真要起轮时才**删**——形态照
 * `background-tasks.ts` 的 `wakeForNotices`（那里锁检查在 `delete` 之前）。
 *
 * ⚠️ **删的顺序写反就是丢触发**：`if (historyLocked) { queue.delete(...); return }` 会让
 * 那次评论文本永远消失，而「评论没有下一次事件」——后台通知还有下一条用户消息兜底，评论没有。
 *
 * ## 合并粒度
 *
 * **同一张卡** 30 秒内的多条评论合并成一条消息，**不同卡不合并**（一张卡一轮）。
 * 不同卡的上下文完全不同，合在一轮里 AI 会分心。
 */

import { getSession, save as saveProject } from './chat-store'
import { resolveDefaultModel } from './model-resolve'
import { notifyReplyDone } from './reply-notify'
import { genId, getWindow, historyLocked, pendingUndo } from './chat-state'
import { emitTurnStart, runTurn } from './chat-turns'
import { enqueueNotice } from './background-tasks'
import { NOTIFY_MARKER } from './compaction'
import { repairDanglingToolUses } from './chat-history'
import type { ChatModelConfig } from '../../shared/chat-protocol'
import { isBlockingComment, type BoardCard, type BoardComment, type BoardQueueState } from '../../shared/board-protocol'
import { allCards } from './board-store'

/**
 * 合并窗口（毫秒）：同一张卡这段时间内来的评论，等窗口结束才起一轮。
 *
 * 为什么是 30 秒：人写评论常是连着写几条（写完一条立刻想到补充）。太短（3 秒）会把
 * 「一条评论一轮」变成常态——每轮都要读全卡、扫决策，成本高而信息少；
 * 太长（5 分钟）则反馈迟滞，用户会怀疑没生效。
 */
export const BOARD_COMMENT_MERGE_MS = 30_000

/** 队列里的一条：某会话待处理某张卡的评论。 */
export interface PendingBoardComments {
  sessionId: string
  cardId: string
  cardSeq: number
  cardTitle: string
  /** 待处理的评论（按到达顺序）。**人写的一级评论 + 对一级的回复**。 */
  comments: BoardComment[]
  /**
   * 合并窗口到期时刻（epoch ms）。**每条新评论到达时刷新**（定时器被重置）。
   *
   * 为什么存到期时刻而不是「最早那条评论的时间」：窗口是**每次重置**的，
   * 用起点算会把「刚重置过的窗口」误判成「已经等很久了」，界面会误报红点。
   */
  dueAt: number
}

/**
 * 待处理队列：键 = `sessionId`，值按 `cardId` 分组（一张卡一组 → 一轮）。
 *
 * 为什么不是简单的数组：需要回答「这个会话某张卡有没有在等」，那是热路径。
 */
const pending = new Map<string, Map<string, PendingBoardComments>>()

/** 每张卡（键 = `sessionId|cardId`）的合并定时器。 */
const timers = new Map<string, NodeJS.Timeout>()

const timerKey = (sessionId: string, cardId: string): string => `${sessionId}|${cardId}`

/**
 * 入队一条**人写的、待处理（blocking）的一级评论**，并（重）起 30 秒合并定时器。
 *
 * 调用点只有一个：`board-comment.ts` 的 `addComment`（人写评论时）。一级评论传它自己；
 * 二级回复传**被回复的那条一级评论**（见文件头第 1 条）。**AI 写的不要调这里。**
 *
 * 参数：
 *  - `card`：刚写入那张卡的最新快照（用它的 `claims` 决定唤醒谁）；
 *  - `comment`：刚写入的那条评论。
 *
 * 认领会话的选择：`claims` 按 `lastActiveAt` 降序，**取最近的那个**。
 * 一张卡只唤醒一个会话——多个会话同时回同一张卡会各写一份结论，那是冲突不是效率。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 记录型评论（`blocking: false`）/ 二级回复 / 系统留痕 → 不入队（`isBlockingComment` 判 false），
 *    AI 下次读卡仍能在评论列表里看到它们。
 *  - 卡上一个 `claims` 都没有 → 什么都不做（不偷着用 `sessionId` 来源字段）。
 *  - 同一条评论重复入队 → 按评论 id 去重（`addComment` 每次只写一条，但 timer 重排时不该叠）。
 *  - 30 秒内连写 3 条 → 队列里 3 条、定时器被重置两次，最终**只起一轮**。
 */
export function enqueueBoardComment(card: BoardCard, comment: BoardComment): void {
  if (comment.authorId !== 'user') return
  /*
   * #79：只收**待处理**的一级评论。
   *
   * `isBlockingComment` 一并挡掉三类不该唤醒的：记录型（人取消了「需要处理」）、
   * 二级回复（协议里二级不承载 blocking）、系统留痕（`systemNote` 恒记录型）。
   * 以前这里按 `parentId` 手工判「对二级的回复不入队」，现在统一交给这一个纯函数，
   * 门禁与界面用的是同一份口径。
   */
  if (!isBlockingComment(comment)) return
  /*
   * 没有认领会话 → **不入队，但也不丢**（见 `claimCardByHuman` 的「补发」）。
   * 这里返回不动 `queuedAt`：那条评论保持「从未投递」，下次有人认领时会被补发。
   */
  const claims = card.claims ?? []
  if (!claims.length) return
  const target = [...claims].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0]
  if (!target?.sessionId) return

  /*
   * 打上投递时间戳（**写在评论对象上**，它会随卡一起落盘）。
   * 补发（`claimCardByHuman`）靠它判断「哪些已经投过」，不重复投递。
   */
  comment.queuedAt = Date.now()

  /*
   * 合并窗口到期时刻：**先算出来**，因为它要同时写进队列项（`dueAt`，给界面判橙/红）
   * 和定时器。两处各算一次 `Date.now() + N` 会差几毫秒，界面拿到的 `dueAt` 与
   * 真实到期时刻就会对不上。
   */
  const dueAt = Date.now() + BOARD_COMMENT_MERGE_MS

  let byCard = pending.get(target.sessionId)
  if (!byCard) {
    byCard = new Map()
    pending.set(target.sessionId, byCard)
  }
  const cur = byCard.get(card.id)
  if (cur) {
    if (!cur.comments.some((x) => x.id === comment.id)) cur.comments.push(comment)
    // 新评论到达 → 窗口重置 → `dueAt` 跟着后推（界面据此知道「还在等，没卡住」）。
    cur.dueAt = dueAt
  } else {
    byCard.set(card.id, {
      sessionId: target.sessionId,
      cardId: card.id,
      cardSeq: card.seq,
      cardTitle: card.title,
      comments: [comment],
      dueAt
    })
  }

  // 重置该卡的合并窗口：新评论到达即重新计时（窗口内连写只起一轮）。
  const key = timerKey(target.sessionId, card.id)
  const old = timers.get(key)
  if (old) clearTimeout(old)
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key)
      flushBoardComments(target.sessionId)
    }, BOARD_COMMENT_MERGE_MS)
  )

  // 队列条数/到期时刻都变了 → 让界面知道（合批窗口见 `scheduleQueueBroadcast`）。
  scheduleQueueBroadcast()
}

/**
 * 这个会话当前有哪些待处理评论（**排查入口**，见任务要求 C）。
 *
 * 这套机制出错时的症状是「AI 不回应」，从界面完全看不出来；没有排查入口只能靠猜。
 * 用法：主进程控制台里 `boardCommentQueueDump('会话id')`，或在断点里对 `pending` 求值。
 *
 * 返回一行一卡的摘要——**不要返回对象让调用者自己拼**，排查时最关键的是「有没有」和「哪张卡」。
 */
export function boardCommentQueueDump(sessionId?: string): string {
  const lines: string[] = []
  const entries = sessionId ? [[sessionId, pending.get(sessionId)] as const] : [...pending.entries()]
  for (const [sid, byCard] of entries) {
    if (!byCard || !byCard.size) continue
    lines.push(`会话 ${sid}：`)
    for (const p of byCard.values()) {
      const timer = timers.has(timerKey(p.sessionId, p.cardId))
      lines.push(
        `  #${p.cardSeq} ${p.cardTitle}（${p.cardId}）· ${p.comments.length} 条待处理` +
          ` · ${timer ? '合并窗口计时中' : '已就绪待起轮'}`
      )
      for (const c of p.comments) lines.push(`    - ${c.authorName}：${c.body.slice(0, 40)}${c.body.length > 40 ? '…' : ''}`)
    }
  }
  return lines.length ? lines.join('\n') : '（队列为空）'
}

/**
 * **指派通知**（真实链路验证补的缺口）。
 *
 * 人把某张卡指派给某个会话后，立刻让那个会话知道——用户原话「还是通知吧」。
 *
 * ## 为什么在这里转一手，而不是让看板侧直接 `enqueueNotice`
 *
 * 依赖方向：`board-claim.ts` → `board-comments-queue.ts` → `background-tasks.ts`。
 * 若指派那边直接 import `background-tasks.ts`，就形成
 * `board-claim → background-tasks → board-comments-queue → board-store` 一环；
 * 而这个环里 `background-tasks.ts` 在**模块顶层**就调 `commitHandoffs`/`flushBoardComments`，
 * 初始化顺序一乱就是「某个导出是 undefined」。转一手把环压成单链，代价只是一层转发。
 *
 * ## 为什么复用 `enqueueNotice`（`pendingNotices`）
 *
 * 它就是「有事要告诉某个会话，等它空闲时跑一轮」，而且**自带「忙时不丢、留着下次」**
 * （先读队列、锁检查后才 delete）。指派通知与评论唤醒共用 `wakeForNotices` 同一个 flush，
 * 所以两件事在一轮里自然合并。**绝不要另起第二套队列**：两套在会话忙时的行为一旦不一致
 * （一处保留、一处丢弃），排查成本极高。
 */
export function notifyBoardClaim(
  sessionId: string,
  notice: { toolUseId: string; headline: string; body: string; wake: boolean; model: ChatModelConfig }
): void {
  enqueueNotice(sessionId, notice)
}

/**
 * 队列的**结构化快照**（给界面判橙/红态）。见协议里 `BoardQueueState` 的字段说明。
 *
 * 为什么单独一个函数而不是让界面解析 `boardCommentQueueDump` 的文本：那是**给人看**的
 * 排查输出（格式随时可改），把它当 API 会让改一行文案就破坏界面。
 */
export function boardCommentQueueState(): BoardQueueState {
  const entries: BoardQueueState['entries'] = []
  for (const [sessionId, byCard] of pending) {
    for (const p of byCard.values()) {
      entries.push({ sessionId, cardId: p.cardId, comments: p.comments.length, dueAt: p.dueAt })
    }
  }
  // 稳定顺序：先按到期时刻（越早越急），同刻按卡 id，保证界面轮询拿到的顺序不跳。
  return { entries: entries.sort((a, b) => a.dueAt - b.dueAt || a.cardId.localeCompare(b.cardId)) }
}

/**
 * 队列状态推送：**队列一变就通知订阅方**（+ 一个 60ms 合批窗口）。
 *
 * ## 为什么需要
 *
 * 队列不落盘也不进 `board.json`，所以它天然不在 `taskboard:changed` 那条广播里；
 * 此前界面只能每 5 秒轮询一次 `taskboard:queue-state`，且页面不可见时轮询还停着——
 * 「评论入队了但弹层上的待处理数不更新」就是这么来的。
 *
 * 三处会改队列：**入队**（`enqueueBoardComment`）、**取出起轮**（`flushBoardComments` 里
 * `byCard.delete` / `pending.delete`）、**整队列丢弃**（会话没了 / 卡已结项 / 无 ready 组）。
 * 前两个直接调本函数，第三个由 `flushBoardComments` 的前后 size 对比统一兜住。
 *
 * ## 为什么要合批
 *
 * 一次操作里可能连着变好几次（补发时逐卡入队、flush 里连删几组），逐次喷会推出一串
 * 中间态。窗口取 60ms：比一帧（16ms）长一点、远小于 30 秒合并窗口，`setTimeout` 天然
 * 合并同一轮里的多次调用，**推的是窗口结束时那一刻的最新快照**，不推中间态。
 *
 * 边界：没有订阅方时**不排定时器**（无窗口 / 判据里零开销）；监听方抛错不影响队列本身。
 */
export const QUEUE_BROADCAST_DEBOUNCE_MS = 60

const queueListeners = new Set<(state: BoardQueueState) => void>()

/** 订阅队列状态变化，返回取消订阅函数（消费方：`board-ipc.ts` 的窗口推送）。 */
export function onQueueChanged(l: (state: BoardQueueState) => void): () => void {
  queueListeners.add(l)
  return () => queueListeners.delete(l)
}

let queueBroadcastTimer: NodeJS.Timeout | null = null

/** 打点：队列刚变了，安排一次（合批后的）广播。 */
export function scheduleQueueBroadcast(): void {
  if (!queueListeners.size || queueBroadcastTimer) return
  queueBroadcastTimer = setTimeout(() => {
    queueBroadcastTimer = null
    const state = boardCommentQueueState()
    for (const l of queueListeners) {
      try {
        l(state)
      } catch {
        /* 监听方出错不影响队列本身（同 board-store 的 changeListeners） */
      }
    }
  }, QUEUE_BROADCAST_DEBOUNCE_MS)
  /* 定时器不该拖住进程退出（判据跑完要能立刻 exit）。 */
  queueBroadcastTimer.unref?.()
}

/**
 * 从队列里**丢掉一条评论**（人把它标为已解决 / 评论被删掉时调）。
 *
 * 为什么必须丢：队列里留着它，30 秒窗口一到照样起一轮——人刚点了「已解决」，
 * AI 又被叫起来处理一条已经处理完的评论。丢的是**这一条**，同组其它评论照旧。
 *
 * 组空了就删组（顺手清掉该组的合并定时器，别让它空转），会话下没组了就删会话键。
 * 返回是否真的动了队列；动了就广播一次（合批窗口内与其它变化合并）。
 */
export function dropPendingComment(cardId: string, commentId: string): boolean {
  let changed = false
  const emptySessions: string[] = []
  for (const [sessionId, byCard] of pending) {
    const p = byCard.get(cardId)
    if (!p) continue
    const before = p.comments.length
    p.comments = p.comments.filter((x) => x.id !== commentId)
    if (p.comments.length === before) continue
    changed = true
    if (!p.comments.length) {
      byCard.delete(cardId)
      const key = timerKey(sessionId, cardId)
      const t = timers.get(key)
      if (t) {
        clearTimeout(t)
        timers.delete(key)
      }
      if (!byCard.size) emptySessions.push(sessionId)
    }
  }
  for (const sid of emptySessions) pending.delete(sid)
  if (changed) scheduleQueueBroadcast()
  return changed
}

/** 队列总条数（给测试与排查断言用；不参与业务逻辑）。 */
export function boardCommentQueueSize(): { sessions: number; cards: number; comments: number } {
  let cards = 0
  let comments = 0
  for (const byCard of pending.values()) {
    cards += byCard.size
    for (const p of byCard.values()) comments += p.comments.length
  }
  return { sessions: pending.size, cards, comments }
}

/** 一个人的评论一轮的输入正文（照 `buildHandoffBody` 的形状：先标题、再逐条、最后一句行动要求）。 */
function buildCommentDigest(p: PendingBoardComments): string {
  const ago = (t: number): string => {
    const m = Math.floor((Date.now() - t) / 60_000)
    return m < 1 ? '刚刚' : `${m} 分钟前`
  }
  const numbered = p.comments
    .map((c, i) => {
      const one = c.parentId ? '（承接上面那条）' : ''
      return `${i + 1}. 「${c.body.trim().replace(/\s+/g, ' ')}」${one}（${c.authorName} · ${ago(c.createdAt)}）`
    })
    .join('\n')
  return (
    `【看板评论】#${p.cardSeq} ${p.cardTitle}\n\n` +
    `这张卡有 ${p.comments.length} 条待处理（blocking）的一级评论：\n${numbered}\n\n` +
    `请逐条处理：能改的就改并回复；不能改的说明原因。` +
    `处理时用 board_get（卡 id \`${p.cardId}\`）看全貌，回复用 board_comment（带 parentId），` +
    `改完代码提交后用 commits 一起登记。`
  )
}

/**
 * 会话空闲且队列里有东西 → 为每张卡起一轮。会话忙 → 什么都不做（**队列原样留着**）。
 *
 * 调用点（同 `wakeForNotices`）：回合结束、手动压缩结束。接在 `wakeForNotices` 里，
 * 那几个位置一次全接上，不用去改四处。
 *
 * ## 不丢触发的关键：删在锁检查之后
 *
 * 见文件头第 3 条。做不到这一点的写法，症状是「用户写了评论，AI 一直没反应」，
 * 而**没有任何日志**——这是本轮最该防的错误。
 *
 * ## 边界
 *
 *  - 会话不存在（被删了）→ 清掉它的队列（留着毫无意义，还会在 dump 里制造噪音）。
 *  - 用户刚按了停止 → 这条不在这里判：`chat-turns.ts` 在 `endReason === 'aborted'` 时
 *    **不调** `wakeForNotices`，所以队列自然留着，等用户下次说话时再随回合结束跑。
 *  - 卡已结项 / 已删 → 丢弃该组（结项 = 从看板移出，不该再被评论唤醒）。
 *  - 一张卡一轮：`byCard` 有几组就起几轮；同一会话串行（`busySessions` 是 Map<sessionId, turnId>），
 *    所以后一轮会在前一轮结束后才被本函数再次调起。
 */
export function flushBoardComments(sessionId: string, mergeNotices?: () => string | null): boolean {
  const byCard = pending.get(sessionId)
  if (!byCard?.size) return false
  if (historyLocked(sessionId)) return false // ← **不删**，留着下次

  const session = getSession(sessionId)
  if (!session) {
    pending.delete(sessionId)
    scheduleQueueBroadcast()
    console.warn(`[board] 看板评论队列的会话已不存在，丢弃其待处理评论：${sessionId}`)
    return false
  }

  /*
   * **模型必须在删队列之前检查**（P0 修的一处真 bug）。
   *
   * 原来的顺序是「先 `byCard.delete` / `pending.delete`、再检查模型」，而注释写着
   * 「此时不删队列」——注释与代码矛盾。实测（置空 `resolveDefaultModel` 后 flush）：
   * 日志说「队列原样保留」，实际 `boardCommentQueueSize()` 立刻变成 0，**评论永久丢失**
   * 且没有任何后续会再看到它。
   *
   * 现在检查提前：模型不可用时**真的**原样保留，配置好之后下次回合结束会被 `wakeForNotices` 再调。
   */
  const fallbackModel = resolveDefaultModel()
  if (!fallbackModel) {
    console.warn(
      `[board] 没有可用的默认模型，看板评论无法起轮（会话 ${sessionId}）。` +
        `队列原样保留（${boardCommentQueueSize().comments} 条待处理），配置好默认模型后下次回合结束会再试`
    )
    return false
  }

  // 卡已结项 / 已删的组丢掉；只留还活着的卡。
  const live = new Map(allCards().map((c) => [c.id, c]))
  const ready: PendingBoardComments[] = []
  for (const [cardId, p] of byCard) {
    const card = live.get(cardId)
    if (!card || typeof card.closedAt === 'number') {
      byCard.delete(cardId)
      scheduleQueueBroadcast()
      continue
    }
    // 标题可能被改过：用最新的。
    ready.push({ ...p, cardSeq: card.seq, cardTitle: card.title })
  }
  if (!ready.length) {
    pending.delete(sessionId)
    scheduleQueueBroadcast()
    return false
  }

  /*
   * 取要处理的**第一组**（一张卡一轮）。剩下的留在队列里，等这一轮结束后
   * `wakeForNotices` 再被调，自然接着跑下一张卡。
   *
   * 为什么一轮只取一组而不是全塞进一轮：不同卡的上下文完全不同，合在一轮里 AI 会分心
   * （用户确认过这个粒度）。
   */
  const first = ready[0]
  byCard.delete(first.cardId)
  if (!byCard.size) pending.delete(sessionId)
  // 取出这一组就要起轮了：队列少了一组 → 推一次（与上面的删除共用合批窗口）。
  scheduleQueueBroadcast()

  repairDanglingToolUses(session)
  const body = buildCommentDigest(first)
  /*
   * **合并通知**（用户拍板：一次指派只起一轮）。
   *
   * 语义：`mergeNotices` 由调用方传入，**在这一刻（已确定要起轮、队列已取出）才调**，
   * 它应当「取出自己那批通知并返回要并入本文的正文」，返回 `null` 表示没有。
   *
   * 为什么必须在这一点调：早调会在「模型不可用 / 会话不存在」那些早退分支里把通知吞掉
   * ——通知队列被清空、却没起轮，那是另一种丢触发。这里已经是「一定会起轮」的位置。
   */
  const extra = mergeNotices?.() ?? ''
  session.messages.push({
    role: 'user',
    content: `${NOTIFY_MARKER}${extra ? `${extra}\n` : ''}${body}`
  })
  // 新消息落进历史后，撤销上次回滚会把它一并抹掉——撤销快照就此失效（同 chat:send）。
  pendingUndo.delete(sessionId)
  session.updatedAt = Date.now()
  saveProject(sessionId)

  /*
   * 模型已在函数开头检查过（P0：必须在删队列之前）。这里直接用。
   * `runTurn` 内部还会用会话自己的模型（优先于这个回落值），见 `model-resolve.ts`。
   */
  const turnId = genId('turn')
  emitTurnStart(turnId, sessionId, session.messages)
  void runTurn(sessionId, turnId, fallbackModel, null)

  // 通知：一轮跑完提示「#94 有 3 条新评论」——**同卡合并**，不弹三次。
  notifyReplyDone(getWindow, {
    sessionId,
    title: `#${first.cardSeq} ${first.cardTitle}`,
    text: `看板上有 ${first.comments.length} 条新评论待处理`
  })
  return true
}
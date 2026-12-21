/**
 * 会话头部两处「看板取数」共用的一份实现：
 *
 * · `RequirementBar.tsx`（需求徽标，会话头部**现在**唯一的入口）；
 * · `BoardClaimBar.tsx`（卡胶囊，会话头部已不再渲染，文件保留）。
 *
 * 两处判据必须**逐字一致**，否则同一个会话在两个地方会一个说「有待处理」、一个说没有：
 * 卡集合（`belongsToSession`：`claims` 含本会话 **或** 卡的来源会话 `sessionId` 是本会话）、
 * 队列项归属（按 `sessionId` 而不是只按卡）、订阅方式。原先各抄一遍，
 * 改动只想改一处时另一处必然漂 —— 所以抽到这里。
 *
 * ## 「有关联」= 认领 ∪ 来源会话（2026-12-18 用户拍板）
 *
 * 原先卡集合写的是「`claims` 含本会话 **或** `draft && sessionId === 本会话`」。那个 `draft`
 * 条件漏了一个真实路径：人在会话里点「确认成立」走主进程 `confirmDraft`，它**只清 `draft`、
 * 不写 `claims`**（认领要等 AI 第一次写这张卡，`touchClaim`）——于是草稿一转正，
 * 两个条件同时不成立，卡从弹层里凭空消失，直到 AI 动它才回来。
 * 去掉 `draft` 要求即可：来源会话是本会话的卡（草稿 / 已转正）一律算关联；
 * 已结项卡不再由会话展示（`RequirementBar` 另拉的 `listClosed()` 只给组头进度用）。
 *
 * **`sessionId`（来源）与 `claims`（在管）是两件事**，协议里写明了不可混用
 * （`shared/board-protocol.ts:1042-1047`）：前者是谁建的、写下不变；后者是谁现在负责、
 * 唤醒与派发看它。这里把来源也算进**弹层展示口径**，不等于把来源当成认领——
 * `mineQueue` 仍只按队列项的 `sessionId` 归属，不动。
 *
 * ## 两条数据通道，都是「先拉一次 + 订阅」
 *
 * 1. **哪些卡**：`boardApi().list()` 拿全量，再由 `onChanged` 订阅后续广播
 *    （`board.ts` 的 `emitChanged` 推全量卡，`taskboard:changed`）。
 * 2. **队列状态**：`queueState()` 拉一次初值，之后订阅 `onQueueChanged`
 *    （`taskboard:queue-changed`，载荷 = 协议 `BoardQueueState` 全量快照，与 `queueState()` 同形）。
 *    广播出自主进程 `board-comments-queue.ts` 的 60ms 合批（入队 / 起轮取出 / 整队列丢弃都打点），
 *    由 `board-ipc.ts` 经 preload 推下来。**仍要拉那一次初值**：事件只报「变了」，
 *    进会话时队列里已有的待处理项不会自己推过来。原先的 5 秒轮询已按此撤掉。
 *
 * 读失败是 `null` 而不是空队列：`null` 表示「看不到真相」，调用方据此不把灰点当正常。
 */
import { useEffect, useMemo, useState } from 'react'
import { boardApi, readQueueState } from './board-api'
import type { BoardCard, BoardQueueState } from '../../../shared/board-protocol'

/** 队列里「还没起轮」的一条（协议里的形状，不在本地重抄）。 */
export type QueueEntry = BoardQueueState['entries'][number]

/**
 * 这张卡算不算某会话的「关联需求」：**认领 ∪ 来源会话**。
 *
 * - 认领：`claims` 含本会话（在管）；
 * - 来源：`c.sessionId === 本会话`（在这个会话里建的，草稿 / 已转正都算）。
 *   **不看 `draft`**：`confirmDraft` 只清 `draft`、不写 `claims`，还要求 `draft` 的话
 *   确认成立那一刻卡就从弹层里消失（见文件头「有关联」一节）。
 *
 * 已结项卡不再由会话管理：`RequirementBar` 不展示已结项卡（只为归类组头进度另取一份 `listClosed()`）；
 * 本函数只回答「算不算关联」，是否展示由调用方另行过滤（`!closedAt`）。
 */
export function belongsToSession(c: BoardCard, sessionId: string): boolean {
  return (c.claims ?? []).some((x) => x.sessionId === sessionId) || c.sessionId === sessionId
}

export function useSessionCards(sessionId: string): {
  /** `null` = 还没拉到；`[]` = 拉到了但一张都没有。 */
  cards: BoardCard[] | null
  /** `undefined` 还没拉到 / `null` 读失败 / 其余为读到的状态（初值与推送同一形状）。 */
  queue: BoardQueueState | null | undefined
  /** 本会话「在管或在本会话里建的」卡。 */
  mine: BoardCard[]
  /** 只取挂在本会话上的队列项（按 `sessionId` 而非只按 `cardId`）。 */
  mineQueue: Map<string, QueueEntry>
} {
  const [cards, setCards] = useState<BoardCard[] | null>(null)
  const [queue, setQueue] = useState<BoardQueueState | null | undefined>(undefined)

  /* ── 卡与认领：订阅广播（实时） ── */
  useEffect(() => {
    if (!sessionId) return
    let alive = true
    void boardApi()
      .list()
      .then((all) => {
        if (alive) setCards(all)
      })
      .catch(() => {
        /* 拿不到就当没有（宁可不显示，也不显示一张猜的卡）。 */
        if (alive) setCards([])
      })
    const off = boardApi().onChanged((all) => {
      if (alive) setCards(all)
    })
    return () => {
      alive = false
      off()
    }
  }, [sessionId])

  /*
   * ── 队列状态：先拉一次初值，之后订阅推送（5 秒轮询已撤） ──
   *
   * 主进程 `board-comments-queue.ts` 在入队 / 起轮取出 / 整队列丢弃时调 `scheduleQueueBroadcast`
   * （60ms 合批，只推最新一份），`board-ipc.ts` 经 `taskboard:queue-changed` 下发、preload 的
   * `board.onQueueChanged` 转给这里；载荷与 `queueState()` 同形（`BoardQueueState` 全量快照）。
   *
   * **订阅前必须拉一次** `readQueueState()`：事件只报变化，进入会话时队列里已有的待处理项
   * 不会有推送过来。读失败返回 `null` → 状态变成 `null`（不是空队列）。
   * 订阅返回的取消函数必须在清理里调：换会话 / 卸载时不断开就会收到别的会话的推送。
   */
  useEffect(() => {
    if (!sessionId) return
    let alive = true
    void readQueueState().then((s) => {
      if (alive) setQueue(s)
    })
    const off = boardApi().onQueueChanged((s) => {
      if (alive) setQueue(s)
    })
    return () => {
      alive = false
      off()
    }
  }, [sessionId])

  /* 只看这个会话的关联需求（判据只有一处：`belongsToSession`）：
     ① claims 含本会话（认领在管）；
     ② 来源会话是本会话（`sessionId === 本会话`，含草稿与确认成立后的正式卡 —— 不再要求 `draft`，
        见文件头「有关联」一节）。
     两者取并集。 */
  const mine = useMemo(
    () => (cards ?? []).filter((c) => belongsToSession(c, sessionId)),
    [cards, sessionId]
  )

  /**
   * 只取**挂在这个会话上**的队列项。
   *
   * **不能只按 `cardId` 过滤**：队列是 `Map<sessionId, Map<cardId, …>>`，
   * 而 `enqueueBoardComment` 只投给 `lastActiveAt` 最大的那个会话。
   * 一张卡的 claims 里可能有多个会话，若只按卡过滤，A 会话会把 B 会话的队列
   * 当成自己的 —— 橙点/红点张冠李戴（协议里 `BoardQueueState` 的注释写了这条）。
   *
   * **这个 `useMemo` 必须由调用方在任何 early return 之前调用**：Hooks 的调用顺序每帧必须一致，
   * 放到 return 之后就变成「首帧没执行、后面帧执行」→ React 抛
   * `Rendered more hooks than during the previous render`，整个应用白屏（实测踩过）。
   */
  const mineQueue = useMemo(() => {
    const out = new Map<string, QueueEntry>()
    for (const e of queue?.entries ?? []) {
      if (e.sessionId === sessionId) out.set(e.cardId, e)
    }
    return out
  }, [queue, sessionId])

  return { cards, queue, mine, mineQueue }
}
/**
 * 会话头部两处「看板取数」共用的一份实现：
 *
 * · `RequirementBar.tsx`（需求徽标，会话头部**现在**唯一的入口）；
 * · `BoardClaimBar.tsx`（卡胶囊，会话头部已不再渲染，文件保留）。
 *
 * 两处判据必须**逐字一致**，否则同一个会话在两个地方会一个说「有待处理」、一个说没有：
 * 卡集合（`claims` 含本会话 + 本会话里建的草稿卡）、队列项归属（按 `sessionId` 而不是只按卡）、
 * 轮询间隔。原先各抄一遍，改动只想改一处时另一处必然漂 —— 所以抽到这里。
 *
 * ## 两条数据通道，缺口各不相同
 *
 * 1. **哪些卡**：`boardApi().list()` 拿全量，再由 `onChanged` 订阅后续广播
 *    （`board.ts` 的 `emitChanged` 推全量卡），这一半是实时的。
 * 2. **队列状态**：`readQueueState()` —— 队列的入队 / 起轮 / 清空**都不写盘、也不广播**，
 *    不轮询就完全拿不到（这是既定的唯一例外，理由见下面轮询处的注释）。
 *
 * 读失败是 `null` 而不是空队列：`null` 表示「看不到真相」，调用方据此不把灰点当正常。
 */
import { useEffect, useMemo, useState } from 'react'
import { boardApi, readQueueState } from './board-api'
import type { BoardCard, BoardQueueState } from '../../../shared/board-protocol'

/** 队列里「还没起轮」的一条（协议里的形状，不在本地重抄）。 */
export type QueueEntry = BoardQueueState['entries'][number]

export function useSessionCards(sessionId: string): {
  /** `null` = 还没拉到；`[]` = 拉到了但一张都没有。 */
  cards: BoardCard[] | null
  /** `undefined` 还没轮询过 / `null` 读失败 / 其余为读到的状态。 */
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
   * ── 队列状态：轮询 ──
   *
   * 为什么是轮询而不是订阅：`emitChanged` 只在 `persist()` 里调（卡写盘时），
   * 而队列的入队 / 起轮 / 清空**都不写盘、也不广播**。这是「不要自己加轮询」那条约束的
   * **唯一例外**，且必须报备：不轮询就完全拿不到，除非主进程补广播。
   *
   * 间隔 5 秒：判「卡住」的粒度是 30 秒窗口，5 秒足够；再密对主进程是无谓开销
   * （每次都要遍历 pending 全表）。**页面不可见时停掉** —— 后台标签页轮询一个看不见的胶囊是纯浪费。
   */
  useEffect(() => {
    if (!sessionId) return
    let alive = true
    const pull = (): void => {
      /* `readQueueState()` 读失败返回 null → 状态变成 `null`（不是空队列）。 */
      void readQueueState().then((s) => {
        if (alive) setQueue(s)
      })
    }
    pull()
    const id = window.setInterval(() => {
      /* 页面不可见时不轮询：没人看得到这个胶囊。 */
      if (document.visibilityState === 'visible') pull()
    }, 5000)
    return () => {
      alive = false
      window.clearInterval(id)
    }
  }, [sessionId])

  /* 只看这个会话「在管或在本会话里建的」卡：
     ① claims 含本会话（认领在管）；
     ② **本会话里 AI 建出来的草稿卡**（`draft && sessionId === 本会话`）——它还没被认领，
        但用户就是在当前会话里建的，得能在这儿点到它、把它确认转正（否则只能跑去翻看板）。
     两者取并集。 */
  const mine = useMemo(
    () =>
      (cards ?? []).filter(
        (c) =>
          (c.claims ?? []).some((x) => x.sessionId === sessionId) ||
          (c.draft && c.sessionId === sessionId)
      ),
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
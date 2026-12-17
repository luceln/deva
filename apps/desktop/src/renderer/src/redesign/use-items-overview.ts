import { useCallback, useEffect, useRef, useState } from 'react'
import type { SentenceOverview } from '../../../shared/items-overview'

/**
 * 事项总览的数据（`items:overview`，只读聚合）。
 *
 * ## 什么时候重取
 *
 * 这条通道**没有广播**（主进程只读、不发「变了」），重取时机只能界面自己定。三个时机：
 *
 * 1. **挂载时取一次**：入口行上的计数徽标一直在，没数就是错的。
 * 2. **每次打开面板时重取**：面板是「现在都在推什么」，打开就要当下这一份。
 * 3. **有回合刚跑完时重取**：清单与认领都是回合里变的，跑完不刷就会一直显示「3/7」不动。
 *    只在面板开着时刷——关着的时候没人看，别为一个看不见的徽标持续读盘。
 *
 * 不做定时轮询：这条 IPC 要逐个读会话的清单文件（`peekTodos`），比看一个徽标昂贵得多。
 *
 * ## 失败怎么办
 *
 * `null` 表示「没取到」。**不用空数据顶替**：空数据会被渲染成「一件事都没有」，那是句假话，
 * 界面据此给一句「读不到」并显示重试入口。
 */
export function useItemsOverview(open: boolean, anyStreaming: boolean): {
  data: SentenceOverview | null
  failed: boolean
  reload: () => void
} {
  const [data, setData] = useState<SentenceOverview | null>(null)
  const [failed, setFailed] = useState(false)
  /** 取数序号：并发重取时只认最后一次的结果，免得旧结果把新结果盖回去。 */
  const seqRef = useRef(0)

  const reload = useCallback((): void => {
    const seq = ++seqRef.current
    void window.deva.items
      .overview()
      .then((next) => {
        if (seq !== seqRef.current) return
        /* 形状就是 `shared/items-overview.ts` 的 `SentenceOverview`（主进程产出、preload 透传），
           这里不再归一：拿不到（null）按「读不到」处理，不把空对象顶成「没有事」。 */
        if (!next) {
          setFailed(true)
          return
        }
        setData(next)
        setFailed(false)
      })
      .catch(() => {
        if (seq !== seqRef.current) return
        setFailed(true)
      })
  }, [])

  useEffect(() => {
    reload()
  }, [reload])

  useEffect(() => {
    if (open) reload()
  }, [open, reload])

  /* 回合从「有在跑」变成「都跑完了」：清单可能刚加了条目、卡可能刚被认领，重取一次。 */
  const wasStreaming = useRef(anyStreaming)
  useEffect(() => {
    if (wasStreaming.current && !anyStreaming && open) reload()
    wasStreaming.current = anyStreaming
  }, [anyStreaming, open, reload])

  return { data, failed, reload }
}

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SentenceOverview } from '../../../shared/items-overview'

/**
 * 事项总览的数据（`items:overview`，只读聚合）。
 *
 * ## 什么时候重取
 *
 * 四个时机：
 *
 * 1. **挂载时取一次**：入口行上的计数徽标一直在，没数就是错的。
 * 2. **每次打开面板时重取**：面板是「现在都在推什么」，打开就要当下这一份。
 * 3. **在跑会话集合变了**：任一回合开始（进「正在做」、徽标 +1）或结束（落「已完成」/ 带清单进
 *    「准备做」、徽标回落），含并发第二个会话开始——所以不能只看「有没有会话在跑」这一个布尔。
 * 4. **待决请求出现 / 消失了**：`ask_user` / `exit_plan` / `mount_workspace` 挂起时主进程把该会话
 *    整条排除（徽标 -1），答完 / 取消又回来（徽标 +1）。
 *    3 / 4 都由 `trigger`（见 `overviewTriggerOf`）的比较触发，不看面板开没开：入口徽标一直可见，
 *    不能只认「面板开着」。
 *
 * 去 AI 摘要后（#76）主进程没有后台生成，也就没有「生成完推一次」的变更通道：这四个时机就是全部。
 *
 * 不做定时轮询：一次重取要读会话索引 `_index.json` 与看板数据（`board.json`）并过一遍窗口内所有会话，
 * 不便宜。主进程已不读会话文件，`hasDialogue` / `todoState` 都在索引里（见 `items-overview.ts`），
 * 「逐个读会话清单文件」是旧实现。
 * `seqRef` 保证并发重取只认最后一次。
 *
 * ## 失败怎么办
 *
 * `null` 表示「没取到」。**不用空数据顶替**：空数据会被渲染成「一件事都没有」，那是句假话，
 * 界面据此给一句「读不到」并显示重试入口。
 */
export function useItemsOverview(open: boolean, trigger: string): {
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

  /*
   * 触发签名一变就重取（在跑会话集合 / 待决请求变了，签名由 `overviewTriggerOf` 算，见文件头 3 / 4）。
   * 只在「签名真的变了」时刷：`unread` / `attention` / `startedAt` 每帧都可能动，不能让它们带出读盘。
   *
   * 为什么不再加 `open` 门控：入口行上的计数徽标一直看得见，只认「结束且面板开着」会让运行中
   * 的徽标停在旧数、结束后也不回落（真实 smoke 里表现为「刚跑完一轮，入口还是 badge=0」）。
   * 签名只在回合起止 / 待决起止时变，不构成频繁读盘；面板打开时另有自己的重取。
   */
  const lastTrigger = useRef(trigger)
  useEffect(() => {
    if (lastTrigger.current !== trigger) reload()
    lastTrigger.current = trigger
  }, [trigger, reload])

  return { data, failed, reload }
}

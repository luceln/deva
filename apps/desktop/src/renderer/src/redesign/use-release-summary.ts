import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReleaseSummary } from './release-summary'

/**
 * 变更汇总的数据（`release:summary`，只读聚合）。
 *
 * 与 `use-items-overview.ts` 同一套取数节奏，但更简单：
 * - **每次打开面板时重取**（面板是「现在相对上次发版有哪些变化」，打开就要当下这份）；
 * - 入口不显示计数，所以**关着的时候不取数**（不像事项总览那样挂载即取）。
 *
 * 面板内两视图切换**不再重取**：本 hook 只按 `open` 与挂载取数，切视图只是渲染分支，
 * 数据与滚动都不动（见 `ReleaseSummaryPane.tsx`）。
 *
 * `null` 表示「没取到」。**不用空数据顶替**：空数据会被画成「没有任何变化」，那是句假话；
 * 界面据 `failed` 给一句话 + 重试。
 *
 * preload 侧的 `release` 通道由主进程随后接（#113 后端）。这里按约定签名访问并容错：
 * 通道未就绪时按「读不到」处理，不抛异常、不白屏。
 */
type ReleaseApi = {
  summary: (opts: { root?: string }) => Promise<ReleaseSummary | null>
}

function releaseApi(): ReleaseApi | null {
  const d = window.deva as unknown as { release?: ReleaseApi }
  return d.release && typeof d.release.summary === 'function' ? d.release : null
}

export function useReleaseSummary(open: boolean, root: string | undefined): {
  data: ReleaseSummary | null
  failed: boolean
  reload: () => void
} {
  const [data, setData] = useState<ReleaseSummary | null>(null)
  const [failed, setFailed] = useState(false)
  /** 取数序号：并发重取只认最后一次的结果。 */
  const seqRef = useRef(0)

  const reload = useCallback((): void => {
    const seq = ++seqRef.current
    const api = releaseApi()
    if (!api) {
      setFailed(true)
      return
    }
    void api
      .summary({ root })
      .then((next) => {
        if (seq !== seqRef.current) return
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
  }, [root])

  /* 只在面板打开时取数：入口不显示计数，关着的时候没人看，不必为一个看不见的面板读盘。
     面板内两视图共用这一份数据，切视图不会触发这里（依赖只有 `open` 与 `reload`）。 */
  useEffect(() => {
    if (open) reload()
  }, [open, reload])

  return { data, failed, reload }
}

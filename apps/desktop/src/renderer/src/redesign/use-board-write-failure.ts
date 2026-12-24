import { useCallback, useEffect, useRef, useState } from 'react'
import { boardApi } from './board-api'
import type { BoardWriteFailure } from '../../../shared/board-protocol'

/**
 * 「看板写盘失败」状态（#152）：`writeFailure()` 取一次现状 + 订阅 `onWriteFailureChanged` 推送。
 * 两个方法都在 preload 的 `board` 命名空间里（`DevaApi['board']`），经 `boardApi()` 取。
 *
 * ## 为什么挂载时先拉一次再订阅
 * 失败状态是**主进程的**，不是渲染层的：窗口晚于失败发生才打开（或组件卸载后又挂回来）时，
 * 推送那一瞬已经过去，只听推送会一直显示「正常」。先 `writeFailure()` 拿当前值、再订阅，
 * 两段之间若恰好来了一条推送，以**最后到达的那条**为准（订阅回调直接 `setState`）。
 *
 * ## 为什么两个调用都要吞掉
 * 老版本 preload / 预览态 mock 缺 `onWriteFailureChanged` 或 `writeFailure` 时，整个看板不该因此白屏。
 * 缺方法在调用那一刻是**同步抛 TypeError**（不是 rejected Promise，`.catch` 接不住），所以两个调用
 * 各自整段包在 try 里：缺订阅就退回「只取一次现状」，缺取现状就等推送，两者都缺等于没有这个特性。
 *
 * 返回值里的 `clear()` 供「重新载入看板」成功后调用：主进程会在重载成功时推 `null`，
 * 但推送是异步的，这里先本地清掉让提示条立刻收起，推送到达后再确认一次。
 */
export function useBoardWriteFailure(): {
  failure: BoardWriteFailure | null
  clear: () => void
} {
  const [failure, setFailure] = useState<BoardWriteFailure | null>(null)
  /* 订阅回来时若组件已卸载，setState 会报「not mounted」。用 ref 拦住。
     不用 `cancelled` 闭包变量传给每次 setState —— 订阅回调里拿不到它的最新值。 */
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    const api = boardApi()
    let off: (() => void) | null = null
    /* 订阅先挂上，再拉现状：拉取若比推送慢，推送已经更新了 state，拉取回来的是更早的值，
       不能把它盖回去。所以拉取只在「订阅期里还没收到过推送」时写入（pushed 标记）。 */
    let pushed = false
    try {
      off = api.onWriteFailureChanged((state) => {
        pushed = true
        if (alive.current) setFailure(state)
      })
    } catch {
      off = null
    }
    try {
      api
        .writeFailure()
        .then((state) => {
          if (alive.current && !pushed) setFailure(state ?? null)
        })
        .catch(() => {
          /* 取不到现状不等于「正常」，但也不该让看板报错：保持 null，等推送 */
        })
    } catch {
      /* 方法缺失时 `api.writeFailure()` 是同步抛 TypeError，上面的 `.catch` 接不住，这里一并吞掉。 */
    }
    return () => {
      alive.current = false
      try {
        off?.()
      } catch {
        /* 退订失败不影响组件卸载 */
      }
    }
  }, [])

  const clear = useCallback(() => setFailure(null), [])
  return { failure, clear }
}

/**
 * 看板设置：形状、默认值、读写与跨屏同步。
 *
 * ## 为什么设置不放在看板主屏的 state 里
 *
 * 设置现在由**产品设置页**（图标栏齿轮 → 看板分区）修改，看板主屏要读到同一份值。
 * 两个屏同时挂载是不可能的（设置是弹窗，盖在看板上面），但**改完开关关掉弹窗**之后
 * 看板必须已经拿到新值。所以读写的真相只有这一处，两屏都从这里取。
 *
 * 同步靠进程内广播（`window` 上的自定义事件），不是靠新协议字段：
 * 主进程目前没有 `taskboard:settings-changed` 这类推送，界面先行阶段不新增通道
 * （用户明确：界面验收前不动后端）。后端补齐推送后，把 `emit()` 换成订阅主进程事件即可，
 * 调用方不用改。
 *
 * ## 边界（验收后照这些补判据）
 *
 * - 关掉「显示草稿卡」→ 回看板草稿卡消失，列头计数与「草稿」筛选项同时变（不留恒为 0 的筛选项）。
 * - 关掉再打开，状态保持（不回默认值）：值在 `boardApi().getSettings()` 里，页面刷新才回默认。
 * - 设置页与看板读到的是同一份：改完关掉弹窗，看板立刻是新值，不需要刷新。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BoardSettings } from '../../../shared/board-protocol'
import { DEFAULT_BOARD_SETTINGS } from '../../../shared/board-protocol'
import { boardApi } from './board-api'

/**
 * 设置形状与默认值的**唯一来源是协议**（`shared/board-protocol.ts`）。
 *
 * W7 之前这里各存一份，因为协议里还没有 `BoardSettings`；现在协议有了，
 * 再留一份就会出现「改协议忘了改这里 → 开关默认值跟主进程不一致」。
 */
export type BoardSettingsValue = BoardSettings

export { DEFAULT_BOARD_SETTINGS }

/** 进程内广播的事件名。带前缀，避免和别处的自定义事件串。 */
const EVENT = 'deva:board-settings-changed'

/** 合并默认值：后端（或 mock）少给字段时不留 `undefined`，否则 `settings.showDrafts` 为假值会误隐藏草稿。 */
function withDefaults(v: unknown): BoardSettingsValue {
  return { ...DEFAULT_BOARD_SETTINGS, ...((v ?? {}) as Partial<BoardSettingsValue>) }
}

/**
 * 读当前设置并订阅变化。看板主屏、设置分区都用这个 hook。
 *
 * 返回的 `update` 会**先改本地再落盘**：开关要「点了立刻像点过」，
 * 等 IPC 回来再变会顿一下。**写盘失败则回滚**：主进程在 `{ok:false}` 里把磁盘上
 * 的正确值放在 `card` 里带回来，据此把本地状态纠正，并通过 `onWriteFailed`
 * 交给调用方提示——静默留在错值上最糟（用户以为设好了，重启又变回去）。
 */
export function useBoardSettings(options?: {
  /** 写盘失败时的回调（通常是 toast）。回滚已经在这里做完，调用方只管提示。 */
  onWriteFailed?: (message: string) => void
}): {
  settings: BoardSettingsValue
  update: (patch: Partial<BoardSettingsValue>) => void
} {
  const [settings, setSettings] = useState<BoardSettingsValue>(DEFAULT_BOARD_SETTINGS)
  /* 回调存 ref：`update` 的依赖数组要保持空（否则每次渲染都换新函数，
     调用方把它塞进 `useEffect` 依赖时会反复触发）。回调本身每次渲染可能换。 */
  const failRef = useRef(options?.onWriteFailed)
  failRef.current = options?.onWriteFailed

  useEffect(() => {
    let alive = true
    void boardApi()
      .getSettings()
      .then((s) => {
        if (alive) setSettings(withDefaults(s))
      })
    /* 同一页面内另一处改了设置 → 这里跟着变。 */
    const onLocal = (e: Event): void => {
      const next = (e as CustomEvent).detail
      setSettings(withDefaults(next))
    }
    window.addEventListener(EVENT, onLocal)
    return () => {
      alive = false
      window.removeEventListener(EVENT, onLocal)
    }
  }, [])

  const update = useCallback((patch: Partial<BoardSettingsValue>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch }
      /* 广播给同页的另一处（设置弹窗 ↔ 看板主屏）。用 queueMicrotask 保证
         当前渲染先走完再通知，避免在 setState 过程中触发另一个组件的 setState。 */
      queueMicrotask(() => window.dispatchEvent(new CustomEvent(EVENT, { detail: next })))
      return next
    })
    void boardApi()
      .setSettings(patch)
      .then((r) => {
        if (r.ok) return
        /*
         * 失败：**以磁盘为准回滚**。主进程 `write-failed` 时会把磁盘上的正确值放在 `card`
         * 里带回来；其余 reason（`invalid` / `forbidden` 这类「什么都没改」）不带 card，
         * 那就重读一次——**不能回落默认值**：磁盘上存的很可能是用户之前特意设过的值，
         * 用默认覆盖等于把他原来的设置显示丢了。
         *
         * 回滚后再广播一次：否则设置弹窗与看板各显示一个值（只回滚本组件不够）。
         */
        const settle = (back: BoardSettingsValue): void => {
          setSettings(back)
          queueMicrotask(() => window.dispatchEvent(new CustomEvent(EVENT, { detail: back })))
        }
        const done = (): void => failRef.current?.(r.message || '')
        if (r.card) {
          settle(withDefaults(r.card))
          done()
          return
        }
        void boardApi()
          .getSettings()
          .then((s) => settle(withDefaults(s)))
          .catch(() => undefined)
          .finally(done)
      })
      .catch(() => {
        /* IPC 本身炸了（通道缺失 / 进程没起来）：同样不能把乐观值留在界面上。 */
        void boardApi()
          .getSettings()
          .then((s) => setSettings(withDefaults(s)))
          .catch(() => undefined)
        failRef.current?.('')
      })
  }, [])

  return { settings, update }
}

/**
 * 把列宽转成 CSS 变量值。
 *
 * 单独一个函数是因为「设置里存的是字符串」而「CSS 要带单位」：
 * 直接拼 `${settings.columnWidth}px` 在值为 `''` 或非法时会产生 `px`，
 * 整条 `width` 失效、列宽退回浏览器默认（实测过会变成 0 宽的竖条）。
 */
export function columnWidthCss(v: string): string {
  const n = Number(v)
  return Number.isFinite(n) && n >= 160 && n <= 400 ? `${n}px` : `${DEFAULT_BOARD_SETTINGS.columnWidth}px`
}
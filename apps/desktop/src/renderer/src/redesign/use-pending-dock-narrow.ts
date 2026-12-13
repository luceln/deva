import { useLayoutEffect, useState } from 'react'

/**
 * 进入「矮窗口收成一行」的会话列高度。低于它就自动收，避免停靠区把正文挤到看不见。
 *
 * ## 为什么是 620
 *
 * 展开态要保住 200px 正文，需要：停靠区 339 + 胶囊排 38 + 输入盒 145 + 间距内边距约 24 + 正文 200 ≈ 746。
 * 但取 746 会把 1366×768 这类常见窗口也收成一行（会话列约 723），用户会觉得「明明还有地方」。
 * 620 是取舍点：低于 620 时展开态只剩不到 75px 正文（实测 800×600 与 1024×481 都落到 90px），
 * 收起后能把 300px 还回去；620 以上展开态虽不一定够 200px，但仍可读，交给用户自己点收起。
 */
const NARROW_ENTER = 620

/**
 * 退出窄态的阈值，与 `NARROW_ENTER` 留 40px 死区。
 *
 * 拖窗口正好停在阈值上时，鼠标的 1px 抖动会让 ResizeObserver 反复回调；
 * 单阈值就是这个场景下的经典抖动（收→高 40px→又够高→展开→又不够→收）。两个阈值让它一旦收了，
 * 得明显变高才回来。
 */
const NARROW_EXIT = 660

/**
 * 会话列是否够矮，矮到停靠区该自动收成一行（见 `PendingDock`）。
 *
 * 量的是 `.cf-conv` 的实际高度，不是 `window.innerHeight`：顶栏、标题栏、系统按钮带都会吃掉窗口高度，
 * 用窗口值等于把这些开销算进「可用高度」，阈值就随外壳改动漂移。
 *
 * 用法与 `use-board-detail-layout` 一致：把 `convRef` 挂到会话列的根节点上。
 */
export function usePendingDockNarrow(): {
  convRef: (el: HTMLElement | null) => void
  narrow: boolean
} {
  const [conv, setConv] = useState<HTMLElement | null>(null)
  const [narrow, setNarrow] = useState(false)

  useLayoutEffect(() => {
    if (!conv) return
    const measure = (): void => {
      const height = conv.getBoundingClientRect().height
      // 已窄的按退出阈值判，已宽的按进入阈值判：两者之间的死区保持原状。
      setNarrow((prev) => (prev ? height < NARROW_EXIT : height < NARROW_ENTER))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(conv)
    return () => observer.disconnect()
  }, [conv])

  return { convRef: setConv, narrow }
}

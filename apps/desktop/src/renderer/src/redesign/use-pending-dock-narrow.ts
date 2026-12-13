import { useLayoutEffect, useState } from 'react'

/**
 * 进入「矮窗口收成一行」的会话列高度，单位**物理像素**（CSS 高度 × `devicePixelRatio`）。
 *
 * ## 为什么从 CSS 像素改成物理像素
 *
 * 原来的判据是 `conv.getBoundingClientRect().height < 620`（620 CSS px）。它在系统缩放高的机器上
 * 会把大窗口判成矮屏：用户机器 dpr 1.75、1080p 最大化，会话列只剩 617 CSS px（物理仍是 1080），
 * 617 < 620 成立 → 明明是大屏却被收成一行，用户第一反应是「默认是没展开吗」。
 *
 * 物理高度才对应「这块屏有多大」。同一块 1080p 屏不论缩放多少，物理高度都是 1080；而缩放只改变
 * 一屏能装下多少 CSS 像素，不改变「这是不是一块矮屏」这个事实。停靠区自己现在也跟着可用高度收缩
 * （见 `PendingDock` 的 body `max-height`），高缩放机器上实际挤掉的正文没有旧固定 300px 时代那么多。
 *
 * ## 为什么是 620 / 660
 *
 * 实测四档（`resolve` 前后对照见文件末注释）：1080p@1.75 → 617 CSS / 1080 物理（必须展开）；
 * 1280×720@1 → 720 / 720（必须展开）；800×600@1 → 600 / 600（必须收起）；
 * 1024×481@1 → 481 / 481（必须收起）。
 *
 * 物理阈值取 620，与旧阈值同一个数：dpr = 1 时物理值等于 CSS 值，**这三档的判定与改动前逐像素一致**
 * （600 收起、720 展开，下探实测仍在 615 收、回升在 662 开），只有高 dpr 屏幕按物理高度重判。
 * 620 到 600 留 20、到 720 留 100，都容得下 40px 死区，不会两边同时满足。
 *
 * 残留的代价：高 dpr 的**小窗口**也会展开。例如 1080p@200% 最大化时只有 540 CSS / 1080 物理，
 * 会判成展开——停靠区在那时约 167px，正文还剩约 166px，可读但挤。这是「同一块屏不该因为缩放被判矮」
 * 这个取舍的必然结果，真要区分得让判据同时看「物理高度」和「CSS 高度下限」，本轮不做。
 *
 * ## 本轮实测（2026-12，5173 预览 + dev-mock）
 *
 * | 档位 | CSS 高度 | dpr | 物理高度 | 判定 | 停靠区 |
 * | --- | --- | --- | --- | --- | --- |
 * | 1080p@175%（用户机器） | 617 | 1.75 | 1080 | 展开 | 159 |
 * | 1280×720@100% | 720 | 1 | 720 | 展开 | 239 |
 * | 800×600@100% | 600 | 1 | 600 | 收起 | 39 |
 * | 1024×481@100% | 481 | 1 | 481 | 收起 | 39 |
 *
 * 死区（dpr=1 时物理值 = CSS 值）：自上而下 700 → 620 仍展开、619 收（一次翻转）；
 * 自下而上 659 仍收、660 展开（一次翻转）。即 620/660 之间是滞回带，停在带上不来回翻。
 *
 * ## 一处本机验不了的路径
 *
 * 跨屏拖动导致 dpr 变化、而 CSS 高度一字不变的情形：CDP 的 `deviceScaleFactor` 模拟不派发
 * `resolution` 媒体查询变更，也不让 device-pixel-content-box 的 ResizeObserver 回调，
 * 所以这条在本机预览里无法验证（实测：只改 dpr，状态保持不重算）。
 * 真机 Chromium 会派发标准可反应媒体特性；另外跨屏后窗口被系统按新工作区重排时会走 `resize`。
 * 若日后发现真机上这一跳不生效，最直接的补法是在 `measure` 里另存上次 dpr 并在任何回调里比对。
 */
const NARROW_ENTER_PX = 620

/**
 * 退出窄态的阈值（同样物理像素），与 `NARROW_ENTER_PX` 留 40px 死区。
 *
 * 拖窗口正好停在阈值上时，鼠标的 1px 抖动会让 ResizeObserver 反复回调；
 * 单阈值就是这个场景下的经典抖动（收→高 40px→又够高→展开→又不够→收）。两个阈值让它一旦收了，
 * 得明显变高才回来。
 */
const NARROW_EXIT_PX = 660

/**
 * 会话列是否够矮，矮到停靠区该自动收成一行（见 `PendingDock`）。
 *
 * 量的是 `.cf-conv` 的实际高度，不是 `window.innerHeight`：顶栏、标题栏、系统按钮带都会吃掉窗口高度，
 * 用窗口值等于把这些开销算进「可用高度」，阈值就随外壳改动漂移。（实测 `.cf-conv` 顶到 0、底到视口底，
 * 高度与 `innerHeight` 相等；换成 `.cf-board` 之类整页屏时这条仍然成立。）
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
    let raf = 0

    const measure = (): void => {
      const height = conv.getBoundingClientRect().height * (window.devicePixelRatio || 1)
      // 已窄的按退出阈值判，已宽的按进入阈值判：两者之间的死区保持原状。
      setNarrow((prev) => (prev ? height < NARROW_EXIT_PX : height < NARROW_ENTER_PX))
    }

    /* 合并同一帧内的多次回调：窗口拖动时 ResizeObserver 一帧能来好几次，每来一次就 setState
       会让 React 每帧多渲染一轮。合并到一个 rAF 里只量一次。 */
    const schedule = (): void => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }

    measure()
    const observer = new ResizeObserver(schedule)
    observer.observe(conv)

    /* dpr 变化是独立的一路信号：把窗口从 150% 屏拖到 200% 屏，物理高度变了，但 CSS 高度可能一点没动，
       ResizeObserver 因此不回调 —— 不重算就会带着旧结论。
       两路兜底一起挂：
       ① `resolution` 媒体查询（标准可反应特性，真机上跨屏拖动会派发）；
       ② `window.resize`（跨屏后窗口被系统按新工作区重排时也会来）。任何一路来了都重算，
          而 `measure` 每次现读 `devicePixelRatio`，所以只要有一次回调就能拿到新 dpr。
       ⚠️ CDP 的设备像素模拟**不派发**这两路里的 dpr 事件，所以这条在本机预览里验不了，见文件末说明。 */
    let mq: MediaQueryList | null = null
    function onDprChange(): void {
      bindDpr()
      schedule()
    }
    const bindDpr = (): void => {
      mq?.removeEventListener('change', onDprChange)
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      mq.addEventListener('change', onDprChange)
    }
    bindDpr()
    window.addEventListener('resize', schedule)

    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer.disconnect()
      mq?.removeEventListener('change', onDprChange)
      window.removeEventListener('resize', schedule)
    }
  }, [conv])

  return { convRef: setConv, narrow }
}

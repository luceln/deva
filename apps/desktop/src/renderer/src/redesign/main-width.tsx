/**
 * #247 会话内容列宽度：左右两颗拖柄 + 宽度偏好（存 `config.json` 的 `layout.contentWidth`）。
 *
 * - 宽度唯一来源是 CSS 变量 `--cf-main`（`.cf-shell` 上的 780px 是默认值，JS 不另抄一份）。
 *   消息列、输入区、停靠区都读它，所以三块永远同宽。拖柄把「显示值」写回 `.cf-conv` 的行内变量。
 * - 偏好存的是**用户意图值**，显示值按当前可用宽夹取：窗口变窄只夹显示、不动偏好，窗口恢复后回到偏好。
 *   持久化复用 `resizable.tsx` 的 `loadLayout` / `saveLayout`（与侧栏宽、输入框高同一处，不另建存储）。
 * - 拖柄挂在 `.cf-msgs`（滚动容器）里的零高 sticky 宿主上：它跟着滚动固定在视口上沿、不占内容高度，
 *   但仍是滚动容器的后代——滚轮落在柄上由 `.cf-msgs` 原生滚动，不做 wheel 转发。
 * - 每移动 1px 宽度变 2px（列居中，两边同时长），由 ResizeHandle 的 scale 传 ±2。
 * - 柄的样式与位置对齐 DSH（列外侧 24px、2px 指针光带，见 redesign.css `.cf-mainhandles` 注释）；轴是
 *   `.cf-conv` 的列心（与输入区同轴）。宿主内容盒不含滚动条槽，本 effect 量出槽宽写 `--cf-sbw`，
 *   CSS 用它把左右两柄与宽度算式对齐到列心，左右到输入区的距离才相等。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { ResizeHandle, loadLayout, saveLayout } from './resizable'

/** 内容列下限：再窄正文就挤成一列短句了。 */
const MAIN_WIDTH_MIN = 480
/** 每侧给拖柄与滚动条留的宽度：内缩 8 + 柄宽 10 + 余量 14。可用宽不够时先压手柄宽度（见 CSS），下限优先。 */
const MAIN_WIDTH_GUTTER = 32

const clampMain = (w: number, avail: number): number =>
  Math.min(Math.max(w, MAIN_WIDTH_MIN), Math.max(MAIN_WIDTH_MIN, avail - MAIN_WIDTH_GUTTER * 2))

export function MainWidthHandles({
  enabled,
  show,
  title
}: {
  /** 是否让宽度偏好生效（空会话关掉：空态保持 CSS 默认宽，不跟着偏好变）。 */
  enabled: boolean
  /** 是否画出拖柄（选择删除态不画，免得和轮次勾选抢点击）。 */
  show: boolean
  title: string
}): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  /** 用户偏好（意图值）；null = 从没拖过，用 CSS 默认宽。初值来自 config 的 `layout.contentWidth`。 */
  const [pref, setPref] = useState<number | null>(() => loadLayout().contentWidth ?? null)
  /** `.cf-msgs` 的可用宽（不含滚动条槽），窗口 / 侧栏变宽变窄时由 ResizeObserver 刷新。 */
  const [avail, setAvail] = useState(0)
  /** 当前显示出来的宽（已夹取）。放 state 而不是只放 ref：拖柄的 `value` 要跟着更新，
      否则可用宽变化（窗口变窄再放宽）后拖柄还拿旧基准起步，一按就跳。 */
  const [shown, setShown] = useState(0)
  const convRef = useRef<HTMLElement | null>(null)
  /** CSS 里的默认宽（`--cf-main`，780px），挂载时读一次——默认值的唯一来源在 CSS。 */
  const cssDefaultRef = useRef<number | null>(null)
  const prefRef = useRef(pref)
  prefRef.current = pref
  /** 当前显示出来的宽（已夹取），松手 / 松键时作为新的偏好。 */
  const shownRef = useRef(0)

  useLayoutEffect(() => {
    const host = hostRef.current
    const msgs = host?.closest<HTMLElement>('.cf-msgs') ?? null
    const conv = host?.closest<HTMLElement>('.cf-conv') ?? null
    if (!host || !msgs || !conv) return
    convRef.current = conv
    const cssW = parseFloat(getComputedStyle(conv).getPropertyValue('--cf-main'))
    cssDefaultRef.current = Number.isFinite(cssW) && cssW > 0 ? cssW : null
    const measure = (): void => {
      setAvail(msgs.clientWidth)
      /*
       * 滚动条槽宽（scrollbar-gutter: stable 恒留 8px，含 overlay 时为 0）：宿主内容盒比 .cf-conv 窄这一截，
       * 列心（与输入区同轴，在 .cf-conv 中心）相对宿主 50% 往右偏半个槽。CSS 里两柄与宽度的算式靠它补回，
       * 左右到输入区的距离才相等（#247 样式跟进）。实测写变量，不猜常量。
       */
      host.style.setProperty('--cf-sbw', `${Math.max(0, msgs.offsetWidth - msgs.clientWidth)}px`)
      /*
       * 柄高 = 消息区**实测**可视高 − sticky 宿主距可视区上沿的偏移（未滚动时 = padding-top）。
       * 不能用 100vh：绝对定位的柄会计入 `.cf-msgs` 的 scrollHeight，把短会话撑出滚动条、消息被贴底顶走；
       * 直接换成 clientHeight 也不行——宿主在流里比可视区顶低一个 padding-top，柄底会多出这段、照样溢出。
       * 写 CSS 变量而不是 state：只有窗口 / 侧栏变化时 RO 才触发，拖动不重渲染。
       */
      const padTop = parseFloat(getComputedStyle(msgs).paddingTop) || 0
      const h = Math.max(0, Math.floor(msgs.clientHeight - padTop))
      host.style.setProperty('--cf-mainh', `${h}px`)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(msgs)
    return () => {
      ro.disconnect()
      host.style.removeProperty('--cf-mainh')
      host.style.removeProperty('--cf-sbw')
      conv.style.removeProperty('--cf-main')
      convRef.current = null
    }
  }, [])

  /** 把宽度夹到可用范围并写到 `.cf-conv` 的行内 `--cf-main`；返回夹取后的实际宽（ResizeHandle 用它同步键盘步进基准）。 */
  const paint = (w: number): number | void => {
    const conv = convRef.current
    if (!conv || avail <= 0) return
    const next = Math.round(clampMain(w, avail))
    shownRef.current = next
    setShown(next)
    conv.style.setProperty('--cf-main', `${next}px`)
    return next
  }

  // 偏好或可用宽变了：重新发布显示值。空会话（enabled=false）撤掉行内变量，回到 CSS 默认宽。
  useLayoutEffect(() => {
    const conv = convRef.current
    if (!conv || avail <= 0) return
    if (!enabled) {
      conv.style.removeProperty('--cf-main')
      const d = cssDefaultRef.current ?? avail
      shownRef.current = d
      setShown(d)
      return
    }
    paint(prefRef.current ?? cssDefaultRef.current ?? avail)
    // paint 只读 ref 与 avail，不必进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pref, avail, enabled])

  /** 按当前偏好重新发布显示值：取消 / 没位移松手时回到它。 */
  const republish = (): void => {
    if (avail <= 0) return
    paint(prefRef.current ?? cssDefaultRef.current ?? avail)
  }

  const handleProps = {
    axis: 'x' as const,
    value: shown || cssDefaultRef.current || avail,
    title,
    onChange: paint,
    onCommit: (moved: boolean): void => {
      // 无位移（按下即抬起，或位移不到阈值）不保存：偏好不动，显示回到原值。
      if (!moved) {
        republish()
        return
      }
      prefRef.current = shownRef.current
      setPref(shownRef.current)
      saveLayout({ contentWidth: shownRef.current })
    },
    onCancel: (): void => republish(),
    onReset: (): void => {
      // 双击恢复默认：显示回 CSS 默认宽，并把偏好键从 layout 里删掉。
      prefRef.current = null
      setPref(null)
      saveLayout({ contentWidth: undefined })
      republish()
    }
  }

  return (
    <div className="cf-mainhandles" ref={hostRef}>
      {show && (
        <>
          <ResizeHandle {...handleProps} scale={-2} className="cf-resizer--main cf-resizer--mainleft" />
          <ResizeHandle {...handleProps} scale={2} className="cf-resizer--main cf-resizer--mainright" />
        </>
      )}
    </div>
  )
}

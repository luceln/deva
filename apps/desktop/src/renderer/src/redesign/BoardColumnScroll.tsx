import { useCallback, useLayoutEffect, useRef } from 'react'

/* ===================== 看板列体的 overlay 滚动条 =====================
 *
 * 列里卡多时出现的**原生**纵向滚动条会吃掉内容宽度：同一列宽下，滚动那列的卡面窄一截、
 * 右边缘还空出一条（实测卡面 135 vs 143）。`scrollbar-gutter: stable` 只能让所有列一起变窄，
 * 治不了「卡被挤压」本身——用户要的是**滚动条不占内容宽度**。
 *
 * 所以照 Radix `ScrollArea` / Mantine / Chakra / shadcn 的做法：**隐藏原生滚动条，自绘一条浮层滑块**。
 * 历史上 `overflow: overlay` 能干这件事，但 Chromium 114 起已移除（计算为 `auto`，照样占位），
 * 不能再用；于是只剩自绘这条路。
 *
 * 结构（三层，样式在 `board.css` 的 `.bd__colbody*`）：
 *
 *   .bd__colbody            外层：定尺寸 + 左右留白，`overflow: hidden`；滑块浮在右侧留白里
 *     .bd__colbody__scroller 滚动层：`overflow-y: auto` + 原生条隐藏（真正滚动的是它）
 *     .bd__colbody__rail     轨道：绝对定位在右侧留白内，`pointer-events: none`
 *       .bd__colbody__thumb  滑块：可拖，`pointer-events: auto`
 *
 * **滑块只读几何、不占布局**：宽度与位置用 CSS 变量 `--thumb-h` / `--thumb-y` 写，走
 * `rail.style.setProperty`。不用 state —— 滚动每一帧都 setState 会让整列卡面重渲染。
 */

/** 滑块最小高度：卡再多也留得下一条好抓的滑块（与系统滚动条的观感一致）。 */
const MIN_THUMB = 28

export interface BoardColumnScrollProps {
  /** 滚动层 id：滑块 `aria-controls` 指向它，也让外部（还原滚动位置）能按 id 找。 */
  scrollerId: string
  /** 可访问名的来源元素 id（列名已在列头，不重复造词条）。与 `label` 二者择一。 */
  labelId?: string
  /** 没有现成标题元素时直接给可访问名。左栏筛选区用它。 */
  label?: string
  /**
   * BEM 基类名，默认 `bd__colbody`（看板列体）。
   * 左栏归类列表传 `bd__catscroll`：同样是 overlay 滚动，但外层留白由 `.bd__cats` 给，
   * 轨道还落在 `.bd__cats` 的右内距里，几何与列体不同，所以各用一套 CSS
   * （`.bd__colbody*` / `.bd__catscroll*`）。
   * 传默认值时行为与之前逐字节一致。
   */
  base?: string
  children: React.ReactNode
}

export function BoardColumnScroll({
  scrollerId,
  labelId,
  label,
  base = 'bd__colbody',
  children
}: BoardColumnScrollProps): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const railRef = useRef<HTMLDivElement | null>(null)
  const thumbRef = useRef<HTMLDivElement | null>(null)
  /** 拖动中：起点指针 y、起点 scrollTop、以及「轨道 1px 对应多少内容 px」的换算比。 */
  const dragRef = useRef<{ startY: number; startTop: number; ratio: number } | null>(null)

  /** 把 `scrollTop` / `scrollHeight` 换成滑块高度与位移。**只写 CSS 变量与 aria，不 setState。** */
  const sync = useCallback(() => {
    const el = scrollRef.current
    const rail = railRef.current
    const thumb = thumbRef.current
    if (!el || !rail || !thumb) return
    const viewH = el.clientHeight
    const contentH = el.scrollHeight
    const maxScroll = contentH - viewH
    /* 两端渐隐的开关（四态，见 `board.css` 的 `.bd__colbody__scroller` 那四条规则）：
       - `data-at-top`：滚到顶（再往上没内容）→ 去掉顶部渐隐
       - `data-at-bottom`：滚到底（或本来不溢出）→ 去掉底部渐隐，否则最后一张卡下沿会被吃掉
       判据：`scrollTop + clientHeight >= scrollHeight - 1` / `scrollTop <= 1`；`maxScroll <= 1` 时两头都算「到」。
       **写前先判值**：MutationObserver 盯了 `attributes`，无变化也写会自喂成环。**幂等**：同一 scrollTop 连算两次结果相同。 */
    const atBottom = maxScroll <= 1 || el.scrollTop + el.clientHeight >= el.scrollHeight - 1
    const atTop = maxScroll <= 1 || el.scrollTop <= 1
    if (atBottom) {
      if (el.dataset.atBottom !== '1') el.dataset.atBottom = '1'
    } else if (el.hasAttribute('data-at-bottom')) {
      delete el.dataset.atBottom
    }
    if (atTop) {
      if (el.dataset.atTop !== '1') el.dataset.atTop = '1'
    } else if (el.hasAttribute('data-at-top')) {
      delete el.dataset.atTop
    }
    /* 没溢出就把轨道藏起来（`scrollbar-gutter: stable` 那套「始终留槽」已彻底不要：
       留槽是为了让内容宽度一致，而 overlay 本来就一致，留着只是多一条空槽）。 */
    if (viewH <= 0 || maxScroll <= 1) {
      rail.dataset.empty = '1'
      return
    }
    delete rail.dataset.empty
    const thumbH = Math.min(viewH, Math.max(MIN_THUMB, Math.round((viewH / contentH) * viewH)))
    const trackSpace = viewH - thumbH
    const y = trackSpace <= 0 ? 0 : Math.round((el.scrollTop / maxScroll) * trackSpace)
    rail.style.setProperty('--thumb-h', `${thumbH}px`)
    rail.style.setProperty('--thumb-y', `${y}px`)
    thumb.setAttribute('aria-valuenow', String(Math.round(el.scrollTop)))
    thumb.setAttribute('aria-valuemax', String(Math.round(maxScroll)))
  }, [])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    sync()
    /* 三种变化都要重算，缺一种滑块就会停在旧位置：
       ① 滚动（原生监听，**必须 passive**：这里不回写 scrollTop，只是读）；
       ② 视口尺寸（窗口缩放、列宽变化）—— `ResizeObserver`；
       ③ 内容高度（卡片增删、工作项展开、标签换行）—— 元素盒不变，所以 RO 收不到，用
          `MutationObserver` 盯 DOM；将来若有纯高度变化（如字体加载）漏了，代价只是滑块偏一点。 */
    const onScroll = () => sync()
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(() => sync())
    ro.observe(el)
    const mo = new MutationObserver(() => sync())
    mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true })
    const onWinResize = () => sync()
    window.addEventListener('resize', onWinResize)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
      mo.disconnect()
      window.removeEventListener('resize', onWinResize)
    }
  }, [sync])

  const onThumbPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const el = scrollRef.current
    const thumb = thumbRef.current
    if (!el || !thumb) return
    const viewH = el.clientHeight
    const maxScroll = el.scrollHeight - viewH
    if (maxScroll <= 1) return
    const thumbH = Math.min(viewH, Math.max(MIN_THUMB, Math.round((viewH / el.scrollHeight) * viewH)))
    const trackSpace = viewH - thumbH
    if (trackSpace <= 0) return
    /* 压住默认行为，否则起手就选中滑块文本、指针捕获也会被浏览器拿去。 */
    e.preventDefault()
    dragRef.current = {
      startY: e.clientY,
      startTop: el.scrollTop,
      ratio: maxScroll / trackSpace
    }
    thumb.setPointerCapture(e.pointerId)
    thumb.dataset.drag = '1'
  }

  const onThumbPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current
    const el = scrollRef.current
    if (!d || !el) return
    el.scrollTop = d.startTop + (e.clientY - d.startY) * d.ratio
  }

  const endThumbDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    const thumb = thumbRef.current
    if (!dragRef.current) return
    dragRef.current = null
    if (!thumb) return
    if (thumb.hasPointerCapture(e.pointerId)) thumb.releasePointerCapture(e.pointerId)
    delete thumb.dataset.drag
  }

  return (
    <div className={base}>
      <div
        ref={scrollRef}
        id={scrollerId}
        className={`${base}__scroller`}
        /* 可聚焦：滚轮之外的键盘路径（方向键 / PageUp / PageDown / Home / End）靠原生滚动层自己处理，
           没有焦点就滚不了。焦点光圈只在 `:focus-visible` 时出现，鼠标点进来不显示。 */
        tabIndex={0}
        role="group"
        aria-labelledby={labelId}
        aria-label={labelId ? undefined : label}
      >
        {children}
      </div>
      <div ref={railRef} className={`${base}__rail`} data-empty="1">
        <div
          ref={thumbRef}
          className={`${base}__thumb`}
          role="scrollbar"
          aria-orientation="vertical"
          aria-controls={scrollerId}
          aria-valuemin={0}
          aria-valuenow={0}
          aria-valuemax={0}
          onPointerDown={onThumbPointerDown}
          onPointerMove={onThumbPointerMove}
          onPointerUp={endThumbDrag}
          onPointerCancel={endThumbDrag}
        />
      </div>
    </div>
  )
}
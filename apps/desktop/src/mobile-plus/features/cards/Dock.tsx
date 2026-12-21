import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { t } from '../../strings'
import type { PlusReqAct, PlusRequest } from '../../plus-types'
import { BatchDecisionCard, RequestCard } from './ReqCard'
import { consumeDockBack, setDockBackGuard } from './dock-back'

type DockState = 'collapsed' | 'peek' | 'mid' | 'full' | 'custom'
type OpenState = Exclude<DockState, 'collapsed'>

/** 拖拽松手后停下的自定义高度（随拖随停）。 */
interface CustomDock {
  height: number
  /** 相对定位时用负 margin-top 把顶边抬到正文区之上（不切绝对定位，顶边不会跳）。 */
  marginTop: number
  /** 与 composer 的高度一致：非全屏时停靠区底边落在输入框上沿。 */
  bottomGap: number
  /** 从全屏拖下来刚松手：先用绝对定位把底边从屏幕底平滑收回到输入框上沿，过渡完再转回相对定位。 */
  settling?: boolean
}

const PEEK_RATIO = 0.46
/** 起拖阈值与甩动速度（px/ms）：低于阈值当点击，快速甩动直接到顶 / 收起。阈值与原版 `swipe.tsx` 的 `SLOP = 8` 同口径。 */
const DRAG_THRESHOLD = 8
const FLING_VELOCITY = 0.5
/** 与 `.mx-dock` 的 height / bottom 过渡时长一致。 */
const SETTLE_MS = 240
/** 松手高度低于这个值直接收起（约半档 peek），避免留一条很窄的空白面板。 */
const collapseFloor = (viewport: number, collapsedHeight: number): number =>
  Math.max(collapsedHeight + 28, viewport * PEEK_RATIO * 0.5)

/**
 * 底部停靠区：待确认卡。高度无极拖拽：拖动中停靠区顶边跟手实时移动，松手就停在松手处（不吸附三档）。
 *
 * - 头行（handle + 右侧图标）是唯一拖拽热区，列表正文不参与拖拽，正文始终是唯一滚动容器；
 * - 往上拖过正文区顶部后用负 margin-top 继续盖在消息上（底边仍落在输入框上沿）；拖到顶（贴顶部安全区）松手进全屏；
 * - 从全屏往下拖时底边先留在屏幕底，松手后再把底边平滑收回到输入框上沿；
 * - 拖动中正文跟着高度连续裁切/露出（从收起状态上拖也立刻显示），不等到某个高度才渲染；
 * - 往下拖到收起阈值附近或快速下滑直接收起；全屏时拦截一次浏览器返回 / Esc，先降回 mid，不离开会话；
 * - 非拖拽替代操作：主区域按钮在 peek→mid→full→peek 循环（自定义高度时点它回到 peek），右侧图标只做收起 / 展开（WCAG 2.5.7）；
 * - 收起时 body 只 hidden 不卸载，勾选、输入和滚动位置原样保留；
 * - 全屏时盖住会话消息、状态行与输入栏。
 */
export function PendingDock({
  items,
  act,
  onOpenCard,
  onNotice
}: {
  items: PlusRequest[]
  act: PlusReqAct
  onOpenCard?(id: string): void
  onNotice?: (msg: string, ok?: boolean) => void
}): React.JSX.Element | null {
  const bodyId = useId()
  const [state, setState] = useState<DockState>('peek')
  const [custom, setCustom] = useState<CustomDock | null>(null)
  /** 拖动中（含从收起状态上拖）：正文跟着高度一起露出/裁切，不能等松手换档才显示。 */
  const [dragging, setDragging] = useState(false)
  const dockRef = useRef<HTMLElement | null>(null)
  const safeTopRef = useRef<HTMLSpanElement | null>(null)
  const frameRef = useRef(0)
  const settleTimer = useRef(0)
  const detachRef = useRef<(() => void) | null>(null)
  const pendingStyle = useRef<{
    height: number
    marginTop: number
    bottomGap: number
    settling: boolean
    z: number
  } | null>(null)
  const suppressUntil = useRef(0)
  /** 竖向调高的指针手势状态（照 `mobile/swipe.tsx` 的写法，不引第三方手势库）。 */
  const gesture = useRef<{
    id: number
    startY: number
    lastY: number
    startTop: number
    lastTop: number
    startTime: number
    mode: 'idle' | 'v'
    fromFull: boolean
    safeTop: number
    viewport: number
    composerTop: number
    composerGap: number
    minTop: number
    collapsedHeight: number
    collapsedTop: number
  } | null>(null)
  const stateRef = useRef<DockState>(state)
  const customRef = useRef<CustomDock | null>(custom)
  const prevState = useRef<DockState>(state)
  const lastOpen = useRef<{ state: OpenState; custom: CustomDock | null }>({ state: 'peek', custom: null })
  const poppedByBack = useRef(false)
  const swallowNextBack = useRef(false)
  const hasEntry = useRef(false)
  stateRef.current = state
  customRef.current = custom
  if (state !== 'collapsed') lastOpen.current = { state, custom: state === 'custom' ? custom : null }

  const pending = items.filter((x) => x.block.kind !== 'reqcard')
  const decisions = pending.filter((x) => x.block.kind === 'reqdecision')
  const singles = decisions.length >= 2 ? pending.filter((x) => x.block.kind !== 'reqdecision') : pending
  const open = state !== 'collapsed'
  const bodyOpen = open || dragging

  const applyDockStyle = (el: HTMLElement, c: CustomDock | null): void => {
    el.style.transform = ''
    if (c) {
      if (c.settling) {
        el.style.position = 'absolute'
        el.style.left = '0px'
        el.style.right = '0px'
        el.style.top = 'auto'
        el.style.bottom = `${c.bottomGap}px`
        el.style.marginTop = '0px'
        el.style.zIndex = '5'
      } else {
        el.style.position = ''
        el.style.left = ''
        el.style.right = ''
        el.style.top = ''
        el.style.bottom = ''
        el.style.marginTop = c.marginTop ? `${c.marginTop}px` : ''
        el.style.zIndex = c.marginTop ? '5' : ''
      }
      el.style.height = `${c.height}px`
    } else {
      el.style.position = ''
      el.style.left = ''
      el.style.right = ''
      el.style.top = ''
      el.style.bottom = ''
      el.style.height = ''
      el.style.marginTop = ''
      el.style.zIndex = ''
    }
  }

  /** 跟手写入高度 / 定位，rAF 合帧；拖动中不改 React state，避免每帧重渲染。 */
  const paint = (
    style: { height: number; marginTop: number; bottomGap: number; settling: boolean; z: number } | null
  ): void => {
    pendingStyle.current = style
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      const el = dockRef.current
      const s = pendingStyle.current
      if (!el || !s) return
      applyDockStyle(el, {
        height: s.height,
        marginTop: s.marginTop,
        bottomGap: s.bottomGap,
        settling: s.settling
      })
      if (s.z) el.style.zIndex = String(s.z)
    })
  }

  /** 停掉「从全屏落回」的过渡计时，并把自定义高度交回相对定位。 */
  const stopSettle = (): void => {
    if (settleTimer.current) {
      window.clearTimeout(settleTimer.current)
      settleTimer.current = 0
    }
    setCustom((c) => (c && c.settling ? { ...c, settling: false } : c))
  }

  const close = (): void => {
    stopSettle()
    setState('collapsed')
  }
  const reopen = (): void => {
    stopSettle()
    const last = lastOpen.current
    setState(last.state)
    setCustom(last.custom?.settling ? { ...last.custom, settling: false } : last.custom)
  }
  const cycle = (): void => {
    stopSettle()
    if (state === 'collapsed') reopen()
    else if (state === 'peek') {
      setState('mid')
      setCustom(null)
    } else if (state === 'mid') {
      setState('full')
      setCustom(null)
    } else if (state === 'full') {
      setState('peek')
      setCustom(null)
    } else {
      setState('peek')
      setCustom(null)
    }
  }
  /** 拖拽后的补发 click 不能当点击处理。 */
  const onClick = (fn: () => void) => (): void => {
    if (performance.now() < suppressUntil.current) return
    fn()
  }

  /**
   * 竖向调高的指针拖拽：超过 `DRAG_THRESHOLD` 才进入拖动并 `setPointerCapture`。
   * 按下时只记状态、不抓指针，这样没移动的抬手仍会把 click 交给头行里的按钮（鼠标与触屏都能点）。
   * 拖动中顶边跟手：非全屏时相对定位 + 负 margin-top 让顶边连续上移（正文最小高度不会把输入框顶出去）；
   * 从全屏往下拖时底边先留在屏幕底，松手后再把底边平滑收回到输入框上沿。
   */
  const onHeadPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (gesture.current) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const el = dockRef.current
    if (!el) return
    el.style.transition = ''
    stopSettle()
    const headEl = e.currentTarget
    const viewport = window.visualViewport?.height ?? window.innerHeight
    const rect = el.getBoundingClientRect()
    const safeTop = safeTopRef.current?.getBoundingClientRect().height ?? 0
    const page = el.parentElement
    const tb = page?.querySelector('.tb')?.getBoundingClientRect()
    const status = page?.querySelector('.mx-status')?.getBoundingClientRect()
    const msgs = page?.querySelector('.msgs')
    const msgsStyle = msgs ? getComputedStyle(msgs) : null
    const msgsMin = msgsStyle
      ? (parseFloat(msgsStyle.paddingTop) || 0) + (parseFloat(msgsStyle.paddingBottom) || 0)
      : 0
    const cmp = page?.querySelector('.cmp')?.getBoundingClientRect()
    const composerH = cmp?.height ?? 0
    const composerTop = cmp ? cmp.top : viewport - composerH
    const composerGap = viewport - composerTop
    const headRect = el.querySelector('.mx-dock__head')?.getBoundingClientRect()
    const collapsedHeight = (headRect?.height ?? 52) + 1
    gesture.current = {
      id: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      startTop: rect.top,
      lastTop: rect.top,
      startTime: performance.now(),
      mode: 'idle',
      fromFull: stateRef.current === 'full',
      safeTop,
      viewport,
      composerTop,
      composerGap,
      minTop: (tb?.bottom ?? 0) + msgsMin + (status?.height ?? 0),
      collapsedHeight,
      collapsedTop: composerTop - collapsedHeight
    }
    suppressUntil.current = 0

    const onMove = (ev: PointerEvent): void => {
      const s = gesture.current
      if (!s || s.id !== ev.pointerId) return
      const dy = ev.clientY - s.startY
      if (s.mode === 'idle') {
        if (Math.abs(dy) < DRAG_THRESHOLD) return
        s.mode = 'v'
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        dockRef.current?.setAttribute('data-dragging', 'true')
        setDragging(true)
        // 超过阈值再抓指针：之前不抓，按钮的 click 才不会被改派到头行。
        try {
          headEl.setPointerCapture(ev.pointerId)
        } catch {
          /* 指针已抬起等：不捕获也能继续 */
        }
      }
      s.lastY = ev.clientY
      const top = Math.min(s.collapsedTop, Math.max(s.safeTop, s.startTop + dy))
      s.lastTop = top
      if (s.fromFull) {
        // 从全屏往下拖：底边仍在屏幕底，顶边跟手；松手再落回输入框上沿。
        paint({ height: s.viewport - top, marginTop: 0, bottomGap: 0, settling: true, z: 6 })
        return
      }
      const marginTop = top < s.minTop ? top - s.minTop : 0
      paint({
        height: s.composerTop - top,
        marginTop,
        bottomGap: s.composerGap,
        settling: false,
        z: marginTop ? 5 : 0
      })
    }

    const onUp = (ev: PointerEvent): void => {
      const s = gesture.current
      if (!s || s.id !== ev.pointerId) return
      gesture.current = null
      detachRef.current?.()
      detachRef.current = null
      setDragging(false)
      const elNow = dockRef.current
      if (s.mode !== 'v') {
        elNow?.removeAttribute('data-dragging')
        return
      }
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      pendingStyle.current = null
      const dt = Math.max(1, performance.now() - s.startTime)
      const vy = (s.lastY - s.startY) / dt // px/ms，向下为正
      // 拖拽结束浏览器仍会补一次 click：300ms 内的 click 一律不当点击。
      suppressUntil.current = performance.now() + 300
      const top = s.lastTop
      const height = s.composerTop - top
      const floor = collapseFloor(s.viewport, s.collapsedHeight)
      if (vy > FLING_VELOCITY || height <= floor) {
        setCustom(null)
        if (s.fromFull) {
          // 从全屏收起：等这一帧以 transition:none 落到 collapsed 再恢复过渡，避免顶边先弹高再落回。
          setState('collapsed')
          requestAnimationFrame(() => requestAnimationFrame(() => dockRef.current?.removeAttribute('data-dragging')))
        } else {
          elNow?.removeAttribute('data-dragging')
          setState('collapsed')
        }
        return
      }
      if (vy < -FLING_VELOCITY || top <= s.safeTop + 1) {
        elNow?.removeAttribute('data-dragging')
        setState('full')
        setCustom(null)
        return
      }
      elNow?.removeAttribute('data-dragging')
      const settling = s.fromFull
      setState('custom')
      setCustom({
        height,
        marginTop: top < s.minTop ? top - s.minTop : 0,
        bottomGap: s.composerGap,
        settling
      })
      if (settling) {
        if (settleTimer.current) window.clearTimeout(settleTimer.current)
        settleTimer.current = window.setTimeout(() => {
          settleTimer.current = 0
          if (!customRef.current?.settling) return
          const dock = dockRef.current
          // 绝对定位转回相对定位时 margin-top 会从 0 跳到负值；这一帧关掉过渡，顶边才不会被再拉一下。
          if (dock) dock.style.transition = 'none'
          setCustom((c) => (c && c.settling ? { ...c, settling: false } : c))
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const d = dockRef.current
              if (d) d.style.transition = ''
            })
          )
        }, SETTLE_MS)
      }
    }

    const onCancel = (ev: PointerEvent): void => {
      const s = gesture.current
      if (!s || s.id !== ev.pointerId) return
      gesture.current = null
      detachRef.current?.()
      detachRef.current = null
      setDragging(false)
      dockRef.current?.removeAttribute('data-dragging')
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      pendingStyle.current = null
      const elNow = dockRef.current
      if (elNow) applyDockStyle(elNow, stateRef.current === 'custom' ? customRef.current : null)
    }

    const detach = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }
    detachRef.current = detach
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  // 状态变化后把行内样式交给对应状态：自定义高度用行内，其余交回 CSS 三档。
  useLayoutEffect(() => {
    const el = dockRef.current
    if (!el) return
    applyDockStyle(el, state === 'custom' ? custom : null)
  }, [state, custom])

  // 键盘弹起时让 full 档跟着可视视口收缩（iOS 的 dvh 不会跟着键盘变）。
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const apply = (): void => document.documentElement.style.setProperty('--mx-vvh', `${Math.round(vv.height)}px`)
    apply()
    vv.addEventListener('resize', apply)
    return () => {
      vv.removeEventListener('resize', apply)
      document.documentElement.style.removeProperty('--mx-vvh')
    }
  }, [])

  // 全屏时压一条 history：返回键先降档。非返回方式离开全屏时把这条记录吞掉，避免下一次返回空按。
  useEffect(() => {
    const was = prevState.current
    prevState.current = state
    if (state === 'full' && was !== 'full') {
      swallowNextBack.current = false
      if (!hasEntry.current) {
        history.pushState({ ...history.state, mxDock: 1 }, '')
        hasEntry.current = true
      }
    } else if (state !== 'full' && poppedByBack.current) {
      poppedByBack.current = false
      hasEntry.current = false
    } else if (state !== 'full' && was === 'full') {
      if (hasEntry.current) {
        swallowNextBack.current = true
        hasEntry.current = false
        history.back()
      }
    }
  }, [state])

  useEffect(() => {
    setDockBackGuard(() => {
      if (stateRef.current === 'full') {
        poppedByBack.current = true
        setState('mid')
        setCustom(null)
        return true
      }
      if (swallowNextBack.current) {
        swallowNextBack.current = false
        return true
      }
      return false
    })
    // mock 预览壳里没有 App 的 popstate 处理，停靠区自己也要问一次；真实 App 里同一事件只会处理一次。
    const onPop = (e: PopStateEvent): void => {
      consumeDockBack(e)
    }
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      setDockBackGuard(null)
    }
  }, [])

  useEffect(() => {
    if (state !== 'full') return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      setState('mid')
      setCustom(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [state])

  useEffect(
    () => () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current)
      if (settleTimer.current) window.clearTimeout(settleTimer.current)
      detachRef.current?.()
      detachRef.current = null
    },
    []
  )

  if (!pending.length) return null

  const handleLabel =
    state === 'collapsed'
      ? t('dockHandleOpen')
      : state === 'peek'
        ? t('dockHandleMore')
        : state === 'mid'
          ? t('dockHandleFull')
          : t('dockHandleReset')

  return (
    <section ref={dockRef} className="mx-dock" data-state={state} aria-label={t('dockTitle')}>
      <span ref={safeTopRef} className="mx-dock__safetop" aria-hidden="true" />
      <div className="mx-dock__head" onPointerDown={onHeadPointerDown}>
        <button
          type="button"
          className="mx-dock__handle"
          aria-expanded={bodyOpen}
          aria-controls={bodyId}
          aria-label={handleLabel}
          onClick={onClick(cycle)}
        >
          <span className="mx-dock__title">{t('dockTitle')}</span>
          <span className="mx-dock__count">{t('dockCount', { n: pending.length })}</span>
        </button>
        <button
          type="button"
          className="ib mx-iconbtn"
          aria-expanded={bodyOpen}
          aria-controls={bodyId}
          aria-label={open ? t('dockCollapse') : t('dockExpand')}
          onClick={onClick(() => (open ? close() : reopen()))}
        >
          {/* 与确认卡同规则：收起=向下（点开向下展开），展开=向上（点收向上收起） */}
          <ChevronDown size={20} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
        </button>
      </div>
      <div className="mx-dock__body" id={bodyId} hidden={!bodyOpen}>
        <div className="mx-dock__list">
          {singles.map((x) => (
            <RequestCard key={x.block.id} item={x} act={act} onOpenCard={onOpenCard} />
          ))}
          {decisions.length >= 2 && <BatchDecisionCard key="batch" items={decisions} act={act} onNotice={onNotice} />}
        </div>
      </div>
    </section>
  )
}

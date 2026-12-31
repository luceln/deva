import { useEffect, useRef, useState } from 'react'

/**
 * 可拖动尺寸（左侧对话面板宽 / 输入框高）：拖拽手柄 + 上下限 + 落盘。
 * 持久化走 ~/.deva-plus/config.json 的 `layout` 段（与主题/语言同处，getSync 首帧即可读到、不闪烁）；
 * config.set 是顶层浅合并，故写入时先合并现有 layout，两个尺寸互不覆盖。
 */

export interface Layout {
  /** 左侧对话面板宽（px）；缺省 = 默认宽。 */
  sidebarWidth?: number
  /** 「对话」页的会话列表已收起（只有对话页能收起）；缺省 = 展开。 */
  sidebarCollapsed?: boolean
  /** 看板左栏（筛选栏）已由用户收起；缺省 = 展开。与 `sidebarCollapsed` 各自独立，宽度仍共享 `sidebarWidth`。 */
  boardSideCollapsed?: boolean
  /** 输入框高度（px，文本区固定高、内容溢出框内滚动）；缺省 = COMPOSER_DEFAULT。 */
  composerHeight?: number
  /**
   * 待确认停靠区的高度（px，内容超出时整块内部滚动）；缺省 = PENDING_DOCK_DEFAULT。
   * 与另外两个尺寸同一套：**存用户意图的 px 值，渲染时按当前窗口高再夹取**——
   * 跨屏 / 改窗口自动收缩，而不是按屏各存一份（4K 上拉高、搬到 1080p 不会撑爆）。
   */
  pendingDockHeight?: number
  /**
   * #247 会话内容列宽（px）：消息列 / 输入区 / 停靠区共用的 `--cf-main` 的用户偏好。
   * 缺省 = CSS 的 780px；与上面几项同一套：**存意图值，渲染时按 `.cf-msgs` 可用宽再夹取**
   * （窗口变窄只夹显示、不改偏好，放宽即恢复）。
   */
  contentWidth?: number
}

export const SIDEBAR_DEFAULT = 300
export const SIDEBAR_MIN = 220
export const SIDEBAR_MAX = 480
/** 把对话页的会话列表往左拖到比这还窄（已低于下限、继续拖）就收起；收起后往右拖过它即拉出来。 */
export const SIDEBAR_COLLAPSE_AT = 140
/** 图标栏宽（经 --cf-rail-w 驱动 .cf-body 首列）；macOS 红绿灯可见时加宽到能放下整组按钮。 */
export const ICONRAIL_W = 56
export const ICONRAIL_W_MAC = 72
/** 右侧主区至少留出的宽度：窗口窄时面板上限随之收缩，不把对话区挤没。 */
const MAIN_MIN = 480

export const COMPOSER_MIN = 44
export const COMPOSER_DEFAULT = 80
export const COMPOSER_MAX = 400
/** 输入框最多占窗口高度的比例：窗口矮时上限随之收缩，消息区总能露出来。 */
const COMPOSER_MAX_RATIO = 0.45

/** 停靠区下限：沿用旧 CSS 公式的 `max(120px, …)`——再矮也不能低到看不见一张卡。 */
export const PENDING_DOCK_MIN = 120
/** 停靠区默认高度：与旧公式在常用窗口（≥901 高）下算出来的 300px 一致，已有用户观感不变。 */
export const PENDING_DOCK_DEFAULT = 300
/** 4K 屏下 300px 太小（用户反馈），上限提到 600——但仍受下面两道约束，不会在小屏上取到它。 */
export const PENDING_DOCK_MAX = 600
/**
 * 停靠区最多占窗口高度的比例：窗口矮时上限随之收缩。
 * 原值 0.45 在 900 高只给到 405（再被下面的保留值压到 380），装不下一张完整卡 + 下一张的卡头；
 * 2026-12 用户反馈后放宽到 0.60（1440×900 时由保留值 374 说了算，见下）。
 */
const PENDING_DOCK_MAX_RATIO = 0.6
/**
 * 除停靠区正文外必须先留出的窗口高度（CSS px）：头部 45 + 停靠区自身卡头 40 + 输入盒 170
 * + 正文最小阅读高 120 ≈ 375，取整到 376。
 *
 * 实测反算（dev-mock 1440×900）：`正文高 = viewportH - 停靠区正文高 - 255`
 * （255 = 头部 45.2 + 卡头 39.6 + 输入盒 170.4），所以留 376 时正文约 121。
 * 旧值 520 是照「正文 200」+ 旧 CSS 的估算反推的，实测在 900 高下把停靠区上限压到 380。
 */
const PENDING_DOCK_RESERVED = 376

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi)

/** 按当前窗口宽夹取面板宽：下限优先（极窄窗口宁可主区更窄，也不让面板小于下限）。 */
export function clampSidebar(w: number, viewportW: number, railW = ICONRAIL_W): number {
  const hi = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, viewportW - railW - MAIN_MIN))
  return clamp(Math.round(w), SIDEBAR_MIN, hi)
}

/** 按当前窗口高夹取输入框高：下限优先。 */
export function clampComposer(h: number, viewportH: number): number {
  const hi = Math.max(COMPOSER_MIN, Math.min(COMPOSER_MAX, Math.floor(viewportH * COMPOSER_MAX_RATIO)))
  return clamp(Math.round(h), COMPOSER_MIN, hi)
}

/**
 * 按当前窗口高夹取停靠区高度：下限优先。
 *
 * 上限三道一起取最小（都算同一个预算，不按卡种分）：
 *  - `PENDING_DOCK_MAX`（600）：4K 上拉到底也就这么高；
 *  - `viewportH * 0.60`：窗口矮时跟着缩；
 *  - `viewportH - 376`：保证正文仍留 ≥ 120px（极矮窗口时这一项最小，1024×481 落到下限 120）。
 *
 * 实测（dev-mock 1440×900 / 1920×960）：上限 526 / 576（旧 380 / 432），拖到顶正文 121 / 129；
 * 视口高 ≥ 974 后由 600 封顶。默认 300 在 900 高以上仍小于上限，不拖时与改动前逐像素一致。
 */
export function clampPendingDock(h: number, viewportH: number): number {
  const hi = Math.max(
    PENDING_DOCK_MIN,
    Math.min(
      PENDING_DOCK_MAX,
      Math.floor(viewportH * PENDING_DOCK_MAX_RATIO),
      viewportH - PENDING_DOCK_RESERVED
    )
  )
  return clamp(Math.round(h), PENDING_DOCK_MIN, hi)
}

export function loadLayout(): Layout {
  try {
    const l = window.deva.config.getSync().layout
    return l && typeof l === 'object' ? (l as Layout) : {}
  } catch {
    return {}
  }
}

/** 写入一项尺寸；值为 undefined 即删除该项（恢复默认）。 */
export function saveLayout(patch: Layout): void {
  const next: Record<string, unknown> = { ...loadLayout(), ...patch }
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
  void window.deva.config.set({ layout: next })
}

/** 窗口尺寸（resize 时刷新），供按窗口收缩上限。 */
export function useViewport(): { w: number; h: number } {
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight })
  useEffect(() => {
    const on = (): void => setVp({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return vp
}

/**
 * 手柄的键盘步进：方向键按 16px（Shift 48px）步进，松键 / 失焦时 `onCommit(true)`。
 * 从 `ResizeHandle` 里拆出来（函数行数上限 150，见 AGENTS.md「函数大小」）。
 */
function useResizeKeys({
  axis,
  scale,
  value,
  onChange,
  onCommit
}: {
  axis: 'x' | 'y'
  scale: number
  value: number
  onChange: (v: number) => number | void
  onCommit: (moved: boolean) => void
}): {
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
  onKeyUp: (e: React.KeyboardEvent<HTMLDivElement>) => void
  onBlur: () => void
} {
  /** 键盘步进用的当前值：`value` 是 props，连按两次之间还没重渲染时会读到同一个数。 */
  const valueRef = useRef(value)
  valueRef.current = value
  const keyCommit = useRef(false)
  /** 键盘步进是否真的改过值（到上下限后原地踏步不算，失焦 / 松键时不提交空变更）。 */
  const keyMoved = useRef(false)
  /** 键盘连续步进时累积到的值：调用方不一定每次 onChange 都重渲染（拖宽度只改 CSS 变量），
      连按方向键要靠它累加，不然第二下又从同一个起点算。**存的是夹取后的实际值**（onChange 的返回值）。 */
  const keyNext = useRef<number | null>(null)

  /** 方向键 → 步进方向：x 轴右正、y 轴**上正**（与拖拽一致）。 */
  const stepOf = (key: string): number => {
    const step = axis === 'x' ? { ArrowRight: 1, ArrowLeft: -1 } : { ArrowUp: 1, ArrowDown: -1 }
    return step[key as keyof typeof step] ?? 0
  }

  /** 松键 / 失焦共用的收尾：真移动过才提交，避免到上下限后的空步进写盘。 */
  const finish = (): void => {
    if (!keyCommit.current) return
    keyCommit.current = false
    keyNext.current = null
    const moved = keyMoved.current
    keyMoved.current = false
    if (moved) onCommit(true)
  }

  return {
    onKeyDown: (e) => {
      const dir = stepOf(e.key)
      if (!dir) return
      e.preventDefault()
      const step = e.shiftKey ? 48 : 16
      const sign = axis === 'x' && scale < 0 ? -1 : 1
      const base = keyCommit.current && keyNext.current !== null ? keyNext.current : valueRef.current
      const next = base + dir * step * sign
      const applied = onChange(next)
      /* 基准跟着「实际夹取后的值」走：到上限后继续按不再累积虚高值，反向一次立即生效 */
      const actual = typeof applied === 'number' && Number.isFinite(applied) ? applied : next
      keyNext.current = actual
      if (actual !== base) keyMoved.current = true
      keyCommit.current = true
    },
    onKeyUp: (e) => {
      if (!stepOf(e.key)) return
      finish()
    },
    onBlur: () => {
      /* 按住方向键没松手就失焦（切窗口 / 点别处）：这里补提交一次，keyup 再来时 keyCommit 已清，不重复 */
      finish()
    }
  }
}

/**
 * 拖拽手柄。axis=x：向右拖变大；axis=y：向上拖变大（手柄在输入框 / 停靠区的上边框）。
 * 拖动中每帧回调 onChange（调用方负责夹取），松手 onCommit 落盘；双击 onReset 恢复默认。
 * 用 pointer capture：拖出手柄 / 越过 iframe 等元素也不会丢失事件。
 *
 * ## 双击为什么在 `pointerup` 里判，而不是用 `onDoubleClick`
 *
 * `onPointerDown` 里的 `preventDefault()`（阻止拖拽时选中文字）会让 Chrome **不再派发兼容鼠标事件**，
 * `dblclick` 根本不会来——实测（2026-12）：合成 `dblclick` 能复位，真实双击不行，
 * 输入框与侧栏「双击恢复默认」一直是坏的。所以按「两次 pointerup 时间与位置都相近」自己判，
 * `onDoubleClick` 保留只是给合成事件（判据脚本）用。
 *
 * 键盘：`role="separator"` 本来就是可聚焦的 window splitter，方向键按 16px（Shift 48px）步进，
 * 松键时 `onCommit` 落盘——不用鼠标也能调，且不用每个调用方各写一份。
 *
 * #247 的两处最小扩展：`scale` 让「居中列两侧手柄」每像素位移对应 ±2px 宽度（负数给左手柄）；
 * `onCommit(moved)` 告诉调用方这次手势有没有真的移动过，`onCancel(base)` 在指针被系统收回时把原值交回去。
 */
export function ResizeHandle({
  axis,
  value,
  restoreValue,
  onChange,
  onCommit,
  onReset,
  onCancel,
  scale = 1,
  className,
  style,
  title
}: {
  axis: 'x' | 'y'
  value: number
  /**
   * 取消时要恢复的原值（缺省 = `value`）。`value` 是**按窗口夹取后的显示值**，而偏好可能是
   * 更大的意图值（窗口变窄时被夹小）。取消应当恢复「用户原偏好」，不能把夹取后的显示值当成
   * 新偏好写回——否则窗口放宽后停在夹取值。调用方把未夹取的偏好传进来，按下瞬间由手柄捕获。
   */
  restoreValue?: number
  /**
   * 新值；返回**调用方夹取后的实际值**（不返回则按传入值算）。
   * 键盘步进要用它同步下一次的基准：到上限后继续按，累积值若还停在未夹取的大数，
   * 反向按一次要先「退掉超出的部分」才见效。
   */
  onChange: (v: number) => number | void
  /** 松手 / 松键 / 按键中失焦时调用一次；参数表示这次手势是否真的移动过（按下即抬起为 false）。 */
  onCommit: (moved: boolean) => void
  onReset: () => void
  /** 取消（指针被系统收回 / 丢失捕获）时调用，参数是 `restoreValue`（按下瞬间捕获的原偏好）。 */
  onCancel?: (base: number) => void
  /**
   * 每移动 1px 的值变化量（只作用于 axis=x）：默认 1。居中列两侧的手柄用 ±2——列向两边同时长，
   * 边缘的位移是宽度变化的一半。负号给左侧手柄（往左拖是变大）。
   */
  scale?: number
  className?: string
  style?: React.CSSProperties
  title?: string
}): React.JSX.Element {
  const drag = useRef<{ start: number; base: number; restore: number; moved: boolean } | null>(null)
  /** 上一次「没拖动过」的按下-抬起：用来判双击（见文件头「双击为什么在 pointerup 里判」）。 */
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null)
  const [active, setActive] = useState(false)
  const keys = useResizeKeys({ axis, scale, value, onChange, onCommit })

  // 拖动期间全局光标与禁选：鼠标移出手柄时光标不跳回箭头，也不会顺手选中一大片文字。
  useEffect(() => {
    if (!active) return
    const cls = axis === 'x' ? 'cf-resizing-x' : 'cf-resizing-y'
    document.body.classList.add(cls)
    return () => document.body.classList.remove(cls)
  }, [active, axis])

  return (
    <div
      className={`cf-resizer cf-resizer--${axis}${active ? ' is-active' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      title={title}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      tabIndex={0}
      onKeyDown={keys.onKeyDown}
      onKeyUp={keys.onKeyUp}
      onBlur={keys.onBlur}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = {
          start: axis === 'x' ? e.clientX : e.clientY,
          base: value,
          restore: restoreValue ?? value,
          moved: false
        }
        setActive(true)
      }}
      onPointerMove={(e) => {
        /* 内容列宽柄的悬停光带跟着指针 Y 走（#247 样式跟进，同 DSH 的 2px 光带）：指针相对手柄的 Y 写进
           `--cf-handle-y`，CSS 用它定位光带。悬停（未拖）就更新——DSH 悬停时停在 50%，在本仓停靠区高的时候
           手柄一半压在输入区外壳下面，50% 会落在看不见的地方。 */
        if (axis === 'x' && className?.includes('cf-resizer--main')) {
          const box = e.currentTarget.getBoundingClientRect()
          e.currentTarget.style.setProperty('--cf-handle-y', `${e.clientY - box.top}px`)
        }
        const d = drag.current
        if (!d) return
        const delta = (axis === 'x' ? e.clientX : e.clientY) - d.start
        /* 位移不过阈值（2px）不算拖动、也不回调：按下时的微小抖动不改显示值，无位移点击不写盘 */
        if (!d.moved) {
          if (Math.abs(delta) <= 2) return
          d.moved = true
        }
        onChange(axis === 'x' ? d.base + delta * scale : d.base - delta)
      }}
      onPointerUp={(e) => {
        const d = drag.current
        if (!d) return
        drag.current = null
        e.currentTarget.releasePointerCapture(e.pointerId)
        setActive(false)
        /* 两次「按下-抬起」都在 350ms 内、位移都不到 3px（没拖过）→ 当成双击复位。
           拖动后立刻再点一下不算：第二次仍是干净的一击，`moved` 为 false，但 `lastTap` 已被
           上一次拖动清空（上面 `d.moved` 分支见下）。 */
        const prev = d.moved ? null : lastTap.current
        lastTap.current = d.moved ? null : { at: Date.now(), x: e.clientX, y: e.clientY }
        if (prev && Date.now() - prev.at < 350 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 3) {
          lastTap.current = null
          onReset()
          return
        }
        onCommit(d.moved)
      }}
      onPointerCancel={() => {
        const d = drag.current
        drag.current = null
        lastTap.current = null
        setActive(false)
        if (d) onCancel?.(d.restore)
      }}
      /* 指针捕获被系统收回（切窗口、弹系统框）时不走 pointerup：与取消同样处理，恢复按下前的值。 */
      onLostPointerCapture={() => {
        const d = drag.current
        if (!d) return
        drag.current = null
        lastTap.current = null
        setActive(false)
        onCancel?.(d.restore)
      }}
      onDoubleClick={onReset}
    />
  )
}

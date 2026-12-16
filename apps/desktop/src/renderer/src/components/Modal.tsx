import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface ModalProps {
  open: boolean
  /** 请求关闭（点击遮罩 / 按 Esc）。由调用方决定关闭语义（通常等价于取消）。 */
  onClose: () => void
  /** 卡片宽度（px），默认 420。 */
  width?: number
  /** 关联标题元素 id，供无障碍读屏。 */
  labelledBy?: string
  /** 追加到卡片的类名（看板弹窗用它加自己的视觉层，不改全局卡片默认）。 */
  className?: string
  children: ReactNode
}

/* 多个模态同时挂载时（确认框叠在项目弹窗上）只由第一个锁住页面滚动。 */
let modalOpenCount = 0
let savedBodyOverflow = ''

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 居中模态基座：Portal 挂到 body、半透明遮罩、圆角卡片、入场动画。
 * 仅负责「容器 + 关闭交互 + 焦点 + 拖动」，内容（标题/正文/按钮）由上层组合。
 * 主题通过 :root 上的 CSS 变量级联，Portal 到 body 同样生效，无需额外处理。
 */
export function Modal({
  open,
  onClose,
  width = 420,
  labelledBy,
  className,
  children
}: ModalProps): React.JSX.Element | null {
  const cardRef = useRef<HTMLDivElement>(null)
  const posRef = useRef({ x: 0, y: 0 })
  const onCloseRef = useRef(onClose)
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const resetPosition = useCallback(() => {
    posRef.current = { x: 0, y: 0 }
    if (cardRef.current) cardRef.current.style.transform = ''
  }, [])

  // 每次打开都回到默认居中位置：上一次拖动留下的位移不跨打开保留。
  useEffect(() => {
    if (open) resetPosition()
  }, [open, resetPosition])

  // 锁定背景页面滚动：弹窗内容只在自己的卡片里滚，页面不跟着走。
  useEffect(() => {
    if (!open) return
    if (modalOpenCount === 0) {
      savedBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    modalOpenCount += 1
    return () => {
      modalOpenCount = Math.max(0, modalOpenCount - 1)
      if (modalOpenCount === 0) document.body.style.overflow = savedBodyOverflow
    }
  }, [open])

  /* Esc 关闭 + Tab 焦点圈在弹窗内 + 打开时把焦点放到第一个可操作控件。
     捕获阶段拦截 Esc：抢在各功能面板自己的 Esc 处理之前关闭本模态。 */
  useEffect(() => {
    if (!open) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const card = cardRef.current
    if (card) {
      const auto =
        card.querySelector<HTMLElement>('[autofocus]') ??
        card.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled])') ??
        card.querySelector<HTMLElement>(FOCUSABLE) ??
        card
      // 延迟到 Portal 内容提交后再聚焦，否则 ref 还没挂上。
      const id = window.requestAnimationFrame(() => auto.focus())
      const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') {
          /*
           * 模态里开着下拉（`components/Select`）时先让给它：Select 的 Esc 监听注册得比本模态晚，
           * 捕获阶段会排在本处理之后；不让行的话，按一下 Esc 会把整个对话框关掉，只丢了下拉。
           * `.select-menu` 是 Select 浮层的根类（portal 到 body，与本模态并列）。
           */
          if (document.querySelector('.select-menu')) return
          e.stopPropagation()
          onCloseRef.current()
          return
        }
        if (e.key !== 'Tab' || !card) return
        const items = [...card.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
          (el) => el.offsetParent !== null || el === document.activeElement
        )
        if (items.length === 0) {
          e.preventDefault()
          card.focus()
          return
        }
        const first = items[0]
        const last = items[items.length - 1]
        const active = document.activeElement
        if (e.shiftKey && (active === first || active === card || !card.contains(active))) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && (active === last || !card.contains(active))) {
          e.preventDefault()
          first.focus()
        }
      }
      window.addEventListener('keydown', onKey, true)
      return () => {
        window.cancelAnimationFrame(id)
        window.removeEventListener('keydown', onKey, true)
        if (previous && document.contains(previous)) previous.focus()
      }
    }
    return undefined
  }, [open])

  if (!open) return null

  /** 标题栏拖动：只响应标题/显式拖动区，按钮、输入框与菜单明确跳过；位移夹在窗口内。 */
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    const grab = target.closest<HTMLElement>(
      '[data-modal-drag], .modal__title, .cf-modal__head, .bdp__dlgtitle, .bd-modal__head'
    )
    if (!grab) return
    if (target.closest('button, a, input, textarea, select, option, label, [data-no-drag], [contenteditable="true"]')) {
      return
    }
    const card = cardRef.current
    if (!card) return
    e.preventDefault()
    const rect = card.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const base = { ...posRef.current }
    const margin = 8
    const minDx = margin - rect.left
    const maxDx = Math.max(minDx, window.innerWidth - margin - rect.right)
    const minDy = margin - rect.top
    const maxDy = Math.max(minDy, window.innerHeight - margin - rect.bottom)
    const pointerId = e.pointerId
    setDragging(true)
    document.body.classList.add('modal-dragging')
    try {
      card.setPointerCapture(pointerId)
    } catch {
      /* 少数浏览器在合成事件下拿不到 capture；window 监听已经能兜住。 */
    }
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return
      const dx = Math.min(maxDx, Math.max(minDx, ev.clientX - startX))
      const dy = Math.min(maxDy, Math.max(minDy, ev.clientY - startY))
      const next = { x: base.x + dx, y: base.y + dy }
      posRef.current = next
      card.style.transform = `translate(${next.x}px, ${next.y}px)`
    }
    const end = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      setDragging(false)
      document.body.classList.remove('modal-dragging')
      try {
        if (card.hasPointerCapture(pointerId)) card.releasePointerCapture(pointerId)
      } catch {
        /* 已释放。 */
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  return createPortal(
    <div
      className="modal__backdrop"
      // 用 mousedown 且校验 target，避免「卡片内按下、拖到遮罩松开」误触关闭。
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={cardRef}
        className={`modal__card${className ? ` ${className}` : ''}${dragging ? ' is-dragging' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        style={{ width }}
        onPointerDown={onPointerDown}
      >
        {children}
      </div>
    </div>,
    document.body
  )
}

import { useEffect, useRef } from 'react'

/**
 * 长按（电脑浏览器里右键）识别：按住不动 480ms 触发一次；手指移动超过 SLOP 就取消（那是滚动）。
 * 只观察指针，不拦点击与滚动；触发之后紧跟的 contextmenu（安卓长按会补发）不再重复触发。
 */
export const LONG_PRESS_MS = 480
const SLOP = 8

export interface LongPressHandlers {
  onPointerDown(e: React.PointerEvent): void
  onPointerMove(e: React.PointerEvent): void
  onPointerUp(): void
  onPointerCancel(): void
  onContextMenu(e: React.MouseEvent): void
}

export function useLongPress(onLongPress: (() => void) | undefined): LongPressHandlers {
  const cb = useRef(onLongPress)
  cb.current = onLongPress
  const st = useRef<{ x: number; y: number; id: number; timer: number } | null>(null)
  const firedAt = useRef(0)

  useEffect(() => () => window.clearTimeout(st.current?.timer), [])

  const clear = (): void => {
    window.clearTimeout(st.current?.timer)
    st.current = null
  }
  const fire = (): void => {
    clear()
    firedAt.current = Date.now()
    navigator.vibrate?.(8)
    cb.current?.()
  }

  return {
    onPointerDown(e) {
      if (!cb.current || e.button !== 0) return
      clear()
      const timer = window.setTimeout(() => {
        if (st.current) fire()
      }, LONG_PRESS_MS)
      st.current = { x: e.clientX, y: e.clientY, id: e.pointerId, timer }
    },
    onPointerMove(e) {
      const s = st.current
      if (!s || s.id !== e.pointerId) return
      if (Math.abs(e.clientX - s.x) > SLOP || Math.abs(e.clientY - s.y) > SLOP) clear()
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onContextMenu(e) {
      if (!cb.current) return
      e.preventDefault()
      // 安卓长按：计时器刚触发过，紧跟的 contextmenu 不再开第二遍。
      if (Date.now() - firedAt.current < 800) return
      fire()
    }
  }
}

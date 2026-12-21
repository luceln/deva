import { useId, useLayoutEffect, useRef } from 'react'

/**
 * 底部弹层：原生 `<dialog>` + `showModal()`（焦点陷阱、Esc、背景 inert、叠层、滚动不穿透都由浏览器保证），
 * 外观沿用原版 `.sheet` / `.sheet__t` / `.sheet__list` 结构；UA 默认值复位在 `plus.css` 的
 * `:where(.mx dialog.sheet)` 下（零优先级，不压掉 `.sheet` 的底色与内边距）。
 * 点遮罩（`e.target === dialog`）、Esc 都走 `closeThen`：先 `dialog.close()` 把焦点还给触发元素，再 `onClose`。
 *
 * 挂载 / 卸载也放在 `useLayoutEffect`（不是 `useEffect`）：子内容里的按钮直接把 `open` 状态置 false 时，
 * 清理函数据此在 DOM 移除**之前**调 `el.close()`，焦点才能退回触发按钮；`useEffect` 的清理跑在 DOM
 * 已移除之后，此时 `dialog` 已不在文档里，焦点会落到 BODY。
 */
export function Sheet({
  title,
  onClose,
  children
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [])
  /** 先 `el.close()` 再 `onClose()`：`close()` 是浏览器把焦点还给触发元素（如「筛选」按钮）的时机，
   *  先卸载掉 dialog 再关就没有这个回退。与 `mobile/dialog.tsx` 的 `closeThen` 同一做法。 */
  const closeThen = (): void => {
    const el = ref.current
    if (el?.open) el.close()
    onClose()
  }
  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault()
        closeThen()
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Tab') return
        const el = ref.current
        if (!el) return
        // Chrome 在原生 dialog 里 Tab 过最后一个元素会先跑到浏览器工具栏（activeElement 变 body），
        // 这里补一道首尾循环，保证键盘焦点始终留在弹层内。
        const list = [...el.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
          (x) => x.offsetWidth > 0 || x.offsetHeight > 0
        )
        if (!list.length) return
        const first = list[0]
        const last = list[list.length - 1]
        const active = document.activeElement
        if (e.shiftKey) {
          if (active === first || active === el) {
            e.preventDefault()
            last.focus()
          }
        } else if (active === last) {
          e.preventDefault()
          first.focus()
        }
      }}
      onClick={(e) => {
        // 遮罩点击（含原版 `.sheet` 上下内边距那一圈）：目标恰是 dialog 本身才算点在外面，
        // 点在标题 / 列表内容里目标会是内层元素。将来若给内容区再加一层内边距，这里要按内容盒重新判断。
        if (e.target === e.currentTarget) closeThen()
      }}
    >
      <div className="sheet__t">
        <b id={id}>{title}</b>
      </div>
      <div className="sheet__list">{children}</div>
    </dialog>
  )
}

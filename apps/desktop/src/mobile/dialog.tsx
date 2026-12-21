import { useEffect, useRef, useState } from 'react'
import { t } from './strings'

/**
 * 居中的小对话框（取代浏览器自带的 prompt / confirm：样式、深浅色与应用一致）。
 * 有 input 时是输入框（打开即聚焦并全选，回车提交，空的不能提交）；没有就是确认框。点遮罩 = 取消。
 */
export function Dialog({
  title,
  message,
  input,
  confirmLabel,
  danger,
  onConfirm,
  onCancel
}: {
  title: string
  message?: string
  input?: { value: string; placeholder?: string; maxLength?: number }
  confirmLabel: string
  danger?: boolean
  onConfirm: (value: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const [value, setValue] = useState(input?.value ?? '')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.select()
  }, [])
  const ok = !input || !!value.trim()
  const submit = (): void => {
    if (ok) onConfirm(value.trim())
  }
  return (
    <div className="dim dim--center" onClick={onCancel}>
      <div className="dlg" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="dlg__k">
          <b>{title}</b>
          {message && <p>{message}</p>}
          {input && (
            <input
              ref={ref}
              className="dlg__in"
              value={value}
              placeholder={input.placeholder}
              maxLength={input.maxLength}
              enterKeyHint="done"
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit()
                if (e.key === 'Escape') onCancel()
              }}
            />
          )}
        </div>
        <div className="dlg__btns">
          <button onClick={onCancel}>{t('cancel')}</button>
          <button className={danger ? 'is-danger' : 'is-primary'} disabled={!ok} onClick={submit}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/* jscpd:ignore-start */
/**
 * 与 `Dialog` 同参的 native 变体：用原生 `<dialog>` + `showModal()` 承载，焦点陷阱、Esc、背景 inert 与叠层
 * （弹层上再叠确认框时 Esc 只关最上层）交给浏览器。外观沿用 `.dlg` / `.dlg__k` / `.dlg__btns`，
 * 回调行为与 `Dialog` 一致；`Dialog` 本体保持上游原样，这里不复用其 JSX。
 */
export function NativeDialog({
  title,
  message,
  input,
  confirmLabel,
  danger,
  onConfirm,
  onCancel
}: {
  title: string
  message?: string
  input?: { value: string; placeholder?: string; maxLength?: number }
  confirmLabel: string
  danger?: boolean
  onConfirm: (value: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const [value, setValue] = useState(input?.value ?? '')
  const ref = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    // 有输入框：聚焦并全选（改名场景直接覆盖旧名）；纯确认：焦点落在「取消」，回车不会误删。
    if (input) {
      ref.current?.focus()
      ref.current?.select()
    } else {
      cancelRef.current?.focus()
    }
    return () => {
      if (el.open) el.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const ok = !input || !!value.trim()
  /** 先 close() 再回调：此刻 dialog 还在文档里，浏览器才能把焦点还给触发元素（叠层时回到下层弹层内）。 */
  const closeThen = (fn: () => void): void => {
    const el = dialogRef.current
    if (el?.open) el.close()
    fn()
  }
  const submit = (): void => {
    if (ok) closeThen(() => onConfirm(value.trim()))
  }
  return (
    <dialog
      ref={dialogRef}
      className="dlg"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        closeThen(onCancel)
      }}
      onClick={(e) => {
        // 遮罩判定依赖 `.dlg` 本身无内边距（内边距由内层 `.dlg__k` / `.dlg__btns` 承担）。
        if (e.target === e.currentTarget) closeThen(onCancel)
      }}
    >
      <div className="dlg__k">
        <b>{title}</b>
        {message && <p>{message}</p>}
        {input && (
          <input
            ref={ref}
            className="dlg__in"
            value={value}
            placeholder={input.placeholder}
            maxLength={input.maxLength}
            enterKeyHint="done"
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                // 原生 dialog 提交会把焦点还给触发按钮（close() 的副作用）；不拦默认动作的话同一次按键
                // 后续的 keypress / click 会落到那个按钮上，对话框被立刻重新打开。
                e.preventDefault()
                submit()
              }
            }}
          />
        )}
      </div>
      <div className="dlg__btns">
        <button ref={cancelRef} onClick={() => closeThen(onCancel)}>
          {t('cancel')}
        </button>
        <button className={danger ? 'is-danger' : 'is-primary'} disabled={!ok} onClick={submit}>
          {confirmLabel}
        </button>
      </div>
    </dialog>
  )
}
/* jscpd:ignore-end */

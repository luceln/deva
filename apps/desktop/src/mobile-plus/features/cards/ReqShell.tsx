import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { t } from '../../strings'
import type { PlusReqAct, PlusReqChoice, PlusReqPayload, PlusRequest } from '../../plus-types'

/** 通用壳：卡头 + 类型行 + 折叠详情 + 底部按钮（B/C/D/F/G/H/I/X 共用）。 */
export function CardShell({
  icon,
  seq,
  title,
  kindLine,
  open,
  onToggle,
  children,
  acts
}: {
  icon: React.ReactNode
  seq?: number
  title: string
  kindLine: string
  open: boolean
  onToggle(): void
  children: React.ReactNode
  acts: React.ReactNode
}): React.JSX.Element {
  const id = useId()
  return (
    <article className="mx-req" aria-label={title}>
      <div className="mx-req__head">
        <span className="mx-req__ico" aria-hidden>
          {icon}
        </span>
        {seq !== undefined && <span className="mx-req__id">#{seq}</span>}
        <span className="mx-req__title">{title}</span>
        <button
          type="button"
          className="mx-req__fold"
          aria-expanded={open}
          aria-controls={id}
          aria-label={open ? t('reqFoldHideObj', { name: title }) : t('reqFoldShowObj', { name: title })}
          onClick={onToggle}
        >
          <ChevronDown size={18} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
        </button>
      </div>
      <div className="mx-req__kind">{kindLine}</div>
      <div className="mx-req__body" id={id} hidden={!open}>
        {children}
      </div>
      <div className="mx-req__acts">{acts}</div>
    </article>
  )
}

export function useDecide(act: PlusReqAct, item: PlusRequest): {
  busy: boolean
  err: string | null
  run: (choice: PlusReqChoice, payload?: PlusReqPayload) => void
} {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const run = (choice: PlusReqChoice, payload?: PlusReqPayload): void => {
    setBusy(true)
    setErr(null)
    void act(item, choice, payload).then((r) => {
      setBusy(false)
      if (!r.ok) setErr(r.message ?? t('reqErrUnknown'))
    })
  }
  return { busy, err, run }
}

export function Row({ k, v }: { k: string; v: React.ReactNode }): React.JSX.Element {
  return (
    <div className="mx-req__row">
      <span className="mx-req__k">{k}</span>
      <span className="mx-req__v">{v}</span>
    </div>
  )
}

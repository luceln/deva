import { useId, useState } from 'react'
import { ChevronDown, Send } from 'lucide-react'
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

/* ─────────────────────── 「有疑问」(#240) 中间态 ─────────────────────── */

/**
 * 「有疑问」= 把这张确认卡当作上下文发回 AI（`discuss`），**不结案**：卡仍 pending，AI 下一轮带问题回来。
 * 与电脑端 `req-cards-shared.tsx` 的 `useDoubt` 同口径：露出一个可选输入 +「发给我」，输入可留空
 * （空则不带 `note`）。传数组即对多条一起 `discuss`（批量决策卡：把勾选项一起发回）。
 */
export interface DoubtState {
  opening: boolean
  note: string
  setNote(v: string): void
  open(): void
  cancel(): void
  send(): void
  busy: boolean
  err: string | null
  /** 已发回成功：卡不动，只提示一句。 */
  sent: boolean
}

export function useDoubt(act: PlusReqAct, items: PlusRequest | PlusRequest[]): DoubtState {
  const list = Array.isArray(items) ? items : [items]
  const [opening, setOpening] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [sent, setSent] = useState(false)
  const open = (): void => {
    setOpening(true)
    setSent(false)
    setErr(null)
  }
  const cancel = (): void => {
    setOpening(false)
    setNote('')
    setErr(null)
  }
  const send = (): void => {
    if (busy) return
    const trimmed = note.trim()
    const payload = trimmed ? { note: trimmed } : undefined
    setBusy(true)
    setErr(null)
    void (async () => {
      let firstErr: string | null = null
      for (const it of list) {
        const r = await act(it, 'discuss', payload)
        if (!r.ok && firstErr === null) firstErr = r.message ?? t('reqErrUnknown')
      }
      setBusy(false)
      if (firstErr !== null) {
        setErr(firstErr)
        return
      }
      setOpening(false)
      setNote('')
      setSent(true)
    })()
  }
  return { opening, note, setNote, open, cancel, send, busy, err, sent }
}

/** 常态底栏那颗「有疑问」（点了才展开输入）。 */
export function DoubtButton({ d }: { d: DoubtState }): React.JSX.Element {
  return (
    <button type="button" className="btn btn--line mx-btn" disabled={d.busy} onClick={d.open}>
      {t('reqDoubt')}
    </button>
  )
}

/** 「有疑问」展开时的可选输入行（沿用驳回理由那行的骨架）。 */
export function DoubtNote({ d }: { d: DoubtState }): React.JSX.Element {
  return (
    <label className="mx-req__row">
      <span className="mx-req__k">{t('reqDoubtNote')}</span>
      <input
        className="mx-input"
        value={d.note}
        placeholder={t('reqDoubtPlaceholder')}
        aria-label={t('reqDoubtPlaceholder')}
        onChange={(e) => d.setNote(e.target.value)}
      />
    </label>
  )
}

/** 「有疑问」展开时的底栏两颗：取消 / 发给我。 */
export function DoubtFoot({ d }: { d: DoubtState }): React.JSX.Element {
  return (
    <>
      <button type="button" className="btn btn--ghost mx-btn" disabled={d.busy} onClick={d.cancel}>
        {t('cancel')}
      </button>
      <button type="button" className="btn btn--primary mx-btn" disabled={d.busy} onClick={d.send}>
        <Send size={14} aria-hidden /> {t('reqDoubtSend')}
      </button>
    </>
  )
}

/**
 * 卡底的「有疑问」提示行 + 本卡失败提示（B/C/D/F/G/H/I 与批量决策卡同构）。
 * `show=false` 时只留 `err`（H/I 终态后不再露出疑问输入）。
 */
export function DoubtRows({
  d,
  err,
  show = true
}: {
  d: DoubtState
  err: string | null
  show?: boolean
}): React.JSX.Element {
  return (
    <>
      {show && d.opening && <DoubtNote d={d} />}
      {show && d.err && <Row k={t('reqErr')} v={d.err} />}
      {show && d.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
      {err && <Row k={t('reqErr')} v={err} />}
    </>
  )
}

/** H/I 两张待确认卡的共用前置状态：折叠开关、处置、有疑问、边车状态。 */
export function usePendingCard(
  act: PlusReqAct,
  item: PlusRequest,
  status: string | undefined
): {
  open: boolean
  toggle(): void
  busy: boolean
  err: string | null
  run: (choice: PlusReqChoice, payload?: PlusReqPayload) => void
  doubt: DoubtState
  status: string
} {
  const [open, setOpen] = useState(true)
  const { busy, err, run } = useDecide(act, item)
  const doubt = useDoubt(act, item)
  return { open, toggle: () => setOpen((v) => !v), busy, err, run, doubt, status: status ?? 'pending' }
}

import { useState } from 'react'
import {
  ArrowRight,
  ArrowRightLeft,
  Check,
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import { fillTo, reqErrorKey } from './req-cards-shared'

/* ─────────────────────── F. 列推进确认卡（新增） ─────────────────────── */

/**
 * F. 列推进确认卡：AI 要把某张卡**推进过一道「关键质量门」**时，先要人确认。
 *
 * ## 门控（用户拍板）
 *
 * 看板列序 `clarify → clarified → planned → building → cancel`。**只有目标是 `clarified` /
 * `planned` / `building` 三处**才出这张卡；其余小步（结项、取消等）AI 自己走，事后用 E 通知。
 * 依据 D8/D13：一次只推一列、不跳列。
 *
 * ## 形态与 B/C/D 同族
 *
 * 卡头「列推进 · #seq 标题」；键值行「从 {起列} → 到 {目标列}」「依据：<一句>」；
 * 底栏「先不动 / 确认推进」。
 * 终态：确认 → 卡转 done（「已推进到 {列}」）；先不动 → 弱态「保留在原列」。
 */
export function ReqAdvanceCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqadvance' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 终态由 `block.status` 派生（后端回执 / 重开重建都在那里），见 B 卡同处注释。 */
  const status: 'pending' | 'advanced' | 'held' =
    block.status === 'done' ? 'advanced' : block.status === 'held' ? 'held' : 'pending'
  const [busy, setBusy] = useState(false)
  /**
   * 卡过期（stale）：卡在你确认前被别人换了列。**与「先不动」共用 `held` 终态**（后端也这么落），
   * 但文案必须分开——「你选的先不动」和「没推进、请重新看」是两件事，混用会让用户以为自己的动作生效了。
   */
  const [stale, setStale] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  /** 处置：F 卡的后端取值是 `advance` / `hold`。 */
  const decide = async (decision: 'advance' | 'hold'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, decision)
    setBusy(false)
    if (res.ok) {
      /* 成功：store 按回执 `status`（done / held）把本块收成终态。 */
      if (decision === 'advance') {
        toast.show({
          variant: 'success',
          message: fillTo(t('cf.board.advanceDoneTo'), t(`cf.board.col_${block.to}`))
        })
      }
      return
    }
    /*
     * **stale 特殊处理**：后端提示里写着「已被改动…没有推进」，必须照它说，绝不能显示成「已推进」。
     * 后端同时把卡落成 `held` 并广播，`store` 那边会收成 held；这里本地也标一下，
     * 免得回执到达前那一瞬卡片还显示成「待确认可点」。
     */
    if (res.error === 'stale') setStale(true)
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /* 「先不动」→ 弱化的一行「保留在原列」。与 B/C/D 的 dismissed 分支同构。 */
  if (status === 'held' || stale) {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <ArrowRightLeft size={16} />
        </span>
        {/* stale 与「先不动」共用 held 外观，但显示各自那句：过期要说清「没推进」。 */}
        <span className="autotaskcard__done-text">
          {stale ? t('cf.board.advanceStale') : t('cf.board.advanceHeld')}
        </span>
      </div>
    )
  }

  /* 「确认推进」→ 转 done 终态，回显「已推进到 {目标列}」。 */
  if (status === 'advanced') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <div className="autotaskcard__chead">
          <ArrowRightLeft size={15} />
          <span className="autotaskcard__kind">{t('cf.board.advanceKind')}</span>
          <span className="autotaskcard__ctitle">
            #{block.seq} {block.title}
          </span>
          <span className="autotaskcard__headacts">
            <span className="autotaskcard__ok" title={t('cf.board.advanceDoneAria')} aria-label={t('cf.board.advanceDoneAria')}>
              <Check size={15} />
            </span>
          </span>
        </div>
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.rowMove')}</span>
          <span className="autotaskcard__v">
            {fillTo(t('cf.board.advanceDoneTo'), t(`cf.board.col_${block.to}`))}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <ArrowRightLeft size={15} />
        <span className="autotaskcard__kind">{t('cf.board.advanceKind')}</span>
        <span className="autotaskcard__ctitle">
          #{block.seq} {block.title}
        </span>
      </div>
      <div className="autotaskcard__rows">
        <span className="autotaskcard__k">{t('cf.board.rowMove')}</span>
        <span className="autotaskcard__v reqcard__move">
          {t(`cf.board.col_${block.from}`)}
          <ArrowRight size={12} className="reqcard__movearrow" aria-hidden />
          {t(`cf.board.col_${block.to}`)}
        </span>
        <span className="autotaskcard__k">{t('cf.board.rowBasis')}</span>
        <span className="autotaskcard__v reqcard__note">{block.basis}</span>
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={() => void decide('hold')}>
          {t('cf.board.advanceHold')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('advance')}>
          <Check size={13} /> {t('cf.board.advanceAccept')}
        </button>
      </div>
    </div>
  )
}

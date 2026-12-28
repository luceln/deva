import { useState } from 'react'
import { FileText } from 'lucide-react'
import { Modal } from '../components/Modal'
import { DialogHead } from './DialogHead'
import { useI18n } from '../i18n/i18n'
import { boardApi, type BoardCardFull as BoardCard } from './board-api'
import { COLUMN_LABEL_KEY, type RendererColumn } from './board-shared'
import './draft-confirm.css'

/**
 * 会话内「草稿卡确认」弹窗（`BoardClaimBar` 点胶囊触发）。
 *
 * ## 为什么要有它
 *
 * AI 在本会话里用 `board_create` 建出来的卡是**草稿**（`draft: true`），要人点确认才转正式卡
 * （方案 D12 `no-confirm-draft`：「draft→真卡必须我点」）。以前只能切到看板页、翻半天卡再点，
 * 用户原话：「总不能每次让用户跑到看板去找半天卡片，去点击推进，应该是会话聊天里面弹出」。
 *
 * 判定用 `card.draft && card.sessionId === 本会话`（来源，不是认领）——见协议 `claims` 注释：
 * `sessionId`/`sessionTitle` 是「谁建的、写下不变」，`claims` 是「谁在管、会变」。
 * 所以草稿卡还没人被认领也能在这里被点到。
 *
 * ## 确认动作 = 转正 + 关联（用户原话「确认后关联」）
 *
 * 点「确认」做两步：`confirmDraft`（draft→正式卡，**列不动、落待澄清**——转正≠过质量门，与看板
 * `board-card.ts:338` 一致）
 * → `claim`（把本会话写进 claims）。这样确认后胶囊里这张卡仍在，只是不再是草稿态。
 *
 * ## 边界
 *
 * - 只对**草稿卡**弹出（调用方判 `card.draft`）；正常卡点胶囊直接跳看板，不经这里。
 * - 写入失败把原因原样显示，不静默关闭（否则用户以为成了）。
 * - 成功后关闭；toast 由调用方（`BoardClaimBar`）给，避免两处各说一句。
 */
export function DraftConfirmDialog({
  card,
  sessionId,
  sessionName,
  onClose,
  onConfirmed
}: {
  /** 要确认的草稿卡；`null` = 不显示。 */
  card: BoardCard | null
  /** 当前会话 id（确认时写进 claims）。 */
  sessionId: string
  /** 当前会话标题（claims 上要显示的名字）。 */
  sessionName: string
  onClose: () => void
  /** 确认成功后的回调（弹窗自己负责关闭；调用方在这里 toast）。 */
  onConfirmed: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  if (!card) return null

  const confirm = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr('')
    /* ① 转正（draft→false，列不动、落待澄清，与看板卡面「确认成立」同一条通道） */
    const r = await boardApi().confirmDraft(card.id)
    if (!r.ok) {
      setBusy(false)
      setErr(r.message || t('cf.board.confirmFailed'))
      return
    }
    /* ② 关联：把本会话写进 claims（用户说的「确认后关联」）。即便这一步失败，卡已成正式卡，
       如实把原因说出来让用户能重试，不假装全成。 */
    const c = await boardApi().claim(card.id, sessionId, sessionName)
    setBusy(false)
    if (!c.ok) {
      setErr(c.message || t('cf.board.claimFailed'))
      return
    }
    onConfirmed()
  }

  const colLabel = t(COLUMN_LABEL_KEY[card.column as RendererColumn] ?? COLUMN_LABEL_KEY.clarify)

  return (
    <Modal open onClose={onClose} width={460} labelledBy="cf-draft-confirm-title" className="bd-dialog">
      <DialogHead
        titleId="cf-draft-confirm-title"
        title={t('cf.board.draftConfirmTitle')}
        busy={busy}
        onClose={onClose}
      />

      <div className="cf-draftcf">
        <div className="cf-draftcf__head">
          <FileText size={14} className="cf-draftcf__icon" aria-hidden />
          <span className="cf-draftcf__seq">#{card.seq}</span>
          <span className="cf-draftcf__title">{card.title}</span>
        </div>
        <div className="cf-draftcf__meta">
          <span className="cf-draftcf__col">{colLabel}</span>
          <span className="cf-badge cf-draftcf__badge">{t('cf.board.draftBadge')}</span>
        </div>
      </div>

      <p className="cf-draftcf__body">{t('cf.board.draftConfirmBody')}</p>

      {!!err && <p className="cf-setrow__note--warn">{err}</p>}

      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.board.claimCancel')}
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void confirm()} disabled={busy}>
          {t('cf.board.draftConfirmAction')}
        </button>
      </div>
    </Modal>
  )
}

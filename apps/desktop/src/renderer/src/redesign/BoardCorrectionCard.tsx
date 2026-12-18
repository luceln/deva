/**
 * #57 误挂纠正卡：AI 提议把某张卡上的几条记录迁到另一张卡，用户在这里确认或驳回。
 *
 * ## 形态：整段复用「列推进确认卡」（`ReqAdvanceCard`）
 *
 * 同一族里的待确认卡都是 `autotaskcard autotaskcard--card` 壳 + `__chead`（图标 + 类型 + 标题）
 * + `__rows`（键值行）+ `__cfoot`（两颗 `.btn`），失败提示用 `reqcard__hint`。本卡不另造一套视觉，
 * 只把行内容换成「来源 / 目标 / 迁移记录 / 记录明细 / 纠正原因」。
 *
 * ## 为什么不在这里「尽力而为」
 *
 * 服务层会复核两张卡的 revision 与记录结构，能迁就迁、不能迁就明确拒绝（二级回复、有取代链的决策、
 * 已结项 / 回收站卡等），并给出人话原因。所以失败时**原样显示服务层的 `message`**，不吞、不改写成
 * 「操作失败」，也不假装成功——「已迁移」只有在 `ok` 时才会说。
 */
import { useState } from 'react'
import { Check, FolderInput } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { PendingDetailToggle, fillVars } from '../features/chat/req-cards-shared'
import { confirmBoardCorrection, type BoardCardFull } from './board-api'
import type { CorrectionItem } from './board-correction'

/** 卡片头部 / 行里用的短名：`#12 标题`，查不到卡时给「卡已不存在」。 */
function cardName(t: (key: string) => string, card: BoardCardFull | null): string {
  return card ? `#${card.seq} ${card.title}` : t('cf.board.correctionUnknownCard')
}

export function BoardCorrectionCard({
  item,
  onConfirmed,
  onDismissed
}: {
  item: CorrectionItem
  /** 确认成功：父级把这张卡从列表里摘掉（服务层下次 list 也会因 `appliedAt` 不再返回）。 */
  onConfirmed: (proposalId: string) => void
  /** 用户驳回：本地隐藏，不写板。 */
  onDismissed: (proposalId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { proposal, source, target, total, counts, records } = item
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /** 详情默认收起（#50 第二步）：默认只露「#源 → #目标」+ 计数一行 + 按钮，完整字段收进展开态。 */
  const [detailOpen, setDetailOpen] = useState(false)

  const kindLabel = (kind: string): string => t(`cf.board.correctionType_${kind}`)

  const confirm = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    try {
      const r = await confirmBoardCorrection(proposal.proposalId)
      if (r.ok) {
        toast.show({
          variant: 'success',
          message: fillVars(t('cf.board.correctionDone'), {
            n: String(total),
            from: String(source?.seq ?? '?'),
            to: String(target?.seq ?? '?')
          })
        })
        onConfirmed(proposal.proposalId)
        return
      }
      /* 失败：stale（卡被改过）/ invalid（结构不支持、已结项、回收站）/ write-failed / not-found，
         都直接显示服务层写好的 `message`（它带命中卡号、具体原因），没有才退回通用兜底。 */
      const msg = r.message || t('cf.board.correctionConfirmFailed')
      setErr(msg)
      toast.show({ variant: 'error', message: msg })
    } catch (e) {
      const msg = e instanceof Error ? e.message : t('cf.board.correctionConfirmFailed')
      setErr(msg)
      toast.show({ variant: 'error', message: msg })
    } finally {
      setBusy(false)
    }
  }

  const dismiss = (): void => {
    onDismissed(proposal.proposalId)
    toast.show({ message: t('cf.board.correctionDismissed') })
  }

  const recordLine = records
    .map((r) => (r.text ? `${kindLabel(r.kind)}「${r.text}」` : kindLabel(r.kind)))
    .join('；')

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <FolderInput size={15} />
        <span className="autotaskcard__kind">{t('cf.board.correctionKind')}</span>
        <span className="autotaskcard__ctitle">
          #{source?.seq ?? '?'} → #{target?.seq ?? '?'}
        </span>
        <span className="autotaskcard__headacts">
          <PendingDetailToggle open={detailOpen} onToggle={() => setDetailOpen((v) => !v)} />
        </span>
      </div>
      <div className="autotaskcard__rows reqcard__summary">
        <span className="autotaskcard__k">{t('cf.board.correctionRecords')}</span>
        <span className="autotaskcard__v">
          {counts.map((c) => `${kindLabel(c.kind)} ×${c.count}`).join(' · ')}
          {`（${fillVars(t('cf.board.correctionCount'), { n: String(total) })}）`}
        </span>
      </div>
      <div className="reqcard__detail" hidden={!detailOpen}>
      <div className="autotaskcard__rows">
        <span className="autotaskcard__k">{t('cf.board.correctionFrom')}</span>
        <span className="autotaskcard__v">{cardName(t, source)}</span>
        <span className="autotaskcard__k">{t('cf.board.correctionTo')}</span>
        <span className="autotaskcard__v">{cardName(t, target)}</span>
        {recordLine && (
          <>
            <span className="autotaskcard__k">{t('cf.board.correctionDetail')}</span>
            <span className="autotaskcard__v reqcard__note">{recordLine}</span>
          </>
        )}
        {proposal.reason && (
          <>
            <span className="autotaskcard__k">{t('cf.board.correctionReason')}</span>
            <span className="autotaskcard__v reqcard__note">{proposal.reason}</span>
          </>
        )}
      </div>
      </div>
      <p className="reqcard__hint">{t('cf.board.correctionRisk')}</p>
      {err && <p className="reqcard__hint">{err}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={dismiss}>
          {t('cf.board.correctionDismiss')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void confirm()}>
          <Check size={13} /> {t('cf.board.correctionConfirm')}
        </button>
      </div>
    </div>
  )
}

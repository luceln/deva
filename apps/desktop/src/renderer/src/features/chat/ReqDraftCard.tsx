import { useState } from 'react'
import {
  Check,
  ClipboardList,
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import {
  reqErrorKey,
  DoneCardHead,
  DoneCardRows,
  PendingCardHead,
  useDoubt,
  DoubtNote,
  DoubtFoot,
  DoubtButton
} from './req-cards-shared'

/* ─────────────────────── C. 草稿转正确认卡（内联版） ─────────────────────── */

/**
 * C. 草稿转正卡：针对**看板上已存在的一张草稿卡**，等你确认转正 ——
 * `DraftConfirmDialog`（弹窗）的内联版。
 *
 * 与 B 的区别（卡头文案就写明）：
 *   · B =「建卡确认（AI 提议新需求）」——从无到有新建；
 *   · C =「草稿转正」——把一张已存在的草稿卡转成正式。
 *
 * 保留弹窗版的信息层级（卡号 / 标题 /「待澄清」+「草稿，尚未确认」徽标 / 一句说明 / 两个按钮），
 * 只是搬进消息流、改成卡片骨架。用 #26 那张草稿卡的数据。
 */
export function ReqDraftCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqdraft' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 终态由 `block.status` 派生（后端回执 / 重开重建都在那里），见 B 卡同处注释。 */
  const status: 'pending' | 'confirmed' | 'cancelled' =
    block.status === 'accepted' ? 'confirmed' : block.status === 'rejected' ? 'cancelled' : 'pending'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /** 详情默认收起（#50 第二步：默认只露「一句话结论 + 按钮」）。 */
  const [detailOpen, setDetailOpen] = useState(false)
  /** 「有疑问」(#240)：点它不结案，露出可选输入 +「发给我」，把这张卡当上下文发回 AI 让它反问。 */
  const doubt = useDoubt(block.id)
  /** `claim === false` = 仅转正、不认领：卡上不显示会话名，改「仅转正，未认领」。 */
  const noClaim = block.claim === false

  /** 处置：C 卡的后端取值是 `confirm` / `cancel`（**不是** accept/reject）。 */
  const decide = async (decision: 'confirm' | 'cancel'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, decision)
    setBusy(false)
    if (res.ok) {
      /* 取消**不弹**「已确认」：卡片自己会切到「已取消」灰态（`cf.board.draftCancelled`），
         再弹一条成功提示是重复告知，而且文案与刚做的动作正好相反。
         与同族一致——F 卡「先不动」不弹、B 卡 `dismiss` 成功后也不弹，只在正向动作上报表成功。 */
      if (decision === 'confirm') {
        toast.show({ variant: 'success', message: t(noClaim ? 'cf.board.draftDoneNoClaim' : 'cf.board.draftDone') })
      }
      return
    }
    /* 失败保持可点；`stale` 用后端那句（「已经是正式卡了，不用再确认」）而不是自编。 */
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /** 「有疑问」→「发给我」由 `useDoubt` 统一处理（调 `resolveReq(id,'discuss',note)`，不结案）。 */

  if (status === 'cancelled') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <ClipboardList size={16} />
        </span>
        <span className="autotaskcard__done-text">{t('cf.board.draftCancelled')}</span>
      </div>
    )
  }

  if (status === 'confirmed') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <DoneCardHead
          icon={<ClipboardList size={15} />}
          kindLabel={t('cf.board.draftKind')}
          title={
            <>
              #{block.seq} {block.title}
            </>
          }
          doneLabel={t(noClaim ? 'cf.board.draftDoneNoClaim' : 'cf.board.draftDone')}
        />
        <DoneCardRows
          firstLabel={t('cf.board.rowColumn')}
          firstValue={block.columnLabel}
          claimLabel={t('cf.board.rowClaim')}
          sessionTitle={block.sessionTitle}
          claimValue={noClaim ? t('cf.board.draftNoClaim') : undefined}
        />
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      {/* 卡号前置、标题后随：与弹窗版的标题顺序一致（#26 在左）。 */}
      <PendingCardHead
        icon={<ClipboardList size={15} />}
        kindLabel={t('cf.board.draftKind')}
        title={
          <>
            #{block.seq} {block.title}
          </>
        }
        detailOpen={detailOpen}
        onToggle={() => setDetailOpen((v) => !v)}
        extraActs={<span className="reqcard__badge">{t('cf.board.draftBadge')}</span>}
      />
      <div className="autotaskcard__rows reqcard__summary">
        <span className="autotaskcard__k">{t('cf.board.rowColumn')}</span>
        <span className="autotaskcard__v">{block.columnLabel}</span>
        {/* 仅转正、不认领（`claim === false`）：不显示会话名，改一行说明。 */}
        {noClaim && (
          <>
            <span className="autotaskcard__k">{t('cf.board.rowClaim')}</span>
            <span className="autotaskcard__v">{t('cf.board.draftNoClaim')}</span>
          </>
        )}
      </div>
      <div className="reqcard__detail" hidden={!detailOpen}>
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.rowState')}</span>
          <span className="autotaskcard__v reqcard__note">
            {t(noClaim ? 'cf.board.draftBodyNoClaim' : 'cf.board.draftBody')}
          </span>
        </div>
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      {doubt.opening && <DoubtNote note={doubt.note} onChange={doubt.setNote} />}
      <div className="autotaskcard__cfoot">
        {doubt.opening ? (
          <DoubtFoot busy={doubt.busy} onCancel={doubt.cancel} onSend={doubt.send} />
        ) : (
          <>
            <button className="btn btn--sm" disabled={busy} onClick={() => void decide('cancel')}>
              {t('cf.board.draftCancel')}
            </button>
            <DoubtButton busy={busy} onClick={doubt.open} />
            <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('confirm')}>
              <Check size={13} /> {t('cf.board.draftConfirm')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

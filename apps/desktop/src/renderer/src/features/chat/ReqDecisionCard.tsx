import { useState } from 'react'
import {
  Check,
  Gavel,
  Pencil,
  Replace,
  X,
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import { PendingDetailToggle, reqErrorKey } from './req-cards-shared'

/* ─────────────────────── D. 决策候选确认卡 ─────────────────────── */

/**
 * AI 提议记一条决策（`board_propose_decision` 的产物），等你确认入库。
 *
 * 一行摘要 + 建议 stage；底栏「驳回 / 确认入库」。与定时任务名片同为「AI 提议、人批准」的授权卡。
 */
export function ReqDecisionCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqdecision' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 终态由 `block.status` 派生（后端回执 / 重开重建都在那里），见 B 卡同处注释。 */
  const status: 'pending' | 'accepted' | 'rejected' =
    block.status === 'accepted' ? 'accepted' : block.status === 'rejected' ? 'rejected' : 'pending'
  const [editing, setEditing] = useState(false)
  const [conclusion, setConclusion] = useState(block.conclusion)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /**
   * 驳回理由框：**驳回不再一步执行**。
   *
   * 原来点「驳回」直接落终态，理由一个字都没地方写——而用户要的是「否决也要留痕，理由能后补」。
   * 改成先展开一行可选输入 + 「确认驳回」，理由随 `rejectReason` 一起提交；
   * 不填也能驳（批量场合没人愿意连填 7 次），缺省由详情页兜底「用户未说明理由」。
   */
  const [rejecting, setRejecting] = useState(false)
  const [rejectReason, setRejectReason] = useState('')
  /** 详情默认收起（#50 第二步）：默认只露结论一行 + 底栏按钮，阶段 / 理由 / 所属卡 / 被否方案收进展开态。 */
  const [detailOpen, setDetailOpen] = useState(false)

  /** 处置：D 卡的后端取值是 `accept` / `reject`；两条路各带各的载荷。
   *  `replace` 只在「这条候选带 replaces」时有意义：`true`/省略＝确认并让旧结论失效（确认取代），
   *  `false`＝只采纳新的、旧的原样留着（`ChatResolveReqPayload.replace`，主进程据此跳过第二笔写）。 */
  const decide = async (decision: 'accept' | 'reject', replace?: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const reason = rejectReason.trim()
    /*
     * 驳回 → 带理由（`rejectReason`）；入库 → 带用户改过的结论（`conclusion`）+ 可选的 `replace`。
     *
     * 结论**只在真改过时**才带：主进程拿到 `conclusion` 会把它当作入库的那条结论，
     * 回填一遍 AI 原值等于替用户表态「我认可原文」，也让「改没改过」无从判断。
     * 改空了不带（空结论在这条路上没有语义；按钮本身也按空值禁用）。
     */
    const edited = conclusion.trim()
    let payload: { rejectReason?: string; conclusion?: string; replace?: boolean } | undefined
    if (decision === 'reject') {
      payload = reason ? { rejectReason: reason } : undefined
    } else {
      const p: { conclusion?: string; replace?: boolean } = {}
      if (edited && edited !== block.conclusion.trim()) p.conclusion = edited
      /* 只有带 replaces 的候选才有 `replace` 这个概念；无 replaces 时 keys 为空（不带载荷回填）。 */
      if (replace !== undefined) p.replace = replace
      payload = Object.keys(p).length > 0 ? p : undefined
    }
    const res = await resolveReq(block.id, decision, payload)
    setBusy(false)
    if (res.ok) {
      /* 驳回**不弹**「已入库为这张卡的决策」：被驳回的候选不会成为这张卡的决策，弹它是与操作相反的成功提示。
         驳回后的终态卡本身已经显示 `cf.board.decisionRejected`（「已驳回，已记入决策区」），再叠一条是重复。
         与 F 卡「先不动」同口径：只在采纳这一条正向路径上报成功。 */
      if (decision === 'accept') {
        toast.show({ variant: 'success', message: t('cf.board.decisionDone') })
      }
      return
    }
    /* 失败保持可点（`stale` = 那条候选被人删了 / `write-failed` = 没写进去）。 */
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  if (status === 'rejected') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <Gavel size={16} />
        </span>
        {/* 现在**留痕了**：驳回落进这张卡的决策区（`status: 'rejected'`），所以文案写清记到哪张卡。
            原来写「不留痕」，与本轮之后的行为相反。 */}
        <span className="autotaskcard__done-text">
          {t('cf.board.decisionRejected').replace('{seq}', String(block.seq))}
        </span>
      </div>
    )
  }

  if (status === 'accepted') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <div className="autotaskcard__chead">
          <Gavel size={15} />
          <span className="autotaskcard__kind">{t('cf.board.decisionKind')} ·</span>
          <span className="autotaskcard__ctitle">{conclusion}</span>
          <span className="autotaskcard__headacts">
            <span className="autotaskcard__ok" title={t('cf.board.decisionDone')} aria-label={t('cf.board.decisionDone')}>
              <Check size={15} />
            </span>
          </span>
        </div>
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.rowStage')}</span>
          <span className="autotaskcard__v">{t(`cf.board.stage_${block.stage}`)}</span>
          {/* 理由：空串不画这一行（与聚合卡同一口径）。 */}
          {block.reason && (
            <>
              <span className="autotaskcard__k">{t('cf.board.decisionReasonLabel')}</span>
              <span className="autotaskcard__v">{block.reason}</span>
            </>
          )}
          <span className="autotaskcard__k">{t('cf.board.rowCard')}</span>
          <span className="autotaskcard__v">
            #{block.seq} {block.cardTitle}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <Gavel size={15} />
        <span className="autotaskcard__kind">{t('cf.board.decisionKind')}</span>
        <span className="autotaskcard__headacts">
          <button className="btn btn--ghost btn--sm autotaskcard__headact" onClick={() => setEditing(!editing)}>
            <Pencil size={12} /> {editing ? t('cf.board.collapse') : t('cf.board.edit')}
          </button>
          {/* 「编辑」保持在第一位：既有判据 `check-req-card-edits` 按第一个 `.autotaskcard__headact` 找它。 */}
          <PendingDetailToggle open={detailOpen} onToggle={() => setDetailOpen((v) => !v)} />
        </span>
      </div>
      <div className="autotaskcard__rows reqcard__summary">
        <span className="autotaskcard__k">{t('cf.board.rowConclusion')}</span>
        {editing ? (
          <span className="autotaskcard__v">
            <input className="autotaskcard__input" value={conclusion} onChange={(e) => setConclusion(e.target.value)} />
          </span>
        ) : (
          <span className="autotaskcard__v">{conclusion}</span>
        )}
      </div>
      {/* 详情收进展开态（被否方案 / 建议阶段 / 理由 / 所属卡）。 */}
      <div className="reqcard__detail" hidden={!detailOpen}>
      <div className="autotaskcard__rows">
        {/* 后果预告：这不是一句说明，是「确认会推翻一条已确认决策」的**重动作**，必须有块级身份。
            原来是一行 11.5px muted 灰字，和下面的「理由」「所属卡」同级，用户读不出轻重
            （原话：「混杂了取代，有使用小字，一点区分看不出」）。现与批量卡同一套块状语汇：
            头行给动作名 + 旧结论打删除线 + 旧结论自己的理由。**跨两列**（`grid-column:1/-1`）——
            单卡 rows 是 `max-content minmax(0,1fr)` 两列，只占一列会被挤成窄条。
            选择（取代 / 仅采纳新的）不在这里，仍由底栏两颗按钮表达（单卡一次只管一条）。
            头行按 `replaces.status` 说话：目标「已确认」才是推翻已定的事，「待确认」只是把一条
            还没人确认过的候选标失效——写死「已确认」在后者就是假话。 */}
        {block.replaces && (
          <div className="reqcard__repblock">
            <p className="reqcard__repblockhd">
              <Replace size={13} aria-hidden />
              {t(
                block.replaces.status === 'confirmed'
                  ? 'cf.board.decisionReplacesHead'
                  : 'cf.board.decisionReplacesHeadProposed'
              )}
            </p>
            <p className="reqcard__repblockold">{block.replaces.conclusion}</p>
            {block.replaces.reason && (
              <p className="reqcard__repblockwhy">
                <span className="reqcard__repblockwhyk">{t('cf.board.decisionReplacesOldReason')}：</span>
                {block.replaces.reason}
              </p>
            )}
          </div>
        )}
        <span className="autotaskcard__k">{t('cf.board.rowStage')}</span>
        <span className="autotaskcard__v">
          {t(`cf.board.stage_${block.stage}`)}
          <span className="autotaskcard__dim"> · {t('cf.board.stageSuggested')}</span>
        </span>
        {/* 理由：空串不画这一行（与聚合卡同一口径）。 */}
        {block.reason && (
          <>
            <span className="autotaskcard__k">{t('cf.board.decisionReasonLabel')}</span>
            <span className="autotaskcard__v">{block.reason}</span>
          </>
        )}
        <span className="autotaskcard__k">{t('cf.board.rowCard')}</span>
        <span className="autotaskcard__v">
          #{block.seq} {block.cardTitle}
        </span>
      </div>
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      {/* 驳回理由：**可选**，与卡里其它「键值行」同一骨架（`.autotaskcard__rows/__k/__v`），
          不另造一套表单。文本框压矮用 `.reqcard__co-edit`（本目录既有目标，压掉 `.cf-textarea`
          的 96px 最小高度）。 */}
      {rejecting && (
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.decisionRejectReasonLabel')}</span>
          <span className="autotaskcard__v">
            <textarea
              className="cf-textarea reqcard__co-edit"
              value={rejectReason}
              placeholder={t('cf.board.decisionRejectReasonHint')}
              onChange={(e) => setRejectReason(e.target.value)}
              autoFocus
            />
          </span>
        </div>
      )}
      <div className="autotaskcard__cfoot">
        {rejecting ? (
          <>
            <button
              className="btn btn--sm btn--ghost"
              disabled={busy}
              onClick={() => {
                setRejecting(false)
                setRejectReason('')
              }}
            >
              {t('cf.board.descCancel')}
            </button>
            {/* 「确认驳回」与「驳回」分开两颗：展开理由框之后，这一步才是真正落终态的。
                驳回子流程里**不挂「确认入库」**——两颗「确认」并排（驳回 / 入库）看着像同一个决定
                的两个按钮，实则相反；要入库就「取消」回到初始底栏。 */}
            <button className="btn btn--sm" disabled={busy} onClick={() => void decide('reject')}>
              <X size={13} /> {t('cf.board.decisionRejectConfirm')}
            </button>
          </>
        ) : (
          <>
            <button className="btn btn--sm" disabled={busy} onClick={() => setRejecting(true)}>
              <X size={13} /> {t('cf.board.decisionRejectAction')}
            </button>
            {/* 带 replaces：三颗——驳回 / 仅采纳新的 / 确认取代。无 replaces 时保持原来的
                「驳回 / 确认入库」两颗（没有旧结论可顶掉，谈「取代」反而是假话）。 */}
            {block.replaces && (
              <button
                className="btn btn--sm btn--ghost"
                disabled={busy || !conclusion.trim()}
                onClick={() => void decide('accept', false)}
              >
                {t('cf.board.decisionConfirmKeepNew')}
              </button>
            )}
            <button
              className="btn btn--primary btn--sm"
              disabled={busy || !conclusion.trim()}
              onClick={() => void decide('accept', block.replaces ? true : undefined)}
            >
              <Check size={13} />{' '}
              {block.replaces ? t('cf.board.decisionConfirmReplace') : t('cf.board.decisionAccept')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

import { useState } from 'react'
import { ArrowRight, Check, MoveRight, X } from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { Select } from '../../components/Select'
import { type ChatBlock, useChatActions } from '../../store/chat'
import { BOARD_COLUMN_ORDER, type BoardColumn } from '../../../../shared/board-protocol'
import { PendingCardHead, fillTo, reqErrorKey, useDoubt, DoubtNote, DoubtFoot, DoubtButton } from './req-cards-shared'

/* ─────────────────────── F. 列推进确认卡（新增） ─────────────────────── */

/**
 * F. 列推进确认卡：AI 要把某张卡**推进过一道「关键质量门」**时，先要人确认。
 *
 * ## 门控（用户拍板）
 *
 * 看板列序 `clarify → clarified → planned → building`（+ 旁路 `cancel`）。**只有目标是质量门
 * `clarified` / `planned` / `building` 之一**才出这张卡；结项 / 取消等小步 AI 自己走，事后用 E 通知。
 * 「一次只推一格 / 不跳列」是**已废弃的旧约束**（用户 2026-12-18 明确）：AI 可以把卡推到它认为
 * 能推到的任意列（含跨格），这样做是为减少用户反复点确认。
 *
 * ## #51 证据门 + 目标列下拉
 *
 * 新种子带 `gates`（`to` 的逐门证据）与 `targets`（所有 `> from` 的合法目标及逐门结果），
 * 随提议一起下发（主进程 `fillAdvanceSeed`），**数据齐了卡才渲染**（不再有先文字后长控件的中间态）。
 * 下拉**默认选中 AI 提议的目标列** `block.to`；选项是**全部工作流列（去掉当前列）**——不只是往前，
 * 用户觉得还要聊就能改回更早的列（如「回到待澄清」），也可以改选其余列。往前各列带该列的
 * 「已满足 / 缺失」结论；更早的列没有推进门信息，不带副标题。
 * 确认时把 `target` 回传给主进程；`seed.gates` 只是快照，服务层会当场重评。
 * 选到比当前列更早的列（真正回退）时，多出一个**可选**的原因输入，确认时随 `payload.reason` 带上
 * （主进程落成卡上一条 `rollback` 留痕评论）；选往前列（哪怕比 AI 目标更保守）不出原因输入、也不传
 * `reason`。原因输入跟着下拉选择显示 / 收起。
 * 旧 F 卡没有 `targets` 时退回旧的静态「从 → 到」与无 payload 调用。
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

  const targets = block.targets ?? []
  const hasTargets = targets.length > 0
  const upTo = block.to as 'clarified' | 'planned' | 'building'
  /** 默认选中 **AI 提议的目标列**（`block.to`）；用户可改选任意其他工作流列（含回退）。 */
  const [selectedTarget, setSelectedTarget] = useState<BoardColumn>(upTo)
  /** 回退原因（可选，仅真正回退时显示与提交）。 */
  const [backReason, setBackReason] = useState('')
  /** 详情默认收起（#50 第二步）：默认只露「从 A → 到 B」一行 + 底栏按钮，依据与推进门收进展开态。 */
  const [detailOpen, setDetailOpen] = useState(false)
  /** 「有疑问」(#240)：点它不结案，露出可选输入 +「发给我」，把这张卡当上下文发回 AI 让它反问。 */
  const doubt = useDoubt(block.id)
  const fromIdx = BOARD_COLUMN_ORDER.indexOf(block.from as BoardColumn)
  /** 选中的目标列早于当前列 = 真正回退（只有这时才出原因输入、才传 `reason`）。 */
  const isBack = fromIdx >= 0 && BOARD_COLUMN_ORDER.indexOf(selectedTarget) < fromIdx
  /**
   * 下拉选项：**全部工作流列，去掉当前列**（不只往前）。往前各列用 `targets` 里那份逐门结果做副标题
   * （已满足 / 缺失）；比当前列更早的列是「回退」，`targets` 里没有它们，不带副标题。
   */
  const targetItems = BOARD_COLUMN_ORDER.filter((c) => c !== block.from).map((c) => {
    const tg = targets.find((x) => x.to === c)
    return {
      value: c,
      label: t(`cf.board.col_${c}`),
      ...(tg ? { sub: tg.ok ? t('cf.board.advanceGateMet') : t('cf.board.advanceGateMissing') } : {})
    }
  })
  /**
   * 选定目标列的逐门结果：往前取 `targets` 里那一项（旧卡只有 `block.to` 的 `gates` 时用它）；
   * 改选到更早的列（回退）没有推进门信息 → 空（不显示推进门区，也不残留原目标的结论）。
   */
  const selTarget = targets.find((x) => x.to === selectedTarget)
  const shownGates = selTarget?.gates ?? (selectedTarget === block.to ? (block.gates ?? []) : [])
  const showGates = shownGates.length > 0
  const doneTarget = hasTargets ? selectedTarget : block.to

  /** 处置：F 卡的后端取值是 `advance` / `hold`。 */
  const decide = async (decision: 'advance' | 'hold'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    /* 选中的目标列原样回传（含回退到更早的列；主进程按 `payload.target` 处理）。
       原因只随真正回退提交，往前推（哪怕比 AI 目标更保守）不带 `reason`。 */
    const back = backReason.trim()
    const payload =
      decision === 'advance' && hasTargets
        ? {
            target: selectedTarget as 'clarify' | 'clarified' | 'planned' | 'building',
            ...(isBack && back ? { reason: back } : {})
          }
        : undefined
    const res = await resolveReq(block.id, decision, payload)
    setBusy(false)
    if (res.ok) {
      /* 成功：store 按回执 `status`（done / held）把本块收成终态。 */
      if (decision === 'advance') {
        toast.show({
          variant: 'success',
          message: fillTo(
            t(isBack ? 'cf.board.advanceBackDone' : 'cf.board.advanceDoneTo'),
            t(`cf.board.col_${doneTarget}`)
          )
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
          <MoveRight size={16} />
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
          <MoveRight size={15} />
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
            {fillTo(
              t(isBack ? 'cf.board.advanceBackDone' : 'cf.board.advanceDoneTo'),
              t(`cf.board.col_${doneTarget}`)
            )}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <PendingCardHead
        icon={<MoveRight size={15} />}
        kindLabel={t('cf.board.advanceKind')}
        title={
          <>
            #{block.seq} {block.title}
          </>
        }
        detailOpen={detailOpen}
        onToggle={() => setDetailOpen((v) => !v)}
      />
      <div className="autotaskcard__rows reqcard__summary">
        <span className="autotaskcard__k">{t('cf.board.rowMove')}</span>
        <span className="autotaskcard__v reqcard__move">
          {t(`cf.board.col_${block.from}`)}
          <ArrowRight size={12} className="reqcard__movearrow" aria-hidden />
          {hasTargets ? (
            <Select
              inline
              aria-label={t('cf.board.advanceTargetLabel')}
              items={targetItems}
              value={selectedTarget}
              onChange={(to) => setSelectedTarget(to)}
            />
          ) : (
            t(`cf.board.col_${block.to}`)
          )}
        </span>
        {/* 真正回退（选到更早的列）才出原因输入：可选、不挡确认；换回往前列即收起。 */}
        {isBack && (
          <>
            <span className="autotaskcard__k">{t('cf.board.advanceBackReason')}</span>
            <span className="autotaskcard__v">
              <input
                type="text"
                className="cf-input reqcard__backreason"
                value={backReason}
                placeholder={t('cf.board.advanceBackReasonPh')}
                aria-label={t('cf.board.advanceBackReason')}
                disabled={busy}
                onChange={(e) => setBackReason(e.target.value)}
              />
            </span>
          </>
        )}
      </div>
      {/* 依据与推进门收进展开态（门数据仍在 DOM 里：`check-advance-first-render` 按首帧存在性验种子透传）。 */}
      <div className="reqcard__detail" hidden={!detailOpen}>
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.rowBasis')}</span>
          <span className="autotaskcard__v reqcard__note">{block.basis}</span>
        </div>
      {showGates && (
        <div className="reqcard__gates" aria-label={t('cf.board.advanceGatesTitle')}>
          <div className="reqcard__gateshd">{t('cf.board.advanceGatesTitle')}</div>
          {shownGates.map((g) => (
            <div key={g.column} className={`reqcard__gate${g.ok ? ' is-ok' : ' is-missing'}`}>
              <div className="reqcard__gatehd">
                <span className="reqcard__gatemark" aria-hidden="true">
                  {g.ok ? <Check size={13} /> : <X size={13} />}
                </span>
                <span className="reqcard__gatecol">{t(`cf.board.col_${g.column}`)}</span>
                <span className="reqcard__gatestatus">
                  {g.ok ? t('cf.board.advanceGateMet') : t('cf.board.advanceGateMissing')}
                </span>
              </div>
              {g.ok
                ? g.evidence.map((line, i) => (
                    <div key={`ev-${i}`} className="reqcard__gatefact">
                      {line}
                    </div>
                  ))
                : g.missing.map((line, i) => (
                    <div key={`mi-${i}`} className="reqcard__gatefact reqcard__gatefact--missing">
                      {line}
                    </div>
                  ))}
              {!g.ok && g.evidence.length > 0 && (
                <div className="reqcard__gatefact reqcard__gatefact--evidence">
                  {t('cf.board.advanceEvidence')}：{g.evidence.join('；')}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      {doubt.opening && <DoubtNote note={doubt.note} onChange={doubt.setNote} />}
      <div className="autotaskcard__cfoot">
        {doubt.opening ? (
          <DoubtFoot busy={doubt.busy} onCancel={doubt.cancel} onSend={doubt.send} />
        ) : (
          <>
            <button className="btn btn--sm" disabled={busy} onClick={() => void decide('hold')}>
              {t('cf.board.advanceHold')}
            </button>
            <DoubtButton busy={busy} onClick={doubt.open} />
            <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('advance')}>
              <Check size={13} /> {t(isBack ? 'cf.board.advanceBackAccept' : 'cf.board.advanceAccept')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

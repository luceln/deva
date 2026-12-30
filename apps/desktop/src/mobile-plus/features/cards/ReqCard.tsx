import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ClipboardCheck, ClipboardList, FolderInput, Gavel, Loader2, MoveRight, Plus, Replace, X } from 'lucide-react'
import type { ReqAdvanceBlock, ReqCloseoutBlock, ReqDecisionBlock } from '../../../shared/chat-protocol'
import { NativeDialog } from '../../../mobile/dialog'
import { t } from '../../strings'
import type { PlusReqAct, PlusReqChoice, PlusReqCorrectionBlock, PlusReqPayload, PlusRequest } from '../../plus-types'
import { colLabel, type MobileCol } from '../board/board-model'
import { KnowledgeCard, ResearchCard } from './ReqKnowledgeCard'
import { CardShell, DoubtButton, DoubtFoot, DoubtNote, Row, useDecide, useDoubt } from './ReqShell'

/**
 * 会话内的需求确认卡（停靠区里那一批）：
 * - B 建卡（在消息流里，不进停靠区）
 * - C 草稿转正
 * - D 决策候选：单条带取代三选一、驳回可填理由；两条以上合成一张批量卡（默认全选 / 全选 / 全部否决带二次确认）
 * - F 列推进：逐门 ✓/✗ 与证据 / 缺口，「先不动 / 确认推进」
 * - G 结项提议：分析中三步 → 候选表单（可改 / 可删 / 可加）→ 取消 / 确认入库
 * - H 知识入库 / I 联网调研：见 `ReqKnowledgeCard.tsx`
 * - X 误挂纠正：来源 / 目标 / 迁移记录 / 记录明细 / 原因，「驳回 / 确认迁移」
 *
 * 结构对齐电脑端 `features/chat/Req*.tsx` 与 `redesign/BoardCorrectionCard.tsx`：卡头一行（图标 + 卡号 +
 * 完整标题 + 折叠按钮）+ 类型行 + 可折叠详情 + 按钮区；详情只隐藏不卸载，输入状态收起再展开保留。
 */
export function RequestCard({
  item,
  act,
  onOpenCard
}: {
  item: PlusRequest
  act: PlusReqAct
  onOpenCard?(id: string): void
}): React.JSX.Element {
  const b = item.block
  if (b.kind === 'reqcloseout') return <CloseoutCard item={item} block={b} act={act} />
  if (b.kind === 'reqknowledge') return <KnowledgeCard item={item} block={b} act={act} />
  if (b.kind === 'reqresearch') return <ResearchCard item={item} block={b} act={act} />
  if (b.kind === 'reqcorrection') return <CorrectionCard item={item} block={b} act={act} />
  if (b.kind === 'reqdecision') return <DecisionCard item={item} block={b} act={act} onOpenCard={onOpenCard} />
  return <PlainCard item={item} act={act} onOpenCard={onOpenCard} />
}

/** B / C / F：建卡、草稿转正、列推进（F 带逐门结果）。 */
function PlainCard({
  item,
  act,
  onOpenCard
}: {
  item: PlusRequest
  act: PlusReqAct
  onOpenCard?(id: string): void
}): React.JSX.Element {
  const b = item.block
  const [open, setOpen] = useState(true)
  const { busy, err, run } = useDecide(act, item)
  const doubt = useDoubt(act, item)
  if (b.kind !== 'reqcard' && b.kind !== 'reqdraft' && b.kind !== 'reqadvance') return <></>
  const isAdvance = b.kind === 'reqadvance'
  const seq = 'seq' in b ? b.seq : undefined
  const cardId = 'cardId' in b ? b.cardId : undefined
  return (
    <CardShell
      icon={iconOf(b)}
      seq={seq}
      title={b.title}
      kindLine={kindLineOf(b)}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      acts={
        doubt.opening ? (
          <DoubtFoot d={doubt} />
        ) : (
          <>
            {cardId && onOpenCard && (
              <button type="button" className="btn btn--ghost mx-btn" onClick={() => onOpenCard(cardId)}>
                {t('reqViewCard')}
              </button>
            )}
            <DoubtButton d={doubt} />
            {isAdvance ? (
              <button type="button" className="btn btn--line mx-btn" disabled={busy} onClick={() => run('hold')}>
                {t('boardAdvanceHold')}
              </button>
            ) : (
              <button type="button" className="btn btn--line mx-btn" disabled={busy} onClick={() => run('reject')}>
                {t('reqReject')}
              </button>
            )}
            <button type="button" className="btn btn--primary mx-btn" disabled={busy} onClick={() => run('accept')}>
              {acceptLabel(b)}
            </button>
          </>
        )
      }
    >
      {b.kind === 'reqcard' && (
        <>
          <Row k={t('reqKind')} v={b.cardKind === 'bug' ? t('boardKindBug') : t('boardKindReq')} />
          <Row k={t('reqSession')} v={b.sessionTitle} />
          <Row k={t('boardDescription')} v={b.desc} />
          {b.dup && <Row k={t('reqDup')} v={`#${b.dup.seq} ${b.dup.title}`} />}
        </>
      )}
      {b.kind === 'reqdraft' && (
        <>
          <Row k={t('boardStage')} v={b.columnLabel} />
          {b.claim === false ? (
            <Row k={t('reqKind')} v={t('reqDraftNoClaim')} />
          ) : (
            <Row k={t('reqSession')} v={b.sessionTitle} />
          )}
          {b.error && <Row k={t('reqErr')} v={b.error} />}
        </>
      )}
      {b.kind === 'reqadvance' && <AdvanceDetail b={b} />}
      {doubt.opening && <DoubtNote d={doubt} />}
      {doubt.err && <Row k={t('reqErr')} v={doubt.err} />}
      {doubt.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
      {err && <Row k={t('reqErr')} v={err} />}
    </CardShell>
  )
}

/** F 的详情：依据 + 逐门 ✓/✗（通过列证据，未通过列缺口，必要时附现状）。 */
function AdvanceDetail({ b }: { b: ReqAdvanceBlock }): React.JSX.Element {
  const gates = b.gates ?? []
  return (
    <>
      <Row k={t('reqBasis')} v={b.basis} />
      {gates.length > 0 && (
        <div className="mx-gates" aria-label={t('boardAdvanceGatesTitle')}>
          <span className="mx-req__k">{t('boardAdvanceGatesTitle')}</span>
          {gates.map((g) => (
            <div key={g.column} className={`mx-gate${g.ok ? ' is-ok' : ' is-missing'}`}>
              <div className="mx-gate__hd">
                <span aria-hidden>{g.ok ? <Check size={13} /> : <X size={13} />}</span>
                <span>{colLabel(g.column as MobileCol)}</span>
                <span>{g.ok ? t('boardAdvanceGateMet') : t('boardAdvanceGateMissing')}</span>
              </div>
              {g.ok
                ? g.evidence.map((line, i) => (
                    <div key={`ev-${i}`} className="mx-gate__fact">
                      {line}
                    </div>
                  ))
                : g.missing.map((line, i) => (
                    <div key={`mi-${i}`} className="mx-gate__fact is-missing">
                      {line}
                    </div>
                  ))}
              {!g.ok && g.evidence.length > 0 && (
                <div className="mx-gate__fact">
                  {t('boardAdvanceEvidence')}：{g.evidence.join('；')}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  )
}

/** D 单条决策卡：驳回可填理由；带 `replaces` 时三选一（驳回 / 仅采纳新的 / 确认取代）。 */
function DecisionCard({
  item,
  block: b,
  act,
  onOpenCard
}: {
  item: PlusRequest
  block: ReqDecisionBlock
  act: PlusReqAct
  onOpenCard?(id: string): void
}): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const { busy, err, run } = useDecide(act, item)
  const doubt = useDoubt(act, item)
  const decide = (choice: PlusReqChoice, payload?: PlusReqPayload): void => run(choice, payload)
  return (
    <CardShell
      icon={<Gavel size={18} />}
      seq={b.seq}
      title={b.cardTitle}
      kindLine={kindLineOf(b)}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      acts={
        doubt.opening ? (
          <DoubtFoot d={doubt} />
        ) : rejecting ? (
          <>
            <button type="button" className="btn btn--ghost mx-btn" disabled={busy} onClick={() => setRejecting(false)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger mx-btn"
              disabled={busy}
              onClick={() => decide('reject', reason.trim() ? { rejectReason: reason.trim() } : undefined)}
            >
              <X size={14} aria-hidden /> {t('decisionRejectConfirm')}
            </button>
          </>
        ) : (
          <>
            <DoubtButton d={doubt} />
            <button
              type="button"
              className="btn btn--line mx-btn"
              disabled={busy}
              onClick={() => setRejecting(true)}
            >
              {t('decisionReject')}
            </button>
            {b.replaces && (
              <button type="button" className="btn btn--line mx-btn" disabled={busy} onClick={() => decide('accept', { replace: false })}>
                {t('decisionConfirmKeepNew')}
              </button>
            )}
            <button
              type="button"
              className="btn btn--primary mx-btn"
              disabled={busy}
              onClick={() => decide('accept', b.replaces ? { replace: true } : undefined)}
            >
              <Check size={14} aria-hidden /> {b.replaces ? t('decisionConfirmReplace') : t('decisionAccept')}
            </button>
            {b.cardId && onOpenCard && (
              <button type="button" className="btn btn--ghost mx-btn" onClick={() => onOpenCard(b.cardId!)}>
                {t('reqViewCard')}
              </button>
            )}
          </>
        )
      }
    >
      <Row k={t('reqConclusion')} v={b.conclusion} />
      {b.reason && <Row k={t('decisionReasonLabel')} v={b.reason} />}
      <Row k={t('reqStage')} v={stageLabel(b.stage)} />
      {b.replaces && (
        <div className="mx-batch__rep">
          <span className="mx-req__k">
            {b.replaces.status === 'confirmed' ? t('decisionReplacesHead') : t('decisionReplacesHeadProposed')}
          </span>
          <span className="mx-batch__old">{b.replaces.conclusion}</span>
          {b.replaces.reason && (
            <span>
              {t('decisionReplacesOldReason')}：{b.replaces.reason}
            </span>
          )}
        </div>
      )}
      {rejecting && (
        <label className="mx-req__row">
          <span className="mx-req__k">{t('reqReason')}</span>
          <input
            className="mx-input"
            value={reason}
            placeholder={t('decisionRejectReasonHint')}
            aria-label={t('decisionRejectReasonHint')}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
      )}
      {doubt.opening && <DoubtNote d={doubt} />}
      {doubt.err && <Row k={t('reqErr')} v={doubt.err} />}
      {doubt.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
      {err && <Row k={t('reqErr')} v={err} />}
    </CardShell>
  )
}

/**
 * D 批量决策卡：两条以上决策候选合成一张，按电脑端 `DecisionBatchCard.tsx` 的口径：
 * - 勾选缺省全选（取消过的才记 false），全选 / 取消全选在底栏最左；
 * - 带 `replaces` 的行展开成一块：头行按旧状态说话、旧结论加删除线、两选 radio 逐条决定是否取代；
 * - 确认只作用于已勾选项，未选时禁用；
 * - 全部否决作用于所有条目（不看勾选），先弹确认框，不带理由（理由去卡详情页补）。
 */
export function BatchDecisionCard({
  items,
  act,
  onNotice
}: {
  items: PlusRequest[]
  act: PlusReqAct
  onNotice?: (msg: string, ok?: boolean) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [keepNew, setKeepNew] = useState<Record<string, boolean>>({})
  const [succeeded, setSucceeded] = useState<ReadonlySet<string>>(new Set())
  const [failed, setFailed] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [confirmReject, setConfirmReject] = useState(false)
  const rows = items.filter((x) => !succeeded.has(x.block.id))
  const blocks = rows.map((x) => x.block).filter((b): b is ReqDecisionBlock => b.kind === 'reqdecision')
  const seqs = [...new Set(blocks.map((b) => `#${b.seq}`))].join(' ')
  const checked = (id: string): boolean => picked[id] ?? true
  const targets = rows.filter((x) => checked(x.block.id))
  const allChecked = rows.length > 0 && targets.length === rows.length
  const toggle = (id: string): void => setPicked((cur) => ({ ...cur, [id]: !checked(id) }))
  // 「有疑问」对勾选项生效（与「确认」同一批）：把勾选的候选一起发回 AI，卡不动。
  const doubt = useDoubt(act, targets)

  const run = async (choice: 'accept' | 'reject', list: PlusRequest[]): Promise<void> => {
    if (busy || list.length === 0) return
    setBusy(true)
    const ok: string[] = []
    const errs: Record<string, string> = {}
    for (const it of list) {
      const payload = choice === 'accept' && keepNew[it.block.id] ? { replace: false } : undefined
      const r = await act(it, choice, payload)
      if (r.ok) ok.push(it.block.id)
      else errs[it.block.id] = r.message ?? t('reqErrUnknown')
    }
    if (ok.length) setSucceeded((prev) => new Set([...prev, ...ok]))
    setFailed((prev) => ({ ...prev, ...errs }))
    if (ok.length) {
      onNotice?.(
        choice === 'accept'
          ? t('decisionBatchConfirmed', { n: ok.length })
          : t('decisionBatchRejected', { n: ok.length })
      )
    }
    if (Object.keys(errs).length > 0) {
      onNotice?.(
        choice === 'accept'
          ? t('decisionBatchFailed', { n: Object.keys(errs).length })
          : t('decisionBatchRejectFailed', { n: Object.keys(errs).length }),
        false
      )
    }
    setBusy(false)
  }

  if (rows.length === 0) return <></>
  return (
    <article className="mx-req mx-batch" aria-label={t('reqBatchTitle')}>
      <div className="mx-req__head">
        <span className="mx-req__ico" aria-hidden>
          <Gavel size={18} />
        </span>
        <span className="mx-req__id">{seqs}</span>
        <span className="mx-req__title">{t('decisionBatchTitle', { n: rows.length })}</span>
        <button
          type="button"
          className="mx-req__fold"
          aria-expanded={open}
          aria-label={open ? t('decisionBatchCollapse') : t('decisionBatchExpand', { n: rows.length })}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown size={18} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
        </button>
      </div>
      {open && (
        <>
          <div className="mx-batch__list">
            {rows.map((x) => {
              const b = x.block
              if (b.kind !== 'reqdecision') return null
              const id = b.id
              return (
                <div className={`mx-batch__row${failed[id] ? ' is-failed' : ''}`} key={id}>
                  <div className="mx-batch__head">
                    <label className="mx-batch__pick">
                      <input
                        type="checkbox"
                        className="mx-batch__box"
                        checked={checked(id)}
                        disabled={busy}
                        onChange={() => toggle(id)}
                      />
                      <span className="mx-batch__concl">{b.conclusion}</span>
                    </label>
                    <span className="mx-batch__stage">{stageLabel(b.stage)}</span>
                  </div>
                  {b.replaces && (
                    <div className="mx-batch__rep">
                      <p className="mx-batch__rephd">
                        <Replace size={13} aria-hidden />
                        {b.replaces.status === 'confirmed' ? t('decisionReplacesHead') : t('decisionReplacesHeadProposed')}
                      </p>
                      <p className="mx-batch__old">{b.replaces.conclusion}</p>
                      {b.replaces.reason && (
                        <p className="mx-batch__why">
                          <span className="mx-batch__why-k">{t('decisionReplacesOldReason')}：</span>
                          {b.replaces.reason}
                        </p>
                      )}
                      <div className="mx-batch__choices">
                        <label>
                          <input
                            type="radio"
                            name={`mx_keep_${id}`}
                            checked={!keepNew[id]}
                            disabled={busy}
                            onChange={() => setKeepNew((cur) => ({ ...cur, [id]: false }))}
                          />
                          {t('decisionReplacesTakeOver')}
                        </label>
                        <label>
                          <input
                            type="radio"
                            name={`mx_keep_${id}`}
                            checked={!!keepNew[id]}
                            disabled={busy}
                            onChange={() => setKeepNew((cur) => ({ ...cur, [id]: true }))}
                          />
                          {t('decisionReplacesKeepNew')}
                        </label>
                      </div>
                    </div>
                  )}
                  {b.reason && (
                    <p className="mx-batch__reason">
                      <span className="mx-batch__reasonk">{t('decisionReasonLabel')}：</span>
                      {b.reason}
                    </p>
                  )}
                  {failed[id] && <p className="mx-batch__err">{failed[id]}</p>}
                </div>
              )
            })}
          </div>
          {doubt.opening && <DoubtNote d={doubt} />}
          {doubt.err && <Row k={t('reqErr')} v={doubt.err} />}
          {doubt.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
          <div className="mx-batch__foot">
            {doubt.opening ? (
              <DoubtFoot d={doubt} />
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn--ghost mx-btn mx-batch__all"
                  disabled={busy}
                  onClick={() => {
                    const next = { ...picked }
                    for (const x of rows) next[x.block.id] = !allChecked
                    setPicked(next)
                  }}
                >
                  {allChecked ? t('decisionBatchUnselectAll') : t('decisionBatchSelectAll')}
                </button>
                {Object.keys(failed).length > 0 && (
                  <span className="mx-row__meta">
                    <X size={12} aria-hidden /> {t('decisionBatchKeepTip')}
                  </span>
                )}
                <button type="button" className="btn btn--danger mx-btn" disabled={busy} onClick={() => setConfirmReject(true)}>
                  <X size={13} aria-hidden /> {t('decisionBatchReject', { n: rows.length })}
                </button>
                <button
                  type="button"
                  className="btn btn--line mx-btn"
                  disabled={busy || targets.length === 0}
                  onClick={doubt.open}
                >
                  {t('reqDoubt')}
                </button>
                <button
                  type="button"
                  className="btn btn--primary mx-btn"
                  disabled={busy || targets.length === 0}
                  onClick={() => void run('accept', targets)}
                >
                  <Check size={13} aria-hidden /> {t('decisionBatchConfirm', { n: targets.length })}
                </button>
              </>
            )}
          </div>
        </>
      )}
      {confirmReject && (
        <NativeDialog
          title={t('decisionBatchRejectTitle', { n: rows.length })}
          message={t('decisionBatchRejectBody')}
          confirmLabel={t('decisionBatchReject', { n: rows.length })}
          danger
          onCancel={() => setConfirmReject(false)}
          onConfirm={() => {
            setConfirmReject(false)
            void run('reject', rows)
          }}
        />
      )}
    </article>
  )
}

const CLOSEOUT_GROUPS: {
  key: 'stable1' | 'stable2' | 'improve1' | 'improve2'
  title: 'boardCloseoutStable1' | 'boardCloseoutStable2' | 'boardCloseoutImprove1' | 'boardCloseoutImprove2'
  guide:
    | 'boardCloseoutStable1Guide'
    | 'boardCloseoutStable2Guide'
    | 'boardCloseoutImprove1Guide'
    | 'boardCloseoutImprove2Guide'
}[] = [
  { key: 'stable1', title: 'boardCloseoutStable1', guide: 'boardCloseoutStable1Guide' },
  { key: 'stable2', title: 'boardCloseoutStable2', guide: 'boardCloseoutStable2Guide' },
  { key: 'improve1', title: 'boardCloseoutImprove1', guide: 'boardCloseoutImprove1Guide' },
  { key: 'improve2', title: 'boardCloseoutImprove2', guide: 'boardCloseoutImprove2Guide' }
]

type CloseoutGroups = ReqCloseoutBlock['groups']

/**
 * G 结项提议卡（电脑端 `ReqCloseoutCard.tsx`）：
 * - 「分析中」= `pending` + 四组全空：转圈 + 三步文案；
 * - 候选态：摘要 + 四组可改 / 可删 / 可加，底栏取消 / 确认入库；
 * - 降级态（`error` 有值）：顶部橙字提示，四组每组预置一条空行供手填。
 */
function CloseoutCard({
  item,
  block: b,
  act
}: {
  item: PlusRequest
  block: ReqCloseoutBlock
  act: PlusReqAct
}): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const { busy, err, run } = useDecide(act, item)
  const doubt = useDoubt(act, item)
  const initial = (): CloseoutGroups => {
    const g: CloseoutGroups = {
      stable1: [...b.groups.stable1],
      stable2: [...b.groups.stable2],
      improve1: [...b.groups.improve1],
      improve2: [...b.groups.improve2]
    }
    if (b.error) for (const k of Object.keys(g) as (keyof CloseoutGroups)[]) if (g[k].length === 0) g[k] = ['']
    return g
  }
  const [rows, setRows] = useState<CloseoutGroups>(initial)
  /** 用户动过任意一组之后就不再被自动同步覆盖（同电脑端「保留用户编辑」口径）。 */
  const dirty = useRef(false)
  // D2：结项卡挂着不动时，`block.groups` 会从全空（分析中）变成四组候选，或候选换了一批。
  // key 里带候选内容摘要（条数相同但内容变了也能察觉）；用户没编辑过才自动重新同步。
  const groupsSig = [b.groups.stable1, b.groups.stable2, b.groups.improve1, b.groups.improve2]
    .map((list) => list.join('\u0001'))
    .join('\u0002')
  const groupsKey = `${b.id}:${b.error ? 1 : 0}:${groupsSig}`
  const lastGroupsKey = useRef(groupsKey)
  useEffect(() => {
    if (lastGroupsKey.current === groupsKey) return
    lastGroupsKey.current = groupsKey
    if (dirty.current) return
    setRows(initial())
    // initial 依赖最新的 b.groups / b.error；groupsKey 未变时不需要重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupsKey])
  const totalItems = (Object.keys(rows) as (keyof CloseoutGroups)[]).reduce(
    (n, k) => n + rows[k].filter((s) => s.trim()).length,
    0
  )
  const analyzing = !b.error && (b.status ?? 'pending') === 'pending' && totalItems === 0

  if (analyzing) {
    return (
      <article className="mx-req" aria-label={`#${b.seq} ${b.title}`}>
        <div className="mx-req__head">
          <span className="mx-req__ico" aria-hidden>
            <ClipboardCheck size={18} />
          </span>
          <span className="mx-req__id">#{b.seq}</span>
          <span className="mx-req__title">{b.title}</span>
        </div>
        <div className="mx-req__kind">{t('boardCloseoutCardKind')}</div>
        <div className="mx-req__body">
          <div className="mx-row__meta">
            <Loader2 size={16} aria-hidden /> {t('boardCloseoutAnalyzing')}
          </div>
          <ol className="mx-co__steps">
            <li>{t('boardCloseoutStep1')}</li>
            <li>{t('boardCloseoutStep2')}</li>
            <li>{t('boardCloseoutStep3')}</li>
          </ol>
        </div>
      </article>
    )
  }

  const editRow = (key: keyof CloseoutGroups, idx: number, text: string): void => {
    dirty.current = true
    setRows((cur) => ({ ...cur, [key]: cur[key].map((v, i) => (i === idx ? text : v)) }))
  }
  const removeRow = (key: keyof CloseoutGroups, idx: number): void => {
    dirty.current = true
    setRows((cur) => ({ ...cur, [key]: cur[key].filter((_, i) => i !== idx) }))
  }
  const addRow = (key: keyof CloseoutGroups): void => {
    dirty.current = true
    setRows((cur) => ({ ...cur, [key]: [...cur[key], ''] }))
  }
  const cleaned = (): CloseoutGroups => ({
    stable1: rows.stable1.map((s) => s.trim()).filter(Boolean),
    stable2: rows.stable2.map((s) => s.trim()).filter(Boolean),
    improve1: rows.improve1.map((s) => s.trim()).filter(Boolean),
    improve2: rows.improve2.map((s) => s.trim()).filter(Boolean)
  })

  return (
    <CardShell
      icon={<ClipboardCheck size={18} />}
      seq={b.seq}
      title={b.title}
      kindLine={t('boardCloseoutCardKind')}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      acts={
        doubt.opening ? (
          <DoubtFoot d={doubt} />
        ) : (
          <>
            <DoubtButton d={doubt} />
            <button type="button" className="btn btn--line mx-btn" disabled={busy} onClick={() => run('reject')}>
              {t('cancel')}
            </button>
            <button type="button" className="btn btn--primary mx-btn" disabled={busy} onClick={() => run('accept', { groups: cleaned() })}>
              <Check size={14} aria-hidden /> {t('boardCloseoutConfirm')}
            </button>
          </>
        )
      }
    >
      {b.error ? (
        <div className="mx-warn">{t('boardCloseoutDegradedHint')}</div>
      ) : (
        <div className="mx-row__meta">{t('boardCloseoutSummary', { n: totalItems })}</div>
      )}
      <div className="mx-co">
        {CLOSEOUT_GROUPS.map((g) => {
          const list = rows[g.key]
          const showEmptyNote = !b.error && list.every((s) => !s.trim())
          return (
            <section key={g.key} className="mx-co__group">
              <h3 className="mx-co__legend">{t(g.title)}</h3>
              <p className="mx-co__guide">{t(g.guide)}</p>
              {list.map((text, idx) => (
                <div key={idx} className="mx-co__cand">
                  <textarea
                    className="mx-textarea"
                    value={text}
                    rows={2}
                    placeholder={t('boardCloseoutManualPh')}
                    aria-label={t(g.title)}
                    onChange={(e) => editRow(g.key, idx, e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn mx-btn mx-co__del"
                    aria-label={t('boardCloseoutDelete')}
                    title={t('boardCloseoutDelete')}
                    onClick={() => removeRow(g.key, idx)}
                  >
                    <X size={14} aria-hidden />
                  </button>
                </div>
              ))}
              {showEmptyNote && <p className="mx-row__meta">{t('boardCloseoutEmptyGroup')}</p>}
              <button type="button" className="btn mx-btn mx-btn--sm mx-co__add" onClick={() => addRow(g.key)}>
                <Plus size={14} aria-hidden /> {t('boardCloseoutAdd')}
              </button>
            </section>
          )
        })}
      </div>
      {doubt.opening && <DoubtNote d={doubt} />}
      {doubt.err && <Row k={t('reqErr')} v={doubt.err} />}
      {doubt.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
      {err && <Row k={t('reqErr')} v={err} />}
    </CardShell>
  )
}

/** X 误挂纠正卡（电脑端 `BoardCorrectionCard.tsx`）：确认走「确认迁移」，驳回走「驳回」。 */
function CorrectionCard({
  item,
  block: b,
  act
}: {
  item: PlusRequest
  block: PlusReqCorrectionBlock
  act: PlusReqAct
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { busy, err, run } = useDecide(act, item)
  const kindLabel = (kind: PlusReqCorrectionBlock['records'][number]['kind']): string =>
    t(
      kind === 'comment'
        ? 'boardCorrectionTypeComment'
        : kind === 'decision'
          ? 'boardCorrectionTypeDecision'
          : kind === 'verification'
            ? 'boardCorrectionTypeVerification'
            : kind === 'milestone'
              ? 'boardCorrectionTypeMilestone'
              : 'boardCorrectionTypeCommit'
    )
  const name = (c: { seq: number; title: string } | null): string =>
    c ? `#${c.seq} ${c.title}` : t('boardCorrectionUnknownCard')
  const recordLine = b.records.map((r) => (r.text ? `${kindLabel(r.kind)}「${r.text}」` : kindLabel(r.kind))).join('；')
  const countsLine = b.counts.map((c) => `${kindLabel(c.kind)} ×${c.count}`).join(' · ')
  return (
    <CardShell
      icon={<FolderInput size={18} />}
      seq={undefined}
      title={`#${b.source?.seq ?? '?'} → #${b.target?.seq ?? '?'}`}
      kindLine={t('boardCorrectionKind')}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      acts={
        <>
          <button type="button" className="btn btn--line mx-btn" disabled={busy} onClick={() => run('reject')}>
            {t('boardCorrectionDismiss')}
          </button>
          <button type="button" className="btn btn--primary mx-btn" disabled={busy} onClick={() => run('accept')}>
            <Check size={14} aria-hidden /> {t('boardCorrectionConfirm')}
          </button>
        </>
      }
    >
      <Row
        k={t('boardCorrectionRecords')}
        v={`${countsLine}（${t('boardCorrectionCount', { n: b.total })}）`}
      />
      {open && (
        <>
          <Row k={t('boardCorrectionFrom')} v={name(b.source)} />
          <Row k={t('boardCorrectionTo')} v={name(b.target)} />
          {recordLine && <Row k={t('boardCorrectionDetail')} v={recordLine} />}
          {b.reason && <Row k={t('boardCorrectionReason')} v={b.reason} />}
        </>
      )}
      <p className="mx-row__meta">{t('boardCorrectionRisk')}</p>
      {err && <Row k={t('reqErr')} v={err} />}
    </CardShell>
  )
}

function iconOf(b: PlusRequest['block']): React.JSX.Element {
  switch (b.kind) {
    case 'reqcard':
    case 'reqdraft':
      return <ClipboardList size={18} />
    case 'reqdecision':
      return <Gavel size={18} />
    case 'reqadvance':
      return <MoveRight size={18} />
    case 'reqcloseout':
      return <ClipboardCheck size={18} />
    default:
      return <Plus size={18} />
  }
}

function kindLineOf(b: PlusRequest['block']): string {
  switch (b.kind) {
    case 'reqcard':
      return t('reqKindCard')
    case 'reqdraft':
      return t('reqKindDraft', { column: b.columnLabel })
    case 'reqdecision':
      return t('reqKindDecision', { stage: stageLabel(b.stage) })
    case 'reqadvance':
      return t('reqKindAdvance', { from: colLabel(b.from as MobileCol), to: colLabel(b.to as MobileCol) })
    case 'reqcloseout':
      return t('reqKindCloseout')
    case 'reqcorrection':
      return t('boardCorrectionKind')
    default:
      return ''
  }
}

function stageLabel(stage: ReqDecisionBlock['stage']): string {
  return t(stage === 'semantic' ? 'reqStageSemantic' : stage === 'scope' ? 'reqStageScope' : 'reqStageDetail')
}

function acceptLabel(b: PlusRequest['block']): string {
  switch (b.kind) {
    case 'reqcard':
      return t('reqCreateAndClaim')
    case 'reqdraft':
      return t('reqConfirmDraft')
    case 'reqadvance':
      return t('boardAdvanceAccept')
    default:
      return t('reqAccept')
  }
}

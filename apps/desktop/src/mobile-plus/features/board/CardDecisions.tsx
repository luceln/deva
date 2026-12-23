import { useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { BoardCard, BoardDecision } from '../../../shared/board-protocol'
import { rollbackSuggestionFor } from '../../../shared/board-shared-logic'
import { t } from '../../strings'
import type { PlusBoardAct } from '../../plus-types'
import { Seg } from '../../primitives/Seg'
import { colLabel, formatDate, STAGES, type MobileColumn } from './board-model'

const STATUS_KEY = {
  proposed: 'decisionProposed',
  confirmed: 'decisionConfirmed',
  rejected: 'decisionRejected',
  superseded: 'decisionSuperseded'
} as const

const FILTERS: ('all' | BoardDecision['status'])[] = ['all', 'proposed', 'confirmed', 'rejected', 'superseded']

const STAGE_LABEL = {
  semantic: 'boardDecisionStageSemantic',
  scope: 'boardDecisionStageScope',
  detail: 'boardDecisionStageDetail'
} as const

const STAGE_HINT = {
  semantic: 'boardDecisionStageHintSemantic',
  scope: 'boardDecisionStageHintScope',
  detail: 'boardDecisionStageHintDetail'
} as const

/**
 * 决策页签（对齐电脑端 `BoardDecisionBlock.tsx`）：
 * 标题行「决策 N + 最早/最新」、状态筛选 chips（≥3 条才出、0 条档不出）、退回建议条、
 * 每条：结论 + 状态徽标、将取代 / 被取代、正文（已驳回显示驳回理由）、折叠区（未采用的替代方案、
 * 提议理由、涉及范围、层级切换）、裁决时刻、操作行（确认 / 确认取代 / 仅采纳新的 / 驳回 /
 * 重新考虑 / 补充理由 / 标记为已失效 / 恢复）。
 *
 * 退回建议只在目标列是手机端存在的列（`STAGES` 四列）时显示；其余（目标落 `cancel` 等）不显示。
 */
export function CardDecisions({
  card,
  act,
  readOnly
}: {
  card: BoardCard
  act: PlusBoardAct
  readOnly: boolean
}): React.JSX.Element {
  const decisions = card.decisions ?? []
  const [newestFirst, setNewestFirst] = useState(true)
  const [filter, setFilter] = useState<'all' | BoardDecision['status']>('all')
  // 筛选项派生：当前档归零就退回「全部」，避免停在空列表上
  const effective = filter !== 'all' && !decisions.some((d) => d.status === filter) ? 'all' : filter
  const sortKey = (d: BoardDecision): number =>
    typeof d.decidedAt === 'number' && Number.isFinite(d.decidedAt) ? d.decidedAt : d.createdAt
  const filtered = effective === 'all' ? decisions : decisions.filter((d) => d.status === effective)
  const shown = [...filtered].sort((a, b) => (newestFirst ? sortKey(b) - sortKey(a) : sortKey(a) - sortKey(b)))
  const raw = rollbackSuggestionFor(decisions, card.column)
  const rollback = raw && STAGES.includes(raw.target as MobileColumn) ? { ...raw, target: raw.target as MobileColumn } : null

  if (decisions.length === 0) return <div className="mx-empty">{t('boardNoDecisions')}</div>

  return (
    <section className="mx-sec">
      {rollback && !readOnly && (
        <div className="mx-warn mx-rollback" role="status">
          <TriangleAlert size={14} aria-hidden />
          <span>{t('boardRollbackSuggestion', { target: colLabel(rollback.target) })}</span>
          <button
            type="button"
            className="btn mx-btn mx-btn--sm"
            onClick={() => act.setColumn(card.id, rollback.target)}
          >
            {t('boardRollbackAccept')}
          </button>
        </div>
      )}
      <div className="mx-row__head">
        <h3 className="mx-sec__title">
          {t('boardDecisionSection')} <span className="mx-row__meta">{decisions.length}</span>
        </h3>
        <Seg<string>
          label={t('boardDecisionSection')}
          value={newestFirst ? 'newest' : 'oldest'}
          onChange={(v) => setNewestFirst(v === 'newest')}
          items={[
            { key: 'oldest', label: t('boardSegOldest') },
            { key: 'newest', label: t('boardSegNewest') }
          ]}
        />
      </div>
      {decisions.length >= 3 && (
        <div className="mx-chips" role="group" aria-label={t('boardDecisionFilterLabel')}>
          {FILTERS.map((f) => {
            const n = f === 'all' ? decisions.length : decisions.filter((d) => d.status === f).length
            if (f !== 'all' && n === 0) return null
            return (
              <button
                key={f}
                type="button"
                className={`mx-chip mx-chip--btn${effective === f ? ' is-on' : ''}`}
                aria-pressed={effective === f}
                onClick={() => setFilter(f)}
              >
                {f === 'all' ? t('boardDecisionFilterAll') : t(STATUS_KEY[f])} {n}
              </button>
            )
          })}
        </div>
      )}
      <ul className="mx-decs">
        {shown.map((d) => (
          <DecisionItem key={d.id} d={d} all={decisions} readOnly={readOnly} act={act} cardId={card.id} />
        ))}
      </ul>
    </section>
  )
}

function DecisionItem({
  d,
  all,
  readOnly,
  act,
  cardId
}: {
  d: BoardDecision
  all: BoardDecision[]
  readOnly: boolean
  act: PlusBoardAct
  cardId: string
}): React.JSX.Element {
  const status = d.status
  const [mode, setMode] = useState<'reject' | 'reason' | 'supersede' | null>(null)
  const [draft, setDraft] = useState('')
  // 不预选取代者：预选错一条再点确认是静默改错数据
  const [superseder, setSuperseder] = useState('')
  const altText = status === 'rejected' ? '' : (d.rejected?.trim() ?? '')
  const bodyText = status === 'rejected' ? (d.rejectReason?.trim() ?? '') : d.reason
  const bodyMissing = status === 'rejected' && bodyText === ''
  const candidates = all
    .filter((x) => x.id !== d.id && (x.status === 'proposed' || x.status === 'confirmed'))
    .sort((a, b) => Number(a.status !== 'confirmed') - Number(b.status !== 'confirmed'))
  const replacesTarget = d.replaces ? all.find((x) => x.id === d.replaces) : undefined
  const replacesApplicable = !!replacesTarget && replacesTarget.status !== 'rejected' && replacesTarget.status !== 'superseded'
  const replacesLine =
    status === 'proposed' && d.replaces
      ? replacesTarget
        ? t(replacesApplicable ? 'boardDecisionReplacesLine' : 'boardDecisionReplacesStale', {
            conclusion: replacesTarget.conclusion
          })
        : t('boardDecisionReplacesUnknown')
      : ''
  const supersededBy = status === 'superseded' ? all.find((x) => x.id === d.supersedes) : undefined
  const decidedTs = status === 'proposed' ? null : typeof d.decidedAt === 'number' && Number.isFinite(d.decidedAt) ? d.decidedAt : null
  const decidedText =
    decidedTs === null
      ? ''
      : status === 'confirmed'
        ? t('boardDecisionDecidedConfirmed', { date: formatDate(decidedTs) })
        : status === 'rejected'
          ? t('boardDecisionDecidedRejected', { date: formatDate(decidedTs) })
          : t('boardDecisionDecidedSuperseded', { date: formatDate(decidedTs) })

  const submitReject = (): void => {
    act.decisionReject(cardId, d.id, draft.trim() || undefined)
    setMode(null)
    setDraft('')
  }
  const submitReason = (): void => {
    act.decisionSetRejectReason(cardId, d.id, draft.trim() || undefined)
    setMode(null)
    setDraft('')
  }
  const submitSupersede = (): void => {
    if (superseder === '') return
    act.decisionSetStatus(cardId, d.id, 'superseded', superseder)
    setMode(null)
    setSuperseder('')
  }

  return (
    <li className={`mx-dec mx-dec--${status}`} data-decision={d.id}>
      <div className="mx-dec__hd">
        <span className="mx-dec__concl">
          {status === 'rejected' && (
            <span aria-hidden="true" className="mx-dec__x">
              ✕
            </span>
          )}
          {d.conclusion}
        </span>
        <span className={`mx-chip mx-dec__badge is-${status}`}>{t(STATUS_KEY[status])}</span>
      </div>
      {replacesLine && <div className="mx-dec__replaces">{replacesLine}</div>}
      <p className={`mx-dec__body${bodyMissing ? ' mx-row__meta' : ''}`}>
        {bodyMissing ? t('boardDecisionNoRejectReason') : bodyText}
      </p>
      {supersededBy && (
        <div className="mx-row__meta">{t('boardDecisionSupersededBy', { conclusion: supersededBy.conclusion })}</div>
      )}
      {status === 'superseded' && !supersededBy && <div className="mx-row__meta">{t('boardDecisionSupersededUnknown')}</div>}
      <div className="mx-dec__sline">
        <span className="mx-chip mx-dec__scope" title={d.scope}>
          {d.scope}
        </span>
        {decidedTs !== null && <span className="mx-row__meta">{decidedText}</span>}
      </div>

      {!readOnly && mode === 'reject' && (
        <ReasonEditor
          value={draft}
          placeholder={t('boardDecisionRejectReasonHint')}
          submitText={t('boardDecisionRejectConfirm')}
          onChange={setDraft}
          onCancel={() => {
            setMode(null)
            setDraft('')
          }}
          onSubmit={submitReject}
        />
      )}
      {!readOnly && mode === 'reason' && (
        <ReasonEditor
          value={draft}
          placeholder={t('boardDecisionRejectReasonHint')}
          submitText={t('boardDescDone')}
          onChange={setDraft}
          onCancel={() => {
            setMode(null)
            setDraft('')
          }}
          onSubmit={submitReason}
        />
      )}
      {!readOnly && mode === 'supersede' && (
        <div className="mx-decsupersede">
          <span className="mx-row__meta">{t('boardDecisionSupersedePick')}</span>
          <div role="radiogroup" aria-label={t('boardDecisionSupersedePick')}>
            {candidates.map((c) => (
              <label key={c.id} className={`mx-decsupersede__opt${superseder === c.id ? ' is-on' : ''}`}>
                <input
                  type="radio"
                  name={`supersede-${d.id}`}
                  checked={superseder === c.id}
                  onChange={() => setSuperseder(c.id)}
                />
                <span>{c.conclusion}</span>
                <span className="mx-chip">{t(STATUS_KEY[c.status])}</span>
              </label>
            ))}
          </div>
          <div className="mx-actions">
            <button
              type="button"
              className="btn mx-btn mx-btn--sm"
              onClick={() => {
                setMode(null)
                setSuperseder('')
              }}
            >
              {t('cancel')}
            </button>
            <button type="button" className="btn mx-btn mx-btn--sm" disabled={superseder === ''} onClick={submitSupersede}>
              {t('boardDecisionSupersedeConfirm')}
            </button>
          </div>
        </div>
      )}

      {/* 折叠区：未采用的替代方案、已驳回条目的提议理由、范围与层级（层级可切换） */}
      <details className="mx-dec__more">
        <summary>
          {altText ? t('boardDecisionAltCount', { n: 1 }) : t('boardDecisionScopeStage')}
        </summary>
        <div className="mx-dec__morebody">
          {altText && (
            <div className="mx-dec__field" aria-label={t('boardDecisionFieldValue', { field: t('boardDecisionRejectedLabel'), value: altText })}>
              <span className="mx-kv__k">{t('boardDecisionRejectedLabel')}</span>
              <span>{altText}</span>
            </div>
          )}
          {status === 'rejected' && (
            <div className="mx-dec__field" aria-label={t('boardDecisionFieldValue', { field: t('boardDecisionProposeReasonLabel'), value: d.reason })}>
              <span className="mx-kv__k">{t('boardDecisionProposeReasonLabel')}</span>
              <span>{d.reason}</span>
            </div>
          )}
          <div className="mx-dec__field">
            <span className="mx-kv__k">{t('boardDecisionScopeLabel')}</span>
            <span>{d.scope}</span>
          </div>
          {!readOnly && (
            <>
              <span className="mx-row__meta">{t('boardDecisionStageLabel')}</span>
              <div role="radiogroup" aria-label={t('boardDecisionStageLabel')} className="seg">
                {(['semantic', 'scope', 'detail'] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={d.stage === s}
                    title={t(STAGE_HINT[s])}
                    className={d.stage === s ? 'is-on' : ''}
                    onClick={() => act.decisionSetStage(cardId, d.id, s)}
                  >
                    {t(STAGE_LABEL[s])}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </details>

      {!readOnly && mode === null && (
        <div className="mx-actions mx-dec__acts">
          {status === 'proposed' && (
            <>
              <button
                type="button"
                className="btn mx-btn mx-btn--sm"
                onClick={() => {
                  setDraft(d.rejectReason ?? '')
                  setMode('reject')
                }}
              >
                {t('boardDecisionReject')}
              </button>
              {replacesApplicable && (
                <button
                  type="button"
                  className="btn mx-btn mx-btn--sm"
                  onClick={() => act.decisionSetStatus(cardId, d.id, 'confirmed', undefined, false)}
                >
                  {t('boardDecisionConfirmKeepNew')}
                </button>
              )}
              <button
                type="button"
                className="btn btn--primary mx-btn mx-btn--sm"
                onClick={() => act.decisionSetStatus(cardId, d.id, 'confirmed', undefined, true)}
              >
                {replacesApplicable ? t('boardDecisionConfirmReplace') : t('boardDecisionConfirm')}
              </button>
            </>
          )}
          {status === 'confirmed' && (
            <button
              type="button"
              className="btn mx-btn mx-btn--sm"
              disabled={candidates.length === 0}
              title={candidates.length === 0 ? t('boardDecisionSupersedeNone') : undefined}
              onClick={() => {
                setSuperseder('')
                setMode('supersede')
              }}
            >
              {t('boardDecisionSupersedeAction')}
            </button>
          )}
          {status === 'rejected' && (
            <>
              <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => act.decisionReconsider(cardId, d.id)}>
                {t('boardDecisionReconsider')}
              </button>
              <button
                type="button"
                className="btn mx-btn mx-btn--sm"
                onClick={() => {
                  setDraft(d.rejectReason ?? '')
                  setMode('reason')
                }}
              >
                {t('boardDecisionRejectReasonEdit')}
              </button>
            </>
          )}
          {status === 'superseded' && (
            <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => act.decisionSetStatus(cardId, d.id, 'confirmed')}>
              {t('boardDecisionRestore')}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

function ReasonEditor({
  value,
  placeholder,
  submitText,
  onChange,
  onCancel,
  onSubmit
}: {
  value: string
  placeholder?: string
  submitText: string
  onChange(v: string): void
  onCancel(): void
  onSubmit(): void
}): React.JSX.Element {
  return (
    <div className="mx-dec__editor">
      <textarea
        className="mx-textarea"
        value={value}
        autoFocus
        rows={2}
        placeholder={placeholder}
        aria-label={placeholder ?? submitText}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="mx-actions">
        <button type="button" className="btn mx-btn mx-btn--sm" onClick={onCancel}>
          {t('cancel')}
        </button>
        <button type="button" className="btn mx-btn mx-btn--sm" onClick={onSubmit}>
          {submitText}
        </button>
      </div>
    </div>
  )
}

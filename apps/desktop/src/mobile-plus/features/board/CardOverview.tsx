import { useState } from 'react'
import { Ban, Check, ChevronDown, ChevronRight, SquareTerminal, Trash2, Undo2, X } from 'lucide-react'
import type { BoardCard, BoardCardCheck, BoardFeaturePoint, BoardPriority } from '../../../shared/board-protocol'
import { BOARD_PRIORITIES } from '../../../shared/board-protocol'
import { t } from '../../strings'
import type { PlusBoardAct, PlusSource } from '../../plus-types'
import { acceptanceItems, criterionNeedsReview, evaluateTestGate } from '../../../shared/board-gates'
import { Sheet } from '../../primitives/Sheet'
import {
  childrenOf,
  colLabel,
  COLUMN_ORDER,
  daysInColumn,
  featureProgress,
  gapLabel,
  gapsOf,
  isCategoryCard,
  isChildSettled,
  relativeTime,
  TEST_REASON_KEY,
  type MobileCol
} from './board-model'

/** 电脑端 `gapKeyOf` 有文案的六类（description-stale / features-empty 电脑端没有词条，这里同样不显示）。 */
const GAP_KINDS = ['no-decision', 'no-milestone', 'no-verification', 'no-commit', 'column-mismatch', 'stale'] as const
const GAP_MAX = 4

/**
 * 工作项概览：属性（就地编辑）+ 描述 + 功能点 + 验收标准（只读）+ 指标与留痕缺口 + 测试命令只读区。
 * 逐块对齐电脑端 `BoardCardProps` / `BoardCardFeatures` / `BoardCardAcceptance` / `BoardCardMetrics` / `BoardTestCommand`；
 * 归档只读（已结项 / 回收站）时属性与功能点不给编辑入口。
 */
export function CardOverview({
  card,
  all,
  source,
  act,
  readOnly,
  onNotice
}: {
  card: BoardCard
  all: BoardCard[]
  source: PlusSource
  act: PlusBoardAct
  readOnly: boolean
  onNotice?: (msg: string, ok?: boolean) => void
}): React.JSX.Element {
  const now = Date.now()
  const kids = childrenOf(card, all)
  const kidsSettled = kids.filter(isChildSettled).length
  const decisions = card.decisions ?? []
  const decisionsPending = decisions.filter((d) => d.status === 'proposed').length
  const staleDays = card.closedAt ? 0 : daysInColumn(card, now)
  const category = isCategoryCard(card, all)
  const rawGaps = category ? [] : gapsOf(card, all, now).filter((g) => (GAP_KINDS as readonly string[]).includes(g.kind))
  const gapsLine = rawGaps.length
    ? rawGaps.length > GAP_MAX
      ? t('boardGapsPrefix', { list: rawGaps.slice(0, GAP_MAX).map((g) => gapLabel(g) ?? '').join(t('boardGapsSep')) + t('boardGapsMore', { n: rawGaps.length - GAP_MAX }) })
      : t('boardGapsPrefix', { list: rawGaps.map((g) => gapLabel(g) ?? '').join(t('boardGapsSep')) })
    : ''

  const parent = card.parentId ? all.find((c) => c.id === card.parentId) : undefined
  const liveKids = kids.filter((k) => !k.closedAt && !k.discardedAt)

  return (
    <>
      {/* 关系条（电脑端 `BoardCardDetail.tsx:1119-1157`）：工作项说归属并可移出归类；归类说下有 N 个工作项 */}
      {(parent || (category && liveKids.length > 0)) && (
        <div className="mx-relbar">
          {parent && (
            <>
              <span>{t('boardKidBelongsTo', { card: `#${parent.seq} ${parent.title}` })}</span>
              {!readOnly && (
                <button
                  type="button"
                  className="mx-relbar__link"
                  onClick={() => {
                    void act.detach(card.id).then((r) => {
                      if (r.ok) onNotice?.(t('boardDetachDone'))
                    })
                  }}
                >
                  {t('boardDetachFromCategory')}
                </button>
              )}
            </>
          )}
          {category && liveKids.length > 0 && <span>{t('boardCategoryKids', { n: liveKids.length })}</span>}
        </div>
      )}
      <div className="mx-sec">
        <h3 className="mx-sec__title">{t('boardPropsZone')}</h3>
        <CardProps card={card} source={source} act={act} readOnly={readOnly} />
      </div>

      <div className="mx-sec">
        <h3 className="mx-sec__title">{t('boardDescription')}</h3>
        <p className="mx-desc">{card.description || t('boardDescEmpty')}</p>
      </div>

      <FeatureSection card={card} act={act} readOnly={readOnly} />

      <AcceptanceSection card={card} />

      <div className="mx-sec">
        <h3 className="mx-sec__title">{t('boardStatusZone')}</h3>
        <div className="mx-kpis">
          {staleDays > 0 && (
            <div className="mx-kpi">
              <span className="mx-kpi__k">{t('boardFieldStale')}</span>
              <span className="mx-kpi__n">
                {staleDays}
                <span className="mx-kpi__u">{t('boardUnitDay')}</span>
              </span>
            </div>
          )}
          <div className="mx-kpi">
            <span className="mx-kpi__k">{t('boardMetricKidsDone')}</span>
            {kids.length > 0 ? (
              <span className="mx-kpi__n">
                {kidsSettled}
                <span className="mx-kpi__u">/ {kids.length}</span>
              </span>
            ) : (
              <span className="mx-kpi__n">{t('boardNoKidsShort')}</span>
            )}
          </div>
          {decisions.length > 0 && (
            <div className="mx-kpi">
              <span className="mx-kpi__k">{t('boardMetricDecisionsPending')}</span>
              <span className="mx-kpi__n">
                {decisionsPending}
                <span className="mx-kpi__u">/ {decisions.length}</span>
              </span>
            </div>
          )}
        </div>
        {gapsLine && (
          <p className="mx-row__meta mx-warn" role="status">
            {gapsLine}
          </p>
        )}
      </div>

      <TestCommandSection card={card} ctx={source.board.testGate?.[card.id]} />
    </>
  )
}

/* ══════════════════════ 属性（BoardCardProps） ══════════════════════ */

function CardProps({
  card,
  source,
  act,
  readOnly
}: {
  card: BoardCard
  source: PlusSource
  act: PlusBoardAct
  readOnly: boolean
}): React.JSX.Element {
  const [tagDraft, setTagDraft] = useState('')
  const [claimOpen, setClaimOpen] = useState(false)
  const tags = card.tags ?? []
  const claims = card.claims ?? []
  const first = claims[0]
  const col = card.column as MobileCol
  const candidates: { id: string; name: string }[] = [
    { id: source.mainSid, name: source.mainTitle },
    ...source.members.map((m) => ({ id: m.id, name: m.name }))
  ]

  const addTags = (): void => {
    const parts = tagDraft
      .split(/[,，;；、]/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!parts.length) return
    act.setTags(
      card.id,
      [...new Set([...tags, ...parts])]
    )
    setTagDraft('')
  }

  return (
    <div className="mx-props">
      <div className="mx-prop">
        <span className="mx-kv__k">{t('boardFieldStatus')}</span>
        <span className="mx-prop__v">
          {card.closedAt ? (
            <span>
              {t('boardClosedStatus')} <span className="mx-row__meta">{t('boardClosedFromCol', { col: colLabel(col) })}</span>
            </span>
          ) : readOnly ? (
            <span>{colLabel(col)}</span>
          ) : (
            <select
              className="mx-select"
              aria-label={t('boardFieldStatus')}
              value={card.column}
              onChange={(e) => act.setColumn(card.id, e.target.value as BoardCard['column'])}
            >
              {COLUMN_ORDER.map((c) => (
                <option key={c} value={c}>
                  {colLabel(c)}
                </option>
              ))}
            </select>
          )}
          {card.draft && <span className="mx-chip">{t('boardDraft')}</span>}
          {card.dragged && <span className="mx-chip">{t('boardDraggedTag')}</span>}
        </span>
      </div>

      <div className="mx-prop">
        <span className="mx-kv__k">{t('boardFieldPriority')}</span>
        <span className="mx-prop__v">
          {readOnly ? (
            <span>{card.priority ?? t('boardPriUnset')}</span>
          ) : (
            <select
              className="mx-select"
              aria-label={t('boardFieldPriority')}
              value={card.priority ?? ''}
              onChange={(e) => act.setPriority(card.id, (e.target.value || undefined) as BoardPriority | undefined)}
            >
              {BOARD_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
              <option value="">{t('boardPriUnset')}</option>
            </select>
          )}
        </span>
      </div>

      <div className="mx-prop">
        <span className="mx-kv__k">{t('boardClaimsLabel')}</span>
        <span className="mx-prop__v">
          {!first ? (
            <>
              <span className="mx-warn" title={t('boardClaimNoneFull')}>
                {t('boardClaimNone')}
              </span>
              {!readOnly && (
                <button type="button" className="mx-link" onClick={() => setClaimOpen(true)}>
                  {t('boardClaimAssign')}
                </button>
              )}
            </>
          ) : (
            <>
              <span>{first.name ?? first.sessionId.slice(0, 8)}</span>
              {claims.length > 1 && <span className="mx-row__meta">+{claims.length - 1}</span>}
              {!readOnly && (
                <>
                  <button type="button" className="mx-link" onClick={() => setClaimOpen(true)}>
                    {t('boardClaimChange')}
                  </button>
                  <button type="button" className="mx-link" onClick={() => act.unclaim(card.id, first.sessionId)}>
                    {t('boardClaimRelease')}
                  </button>
                </>
              )}
            </>
          )}
        </span>
      </div>

      <div className="mx-prop mx-prop--tags">
        <span className="mx-kv__k">{t('boardFieldTags')}</span>
        <span className="mx-prop__v">
          {tags.map((tag) => (
            <span className="mx-tag" key={tag} title={tag}>
              {tag}
              {!readOnly && (
                <button
                  type="button"
                  className="mx-tag__x"
                  title={t('boardTagRemove')}
                  aria-label={t('boardTagRemove')}
                  onClick={() => act.setTags(card.id, tags.filter((x) => x !== tag))}
                >
                  <X size={12} aria-hidden />
                </button>
              )}
            </span>
          ))}
          {!readOnly && (
            <>
              <input
                className="mx-input"
                value={tagDraft}
                placeholder={t('boardTagPlaceholder')}
                aria-label={t('boardTagAdd')}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addTags()
                  }
                }}
              />
              <button type="button" className="btn mx-btn mx-btn--sm" disabled={!tagDraft.trim()} onClick={addTags}>
                {t('boardTagAdd')}
              </button>
            </>
          )}
        </span>
      </div>
      {!readOnly && <div className="mx-row__meta">{t('boardTagBatchNote')}</div>}

      {claimOpen && (
        <Sheet title={t('boardClaimAssign')} onClose={() => setClaimOpen(false)}>
          <div className="mx-menu" role="menu" aria-label={t('boardClaimAssign')}>
            {candidates.map((s) => (
              <button
                key={s.id}
                type="button"
                role="menuitem"
                className="mx-menu__btn"
                onClick={() => {
                  act.claim(card.id, s.id, s.name)
                  setClaimOpen(false)
                }}
              >
                {s.name}
                {claims.some((c) => c.sessionId === s.id) && <Check size={16} aria-hidden />}
              </button>
            ))}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/* ══════════════════════ 功能点（BoardCardFeatures） ══════════════════════ */

function FeatureSection({ card, act, readOnly }: { card: BoardCard; act: PlusBoardAct; readOnly: boolean }): React.JSX.Element {
  const features = card.features ?? []
  const progress = featureProgress(features)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [droppingId, setDroppingId] = useState<string | null>(null)
  const [dropReason, setDropReason] = useState('')
  const [adding, setAdding] = useState('')
  const write = (action: Parameters<PlusBoardAct['featureWrite']>[1]): void => {
    void act.featureWrite(card.id, action)
  }

  const beginEdit = (f: BoardFeaturePoint): void => {
    setEditingId(f.id)
    setDraft(f.text)
    setDroppingId(null)
  }
  const submitEdit = (f: BoardFeaturePoint): void => {
    const text = draft.trim()
    if (!text || text === f.text) {
      setEditingId(null)
      return
    }
    write({ action: 'set-text', id: f.id, text })
    setEditingId(null)
  }
  const submitDrop = (f: BoardFeaturePoint): void => {
    write({ action: 'set-status', id: f.id, status: 'dropped', dropReason: dropReason.trim() })
    setDroppingId(null)
    setDropReason('')
  }
  const submitAdd = (): void => {
    const text = adding.trim()
    if (!text) return
    write({ action: 'add', text })
    setAdding('')
  }

  return (
    <section className="mx-sec">
      <h3 className="mx-sec__title">
        {t('boardFeatures')}
        {progress && (
          <span className="mx-row__meta">
            {' '}
            {t('boardFeatureProgress', { done: progress.settled, total: progress.total })}
          </span>
        )}
      </h3>
      {features.length === 0 ? (
        <div className="mx-row__meta">{t('boardFeaturesEmpty')}</div>
      ) : (
        <ul className="mx-fplist">
          {features.map((f) => {
            const done = f.status === 'done'
            const dropped = f.status === 'dropped'
            return (
              <li key={f.id} className="mx-fpitem">
                {editingId === f.id ? (
                  <div className="mx-fpadd">
                    <input
                      className="mx-input"
                      value={draft}
                      autoFocus
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          submitEdit(f)
                        }
                        if (e.key === 'Escape') setEditingId(null)
                      }}
                    />
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => submitEdit(f)}>
                      {t('save')}
                    </button>
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setEditingId(null)}>
                      {t('cancel')}
                    </button>
                  </div>
                ) : (
                  <div className="mx-fprow">
                    <input
                      type="checkbox"
                      checked={done}
                      disabled={readOnly || dropped}
                      aria-label={f.text}
                      onChange={() => write({ action: 'toggle', id: f.id })}
                    />
                    <div className="mx-fptextwrap">
                      {readOnly ? (
                        <span className={`mx-fptext${done ? ' is-done' : ''}${dropped ? ' is-dropped' : ''}`}>{f.text}</span>
                      ) : (
                        <button
                          type="button"
                          className={`mx-fptext${done ? ' is-done' : ''}${dropped ? ' is-dropped' : ''}`}
                          title={t('boardFeatureEditHint')}
                          onClick={() => beginEdit(f)}
                        >
                          {f.text}
                        </button>
                      )}
                      {dropped && f.dropReason && <span className="mx-row__meta">{f.dropReason}</span>}
                    </div>
                    {!readOnly && (
                      <div className="mx-fpacts">
                        {!dropped && (
                          <button
                            type="button"
                            className="ib mx-iconbtn mx-iconbtn--sm"
                            title={t('boardFeatureDrop')}
                            aria-label={t('boardFeatureDrop')}
                            onClick={() => {
                              setDroppingId(f.id)
                              setDropReason('')
                              setEditingId(null)
                            }}
                          >
                            <Ban size={19} aria-hidden />
                          </button>
                        )}
                        {dropped && (
                          <button
                            type="button"
                            className="ib mx-iconbtn mx-iconbtn--sm"
                            title={t('boardFeatureRestore')}
                            aria-label={t('boardFeatureRestore')}
                            onClick={() => write({ action: 'set-status', id: f.id, status: 'todo' })}
                          >
                            <Undo2 size={19} aria-hidden />
                          </button>
                        )}
                        <button
                          type="button"
                          className="ib mx-iconbtn mx-iconbtn--sm"
                          title={t('boardFeatureDelete')}
                          aria-label={t('boardFeatureDelete')}
                          onClick={() => write({ action: 'remove', id: f.id })}
                        >
                          <Trash2 size={19} aria-hidden />
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {droppingId === f.id && (
                  <div className="mx-fpadd">
                    <input
                      className="mx-input"
                      value={dropReason}
                      autoFocus
                      placeholder={t('boardFeatureDropReason')}
                      onChange={(e) => setDropReason(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          submitDrop(f)
                        }
                        if (e.key === 'Escape') setDroppingId(null)
                      }}
                    />
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => submitDrop(f)}>
                      {t('boardFeatureDrop')}
                    </button>
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setDroppingId(null)}>
                      {t('cancel')}
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {!readOnly && (
        <div className="mx-fpadd">
          <input
            className="mx-input"
            value={adding}
            placeholder={t('boardFeatureAdd')}
            aria-label={t('boardFeatureAdd')}
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                submitAdd()
              }
            }}
          />
          <button type="button" className="btn mx-btn mx-btn--sm" disabled={!adding.trim()} onClick={submitAdd}>
            {t('boardFeatureEmptyAction')}
          </button>
        </div>
      )}
    </section>
  )
}

/* ══════════════════════ 验收标准只读区（BoardCardAcceptance） ══════════════════════ */

/**
 * 验收标准只读区（电脑端 `BoardCardAcceptance.tsx`）：
 * 与「验收」页签的 verifications 证据分开；条目走 `acceptanceItems` 归一（#235 起是带编号的
 * `{ id, text, verify?, retired? }`，老 `string[]` 按序补 `AC-1..n`），空条目时整块不渲染。
 * 复用结项面板的 `.mx-closedlist` 只读 bullet 清单；编号 / 验证方式 / 退役态 / 待复核只加 `mx-ac*` 一族修饰。
 * 待复核判定与电脑端同一份：shared 的 `criterionNeedsReview`（不自己算哈希）；退役条不标（同电脑端）。
 */
function AcceptanceSection({ card }: { card: BoardCard }): React.JSX.Element | null {
  const items = acceptanceItems(card)
  if (items.length === 0) return null
  return (
    <section className="mx-sec" aria-label={t('boardAcceptanceTitle')}>
      <h3 className="mx-sec__title">{t('boardAcceptanceTitle')}</h3>
      <ul className="mx-closedlist">
        {items.map((item) => {
          const needsReview = !item.retired && criterionNeedsReview(item)
          return (
            <li key={item.id} className={item.retired ? 'mx-ac is-retired' : 'mx-ac'}>
              <div className="mx-acline">
                <span className="mx-acid">{item.id}</span>
                <span className="mx-actext">{item.text}</span>
                {item.retired && <span className="mx-chip mx-acbadge">{t('boardAcceptanceRetired')}</span>}
                {needsReview && <span className="mx-chip mx-acbadge mx-acreview">{t('boardAcceptanceNeedsReview')}</span>}
              </div>
              {item.verify && item.verify.length > 0 && (
                <div className="mx-acverifies">
                  {item.verify.map((v, i) => (
                    <div key={i} className="mx-acverify">
                      {v.kind === 'command' ? (
                        <>
                          <code className="mx-accmd">{v.command}</code>
                          {v.note && <span className="mx-acnote">{v.note}</span>}
                        </>
                      ) : (
                        <span className="mx-acnote">{t('boardAcceptanceManual', { note: v.note })}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/* ══════════════════════ 测试命令只读区（BoardTestCommand） ══════════════════════ */

/** 一次检查的结果标签（电脑端 `resultKeyOf`：超时 → 未能执行 → 通过 / 失败）。 */
function testResultKey(check: BoardCardCheck): 'boardTestResultTimeout' | 'boardTestResultError' | 'boardTestResultPass' | 'boardTestResultFail' {
  if (check.timedOut) return 'boardTestResultTimeout'
  if (check.error) return 'boardTestResultError'
  return check.ok ? 'boardTestResultPass' : 'boardTestResultFail'
}

export function TestCommandSection({
  card,
  ctx
}: {
  card: BoardCard
  ctx?: { headSha?: string | null; rootFound?: boolean }
}): React.JSX.Element | null {
  const command = card.testCommand?.trim() ?? ''
  if (!command) return null
  const check = card.testCheck ?? null
  const timeoutMs = card.testTimeoutMs ?? 120000
  // 当前 HEAD：mock 显式给了就照实比；没给则以最近一次检查的 headSha 兜底（视作同一 HEAD，不误报过期）。
  const headSha = ctx && 'headSha' in ctx ? (ctx.headSha ?? null) : (check?.headSha ?? null)
  const verdict = evaluateTestGate(card, {
    headSha,
    rootError: ctx?.rootFound === false ? t('boardTestReasonNoRoot') : null
  })
  const res = check ? testResultKey(check) : null
  const reasonKey = TEST_REASON_KEY[verdict.reason]
  const timeoutText = timeoutMs > 0 ? t('boardTestTimeoutValue', { n: Math.round(timeoutMs / 1000) }) : ''
  return (
    <section className="mx-sec mx-testzone" aria-label={t('boardTestZoneTitle')}>
      <h3 className="mx-sec__title">
        <SquareTerminal size={16} aria-hidden /> {t('boardTestZoneTitle')}
      </h3>
      <p className="mx-row__meta">{t('boardTestZoneReadonly')}</p>
      <div className="mx-testrow">
        <code className="mx-testcmd" title={command}>
          {command}
        </code>
        {timeoutText && (
          <span className="mx-row__meta">
            {t('boardTestTimeoutLabel')} {timeoutText}
          </span>
        )}
      </div>
      {verdict.ok ? (
        <p className="mx-row__meta" role="status">
          {t('boardTestGateOk')}
        </p>
      ) : (
        <p className="mx-row__meta mx-warn" role="status">
          {t('boardTestGateBlocked', { reason: t(reasonKey) })}
        </p>
      )}
      <div className="mx-row__meta">{t('boardTestLastLabel')}</div>
      {check ? (
        <>
          <div className="mx-testsummary">
            <span className="mx-chip">{t(res!)}</span>
            <span className="mx-row__meta">
              {check.exitCode === null ? t('boardTestExitCodeNone') : t('boardTestExitCode', { code: check.exitCode })}
            </span>
            <span className="mx-row__meta">{t('boardTestDuration', { ms: check.durationMs })}</span>
            <span className="mx-row__meta">{relativeTime(check.at)}</span>
          </div>
          {check.stdoutTail && <TestOutput label={t('boardTestStdoutLabel')} text={check.stdoutTail} />}
          {check.stderrTail && <TestOutput label={t('boardTestStderrLabel')} text={check.stderrTail} />}
          {check.error && <TestOutput label={t('boardTestResultError')} text={check.error} />}
        </>
      ) : (
        <p className="mx-row__meta">{t('boardTestNeverRun')}</p>
      )}
    </section>
  )
}

function TestOutput({ label, text }: { label: string; text: string }): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className="mx-testoutput">
      <button type="button" className="mx-testoutput__toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        {label}
      </button>
      {open && (
        <pre className="mx-testoutput__text" aria-label={label}>
          {text}
        </pre>
      )}
    </div>
  )
}

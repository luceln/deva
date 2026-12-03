/**
 * 结项屏：AI 出候选 → 人逐条确认入库（只做 UI+mock，不动 main/preload，协议不改）。
 *
 * ## 为什么要这么设计
 *
 * 复盘/结项是「AI 出候选、人逐条确认」的闭环（角色记忆 r_cb718e43）：让人对着空白大框手填
 * 既容易漏、也难看。这里进场先演一段「Deva 正在分析这张卡的留痕…」，约 1.5s 后从卡的真实字段
 * （decisions / commits / verifications / milestones）抽出候选，分四组给人逐条确认：默认勾选、
 * 可改文案、带出处、可删、可手动加。人只需「确认入库」。
 *
 * ## 数据形状不变
 *
 * 协议 `BoardCloseout` 仍是 stable1 / stable2 / improve1 / improve2 四个字符串。
 * 四组候选确认后，各自把**已勾选且非空**的条目用 `\n` 拼成对应字符串走原 `onSubmit`；
 * `missingCloseoutFields` 的校验逻辑完全不动（某组一条都没勾 → 该组串为空 → 判缺）。
 *
 * ## 只有最后一列的卡能结项
 *
 * 入口在卡面末列（`isLastColumn`），这里不再重复判列，只信任 `onBack / onSubmit`。
 *
 * ## 边界
 *
 * - 四组任一为空（含只敲空格 / 一条都没勾）即拒绝提交，并在**对应组下方**给轻提示、不发请求。
 * - 提交成功后：卡从看板消失，返回看板看不到它。
 * - 分析过渡约 1.5s，可「跳过分析」直接看候选；卸载后定时器要清掉。
 */
import { useEffect, useState } from 'react'
import { ChevronLeft, AlertTriangle, Check, X, Plus, Loader2, Sparkles } from 'lucide-react'
import type { BoardCard } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { missingCloseoutFields } from './board-shared'
import type { BoardCloseoutValues } from './board-api'

/** 候选四组：字段键 + 标题键 + 引导键。顺序 = 事实 → 做法 → 照做 → 避免。 */
const GROUPS = [
  { field: 'stable1', title: 'cf.board.closeoutStable1', guide: 'cf.board.closeoutStable1Guide' },
  { field: 'stable2', title: 'cf.board.closeoutStable2', guide: 'cf.board.closeoutStable2Guide' },
  { field: 'improve1', title: 'cf.board.closeoutImprove1', guide: 'cf.board.closeoutImprove1Guide' },
  { field: 'improve2', title: 'cf.board.closeoutImprove2', guide: 'cf.board.closeoutImprove2Guide' }
] as const

type GroupField = (typeof GROUPS)[number]['field']

/** 一条候选：唯一 id、文案、是否勾选、出处标签键 + 变量。 */
interface Candidate {
  id: string
  text: string
  checked: boolean
  /** 出处标签的 i18n 键（cf.board.closeoutSrc*）。 */
  srcKey: string
  /** 出处标签里的变量（模块名 / sha / 阶段名等）。 */
  srcVar?: string
}

/**
 * 从卡的真实字段抽候选。**纯函数**（可 mock、可测）——不改数据，只读。
 * 返回四组候选数组，字段顺序与 `GROUPS` 一致。
 */
function buildCandidates(card: BoardCard, t: (k: string) => string): Record<GroupField, Candidate[]> {
  const out: Record<GroupField, Candidate[]> = { stable1: [], stable2: [], improve1: [], improve2: [] }
  let seq = 0
  const push = (field: GroupField, c: Omit<Candidate, 'id' | 'checked'>): void => {
    out[field].push({ id: `${field}_${seq++}`, checked: true, ...c })
  }

  /* 事实：决策的 conclusion（含已生效的），及澄清 / 结项里程碑的标题。 */
  for (const d of card.decisions ?? []) {
    if (d.status === 'superseded') continue
    push('stable1', {
      text: d.conclusion,
      srcKey: 'cf.board.closeoutSrcDecision',
      srcVar: d.scope
    })
  }
  for (const m of card.milestones ?? []) {
    if (m.stage === 'clarify' || m.stage === 'close') {
      push('stable1', { text: m.title, srcKey: 'cf.board.closeoutSrcMilestone', srcVar: t(`cf.board.stage${cap(m.stage)}`) })
    }
  }

  /* 做法：提交的 message（体现怎么落地的）。 */
  for (const c of card.commits ?? []) {
    push('stable2', { text: c.message, srcKey: 'cf.board.closeoutSrcCommit', srcVar: c.sha.slice(0, 7) })
  }

  /* 照做：验收里 pass 的用例标题。 */
  for (const v of card.verifications ?? []) {
    if (v.result === 'pass') {
      push('improve1', { text: v.title, srcKey: 'cf.board.closeoutSrcVerify' })
    }
  }

  /* 避免：验收里 fail 的用例，及被取代（superseded）决策的教训（用其 reason）。 */
  for (const v of card.verifications ?? []) {
    if (v.result === 'fail') {
      push('improve2', { text: v.title, srcKey: 'cf.board.closeoutSrcVerify' })
    }
  }
  for (const d of card.decisions ?? []) {
    if (d.status === 'superseded') {
      push('improve2', { text: d.reason, srcKey: 'cf.board.closeoutSrcDecision', srcVar: d.scope })
    }
  }

  return out
}

/** 阶段键首字母大写：clarify → Clarify（拼 i18n 键 cf.board.stageClarify）。 */
function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function BoardCloseout({
  card,
  onBack,
  onSubmit
}: {
  card: BoardCard
  onBack: () => void
  onSubmit: (values: BoardCloseoutValues) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  /** 分析过渡：进场先演一段，约 1.5s 后出候选。 */
  const [analyzing, setAnalyzing] = useState(true)
  /** 分析过渡里的当前步骤（0/1/2），驱动文案轮播。 */
  const [step, setStep] = useState(0)
  /** 四组候选；确认后序列化。初次从真实字段抽，进候选区时才建（避免分析期白算）。 */
  const [candidates, setCandidates] = useState<Record<GroupField, Candidate[]> | null>(null)
  const [checked, setChecked] = useState(false)
  const [saving, setSaving] = useState(false)

  /* 分析过渡：1.5s 后出候选；步骤文案每 500ms 推进一次。卸载清定时器。 */
  useEffect(() => {
    if (!analyzing) return
    const stepTimer = setInterval(() => setStep((s) => Math.min(s + 1, 2)), 500)
    const doneTimer = setTimeout(() => {
      setCandidates(buildCandidates(card, t))
      setAnalyzing(false)
    }, 1500)
    return () => {
      clearInterval(stepTimer)
      clearTimeout(doneTimer)
    }
  }, [analyzing, card, t])

  const skipAnalysis = (): void => {
    setCandidates(buildCandidates(card, t))
    setAnalyzing(false)
  }

  /** 序列化：每组把已勾选且非空的条目按 \n 拼。 */
  function serialize(cands: Record<GroupField, Candidate[]>): BoardCloseoutValues {
    const join = (arr: Candidate[]): string =>
      arr
        .filter((c) => c.checked && c.text.trim())
        .map((c) => c.text.trim())
        .join('\n')
    return {
      stable1: join(cands.stable1),
      stable2: join(cands.stable2),
      improve1: join(cands.improve1),
      improve2: join(cands.improve2)
    }
  }

  const values = candidates ? serialize(candidates) : { stable1: '', stable2: '', improve1: '', improve2: '' }
  const missing = checked ? missingCloseoutFields(values) : []

  /** 软进度：已选且非空的条目总数 + 覆盖的组数。 */
  const totalChecked = candidates
    ? GROUPS.reduce((n, g) => n + candidates[g.field].filter((c) => c.checked && c.text.trim()).length, 0)
    : 0
  const covered = candidates
    ? GROUPS.filter((g) => candidates[g.field].some((c) => c.checked && c.text.trim())).length
    : 0

  /** 全页是否已全选（四组所有候选都勾上，且确实有候选）。 */
  const allList = candidates ? GROUPS.flatMap((g) => candidates[g.field]) : []
  const allChecked = allList.length > 0 && allList.every((c) => c.checked)

  const patch = (field: GroupField, id: string, fn: (c: Candidate) => Candidate): void =>
    setCandidates((prev) =>
      prev ? { ...prev, [field]: prev[field].map((c) => (c.id === id ? fn(c) : c)) } : prev
    )
  const toggle = (field: GroupField, id: string): void =>
    patch(field, id, (c) => ({ ...c, checked: !c.checked }))
  /** 整组勾上 / 全不勾。 */
  const setGroup = (field: GroupField, checked: boolean): void =>
    setCandidates((prev) => (prev ? { ...prev, [field]: prev[field].map((c) => ({ ...c, checked })) } : prev))
  /** 全选全部 / 全部取消：作用于四组所有候选。 */
  const setAll = (checked: boolean): void =>
    setCandidates((prev) =>
      prev
        ? {
            stable1: prev.stable1.map((c) => ({ ...c, checked })),
            stable2: prev.stable2.map((c) => ({ ...c, checked })),
            improve1: prev.improve1.map((c) => ({ ...c, checked })),
            improve2: prev.improve2.map((c) => ({ ...c, checked }))
          }
        : prev
    )
  const edit = (field: GroupField, id: string, text: string): void =>
    patch(field, id, (c) => ({ ...c, text }))
  const remove = (field: GroupField, id: string): void =>
    setCandidates((prev) =>
      prev ? { ...prev, [field]: prev[field].filter((c) => c.id !== id) } : prev
    )
  const addManual = (field: GroupField): void =>
    setCandidates((prev) => {
      if (!prev) return prev
      const id = `${field}_m_${Date.now()}`
      return { ...prev, [field]: [...prev[field], { id, text: '', checked: true, srcKey: 'cf.board.closeoutSrcManual' }] }
    })

  async function submit(): Promise<void> {
    setChecked(true)
    if (!candidates) return
    const v = serialize(candidates)
    if (missingCloseoutFields(v).length > 0) return
    setSaving(true)
    try {
      await onSubmit(v)
    } finally {
      setSaving(false)
    }
  }

  /* ── 分析过渡态 ── */
  if (analyzing) {
    const steps = ['cf.board.closeoutAnalyzeStep1', 'cf.board.closeoutAnalyzeStep2', 'cf.board.closeoutAnalyzeStep3']
    return (
      <main className="cf-conv bd bd__closeout">
        <header className="bd__co-head">
          <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
            <ChevronLeft size={14} />
            {t('cf.board.back')}
          </button>
          <span className="bd__co-headsep" aria-hidden="true">
            ·
          </span>
          <span className="bd__co-headlabel">{t('cf.board.closeoutEntry')}</span>
          <span className="bd__co-headtitle">{card.title}</span>
        </header>
        <div className="bd__co-analyze">
          <div className="bd__co-analyzeicon">
            <Loader2 size={22} className="bd__co-spin" />
          </div>
          <p className="bd__co-analyzetitle">{t('cf.board.closeoutAnalyzing')}</p>
          <ul className="bd__co-steps">
            {steps.map((k, i) => (
              <li key={k} className={`bd__co-step${i < step ? ' is-done' : i === step ? ' is-active' : ''}`}>
                {i < step ? <Check size={13} /> : <span className="bd__co-stepdot" />}
                {t(k)}
              </li>
            ))}
          </ul>
          <button className="bd__co-skip" type="button" onClick={skipAnalysis}>
            {t('cf.board.closeoutSkipAnalysis')}
          </button>
        </div>
      </main>
    )
  }

  /* ── 候选确认态 ── */
  return (
    <main className="cf-conv bd bd__closeout">
      <header className="bd__co-head">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {t('cf.board.back')}
        </button>
        <span className="bd__co-headsep" aria-hidden="true">
          ·
        </span>
        <span className="bd__co-headlabel">{t('cf.board.closeoutEntry')}</span>
        <span className="bd__co-headtitle">{card.title}</span>
      </header>

      <div className="bd__scrollpad">
        <div className="bd__closeoutcol">
          <p className="bd__co-goal">
            <Sparkles size={13} className="bd__co-goalicon" />
            {t('cf.board.closeoutCandidateIntro')}
          </p>

          {candidates && (
            <div className="bd__co-allbar">
              <button
                type="button"
                className="bd__co-toggleall"
                aria-pressed={allChecked}
                onClick={() => setAll(!allChecked)}
              >
                {t(allChecked ? 'cf.board.closeoutUnselectAll' : 'cf.board.closeoutSelectAll')}
              </button>
            </div>
          )}

          {candidates &&
            GROUPS.map((g) => {
              const list = candidates[g.field]
              const selN = list.filter((c) => c.checked && c.text.trim()).length
              const groupAll = list.length > 0 && list.every((c) => c.checked)
              const isMissing = missing.includes(g.field)
              return (
                <section key={g.field} className="bd__co-card">
                  <div className="bd__co-cardhd">
                    <h3 className="bd__co-legend">{t(g.title)}</h3>
                    <div className="bd__co-cardhdr">
                      <button
                        type="button"
                        className="bd__co-toggleall bd__co-toggleall--sm"
                        aria-pressed={groupAll}
                        onClick={() => setGroup(g.field, !groupAll)}
                      >
                        {t(groupAll ? 'cf.board.closeoutUnselectGroup' : 'cf.board.closeoutSelectGroup')}
                      </button>
                      <span className="bd__co-selcount">
                        {fill(t('cf.board.closeoutSelCount'), { sel: String(selN), total: String(list.length) })}
                      </span>
                    </div>
                  </div>
                  <div className="bd__co-cardbody">
                    <p className="bd__co-guide">{t(g.guide)}</p>
                    <ul className="bd__co-cands">
                      {list.map((c) => (
                        <li
                          key={c.id}
                          role="checkbox"
                          aria-checked={c.checked}
                          aria-label={t('cf.board.closeoutToggle')}
                          tabIndex={0}
                          className={`bd__co-cand${c.checked ? '' : ' is-off'}`}
                          onClick={() => toggle(g.field, c.id)}
                          onKeyDown={(e) => {
                            if (e.key === ' ' || e.key === 'Enter') {
                              e.preventDefault()
                              toggle(g.field, c.id)
                            }
                          }}
                        >
                          <span className={`bd__co-check${c.checked ? ' is-on' : ''}`} aria-hidden="true">
                            {c.checked && <Check size={12} />}
                          </span>
                          <div className="bd__co-candmain">
                            <input
                              className="cf-input bd__co-candinput"
                              value={c.text}
                              placeholder={t('cf.board.closeoutManualPh')}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => edit(g.field, c.id, e.target.value)}
                            />
                            <span className="bd__co-src">
                              {c.srcVar
                                ? fill(t(c.srcKey), { name: c.srcVar })
                                : t(c.srcKey)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="bd__co-canddel"
                            aria-label={t('cf.board.closeoutDeleteItem')}
                            title={t('cf.board.closeoutDeleteItem')}
                            onClick={(e) => {
                              e.stopPropagation()
                              remove(g.field, c.id)
                            }}
                          >
                            <X size={14} />
                          </button>
                        </li>
                      ))}
                    </ul>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost bd__co-add"
                      onClick={() => addManual(g.field)}
                    >
                      <Plus size={14} />
                      {t('cf.board.closeoutAddManual')}
                    </button>
                    {isMissing && (
                      <div className="cf-setrow__note cf-setrow__note--warn bd__co-warn">
                        <AlertTriangle size={12} />
                        {fill(t('cf.board.closeoutGroupMissing'), { name: t(g.title) })}
                      </div>
                    )}
                  </div>
                </section>
              )
            })}
        </div>
      </div>

      <div className="bd__co-footer">
        <span className="bd__co-progress">
          <span className="bd__co-dots" aria-hidden="true">
            {GROUPS.map((g) => {
              const on = candidates
                ? candidates[g.field].some((c) => c.checked && c.text.trim())
                : false
              return <span key={g.field} className={`bd__co-dot${on ? ' is-on' : ''}`} />
            })}
          </span>
          {fill(t('cf.board.closeoutConfirmProgress'), { n: String(totalChecked), x: String(covered) })}
        </span>
        <div className="bd__co-actions">
          <button type="button" className="bd__co-cancel" onClick={onBack} disabled={saving}>
            {t('cf.board.closeoutCancel')}
          </button>
          <button
            className="btn btn--sm btn--primary"
            type="button"
            disabled={saving}
            onClick={() => void submit()}
          >
            {t('cf.board.closeoutConfirm')}
          </button>
        </div>
      </div>
    </main>
  )
}

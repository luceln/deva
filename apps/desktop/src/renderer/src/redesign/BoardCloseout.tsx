/**
 * 结项屏：AI 出候选 → 人逐条确认入库。
 *
 * ## 为什么要这么设计
 *
 * 复盘/结项是「AI 出候选、人逐条确认」的闭环（角色记忆 r_cb718e43）：让人对着空白大框手填
 * 既容易漏、也难看。进场先走一段「Deva 正在分析这张卡的留痕…」，随后把候选分四组给人逐条
 * 确认：默认勾选、可改文案、带出处、可删、可手动加。人只需「确认入库」。
 *
 * ## 候选从哪来（真机 / 预览同一条链）
 *
 * 挂载后调 `boardApi().closeoutCandidates(card.id, { lang, reqId })`，由**主进程**取卡、裁剪、
 * 调模型、校验后返回四组 `{ text, src }`。这里把 `src.kind` + `reply` 映射成出处词条键。
 *
 * **失败降级**：`ok:false`（模型没给合格结果）→ 自己调 `buildCloseoutCandidates(card)` 兜底
 * （与今天观感一致），并在候选区顶部给一行「AI 分析没成功，以下是按留痕自动整理的」+「重新分析」。
 * 降级只救「模型不给力」，不救「事情本身做不了」——后者由 `closeoutCard` 在确认时拒。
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
 * - 卸载 / 跳过 / 重新分析都要 `cancelCloseoutCandidates(reqId)` 中止在跑的请求（别让主进程空烧）。
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, AlertTriangle, Check, X, Plus, Loader2, Sparkles } from 'lucide-react'
import type { BoardCard } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { useDialog } from '../components/DialogProvider'
import { fill } from './shell-common'
import { boardApi } from './board-api'
import {
  buildCloseoutCandidates,
  missingCloseoutFields,
  type CloseoutCandidate,
  type CloseoutGroup
} from './board-shared'
import type { BoardCloseoutValues } from './board-api'

/** 候选四组：字段键 + 标题键 + 引导键。顺序 = 事实 → 做法 → 照做 → 避免。 */
const GROUPS = [
  { field: 'stable1', title: 'cf.board.closeoutStable1', guide: 'cf.board.closeoutStable1Guide' },
  { field: 'stable2', title: 'cf.board.closeoutStable2', guide: 'cf.board.closeoutStable2Guide' },
  { field: 'improve1', title: 'cf.board.closeoutImprove1', guide: 'cf.board.closeoutImprove1Guide' },
  { field: 'improve2', title: 'cf.board.closeoutImprove2', guide: 'cf.board.closeoutImprove2Guide' }
] as const

type Candidate = CloseoutCandidate
type GroupField = CloseoutGroup

/**
 * 把主进程给的 `src` 映射成界面要的 `{ srcKey, srcVar }`（出处标签）。
 *
 * 分工（方案 §3.3.6）：主进程**只给数据**（`kind` / `ref` / `reply`），不碰 i18n 键——
 * 词条键属于界面，主进程不该知道 `cf.board.closeoutSrc*` 的键名。
 *
 * `comment` 按 `reply` 分两条键（一级评论 / 二级回复）：这是**性质差异**不是可选参数，
 * 所以是两条独立词条而不是一条加条件（对照现有四条「一条键对一个语义」的体例）。
 */
function srcToLabel(src: { kind: 'decision' | 'commit' | 'verify' | 'comment'; ref?: string; reply: boolean }): {
  srcKey: string
  srcVar?: string
} {
  switch (src.kind) {
    case 'decision':
      return { srcKey: 'cf.board.closeoutSrcDecision', srcVar: src.ref }
    case 'commit':
      return { srcKey: 'cf.board.closeoutSrcCommit', srcVar: src.ref }
    case 'verify':
      return { srcKey: 'cf.board.closeoutSrcVerify' }
    case 'comment':
      return {
        srcKey: src.reply ? 'cf.board.closeoutSrcCommentReply' : 'cf.board.closeoutSrcComment',
        srcVar: src.ref
      }
  }
}

/** 一组模型候选 → 渲染层候选（补 id / checked / srcKey）。 */
function modelGroupToCandidates(
  list: Array<{ text: string; src: { kind: 'decision' | 'commit' | 'verify' | 'comment'; ref?: string; reply: boolean } }>,
  field: GroupField
): Candidate[] {
  return list.map((c, i) => ({ id: `${field}_ai_${i}`, text: c.text, checked: true, ...srcToLabel(c.src) }))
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
  const { t, locale } = useI18n()
  const dialog = useDialog()
  /** 分析过渡：进场先演一段，请求回来后结束。 */
  const [analyzing, setAnalyzing] = useState(true)
  /** 分析过渡里的当前步骤（0/1/2），驱动文案轮播。 */
  const [step, setStep] = useState(0)
  /** 四组候选；确认后序列化。初次从真实字段抽，进候选区时才建（避免分析期白算）。 */
  const [candidates, setCandidates] = useState<Record<GroupField, Candidate[]> | null>(null)
  /** 是否处于降级态（模型没给出合格结果，当前候选来自纯函数兜底）。驱动顶部提示行。 */
  const [degraded, setDegraded] = useState(false)
  /** 某组模型压根没给（`[]`）→ 下方给一句「AI 没找到这一类的材料」（与 `isMissing` 不同）。 */
  const [emptyGroups, setEmptyGroups] = useState<Set<GroupField>>(new Set())
  const [saving, setSaving] = useState(false)
  /** 「重新分析」进行中：按钮转 loading，防连点。 */
  const [reanalyzing, setReanalyzing] = useState(false)
  /** 用户是否改过候选（改文案 / 取消勾选 / 删除 / 手动加）。驱动「重新分析」的覆盖确认。 */
  const [dirty, setDirty] = useState(false)
  /** 用户是否已经点过「确认入库」：点了才把「缺内容」的警告亮出来（否则一进来就红一片，像在骂人）。 */
  const [submitTried, setSubmitTried] = useState(false)

  /**
   * 当前在跑的请求 id。`skipAnalysis` / `onBack` / 卸载 / 重新分析都要按它中止，
   * 否则用户离开后主进程还会跑到超时（方案 §4.5「那不是体验不好，是持续烧钱」）。
   * 用 ref 而不是 state：它只在回调里读写，不驱动渲染。
   */
  const reqIdRef = useRef<string>('')

  /**
   * 分析（首屏 / 重新分析共用）。`force` 让主进程绕过缓存——「重新分析」点了不绕过就像点了没反应。
   *
   * **依赖里绝不能放 `t`**（方案 §4.5.1）：放它会在切语言时重发一次请求。这里用 `locale` 取值
   * 传 `lang`，但 effect 的依赖仍只挂 `card.id`（见下面的 useEffect）。
   */
  const runAnalysis = async (force: boolean): Promise<void> => {
    const reqId = `co_${card.id}_${Date.now()}`
    reqIdRef.current = reqId
    /* 每次分析都重置这三人组：上一轮的降级态 / 空组 / 脏标记不该带到新一轮。 */
    setDegraded(false)
    setEmptyGroups(new Set())
    setDirty(false)
    try {
      const r = await boardApi().closeoutCandidates(card.id, {
        lang: locale === 'en' ? 'en' : 'zh',
        reqId,
        force
      })
      /* 请求已被新一轮或被中止替掉：丢弃这次返回，别覆盖后来的状态。 */
      if (reqIdRef.current !== reqId) return
      if (r.ok) {
        const groups = r.groups
        const empty = new Set<GroupField>()
        for (const g of GROUPS) if (groups[g.field].length === 0) empty.add(g.field)
        setCandidates({
          stable1: modelGroupToCandidates(groups.stable1, 'stable1'),
          stable2: modelGroupToCandidates(groups.stable2, 'stable2'),
          improve1: modelGroupToCandidates(groups.improve1, 'improve1'),
          improve2: modelGroupToCandidates(groups.improve2, 'improve2')
        })
        setEmptyGroups(empty)
        setDegraded(false)
      } else {
        /* 模型 / 流程失败 → 降级：用纯函数兜底 + 顶部提示。 */
        setCandidates(buildCloseoutCandidates(card))
        setDegraded(true)
      }
    } catch {
      /* 通道本身炸了（不该发生）：同样降级，至少让用户能填。 */
      if (reqIdRef.current !== reqId) return
      setCandidates(buildCloseoutCandidates(card))
      setDegraded(true)
    } finally {
      if (reqIdRef.current === reqId) {
        setAnalyzing(false)
        setReanalyzing(false)
      }
    }
  }

  /* 首屏分析：依赖只放 `card.id`（**不放 `t`**，见上）。卸载时中止在跑的请求。 */
  useEffect(() => {
    setAnalyzing(true)
    void runAnalysis(false)
    return () => {
      /* 卸载必中止：用户已经离开，主进程不该继续烧 token。 */
      if (reqIdRef.current) void boardApi().cancelCloseoutCandidates(reqIdRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id])

  /* 分析期步骤文案每 500ms 推进一格；请求回来后停（不再假装有进展，停在第三格）。 */
  useEffect(() => {
    if (!analyzing) return
    const stepTimer = setInterval(() => setStep((s) => Math.min(s + 1, 2)), 500)
    return () => clearInterval(stepTimer)
  }, [analyzing])

  /** 「跳过分析」= 中止请求 + 立刻用纯函数出候选（语义不变，§4.5）。
   *  这是用户**主动**跳过，不是 AI 失败，所以**不置降级态**（不显示「分析没成功」那条）；
   *  候选区顶栏仍带「重新分析」，用户后悔了还能再试。 */
  const skipAnalysis = (): void => {
    if (reqIdRef.current) void boardApi().cancelCloseoutCandidates(reqIdRef.current)
    reqIdRef.current = ''
    setCandidates(buildCloseoutCandidates(card))
    setDegraded(false)
    setEmptyGroups(new Set())
    setAnalyzing(false)
  }

  /** 「重新分析」：用户改过候选则先确认（P4），确认后中止旧请求、重新发起（绕过缓存）。 */
  const reanalyze = async (): Promise<void> => {
    if (dirty) {
      const ok = await dialog.confirm({
        title: t('cf.board.closeoutReanalyzeConfirmTitle'),
        message: t('cf.board.closeoutReanalyzeConfirmBody')
      })
      if (!ok) return
    }
    if (reqIdRef.current) void boardApi().cancelCloseoutCandidates(reqIdRef.current)
    setReanalyzing(true)
    setStep(0)
    await runAnalysis(true)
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
  /* 缺哪几组**始终算出来**（footer 要显示「还有 N 组没有内容」，组内提示由 `submitTried` 决定亮不亮）。 */
  const missing = missingCloseoutFields(values)
  /** 点了入库之后仍缺的组数——按钮旁那句「还有 N 组没有内容」用它。 */
  const missingCount = submitTried ? missing.length : 0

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

  const patch = (field: GroupField, id: string, fn: (c: Candidate) => Candidate): void => {
    setDirty(true)
    setCandidates((prev) =>
      prev ? { ...prev, [field]: prev[field].map((c) => (c.id === id ? fn(c) : c)) } : prev
    )
  }
  const toggle = (field: GroupField, id: string): void =>
    patch(field, id, (c) => ({ ...c, checked: !c.checked }))
  /** 整组勾上 / 全不勾。 */
  const setGroup = (field: GroupField, checked: boolean): void => {
    setDirty(true)
    setCandidates((prev) => (prev ? { ...prev, [field]: prev[field].map((c) => ({ ...c, checked })) } : prev))
  }
  /** 全选全部 / 全部取消：作用于四组所有候选。 */
  const setAll = (checked: boolean): void => {
    setDirty(true)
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
  }
  const edit = (field: GroupField, id: string, text: string): void =>
    patch(field, id, (c) => ({ ...c, text }))
  const remove = (field: GroupField, id: string): void => {
    setDirty(true)
    setCandidates((prev) =>
      prev ? { ...prev, [field]: prev[field].filter((c) => c.id !== id) } : prev
    )
  }
  const addManual = (field: GroupField): void => {
    setDirty(true)
    setCandidates((prev) => {
      if (!prev) return prev
      const id = `${field}_m_${Date.now()}`
      return { ...prev, [field]: [...prev[field], { id, text: '', checked: true, srcKey: 'cf.board.closeoutSrcManual' }] }
    })
  }

  async function submit(): Promise<void> {
    setSubmitTried(true)
    if (!candidates) return
    const v = serialize(candidates)
    const miss = missingCloseoutFields(v)
    /* 校验不过**不能静默 return**（用户实测「点了没反应、停在结项页」）：滚到第一个缺的组，
       让它就地出现「这一组还没有内容」的橙色提示。提示本身由下面的 isMissing 分支渲染。 */
    if (miss.length > 0) {
      const first = miss[0] as GroupField
      const el = document.querySelector(`[data-co-field="${first}"]`)
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
      return
    }
    setSaving(true)
    try {
      await onSubmit(v)
    } finally {
      setSaving(false)
    }
  }

  /* 返回：先中止在跑的请求再退（否则用户走了主进程还在烧）。 */
  const handleBack = (): void => {
    if (reqIdRef.current) void boardApi().cancelCloseoutCandidates(reqIdRef.current)
    reqIdRef.current = ''
    onBack()
  }

  /* ── 分析过渡态 ──
     `reanalyzing` 也必须进这一态：真模型一次要 30–46 秒（实测），若只在成功态里禁用按钮、
     界面一动不动，用户会以为点了没反应。首屏与重新分析共用同一个过渡屏。 */
  if (analyzing || reanalyzing) {
    const steps = ['cf.board.closeoutAnalyzeStep1', 'cf.board.closeoutAnalyzeStep2', 'cf.board.closeoutAnalyzeStep3']
    return (
      <main className="cf-conv bd bd__closeout">
        <header className="bd__co-head">
          <button className="btn btn--sm btn--ghost" type="button" onClick={handleBack}>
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
        <button className="btn btn--sm btn--ghost" type="button" onClick={handleBack}>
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
          {/* 开场白只在**真模型给了结果**时出现。
              降级态下候选是 `buildCloseoutCandidates` 按留痕机械拼的，说「Deva 挑出了这些候选」
              会与紧跟着的橙色行「AI 分析没成功」直接打架（实测两个都渲染出来了）。
              降级态的说明由下面那行 warn 承担，开场白不重复。 */}
          {!degraded && (
            <p className="bd__co-goal">
              <Sparkles size={13} className="bd__co-goalicon" />
              {t('cf.board.closeoutCandidateIntro')}
            </p>
          )}

          {/* 降级提示行：模型没给出合格结果时，说清「以下是自动整理的」并给「重新分析」。
              位置在 goal 之下、allbar 之上（一行，不新造卡片/面板）。复用 `.cf-setrow__note--warn`
              这条产品既有的行内风险提示，外面套 `.bd__rollback` 补「一行排开 + 按钮跟在后头」。 */}
          {degraded && (
            <div className="cf-setrow__note--warn bd__rollback bd__co-degraded">
              <AlertTriangle size={12} />
              <span className="bd__rollbacktext">{t('cf.board.closeoutDegraded')}</span>
              <button
                className="btn btn--sm btn--ghost"
                type="button"
                disabled={reanalyzing}
                onClick={() => void reanalyze()}
              >
                {t('cf.board.closeoutReanalyze')}
              </button>
            </div>
          )}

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
              {/* 成功态也给「重新分析」：用户可能就想换一批建议（不脏时点它无确认，直接重跑）。 */}
              {!degraded && (
                <button
                  type="button"
                  className="bd__co-toggleall bd__co-reanalyze"
                  disabled={reanalyzing}
                  onClick={() => void reanalyze()}
                >
                  {t('cf.board.closeoutReanalyze')}
                </button>
              )}
            </div>
          )}

          {candidates &&
            GROUPS.map((g) => {
              const list = candidates[g.field]
              const selN = list.filter((c) => c.checked && c.text.trim()).length
              const groupAll = list.length > 0 && list.every((c) => c.checked)
              /* 模型压根没给这一组（空数组）→ 只显示「AI 没找到这一类的材料」。
                 优先级高于 isMissing：空组谈不上「一条都没勾」，两条同时成立时只报空组。 */
              const isEmptyGroup = emptyGroups.has(g.field)
              /* 空组说明只在「模型没给 **且** 这组至今没内容」时说：用户自己补上并填了字之后，
                 「你可以自己加」这句就过期了（已经在加了），继续显示只会徒增噪音。 */
              const showEmptyNote = isEmptyGroup && selN === 0
              /* 「这组还没内容」：点了入库之后才算「要拦你」，之前不亮（避免一进来红一片）。
                 注意**不再用 isEmptyGroup 把这条挤掉**——空组也必须说清「现在没内容、不能入库」，
                 否则只剩一句读起来像旁白的灰字，用户不知道点了入库为什么没反应。 */
              const isMissing = submitTried && missing.includes(g.field)
              return (
                <section key={g.field} className="bd__co-card" data-co-field={g.field}>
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
                    {/* 空组说明：模型没给这一组（非 warn，一行灰字，陈述事实）。
                        与下面的「还没内容」提示**并存**：前者说「AI 没找到材料」，后者说「所以还不能入库」。 */}
                    {showEmptyNote && (
                      <div className="cf-setrow__note bd__co-emptygroup">
                        {fill(t('cf.board.closeoutEmptyGroup'), { name: t(g.title) })}
                      </div>
                    )}
                    {/* 「这组还没内容，需要你自己加一条」：点了入库才亮，橙色警示 + 就地说明怎么办。 */}
                    {isMissing && (
                      <div className="cf-setrow__note cf-setrow__note--warn bd__co-warn">
                        <AlertTriangle size={12} />
                        {fill(t('cf.board.closeoutGroupNeedsContent'), { name: t(g.title) })}
                      </div>
                    )}
                  </div>
                </section>
              )
            })}
        </div>
      </div>

      <div className={`bd__co-footer${missingCount > 0 ? ' is-blocked' : ''}`}>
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
        {missingCount > 0 && (
          /* 点过入库但还缺内容的组：按钮旁一行橙字，明确「还差什么、去哪补」——不允许点了没反应。 */
          <span className="bd__co-blockednote cf-setrow__note--warn">
            <AlertTriangle size={12} />
            {fill(t('cf.board.closeoutMissingCount'), { n: String(missingCount) })}
          </span>
        )}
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

/**
 * 卡详情的「决策」区块：列表 + 状态切换 + 新增表单。
 *
 * ## 为什么单独一个文件
 *
 * `BoardCardDetail.tsx` 在 W2 之前已经接近 800 行（AGENTS.md 的硬线）。决策这一块
 * 自带三态、表单校验和 20 来条文案，塞回主文件会让它一次越过上限并再也降不下来。
 *
 * ## 区块的三条形状
 *
 * 1. **空就整个不渲染**（含标题）：这张板上大多数卡还没有决策，留着「还没有决策」的空标题
 *    只会把页面撑长。新增入口在卡详情底部的统一操作条上（`.bd__detailfoot`）。
 * 2. **位置在描述之后、提交之前**：决策回答「这件事怎么定的」，提交回答「谁改了什么代码」，
 *    先结论后证据。
 * 3. **`confirmed` 不画角标**：三态里只有「待确认」和「已失效」是需要人注意的，
 *    每条都挂一个「已确认」会让那两个失去对比。
 */
import { useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { BoardColumn, BoardDecision } from '../../../shared/board-protocol'
import type { BoardDecisionInput } from './board-api'
import { COLUMN_LABEL_KEY } from './board-shared'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'

/** 决策状态的角标。三态三种观感：待确认（accent）、已确认（无角标）、已失效（灰 + 删除线）。 */
function DecisionStatusBadge({ status }: { status: BoardDecision['status'] }): React.JSX.Element {
  const { t } = useI18n()
  if (status === 'proposed') {
    return <span className="cf-badge is-accent">{t('cf.board.decisionProposed')}</span>
  }
  if (status === 'superseded') {
    return <span className="cf-badge">{t('cf.board.decisionSuperseded')}</span>
  }
  return <></>
}

/**
 * 新增决策的表单。
 *
 * **只收三个必填 + 一个可选**：结论、理由、模块标签、被否方案。
 * `stage` / `status` / `decidedBy` 不给人选：
 * - 界面里人写的决策恒为「已确认」（方案原文：「你自己想到的决定，直接写进来就是已确认」）
 * - 层级这一轮还不用（W3 按它分流退回）。让人现在去挑「这是语义级还是细节级」只会答错，
 *   先按 `detail` 存，W3 再引入。
 */
function DecisionForm({
  onCancel,
  onSave
}: {
  onCancel: () => void
  onSave: (d: BoardDecisionInput) => Promise<boolean>
}): React.JSX.Element {
  const { t } = useI18n()
  const [conclusion, setConclusion] = useState('')
  const [rejected, setRejected] = useState('')
  const [reason, setReason] = useState('')
  const [scope, setScope] = useState('')
  /** 提交过一次才显示缺项提示：一进来就满屏橙字会把「还没填」当成「填错了」。 */
  const [checked, setChecked] = useState(false)
  const [saving, setSaving] = useState(false)

  const reasonMissing = !reason.trim()
  const conclusionMissing = !conclusion.trim()
  const scopeMissing = !scope.trim()
  const blocked = reasonMissing || conclusionMissing || scopeMissing

  async function submit(): Promise<void> {
    setChecked(true)
    if (blocked) return
    setSaving(true)
    try {
      const ok = await onSave({
        conclusion: conclusion.trim(),
        rejected: rejected.trim() || undefined,
        reason: reason.trim(),
        scope: scope.trim(),
        /* 人写的决策直接是已确认；层级这轮不给人选（见上面注释）。 */
        stage: 'detail',
        status: 'confirmed',
        decidedBy: 'user'
      })
      if (ok) onCancel()
      /* 存失败（写入口拒了）时留在表单里，用户能接着改。 */
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="bd__decform">
      <label className="bd__decfield">
        <span className="bd__declabel">{t('cf.board.decisionConclusionLabel')}</span>
        <input
          className="cf-input"
          value={conclusion}
          placeholder={t('cf.board.decisionConclusionHint')}
          onChange={(e) => setConclusion(e.target.value)}
        />
        {checked && conclusionMissing && (
          <span className="cf-setrow__note--warn">{t('cf.board.decisionRequired')}</span>
        )}
      </label>
      <label className="bd__decfield">
        <span className="bd__declabel">{t('cf.board.decisionRejectedLabel')}</span>
        <input
          className="cf-input"
          value={rejected}
          placeholder={t('cf.board.decisionRejectedHint')}
          onChange={(e) => setRejected(e.target.value)}
        />
      </label>
      <label className="bd__decfield">
        <span className="bd__declabel">{t('cf.board.decisionReasonLabel')}</span>
        <textarea
          className="cf-textarea"
          value={reason}
          rows={2}
          placeholder={t('cf.board.decisionReasonHint')}
          onChange={(e) => setReason(e.target.value)}
        />
        {checked && reasonMissing && (
          <span className="cf-setrow__note--warn">{t('cf.board.decisionReasonRequired')}</span>
        )}
      </label>
      <label className="bd__decfield">
        <span className="bd__declabel">{t('cf.board.decisionScopeLabel')}</span>
        <input
          className="cf-input"
          value={scope}
          placeholder={t('cf.board.decisionScopeHint')}
          onChange={(e) => setScope(e.target.value)}
        />
        {checked && scopeMissing && (
          <span className="cf-setrow__note--warn">{t('cf.board.decisionRequired')}</span>
        )}
      </label>
      <div className="bd__decformft">
        <button
          className="btn btn--sm btn--primary"
          type="button"
          disabled={saving}
          onClick={() => void submit()}
        >
          {t('cf.board.decisionSave')}
        </button>
        <button className="btn btn--sm btn--ghost" type="button" onClick={onCancel}>
          {t('cf.board.addCardCancel')}
        </button>
      </div>
    </div>
  )
}

/** 决策区块。没有决策且没在新增时**整块返回 `null`**（连标题一起不出现）。 */
export function BoardDecisionBlock({
  decisions,
  adding,
  onStopAdding,
  onAdd,
  onSetStatus,
  onSetStage,
  rollback,
  onRollback
}: {
  decisions: BoardDecision[]
  /** 底栏「加决策」打开了表单。 */
  adding: boolean
  onStopAdding: () => void
  onAdd: (d: BoardDecisionInput) => Promise<boolean>
  onSetStatus: (decisionId: string, status: BoardDecision['status']) => Promise<void>
  /** 改层级。**必须能改**：人工新增的决策恒为 `detail`，而不给人改的话
      退回建议在界面上永远触发不了（`detail` 不回退）。 */
  onSetStage: (decisionId: string, stage: BoardDecision['stage']) => Promise<void>
  /**
   * 退回建议。`null` 表示不提示（没有失效决策 / 全是细节级 / 已经退到位）。
   * 由调用方用 `rollbackSuggestionFor` 算好传进来——这里是纯展示 + 触发。
   */
  rollback: { target: BoardColumn; decisions: BoardDecision[] } | null
  /** 按建议退回：换列 + 写依据。 */
  onRollback: () => Promise<void>
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [rollingBack, setRollingBack] = useState(false)
  if (decisions.length === 0 && !adding) return null

  return (
    <section className="bd__dsec">
      {/* ── 退回建议（D10/D11）──
          放在标题**上方**：它是要人做决定的一句话，不该压在 6 条决策下面等人滚到底才看见。
          `依据已失效，建议退回 X` + 一个按钮；**点了才真退**，不自动动卡。 */}
      {rollback && (
        <div className="cf-setrow__note--warn bd__rollback">
          <AlertTriangle size={12} />
          <span className="bd__rollbacktext">
            {fill(t('cf.board.rollbackSuggestion'), {
              target: t(COLUMN_LABEL_KEY[rollback.target])
            })}
          </span>
          <button
            className="btn btn--sm"
            type="button"
            disabled={rollingBack}
            onClick={() => {
              setRollingBack(true)
              void onRollback().finally(() => setRollingBack(false))
            }}
          >
            {t('cf.board.rollbackAccept')}
          </button>
        </div>
      )}
      <h2 className="bd__dsechd">
        {t('cf.board.decisionSection')}
        {decisions.length > 0 && <span className="bd__dseccount">{decisions.length}</span>}
      </h2>
      {decisions.length > 0 && (
        <ul className="bd__decs">
          {decisions.map((d) => (
            <li key={d.id} className={`bd__dec${d.status === 'superseded' ? ' is-superseded' : ''}`}>
              <div className="bd__dechd">
                <span className="bd__decconcl">{d.conclusion}</span>
                <DecisionStatusBadge status={d.status} />
              </div>
              {d.rejected && (
                <div
                  className="bd__decrejected"
                  /* 字段名与值是两段独立文本，中间只有 CSS 的 6px 间距——
                     `textContent` 会拼成「否掉了决策独立成一张表」，读屏也读成一句。
                     整行给一个拼好的可读名（冒号走 i18n，不写死标点）。 */
                  aria-label={fill(t('cf.board.decisionFieldValue'), {
                    field: t('cf.board.decisionRejectedLabel'),
                    value: d.rejected
                  })}
                >
                  <span className="bd__declabel">{t('cf.board.decisionRejectedLabel')}</span>
                  <span>{d.rejected}</span>
                </div>
              )}
              <div
                className="bd__decreason"
                aria-label={fill(t('cf.board.decisionFieldValue'), {
                  field: t('cf.board.decisionReasonLabel'),
                  value: d.reason
                })}
              >
                <span className="bd__declabel">{t('cf.board.decisionReasonLabel')}</span>
                <span>{d.reason}</span>
              </div>
              <div className="bd__decft">
                {/* 模块标签：这一轮**只显示文本、不做点击反查**——反查要跨卡查询，
                    属于后端的索引能力（W6）。等它有了再把这里换成按钮。 */}
                <span className="bd__decscope" title={d.scope}>
                  {d.scope}
                </span>
                <span className="bd__decby">{d.decidedBy}</span>
                {/* 层级：**可切换**。不给人改的话 AC5 根本没法验——人工新增的决策恒为 `detail`，
                    而 `detail` 不触发退回建议，等于这条规则在界面上永远看不到。
                    三档各给一个短标签（语义 / 范围 / 细节），当前档高亮，点别的档就改过去。
                    用 `.cf-seg` 分段控件而不是新的下拉：三个选项固定、一眼看全，比下拉少一次点击。 */}
                <div className="cf-seg bd__decstage" role="radiogroup" aria-label={t('cf.board.decisionStageLabel')}>
                  {(['semantic', 'scope', 'detail'] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      /* **可读状态**：`is-on` 只是个视觉类，读屏软件读不到「当前选的是哪档」。
                         照项目既有写法（`EffortPicker.tsx` / `ModelMenu.tsx`）给
                         `role="radio"` + `aria-checked`。 */
                      role="radio"
                      aria-checked={d.stage === s}
                      className={`cf-seg__opt${d.stage === s ? ' is-on' : ''}`}
                      title={t(`cf.board.decisionStageHint.${s}`)}
                      onClick={() => void onSetStage(d.id, s)}
                    >
                      {t(`cf.board.decisionStage.${s}`)}
                    </button>
                  ))}
                </div>
                {/* 状态可切换：`proposed` 能确认也能否掉；已确认的能否掉（推翻）；
                    已失效的给一个「恢复」(误点了要有退路)，否则只能删掉重记。 */}
                {d.status === 'proposed' && (
                  <>
                    <button
                      className="btn btn--sm"
                      type="button"
                      onClick={() => void onSetStatus(d.id, 'confirmed')}
                    >
                      {t('cf.board.decisionConfirm')}
                    </button>
                    <button
                      className="btn btn--sm btn--ghost"
                      type="button"
                      onClick={() => void onSetStatus(d.id, 'superseded')}
                    >
                      {t('cf.board.decisionReject')}
                    </button>
                  </>
                )}
                {d.status === 'confirmed' && (
                  <button
                    className="btn btn--sm btn--ghost"
                    type="button"
                    onClick={() => void onSetStatus(d.id, 'superseded')}
                  >
                    {t('cf.board.decisionReject')}
                  </button>
                )}
                {d.status === 'superseded' && (
                  <button
                    className="btn btn--sm btn--ghost"
                    type="button"
                    onClick={() => void onSetStatus(d.id, 'confirmed')}
                  >
                    {t('cf.board.decisionRestore')}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {adding && <DecisionForm onCancel={onStopAdding} onSave={onAdd} />}
    </section>
  )
}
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
import { Fragment, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { BoardColumn, BoardDecision } from '../../../shared/board-protocol'
import { COLUMN_LABEL_KEY } from './board-shared'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'

/** 决策状态的角标。三态三种观感：待确认（accent）、已确认（无角标）、已失效（灰 + 删除线）。 */
function DecisionStatusBadge({ status }: { status: BoardDecision['status'] }): React.JSX.Element {
  const { t } = useI18n()
  if (status === 'proposed') {
    return <span className="cf-badge is-accent bd__decbadge">{t('cf.board.decisionProposed')}</span>
  }
  if (status === 'superseded') {
    return <span className="cf-badge bd__decbadge">{t('cf.board.decisionSuperseded')}</span>
  }
  return <></>
}

/**
 * 结论里的 `→` 单独包一层：默认连排时箭头紧贴两侧文字、字重与正文相同，读起来像
 * 标点没打空格（用户原话「结论里用 `→` 箭头别扭」）。
 * 这里把箭头降一档灰、两侧留呼吸，正文仍原样不动——只改呈现，不改用户/AI 写下的字。
 */
function ConclusionText({ text }: { text: string }): React.JSX.Element {
  const parts = text.split('→')
  if (parts.length === 1) return <>{text}</>
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <span className="bd__arrow" aria-hidden="true">
              →
            </span>
          )}
          {p}
        </Fragment>
      ))}
    </>
  )
}

/** 决策区块。没有决策时**整块返回 `null`**（连标题一起不出现）。
 *
 * ## 为什么没有「新建决策」的人工表单
 *
 * 第一阶段的目标是「看板 = 事实源 + 留痕，人只确认」。数据支撑是用户统计的 394 条原话里
 * ≤15 字占 11.4%（「继续」「开工」「修」「删」）——**人不会专门打开需求页面去填多字段表单**。
 *
 * 决策的产生路径是：**AI 提候选（`proposed`）→ 人裁决（确认 / 否掉 / 恢复）**。
 * 所以这里只留三个裁决按钮，人工新建表单整个删掉（不是隐藏、不是置灰）。
 */
export function BoardDecisionBlock({
  decisions,
  onSetStatus,
  onSetStage,
  rollback,
  onRollback,
  readOnly = false
}: {
  decisions: BoardDecision[]
  onSetStatus: (decisionId: string, status: BoardDecision['status']) => Promise<void>
  /** 改层级。**必须能改**：界面不新增决策了，但 AI 提的候选要能被人修正层级，
      否则退回建议在界面上永远触发不了（`detail` 不回退）。 */
  onSetStage: (decisionId: string, stage: BoardDecision['stage']) => Promise<void>
  /**
   * 退回建议。`null` 表示不提示（没有失效决策 / 全是细节级 / 已经退到位）。
   * 由调用方用 `rollbackSuggestionFor` 算好传进来——这里是纯展示 + 触发。
   */
  rollback: { target: BoardColumn; decisions: BoardDecision[] } | null
  /** 按建议退回：换列 + 写依据。 */
  onRollback: () => Promise<void>
  /**
   * 只读态：`true` 时隐藏所有写操作（退回按钮、层级切换、确认/否掉/恢复），
   * 只展示决策结论、否掉方案、理由、状态徽标、模块与决定人。
   * 用于归档（已结项 / 回收站）卡详情——回看决策内容，不改裁决。
   */
  readOnly?: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [rollingBack, setRollingBack] = useState(false)
  if (decisions.length === 0) return null

  return (
    <section className="bd__dsec">
      {/* ── 退回建议（D10/D11）──
          放在标题**上方**：它是要人做决定的一句话，不该压在 6 条决策下面等人滚到底才看见。
          `依据已失效，建议退回 X` + 一个按钮；**点了才真退**，不自动动卡。 */}
      {rollback && !readOnly && (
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
                <span className="bd__decconcl">
                  <ConclusionText text={d.conclusion} />
                </span>
                <DecisionStatusBadge status={d.status} />
                {/* 状态操作（确认 / 否掉 / 恢复）**放在决策头右侧**，与状态徽标同一行。
                    原来它们在底栏 `.bd__decft` 里，而底栏被限宽 520px（scope 240 + 层级说明 99
                    + 分段控件 + 两个按钮 ≈ 600），`flex-wrap` 一换行就把「否掉」单独甩到下一行最左，
                    看起来像一颗孤零零的按钮（用户截图）。决策头不换行、结论可收缩，放这里任何宽度都不会孤行。 */}
                {!readOnly && (
                  <div className="bd__decacts">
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
                )}
              </div>
              {/* 被否掉的方案：**空白也算空**——后端可能给 `rejected: ''` 或纯空白，
                  真值判断会让它渲染成一行只有「否掉了」标签、内容为空的错位行（截图 bug）。
                  这里按 `trim()` 判空，空/纯空白一律不渲染。 */}
              {d.rejected?.trim() && (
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
                {/* 这里**不再裸挂 `decidedBy`**：它存的是内部 id（`user` / `persona-front` /
                    真机里的 `general`），直接把 id 摆在模块名后面，读起来就是「scope 文案后面
                    莫名多一个 general」（用户原话）。谁定的对裁决没帮助——状态徽标已经说明
                    「待人确认 / 已确认」，而「人还是 AI」在板上是常识。 */}
                {!readOnly && (
                <>
                {/* 层级：**可切换**。不给人改的话 AC5 根本没法验——人工新增的决策恒为 `detail`，
                    而 `detail` 不触发退回建议，等于这条规则在界面上永远看不到。
                    三档各给一个短标签（语义 / 范围 / 细节），当前档高亮，点别的档就改过去。
                    用 `.cf-seg` 分段控件而不是新的下拉：三个选项固定、一眼看全，比下拉少一次点击。 */}
                {/* 层级选择给一行常驻说明：否则「语义 / 范围 / 细节」三个分段钮看着像三个
                    操作按钮，用户不知道点下去是「改层级」还是「执行某个动作」（截图反馈 ③）。
                    复用既有 `decisionStageLabel`（这条决策属于哪一层）当说明，读屏的
                    `aria-label` 也用它，一处文案两处复用。 */}
                <span className="bd__decstagelabel">{t('cf.board.decisionStageLabel')}</span>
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
                </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
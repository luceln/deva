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
 *
 * ## 第四态 `rejected`（本轮）
 *
 * 会话里的「驳回」以前是**不留痕**的：候选消失、看板零变化，理由一个字都没地方写。
 * 现在驳回会写进这里（`status: 'rejected'`），并且**理由能后补**——是的，驳回当场也能填，
 * 但批量驳 7 条时没人愿意连填 7 次，所以那一批一律记为「用户未说明理由」，到这张详情页补。
 *
 * `rejected` 与 `superseded` 是两种东西，别合并：
 * - `superseded`（已失效）：**定过**，后来被另一条决策推翻。
 * - `rejected`（已驳回）：**从没定过**，提议当场就被否。
 * 所以徽标不同、可执行的动作也不同（已驳回可以「重新考虑」回 `proposed`）。
 */
import { Fragment, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { BoardColumn, BoardDecision } from '../../../shared/board-protocol'
import { COLUMN_LABEL_KEY } from './board-shared'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'

/** 决策状态的角标。四态四种观感：待确认（accent）、已确认（无角标）、已失效（灰）、已驳回（红）。 */
function DecisionStatusBadge({ status }: { status: BoardDecision['status'] }): React.JSX.Element {
  const { t } = useI18n()
  if (status === 'proposed') {
    return <span className="cf-badge is-accent bd__decbadge">{t('cf.board.decisionProposed')}</span>
  }
  if (status === 'superseded') {
    return <span className="cf-badge bd__decbadge">{t('cf.board.decisionSuperseded')}</span>
  }
  if (status === 'rejected') {
    /* 「已驳回」用红：它是**从没定过、提议当场被否**，比「已失效」更需要一眼看见。
       徽标底色见 `board.css` 的 `.cf-badge.bd__decbadge--rejected`（双类，单类会被压掉）。 */
    return (
      <span className="cf-badge bd__decbadge bd__decbadge--rejected">{t('cf.board.decisionStatusRejected')}</span>
    )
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

/**
 * 驳回理由输入框（两处共用：**驳回当场填** 与 **事后补充/修改**）。
 *
 * 抽出来只有一个理由：这两处除了按钮文字和提交动作，结构与类名完全一样；
 * 复制两份的话，样式或无障碍标签改一处漏一处就会变成两种观感。
 * `.cf-textarea` 自带边框与焦点光圈——**不要换成手写的 `<textarea style=…>`**，那会丢光圈并露出浏览器默认外框。
 */
function ReasonEditor({
  value,
  busy,
  submitText,
  onChange,
  onCancel,
  onSubmit
}: {
  value: string
  busy: boolean
  submitText: string
  onChange: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="bd__decreason bd__decreason--reject">
      <span className="bd__declabel">{t('cf.board.decisionRejectReasonLabel')}</span>
      <span className="bd__decreasonedit">
        <textarea
          className="cf-textarea bd__decinput"
          value={value}
          placeholder={t('cf.board.decisionRejectReasonHint')}
          onChange={(e) => onChange(e.target.value)}
          autoFocus
        />
        <span className="bd__decacts">
          <button className="btn btn--sm btn--ghost" type="button" disabled={busy} onClick={onCancel}>
            {t('cf.board.descCancel')}
          </button>
          <button className="btn btn--sm" type="button" disabled={busy} onClick={onSubmit}>
            {submitText}
          </button>
        </span>
      </span>
    </div>
  )
}

/**
 * 「驳回」与「补 / 改驳回理由」两个入口的签名。
 *
 * 抽成类型别名只为一件事：单条（`DecisionItem`）与整段（`BoardDecisionBlock`）两处都要声明
 * 同一组 prop，各写一遍签名连注释就是 9 行完全相同的代码（去重门禁会拦）。
 *
 * 两者刻意分开：`onReject` 是**一个语义动作**（首次驳回，理由可空）；
 * `onSetRejectReason` 只改理由、不碰状态（`rejected → rejected` 的事后补充）。合成一个的话，
 * 「驳回时顺带写理由」与「驳回后补理由」在后端要走不同契约，界面却分不出来。
 */
type RejectHandler = (decisionId: string, rejectReason: string) => Promise<void>

/** 一条决策。 */
function DecisionItem({
  d,
  readOnly,
  onSetStatus,
  onSetStage,
  onSetRejectReason,
  onReject
}: {
  d: BoardDecision
  readOnly: boolean
  onSetStatus: (decisionId: string, status: BoardDecision['status']) => Promise<void>
  onSetStage: (decisionId: string, stage: BoardDecision['stage']) => Promise<void>
  onSetRejectReason: RejectHandler
  onReject: RejectHandler
}): React.JSX.Element {
  const { t } = useI18n()
  const status = d.status
  /** 就地开关（与 `RequirementCards.tsx` 里那套一样）：`null` = 不展开任何输入。 */
  const [mode, setMode] = useState<'reject' | 'reason' | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)

  /** 「驳回」不再是 `/` 一步落终态：先展开理由框，`确认驳回` 才真写。 */
  const submitReject = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    /*
     * 一次调用交出去：**「先落状态、再补理由」的次序属于后端契约，不属于这条决策**。
     * 原先在这里写两次（`onSetStatus` + `onSetRejectReason`），一旦后端支持把理由并进状态写，
     * 就得同时改组件和调用方；改成 `onReject` 这一个语义动作后，合并只发生在调用方那一处。
     */
    await onReject(d.id, draft.trim())
    setBusy(false)
    setMode(null)
    setDraft('')
  }

  const submitReason = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    /* 清空输入 = 撤回理由（回到「用户未说明」）；不写空串进数据。 */
    await onSetRejectReason(d.id, draft.trim())
    setBusy(false)
    setMode(null)
    setDraft('')
  }

  return (
    <li
      className={`bd__dec${status === 'superseded' ? ' is-superseded' : ''}${
        status === 'rejected' ? ' is-rejected' : ''
      }`}
    >
      {/* 决策头**只有「标题 + 状态徽标」两样东西**，任何按钮都不许挂进来。
          曾经把状态操作也摆在这一行右侧，结果是「已驳回」条目（徽标 + 重新考虑 + 补充/修改理由
          ≈ 260px）把标题可用宽度从 520 压到 250，两条结论都被挤成两行（截图实证）。
          按钮现在单独一行放在理由之后，见下面 `.bd__decactrow`。 */}
      <div className="bd__dechd">
        <span className="bd__decconcl">
          <ConclusionText text={d.conclusion} />
        </span>
        <DecisionStatusBadge status={status} />
      </div>
      {/* 被否掉的方案：**空白也算空**——后端可能给 `rejected: ''` 或纯空白，
          真值判断会让它渲染成一行只有「否掉了」标签、内容为空的错位行（截图 bug）。
          这里按 `trim()` 判空，空/纯空白一律不渲染。
          `rejected` 条目**不画这一行**：它讲的是「这条提议当初没选的替代方案」，
          配在「这条提议被否了」上读起来是拧的。 */}
      {status !== 'rejected' && d.rejected?.trim() && (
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
      {status === 'rejected' ? (
        <>
          {/* 两行：这句是 **AI 当初的提议理由**（原样保留）。 */}
          <div
            className="bd__decreason"
            aria-label={fill(t('cf.board.decisionFieldValue'), {
              field: t('cf.board.decisionProposeReasonLabel'),
              value: d.reason
            })}
          >
            <span className="bd__declabel">{t('cf.board.decisionProposeReasonLabel')}</span>
            <span>{d.reason}</span>
          </div>
          {/* 这一行是**人写的驳回理由**，缺失时说「用户未说明理由」——不伪造一句理由。
              编辑态整行换成 `ReasonEditor`（它自带行壳与「取消/完成」），展示态才是一行文本。 */}
          {!readOnly && mode === 'reason' ? (
            <ReasonEditor
              value={draft}
              busy={busy}
              submitText={t('cf.board.descDone')}
              onChange={setDraft}
              onCancel={() => {
                setMode(null)
                setDraft('')
              }}
              onSubmit={() => void submitReason()}
            />
          ) : (
            <div className="bd__decreason bd__decreason--reject">
              <span className="bd__declabel">{t('cf.board.decisionRejectReasonLabel')}</span>
              <span className="bd__decrejectreason">
                {d.rejectReason?.trim() ? d.rejectReason : t('cf.board.decisionNoRejectReason')}
              </span>
            </div>
          )}
        </>
      ) : (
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
      )}
      {/* 驳回当场填的理由框：与「补充理由」同一个就地开关，只是入口不同。 */}
      {!readOnly && status === 'proposed' && mode === 'reject' && (
        <ReasonEditor
          value={draft}
          busy={busy}
          submitText={t('cf.board.decisionRejectConfirm')}
          onChange={setDraft}
          onCancel={() => {
            setMode(null)
            setDraft('')
          }}
          onSubmit={() => void submitReject()}
        />
      )}
      {/* 状态操作（确认 / 否掉 / 恢复 / 重新考虑）**单独一行、靠右**，位置在理由/输入框之后、
          元信息（模块、层级）之前——与 `.autotaskcard__cfoot` 那类卡片的底部动作行同一个语汇。
          换到这里的唯一原因是**宽度**：挂在标题行右侧时，「已驳回」的两颗按钮 + 徽标吃掉 260px，
          标题只剩 250px，一行读不完（截图）；挪下来后标题拿回整个 520 阅读栏。
          展开输入框时整行藏起来：输入框自带「取消 / 确认驳回」，两对按钮并排会出现两颗含义不同的「确认」
          （会话里的 D 卡「驳回」也是这条规则）。 */}
      {!readOnly && mode === null && (
        <div className="bd__decactrow">
          <div className="bd__decacts">
            {status === 'proposed' && (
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
                  onClick={() => {
                    setDraft(d.rejectReason ?? '')
                    setMode('reject')
                  }}
                >
                  {t('cf.board.decisionReject')}
                </button>
              </>
            )}
            {/* `confirmed` 不给「否掉」：否掉一条已确认的必然要求「被谁取代」，而界面没有
                新增决策的入口，人构造不出取代者——这是本期明确不做的推翻，不是漏了按钮。 */}
            {status === 'rejected' && (
              <>
                <button
                  className="btn btn--sm btn--ghost"
                  type="button"
                  onClick={() => void onSetStatus(d.id, 'proposed')}
                >
                  {t('cf.board.decisionReconsider')}
                </button>
                <button
                  className="btn btn--sm btn--ghost"
                  type="button"
                  onClick={() => {
                    setDraft(d.rejectReason ?? '')
                    setMode('reason')
                  }}
                >
                  {t('cf.board.decisionRejectReasonEdit')}
                </button>
              </>
            )}
            {status === 'superseded' && (
              <button
                className="btn btn--sm btn--ghost"
                type="button"
                onClick={() => void onSetStatus(d.id, 'confirmed')}
              >
                {t('cf.board.decisionRestore')}
              </button>
            )}
          </div>
        </div>
      )}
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
  )
}

/** 决策区块。没有决策时**整块返回 `null`**（连标题一起不出现）。
 *
 * ## 为什么没有「新建决策」的人工表单
 *
 * 第一阶段的目标是「看板 = 事实源 + 留痕，人只确认」。数据支撑是用户统计的 394 条原话里
 * ≤15 字占 11.4%（「继续」「开工」「修」「删」）——**人不会专门打开需求页面去填多字段表单**。
 *
 * 决策的产生路径是：**AI 提候选（`proposed`）→ 人裁决（确认 / 驳回 / 重新考虑 / 恢复）**。
 * 所以这里只留裁决按钮，人工新建表单整个删掉（不是隐藏、不是置灰）。
 */
export function BoardDecisionBlock({
  decisions,
  onSetStatus,
  onSetStage,
  onSetRejectReason,
  onReject,
  rollback,
  onRollback,
  readOnly = false
}: {
  decisions: BoardDecision[]
  onSetStatus: (decisionId: string, status: BoardDecision['status']) => Promise<void>
  /** 改层级。**必须能改**：界面不新增决策了，但 AI 提的候选要能被人修正层级，
      否则退回建议在界面上永远触发不了（`detail` 不回退）。 */
  onSetStage: (decisionId: string, stage: BoardDecision['stage']) => Promise<void>
  onSetRejectReason: RejectHandler
  onReject: RejectHandler
  /**
   * 退回建议。`null` 表示不提示（没有失效决策 / 全是细节级 / 已经退到位）。
   * 由调用方用 `rollbackSuggestionFor` 算好传进来——这里是纯展示 + 触发。
   */
  rollback: { target: BoardColumn; decisions: BoardDecision[] } | null
  /** 按建议退回：换列 + 写依据。 */
  onRollback: () => Promise<void>
  /**
   * 只读态：`true` 时隐藏所有写操作（退回按钮、层级切换、确认/驳回/恢复/补理由），
   * 只展示决策结论、否掉方案、理由、驳回理由、状态徽标、模块与决定人。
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
            <DecisionItem
              key={d.id}
              d={d}
              readOnly={readOnly}
              onSetStatus={onSetStatus}
              onSetStage={onSetStage}
              onSetRejectReason={onSetRejectReason}
              onReject={onReject}
            />
          ))}
        </ul>
      )}
    </section>
  )
}
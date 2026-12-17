/**
 * 卡详情的「决策」区块：列表 + 状态筛选 + 状态切换。
 *
 * ## 为什么单独一个文件
 *
 * `BoardCardDetail.tsx` 在 W2 之前已经接近 800 行（AGENTS.md 的硬线）。决策这一块
 * 自带四态、筛选、两段可折叠内容和 20 来条文案，塞回主文件会让它一次越过上限。
 *
 * ## 一条决策的四层（自上而下）
 *
 * ```
 * ▎结论（14px/600）                        [待确认]   ← 左侧 2px 状态色轨
 * ▎主体正文（13px）                                   ← 按状态选：reason / rejectReason
 * ▎[模块短名]
 * ▎▸ 未采用此方案                                     ← 折叠，默认收起
 * ▎    未采用的替代方案 + 范围/层级
 * ▎                                    [确认] [驳回]
 * ```
 *
 * **左侧色轨是「状态」的随手可辨标记，四态四色**：待确认＝主题色（accent）、已确认＝成功色
 * （success）、已驳回＝警示色（danger）、已失效＝灰（border-strong）。**四色都必须不同**——
 * 判据断的就是这个。
 *
 * 早期版本让 `confirmed` 既不上轨也不画徽标，理由是「板上多数决策都是它，染色等于满屏噪音」。
 * 这条在真实数据下失效了：用户本机 `board.json` 里 64 条决策**全是 confirmed**，那一页就是
 * 64 条零标识、一模一样的条目——「默认态不抢注意力」变成了「状态丢了」，反而更读不懂。
 * 现在的做法是**给它标记、但把权重压到最低**：色轨用成功色（与待确认的 accent 同强度地细，
 * 但绿比紫「轻」），徽标只染文字与边框、**不铺淡底**（待确认才铺）。
 *
 * ## 三个「别再混回去」的形状
 *
 * 1. **删除线只给「已失效」**。`superseded` 是「定过、后来被另一条推翻」，划掉读着对；
 *    `rejected` 是「从没定过、提议当场被否」，**它根本没被写进结论**，划掉等于说
 *    「这句话曾经成立过」——旧版两者共用删除线，用户看不出哪条真被否决（截图反馈 ①）。
 *    已驳回现在用 `✕` + 降灰表示「这条没被采纳」，不划。
 * 2. **「未采用此方案」不许挡在理由前面**。它说的是「这条决策采纳的方案之外还否掉了什么」，
 *    不是「这条决策为什么被否」。旧版把它排在理由上方，被误读成否决原因（截图反馈 ②），
 *    现在下沉进折叠区、排在正文之后。
 * 3. **主体正文按状态选**：`rejected` 要显示的是**人写的驳回理由**（`rejectReason`），
 *    不是 AI 当初的提议理由；其余三态显示 `reason`。提议理由在已驳回条目里移进折叠区，
 *    原样保留、不丢。
 *
 * `rejected` 与 `superseded` 是两种东西，别合并：
 * - `superseded`（已失效）：**定过**，后来被另一条决策推翻，必须能说出「被谁取代」。
 * - `rejected`（已驳回）：**从没定过**，提议当场就被否，可以「重新考虑」回 `proposed`。
 */
import { Fragment, useState } from 'react'
import { TriangleAlert, ChevronRight } from 'lucide-react'
import type { BoardColumn, BoardDecision } from '../../../shared/board-protocol'
import { absoluteTime, COLUMN_LABEL_KEY, formatDate } from './board-shared'
import { useI18n } from '../i18n/i18n'
import { fill, SortSeg } from './shell-common'

/**
 * 长正文的折叠阈值，**按字符数**（不是行数）。
 *
 * 为什么按字符：行数取决于容器宽度，同一段话在宽窗里 2 行、窄窗里 4 行——
 * 用行数判定会让「同一条决策」在不同宽度下时而有折叠按钮时而没有，看着像 bug。
 * 240 个汉字在 520px 阅读栏里约 5 行，截到 3 行才开始真的藏住东西。
 */
const LONG_TEXT_CHARS = 240
/** 「被『XX』取代」里引用的结论最多留几个字。 */
const SUPERSEDE_QUOTE_CHARS = 18
/** 主行展示的模块短名最多几个字（完整值在 `title` 与折叠区里）。 */
const SCOPE_SHORT_CHARS = 28
/** 取代者候选里结论的兜底上限（**字符数**）。
 *  它只是防止超长结论把 DOM 撑爆的硬上限，不是显示长度：候选行占满整行、允许折两行，
 *  宽栏（1568 视口 ≈ 790px）一行约 63 字，两行能装 120 上下，所以取 120——常见结论
 *  （20~60 字）一行或两行都能看全，不必悬停；真超过两行的由 `-webkit-line-clamp: 2`
 *  收尾加省略号，全文在 `title` 里。**不要再按 24 那种「一行能装多少」去定**：
 *  候选块从两列改单列之后行宽翻倍，按窄栏定的数会把大半结论白白截掉。 */
const SUPERSEDE_PICK_CHARS = 120

/**
 * 按**字符**数长度（`Array.from` 切，中文/emoji 都算 1，`str.length` 会把 emoji 算成 2）。
 */
function charLen(s: string): number {
  return Array.from(s).length
}

/** 超长截断，超出加省略号。 */
function shorten(s: string, max: number): string {
  return charLen(s) <= max ? s : `${Array.from(s).slice(0, max).join('')}…`
}

/**
 * 模块的**短形式**：只留最后一段路径（`main/services/tools.ts` → `tools.ts`）。
 *
 * 主行给个能认出「这条决策落在哪个文件」的标识就够了；完整 scope（有的写得像
 * `apps/desktop/src/main/services/tools.ts runBoardCreate（工作项分支）`，40+ 字）
 * 会在主行折两行，把每条决策撑成一大坨——它现在在折叠区里原样保留。
 */
function shortScope(scope: string): string {
  const parts = scope.split(/[\\/]/).filter(Boolean)
  const base = parts.length > 0 ? parts[parts.length - 1] : scope
  return shorten(base, SCOPE_SHORT_CHARS)
}

/** 决策状态的徽标。四态各有标记：待确认（accent 实心淡底）、已确认（绿，只染字与边、不铺底）、
 * 已失效（灰）、已驳回（红）。**已确认必须有**：真实数据里它常占满整页，没有标记就等于没有状态
 * （用户本机 64 条全是 confirmed）。 */
export function DecisionStatusBadge({ status }: { status: BoardDecision['status'] }): React.JSX.Element {
  const { t } = useI18n()
  if (status === 'proposed') {
    return <span className="cf-badge is-accent bd__decbadge">{t('cf.board.decisionProposed')}</span>
  }
  if (status === 'confirmed') {
    /* 权重压在待确认之下：同色系但**不铺淡底**、字与边都混了中性色（见 board.css
       `.cf-badge.bd__decbadge--confirmed`）。它是「已经定了、不用你动手」，不该比
       「等你确认」还响。 */
    return (
      <span className="cf-badge bd__decbadge bd__decbadge--confirmed">{t('cf.board.decisionConfirmed')}</span>
    )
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
 * 主体正文：一条决策「实际定的是什么」的那段话。
 *
 * 超长时截成 3 行 + 「展开全文」——**必须给展开入口**，否则长理由被永久藏掉一半，
 * 而决策的理由恰恰是要被读的东西。展开状态是条目内局部状态，不记忆（换页签回来重新收起）。
 */
function DecisionBody({ text, muted = false }: { text: string; muted?: boolean }): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const long = charLen(text) >= LONG_TEXT_CHARS
  const clamped = long && !open
  return (
    <div className="bd__decbody">
      <p className={`bd__decbodytext${clamped ? ' is-clamped' : ''}${muted ? ' is-muted' : ''}`}>{text}</p>
      {long && (
        <button
          className="btn btn--sm btn--ghost bd__decbodymore"
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {t(open ? 'cf.board.decisionCollapseText' : 'cf.board.decisionExpandText')}
        </button>
      )}
    </div>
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
  all,
  readOnly,
  onSetStatus,
  onSetStage,
  onSetRejectReason,
  onReject
}: {
  d: BoardDecision
  /** 同卡的其它决策：`superseded` 要靠它在卡内查「被谁取代」，选取代者时也从这里挑。 */
  all: BoardDecision[]
  readOnly: boolean
  /** `replace`：仅「确认带 `replaces` 的候选」时有意义。`true`/省略＝确认即取代；`false`＝「仅采纳新的」。 */
  onSetStatus: (
    decisionId: string,
    status: BoardDecision['status'],
    supersedes?: string,
    replace?: boolean
  ) => Promise<void>
  onSetStage: (decisionId: string, stage: BoardDecision['stage']) => Promise<void>
  onSetRejectReason: RejectHandler
  onReject: RejectHandler
}): React.JSX.Element {
  const { t } = useI18n()
  const status = d.status
  /** 就地开关（与 `RequirementCards.tsx` 里那套一样）：`null` = 不展开任何输入。 */
  const [mode, setMode] = useState<'reject' | 'reason' | 'supersede' | null>(null)
  const [draft, setDraft] = useState('')
  /** 选中的取代者 id。**不预选**：预选错一条再点「确认」是静默改错数据，宁可让「确认」先禁用。 */
  const [superseder, setSuperseder] = useState('')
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

  /**
   * 确认「这条被哪条取代」：状态与取代者**一次写**（`supersedes` 是第 4 个参数）。
   * 分两步会留一个「已失效但没人取代」的窗口，而协议要求 `superseded` 必须带 `supersedes`。
   */
  const submitSupersede = async (): Promise<void> => {
    if (busy || superseder === '') return
    setBusy(true)
    await onSetStatus(d.id, 'superseded', superseder)
    setBusy(false)
    setMode(null)
    setSuperseder('')
  }

  /**
   * 被否掉的替代方案：**空白也算空**——后端可能给 `rejected: ''` 或纯空白，
   * 真值判断会让它渲染成一行只有标签、内容为空的错位行（截图 bug）。
   * `rejected` 状态**不展示它**：它讲的是「这条提议当初没选的替代方案」，
   * 配在「这条提议被否了」上读起来是拧的（真正的原因在主体正文的驳回理由里）。
   */
  const altText = status === 'rejected' ? '' : d.rejected?.trim() ?? ''
  const bodyText = status === 'rejected' ? d.rejectReason?.trim() ?? '' : d.reason
  const bodyMissing = status === 'rejected' && bodyText === ''
  /**
   * 可作取代者的候选：本卡其它决策，**排除自己**，且**只列「待确认 / 已确认」**。
   *
   * 为什么不再四态全列（上一版曾这么写）：「已驳回」是这条方案本身被否定过一次、从没被采纳，
   * 「已失效」则已经在别的取代链上——让它们去取代别人，会造出「一条没被采纳的方案取代了某条
   * 既定结论」这种读不通的链条（协议/主进程对「被取代者」的约束是同一道理，只是方向相反）。
   * 所以这里与主进程的语义对齐：**只有还成立着的决策能当取代者**。
   *
   * 待确认仍然要列：真机上常见「AI 先提新候选、人再把旧结论推翻」，那时新结论还没确认，
   * 拦掉等于逼人先去确认再来推翻。排序只做一件事：**已确认的排前面**（最常被选作取代者），
   * 其余保持原顺序。
   */
  const candidates = all
    .filter((x) => x.id !== d.id && (x.status === 'proposed' || x.status === 'confirmed'))
    .sort((a, b) => Number(a.status !== 'confirmed') - Number(b.status !== 'confirmed'))
  /**
   * 裁决时刻的一句话（「确认于 2026-12-07」）。
   *
   * 三不显示：`proposed`（还没裁决过）、字段缺失（老数据、以及将来没裁决的记录）、
   * 值不是个数（防御脏数据）。**不回落成 `createdAt`**——那是提议时刻，拿它冒充裁决时刻
   * 会让「什么时候被否的」系统性错序，比不显示更糟。
   * 日期格式复用 `formatDate`（`YYYY-MM-DD`，结项/归档同款），不另写一份；悬停给到分钟。
   */
  const decidedAt = d.decidedAt
  /* 收成一个「数或 null」：这样下面 JSX 里 TS 能收窄，不用 `decidedAt ?? 0` 那种假兜底。 */
  const decidedTs =
    status !== 'proposed' && typeof decidedAt === 'number' && Number.isFinite(decidedAt) ? decidedAt : null
  const decidedText =
    decidedTs === null
      ? ''
      : fill(
          t(
            status === 'confirmed'
              ? 'cf.board.decisionDecidedConfirmed'
              : status === 'rejected'
                ? 'cf.board.decisionDecidedRejected'
                : 'cf.board.decisionDecidedSuperseded'
          ),
          { date: formatDate(decidedTs) }
        )
  /**
   * 折叠区的标题：它按「里面装了什么」说话，不写死一句和内容对不上的话。
   *
   * **折叠头不能说「未采用此方案」**。它是孤立短语——下面没有值跟着，紧挨着上一行
   * 已确认的结论与理由，读起来是「这条已确认的决策未被采用」，语义正好反了（用户截图：
   * 两条已确认的决策各挂一个「> 未采用此方案」，像在自我否定）。折叠头只交代体量：
   * 「还考虑过 1 个方案」。**字段标签仍是「未采用此方案」**——那里后面跟着值，
   * 读作「未采用此方案：XXX」，上下文足够。
   *
   * 计数走参数化词条：`rejected` 现在是单个字符串，所以恒为 1；将来改成数组时
   * 只改这里的取值，文案不用动。
   */
  const moreLabel =
    status === 'rejected'
      ? t('cf.board.decisionProposeReasonLabel')
      : altText
        ? fill(t('cf.board.decisionAltCount'), { count: String(1) })
        : t('cf.board.decisionScopeStage')
  /** 已失效要说出「被谁取代」：`supersedes` 存的是**同卡另一条决策的 id**，在卡内查。 */
  const supersededBy =
    status === 'superseded'
      ? (() => {
          const target = d.supersedes ? all.find((x) => x.id === d.supersedes) : undefined
          return target
            ? fill(t('cf.board.decisionSupersededBy'), { conclusion: shorten(target.conclusion, SUPERSEDE_QUOTE_CHARS) })
            : t('cf.board.decisionSupersededUnknown')
        })()
      : ''
  /**
   * 「将取代『旧结论』」——AI 提这条候选时声明要取代同卡哪条（协议 `replaces`，方向与 `supersedes`
   * **相反**：`supersedes` 是「我被谁取代」，`replaces` 是「我要取代谁」）。
   *
   * 为什么渲染在结论下方、按钮上方：它是**确认的后果预告**。确认时主进程在同一事务里把这条升
   * `confirmed`、顺手把旧条标 `superseded`（见 `board-decision.ts` 的 `setDecisionStatus`），
   * 所以「按下去会顶掉哪条」必须在按之前、贴着结论让人看见——塞进默认收起的折叠区等于把后果藏起来。
   *
   * 只在 `proposed` 上有意义：确认那一刻后端会把 `replaces` 清掉，改由旧条的 `supersedes` 反向指回来。
   * 被取代者查不到（老数据 / 已被删）时退化成不带名字的一句，绝不静默不显示。
   */
  const replacesTarget =
    status === 'proposed' && d.replaces ? all.find((x) => x.id === d.replaces) : undefined
  /**
   * 被取代者**还能不能真被取代**：主进程只接受「待确认 / 已确认」作被取代者（已驳回 = 这条方案本身被否过、
   * 已失效 = 已在别的链上，再取代会让链断在半路，`setDecisionStatus` 直接跳过并只清意图）。
   * 所以目标不存在或已不可取代时，**不能**再说「将取代」，否则是在替一次不会发生的写做承诺。
   */
  const replacesApplicable =
    !!replacesTarget && (replacesTarget.status === 'proposed' || replacesTarget.status === 'confirmed')
  /**
   * **详情页这一行故意中性、不带目标状态**（「将取代『旧结论』」，不写「一条已确认/待确认决策」）：
   * 详情页里旧条就在同一张卡的决策列表上，抬头能查到它什么状态；这一行再叠一个状态词，就与
   * 标题行那个「这条决策**自己**的状态」徽标打架——一个「待确认」指自己、一个「已确认」指目标，
   * 目标也是待确认时更是两个同词指两件事。
   *
   * **与会话卡（`ReqDecisionCard` / `DecisionBatchCard`）的块头行刻意不一致**：那边是**快照**，
   * 用户看不到板上的旧条，头行必须自足说出「要顶掉的是一条已确认还是待确认的东西」。
   * 别为了「统一」把状态词搬回这里。
   */
  const replacesLine =
    status === 'proposed' && d.replaces
      ? replacesTarget
        ? fill(
            t(replacesApplicable ? 'cf.board.decisionReplacesLine' : 'cf.board.decisionReplacesStale'),
            { conclusion: shorten(replacesTarget.conclusion, SUPERSEDE_QUOTE_CHARS) }
          )
        : t('cf.board.decisionReplacesUnknown')
      : ''

  return (
    <li className={`bd__dec bd__dec--${status}`}>
      {/* 决策头**只有「结论 + 状态徽标」两样东西**，任何按钮都不许挂进来。
          曾经把状态操作也摆在这一行右侧，结果是「已驳回」条目（徽标 + 重新考虑 + 补充/修改理由
          ≈ 260px）把标题可用宽度从 520 压到 250，两条结论都被挤成两行（截图实证）。
          按钮在最后一行，见下面 `.bd__decactrow`。 */}
      <div className="bd__dechd">
        <span className="bd__decconcl">
          {/* 「已驳回」打 ✕ 而不划删除线：删除线的语义是「这句曾经成立、现在作废」，
              而驳回的决策从没成立过。两者共用删除线正是「看不出哪个真被否决」的根因。 */}
          {status === 'rejected' && (
            <span className="bd__decx" aria-hidden="true">
              ✕
            </span>
          )}
          <ConclusionText text={d.conclusion} />
        </span>
        <DecisionStatusBadge status={status} />
      </div>
      {/* 「将取代『旧结论』」：紧贴结论、在正文与按钮之前——它是确认的后果，不能被折叠区藏起来。
          中性措辞（不带目标状态）的理由见上面 `replacesLine` 的注释。 */}
      {replacesLine && <div className="bd__decreplacesline">{replacesLine}</div>}
      <DecisionBody
        text={bodyMissing ? t('cf.board.decisionNoRejectReason') : bodyText}
        muted={bodyMissing}
      />
      {/* 「补充/修改驳回理由」的就地编辑块。**不放进折叠区**：那里默认收起，
          点开编辑后输入框会藏在收起的面板里（既有判据直接量到「找不到取消按钮」）。
          编辑态是正在发生的事，不该要求用户再展开一层才看得见。 */}
      {!readOnly && mode === 'reason' && (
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
      )}
      {/* 「标记为已失效」的就地选择块：先挑取代者，点「确认失效」才真写。
          **不预选**——预选错一条再点确认是静默改错数据，宁可让确认按钮先禁用。
          候选**全部列在本卡内**：`supersedes` 只存同卡决策 id（协议不校验归属，
          但界面自己能查到的只有本卡，跨卡取代在真机上仍是空的）。

          **单列，不复用 `.bd__decreason`**：那套是「字段名：值」的两列语汇
          （`bd__declabel` 定宽 52px + `bd__decreasonedit` 在右）。候选列表不是某个字段的值，
          而是一整块选择控件——按两列排时左列只有 6 个字的标签，下面四行候选全挤在右列，
          左边空一大块、右边还被压窄（用户原话「感觉左边就空了」）。标签改成小标题独占一行，
          列表拿满整行宽度。 */}
      {!readOnly && mode === 'supersede' && (
        <div className="bd__decsupersedebox">
          <span className="bd__decstagelabel">{t('cf.board.decisionSupersedePick')}</span>
          <span className="bd__decsupersedelist" role="radiogroup" aria-label={t('cf.board.decisionSupersedePick')}>
            {candidates.map((c) => (
              <label
                key={c.id}
                className={`bd__decsupersedeopt${superseder === c.id ? ' is-on' : ''}`}
              >
                <input
                  type="radio"
                  name={`supersede-${d.id}`}
                  checked={superseder === c.id}
                  onChange={() => setSuperseder(c.id)}
                />
                {/* `title` 给全文：`SUPERSEDE_PICK_CHARS` 只是兜底上限，正常长度靠两行折行
                    就能看全，超长的才截断——截断的那部分要能在悬停时读到。 */}
                <span className="bd__decsupersedetext" title={c.conclusion}>
                  {shorten(c.conclusion, SUPERSEDE_PICK_CHARS)}
                </span>
                <DecisionStatusBadge status={c.status} />
              </label>
            ))}
          </span>
          <span className="bd__decacts">
            <button
              className="btn btn--sm btn--ghost"
              type="button"
              disabled={busy}
              onClick={() => {
                setMode(null)
                setSuperseder('')
              }}
            >
              {t('cf.board.descCancel')}
            </button>
            <button
              className="btn btn--sm"
              type="button"
              disabled={busy || superseder === ''}
              onClick={() => void submitSupersede()}
            >
              {t('cf.board.decisionSupersedeConfirm')}
            </button>
          </span>
        </div>
      )}
      {status === 'superseded' && <div className="bd__decsuccline">{supersededBy}</div>}
      {/* 主行只留模块短名：认得出落在哪个文件即可，完整 scope 在折叠区里。
          右侧跟一个裁决时刻（有才显示）——模块名在左、时间在右，扫读时两列各自成线。 */}
      <div className="bd__decsline">
        <span className="bd__decscope bd__decscope--short" title={d.scope}>
          {shortScope(d.scope)}
        </span>
        {decidedTs !== null && (
          <time
            className="bd__decdecided"
            dateTime={new Date(decidedTs).toISOString()}
            title={absoluteTime(decidedTs)}
          >
            {decidedText}
          </time>
        )}
      </div>
      {/* 驳回当场填的理由框：与「补充理由」同一个就地开关，只是入口不同。
          **不放进折叠区**——那样点「驳回」还得先展开一层才看得到输入框。 */}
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
      {/* 折叠区：低频但必须可查的三样——未采用的替代方案、已驳回条目的提议理由、范围与层级。
          用原生 `<details>`：默认收起、键盘可达、不需要自己管展开状态。
          为什么下沉：这三样以前全在主行，一条决策占掉 6 行，6 条决策就是一屏半，
          而人平时只读「结论 + 理由」（用户原话「看的眼花」）。 */}
      <details className="bd__decmore">
        <summary className="bd__decmorehd">
          <ChevronRight size={12} className="bd__decmoreicon" aria-hidden="true" />
          <span>{moreLabel}</span>
        </summary>
        <div className="bd__decmorebody">
          {altText && (
            <div
              className="bd__decrejected"
              /* 字段名与值是两段独立文本，中间只有 CSS 的 6px 间距——
                 `textContent` 会拼成「未采用此方案决策独立成一张表」，读屏也读成一句。
                 整行给一个拼好的可读名（冒号走 i18n，不写死标点）。 */
              aria-label={fill(t('cf.board.decisionFieldValue'), {
                field: t('cf.board.decisionRejectedLabel'),
                value: altText
              })}
            >
              <span className="bd__declabel">{t('cf.board.decisionRejectedLabel')}</span>
              <span>{altText}</span>
            </div>
          )}
          {/* 已驳回条目：这句是 **AI 当初的提议理由**，原样保留（主体正文换成人的驳回理由）。 */}
          {status === 'rejected' && (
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
        </div>
      </details>
      {/* 状态操作（确认 / 否决 / 恢复 / 重新考虑）**单独一行、靠右**，放在条目最后——
          与 `.autotaskcard__cfoot` 那类卡片的底部动作行同一个语汇。
          展开输入框时整行藏起来：输入框自带「取消 / 确认驳回」，两对按钮并排会出现
          两颗含义不同的「确认」（会话里的 D 卡「驳回」也是这条规则）。 */}
      {!readOnly && mode === null && (
        <div className="bd__decactrow">
          <div className="bd__decacts">
            {status === 'proposed' && (
              <>
                {/* 带 `replaces` 且旧条**还能被取代**：三个选项——
                    ①「确认取代」＝确认本条 + 把旧条标失效（`replace: true`，主进程同事务两笔写）；
                    ②「仅采纳新的」＝只确认本条、旧条原样留着（`replace: false`）；
                    ③「驳回」。
                    旧条不存在 / 已驳回 / 已失效时（`replacesApplicable` 为假）只剩普通「确认」：
                    那时没有任何东西会被顶掉，说「取代」反而是假话（上方提示也已换成「已不适用」）。 */}
                <button
                  className="btn btn--sm"
                  type="button"
                  onClick={() => void onSetStatus(d.id, 'confirmed', undefined, true)}
                >
                  {replacesApplicable ? t('cf.board.decisionConfirmReplace') : t('cf.board.decisionConfirm')}
                </button>
                {replacesApplicable && (
                  <button
                    className="btn btn--sm btn--ghost"
                    type="button"
                    onClick={() => void onSetStatus(d.id, 'confirmed', undefined, false)}
                  >
                    {t('cf.board.decisionConfirmKeepNew')}
                  </button>
                )}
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
            {/* `confirmed` 给的是「标记为已失效」而不是「否掉」：否掉一条已确认的必须说清
                「被谁取代」（协议要求 `superseded` 带 `supersedes`），所以按钮先展开候选选择块，
                选完才落状态。**本卡没有别的决策时按钮禁用**且 `title` 说明原因——
                点了才报错是最差的一种。
                已确认的结论因此不需要「否掉」这条流转：它要么被别的决策取代，要么留在原地。

                **入口只开在 `confirmed` 上，这是有意的**：`setDecisionStatus` 只允许「待确认 / 已确认」
                被标失效，已驳回（这条方案本身被否过）和已失效（已在链上）再被取代会让取代链断在半路，
                主进程直接回 `invalid`。所以那两种状态上**没有也不该有**这颗按钮——别为了让动作行
                「看起来齐」而把它挂上去，点了只会拿到一句报错。 */}
            {status === 'confirmed' && (
              <button
                className="btn btn--sm btn--ghost"
                type="button"
                disabled={candidates.length === 0}
                title={candidates.length === 0 ? t('cf.board.decisionSupersedeNone') : undefined}
                onClick={() => {
                  setSuperseder('')
                  setMode('supersede')
                }}
              >
                {t('cf.board.decisionSupersedeAction')}
              </button>
            )}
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
    </li>
  )
}

/** 状态筛选用到的四态 + 「全部」。四态现在都有徽标，筛选标签沿用同一套词条，两处口径一致。 */
type DecisionFilter = 'all' | BoardDecision['status']
const FILTERS: DecisionFilter[] = ['all', 'proposed', 'confirmed', 'rejected', 'superseded']

/**
 * 状态筛选 chips。
 *
 * 什么时候渲染：**决策 ≥3 条**。1~2 条时筛选没有意义——全屏就看得到，
 * 多一行 chips 只会让人以为「这里还有别的东西没显示」。
 *
 * 0 条的档**不出 chip**：`[已驳回 0]` 点了是个空列表，等于给用户挖坑；
 * 计数本身就是「这卡上有没有被驳回的决策」的答案，不需要点进去才知道。
 */
function DecisionFilterBar({
  decisions,
  filter,
  onChange
}: {
  decisions: BoardDecision[]
  filter: DecisionFilter
  onChange: (f: DecisionFilter) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (decisions.length < 3) return null
  const label = (f: DecisionFilter): string =>
    f === 'all'
      ? t('cf.board.decisionFilterAll')
      : f === 'proposed'
        ? t('cf.board.decisionProposed')
        : f === 'confirmed'
          ? t('cf.board.decisionConfirmed')
          : f === 'rejected'
            ? t('cf.board.decisionStatusRejected')
            : t('cf.board.decisionSuperseded')
  return (
    <div className="cf-seg bd__decfilter" role="radiogroup" aria-label={t('cf.board.decisionFilterLabel')}>
      {FILTERS.map((f) => {
        const n = f === 'all' ? decisions.length : decisions.filter((d) => d.status === f).length
        if (f !== 'all' && n === 0) return null
        return (
          <button
            key={f}
            type="button"
            role="radio"
            aria-checked={filter === f}
            className={`cf-seg__opt bd__decfilter__opt${filter === f ? ' is-on' : ''}`}
            onClick={() => onChange(f)}
          >
            {label(f)}
            <span className="bd__decfilter__n">{n}</span>
          </button>
        )
      })}
    </div>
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
  headNote,
  decisions,
  onSetStatus,
  onSetStage,
  onSetRejectReason,
  onReject,
  rollback,
  onRollback,
  readOnly = false
}: {
  /** 标题词右边的「最近操作时间」小标签（由 `BoardCardDetail.blockNoteFor` 产出；本组件不判时间）。 */
  headNote?: React.ReactNode
  decisions: BoardDecision[]
  /** 改状态。第 4 个 `replace` 只在「确认带 `replaces` 的候选」时有意义（`false`＝仅采纳新的）。 */
  onSetStatus: (
    decisionId: string,
    status: BoardDecision['status'],
    supersedes?: string,
    replace?: boolean
  ) => Promise<void>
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
   * 只展示决策结论、正文、未采用的替代方案、状态徽标、模块与层级。
   * 用于归档（已结项 / 回收站）卡详情——回看决策内容，不改裁决。
   */
  readOnly?: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [rollingBack, setRollingBack] = useState(false)
  const [filter, setFilter] = useState<DecisionFilter>('all')
  /** 排序方向。默认「最新」＝最近裁决的在上（决策区的首要问题是「现在定的是什么」）。
   *  **不按卡持久化**：切卡回到默认，与动态页签同一处理（`BoardCardDetail` 里那处有注释）。 */
  const [newestFirst, setNewestFirst] = useState(true)
  if (decisions.length === 0) return null

  /*
   * 筛选项**派生**，不用 effect 跟：确认/驳回一条之后该状态的条数会归零，
   * 若当前正停在这一档，`shown` 会变成空列表——点一下卡片上什么也没有，像坏了。
   * 归零就退回「全部」，这是一次渲染内算得出来的，不需要状态同步。
   */
  const effective = filter !== 'all' && !decisions.some((d) => d.status === filter) ? 'all' : filter
  /**
   * 排序键：**`decidedAt ?? createdAt`**。
   *
   * 决策区要回答的是「最近**定了**什么」，不是「最近**提了**什么」——一条 12-01 提、
   * 12-08 才确认的决策，应该排在 12-05 提、还挂着的候选前面。
   * 但**不能只用 `decidedAt`**：它是后加的字段，老数据一条都没有，纯用它会让老卡片的
   * 排序全是 `undefined`（`NaN` 比较），顺序变成看引擎脸色的随机结果；待确认的决策本来
   * 也只有提议时刻，`?? createdAt` 正是它的退路。
   * 反过来也不能只用 `createdAt`：那样界面按「确认于 12-08」显示、列表却按提议时刻排，
   * 用户会发现顺序和眼睛看到的时间对不上。
   */
  const sortKey = (d: BoardDecision): number => {
    const at = d.decidedAt
    return typeof at === 'number' && Number.isFinite(at) ? at : d.createdAt
  }
  /* 先筛后排：先把范围缩到要显示的那几条，再排序，别对全量白排一遍。
     `sort` 在原地改数组，`filter` 已经给了新数组，`all` 那支要自己拷一份，否则会改动传进来的 props。 */
  const filtered = effective === 'all' ? decisions : decisions.filter((d) => d.status === effective)
  const shown = [...filtered].sort((a, b) =>
    newestFirst ? sortKey(b) - sortKey(a) : sortKey(a) - sortKey(b)
  )

  return (
    <section className="bd__dsec">
      {/* ── 退回建议（D10/D11）──
          放在标题**上方**：它是要人做决定的一句话，不该压在 6 条决策下面等人滚到底才看见。
          `依据已失效，建议退回 X` + 一个按钮；**点了才真退**，不自动动卡。 */}
      {rollback && !readOnly && (
        <div className="cf-setrow__note--warn bd__rollback">
          <TriangleAlert size={12} />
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
      {/* 标题行：左边「决策 5」、右边「最早 | 最新」——与提交页签同构（`.bd__dsechd--row`）。
          排序**不放**筛选 chips 那一行：chips 是「看哪一档状态」、排序是「按什么顺序看」，
          两类控件挤一行会分不清哪个管什么。
          排序组件用 `shell-common` 的 `SortSeg`（提交列表与一级评论共用同一份，别另写一套）；
          它自带 `cf.board.segOldest` / `segNewest` 词条，不新加文案。 */}
      <div className="bd__dsechd bd__dsechd--row">
        {/* 保留 `<h2>`（其余页签的标题行是 `div > span`，这里没有照抄）：决策区是长页面的
            一个语义分节，读屏靠它跳段。`.bd__dsechdtxt` 只做「把 h2 的默认排版收成容器那一档」。 */}
        <h2 className="bd__dsechdtxt">
          {t('cf.board.decisionSection')}
          <span className="bd__dseccount">{decisions.length}</span>
        </h2>
        {/* 「最近操作时间」**必须在 `<h2>` 外面**。放进 h2 里时它继承 h2 的排版盒，
            实测落在 x=429/y=332，而其它五个页签是 x=414/y=325 —— 同一句话六个页签
            三个位置（用户反馈「多少天没动，位置怎么不同页签位置不同」）。
            放在 `.bd__dsechd` 的直接子层，与提交 / 评论 / 动态三个页签同构。 */}
        {headNote}
        <SortSeg ariaLabel={t('cf.board.activitySortLabel')} newestFirst={newestFirst} onChange={setNewestFirst} />
      </div>
      <DecisionFilterBar decisions={decisions} filter={effective} onChange={setFilter} />
      <ul className="bd__decs">
        {shown.map((d) => (
          <DecisionItem
            key={d.id}
            d={d}
            all={decisions}
            readOnly={readOnly}
            onSetStatus={onSetStatus}
            onSetStage={onSetStage}
            onSetRejectReason={onSetRejectReason}
            onReject={onReject}
          />
        ))}
      </ul>
    </section>
  )
}

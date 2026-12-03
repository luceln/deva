/**
 * 卡详情：**主栏单列滚动，属性在标题下方一行平铺**。
 *
 * ## 为什么是「标题 + 一行属性 + 正文」（不是 tab，也不是右侧栏）
 *
 * 七家里属性放侧栏是常见做法（禅道 / Jira / GitHub），但那是**表格体量**的页面；
 * 这张卡的属性只有 4 个可编辑值 + 1 个只读派生值，用 340px 的整条右栏去装它们，
 * 换来的是主栏被永久压掉三分之一宽度。
 *
 * 现在照 ClickUp 的说法——「Task fields are displayed below the title, above the task description」——
 * 把属性压成**标题正下方一行**：状态 / 优先级 / 标签 / 卡号 / 来源会话，值点开就地改（Notion 的
 * 「Click on the value to edit」）。只读的「停留天数」不放这一行，跟标题同行放右侧
 * （它是派生值，与可编辑属性并列会被当成可改的）。
 *
 * **三条必须守的形状**（都是别家做错过的）：
 * 1. 属性**是一行**，不是纵向五行。Asana 2026-03 改版把字段改成纵向排列，用户抱怨
 *    「scroll past redundant fields in order to get to the task's description」。
 * 2. 属性**就地可改**，不要「点开抽屉才能改」。多一次「开抽屉 → 改 → 关」是净损失。
 * 3. 状态与优先级**同一种视觉**：这里两者都是文字 + 角标，不做一个彩色 pill 一个灰字。
 *
 * ## 主栏结构
 *
 * 描述 → 提交 → 评论，从上往下滚，区块标题 `position: sticky` 吸附。
 *
 * ## 三条落地边界
 *
 * 1. **区块标题 sticky**：长页面靠吸附标题定位，不靠 tab。
 * 2. **空区块整块不渲染**：提交 / 评论没有内容时，**连标题一起不出现**
 *    （照 Jira 的做法）。区块里常常是空的，留着几个「还没有…」的标题
 *    会把页面撑成一堵空墙——实测区块共 465px，其中 324px 是空态。
 *    空掉的那些入口不能跟着消失，统一收在正文末尾的 `.bd__detailfoot` 一条上。
 *    **注意**：控制这条的不是 `.bd__dsec.is-empty` 那种「加个类再收间距」的做法
 *    （那条规则已经删了：光靠类名改不了「标题还在不在」），而是渲染前直接判断有没有内容。
 * 3. **编辑态不能丢**：所有编辑值存在本地 state，`card.id` 变了才重置，同卡内以本地为准。
 *
 * 描述区是富文本（见 `RichText.tsx`），存储仍是 Markdown 纯文本。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, Plus } from 'lucide-react'
import type { BoardColumn } from '../../../shared/board-protocol'
import type { BoardDecision } from '../../../shared/board-protocol'
import { MarkdownWithImages } from './MarkdownWithImages'
import { fill } from './shell-common'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import {
  taskProgress,
  COLUMN_LABEL_KEY,
  daysInColumn,
  activityLabel,
  shortSha,
  rollbackSuggestionFor
} from './board-shared'
import type {
  BoardCardFull,
  BoardPriority,
  BoardCardDetailFields,
  BoardCommitRef,
} from './board-api'
import type {
  BoardVerification,
  BoardVerificationCategory,
  BoardMilestone
} from '../../../shared/board-protocol'
import { boardApi } from './board-api'
import { BoardCardCommits } from './BoardCardCommits'
import { BoardDecisionBlock } from './BoardDecisionBlock'
import { RichText } from './RichText'
import { uploadErrorKey, type UploadError } from './media-upload'
import { BoardCardProps, BoardCardMetrics } from './BoardCardProps'
import { BoardCardTabs, type BoardCardTab } from './BoardCardTabs'
import { BoardCloseoutPanel } from './BoardCloseoutPanel'
import { BoardCommentThread } from './BoardCommentThread'
import { ClaimSessionDialog } from './ClaimSessionDialog'
import { ChildRow } from './BoardCardChildren'
import { childStats } from './BoardCardChildren'

/* 验收结果 → 徽标 class 与文案键。**不造新色**：pass 用 accent、fail 用 danger、
   pending 用中性（`.cf-badge` 默认就是中性）。三者都是既有 token。 */
const VERIFY_BADGE_CLASS: Record<BoardVerification['result'], string> = {
  pass: 'cf-badge is-accent',
  fail: 'cf-badge bd__verifybadge--fail',
  pending: 'cf-badge'
}
const VERIFY_LABEL_KEY: Record<BoardVerification['result'], string> = {
  pass: 'cf.board.verifyPass',
  fail: 'cf.board.verifyFail',
  pending: 'cf.board.verifyPending'
}
/* 验收用例类别 → 固定分组顺序（正例 → 反例 → 回归）+ 小标题文案键。 */
const VERIFY_CATEGORY_ORDER: BoardVerificationCategory[] = ['positive', 'negative', 'regression']
const VERIFY_CATEGORY_LABEL_KEY: Record<BoardVerificationCategory, string> = {
  positive: 'cf.board.verifyCatPositive',
  negative: 'cf.board.verifyCatNegative',
  regression: 'cf.board.verifyCatRegression'
}
/* 里程碑阶段 → 中文节点标签（英文在 i18n 里同键给英文名）。 */
const MILESTONE_STAGE_KEY: Record<BoardMilestone['stage'], string> = {
  clarify: 'cf.board.stageClarify',
  plan: 'cf.board.stagePlan',
  build: 'cf.board.stageBuild',
  cr: 'cf.board.stageCr',
  verify: 'cf.board.stageVerify',
  close: 'cf.board.stageClose'
}

/**
 * 「加里程碑」下拉里给哪些阶段。
 *
 * **`close`（结项）不给**：结项不是一个可以自己计划的节点——它由 `closeout` 这条流程
 * 自己落地，人在这里手填一条「结项」会和真实的结项时刻混起来，之后分不清哪个是真的。
 * 其余五个都是「我要做到什么」的规划节点，人可以拍。
 */
const MILESTONE_ADDS_STAGE: Array<BoardMilestone['stage']> = [
  'clarify',
  'plan',
  'build',
  'cr',
  'verify'
]

export function BoardCardDetail({
  card,
  onBack,
  tab,
  onTabChange,
  onAddComment,
  onResolveComment,
  onDeleteComment,
  onSaveDetail,
  onOpenCommit,
  onOpenSession,
  onChangeColumn,
  onSetDecisionStatus,
  onSetDecisionStage,
  onRollback,
  onClaim,
  onUnclaim,
  onAddMilestone,
  projectName,
  kids,
  onOpenKid,
  backLabel,
  readOnly = false
}: {
  card: BoardCardFull
  onBack: () => void
  /**
   * 当前页签（**受控**）。本组件不持有页签状态 —— 那样要么跨卡串、要么返回时被重置。
   *
   * 值由上层按卡记忆传入（`BoardPane` 的 `Map<cardId, tab>`）：返回同一张卡恢复它上次
   * 停留的页签，打开没看过的卡给默认值「描述」。每张卡各自一份，互不影响 ——
   * 子卡里把页签切到「决策」，返回父卡时父卡仍是它自己离开时的「子项」。
   */
  tab: BoardCardTab
  /** 点了某个页签：上层记进该卡自己的那条记录。 */
  onTabChange: (tab: BoardCardTab) => void
  /**
   * 返回按钮上的字。缺省「返回看板」。
   *
   * 从子卡返回时上层传「返回上级」：这时返回的去处是**父卡的详情**，不是看板，
   * 按钮写「返回看板」会指错方向。文案跟落点走，不让用户点下去才发现去了别处。
   */
  backLabel?: string
  /**
   * 加一条评论。`parentId` 有值 = 回复那条（二级）；空 = 一级。
   *
   * **人写的不做三段校验**（`missingSectionsOf` 只对 AI 生效）：
   * 三段模板是 AI 交报告的约定，人写「这里不对」天生没有那三段。
   */
  onAddComment: (body: string, parentId?: string) => Promise<void>
  /** 标记 / 取消标记一条一级评论已解决。二级不承载解决状态（服务层会拒）。 */
  onResolveComment: (commentId: string, resolved: boolean) => Promise<void>
  /** 删一条评论（**只有人能调**）。删一级会连带删它的回复，条数由服务层回报。 */
  onDeleteComment: (commentId: string) => Promise<void>
  /** 保存详情那组字段（描述 / 步骤 / 附件 / 优先级 / 标签）。 */
  onSaveDetail: (patch: BoardCardDetailFields) => Promise<void>
  /** 点「来自对话」那一行：跳到来源会话。mock 阶段没有真跳转。 */
  onOpenSession: (sessionId: string) => void
  /** 属性行里就地改状态：直接改列（与拖拽走同一条 `setColumn`）。 */
  onChangeColumn: (col: BoardColumn) => void
  /** 点提交条目 → 进提交详情页（看文件改动与针对这次提交的评论）。 */
  onOpenCommit: (commit: BoardCommitRef) => void
  /** 改决策状态（确认 / 否掉）。 */
  onSetDecisionStatus: (decisionId: string, status: BoardDecision['status']) => Promise<void>
  /** 改决策层级（语义 / 范围 / 细节）。退回建议按它分流。 */
  onSetDecisionStage: (decisionId: string, stage: BoardDecision['stage']) => Promise<void>
  /**
   * 按退回建议退回：换列 + 往评论区写一条依据。
   *
   * **不做自动退回**：方案 D10 说这是建议，点了才真退。这条回调只在该出现的那一屏
   * （`rollback` 非空）被调到，具体换哪一列由 `board-shared.ts` 的 `rollbackSuggestionFor` 算。
   */
  onRollback: (suggestion: { target: BoardColumn; decisions: BoardDecision[] }) => Promise<void>
  /**
   * 人工指派认领会话（返回错误文案；`null` = 成功）。
   *
   * 为什么是「弹层在这里挂」：认领弹层是页面级的（换卡要关掉），
   * `BoardCardProps` 只负责触发；弹层的开关状态由本组件连同当前卡一起管。
   */
  onClaim: (sessionId: string, sessionName: string) => Promise<string | null>
  /**
   * 这张卡下面的子卡（按 childOrder 已排好）。
   *
   * **由上层传，本组件不自己查**：一切写操作与卡列表都在 `BoardPane` 手里
   * （它维护广播覆盖的那套状态机）。这里再查一次就会出现两份卡片副本。
   */
  kids: BoardCardFull[]
  /** 点子卡 → 进那块子卡的详情。 */
  onOpenKid: (id: string) => void
  /** 这张卡所属项目的显示名。多项目后必须显示 —— `seq` 按项目独立编号，
   *  只写 `#7` 无法判断是哪个项目的 7 号。空串 = 上层没给（单项目态）。 */
  projectName?: string
  /**
   * 撤回某个会话的认领。**重复撤回返回 `not-found`，实现方要提示用户**——
   * 点了按钮什么都没发生，用户会以为坏了。由 `BoardPane` 处理并刷新。
   */
  onUnclaim: (sessionId: string) => Promise<void>
  /**
   * 只读 / 归档态。`true` 时**隐藏所有写操作**（状态选择、优先级、标签编辑、认领、评论编辑、
   * 决策裁决、移到回收站），只保留阅读。
   *
   * 用于从「已结项 / 回收站」点开的详情：这两种卡已离开看板流程，改动它们没有意义
   * （已结项卡回看板要「重新打开」，回收站卡要「恢复」——都由归档页的按钮负责），
   * 若在这里还能编辑，等于绕过归档流程直接改一张「不该出现在看板里」的卡。
   * 描述 / 子项 / 决策 / 提交 / 评论**照常展示**——用户点开就是要看这些内容。
   */
  readOnly?: boolean
  /**
   * 加一条里程碑（「动态」页签）。
   *
   * **为什么这个字段归人**：里程碑记的是「哪天要做到什么」，是**规划**；而验收记录的是
   * 「跑过了、结果如何」，是**执行结果**。规划由人拍、执行由 AI 报，这两类不混。
   *
   * 不传 = 不渲染「加里程碑」入口（归档只读态就这样）。
   */
  onAddMilestone?: (input: { stage: string; title: string; detail?: string }) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  /** 指派弹层开关。跟着这张卡走：换卡时由 `card.id` 变化自动关掉（见下面的 effect）。 */
  const [claimOpen, setClaimOpen] = useState(false)
  useEffect(() => setClaimOpen(false), [card.id])

  /* 动态时间线的排序方向。默认正序（最早在上）。**不按卡持久化**——切卡回到默认，
     这是「我现在想怎么看」，不是这张卡的属性。 */
  const [activityNewestFirst, setActivityNewestFirst] = useState(false)
  /* 加里程碑：输入行开着吗。**按卡重置**（换卡自动关，与 `claimOpen` 同款）——
     这是「正在给这张卡加东西」，不是跨卡的偏好。 */
  const [msAdding, setMsAdding] = useState(false)
  const [msTitle, setMsTitle] = useState('')
  const [msDetail, setMsDetail] = useState('')
  const [msStage, setMsStage] = useState<BoardMilestone['stage']>('plan')
  const [msBusy, setMsBusy] = useState(false)
  useEffect(() => {
    setMsAdding(false)
    setMsTitle('')
    setMsDetail('')
    setMsStage('plan')
  }, [card.id])
  const msClose = (): void => {
    setMsAdding(false)
    setMsTitle('')
    setMsDetail('')
    setMsStage('plan')
  }
  async function msSubmit(): Promise<void> {
    const title = msTitle.trim()
    if (!title) {
      /* 空标题不提交，也不静默什么都不做（用户会以为按钮坏了）。 */
      toast.show({ variant: 'warning', message: t('cf.board.activityAddEmpty') })
      return
    }
    if (!onAddMilestone) return
    setMsBusy(true)
    try {
      await onAddMilestone({ stage: msStage, title, ...(msDetail.trim() ? { detail: msDetail.trim() } : {}) })
      msClose()
    } finally {
      setMsBusy(false)
    }
  }
  /* 验收页：哪些用例的历史展开了（存 id）。默认全折叠——旧 fail 只在展开时看得到、不冒头。 */
  const [verifyOpenHistory, setVerifyOpenHistory] = useState<Set<string>>(() => new Set())
  const toggleVerifyHistory = (id: string): void =>
    setVerifyOpenHistory((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const [draft, setDraft] = useState('')
  const [blocked, setBlocked] = useState<string[]>([])
  /** 空输入框被拦：与「缺某几段」是两种提示，分开存。 */
  const [emptyWarn, setEmptyWarn] = useState(false)
  /* ── 详情字段的本地编辑态 ──
   * 与 `card` 分开存：`card` 是服务端快照，改一个字就整表重拉会让输入框跳光标。
   * 「卡换了」才重置（见下面那个 effect），同一张卡内以本地为准。 */
  const [description, setDescription] = useState(card.description ?? '')
  const [tags, setTags] = useState<string[]>(card.tags ?? [])
  const [tagInput, setTagInput] = useState('')
  const [priority, setPriority] = useState<BoardPriority | undefined>(card.priority)
  /* 关联的提交。与 `card.commits` 分开存：手动补一条不必等整表重拉。
     `commitsRef` 供连续操作读最新值（与 steps/tags 那几条 ref 同一个理由）。 */
  const [commits, setCommits] = useState<BoardCommitRef[]>(card.commits ?? [])

  /* 四个「最新值」ref。连点多个删除 / 勾选时，各次点击的回调都读同一次批处理前的 state，
     后写覆盖前写，会丢改动；读 ref 拿到的永远是最新值。
     **不能**改成在 setState 的 updater 里发写盘请求——那会在 render 阶段改到别的组件，
     React 会报「Cannot update a component while rendering a different component」（实测踩到）。 */
  const tagsRef = useRef(tags)
  const priorityRef = useRef(priority)
  const commitsRef = useRef(commits)
  tagsRef.current = tags
  priorityRef.current = priority
  commitsRef.current = commits

  /* 卡换了（点了另一张卡进来）就重置编辑器，否则会拿上一张卡的内容去覆盖。
     `card.id` 是唯一稳定的判据；用 title 之类会在同名校验上出错。 */
  useEffect(() => {
    setDraft('')
    setBlocked([])
    setEmptyWarn(false)
    setDescription(card.description ?? '')
    setTags(card.tags ?? [])
    setTagInput('')
    setPriority(card.priority)
    setCommits(card.commits ?? [])
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在换卡时重置
  }, [card.id])

  /* 描述正文里的任务进度；`null` = 没有任务列表，标题旁不显示计数。 */
  const progress = taskProgress(description)

  /* 描述编辑态的外层节点：失焦判定要用（判 `relatedTarget` 是否还在这一块里）。 */
  const descBoxRef = useRef<HTMLDivElement | null>(null)

  const [descEditing, setDescEditing] = useState(false)
  const [commentEditing, setCommentEditing] = useState(false)
  /* 决策列表：`card.decisions` 是快照，但确认 / 否掉之后要立刻看到新状态，
     所以走本地覆盖。`card` 换了才重置（与描述/标签那几个 state 同一个理由）。 */
  const [decisions, setDecisions] = useState<BoardDecision[]>(card.decisions ?? [])

  /**
   * 退回建议：**取退得最远的那条失效决策**（规则在 `board-shared.ts` 的
   * `rollbackSuggestionFor`，那里有完整的取舍说明）。
   *
   * 用 `decisions`（本地覆盖）而不是 `card.decisions`：刚点完「否掉」时快照还没回来，
   * 用快照会让提示晚一拍才出现。
   */
  const rollback = useMemo(
    () => rollbackSuggestionFor(decisions, card.column),
    [decisions, card.column]
  )

  /* 卡换了就退回全只读：接着上一张卡的编辑态会让用户一点进来就是输入框。 */
  useEffect(() => {
    setDescEditing(false)
    setCommentEditing(false)
    setDecisions(card.decisions ?? [])
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在换卡时重置
  }, [card.id])

  /* 同一张卡收到新快照（写入后刷新 / 广播）时跟着更新决策列表。
     只在 `card.id` 相同、但内容变了的情况下同步——换卡的情况上面那条已经处理。 */
  useEffect(() => {
    setDecisions(card.decisions ?? [])
  }, [card.decisions])

  /** 描述存盘：只在与服务端快照不同的时候写，避免点进点出也发一次。 */
  function saveDescription(): void {
    if (description === (card.description ?? '')) return
    void saveDetail({ description }).catch(() => {
      toast.show({ variant: 'error', message: t('cf.board.detailSaveFailed') })
    })
  }

  /** 离开描述编辑态：先存再退回只读。`Esc` / 失焦 / `Ctrl+Enter` / 「完成」都走这里。 */
  function leaveDescription(): void {
    descEditingRef.current = false
    saveDescription()
    setDescEditing(false)
  }

  /* 进编辑前的描述快照：「取消」用它把改动整段丢弃（含本轮 onChange 已经写进 state 的部分）。
     每次进编辑都重拍一次，避免沿用上一轮的值。 */
  const descBeforeEditRef = useRef<string>('')
  /**
   * 「当前是否在编辑」的同步标记（ref 而非 state）。
   *
   * 为什么必须有它：`onChange` 是 Lexical 在 `editor.update` 后回调的，**可能滞后一个 microtask**。
   * 点「取消」时 state 已经翻回只读、编辑器随即卸载，但那次排队的 `editor.update` 仍会跑一遍
   * 并把「编辑中的全文」交给 `onChange` → `setDescription`，于是刚被丢弃的改动又写回 state
   * （实测：取消后只读区仍带着刚打的字）。
   * 用 state 判不行——回调里读到的是旧闭包里的 `descEditing === true`；ref 是同步的。
   */
  const descEditingRef = useRef(false)
  function enterDescEdit(): void {
    descBeforeEditRef.current = description
    descEditingRef.current = true
    setDescEditing(true)
  }
  /** 取消编辑：把描述恢复到进编辑前，退回只读（**不存盘**）。 */
  function cancelDescription(): void {
    descEditingRef.current = false
    setDescription(descBeforeEditRef.current)
    setDescEditing(false)
  }

  async function submitComment(): Promise<void> {
    /* 空输入框单独提示：用户还没开始写，这时候列出三个段标题是噪音。 */
    if (!draft.trim()) {
      setBlocked([])
      setEmptyWarn(true)
      return
    }
    setEmptyWarn(false)
    /* **不再做三段校验。** 那是 AI 交报告的约定，人写「这里不对」天生没有那三段；
       改前实测：人写一句就被橙色「这份评论缺一段：事实源读取、关键发现、待确认口径」拦住。
       现在 AI 写的评论由 `missingSectionsOf` 在**渲染时**标出缺段（那是读者看的提示，
       不是写入的闸门）——写入侧对人一律放行。 */
    setBlocked([])
    await onAddComment(draft)
    setDraft('')
    /* 提交成功就收起输入框（回到只读态：评论已在列表里了）。 */
    setCommentEditing(false)
  }

  /* 详情字段是「改了就存」，不做保存按钮：这些是卡片自己的说明，
     用户不会记得「我刚才改的描述存了没」。优先级/标签都是单击即生效。
     描述用失焦保存，避免每敲一个字打一次写。 */
  async function saveDetail(patch: BoardCardDetailFields): Promise<void> {
    await onSaveDetail(patch)
  }

  /* 详情字段的写盘走这里：**先算新值再单独发**，不塞进 setState 的 updater。
   塞进 updater 会在 render 阶段触发 `onSaveDetail` → 上级 `reload()` → 报
   「Cannot update a component while rendering a different component」（实测踩到）。 */
  function commitTags(next: string[]): void {
    setTags(next)
    void saveDetail({ tags: next })
  }

  /** 批量加标签：按分隔符（英文/中文逗号、分号、顿号、换行）拆分，逐条 trim、去空、与已有去重。
   *  单个 Enter 也是走这里（`raw` 无分隔符 → 就一个）。空/全重复则不发请求。 */
  function addTags(raw: string): void {
    setTagInput('')
    const parts = raw
      .split(/[,，;；、\n\r]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!parts.length) return
    const prev = tagsRef.current
    const next = [...prev]
    for (const p of parts) if (!next.includes(p)) next.push(p)
    if (next.length === prev.length) return // 全是重复，不落盘
    commitTags(next)
  }

  function removeTag(tag: string): void {
    commitTags(tagsRef.current.filter((x) => x !== tag))
  }

  function pickPriority(p: BoardPriority): void {
    /* 再点一次同一个优先级 = 取消（三档之外还有「没定」这一态）。 */
    const next = priorityRef.current === p ? undefined : p
    setPriority(next)
    void saveDetail({ priority: next })
  }

  /* 图片插入失败（类型不对 / 太大 / 上传失败）统一提示：正文插图由 `RichText` 负责，
     这里只接「报错」这一件事（成功不回调，图已经进正文了）。
     错误码到文案的映射放在这一层：`media-upload` 是纯模块拿不到 i18n。 */
  const onImageError = useCallback(
    (error: UploadError) => {
      toast.show({ variant: 'error', message: t(uploadErrorKey(error)) })
    },
    [toast, t]
  )

  /* 停滞天数：**只看换列**（理由见 board-shared 的 `daysInColumn`）。 */
  const staleDays = daysInColumn(card, Date.now())
  /* 最近活动：任何写入都刷新。与停滞是**两个数**（方案 D9），详情页两个都要显示。 */
  const activityAt = activityLabel(card.updatedAt, t)

  /* ── 指标卡四个只读数 ──
   * 子项完成用 `childStats`（done + dropped，未搁置才算），与子项页签计数同一口径；
   * 决策取**待确认 / 总数**（待确认=需要人拍板的，是本产品最该被看见的量）；
   * 提交取条数。全都从已有数据算，不额外拉取。 */
  const kidStats = childStats(kids)
  const decisionsPending = decisions.filter((d) => d.status === 'proposed').length

  /* 验收 / 动态（留痕面）：AI 写入，界面只读。缺省按空数组——旧卡没有这两个字段。 */
  const verifications: BoardVerification[] = card.verifications ?? []
  const milestones: BoardMilestone[] = card.milestones ?? []

  /* ── 四个页签面板 ──────────────────────────────────────
   * 每个面板是一个具名函数，不是内联 JSX 块：
   * `BoardCardTabs` 一次只渲染当前页签，传函数进去才不会把四块都构造一遍。
   * 函数定义在组件内部（不是模块级）——它们要读一堆本组件状态（编辑态、草稿、乐观更新）。 */

  /** 2. 子项：这张卡拆成了什么。
   *
   * 三种「没有」用三句不同的话说清，不混成一句：
   * - **子卡自己**：不许再往下拆（M5 只一层）—— 不能说成「还没拆」，那会让人以为可以加；
   * - **父卡但没子卡**：还没拆，给空态；
   * - **父卡且全废弃**：显示计数（`0/3 做完，3 已废弃`），列表照常渲染 —— 看得见比藏起来好。
   */
  function renderKids(): React.ReactNode {
    const isChildCard = Boolean(card.parentId)
    const stats = childStats(kids)
    return (
      <section className="bd__dsec">
        <h2 className="bd__dsechd">
          {t('cf.board.kidsTab')}
          {kids.length > 0 && (
            <span className="bd__meta bd__stepcount">
              {stats.settled}/{stats.total}
            </span>
          )}
        </h2>
        {isChildCard ? (
          <div className="cf-empty">{t('cf.board.kidsIsChild')}</div>
        ) : kids.length === 0 ? (
          <div className="cf-empty">{t('cf.board.kidsEmpty')}</div>
        ) : (
          <>
            {/* 复用卡面的子卡行（`ChildRow`）：形状语言与状态词只写一份，
                两处各写一套迟早分叉（06 组件的口径）。详情页比卡面宽，所以
                用 `--page` 变体把 max-height 放开，让整列显出来。 */}
            <div className="bd__kidlist bd__kidlist--page">
              {kids.map((k) => (
                <ChildRow key={k.id} card={k} onOpen={onOpenKid} />
              ))}
            </div>
          </>
        )}
      </section>
    )
  }

  /** 2. 描述：**默认只读渲染**，点一下才进编辑态（Linear / Notion 的「点哪改哪」）。 */
  function renderDescription(): React.ReactNode {
    return (
      <section className="bd__dsec">
        <h2 className="bd__dsechd">
          {t('cf.board.fieldDescription')}
          {/* 任务进度（`2/5`）：从描述正文里的 `- [ ]` 解析。
              **没有任务列表就不渲染**——不要出现 `0/0`，那是在宣告「一个都没有」。 */}
          {progress && (
            <span className="bd__meta bd__stepcount">
              {progress.done}/{progress.total}
            </span>
          )}
        </h2>
        {descEditing ? (
              /* 编辑态外壳：可见边框 + 聚焦主题色光圈（照 `.cf-input:focus` 同一组变量），
                 顶部常驻工具栏 + 底部「取消 / 完成」。
                 `onBlur` 判「焦点真的离开这一整块」——离开就保存退回只读；
                 点工具栏 / 完成 / 取消按钮时 `relatedTarget` 仍在本块内，不触发。
                 富文本的浮层与下拉是 portal 到 body 的，`contains` 判不出来，单独放行。 */
              <div
                className="bd__fieldshell is-editing"
                ref={descBoxRef}
                onBlur={(e) => {
                  const next = e.relatedTarget as Node | null
                  if (next && descBoxRef.current?.contains(next)) return
                  if (next instanceof Element && next.closest('.cf-rich__toolbar, .select-menu')) return
                  leaveDescription()
                }}
              >
                <RichText
                  value={description}
                  resetKey={card.id}
                  name="description"
                  className="bd__descedit"
                  placeholder={t('cf.board.descriptionPlaceholder')}
                  onChange={(md) => {
                    /* 已退出编辑态（刚点取消 / 完成）时丢掉迟到的回调，否则会把丢弃的改动写回去。 */
                    if (!descEditingRef.current) return
                    setDescription(md)
                  }}
                  /* `Ctrl/Cmd + Enter` = 存并**退出编辑态**（不是提交评论）。
                     `Esc` 同义：失焦与 `Esc` 都落到 `leaveDescription`（存 + 退回只读）。 */
                  onSubmit={leaveDescription}
                  onEscape={leaveDescription}
                  onImageError={onImageError}
                  autoFocus
                  /* 常驻工具栏：描述编辑态有明确容器，工具栏固定在框内顶部（原型 B）。 */
                  inlineToolbar
                />
                <div className="bd__descfoot">
                  <button
                    className="btn btn--sm btn--ghost"
                    type="button"
                    onClick={cancelDescription}
                  >
                    {t('cf.board.descCancel')}
                  </button>
                  <button className="btn btn--sm btn--primary" type="button" onClick={leaveDescription}>
                    {t('cf.board.descDone')}
                  </button>
                </div>
              </div>
            ) : (
              /* 只读态：渲染 Markdown，不挂编辑器（也不出现 `[contenteditable]`）。 */
              <div
                className="bd__editwrap bd__readonly"
                role={readOnly ? undefined : 'button'}
                tabIndex={readOnly ? undefined : 0}
                title={readOnly ? undefined : t('cf.board.editHint')}
                /* **双击**进编辑，不是单击。
                 *
                 * 单击进编辑的问题是：想选中一段字复制，按下鼠标的那一刻就切成了编辑器
                 * （`onMouseDown` 早于选择动作），选区还没建立、文本已经换成 textarea，
                 * 复制变成「复制空编辑框」。这个操作在详情页出现频率不低。
                 *
                 * 双击是「点哪改哪」的通行手势（Notion / Linear 都是双击进正文编辑），
                 * 单击则留给选择文字。键盘仍用 Enter / 空格进入，不牺牲无障碍。
                 * 归档只读态（readOnly）下不进编辑，只能阅读。 */
                onDoubleClick={readOnly ? undefined : () => enterDescEdit()}
                onKeyDown={
                  readOnly
                    ? undefined
                    : (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          enterDescEdit()
                        }
                      }
                }
              >
                {description.trim() ? (
                  <MarkdownWithImages text={description} />
                ) : (
                  <span className="bd__emptyhint">{t('cf.board.descriptionPlaceholder')}</span>
                )}
              </div>
            )}
      </section>
    )
  }

  /** 2. 决策（列表 + 裁决；形状与三态规则见 `BoardDecisionBlock.tsx`）。
   *
   * **没有人工新建入口**：决策由 AI 提候选、人只裁决（确认 / 否掉 / 恢复）。
   * 第一阶段目标是人只确认，人工多字段表单已整个删掉。 */
  function renderDecisions(): React.ReactNode {
    return (
      <>
        {/* 空态：页签保留、点进来必须能确认「确实没有决策」。
            这里**不再给「加决策」按钮**——人写决策的路已经去掉，空态就是纯说明。 */}
        {decisions.length === 0 && (
          <div className="bd__tabempty">{t('cf.board.decisionsEmpty')}</div>
        )}
        <BoardDecisionBlock
          decisions={decisions}
          onSetStatus={onSetDecisionStatus}
          onSetStage={onSetDecisionStage}
          rollback={rollback}
          onRollback={() => onRollback(rollback!)}
          readOnly={readOnly}
        />
      </>
    )
  }

  /** 3. 提交（**纯只读**）。
   *
   * ## 为什么删掉人工「关联提交」入口
   *
   * 第一阶段：人只确认，人工输入尽可能简化。提交由 AI 从 git 挂（`board_link_commit`
   * 会先经 git 校验再落盘），让人手抄 40 位 sha 是把机器该做的事交回给人。
   *
   * 所以这里**既不渲染关联框、也不渲染取消关联**：整页只展示 AI 已挂的提交。
   * `BoardCardCommits` 的 `startAdding` 不传（默认 false），删除按钮经 `onRemove` 不传后
   * 由组件自己判空不渲染（见那边的实现）。
   */
  function renderCommits(): React.ReactNode {
    return (
      <>
        {commits.length === 0 && (
          <div className="bd__tabempty">{t('cf.board.commitsEmpty')}</div>
        )}
        <BoardCardCommits
          commits={commits}
          onResolve={(prefix) => boardApi().resolveCommit(prefix)}
          onOpen={onOpenCommit}
          sortable
        />
      </>
    )
  }

  /** 4. 评论（编辑态与列表；计数在页签上，这里标题只说构成）。 */
  function renderComments(): React.ReactNode {
    return (
      <section className="bd__dsec">
        <BoardCommentThread
          comments={card.comments}
          draft={draft}
          onDraftChange={(md) => {
            setDraft(md)
            if (blocked.length > 0) setBlocked([])
            if (emptyWarn) setEmptyWarn(false)
          }}
          onSubmit={() => void submitComment()}
          onResolve={(id, resolved) => void onResolveComment(id, resolved)}
          onReply={(parentId, body) => onAddComment(body, parentId)}
          onDelete={onDeleteComment}
          editing={commentEditing}
          onEditingChange={setCommentEditing}
          blocked={blocked}
          emptyWarn={emptyWarn}
          readOnly={readOnly}
          sortable
        />
      </section>
    )
  }

  /** 5. 验收（留痕面）：验收用例 + 最新结果 + 历史运行，纯只读。
   *
   * **模型是按用例维度**（不是按运行记录堆）：一条用例一个最新结果，历史运行折叠在 `history`。
   * 每条：最新结果徽标 + 用例标题 + command(等宽) + evidence + 时间。
   * **不提供人工新建**（结论由 AI 写、人看留痕）。
   *
   * ## 排序：按类别固定分组（正例 → 反例 → 回归），组内时间新的在上
   *
   * **不做状态/时间切换**：证据账按状态冒头会让旧 fail 永远置顶，是错的模型。
   * 顶部汇总条按每条「最新结果」计数（历史里的旧 fail 不计入）；旧 fail 只在展开「历史」时看得到。 */
  function renderVerify(): React.ReactNode {
    /* 汇总：只看每条用例的最新结果。 */
    const tally = { pass: 0, pending: 0, fail: 0 } as Record<BoardVerification['result'], number>
    for (const v of verifications) tally[v.result] += 1
    /* 按类别分组，组内 createdAt 降序（新的在上）。类别固定顺序，空组不渲染标题。 */
    const groups = VERIFY_CATEGORY_ORDER.map((cat) => ({
      cat,
      items: verifications
        .filter((v) => v.category === cat)
        .sort((a, b) => b.createdAt - a.createdAt)
    })).filter((g) => g.items.length > 0)
    return (
      <section className="bd__dsec">
        <h2 className="bd__dsechd">{t('cf.board.verifyTab')}</h2>
        {verifications.length === 0 ? (
          <div className="bd__tabempty">{t('cf.board.verifyEmpty')}</div>
        ) : (
          <>
            {/* 汇总条：通过 · 待验 · 失败（按最新结果计数）。 */}
            <div className="bd__verifysum">
              <span className="bd__verifysumitem">
                <span className="cf-badge is-accent">{t('cf.board.verifyPass')}</span>
                <b>{tally.pass}</b>
              </span>
              <span className="bd__verifysumitem">
                <span className="cf-badge">{t('cf.board.verifyPending')}</span>
                <b>{tally.pending}</b>
              </span>
              <span className="bd__verifysumitem">
                <span className={VERIFY_BADGE_CLASS.fail}>{t('cf.board.verifyFail')}</span>
                <b>{tally.fail}</b>
              </span>
            </div>
            {groups.map(({ cat, items }) => (
              <div key={cat} className="bd__verifygroup">
                <h3 className="bd__verifygrouphd">{t(VERIFY_CATEGORY_LABEL_KEY[cat])}</h3>
                <div className="bd__verifylist">
                  {items.map((v) => {
                    const open = verifyOpenHistory.has(v.id)
                    const history = v.history ?? []
                    return (
                      <div key={v.id} className="bd__verifyrow">
                        <div className="bd__verifyhead">
                          <span className={VERIFY_BADGE_CLASS[v.result]}>
                            {t(VERIFY_LABEL_KEY[v.result])}
                          </span>
                          <span className="bd__verifytitle">{v.title}</span>
                          <span className="bd__verifytime">{activityLabel(v.createdAt, t)}</span>
                        </div>
                        {v.command && <code className="bd__verifycmd">{v.command}</code>}
                        {v.evidence && <div className="bd__verifyev">{renderEvidence(v.evidence)}</div>}
                        {history.length > 0 && (
                          <div className="bd__verifyhistwrap">
                            <button
                              type="button"
                              className="bd__verifyhisttoggle"
                              aria-expanded={open}
                              onClick={() => toggleVerifyHistory(v.id)}
                            >
                              {open
                                ? t('cf.board.verifyHistoryHide')
                                : fill(t('cf.board.verifyHistoryShow'), {
                                    n: String(history.length)
                                  })}
                            </button>
                            {open && (
                              <div className="bd__verifyhist">
                                {history.map((run, i) => (
                                  <div key={i} className="bd__verifyhistrow">
                                    <span className={VERIFY_BADGE_CLASS[run.result]}>
                                      {t(VERIFY_LABEL_KEY[run.result])}
                                    </span>
                                    <span className="bd__verifyhisttime">
                                      {activityLabel(run.at, t)}
                                    </span>
                                    {run.evidence && (
                                      <span className="bd__verifyhistev">
                                        {renderEvidence(run.evidence)}
                                      </span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </>
        )}
      </section>
    )
  }

  /** 6. 动态（留痕面）：纵向里程碑时间线，纯只读。
   *
   * 每条：节点标签（澄清 / 方案 / 实现 / CR / 验收 / 结项）+ 标题 + 时间 + 可选详情 / 链接。
   * **另写轻量 `bd__` 时间线**，不引聊天区的 ConvMessage Timeline（那是聊天专用）。 */
  function renderActivity(): React.ReactNode {
    /* 按时间排序：默认正序（最早在上）；`activityNewestFirst` 为真时倒序。
       数据应已有序，手改过的文件可能乱，先按 at 排一版再翻。 */
    const rows = [...milestones].sort((a, b) =>
      activityNewestFirst ? b.at - a.at : a.at - b.at
    )
    return (
      <section className="bd__dsec">
        <div className="bd__dsechd bd__dsechd--row">
          <span>{t('cf.board.activityTab')}</span>
          {/* 入口放在标题行右侧：与排序切换同一个位置。
              **排序切换只在有内容时才画**（下面那个 `rows.length > 0` 条件），
              这个入口则恒在（没有里程碑时正是最该加的时候），所以先画它。 */}
          {onAddMilestone && !readOnly && !msAdding && (
            <button className="btn btn--sm btn--ghost" type="button" onClick={() => setMsAdding(true)}>
              <Plus size={12} aria-hidden />
              {t('cf.board.activityAdd')}
            </button>
          )}
          {rows.length > 0 && (
            /* 排序切换：复用看板「需求 / Bug」同款 `.cf-seg` 分段控件（不是自造按钮）。
               `role="radiogroup"` + 两个 `role="radio"` + `aria-checked`，与 BoardSidebar 一致；
               用 `aria-checked` 表达选中，不再需要 `aria-pressed`。 */
            <div className="cf-seg bd__seg" role="radiogroup" aria-label={t('cf.board.activitySortLabel')}>
              <button
                type="button"
                role="radio"
                aria-checked={!activityNewestFirst}
                className={`cf-seg__opt${!activityNewestFirst ? ' is-on' : ''}`}
                onClick={() => setActivityNewestFirst(false)}
              >
                {t('cf.board.segOldest')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={activityNewestFirst}
                className={`cf-seg__opt${activityNewestFirst ? ' is-on' : ''}`}
                onClick={() => setActivityNewestFirst(true)}
              >
                {t('cf.board.segNewest')}
              </button>
            </div>
          )}
        </div>
        {/* 加里程碑的输入行：**复用提交页签那套 `.bd__commitadd` / `.bd__commitrow`**
            （`BoardCardCommits.tsx:279-333`）——同一个「行内加一条」的形态，
            两处各造一套会让「加东西」在这张卡里长得不一样。
            Enter 提交、Esc 关闭、autoFocus，行为也对齐那一处。 */}
        {msAdding && onAddMilestone && (
          <div className="bd__commitadd">
            <div className="bd__milestonerow">
              {/* 阶段：六个节点是固定枚举，用原生 select（不值当为六项造一个弹层）。
                  选中的阶段同时决定时间线上那条的标签。 */}
              <select
                className="cf-input bd__milestonestage"
                value={msStage}
                aria-label={t('cf.board.activityStagePick')}
                onChange={(e) => setMsStage(e.target.value as BoardMilestone['stage'])}
              >
                {MILESTONE_ADDS_STAGE.map((s) => (
                  <option key={s} value={s}>
                    {t(MILESTONE_STAGE_KEY[s])}
                  </option>
                ))}
              </select>
              <input
                className="cf-input"
                value={msTitle}
                placeholder={t('cf.board.activityAddPlaceholder')}
                maxLength={120}
                autoFocus
                onChange={(e) => setMsTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void msSubmit()
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    msClose()
                  }
                }}
              />
              <button
                className="btn btn--sm"
                type="button"
                disabled={msBusy || !msTitle.trim()}
                onClick={() => void msSubmit()}
              >
                {t('cf.board.activityAddSubmit')}
              </button>
              <button className="btn btn--sm btn--ghost" type="button" onClick={msClose}>
                {t('cf.board.cancel')}
              </button>
            </div>
            {/* 说明可选：不常填，所以放在第二行、不占标题行的宽。 */}
            <input
              className="cf-input bd__milestonedetail"
              value={msDetail}
              placeholder={t('cf.board.activityAddDetail')}
              maxLength={280}
              onChange={(e) => setMsDetail(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void msSubmit()
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  msClose()
                }
              }}
            />
          </div>
        )}
        {rows.length === 0 ? (
          <div className="bd__tabempty">{t('cf.board.activityEmpty')}</div>
        ) : (
          <ol className="bd__timeline">
            {rows.map((m) => (
              <li key={m.id} className="bd__tlitem">
                <span className="bd__tldot" aria-hidden="true" />
                <div className="bd__tlbody">
                  <div className="bd__tlhead">
                    <span className="bd__tlstage">{t(MILESTONE_STAGE_KEY[m.stage])}</span>
                    <span className="bd__tltitle">{m.title}</span>
                    <span className="bd__tltime">{activityLabel(m.at, t)}</span>
                  </div>
                  {m.detail && <div className="bd__tldetail">{m.detail}</div>}
                  {m.link && (
                    <div className="bd__tllink">
                      {m.link.kind === 'commit'
                        ? `${t('cf.board.milestoneCommit')} ${shortSha(m.link.ref)}`
                        : `${t('cf.board.milestoneCr')} ${m.link.ref}`}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
    )
  }

  /** 证据渲染：以 `http(s)://` 开头的整串当作可点链接，其余原样作文本（不猜中间的子串）。 */
  function renderEvidence(text: string): React.ReactNode {
    if (/^https?:\/\/\S+$/.test(text.trim())) {
      return (
        <a className="bd__verifylink" href={text.trim()} target="_blank" rel="noreferrer">
          {text.trim()}
        </a>
      )
    }
    return <span>{text}</span>
  }

  return (
    <>
    {/* ── DetailHeader：**固定在顶部，不随内容滚动**（返回按钮任何时候都在）──
        **只留导航 + 标识**。
          = `[← 返回看板]` + 状态徽标，右侧留空。

          ## 详情页是纯阅读视图，不放任何动作按钮

          用户原话：「是否真的需要在看板详情页提供这个按钮，看板那里已经提供了按钮，还能拖拽」
          「而且应该分阶段，不同阶段名称不一样，一个确认会让用户误导」。

          两条都成立：
          1. **功能重复**。换列这件事看板卡面已经能做（拖拽更快，还能一次看到全部卡），
             详情页再放一套「推进 / 确认 / 结项」没有额外价值 —— 有拖拽的界面里再给按钮，
             属于把同一件事做出两条路径。
          2. **一个「确认」说不清后果**。实测：草稿卡的按钮渲染成「确认」两个字，
             而它成立后会**前进一列**；拖过列的卡按钮是「确认留在此列」，**留在本列**。
             同一个词对应两个相反的结果 —— 用户看不出按下去会发生什么。

          所以这里只有导航与标识。**改列去卡面点，或者拖。**

          右侧空出的那 138px 是系统窗口按钮的位置，**不要往里放任何东西**（`padding-right` 已经算好让位，放什么都盖在按钮下面）。 */}
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {backLabel ?? t('cf.board.back')}
        </button>
        {/* 状态徽标：当前列名。**这是 header 的一部分，不是下拉**——
            改列在下方快照行里改（那处才是可编辑的值）。
            已结项卡显示「已结项」徽标（success 色），而不是仍停在原列名——
            结项只写 closedAt、column 不动（重新打开要回原列），按 column 显示会说成「实现中」。 */}
        {card.closedAt ? (
          <span className="cf-badge bd__colbadge bd__colbadge--closed">{t('cf.board.closedStatus')}</span>
        ) : (
          <span className="cf-badge bd__colbadge">{t(COLUMN_LABEL_KEY[card.column])}</span>
        )}
      </div>

      {/* ── 滚动区：整页从这里往下滚，页签栏滚到顶就吸附（见 `.bd__dtabs` / `.bd__tabs`）── */}
      <div className="bd__dtabs">

      {/* ── 卡号 + 标题：header 之下、快照之上，正文第一行（26px 粗体）──────────
          **标题不放进 DetailHeader**：标题长度不可控（一行到三行都有），
          塞进 flex 顶栏会让状态徽标与动作按钮随标题换行而位移，页签栏也跟着上下跳。
          标题单独占一行，页签栏的纵向位置对同一张卡就固定。 */}
      <div className="bd__dtitlewrap">
        <div className="bd__dcol bd__dcol--head">
          {/*
           * 身份行：`#seq` · 项目 · 来源 · 最近活动，压成一行小字。
           *
           * **来源会话从属性表挪到这里**：它是「这张卡从哪来」的身份信息，与 `#seq`／项目同类，
           * 跟可编辑配置混在属性表里会打断「一栏一字段」的读法。最近活动是只读派生值，
           * 也从属性表挪来——它和停滞虽是一对（方案 D9），但一个进指标卡当读数、
           * 一个留在身份行做「最近动过」的轻提示，各有其位。
           */}
          <div className="bd__dmeta">
            <span className="bd__dheadseq">#{card.seq}</span>
            {projectName && <span className="bd__dheadproj">{projectName}</span>}
            {card.sessionId && (
              <>
                <span className="bd__dmetadot" aria-hidden>·</span>
                <button
                  className="bd__dsrc"
                  type="button"
                  onClick={() => onOpenSession(card.sessionId as string)}
                  title={t('cf.board.sessionOpen')}
                >
                  {t('cf.board.fieldSession')} {card.sessionTitle || card.sessionId}
                </button>
              </>
            )}
            <span className="bd__dactivity" title={t('cf.board.activityTitleFull')}>
              {t('cf.board.fieldActivity')} {activityAt}
            </span>
          </div>
          <h1 className="bd__detailtitle" title={card.title}>{card.title}</h1>
        </div>
      </div>

      {/* ── 属性区：属性（左）+ 指标（右）**并排一段** ────────────────
          只放**可改的配置**在左块：状态 / 优先级 / 标签 / 在管；
          右块是只读派生读数（停滞 / 子项完成 / 决策确认 / 提交）。
          两者合成一段是「占空间太大」的解法：纵向从 162px 变成一行 ~100px。
          左右由 `.bd__props` 的 flex 排布，中间那条竖线在 `.bd__kpis` 的 border-left 上。 */}
      <div className="bd__metrics">
        <div className="bd__dcol bd__dcol--metrics">
          <div className="bd__props">
            <BoardCardProps
              card={card}
              priority={priority}
              tags={tags}
              tagInput={tagInput}
              onTagInput={setTagInput}
              onAddTags={addTags}
              onRemoveTag={removeTag}
              onPickPriority={pickPriority}
              onChangeColumn={onChangeColumn}
              onOpenSession={onOpenSession}
              onClaim={() => setClaimOpen(true)}
              onUnclaim={onUnclaim}
              readOnly={readOnly}
            />
            {/* 竖线用独立元素而不是 border-left：border 在分数像素宽度里会被压成 0.57px
                （实测），独立元素给死 width:1px 就是 1px。见 board.css 的 `.bd__propssep`。 */}
            <span className="bd__propssep" aria-hidden />
            <BoardCardMetrics
              staleDays={staleDays}
              staleTitle={fill(t('cf.board.staleTitle'), { n: String(staleDays) })}
              kidsSettled={kidStats.settled}
              kidsTotal={kidStats.total}
              decisionsPending={decisionsPending}
              decisionsTotal={decisions.length}
              commitsCount={commits.length}
            />
          </div>
        </div>
      </div>

      {/* 指标已并入上面的属性区，不再单独成段。 */}

      {/* ── TabsContainer：四个平级大型模块 ──────────────────── */}
      <div className="bd__dtabwrap">
        <div className="bd__dcol bd__dcol--tabs">
          {/* 页签**受控**，状态由上层按卡记忆（`BoardPane` 的 `Map<cardId, tab>`）。
              这里不再用 `key={card.id}` 强制重挂载：那样虽然能防串卡，
              但会把「从子卡 / 提交详情返回父卡」时的「子项」「提交」一起重置成「描述」
              （用户反馈：「返回想查看其他子项，结果要从描述点回子项」）。
              受控后不需要 key：换卡时由上层给出该卡自己那条记录，没看过的新卡给默认值。 */}
          <BoardCardTabs
            tab={tab}
            onTabChange={onTabChange}
            decisions={decisions.length}
            commits={commits.length}
            verifications={verifications.length}
            comments={card.comments.length}
            kids={kids.length}
            isChild={Boolean(card.parentId)}
            closed={Boolean(card.closedAt)}
            renderPane={(tab) => {
              if (tab === 'closeout') return card.closeout ? <BoardCloseoutPanel closeout={card.closeout} /> : null
              if (tab === 'desc') return renderDescription()
              if (tab === 'kids') return renderKids()
              if (tab === 'decisions') return renderDecisions()
              if (tab === 'commits') return renderCommits()
              if (tab === 'verify') return renderVerify()
              if (tab === 'activity') return renderActivity()
              return renderComments()
            }}
          />
        </div>
      </div>

    </div>
    {/* 指派弹层：挂在页面级（`BoardCardProps` 只负责触发），换卡时由 `card.id` 的 effect 关掉。 */}
    <ClaimSessionDialog
      open={claimOpen}
      onClose={() => setClaimOpen(false)}
      cardSeq={card.seq}
      cardTitle={card.title}
      currentSessionId={(card.claims ?? [])[0]?.sessionId}
      onPick={onClaim}
    />
    </>
  )
}

/**
 * 这条卡详情页不再自己渲染评论条目：两级结构、折叠态、回复框都在
 * `BoardCommentThread.tsx`（单独文件，理由见那里的文件头）。
 */

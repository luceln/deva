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
import { ChevronLeft } from 'lucide-react'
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
  rollbackSuggestionFor
} from './board-shared'
import type {
  BoardCardFull,
  BoardPriority,
  BoardCardDetailFields,
  BoardCommitRef,
} from './board-api'
import { boardApi } from './board-api'
import { BoardCardCommits } from './BoardCardCommits'
import { BoardDecisionBlock } from './BoardDecisionBlock'
import { RichText } from './RichText'
import { uploadErrorKey, type UploadError } from './media-upload'
import { BoardCardProps, BoardCardMetrics } from './BoardCardProps'
import { BoardCardTabs } from './BoardCardTabs'
import { BoardCommentThread } from './BoardCommentThread'
import { ClaimSessionDialog } from './ClaimSessionDialog'
import { ChildRow } from './BoardCardChildren'
import { childStats } from './BoardCardChildren'

export function BoardCardDetail({
  card,
  onBack,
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
  projectName,
  kids,
  onOpenKid,
  backLabel
}: {
  card: BoardCardFull
  onBack: () => void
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
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()

  /** 指派弹层开关。跟着这张卡走：换卡时由 `card.id` 变化自动关掉（见下面的 effect）。 */
  const [claimOpen, setClaimOpen] = useState(false)
  useEffect(() => setClaimOpen(false), [card.id])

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

  /** 离开描述编辑态：先存再退回只读。`Esc` / 失焦 / `Ctrl+Enter` 都走这里。 */
  function leaveDescription(): void {
    saveDescription()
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

  function addTag(): void {
    const tag = tagInput.trim()
    setTagInput('')
    if (!tag) return
    const prev = tagsRef.current
    if (prev.includes(tag)) return
    commitTags([...prev, tag])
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
              /* 编辑态外层：`onBlur` 判「焦点真的离开这一块」，离开就退回只读并保存。
                 判 `relatedTarget` 是否仍在本块内——富文本的工具栏与下拉是 portal 到 body 的，
                 `contains` 判不出来，单独放行。 */
              <div
                className="bd__editwrap is-editing"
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
                  onChange={setDescription}
                  /* `Ctrl/Cmd + Enter` = 存并**退出编辑态**（不是提交评论）。
                     `Esc` 同义：失焦与 `Esc` 都落到 `leaveDescription`（存 + 退回只读）。 */
                  onSubmit={leaveDescription}
                  onEscape={leaveDescription}
                  onImageError={onImageError}
                  autoFocus
                />
              </div>
            ) : (
              /* 只读态：渲染 Markdown，不挂编辑器（也不出现 `[contenteditable]`）。 */
              <div
                className="bd__editwrap bd__readonly"
                role="button"
                tabIndex={0}
                title={t('cf.board.editHint')}
                /* **双击**进编辑，不是单击。
                 *
                 * 单击进编辑的问题是：想选中一段字复制，按下鼠标的那一刻就切成了编辑器
                 * （`onMouseDown` 早于选择动作），选区还没建立、文本已经换成 textarea，
                 * 复制变成「复制空编辑框」。这个操作在详情页出现频率不低。
                 *
                 * 双击是「点哪改哪」的通行手势（Notion / Linear 都是双击进正文编辑），
                 * 单击则留给选择文字。键盘仍用 Enter / 空格进入，不牺牲无障碍。 */
                onDoubleClick={() => setDescEditing(true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setDescEditing(true)
                  }
                }}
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
        />
      </section>
    )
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
            改列在下方快照行里改（那处才是可编辑的值）。 */}
        <span className="cf-badge bd__colbadge">{t(COLUMN_LABEL_KEY[card.column])}</span>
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

      {/* ── 属性表：上名称、下值 ─────────────────────────────────
          只放**可改的配置**：状态 / 优先级 / 标签 / 在管。
          停滞与最近活动是只读派生值，改到下面指标卡与身份行（见 BoardCardProps 文件头）。 */}
      <div className="bd__metrics">
        <div className="bd__dcol bd__dcol--metrics">
          <BoardCardProps
            card={card}
            priority={priority}
            tags={tags}
            tagInput={tagInput}
            onTagInput={setTagInput}
            onAddTag={addTag}
            onRemoveTag={removeTag}
            onPickPriority={pickPriority}
            onChangeColumn={onChangeColumn}
            onOpenSession={onOpenSession}
            onClaim={() => setClaimOpen(true)}
            onUnclaim={onUnclaim}
          />
        </div>
      </div>

      {/* ── 指标卡：四个只读计数（停滞 / 子项完成 / 决策待确认 / 提交） ── */}
      <div className="bd__kpiwrap">
        <div className="bd__dcol bd__dcol--metrics">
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

      {/* ── TabsContainer：四个平级大型模块 ──────────────────── */}
      <div className="bd__dtabwrap">
        <div className="bd__dcol bd__dcol--tabs">
          <BoardCardTabs
            decisions={decisions.length}
            commits={commits.length}
            comments={card.comments.length}
            kids={kids.length}
            isChild={Boolean(card.parentId)}
            renderPane={(tab) => {
              if (tab === 'desc') return renderDescription()
              if (tab === 'kids') return renderKids()
              if (tab === 'decisions') return renderDecisions()
              if (tab === 'commits') return renderCommits()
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

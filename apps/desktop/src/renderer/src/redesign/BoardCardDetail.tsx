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
import {
  AlertTriangle,
  ChevronLeft,
  GitCommitHorizontal,
  Plus
} from 'lucide-react'
import type { BoardColumn } from '../../../shared/board-protocol'
import type { BoardComment } from '../../../shared/board-protocol'
import type { BoardDecision } from '../../../shared/board-protocol'
import { MarkdownWithImages } from './MarkdownWithImages'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { fill } from './shell-common'
import {
  missingReportSections,
  taskProgress,
  COLUMN_LABEL_KEY,
  nextColumnOf,
  daysInColumn,
  activityLabel,
  rollbackSuggestionFor
} from './board-shared'
import type {
  BoardCardFull,
  BoardPriority,
  BoardCardDetailFields,
  BoardCommitRef,
  BoardDecisionInput
} from './board-api'
import { boardApi } from './board-api'
import { BoardCardCommits } from './BoardCardCommits'
import { BoardDecisionBlock } from './BoardDecisionBlock'
import { RichText } from './RichText'
import { BoardCardProps, StaleBadge } from './BoardCardProps'

export function BoardCardDetail({
  card,
  onBack,
  onConfirm,
  onAddComment,
  onSaveDetail,
  onOpenCommit,
  onCloseout,
  onConfirmColumn,
  onAdvance,
  onOpenSession,
  onChangeColumn,
  onAddDecision,
  onSetDecisionStatus,
  onSetDecisionStage,
  onRollback
}: {
  card: BoardCardFull
  onBack: () => void
  onConfirm: () => void
  onAddComment: (body: string) => Promise<void>
  /** 保存详情那组字段（描述 / 步骤 / 附件 / 优先级 / 标签）。 */
  onSaveDetail: (patch: BoardCardDetailFields) => Promise<void>
  /** 只有最后一列的卡能结项；其他列传 undefined，按钮不渲染。 */
  onCloseout?: () => void
  /** 拖过的卡：认可这次改列（留在本列）。见 `BoardPane` 的三动作表。 */
  onConfirmColumn: () => void
  /** 正常流转：推进到下一列。末列不渲染。 */
  onAdvance: () => void
  /** 点「来自对话」那一行：跳到来源会话。mock 阶段没有真跳转。 */
  onOpenSession: (sessionId: string) => void
  /** 属性行里就地改状态：直接改列（与拖拽走同一条 `setColumn`）。 */
  onChangeColumn: (col: BoardColumn) => void
  /** 点提交条目 → 进提交详情页（看文件改动与针对这次提交的评论）。 */
  onOpenCommit: (commit: BoardCommitRef) => void
  /**
   * 加一条决策。界面这边恒为 `confirmed`（「你自己想到的决定，直接写进来就是已确认」）；
   * AI 提的候选走另一条路（`proposed`），不经过这个回调。
   * 理由为空时返回 `false`，界面据此留在输入态并给提示。
   */
  onAddDecision: (d: BoardDecisionInput) => Promise<boolean>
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
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()

  const [draft, setDraft] = useState('')
  const [blocked, setBlocked] = useState<string[]>([])
  /** 空输入框被拦：与「缺某几段」是两种提示，分开存。 */
  const [emptyWarn, setEmptyWarn] = useState(false)
  /* 本地已解决集合：协议里的 `resolved` 要经 addComment 才能改，没有单独的「标已解决」写入口，
     所以这里只做界面上的即时反馈，不回写。 */
  const [resolvedLocal, setResolvedLocal] = useState<Set<string>>(new Set())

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

  const unresolved = card.comments.filter((c) => !c.resolved && !resolvedLocal.has(c.id)).length

  /* 评论编辑器的重建钥匙：提交成功后自增，让 `RichText` 按「换内容」重建（清空）。
     不能只 `setDraft('')`：`RichText` 是「换 `resetKey` 才重建内容」的设计（否则每敲一个字
     都会重建、光标跳回开头），只改 `value` 它不会回灌——实测提交后文字仍在框里。 */
  /* 评论编辑器的重建钥匙：提交成功后自增，让 `RichText` 按「换内容」重建（清空）。
     不能只 `setDraft('')`：`RichText` 是「换 `resetKey` 才重建内容」的设计（否则每敲一个字
     都会重建、光标跳回开头），只改 `value` 它不会回灌——实测提交后文字仍在框里。 */
  const [commentKey, setCommentKey] = useState(0)

  /* 描述编辑态的外层节点：失焦判定要用（判 `relatedTarget` 是否还在这一块里）。 */
  const descBoxRef = useRef<HTMLDivElement | null>(null)

  const [descEditing, setDescEditing] = useState(false)
  const [commentEditing, setCommentEditing] = useState(false)
  /** 底栏「关联提交」打开了补录输入行（输入行本身在 `BoardCardCommits` 里）。 */
  const [commitAdding, setCommitAdding] = useState(false)
  /** 底栏「加决策」打开了新增表单。 */
  const [decisionAdding, setDecisionAdding] = useState(false)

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
    setDecisionAdding(false)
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
    const miss = missingReportSections(draft)
    setBlocked(miss)
    if (miss.length > 0) return
    await onAddComment(draft)
    setDraft('')
    setBlocked([])
    setCommentKey((k) => k + 1)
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

  /* 图片插入失败（读不出 / 不是图片）统一提示：正文插图由 `RichText` 负责，
     这里只接「报错」这一件事（成功不回调，图已经进正文了）。 */
  const onImageError = useCallback(() => {
    toast.show({ variant: 'error', message: t('cf.board.attachReadFailed') })
  }, [toast, t])

  /* 停滞天数：**只看换列**（理由见 board-shared 的 `daysInColumn`）。 */
  const staleDays = daysInColumn(card, Date.now())
  /* 最近活动：任何写入都刷新。与停滞是**两个数**（方案 D9），详情页两个都要显示。 */
  const activityAt = activityLabel(card.updatedAt, t)

  return (
    <>
      {/* 顶栏只放返回与动作按钮。**标题搬到了下面滚动区里的 `bd__dhead`**——
         参考 Jira/Linear/禅道：顶栏是工具条，标题是正文第一行（26px 粗体）。
         两者挤在一条线上时标题只有 14px、被省略号切掉，页面立刻失去层级。 */}
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {t('cf.board.back')}
        </button>
        {/* 停留天数：只读派生值，留在顶栏右侧（它不属于正文，也不该和可编辑属性并列）。 */}
        <div className="bd__detailtopacts">
          {/* 停留天数：**纯文本**（`.bd__stale` 不是按钮）。原先它与动作按钮并排、
              两者都长得像一行文字，用户分不清哪个能点。现在只读值退成文本。
              这里两个数一起给：停滞（多久没换列）+ 最近活动（最后一次任何写入）。
              **分开显示才是重点**：一张 AI 天天写评论、但 23 天没换列的卡，
              这两个数会差很多，合成一个就会把「AI 一直在动但没推进」这个信号抹掉。 */}
          <span className="bd__detailtimes">
            <StaleBadge days={staleDays} />
            <span className="bd__activity" title={t('cf.board.activityTitleFull')}>
              {fill(t('cf.board.activityLabel'), { at: activityAt })}
            </span>
          </span>
          {/* 详情页顶部的动作与卡面是**同一套规则**（见 `BoardPane` 的三动作表），
              这里不能只留一个「确认」然后接 confirmDraft：
              那张卡可能只是被拖过、或只是普通卡，接 confirmDraft 都会让它多走一格。
              **全部用真正的 `.btn` 外观**（不用 `btn--ghost`）：ghost 是透明底透明框，
              在这个页头底色上看起来就是纯文字（用户原话「居然只有文字形式，不是button」）。 */}
          {card.column !== 'building' && !card.draft && !card.dragged && (
            <button className="btn btn--sm" type="button" onClick={onAdvance}>
              {fill(t('cf.board.advance'), { col: t(COLUMN_LABEL_KEY[nextColumnOf(card.column) ?? card.column]) })}
            </button>
          )}
          {card.dragged && (
            <button className="btn btn--sm" type="button" onClick={onConfirmColumn}>
              {t('cf.board.confirmColumn')}
            </button>
          )}
          {card.draft && (
            <button className="btn btn--sm" type="button" onClick={onConfirm}>
              {t('cf.board.confirmDraft')}
            </button>
          )}
          {onCloseout && (
            <button className="btn btn--sm btn--primary" type="button" onClick={onCloseout}>
              {t('cf.board.closeoutEntry')}
            </button>
          )}
        </div>
      </div>

      <div className="bd__detailwrap">
        <div className="bd__detailscroll">
          {/* 内容列：宽度封顶 900px 居中（不加这条，正文会拉到 1400px 宽，读起来是裸 HTML）。 */}
          <div className="bd__dcol">
            {/* 标题区：卡号 → 大标题 → 属性行，三段纵向排（Jira / Linear / Notion 三家一致）。 */}
            <div className="bd__dhead">
              <span className="bd__dheadseq">
                <span>#{card.seq}</span>
              </span>
              <h1 className="bd__detailtitle">{card.title}</h1>
              {/* 属性行：标题正下方**一行**平铺，值点开就地改。没有右侧栏了（理由见文件头）。 */}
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
              />
            </div>

            {/* ── 1. 描述：**默认只读渲染**，点一下才进编辑态（Linear / Notion 的「点哪改哪」） ── */}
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
                onMouseDown={() => setDescEditing(true)}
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

          {/* 步骤不再是独立区块：改成描述正文里的任务列表（`- [ ]`）。
              理由见 `RichText` 的任务列表支持与描述区标题旁的进度计数。 */}


          {/* 图片不再有独立区块：只走正文（RichText 的工具栏图片按钮 + 直接粘贴）。
              原先这里是「截图」区，有自己的「+ 贴图」按钮和缩略图列表，
              贴进描述区的图也存进那个独立数组——等于图不在正文里，与用户要的相反。 */}

          {/* ── 3. 决策（列表 + 状态切换 + 新增表单；形状与三态规则见 `BoardDecisionBlock.tsx`） ── */}
          <BoardDecisionBlock
            decisions={decisions}
            adding={decisionAdding}
            onStopAdding={() => setDecisionAdding(false)}
            onAdd={onAddDecision}
            onSetStatus={onSetDecisionStatus}
            onSetStage={onSetDecisionStage}
            rollback={rollback}
            onRollback={() => onRollback(rollback!)}
          />

          {/* ── 4. 提交（只读展示 + 手动补入口，不属于「点哪改哪」的可编辑区） ── */}
          <BoardCardCommits
            commits={commits}
            onAdd={async (c) => {
              const prev = commitsRef.current
              const next = [...prev.filter((x) => x.sha !== c.sha), c]
              setCommits(next)
              /* 提交有专用入口：`saveDetail` 只收 description / priority / tags，
                 `commits` 走 `addCommit`（同 sha 幂等，见协议）。
                 失败时回到调用前的值——注意用 `prev` 而不是 `commitsRef.current`，
                 后者在 setCommits 之后的新渲染里已经被换成 next，拿它回滚等于没回滚。 */
              const res = await boardApi().addCommit(card.id, c)
              if (!res.ok) setCommits(prev)
            }}
            onRemove={async (sha) => {
              const prev = commitsRef.current
              const next = prev.filter((x) => x.sha !== sha)
              setCommits(next)
              const res = await boardApi().removeCommit(card.id, sha)
              if (!res.ok) setCommits(prev)
            }}
            onResolve={(prefix) => boardApi().resolveCommit(prefix)}
            onOpen={onOpenCommit}
            startAdding={commitAdding}
            onAddingChange={setCommitAdding}
          />

          {/* ── 5. 评论（主栏末尾，跟着正文一起滚） ──────────────
              **没有评论且没在写时整块不渲染**（含标题）：空标题 +「还没有评论」两行
              占 127px，只是把页面撑长。写评论的入口在底部统一操作条上。 */}
          {(card.comments.length > 0 || commentEditing) && (
          <section className="bd__dsec">
            <h2 className="bd__dsechd">
              {/* 计数口径：**只有一个数字来源**，且写成一句话，不写裸数字。
                  有评论时不另起「评论」二字，否则会读成「评论 2 条评论」，
                  边界一：全部解决后 → 走 sideCommentsDone，不留孤零零的未解决数。
                  边界二：一条评论都没有 → 只渲染「评论」二字，下方 cf-empty 说「还没有评论」。 */}
              {card.comments.length > 0
                ? unresolved > 0
                  ? fill(t('cf.board.sideComments'), {
                      total: String(card.comments.length),
                      open: String(unresolved)
                    })
                  : fill(t('cf.board.sideCommentsDone'), { total: String(card.comments.length) })
                : t('cf.board.comments')}
            </h2>
            <div className="bd__comments">
              {card.comments.map((c) => (
                  <CommentBlock
                    key={c.id}
                    comment={c}
                    resolved={Boolean(c.resolved) || resolvedLocal.has(c.id)}
                    onResolve={() =>
                      setResolvedLocal((prev) => {
                        const next = new Set(prev)
                        next.add(c.id)
                        return next
                      })
                    }
                  />
                ))}
            </div>
            <div className="bd__composer">
              {/* 评论输入框**默认隐藏**：点「写评论」才出现（只读态不留一个空编辑器在页面上）。
                  出现后与描述区同一个组件、同一种外观；`name` 必须给，
                  否则与描述区那个实例的浮层互相串。 */}
              {commentEditing ? (
                <>
                  <RichText
                    value={draft}
                    resetKey={`comment-${card.id}-${commentKey}`}
                    name="comment"
                    className="bd__commentedit"
                    placeholder={t('cf.board.commentPlaceholder')}
                    onChange={(md) => {
                      setDraft(md)
                      /* 用户一改就撤掉上一次的拦截提示，否则旧提示会一直压在输入框上。 */
                      if (blocked.length > 0) setBlocked([])
                      if (emptyWarn) setEmptyWarn(false)
                    }}
                    /* `Ctrl/Cmd + Enter` **提交评论**（评论区例外：不是「存并退出」）。 */
                    onSubmit={() => void submitComment()}
                    autoFocus
                  />
                  {emptyWarn && (
                    <div className="cf-setrow__note--warn">
                      <AlertTriangle size={12} />
                      {t('cf.board.commentEmpty')}
                    </div>
                  )}
                  {blocked.length > 0 && (
                    <div className="cf-setrow__note--warn">
                      <AlertTriangle size={12} />
                      {fill(t('cf.board.commentBlocked'), { names: blocked.join(', ') })}
                    </div>
                  )}
                  <div className="bd__composerft">
                    <button
                      className="btn btn--sm btn--ghost"
                      type="button"
                      onClick={() => setCommentEditing(false)}
                    >
                      {t('cf.board.cancel')}
                    </button>
                    <button
                      className="btn btn--sm btn--primary"
                      type="button"
                      onClick={() => void submitComment()}
                    >
                      {t('cf.board.commentSubmit')}
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          </section>
          )}

          {/* ── 底部统一入口条 ──────────────────────────────
              空区块都不渲染了，那些「加决策 / 关联提交 / 写评论」的入口不能跟着一起消失，
              所以统一收在这一条上。**只在需要时画对应按钮**：已经在新增就不画「加决策」，
              已经有评论就画「写评论」（写一条新的）。
              它不是「工具栏」：没有边线、没有底色，就是正文末尾一行轻量链接式按钮。 */}
          <div className="bd__dsec bd__detailfoot">
            {!decisionAdding && (
              <button className="btn btn--sm" type="button" onClick={() => setDecisionAdding(true)}>
                <Plus size={12} />
                {t('cf.board.decisionAdd')}
              </button>
            )}
            {commits.length === 0 && (
              <button className="btn btn--sm" type="button" onClick={() => setCommitAdding(true)}>
                <GitCommitHorizontal size={12} />
                {t('cf.board.commitAttachOne')}
              </button>
            )}
            {!commentEditing && (
              <button className="btn btn--sm" type="button" onClick={() => setCommentEditing(true)}>
                <Plus size={12} />
                {t('cf.board.commentWrite')}
              </button>
            )}
          </div>
          </div>
        </div>
      </div>
    </>
  )
}

function CommentBlock({
  comment,
  resolved,
  onResolve
}: {
  comment: BoardComment
  resolved: boolean
  onResolve: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  /* 系统留痕（如「按建议退回」的依据）不是人写的结构化报告，不该套三段校验。
     否则会挂一条「这份评论缺一段」的橙色警告，让读者以为依据本身不合规。 */
  const miss = comment.systemNote ? [] : missingReportSections(comment.body)
  return (
    <article className={`bd__comment${resolved ? ' is-resolved' : ''}`}>
      <div className="bd__commenthd">
        <span className="bd__author">{comment.authorName}</span>
        {resolved ? (
          <span className="cf-badge">{t('cf.board.commentResolved')}</span>
        ) : (
          <button className="btn btn--sm btn--ghost" type="button" onClick={onResolve}>
            {t('cf.board.commentResolve')}
          </button>
        )}
      </div>
      {miss.length > 0 && (
        <div className="cf-setrow__note--warn">
          <AlertTriangle size={12} />
          {fill(t('cf.board.commentMissingSection'), { name: miss.join(', ') })}
        </div>
      )}
      <MarkdownWithImages text={comment.body} />
    </article>
  )
}

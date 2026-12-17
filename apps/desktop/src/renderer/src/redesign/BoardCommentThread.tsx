/**
 * 卡详情的评论区：**两级结构 + 已解决折叠 + 就地回复**。
 *
 * ## 为什么单独一个文件
 *
 * 这两级渲染、折叠态、回复输入框、resolve 动作加起来约 400 行，
 * 塞进 `BoardCardDetail.tsx`（已 760+ 行，硬线 800）会立刻越线。
 *
 * ## 版式：仿 B 站评论区（用户给截图逐条对出来的四条）
 *
 * 1. **每条评论之间贯穿整行的浅细分割线**（1px `--border`），一级之间松、二级之间紧。
 * 2. **操作按钮常驻在正文正下方、左对齐**。原先放在元信息行最右 + hover 才显的两个问题一起修掉：
 *    一是离正文太远（900px 列要横跨整屏去点），二是滚到下面时 hover 已经离开、按钮又消失。
 * 3. **操作行 = 时间 + 操作按钮**，左对齐紧跟该评论（B 站就是这么排的）。
 *    时间从元信息行搬到这里；**别名（作者名）与 AI 徽标仍留顶部**。
 * 4. **顶部常驻回复框**，不再是底部那颗「+ 写评论」按钮：
 *    收起态是一行占位（点一下展开工具栏 + 发送/取消），展开态套 `.bd__fieldshell`
 *    （与描述编辑框逐字段一致）；工具栏**仍是选中才浮出的浮层**，不常驻。
 *
 * ## 结构（两级，只有两级）
 *
 * ```
 * [AI] 三段报告
 *   正文…
 *   25 天前   标已解决  回复  删除          ← 操作行，常驻
 *   ┃ [你] 原因列该自带主语               ← 二级：缩进 + 更小头像/字号
 *   ┃   正文…
 *   ┃   24 天前   回复  删除
 * ```
 *
 * 数据上只有一个层次差：`parentId` 为空 = 一级，有值 = 二级。
 * 「AI 对二级的回复」在数据里也是一条二级（挂到同一个一级父），所以第三条回复**不再缩进**。
 *
 * ## 已解决折叠（用户的「留痕不删」原则）
 *
 * 一级评论 `resolved: true` 时**默认折成一行**（作者 + 前若干字 + 「已处理」），点开看全文。
 * 数据一条不删：折叠只是不占屏幕，不是隐藏历史。
 * **有未解决回复的一级评论不折叠**——它已经重开了（服务层在回复时把 `resolved` 改回 false）。
 *
 * ## 回复即重开
 *
 * 已解决的一级评论也能回复：提交后服务层把那条 `resolved` 改回 false
 * （AI 可能标错、或改得不对，人要能在同一处继续说）。界面不做额外判断，
 * **回执成功就重新拉一遍卡**，让重开效果由数据驱动。
 */
import { useMemo, useState } from 'react'
import { TriangleAlert, ChevronDown, ChevronRight } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill, SortSeg } from './shell-common'
import { commentHasEvidence, relativeTime } from './board-shared'
import { isBlockingComment } from '../../../shared/board-protocol'
import type { BoardComment } from '../../../shared/board-protocol'
import { MarkdownWithImages } from './MarkdownWithImages'
import { RichText } from './RichText'
import { CommentAvatar, CommentItem, isAI, threadsOf } from './BoardCommentItems'

export function BoardCommentThread({
  headNote,
  comments,
  draft,
  onDraftChange,
  onSubmit,
  onResolve,
  onSetBlocking,
  onReply,
  onDelete,
  editing,
  onEditingChange,
  blocked,
  emptyWarn,
  readOnly = false,
  sortable = false
}: {
  /** 标题词右边的「最近操作时间」小标签（由 `BoardCardDetail` 产出；本组件不判时间）。 */
  headNote?: React.ReactNode
  comments: BoardComment[]
  draft: string
  onDraftChange: (md: string) => void
  /**
   * 提交新的一级评论。`blocking` 来自输入区那个复选（默认 `true` = 需要处理、挡澄清门）；
   * 回复（二级）不走这里，也不承载 blocking。
   */
  onSubmit: (blocking: boolean) => void
  /** 标记一级评论已解决 / 取消已解决。 */
  onResolve: (commentId: string, resolved: boolean) => void
  /**
   * 切换一级评论「待处理 / 记录」。`blocking = true` 表示它挡「待澄清 → 澄清确认」的门。
   * 不传就不渲染这个切换项（预览 / 只读场景）。
   */
  onSetBlocking?: (commentId: string, blocking: boolean) => void
  /** 回复某条评论（二级）。`parentId` 可能是二级的 id，服务层会挂到它的一级父。 */
  onReply: (parentId: string, body: string) => Promise<void>
  /**
   * 删一条评论。**只有人能调**（AI 走 `board_comment` 没有删除动作）。
   * 删一级评论会连它下面所有回复一起删，条数由主进程在 `removed` 里回报。
   */
  onDelete?: (commentId: string) => Promise<void>
  /** 顶部常驻回复框是否展开（收起态是一行占位）。 */
  editing: boolean
  onEditingChange: (on: boolean) => void
  /**
   * 只读态：`true` 时**整块不渲染回复框、也不渲染任何操作按钮**（标解决 / 回复 / 删除），
   * 只保留评论内容的阅读（含已解决折叠、展开、Markdown 渲染）。
   * 用于归档（已结项 / 回收站）卡的详情——那里只看不改。
   */
  readOnly?: boolean
  /** 提交被三段校验拦下的字段名（**只对 AI 评论生效**，人写的是空数组）。 */
  blocked: string[]
  emptyWarn: boolean
  /**
   * 是否在标题行右侧给「最早 / 最新」一级排序切换（默认 `false`）。
   *
   * 卡详情「评论」页传 `true`；**只对一级评论排序，二级永远挂在各自父评论下、组内顺序不变**
   * （`threadsOf` 组好两级树后只翻一级的顺序，replies 不动）。只读态不显示这个控件。
   */
  sortable?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const threads = useMemo(() => threadsOf(comments), [comments])
  /* 一级排序：默认**最早在上**（对话自然顺序）。只翻一级，二级随父走、组内不动。 */
  const [newestFirst, setNewestFirst] = useState(false)
  const orderedThreads = useMemo(
    () => (newestFirst ? [...threads].reverse() : threads),
    [threads, newestFirst]
  )
  /* 计数口径：**只有一个数字来源**，且写成一句话，不写裸数字。
     统计的是「待处理」的一级评论（`isBlockingComment` 且未解决），不是所有未解决：
     记录型未解决（AI 汇报、显式标成记录）不挡澄清门，算进来会出现卡头说 N 条、门禁说没有待处理的对照。
     边界一：没有待处理的 → 走 sideCommentsDone，不留孤零零的数字。
     边界二：一条评论都没有 → 只写「评论」二字，下方给空态。 */
  const unresolved = comments.filter(
    (c) => !c.parentId && !c.systemNote && c.resolved !== true && isBlockingComment(c)
  ).length

  /* 哪些已解决的一级评论被点开了（默认全折叠）。 */
  const [opened, setOpened] = useState<Set<string>>(() => new Set())
  /* 哪条正在回复（一次只开一个，避免一排输入框）。 */
  const [replyingTo, setReplyingTo] = useState<string | null>(null)
  const [replyDraft, setReplyDraft] = useState('')
  /*
   * 新评论「需要处理」的复选，**默认勾上**。
   *
   * 默认值来自协议缺省：人写的一级评论算 blocking（挡「待澄清 → 澄清确认」的门），
   * 纯记录型的才需要人主动取消勾选。反过来（默认不挡）会让门形同虚设——
   * 人会忘记勾，而澄清确认正是最需要「这条到底处理完没有」的地方。
   */
  const [needsAction, setNeedsAction] = useState(true)

  function toggleOpen(id: string): void {
    setOpened((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /**
   * 标已解决 / 重新打开，**带滚动锚定**。
   *
   * ## 为什么要锚
   *
   * 这两个动作会换掉那条评论的高度（折叠成一行 ↔ 展开全文，实测差 218px）。
   * 内容一变高/变矮，浏览器会把 `scrollTop` 夹到新的合法范围内，用户看到的
   * 滚动位置就跳一下——在一屏有五六条评论时，跳完找不到刚才点的是哪条。
   *
   * ## 锚谁
   *
   * 锚**被点的那条评论**（`[data-cid]`）：记下它操作前距滚动容器顶的距离，
   * 操作后把这个距离还回去。写 `scrollTop` 放在 `requestAnimationFrame` 里：
   * 那次 DOM 变更还没提交，同一帧里改 `scrollTop` 会被随后的高度变化冲掉。
   * 用 `behavior: 'instant'` 而不是默认值：默认受 CSS `scroll-behavior` 影响，
   * 用户开了平滑滚动会看到一段滚动动画，那更像"跳"。
   */
  async function resolveAnchored(commentId: string, resolved: boolean): Promise<void> {
    const node = document.querySelector<HTMLElement>(`[data-cid="${commentId}"]`)
    const scroller = node?.closest<HTMLElement>('.bd__dtabs')
    const beforeTop = node && scroller ? node.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null
    await onResolve(commentId, resolved)
    if (beforeTop === null || !scroller) return
    requestAnimationFrame(() => {
      const after = document.querySelector<HTMLElement>(`[data-cid="${commentId}"]`)
      if (!after) return
      const topNow = after.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      scroller.scrollTop += Math.round(topNow - beforeTop)
    })
  }

  function openReply(id: string): void {
    setReplyingTo(id)
    setReplyDraft('')
  }

  /**
   * 删评论前的二次确认。
   *
   * **必须报出会连带删掉的回复数**：这条评论下面挂着三条回复时，
   * 只写「删掉这条评论？」不足以说明后果 —— 用户以为删掉的是自己那一段。
   * 回复数由调用方从 `thread.replies.length` 给出（与主进程 `removed - 1` 同一口径）。
   *
   * 用 `window.confirm` 而不是自造弹层：这是低频的破坏性操作，
   * 项目里没有现成的确认弹层组件，为一个按钮新造一个不划算。
   */
  async function confirmDelete(commentId: string, replyCount: number): Promise<void> {
    if (!onDelete) return
    const ok = window.confirm(
      replyCount > 0
        ? fill(t('cf.board.commentDeleteConfirmWith'), { n: String(replyCount) })
        : t('cf.board.commentDeleteConfirm')
    )
    if (!ok) return
    /* 接住异常：通道未注册 / 主进程报错时 `invoke` 会抛，不接住就是未处理的 rejection。 */
    try {
      await onDelete(commentId)
    } catch {
      /* 失败提示由上层统一弹（它知道该说什么），这里只保证 promise 不悬空。 */
    }
  }

  async function submitReply(): Promise<void> {
    const id = replyingTo
    if (!id) return
    const body = replyDraft.trim()
    if (!body) return
    await onReply(id, body)
    setReplyingTo(null)
    setReplyDraft('')
  }

  return (
    <>
      <div className="bd__dsechd bd__dsechd--row">
        {/* 计数口径见上方 `unresolved`（只数待处理的一级评论）。
            边界一：没有待处理的 → 走 sideCommentsDone，不留孤零零的数字。
            边界二：一条评论都没有 → 只写「评论」二字，下方给空态。 */}
        <span>
          {comments.length > 0
            ? unresolved > 0
              ? fill(t('cf.board.sideComments'), {
                  total: String(comments.length),
                  open: String(unresolved)
                })
              : fill(t('cf.board.sideCommentsDone'), { total: String(comments.length) })
            : t('cf.board.comments')}
        </span>
        {/* 标题右边的「最近操作时间」（由 `BoardCardDetail` 传进来；本组件不判时间）。 */}
        {headNote}
        {/* 一级评论排序：看板同款 .cf-seg，默认「最早」。只读态不显示。 */}
        {sortable && !readOnly && comments.length > 0 && (
          <SortSeg ariaLabel={t('cf.board.commentSortLabel')} newestFirst={newestFirst} onChange={setNewestFirst} />
        )}
      </div>

      {/* ── 顶部常驻回复框（B 站式）──
          不再把入口放在列表底部：评论一多，底部的「+ 写评论」要滚到最下面才看得见，
          而人想到「我要说一句」的时候通常正看着上面某条。放在顶部常驻、一眼在。
          收起态是一行占位（整行可点），展开态才挂编辑器 + 发送/取消。
          **左侧常驻当前用户头像**（B 站的输入框左边就是自己头像）：
          头像只画一次、不随收起/展开切换，所以它在外层；两种态共用同一行左对齐。
          归档只读态整块不渲染。 */}
      {!readOnly && (
        <div className="bd__creplytop">
          <CommentAvatar
            name={t('cf.localUser')}
            className="bd__cavatar--self"
            title={t('cf.localUser')}
          />
          <div className="bd__creplyfield">
            {editing ? (
              <div className="bd__composer">
                {/* 外壳 `.bd__fieldshell`（与描述编辑框逐字段一致）+
                    **浮层工具栏**（不传 `inlineToolbar` → 选中才出，不常驻）。 */}
                <div
                  className="bd__fieldshell"
                  /* 焦点离开整块就收起回单行占位：写到一半点别处，不该留着半截空框。
                     工具栏浮层是 portal 到 body 的，`contains` 判不出来，单独放行。
                     **有内容时不收**（`draft.trim()` 为真）——否则刚打两行字误点一下就没了。 */
                  onBlur={(e) => {
                    const next = e.relatedTarget as Node | null
                    const box = e.currentTarget
                    if (next && box.contains(next)) return
                    if (next instanceof Element && next.closest('.cf-rich__toolbar, .select-menu')) return
                    if (!draft.trim()) onEditingChange(false)
                  }}
                >
                  <RichText
                    value={draft}
                    resetKey={`comment-${comments.length}`}
                    name="comment"
                    className="bd__commentedit"
                    placeholder={t('cf.board.commentPlaceholder')}
                    onChange={onDraftChange}
                    onSubmit={() => onSubmit(needsAction)}
                    autoFocus
                  />
                  <div className="bd__composerft">
                    {/* 「需要处理」只属于**人写的一级评论**：AI 评论走服务层自写（不走这个输入框），
                        回复（二级）不承载 blocking，所以这个复选只出现在这块人用输入区里。 */}
                    <label className="bd__cblockingpick">
                      <input
                        type="checkbox"
                        name="commentNeedsAction"
                        checked={needsAction}
                        onChange={(e) => setNeedsAction(e.target.checked)}
                      />
                      {t('cf.board.commentNeedsAction')}
                    </label>
                    <button
                      className="btn btn--sm btn--ghost"
                      type="button"
                      onClick={() => onEditingChange(false)}
                    >
                      {t('cf.board.cancel')}
                    </button>
                    <button
                      className="btn btn--sm btn--primary"
                      type="button"
                      onClick={() => onSubmit(needsAction)}
                    >
                      {t('cf.board.commentSubmit')}
                    </button>
                  </div>
                </div>
                {emptyWarn && (
                  <div className="cf-setrow__note--warn">
                    <TriangleAlert size={12} />
                    {t('cf.board.commentEmpty')}
                  </div>
                )}
                {blocked.length > 0 && (
                  <div className="cf-setrow__note--warn">
                    <TriangleAlert size={12} />
                    {fill(t('cf.board.commentBlocked'), { names: blocked.join(', ') })}
                  </div>
                )}
                {/* 提交前的「带证据」提示：`.deva/art/article.md` 3.4 要的是每条评论带 commit link、
                    CR link 与验证证据（方便回溯），**不是**段落标题必须三段。所以这里只**建议**、不拦截：
                    普通灰字、不挂到已有评论上、不用橙色警告——「补充说明」型评论是合法的。
                    有内容才提示，空框时不叠第二条（空内容已由上面 commentEmpty 管）。 */}
                {draft.trim() && !commentHasEvidence(draft) && (
                  <div className="cf-setrow__note bd__cevidence">{t('cf.board.commentEvidenceHint')}</div>
                )}
              </div>
            ) : (
              /* 收起态：单行占位，整行是个按钮（键盘可达、语义是「开始写」）。 */
              <button
                className="bd__fieldshell bd__cplaceholder"
                type="button"
                /* 每次展开都是「写一条新评论」，复选回到默认勾选。不复位的话，上一条选了
                   「只留记录」会静默粘到下一条，而默认值恰恰是协议里人写评论的语义。 */
                onClick={() => {
                  setNeedsAction(true)
                  onEditingChange(true)
                }}
              >
                <span className="bd__cph">{t('cf.board.commentPlaceholder')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {comments.length === 0 && !editing && (
        <div className="bd__tabempty">{t('cf.board.noComments')}</div>
      )}

      <div className="bd__comments">
        {orderedThreads.map(({ root, replies }) => {
          /* 折叠判据：已解决 **且** 没有未解决的回响。后者在服务层重开时已保证，
             这里再判一次只是防御——手改文件把 resolved 写回 true 而回复还在时，不该藏话。 */
          const collapsed = root.resolved === true && !opened.has(root.id)
          const rootAI = isAI(root.authorId)
          /*
           * 加 @ 的判据：**这一条线有多条二级回复时**才加。
           * 只有一条时上下文明摆着是回给谁的，再加一句「@某人」是噪音。
           *
           * @ 谁：只能 @ 这条线的一级作者。原因：协议里二级的 `parentId` 被服务层
           * **上挂到一级父**，中间那个「回复的是哪条二级」不保留（见 `board.ts` 规则 2）。
           * 所以界面无从知道它具体回的是第几条，不猜——如实写「回复这条线」。
           */
          const showAt = replies.length > 1
          return (
            <div key={root.id} className="bd__thread">
              <CommentItem
                dataCid={root.id}
                name={root.authorName}
                ai={rootAI}
                time={relativeTime(root.createdAt, t)}
                resolved={root.resolved === true}
                resolvedLabel={t('cf.board.commentResolved')}
                aiLabel={t('cf.board.commentAi')}
                /* 待处理标记：**一级评论**才判（二级回复不承载 blocking），
                   已解决时组件内部不画。缺省判断（老数据按作者）统一走 shared，不在这里重写。 */
                blocking={isBlockingComment(root)}
                blockingLabel={t('cf.board.commentBlockingTag')}
                badge={
                  root.systemNote === 'advance-force'
                    ? t('cf.board.advanceForceNoteTitle')
                    : undefined
                }
                body={
                  /* 折叠态：一行中性摘要（`›` + 省略号摘要），hover 摘要转 `--fg`。正文不压灰。 */
                  collapsed ? (
                    <button
                      className="bd__ccollapsed"
                      type="button"
                      onClick={() => toggleOpen(root.id)}
                      title={t('cf.board.commentShow')}
                    >
                      <ChevronRight size={14} className="bd__cchev" aria-hidden="true" />
                      <span className="bd__csum">{plainPreview(root.body)}</span>
                    </button>
                  ) : (
                    /* 正文另起一块：评论内的 `##` 标题在这里被降级（CSS 作用域在 `.bd__cbody`）。 */
                    <MarkdownWithImages text={root.body} />
                  )
                }
                actions={
                  /* `readOnly` 下不给任何按钮，但**时间照留**——只读也要能看出这条多久前发的。
                     这条由 `CommentActions` 的结构保证：不传 `children` 就只剩时间。 */
                  !readOnly && (
                    <>
                      {root.resolved ? (
                        <>
                          <button
                            className="btn btn--sm btn--ghost bd__cact"
                            type="button"
                            onClick={() => toggleOpen(root.id)}
                          >
                            {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                            {collapsed ? t('cf.board.commentShow') : t('cf.board.commentHide')}
                          </button>
                          <button
                            className="btn btn--sm btn--ghost bd__cact"
                            type="button"
                            onClick={() => void resolveAnchored(root.id, false)}
                          >
                            {t('cf.board.commentReopen')}
                          </button>
                        </>
                      ) : (
                        <button
                          className="btn btn--sm btn--ghost bd__cact"
                          type="button"
                          onClick={() => void resolveAnchored(root.id, true)}
                        >
                          {t('cf.board.commentResolve')}
                        </button>
                      )}
                      {/* 「待处理 / 记录」切换：与「标已解决 / 重新打开」同一带，人可改一条一级评论
                          挡不挡澄清门。当前值走 `isBlockingComment`（带旧数据缺省），不在这里另判。
                          **只在还没解决、且不是系统留痕的一级评论上给**：已解决的评论点了徽标也不出现，
                          系统留痕（`systemNote`）永远不挡门——给它们留这个按钮，等于承诺一件不会发生的事。 */}
                      {onSetBlocking && !root.resolved && !root.systemNote && (
                        <button
                          className="btn btn--sm btn--ghost bd__cact"
                          type="button"
                          onClick={() => onSetBlocking(root.id, !isBlockingComment(root))}
                        >
                          {isBlockingComment(root)
                            ? t('cf.board.commentBlockingClear')
                            : t('cf.board.commentBlockingSet')}
                        </button>
                      )}
                      <button
                        className="btn btn--sm btn--ghost bd__cact"
                        type="button"
                        onClick={() => openReply(root.id)}
                      >
                        {t('cf.board.commentReply')}
                      </button>
                      {/*
                       * **删除入口放在最后、hover 转红**：破坏性操作，不该比「回复」更显眼。
                       * 二次确认用 `window.confirm` 并报出会连带删掉的回复数。
                       * 只在 `onDelete` 有值时渲染（预览态 / 无通道时不显示死按钮）。
                       */}
                      {onDelete && (
                        <button
                          className="btn btn--sm btn--ghost bd__cact bd__cact--danger"
                          type="button"
                          onClick={() => void confirmDelete(root.id, replies.length)}
                        >
                          {t('cf.board.commentDelete')}
                        </button>
                      )}
                    </>
                  )
                }
              />

              {/* 二级回复：**整组右缩 32px + 整体小一档 + 无任何分隔线**（见 `.bd__replies` 注释）。 */}
              {replies.length > 0 && (
                <div className="bd__replies">
                  {replies.map((r) => (
                    <CommentItem
                      key={r.id}
                      dataCid={r.id}
                      reply
                      name={r.authorName}
                      ai={isAI(r.authorId)}
                      aiLabel={t('cf.board.commentAi')}
                      badge={
                        r.systemNote === 'advance-force'
                          ? t('cf.board.advanceForceNoteTitle')
                          : undefined
                      }
                      time={relativeTime(r.createdAt, t)}
                      /* @ 被回复的人：多条二级时才加（单条上下文明摆着是回给谁的）。
                         强调用 accent 色 + 600 字重，不另造颜色。 */
                      at={showAt ? <span className="bd__cat">@{root.authorName}</span> : undefined}
                      body={<MarkdownWithImages text={r.body} />}
                      actions={
                        !readOnly && (
                          <>
                            <button
                              className="btn btn--sm btn--ghost bd__cact"
                              type="button"
                              onClick={() => openReply(r.id)}
                            >
                              {t('cf.board.commentReply')}
                            </button>
                            {/*
                             * 二级（回复）也能删，但它**不带回复**（只有两级），
                             * 所以第二个参数恒为 0，确认文案就是「删掉这条评论？」。
                             */}
                            {onDelete && (
                              <button
                                className="btn btn--sm btn--ghost bd__cact bd__cact--danger"
                                type="button"
                                onClick={() => void confirmDelete(r.id, 0)}
                              >
                                {t('cf.board.commentDelete')}
                              </button>
                            )}
                          </>
                        )
                      }
                    />
                  ))}
                </div>
              )}

              {/* 就地回复框：挂在被回复的这条下面，与正文同宽，不另起弹层。
                  外层 `.bd__fieldshell` 给统一边界（与描述编辑框一致）；
                  工具栏仍走浮层（不传 `inlineToolbar`），选中才出。 */}
              {!readOnly && replyingTo !== null && belongsHere(replyingTo, root, replies) && (
                <div className="bd__replybox bd__fieldshell">
                  <RichText
                    value={replyDraft}
                    resetKey={`reply-${replyingTo}`}
                    name={`reply-${replyingTo}`}
                    className="bd__commentedit"
                    placeholder={t('cf.board.replyPlaceholder')}
                    onChange={setReplyDraft}
                    onSubmit={() => void submitReply()}
                    autoFocus
                  />
                  <div className="bd__composerft">
                    <button
                      className="btn btn--sm btn--ghost"
                      type="button"
                      onClick={() => setReplyingTo(null)}
                    >
                      {t('cf.board.cancel')}
                    </button>
                    <button
                      className="btn btn--sm btn--primary"
                      type="button"
                      onClick={() => void submitReply()}
                    >
                      {t('cf.board.commentSubmit')}
                    </button>
                  </div>
                  {/* 与一级评论同一个「带证据」提示（只建议、不拦截），理由见顶部 composer 处。 */}
                  {replyDraft.trim() && !commentHasEvidence(replyDraft) && (
                    <div className="cf-setrow__note bd__cevidence">{t('cf.board.commentEvidenceHint')}</div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </>
  )
}

/** 这条回复框该挂在哪个线程里：被回复的 id 是这条一级、或它名下的某条二级。 */
function belongsHere(replyingTo: string, root: BoardComment, replies: BoardComment[]): boolean {
  return replyingTo === root.id || replies.some((r) => r.id === replyingTo)
}

/**
 * 折叠态的摘要：去掉 Markdown 记号的纯文本前 60 字。
 *
 * 不渲染 Markdown 再截：那要先挂一个完整渲染器、再靠 CSS 截断，几十条评论一起折时会明显卡。
 * 也不需要精确——它只是「这条大概讲什么」，点开就有全文。
 */
function plainPreview(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>~-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > 60 ? `${plain.slice(0, 60)}…` : plain
}
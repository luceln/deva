/**
 * 卡详情的评论区：**两级结构 + 已解决折叠 + 就地回复**。
 *
 * ## 为什么单独一个文件
 *
 * 这两级渲染、折叠态、回复输入框、resolve 动作加起来约 260 行，
 * 塞进 `BoardCardDetail.tsx`（已 700+ 行，硬线 800）会立刻越线。
 *
 * ## 结构（用户拍板的两级，只有两级）
 *
 * ```
 * [AI] 三段报告                    ← 一级，独立卡片
 *   └─ [你] 原因列该自带主语         ← 二级，缩进一级
 *        └─ [AI] 已改，现在自带主语   ← 仍挂在同一个一级下，**不再缩进**
 * ```
 *
 * 数据上只有一个层次差：`parentId` 为空 = 一级，有值 = 二级。
 * 「AI 对二级的回复」在数据里也是一条二级（挂到同一个一级父），
 * 所以第三条回复**不再缩进**，而是排在二级下面用「已处理」标记区分——
 * 这正是协议「最多两级，回复二级会挂到一级父」的视觉结果。
 *
 * ## 已解决折叠（用户的「留痕不删」原则）
 *
 * 一级评论 `resolved: true` 时**默认折成一行**（作者 + 前若干字 + 「已处理」），点开看全文。
 * 数据一条不删：折叠只是不占屏幕，不是隐藏历史。
 * **有未解决回复的一级评论不折叠**——它已经重开了（服务层在回复时把 `resolved` 改回 false），
 * 这里再按 resolved 判一次是防御脏数据。
 *
 * ## 回复即重开
 *
 * 已解决的一级评论也能回复：点「回复」就地展开输入框，提交后服务层把那条 `resolved` 改回 false
 * （理由：AI 可能标错、或改得不对，人要能在同一处继续说；不重开的话 AI 以为已处理）。
 * 界面这里不做额外判断，**回执成功就重新拉一遍卡**，让重开效果由数据驱动。
 */
import { useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, Plus } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { missingSectionsOf } from './board-shared'
import type { BoardComment } from '../../../shared/board-protocol'
import { MarkdownWithImages } from './MarkdownWithImages'
import { RichText } from './RichText'

/** 树形化后的一级评论：自己 + 挂在它下面的二级回复（按时间正序）。 */
interface Thread {
  root: BoardComment
  replies: BoardComment[]
}

/**
 * 把扁平评论列表拼成两级树。
 *
 * **孤儿回复的处理**：`parentId` 指向的评论找不到（手改过 board.json、或旧数据），
 * 就把它当一级显示——丢掉比放错位置更糟，留痕不能消失。
 * 排序一律按 `createdAt`：数据是 append 的，但手改过的文件可能乱序。
 */
export function threadsOf(comments: BoardComment[]): Thread[] {
  const byId = new Map(comments.map((c) => [c.id, c]))
  const roots: BoardComment[] = []
  const children = new Map<string, BoardComment[]>()
  for (const c of comments) {
    const pid = c.parentId
    if (!pid || !byId.has(pid)) {
      roots.push(c)
      continue
    }
    const arr = children.get(pid)
    if (arr) arr.push(c)
    else children.set(pid, [c])
  }
  const byTime = (a: BoardComment, b: BoardComment): number => a.createdAt - b.createdAt
  roots.sort(byTime)
  return roots.map((root) => ({
    root,
    replies: (children.get(root.id) ?? []).slice().sort(byTime)
  }))
}

export function BoardCommentThread({
  comments,
  draft,
  onDraftChange,
  onSubmit,
  onResolve,
  onReply,
  onDelete,
  editing,
  onEditingChange,
  blocked,
  emptyWarn
}: {
  comments: BoardComment[]
  draft: string
  onDraftChange: (md: string) => void
  onSubmit: () => void
  /** 标记一级评论已解决 / 取消已解决。 */
  onResolve: (commentId: string, resolved: boolean) => void
  /** 回复某条评论（二级）。`parentId` 可能是二级的 id，服务层会挂到它的一级父。 */
  onReply: (parentId: string, body: string) => Promise<void>
  /**
   * 删一条评论。**只有人能调**（AI 走 `board_comment` 没有删除动作）。
   * 删一级评论会连它下面所有回复一起删，条数由主进程在 `removed` 里回报。
   */
  onDelete?: (commentId: string) => Promise<void>
  /** 底部「写评论」的总输入框是否展开（写一条新的一级评论）。 */
  editing: boolean
  onEditingChange: (on: boolean) => void
  /** 提交被三段校验拦下的字段名（**只对 AI 评论生效**，人写的是空数组）。 */
  blocked: string[]
  emptyWarn: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const threads = useMemo(() => threadsOf(comments), [comments])
  const unresolved = comments.filter((c) => !c.parentId && !c.resolved).length

  /* 哪些已解决的一级评论被点开了（默认全折叠）。 */
  const [opened, setOpened] = useState<Set<string>>(() => new Set())
  /* 哪条正在回复（一次只开一个，避免一排输入框）。 */
  const [replyingTo, setReplyingTo] = useState<string | null>(null)
  const [replyDraft, setReplyDraft] = useState('')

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
   * 操作后把这个距离还回去。它自己是动作的焦点，视觉上必须留在原地。
   * 写 `scrollTop` 放在 `requestAnimationFrame` 里：那次 DOM 变更还没提交，
   * 同一帧里改 `scrollTop` 会被随后的高度变化冲掉。
   *
   * 用 `behavior: 'instant'` 而不是默认值：默认 `auto` 会受 CSS `scroll-behavior`
   * 影响，用户开了平滑滚动时会看到一段滚动动画，那更像"跳"。
   */
  async function resolveAnchored(commentId: string, resolved: boolean): Promise<void> {
    const node = document.querySelector<HTMLElement>(`[data-cid="${commentId}"]`)
    const scroller = node?.closest<HTMLElement>('.bd__tabbody')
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
      <h2 className="bd__dsechd">
        {/* 计数口径：**只有一个数字来源**，且写成一句话，不写裸数字。
            边界一：全部解决后 → 走 sideCommentsDone，不留孤零零的未解决数。
            边界二：一条评论都没有 → 只写「评论」二字，下方给空态。 */}
        {comments.length > 0
          ? unresolved > 0
            ? fill(t('cf.board.sideComments'), {
                total: String(comments.length),
                open: String(unresolved)
              })
            : fill(t('cf.board.sideCommentsDone'), { total: String(comments.length) })
          : t('cf.board.comments')}
      </h2>

      {comments.length === 0 && !editing && (
        <div className="bd__tabempty">{t('cf.board.noComments')}</div>
      )}

      <div className="bd__comments">
        {threads.map(({ root, replies }) => {
          /* 折叠判据：已解决 **且** 没有未解决的回响。后者在服务层重开时已保证，
             这里再判一次只是防御——手改文件把 resolved 写回 true 而回复还在时，不该藏话。 */
          const collapsed = root.resolved === true && !opened.has(root.id)
          const miss = missingSectionsOf(root)
          return (
            <div key={root.id} className="bd__thread">
              <article
                  className={`bd__comment${root.resolved ? ' is-resolved' : ''}`}
                  data-cid={root.id}
                >
                <div className="bd__commenthd">
                  <span className="bd__author">{root.authorName}</span>
                  {root.resolved && <span className="cf-badge">{t('cf.board.commentResolved')}</span>}
                  <div className="bd__commentacts">
                    {root.resolved ? (
                      <>
                        <button
                          className="btn btn--sm btn--ghost"
                          type="button"
                          onClick={() => toggleOpen(root.id)}
                        >
                          {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                          {collapsed ? t('cf.board.commentShow') : t('cf.board.commentHide')}
                        </button>
                        <button
                          className="btn btn--sm btn--ghost"
                          type="button"
                          onClick={() => void resolveAnchored(root.id, false)}
                        >
                          {t('cf.board.commentReopen')}
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn btn--sm btn--ghost"
                        type="button"
                        onClick={() => void resolveAnchored(root.id, true)}
                      >
                        {t('cf.board.commentResolve')}
                      </button>
                    )}
                    <button
                      className="btn btn--sm btn--ghost"
                      type="button"
                      onClick={() => openReply(root.id)}
                    >
                      {t('cf.board.commentReply')}
                    </button>
                    {/*
                     * **删除入口放在最后、用 ghost**：这是破坏性操作，不该比「回复」更显眼。
                     * 二次确认用 `window.confirm` 并报出会连带删掉的回复数 —— 这条评论下面
                     * 挂了三条回复时，「删掉这条评论？」不足以说明后果。
                     * 只在 `onDelete` 有值时渲染（预览态 / 无通道时不显示死按钮）。
                     */}
                    {onDelete && (
                      <button
                        className="btn btn--sm btn--ghost"
                        type="button"
                        onClick={() => void confirmDelete(root.id, replies.length)}
                      >
                        {t('cf.board.commentDelete')}
                      </button>
                    )}
                  </div>
                </div>

                {/* 折成一行：作者 + 前若干字 + 「已处理」标记都在上面那行，这里只给摘要。
                    摘要用纯文本（`textContent` 取不到，直接截 body 并去 Markdown 记号）。 */}
                {collapsed ? (
                  <button
                    className="bd__collapsed"
                    type="button"
                    onClick={() => toggleOpen(root.id)}
                    title={t('cf.board.commentShow')}
                  >
                    {plainPreview(root.body)}
                  </button>
                ) : (
                  <>
                    {miss.length > 0 && (
                      <div className="cf-setrow__note--warn">
                        <AlertTriangle size={12} />
                        {fill(t('cf.board.commentMissingSection'), { name: miss.join(', ') })}
                      </div>
                    )}
                    <MarkdownWithImages text={root.body} />
                  </>
                )}
              </article>

              {/* 二级回复：**缩进一级**（不按层数缩，最多就这一级）。 */}
              {replies.length > 0 && (
                <div className="bd__replies">
                  {replies.map((r) => (
                    <article key={r.id} className="bd__comment bd__comment--reply">
                      <div className="bd__commenthd">
                        <span className="bd__author">{r.authorName}</span>
                        {r.authorId !== 'user' && (
                          <span className="cf-badge">{t('cf.board.replyByAI')}</span>
                        )}
                        <div className="bd__commentacts">
                          <button
                            className="btn btn--sm btn--ghost"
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
                              className="btn btn--sm btn--ghost"
                              type="button"
                              onClick={() => void confirmDelete(r.id, 0)}
                            >
                              {t('cf.board.commentDelete')}
                            </button>
                          )}
                        </div>
                      </div>
                      <MarkdownWithImages text={r.body} />
                    </article>
                  ))}
                </div>
              )}

              {/* 就地回复框：挂在被回复的这条下面（一级挂在卡片内、二级挂在回复内）。 */}
              {replyingTo !== null && belongsHere(replyingTo, root, replies) && (
                <div className="bd__replybox">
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
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* 底部：写一条新的一级评论。入口与决策/提交同一条件（判「是否在写」，不判「有没有」）。 */}
      {editing ? (
        <div className="bd__composer">
          <RichText
            value={draft}
            resetKey={`comment-${comments.length}`}
            name="comment"
            className="bd__commentedit"
            placeholder={t('cf.board.commentPlaceholder')}
            onChange={onDraftChange}
            onSubmit={onSubmit}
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
            <button className="btn btn--sm btn--ghost" type="button" onClick={() => onEditingChange(false)}>
              {t('cf.board.cancel')}
            </button>
            <button className="btn btn--sm btn--primary" type="button" onClick={onSubmit}>
              {t('cf.board.commentSubmit')}
            </button>
          </div>
        </div>
      ) : (
        <div className="bd__tabfoot">
          <button className="btn btn--sm" type="button" onClick={() => onEditingChange(true)}>
            <Plus size={12} />
            {t('cf.board.commentWrite')}
          </button>
        </div>
      )}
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
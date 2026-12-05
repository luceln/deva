/**
 * 提交详情页：标题栏（短 sha + 消息 + 统计）→ 左文件列表 / 右 diff → 底部整宽评论。
 *
 * ## 为什么评论横跨底部，不塞进右栏
 *
 * 评论是**针对整次提交**的评审意见，不是针对某个文件的行内评论。
 * 塞在右栏会让人以为「这条意见只属于这个文件」，而且右栏被文件列表挤窄后连一行 diff 都放不下。
 * 所以结构是：分栏在上，评论区横跨整个宽度垫在下面。
 *
 * ## 评论与卡详情**同一套视觉与同一条两级规则**
 *
 * 积木来自 `BoardCommentItems`（`CommentItem` / `CommentAvatar` /
 * `threadsOf`），两级规则全在 `board.css` 的 `.bd__thread` / `.bd__replies` 段：
 * 一级之间贯穿浅色分割线、二级大幅缩进到一级作者列、整体小一档、二级不带任何分隔线。
 * 这里只负责传数据与「回复」按钮，**不另写一套样式**——两处观感一致靠的是同一批类名。
 *
 * 提交评论的 `authorId` 是**可选**字段（旧数据可能缺省）：缺省时按人对待、
 * 不挂 AI 徽标（判据见 `BoardCommentItems` 顶部注释）。
 *
 * ## 视觉必须是 Deva 的，不是 GitHub 的
 *
 * diff 直接复用产品已有的 `.diffview` / `.diffview__line` / `.diffview__no` /
 * `.diffview__sign` / `.diffview__text`（定义在 `styles/app.css`，与仓库里其它 diff 视图同一套），
 * 它们用 `--diff-add-bg` / `--diff-del-bg` / `--diff-add-fg` / `--diff-del-fg` 这组**降饱和**变量，
 * 不是 GitHub 那种纯绿纯红。hunk 头走 `--bg-active` + `--accent`，与产品一致。
 *
 * **不自造配色**：这里一个十六进制值都不写，全部走变量。判断标准是把它和卡详情页并排看不出来
 * 「这是另一个应用」。
 *
 * ## diff 行结构照主进程来
 *
 * 主进程 `main/services/git.ts` 的 `parseUnifiedDiff` 产出
 * `{ type: 'hunk' | 'add' | 'del' | 'ctx', text, oldNo?, newNo? }`。
 * 这里**用同一个形状渲染**，以后接真实数据时这一层不用改。
 *
 * ## 不做的两件事
 *
 * - **不折叠未改动区域**：mock 阶段给静态渲染就够。
 * - **不提供 diff 上的行内评论**：评论挂在整次提交上（见上）。
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, FileDiff } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { MarkdownWithImages } from './MarkdownWithImages'
import { RichText } from './RichText'
import { CommentAvatar, CommentItem, isAI, threadsOf } from './BoardCommentItems'
import { absoluteTime, shortSha } from './board-shared'
import type { BoardCommitRef, BoardCommitFile, BoardCommitComment, BoardDiffLine } from './board-api'
import './board-commit.css'

/** 文件列表里每一行显示什么名字。
 *
 *  **只显示文件名，不显示目录**：左栏 220px 装不下路径，截成 `…/redesign/boa...` 以后
 *  同一目录下的几个文件会显示成同一串，点哪个都分不清（实测确实如此）。
 *  完整路径在按钮的 `title` 与右侧 diff 头部，需要时可查。
 *
 *  **同一列表里出现同名文件时回退到「父目录/文件名」**：一次提交里 `a/index.ts` 与
 *  `b/index.ts` 是真实会有的情况，只留文件名会让这两行再次变成同一串。
 */
function fileLabels(paths: string[]): (path: string) => string {
  const nameCount = new Map<string, number>()
  for (const p of paths) {
    const base = p.split('/').pop() ?? p
    nameCount.set(base, (nameCount.get(base) ?? 0) + 1)
  }
  return (path: string): string => {
    const parts = path.split('/')
    const base = parts[parts.length - 1] ?? path
    const dup = (nameCount.get(base) ?? 0) > 1
    return dup && parts.length >= 2 ? `${parts[parts.length - 2]}/${base}` : base
  }
}

export function BoardCommitDetail({
  commit,
  files,
  comments,
  onBack,
  onAddComment,
  onAddReply
}: {
  commit: BoardCommitRef
  files: BoardCommitFile[]
  comments: BoardCommitComment[]
  onBack: () => void
  /** 提交一条针对这次提交的评论（一级）。**不套三段校验**（那是结构化报告评论的要求）。 */
  onAddComment: (body: string) => Promise<void>
  /**
   * 回复某条提交评论（二级）。`parentId` 可能指向一级、也可能指向二级——
   * 服务层口径与卡评论一致（指向二级时挂到它的一级父），界面不替它做这个转换。
   *
   * **接线已通**：`preload` 的 `addCommitComment` 收 4 个参数（含 `parentId`），
   * `taskboard:add-commit-comment` 的 handler 透传它，`BoardPane` 已传 `onAddReply`
   * （取自 `boardApi().commitReplyChannel()`，把 `(cardId, sha, parentId, body)` 转成
   * `(cardId, sha, body, parentId)`）。缺省时列表照常渲染，只是没有「回复」按钮。
   */
  onAddReply?: (parentId: string, body: string) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  /* 选中的文件：默认第一个。`active` 存路径而不是下标——文件列表顺序可能变。 */
  const [activePath, setActivePath] = useState<string | null>(files[0]?.path ?? null)
  const [draft, setDraft] = useState('')
  const [commentKey, setCommentKey] = useState(0)
  const [emptyWarn, setEmptyWarn] = useState(false)
  const [busy, setBusy] = useState(false)
  /* 哪条正在回复（一次只开一个框，避免一排输入框）+ 它的草稿。 */
  const [replyingTo, setReplyingTo] = useState<string | null>(null)
  const [replyDraft, setReplyDraft] = useState('')
  const [replyBusy, setReplyBusy] = useState(false)
  /* 一级排序：默认最早在上（与卡评论一致）。只翻一级，二级随父走、组内不动。 */
  const [newestFirst, setNewestFirst] = useState(false)

  /* 换提交：连正在回复的框一起收掉，否则会把上一提交的回复草稿发给新提交。 */
  useEffect(() => {
    setActivePath(files[0]?.path ?? null)
    setDraft('')
    setCommentKey((k) => k + 1)
    setEmptyWarn(false)
    setReplyingTo(null)
    setReplyDraft('')
  }, [commit.sha]) // eslint-disable-line react-hooks/exhaustive-deps -- 只在换提交时重置

  /* 两级树：与卡评论同一份 `threadsOf`（孤儿回复当一级显示，按 createdAt 正序）。
     一级排序只翻一级的顺序，二级随父走、组内顺序不变。 */
  const threads = useMemo(() => threadsOf(comments), [comments])
  const orderedThreads = useMemo(
    () => (newestFirst ? [...threads].reverse() : threads),
    [threads, newestFirst]
  )

  const active = files.find((f) => f.path === activePath) ?? files[0]

  /* 文件列表的显示名：`fileLabels` 一次算好，避免每行都扫一遍全列表。 */
  const label = fileLabels(files.map((f) => f.path))

  async function submit(): Promise<void> {
    /* 只有「还没开始写」这一条拦截。**不做三段校验**：
       这是 CR 式的普通评审意见，要求按模板分段只会让人写不出来。 */
    if (!draft.trim()) {
      setEmptyWarn(true)
      return
    }
    setBusy(true)
    await onAddComment(draft)
    setBusy(false)
    setDraft('')
    setCommentKey((k) => k + 1)
    setEmptyWarn(false)
  }

  /**
   * 提交一条二级回复。
   *
   * `parentId` 传**被点的那个 id 原样**：指一级还是二级由服务层归一（与卡评论同口径），
   * 界面不在这里做「二级往上挂一级」的转换——两处各算一遍就会有两套规则。
   */
  async function submitReply(): Promise<void> {
    const id = replyingTo
    if (!id || !onAddReply) return
    const body = replyDraft.trim()
    if (!body) return
    setReplyBusy(true)
    await onAddReply(id, body)
    setReplyBusy(false)
    setReplyingTo(null)
    setReplyDraft('')
  }

  /* 标题栏的增删合计：提交自己带就用它，不带就从文件列表求和。
     **不能因为提交对象缺这两个字段就不显示**——文件列表是同一个数据的明细，
     两者对不上才是 bug，而「顶部空着」看不出是数据缺还是本来没有改动。 */
  const totals =
    typeof commit.additions === 'number' && typeof commit.deletions === 'number'
      ? { add: commit.additions, del: commit.deletions }
      : files.length > 0
        ? files.reduce(
            (acc, f) => ({ add: acc.add + f.additions, del: acc.del + f.deletions }),
            { add: 0, del: 0 }
          )
        : null

  /** 行号列：`add` 只有新行号、`del` 只有旧行号、`ctx` 两列都有。 */
  function lineNos(line: BoardDiffLine): { old: string; neu: string } {
    return {
      old: line.oldNo === undefined ? '' : String(line.oldNo),
      neu: line.newNo === undefined ? '' : String(line.newNo)
    }
  }

  return (
    <main className="cf-conv bd bd__commitpage">
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {t('cf.board.commitBack')}
        </button>
      </div>

      <div className="bd__detailscroll">
        <div className="bd__dcol">
          {/* 标题区：与卡详情页同一个形状（序号行 + 大标题 + 属性行）。
              提交的「序号」是短 sha，「大标题」是提交消息，「属性行」是时间 / 作者 / 增删。 */}
          <div className="bd__dhead">
            <span className="bd__dheadseq">
              <span className="bd__commitsha">{shortSha(commit.sha)}</span>
            </span>
            <h1 className="bd__detailtitle">{commit.message}</h1>
            <div className="bd__commitheadmeta">
              {commit.author && <span>{commit.author}</span>}
              {commit.at !== undefined && <time dateTime={new Date(commit.at).toISOString()}>{absoluteTime(commit.at)}</time>}
              {totals && (
                <span className="bd__commitstat">
                  +{totals.add} -{totals.del}
                </span>
              )}
            </div>
          </div>

          {/* 分栏：左文件列表、右 diff。**都在 `.bd__dcol` 里**，宽度与卡详情页正文一致
              （900px 居中），这样两个页面左右边界对得上。
              **文件为 0 时不渲染分栏**：一个 220px 的空列表 + 20px 空 diff 框只是个壳，
              读者会以为在读的东西还没加载出来。改给一行解释。 */}
          {files.length === 0 ? (
            <div className="cf-empty">{t('cf.board.commitNoFiles')}</div>
          ) : (
            <div className="bd__diffwrap">
              <aside className="bd__difffiles">
                <div className="bd__difffileshd">
                  {fill(t('cf.board.commitFiles'), { n: String(files.length) })}
                </div>
                <ul className="bd__difffilelist">
                  {files.map((f) => (
                    <li key={f.path}>
                      <button
                        className={`bd__difffile${f.path === active?.path ? ' is-on' : ''}`}
                        type="button"
                        title={f.path}
                        onClick={() => setActivePath(f.path)}
                      >
                        <FileDiff size={12} aria-hidden />
                        <span className="bd__difffilename">{label(f.path)}</span>
                        <span className="bd__commitstat">
                          +{f.additions} -{f.deletions}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </aside>

              {/* 右边：选中文件的 diff。**用产品的 `.diffview` 一套类**，不另造配色。 */}
              <div className="bd__diffbody">
                <div className="bd__diffpath">{active?.path}</div>
                <div className="diffview bd__diffcode">
                  {(active?.lines ?? []).map((line, i) => {
                    const nos = lineNos(line)
                    /* hunk 头：产品里是 `.diffview__line.hunk`（`--bg-active` 底 + `--accent` 字）。 */
                    if (line.type === 'hunk') {
                      return (
                        <div key={`h${i}`} className="diffview__line hunk">
                          <span className="diffview__no" />
                          <span className="diffview__no" />
                          <span className="diffview__sign" />
                          <span className="diffview__text">{line.text}</span>
                        </div>
                      )
                    }
                    return (
                      <div key={`l${i}`} className={`diffview__line ${line.type}`}>
                        <span className="diffview__no">{nos.old}</span>
                        <span className="diffview__no">{nos.neu}</span>
                        <span className="diffview__sign">
                          {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}
                        </span>
                        <span className="diffview__text">{line.text}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}

          {/* 评论：**横跨整个宽度**，在分栏下方。它针对整次提交，不针对某个文件。
              视觉与卡详情评论区**同一套积木**（`BoardCommentItems`）：元信息行、正文、
              常驻操作行（时间在前）、一级之间的贯穿分割线；二级大幅缩进、整体小一档、
              **二级无任何分隔线**。两级规则与 `.bd__replies` 那段 CSS 是同一套，
              改版式只改那一处，这里不用动。 */}
          <section className="bd__dsec">
            <div className="bd__dsechd bd__dsechd--row">
              <span>
                {comments.length > 0
                  ? fill(t('cf.board.commitComments'), { n: String(comments.length) })
                  : t('cf.board.comments')}
              </span>
              {/* 一级排序：与卡评论同一套 .cf-seg，默认「最早」；二级随父走、组内不动。 */}
              {comments.length > 0 && (
                <div className="cf-seg bd__seg" role="radiogroup" aria-label={t('cf.board.commentSortLabel')}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!newestFirst}
                    className={`cf-seg__opt${!newestFirst ? ' is-on' : ''}`}
                    onClick={() => setNewestFirst(false)}
                  >
                    {t('cf.board.segOldest')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={newestFirst}
                    className={`cf-seg__opt${newestFirst ? ' is-on' : ''}`}
                    onClick={() => setNewestFirst(true)}
                  >
                    {t('cf.board.segNewest')}
                  </button>
                </div>
              )}
            </div>
            {/* 自己的回复框先写、列表在后——与卡详情一致（B 站式：想说一句就在顶部说）。 */}
            <div className="bd__creplytop">
              <CommentAvatar
                name={t('cf.localUser')}
                className="bd__cavatar--self"
                title={t('cf.localUser')}
              />
              <div className="bd__creplyfield">
                <div className="bd__fieldshell">
                  <RichText
                    value={draft}
                    resetKey={`commit-${commit.sha}-${commentKey}`}
                    name="commit-comment"
                    className="bd__commentedit"
                    placeholder={t('cf.board.commitCommentPlaceholder')}
                    onChange={(md) => {
                      setDraft(md)
                      if (emptyWarn) setEmptyWarn(false)
                    }}
                    /* `Ctrl/Cmd + Enter` 提交（与卡评论一致）。 */
                    onSubmit={() => void submit()}
                  />
                  <div className="bd__composerft">
                    <button
                      className="btn btn--sm btn--primary"
                      type="button"
                      disabled={busy}
                      onClick={() => void submit()}
                    >
                      {t('cf.board.commentSubmit')}
                    </button>
                  </div>
                </div>
                {emptyWarn && (
                  <div className="cf-setrow__note--warn">{t('cf.board.commentEmpty')}</div>
                )}
              </div>
            </div>
            {comments.length === 0 ? (
              <div className="cf-empty">{t('cf.board.noComments')}</div>
            ) : (
              <div className="bd__comments">
                {orderedThreads.map(({ root, replies }) => {
                  /*
                   * 加 @ 的判据：**这一条线有多条二级回复时**才加（与卡评论同一条规则）。
                   * @ 谁：只能 @ 这条线的一级作者——服务层把二级的 `parentId` 上挂到一级父，
                   * 中间「回的是哪条二级」不保留，界面不猜。
                   */
                  const showAt = replies.length > 1
                  const rootAI = isAI(root.authorId)
                  return (
                    <div key={root.id} className="bd__thread">
                      <CommentItem
                        name={root.author}
                        ai={rootAI}
                        aiLabel={t('cf.board.commentAi')}
                        time={root.createdAt === undefined ? undefined : absoluteTime(root.createdAt)}
                        resolved={root.resolved === true}
                        resolvedLabel={t('cf.board.commentResolved')}
                        body={<MarkdownWithImages text={root.body} />}
                        actions={
                          /* 没有回复通道时不给按钮（预览/真机都可能是这种降级）。 */
                          onAddReply ? (
                            <button
                              className="btn btn--sm btn--ghost bd__cact"
                              type="button"
                              onClick={() => {
                                setReplyingTo(root.id)
                                setReplyDraft('')
                              }}
                            >
                              {t('cf.board.commentReply')}
                            </button>
                          ) : undefined
                        }
                      />

                      {replies.length > 0 && (
                        <div className="bd__replies">
                          {replies.map((r) => (
                            <CommentItem
                              key={r.id}
                              reply
                              name={r.author}
                              ai={isAI(r.authorId)}
                              aiLabel={t('cf.board.commentAi')}
                              time={r.createdAt === undefined ? undefined : absoluteTime(r.createdAt)}
                              /* 二级不承载 resolved（协议注释已注明）：这里不传，自然不画徽标。 */
                              at={
                                showAt ? (
                                  <span className="bd__cat">@{root.author}</span>
                                ) : undefined
                              }
                              body={<MarkdownWithImages text={r.body} />}
                              actions={
                                onAddReply ? (
                                  <button
                                    className="btn btn--sm btn--ghost bd__cact"
                                    type="button"
                                    onClick={() => {
                                      setReplyingTo(r.id)
                                      setReplyDraft('')
                                    }}
                                  >
                                    {t('cf.board.commentReply')}
                                  </button>
                                ) : undefined
                              }
                            />
                          ))}
                        </div>
                      )}

                      {/* 就地回复框：挂在被回复的这条下面、**与二级同列**（同卡评论的 `.bd__replybox`）。 */}
                      {onAddReply &&
                        replyingTo !== null &&
                        (replyingTo === root.id || replies.some((r) => r.id === replyingTo)) && (
                          <div className="bd__replybox bd__fieldshell">
                            <RichText
                              value={replyDraft}
                              resetKey={`commit-reply-${replyingTo}`}
                              name={`commit-reply-${replyingTo}`}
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
                                disabled={replyBusy}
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
            )}
          </section>
        </div>
      </div>
    </main>
  )
}
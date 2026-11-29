/**
 * 提交详情页：标题栏（短 sha + 消息 + 统计）→ 左文件列表 / 右 diff → 底部整宽评论。
 *
 * ## 为什么评论横跨底部，不塞进右栏
 *
 * 评论是**针对整次提交**的评审意见，不是针对某个文件的行内评论。
 * 塞在右栏会让人以为「这条意见只属于这个文件」，而且右栏被文件列表挤窄后连一行 diff 都放不下。
 * 所以结构是：分栏在上，评论区横跨整个宽度垫在下面。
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
import { useEffect, useState } from 'react'
import { ChevronLeft, FileDiff } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { MarkdownWithImages } from './MarkdownWithImages'
import { RichText } from './RichText'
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
  onAddComment
}: {
  commit: BoardCommitRef
  files: BoardCommitFile[]
  comments: BoardCommitComment[]
  onBack: () => void
  /** 提交一条针对这次提交的评论。**不套三段校验**（那是结构化报告评论的要求）。 */
  onAddComment: (body: string) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  /* 选中的文件：默认第一个。`active` 存路径而不是下标——文件列表顺序可能变。 */
  const [activePath, setActivePath] = useState<string | null>(files[0]?.path ?? null)
  const [draft, setDraft] = useState('')
  const [commentKey, setCommentKey] = useState(0)
  const [emptyWarn, setEmptyWarn] = useState(false)
  const [busy, setBusy] = useState(false)

  /* 换了提交就回到第一个文件、清空草稿：否则会拿上一次的选中文件对着新提交。 */
  useEffect(() => {
    setActivePath(files[0]?.path ?? null)
    setDraft('')
    setCommentKey((k) => k + 1)
    setEmptyWarn(false)
  }, [commit.sha]) // eslint-disable-line react-hooks/exhaustive-deps -- 只在换提交时重置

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

          {/* 评论：**横跨整个宽度**，在分栏下方。它针对整次提交，不针对某个文件。 */}
          <section className="bd__dsec">
            <h2 className="bd__dsechd">
              {comments.length > 0
                ? fill(t('cf.board.commitComments'), { n: String(comments.length) })
                : t('cf.board.comments')}
            </h2>
            {comments.length === 0 ? (
              <div className="cf-empty">{t('cf.board.noComments')}</div>
            ) : (
              <div className="bd__comments">
                {comments.map((c) => (
                  <div key={c.id} className="bd__comment">
                    <div className="bd__commenthd">
                      <span className="bd__commentauthor">{c.author}</span>
                      {c.createdAt !== undefined && (
                        <span className="bd__committime">{absoluteTime(c.createdAt)}</span>
                      )}
                    </div>
                    <div className="bd__commentbody">
                      <MarkdownWithImages text={c.body} />
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="bd__composer">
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
              {emptyWarn && <div className="cf-setrow__note--warn">{t('cf.board.commentEmpty')}</div>}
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
          </section>
        </div>
      </div>
    </main>
  )
}
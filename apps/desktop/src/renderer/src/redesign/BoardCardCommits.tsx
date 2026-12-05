/**
 * 卡详情页里的「提交」区块：列出关联到这张卡的提交，支持手动补一条。
 *
 * ## 一条提交由两部分组成，职责不同
 *
 * - **短 sha**：点它是**复制**完整 sha（要对 git 用）
 * - **消息**：点它**进提交详情页**（看这次改了哪些文件、针对这次提交的评论）
 *
 * 不把整行做成一个按钮：两件事必须分开，否则用户想复制时会跳走。
 *
 * ## 分组
 *
 * 有 `package` 的按包名分组（monorepo 里「这是 renderer 的改动」是有效信息）；
 * 没有 `package` 的平铺在最后一组，**不造空组名**。
 *
 * ## 空态
 *
 * 没有提交时**整块不渲染**（连标题）。补录入口在卡详情页底部的统一操作条上，
 * 由上层把 `startAdding` 置真打开输入行。
 */
import { useEffect, useState } from 'react'
import { GitCommitHorizontal, Copy, X } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { activityLabel, absoluteTime, shortSha } from './board-shared'
import type { BoardCommitRef } from './board-api'

/** 按 `package` 分组；没有 `package` 的条目留在 `undefined` 这一组。**不造空组。** */
function groupByPackage(commits: BoardCommitRef[]): Array<[string | undefined, BoardCommitRef[]]> {
  const groups = new Map<string | undefined, BoardCommitRef[]>()
  for (const c of commits) {
    const key = c.package?.trim() || undefined
    const list = groups.get(key)
    if (list) list.push(c)
    else groups.set(key, [c])
  }
  /* 有包名的排前面（分组是信息），无包名的平铺在后，接在底下不分组。 */
  return [...groups.entries()].sort((a, b) => {
    if (a[0] === undefined) return 1
    if (b[0] === undefined) return -1
    return a[0].localeCompare(b[0])
  })
}

export function BoardCardCommits({
  commits,
  onAdd,
  onRemove,
  onResolve,
  onOpen,
  startAdding = false,
  onAddingChange,
  sortable = false
}: {
  commits: BoardCommitRef[]
  /**
   * 关联一条（幂等由实现保证：同一 sha 不会出现两次）。
   *
   * **可选**：W8 起人与提交的入口去掉了（提交由 AI 从 git 挂），卡详情页只读展示，
   * 不传这两个回调。传了才渲染输入行与「取消关联」。
   */
  onAdd?: (commit: BoardCommitRef) => Promise<void>
  onRemove?: (sha: string) => Promise<void>
  /** 解析 sha 前缀，供确认。解析不到返回 `null`。 */
  onResolve: (shaPrefix: string) => Promise<BoardCommitRef | null>
  /** 点消息进提交详情页（看文件改动 + 针对这次提交的评论）。 */
  onOpen: (commit: BoardCommitRef) => void
  /** 由上层「关联提交」入口打开输入行。**不传 `onAdd` 时这个入口不会被画出来**。 */
  startAdding?: boolean
  /** 输入行开/关要告知上层：上层据此决定底栏那个入口要不要画。 */
  onAddingChange?: (on: boolean) => void
  /**
   * 是否在标题行右侧给「最早 / 最新」排序切换（默认 `false`）。
   *
   * 卡详情「提交」页传 `true`（提交是按时间的一条流水，默认最新在上更合 git log 习惯）；
   * 其它复用场景不传，保持原样、不多一个控件。
   */
  sortable?: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [adding, setAdding] = useState(false)
  const [prefix, setPrefix] = useState('')
  const [resolved, setResolved] = useState<BoardCommitRef | null>(null)
  const [failed, setFailed] = useState(false)
  /* 输入不是合法 sha（非十六进制 / 少于 4 位）：与「仓库里没有这次提交」分开提示，
     否则用户会去翻仓库而不是改输入。 */
  const [badFormat, setBadFormat] = useState(false)
  const [busy, setBusy] = useState(false)
  /* 排序方向：默认**最新在上**（git log 习惯）。只影响展示顺序，不改数据。 */
  const [newestFirst, setNewestFirst] = useState(true)

  /* 输入行由上层同步：空态时这一块不渲染，入口在底栏操作条上，
     点底栏「关联提交」要把这里的输入行打开。 */
  useEffect(() => {
    if (startAdding) setAdding(true)
  }, [startAdding])
  useEffect(() => {
    onAddingChange?.(adding)
  }, [adding, onAddingChange])

  /* 复制完整 sha：界面上显示的是短 sha，点了才是完整值。
     没权限用剪贴板时静默失败——但**不假装成功**，标签会保持原样。 */
  async function copySha(sha: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(sha)
    } catch {
      /* 复制不到就什么也不改：条目不显示「已复制」，用户不会误以为复制上了。 */
    }
  }

  async function resolve(): Promise<void> {
    const q = prefix.trim()
    if (!q) return
    /* **先判格式，再查仓库**：sha 只能是十六进制（0-9 a-f），且至少 4 位才能唯一索引。
       不判的话，`zzz` 这种输入会走到「找不到这次提交，确认 sha 与仓库是否正确」——
       那句话把「你打错了字符」说成「仓库里没这次提交」，会让人去翻仓库而不是改输入。
       浏览器已经把长度截在 40（`maxLength`），这里只管字符集与下限。 */
    if (!/^[0-9a-fA-F]{4,40}$/.test(q)) {
      setResolved(null)
      setFailed(false)
      setBadFormat(true)
      return
    }
    setBadFormat(false)
    setBusy(true)
    const r = await onResolve(q)
    setBusy(false)
    if (r) {
      setResolved(r)
      setFailed(false)
    } else {
      setResolved(null)
      setFailed(true)
    }
  }

  async function confirmAdd(): Promise<void> {
    if (!resolved || !onAdd) return
    setBusy(true)
    await onAdd(resolved)
    setBusy(false)
    close()
  }

  function close(): void {
    setAdding(false)
    setPrefix('')
    setBadFormat(false)
    setResolved(null)
    setFailed(false)
  }

  /* 按选择的顺序排一遍。`at` 缺省当作 0（最旧），没有时间的条目自然沉底/靠后。
     两件事都排，否则「最新」会名不副实：
       ① **组内**按时间正/倒序；
       ② **组与组**也按时间定位（最新在上时，成员最新的组排最前；反之成员最旧的组排最前）——
          只排组内的话，组序仍按包名固定，最新那条可能被压在最后。 */
  const ordered = sortable
    ? [...commits].sort((a, b) => {
        const d = (a.at ?? 0) - (b.at ?? 0)
        return newestFirst ? -d : d
      })
    : commits
  const groups = groupByPackage(ordered)
  if (sortable) {
    /* 每个组的定位时间：最新在上取组内最大 at，反之取最小 at。 */
    const bound = (list: BoardCommitRef[]): number => {
      const ats = list.map((c) => c.at ?? 0)
      return newestFirst ? Math.max(...ats) : Math.min(...ats)
    }
    groups.sort((a, b) => {
      const d = bound(a[1]) - bound(b[1])
      return newestFirst ? -d : d
    })
  }

  /* 没提交且没在补录：整块不渲染（含标题）。补录入口在卡详情页底部的统一操作条上。 */
  if (commits.length === 0 && !adding) return null

  return (
    <section className="bd__dsec">
      <div className="bd__dsechd bd__dsechd--row">
        <span>{fill(t('cf.board.commitsHead'), { n: String(commits.length) })}</span>
        {sortable && commits.length > 0 && (
          /* 排序切换：看板同款 .cf-seg；默认「最新」选中。 */
          <div className="cf-seg bd__seg" role="radiogroup" aria-label={t('cf.board.activitySortLabel')}>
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

      {groups.map(([pkg, list]) => (
        <div key={pkg ?? '__none__'} className="bd__commitgroup">
          {pkg && <div className="bd__commitpkg">{pkg}</div>}
          <ul className="bd__commitlist">
            {list.map((c) => (
              <li key={c.sha} className="bd__commit">
                <button
                  className="bd__commitsha"
                  type="button"
                  title={t('cf.board.commitCopySha').replace('{sha}', c.sha)}
                  aria-label={t('cf.board.commitCopySha').replace('{sha}', c.sha)}
                  onClick={() => void copySha(c.sha)}
                >
                  {/* 常驻复制图标：短 sha 只有 8 个字符、紧挨着提交消息，静态下两个都是
                      一行等宽/正文文本，看不出哪个是复制、哪个是进详情。
                      图标是最短的区分手段——不占行高（12px 落在 28px 行内）、不用改布局、
                      也不用把 sha 拉长成「复制 abc12345」那样每行多两个汉字。
                      只做静态区分、不做复制成功后的对勾动画：那需要额外的 copied 状态，
                      收益只是几百毫秒的反馈，而这一行会有几十条。 */}
                  <Copy size={11} aria-hidden />
                  {shortSha(c.sha)}
                </button>
                {/* 消息是可点入口（进提交详情页）；短 sha 是**复制**入口，两者职责不同，
                    所以不把整行做成一个按钮。 */}
                <button
                  className="bd__commitmsg"
                  type="button"
                  title={c.message}
                  onClick={() => onOpen(c)}
                >
                  {c.message}
                </button>
                {/* 增删汇总（不是 diff）：小号灰字，放在消息后面。
                  **始终渲染**（没数字就空着），靠 CSS 的定宽占位撑住右列对齐——
                  条件渲染会让缺内容的行整排左移，实测第 4 行曾左移 52px。 */}
                <span className="bd__commitstat">
                  {typeof c.additions === 'number' && typeof c.deletions === 'number'
                    ? `+${c.additions} -${c.deletions}`
                    : ''}
                </span>
                {/* `manual` / `gitlog` 给一个很轻的记号，`agent` 是主路径不标。
                    不做成彩色角标：三种来源在用户眼里本来就是一回事。
                    **始终渲染**，同理用于右列对齐。 */}
                <span className="bd__commitsrc">
                  {c.source && c.source !== 'agent' ? t(`cf.board.commitSource.${c.source}`) : ''}
                </span>
                {c.at !== undefined && (
                  <time className="bd__committime" dateTime={new Date(c.at).toISOString()} title={absoluteTime(c.at)}>
                    {activityLabel(c.at, t)}
                  </time>
                )}
                {/* 取消关联按钮：**只在传了 `onRemove` 时**渲染。
                    W8 起提交由 AI 从 git 挂，人这边不提供删改（要删由 AI 走工具），
                    所以卡详情页传的是 undefined，这里整枚不出现。 */}
                {onRemove && (
                  <button
                    className="btn btn--sm btn--ghost bd__commitx"
                    type="button"
                    title={t('cf.board.commitRemove')}
                    onClick={() => void onRemove(c.sha)}
                  >
                    <X size={12} aria-hidden />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}

      {adding && (
        <div className="bd__commitadd">
          <div className="bd__commitrow">
            <input
              className="cf-input"
              value={prefix}
              placeholder={t('cf.board.commitPlaceholder')}
              /* git 完整 sha 是 40 个十六进制字符，短前缀一般 7~10 位。
                 **给上限**：不设限时能粘进 500 个字符，只会让「解析」去跑一次必然失败的查询。
                 浏览器自己会把超长输入/粘贴截断到 40，不需要再手写 `slice`。 */
              maxLength={40}
              autoFocus
              onChange={(e) => {
                setPrefix(e.target.value)
                /* 改了输入就撤掉上一次的解析结果与两种失败提示，否则确认框对着旧值。 */
                if (resolved) setResolved(null)
                if (failed) setFailed(false)
                if (badFormat) setBadFormat(false)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (resolved) void confirmAdd()
                  else void resolve()
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  close()
                }
              }}
            />
            <button
              className="btn btn--sm"
              type="button"
              disabled={busy || !prefix.trim()}
              onClick={() => (resolved ? void confirmAdd() : void resolve())}
            >
              {resolved ? t('cf.board.commitAttach') : t('cf.board.commitLookup')}
            </button>
            <button className="btn btn--sm btn--ghost" type="button" onClick={close}>
              {t('cf.board.cancel')}
            </button>
          </div>
          {/* 解析结果先摆出来给人确认，再写入：粘错前缀不会悄悄挂上不相干的提交。 */}
          {resolved && (
            <div className="bd__commitpreview">
              <GitCommitHorizontal size={12} aria-hidden />
              <span className="bd__commitsha">{shortSha(resolved.sha)}</span>
              <span className="bd__commitmsg">{resolved.message}</span>
              {resolved.author && <span className="bd__commitauthor">{resolved.author}</span>}
              {resolved.at !== undefined && (
                <span className="bd__committime">{absoluteTime(resolved.at)}</span>
              )}
            </div>
          )}
          {failed && (
            <div className="cf-setrow__note--warn">{t('cf.board.commitNotFound')}</div>
          )}
          {badFormat && (
            <div className="cf-setrow__note--warn">{t('cf.board.commitBadSha')}</div>
          )}
        </div>
      )}
    </section>
  )
}
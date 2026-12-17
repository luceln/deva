/**
 * 评论的**共用骨架**：卡详情评论区与提交详情页评论区用同一套。
 *
 * ## 为什么抽出来
 *
 * 两处评论长得不一样曾经是真实问题：卡详情用「元信息行 + 正文 + 常驻操作行」，
 * 提交详情页还留着旧的三段式（`.bd__commenthd` + `.bd__commentbody`，作者名与时间挤在头部、
 * 没有操作行、没有缩进）。用户并排看到两套观感，问「为什么这里是另一个样子」。
 *
 * 所以把「一条评论长什么样」抽成这里的积木，两个页面只负责传数据与各自的动作按钮：
 *
 * | 积木 | 负责 |
 * | --- | --- |
 * | `threadsOf` | 扁平列表 → 两级树（一级 + 挂在它下面的回复，按时间正序） |
 * | `CommentAvatar` | 圆头像，取名字首字，AI 用绿渐变、人用紫渐变 |
 * | `CommentMeta` | 头像 + 作者 + 状态徽标（元信息行，**不含时间**） |
 * | `CommentActions` | 操作行：**时间在前**，后面跟调用方给的按钮（常驻、左对齐） |
 * | `CommentItem` | 上三者 + 正文（`.bd__cbody`），一条完整的评论 |
 *
 * 样式全在 `board.css` 的评论段里（`.bd__cmeta` / `.bd__cavatar` / `.bd__cacts` / `.bd__cbody`），
 * 这里不写任何内联样式——两处观感一致靠的是**同一批类名**，不是同一批 inline style。
 *
 * ## 关于「是不是 AI」
 *
 * 两处评论现在都有 `authorId`（`'user'` = 本人）：卡评论是必填，提交评论是**可选**
 * （`BoardCommitComment.authorId`，旧数据可能缺省）。
 * 缺省时的降级是**按人对待、不挂 AI 徽标**——拿显示名猜「谁是 AI」会在
 * `lucel` / `我` 这类名字上猜错，少一个不一定对的徽标，好过多一个错的。
 */
import type { ReactNode } from 'react'

/** 两级树需要的最小形状：两处评论协议都满足（`id` 必有，其余可空）。 */
export interface ThreadedComment {
  id: string
  parentId?: string
  createdAt?: number
}

/** 一级 + 它名下的二级回复（按时间正序）。 */
export interface CommentThread<T extends ThreadedComment> {
  root: T
  replies: T[]
}

/** 头像首字：取作者名第一个「字」——用 `Array.from` 而非 `[0]`，避免把代理对（emoji）切成半个。 */
export function initialOf(name: string): string {
  const chars = Array.from(name.trim())
  return chars.length > 0 ? chars[0] : '?'
}

/**
 * 这条评论是不是 AI 写的（非用户本人）。头像色调与「AI」徽标都按它判。
 *
 * `authorId` 可缺省（`BoardCommitComment.authorId` 是可选字段）：
 * **缺省按人处理**，理由见文件头「关于『是不是 AI』」。
 */
export function isAI(authorId?: string): boolean {
  if (!authorId) return false
  return authorId !== 'user'
}

/**
 * 把扁平评论列表拼成两级树。**两处评论共用这一份**，不要各写一遍。
 *
 * **孤儿回复的处理**：`parentId` 指向的评论找不到（手改过文件、或旧数据），
 * 就把它当一级显示——丢掉比放错位置更糟，留痕不能消失。
 * 排序一律按 `createdAt`（缺省视作 0）：数据是 append 的，但手改过的文件可能乱序。
 */
export function threadsOf<T extends ThreadedComment>(
  comments: T[]
): CommentThread<T>[] {
  const byId = new Map(comments.map((c) => [c.id, c]))
  const roots: T[] = []
  const children = new Map<string, T[]>()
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
  const at = (c: T): number => c.createdAt ?? 0
  roots.sort((a, b) => at(a) - at(b))
  return roots.map((root) => ({
    root,
    replies: (children.get(root.id) ?? []).slice().sort((a, b) => at(a) - at(b))
  }))
}

/**
 * 评论头像。
 *
 * - `ai`：绿色渐变（AI），否则用户紫渐变。纯装饰（`aria-hidden`），作者名另有文本。
 * - `className` 追加额外类（输入框左侧的 `.bd__cavatar--self` 用它）。
 *   尺寸不从这里传：二级回复的 16px 由 `.bd__comment--reply .bd__cavatar` 管，
 *   一处定义，免得同一个尺寸有两个来源互相打架。
 */
export function CommentAvatar({
  name,
  ai = false,
  className = '',
  title
}: {
  name: string
  ai?: boolean
  className?: string
  title?: string
}): React.JSX.Element {
  const cls = ['bd__cavatar', ai ? 'is-ai' : '', className].filter(Boolean).join(' ')
  return (
    <span className={cls} aria-hidden="true" title={title}>
      {initialOf(name)}
    </span>
  )
}

/**
 * 元信息行：头像 + 作者 + 状态徽标。
 *
 * **时间不在这里**——它属于下面的操作行（B 站式）。这一行只回答
 * 「谁说的 / 是不是 AI / 解没解决」。
 */
export function CommentMeta({
  name,
  ai = false,
  resolved = false,
  resolvedLabel,
  aiLabel,
  badge,
  blocking = false,
  blockingLabel
}: {
  name: string
  ai?: boolean
  resolved?: boolean
  /** 「已解决」文案（i18n）。不传就不画解决徽标。 */
  resolvedLabel?: string
  /** 「AI」文案（i18n）。不传就不画 AI 徽标。 */
  aiLabel?: string
  /** 系统留痕标题（如 #51 强推记录）。 */
  badge?: string
  /** 一级评论是否「待处理」（挡澄清门）。**已解决时不画**：处理完了就不是待办。 */
  blocking?: boolean
  /** 「待处理」文案（i18n）。不传就不画待处理标记。 */
  blockingLabel?: string
}): React.JSX.Element {
  return (
    <div className="bd__cmeta">
      <CommentAvatar name={name} ai={ai} />
      <span className="bd__cauthor">{name}</span>
      {badge ? (
        <span className="bd__cstate">{badge}</span>
      ) : resolved && resolvedLabel ? (
        <span className="bd__cstate">{resolvedLabel}</span>
      ) : ai && aiLabel ? (
        <span className="bd__cstate is-ai">{aiLabel}</span>
      ) : null}
      {/* 待处理标记：走产品既有 `.cf-badge` 体系，不自造胶囊。
          只对一级评论、且**未解决**时出现（`resolved` 由调用方传，二级恒 false 但也不传 blocking）。 */}
      {blocking && !resolved && blockingLabel ? (
        <span className="cf-badge bd__cblocking">{blockingLabel}</span>
      ) : null}
    </div>
  )
}

/**
 * 操作行：**时间在最前**，后面跟调用方给的动作按钮。常驻、左对齐、贴在正文下。
 *
 * 时间单独成积木而不是塞进 `CommentMeta`：只读态（归档卡）要**留时间、去按钮**。
 * 两件事拆开后，只读态只要不传 `children` 就自然成立，不需要在任何地方写 `if (readOnly)`。
 *
 * `time` 可空：提交评论的 `createdAt` 是可选字段，老数据没有就是没有——
 * **不编一个时间出来**。时间与按钮都没有时整行不渲染（不留一条空的横条）。
 */
export function CommentActions({
  time,
  children
}: {
  time?: string
  children?: ReactNode
}): React.JSX.Element | null {
  if (!time && !children) return null
  return (
    <div className="bd__cacts">
      {time && <span className="bd__ctime">{time}</span>}
      {children}
    </div>
  )
}

/**
 * 一条完整的一级评论：元信息行 + 正文 + 操作行。
 *
 * `small` 给二级回复用（整组小一档，见 `.bd__comment--reply`）；`at` 是「@某某」前缀，
 * 多条二级回复时由调用方传入。正文一律交给调用方用 `MarkdownWithImages` 渲染好再传进来——
 * 这个文件不 import Markdown 渲染器，免得把一整棵渲染依赖带进只读的提交详情页。
 */
export function CommentItem({
  name,
  ai = false,
  time,
  body,
  resolved = false,
  resolvedLabel,
  aiLabel,
  badge,
  blocking = false,
  blockingLabel,
  at,
  actions,
  reply = false,
  dataCid
}: {
  name: string
  ai?: boolean
  /** 可空：老提交评论没有 `createdAt`，时间与按钮都没时不渲染操作行。 */
  time?: string
  body: ReactNode
  resolved?: boolean
  resolvedLabel?: string
  aiLabel?: string
  badge?: string
  /** 一级评论是否「待处理」（挡澄清门）。 */
  blocking?: boolean
  /** 「待处理」文案（i18n）。 */
  blockingLabel?: string
  at?: ReactNode
  actions?: ReactNode
  /** 二级回复：加 `.bd__comment--reply`（字号/内距/头像/按钮全部小一档）。 */
  reply?: boolean
  /**
   * 卡评论的 id，落到 `data-cid` 上。
   * **标已解决/重开的滚动锚定靠它**（`BoardCommentThread` 用选择器找被点的那条），
   * 所以卡评论必须传；提交评论没有这个需求，不传即可，不渲染该属性。
   */
  dataCid?: string
}): React.JSX.Element {
  return (
    <article
      className={`bd__comment${reply ? ' bd__comment--reply' : ''}`}
      data-cid={dataCid}
    >
      <CommentMeta
        name={name}
        ai={ai}
        resolved={resolved}
        resolvedLabel={resolvedLabel}
        aiLabel={aiLabel}
        badge={badge}
        blocking={blocking}
        blockingLabel={blockingLabel}
      />
      <div className="bd__cbody">
        {at}
        {body}
      </div>
      <CommentActions time={time}>{actions}</CommentActions>
    </article>
  )
}
import { Fragment, type ReactNode } from 'react'
import { mentionRanges } from '../../../shared/mention'
import { splitQuotes } from '../../../shared/quote'

/**
 * 用户消息正文（`ChatExt.renderUserText`）：与电脑端 `ConvMessage.tsx` 的 `UserText` 同一套口径，
 * 只是不做折叠（手机上一条长消息展开/收起另行处理，不在这里）。
 *  - 开头的引用段（`> ` 行）单独成块（弱化字色 + 左边一条竖线，见 `.mx-utext__quote`），正文照常显示；
 *  - 正文里会生效的 `@名字` 上色（`mentionRanges`，只认成员名与「新建成员」标记；成员会话不给名单就不上色）。
 * 切段用 `shared/quote.ts` 的 `splitQuotes`（与电脑端同一个实现），没有引用就整段当正文。
 */
export function renderUserText(text: string, names: readonly string[]): ReactNode {
  const segs = splitQuotes(text) ?? [{ quote: false, text }]
  if (segs.length === 1 && !segs[0].quote) return mentionNodes(segs[0].text, names)
  return segs.map((s, i) =>
    s.quote ? (
      <span key={i} className="mx-utext__quote">
        {s.text}
      </span>
    ) : (
      <Fragment key={i}>{mentionNodes(s.text, names)}</Fragment>
    )
  )
}

/** 一段正文里把 `@名字` 包成标签，其余原样（含 @，复制出来仍是「@名字」）。 */
function mentionNodes(text: string, names: readonly string[]): ReactNode {
  if (!names.length || !text.includes('@')) return text
  const ranges = mentionRanges(text, names)
  if (!ranges.length) return text
  const out: ReactNode[] = []
  let at = 0
  ranges.forEach((r, i) => {
    if (r.start > at) out.push(text.slice(at, r.start))
    out.push(
      <span key={i} className="mx-mention">
        {text.slice(r.start, r.end)}
      </span>
    )
    at = r.end
  })
  if (at < text.length) out.push(text.slice(at))
  return <>{out}</>
}

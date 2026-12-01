/**
 * 只读态渲染正文：Markdown + 块级图片 + 空行。
 *
 * ## 为什么不能直接用 `Markdown`
 *
 * `features/chat/Markdown.tsx` 用的是 `react-markdown` 的默认 `urlTransform`，
 * 它的 `safeProtocol` 只放行 `https?|ircs?|mailto|xmpp`——**`data:` 会被清成空串**，
 * 于是正文里内联的图片渲染成 `<img src="">`（实测就是这样，图只剩一个空框）。
 * 那是安全基线（正文可能来自不可信来源，`data:` 能承载 `text/html` 做注入），**不能改**。
 *
 * ## 这里的做法
 *
 * 把正文里的 **`![alt](url)` 单独抽出来**，图片用真正的 `<img>` 渲染，
 * 其余文本照旧交给 `Markdown`（表格、代码高亮、任务列表都还归它管，语义不变）。
 *
 * **放行三种 url**（与 `ImageNode.importDOM` / `MEDIA_URL_RE` 同一套口径，三处不要各写一份）：
 * - `https?:` —— 接真后端后的短链
 * - `blob:` —— 前端 mock 阶段 `URL.createObjectURL` 的产物（只在本文档生命周期内有效，
 *   刷新后必然裂开，见 `media-upload.ts` 的文件头说明）
 * - `data:image/(png|jpeg|gif|webp|svg+xml)` —— 历史数据（改版前粘的图）
 *
 * `data:text/html` 一类可执行类型**一律不放行**，留在 Markdown 里被转义显示。
 *
 * ## 空行
 *
 * 编辑态开了 `shouldPreserveNewLines`，正文里因此会出现**连续空行**（`a\n\n\nb`）。
 * CommonMark 会把它们塌成一个段落分隔，`react-markdown` 渲染出来只剩两个 `<p>`——
 * 用户连按两次回车的空行在阅读态看不见。
 *
 * 所以文本段交给 `Markdown` 之前，先把**连续两个以上空行**的位置换成占位段落
 * （`<div class="md__blank">`），肉眼能看见一道真实的空行。**不改 `app.css`**（上游原版
 * 文件），样式落在 `board.css` 的 `.md__blank` 上。
 *
 * 只在「两个以上空行」时插：单个空行本来就是段落分隔，`<p>` 自带 `margin-bottom`，
 * 再插一个空块会变成双倍行距（比原来更难读）。
 *
 * ## 代价
 *
 * 抽出来的图**不参与 Markdown 排版**（都是块级、独占一行、居中偏左），
 * 所以「图与文字同处一行」这种写法不会生效。正文里的配图本来就是块级的，可以接受。
 */
import { Fragment, memo } from 'react'
import { Markdown } from '../features/chat/Markdown'
import { useI18n } from '../i18n/i18n'

/** 可渲染图片 url 的**协议前缀**（不带锚点）。两个正则都用它拼，避免各写一份而漂移：
 *  - `MEDIA_URL_RE` 判整串（加 `^`）
 *  - `INLINE_IMG` 用在 `split` 里，url 出现在文本中间，**不能**带 `^`
 *    （上一版直接复用 `.source` 把锚点带了进去，导致正则永不匹配、
 *    所有图片都退回 `Markdown` 原生渲染，`blob:`/`data:` 被 urlTransform 清成空串）。 */
const MEDIA_PREFIX_SRC = '(?:https?:\\/\\/|blob:|data:image\\/(?:png|jpe?g|gif|webp|svg\\+xml))'

/** 正文里可渲染的图片 url 协议。**这一条是唯一的放行口径**：
 *  `ImageNode.importDOM` 与 `RichText.tsx` 的 IMAGE transformer 用的是同一串，
 *  改口径时三处一起改（漏一处就会出现「编辑态能看见、阅读态看不见」）。 */
const MEDIA_URL_RE = new RegExp(`^${MEDIA_PREFIX_SRC}`, 'i')

/** 一个块级图片 `![alt](url)`：**捕获组 1 是 alt，组 2 是 url**。
 *  `url` 不允许含括号与空白（Markdown 图片语法的常规写法）。 */
const INLINE_IMG = new RegExp(`!\\[([^\\]]*)\\]\\((${MEDIA_PREFIX_SRC}[^()\\s]*)\\)`, 'gi')

/** 连续两个以上换行 = 「用户真的敲了空行」，换成可见的空块。
 *  `\n\n` 是普通段落分隔（交给 Markdown），`\n{3,}` 才补空块。 */
const BLANK_LINE = /\n{3,}/g

/** 空行占位块。`n` 是连续换行数减 2：`\n\n\n`（敲一次空行）→ 1 个空块。 */
const BLANK_MARK = '\u0000BLANK\u0000'

/** 这张图片的 url 是否属于可渲染协议。抽成函数是因为**正则带状态**：
 *  `MEDIA_URL_RE` 本身没有 `g`，`test` 安全；但 `INLINE_IMG` 有 `g`，
 *  直接 `.test()` 会推进 `lastIndex`，第二次调用判错。 */
export function isRenderableMediaUrl(url: string): boolean {
  return MEDIA_URL_RE.test(url)
}

function hasBlankLines(text: string): boolean {
  return /\n{3,}/.test(text)
}

function withBlankLines(text: string): string {
  return text.replace(BLANK_LINE, (m) => `\n\n${BLANK_MARK.repeat(m.length - 2)}\n\n`)
}

/** 把带占位符的文本交给 `Markdown` 之前，再把占位符换成真正的块。
 *  `Markdown` 只认 Markdown 语法，认不出自定义占位符，所以这里得自己切。 */
function renderTextWithBlanks(text: string, keyPrefix: string): React.JSX.Element[] {
  const chunks = text.split(BLANK_MARK)
  const out: React.JSX.Element[] = []
  chunks.forEach((chunk, i) => {
    if (i > 0) {
      /* 每多敲一次空行就多一个（`repeat` 已经按次数铺好了占位符）。 */
      out.push(<div key={`${keyPrefix}-blank${i}`} className="md__blank" aria-hidden="true" />)
    }
    if (chunk.trim()) out.push(<Markdown key={`${keyPrefix}-md${i}`} text={chunk} />)
  })
  return out
}

export const MarkdownWithImages = memo(function MarkdownWithImages({
  text
}: {
  text: string
}): React.JSX.Element {
  const { t } = useI18n()
  /* 提前返回：既没有图片、也没有空行时整段交给 `Markdown`，不付拆分成本。
     **判据要和下面的正则同源**：上一版只认 `data:image/`，短链整段短路。 */
  const hasImage = INLINE_IMG.test(text)
  INLINE_IMG.lastIndex = 0
  if (!hasImage && !hasBlankLines(text)) return <Markdown text={text} />

  const prepared = withBlankLines(text)
  /* 按图片切成若干段：文字段交给 Markdown，图片段自己渲染。
     `split` 带两个捕获组时，数组是 [文本, alt, url, 文本, alt, url, …, 文本]，
     所以下标 mod 3 === 1 是 alt、=== 2 是 url。 */
  const parts = prepared.split(INLINE_IMG)
  return (
    <>
      {parts.map((part, i) => {
        if (i % 3 === 2) {
          const alt = parts[i - 1] ?? ''
          return (
            <div key={`img${i}`} className="bd__inlineimg">
              {/* **alt 必须落到 `<img>` 上**：图片读不出时浏览器显示的就是它。
                  作者没写 alt 时给一句「正文配图」，别留空——空 alt 的图裂在深色界面里
                  就是一块黑，看的人会以为图片功能坏了。 */}
              <img src={part} alt={alt || t('cf.board.imageNoAlt')} />
            </div>
          )
        }
        /* 组 1（alt）自己不需要单独渲染，跳过。 */
        if (i % 3 === 1) return null
        if (!part.trim()) return null
        return <Fragment key={`md${i}`}>{renderTextWithBlanks(part, `md${i}`)}</Fragment>
      })}
    </>
  )
})
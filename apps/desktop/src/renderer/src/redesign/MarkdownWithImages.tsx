/**
 * 只读态渲染正文：Markdown + 内联图片。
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
 * 把正文里的 **`![](data:image/...)` 单独抽出来**，图片用真正的 `<img>` 渲染，
 * 其余文本照旧交给 `Markdown`（表格、代码高亮、任务列表都还归它管，语义不变）。
 *
 * **只放行 `data:image/`**：`data:text/html`、`data:image/svg+xml` 之外的可执行类型
 * 一律当普通文本留在 Markdown 里（会被转义显示），不做成 `<img>`。
 * SVG 也放行——本地插入的截图与手绘示意图是它，且 `<img>` 渲染 SVG 不执行脚本
 * （浏览器的 `<img>` 上下文既无脚本也无外部资源加载）。
 *
 * ## 代价
 *
 * 抽出来的图**不参与 Markdown 排版**（都是块级、独占一行、居中偏左），
 * 所以「图与文字同处一行」这种写法不会生效。正文里的配图本来就是块级的，可以接受。
 */
import { memo } from 'react'
import { Markdown } from '../features/chat/Markdown'
import { useI18n } from '../i18n/i18n'

/** 一个 `![](alt)(data:image/...)`：**捕获组 1 是 alt，组 2 是图片 url**。
 *  `base64` 与 `utf8` 两种 dataUrl 都接受。 */
const INLINE_IMG = /!\[([^\]]*)\]\((data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[^()\s]*)\)/g

export const MarkdownWithImages = memo(function MarkdownWithImages({
  text
}: {
  text: string
}): React.JSX.Element {
  const { t } = useI18n()
  if (!text.includes('data:image/')) return <Markdown text={text} />

  /* 按图片切成若干段：文字段交给 Markdown，图片段自己渲染。
     `split` 带两个捕获组时，数组是 [文本, alt, url, 文本, alt, url, …, 文本]，
     所以下标 mod 3 === 1 是 alt、=== 2 是 url。 */
  const parts = text.split(INLINE_IMG)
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
        return <Markdown key={`md${i}`} text={part} />
      })}
    </>
  )
})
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
 * ## 空行与段距
 *
 * 编辑态（Lexical）开了 `shouldPreserveNewLines`，存下来的 Markdown 里
 * **n 个连续换行 = 1 个段落分隔 + (n-1) 个空行**：
 *
 * | 编辑态结构 | 存下来 | 阅读态应有 |
 * |---|---|---|
 * | `T, T`（相邻两段） | `a\nb`（1 个换行） | 两个 `<p>`，段距与编辑态一致 |
 * | `T, ∅, T`（敲一次空行） | `a\n\nb`（2 个） | 两个 `<p>` + **1 个空块** |
 * | `T, ∅, ∅, T`（敲两次） | `a\n\n\nb`（3 个） | 两个 `<p>` + **2 个空块** |
 *
 * 而 CommonMark 不区分这两件事：`a\nb` 是**同一个 `<p>` 里的软换行**（段距全丢、两段粘成一行），
 * `a\n\n\nb` 与 `a\n\nb` 都只是段落分隔（空行看不见）。所以文本段交给 `Markdown` 之前，
 * 按上表把每个换行序列换算成「`\n\n` + 若干个 `.md__blank` 空块 + `\n\n`」。
 *
 * **围栏代码块必须排除**（`splitFences`）：换算把换行拆成空块，代码块里这么干就成
 * 「段落 + 空块」了。已知未覆盖的还有 4 空格缩进代码块——编辑态导出走的是围栏形式，
 * 正常往返不会产生缩进代码块。
 *
 * 样式落在 `board.css` 的 `.md__blank` 上，**不改 `app.css`**（上游原版文件）。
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

/** 空行占位块。一个占位符 = 一道可见空行。 */
const BLANK_MARK = '\u0000BLANK\u0000'

/** 围栏代码块起止行：``` 或 ~~~，最多 3 空格缩进。 */
const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})/
/** 闭合行必须是**裸围栏**（只有围栏字符与空白）。 */
const FENCE_CLOSE = /^\s{0,3}(?:`{3,}|~{3,})\s*$/
/** 列表项：`- ` / `* ` / `+ ` / `1. ` / `1) `。 */
const LIST_LINE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
/** 表格行：`|` 开头。 */
const TABLE_LINE = /^\s{0,3}\|/

/** 一张图片的 url 是否属于可渲染协议。抽成函数是因为**正则带状态**：
 *  `MEDIA_URL_RE` 本身没有 `g`，`test` 安全；但 `INLINE_IMG` 有 `g`，
 *  直接 `.test()` 会推进 `lastIndex`，第二次调用判错。 */
export function isRenderableMediaUrl(url: string): boolean {
  return MEDIA_URL_RE.test(url)
}

type LineKind = 'list' | 'table' | 'other'

function kindOf(line: string): LineKind {
  if (LIST_LINE.test(line)) return 'list'
  if (TABLE_LINE.test(line)) return 'table'
  return 'other'
}

/** 逐行标记「这一行属于围栏代码块」（含起止标记行）。块内一律不换算。 */
function fenceFlags(lines: string[]): boolean[] {
  const flags: boolean[] = []
  let inFence = false
  let ch = ''
  for (const line of lines) {
    const m = FENCE_LINE.exec(line)
    const closing = FENCE_CLOSE.test(line)
    if (inFence) {
      flags.push(true)
      if (m && closing && m[1][0] === ch) inFence = false
    } else if (m) {
      inFence = true
      ch = m[1][0]
      flags.push(true)
    } else {
      flags.push(false)
    }
  }
  return flags
}

/** 两个内容行之间的换行序列怎么输出。
 *
 *  `n = 1`（相邻两行）→ `\n\n`：段落分隔，`<p>` 自带段距。
 *  `n ≥ 2`（中间有 n-1 个空行）→ `\n\n` + (n-1) 个空块 + `\n\n`：
 *    `\n\n` 负责分段，空块只补「多出来的空行」，不与段距重复。
 *
 *  **不写 `n=1 → \n\n + 0 空块`**：那是 `\n\n\n\n`（4 个换行），虽然 CommonMark 也会
 *  渲成两段，但多出的两个换行是全靠解析器吞掉的，属于碰巧成立。 */
function gapOf(n: number): string {
  if (n <= 1) return '\n\n'
  return `\n\n${BLANK_MARK.repeat(n - 1)}\n\n`
}

/** 按「n 个连续换行 = 段落分隔 + (n-1) 个空行」换算，**只作用于块与块之间**。
 *
 *  三种「块内换行」必须原样保留，否则会把这三种结构拆散：
 *  1. **围栏代码块**内部：换算会把代码拆成「段落 + 空块」；
 *  2. **列表项之间**的单个换行：换算会插入空块、把一条列表切成多条，
 *     而且 `react-markdown` 会给每个被空行隔开的 `li` 内容包一层 `<p>`
 *     （实测 `li` 从 23px 涨到 35px，列表还散开）；
 *  3. **表格行之间**同理。
 *
 *  `n ≥ 2` 时即使两侧都是列表项也照常换算：编辑态里那意味着「列表 → 空段落 → 列表」，
 *  渲染成「列表、空行、列表」才与所见一致（保留成 loose list 反而不符）。
 */
function withBlankLines(text: string): string {
  const lines = text.split('\n')
  const fenced = fenceFlags(lines)
  const out: string[] = []
  let i = 0
  /** 上一条内容行的类型，用于判断「块内换行」。 */
  let prev: { kind: LineKind; fenced: boolean } | null = null

  while (i < lines.length) {
    const line = lines[i]

    if (line === '') {
      /* 空行run：n = 空行数 + 1（上一条内容行后面那个换行也算一个）。 */
      let j = i
      while (j < lines.length && lines[j] === '') j++
      const n = j - i + 1
      const nextFenced = j < lines.length ? fenced[j] : false
      /* 围栏边界处原样保留；其余按块间换算（n ≥ 2 一定走换算，见上面的理由）。 */
      out.push(prev === null || prev.fenced || nextFenced ? '\n'.repeat(n) : gapOf(n))
      i = j
      continue
    }

    out.push(line)
    prev = { kind: kindOf(line), fenced: fenced[i] }
    i++

    /* 相邻两行（n=1）：同属围栏 / 列表块 / 表格块时保留单个换行，否则当段落分隔。 */
    if (i < lines.length && lines[i] !== '') {
      const k = kindOf(lines[i])
      const insideBlock =
        prev.fenced || fenced[i] || (prev.kind === k && (k === 'list' || k === 'table'))
      out.push(insideBlock ? '\n' : gapOf(1))
    }
  }

  return out.join('')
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
  /* 提前返回：既没有图片、也没有需要换算的换行时整段交给 `Markdown`，不付拆分成本。
     **判据要和换算规则同源**：只要围栏外还有换行（哪怕只有一个）就得走下面，
     否则单换行的两段会粘成一行、段距全丢。 */
  const hasImage = INLINE_IMG.test(text)
  INLINE_IMG.lastIndex = 0
  if (!hasImage && !text.includes('\n')) return <Markdown text={text} />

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
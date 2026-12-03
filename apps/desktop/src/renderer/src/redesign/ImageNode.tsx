/**
 * 正文配图的 Lexical 节点。
 *
 * ## 来历
 *
 * 搬自 Lexical 官方 Playground 的 `packages/lexical-playground/src/nodes/ImageNode.tsx`
 * （MIT），**按本项目锁定的 0.52.0 API 重写**。两处必须偏离官方 main：
 *
 * 1. **砍掉 caption**：官方 caption 是一个嵌套 Lexical 编辑器，依赖
 *    `@lexical/extension` / `@lexical/hashtag` / `@lexical/link` 扩展 + `defineExtension` /
 *    `configExtension`——那些是 0.5x 后期才有的 API，0.52 里没有，且本项目不装新依赖。
 *    正文配图不需要「图下小字」，砍掉不影响用户要的三件事（看得见图 / 能选中 / 能删）。
 * 2. **砍掉 resizable 拖拽手柄**：官方手柄用 Pointer 事件 + 嵌套 editor 的宽高状态，
 *    与本项目 `board.css` 里 `.bd__inlineimg img { max-width: 100% }` 的既有约束重复。
 *    图片按容器宽度自适应即可，不需要人手拖。
 *
 * 保留的是最必要的四个字段：`src` / `altText` / `width` / `height` / `maxWidth`
 * （后三个只用于序列化占位与 `object-fit`，界面上不暴露调整入口）。
 *
 * ## 为什么必须是 `DecoratorNode` 而不是「一段文本 + 正则替换」
 *
 * 改之前图片是**纯文本节点** `![](data:image/...;base64,...)`：编辑态里就是一大坨字符，
 * 用户原话「编辑不是所见即所得，一大坨长串内容」。`DecoratorNode` 让节点在编辑态渲染成
 * 真正的 `<img>`，同时靠 markdown transformer 序列化回 `![alt](url)`——**存储格式不变**，
 * 变的只是编辑态怎么画。
 *
 * ## 序列化形状
 *
 * `{"type":"image","src":"…","altText":"…","width":"inherit","height":"inherit","maxWidth":500}`
 * 节点树靠它存进 Lexical 的 EditorState（本项目不持久化 EditorState，只在 `resetKey`
 * 变化时重建，所以这个形状主要给 JSON 导入导出与未来协同留口）。
 *
 * **但存进 `card.description` 的不是上面这个 JSON，而是 Markdown 文本。**
 * `$convertToMarkdownString` 遇到 `DecoratorNode` 时**不调 transformer 的 `export`**
 * （见 `@lexical/markdown/src/MarkdownExport.ts:382-383`，那条分支只对 TextNode 生效），
 * 而是直接取 `node.getTextContent()`。默认实现返回空串 —— 于是图片在存盘那一步变成 `''`，
 * 正张图静默消失（编辑态看得见、退出编辑态就没了）。
 *
 * 所以**必须自己覆写 `getTextContent()` 给出它的 Markdown 表示**（官方 Playground 的
 * ImageNode 同样这么做）。`RichText.tsx` 里 `IMAGE` transformer 的 `export` 因此只承担
 * 兜底、真正生效的是这个方法。
 */
import {
  $applyNodeReplacement,
  DecoratorNode,
  type DOMConversionMap,
  type DOMExportOutput,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread
} from 'lexical'
import * as React from 'react'

import { releaseImageUrl } from './media-upload'
import { useI18n } from '../i18n/i18n'

export type SerializedImageNode = Spread<
  {
    src: string
    altText: string
    width: 'inherit' | number
    height: 'inherit' | number
    maxWidth: number
  },
  SerializedLexicalNode
>

export type ImagePayload = {
  src: string
  altText: string
  width?: 'inherit' | number
  height?: 'inherit' | number
  maxWidth?: number
  key?: NodeKey
}

/** 读图失败时换成这个类名（`.bd__img--broken`），避免在深色界面里留一块纯黑。 */
const BROKEN_CLASS = 'bd__img--broken'

function ImageView({
  src,
  altText,
  width,
  height
}: {
  src: string
  altText: string
  width: 'inherit' | number
  height: 'inherit' | number
}): React.JSX.Element {
  const { t } = useI18n()
  /* 裂图态：mock 阶段的 blob URL 刷新后会失效，这里必须有一个「看得出是裂了」的画法，
     否则用户看到的是浏览器默认的破图标 + 一行溢出的 alt 文本。 */
  const [broken, setBroken] = React.useState(false)
  React.useEffect(() => {
    setBroken(false)
  }, [src])

  /* ── 回收旧 blob URL ──
     `URL.createObjectURL` 建的映射不会随节点消失自动释放：切卡 / `resetKey` 变化会重建
     整个编辑器，旧节点的 src 若没人 revoke，图片内存就一直挂着。
     所以记住上一次的 src，**在 src 变化时**对旧值调 `releaseImageUrl`
     （它内部已判 `blob:` 前缀，`https:` / `data:` 是空操作）。

     **卸载时故意不 revoke**：mock 阶段正文里存的就是这个 blob url，用户 Esc 退出编辑态后
     阅读态还要拿同一个字符串去渲染 `<img>`；此时 `ImageNode` 正好卸载，revoke 会让
     刚存下的图当场裂开——「编辑态可见、退出就消失」，比泄漏严重得多。
     blob 的生命周期与这份文档绑定，交给下一次 src 变化或文档销毁收尾。 */
  const prevSrcRef = React.useRef(src)
  React.useEffect(() => {
    if (prevSrcRef.current !== src) {
      releaseImageUrl(prevSrcRef.current)
      prevSrcRef.current = src
    }
  }, [src])
  return (
    <span className="bd__imgnode" contentEditable={false}>
      <img
        className={broken ? BROKEN_CLASS : undefined}
        src={src}
        alt={altText || t('cf.board.imageNoAlt')}
        width={width === 'inherit' ? undefined : width}
        height={height === 'inherit' ? undefined : height}
        draggable={false}
        onError={() => setBroken(true)}
      />
      {broken && <span className="bd__imgnode__hint">{t('cf.board.imageBroken')}</span>}
    </span>
  )
}

export class ImageNode extends DecoratorNode<React.JSX.Element> {
  __src: string
  __altText: string
  __width: 'inherit' | number
  __height: 'inherit' | number
  __maxWidth: number

  static getType(): string {
    return 'image'
  }

  static clone(node: ImageNode): ImageNode {
    return new ImageNode(node.__src, node.__altText, node.__width, node.__height, node.__maxWidth, node.__key)
  }

  constructor(
    src: string,
    altText: string,
    width?: 'inherit' | number,
    height?: 'inherit' | number,
    maxWidth?: number,
    key?: NodeKey
  ) {
    super(key)
    this.__src = src
    this.__altText = altText
    this.__width = width || 'inherit'
    this.__height = height || 'inherit'
    this.__maxWidth = maxWidth || 500
  }

  /* 图片是**块级**的：与正文段落同一呼吸节奏，不跟文字挤在同一行
     （`isInline` 返回 true 会让它变成行内装饰，两侧文字会贴着图排，正文配图不是那个语义）。 */
  isInline(): boolean {
    return false
  }

  /* 键盘可以选中它：选中后才能按 Backspace / Delete 删掉一张图。
     不返回 true 的话，光标越过图片时删不掉（用户会觉得「图粘住了」。 */
  isKeyboardSelectable(): boolean {
    return true
  }

  createDOM(config: EditorConfig): HTMLElement {
    const span = document.createElement('span')
    const theme = config.theme as { image?: string } | undefined
    if (theme?.image !== undefined) span.className = theme.image
    return span
  }

  updateDOM(): false {
    return false
  }

  exportDOM(): DOMExportOutput {
    const img = document.createElement('img')
    img.src = this.__src
    img.alt = this.__altText
    if (this.__width !== 'inherit') img.setAttribute('width', String(this.__width))
    if (this.__height !== 'inherit') img.setAttribute('height', String(this.__height))
    return { element: img }
  }

  /* 从粘贴进来的 HTML 认图：`<img src>` 直接变成图片节点。
     **只认 `https?` / `blob:` / `data:image` 三种**：其它协议（`javascript:` 等）
     一律不认，交给下层当普通内容处理——正文可能来自剪贴板里的任意网页。 */
  static importDOM(): DOMConversionMap | null {
    return {
      img: () => ({
        conversion: (domNode: Node) => {
          const el = domNode as HTMLElement
          const src = el.getAttribute('src') ?? ''
          if (!/^(https?:|blob:|data:image\/)/i.test(src)) return null
          return {
            node: $createImageNode({
              src,
              altText: el.getAttribute('alt') ?? ''
            })
          }
        },
        priority: 0
      })
    }
  }

  exportJSON(): SerializedImageNode {
    return {
      type: 'image',
      version: 1,
      src: this.__src,
      altText: this.__altText,
      width: this.__width,
      height: this.__height,
      maxWidth: this.__maxWidth
    }
  }

  static importJSON(serialized: SerializedImageNode): ImageNode {
    return $createImageNode({
      src: serialized.src,
      altText: serialized.altText,
      width: serialized.width,
      height: serialized.height,
      maxWidth: serialized.maxWidth
    })
  }

  getSrc(): string {
    return this.getLatest().__src
  }

  getAltText(): string {
    return this.getLatest().__altText
  }

  /** **必须覆写**：`$convertToMarkdownString` 对 `DecoratorNode` 有一条直接取本方法
   *  的兜底路径（`MarkdownExport.ts:381-383`），不覆写时它返回空串。
   *
   *  实测（4 种组合各跑一遍）：
   *  | getTextContent | `IMAGE` transformer 的 export | 结果 |
   *  | 有 | 有 | `![a](blob:x/1)` |
   *  | 有 | 无 | `![a](blob:x/1)` |
   *  | 无 | 有 | `![a](blob:x/1)` |
   *  | 无 | 无 | **丢失** |
   *
   *  也就是说两条路径**互为兜底**，只缺一条不会丢图，缺两条才丢。但两条都得留：
   *  transformer 负责 import / 输入触发，本方法负责 decorator 兜底，职责不同。
   *  形状必须一致（`![alt](src)`），否则同一条正文在两条路径下会写出不同结果。 */
  getTextContent(): string {
    return `![${this.getLatest().__altText}](${this.getLatest().__src})`
  }

  decorate(): React.JSX.Element {
    return <ImageView src={this.__src} altText={this.__altText} width={this.__width} height={this.__height} />
  }
}

export function $createImageNode({ src, altText, width, height, maxWidth, key }: ImagePayload): ImageNode {
  return $applyNodeReplacement(new ImageNode(src, altText, width, height, maxWidth, key))
}

export function $isImageNode(node: LexicalNode | null | undefined): node is ImageNode {
  return node instanceof ImageNode
}
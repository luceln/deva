/**
 * 富文本编辑器的浮动工具栏与键盘命令桥。
 *
 * ## 为什么单独一个文件
 *
 * `RichText.tsx` 已经是这个目录里最大的一块（编辑器 + 序列化 + 工具栏 + 命令桥 + 事件）。
 * 工具栏这部分与「编辑器本身」没有共同状态：它只通过 `register` 回调把动作交回 `RichText`，
 * 显隐与定位也在 `RichText` 里算。放在一起会让两个改动的理由挤在一个文件里
 * （工具栏加按钮 / 编辑器换序列化格式），所以拆开。
 *
 * ## 按钮顺序
 *
 * 标题 / 粗体 / 斜体 / 下划线 / 删除线 / 链接 / 引用 / 行内代码 / 代码块 / 无序列表 / 有序列表 /
 * 任务列表 / 贴图。**按 Linear 那张参考图的顺序**，新增按钮接在末尾，不要插在中间改肌肉记忆。
 */
import { useEffect } from 'react'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import {
  $createRangeSelection,
  $getNearestNodeFromDOMNode,
  $getRoot,
  $isRangeSelection,
  $setSelection,
  FORMAT_TEXT_COMMAND,
  $getSelection
} from 'lexical'
import { $createImageNode } from './ImageNode'
import { uploadImage, type UploadError } from './media-upload'
import { $setBlocksType } from '@lexical/selection'
import { $createHeadingNode, $createQuoteNode } from '@lexical/rich-text'
import { $createCodeNode } from '@lexical/code'
import { $isCodeNode } from '@lexical/code'
import {
  INSERT_UNORDERED_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_CHECK_LIST_COMMAND
} from '@lexical/list'
import {
  Bold,
  Italic,
  Underline,
  Strikethrough,
  Code,
  Code2,
  Link2,
  Quote,
  List,
  ListOrdered,
  ListChecks,
  ImagePlus
} from 'lucide-react'
import { $createParagraphNode, type LexicalEditor } from 'lexical'
import { useI18n } from '../i18n/i18n'
import { IS_MAC } from './shell-common'

/* ────────────────────────── 工具栏 ────────────────────────── */

/**
 * 工具栏本体（只负责画按钮；显隐与定位在 `RichText` 里算）。
 *
 * 十一个按钮按 Linear 那张截图的顺序排列：
 * 标题 / 粗体 / 斜体 / 删除线 / 链接 / 引用 / 行内代码 / 代码块 / 无序列表 / 有序列表 / 贴图。
 */
export function ToolbarButtons({
  onFormat,
  onBlock,
  onLink,
  onPasteImage
}: {
  onFormat: (fmt: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code') => void
  onBlock: (kind: BlockKind) => void
  onLink: () => void
  onPasteImage: () => void
}): React.JSX.Element {
  const { t } = useI18n()

  const mod = IS_MAC ? '⌘' : 'Ctrl'
  const btn = (
    label: string,
    icon: React.ReactNode,
    act: () => void,
    key: string
  ): React.JSX.Element => (
    <button
      key={key}
      className="btn btn--sm btn--ghost cf-rich__tbtn"
      type="button"
      title={label}
      aria-label={label}
      /* `onMouseDown` + `preventDefault`：点按钮时别让编辑器丢焦点，
         否则选区先被清掉、命令作用在对空选区的光标上。 */
      onMouseDown={(e) => {
        e.preventDefault()
        act()
      }}
    >
      {icon}
    </button>
  )

  return (
    <>
      {/* 标题：一~三级给按钮（描述里超过三级基本没人用），`Ctrl+4~6` 仍然可用。 */}
      {btn(`${t('cf.board.rich.h1')} (${mod}+1)`, <span className="cf-rich__tglyph">H1</span>, () => onBlock('h1'), 'h1')}
      {btn(`${t('cf.board.rich.h2')} (${mod}+2)`, <span className="cf-rich__tglyph">H2</span>, () => onBlock('h2'), 'h2')}
      {btn(`${t('cf.board.rich.h3')} (${mod}+3)`, <span className="cf-rich__tglyph">H3</span>, () => onBlock('h3'), 'h3')}
      {btn(`${t('cf.board.rich.bold')} (${mod}+B)`, <Bold size={14} />, () => onFormat('bold'), 'bold')}
      {btn(`${t('cf.board.rich.italic')} (${mod}+I)`, <Italic size={14} />, () => onFormat('italic'), 'italic')}
      {btn(`${t('cf.board.rich.underline')} (${mod}+U)`, <Underline size={14} />, () => onFormat('underline'), 'uline')}
      {btn(`${t('cf.board.rich.strike')}`, <Strikethrough size={14} />, () => onFormat('strikethrough'), 'strike')}
      {btn(`${t('cf.board.rich.link')} (${mod}+K)`, <Link2 size={14} />, onLink, 'link')}
      {btn(`${t('cf.board.rich.quote')} (${mod}+Shift+Q)`, <Quote size={14} />, () => onBlock('quote'), 'quote')}
      {btn(`${t('cf.board.rich.inlineCode')}`, <Code size={14} />, () => onFormat('code'), 'icode')}
      {btn(`${t('cf.board.rich.codeBlock')} (${mod}+Shift+K)`, <Code2 size={14} />, () => onBlock('code'), 'code')}
      {btn(`${t('cf.board.rich.ul')} (${mod}+Shift+])`, <List size={14} />, () => onBlock('ul'), 'ul')}
      {btn(`${t('cf.board.rich.ol')} (${mod}+Shift+[)`, <ListOrdered size={14} />, () => onBlock('ol'), 'ol')}
      {btn(`${t('cf.board.rich.check')} (${mod}+Shift+9)`, <ListChecks size={14} />, () => onBlock('check'), 'check')}
      {btn(`${t('cf.board.rich.image')}`, <ImagePlus size={14} />, onPasteImage, 'img')}
    </>
  )
}

/* ────────────────────────── 命令桥 ────────────────────────── */

/** 工具栏与快捷键支持的块级形态。 */
export type BlockKind = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'quote' | 'code' | 'ul' | 'ol' | 'check' | 'p'

/** 命中的快捷键动作。`null` = 不归本编辑器管，放行给浏览器。 */
export type ShortcutAction =
  | { kind: 'block'; value: BlockKind }
  | { kind: 'format'; value: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code' }
  | { kind: 'link' }

/**
 * Typora 约定的一套快捷键（Windows 用 Ctrl，Mac 用 Cmd）。
 *
 * | 键 | 作用 |
 * | --- | --- |
 * | `Mod+1`…`Mod+6` | 一~六级标题 |
 * | `Mod+0` | 取消标题（回到普通段落） |
 * | `Mod+B` / `Mod+I` / `Mod+U` | 粗体 / 斜体 / 下划线 |
 * | `Mod+Shift+K` | 代码块 |
 * | `Mod+Shift+C` | 行内代码 |
 * | `Mod+K` | 链接 |
 * | `Mod+Shift+Q` | 引用 |
 * | `Mod+Shift+8` / `Mod+Shift+7` | 无序 / 有序列表 |
 * | `Mod+Shift+9` | 任务列表（`- [ ]`） |
 * | `Mod+Enter` | 提交保存（见 `EventBridge`，不在这里） |
 *
 * 返回 `null` 表示「不是我们的快捷键」，必须放行——否则会把 `Mod+C` 这类系统键也吞掉。
 */
function matchShortcut(e: KeyboardEvent): ShortcutAction | null {
  const norm = (k: string): string => k.toLowerCase()
  const mod = e.ctrlKey || e.metaKey
  if (!mod) {
    /* Typora 的标题键是 `Mod+1`；但 `Ctrl+1` 在某些输入法下会被占，这里只管带 Mod 的。 */
    return null
  }
  const key = norm(e.key)
  /* 标题：`Mod+数字`（不带 Shift）。Shift 版留给列表（`Mod+Shift+8` = `*`）。 */
  if (!e.shiftKey && !e.altKey) {
    if (key >= '1' && key <= '6') return { kind: 'block', value: `h${key}` as BlockKind }
    if (key === '0') return { kind: 'block', value: 'p' }
  }
  if (!e.altKey) {
    if (key === 'b' && !e.shiftKey) return { kind: 'format', value: 'bold' }
    if (key === 'i' && !e.shiftKey) return { kind: 'format', value: 'italic' }
    if (key === 'u' && !e.shiftKey) return { kind: 'format', value: 'underline' }
    if (key === 'k' && !e.shiftKey) return { kind: 'link' }
    /* `Shift+K`：用户表里写的是 `Ctrl+Shift+K`（代码块）。也接受重音符那一路（`Mod+Shift+\``）。 */
    if (e.shiftKey && (key === 'k' || key === '`' || key === '~')) return { kind: 'block', value: 'code' }
    /* 行内代码的第二路：`Mod+Shift+C`（部分键盘上反引号难按）。 */
    if (e.shiftKey && key === 'c') return { kind: 'format', value: 'code' }
    if (e.shiftKey && key === 'q') return { kind: 'block', value: 'quote' }
    /* `Mod+Shift+8` 在多数键盘上是 `*`，`Mod+Shift+7` 是 `&`——列表在两个平台都这么落。
       `Mod+Shift+[` / `]` 也接（用户表里写的是方括号那一路）。 */
    if (e.shiftKey && (key === '8' || key === '*')) return { kind: 'block', value: 'ul' }
    if (e.shiftKey && (key === '7' || key === '&')) return { kind: 'block', value: 'ol' }
    if (e.shiftKey && (key === '[' || key === '{')) return { kind: 'block', value: 'ol' }
    if (e.shiftKey && (key === ']' || key === '}')) return { kind: 'block', value: 'ul' }
    /* 任务列表：`Mod+Shift+9`。Linear 是 `Cmd+Shift+7`，但 7/8 在这里已经给了 ol/ul，
       9 在多数键盘上是 `(`，不与上面几条冲突。 */
    if (e.shiftKey && (key === '9' || key === '(')) return { kind: 'block', value: 'check' }
    if (e.shiftKey && key === 'x') return { kind: 'format', value: 'strikethrough' }
  }
  return null
}

/** 把一张图片文件插到当前光标处（走 `uploadImage`，拿到 url 后建 `ImageNode`）。
 *
 * ## 为什么不再内联 base64
 *
 * 改之前是 `FileReader.readAsDataURL` → 插一个**纯文本节点** `![](data:image/...;base64,...)`：
 * 编辑态里就是一大坨字符（用户原话「一大坨长串内容」），一张 200KB 图能给 `board.json`
 * 加 270KB，而且每次序列化都要重算这串东西。
 *
 * 现在：先 `await uploadImage(file)` 拿到 url，再 `$createImageNode` 建**真正的图片节点**。
 * 编辑态渲染成 `<img>`，序列化仍是 `![alt](url)`——存储格式没变，变的是「怎么画」和
 * 「url 从哪来」。
 *
 * ## 为什么是 async 且要先判选区
 *
 * 上传（将来是网络请求）期间用户可能已经把光标挪走甚至切走了这张卡。所以：
 * 1. **上传前先记下选区**：拿不到 RangeSelection 就直接返回，不白上传一张没人要的图；
 * 2. **上传后重新取选区**：`editor.update` 里再判一次，拿不到就退化成「追加到根末尾」，
 *    保证图不会因为选区丢失而静默消失。
 */
export async function insertImageAtSelection(
  editor: LexicalEditor,
  file: File,
  onError: (error: UploadError) => void
): Promise<void> {
  /* 上传前先确认有落点。没有选区时上传是白费（将来是真网络请求）。 */
  let hasSelection = false
  editor.getEditorState().read(() => {
    hasSelection = $isRangeSelection($getSelection())
  })
  if (!hasSelection) {
    onError('upload')
    return
  }

  const result = await uploadImage(file)
  if ('error' in result) {
    onError(result.error)
    return
  }

  const altText = file.name.replace(/\.[^.]+$/, '') || ''
  editor.update(() => {
    const node = $createImageNode({ src: result.url, altText })
    const sel = $getSelection()
    if ($isRangeSelection(sel)) {
      sel.insertNodes([node])
    } else {
      /* 上传期间选区没了（用户点了别处）：图追加到正文末尾，而不是悄悄丢掉。
         **包进 ParagraphNode 再 append**：`$getRoot()` 的孩子只能是 ElementNode，
         规范写法就是先建段落再挂图（裸挂一个 DecoratorNode 在类型上不合法）。
         实测说明：裸挂也能被 `ImageNode.getTextContent()` 兜住、不会丢图，
         所以这里不是修「图丢失」，而是让兜底分支与「用选区插入」走同一条结构。 */
      const p = $createParagraphNode()
      p.append(node)
      $getRoot().append(p)
    }
    /* 插完把光标移到图后面：继续打字不会挤在图片节点里。 */
    node.selectEnd()
  })
}

/* `$getRoot` 只在兜底分支用，单独引一次避免上面 import 清单太长时漏掉。 */

/**
 * 把工具栏与快捷键接到 Lexical 命令上。
 *
 * 放在 Lexical 内部（`useLexicalComposerContext`）是因为命令必须在 `editor.update()` 里跑，
 * 而那个 context 只有 Composer 内部才拿得到。
 */
export function ToolbarBridge({
  register
}: {
  register: (api: {
    format: (f: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code') => void
    block: (k: BlockKind) => void
    link: () => void
    /** 把一张图插到光标处（工具栏的「贴图」文件框选完后调用）。 */
    image: (file: File, onError: (error: UploadError) => void) => void
  }) => void
}): null {
  const [editor] = useLexicalComposerContext()

  useEffect(() => {
    const format = (f: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code'): void => {
      /* 先把 DOM 选区同步成 Lexical 选区，再格式化。
         为什么必须同步：keydown 时 `$getSelection()` 会返回**上一次**的位置
         （实测 `Ctrl+B` 时内部 anchor 是 8-1/8-0、format 标志已是 1，而 DOM 选区在别处），
         `FORMAT_TEXT_COMMAND` 作用在旧 range 上，等于把别处的加粗 toggle 掉，
         DOM 里始终不出 `<strong>`。点工具栏没有这个问题：那次点击前浏览器已把选区同步好了。 */
      const sync = (): void => {
        const domSel = window.getSelection()
        const root = editor.getRootElement()
        if (!domSel || domSel.rangeCount === 0 || !root) return
        const range = domSel.getRangeAt(0)
        if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
        const toPoint = (node: Node, offset: number): { key: string; offset: number; type: 'text' | 'element' } | null => {
          const lexNode = $getNearestNodeFromDOMNode(node)
          if (!lexNode) return null
          return lexNode.getType() === 'text'
            ? { key: lexNode.getKey(), offset, type: 'text' }
            : { key: lexNode.getKey(), offset, type: 'element' }
        }
        const anchor = toPoint(range.startContainer, range.startOffset)
        const focus = toPoint(range.endContainer, range.endOffset)
        if (!anchor || !focus) return
        /* `$createRangeSelection` + `$setSelection` 是公开 API，能把外部选区灌进编辑器。 */
        const sel = $createRangeSelection()
        sel.anchor.set(anchor.key, anchor.offset, anchor.type)
        sel.focus.set(focus.key, focus.offset, focus.type)
        $setSelection(sel)
      }
      editor.update(sync)
      editor.dispatchCommand(FORMAT_TEXT_COMMAND, f)
    }

    /** 块级切换：把当前段/标题/行换成目标形态。目标 = 当前形态时退回段落（再按一次取消）。 */
    const block = (k: BlockKind): void => {
      if (k === 'ul') {
        editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined)
        return
      }
      if (k === 'ol') {
        editor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined)
        return
      }
      if (k === 'check') {
        editor.dispatchCommand(INSERT_CHECK_LIST_COMMAND, undefined)
        return
      }
      editor.update(() => {
        const sel = $getSelection()
        if (!$isRangeSelection(sel)) return
        const top = sel.anchor.getNode().getTopLevelElement()
        const type = top?.getType()
        /* 再按一次同一个形态 = 取消，回到段落（Typora 的同键切换习惯）。 */
        const sameAsTarget =
          (k === 'p' && type === 'paragraph') ||
          (k === 'code' && $isCodeNode(top)) ||
          (k === 'quote' && type === 'quote') ||
          (k.startsWith('h') && type === 'heading' && (top as { getTag?: () => string }).getTag?.() === k)
        if (sameAsTarget || k === 'p') {
          $setBlocksType(sel, () => $createParagraphNode())
          return
        }
        if (k === 'code') {
          const node = $createCodeNode()
          top?.replace(node)
          node.selectEnd()
          return
        }
        if (k === 'quote') {
          /* 已经在列表里就先拆出列表，否则 `$setBlocksType` 在列表内改不出去。 */
          if (top?.getType() === 'list') {
            sel.insertParagraph()
          }
          $setBlocksType(sel, () => $createQuoteNode())
          return
        }
        /* h1~h6：一律走 `$setBlocksType`，它能把列表项也换成标题。 */
        $setBlocksType(sel, () => $createHeadingNode(k as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'))
      })
    }

    /** 链接：把选区包成 `[文字](https://)`，光标停在地址处等用户敲。 */
    const link = (): void => {
      editor.update(() => {
        const sel = $getSelection()
        if (!$isRangeSelection(sel)) return
        const text = sel.getTextContent()
        /* 没选中文字就插一对空的方括号，光标落在中间——比什么都不发生有用。 */
        sel.insertText(text ? `[${text}](https://)` : '[](https://)')
      })
    }

    register({ format, block, link, image: (file, onError) => insertImageAtSelection(editor, file, onError) })

    /* 快捷键：注册在编辑器根节点上（只在焦点在编辑器里时生效，不污染整页）。 */
    const unreg = editor.registerRootListener((root, prev) => {
      prev?.removeEventListener('keydown', onKeyDown)
      root?.addEventListener('keydown', onKeyDown)
    })

    function onKeyDown(e: KeyboardEvent): void {
      /* `Mod+Enter` 归 `EventBridge` 的提交处理，这里不碰。 */
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') return
      const action = matchShortcut(e)
      if (!action) return
      /* 拦截必须放在最前：不拦的话，`Mod+K`/`Mod+U` 会开浏览器的搜索栏或查看源码。
         但**不能依赖 `dispatchCommand` 立即生效**——见下面 `setTimeout` 的注释。 */
      e.preventDefault()
      e.stopPropagation()
      /* 同步派发。不要 `setTimeout` 延迟：延迟后浏览器已经把 keydown 的默认选区变化应用完，
         但 Lexical 内部状态与 DOM 之间的对应关系也变了，`FORMAT_TEXT_COMMAND` 会落到
         一个已经不存在的 range 上（实测：延迟版完全没有作用）。 */
      if (action.kind === 'format') format(action.value)
      else if (action.kind === 'link') link()
      else block(action.value)
    }

    return () => {
      unreg()
      const root = editor.getRootElement()
      root?.removeEventListener('keydown', onKeyDown)
    }
  }, [editor, register])

  return null
}

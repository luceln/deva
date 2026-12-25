/**
 * 卡片「描述」的富文本编辑器（Lexical 富文本模式 + Markdown 出入）。
 *
 * ## 为什么用 Lexical 而不是自研 contentEditable
 *
 * 调研（Linear 官方）要的是三件事：Markdown 输入转富文本、选中后浮出工具栏、存储 Markdown 纯文本。
 * 第三件是硬要求（这样不必做 HTML 消毒），而它恰好是自研最重的一块——`@lexical/markdown` 的
 * `$convertToMarkdownString` / `$convertFromMarkdownString` 直接给出双向转换，
 * 自研等于自己写一个 Markdown ↔ DOM 的解析器再自己维护短线。
 *
 * 更关键的是**选中范围**：工具栏要「对选中的字加粗」，自研 contentEditable 得手动管 Range，
 * 浮层工具栏一出现/消失就把选区丢了；Lexical 的 RangeSelection 是模型层的，浮层显隐不影响它。
 *
 * 所以选了装依赖这条路（`@lexical/rich-text` / `markdown` / `code` / `link` 各 0.52.0，
 * 与项目已有的 lexical 0.52.0 同版本）。**没有引 Tiptap / ProseMirror**：
 * 那套会连带进来 HTML 消毒、粘贴清洗、协同冲突、序列化迁移四类长期债，与这张卡的需求不匹配。
 *
 * ## 存储格式：Markdown 纯文本
 *
 * 编辑器内容在 `onChange` 里序列化成 Markdown 交回上层，上层存的就是这段字符串
 * （`card.description`）。读取时 `markdown` 再转回节点树。
 * 好处：不需要 HTML 消毒；AI 与界面读同一份纯文本。
 *
 * ## 工具栏为什么不常驻
 *
 * 常驻一行按钮会一直占版面（这页竖着排了 5 个区块，横向空间要留给正文）。
 * Linear 的做法是选中才浮出，这里照做：`SELECTION_CHANGE_COMMAND` 里算选区矩形，有选中才显示。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { LexicalComposer } from '@lexical/react/LexicalComposer'
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin'
import { ContentEditable } from '@lexical/react/LexicalContentEditable'
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary'
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin'
import { ListPlugin } from '@lexical/react/LexicalListPlugin'
import { CheckListPlugin } from '@lexical/react/LexicalCheckListPlugin'
import { LinkPlugin } from '@lexical/react/LexicalLinkPlugin'
import { MarkdownShortcutPlugin } from '@lexical/react/LexicalMarkdownShortcutPlugin'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  CHECK_LIST,
  TRANSFORMERS,
  UNORDERED_LIST,
  type Transformer
} from '@lexical/markdown'
import {
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_LOW,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  PASTE_COMMAND,
  SELECTION_CHANGE_COMMAND
} from 'lexical'
import { HeadingNode, QuoteNode } from '@lexical/rich-text'
import { CodeHighlightNode, CodeNode } from '@lexical/code'
import { ListNode, ListItemNode } from '@lexical/list'
import { LinkNode } from '@lexical/link'
import { $createParagraphNode, $getRoot, type EditorState } from 'lexical'
import { useI18n } from '../i18n/i18n'
import { reportError } from '../log-bridge'
import { $createImageNode, $isImageNode, ImageNode } from './ImageNode'
import type { UploadError } from './media-upload'
import {
  ToolbarBridge,
  ToolbarButtons,
  insertImageAtSelection,
  type BlockKind
} from './RichTextToolbar'

/** 代码块：0.52 的 `CodeNode.createDOM` 只产出 `<code>`（`<pre>` 只在 `exportDOM` 里，
 *  也就是导出 HTML 时才出现）。我们**不**自建 `<pre>` 外壳：那会让 keyed DOM 变成
 *  「外面一层 pre 包着 code」，Lexical 的内容/选区是按 keyed DOM 定位的，包一层等于
 *  自己改了 slot 语义——实测表现为在代码块里敲字主线程被 echo 循环打满、页面卡死。
 *  0.52 的 `ElementDOMSlot` / `DOMSlot` 都没从 `lexical` 主入口导出值，绕不过去。
 *
 *  所以采用**单元素 `<code>` + 块级呈现**：语义仍是「代码块」（`<code>` 本身就是代码语义），
 *  视觉由 `.cf-rich__code`（`display: block; white-space: pre-wrap`）给。
 *  Markdown 存储不受影响（``` 围栏照常序列化），复制出去也是代码。 */

/** 用到的 Markdown 转换器表。
 *
 * **为什么要自己拼而不是直接用 `TRANSFORMERS`**：库里的 `TRANSFORMERS` 不含 `CHECK_LIST`
 * （只有 UL / OL / CODE / QUOTE / HEADING / 文本格式 / LINK）。缺它的话
 * `- [ ] 做A` 会被当成普通无序列表再拼上一个字面量 `[ ]`，序列化回去也变成文本里带 `[ ]`
 * ——勾选状态就丢了。
 *
 * **为什么要把 `CHECK_LIST` 插到 `UNORDERED_LIST` 之前**：转换器**按顺序**试匹配，
 * 而 `UNORDERED_LIST_REGEX` 只要求 `- ` 开头，`- [ ] 做A` 会先被它吃掉、变成一个普通列表项
 * 加上字面文本 `[ ] 做A`（实测编辑态里完全没有勾选框，就是这个原因）。
 * 任务列表的正则更具体（要求 `- [ ]` / `- [x]`），必须排在前面才轮得到它。
 */
const MD_TRANSFORMERS = ((): Transformer[] => {
  const out: Transformer[] = []
  for (const t of TRANSFORMERS) {
    if (t.type === 'element' && t.regExp === UNORDERED_LIST.regExp) out.push(CHECK_LIST)
    out.push(t)
  }
  return out
})()

/** Markdown 图片语法 ↔ `ImageNode` 的转换器。照官方 Playground 的 `IMAGE` 写。
 *
 * **为什么是 `text-match` 而不是 element**：图片在 Markdown 里就是 `![alt](url)` 这种
 * 行内记号（不是块级围栏），`text-match` 才是为「敲到某个触发字符就把这段文本换成节点」
 * 设计的。`trigger: ')'` 让用户手打 `![x](url)` 也能当场变成图。
 *
 * **`dependencies: [ImageNode]` 不能省**：反序列化时 Lexical 靠它知道这个转换器
 * 依赖哪些节点类型；漏了会在 `importJSON` 报「未知节点」。
 *
 * **正则在 0.52 上的写法**：`regExp` 锚在末尾 `$`（配合 `trigger` 判定「刚打完」），
 * `importRegExp` 不锚定（导入整段 Markdown 时从头扫）。url 部分允许 `https?` / `blob:` /
 * `data:image`——与 `ImageNode.importDOM` 的放行口径保持**同一套**，三处不要各写一份。
 */
const IMAGE: Transformer = {
  type: 'text-match',
  dependencies: [ImageNode],
  export: (node) => {
    if (!$isImageNode(node)) return null
    return `![${node.getAltText()}](${node.getSrc()})`
  },
  /* 导入用**不锚定**的正则：`importTextMatchTransformer` 拿 `match.index + match[0].length`
     自己把 TextNode 切成「前段 / 命中段 / 后段」，`replace` 只负责把**命中段**换掉。
     所以这里既不要 `^` 也不要 `$`，更不要自己拼前后文字——那会把库已经切好的部分再切一次。
     （上一版我写了 `^([\s\S]*?)…([\s\S]*)$` 想吃掉整段，属于多余，已改回官方形状。） */
  importRegExp: /!\[([^\]]*)\]\(([^()\s]+)\)/,
  /* 输入时锚定末尾：用户手打 `![alt](url)` 敲到 `)` 那一刻才触发。 */
  regExp: /!\[([^\]]*)\]\(([^()\s]+)\)$/,
  replace: (textNode, match) => {
    const src = match[2]
    if (!/^(https?:|blob:|data:image\/)/i.test(src)) {
      /* 不认识的协议：保持原文本，不当图片处理（正文可能来自剪贴板的任意网页）。 */
      return
    }
    textNode.replace($createImageNode({ src, altText: match[1] ?? '' }))
  },
  trigger: ')'
}

/** 最终使用的转换器表。`IMAGE` 插在**最前面**：`![a](b)` 里的 `[a](b)` 与 LINK 的
 *  链接语法高度相似，排后面会让链接转换器先吃掉前半截、图片退化成「感叹号 + 链接」。 */
const MD_TRANSFORMERS_WITH_IMAGE: Transformer[] = [IMAGE, ...MD_TRANSFORMERS]

/** 编辑器节点表。把所有会用到的节点类型都登记进来，否则反序列化时会报「未知节点」。
 *  `ListNode` + `ListItemNode` 同时承担普通列表与任务列表（`listType === 'check'`）。 */
export const RICH_NODES = [
  HeadingNode,
  QuoteNode,
  CodeNode,
  CodeHighlightNode,
  ListNode,
  ListItemNode,
  LinkNode,
  ImageNode
]

/** 「还没同步过」的哨兵值。用 Symbol 而不是 `undefined`：`resetKey` 本身可能是 undefined。 */
const INITIAL_KEY = Symbol('initial')

export type RichTextProps = {
  /** 初始内容：Markdown 纯文本。 */
  value: string
  /** 内容变化时回传 Markdown 纯文本。 */
  onChange: (markdown: string) => void
  /** 失焦时回调（上层用来存盘，避免每敲一个字打一次写）。 */
  onBlur?: () => void
  /** `Ctrl/Cmd + Enter` 提交。 */
  onSubmit?: () => void
  /** `Esc`：保存并退出编辑态。 */
  onEscape?: () => void
  /** 图片插入失败（类型不对 / 太大 / 上传失败）时回调，用来弹提示。**成功不回调**：图已进正文。 */
  onImageError?: (error: UploadError) => void
  placeholder?: string
  /** 外部值发生变化（例如换了一张卡）时用它重置编辑器内容。 */
  resetKey?: string
  /**
   * 附加类名，落在编辑区根节点上（与 `cf-rich` / `bd__richdesc` 并列）。
   * 用途：评论输入框比描述区矮，靠 `.bd__commentedit` 覆盖高度——**不要**为此复制一份组件。
   */
  className?: string
  /**
   * 实例标识，用于：
   * 1. Lexical 的 `namespace`（同页多个编辑器不能同名）；
   * 2. 工具栏的归属判定（见 `syncToolbar`）。
   * **同页有多个 `RichText` 时必传且必须各不相同**，否则两个编辑器的浮层会互相串。
   */
  name: string
  /** 挂载后立刻聚焦（「点哪改哪」进编辑态时用：点了就该能直接打字）。 */
  autoFocus?: boolean
  /**
   * 常驻工具栏：为 `true` 时，工具栏渲染在编辑器**上方常驻一行**，不再用选中浮层。
   * 供「描述编辑器」这类有明确编辑容器的场景用（`.impeccable/comment-redesign.html` B 栏）。
   * **默认 false**——评论输入框 / 就地回复框继续用浮层，不受影响。
   * 两种模式复用同一个 `ToolbarButtons`，不复制两份按钮。
   */
  inlineToolbar?: boolean
}

/* ────────────────────────── 内容同步 ────────────────────────── */

/**
 * 外部值与编辑器内容的同步。
 *
 * **只在 `card.id` 变（换卡）时用 `value` 重建内容**，同卡内以编辑器为准——
 * 否则每敲一个字 → `onChange` → 上层 `reload()` → `value` 变化 → 重建内容，
 * 光标会跳到开头（这是把受控值直接灌进富文本编辑器的经典事故）。
 */
function ValueSync({ value, resetKey }: { value: string; resetKey?: string }): null {
  const [editor] = useLexicalComposerContext()
  /* 初始值设成**不可能相等**的哨兵：设成 `resetKey` 会让首次挂载就判成「同卡、不用灌」，
     于是初次内容永远不填（首版实测：有描述的卡进来是空的）。 */
  const lastKey = useRef<string | undefined | symbol>(INITIAL_KEY)
  const firstRun = useRef(true)

  useEffect(() => {
    /* 首次挂载必填；之后只在 `resetKey`（换卡）变时才填。 */
    if (!firstRun.current && resetKey === lastKey.current) return
    firstRun.current = false
    lastKey.current = resetKey
    editor.update(() => {
      const root = $getRoot()
      root.clear()
      /* `shouldPreserveNewLines: true` 是第 4 参（`node` 之后）。
         不传时连续空行会在导入阶段被 `normalizeMarkdown` 塌掉——用户连按两次回车的空行
         存下去再打开就没了。**这个参数必须与下面两处序列化同开**：只开一半会造成
         「存进去多一个空行、打开又少一个」的往复抖动。 */
      $convertFromMarkdownString(value, MD_TRANSFORMERS_WITH_IMAGE, undefined, true)
      /* 空内容时补一个空段落，否则落点无处可放、占位符也不显示。 */
      if (root.getChildrenSize() === 0) root.append($createParagraphNode())
    })
  }, [editor, resetKey, value])

  return null
}

/* ────────────────────────── 事件 ────────────────────────── */

function EventBridge({
  onChange,
  onBlur,
  onSubmit,
  onEscape,
  onImageError,
  autoFocus
}: {
  onChange: (md: string) => void
  onBlur?: () => void
  onSubmit?: () => void
  /** `Esc`：保存并退出编辑态。**不传就不拦**（Esc 交回 Lexical，用于「把焦点从勾选框收回正文」）。 */
  onEscape?: () => void
  onImageError?: (error: UploadError) => void
  autoFocus?: boolean
}): null {
  const [editor] = useLexicalComposerContext()

  /* 「点哪改哪」进编辑态时：挂载即聚焦并把光标放到末尾，用户点了就能直接打字。
     放进 rAF：挂载这一帧 DOM 还没提交，直接 focus 会被后续的 render 抢走。
     **选区操作必须包在 `editor.update` 里**（`$getSelection`/`selectEnd` 是状态辅助函数，
     在 update 之外调用会报「Unable to find an active editor state」，实测踩到了）。 */
  useEffect(() => {
    if (!autoFocus) return
    const raf = requestAnimationFrame(() => {
      editor.update(() => {
        const sel = $getSelection()
        if ($isRangeSelection(sel)) sel.insertText('')
        $getRoot().selectEnd()
      })
      editor.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [editor, autoFocus])

  useEffect(() => {
    /* 序列化**防抖**：正文里可能有 base64 图（几百 KB），每次 `editor.update` 都整串
       重新转 Markdown 会让敲字明显变卡（一次按键会触发多次 update）。
       推迟到下一轮宏任务，同一批更新只序列化最后一次。
       **不能省掉这次序列化**：`onChange` 是上层存盘与缺段校验的唯一输入。 */
    let timer: ReturnType<typeof setTimeout> | null = null
    let latest: EditorState | null = null
    const flush = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (!latest) return
      latest.read(() => {
        onChange($convertToMarkdownString(MD_TRANSFORMERS_WITH_IMAGE, undefined, true))
      })
    }
    const unreg = editor.registerUpdateListener(({ editorState }: { editorState: EditorState }) => {
      latest = editorState
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        if (!latest) return
        latest.read(() => {
          onChange($convertToMarkdownString(MD_TRANSFORMERS_WITH_IMAGE, undefined, true))
        })
      }, 0)
    })

    /* 失焦：直接挂根元素。Lexical 没有 blur 命令，而 `onBlur` 在 React 层是冒泡合成的，
       编辑器内部节点换焦点也会触发，这里用 `focusout` 更稳（编辑器整体离开才回调）。
       **先 `flush` 再回调**：序列化是防抖的，不冲刷的话存下去的是上一轮内容
       （典型表现：「打完字立刻点别处，最后几个字没存」）。 */
    const rootEl = editor.getRootElement()
    const onFocusOut = (e: FocusEvent): void => {
      const next = e.relatedTarget
      if (next instanceof Node && rootEl?.contains(next)) return
      flush()
      onBlur?.()
    }
    rootEl?.addEventListener('focusout', onFocusOut)

    /* 贴图：从剪贴板里找 image/* 的文件项，**直接插到光标处成为正文的一部分**。
       原先是把图交给上层存进 `attachments` 数组——那等于图片不在正文里，
       与用户的「图片只放正文里」正好相反（用户原话）。 */
    const unregPaste = onImageError
      ? editor.registerCommand(
          PASTE_COMMAND,
          (event) => {
            const e = event as ClipboardEvent
            const files = e.clipboardData?.files
            if (!files || files.length === 0) return false
            const img = Array.from(files).find((f) => f.type.startsWith('image/'))
            if (!img) return false
            e.preventDefault()
            /* 上传是 async（现在本地 blob、将来是网络请求），失败回调带错误码，
               由上层翻成文案。这里不 `await`——命令处理器必须同步返回 boolean，
               异步结果通过 `onImageError` 出去。 */
            void insertImageAtSelection(editor, img, onImageError)
            return true
          },
          COMMAND_PRIORITY_LOW
        )
      : () => {}

    /* `Ctrl/Cmd + Enter` 提交。 */
    const unregEnter = onSubmit
      ? editor.registerCommand(
          KEY_ENTER_COMMAND,
          (event) => {
            if (!event || !(event.ctrlKey || event.metaKey)) return false
            event.preventDefault()
            /* 先冲刷防抖的序列化：上层拿这次回调去存盘 / 校验，
               不冲刷会存进上一轮内容（最后几个字丢掉）。 */
            flush()
            onSubmit()
            return true
          },
          COMMAND_PRIORITY_LOW
        )
      : () => {}

    /* `Esc` 退出编辑态（存并退回只读）。
       **只在 `onEscape` 给了才拦**：任务列表的 `Esc` 在 Lexical 里另有含义
       （把焦点从勾选框交回正文，见 `registerCheckList`），无条件拦会吃掉那个走法。 */
    const unregEsc = onEscape
      ? editor.registerCommand(
          KEY_ESCAPE_COMMAND,
          () => {
            flush()
            onEscape()
            return true
          },
          COMMAND_PRIORITY_LOW
        )
      : () => {}

    /* 选区变化时重新算工具栏位置：只用它触发重渲染，不在这里读状态。 */
    const unregSel = editor.registerCommand(
      SELECTION_CHANGE_COMMAND,
      () => false,
      COMMAND_PRIORITY_LOW
    )

    return () => {
      if (timer) clearTimeout(timer)
      rootEl?.removeEventListener('focusout', onFocusOut)
      unreg()
      unregPaste()
      unregEnter()
      unregEsc()
      unregSel()
    }
  }, [editor, onChange, onSubmit, onEscape, onImageError])

  return null
}

/* ────────────────────────── 主组件 ────────────────────────── */

export function RichText({
  value,
  onChange,
  onBlur,
  onSubmit,
  onEscape,
  onImageError,
  placeholder,
  resetKey,
  className,
  name,
  autoFocus,
  inlineToolbar = false
}: RichTextProps): React.JSX.Element {
  const { t } = useI18n()
  /* 工具栏的调用入口由一个 ref 承载：`ToolbarBridge` 在 Composer 内部，父层拿不到它的 context。 */
  const apiRef = useRef<{
    format: (f: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code') => void
    block: (k: BlockKind) => void
    link: () => void
    image: (file: File, onError: (error: UploadError) => void) => void
  } | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const registerApi = useCallback((api: typeof apiRef.current) => {
    apiRef.current = api
  }, [])

  const initialConfig = {
    /* 同页可能同时挂两个编辑器（描述 + 评论），namespace 撞了会让 Lexical 的节点 key
       分配与 devtools 标签混在一起。用 `name` 区分。 */
    namespace: `board-rich-${name}`,
    nodes: RICH_NODES,
    theme: {
      /* 一~六级标题各一个类：字号逐级递减，`Ctrl+1~6` 与工具栏都落到这里。 */
      heading: {
        h1: 'cf-rich__h1',
        h2: 'cf-rich__h2',
        h3: 'cf-rich__h3',
        h4: 'cf-rich__h4',
        h5: 'cf-rich__h5',
        h6: 'cf-rich__h6'
      },
      quote: 'cf-rich__quote',
      code: 'cf-rich__code',
      list: {
        ul: 'cf-rich__ul',
        ol: 'cf-rich__ol',
        listitem: 'cf-rich__li',
        /* 任务列表（`- [ ]`）在 `<ul>` 上多挂这个类。**必须给**：
           Lexical 的 check list 不渲染 `<input>`，勾选框是 `<li>` 的 `::before`
           画出来的方框（`aria-checked` 记状态）。没有这个类也可以靠 `.cf-rich__li`
           的 `::before`，但那样普通列表项也会长出一个方框——分开挂才对得上。 */
        checklist: 'cf-rich__checklist'
      },
      text: {
        bold: 'cf-rich__bold',
        italic: 'cf-rich__italic',
        underline: 'cf-rich__underline',
        strikethrough: 'cf-rich__strike',
        code: 'cf-rich__icode'
      }
    },
    onError: (e: Error) => {
      /* 富文本出错不该整页崩：照旧打到控制台，同时回传主进程日志（#196）。 */
      reportError('[board] description editor', e)
    }
  }

  /* 工具栏的显隐与位置：**由原生 selectionchange 驱动**。
     不能用「渲染时算一次」——选区变化不触发 React 重渲染，工具栏永远不会出现（首版实测如此）。
     也不能只在 Lexical 的 `SELECTION_CHANGE_COMMAND` 里算：那个命令只在焦点在编辑器内时发，
     而用户可能在工具栏上按下鼠标（`preventDefault` 之后焦点仍在编辑器，这条成立）。
     两边都挂在同一个 `syncToolbar` 上更稳。 */
  const [toolbar, setToolbar] = useState<{ left: number; top: number } | null>(null)
  /* 本实例的编辑区根节点。**不能用 `closest('.cf-rich__edit')` 判归属**：
     同页有两个编辑器（描述 + 评论）时，那个类名两边都有，在评论里选字会让描述区的
     工具栏也浮出来（两个浮层同时出现、位置还叠在一起）。改为比对宿主节点。 */
  const hostRef = useRef<HTMLDivElement | null>(null)
  const syncToolbar = useCallback(() => {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      setToolbar(null)
      return
    }
    /* 选区必须落在**本实例**的编辑器里，否则在页面别处（或另一个编辑器里）选字也会冒出工具栏。 */
    const anchor = sel.anchorNode
    const node = anchor instanceof Element ? anchor : anchor?.parentElement
    const editEl = hostRef.current?.querySelector('.cf-rich__edit')
    if (!node || !editEl || !editEl.contains(node)) {
      setToolbar(null)
      return
    }
    const r = sel.getRangeAt(0).getBoundingClientRect()
    if (r.width === 0 && r.height === 0) {
      setToolbar(null)
      return
    }
    /* 工具栏宽度按 11 个 24px 按钮 + 内距估 300px，够夹住视口（不依赖 DOM 量取，
       否则首次计算时它还没挂载，量到 0）。 */
    const width = 300
    const left = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), window.innerWidth - width - 8)
    /* 竖直位置：**优先放在选区下方，别盖住选区那一行**。
       早先的写法是「只要选区底边 > 56 就放到上方 `r.top - 44`」——工具栏高约 36px，
       44px 的间距只够它不压到选区**顶边**，实际会压在选区上一行文字上（实测双击正文时
       「决策留痕：定了什么、为什么…」被盖掉一半）。
       现在的规则按「哪边真放得下」判：
       1. 下方空间够（选区底边 + 间距 + 工具栏高 ≤ 视口底）→ 放下方
       2. 否则上方空间够 → 放上方
       3. 两边都不够（超长选区）→ 贴着视口底边放，仍然不压选区中间
       `GAP` 留 8px，`H` 按实测工具栏高度（36px）估，宁大勿小。 */
    const GAP = 8
    const H = 40
    const belowTop = r.bottom + GAP
    const aboveTop = r.top - GAP - H
    const fitsBelow = belowTop + H <= window.innerHeight - 8
    const fitsAbove = aboveTop >= 8
    const top = fitsBelow ? belowTop : fitsAbove ? aboveTop : Math.max(8, window.innerHeight - H - 8)
    setToolbar({ left, top })
  }, [])

  useEffect(() => {
    /* 常驻工具栏模式下不订阅选区：浮层位置没有意义（工具栏固定在框内顶部）。 */
    if (inlineToolbar) return
    document.addEventListener('selectionchange', syncToolbar)
    return () => document.removeEventListener('selectionchange', syncToolbar)
  }, [syncToolbar, inlineToolbar])

  /**
   * 两种工具栏（框内常驻 / 选区浮层）**同一套按钮**：只写一份，两处调用。
   * 按钮自身的 `onMouseDown`+`preventDefault` 约定在 `ToolbarButtons` 里，这里只负责把四个回调
   * 接到当前编辑器 API 上。两处各写一遍的话，加一个按钮必然漏掉另一处。
   */
  const toolbarButtons = (): React.JSX.Element => (
    <ToolbarButtons
      onFormat={(f) => apiRef.current?.format(f)}
      onBlock={(k) => apiRef.current?.block(k)}
      onLink={() => apiRef.current?.link()}
      onPasteImage={() => fileRef.current?.click()}
    />
  )

  return (
    <div ref={hostRef} className={`cf-rich ${className ?? 'bd__richdesc'}${inlineToolbar ? ' cf-rich--inline' : ''}`}>
      <LexicalComposer initialConfig={initialConfig}>
        {/* 常驻工具栏：渲染在编辑器**上方**一行（`ContentEditable` 之前），复用同一个
            `ToolbarButtons`。按钮仍走 `onMouseDown`+`preventDefault`，点它不夺编辑器焦点。 */}
        {inlineToolbar && (
          <div className="cf-rich__inlinebar" role="toolbar" aria-label={t('cf.board.rich.toolbar')}>
            {toolbarButtons()}
          </div>
        )}
        <RichTextPlugin
          contentEditable={
            /* 占位文案交给 `ContentEditable` 的 `placeholder`（0.52 起由它自己画），
               `aria-placeholder` 是它的无障碍要求，两者必须一起给。 */
            <ContentEditable
              className="cf-rich__edit"
              aria-placeholder={placeholder ?? t('cf.board.rich.placeholder')}
              placeholder={<div className="cf-rich__ph">{placeholder ?? t('cf.board.rich.placeholder')}</div>}
            />
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <ListPlugin />
        <CheckListPlugin />
        <LinkPlugin />
        <MarkdownShortcutPlugin transformers={TRANSFORMERS} />
        <ValueSync value={value} resetKey={resetKey} />
        <EventBridge
          onChange={onChange}
          onBlur={onBlur}
          onSubmit={onSubmit}
          onEscape={onEscape}
          onImageError={onImageError}
          autoFocus={autoFocus}
        />
        <ToolbarBridge register={registerApi} />
      </LexicalComposer>
      {/* 浮层工具栏：**仅非常驻模式**（评论框 / 回复框）才渲染，选中才现。 */}
      {!inlineToolbar && toolbar && (
        <div
          className="cf-rich__toolbar"
          style={{ left: `${toolbar.left}px`, top: `${toolbar.top}px` }}
          role="toolbar"
          aria-label={t('cf.board.rich.toolbar')}
        >
          {toolbarButtons()}
        </div>
      )}
      {/* 工具栏「贴图」走隐藏文件框，与详情页截图区同一套做法。 */}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0]
          /* 工具栏选的图同样**插进正文**（与粘贴走同一条路径），不存外部数组。 */
          if (f && onImageError) apiRef.current?.image(f, onImageError)
          e.target.value = ''
        }}
      />
    </div>
  )
}
import type { ComposerSuggest, ComposerSuggestItem } from '../../../mobile/app-bridge'
import { triggerAt, triggerReplaceEnd } from '../../../shared/composer-trigger'

/**
 * #121 阶段 2 输入框联想（`/` 指令、`@` 提及）与引用的纯逻辑（无 React）。
 *
 * 触发词识别与采纳区间用 `shared/composer-trigger.ts`（与电脑端 `renderer/src/redesign/composer-editor.ts`
 * 同一份实现：光标所在的词以 `/` 或 `@` 开头、在开头或空白之后；`alone` = 除了这个词输入框里没别的内容），
 * 只是手机端是普通 textarea，没有 Lexical 的节点模型，直接按字符串与光标位置算。
 * 候选排序同电脑端：前缀命中优先于子串命中，组内保持原序。
 */

/** 采纳一个候选：把光标处的词换成 `/name ` 或 `@name `（后面本来就是空白就不再加），光标放到它之后。 */
export function pickComposer(text: string, caret: number, item: ComposerSuggestItem): { text: string; caret: number } {
  const trigger = triggerAt(text, caret)
  if (!trigger) return { text, caret }
  const token = `${trigger.char}${item.name}`
  const end = triggerReplaceEnd(text, trigger, item.name)
  const inserted = /\s/.test(text.charAt(end)) ? token : `${token} `
  const next = text.slice(0, trigger.start) + inserted + text.slice(end)
  return { text: next, caret: trigger.start + inserted.length }
}

/** 两类候选：`/` 指令与 `@` 提及（各带浮层标题）。没有候选的类别传空数组。 */
export interface SuggestCtx {
  commands: { title: string; items: ComposerSuggestItem[] }
  mentions: { title: string; items: ComposerSuggestItem[] }
}

/** 按前缀优先、再子串匹配过滤（不分大小写，组内保持原序）。 */
function filterPool(pool: ComposerSuggestItem[], query: string): ComposerSuggestItem[] {
  const q = query.toLowerCase()
  if (!q) return pool
  const head: ComposerSuggestItem[] = []
  const tail: ComposerSuggestItem[] = []
  for (const c of pool) {
    const n = c.name.toLowerCase()
    if (n.startsWith(q)) head.push(c)
    else if (n.includes(q)) tail.push(c)
  }
  return [...head, ...tail]
}

/**
 * 按当前文字与光标位置给候选；没有可给的返回 null。
 * `/` 指令只在「整条输入框只有这个词」时可选（同电脑端：`/compact`、`/rewind` 是本地指令，夹在正文里不当指令）；
 * `@` 提及另由调用方决定有没有候选（成员会话没有 @ 联想，同电脑端）。
 */
export function buildSuggest(text: string, caret: number, ctx: SuggestCtx): ComposerSuggest | null {
  const trigger = triggerAt(text, caret)
  if (!trigger) return null
  if (trigger.char === '/') {
    if (!trigger.alone) return null
    const items = filterPool(ctx.commands.items, trigger.query)
    return items.length ? { title: ctx.commands.title, items } : null
  }
  if (!ctx.mentions.items.length) return null
  const items = filterPool(ctx.mentions.items, trigger.query)
  return items.length ? { title: ctx.mentions.title, items } : null
}

/**
 * 把一段消息正文变成引用条（`> ` 开头的 Markdown 引用，每行加 `> `，空行只写 `>`），
 * 口径同电脑端 `quoteOf`：先去掉行尾空白、把连续空行并成一个。
 */
export function toQuoteBlock(text: string): string {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
  if (!clean) return ''
  return clean
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n')
}

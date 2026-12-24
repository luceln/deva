/**
 * 输入框联想（`/` 指令、`@` 提及）的触发词识别与采纳区间：纯字符串逻辑，不依赖 Lexical / DOM。
 *
 * 两端共用同一口径：电脑端（`renderer/src/redesign/composer-editor.ts`，Lexical 取到 text 与光标后交给这里）
 * 与手机端（`mobile-plus/features/chat/composer-suggest.ts`，普通 textarea 直接按字符串与光标位置算）。
 */

/** 光标处的触发词：`char` 是 `/` 或 `@`，`query` 是符号之后到光标的部分。 */
export interface ComposerTrigger {
  char: '/' | '@'
  query: string
  /** 符号所在下标（替换起点）。 */
  start: number
  /** 这个词的末尾（光标后仍属于词的那些字符）。 */
  end: number
  /** 除了这个词，输入框里没有别的内容（`/compact`、`/rewind` 只在这时可选，同电脑端）。 */
  alone: boolean
}

/**
 * 光标处的联想触发词：光标所在的「词」以 `/` 或 `@` 开头（在开头或空白之后）。
 * 没有则返回 null。`end` 是这个「词」的末尾（采纳时并不整个换掉，换到哪里见 {@link triggerReplaceEnd}）；
 * `alone` = 除了这个词，输入框里没有别的内容。
 */
export function triggerAt(text: string, caret: number): ComposerTrigger | null {
  const c = Math.max(0, Math.min(caret, text.length))
  let start = c
  while (start > 0 && !/\s/.test(text[start - 1])) start--
  const char = text[start]
  if (char !== '/' && char !== '@') return null
  const query = text.slice(start + 1, c)
  const word = char === '/' ? /[A-Za-z0-9_-]/ : /[^\s@]/
  if (![...query].every((ch) => word.test(ch))) return null
  let end = c
  while (end < text.length && word.test(text[end])) end++
  return { char, query, start, end, alone: !text.slice(0, start).trim() && !text.slice(end).trim() }
}

/**
 * 采纳候选 `name`（不含 `/` `@`）时要换掉的区间终点：已敲的部分，再加上光标后与名字余下部分对得上的字
 * （光标落在词中间时，如「@后|端」采纳「后端」）。光标后的其余文字是用户原有的内容，不并进来——
 * 中文不靠空格分词，在一段话前敲 @ 时，这个「词」会一直延伸到整段话的末尾。
 */
export function triggerReplaceEnd(text: string, trigger: ComposerTrigger, name: string): number {
  const caret = trigger.start + 1 + trigger.query.length
  const typed = trigger.query.toLowerCase()
  const full = name.toLowerCase()
  const rest = full.startsWith(typed) ? full.slice(typed.length) : ''
  const after = text.slice(caret, trigger.end).toLowerCase()
  let k = 0
  while (k < rest.length && k < after.length && rest[k] === after[k]) k++
  return caret + k
}

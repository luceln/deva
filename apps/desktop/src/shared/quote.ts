/**
 * Markdown 引用行（`>` 开头，前面至多 3 个空格）：用户消息开头右键「引用」带进来的别人的话。
 * 引用里的「/技能名」「@名字」不算用户的指令（见 shared/slash.ts、主进程 chat-members.ts 的 handleMentions）。
 *
 * 这里同时放引用的解析与拼装纯函数（`splitQuotes` / `leadingQuote` / `withQuote` / `quotePlain`）：
 * 渲染层（ConvMessage / Composer）与手机端共用同一口径，不各写一份。
 * 依赖 DOM Selection 的 `quoteOf` 留在渲染层（`renderer/src/redesign/ConvMessage.tsx`）。
 */
export const isQuoteLine = (line: string): boolean => /^ {0,3}>/.test(line)

/** 去掉引用行，只留用户自己写的部分。 */
export function withoutQuotes(text: string): string {
  return text
    .split('\n')
    .filter((l) => !isQuoteLine(l))
    .join('\n')
}

/** 用户消息按引用切开的一段：quote=true 是引用（已去掉 `> ` 前缀与代码围栏行），否则是正文原文。 */
export type UserTextSeg = { quote: boolean; text: string }

/**
 * 把用户消息按引用切段：以 `>` 开头的连续行是一段引用（几段引用之间隔空行也并成一段），其余是正文。
 * 引用里的空行并掉（折叠时两行都给内容）。没有引用返回 null（照原文显示）。
 */
export function splitQuotes(text: string): UserTextSeg[] | null {
  if (!/^ {0,3}>/m.test(text)) return null
  const lines = text.split('\n')
  const segs: UserTextSeg[] = []
  let i = 0
  while (i < lines.length) {
    const start = i
    if (isQuoteLine(lines[i])) {
      let end = i
      for (let j = i; j < lines.length; j++) {
        if (isQuoteLine(lines[j])) end = j
        else if (lines[j].trim()) break
      }
      i = end + 1
      const body = lines
        .slice(start, i)
        .map((l) => l.replace(/^ {0,3}> ?/, ''))
        .filter((l) => !/^\s*```/.test(l))
        .join('\n')
        .replace(/\n{2,}/g, '\n')
        // 只去首尾空行，保住代码的行首缩进
        .replace(/^\n+/, '')
        .replace(/\s+$/, '')
      if (body.trim()) segs.push({ quote: true, text: body })
    } else {
      while (i < lines.length && !isQuoteLine(lines[i])) i++
      const body = lines
        .slice(start, i)
        .join('\n')
        .replace(/^(?:[ \t]*\n)+/, '')
        .replace(/\s+$/, '')
      if (body) segs.push({ quote: false, text: body })
    }
  }
  return segs.some((s) => s.quote) ? segs : null
}

/**
 * 拆出开头的引用（保留 `> ` 格式）：发送失败放回、撤回插入、回滚填回时，把它放回输入框顶部的引用条。
 * 开头不是引用返回 null。
 */
export function leadingQuote(text: string): { quote: string; rest: string } | null {
  const lines = text.split('\n')
  let end = -1
  for (let i = 0; i < lines.length; i++) {
    if (isQuoteLine(lines[i])) end = i
    else if (lines[i].trim()) break
  }
  if (end < 0) return null
  return {
    quote: lines.slice(0, end + 1).join('\n').trim(),
    rest: lines
      .slice(end + 1)
      .join('\n')
      .replace(/^(?:[ \t]*\n)+/, '')
      .replace(/\s+$/, '')
  }
}

/** 引用条与正文拼成要发的消息：引用在前、空一行接正文；没写正文就只发引用。 */
export function withQuote(quote: string, text: string): string {
  if (!quote) return text
  return text.trim() ? `${quote}\n\n${text}` : quote
}

/** 引用的纯文字（去掉 `> ` 与代码围栏行）：full=false 时空白并成一个空格，给引用条与草稿预览显示一行。 */
export function quotePlain(quote: string, full = false): string {
  const text = splitQuotes(quote)?.find((s) => s.quote)?.text ?? quote
  return full ? text : text.replace(/\s+/g, ' ').trim()
}

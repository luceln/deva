import type { WebPartSrc, WebServerFrame } from '../../../../shared/remote-web'
import { THINKING_CHUNK_CHARS, THINKING_MAX_CHARS, toolBodyText, toolCommandOf, type PlusThinkingError } from '../../../../shared/remote-web-plus'
import { getSession } from '../../chat-store'

/**
 * 手机端 plus 扩展：占位块按需拉取（#203，`plus_thinking`）。
 *
 * 历史投影里放不进封包的块只出占位（见 `views.ts` 的 `thinkingPart` / `toolPart`）：
 *  - 思考块超过 `THINKING_INLINE_CHARS` → `{ k:'thinking', text:'', chars, src:'step'|'tail', id }`；
 *  - 工具块 → `{ k:'tool', name, command(截断 60 字), chars, id }`（展开正文 = `$ 完整命令` + 摘要）。
 * 手机点开折叠行才发 `{ t: 'plus_thinking', rid, sid, src, id }`，这里按 `(sid, src, id)` 取原文回给它：
 *  - `'tail'` → `StoredSession.thinkingTail[id]`（键 = 最终回答正文的锚点，见 thinking-anchor.ts）；
 *  - `'tool'` → 该次 tool_use 的命令（入参 `command`）+ 摘要（`StoredSession.summaries[id]`）拼成的展开正文
 *    （`toolBodyText`，与投影算 `chars` 同一口径）；
 *  - 其余（缺省 `'step'`）→ `StoredSession.thinking[id]`（键 = tool_use id，该步思考全文）。
 *
 * 回帧（都带原 rid）：
 *  - 放得下（≤ `THINKING_CHUNK_CHARS`）→ 一条头帧带全文，`chunks: 0`；
 *  - 更长 → 头帧 `chunks > 0`，随后按 i 升序发 `chunks` 条 `plus_thinking_chunk`（每块 ≤ `THINKING_CHUNK_CHARS` 字，
 *    最坏 120KB UTF-8、密封约 160KB，远小于中转 1MiB 的单帧上限）；
 *  - 失败 → 一条 `ok: false` 的头帧：`invalid`（参数不全）/ `not-found`（会话或该块不在了：被删轮、回滚、会话被删）/
 *    `too-large`（超过 `THINKING_MAX_CHARS`，手机放不下）/ `error`。
 *
 * 只读：不碰 `historyLocked`、不改会话历史、不写盘。`sid` 主会话与成员会话通用（成员会话也是会话）。
 */

type Send = (frame: WebServerFrame) => void

/** 该次工具调用的展开正文（`$ 命令` + 摘要）：命令从会话消息里的 tool_use 入参取，摘要从 summaries 边车取。 */
function toolBody(sid: string, id: string): string | undefined {
  const s = getSession(sid)
  if (!s) return undefined
  let command: string | undefined
  for (const m of s.messages) {
    if (typeof m.content === 'string') continue
    for (const p of m.content) {
      if (p.type === 'tool_use' && p.id === id) {
        command = toolCommandOf(p.input)
        break
      }
    }
    if (command !== undefined) break
  }
  const summary = s.summaries?.[id]?.trim() || undefined
  if (!command && !summary) return undefined
  return toolBodyText(command, summary)
}

/** 读该会话里这一块占位的原文；取不到返回 undefined。 */
function partText(sid: string, src: WebPartSrc, id: string): string | undefined {
  if (src === 'tool') return toolBody(sid, id)
  const s = getSession(sid)
  if (!s) return undefined
  const text = src === 'tail' ? s.thinkingTail?.[id] : s.thinking?.[id]
  return typeof text === 'string' && text ? text : undefined
}

export async function handlePlusThinking(
  send: Send,
  f: { rid?: unknown; sid?: unknown; src?: unknown; id?: unknown }
): Promise<void> {
  const rid = typeof f.rid === 'string' ? f.rid : ''
  if (!rid) return
  const fail = (error: PlusThinkingError, message?: string): void =>
    send({ t: 'plus_thinking', rid, ok: false, error, ...(message ? { message } : {}) })
  const sid = typeof f.sid === 'string' ? f.sid : ''
  const id = typeof f.id === 'string' ? f.id : ''
  const src: unknown = f.src === undefined ? 'step' : f.src
  if (!sid || !id || (src !== 'step' && src !== 'tail' && src !== 'tool')) return fail('invalid', '拉取参数不完整。')
  if (!getSession(sid)) return fail('not-found', '这个对话不在了。')
  const text = partText(sid, src, id)
  if (text === undefined) return fail('not-found', src === 'tool' ? '这次调用的记录已经不在了。' : '这段思考已经不在了。')
  if (text.length > THINKING_MAX_CHARS) return fail('too-large', '这段内容太长，请在电脑上查看。')
  if (text.length <= THINKING_CHUNK_CHARS) {
    send({ t: 'plus_thinking', rid, ok: true, chars: text.length, chunks: 0, text })
    return
  }
  const chunks = Math.ceil(text.length / THINKING_CHUNK_CHARS)
  send({ t: 'plus_thinking', rid, ok: true, chars: text.length, chunks })
  for (let i = 0; i < chunks; i++) {
    send({
      t: 'plus_thinking_chunk',
      rid,
      i,
      text: text.slice(i * THINKING_CHUNK_CHARS, (i + 1) * THINKING_CHUNK_CHARS)
    })
    // 让出事件循环：超大内容分块之间不霸占主进程（同 files.ts 的 sendBytes）。
    if (i % 4 === 3) await new Promise((r) => setImmediate(r))
  }
}

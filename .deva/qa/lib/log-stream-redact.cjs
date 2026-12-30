/**
 * 按行的**有界**流式脱敏（QA 证据日志专用）。
 *
 * ## 为什么要有它
 *
 * `runProc` 把子进程的 stdout/stderr 落盘成证据文件。原先原样写盘，`ghp_…` 令牌与
 * `Authorization: Bearer …` 就跟着落进 `stdout.log`（#244 验收两条 fail 之一）。
 * 修法**不新写秘密规则**：脱敏函数由调用方注入，实际传的就是
 * `apps/desktop/src/main/services/log-redact.ts` 的 `redact`（经 `log-redact-loader.cjs` 打包）。
 *
 * 管道会把一行切成任意字节块，`Bearer eyJ…` 被切在中间时两块各自匹配不上 → 所以必须**按行缓冲**：
 * 只有拿到**完整行**（含 `\n`）才把整行交给 `redact`，一次判定，不切、不推未来。
 *
 * ## 为什么是「整行丢弃」而不是「切一刀」
 *
 * 第一版在上限处切一刀，再用 `redact(head) + redact(tail) === redact(whole)` 证明切点安全。
 * 独审反例证明它不成立：等式只说明**当前这段文本**里没有匹配跨过边界，未来到达的 suffix 仍可能让
 * 已经输出的 prefix 变成 secret 的一部分——
 * `'a'.repeat(89) + ' Authorization:' + ' '.repeat(25) + 'SECRET\n'`（切在 `Authorization:` 之后，
 * `SECRET` 后到就不再匹配）、切在关键词内部、长邮箱 `@` 之后同理。
 * 只要先输出了前缀，任何「有限尾巴」都救不回来。所以：
 *
 * - 行内容 ≤ `REDACT_LINE_CAP`：整行过 `redact` 后输出；
 * - 行内容 > 上限：**在任何前缀落盘之前**丢弃整行，一直丢到换行，然后只输出一条截断标记；
 *   计 `suppressedChars`（丢掉的字符数）与 `truncatedLines`（行数），**不假称无损**。
 *
 * 代价说清楚：超长单行（> 上限）的诊断内容会丢，只剩标记与长度；短行正常。
 * 换来的是内存有界、单次 `redact` 入参有界、以及「已输出的前缀永不依赖未来输入」。
 *
 * ## 上限取值（实测定，不照搬）
 *
 * `redact` 在最坏输入（同一字符长串，email 规则逐位回溯）上耗时随入参平方增长：
 * 128 字符 ~0.08ms、512 ~0.58ms、1024 ~1.7ms、2048 ~5.9ms、4096 ~24ms（本机实测，20 次平均）；
 * 典型诊断行（68 字符、带空格）~0.003ms。取 **1024**：覆盖常见堆栈/JSON 行，最坏单行 1.7ms，
 * 10MB 全是 1KB 病态行时上限约 15 秒；典型 10MB 输出约 0.5 秒。
 * 无换行的超长行在触发上限后不再调 `redact`（只数字符），耗时与长度线性。
 *
 * ## 边界与已知限制
 *
 * - **按行**：换行是边界（与产品 `app-log.ts` 逐行脱敏同一条边界）。跨行的 `Bearer\n<令牌>` 本层不处理。
 * - 多字节 UTF-8 被 chunk 切在字节中间：用 `StringDecoder` 拼回，不会乱码或半个字符。
 * - 末尾无换行但 ≤ 上限的行：`end()` 时整行过 `redact` 输出（与完整行同一语义）。
 */
'use strict'

const { StringDecoder } = require('node:string_decoder')

/**
 * 单行内容字符上限（不含换行）。取值依据见文件头「上限取值」。
 */
const REDACT_LINE_CAP = 1024

/**
 * 截断标记：超长行整行未落盘时输出的唯一内容。带长度与上限，排障时能看出「这里丢了多长的一行」。
 * @param {number} chars 该行内容字符数（不含换行）
 * @param {number} [cap]
 */
function truncationMarker(chars, cap = REDACT_LINE_CAP) {
  return `[deva-qa 已截断 1 行：长度 ${chars} 字符超过单行上限 ${cap}，整行未落盘]\n`
}

/**
 * @param {object} o
 * @param {(text:string)=>string} o.redact **必传**：脱敏函数（来自 `log-redact.ts` 的 `redact`）。
 * @param {(text:string)=>void} o.onText **必传**：收已脱敏的文本块（写盘由调用方做）。
 * @param {number} [o.maxLine] 覆盖 `REDACT_LINE_CAP`（判据用，业务调用不要传）。
 * @returns {{push:(chunk:Buffer|string)=>void, end:()=>void,
 *   stats:()=>({peakPendingChars:number, suppressedChars:number, truncatedLines:number, maxLineChars:number})}}
 */
function createRedactStream(o) {
  const { redact, onText } = o || {}
  if (typeof redact !== 'function') throw new Error('createRedactStream: redact 必传（复用 log-redact.ts，不另写规则）')
  if (typeof onText !== 'function') throw new Error('createRedactStream: onText 必传')
  const cap = Number.isFinite(o.maxLine) && o.maxLine > 0 ? o.maxLine : REDACT_LINE_CAP

  const decoder = new StringDecoder('utf8')
  /** 当前未完成行的内容（不含换行）；长度恒 ≤ cap。 */
  let pending = ''
  let peakPendingChars = 0
  let suppressedChars = 0
  let truncatedLines = 0
  /** 正在丢弃一条超长行：只数字符，不缓存内容。 */
  let dropping = false
  let discardChars = 0
  let ended = false

  const emit = (text) => {
    if (text) onText(text)
  }

  /** 超长行结束（遇到换行或 EOF）：输出截断标记并计数。`contentChars` 不含换行。 */
  function finishTruncated(contentChars) {
    truncatedLines++
    suppressedChars += contentChars
    dropping = false
    discardChars = 0
    emit(truncationMarker(contentChars, cap))
  }

  function push(chunk) {
    if (ended) throw new Error('createRedactStream: 已经 end()，不能再 push')
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let i = 0
    while (i < text.length) {
      if (dropping) {
        const nl = text.indexOf('\n', i)
        if (nl === -1) {
          discardChars += text.length - i
          i = text.length
        } else {
          discardChars += nl - i
          finishTruncated(discardChars)
          i = nl + 1
        }
        continue
      }
      const nl = text.indexOf('\n', i)
      if (nl === -1) {
        /* 本段没有换行：要么攒着（≤ 上限），要么整行转入丢弃态（不缓存任何内容）。 */
        const rest = text.slice(i)
        i = text.length
        if (pending.length + rest.length > cap) {
          discardChars = pending.length + rest.length
          pending = ''
          dropping = true
        } else {
          pending += rest
          if (pending.length > peakPendingChars) peakPendingChars = pending.length
        }
        continue
      }
      const piece = text.slice(i, nl)
      i = nl + 1
      const contentChars = pending.length + piece.length
      if (contentChars > cap) {
        /* 整行超限：丢掉已攒的 pending 与这一段，只记长度；内容一个字符都不输出。 */
        pending = ''
        finishTruncated(contentChars)
        continue
      }
      const line = pending + piece + '\n'
      pending = ''
      if (line.length > peakPendingChars) peakPendingChars = line.length
      emit(redact(line))
    }
  }

  function end() {
    if (ended) return
    ended = true
    const rest = decoder.end() // 残留的不完整多字节（正常情况下为空）
    if (rest) {
      if (dropping) discardChars += rest.length
      else if (pending.length + rest.length > cap) {
        discardChars = pending.length + rest.length
        pending = ''
        dropping = true
      } else pending += rest
    }
    if (dropping) {
      finishTruncated(discardChars)
      return
    }
    if (pending) {
      const tail = pending
      pending = ''
      emit(redact(tail))
    }
  }

  return {
    push,
    end,
    stats: () => ({ peakPendingChars, suppressedChars, truncatedLines, maxLineChars: cap })
  }
}

module.exports = { createRedactStream, REDACT_LINE_CAP, truncationMarker }

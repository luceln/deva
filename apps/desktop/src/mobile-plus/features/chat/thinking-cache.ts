import type { WebPartSrc } from '../../../shared/remote-web'
import { THINKING_MAX_CHARS, type PlusThinkingError } from '../../../shared/remote-web-plus'

/**
 * #203 思考块按需拉取（`plus_thinking`）的手机端缓存与在途去重。
 *
 * 历史里的思考块超过 `THINKING_INLINE_CHARS` 时电脑端只发占位（`{ k:'thinking', text:'', chars, src, id }`），
 * 手机点开折叠行才拉全文（`RealPlusClient.requestThinking` → `plus_thinking` 头帧 + 分块）。
 * 这里管三件事：
 *  - 拉到的全文按 `sid|src|id` 缓存（LRU 上限 40 条 / 400 万字）：同一块再展开不再拉；
 *  - 在途的同 key 请求共用同一个 promise：连点两次 / 两个位置同时展开只发一次 `plus_thinking`；
 *  - 同时最多 2 个在途请求：「展开全部」会一次点开一屏占位块（一条消息最多 260 块），不限并发会把
 *    连接和主进程一起堵住（每块回的是 40k 字一块的块帧）。
 *
 * 键带 `sid`：拉取途中切走会话不会把结果写进当前会话的界面（缓存按会话分键，切走也不清）。
 * 结构照 `preview-gz.ts`（同一套 LRU + inflight 写法）。
 */

/** 拉取结果：成功带全文；失败带错误码（`failed` = 断线 / 超时 / 没有该能力等本地原因，`not-found` = 块已不在）。 */
export type ThinkingOutcome = { ok: true; text: string } | { ok: false; error: PlusThinkingError | 'failed' }

/** 发起一次拉取的函数（由 plus-bridge 绑定当前连接：`plus.chatThinking`；旧电脑端没声明能力时为 undefined）。 */
export type ThinkingFetcher = (sid: string, src: WebPartSrc, id: string) => Promise<ThinkingOutcome>

/** 缓存上限：最多留最近 40 块、总字符数不超过 400 万（手机标签页内存有限，超限的照常返回、只是不缓存）。 */
const CACHE_MAX_ENTRIES = 40
const CACHE_MAX_TOTAL_CHARS = 4_000_000
/** 同时在途的拉取数上限（「展开全部」一次点开几十块时排队，按打开顺序发）。 */
const MAX_PARALLEL = 2

const cache = new Map<string, string>()
const inflight = new Map<string, Promise<ThinkingOutcome>>()
const queue: (() => void)[] = []
let running = 0
let cachedChars = 0

function keyOf(sid: string, src: WebPartSrc, id: string): string {
  return `${sid}|${src}|${id}`
}

function cacheDrop(key: string): void {
  const prev = cache.get(key)
  if (prev === undefined) return
  cache.delete(key)
  cachedChars -= prev.length
}

function cachePut(key: string, text: string): void {
  if (text.length > CACHE_MAX_TOTAL_CHARS) return
  cacheDrop(key)
  while (cache.size > 0 && (cache.size >= CACHE_MAX_ENTRIES || cachedChars + text.length > CACHE_MAX_TOTAL_CHARS)) {
    const first = cache.entries().next().value
    if (!first) break
    cacheDrop(first[0])
  }
  cache.set(key, text)
  cachedChars += text.length
}

function schedule(run: () => void): void {
  if (running < MAX_PARALLEL) {
    running++
    run()
    return
  }
  queue.push(run)
}

function release(): void {
  running--
  const next = queue.shift()
  if (next) {
    running++
    next()
  }
}

/** 已缓存的全文（命中时刷新最近使用顺序）；没有返回 null。 */
export function peekThinking(sid: string, src: WebPartSrc, id: string): string | null {
  const key = keyOf(sid, src, id)
  const hit = cache.get(key)
  if (hit === undefined) return null
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

/**
 * 清掉某会话的缓存（`session_gone` = 会话被删；`not-found` = 该块已被删轮 / 回滚删掉）。
 * 不给 `id` 清整个 sid；给了就只清那一块。在途请求一并放掉（重试要能拉起新请求）。
 */
export function clearThinkingCache(sid: string, src?: WebPartSrc, id?: string): void {
  if (src && id) {
    const key = keyOf(sid, src, id)
    cacheDrop(key)
    inflight.delete(key)
    return
  }
  const prefix = `${sid}|`
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cacheDrop(key)
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key)
}

/** 断线 / 重置：放掉全部在途请求（缓存留着——内容按 `(sid, src, id)` 认，重连后同一个键还是同一段思考）。 */
export function resetThinkingInflight(): void {
  inflight.clear()
}

/**
 * 拉一段思考的全文：缓存命中直接给；在途共用同一个 promise；否则排队经 `fetcher` 发一次 `plus_thinking`。
 * 成功写缓存；`not-found` 清掉这一块的缓存（块已不在了）。
 */
export function pullThinking(fetcher: ThinkingFetcher | undefined, sid: string, src: WebPartSrc, id: string): Promise<ThinkingOutcome> {
  const key = keyOf(sid, src, id)
  const hit = cache.get(key)
  if (hit !== undefined) return Promise.resolve({ ok: true, text: hit })
  const already = inflight.get(key)
  if (already) return already
  if (!fetcher) return Promise.resolve({ ok: false, error: 'failed' })
  let job: Promise<ThinkingOutcome>
  job = new Promise<ThinkingOutcome>((resolve) => {
    schedule(() => {
      let pending: Promise<ThinkingOutcome>
      try {
        pending = fetcher(sid, src, id)
      } catch {
        pending = Promise.resolve({ ok: false, error: 'failed' })
      }
      pending
        .then((r): ThinkingOutcome => {
          if (!r.ok) {
            // 块已不在（删轮 / 回滚）：把这一块的旧缓存与在途一起放掉，下次重试重新问电脑。
            if (r.error === 'not-found') clearThinkingCache(sid, src, id)
            return r
          }
          if (r.text.length > THINKING_MAX_CHARS) return { ok: false, error: 'too-large' }
          if (inflight.get(key) === job) cachePut(key, r.text)
          return r
        })
        .catch((): ThinkingOutcome => ({ ok: false, error: 'failed' }))
        .then((out) => {
          if (inflight.get(key) === job) inflight.delete(key)
          release()
          resolve(out)
        })
    })
  })
  inflight.set(key, job)
  return job
}

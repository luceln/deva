import { Gunzip } from 'fflate'
import type { Link } from '../mobile/link'
import { MAX_DOWNLOAD_BYTES, type WebDelivered, type WebDeliveredPreview } from '../shared/remote-web'

/**
 * #138 阶段 3：手机端原型预览的 gz 拉取与解压。
 *
 * 原型产物（单文件 HTML + 窄 CSP）由电脑端 gzip 后走 `Link.file` 二进制通道下发（`preview.gzip === true`），
 * 这里拉成 Blob 后用 fflate 的流式 Gunzip 解成 HTML，再交给 `PreviewFrame` 放进 `srcdoc` iframe（空来源）。
 * 按 `sid|previewId|updatedAt` 缓存解出的 HTML、并对进行中的拉取去重：同一张卡同一版连开两次不重复下载；
 * 电脑端重新登记同一 id 后 `updatedAt` 变了 → 键也变了 → 不会命中旧版 HTML（#246 同源缺陷的手机端修法）。
 */

/** gz 压缩包上限：复用主进程下发文件的单文件上限（30MB）；超过就提示去电脑上看，不把手机内存拿去解一个超大的原型。 */
export const PREVIEW_GZIP_MAX_BYTES = MAX_DOWNLOAD_BYTES
/** 解压后的 HTML 上限（防解压炸弹）：按输出字节计数，超 64MB 立即中止。 */
export const PREVIEW_HTML_MAX_BYTES = 64 * 1024 * 1024
/**
 * 每次喂给 Gunzip 的压缩字节数。deflate 极限压缩比约 1032:1，16KB 一块单次最多膨胀到约 16MB，
 * 保证「超上限」检查能在下一次 push 之前把它截住，而不是先让一整块炸弹把内存顶爆。
 */
const GZ_CHUNK_BYTES = 16 * 1024

export type PreviewPullError = 'failed' | 'tooLarge' | 'unpackTooLarge' | 'unavailable'
export type PreviewPullResult = { ok: true; html: string } | { ok: false; error: PreviewPullError; message?: string }

const htmlCache = new Map<string, string>()
const inflight = new Map<string, Promise<PreviewPullResult>>()
/**
 * 解出的 HTML 缓存上限：最多留最近 3 份、总字符数不超过 12M（约 24MB UTF-16）。
 * 手机标签页堆内存有限，不能因为看过几个大原型就一直常驻；超限的 HTML 照常返回，只是不缓存。
 */
const HTML_CACHE_MAX_ENTRIES = 3
const HTML_CACHE_MAX_TOTAL_CHARS = 12 * 1024 * 1024
let cachedChars = 0

function cachePut(key: string, html: string): void {
  if (html.length > HTML_CACHE_MAX_TOTAL_CHARS) return
  cacheDrop(key)
  while (htmlCache.size > 0 && (htmlCache.size >= HTML_CACHE_MAX_ENTRIES || cachedChars + html.length > HTML_CACHE_MAX_TOTAL_CHARS)) {
    const first = htmlCache.entries().next().value
    if (!first) break
    cacheDrop(first[0])
  }
  htmlCache.set(key, html)
  cachedChars += html.length
}

function cacheDrop(key: string): void {
  const prev = htmlCache.get(key)
  if (prev === undefined) return
  htmlCache.delete(key)
  cachedChars -= prev.length
}

/** 是否走 gz 单文件通道 + srcdoc 预览；老数据 / 旧电脑端没有 `gzip` 字段，按 false 处理。 */
export function isGzipPreview(pv: WebDeliveredPreview | null | undefined): boolean {
  return pv?.gzip === true
}

/**
 * 缓存键：`sid|previewId|updatedAt`。同一张卡同一版共用一份 HTML；电脑端重新登记后 `updatedAt` 变 → 换新键。
 * 没有 preview id 返回 null（不是原型）。
 * 协议里 `updatedAt` 是必有字段（shared/remote-web.ts 的 `WebDeliveredPreview`），这里的数值校验只是运行时宽容：
 * 新手机页经中转连到还没升级的旧电脑端时可能拿不到它。此时落成显式的 `na` 段而不是静默退回旧的两段键——
 * 旧电脑端本来就给不出新版本号，这种键只能区分「同一张卡」、区分不了版本（与旧行为等价但独立成段）；
 * 写成 `na` 让它与带版本的条目互不命中，以后字段补齐了也不会与历史条目混淆。注释只此一处，不另立哨兵定义。
 */
export function previewKey(sid: string, file: WebDelivered): string | null {
  const pv = file.preview
  if (!pv?.id) return null
  const ver = typeof pv.updatedAt === 'number' && Number.isFinite(pv.updatedAt) ? String(pv.updatedAt) : 'na'
  return `${sid}|${pv.id}|${ver}`
}

/** 已经解出来的 HTML（连开两次时让组件首帧直接进预览，不再闪一下加载态）。命中时刷新它的最近使用顺序。 */
export function peekPreviewHtml(sid: string, file: WebDelivered): string | null {
  const key = previewKey(sid, file)
  if (!key) return null
  const hit = htmlCache.get(key)
  if (hit === undefined) return null
  htmlCache.delete(key)
  htmlCache.set(key, hit)
  return hit
}

/**
 * 清掉缓存并放掉进行中的那次拉取（看门狗判失败后点重试时调用）：
 * 旧请求可能还卡在 `Link.file` 的等待里，不放掉的话 `inflight` 会让重试复用同一个卡住的 promise。
 */
export function clearPreviewCache(sid: string, file: WebDelivered): void {
  const key = previewKey(sid, file)
  if (!key) return
  cacheDrop(key)
  inflight.delete(key)
}

/** 拉取并解压原型 HTML；进行中的同 key 请求共用同一个 promise，成功后缓存 HTML。 */
export function pullPreviewHtml(
  link: Link | null,
  sid: string,
  file: WebDelivered,
  onProgress?: (p: number) => void
): Promise<PreviewPullResult> {
  const key = previewKey(sid, file)
  if (!key) return Promise.resolve({ ok: false, error: 'failed' })
  const hit = htmlCache.get(key)
  if (hit !== undefined) return Promise.resolve({ ok: true, html: hit })
  const running = inflight.get(key)
  if (running) return running
  if (!link) return Promise.resolve({ ok: false, error: 'failed' })
  let job: Promise<PreviewPullResult>
  job = pullOnce(link, sid, file, onProgress)
    .then((r) => {
      // 被 clearPreviewCache 放掉的旧请求不再写缓存（重试可能已拉起新请求）。
      if (r.ok && inflight.get(key) === job) cachePut(key, r.html)
      return r
    })
    .finally(() => {
      if (inflight.get(key) === job) inflight.delete(key)
    })
  inflight.set(key, job)
  return job
}

async function pullOnce(
  link: Link,
  sid: string,
  file: WebDelivered,
  onProgress?: (p: number) => void
): Promise<PreviewPullResult> {
  let res: Awaited<ReturnType<Link['file']>>
  try {
    res = await link.file(sid, file.tool, file.index, onProgress)
  } catch {
    return { ok: false, error: 'failed' }
  }
  if (!res.ok) return { ok: false, error: 'failed', message: res.message }
  const blob = res.blob
  // 拿到 ok 却没有二进制：电脑端读了 gz 失败后回落下发原文（kind: 'text'）或空文件。重试结果不会变，归为不可用。
  if (!blob) return { ok: false, error: 'unavailable' }
  if (blob.size > PREVIEW_GZIP_MAX_BYTES) return { ok: false, error: 'tooLarge' }
  return unpack(blob)
}

/** 流式解压：按压缩块推进，按输出字节计数，超上限立即停手并丢弃已解出的片段。 */
async function unpack(blob: Blob): Promise<PreviewPullResult> {
  const decoder = new TextDecoder('utf-8')
  const parts: string[] = []
  let outBytes = 0
  // 用对象装停止标记：赋值发生在 ondata 回调里，局部变量会被 TS 的控制流收窄成「一直是 null」。
  const st: { stop: 'unpackTooLarge' | 'broken' | null } = { stop: null }
  const gz = new Gunzip()
  gz.ondata = (chunk) => {
    if (st.stop) return
    outBytes += chunk.length
    if (outBytes > PREVIEW_HTML_MAX_BYTES) {
      st.stop = 'unpackTooLarge'
      parts.length = 0
      return
    }
    parts.push(decoder.decode(chunk, { stream: true }))
  }
  try {
    for (let off = 0; off < blob.size; off += GZ_CHUNK_BYTES) {
      if (st.stop) break
      const part = await blob.slice(off, Math.min(off + GZ_CHUNK_BYTES, blob.size)).arrayBuffer()
      gz.push(new Uint8Array(part), off + GZ_CHUNK_BYTES >= blob.size)
    }
  } catch {
    st.stop = 'broken'
  }
  if (st.stop === 'unpackTooLarge') return { ok: false, error: 'unpackTooLarge' }
  if (st.stop === 'broken') return { ok: false, error: 'unavailable' }
  parts.push(decoder.decode())
  const html = parts.join('')
  if (!html) return { ok: false, error: 'unavailable' }
  return { ok: true, html }
}

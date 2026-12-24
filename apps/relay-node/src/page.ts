import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

/**
 * 手机网页的版本指纹与在线替换（桌面端连上自建中转后自动把最新手机页推上来，见
 * apps/desktop/src/main/services/remote/web/page-sync.ts）。
 *
 *  · GET  /page/version  → { build }：public 目录的指纹（没有 index.html 时为 null）
 *  · PUT  /page/<桌面 id> → 用桌面密钥鉴权（须是已登记过的 id），body 是 { build, files: [{ path, data }] }
 *
 * 指纹算法两端必须一致：每个文件算内容 sha256，按「相对路径（/ 分隔）+ \0 + 内容哈希」排序后再整体 sha256，
 * 取前 16 位十六进制。桌面端拿同一个函数算自己 out/mobile 的指纹，与中转上的比较，不同才上传。
 *
 * 落盘走「先写同级的临时目录，再改名换上去」：写一半断电或校验失败时旧的 public 不受影响；
 * 同一时刻只允许一个上传（第二个回 409）。
 */

/** 文件数上限（out/mobile 约 30 个文件，留足余量）。 */
const MAX_FILES = 200
/** 解压后的总大小上限（out/mobile 约 1.8MB）。 */
const MAX_TOTAL = 16 * 1024 * 1024
/** 请求体（压缩后）大小上限，gzip 后的网页远小于它。 */
const MAX_BODY = 24 * 1024 * 1024

export function buildFingerprint(dir: string): string | null {
  let files: string[]
  try {
    if (!statSync(join(dir, 'index.html')).isFile()) return null
    files = walk(dir)
  } catch {
    return null
  }
  if (files.length === 0) return null
  const entries = files
    .map((rel) => `${rel}\0${createHash('sha256').update(readFileSync(join(dir, rel))).digest('hex')}`)
    .sort()
  return createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16)
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      for (const sub of walk(full)) out.push(`${ent.name}/${sub}`)
    } else if (ent.isFile()) {
      out.push(ent.name)
    }
  }
  return out
}

export class PageStore {
  private readonly dir: string
  private cached: string | null | undefined
  private busy = false

  constructor(dir: string) {
    this.dir = dir
  }

  /** 当前 public 目录的指纹（没有 index.html 时为 null）；上传成功后缓存失效重算。 */
  build(): string | null {
    if (this.cached === undefined) this.cached = buildFingerprint(this.dir)
    return this.cached
  }

  version(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    const body = JSON.stringify({ build: this.build() })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  async put(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'PUT') {
      res.writeHead(405, { allow: 'PUT' }).end()
      return
    }
    if (this.busy) return send(res, 409, { error: 'busy', message: '另一个手机页正在上传，请稍后重试' })
    this.busy = true
    try {
      const parsed = await readPayload(req)
      if ('status' in parsed) return send(res, parsed.status, { error: parsed.error, message: parsed.message })
      const files = validate(parsed.files)
      if (typeof files === 'string') return send(res, 400, { error: 'bad_files', message: files })
      const next = this.stage(files)
      const actual = buildFingerprint(next)
      if (actual !== parsed.build) {
        rmSync(next, { recursive: true, force: true })
        return send(res, 400, { error: 'bad_build', message: `清单指纹与内容不符（声明 ${parsed.build}，实际 ${actual ?? 'null'}）` })
      }
      this.swap(next)
      send(res, 200, { build: actual })
    } catch (e) {
      console.error(`[relay] 替换手机页失败：${(e as Error).message}`)
      if (!res.headersSent) send(res, 500, { error: 'internal', message: '替换手机页失败' })
    } finally {
      this.busy = false
    }
  }

  /** 把文件写进同级的临时目录（与 public 同一文件系统，改名才能原子完成）。 */
  private stage(files: Map<string, Buffer>): string {
    const tmp = `${this.dir}.incoming-${Date.now().toString(36)}-${process.pid}`
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(tmp, { recursive: true })
    try {
      for (const [rel, buf] of files) {
        const target = resolve(join(tmp, rel))
        if (!target.startsWith(tmp + sep)) throw new Error(`路径越界：${rel}`)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, buf)
      }
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true })
      throw e
    }
    return tmp
  }

  /** 用新目录换掉 public；换到一半失败时把旧的换回来。 */
  private swap(next: string): void {
    const old = `${this.dir}.old-${Date.now().toString(36)}-${process.pid}`
    const hadOld = existsDir(this.dir)
    if (hadOld) renameSync(this.dir, old)
    try {
      renameSync(next, this.dir)
    } catch (e) {
      if (hadOld) renameSync(old, this.dir)
      rmSync(next, { recursive: true, force: true })
      throw e
    }
    if (hadOld) rmSync(old, { recursive: true, force: true })
    this.cached = undefined
    console.log(`[relay] 手机页已更新：${this.build() ?? 'null'}`)
  }
}

interface Payload {
  build: string
  files: { path: string; data: string }[]
}

async function readPayload(req: IncomingMessage): Promise<Payload | { status: number; error: string; message: string }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    size += buf.length
    if (size > MAX_BODY) return { status: 413, error: 'too_large', message: '请求体过大' }
    chunks.push(buf)
  }
  let raw: Buffer = Buffer.concat(chunks)
  const enc = (req.headers['content-encoding'] ?? '').toString().trim().toLowerCase()
  if (enc === 'gzip' || enc === 'x-gzip') {
    try {
      raw = gunzipSync(raw, { maxOutputLength: MAX_TOTAL + 1024 * 1024 })
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ERR_BUFFER_TOO_LARGE') return { status: 413, error: 'too_large', message: '手机页解压后过大' }
      return { status: 400, error: 'bad_gzip', message: '请求体不是有效的 gzip' }
    }
  } else if (enc && enc !== 'identity') {
    return { status: 415, error: 'bad_encoding', message: `不支持的 content-encoding：${enc}` }
  }
  if (raw.length > MAX_TOTAL) return { status: 413, error: 'too_large', message: '手机页过大' }
  let data: unknown
  try {
    data = JSON.parse(raw.toString('utf8'))
  } catch {
    return { status: 400, error: 'bad_json', message: '请求体不是有效的 JSON' }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 400, error: 'bad_json', message: '请求体格式不对' }
  const { build, files } = data as { build?: unknown; files?: unknown }
  if (typeof build !== 'string' || !/^[0-9a-f]{16}$/.test(build)) return { status: 400, error: 'bad_build', message: '缺少有效的 build 指纹' }
  if (!Array.isArray(files)) return { status: 400, error: 'bad_files', message: 'files 必须是数组' }
  return { build, files: files as { path: string; data: string }[] }
}

/** 校验清单并解码成「相对路径 → 内容」；有问题返回一句中文说明。 */
function validate(list: { path: string; data: string }[]): Map<string, Buffer> | string {
  if (list.length === 0) return '文件清单为空'
  if (list.length > MAX_FILES) return `文件数超过上限 ${MAX_FILES}`
  const out = new Map<string, Buffer>()
  let total = 0
  for (const item of list) {
    if (!item || typeof item !== 'object') return '清单项格式不对'
    const rel = item.path
    if (typeof rel !== 'string' || rel.length === 0 || rel.length > 200) return '路径无效'
    if (rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return `路径无效：${rel}`
    const parts = rel.split('/')
    if (parts.some((p) => p === '' || p === '.' || p === '..')) return `路径无效：${rel}`
    if (out.has(rel)) return `路径重复：${rel}`
    if (typeof item.data !== 'string') return `内容无效：${rel}`
    const buf = Buffer.from(item.data, 'base64')
    total += buf.length
    if (total > MAX_TOTAL) return `解压后总大小超过上限 ${MAX_TOTAL} 字节`
    out.set(rel, buf)
  }
  if (!out.has('index.html')) return '缺少 index.html'
  return out
}

function existsDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

import { BrowserWindow, ipcMain, type NativeImage } from 'electron'
import { randomBytes } from 'node:crypto'
import { promises as fs, existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { gzip as gzipCallback } from 'node:zlib'
import {
  PREVIEW_ID_RE,
  previewKindOfSource,
  type PreviewEnsureOptions,
  type PreviewEnsureResult,
  type PreviewError,
  type PreviewInfo,
  type PreviewKind
} from '../../shared/previews'

/** 判定单源在 shared/previews.ts（#170）：这里重导出，tools.ts / deliverables.ts 仍从 './previews' 取，不用改。 */
export { previewKindOfSource }
import { getDevaHome } from './config'
import { getSession } from './chat-store'
import { listBots } from './remote/store'
import { lanAddresses } from './remote/web/lan'

/**
 * 原型预览托管（#138 阶段 1）：把构建产物登记到 `DEVA_HOME/previews/<sid>/<id>/`，由内网 server 以
 * `/preview/<sid>/<id>/` 托管给同 Wi-Fi 的手机浏览器（路由见 remote/web/server.ts 的 servePreview）。
 *
 * 构建不在这里做：产物由项目自己的构建方式输出到 out/mobile-preview，本模块只负责
 * 「拷贝落盘 + 元数据 + 幂等复用 + 失败回滚」。
 *
 * 元数据写在预览目录的 `preview.json`：`{ v, id, sessionId, kind, title?, source?, createdAt, updatedAt, stamp }`。
 * `source` 是阶段 1「某个交付物是原型」的识别标记：deliverables:inspect 按它给交付物挂 `preview` 字段。
 */

/** 内网 server 的默认端口：与 phone.ts 的 WEB_PORT_DEFAULT 同一口径（真实端口取手机版设置）。 */
const DEFAULT_LAN_PORT = 17800

/** 各原型种类的构建产物目录（相对 out/，即 __dirname 的上一级）：手机原型、PC 原型。 */
const SOURCE_DIRS: Partial<Record<PreviewKind, string>> = { mobile: 'mobile-preview', pc: 'pc-preview' }

/** 各处提示里对原型种类的称呼。 */
const KIND_LABELS: Record<PreviewKind, string> = { mobile: '手机原型', pc: 'PC 原型' }

/** 提示 / 标题里对原型种类的称呼（工具层自动登记时用它当 title）。 */
export function previewKindLabel(kind: PreviewKind): string {
  return KIND_LABELS[kind]
}

/** 预览首屏截图（poster）：交付卡 / 手机端列表用它做缩略图，缺省没有就按无截图处理。 */
const POSTER_FILE = 'poster.png'
const POSTER_WIDTH = 1280
const POSTER_HEIGHT = 800
const POSTER_TIMEOUT_MS = 15000

/**
 * 单文件预览的 gzip 副本（#138 阶段 3）：手机端取这个交付物时直接下发它，省流量也更省手机内存。
 * 只给单文件产物（还引用 ./assets/ 的不压）；压完超过 GZIP_MAX_BYTES 不写，手机端按普通文件处理。
 */
const GZIP_FILE = 'preview.html.gz'
export const PREVIEW_GZIP_MAX_BYTES = 30 * 1024 * 1024
const gzip = promisify(gzipCallback)

/** gzip 副本没能生成的原因（#147）：超 30MB / 含外部资源 / 压缩或写盘失败。 */
type GzipSkip = 'too-large' | 'multi-file' | 'error'

/** 原因 → 给手机端的提示（sendDelivered 原样回给它，手机端据此提示「请在电脑上查看」）。 */
const GZIP_NOTES: Record<GzipSkip, string> = {
  'too-large': '原型单文件超过 30MB，请在电脑上查看。',
  'multi-file': '原型包含外部资源，无法作为单文件下发，请在电脑上查看。',
  error: '原型压缩失败，请在电脑上查看。'
}

const META_FILE = 'preview.json'
const META_VERSION = 1
/** 会话 id 白名单（与 chat-store 的 safeId 同一字符集，另限长 64）。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

interface PreviewMeta {
  v: number
  id: string
  sessionId: string
  kind: PreviewKind
  title?: string
  source?: string
  createdAt: number
  updatedAt: number
  /** 来源产物的指纹（文件数:字节数:最新 mtime）：没变就复用已有登记，不重复拷贝。 */
  stamp: string
  /** 是否已生成单文件 gzip 副本（preview.html.gz）；缺省 = 没有（旧登记 / 非单文件 / 超限）。 */
  gzip?: boolean
  /** 没生成 gzip 副本的原因（#147）：有它就说明是刻意跳过，重复 ensure 不再白压一次 30MB 大文件。 */
  gzipSkip?: GzipSkip
}

/** 预览根目录：DEVA_HOME/previews（白名单根，内网 server 的 /preview 路由只能读它下面）。 */
export function previewsRoot(): string {
  return join(getDevaHome(), 'previews')
}

export function isPreviewSessionId(v: unknown): v is string {
  return typeof v === 'string' && SESSION_ID_RE.test(v)
}

export function isPreviewId(v: unknown): v is string {
  return typeof v === 'string' && PREVIEW_ID_RE.test(v)
}

/** 某个预览的目录；两段 id 不过白名单或落不到 previews 根之内 → null。 */
export function previewDir(sessionId: string, id: string): string | null {
  if (!isPreviewSessionId(sessionId) || !isPreviewId(id)) return null
  const root = previewsRoot()
  const dir = resolve(join(root, sessionId, id))
  return dir.startsWith(root + sep) ? dir : null
}

/**
 * 相对内网 server 根的路径。
 * `version`（预览新鲜度）：带上这一版的时间戳，同一次登记内稳定、重新登记后必变。
 * 交付卡的 localUrl 在 inspect 那一刻算好存进 React state，产物更新后模板串不会自己更新；
 * 靠这个戳让「再打开一次」与「上一次」不同，内置浏览器据此重新载入而不是显示旧页面。
 */
export function previewPath(sessionId: string, id: string, version?: number): string {
  const q = typeof version === 'number' && Number.isFinite(version) ? `?v=${Math.floor(version)}` : ''
  return `/preview/${sessionId}/${id}/${q}`
}

/** 内网 server 的端口：取「Deva 手机版」的设置（与 phone.ts 的 settingsOf 同一校验），没有就默认 17800。 */
function lanPort(): number {
  const bot = listBots().find((b) => b.platform === 'web')
  const p = bot?.settings?.port
  return typeof p === 'number' && p >= 1024 && p <= 65535 ? Math.floor(p) : DEFAULT_LAN_PORT
}

/** 元数据 → 给渲染层的 PreviewInfo（URL 每次现算，端口 / 内网 IP 变了立刻跟着变）。 */
function toInfo(meta: PreviewMeta): PreviewInfo {
  // 每次重新登记 updatedAt 都会变（复用分支在产物没变时不动它），拿它当这一版预览的版本戳。
  const path = previewPath(meta.sessionId, meta.id, meta.updatedAt)
  const port = lanPort()
  const ip = lanAddresses()[0]
  return {
    id: meta.id,
    sessionId: meta.sessionId,
    kind: meta.kind,
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.source ? { source: meta.source } : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    ...(meta.gzip ? { gzip: true } : {}),
    ...(meta.gzipSkip ? { gzipNote: GZIP_NOTES[meta.gzipSkip] } : {}),
    path,
    localUrl: `http://127.0.0.1:${port}${path}`,
    lanUrl: ip ? `http://${ip}:${port}${path}` : null
  }
}

/** 校验并规整一份元数据（异步 / 同步两个读取入口共用，避免两处校验漂移）。 */
function parseMeta(input: unknown): PreviewMeta | null {
  const raw = input as Partial<PreviewMeta>
  if (!raw || raw.v !== META_VERSION || typeof raw.id !== 'string' || typeof raw.sessionId !== 'string') return null
  if (raw.kind !== 'mobile' && raw.kind !== 'pc') return null
  if (typeof raw.createdAt !== 'number' || typeof raw.updatedAt !== 'number' || typeof raw.stamp !== 'string') return null
  return {
    v: META_VERSION,
    id: raw.id,
    sessionId: raw.sessionId,
    kind: raw.kind,
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    stamp: raw.stamp,
    ...(raw.gzip === true ? { gzip: true } : {}),
    ...(raw.gzipSkip === 'too-large' || raw.gzipSkip === 'multi-file' || raw.gzipSkip === 'error'
      ? { gzipSkip: raw.gzipSkip }
      : {})
  }
}

async function readMeta(dir: string): Promise<PreviewMeta | null> {
  try {
    return parseMeta(JSON.parse(await fs.readFile(join(dir, META_FILE), 'utf8')))
  } catch {
    return null
  }
}

/** 同步读元数据：手机端 history 投影是同步路径（逐帧 await 会破接口），目录很小，同步读代价可忽略。 */
function readMetaSync(dir: string): PreviewMeta | null {
  try {
    return parseMeta(JSON.parse(readFileSync(join(dir, META_FILE), 'utf8')))
  } catch {
    return null
  }
}

async function writeMeta(dir: string, meta: PreviewMeta): Promise<void> {
  await fs.writeFile(join(dir, META_FILE), JSON.stringify(meta, null, 2), 'utf8')
}

/** 产物指纹：文件数、总字节数、最新 mtime。产物目录只有几十个文件，每次现算即可（不缓存，免得陈旧）。 */
async function stampOf(dir: string): Promise<string> {
  let files = 0
  let bytes = 0
  let newest = 0
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) {
        await walk(p)
        continue
      }
      if (!e.isFile()) continue
      const st = await fs.stat(p)
      files++
      bytes += st.size
      if (st.mtimeMs > newest) newest = st.mtimeMs
    }
  }
  await walk(dir)
  return `${files}:${bytes}:${Math.floor(newest)}`
}

/** 同一 (sid,id) 的登记串行执行：并发 ensure 不会同时写同一个目录。 */
const queues = new Map<string, Promise<unknown>>()

function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(
    () => undefined,
    () => undefined
  )
  queues.set(key, tail)
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return next
}

function fail(error: PreviewError, message: string): PreviewEnsureResult {
  return { ok: false, error, message }
}

/**
 * 生成预览首屏截图（poster）：隐藏 BrowserWindow 载入已登记的 index.html，等页面就绪后 capturePage → poster.png。
 * 就绪判定是确定性的：did-finish-load 之后等 did-stop-loading（子资源停稳），再等两帧 requestAnimationFrame
 * （首屏已绘制）才截图，不靠固定延时赌时间。
 * 纯附属物：任何失败（载入失败 / 超时 / 截图为空）都只返回 false，不抛、不影响预览登记结果。
 * 超时兜底：整段流程设 POSTER_TIMEOUT_MS，超时即销毁窗口退出，避免把主进程卡住。
 */
async function generatePoster(dir: string): Promise<boolean> {
  let win: BrowserWindow | null = null
  try {
    win = new BrowserWindow({
      show: false,
      width: POSTER_WIDTH,
      height: POSTER_HEIGHT,
      useContentSize: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
    })
    const w = win
    const rect = { x: 0, y: 0, width: POSTER_WIDTH, height: POSTER_HEIGHT }
    // 首屏绘制锚点：连续两帧 rAF 之后才认为画面已落定（隐藏窗口靠 backgroundThrottling:false 保证 rAF 会走）
    const FRAME_ANCHOR = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`
    const img = await new Promise<NativeImage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('poster: timeout')), POSTER_TIMEOUT_MS)
      const fail = (e: Error): void => {
        clearTimeout(timer)
        reject(e)
      }
      const shoot = (): void => {
        void w.webContents
          .executeJavaScript(FRAME_ANCHOR)
          .then(() => w.webContents.capturePage(rect))
          .then((shot) => {
            clearTimeout(timer)
            resolve(shot)
          })
          .catch(fail)
      }
      const whenLoaded = (): void => {
        if (w.webContents.isLoading()) w.webContents.once('did-stop-loading', shoot)
        else shoot()
      }
      w.webContents.once('did-finish-load', whenLoaded)
      w.webContents.once('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
        if (!isMainFrame) return
        fail(new Error(`poster: load failed ${code} ${desc}`))
      })
      void w.loadFile(join(dir, 'index.html')).catch(fail)
    })
    if (img.isEmpty()) return false
    await fs.writeFile(join(dir, POSTER_FILE), img.toPNG())
    return true
  } catch {
    return false
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy()
    } catch {
      /* 窗口已销毁 / 环境无窗口能力：忽略 */
    }
  }
}

/** 进行中的 poster 生成（按预览目录去重），避免连续两次 ensure 并发截同一张图。 */
const posterJobs = new Map<string, Promise<boolean>>()

/** 后台补截图：不阻塞 ensure 返回；生成成功后通知一次，让投影里的 poster 标记跟着更新。 */
function schedulePoster(dir: string): void {
  if (posterJobs.has(dir)) return
  const job = generatePoster(dir).finally(() => posterJobs.delete(dir))
  posterJobs.set(dir, job)
  void job.then((ok) => {
    if (ok) notifyPreviewsChanged()
  })
}

/**
 * 产物源目录（#163）：交付路径是绝对路径、且 `previewKindOfSource(source)` 与 kind 对得上时，取**交付文件所在目录**
 * （用户项目里的 `out/<kind>-preview`）；source 缺失 / 不合法（IPC 手动调用、老调用方）时退回应用自带的
 * `out/<kind>-preview` 保持兼容——那只在开发 Deva 自身时与交付目录重合，安装版里它在 asar 内（自带演示页），
 * 不能当用户原型用。
 */
function sourceDirOf(kind: PreviewKind, srcName: string, source: string | undefined): string {
  if (source && isAbsolute(source) && previewKindOfSource(source) === kind) return dirname(resolve(source))
  return resolve(join(__dirname, '..', srcName))
}

/**
 * 登记（或复用）一个预览：把源目录（见 `sourceDirOf`）的产物拷进 `previews/<sid>/<id>/`，写元数据后整体换上去。
 * 幂等：产物指纹没变、目录里 index.html 还在 → 直接复用已有登记（reused: true），不重复拷贝。
 * 失败回滚：先拷到隐藏的 staging 目录，全部写完才 rename 成正式目录；旧目录先挪开，失败时挪回去。
 */
export async function ensurePreview(sessionId: unknown, opts?: unknown): Promise<PreviewEnsureResult> {
  if (!isPreviewSessionId(sessionId)) return fail('invalid', '对话 id 不合法。')
  const o: PreviewEnsureOptions = opts && typeof opts === 'object' ? (opts as PreviewEnsureOptions) : {}
  const kind: PreviewKind = o.kind === undefined ? 'mobile' : o.kind
  if (kind !== 'mobile' && kind !== 'pc') return fail('invalid', '原型种类不合法。')
  const id = o.id === undefined ? kind : o.id
  if (!isPreviewId(id)) return fail('invalid', 'previewId 不合法：只允许小写字母、数字、下划线和连字符，最长 32。')
  const dir = previewDir(sessionId, id)
  if (!dir) return fail('invalid', '预览路径不合法。')
  const title = typeof o.title === 'string' && o.title.trim() ? o.title.trim().slice(0, 120) : undefined
  const source = typeof o.source === 'string' && o.source.trim() ? o.source.trim().slice(0, 1024) : undefined
  const srcName = SOURCE_DIRS[kind]
  if (!srcName) return fail('not-built', '该原型种类暂不支持。')
  const src = sourceDirOf(kind, srcName, source)
  return serial(`${sessionId}/${id}`, () => register(src, dir, { sessionId, id, kind, title, source })).then((r) => {
    // 登记成功就补一张首屏截图（PC / 手机都适用）：产物换了或上次失败时 poster 缺失，这里后台补上，
    // 不阻塞登记返回；截图是附属物，失败不写 poster.png（投影时 poster=false），成功后再通知一次刷新。
    if (r.ok) {
      // #170：直接 ensurePreview（IPC / 手动重登）成功时也清掉同键的 failed job，否则一次失败会一直压在清单上。
      jobs.delete(`${sessionId}/${id}`)
      if (!existsSync(join(dir, POSTER_FILE))) schedulePoster(dir)
      notifyPreviewsChanged()
    }
    return r
  })
}

interface RegisterBase {
  sessionId: string
  id: string
  kind: PreviewKind
  title?: string
  source?: string
}

/**
 * 把预览目录里的 index.html 压成 preview.html.gz（#138 阶段 3）。只压单文件产物：HTML 里还引用 ./assets/
 * 的（构建没开单文件插件）压了也缺资源，直接不压；压完超过 GZIP_MAX_BYTES 不写。
 * 附属物：失败不抛、不阻断登记本身，但要把原因带回去（#147：手机端据此提示「请在电脑上查看」）。
 */
async function compressPreview(dir: string): Promise<{ ok: true } | { ok: false; skip: GzipSkip }> {
  try {
    const html = await fs.readFile(join(dir, 'index.html'), 'utf8')
    if (html.includes('./assets/')) return { ok: false, skip: 'multi-file' }
    const gz = await gzip(Buffer.from(html, 'utf8'))
    if (gz.length > PREVIEW_GZIP_MAX_BYTES) return { ok: false, skip: 'too-large' }
    await fs.writeFile(join(dir, GZIP_FILE), gz)
    return { ok: true }
  } catch {
    return { ok: false, skip: 'error' }
  }
}

async function register(src: string, dir: string, base: RegisterBase): Promise<PreviewEnsureResult> {
  if (!existsSync(join(src, 'index.html'))) {
    return fail(
      'not-built',
      `${KIND_LABELS[base.kind]}产物不存在：${join(src, 'index.html')}。请先把原型生成到该目录（out/${SOURCE_DIRS[base.kind]}/index.html）。`
    )
  }
  try {
    const stamp = await stampOf(src)
    const existing = await readMeta(dir)
    if (existing && existing.stamp === stamp && existsSync(join(dir, 'index.html'))) {
      // 产物没变：复用已有登记；只是 title / source 变了就原地补写元数据（不重拷产物）。
      // 没传的字段沿用已有的（调用方不带 title 时不该把已有的标题抹掉）。
      const nextTitle = base.title ?? existing.title
      const nextSource = base.source ?? existing.source
      let patched: PreviewMeta = {
        ...existing,
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(nextSource ? { source: nextSource } : {}),
        ...(nextTitle !== existing.title || nextSource !== existing.source ? { updatedAt: Date.now() } : {})
      }
      // 复用分支也可能缺 gz（旧登记 / 上次压缩失败）：单文件就现补一份，失败不影响复用。
      // #147：上次已经明确跳过（超 30MB / 含外部资源）就沿用结论，不再每次 ensure 都白压一遍大文件。
      const hasGz = existsSync(join(dir, GZIP_FILE))
      if (hasGz) {
        if (patched.gzip !== true) {
          patched = { ...patched, gzip: true }
          delete patched.gzipSkip
        }
      } else if (!patched.gzipSkip) {
        const comp = await compressPreview(dir)
        if (comp.ok) {
          patched = { ...patched, gzip: true }
          delete patched.gzipSkip
        } else {
          patched = { ...patched, gzipSkip: comp.skip }
          delete patched.gzip
        }
      } else {
        delete patched.gzip
      }
      if (
        existing.title !== nextTitle ||
        existing.source !== nextSource ||
        existing.gzip !== patched.gzip ||
        existing.gzipSkip !== patched.gzipSkip
      ) {
        await writeMeta(dir, patched)
      }
      return { ok: true, preview: toInfo(patched), reused: true }
    }
    const parent = dirname(dir)
    await fs.mkdir(parent, { recursive: true })
    const tag = randomBytes(4).toString('hex')
    // 隐藏目录（点开头）不是合法 previewId，内网 server 的 /preview 路由够不到它。
    const staging = join(parent, `.${base.id}.tmp-${tag}`)
    const old = join(parent, `.${base.id}.old-${tag}`)
    const now = Date.now()
    const meta: PreviewMeta = {
      v: META_VERSION,
      id: base.id,
      sessionId: base.sessionId,
      kind: base.kind,
      ...(base.title ? { title: base.title } : {}),
      ...(base.source ? { source: base.source } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      stamp
    }
    let movedOld = false
    try {
      await fs.cp(src, staging, { recursive: true })
      if (!existsSync(join(staging, 'index.html'))) throw new Error('产物缺少 index.html')
      // 单文件产物压一份给手机端取用（附属物：失败 / 非单文件 / 超 30MB 都只是没有 gz，原因记在元数据里）。
      const comp = await compressPreview(staging)
      if (comp.ok) meta.gzip = true
      else meta.gzipSkip = comp.skip
      await writeMeta(staging, meta)
      if (existsSync(dir)) {
        await fs.rename(dir, old)
        movedOld = true
      }
      await fs.rename(staging, dir)
    } catch (e) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
      // 旧目录挪开了但新目录没换成：挪回去，保证旧预览仍然可用。
      if (movedOld && !existsSync(dir)) await fs.rename(old, dir).catch(() => undefined)
      throw e
    }
    if (movedOld) await fs.rm(old, { recursive: true, force: true }).catch(() => undefined)
    return { ok: true, preview: toInfo(meta), reused: false }
  } catch (e) {
    return fail('write-failed', (e as Error)?.message ?? String(e))
  }
}

/**
 * 某会话已登记的预览（新的排前面）；没有或 id 不合法 → 空数组。同步实现：预览目录只有一两份、几个小文件，
 * 手机端 history 投影是同步路径（逐帧 await 会破接口），同步读代价可忽略；IPC 的异步入口复用它。
 */
export function listPreviewsSync(sessionId: unknown): PreviewInfo[] {
  if (!isPreviewSessionId(sessionId)) return []
  const root = join(previewsRoot(), sessionId)
  let names: string[]
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
  } catch {
    return []
  }
  const out: PreviewInfo[] = []
  for (const name of names) {
    if (!isPreviewId(name)) continue
    const dir = join(root, name)
    if (!existsSync(join(dir, 'index.html'))) continue
    const meta = readMetaSync(dir)
    if (!meta || meta.sessionId !== sessionId || meta.id !== name) continue
    out.push(toInfo(meta))
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 已登记预览按 source（交付物绝对路径）索引。匹配口径只在这里：deliverables 与手机投影都走它。 */
export function previewIndexBySourceSync(sessionId: unknown): Map<string, PreviewInfo> {
  const index = new Map<string, PreviewInfo>()
  for (const p of listPreviewsSync(sessionId)) if (p.source) index.set(p.source, p)
  return index
}

/** 交付物路径 → 该会话已登记的预览（没有就是 null）。 */
export function previewBySourceSync(sessionId: unknown, source: unknown): PreviewInfo | null {
  if (typeof source !== 'string' || !source) return null
  return previewIndexBySourceSync(sessionId).get(source) ?? null
}

/** IPC 用的异步入口：复用同步实现（预览目录很小）。 */
export async function listPreviews(sessionId: unknown): Promise<PreviewInfo[]> {
  return listPreviewsSync(sessionId)
}

/** 是否至少有一份已登记的预览（任一合法会话目录下、有 index.html 的合法预览）。 */
export function hasAnyPreview(): boolean {
  let sessions: string[]
  try {
    sessions = readdirSync(previewsRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && isPreviewSessionId(e.name))
      .map((e) => e.name)
  } catch {
    return false
  }
  return sessions.some((sid) => listPreviewsSync(sid).length > 0)
}

/** 所有会话下已登记的预览（#147 手机端清单用）：只扫 previews 根下的会话目录，不遍历对话。 */
export function listAllPreviewsSync(): PreviewInfo[] {
  let sessions: string[]
  try {
    sessions = readdirSync(previewsRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && isPreviewSessionId(e.name))
      .map((e) => e.name)
  } catch {
    return []
  }
  const out: PreviewInfo[] = []
  for (const sid of sessions) out.push(...listPreviewsSync(sid))
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

export interface PreviewLocator {
  tool: string
  index: number
}

/**
 * 遍历某会话的交付路径（#147 的定位与 #170 的 source 反查共用）：会话边车 `delivered` 优先，
 * 再退回消息里 present_files 的调用参数。回调拿原始下标（与 deliverables 的 deliveredEntries / deliveredPath 同口径：
 * 先过滤再 indexOf 会让下标前移，手机拿 Link.file(sid, tool, index) 就指到别的项）；返回非 undefined 即停止并带出结果。
 */
function findDelivered<T>(
  sessionId: unknown,
  visit: (hit: { tool: string; index: number; path: string }) => T | undefined
): T | undefined {
  if (!isPreviewSessionId(sessionId)) return undefined
  const s = getSession(sessionId)
  if (!s) return undefined
  const lists: { tool: string; paths: unknown[] }[] = []
  const delivered = s.delivered
  if (delivered) {
    for (const tool of Object.keys(delivered)) {
      const paths = delivered[tool]
      if (Array.isArray(paths)) lists.push({ tool, paths })
    }
  }
  for (const m of s.messages) {
    if (m.role !== 'assistant' || typeof m.content === 'string') continue
    for (const part of m.content) {
      if (part.type !== 'tool_use' || part.name !== 'present_files') continue
      const paths = (part.input as { paths?: unknown } | null)?.paths
      if (Array.isArray(paths)) lists.push({ tool: part.id, paths })
    }
  }
  for (const { tool, paths } of lists) {
    for (let index = 0; index < paths.length; index++) {
      const path = paths[index]
      if (typeof path !== 'string') continue
      const hit = visit({ tool, index, path })
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

/**
 * 预览源文件在该会话里的「打开定位」：present_files 的 toolUseId + 文件在该次交付里的序号（#147）。
 * 手机端拿 `Link.file(sid, tool, index)` 就能复用既有交付通道取到 gz，不自己拼路径。
 *
 * 先在会话边车的 `delivered`（present_files 成功时由 agent-loop 记录）里找源文件；老会话没有边车时
 * 再退回扫消息里的 present_files 调用参数（只认绝对路径，与 deliverables 的兜底同口径）。
 */
export function previewLocatorSync(sessionId: string, source: unknown): PreviewLocator | null {
  if (typeof source !== 'string' || !source) return null
  const hit = findDelivered(sessionId, ({ tool, index, path }) =>
    isAbsolute(path) && path === source ? { tool, index } : undefined
  )
  return hit ?? null
}

/** 会话内自动托管（#147）的在途状态：building / failed 的瞬时视图；成功后就从表里消失（由已登记元数据表示 ready）。 */
export interface PreviewJobView {
  sessionId: string
  id: string
  kind: PreviewKind
  status: 'building' | 'failed'
  error?: string
  updatedAt: number
}

interface PreviewJob extends PreviewJobView {}

const jobs = new Map<string, PreviewJob>()
/** 同一 (sid,id) 正在跑的自动托管：并发 inspect / present_files 复用同一个 Promise，不重复 build。 */
const flights = new Map<string, Promise<PreviewEnsureResult>>()

/** failed job 的过期时长（#170）：超过 5 分钟不再进手机清单、也不再自动重试（重新交付一次即可）。 */
export const PREVIEW_FAILED_TTL_MS = 5 * 60 * 1000

/** 自动重试的防抖（#170）：刚失败的 job 不立刻重跑，隔 10 秒后在 hello / refresh 时才重试。 */
export const PREVIEW_RETRY_DEBOUNCE_MS = 10_000

/** 当前 building / failed 的自动托管项（ready 不在这里，由 listAllPreviewsSync 给）。 */
export function previewJobViews(): PreviewJobView[] {
  const now = Date.now()
  const out: PreviewJobView[] = []
  for (const [key, j] of jobs) {
    // #170：failed 只是瞬时提示，超过 TTL 就丢掉（building 不过期：等它自己收口成 ready / failed）。
    if (j.status === 'failed' && now - j.updatedAt > PREVIEW_FAILED_TTL_MS) {
      jobs.delete(key)
      continue
    }
    out.push({ ...j })
  }
  return out
}

/**
 * 会话内自动托管（#147）：交付物是构建输出的原型入口时，自动 `ensurePreview`，不再等用户手动触发。
 * - 幂等：同一 (sid,id) 并发只跑一次；产物没变时 register 复用已有登记，不重复拷贝；
 * - 状态：building 期间进 job 表；失败留 failed + 错误文案（手机端清单据此提示），成功即移除；
 * - 回滚：交给 register 的 staging + 旧目录恢复，失败不留半成品（旧预览仍可用）。
 * 返回 null 表示这个交付路径不是原型入口（调用方无需处理）。
 */
export function autoHostDeliveredPreview(sessionId: unknown, source: unknown): Promise<PreviewEnsureResult> | null {
  const kind = typeof source === 'string' ? previewKindOfSource(source) : null
  if (!kind || !isPreviewSessionId(sessionId)) return null
  const id = kind
  const key = `${sessionId}/${id}`
  const running = flights.get(key)
  if (running) return running
  jobs.set(key, { sessionId, id, kind, status: 'building', updatedAt: Date.now() })
  notifyPreviewsChanged()
  const job = (async (): Promise<PreviewEnsureResult> => {
    let r: PreviewEnsureResult
    try {
      r = await ensurePreview(sessionId, { kind, id, source: source as string, title: previewKindLabel(kind) })
    } catch (e) {
      r = fail('write-failed', (e as Error)?.message ?? String(e))
    }
    if (r.ok) {
      jobs.delete(key)
    } else {
      jobs.set(key, {
        sessionId,
        id,
        kind,
        status: 'failed',
        error: r.message || r.error,
        updatedAt: Date.now()
      })
    }
    notifyPreviewsChanged()
    return r
  })()
  flights.set(key, job)
  void job.finally(() => {
    if (flights.get(key) === job) flights.delete(key)
  })
  return job
}

/** 会话里某个预览 id 的源路径（#170）：已登记元数据的 source 优先；没登记 / 没 source 就按交付记录找尾缀匹配的绝对路径。 */
function previewSourceOf(sessionId: string, id: PreviewKind): string | null {
  const registered = listPreviewsSync(sessionId).find(
    (p) => p.id === id && typeof p.source === 'string' && isAbsolute(p.source) && previewKindOfSource(p.source) === id
  )
  if (registered?.source) return registered.source
  const delivered = findDelivered(sessionId, ({ path }) =>
    isAbsolute(path) && previewKindOfSource(path) === id ? path : undefined
  )
  return delivered ?? null
}

/** `retryPreview` 的结果（#170）：`rejected` 是帧级错误（invalid / not-found），`done` 是重新登记的结果摘要（手机端直接展示）。 */
export type PreviewRetryResult =
  | { status: 'rejected'; error: 'invalid' | 'not-found'; message: string }
  | { status: 'done'; ok: boolean; error?: string; message?: string }

function isPreviewKind(v: unknown): v is PreviewKind {
  return v === 'mobile' || v === 'pc'
}

/**
 * 重新登记一份原型（#170，手机端 failed 项的「重试」与自动重试共用）：按 preview id（mobile / pc）找回源路径，
 * 再走一次 autoHostDeliveredPreview（与首次交付同一入口，幂等复用 / 失败回滚都照旧）。
 * - 会话编号 / id 不合法 → `rejected` invalid；会话不存在 → `rejected` not-found；
 * - 找不到源路径（没登记过、会话里也没有对应尾缀的交付记录）→ `done` ok:false not-built；
 * - 找到 → `done`，ok / error / message 取自 ensurePreview（message 可直接给手机端展示）。
 */
export async function retryPreview(sessionId: unknown, id: unknown): Promise<PreviewRetryResult> {
  if (!isPreviewSessionId(sessionId)) return { status: 'rejected', error: 'invalid', message: '会话编号不合法。' }
  if (!isPreviewKind(id)) return { status: 'rejected', error: 'invalid', message: '原型 id 只能是 mobile 或 pc。' }
  if (!getSession(sessionId)) return { status: 'rejected', error: 'not-found', message: '这个对话不存在。' }
  const source = previewSourceOf(sessionId, id)
  if (!source) {
    return {
      status: 'done',
      ok: false,
      error: 'not-built',
      message: `${KIND_LABELS[id]}的产物还没构建，或这个对话里没有它的交付记录。请在电脑上交付绝对路径的 out/${SOURCE_DIRS[id]}/index.html。`
    }
  }
  const job = autoHostDeliveredPreview(sessionId, source)
  if (!job) {
    return {
      status: 'done',
      ok: false,
      error: 'not-built',
      message: `${KIND_LABELS[id]}的交付路径不是原型入口（要 out/${SOURCE_DIRS[id]}/index.html）。`
    }
  }
  const r = await job
  if (r.ok) return { status: 'done', ok: true }
  return { status: 'done', ok: false, error: r.error, message: r.message || r.error }
}

/**
 * 自动重试过防抖的 failed 托管项（#170，hello / refresh 时调）：只对 failed 且 `updatedAt` 距今已超过
 * PREVIEW_RETRY_DEBOUNCE_MS、且找得到源路径的 job 逐个重新托管。不 await、不抛：重试结果照常经 job 表 +
 * onPreviewsChanged 推给手机；刚失败的不立刻重试（否则手机每次刷新都触发一轮大概率仍失败的构建）。
 */
export function retryFailedPreviews(): void {
  try {
    const now = Date.now()
    for (const j of previewJobViews()) {
      if (j.status !== 'failed') continue
      if (now - j.updatedAt < PREVIEW_RETRY_DEBOUNCE_MS) continue
      if (!isPreviewKind(j.id)) continue
      const source = previewSourceOf(j.sessionId, j.id)
      if (!source) continue
      const job = autoHostDeliveredPreview(j.sessionId, source)
      if (job) void job.catch((e) => console.warn('[previews] 自动重试失败：', (e as Error)?.message ?? String(e)))
    }
  } catch (e) {
    console.warn('[previews] retryFailedPreviews 异常：', (e as Error)?.message ?? String(e))
  }
}

/**
 * 预览登记后的通知（手机通道据此按需拉起内网 server，见 remote/web/phone.ts 的 wanted）。
 * previews 不反向 import phone：订阅方主动注册，避免 previews ↔ phone 循环依赖。
 */
const previewListeners = new Set<() => void>()

export function onPreviewsChanged(cb: () => void): () => void {
  previewListeners.add(cb)
  return () => previewListeners.delete(cb)
}

function notifyPreviewsChanged(): void {
  for (const cb of previewListeners) {
    try {
      cb()
    } catch {
      /* 单个订阅方出错不影响预览登记本身 */
    }
  }
}

export function registerPreviewsIpc(): void {
  ipcMain.handle('previews:ensure', (_e, sessionId: unknown, opts: unknown) => ensurePreview(sessionId, opts))
  ipcMain.handle('previews:list', (_e, sessionId: unknown) => listPreviews(sessionId))
}

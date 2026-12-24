import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { httpFetch } from '../../../http'
import { relayWsBase } from './relay'
import { mobileRoot } from './server'

/**
 * 手机网页自动同步（#157）：自建中转托管的手机页（`public/`）以前只在 `pnpm relay-node:deploy` 时更新，桌面端
 * 升级后不会跟着变。桌面端连上自建中转后比对构建指纹，不一致就把自带的手机页（out/mobile）推给中转。
 *
 * 中转侧端点与指纹算法见 `apps/relay-node/src/page.ts`，**两端必须一致**：
 *  · GET  /page/version            → `{ build }`（中转 public 目录的指纹，没有 index.html 时为 null）
 *  · PUT  /page/<桌面 id>           → 桌面密钥鉴权（`Authorization: Bearer <key>`），body 为 gzip 的
 *    `{ build, files: [{ path, data(base64) }] }`；200 `{ build }` / 400 校验失败 / 401·403 鉴权失败 / 409 并发 / 413 超限
 *
 * 指纹：每个文件算内容 sha256，按「相对路径（/ 分隔）+ '\0' + 内容哈希」排序后用 '\n' 连起来再整体 sha256，
 * 取前 16 位 hex；没有 index.html 时是 null（与中转的 `buildFingerprint` 逐字节同口径，改一边必须改另一边）。
 *
 * 同一个中转地址在本进程内成功推过一次就不再推（`pushed`）；失败不记，下次重连再试。不抛异常，失败只记日志。
 */

const VERSION_TIMEOUT_MS = 3_000
const PUT_TIMEOUT_MS = 15_000

export interface PageSyncTarget {
  /** 用户填的中转地址（`http(s)://host[/path]`；也接受 ws(s)://，按 relayWsBase 同一套规范化）。 */
  relayUrl: string
  deskId: string
  key: string
}

/**
 * 一次同步的结果：
 *  · same    = 中转上的手机页与本机一致，不用推；
 *  · pushed  = 已推上去；
 *  · skipped = 没东西可推（本机没有手机页）或本进程已为这个中转推过一次；
 *  · failed  = 任一步失败（原因已记日志）。
 */
export type PageSyncResult = 'same' | 'pushed' | 'skipped' | 'failed'

/** 本进程内已成功推过的中转地址（规范化后的基址）。 */
const pushed = new Set<string>()
/** pageBuild() 的进程内缓存：out/mobile 运行期不会变；undefined = 还没算过，null = 本机没有手机页。 */
let buildCache: string | null | undefined

/** 中转地址 → HTTP 基址（`http(s)://host[/path]`，无末尾斜杠）；不合法返回 null。 */
function httpBase(relayUrl: string): string | null {
  const ws = relayWsBase(relayUrl)
  return ws ? ws.replace(/^ws/, 'http') : null
}

/** 递归列出目录下所有文件（相对路径，用 `/` 分隔）。 */
function walk(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name
    if (ent.isDirectory()) out.push(...walk(join(dir, ent.name), rel))
    else if (ent.isFile()) out.push(rel)
  }
  return out
}

/**
 * 本机手机网页（out/mobile）的构建指纹（16 位 hex）；没有 index.html（开发模式 / 没构建手机页）时返回 null。
 * 结果进程内缓存。
 */
export function pageBuild(): string | null {
  if (buildCache !== undefined) return buildCache
  buildCache = fingerprintOf(mobileRoot())
  return buildCache
}

function fingerprintOf(root: string): string | null {
  try {
    if (!statSync(join(root, 'index.html')).isFile()) return null
    const files = walk(root)
    if (files.length === 0) return null
    const entries = files
      .map((rel) => `${rel}\0${createHash('sha256').update(readFileSync(join(root, rel))).digest('hex')}`)
      .sort()
    return createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

/** 读本机手机页全部文件（`{ path, data }`，data 为 base64），按路径排序后返回。 */
function readPageFiles(root: string): { path: string; data: string }[] {
  return walk(root)
    .sort()
    .map((rel) => ({ path: rel, data: readFileSync(join(root, rel)).toString('base64') }))
}

/**
 * 把本机手机页同步到自建中转（#157）。不抛异常：结果看返回值，失败原因已 `console.warn('[relay-page] ...')`。
 */
export async function syncRelayPage(target: PageSyncTarget): Promise<PageSyncResult> {
  const base = httpBase(target.relayUrl)
  if (!base) {
    console.warn('[relay-page] 中转地址无效，跳过手机页同步')
    return 'failed'
  }
  const build = pageBuild()
  if (!build) return 'skipped'
  if (pushed.has(base)) return 'skipped'
  try {
    const res = await httpFetch(`${base}/page/version`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(VERSION_TIMEOUT_MS)
    })
    if (!res.ok) {
      console.warn(`[relay-page] 读取中转手机页版本失败：HTTP ${res.status}`)
      return 'failed'
    }
    const data = (await res.json()) as { build?: unknown }
    const remote = typeof data?.build === 'string' ? data.build : null
    if (remote === build) return 'same'

    const body = gzipSync(Buffer.from(JSON.stringify({ build, files: readPageFiles(mobileRoot()) }), 'utf8'))
    const put = await httpFetch(`${base}/page/${encodeURIComponent(target.deskId)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${target.key}`,
        'content-type': 'application/json',
        'content-encoding': 'gzip'
      },
      body,
      signal: AbortSignal.timeout(PUT_TIMEOUT_MS)
    })
    if (!put.ok) {
      let detail = ''
      try {
        const err = (await put.json()) as { message?: unknown }
        if (typeof err?.message === 'string') detail = err.message
      } catch {
        /* 错误响应不是 JSON：只报状态码 */
      }
      console.warn(`[relay-page] 推送手机页失败：HTTP ${put.status}${detail ? `（${detail}）` : ''}`)
      return 'failed'
    }
    const out = (await put.json()) as { build?: unknown }
    if (out?.build !== build) {
      console.warn(`[relay-page] 中转回执的指纹与本地不一致（${String(out?.build)} ≠ ${build}）`)
      return 'failed'
    }
    pushed.add(base)
    return 'pushed'
  } catch (e) {
    console.warn(`[relay-page] 同步手机页失败：${(e as Error)?.message ?? e}`)
    return 'failed'
  }
}

/**
 * 路 1 本地检索（#106）：代码 + `AGENTS.md` + `notes/`，每次现扫现算、**不建索引**。
 *
 * ## 复用与边界
 *
 *  - 遍历沿用 `tools.ts` 的 `walkFiles` 异步生成器模式（`readdir` 异步、边走边产出、够数即停），
 *    不写同步递归——同步扫盘会卡住主进程事件循环，影响同进程其他会话与界面。
 *  - 跳目录直接用 `tools.ts` 的 `IGNORE_DIRS`（同一张表，不另列）；二进制探测用 `looksBinary`
 *    （读前 8000 字节找 NUL，不另写 1KB 口径）；符号链接 `dirent.isSymbolicLink()` 跳过。
 *  - 上限：总 8000 文件（到数即停，`gaps` 注明）/ 单文件 512 KB / top-k = 5。
 *  - 排除文件（不打开）：`.d.ts`、`.map`、`*.min.js`、常见二进制扩展名。
 *  - 匹配：文件名 + 行内容 `includes(q)`（`query.trim().toLowerCase()`，与 `board_search` 同款语义），
 *    每个文件记首处 `path:line`；`excerpt` 截前 160 字符（与 #100 的引用溯源核验一致）。
 *  - **只读**：不写任何文件。
 */
import { promises as fs } from 'fs'
import type { Dirent } from 'fs'
import { join } from 'path'
import { IGNORE_DIRS, looksBinary } from './tools'
import {
  PROJECT_DOC_MAX_DEPTH,
  PROJECT_DOC_NAME,
  loadProjectDocChain
} from './project-doc'

/** 总扫描文件上限。 */
export const LOCAL_MAX_FILES = 8000
/** 单文件大小上限（超过不打开）。 */
export const LOCAL_MAX_FILE_BYTES = 512 * 1024
/** 检索返回条数上限（top-k=5）。 */
export const LOCAL_TOP_K = 5
/** 摘录截断长度（与 #100 的引用溯源核验一致）。 */
export const LOCAL_EXCERPT_CHARS = 160
/** 并发读文件数（异步并发，不阻塞事件循环）。 */
const LOCAL_CONCURRENCY = 16

/** 按扩展名直接排除、不打开的文件（二进制 / 生成物）。 */
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.jar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.node', '.wasm', '.o', '.a', '.class', '.pyc', '.pyo',
  '.mp3', '.mp4', '.m4a', '.mov', '.avi', '.mkv', '.wav', '.ogg', '.flac', '.webm',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.sqlite', '.sqlite3', '.db'
])

/** 一条本地命中：`{ path, line, excerpt }`（`path` 是相对项目根的 posix 路径）。 */
export interface LocalHit {
  path: string
  line: number
  excerpt: string
}

export interface LocalSearchResult {
  hits: LocalHit[]
  /** 实际走进并计入上限的文件数。 */
  scanned: number
  /** 到了 `maxFiles` 上限被截断。 */
  truncated: boolean
  /** 缺口（未挂载工作区 / 查询为空 / 中途失败 / 只扫了前 N 个文件）。 */
  gaps: string[]
}

export interface LocalSearchOptions {
  topK?: number
  maxFiles?: number
  concurrency?: number
}

interface WalkState {
  count: number
  truncated: boolean
}

function clipExcerpt(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > LOCAL_EXCERPT_CHARS ? one.slice(0, LOCAL_EXCERPT_CHARS) + '…' : one
}

/** 文件是否按扩展名直接排除（不打开）：`.d.ts` / `.map` / `*.min.js` / 二进制扩展名。 */
export function isExcludedFile(relOrName: string): boolean {
  const name = (relOrName.slice(relOrName.lastIndexOf('/') + 1) || relOrName).toLowerCase()
  if (name.endsWith('.d.ts') || name.endsWith('.map') || name.endsWith('.min.js')) return true
  const dot = name.lastIndexOf('.')
  return dot >= 0 && BINARY_EXT.has(name.slice(dot))
}

/**
 * 读一个目录并按名字排序（遍历结果确定）；读不出来（不存在 / 无权限）返回 null，调用方直接返回。
 */
async function readDirSorted(dir: string): Promise<Dirent[] | null> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  } catch {
    return null
  }
}

/**
 * 逐个产出项目根下的文件（相对 posix 路径），沿用 `walkFiles` 的异步生成器模式：
 * 跳 `IGNORE_DIRS`、跳符号链接、按名字排序（结果确定）、到 `maxFiles` 即停并置 `truncated`。
 */
async function* walkLocal(
  root: string,
  maxFiles: number,
  state: WalkState
): AsyncGenerator<{ abs: string; rel: string }> {
  async function* walk(dir: string, rel: string): AsyncGenerator<{ abs: string; rel: string }> {
    const entries = await readDirSorted(dir)
    if (!entries) return
    for (const e of entries) {
      if (state.count >= maxFiles) {
        state.truncated = true
        return
      }
      if (e.isSymbolicLink()) continue
      const childAbs = join(dir, e.name)
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue
        yield* walk(childAbs, childRel)
      } else if (e.isFile()) {
        state.count++
        yield { abs: childAbs, rel: childRel }
      }
    }
  }
  yield* walk(root, '')
}

/** 读一个文件并找首处命中；排除 / 超大 / 二进制 / 读失败都返回 null。 */
async function matchFile(abs: string, rel: string, q: string): Promise<LocalHit | null> {
  if (isExcludedFile(rel)) return null
  let st
  try {
    st = await fs.lstat(abs)
  } catch {
    return null
  }
  if (!st.isFile() || st.isSymbolicLink()) return null
  if (st.size > LOCAL_MAX_FILE_BYTES) return null
  let buf: Buffer
  try {
    buf = await fs.readFile(abs)
  } catch {
    return null
  }
  if (looksBinary(buf)) return null
  const lines = buf.toString('utf8').split(/\r\n|\r|\n/)
  const name = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
  if (name.includes(q)) {
    const first = lines.findIndex((l) => l.trim())
    return {
      path: rel,
      line: first >= 0 ? first + 1 : 1,
      excerpt: clipExcerpt(first >= 0 ? lines[first] : name)
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(q)) {
      return { path: rel, line: i + 1, excerpt: clipExcerpt(lines[i]) }
    }
  }
  return null
}

/**
 * 路 1 本地检索：异步并发读文件、top-k 即停。
 * 未挂载工作区（`root = null`）→ 不扫，`gaps` 写「未挂载工作区，未跑本地检索」。
 */
export async function searchLocal(
  root: string | null,
  query: string,
  opts?: LocalSearchOptions
): Promise<LocalSearchResult> {
  const topK = opts?.topK ?? LOCAL_TOP_K
  const maxFiles = opts?.maxFiles ?? LOCAL_MAX_FILES
  const concurrency = Math.max(1, opts?.concurrency ?? LOCAL_CONCURRENCY)
  const q = (query ?? '').trim().toLowerCase()
  if (!root) return { hits: [], scanned: 0, truncated: false, gaps: ['未挂载工作区，未跑本地检索'] }
  if (!q) return { hits: [], scanned: 0, truncated: false, gaps: ['查询为空，未跑本地检索'] }

  const state: WalkState = { count: 0, truncated: false }
  const hits: LocalHit[] = []
  const gaps: string[] = []
  let batch: { abs: string; rel: string }[] = []

  const flush = async (): Promise<boolean> => {
    if (!batch.length) return false
    const cur = batch
    batch = []
    const results = await Promise.all(cur.map((f) => matchFile(f.abs, f.rel, q)))
    for (const r of results) {
      if (!r) continue
      hits.push(r)
      if (hits.length >= topK) return true
    }
    return false
  }

  let stop = false
  try {
    for await (const f of walkLocal(root, maxFiles, state)) {
      batch.push(f)
      if (batch.length >= concurrency) {
        stop = await flush()
        if (stop) break
      }
    }
  } catch (e) {
    gaps.push(`本地检索中途失败：${(e as Error)?.message ?? String(e)}`)
  }
  if (!stop && batch.length) await flush()
  if (state.truncated) gaps.push(`只扫了前 ${maxFiles} 个文件（目录太大，到上限即停）`)
  return { hits, scanned: state.count, truncated: state.truncated, gaps }
}

/**
 * `AGENTS.md` 与 `notes/` 的定点检索：读取范围**与 `loadProjectDocChain` 一致**
 * （同一批 `AGENTS.md` 文档、深度 ≤ `PROJECT_DOC_MAX_DEPTH`、跳过隐藏目录与 `IGNORE_DIRS`），不另起一套范围。
 * `notes/` 只读根下 `notes/` 子树（`archived/` 不特殊处理：命中照常给，由引用方自行判断）。
 */
export async function searchProjectDocs(
  root: string | null,
  query: string,
  topK = LOCAL_TOP_K
): Promise<LocalSearchResult> {
  const q = (query ?? '').trim().toLowerCase()
  if (!root) return { hits: [], scanned: 0, truncated: false, gaps: ['未挂载工作区，未跑本地检索'] }
  if (!q) return { hits: [], scanned: 0, truncated: false, gaps: [] }
  const hits: LocalHit[] = []
  let scanned = 0
  const seen = new Set<string>()
  const pushHit = (h: LocalHit): boolean => {
    const key = `${h.path}:${h.line}`
    if (seen.has(key)) return false
    seen.add(key)
    hits.push(h)
    return hits.length >= topK
  }

  /* AGENTS.md：直接走 loadProjectDocChain，范围与每轮注入完全一致 */
  const docs = loadProjectDocChain(root)
  for (const doc of docs) {
    scanned++
    const rel = doc.dir ? `${doc.dir}/${PROJECT_DOC_NAME}` : PROJECT_DOC_NAME
    const lines = doc.content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(q)) {
        if (pushHit({ path: rel, line: i + 1, excerpt: clipExcerpt(lines[i]) })) {
          return { hits, scanned, truncated: false, gaps: [] }
        }
        break
      }
    }
  }

  /* notes/：同一深度上限与隐藏目录规则（根下 notes 子树，逐层不超 PROJECT_DOC_MAX_DEPTH） */
  const notesRoot = join(root, 'notes')
  async function* walkNotes(
    dir: string,
    rel: string,
    depth: number
  ): AsyncGenerator<{ abs: string; rel: string }> {
    if (depth > PROJECT_DOC_MAX_DEPTH) return
    const entries = await readDirSorted(dir)
    if (!entries) return
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const childAbs = join(dir, e.name)
      const childRel = `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || IGNORE_DIRS.has(e.name)) continue
        yield* walkNotes(childAbs, childRel, depth + 1)
      } else if (e.isFile()) {
        yield { abs: childAbs, rel: childRel }
      }
    }
  }
  try {
    for await (const f of walkNotes(notesRoot, 'notes', 1)) {
      scanned++
      const h = await matchFile(f.abs, f.rel, q)
      if (h && pushHit(h)) break
    }
  } catch (e) {
    return {
      hits,
      scanned,
      truncated: false,
      gaps: [`notes/ 检索中途失败：${(e as Error)?.message ?? String(e)}`]
    }
  }
  return { hits, scanned, truncated: false, gaps: [] }
}

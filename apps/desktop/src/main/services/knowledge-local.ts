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
 *  - 匹配：把查询分词（ASCII 词去停用词 + 中文 bigram，见 `tokenizeQuery`），文件名 / 行内容命中任一词即算，
 *    按**命中词数**降序取前 top-k；`excerpt` 取首个命中行、截前 160 字符（与 #100 的引用溯源核验一致）。
 *    **不再整句 `substring`**：自然语言整句几乎命中 0（#205 / #207 的根因之一）。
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

/** 英文 / 常见虚词停用词（整句查询里大量噪声词，去掉后按实义词命中）。 */
const QUERY_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'as', 'by', 'at', 'is', 'are', 'was',
  'were', 'be', 'been', 'this', 'that', 'these', 'those', 'it', 'its', 'from', 'into', 'not', 'no', 'but', 'so',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'if', 'then', 'else', 'when', 'where', 'who',
  'what', 'which', 'how', 'why', 'i', 'we', 'you', 'they', 'he', 'she', 'my', 'our', 'your', 'there', 'here',
  'about', 'after', 'before', 'up', 'down', 'out', 'off', 'over', 'than'
])

/**
 * 查询分词（#205 / #207 治本）：整句 `substring` 命中≈0，改按词匹配。
 * - ASCII / 数字：按非字母数字切出单词，去停用词、去单字母（`the` / `a` 这类不参与命中）；
 * - 中文（CJK）：连续汉字切成 **bigram**（如「设置页新增模型」→ 设置 / 置页 / 页新 / 新增 / 增模 / 模型），
 *   单字保留。bigram 是中文无词典检索的常用切分，能显著提召回又不像单字那样噪声过大。
 * 返回去重后的词表；纯停用词 / 全太短的查询返回空数组（调用方据此判「无有效词」）。
 */
export function tokenizeQuery(query: string): string[] {
  const raw = (query ?? '').trim().toLowerCase()
  if (!raw) return []
  const tokens = new Set<string>()
  const re = /[a-z0-9_]+|[\u3400-\u9fff\uf900-\ufaff]+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    const run = m[0]
    if (/^[a-z0-9_]+$/.test(run)) {
      if (run.length >= 2 && !QUERY_STOPWORDS.has(run)) tokens.add(run)
    } else if (run.length === 1) {
      tokens.add(run)
    } else {
      for (let i = 0; i + 2 <= run.length; i++) tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens]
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

/**
 * 读一个文件并按**命中词数**打分（命中 0 返回 null）；排除 / 超大 / 二进制 / 读失败都返回 null。
 * 文件名命中与任一行命中都算该词命中；`excerpt` 取首个含命中词的行（只命中文件名时取首个非空行）。
 */
async function matchFile(
  abs: string,
  rel: string,
  tokens: string[]
): Promise<{ hit: LocalHit; score: number } | null> {
  if (!tokens.length) return null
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
  const lowerLines = lines.map((l) => l.toLowerCase())
  const name = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
  let score = 0
  let firstMatchLine = -1
  for (const t of tokens) {
    let matched = name.includes(t)
    if (!matched) {
      for (let i = 0; i < lowerLines.length; i++) {
        if (lowerLines[i].includes(t)) {
          matched = true
          if (firstMatchLine < 0) firstMatchLine = i
          break
        }
      }
    }
    if (matched) score++
  }
  if (score === 0) return null
  let line: number
  let excerpt: string
  if (firstMatchLine >= 0) {
    line = firstMatchLine + 1
    excerpt = clipExcerpt(lines[firstMatchLine])
  } else {
    const fi = lines.findIndex((l) => l.trim())
    line = fi >= 0 ? fi + 1 : 1
    excerpt = clipExcerpt(fi >= 0 ? lines[fi] : name)
  }
  return { hit: { path: rel, line, excerpt }, score }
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
  const raw = (query ?? '').trim()
  if (!root) return { hits: [], scanned: 0, truncated: false, gaps: ['未挂载工作区，未跑本地检索'] }
  if (!raw) return { hits: [], scanned: 0, truncated: false, gaps: ['查询为空，未跑本地检索'] }
  const tokens = tokenizeQuery(raw)
  if (!tokens.length) return { hits: [], scanned: 0, truncated: false, gaps: ['查询没有有效词（都是停用词 / 太短），未跑本地检索'] }

  const state: WalkState = { count: 0, truncated: false }
  const candidates: { hit: LocalHit; score: number }[] = []
  const gaps: string[] = []
  let batch: { abs: string; rel: string }[] = []

  const flush = async (): Promise<void> => {
    if (!batch.length) return
    const cur = batch
    batch = []
    const results = await Promise.all(cur.map((f) => matchFile(f.abs, f.rel, tokens)))
    for (const r of results) if (r) candidates.push(r)
  }

  try {
    for await (const f of walkLocal(root, maxFiles, state)) {
      batch.push(f)
      if (batch.length >= concurrency) await flush()
    }
  } catch (e) {
    gaps.push(`本地检索中途失败：${(e as Error)?.message ?? String(e)}`)
  }
  if (batch.length) await flush()
  if (state.truncated) gaps.push(`只扫了前 ${maxFiles} 个文件（目录太大，到上限即停）`)
  /* 按命中词数降序（同分按路径升序，结果确定），取前 topK——命中越多越相关，不再「遍历到哪是哪」。 */
  const hits = candidates
    .sort((a, b) => b.score - a.score || (a.hit.path < b.hit.path ? -1 : a.hit.path > b.hit.path ? 1 : 0))
    .slice(0, topK)
    .map((c) => c.hit)
  return { hits, scanned: state.count, truncated: state.truncated, gaps }
}

/**
 * `AGENTS.md` 与 `notes/` 的定点检索：读取范围**与 `loadProjectDocChain` 一致**
 * （同一批 `AGENTS.md` 文档、深度 ≤ `PROJECT_DOC_MAX_DEPTH`、跳过隐藏目录与 `IGNORE_DIRS`），不另起一套范围。
 * `notes/` 是可选来源：项目里没有这个目录就跳过（有的话只读根下 `notes/` 子树，`archived/` 不特殊处理：命中照常给，由引用方自行判断）。
 */
export async function searchProjectDocs(
  root: string | null,
  query: string,
  topK = LOCAL_TOP_K
): Promise<LocalSearchResult> {
  const raw = (query ?? '').trim()
  if (!root) return { hits: [], scanned: 0, truncated: false, gaps: ['未挂载工作区，未跑本地检索'] }
  if (!raw) return { hits: [], scanned: 0, truncated: false, gaps: [] }
  const tokens = tokenizeQuery(raw)
  if (!tokens.length) return { hits: [], scanned: 0, truncated: false, gaps: [] }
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
      const low = lines[i].toLowerCase()
      if (tokens.some((t) => low.includes(t))) {
        if (pushHit({ path: rel, line: i + 1, excerpt: clipExcerpt(lines[i]) })) {
          return { hits, scanned, truncated: false, gaps: [] }
        }
        break
      }
    }
  }

  /* notes/：项目里若有 notes/ 目录才读（同一深度上限与隐藏目录规则，逐层不超 PROJECT_DOC_MAX_DEPTH） */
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
      const h = await matchFile(f.abs, f.rel, tokens)
      if (h && pushHit(h.hit)) break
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

/**
 * 引用溯源登记表（#100 引用溯源核验的数据源）：只记**本会话里真实工具调用成功返回过的**
 * 「文件 + 行区间 / 网址 + 抓取时刻」。
 *
 * 为什么要它：简报（`knowledge_brief`）里的 `path:line` 与 URL 若是模型凭记忆写的，就是编的出处。
 * 校验器拿这张表核对「这个文件这几行，本会话真的读过吗」——没读过就不认。
 *
 * 生命周期：**只在进程内存**（`Map<sessionId, ProvEntry[]>`），不落盘——重启后本会话的旧工具
 * 调用不算数（校验本来就是针对本轮的）。删会话时由 `chat-store.deleteSession` 调 `clearProvenance`。
 *
 * 登记点：`agent-loop.ts` 的 `runGatedTool` 末尾（所有工具结果都经那里）；简报自身的引用由
 * `runKnowledgeBrief` 调 `noteBriefRefs` 补记（简报里既有 reuse 的 `path:line`，也有 citations 的 URL）。
 */

import { isAbsolute, resolve } from 'node:path'

/** 一次成功工具返回覆盖到的文件行区间（`end < 0` = 整份文件，来自 glob 这类只确认存在的调用）。 */
export interface ProvPathEntry {
  kind: 'path'
  path: string
  start: number
  end: number
  source: string
}

/** 一次成功抓取过的网址（`web_fetch` / 联网调研的 extract 结果）。 */
export interface ProvUrlEntry {
  kind: 'url'
  url: string
  fetchedAt: number
  source: string
}

export type ProvEntry = ProvPathEntry | ProvUrlEntry

/** 单个会话最多留多少条登记：超了丢最早的（长会话里防止无限增长）。 */
const MAX_ENTRIES = 4000

const table = new Map<string, ProvEntry[]>()

function keyOf(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 比较用的路径键（`resolve` + Windows 大小写不敏感）。 */
export function absKey(p: string): string {
  return keyOf(p)
}

/** 相对路径按给定根解析（绝对路径原样 `resolve`）。 */
export function resolveRefPath(root: string | null, p: string): string {
  return isAbsolute(p) || !root ? resolve(p) : resolve(root, p)
}

function urlKey(u: string): string {
  return u.trim().replace(/\/+$/, '')
}

export function clearProvenance(sessionId: string): void {
  table.delete(sessionId)
}

export function getProvenance(sessionId: string): ProvEntry[] {
  return table.get(sessionId) ?? []
}

function push(sessionId: string, entry: ProvEntry): void {
  const list = table.get(sessionId) ?? []
  list.push(entry)
  if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES)
  table.set(sessionId, list)
}

function resolveAgainst(baseDir: string | null, p: string): string {
  if (isAbsolute(p) || !baseDir) return resolve(p)
  return resolve(baseDir, p)
}

/**
 * 登记一次成功的工具返回。只认能证明「读过什么」的工具（read_file / grep / glob / web_fetch），
 * 其余工具（写文件、命令执行等）不登记——它们不能当引用出处。
 *
 * 返回是否记了东西（调用方/判据可用来确认登记点生效）。
 */
export function noteProvenance(
  sessionId: string | undefined,
  toolName: string,
  args: unknown,
  res: { content: string; isError?: boolean },
  baseDir: string | null
): boolean {
  if (!sessionId || res.isError) return false
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  if (toolName === 'read_file') {
    const p = typeof a.path === 'string' ? a.path.trim() : ''
    if (!p) return false
    let first = 0
    let last = 0
    for (const line of res.content.split(/\r?\n/)) {
      const m = /^\s*(\d+)\t/.exec(line)
      if (!m) continue
      const n = Number(m[1])
      if (!first) first = n
      last = n
    }
    if (!first || !last) return false
    push(sessionId, { kind: 'path', path: resolveAgainst(baseDir, p), start: first, end: last, source: toolName })
    return true
  }
  if (toolName === 'grep') {
    let any = false
    for (const line of res.content.split(/\r?\n/)) {
      /* 命中行格式：`<相对项目根的路径或绝对路径>:<行号>: <内容>`（见 tools.ts 的 grep 处理器）。 */
      const m = /^(.+?):(\d+): /.exec(line)
      if (!m) continue
      const p = m[1]
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) continue
      const n = Number(m[2])
      push(sessionId, { kind: 'path', path: resolveAgainst(baseDir, p), start: n, end: n, source: toolName })
      any = true
    }
    return any
  }
  if (toolName === 'glob') {
    let any = false
    for (const raw of res.content.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('…') || line.startsWith('（')) continue
      push(sessionId, { kind: 'path', path: resolveAgainst(baseDir, line), start: 1, end: -1, source: toolName })
      any = true
    }
    return any
  }
  if (toolName === 'web_fetch') {
    const url = typeof a.url === 'string' ? a.url.trim() : ''
    if (!url) return false
    push(sessionId, { kind: 'url', url: urlKey(url), fetchedAt: Date.now(), source: toolName })
    return true
  }
  return false
}

/** 简报里的 `path:line` 引用 → 登记（简报自己写出来的引用也算「读过」，但它须先在 `reuse`/`baseline` 里）。 */
export function noteBriefRefs(
  sessionId: string | undefined,
  refs: Array<{ ref?: string; fetchedAt?: number }>,
  baseDir: string | null
): void {
  if (!sessionId) return
  for (const r of refs) {
    const ref = typeof r.ref === 'string' ? r.ref.trim() : ''
    if (!ref) continue
    if (/^https?:\/\//i.test(ref)) {
      push(sessionId, { kind: 'url', url: urlKey(ref), fetchedAt: r.fetchedAt ?? Date.now(), source: 'brief' })
      continue
    }
    const m = /^(.+):(\d+)$/.exec(ref)
    if (!m) continue
    const p = m[1]
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) continue
    const n = Number(m[2])
    if (!n) continue
    push(sessionId, { kind: 'path', path: resolveAgainst(baseDir, p), start: n, end: n, source: 'brief' })
  }
}

/** 本会话是否真的读过该文件的这一行（read_file 的行区间 / grep 的命中行 / glob 确认存在）。 */
export function provenanceCovers(prov: ProvEntry[], absPath: string, line: number): boolean {
  const k = keyOf(absPath)
  for (const e of prov) {
    if (e.kind !== 'path') continue
    if (keyOf(e.path) !== k) continue
    if (e.end < 0) return true
    if (line >= e.start && line <= e.end) return true
  }
  return false
}

/** 本会话是否真的抓取过这个网址（web_fetch / 简报 citations）。 */
export function provenanceHasUrl(prov: ProvEntry[], url: string): boolean {
  const k = urlKey(url)
  for (const e of prov) {
    if (e.kind === 'url' && e.url === k) return true
  }
  return false
}

/** 按会话取溯源表的 `provenanceCovers`（写前拦截用）。 */
export function sessionCovers(sessionId: string, absPath: string, line: number): boolean {
  return provenanceCovers(getProvenance(sessionId), absPath, line)
}

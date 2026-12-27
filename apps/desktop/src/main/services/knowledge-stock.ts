/**
 * 存量知识（路 2）的只读来源（#106）：结项稳定知识、长期记忆，以及**项目里若有** `notes/implemented` 目录时的决策记录。
 *
 * ## 三条来源都是「现读」，不建副本、不建索引
 *
 *  - **结项稳定知识**：`allCards()` 现读 `card.closeout.stable1/stable2`（含已结项卡，按 `seq` 升序），
 *    拆条走 `shared/board-protocol.ts` 的 `closeoutItems()`（全仓唯一口径）。不另抄一份到 `items.json`：
 *    抄了就会和卡上的结项内容漂移。
 *  - **`notes/implemented`**：按 `##` 小节切（一个小节 = 一条可引用的决策记录），指针是
 *    `notes/implemented/<file>:<小节标题行号>`。`archived/` 是冻结快照、`proposed/` 还没落地，
 *    都不进——一期只读 `implemented/`。
 *  - **记忆**：只读 `readMemories`（三态，读不出来记进 `gaps`）与 `listMemories`，**一个字节都不写**。
 *    命中 / 采纳记在知识条目自己的 `usage` 上，不动记忆字段。
 *
 * 来源里只有「结项 / notes / 记忆」三类；仓内代码走 `knowledge-local.ts` 的路 1，不在这里。
 */
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { closeoutItems } from '../../shared/board-protocol'
import { allCards } from './board-store'
import { readMemories } from './memory-read'
import { GLOBAL_SCOPE, listMemories } from './memory'

export type StockKind = 'closeout-stable' | 'notes-implemented' | 'memory'

/** 一条可检索的存量知识（已展开，不是原始文件）。 */
export interface StockEntry {
  kind: StockKind
  title: string
  body: string
  /** 引用指针：`#N` / `notes/implemented/x.md:12` / `memory:<id>`。 */
  pointer: string
  cardId?: string
  seq?: number
  memoryId?: string
  /** 附加匹配文本（卡标题 / 文件名）。 */
  extra?: string
  /** notes 来源：文件与标题行号（供按行定位）。 */
  file?: string
  line?: number
}

/** 一条检索命中（给 `knowledge_search` / 简报 `reuse` 用）。 */
export interface StockHit {
  kind: StockKind
  title: string
  excerpt: string
  pointer: string
  cardId?: string
  seq?: number
  memoryId?: string
}

export interface StockSearchResult {
  hits: StockHit[]
  gaps: string[]
}

const EXCERPT_CHARS = 160

function excerptOf(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > EXCERPT_CHARS ? one.slice(0, EXCERPT_CHARS) + '…' : one
}

/**
 * 结项卡上的稳定知识（`closeout.stable1` / `stable2`），`allCards()` 现读（含已结项）。
 * 用 `allCards()` 而不是 `listCards()`：后者不含已结项卡，而稳定知识恰恰来自已结项卡。
 */
export function closeoutEntries(): StockEntry[] {
  const out: StockEntry[] = []
  for (const card of allCards()) {
    const co = card.closeout
    if (!co) continue
    const stable = [...closeoutItems(co.stable1), ...closeoutItems(co.stable2)]
    for (const text of stable) {
      out.push({
        kind: 'closeout-stable',
        title: `#${card.seq} 稳定知识`,
        body: text,
        pointer: `#${card.seq}`,
        cardId: card.id,
        seq: card.seq,
        extra: card.title
      })
    }
  }
  return out
}

/**
 * 项目 `notes/implemented/*.md` 按 `##` 小节切（可选来源：项目里没有这个目录就跳过，不算缺口）。
 * 返回 `entries` 与 `gaps`（目录不存在不算缺口——新仓库可能还没有 notes；读单个文件失败记缺口）。
 */
export function notesImplementedEntries(root: string | null): { entries: StockEntry[]; gaps: string[] } {
  const gaps: string[] = []
  if (!root) return { entries: [], gaps }
  const dir = join(root, 'notes', 'implemented')
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith('.md'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      gaps.push(`读不到 notes/implemented 目录：${(e as Error)?.message ?? String(e)}`)
    }
    return { entries: [], gaps }
  }
  const entries: StockEntry[] = []
  for (const name of names) {
    let raw: string
    try {
      raw = readFileSync(join(dir, name), 'utf8')
    } catch (e) {
      gaps.push(`读不到 notes/implemented/${name}：${(e as Error)?.message ?? String(e)}`)
      continue
    }
    const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
    const rel = `notes/implemented/${name}`
    let curTitle: string | null = null
    let curLine = 0
    let buf: string[] = []
    const flush = (): void => {
      if (curTitle === null) return
      const body = buf.join('\n').trim()
      if (!body) return
      entries.push({
        kind: 'notes-implemented',
        title: curTitle,
        body,
        pointer: `${rel}:${curLine}`,
        extra: rel,
        file: rel,
        line: curLine
      })
    }
    for (let i = 0; i < lines.length; i++) {
      const m = /^##\s+(.+?)\s*$/.exec(lines[i])
      if (m) {
        flush()
        curTitle = m[1]
        curLine = i + 1
        buf = []
        continue
      }
      if (/^#\s+/.test(lines[i])) {
        /* 一级标题（文档名）不属于任何小节：先收掉上一节 */
        flush()
        curTitle = null
        curLine = 0
        buf = []
        continue
      }
      if (curTitle !== null) buf.push(lines[i])
    }
    flush()
  }
  return { entries, gaps }
}

/**
 * 长期记忆（只读）：全局 + 角色（给了 `personaId` 时）+ 项目（给了 `root` 时）。
 * 三个作用域都走三态读：`unreadable` 记进 `gaps`，绝不当成「没有记忆」静默吞掉。
 */
export function memoryEntries(
  root: string | null,
  personaId?: string
): { entries: StockEntry[]; gaps: string[] } {
  const gaps: string[] = []
  const entries: StockEntry[] = []
  const push = (e: { id: string; title: string; body: string }): void => {
    entries.push({
      kind: 'memory',
      title: e.title,
      body: e.body,
      pointer: `memory:${e.id}`,
      memoryId: e.id
    })
  }
  const globalRead = readMemories(GLOBAL_SCOPE)
  if (globalRead.kind === 'unreadable') {
    gaps.push(`全局记忆文件读不出来（${globalRead.error}），未检索全局记忆`)
  } else {
    for (const e of globalRead.entries) push(e)
  }
  if (personaId) {
    const roleRead = readMemories({ kind: 'role', personaId })
    if (roleRead.kind === 'unreadable') {
      gaps.push(`角色记忆文件读不出来（${roleRead.error}），未检索角色记忆`)
    } else {
      for (const e of roleRead.entries) push(e)
    }
  }
  if (root) {
    const projectRead = readMemories({ kind: 'project', root })
    if (projectRead.kind === 'unreadable') {
      gaps.push(`项目记忆文件读不出来（${projectRead.error}），未检索项目记忆`)
    } else {
      for (const e of projectRead.entries) push(e)
    }
  } else {
    /* 没有工作区时项目记忆无从谈起：不算缺口，只列一句说明在 gaps 之外（不打扰简报） */
    void listMemories
  }
  return { entries, gaps }
}

/** 合并三路存量来源（现读）。 */
export function allStockEntries(opts: { root: string | null; personaId?: string }): {
  entries: StockEntry[]
  gaps: string[]
} {
  const notes = notesImplementedEntries(opts.root)
  const mem = memoryEntries(opts.root, opts.personaId)
  return {
    entries: [...closeoutEntries(), ...notes.entries, ...mem.entries],
    gaps: [...notes.gaps, ...mem.gaps]
  }
}

/**
 * 存量知识检索：对标题 / 正文 / 附加文本做词面子串匹配（`includes`，与 `board_search` 同款语义），
 * 按固定顺序（结项 → notes → 记忆）取前 `topK` 条。不写盘。
 */
export function searchStock(
  query: string,
  opts: { root: string | null; personaId?: string; topK?: number }
): StockSearchResult {
  const topK = opts.topK ?? 5
  const q = query.trim().toLowerCase()
  const { entries, gaps } = allStockEntries(opts)
  if (!q) return { hits: [], gaps }
  const hits: StockHit[] = []
  for (const e of entries) {
    const hay = `${e.title}\n${e.body}\n${e.extra ?? ''}`.toLowerCase()
    if (!hay.includes(q)) continue
    hits.push({
      kind: e.kind,
      title: e.title,
      excerpt: excerptOf(e.body),
      pointer: e.pointer,
      ...(e.cardId ? { cardId: e.cardId } : {}),
      ...(e.seq !== undefined ? { seq: e.seq } : {}),
      ...(e.memoryId ? { memoryId: e.memoryId } : {})
    })
    if (hits.length >= topK) break
  }
  return { hits, gaps }
}

/**
 * 按指针取一条存量知识（`knowledge_get` 的指针入参）：
 * `#N` → 结项稳定知识；`memory:<id>` → 记忆条目；`notes/implemented/<file>:<line>` → 该行所在小节。
 */
export function getStockByPointer(
  pointer: string,
  opts: { root: string | null; personaId?: string }
): StockEntry | null {
  const p = pointer.trim()
  if (!p) return null
  if (p.startsWith('#')) {
    return closeoutEntries().find((e) => e.pointer === p) ?? null
  }
  if (p.startsWith('memory:')) {
    const id = p.slice('memory:'.length)
    return memoryEntries(opts.root, opts.personaId).entries.find((e) => e.memoryId === id) ?? null
  }
  const m = /^(notes\/implemented\/[^:]+):(\d+)$/.exec(p)
  if (m) {
    const file = m[1]
    const line = Number(m[2])
    const { entries } = notesImplementedEntries(opts.root)
    const inFile = entries.filter((e) => e.file === file)
    if (!inFile.length) return null
    /* 取「标题行号 ≤ 请求行号」的最近一节（点在正文中间也能定位到那一节） */
    let pick: StockEntry | null = null
    for (const e of inFile) {
      if ((e.line ?? 0) <= line && (!pick || (e.line ?? 0) > (pick.line ?? 0))) pick = e
    }
    return pick ?? inFile[0]
  }
  return null
}

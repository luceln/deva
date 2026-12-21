/**
 * 知识模块的存储层与领域函数（#106）。
 *
 * ## 存哪、怎么读写
 *
 * `~/.deva-plus/knowledge/items.json`（`config.ts` 的 `getDevaHome()`），整文件读写——一期条目数在几百级。
 *
 *  - **原子写**：`writeFileAtomic`（`atomic-write.ts`）。`main/services/AGENTS.md`：新代码不许再手写
 *    tmp + rename，这里也不另起一套。
 *  - **读分三态**（照 `memory-read.ts` 的 `MemoryRead`）：`absent`（文件不存在 = 空库，可写）/ `ok` /
 *    `unreadable`（读不出 / 半截 JSON / 结构异常）。**`unreadable` 时拒绝一切写**——不能拿空库覆盖
 *    整份文件，那会把用户全部知识抹掉。
 *  - **写带版本校验**（乐观锁）：`updateKnowledge` / `commitKnowledgeWrite` 收到 `expectedVersion`
 *    时与当前条目 `version` 比对，不等就回 `stale`、不覆盖。`usage`（命中计数）**不涨 `version`**：
 *    一次检索就作废别人正在等的写确认是误伤。
 *  - **取代链**（照 `notes/AGENTS.md` 的完全取代）：`supersedes` / `supersededBy` 双向一致、同一次写
 *    同时落；被取代的旧条目 `verified = 'superseded'`。
 *
 * ## 与 `memory.ts` 的边界
 *
 * **不 import `writeMemory`**，一个字节都不改记忆文件；记忆只是 `knowledge-stock.ts` 的只读来源。
 * 检索命中记在知识条目自己的 `usage { hits, adopted, lastHitAt }` 上。
 */
import { mkdirSync, readFileSync } from 'fs'
import { randomBytes } from 'crypto'
import { join } from 'path'
import type { KnowledgeSourceKind, KnowledgeSourceRef } from '../../shared/chat-protocol'
import { writeFileAtomic } from './atomic-write'
import { getConfig, getDevaHome } from './config'

/** 标题 / 正文字数上限（与长期记忆同档：一句话标题 + 一段正文）。 */
export const KNOWLEDGE_TITLE_MAX = 60
export const KNOWLEDGE_BODY_MAX = 1500
/** 写入后多少天进入「待复审」（`reviewAt < now` 时简报里标「待复审」）。 */
export const KNOWLEDGE_REVIEW_DAYS = 30
/** 检索默认返回条数（top-k=5，有 CodeRAG-Bench 数据支撑，见实施落点 §2.3）。 */
export const KNOWLEDGE_TOP_K = 5
const DAY_MS = 86_400_000

/** 知识库目录（`~/.deva-plus/knowledge`）。 */
export function knowledgeDir(): string {
  return join(getDevaHome(), 'knowledge')
}

/** 知识条目文件（`~/.deva-plus/knowledge/items.json`）。 */
export function knowledgeFile(): string {
  return join(knowledgeDir(), 'items.json')
}

/** 条目核验状态：`stable` = 有效；`superseded` = 已被更新的条目取代（不再出现在检索与简报里）。 */
export type KnowledgeVerified = 'stable' | 'superseded'

/** 使用反馈：`hits` 在 `knowledge_brief` 结束时合并写一次（不每条命中写一次盘）。 */
export interface KnowledgeUsage {
  hits: number
  adopted: number
  lastHitAt: number | null
}

export interface KnowledgeItem {
  /** `k_` + 8 位十六进制。 */
  id: string
  title: string
  body: string
  source: KnowledgeSourceRef
  verified: KnowledgeVerified
  tags: string[]
  createdAt: number
  updatedAt: number
  /** 复审日（毫秒时间戳）；`< now` 即「待复审」。 */
  reviewAt: number
  /** 取代链：本条取代了哪条旧条目（无则 null）。 */
  supersedes: string | null
  /** 取代链：本条被哪条新条目取代（无则 null）。 */
  supersededBy: string | null
  /** 乐观锁版本号：每次内容写入 +1。 */
  version: number
  usage: KnowledgeUsage
}

/** 磁盘文件形状（`version: 1`）。 */
export interface KnowledgeFile {
  version: 1
  items: KnowledgeItem[]
}

/** 三态读结果（同 `memory-read.ts` 的 `MemoryRead`）。 */
export type KnowledgeRead =
  | { kind: 'absent'; items: KnowledgeItem[] }
  | { kind: 'ok'; items: KnowledgeItem[] }
  | { kind: 'unreadable'; error: string }

const SOURCE_KINDS: ReadonlySet<string> = new Set([
  'closeout-stable',
  'notes-implemented',
  'memory',
  'network',
  'manual'
])

/** 写入结果：失败带原因码，供工具层 / 确认卡映射成回执（`stale` 要转成「已过期」）。 */
export type KnowledgeWriteResult =
  | { ok: true; item: KnowledgeItem }
  | {
      ok: false
      reason: 'invalid' | 'unreadable' | 'stale' | 'not-found' | 'write-failed'
      message: string
    }

export interface KnowledgeInput {
  title: string
  body: string
  tags?: string[]
  source?: KnowledgeSourceRef
  /** 取代哪条旧条目（完全取代：旧条目 `verified = 'superseded'`、双向链接）。 */
  supersedes?: string
}

/**
 * 知识模块总开关：`config.json` 的 `knowledge.enabled === false` 即关闭（缺省开）。
 * 关闭时不跑任何检索、不弹确认卡，`knowledge_*` 工具回一句「已关闭」，原有行为不变。
 */
export function knowledgeEnabled(): boolean {
  try {
    const k = getConfig().knowledge
    if (k && typeof k === 'object' && (k as { enabled?: unknown }).enabled === false) return false
  } catch {
    /* 配置读不出来按默认开（关掉开关是显式动作，不能因为读配置失败悄悄关闭） */
  }
  return true
}

// ── 解析 / 校验 ──────────────────────────────────────────────────────────────

function parseSource(v: unknown): KnowledgeSourceRef | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.kind !== 'string' || !SOURCE_KINDS.has(o.kind)) return null
  const out: KnowledgeSourceRef = { kind: o.kind as KnowledgeSourceKind }
  if (typeof o.cardId === 'string' && o.cardId) out.cardId = o.cardId
  if (typeof o.seq === 'number' && Number.isFinite(o.seq)) out.seq = o.seq
  if (typeof o.pointer === 'string') out.pointer = o.pointer
  else if (o.pointer === null) out.pointer = null
  if (typeof o.memoryId === 'string' && o.memoryId) out.memoryId = o.memoryId
  return out
}

function parseItem(v: unknown): KnowledgeItem | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id.startsWith('k_')) return null
  if (typeof o.title !== 'string' || typeof o.body !== 'string') return null
  const source = parseSource(o.source)
  if (!source) return null
  if (o.verified !== 'stable' && o.verified !== 'superseded') return null
  if (typeof o.version !== 'number' || !Number.isFinite(o.version)) return null
  const num = (v2: unknown, d: number): number => (typeof v2 === 'number' && Number.isFinite(v2) ? v2 : d)
  const usageRaw =
    o.usage && typeof o.usage === 'object' ? (o.usage as Record<string, unknown>) : {}
  return {
    id: o.id,
    title: o.title,
    body: o.body,
    source,
    verified: o.verified,
    tags: Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === 'string') : [],
    createdAt: num(o.createdAt, 0),
    updatedAt: num(o.updatedAt, 0),
    reviewAt: num(o.reviewAt, 0),
    supersedes: typeof o.supersedes === 'string' ? o.supersedes : null,
    supersededBy: typeof o.supersededBy === 'string' ? o.supersededBy : null,
    version: o.version,
    usage: {
      hits: num(usageRaw.hits, 0),
      adopted: num(usageRaw.adopted, 0),
      lastHitAt: typeof usageRaw.lastHitAt === 'number' ? usageRaw.lastHitAt : null
    }
  }
}

/** 读知识库（三态）。文件不存在 = `absent`；读不出 / 解析失败 / 结构异常 = `unreadable`。 */
export function readKnowledge(): KnowledgeRead {
  const file = knowledgeFile()
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'absent', items: [] }
    return { kind: 'unreadable', error: (e as Error)?.message ?? String(e) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    return { kind: 'unreadable', error: `知识库文件解析失败：${(e as Error)?.message ?? String(e)}` }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { items?: unknown }).items)) {
    return { kind: 'unreadable', error: '知识库文件结构异常（items 不是数组）' }
  }
  const rawItems = (parsed as { items: unknown[] }).items
  const items: KnowledgeItem[] = []
  for (let i = 0; i < rawItems.length; i++) {
    const item = parseItem(rawItems[i])
    if (!item) {
      return { kind: 'unreadable', error: `知识库文件结构异常（第 ${i + 1} 条不是合法的知识条目）` }
    }
    items.push(item)
  }
  return { kind: 'ok', items }
}

/**
 * 整文件原子写。**写前先读三态**：`unreadable` 时拒绝写入（不能拿一份新数组覆盖掉读不出来的旧文件）。
 */
export function writeKnowledge(items: KnowledgeItem[]): { ok: true } | { ok: false; error: string } {
  const state = readKnowledge()
  if (state.kind === 'unreadable') {
    return { ok: false, error: `知识库文件读不出来（${state.error}），为免覆盖已拒绝写入` }
  }
  try {
    mkdirSync(knowledgeDir(), { recursive: true })
    writeFileAtomic(knowledgeFile(), JSON.stringify({ version: 1, items } satisfies KnowledgeFile, null, 2))
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `写入知识库失败：${(e as Error)?.message ?? String(e)}` }
  }
}

/**
 * 写入口统一先过这一关：读三态，`unreadable` 就回拒绝结果（不能拿一份新数组覆盖掉读不出来的旧文件）。
 * 可读时把条目交回调用方（要不要拷一份由调用方定）。
 */
function readKnowledgeOrReject(): { items: KnowledgeItem[] } | { reject: KnowledgeWriteResult } {
  const state = readKnowledge()
  if (state.kind === 'unreadable') {
    return {
      reject: {
        ok: false,
        reason: 'unreadable',
        message: `知识库文件读不出来（${state.error}），为免覆盖已拒绝写入`
      }
    }
  }
  return { items: state.items }
}

/** 条目数组里按 id 找下标（找不到 -1）。 */
function indexOfEntry(items: readonly KnowledgeItem[], id: string): number {
  return items.findIndex((i) => i.id === id)
}

/**
 * 「按 id 改一条」的写入口（`updateKnowledge` / `markReviewed`）统一先过这一关：读库 + 定位条目。
 * 读不出来或找不到条目都直接回拒绝结果；可写时给出条目副本与下标（副本由调用方改完整体写回）。
 */
function entryForWrite(
  id: string
): { items: KnowledgeItem[]; idx: number; cur: KnowledgeItem } | { reject: KnowledgeWriteResult } {
  const r = readKnowledgeOrReject()
  if ('reject' in r) return r
  const items = [...r.items]
  const idx = indexOfEntry(items, id)
  if (idx < 0) return { reject: { ok: false, reason: 'not-found', message: `知识条目 ${id} 不存在` } }
  return { items, idx, cur: items[idx] }
}

/** 校验来源指针是否规范（不同 kind 要求不同的定位项）。返回 null = 合法。 */
export function validateSource(source: KnowledgeSourceRef): string | null {
  if (!SOURCE_KINDS.has(source.kind)) return `来源 kind 不合法：${String(source.kind)}`
  if (source.kind === 'closeout-stable' && !source.cardId && typeof source.seq !== 'number')
    return '来源 closeout-stable 需要 cardId 或 seq'
  if (source.kind === 'notes-implemented' && !(source.pointer ?? '').trim())
    return '来源 notes-implemented 需要 pointer（path:line）'
  if (source.kind === 'memory' && !source.memoryId) return '来源 memory 需要 memoryId'
  if (source.kind === 'network' && !/^https?:\/\//i.test(source.pointer ?? ''))
    return '来源 network 需要 pointer 为 http(s) URL'
  return null
}

/** 校验一条知识入参（标题 / 正文长度与必填、来源规范）。返回错误列表（空 = 合法）。 */
export function validateKnowledgeInput(input: KnowledgeInput): string[] {
  const errs: string[] = []
  const title = (input.title ?? '').trim()
  if (!title) errs.push('标题不能为空')
  else if (title.length > KNOWLEDGE_TITLE_MAX)
    errs.push(`标题超过 ${KNOWLEDGE_TITLE_MAX} 字（当前 ${title.length} 字）`)
  const body = (input.body ?? '').trim()
  if (!body) errs.push('正文不能为空')
  else if (body.length > KNOWLEDGE_BODY_MAX)
    errs.push(`正文超过 ${KNOWLEDGE_BODY_MAX} 字（当前 ${body.length} 字）`)
  if (input.source) {
    const se = validateSource(input.source)
    if (se) errs.push(se)
  }
  return errs
}

function normalizeTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return []
  const out: string[] = []
  for (const t of tags) {
    const s = typeof t === 'string' ? t.trim() : ''
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

function newKnowledgeId(items: KnowledgeItem[]): string {
  const taken = new Set(items.map((i) => i.id))
  let id = ''
  do id = `k_${randomBytes(4).toString('hex')}`
  while (taken.has(id))
  return id
}

// ── 增删改查 ─────────────────────────────────────────────────────────────────

/** 列全部条目（`unreadable` 时给空数组——只读展示用；需要区分三态的调用方直接调 `readKnowledge`）。 */
export function listKnowledge(): KnowledgeItem[] {
  const state = readKnowledge()
  return state.kind === 'unreadable' ? [] : state.items
}

/** 按 id 取一条。 */
export function getKnowledge(id: string): KnowledgeItem | null {
  const state = readKnowledge()
  if (state.kind === 'unreadable') return null
  return state.items.find((i) => i.id === id) ?? null
}

/** 按来源指针找一条（`source.pointer` 精确匹配；`knowledge_get` 的指针入参用）。 */
export function findKnowledgeByPointer(pointer: string): KnowledgeItem | null {
  const p = pointer.trim()
  if (!p) return null
  const state = readKnowledge()
  if (state.kind === 'unreadable') return null
  return state.items.find((i) => (i.source.pointer ?? '').trim() === p) ?? null
}

/** 判重：标题规范化（trim + 小写）后完全一致（只看未被取代的条目）。 */
export function findKnowledgeDup(
  title: string,
  items?: KnowledgeItem[]
): { id: string; title: string } | null {
  const norm = title.trim().toLowerCase()
  if (!norm) return null
  const list = items ?? listKnowledge()
  const hit = list.find((i) => i.verified !== 'superseded' && i.title.trim().toLowerCase() === norm)
  return hit ? { id: hit.id, title: hit.title } : null
}

/** 新增一条知识。`supersedes` 给了就同一次写里把旧条目标 `superseded` 并双向链接。 */
export function addKnowledge(input: KnowledgeInput, now = Date.now()): KnowledgeWriteResult {
  const errs = validateKnowledgeInput(input)
  if (errs.length) return { ok: false, reason: 'invalid', message: errs.join('；') }
  const r = readKnowledgeOrReject()
  if ('reject' in r) return r.reject
  const items = [...r.items]
  const id = newKnowledgeId(items)
  const supersedesId = input.supersedes?.trim() || null
  if (supersedesId) {
    const idx = indexOfEntry(items, supersedesId)
    if (idx < 0)
      return { ok: false, reason: 'not-found', message: `要取代的知识条目 ${supersedesId} 不存在` }
    const old = items[idx]
    if (old.supersededBy)
      return {
        ok: false,
        reason: 'stale',
        message: `「${old.title}」已被 ${old.supersededBy} 取代，不能再取代一次`
      }
    items[idx] = {
      ...old,
      verified: 'superseded',
      supersededBy: id,
      updatedAt: now,
      version: old.version + 1
    }
  }
  const item: KnowledgeItem = {
    id,
    title: input.title.trim(),
    body: input.body.trim(),
    source: input.source ?? { kind: 'manual' },
    verified: 'stable',
    tags: normalizeTags(input.tags),
    createdAt: now,
    updatedAt: now,
    reviewAt: now + KNOWLEDGE_REVIEW_DAYS * DAY_MS,
    supersedes: supersedesId,
    supersededBy: null,
    version: 1,
    usage: { hits: 0, adopted: 0, lastHitAt: null }
  }
  items.push(item)
  const w = writeKnowledge(items)
  if (!w.ok) return { ok: false, reason: 'write-failed', message: w.error }
  return { ok: true, item }
}

/**
 * 更新一条知识的正文 / 标题 / 标签 / 来源。
 *
 * `expectedVersion` 给了就做乐观锁比对：不等回 `stale`（不覆盖）。确认卡写入走这里时，
 * `expectedVersion` 就是提议时刻种子里的 `baseVersion`。
 */
export function updateKnowledge(
  id: string,
  patch: { title?: string; body?: string; tags?: string[]; source?: KnowledgeSourceRef },
  opts?: { expectedVersion?: number; now?: number }
): KnowledgeWriteResult {
  const now = opts?.now ?? Date.now()
  const e = entryForWrite(id)
  if ('reject' in e) return e.reject
  const { items, idx, cur } = e
  if (opts?.expectedVersion !== undefined && cur.version !== opts.expectedVersion) {
    return {
      ok: false,
      reason: 'stale',
      message: `「${cur.title}」已被改动（当前版本 ${cur.version}，提议时 ${opts.expectedVersion}），没有写入，请重新看`
    }
  }
  const next: KnowledgeItem = {
    ...cur,
    ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
    ...(patch.body !== undefined ? { body: patch.body.trim() } : {}),
    ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags) } : {}),
    ...(patch.source !== undefined ? { source: patch.source } : {}),
    updatedAt: now,
    version: cur.version + 1
  }
  const errs = validateKnowledgeInput({
    title: next.title,
    body: next.body,
    tags: next.tags,
    source: next.source
  })
  if (errs.length) return { ok: false, reason: 'invalid', message: errs.join('；') }
  items[idx] = next
  const w = writeKnowledge(items)
  if (!w.ok) return { ok: false, reason: 'write-failed', message: w.error }
  return { ok: true, item: next }
}

/**
 * 删一条知识。**同时清理取代链的另一端**：指向它的 `supersededBy` 清空、`verified` 恢复
 * `stable`；它的 `supersedes` 也从被它取代的那条上清掉——不然链条上会留一个指向不存在条目的死引用。
 */
export function removeKnowledge(id: string, now = Date.now()): KnowledgeWriteResult {
  const r = readKnowledgeOrReject()
  if ('reject' in r) return r.reject
  const removed = r.items.find((i) => i.id === id)
  if (!removed) return { ok: false, reason: 'not-found', message: `知识条目 ${id} 不存在` }
  const rest = r.items
    .filter((i) => i.id !== id)
    .map((i) => {
      let next = i
      if (i.supersededBy === id) {
        next = { ...next, supersededBy: null, verified: 'stable', updatedAt: now, version: next.version + 1 }
      }
      if (i.supersedes === id) {
        next = { ...next, supersedes: null, updatedAt: now, version: next.version + 1 }
      }
      return next
    })
  const w = writeKnowledge(rest)
  if (!w.ok) return { ok: false, reason: 'write-failed', message: w.error }
  return { ok: true, item: removed }
}

/** 复审：把一条的复审日推到 `now + 30 天`（`version` 同步 +1）。 */
export function markReviewed(id: string, now = Date.now()): KnowledgeWriteResult {
  const e = entryForWrite(id)
  if ('reject' in e) return e.reject
  const { items, idx, cur } = e
  const next: KnowledgeItem = {
    ...cur,
    reviewAt: now + KNOWLEDGE_REVIEW_DAYS * DAY_MS,
    updatedAt: now,
    version: cur.version + 1
  }
  items[idx] = next
  const w = writeKnowledge(items)
  if (!w.ok) return { ok: false, reason: 'write-failed', message: w.error }
  return { ok: true, item: next }
}

/** 待复审的条目（`reviewAt < now` 且未被取代）。 */
export function reviewDue(now = Date.now()): KnowledgeItem[] {
  const state = readKnowledge()
  if (state.kind !== 'ok') return []
  return state.items.filter((i) => i.verified !== 'superseded' && i.reviewAt < now)
}

// ── 检索 / 命中计数 ──────────────────────────────────────────────────────────

export interface KnowledgeHit {
  item: KnowledgeItem
  /** 这条已过复审日（简报里标「待复审」）。 */
  pendingReview: boolean
}

/**
 * 对 `items.json` 的 `title` / `body` / `tags` 做词面子串匹配（`includes`，与 `board_search` 同款语义）。
 * 有效的排在前面、已被取代的垫后；`unreadable` 时 `unreadable` 字段带原因（调用方记进 `gaps`）。
 */
export function searchKnowledge(
  query: string,
  topK = KNOWLEDGE_TOP_K,
  now = Date.now()
): { hits: KnowledgeHit[]; pendingReview: string[]; unreadable?: string } {
  const state = readKnowledge()
  if (state.kind === 'unreadable') {
    return { hits: [], pendingReview: [], unreadable: state.error }
  }
  const pendingReview = state.items
    .filter((i) => i.verified !== 'superseded' && i.reviewAt < now)
    .map((i) => i.title)
  const q = query.trim().toLowerCase()
  if (!q) return { hits: [], pendingReview }
  const ordered = [
    ...state.items.filter((i) => i.verified !== 'superseded'),
    ...state.items.filter((i) => i.verified === 'superseded')
  ]
  const hits: KnowledgeHit[] = []
  for (const item of ordered) {
    const hay = `${item.title}\n${item.body}\n${item.tags.join(' ')}`.toLowerCase()
    if (!hay.includes(q)) continue
    hits.push({ item, pendingReview: item.reviewAt < now })
    if (hits.length >= topK) break
  }
  return { hits, pendingReview }
}

/**
 * 把一次检索命中的条目的 `usage.hits` 各 +1、`lastHitAt` 记一次。**一次写盘**（`knowledge_brief`
 * 结束时调用）——不每条命中写一次，也不涨 `version`（命中不是内容改动，不该作废别人的写确认）。
 * `absent`（还没建库）或 `unreadable`（读不出）时什么都不做，绝不新建 / 覆盖文件。
 */
export function recordKnowledgeHits(ids: string[], now = Date.now()): void {
  const uniq = [...new Set(ids.filter((x) => typeof x === 'string' && x))]
  if (!uniq.length) return
  const state = readKnowledge()
  if (state.kind !== 'ok') return
  let changed = false
  const items = state.items.map((i) => {
    if (!uniq.includes(i.id)) return i
    changed = true
    return { ...i, usage: { ...i.usage, hits: i.usage.hits + 1, lastHitAt: now } }
  })
  if (changed) writeKnowledge(items)
}

// ── 确认入库（`chat:resolve-req` 调） ─────────────────────────────────────────

/** 确认写入的种子（`ReqProposalSeed` 的 `reqknowledge` 分支，结构兼容）。 */
export interface KnowledgeCommitSeed {
  title: string
  body: string
  tags: string[]
  source: KnowledgeSourceRef
  itemId?: string
  baseVersion?: number
  supersedes?: string
}

/**
 * 确认入库：新增或更新一条知识。**唯一的确认写入入口**（`req-resolve.ts` 的 `resolveKnowledge` 调）。
 *
 *  - 有 `itemId`：更新已有条目，`baseVersion` 做乐观锁（变了回 `stale`，不覆盖）；
 *  - 无 `itemId`：新增，**确认时重新判一次重**（同 B 卡建卡确认：提议到确认之间可能隔了很久，
 *    期间别人可能已经写了同标题的条目）——命中回 `stale`、不写入；
 *  - `unreadable`：拒绝写入（`writeKnowledge` 里也再拦一次，双重保险）。
 */
export function commitKnowledgeWrite(seed: KnowledgeCommitSeed, now = Date.now()): KnowledgeWriteResult {
  const r = readKnowledgeOrReject()
  if ('reject' in r) return r.reject
  const items = r.items
  if (seed.itemId) {
    const cur = items.find((i) => i.id === seed.itemId)
    if (!cur) return { ok: false, reason: 'not-found', message: `知识条目 ${seed.itemId} 不在了（可能被删）` }
    if (seed.baseVersion !== undefined && cur.version !== seed.baseVersion) {
      return {
        ok: false,
        reason: 'stale',
        message: `「${cur.title}」已被改动（当前版本 ${cur.version}，提议时 ${seed.baseVersion}），没有写入，请重新看`
      }
    }
    return updateKnowledge(
      seed.itemId,
      { title: seed.title, body: seed.body, tags: seed.tags, source: seed.source },
      { expectedVersion: seed.baseVersion, now }
    )
  }
  const dup = findKnowledgeDup(seed.title, items)
  if (dup) {
    return {
      ok: false,
      reason: 'stale',
      message: `知识库里已有「${dup.title}」（${dup.id}），看起来是同一件事，没有写入，请重新看`
    }
  }
  return addKnowledge(
    {
      title: seed.title,
      body: seed.body,
      tags: seed.tags,
      source: seed.source,
      ...(seed.supersedes ? { supersedes: seed.supersedes } : {})
    },
    now
  )
}

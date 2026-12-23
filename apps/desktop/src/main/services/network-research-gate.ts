import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { BriefCitation } from '../../shared/research-brief'
import { writeFileAtomic } from './atomic-write'
import { getConfig, getDevaHome } from './config'

/**
 * 联网调研门（#144 方案 A）：默认自动联网，按**用户回合**计预算，24 小时内复用缓存，全局速率兜底。
 *
 * 为什么不放在 `research-brief.ts`：生成器只关心「怎么搜、怎么抽正文」，预算 / 缓存 / 开关属于
 * 调用准入；单独一层也便于判据直接验证，不用拉起整个生成器与本地检索。
 *
 * 不 import `chat-store`（避免 `research-brief → gate → chat-store → quality-guard → research-brief` 成环）：
 * 「同一 query 是否被用户取消过」由 tools 层查边车后作为 `declined` 传入。
 */

export interface NetworkResearchConfig {
  /** `knowledge.network.enabled === false` 即关闭自动联网（缺省开）。 */
  enabled: boolean
  /** 每个用户回合最多几个调研任务（默认 3，硬上限 5）。 */
  perTurnTasks: number
  /** 全局每小时最多几次调研任务（默认 30）。 */
  hourlyCap: number
  /** 缓存有效期（默认 24 小时；<=0 表示不读缓存）。 */
  cacheTtlMs: number
}

export const DEFAULT_NETWORK_PER_TURN = 3
export const MAX_NETWORK_PER_TURN = 5
export const DEFAULT_NETWORK_HOURLY_CAP = 30
export const DEFAULT_NETWORK_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 300

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

/** 读 `config.json` 的 `knowledge.network`；读不出 / 值不认识时按默认开（关掉必须是显式动作）。 */
export function readNetworkConfig(): NetworkResearchConfig {
  try {
    const k = getConfig().knowledge
    const net =
      k && typeof k === 'object' && !Array.isArray(k)
        ? (k as { network?: unknown }).network
        : undefined
    const n = net && typeof net === 'object' && !Array.isArray(net) ? (net as Record<string, unknown>) : {}
    return {
      enabled: n.enabled !== false,
      perTurnTasks: clampInt(n.perTurnTasks, DEFAULT_NETWORK_PER_TURN, 1, MAX_NETWORK_PER_TURN),
      hourlyCap: clampInt(n.hourlyCap, DEFAULT_NETWORK_HOURLY_CAP, 1, 10000),
      cacheTtlMs: clampInt(n.cacheTtlMs, DEFAULT_NETWORK_CACHE_TTL_MS, 0, 30 * 24 * 60 * 60 * 1000)
    }
  } catch {
    return {
      enabled: true,
      perTurnTasks: DEFAULT_NETWORK_PER_TURN,
      hourlyCap: DEFAULT_NETWORK_HOURLY_CAP,
      cacheTtlMs: DEFAULT_NETWORK_CACHE_TTL_MS
    }
  }
}

/** 相同 / 近似查询归一键：NFKC、小写、合并空白、去首尾标点。 */
export function normalizeNetworkQuery(query: string): string {
  return String(query ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’《》()（）[\]【】]+|[\s"'“”‘’《》()（）[\]【】。.,，;；:：!?！？]+$/g, '')
    .trim()
}

// ── 24 小时缓存（落盘：data/knowledge/network-cache.json） ─────────────────────

interface NetworkCacheEntry {
  query: string
  storedAt: number
  citations: BriefCitation[]
}

interface NetworkCacheFile {
  version: 1
  entries: Record<string, NetworkCacheEntry>
}

function cacheFile(): string {
  return join(getDevaHome(), 'data', 'knowledge', 'network-cache.json')
}

function readCacheFile(): NetworkCacheFile {
  try {
    const raw = JSON.parse(readFileSync(cacheFile(), 'utf8')) as NetworkCacheFile
    if (raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object') return raw
  } catch {
    /* 文件不存在 / 坏文件 → 当作空缓存 */
  }
  return { version: 1, entries: {} }
}

/**
 * 查缓存：命中且未过期返回引用副本，否则 null。
 * 缓存命中在预算 / 速率**之前**判断，因此不消耗回合额度、也不计入每小时次数。
 */
export function lookupNetworkCache(query: string, now = Date.now()): BriefCitation[] | null {
  const cfg = readNetworkConfig()
  if (cfg.cacheTtlMs <= 0) return null
  const key = normalizeNetworkQuery(query)
  if (!key) return null
  const e = readCacheFile().entries[key]
  if (!e || !Array.isArray(e.citations) || e.citations.length === 0) return null
  if (!Number.isFinite(e.storedAt) || now - e.storedAt > cfg.cacheTtlMs) return null
  return e.citations.map((c) => ({ ...c }))
}

/** 只有拿到可引用正文（citations 非空）才写缓存；写失败静默，不影响本次返回。 */
export function storeNetworkCache(query: string, citations: BriefCitation[], now = Date.now()): void {
  const key = normalizeNetworkQuery(query)
  if (!key || !citations.length) return
  try {
    const file = readCacheFile()
    const next: Record<string, NetworkCacheEntry> = { ...file.entries, [key]: { query, storedAt: now, citations } }
    const entries = Object.entries(next)
      .sort((a, b) => (b[1]?.storedAt ?? 0) - (a[1]?.storedAt ?? 0))
      .slice(0, MAX_CACHE_ENTRIES)
    const out: NetworkCacheFile = { version: 1, entries: Object.fromEntries(entries) }
    const dir = join(getDevaHome(), 'data', 'knowledge')
    mkdirSync(dir, { recursive: true })
    writeFileAtomic(cacheFile(), JSON.stringify(out, null, 2))
  } catch {
    /* 缓存是性能优化，写失败不阻断调研 */
  }
}

// ── 准入：开关 / 用户取消 / 回合预算 / 全局速率 ─────────────────────────────

const turnUsage = new Map<string, number>()
const hourStamps: number[] = []

export interface NetworkGateRequest {
  query?: string
  turnId?: string
  sessionId?: string
  /** 同一 query 最近一次 `reqresearch` 被用户取消。 */
  declined?: boolean
  now?: number
}

export type NetworkGateDenyReason = 'disabled' | 'declined' | 'budget' | 'rate'

export type NetworkTaskAllow =
  | { ok: true }
  | { ok: false; reason: NetworkGateDenyReason; gap: string }

function budgetKeyOf(turnId: string | undefined, sessionId: string | undefined): string {
  const t = typeof turnId === 'string' ? turnId.trim() : ''
  if (t) return `turn:${t}`
  const s = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (s) return `session:${s}`
  return 'anonymous'
}

/** 不消耗预算的前置判断（开关 / 取消）：用来决定缓存能不能读、未连 MCP 时该不该报。 */
export function precheckNetworkGate(opts: { declined?: boolean }): { ok: true } | { ok: false; reason: 'disabled' | 'declined'; gap: string } {
  const cfg = readNetworkConfig()
  if (!cfg.enabled) {
    return {
      ok: false,
      reason: 'disabled',
      gap: '联网调研已关闭（config.json 的 knowledge.network.enabled=false），未做网络调研'
    }
  }
  if (opts.declined) {
    return { ok: false, reason: 'declined', gap: '未做网络调研（用户未同意）' }
  }
  return { ok: true }
}

/**
 * 占一个调研任务额度（同步完成，`await` 之前就扣减，因此同回合并发调用不会超发）。
 * 被拒时不扣预算、不计速率。
 */
export function takeNetworkTask(req: NetworkGateRequest = {}): NetworkTaskAllow {
  const now = req.now ?? Date.now()
  const pre = precheckNetworkGate({ declined: req.declined })
  if (!pre.ok) return pre
  const cfg = readNetworkConfig()

  const key = budgetKeyOf(req.turnId, req.sessionId)
  const used = turnUsage.get(key) ?? 0
  if (used >= cfg.perTurnTasks) {
    return {
      ok: false,
      reason: 'budget',
      gap: `本回合联网调研预算已用尽（每回合最多 ${cfg.perTurnTasks} 个任务），未做网络调研`
    }
  }

  while (hourStamps.length && now - hourStamps[0] > HOUR_MS) hourStamps.shift()
  if (hourStamps.length >= cfg.hourlyCap) {
    return {
      ok: false,
      reason: 'rate',
      gap: `联网调研已达全局速率上限（每小时 ${cfg.hourlyCap} 次），未做网络调研`
    }
  }

  turnUsage.set(key, used + 1)
  hourStamps.push(now)
  return { ok: true }
}

/** 回合结束（`runTurn` 的 finally）释放该回合预算计数，避免 Map 随回合数一直涨。 */
export function releaseTurnBudget(turnId: string | undefined): void {
  const t = typeof turnId === 'string' ? turnId.trim() : ''
  if (t) turnUsage.delete(`turn:${t}`)
}

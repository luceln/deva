/**
 * 更新源前缀解析、并发测速与选源（#277）。
 *
 * 更新源只填一个前缀（如 `https://120.46.60.188`、`https://wget.la`），由这里判断它是 feed 目录还是
 * GitHub 代理前缀：
 *  - feed 侧：每次检查都对候选前缀（用户填的前缀 + 预置自建 feed PRESET_FEED，按解析出的目录去重）
 *    试 `<前缀>/<通道>.yml`，前缀只有 host 时再试 `<前缀>/update/<通道>.yml`（两条并发）；全部失败返回
 *    failed（调用方回落 GitHub）。留空时也探 PRESET_FEED——「留空则使用预置源」。
 *  - GitHub 侧：GitHub API 给出候选版本之后，预置公共 GitHub 代理（`update.usePresetProxies` 打开才参与）
 *    与「没解析成 feed 目录的自定义前缀」按
 *    `<前缀>/<RELEASES_URL 去掉协议>/download/v<版本>` 拼出 feed，读同一份 yml 再测速。
 *  - 时间预算：yml 判活阶段共用 5 秒墙钟（`PROBE_BUDGET_MS`），单次 yml 超时 4 秒且不超过阶段剩余；
 *    测速阶段另有独立的 4 秒预算（`SPEED_TIMEOUT_MS`，不从 yml 阶段的剩余里扣——一个候选 yml 挂到超时
 *    不会把健康源的测速砍掉）。测速超时但已拿到响应头时仍保留 TTFB。版本说明
 *    （`<feed>/notes/<版本>.md`）也有自己的 4 秒超时（`NOTES_TIMEOUT_MS`）：它排在判活与测速之后，
 *    再吃前面那个 5 秒预算时早就耗尽了，会把版本说明丢掉。
 *  - 通道口径：yml 文件名按候选的通道取（feed 侧是「接收预览版更新」开关；GitHub 侧按候选版本形状
 *    `ghChannel`，见 `GenericFeed.channel`）；缓存键与报告统一按开关取（`GenericFeed.cacheChannel`）。
 *  - 缓存：测好的结果写 `userData/update-sources-cache.json`（6 小时 TTL，读写失败一律静默降级，不阻断
 *    更新检查）。**TTL 内跳过的是 512KiB 测速；yml 判活每次都发**（版本是每天在变的，缓存只用来
 *    省掉重复的流量测速）。TTL 外的测速值不算「测过」：`getSourcesReport` 的 measuredAt / speedBps 给 null。
 *    条目在 yml 判活通过时就落（哪怕测速没拿到响应头——条目存在 = 这个 feed 可达，报告靠它决定列不列代理）。
 * 选源排序：吞吐降序、TTFB 平手、再按候选原顺序（稳定排序，不给任何源加权）。缓存只存测速数据与
 * `lastGood`（上次下载成功的源，只给报告回显，不参与排序）；首选由 `getSourcesReport` 按测速结果算，
 * 缓存里不存 `chosen`。
 * 下载失败后的换源与「本次会话跳过失败源」由 updater.ts 按这里导出的标记函数接线。
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { parseUpdateInfo } from 'electron-updater/out/providers/Provider'
import {
  normalizeSourcePrefix,
  RELEASES_URL,
  type UpdateSourcesReport,
  type UpdateSourceResult
} from '../../shared/update'
import { httpFetch } from '../http'
import { writeFileAtomic } from './atomic-write'

export { normalizeSourcePrefix }

/** 预置自建 feed（ECS 上的 nginx 静态目录，见 updater.ts 的旧注释）。留空配置也用它。 */
export const PRESET_FEED = 'https://120.46.60.188'
/** 预置公共 GitHub 代理：默认不参与，用户显式打开 `update.usePresetProxies` 才用。 */
export const PRESET_GITHUB_PROXIES = ['https://wget.la', 'https://gh-proxy.org', 'https://gh-proxy.com']

/** 单次 yml 判活的超时（不超过 yml 判活阶段的剩余预算）。 */
const YML_TIMEOUT_MS = 4_000
/** 单源 512KiB 测速的超时；测速阶段（各候选并发）的独立预算也是它。 */
const SPEED_TIMEOUT_MS = 4_000
/** 版本说明 `<feed>/notes/<版本>.md` 自己的超时（不吃判活 / 测速阶段的预算，见文件头）。 */
const NOTES_TIMEOUT_MS = 4_000
/** 一次 feed / 代理探测里 yml 判活阶段（含 host 前缀的根 + /update 两条）的总墙钟预算。 */
const PROBE_BUDGET_MS = 5_000
const SPEED_RANGE_BYTES = 512 * 1024
const MIN_SPEED_SAMPLE_MS = 10
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
const CHANNEL_FILE = { latest: 'latest.yml', plus: 'plus.yml' } as const

/** 截止时间前还剩多少毫秒可用；不超过该项自己的上限（预算用完返回 0，调用方跳过该项）。 */
function budgeted(deadline: number, cap: number): number {
  return Math.min(cap, deadline - Date.now())
}

export type UpdateChannel = 'latest' | 'plus'

/**
 * 传给 electron-updater 的一个 generic feed 候选。
 * `proxy`：是否经 GitHub 代理前缀拼出来的 feed——代理 feed 在 setFeedURL 时必须传
 * `useMultipleRangeRequest: false`（GitHub CDN 多 range 会回 501），自建 feed 保持 true。
 */
export interface GenericFeed {
  url: string
  prefix: string
  /** electron-updater 读的 yml 通道名：按候选版本形状（预览包 plus、正式版 latest，见 updater.ts 的 ymlChannelOf） */
  channel: UpdateChannel
  /** 缓存键与报告用的通道：按「接收预览版更新」开关，与 getSourcesReport 同一口径 */
  cacheChannel: UpdateChannel
  sourceKind: 'feed' | 'proxy' | 'github'
  proxy: boolean
}

interface ChannelYml {
  version?: unknown
  path?: unknown
  files?: { url?: unknown }[]
}

interface RawFeedProbe {
  prefix: string
  feedBase: string
  version: string
  installerName: string | null
}

interface SpeedResult {
  speedBps: number | null
  ttfbMs: number
}

interface RankedSource extends RawFeedProbe {
  speedBps: number | null
  ttfbMs: number | null
  at: number
}

interface CacheEntry {
  at: number
  speedBps: number | null
  ttfbMs: number | null
  /**
   * 上次下载成功的源（只由 markFeedGood 写）：没有新鲜测速时报告靠它指首选，不参与排序。
   * 缓存里不存 `chosen`——首选由 `getSourcesReport` 按测速结果算，不在盘上存第二份易被改写的状态。
   */
  lastGood?: boolean
}

type SourceCache = Record<string, CacheEntry>

/** 本次会话下载失败过的源（缓存写不进去时也生效）。 */
const failedThisSession = new Set<string>()

/** 比较 x.y.z[-pre]：正式版比同号预发布版新；同预发布按后缀自然序比较。 */
export function compareVersions(a: string, b: string): number {
  const [ca, preA = ''] = a.split(/-(.*)/)
  const [cb, preB = ''] = b.split(/-(.*)/)
  const pa = ca.split('.').map(Number)
  const pb = cb.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return Math.sign(d)
  }
  if (preA === preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  return Math.sign(preA.localeCompare(preB, 'en', { numeric: true }))
}

function hostOnly(prefix: string): boolean {
  try {
    const p = new URL(prefix).pathname
    return p === '' || p === '/'
  } catch {
    return false
  }
}

function cacheKey(feedBase: string, channel: UpdateChannel): string {
  return `${channel}|${feedBase}`
}

function cacheFile(): string | null {
  try {
    return join(app.getPath('userData'), 'update-sources-cache.json')
  } catch {
    // 判据 / 单测的 electron 桩没有 app.getPath：按「缓存不可用」静默降级
    return null
  }
}

function readCache(): SourceCache {
  const file = cacheFile()
  if (!file) return {}
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    // 文件不存在（第一次跑）/ 读不了：当空缓存，不惊动
    return {}
  }
  try {
    const raw = JSON.parse(text) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('unexpected cache shape')
    const out: SourceCache = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue
      const e = v as Partial<CacheEntry>
      if (typeof e.at !== 'number' || !Number.isFinite(e.at)) continue
      out[k] = {
        at: e.at,
        speedBps: typeof e.speedBps === 'number' ? e.speedBps : null,
        ttfbMs: typeof e.ttfbMs === 'number' ? e.ttfbMs : null,
        lastGood: e.lastGood === true
      }
    }
    return out
  } catch {
    // 缓存坏了（手改坏 / 写一半断电）：告警一条并重写成空表，下次照常重测
    console.warn(`[update-sources] cache unreadable, reset: ${file}`)
    writeCache({})
    return {}
  }
}

function writeCache(cache: SourceCache): void {
  try {
    const file = cacheFile()
    if (!file) return
    writeFileAtomic(file, JSON.stringify(cache, null, 2))
  } catch {
    /* 写缓存失败不阻断更新检查 */
  }
}

function isMeasured(entry: CacheEntry | undefined): entry is CacheEntry {
  return !!entry && (entry.speedBps !== null || entry.ttfbMs !== null)
}

function isFresh(entry: CacheEntry | undefined, now = Date.now()): boolean {
  return isMeasured(entry) && now - entry!.at >= 0 && now - entry!.at < CACHE_TTL_MS
}

function ymlInstallerName(info: ChannelYml): string | null {
  const fromFiles = Array.isArray(info.files)
    ? info.files.find((f) => f && typeof f.url === 'string' && f.url)?.url
    : undefined
  const name = typeof fromFiles === 'string' && fromFiles ? fromFiles : typeof info.path === 'string' ? info.path : ''
  return name || null
}

/** 读某个 feed 目录下的 `<通道>.yml`；失败抛错（调用方决定是否试同前缀的 /update）。 */
async function readChannelYml(feedBase: string, channel: UpdateChannel, deadline: number): Promise<ChannelYml> {
  const file = CHANNEL_FILE[channel]
  const url = `${feedBase}/${file}`
  const ms = budgeted(deadline, YML_TIMEOUT_MS)
  if (ms <= 0) throw new Error('probe budget exhausted')
  const res = await httpFetch(url, { signal: AbortSignal.timeout(ms) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return parseUpdateInfo(await res.text(), file, new URL(url)) as ChannelYml
}

function parseYmlInfo(info: ChannelYml): { version: string; installerName: string | null } {
  const version = typeof info?.version === 'string' ? info.version.trim() : ''
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('version missing')
  return { version, installerName: ymlInstallerName(info) }
}

/** 一个前缀的候选 feed 目录：只有 host 的前缀多试 `<前缀>/update`（两条并发，根目录优先）。 */
function feedBasesOf(prefix: string): string[] {
  return hostOnly(prefix) ? [prefix, `${prefix}/update`] : [prefix]
}

/**
 * 测一个安装包的吞吐与 TTFB：`Range: bytes=0-524287`（512 KiB），单源 4 秒超时（测速阶段的独立预算）。
 * 样本时长（响应头到达 → 读够）不足 10ms 时不算吞吐（speedBps=null，保留 TTFB）。
 * 请求失败 / 非 2xx(206) 返回 null（不是「0 速度」）；**拿到响应头之后才超时 / 断流时仍返回 TTFB**
 * （speedBps 用已读到的字节算，一个字节都没读到就是 null）——慢源至少还能按 TTFB 排序。
 */
async function measureSpeed(url: string, deadline: number): Promise<SpeedResult | null> {
  const ms = budgeted(deadline, SPEED_TIMEOUT_MS)
  if (ms <= 0) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  const t0 = Date.now()
  try {
    const res = await httpFetch(url, {
      headers: { Range: `bytes=0-${SPEED_RANGE_BYTES - 1}` },
      signal: ctrl.signal
    })
    const ttfbMs = Date.now() - t0
    if (!res || (!res.ok && res.status !== 206)) return null
    const bodyStart = Date.now()
    let bytes = 0
    try {
      const body = res.body as ReadableStream<Uint8Array> | null | undefined
      if (body && typeof body.getReader === 'function') {
        const reader = body.getReader()
        try {
          while (bytes < SPEED_RANGE_BYTES) {
            const chunk = await reader.read()
            if (chunk.done) break
            const v = chunk.value as { byteLength?: number; length?: number } | undefined
            bytes += typeof v?.byteLength === 'number' ? v.byteLength : (v?.length ?? 0)
            if (bytes >= SPEED_RANGE_BYTES) break
          }
        } catch {
          /* 读体超时 / 断流：保留已读到的字节，下面照常结算（响应头已拿到，TTFB 有效） */
        }
        try {
          await reader.cancel()
        } catch {
          /* 已 abort 时 cancel 抛错无害 */
        }
      } else if (typeof res.arrayBuffer === 'function') {
        const buf = await res.arrayBuffer()
        bytes = Math.min(buf?.byteLength ?? 0, SPEED_RANGE_BYTES)
      } else if (typeof res.text === 'function') {
        const text = await res.text()
        bytes = Math.min(text.length, SPEED_RANGE_BYTES)
      }
    } catch {
      /* arrayBuffer / text 读超时等：同读流分支，只保留已经拿到的响应头 */
    }
    const sampleMs = Date.now() - bodyStart
    const speedBps = !bytes || sampleMs < MIN_SPEED_SAMPLE_MS ? null : Math.round(bytes / (sampleMs / 1000))
    return { speedBps, ttfbMs }
  } catch {
    // 等响应头就失败 / 超时：连响应头都没有，没有可用的 TTFB
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `<feedBase>/notes/<版本>.md`（CI 上传的 Markdown）；非 2xx / 异常 / 超时返回空串。
 * 用**自己的** `NOTES_TIMEOUT_MS`，不接判活阶段的 deadline——读到 notes 时那个 5 秒预算早被 yml 与测速耗光了
 * （以前复用 `budgeted(deadline, …)`：剩余 ≤ 0 直接返回空串，慢源 / 有挂死源的场景版本说明必丢）。
 */
async function readNotes(feedBase: string, version: string): Promise<string> {
  try {
    const res = await httpFetch(`${feedBase}/notes/${encodeURIComponent(version)}.md`, {
      signal: AbortSignal.timeout(NOTES_TIMEOUT_MS)
    })
    if (!res.ok) return ''
    return (await res.text()).trimEnd()
  } catch {
    return ''
  }
}

/**
 * 吞吐降序、TTFB 平手，再按候选原顺序（返回 0，`Array.prototype.sort` 稳定）——**不给任何源加权**：
 * 上次成功源若带 1.1 之类的速度加权，仅快 5% 的源就永远换不上，等于自我强化。
 */
function compareRanked(
  a: { speedBps: number | null; ttfbMs: number | null },
  b: { speedBps: number | null; ttfbMs: number | null }
): number {
  if (a.speedBps != null && b.speedBps != null) {
    if (a.speedBps !== b.speedBps) return b.speedBps - a.speedBps
  } else if (a.speedBps != null) return -1
  else if (b.speedBps != null) return 1
  const ta = a.ttfbMs ?? Infinity
  const tb = b.ttfbMs ?? Infinity
  if (ta !== tb) return ta - tb
  return 0
}

/** 跳过本次会话已失败的源；都失败过时退回全集（总得试一次）。 */
function dropFailed<T extends { feedBase: string; channel: UpdateChannel }>(list: T[]): T[] {
  const kept = list.filter((x) => !failedThisSession.has(cacheKey(x.feedBase, x.channel)))
  return kept.length ? kept : list
}

/**
 * 把本次测速结果写进缓存（`chosen` 不落盘，首选由报告按测速结果算）。
 * 每个 yml 判活通过的候选都落一条：测速拿到响应头就记 at / speedBps / ttfbMs；没拿到（或没测）时沿用上一条的
 * 值、没有就写 null——**条目存在 = 这个 feed 可达**，`getSourcesReport` 的 feedReachable 就靠它判断。
 * `lastGood`（上次下载成功）保留原值：测速不写它，下一轮排序也不看它（见 compareRanked）。
 */
function persistMeasurements(cache: SourceCache, channel: UpdateChannel, ranked: RankedSource[]): void {
  const next: SourceCache = { ...cache }
  for (const r of ranked) {
    const key = cacheKey(r.feedBase, channel)
    const prev = next[key]
    const valid = r.speedBps !== null || r.ttfbMs !== null
    next[key] = {
      at: valid ? r.at : (prev?.at ?? r.at),
      speedBps: valid ? r.speedBps : (prev?.speedBps ?? null),
      ttfbMs: valid ? r.ttfbMs : (prev?.ttfbMs ?? null),
      lastGood: prev?.lastGood === true
    }
  }
  writeCache(next)
}

/** 对一组候选并发「查缓存 / 测速」，返回按选源规则排好序的列表（首选在第一个）。 */
async function measureAndRank(probes: RawFeedProbe[], cacheChannel: UpdateChannel): Promise<RankedSource[]> {
  const now = Date.now()
  // 测速阶段自己的 4 秒预算（不从 yml 判活阶段的剩余里扣，见文件头）
  const deadline = now + SPEED_TIMEOUT_MS
  const cache = readCache()
  const usable = dropFailed(probes.map((p) => ({ ...p, channel: cacheChannel })))
  const measured = await Promise.all(
    usable.map(async (p): Promise<RankedSource> => {
      const prev = cache[cacheKey(p.feedBase, cacheChannel)]
      if (isFresh(prev, now)) {
        return { ...p, speedBps: prev!.speedBps, ttfbMs: prev!.ttfbMs, at: prev!.at }
      }
      const speed = p.installerName
        ? await measureSpeed(`${p.feedBase}/${encodeURIComponent(p.installerName)}`, deadline)
        : null
      return {
        ...p,
        speedBps: speed?.speedBps ?? null,
        ttfbMs: speed?.ttfbMs ?? null,
        at: Date.now()
      }
    })
  )
  measured.sort(compareRanked)
  persistMeasurements(cache, cacheChannel, measured)
  return measured
}

function toGenericFeed(r: RankedSource, channel: UpdateChannel): GenericFeed {
  return {
    url: r.feedBase,
    prefix: r.prefix,
    channel,
    cacheChannel: channel,
    sourceKind: 'feed',
    proxy: false
  }
}

export type FeedProbeOutcome =
  | { kind: 'found'; version: string; notes: string; feeds: GenericFeed[] }
  | { kind: 'latest' }
  | { kind: 'failed' }

export interface FeedProbeOptions {
  prefix: string
  channel: UpdateChannel
  currentVersion: string
}

/**
 * feed 侧检查：对候选前缀（自定义前缀 + 预置自建 feed，允许 prefix 为空只探预置）并发判活 yml，
 * 候选目录按 URL 去重（旧配置 `https://120.46.60.188/update` 与预置前缀会解析到同一个目录——
 * 同一份 yml 只请求一次、512KiB 只测一次、feed 只有一条）。
 * 全部失败 → failed（调用方回落 GitHub）；最高版本不高于本机 → latest（调用方直接收口，不再打 GitHub）；
 * 否则在给出最高版本的源里测速选最快，返回按速度排序的候选 feed（首选在第一个）与该版本的 notes。
 */
export async function probeFeedSources(opts: FeedProbeOptions): Promise<FeedProbeOutcome> {
  const deadline = Date.now() + PROBE_BUDGET_MS
  const prefixes: string[] = []
  if (opts.prefix) prefixes.push(opts.prefix)
  if (!prefixes.includes(PRESET_FEED)) prefixes.push(PRESET_FEED)
  // 候选 feed 目录按 URL 去重（先出现的所属前缀优先），之后全部并发判活
  const bases: { prefix: string; feedBase: string }[] = []
  const seen = new Set<string>()
  for (const p of prefixes) {
    for (const feedBase of feedBasesOf(p)) {
      if (seen.has(feedBase)) continue
      seen.add(feedBase)
      bases.push({ prefix: p, feedBase })
    }
  }
  const settled = await Promise.allSettled(
    bases.map(async (b): Promise<RawFeedProbe | null> => {
      try {
        const { version, installerName } = parseYmlInfo(await readChannelYml(b.feedBase, opts.channel, deadline))
        return { prefix: b.prefix, feedBase: b.feedBase, version, installerName }
      } catch {
        return null
      }
    })
  )
  // 同一前缀的多个候选目录（根 + /update）只留先命中的那个（bases 里根目录在前）
  const valid: RawFeedProbe[] = []
  for (const r of settled) {
    if (r.status !== 'fulfilled' || !r.value) continue
    if (valid.some((v) => v.prefix === r.value!.prefix)) continue
    valid.push(r.value)
  }
  if (!valid.length) return { kind: 'failed' }
  let max = valid[0].version
  for (const v of valid) {
    if (compareVersions(v.version, max) > 0) max = v.version
  }
  if (compareVersions(max, opts.currentVersion) <= 0) return { kind: 'latest' }
  const tied = valid.filter((v) => compareVersions(v.version, max) === 0)
  const ranked = await measureAndRank(tied, opts.channel)
  const chosen = ranked[0]
  const notes = await readNotes(chosen.feedBase, max)
  return {
    kind: 'found',
    version: max,
    notes,
    feeds: ranked.map((r) => toGenericFeed(r, opts.channel))
  }
}

export interface ProxyProbeOptions {
  version: string
  /** yml 通道名：按候选版本形状（预览包 plus / 正式版 latest），electron-updater 读的就是它 */
  channel: UpdateChannel
  /** 缓存键与报告的通道：按「接收预览版更新」开关（与 getSourcesReport 同一口径，与 channel 分开） */
  cacheChannel: UpdateChannel
  prefixes?: string[]
}

/**
 * GitHub 候选版本确定后测代理：feed base = `<前缀>/<RELEASES_URL 去掉协议>/download/v<版本>`
 * （不用 `/releases/latest/download`——它只解析最新正式版）。代理 yml 读得通且版本就是候选版本才算可用；
 * 返回按测速排好序的代理 feed（首选在第一个），全部不可用返回空数组（调用方回落到 GitHub 直连 feed）。
 * 前缀由调用方给：开关打开时的预置代理，加上没解析成 feed 目录的自定义前缀。
 */
export async function probeProxySources(opts: ProxyProbeOptions): Promise<GenericFeed[]> {
  const deadline = Date.now() + PROBE_BUDGET_MS
  const prefixes = [...new Set(opts.prefixes ?? PRESET_GITHUB_PROXIES)]
  const versionTag = `v${opts.version}`
  const ghPath = `${RELEASES_URL}/download/${versionTag}`
  const settled = await Promise.allSettled(
    prefixes.map(async (prefix): Promise<RawFeedProbe | null> => {
      const feedBase = `${prefix}/${ghPath}`
      try {
        const { version, installerName } = parseYmlInfo(await readChannelYml(feedBase, opts.channel, deadline))
        if (compareVersions(version, opts.version) !== 0) return null
        return { prefix, feedBase, version, installerName }
      } catch {
        return null
      }
    })
  )
  const valid: RawFeedProbe[] = []
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value) valid.push(r.value)
  }
  if (!valid.length) return []
  const ranked = await measureAndRank(valid, opts.cacheChannel)
  return ranked.map((r) => ({
    url: r.feedBase,
    prefix: r.prefix,
    channel: opts.channel,
    cacheChannel: opts.cacheChannel,
    sourceKind: 'proxy',
    proxy: true
  }))
}

/** 下载换源时判断「这个 feed 本次会话已经失败过」。 */
export function isFeedFailed(feed: GenericFeed): boolean {
  return failedThisSession.has(cacheKey(feed.url, feed.cacheChannel))
}

/** 下载遇网络类错误后标记该源本次会话跳过（下次选源 / 换源都不再排它）。 */
export function markFeedFailed(feed: GenericFeed): void {
  failedThisSession.add(cacheKey(feed.url, feed.cacheChannel))
}

/**
 * 下载成功后记住该源是「上次成功源」（缓存里只写 `lastGood`；占位条目没有测速值时也补一条；
 * 写不进去就算了，不影响检查）。它不参与下一轮排序（见 compareRanked），只给报告在没有新鲜测速时指首选。
 */
export function markFeedGood(feed: GenericFeed): void {
  if (feed.sourceKind === 'github') return
  const cache = readCache()
  const channel = feed.cacheChannel
  const prefix = `${channel}|`
  const next: SourceCache = { ...cache }
  for (const k of Object.keys(next)) {
    if (k.startsWith(prefix) && next[k].lastGood) next[k] = { ...next[k], lastGood: false }
  }
  const key = cacheKey(feed.url, channel)
  const prev = next[key]
  // 缓存里还没这一条（没测过速、缓存被重置或写不进去时只有内存记得它成功过）：按 feed 补一条，
  // 别让「上次成功源」只在本次会话有效
  next[key] = { ...(prev ?? { at: Date.now(), speedBps: null, ttfbMs: null }), lastGood: true }
  writeCache(next)
}

/** 前缀在缓存里的一条解析结果：feedBase 及它是不是代理 feed（前缀后面拼了 GitHub 的完整地址）。 */
interface PrefixEntry {
  feedBase: string
  entry: CacheEntry
  proxy: boolean
}

function looksLikeProxyFeedBase(prefix: string, feedBase: string): boolean {
  return feedBase.startsWith(`${prefix}/http://`) || feedBase.startsWith(`${prefix}/https://`)
}

/** 预置自建 feed 的两种写法：`<PRESET_FEED>`（预置前缀）与 `<PRESET_FEED>/update`（老配置填的就是它）。 */
function isPresetFeedDir(prefix: string): boolean {
  return prefix === PRESET_FEED || prefix === `${PRESET_FEED}/update`
}

function entriesUnderPrefix(cache: SourceCache, prefix: string, channel: UpdateChannel): PrefixEntry[] {
  const head = `${channel}|`
  // 预置 feed 的两种写法互认：老配置 `.../update` 也看得见 `<PRESET_FEED>` 名下的缓存（反过来也一样）
  const dirs = isPresetFeedDir(prefix) ? [PRESET_FEED, `${PRESET_FEED}/update`] : [prefix]
  const list: PrefixEntry[] = []
  for (const [k, e] of Object.entries(cache)) {
    if (!k.startsWith(head)) continue
    const feedBase = k.slice(head.length)
    if (!dirs.some((d) => feedBase === d || feedBase.startsWith(`${d}/`))) continue
    list.push({ feedBase, entry: e, proxy: looksLikeProxyFeedBase(prefix, feedBase) })
  }
  return list
}

/**
 * 前缀在缓存里解析成什么：feed 目录（feedBase 可能是带 /update 的那个）还是 GitHub 代理前缀。
 * 没有缓存时按 feed 处理（检查时它先被试作 feed，拿不到 yml 才去当 GitHub 代理）；预置自建 feed 的
 * 规范目录是 `<PRESET_FEED>/update`——老配置 `https://120.46.60.188/update` 与预置前缀 `https://120.46.60.188`
 * 都落到它上面，冷缓存时报告里才不会列两条同目录的 feed 行。
 */
function resolvePrefix(
  prefix: string,
  cache: SourceCache,
  channel: UpdateChannel
): { kind: 'feed' | 'proxy'; feedBase: string; entry: CacheEntry | undefined } {
  const all = entriesUnderPrefix(cache, prefix, channel).sort((a, b) => b.entry.at - a.entry.at)
  const feeds = all.filter((x) => !x.proxy)
  const proxies = all.filter((x) => x.proxy)
  if (PRESET_GITHUB_PROXIES.includes(prefix)) {
    return { kind: 'proxy', feedBase: proxies[0]?.feedBase ?? prefix, entry: proxies[0]?.entry }
  }
  if (feeds.length && (!proxies.length || feeds[0].entry.at >= proxies[0].entry.at)) {
    return { kind: 'feed', feedBase: feeds[0].feedBase, entry: feeds[0].entry }
  }
  if (proxies.length) return { kind: 'proxy', feedBase: proxies[0].feedBase, entry: proxies[0].entry }
  const canonical = prefix === PRESET_FEED ? `${prefix}/update` : prefix
  return { kind: 'feed', feedBase: canonical, entry: undefined }
}

interface ReportRow {
  prefix: string
  kind: UpdateSourceResult['kind']
  entry: CacheEntry | undefined
  /** 缓存条目有 TTL 内的测速值 */
  fresh: boolean
  /** 上次下载成功的源（markFeedGood 落的 lastGood） */
  lastGood: boolean
  /** 只给 TTL 内的测速值；占位条目 / 过期条目都是 null */
  speedBps: number | null
  ttfbMs: number | null
  measuredAt: number | null
}

/**
 * 设置页读的候选源与缓存里的测速结果（只读缓存，不发网络请求）。
 * 只列真会用的候选：feed 侧是自定义前缀 + 预置自建 feed（解析到同一目录时合一条）；GitHub 侧是
 * 没解析成 feed 目录的自定义前缀 + 已启用的公共代理，且只在 feed 侧没解析成功（否则检查不会走 GitHub）
 * 时列出；GitHub 直连恒列。
 *
 * 口径（#277 二审统一）：`measuredAt` / `speedBps` / `ttfbMs` 只给 TTL 内的测速值（占位条目、过期条目
 * 一律 null，与界面「未测速」同一口径）；`chosen` 只在「有新鲜测速的行」（取排序第一）或「有效 lastGood」
 * 时标，冷缓存 / 只剩过期测速时可以没有 chosen 行。
 */
export function getSourcesReport(opts: {
  mirrorUrl: string
  usePresetProxies: boolean
  channel: UpdateChannel
}): UpdateSourcesReport {
  const cache = readCache()
  const now = Date.now()
  const rows: ReportRow[] = []
  const add = (prefix: string, kind: UpdateSourceResult['kind'], entry: CacheEntry | undefined): void => {
    const fresh = isFresh(entry, now)
    rows.push({
      prefix,
      kind,
      entry,
      fresh,
      lastGood: entry?.lastGood === true,
      speedBps: fresh ? entry!.speedBps : null,
      ttfbMs: fresh ? entry!.ttfbMs : null,
      measuredAt: fresh ? entry!.at : null
    })
  }

  // feed 侧候选（按解析出的 feedBase 去重：旧配置 `.../update` 与预置前缀会解析到同一目录）
  const seenFeedBase = new Set<string>()
  const addFeed = (prefix: string): void => {
    const r = resolvePrefix(prefix, cache, opts.channel)
    if (r.kind !== 'feed' || seenFeedBase.has(r.feedBase)) return
    seenFeedBase.add(r.feedBase)
    add(prefix, 'feed', r.entry)
  }
  const custom = opts.mirrorUrl ? resolvePrefix(opts.mirrorUrl, cache, opts.channel) : null
  if (custom && custom.kind === 'feed') addFeed(opts.mirrorUrl)
  if (opts.mirrorUrl !== PRESET_FEED) addFeed(PRESET_FEED)

  // 有一条 feed 候选的 yml 判活通过（缓存里有它的条目——persistMeasurements 在 yml 通时就落条目，
  // 不要求测到速；测速没拿到响应头也算可达）→ 检查会直接收口、不走 GitHub 分支，代理用不上
  const feedReachable = rows.some((r) => r.entry)
  if (!feedReachable) {
    if (custom && custom.kind === 'proxy') add(opts.mirrorUrl, 'proxy', custom.entry)
    if (opts.usePresetProxies) {
      for (const p of PRESET_GITHUB_PROXIES) {
        if (rows.some((r) => r.prefix === p)) continue
        const r = resolvePrefix(p, cache, opts.channel)
        add(p, 'proxy', r.entry)
      }
    }
  }
  add(RELEASES_URL, 'github', undefined)

  const ranked = [...rows].sort(compareRanked)
  const chosenRow = ranked.find((r) => r.fresh) ?? ranked.find((r) => r.lastGood)
  return {
    sources: rows.map(
      (r): UpdateSourceResult => ({
        prefix: r.prefix,
        kind: r.kind,
        speedBps: r.speedBps,
        ttfbMs: r.ttfbMs,
        chosen: r === chosenRow,
        measuredAt: r.measuredAt
      })
    )
  }
}

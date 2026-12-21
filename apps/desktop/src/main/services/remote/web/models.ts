import { safeStorage } from 'electron'
import { isEffortLevel, type EffortLevel } from '../../../../shared/effort'
import type { PlusModelDef, PlusModelsAct, PlusModelsActResult, PlusModelsError, PlusProvider } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { getConfig, isConfigHeld, mergeModelsPatch, setConfigDetailed } from '../../config'
import { deleteSecret, hasSecret, setSecret } from '../../secrets'

/**
 * 手机端 plus 扩展的模型设置下发（快照 + 增量）与写操作（adapter.ts 只负责接线）。
 *
 * 数据来源不另起一套：快照就是 `config.json` 的 `models` 段（`providers` / `activeModelId` / `activeEffort`）
 * 加 `secrets.ts` 的 `hasSecret` 布尔；写操作走与 PC 的 `config:set` / `secrets:set` / `secrets:delete`
 * 同一服务层函数（`mergeModelsPatch` + `setConfigDetailed`、`setSecret` / `deleteSecret`），
 * 校验（`removedProviders` / `removedModels` 声明、磁盘基准合并、冲突判定、密钥库损坏守卫）全在它们里面。
 *
 * ## 密钥绝不泄露
 *
 *  - 协议里**没有** `keyMasked` 之类字段：生成掩码要解密，等于把明文片段送到远端；
 *  - 快照与增量只有 `hasKey` 布尔（`hasSecret`），`readSecret` 一次都不调；
 *  - 写密钥的回执只带 `hasKey` / `available`，入参里的 `key` 不回声；
 *  - 自定义请求头 `headers` 不进协议（可能带 Authorization / x-api-key）：写服务商时以磁盘上那份为底
 *    只覆盖手机给的字段，所以 headers 原样保留、不会被抹掉。
 *
 * ## 怎么知道变了
 *
 *  - 本进程 `config:set` 写盘（电脑端改模型 / 手机端写操作）：订阅 `config.ts` 的 `onConfigWritten`
 *    （不进 `config:changed`，避免与渲染层回写形成刷新循环，见 config.ts 的说明）；
 *  - 外部改 `config.json`（magpie、手改、导入）：订阅 `onConfigChanged`（keys 含 `models`）；
 *  - 密钥库变化（电脑端 / 手机端写密钥、导入）：`secrets.ts` 复用 `config:changed` 发伪键 `'secrets'`。
 * 三条都只 `schedule()`，300ms 去抖后与基线比出增量；无连接不发、也不动基线。
 */

/** 模型设置变化去抖：与看板 / 成员 / 待确认请求 / 对话列表推送同一档。 */
const MODELS_DEBOUNCE_MS = 300

/** 模型设置的只读状态（快照 / 增量共用的投影）。 */
export interface ModelsState {
  providers: PlusProvider[]
  activeModelId: string | null
  activeEffort: EffortLevel
  secretsAvailable: boolean
}

/** 上一次发给手机的状态摘要，用来算增量。 */
export interface ModelsBaseline {
  /** provider id → 整项指纹（含模型与 hasKey）。 */
  sigs: Map<string, string>
  activeModelId: string | null
  activeEffort: EffortLevel
  secretsAvailable: boolean
}

/** 与上次发出的状态比出来的增量。 */
export interface ModelsDiff {
  /** 新增 / 内容变了的服务商（整项带上，含它的模型与 hasKey）。 */
  changed: PlusProvider[]
  /** 已不存在的服务商 id。 */
  removed: string[]
  /** 模型 / 推理档 / 加密可用性这类整段全量字段变了。 */
  metaChanged: boolean
}

type RawProvider = Record<string, unknown>

/** config.json 的 `models` 段（原样，保留 headers 等手机端不管的字段）。 */
function rawModels(): Record<string, unknown> {
  const m = getConfig().models
  return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : {}
}

/** 内存配置里的服务商列表（只取形状合法的条目；没 id 的脏数据不参与，也不会被这次写抹掉）。 */
function rawProviders(m: Record<string, unknown> = rawModels()): RawProvider[] {
  const list = m.providers
  if (!Array.isArray(list)) return []
  return (list as unknown[]).filter(
    (p): p is RawProvider => !!p && typeof p === 'object' && typeof (p as RawProvider).id === 'string' && !!(p as RawProvider).id
  )
}

const ADAPTERS = new Set(['anthropic', 'openai', 'responses', 'jev'])

function normalizeModel(raw: unknown): PlusModelDef | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (typeof m.id !== 'string' || !m.id) return null
  const out: PlusModelDef = {
    id: m.id,
    name: typeof m.name === 'string' && m.name ? m.name : m.id,
    enabled: m.enabled === true
  }
  if (Array.isArray(m.tags)) {
    const tags = m.tags.filter((t): t is string => typeof t === 'string')
    if (tags.length > 0) out.tags = tags
  }
  if (typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow)) out.contextWindow = m.contextWindow
  if (typeof m.maxOutput === 'number' && Number.isFinite(m.maxOutput)) out.maxOutput = m.maxOutput
  return out
}

/** 一个服务商的投影（**不含 headers**；hasKey 由调用方传入布尔）。 */
function projectProvider(raw: RawProvider, hasKey: boolean): PlusProvider {
  const id = String(raw.id)
  const models = Array.isArray(raw.models)
    ? (raw.models as unknown[]).map(normalizeModel).filter((m): m is PlusModelDef => m !== null)
    : []
  const adapter = typeof raw.adapter === 'string' && ADAPTERS.has(raw.adapter) ? raw.adapter : 'openai'
  const out: PlusProvider = {
    id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : id,
    kind: raw.kind === 'custom' ? 'custom' : 'official',
    purpose: raw.purpose === 'decision' ? 'decision' : 'llm',
    adapter: adapter as PlusProvider['adapter'],
    apiHost: typeof raw.apiHost === 'string' ? raw.apiHost : '',
    accent: typeof raw.accent === 'string' ? raw.accent : '',
    enabled: raw.enabled === true,
    models,
    hasKey
  }
  if (typeof raw.docUrl === 'string' && raw.docUrl) out.docUrl = raw.docUrl
  if (typeof raw.threshold === 'number' && Number.isFinite(raw.threshold)) out.threshold = raw.threshold
  return out
}

/** 取当前模型设置（只读，不写盘）：配置里的服务商 / 模型 + 每个服务商有没有密钥（布尔）+ 加密是否可用。 */
export async function readModelsState(): Promise<ModelsState> {
  const m = rawModels()
  const raw = rawProviders(m)
  const keys = await Promise.all(raw.map((p) => hasSecret(String(p.id))))
  const activeModelId = typeof m.activeModelId === 'string' && m.activeModelId ? m.activeModelId : null
  const activeEffort: EffortLevel = isEffortLevel(m.activeEffort) ? m.activeEffort : 'default'
  return {
    providers: raw.map((p, i) => projectProvider(p, keys[i])),
    activeModelId,
    activeEffort,
    secretsAvailable: safeStorage.isEncryptionAvailable()
  }
}

export function providerSig(p: PlusProvider): string {
  return JSON.stringify(p)
}

export function baselineOf(st: ModelsState): ModelsBaseline {
  const sigs = new Map<string, string>()
  for (const p of st.providers) sigs.set(p.id, providerSig(p))
  return {
    sigs,
    activeModelId: st.activeModelId,
    activeEffort: st.activeEffort,
    secretsAvailable: st.secretsAvailable
  }
}

/** 与基线比：哪些服务商新增 / 变了（含模型与 hasKey）、哪些已删除、整段全量字段是否变了。 */
export function diffModels(base: ModelsBaseline, st: ModelsState): ModelsDiff {
  const changed: PlusProvider[] = []
  const ids = new Set<string>()
  for (const p of st.providers) {
    ids.add(p.id)
    if (base.sigs.get(p.id) !== providerSig(p)) changed.push(p)
  }
  const removed: string[] = []
  for (const id of base.sigs.keys()) if (!ids.has(id)) removed.push(id)
  const metaChanged =
    base.activeModelId !== st.activeModelId ||
    base.activeEffort !== st.activeEffort ||
    base.secretsAvailable !== st.secretsAvailable
  return { changed, removed, metaChanged }
}

export function snapshotFrame(st: ModelsState, rev: number, rid?: string): WebServerFrame {
  return {
    t: 'plus_models',
    ...(rid ? { rid } : {}),
    rev,
    providers: st.providers,
    activeModelId: st.activeModelId,
    activeEffort: st.activeEffort,
    secretsAvailable: st.secretsAvailable
  }
}

/** `config:changed` 的 keys 里哪些与模型设置有关（`models` = 配置，`secrets` = 密钥库伪键）。 */
export function modelsChangedByKeys(keys: readonly string[]): boolean {
  return keys.includes('models') || keys.includes('secrets')
}

/**
 * 模型设置下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class ModelsFeed {
  private rev = 0
  private base: ModelsBaseline | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  /** 上一轮 flush 还没跑完又来了变化：等它结束后再排一次，别把这次变化漏掉。 */
  private pending = false
  private running = false

  constructor(private readonly broadcast: () => ((f: WebServerFrame) => void) | null) {}

  /** 给一条连接发整份模型设置快照（hello / refresh / plus_models），并把基线挪到这一份。 */
  async snapshotTo(send: (f: WebServerFrame) => void, rid?: string): Promise<void> {
    const st = await readModelsState()
    send(snapshotFrame(st, ++this.rev, rid))
    this.base = baselineOf(st)
  }

  /** 配置 / 密钥有变化：去抖后只推变了的服务商与全量元字段。 */
  schedule(): void {
    if (this.stopped) return
    this.pending = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, MODELS_DEBOUNCE_MS)
  }

  stop(): void {
    this.stopped = true
    this.pending = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async flush(): Promise<void> {
    if (this.stopped || this.running) return
    const send = this.broadcast()
    // 没连接不发；没基线说明还没有任何连接收到过快照——两种情况都等下次连接再说。
    if (!send || !this.base) {
      this.pending = false
      return
    }
    this.pending = false
    this.running = true
    const revAtStart = this.rev
    try {
      const st = await readModelsState()
      if (this.stopped) return
      // 读状态期间有连接拿到了新快照（rev 前进、基线已换）：以那份为准，这次不再补发旧增量。
      if (this.rev !== revAtStart) return
      const d = diffModels(this.base, st)
      if (!d.changed.length && !d.removed.length && !d.metaChanged) return
      send({
        t: 'plus_models_delta',
        rev: ++this.rev,
        changed: d.changed,
        removed: d.removed,
        activeModelId: st.activeModelId,
        activeEffort: st.activeEffort,
        secretsAvailable: st.secretsAvailable
      })
      this.base = baselineOf(st)
    } catch (e) {
      console.warn('[remote-web] 模型设置增量下发失败：', (e as Error)?.message ?? e)
    } finally {
      this.running = false
      if (this.pending && !this.stopped) this.schedule()
    }
  }
}

/* ───────────── 写操作（plus_models_act） ───────────── */

const PROVIDER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/

function trimmed(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

type ActFail = { ok: false; error: PlusModelsError; message?: string }

function invalid(message: string): ActFail {
  return { ok: false, error: 'invalid', message }
}

/**
 * 改 / 新增一个服务商（按 id upsert）。已存在时以磁盘上那份为底只覆盖给出的字段——`headers`、`accent`、
 * 未知字段都原样保留；不存在时要求 name / adapter / apiHost 齐全（缺一个就没法发请求，不造半截服务商）。
 */
function saveProvider(providers: RawProvider[], raw: unknown): { ok: true; next: RawProvider[] } | ActFail {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid', message: 'provider 形状不对' }
  const p = raw as Record<string, unknown>
  const id = trimmed(p.id)
  if (!PROVIDER_ID_RE.test(id)) return { ok: false, error: 'invalid', message: '服务商 id 不合法（只允许字母、数字、点、下划线、连字符，最长 64）' }
  const idx = providers.findIndex((x) => x.id === id)
  const existing = idx >= 0 ? providers[idx] : null

  const patch: Record<string, unknown> = {}
  if ('name' in p) {
    const name = trimmed(p.name)
    if (!name || name.length > 80) return invalid('服务商名称不能为空，最长 80 字')
    patch.name = name
  }
  if ('kind' in p) {
    if (p.kind !== 'official' && p.kind !== 'custom') return invalid('kind 只能是 official / custom')
    patch.kind = p.kind
  }
  if ('purpose' in p) {
    if (p.purpose !== 'llm' && p.purpose !== 'decision') return invalid('purpose 只能是 llm / decision')
    patch.purpose = p.purpose
  }
  if ('adapter' in p) {
    if (typeof p.adapter !== 'string' || !ADAPTERS.has(p.adapter)) return invalid('adapter 只能是 anthropic / openai / responses / jev')
    patch.adapter = p.adapter
  }
  if ('apiHost' in p) {
    const host = trimmed(p.apiHost)
    if (!host || host.length > 500 || /\s/.test(host) || !/^https?:\/\//i.test(host)) {
      return invalid('apiHost 必须是以 http:// 或 https:// 开头的地址')
    }
    patch.apiHost = host
  }
  if ('enabled' in p) {
    if (typeof p.enabled !== 'boolean') return invalid('enabled 必须是布尔值')
    patch.enabled = p.enabled
  }
  if ('threshold' in p) {
    const t = p.threshold
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 1) return invalid('threshold 必须在 0 到 1 之间')
    patch.threshold = t
  }
  if ('docUrl' in p) {
    if (typeof p.docUrl !== 'string' || p.docUrl.length > 500) return invalid('docUrl 不合法')
    patch.docUrl = p.docUrl.trim()
  }
  if ('accent' in p) {
    if (typeof p.accent !== 'string' || p.accent.length > 32) return invalid('accent 不合法')
    patch.accent = p.accent.trim()
  }

  if (existing) {
    const nextP = { ...existing, ...patch }
    return { ok: true, next: providers.map((x, i) => (i === idx ? nextP : x)) }
  }
  if (!patch.name || !patch.adapter || !patch.apiHost) return invalid('新建服务商需要 name、adapter、apiHost')
  const created: RawProvider = {
    id,
    name: patch.name,
    kind: patch.kind ?? 'custom',
    purpose: patch.purpose ?? 'llm',
    accent: patch.accent ?? (patch.purpose === 'decision' ? '#6d5efc' : '#8a8a94'),
    adapter: patch.adapter,
    apiHost: patch.apiHost,
    enabled: patch.enabled ?? false,
    ...(patch.threshold !== undefined ? { threshold: patch.threshold } : {}),
    ...(patch.docUrl ? { docUrl: patch.docUrl } : {}),
    models: []
  }
  return { ok: true, next: [...providers, created] }
}

/** 删服务商：从 providers 里去掉，并带上 `removedProviders` 声明（不声明合并时会被磁盘那份保留回来）。 */
function removeProvider(providers: RawProvider[], rawId: unknown): { ok: true; id: string; next: RawProvider[] } | ActFail {
  const id = trimmed(rawId)
  if (!id) return invalid('id 不能为空')
  if (!providers.some((p) => p.id === id)) return { ok: false, error: 'not-found', message: `服务商不存在：${id}` }
  return { ok: true, id, next: providers.filter((p) => p.id !== id) }
}

function rawModelList(p: RawProvider): Record<string, unknown>[] {
  if (!Array.isArray(p.models)) return []
  return (p.models as unknown[]).filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
}

/**
 * 增 / 改模型（按 id upsert）。`contextWindow` / `maxOutput` 给 `null` = 清除该覆盖（删键，落盘不残留 null）；
 * 新增模型时自动启用该服务商（同 PC 的 `addModels`）。
 */
function saveModels(
  providers: RawProvider[],
  rawPid: unknown,
  rawModelsList: unknown
): { ok: true; next: RawProvider[] } | ActFail {
  const pid = trimmed(rawPid)
  if (!pid) return { ok: false, error: 'invalid', message: 'providerId 不能为空' }
  const idx = providers.findIndex((p) => p.id === pid)
  if (idx < 0) return { ok: false, error: 'not-found', message: `服务商不存在：${pid}` }
  if (!Array.isArray(rawModelsList) || rawModelsList.length === 0) return { ok: false, error: 'invalid', message: 'models 必须是非空数组' }

  const existing = rawModelList(providers[idx])
  const byId = new Map<string, Record<string, unknown>>()
  for (const m of existing) if (typeof m.id === 'string' && m.id) byId.set(m.id, m)

  const upserts: Record<string, unknown>[] = []
  let addedNew = false
  for (const raw of rawModelsList) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid', message: 'model 形状不对' }
    const mm = raw as Record<string, unknown>
    const mid = trimmed(mm.id)
    if (!mid || mid.length > 200 || /[\u0000-\u001f]/.test(mid)) {
      return { ok: false, error: 'invalid', message: '模型 id 不能为空、不能含控制字符、最长 200' }
    }
    const patch: Record<string, unknown> = {}
    if ('name' in mm) {
      if (typeof mm.name !== 'string' || mm.name.length > 200) return { ok: false, error: 'invalid', message: '模型名称不合法' }
      patch.name = mm.name.trim() || mid
    }
    if ('enabled' in mm) {
      if (typeof mm.enabled !== 'boolean') return { ok: false, error: 'invalid', message: 'enabled 必须是布尔值' }
      patch.enabled = mm.enabled
    }
    if ('tags' in mm) {
      if (!Array.isArray(mm.tags)) return { ok: false, error: 'invalid', message: 'tags 必须是字符串数组' }
      const tags = (mm.tags as unknown[])
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim())
      if (tags.some((t) => t.length > 40)) return { ok: false, error: 'invalid', message: '单个标签最长 40 字' }
      patch.tags = tags
    }
    for (const k of ['contextWindow', 'maxOutput'] as const) {
      if (!(k in mm)) continue
      const v = mm[k]
      if (v === null) {
        patch[k] = null
        continue
      }
      if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0 || v > 100_000_000) {
        return { ok: false, error: 'invalid', message: `${k} 必须是正整数（或 null 清除覆盖）` }
      }
      patch[k] = v
    }
    const prev = byId.get(mid)
    if (!prev) addedNew = true
    const merged: Record<string, unknown> = { ...(prev ?? { name: mid, enabled: true }), ...patch, id: mid }
    // 清除覆盖：删键而不是留 null（同 PC 的 updateModel：落盘的配置里不残留空字段）
    for (const k of ['contextWindow', 'maxOutput'] as const) if (merged[k] === null) delete merged[k]
    upserts.push(merged)
  }

  // 同 id 原地替换（保持顺序），新 id 追加到末尾（同 PC 的 addModels 追加语义）
  const byUpsert = new Map<string, Record<string, unknown>>()
  for (const u of upserts) byUpsert.set(String(u.id), u)
  const nextModels: Record<string, unknown>[] = []
  const placed = new Set<string>()
  for (const m of existing) {
    const id = typeof m.id === 'string' ? m.id : ''
    if (id && byUpsert.has(id)) {
      nextModels.push(byUpsert.get(id) as Record<string, unknown>)
      placed.add(id)
    } else {
      nextModels.push(m)
    }
  }
  for (const u of upserts) {
    const id = String(u.id)
    if (!placed.has(id)) {
      nextModels.push(u)
      placed.add(id)
    }
  }
  const cur = providers[idx]
  const nextP: RawProvider = { ...cur, models: nextModels, ...(addedNew && cur.enabled !== true ? { enabled: true } : {}) }
  return { ok: true, next: providers.map((p, i) => (i === idx ? nextP : p)) }
}

/** 删模型：从该服务商的 models 里去掉，并带上 `removedModels` 声明（不声明合并时会被磁盘那份补回末尾）。 */
function removeModels(
  providers: RawProvider[],
  rawPid: unknown,
  rawIds: unknown
): { ok: true; next: RawProvider[]; removedModels: Record<string, string[]> } | ActFail {
  const pid = trimmed(rawPid)
  if (!pid) return { ok: false, error: 'invalid', message: 'providerId 不能为空' }
  const idx = providers.findIndex((p) => p.id === pid)
  if (idx < 0) return { ok: false, error: 'not-found', message: `服务商不存在：${pid}` }
  if (!Array.isArray(rawIds)) return { ok: false, error: 'invalid', message: 'modelIds 必须是数组' }
  const ids = [...new Set((rawIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))]
  if (ids.length === 0) return { ok: false, error: 'invalid', message: 'modelIds 不能为空' }
  const existing = rawModelList(providers[idx])
  const have = new Set(existing.map((m) => (typeof m.id === 'string' ? m.id : '')))
  const missing = ids.filter((id) => !have.has(id))
  if (missing.length > 0) return { ok: false, error: 'not-found', message: `模型不存在：${missing.join(', ')}` }
  const drop = new Set(ids)
  const nextModels = existing.filter((m) => !(typeof m.id === 'string' && drop.has(m.id)))
  const next = providers.map((p, i) => (i === idx ? { ...p, models: nextModels } : p))
  return { ok: true, next, removedModels: { [pid]: ids } }
}

/**
 * 这次写之后 `activeModelId` 还是不是「启用的对话服务商 × 启用的模型」。
 * 是 → 原样保留；原本没选（null）→ 不替用户选；原本选着但现在悬空了（被删 / 被停用）→
 * 改选第一个可用模型（同 PC 的 `pickFirstUsableModel`），一个都没有才置空。
 */
function settleActiveModelId(raw: Record<string, unknown>, next: RawProvider[]): string | null {
  const cur = typeof raw.activeModelId === 'string' && raw.activeModelId ? raw.activeModelId : null
  if (!cur) return null
  const usable = (ref: string): boolean => {
    const i = ref.indexOf(':')
    if (i <= 0) return false
    const pid = ref.slice(0, i)
    const mid = ref.slice(i + 1)
    const p = next.find((x) => x.id === pid)
    if (!p || p.enabled !== true || (p.purpose ?? 'llm') !== 'llm') return false
    return rawModelList(p).some((m) => m.id === mid && m.enabled === true)
  }
  if (usable(cur)) return cur
  for (const p of next) {
    if (p.enabled !== true || (p.purpose ?? 'llm') !== 'llm') continue
    const m = rawModelList(p).find((x) => typeof x.id === 'string' && x.id && x.enabled === true)
    if (m) return `${String(p.id)}:${String(m.id)}`
  }
  return null
}

/** 写 `models` 段：与 PC 的 `config:set` 同一路径（`mergeModelsPatch` 合并 + `setConfigDetailed` 落盘）。 */
function writeProviders(
  next: RawProvider[],
  extra: { removedProviders?: string[]; removedModels?: Record<string, string[]> } = {}
): PlusModelsActResult {
  const raw = rawModels()
  const patch: Record<string, unknown> = {
    models: { ...raw, providers: next, activeModelId: settleActiveModelId(raw, next) }
  }
  if (extra.removedProviders?.length) patch.removedProviders = extra.removedProviders
  if (extra.removedModels && Object.keys(extra.removedModels).length > 0) patch.removedModels = extra.removedModels
  const r = setConfigDetailed(mergeModelsPatch(patch))
  if (!r.ok) {
    return { ok: false, error: 'write-failed', message: r.code ? `${r.code}${r.detail ? `：${r.detail}` : ''}` : undefined }
  }
  return { ok: true }
}

/** 设置 / 覆盖密钥（同 PC 的 `setApiKey` → `secrets:set`）。留空 = 不修改（清空走 `secret.delete`）。 */
async function setKey(rawPid: unknown, rawKey: unknown): Promise<PlusModelsActResult> {
  const id = trimmed(rawPid)
  if (!id) return invalid('providerId 不能为空')
  const providers = rawProviders()
  if (!providers.some((p) => p.id === id)) return { ok: false, error: 'not-found', message: `服务商不存在：${id}` }
  const key = trimmed(rawKey)
  const available = safeStorage.isEncryptionAvailable()
  if (!key) {
    // 留空 = 不修改（同 PC：清空交给「删除密钥」，避免误删已配置密钥）
    return { ok: true, hasKey: await hasSecret(id), available }
  }
  const res = await setSecret(id, key)
  if (!res.ok) {
    return res.available
      ? { ok: false, error: 'store-unreadable', message: '密钥库文件读不出来（损坏或被占用），为免覆盖掉还能救的内容，拒绝写入' }
      : { ok: false, error: 'unavailable', message: '本机没有可用的加密存储，无法保存密钥' }
  }
  // 同 PC 的 setApiKey：填入密钥即自动启用该服务商（清空 / 删除不动启用态）
  const cur = rawProviders()
  const target = cur.find((p) => p.id === id)
  if (target && target.enabled !== true) {
    const w = writeProviders(cur.map((p) => (p.id === id ? { ...p, enabled: true } : p)))
    if (!w.ok) console.warn('[remote-web] 密钥已保存，但自动启用服务商写盘失败：', w.message ?? w.error)
  }
  return { ok: true, hasKey: await hasSecret(id), available: res.available }
}

/** 删除密钥（同 PC 的「清除」→ `secrets:delete`）：不动启用态、幂等。 */
async function deleteKey(rawPid: unknown): Promise<PlusModelsActResult> {
  const id = trimmed(rawPid)
  if (!id) return invalid('providerId 不能为空')
  if (!rawProviders().some((p) => p.id === id)) return { ok: false, error: 'not-found', message: `服务商不存在：${id}` }
  await deleteSecret(id)
  return { ok: true, hasKey: await hasSecret(id), available: safeStorage.isEncryptionAvailable() }
}

async function runAct(act: unknown): Promise<PlusModelsActResult> {
  if (!act || typeof act !== 'object') return { ok: false, error: 'bad-action', message: 'act 形状不对' }
  const a = act as Record<string, unknown>
  const op = a.op
  if (op !== 'secret.set' && op !== 'secret.delete' && isConfigHeld()) {
    return { ok: false, error: 'busy', message: '电脑端正在导入配置，稍后再试' }
  }
  switch (op) {
    case 'provider.save': {
      const r = saveProvider(rawProviders(), a.provider)
      if (!r.ok) return r
      return writeProviders(r.next)
    }
    case 'provider.remove': {
      const r = removeProvider(rawProviders(), a.id)
      if (!r.ok) return r
      const w = writeProviders(r.next, { removedProviders: [r.id] })
      if (!w.ok) return w
      // 同 PC 的 removeProvider：一并清掉这个服务商的密钥
      await deleteSecret(r.id)
      return w
    }
    case 'model.save': {
      const r = saveModels(rawProviders(), a.providerId, a.models)
      if (!r.ok) return r
      return writeProviders(r.next)
    }
    case 'model.remove': {
      const r = removeModels(rawProviders(), a.providerId, a.modelIds)
      if (!r.ok) return r
      return writeProviders(r.next, { removedModels: r.removedModels })
    }
    case 'secret.set':
      return setKey(a.providerId, a.key)
    case 'secret.delete':
      return deleteKey(a.providerId)
    default:
      return { ok: false, error: 'bad-action', message: `不认识的模型设置操作：${String(op)}` }
  }
}

/**
 * `plus_models_act` 的通道处理：执行一条写操作，回 `plus_models_act_result`（只回发起连接，rid 原样带回）。
 * 缺 rid 回现有错误帧 `err`（没法关联回执）。变更本身由 `plus_models_delta` 广播（写盘 / 密钥变化事件触发）。
 */
export async function handlePlusModelsAct(send: (f: WebServerFrame) => void, rid: unknown, act: unknown): Promise<void> {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_models_act 缺少 rid，无法回执' })
    return
  }
  const reply = (result: PlusModelsActResult): void => send({ t: 'plus_models_act_result', rid, result })
  try {
    reply(await runAct(act as PlusModelsAct))
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    console.warn(`[remote-web] plus_models_act 执行异常（rid ${rid}）：${message}`)
    reply({ ok: false, error: 'error', message })
  }
}

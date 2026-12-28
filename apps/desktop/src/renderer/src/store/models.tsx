import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { seedProviders, type Provider, type ModelDef, type ProviderPurpose } from '../mock/models'
import type { EffortLevel } from '../../../preload'
import type { ConfigSetResult } from '../../../shared/config-protocol'
import { reportWarn } from '../log-bridge'
import {
  isSponsorConfigActive,
  type SponsorRelayConfig,
  type SponsorResolution
} from '../../../shared/sponsor'
import { BUNDLED_SPONSOR_PROVIDER } from '../../../shared/sponsor-default.generated'

/**
 * 模型配置（全局，与项目无关）。
 * 服务商清单/模型/默认模型为内存状态（种子来自 mock/models）；
 * **API 密钥不进渲染层**——只经 window.deva.secrets 交主进程加密保存，这里仅持有「是否已配置」的布尔态。
 */
interface ModelsContextValue {
  providers: Provider[]
  selectedProviderId: string
  selectedProvider: Provider | undefined
  selectProvider: (id: string) => void
  /**
   * 最近使用的模型 "providerId:modelId"——本应用不设显式「默认模型」，
   * 用户最后一次在对话输入框切换的模型即充当**新对话未选时的默认**（兜底回落）。
   */
  activeModelId: string | null
  activeModel: { provider: Provider; model: ModelDef } | null
  /** 记录一次模型选择为「最近使用」（由对话输入框的模型选择器调用）。 */
  setActiveModel: (providerId: string, modelId: string) => void
  /** 最近使用的思考等级（同 activeModelId：充当尚未定格思考等级的对话的默认）。 */
  activeEffort: EffortLevel
  /** 记录一次思考等级选择为「最近使用」（由对话输入框的思考等级选择器调用）。 */
  setActiveEffort: (level: EffortLevel) => void
  updateProvider: (
    id: string,
    patch: Partial<Pick<Provider, 'name' | 'apiHost' | 'enabled' | 'adapter' | 'threshold' | 'headers'>>
  ) => void
  toggleModel: (providerId: string, modelId: string) => void
  /** 改单个模型的显示名 / 上下文窗口 / 输出上限（模型详情页）；值为 undefined 即恢复自动。 */
  updateModel: (
    providerId: string,
    modelId: string,
    patch: Partial<Pick<ModelDef, 'name' | 'contextWindow' | 'maxOutput'>>
  ) => void
  addModel: (providerId: string, id: string) => void
  /** 批量添加模型：去重并跳过已存在，一次落盘。用于从服务端清单多选添加。 */
  addModels: (providerId: string, ids: string[]) => void
  removeModel: (providerId: string, modelId: string) => void
  /**
   * 新建自定义服务商。purpose 决定其能力轴：
   * 'llm'（默认）= 对话模型（adapter openai，可切协议）；
   * 'decision' = 决策模型（adapter 固定 jev，带默认触发阈值，不生成文本、不入对话选择器）。
   * 返回新服务商 id（对话区「接入模型」引导据此写入地址/密钥/模型）。
   */
  addCustomProvider: (name: string, purpose?: ProviderPurpose) => string
  /**
   * 用官方预置一键套用到某个（自定义）服务商：覆盖名称/协议/地址/文档/品牌色，并替换模型清单。
   * 不改 kind（保持自定义）与 enabled（是否启用交由用户），也不动密钥。
   */
  applyPreset: (providerId: string, preset: Provider) => void
  /** 删除服务商（含其密钥、悬空默认模型的清理）；官方预置恢复为初始状态而不移出清单。 */
  removeProvider: (id: string) => void
  // 密钥（安全存储，不回显明文）
  hasKey: (providerId: string) => boolean
  setApiKey: (providerId: string, key: string) => Promise<{ ok: boolean; available: boolean }>
  /** 当前环境是否支持加密存储（否则拒绝保存密钥，UI 需降级提示） */
  secretsAvailable: boolean
  /** 持久化配置是否已载入：之前 providers 只是种子（无模型），据此判「无可用模型」会在启动瞬间误判。 */
  ready: boolean
}

const ModelsContext = createContext<ModelsContextValue | null>(null)

export function findActive(providers: Provider[], activeId: string | null) {
  if (!activeId) return null
  // 按首个冒号切分：providerId 由本应用生成、无冒号，而模型 id 可以带冒号（Ollama 的 `qwen3:8b`），
  // 不能 split(':') 解构——那样 mid 只剩 `qwen3`，解析失败即误报「尚未选择模型」。
  const idx = activeId.indexOf(':')
  if (idx <= 0) return null
  const pid = activeId.slice(0, idx)
  const mid = activeId.slice(idx + 1)
  const provider = providers.find((p) => p.id === pid)
  const model = provider?.models.find((mm) => mm.id === mid)
  return provider && model ? { provider, model } : null
}

/** 是否至少有一个可在对话里选用的模型（已启用的对话服务商 × 已启用模型；与输入框模型选择器同口径）。 */
export function hasUsableModel(providers: Provider[]): boolean {
  return providers.some(
    (p) => p.enabled && (p.purpose ?? 'llm') === 'llm' && p.models.some((mm) => mm.enabled)
  )
}

/**
 * 取「第一个可用的对话模型」，形如 `providerId:modelId`；一个都没有时返回 `null`。
 *
 * 口径与 [`hasUsableModel`] 完全一致：只挑**已启用的对话服务商（purpose='llm'）× 其下已启用的模型**，
 * 被停用的服务商 / 模型都不算。顺序沿用 `providers` 与 `models` 的既有顺序（稳定、可推理，不随机挑）。
 *
 * 用途：当「当前激活的模型因删除/停用服务商而失效」时，用它重选一个仍然可用的模型，避免新开会话
 * 落到「选择模型」空态；实在没有可用模型才由调用方置 `null`（不造模型）。**它只计算、不写盘。**
 */
export function pickFirstUsableModel(providers: Provider[]): string | null {
  for (const p of providers) {
    if (!p.enabled || (p.purpose ?? 'llm') !== 'llm') continue
    const mm = p.models.find((m) => m.enabled)
    if (mm) return `${p.id}:${mm.id}`
  }
  return null
}

/**
 * 「已启用的对话服务商 × 已启用模型」分组，去掉空组。
 *
 * 口径：`purpose` 缺省按 `'llm'`；决策模型（如 Jev）不生成文本，不列；服务商 / 模型被停用都不列。
 * 任务模型选择器、最近事项模型设置、输入框模型菜单共用这一份，避免各处各写一遍筛选条件后漂移。
 */
export function enabledLlmGroups(providers: Provider[]): { p: Provider; models: ModelDef[] }[] {
  return providers
    .filter((p) => p.enabled && (p.purpose ?? 'llm') === 'llm')
    .map((p) => ({ p, models: p.models.filter((m) => m.enabled) }))
    .filter((g) => g.models.length > 0)
}

// config.json 允许手改，也有外部工具写入，载入时逐条整理：格式不对的只丢这一条。
// 若任由某条抛错，载入会落到兜底，随后默认种子回写，用户全部服务商与模型都被清掉。
function normalizeModel(raw: unknown): ModelDef | null {
  const mm = raw as Partial<ModelDef> | null
  if (!mm || typeof mm !== 'object' || typeof mm.id !== 'string' || !mm.id) return null
  return {
    ...mm,
    id: mm.id,
    name: typeof mm.name === 'string' ? mm.name : mm.id,
    enabled: mm.enabled === true
  }
}

function normalizeProvider(raw: unknown): Provider | null {
  const p = raw as Partial<Provider> | null
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) return null
  const models = Array.isArray(p.models) ? (p.models as unknown[]) : []
  return {
    ...p,
    id: p.id,
    name: typeof p.name === 'string' ? p.name : p.id,
    apiHost: typeof p.apiHost === 'string' ? p.apiHost : '',
    enabled: p.enabled === true,
    models: models.map(normalizeModel).filter((mm): mm is ModelDef => mm !== null)
  } as Provider
}

/**
 * 待删簿记的核心减法：待删 key 减去**本次真正写盘**的 key。
 *
 * 两种簿记（provider 列表 / providerId → modelId 列表）共用这一份，不再复制第二份规则：
 * 只能减掉本次写盘的那些 key，不能整体清空——删 A 的写盘还在路上时用户又删了 B，会并发发起第二次写盘
 * （簿记已是 [A,B]）。若 A 先回来就整体清空，B 那次写盘失败时 B 已经丢了，而主进程没删成 B。
 */
function subtractWritten<T extends string>(pending: readonly T[], written: readonly T[]): T[] {
  const done = new Set(written)
  return pending.filter((x) => !done.has(x))
}

/**
 * 写盘成功后，把「本次已声明的删除」从 provider 待删簿记里减掉，返回剩下的。
 *
 * 抽成纯函数是为了让规则可测（`npm test` 之外用一次性脚本也能验）。规则本身很关键：见上面 `subtractWritten`。
 */
export function settleRemovedProviders(pending: readonly string[], written: readonly string[]): string[] {
  return subtractWritten(pending, written)
}

/** 同上，用于 model 待删簿记：按 provider 分桶做同一份减法，减空的桶直接删掉（不在配置里留 `pid: []`）。 */
export function settleRemovedModels(
  pending: Readonly<Record<string, string[]>>,
  written: Readonly<Record<string, string[]>>
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [pid, ids] of Object.entries(pending)) {
    const rest = subtractWritten(ids, written[pid] ?? [])
    if (rest.length > 0) out[pid] = rest
  }
  return out
}

/** 种子服务商的独立副本（模型深拷贝、purpose 落定）：初始清单与删除官方服务商时的复位共用。 */
function freshSeed(p: Provider): Provider {
  return { ...p, purpose: p.purpose ?? 'llm', models: p.models.map((mm) => ({ ...mm })) }
}

/** 读主进程的密钥状态：已配置密钥的 providerId 列表 + 加密存储是否可用。读不出来返回 null（调用方保持原样）。 */
async function readSecretState(): Promise<{ ids: string[]; available: boolean } | null> {
  try {
    const [ids, available] = await Promise.all([
      window.deva.secrets.list(),
      window.deva.secrets.available()
    ])
    return { ids, available }
  } catch {
    /* 首次运行或不可用 */
    return null
  }
}

/** 打包时随包内置的赞助商中转站（若配置为空或已过有效期则为 null）。 */
function bundledSponsorProvider(): Provider | null {
  const bundled = BUNDLED_SPONSOR_PROVIDER
  return bundled && isSponsorConfigActive(bundled) ? sponsorToProvider(bundled) : null
}

/** 远程赞助商中转站配置 → 应用内服务商（官方预置，置顶展示）。 */
function sponsorToProvider(cfg: SponsorRelayConfig): Provider {
  return {
    id: cfg.id,
    name: cfg.name,
    kind: 'official',
    purpose: 'llm',
    accent: cfg.accent,
    adapter: cfg.adapter,
    apiHost: cfg.apiHost,
    ...(cfg.docUrl ? { docUrl: cfg.docUrl } : {}),
    enabled: false,
    models: [],
    sponsor: {
      badge: cfg.badge,
      ...(cfg.logo ? { logo: cfg.logo } : {}),
      ...(cfg.description ? { description: cfg.description } : {})
    }
  }
}

export function ModelsProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [providers, setProviders] = useState<Provider[]>(() => seedProviders.map(freshSeed))
  const [selectedProviderId, setSelectedProviderId] = useState<string>(seedProviders[0].id)
  // 赞助商内置中转站：默认用打包时集成的配置，启动验证后按远端结果更新或移除（null）
  const [sponsorProvider, setSponsorProvider] = useState<Provider | null>(bundledSponsorProvider)
  // 已知的赞助商内置中转站服务商 id（用于验证失败为「不存在 / 过期」时连同旧配置一起清除）
  const sponsorIdRef = useRef<string | null>(BUNDLED_SPONSOR_PROVIDER?.id ?? null)
  // 不内置默认模型，也不设显式「默认」入口：新用户首次在对话输入框选择模型后即记为「最近使用」，
  // 之后新对话默认沿用它（在此之前对话顶部显示「选择模型」）。
  const [activeModelId, setActiveModelId] = useState<string | null>(null)
  const [activeEffort, setActiveEffort] = useState<EffortLevel>('default')

  // providerId -> 是否已配置密钥；以及加密是否可用
  const [keyStatus, setKeyStatus] = useState<Record<string, boolean>>({})
  const [secretsAvailable, setSecretsAvailable] = useState(true)

  // 配置载入完成前不回写，避免用默认种子覆盖已存 ~/.deva-plus/config.json
  const [hydrated, setHydrated] = useState(false)

  /**
   * 已删除、但**尚未确认写盘成功**的服务商 id。
   *
   * 为什么不直接用 `providers` 的差集：主进程的 models 写入是「整段替换 + 保留它认识、而本次补丁里没有的
   * provider」，因为导入可能在这一瞬间并入了新 provider。所以删除必须**显式声明**，主进程才知道「这些是
   * 用户主动删的，不是它不知道的」。
   *
   * 为什么是 ref 而不是 state：只求「回写那一刻的值」，进 state 会让回写 effect 多一次渲染、
   * 多一轮写盘。它**绝不能进 effect 的 deps**——写成功后清空会再触发一次回写，形成自激循环，
   * 正好破坏 config.ts 那句「刻意不广播，避免刷新循环」的保护。
   *
   * 生命周期：`removeProvider` 里追加 → 回写成功后清掉**本次已声明的那批** → 回写失败/抛错则原样保留，
   * 下次回写继续声明。清了就等于「这次删除永久放弃」：主进程没删，后续别的路径的合并写会把 provider 带回来。
   *
   * ⚠️ 目前会产生删除的有两处：`removeProvider`（下方）与「赞助商中转站过期后被移出清单」
   * （`sponsorProvider` 为 null 的那个 effect）。将来若加「批量清空」「重置为预置」这类入口，
   * 必须同样往这里记，否则删除不生效（主进程会把它当成「它不知道的 provider」保留下来）。
   */
  const removedProvidersRef = useRef<string[]>([])

  /**
   * 已删除、但**尚未确认写盘成功**的模型：providerId → modelId 列表。
   *
   * 与 `removedProvidersRef` 同形同因：主进程对同一个 provider 的 `models` 数组也是「以补丁为准 + 把磁盘上多
   * 出来、补丁里没有的模型追加回来」（导入 / magpie 刚写进来的模型不能被旧快照抹掉）。不显式声明删除，
   * 被删的模型会被当成「别处并进来的」补回末尾——用户删了模型，重启后又回来了。
   *
   * 同样是 ref 而不是 state，同样**不能进 effect 的 deps**，生命周期与 provider 那份完全一致：
   * `removeModel` 里追加 → 写盘成功后减掉本次已声明的那批 → 失败/抛错保留。
   *
   * 入口约束：**只有 Trash 那一个删除入口**（`removeModel`）。将来加「批量清空模型」之类的入口必须同样往这里记。
   */
  const removedModelsRef = useRef<Record<string, string[]>>({})

  // 外部批量改动（导入）后递增，用来重跑下面的载入 effect。
  const [reloadNonce, setReloadNonce] = useState(0)

  // 载入持久化的模型配置（~/.deva-plus/config.json 的 models 段），与默认种子合并。
  // reloadNonce 变化时重跑：主进程「从原版导入」这类外部批量改动会经 config:changed 递增它，
  // 否则本 store 只在挂载时读一次，用户会看到「导完了模型列表还是空的」。
  //
  // **密钥状态并在这里一起读**（原先是 deps 为 [] 的独立 effect，全进程只读一次）：
  // magpie 之类插件把 apiKey 写进 secrets.json 后，「未配置密钥」的角标必须跟着消失，
  // 而这件事只有跟着这次重载一起读才可能发生。两份数据并行取、各自独立失败：
  // 密钥读不出来不该让模型列表退回默认种子，配置读不出来也不该让密钥状态留在空态。
  useEffect(() => {
    let alive = true
    void (async () => {
      const [cfg, secret] = await Promise.all([
        /* 读配置失败：`cfg` 为 null，下游全部走「沿用默认种子」分支，等价于原来的 catch。 */
        window.deva.config.get().catch(() => null),
        readSecretState()
      ])
      if (!alive) return
      if (secret) {
        setKeyStatus(Object.fromEntries(secret.ids.map((id) => [id, true])))
        setSecretsAvailable(secret.available)
      }
      try {
        const saved = cfg?.models as
          | { providers?: unknown; activeModelId?: unknown; activeEffort?: EffortLevel }
          | undefined
        const savedProviders = Array.isArray(saved?.providers)
          ? saved.providers.map(normalizeProvider).filter((p): p is Provider => p !== null)
          : []
        if (savedProviders.length > 0) {
          // 已保存的为准，并追加用户尚未见过的新内置服务商（保留用户编辑 + 呈现新预置，
          // 含新引入的决策模型 typesafe——老配置无该项时自动补齐）。
          const savedIds = new Set(savedProviders.map((p) => p.id))
          const merged = [...savedProviders, ...seedProviders.filter((p) => !savedIds.has(p.id))]
          // 向后兼容：既有配置里未带 purpose 的服务商一律视为对话模型（'llm'），显式落定以便持久化。
          setProviders(
            merged.map((p) => ({
              ...p,
              purpose: p.purpose ?? 'llm',
              models: p.models.map((mm) => ({ ...mm }))
            }))
          )
        }
        if (saved && 'activeModelId' in saved)
          setActiveModelId(typeof saved.activeModelId === 'string' ? saved.activeModelId : null)
        if (saved?.activeEffort) setActiveEffort(saved.activeEffort)
      } catch {
        /* 无配置 / 读取失败：沿用默认种子 */
      } finally {
        setHydrated(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [reloadNonce])

  // 窗口重新可见 / 重新获得焦点时补读一次密钥状态。
  //
  // 主进程内的密钥改动现在会经 `config:changed` 的伪键 `secrets` 广播（见下面 onChanged），这里是
  // **兜底**：广播漏掉的路径（老 preload 没有 onChanged、外部进程直接改 secrets.json、订阅建立前
  // 已发生的改动）不会发任何事件，用户在别处配好密钥切回 Deva，角标就会一直挂着。
  // 只更新 keyStatus / secretsAvailable，不碰 providers，因此不会引发下面的回写 effect。
  useEffect(() => {
    let alive = true
    const reread = (): void => {
      if (document.visibilityState === 'hidden') return
      void readSecretState().then((s) => {
        if (!alive || !s) return
        setKeyStatus(Object.fromEntries(s.ids.map((id) => [id, true])))
        setSecretsAvailable(s.available)
      })
    }
    window.addEventListener('focus', reread)
    document.addEventListener('visibilitychange', reread)
    return () => {
      alive = false
      window.removeEventListener('focus', reread)
      document.removeEventListener('visibilitychange', reread)
    }
  }, [])

  // 主进程外部改动广播：`models` 段变了重载服务商清单；伪键 `secrets`（不是 config.json 的键）表示
  // 密钥库变了（主进程 `publishSecretsChanged()`，IPC 与手机端写入都会发），只重读密钥状态刷新
  // 「已配置密钥」角标，不碰 providers、不触发回写 effect。别的键（layout 等）与本 store 无关，忽略。
  // 防御：preload 未及时更新时 onChanged 可能不存在，此时退化为「只在挂载时读一次」（旧行为），不让面板崩。
  useEffect(() => {
    const onChanged = window.deva.config.onChanged
    if (typeof onChanged !== 'function') return
    return onChanged((p) => {
      if (p.keys.includes('models')) setReloadNonce((n) => n + 1)
      if (p.keys.includes('secrets')) {
        void readSecretState().then((s) => {
          if (!s) return
          setKeyStatus(Object.fromEntries(s.ids.map((id) => [id, true])))
          setSecretsAvailable(s.available)
        })
      }
    })
  }, [])

  // 订阅启动验证结果：未验证 / 网络失败（verified=false）时沿用打包时的默认集成配置；
  // 远端明确不存在 / 停用 / 过期（verified=true 且 provider=null）则移除赞助商服务商及其模型。
  useEffect(() => {
    let alive = true
    const apply = (res: SponsorResolution | null | undefined): void => {
      if (!alive || !res || !res.verified) return
      if (res.provider && isSponsorConfigActive(res.provider)) {
        sponsorIdRef.current = res.provider.id
        setSponsorProvider(sponsorToProvider(res.provider))
      } else {
        // 远端验证成功且不存在 / 已过期：记住当前配置里的 id 以便连同旧的已保存服务商一起清除
        if (res.provider) sponsorIdRef.current = res.provider.id
        setSponsorProvider(null)
      }
    }
    void window.deva.sponsor
      .getConfig()
      .then(apply)
      .catch(() => {
        /* 主进程不可用：继续使用内置默认配置 */
      })
    const off = window.deva.sponsor.onChanged(apply)
    return () => {
      alive = false
      off()
    }
  }, [])

  // 把赞助商中转站并入服务商清单：已有则只更新远程元数据（保留用户已配的启用态 / 模型），
  // 没有则插到最前面（输入框模型选择器等处自然置顶）；
  // 远端验证为不存在 / 过期时，把内置赞助商及由它套用出来的服务商配置一并清除。
  //
  // 过期赞助商被移出清单时必须**同时写进 `removedProvidersRef`**（本仓的删除声明口径）：
  // 主进程的 models 段是「整段替换 + 保留它不认识的 provider」，光把 id 从这份清单里 filter 掉，
  // 主进程会把它当成「别处刚并进来的」保留回来——过期赞助商就永远删不掉（上游原版没有这层合并语义，
  // 只 filter 就够；合并口径下必须显式声明）。声明与删项同处一个 updater，回写 effect 由随之而来的
  // 那一轮渲染触发，正好把声明一起带上。
  useEffect(() => {
    if (!hydrated) return
    setProviders((list) => {
      const declareRemoved = (gone: Provider[]): void => {
        const ids = gone.map((p) => p.id).filter(Boolean)
        if (!ids.length) return
        removedProvidersRef.current = [...new Set([...removedProvidersRef.current, ...ids])]
      }
      if (!sponsorProvider) {
        const known = new Set<string>()
        if (sponsorIdRef.current) known.add(sponsorIdRef.current)
        if (BUNDLED_SPONSOR_PROVIDER) known.add(BUNDLED_SPONSOR_PROVIDER.id)
        const isSponsorEntry = (p: Provider): boolean => Boolean(p.sponsor) || known.has(p.id)
        const gone = list.filter(isSponsorEntry)
        if (!gone.length) return list
        declareRemoved(gone)
        return list.filter((p) => !isSponsorEntry(p))
      }
      // 换了一个赞助商（或旧 id 的残留）：除当前这枚以外的赞助商条目一并清掉，同样要声明删除。
      const stale = list.filter((p) => p.sponsor && p.id !== sponsorProvider.id)
      if (stale.length) declareRemoved(stale)
      const cleaned = list.filter((p) => !(p.sponsor && p.id !== sponsorProvider.id))
      const idx = cleaned.findIndex((p) => p.id === sponsorProvider.id)
      if (idx < 0) return [sponsorProvider, ...cleaned]
      const cur = cleaned[idx]
      const next: Provider = {
        ...cur,
        name: sponsorProvider.name,
        accent: sponsorProvider.accent,
        adapter: sponsorProvider.adapter,
        apiHost: sponsorProvider.apiHost,
        sponsor: sponsorProvider.sponsor,
        ...(sponsorProvider.docUrl ? { docUrl: sponsorProvider.docUrl } : {})
      }
      if (!sponsorProvider.docUrl) delete next.docUrl
      return [...cleaned.slice(0, idx), next, ...cleaned.slice(idx + 1)]
    })
  }, [hydrated, sponsorProvider])

  // 服务商被清除后，顺带清理指向已不存在的服务商的当前选择（选中项 / 最近使用模型）。
  useEffect(() => {
    if (!hydrated) return
    const ids = new Set(providers.map((p) => p.id))
    setSelectedProviderId((cur) => (ids.has(cur) ? cur : (providers[0]?.id ?? '')))
    setActiveModelId((cur) => {
      if (!cur) return cur
      const idx = cur.indexOf(':')
      return idx > 0 && ids.has(cur.slice(0, idx)) ? cur : null
    })
  }, [hydrated, providers])

  // 变更后回写（仅在 hydrate 之后）。密钥不在此列——始终只在主进程加密存储。
  //
  // 补丁里带 `removedProviders` / `removedModels`：主进程对 models 段做「整段替换 + 保留它不认识的 provider +
  // 按这里声明删除」，不声明删除的话，被删的 provider / 模型会被当成「导入刚并进来的」保留回来。
  // 两个键都只在有待删项时才带：没有就不传，补丁形态与从前一致，也不给主进程传空数组 / 空对象。
  //
  // 写成 async 并检查返回值：旧契约是 `Promise<{ ok: true }>`，没有失败态，于是写盘失败被默默吞掉——
  // 用户删了服务商，重启后又回来，界面还提示删成功了。现在主进程回 ConfigSetResult，失败要能看见。
  //
  // 回收 ref 的规则（三条都不能动）：
  //  1. 成功清空，**queued:true 也清**：主进程在导入期间把整个 patch（含两个待删键）推进队列，
  //     drain 时照样会用它；不清的话同一次删除会在后续每次回写里重复声明，让「ref 何时清空」变得不可推理。
  //  2. 失败（ok:false）必须保留：清了等于这次删除永久放弃，而主进程那边没删。
  //  3. 抛异常/通道不可用同样保留，并留 console 出口。
  useEffect(() => {
    if (!hydrated) return
    void (async () => {
      const removed = removedProvidersRef.current
      const removedModels = removedModelsRef.current
      // models 段整块替换（config:set 只做顶层浅合并），新增的兄弟字段必须一并写，漏写即被清掉。
      let r: ConfigSetResult
      try {
        r = await window.deva.config.set({
          models: { providers, activeModelId, activeEffort },
          // 没有待删项时不写这两个键：让补丁形态与从前一致，避免给主进程传空数组 / 空对象。
          ...(removed.length ? { removedProviders: removed } : {}),
          ...(Object.keys(removedModels).length ? { removedModels } : {})
        })
      } catch (e) {
        // 通道异常：保住两份 ref，下次回写继续声明这批删除。
        reportWarn('[models] config write threw', e)
        return
      }
      // 这里**不加 unmounted 守卫**：ref 的回收不依赖组件还在不在，写成功就该收 ——
      // 若因为 effect 被新一轮渲染顶掉（用户连点两次）而跳过清空，那批删除会一直被重复声明。
      //
      // 回收时**只减掉本次真正写盘的那些 key**（不是整体清空），理由见 `subtractWritten`：
      // 两次并发写盘互不踩踏。provider 与 model 两份簿记共用同一份减法。
      if (r?.ok) {
        removedProvidersRef.current = settleRemovedProviders(removedProvidersRef.current, removed)
        removedModelsRef.current = settleRemovedModels(removedModelsRef.current, removedModels)
      } else {
        reportWarn('[models] config write failed', r?.error)
      }
    })()
  }, [hydrated, providers, activeModelId, activeEffort])

  const patchProvider = (id: string, fn: (p: Provider) => Provider): void =>
    setProviders((list) => list.map((p) => (p.id === id ? fn(p) : p)))

  const value = useMemo<ModelsContextValue>(
    () => ({
      providers,
      selectedProviderId,
      selectedProvider: providers.find((p) => p.id === selectedProviderId),
      selectProvider: setSelectedProviderId,
      activeModelId,
      activeModel: findActive(providers, activeModelId),
      setActiveModel: (pid, mid) => setActiveModelId(`${pid}:${mid}`),
      activeEffort,
      setActiveEffort,
      updateProvider: (id, patch) => {
        patchProvider(id, (p) => {
          const next = { ...p, ...patch }
          // 清空自定义请求头：删键而不是留 undefined / 空表，落盘的配置里不残留空字段。
          if (!next.headers || Object.keys(next.headers).length === 0) delete next.headers
          return next
        })
        // 停用服务商时，若当前激活模型属于它则失效 → **重选**该服务商停用后仍可用的第一个模型
        // （含其「停用态」生效后的结果），一个都没有才置空；不静默清成空态。
        if (patch.enabled === false) {
          setActiveModelId((cur) => {
            if (!cur || cur.split(':')[0] !== id) return cur
            const next = providers.map((p) => (p.id === id ? { ...p, enabled: false } : p))
            return pickFirstUsableModel(next)
          })
        }
      },
      toggleModel: (pid, mid) =>
        patchProvider(pid, (p) => ({
          ...p,
          models: p.models.map((mm) => (mm.id === mid ? { ...mm, enabled: !mm.enabled } : mm))
        })),
      updateModel: (pid, mid, patch) =>
        patchProvider(pid, (p) => ({
          ...p,
          models: p.models.map((mm) => {
            if (mm.id !== mid) return mm
            const next = { ...mm, ...patch }
            // 恢复自动：删键而不是留 undefined，落盘的配置里不残留空字段。
            if (next.contextWindow === undefined) delete next.contextWindow
            if (next.maxOutput === undefined) delete next.maxOutput
            return next
          })
        })),
      // 新增模型即启用：模型本身 enabled:true，并顺带启用所属服务商
      //（服务商被禁用则模型不可用），使刚添加的模型立即可选。
      addModel: (pid, id) =>
        patchProvider(pid, (p) =>
          p.models.some((mm) => mm.id === id)
            ? p
            : { ...p, enabled: true, models: [...p.models, { id, name: id, enabled: true }] }
        ),
      addModels: (pid, ids) =>
        patchProvider(pid, (p) => {
          const have = new Set(p.models.map((mm) => mm.id))
          const fresh: ModelDef[] = []
          for (const raw of ids) {
            const id = raw.trim()
            if (!id || have.has(id)) continue // 跳过空串、已存在、以及本批次内重复
            have.add(id)
            fresh.push({ id, name: id, enabled: true })
          }
          return fresh.length ? { ...p, enabled: true, models: [...p.models, ...fresh] } : p
        }),
      removeModel: (pid, mid) => {
        // 先记账：同一个 provider 的 models 数组也是「以补丁为准 + 磁盘上多出来的补回末尾」，
        // 不声明删除，这个模型会被当成「别处并进来的」回来（与 `removeProvider` 同形同因）。
        // 记的是 ref，不触发渲染——回写由下面 `patchProvider` 引起的那一轮负责带上。
        removedModelsRef.current = {
          ...removedModelsRef.current,
          [pid]: [...new Set([mid, ...(removedModelsRef.current[pid] ?? [])])]
        }
        patchProvider(pid, (p) => ({ ...p, models: p.models.filter((mm) => mm.id !== mid) }))
        // 删掉的正是当前激活模型 → 不能直接清空（会让新会话落回「选择模型」空态）。
        // 与删/停用服务商同口径：从「删掉该模型后」的 providers 里重选第一个可用模型，无可用才置空。
        setActiveModelId((cur) => {
          if (cur !== `${pid}:${mid}`) return cur
          const next = providers.map((p) =>
            p.id === pid ? { ...p, models: p.models.filter((mm) => mm.id !== mid) } : p
          )
          return pickFirstUsableModel(next)
        })
      },
      removeProvider: (id) => {
        // 先记账：models 段是「整段替换 + 保留主进程不认识的 provider」，不显式声明，主进程会把它当成
        // 「导入刚并进来的那个」保留下来，用户的删除重启后又回来了。
        // 记的是 ref，不触发渲染——回写由下面的 setProviders 引起的那一轮负责带上。
        removedProvidersRef.current = [...new Set([...removedProvidersRef.current, id])]
        // 一并清理密钥、选中项与悬空默认模型；密钥删除交主进程（明文不经渲染层）
        void window.deva.secrets.delete(id)
        // 官方预置不移出清单，而是恢复为初始状态（未启用、预置模型）：没了密钥又未启用，设置页列表即不再显示，
        // 对话区的接入引导仍能再选它。移出清单的话，引导卡里要到重启、载入时从种子补回才有它。
        const seed = seedProviders.find((p) => p.id === id) ?? (sponsorProvider?.id === id ? sponsorProvider : undefined)
        if (seed) {
          setProviders((list) => list.map((p) => (p.id === id ? freshSeed(seed) : p)))
        } else {
          setProviders((list) => list.filter((p) => p.id !== id))
          setSelectedProviderId((cur) => {
            if (cur !== id) return cur
            const remaining = providers.filter((p) => p.id !== id)
            return remaining[0]?.id ?? ''
          })
        }
        // 删掉/恢复的正是当前激活模型所属服务商时，不能直接清空——先重选剩余可用的第一个模型，
        // 一个都没有才置空（不造模型）。与停用分支同一口径（pickFirstUsableModel）。
        setActiveModelId((cur) => {
          if (!cur || cur.split(':')[0] !== id) return cur
          const next = seed
            ? providers.map((p) => (p.id === id ? freshSeed(seed) : p))
            : providers.filter((p) => p.id !== id)
          return pickFirstUsableModel(next)
        })
        setKeyStatus((s) => {
          const next = { ...s }
          delete next[id]
          return next
        })
      },
      applyPreset: (pid, preset) =>
        patchProvider(pid, (p) => {
          const next: Provider = {
            ...p,
            name: preset.name,
            apiHost: preset.apiHost,
            adapter: preset.adapter,
            accent: preset.accent,
            docUrl: preset.docUrl,
            // 深拷贝预置模型，避免与预置目录共享引用
            models: preset.models.map((mm) => ({ ...mm }))
          }
          // 换成非赞助商预置时去掉旧赞助商标记
          if (preset.sponsor) next.sponsor = preset.sponsor
          else delete next.sponsor
          return next
        }),
      addCustomProvider: (name, purpose = 'llm') => {
        const id = `custom-${Date.now()}`
        const isDecision = purpose === 'decision'
        const created: Provider = {
          id,
          name: name || (isDecision ? '自定义决策模型' : '自定义服务商'),
          kind: 'custom',
          purpose,
          accent: isDecision ? '#6d5efc' : '#8a8a94',
          // 决策模型仅有 jev 一种协议（不生成文本，走独立决策运行时）；对话模型默认 OpenAI 兼容。
          adapter: isDecision ? 'jev' : 'openai',
          apiHost: 'https://',
          enabled: false,
          ...(isDecision ? { threshold: 0.6 } : {}),
          models: []
        }
        setProviders((list) => [...list, created])
        setSelectedProviderId(id)
        // 只在**当前没有激活模型**时才用新服务商补一个可用模型（用户已有选择时一律不抢）。
        // 新服务商是空壳（enabled:false / models:[]），通常此时没有可用模型，那就不设空值。
        setActiveModelId((cur) => cur ?? pickFirstUsableModel([created]))
        return id
      },
      hasKey: (providerId) => Boolean(keyStatus[providerId]),
      setApiKey: async (providerId, key) => {
        const res = await window.deva.secrets.set(providerId, key)
        if (res.ok) {
          setKeyStatus((s) => ({ ...s, [providerId]: Boolean(key) }))
          // 填入密钥即自动启用该服务商，省去手动开关（清空密钥不动启用态）
          if (key) patchProvider(providerId, (p) => (p.enabled ? p : { ...p, enabled: true }))
        }
        return res
      },
      secretsAvailable,
      ready: hydrated
    }),
    [providers, selectedProviderId, activeModelId, activeEffort, keyStatus, secretsAvailable, hydrated, sponsorProvider]
  )

  return <ModelsContext.Provider value={value}>{children}</ModelsContext.Provider>
}

export function useModels(): ModelsContextValue {
  const ctx = useContext(ModelsContext)
  if (!ctx) throw new Error('useModels 必须在 ModelsProvider 内使用')
  return ctx
}

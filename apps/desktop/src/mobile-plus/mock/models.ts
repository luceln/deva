import type {
  PlusModelPatch,
  PlusModelSettingsData,
  PlusModelSource,
  PlusProvider,
  PlusProviderAdapter
} from '../plus-types'

/**
 * mock 的模型设置数据：与电脑端 `plus_models` 下发同形（模型嵌在服务商里、密钥只有 `hasKey` 布尔），
 * 不再保存 `keyMasked` 或明文密钥——界面永远只写不回显。
 */
export const MODEL_SETTINGS: PlusModelSettingsData = {
  providers: [
    {
      id: 'prov_openai',
      name: 'OpenAI',
      kind: 'official',
      purpose: 'llm',
      adapter: 'openai',
      apiHost: 'https://api.openai.com/v1',
      accent: '#10a37f',
      docUrl: 'https://platform.openai.com/api-keys',
      enabled: true,
      hasKey: true,
      models: [
        { id: 'gpt-4o', name: 'GPT-4o', enabled: true, contextWindow: 128000, maxOutput: 16384 },
        { id: 'gpt-4o-mini', name: 'GPT-4o mini', enabled: true }
      ]
    },
    {
      id: 'prov_anthropic',
      name: 'Anthropic',
      kind: 'official',
      purpose: 'llm',
      adapter: 'anthropic',
      apiHost: 'https://api.anthropic.com',
      accent: '#d97757',
      docUrl: 'https://console.anthropic.com/settings/keys',
      enabled: false,
      hasKey: true,
      models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', enabled: true }]
    },
    {
      id: 'prov_local',
      name: '本地 Ollama',
      kind: 'official',
      purpose: 'llm',
      adapter: 'openai',
      apiHost: 'http://127.0.0.1:11434/v1',
      accent: '#71717a',
      docUrl: 'https://ollama.com/library',
      enabled: true,
      hasKey: false,
      models: [{ id: 'qwen2.5:14b', name: 'qwen2.5:14b', enabled: true }]
    },
    // #142 超长边界样例：服务商名 / 接口地址 / 文档地址 / 模型名与 id 均为超长或无空格长串，
    // 验证模型设置列表、服务商详情在窄屏下的省略与折行。
    {
      id: 'prov_extreme',
      name: '超长服务商名称样例用于验证模型设置列表在窄屏下的省略与换行这是刻意写得很长的服务商名字超过六十字的边界阈值继续延长文字凑够长度',
      kind: 'custom',
      purpose: 'llm',
      adapter: 'openai',
      apiHost: 'https://very-long-api-host-name-without-any-spaces.example.com/v1/chat/completions/endpoint/that/is/long',
      accent: '#8a8a94',
      docUrl: 'https://example.com/docs/very/long/path/without/spaces/abcdef0123456789',
      enabled: false,
      hasKey: false,
      models: [
        {
          id: 'extreme-model-id-with-a-very-long-name-0123456789',
          name: '超长模型名称样例用于验证模型列表在窄屏下的省略与换行这是刻意写得很长的模型名字超过六十字的边界阈值继续延长文字凑够了长度',
          enabled: false
        },
        { id: 'normal-extreme-model', name: '普通模型', enabled: false }
      ]
    }
  ],
  activeModelId: 'prov_openai:gpt-4o',
  activeEffort: 'default',
  secretsAvailable: true
}

/** 内存版模型设置：只改当前 mock 状态，刷新即回到初始数据。 */
export function createMockModelAct({
  get,
  set
}: {
  get(): PlusModelSettingsData
  set(next: PlusModelSettingsData): void
}): PlusModelSource {
  let seq = 0
  const id = (prefix: string): string => `${prefix}_mock_${Date.now()}_${++seq}`
  const findProvider = (pid: string): PlusProvider | undefined => get().providers.find((p) => p.id === pid)
  const patchProvider = (pid: string, fn: (p: PlusProvider) => PlusProvider): boolean => {
    const cur = get()
    if (!cur.providers.some((p) => p.id === pid)) return false
    set({ ...cur, providers: cur.providers.map((p) => (p.id === pid ? fn(p) : p)) })
    return true
  }

  return {
    get providers() {
      return get().providers
    },
    get activeModelId() {
      return get().activeModelId
    },
    get activeEffort() {
      return get().activeEffort
    },
    get secretsAvailable() {
      return get().secretsAvailable
    },
    act: {
      async addProvider(name) {
        const pid = id('prov')
        const cur = get()
        const provider: PlusProvider = {
          id: pid,
          name: name.trim() || '自定义服务商',
          kind: 'custom',
          purpose: 'llm',
          adapter: 'openai',
          apiHost: 'https://',
          accent: '#8a8a94',
          enabled: false,
          hasKey: false,
          models: []
        }
        set({ ...cur, providers: [...cur.providers, provider] })
        return pid
      },
      async removeProvider(pid) {
        const cur = get()
        if (!cur.providers.some((p) => p.id === pid)) return false
        set({ ...cur, providers: cur.providers.filter((p) => p.id !== pid) })
        return true
      },
      async renameProvider(pid, name) {
        const next = name.trim()
        if (!next) return false
        return patchProvider(pid, (p) => ({ ...p, name: next }))
      },
      async toggleProvider(pid, enabled) {
        return patchProvider(pid, (p) => ({ ...p, enabled }))
      },
      async setAdapter(pid, adapter: PlusProviderAdapter) {
        return patchProvider(pid, (p) => ({ ...p, adapter }))
      },
      async setBaseUrl(pid, url) {
        const next = url.trim()
        if (!next || !/^https?:\/\//i.test(next)) return false
        return patchProvider(pid, (p) => ({ ...p, apiHost: next }))
      },
      async setKey(pid, key) {
        // 空白 = 不修改（清空走 deleteKey，同电脑端 setApiKey）。
        if (!key.trim()) return true
        // 填入密钥即自动启用该服务商（清空 / 删除不动启用态）。
        return patchProvider(pid, (p) => ({ ...p, hasKey: true, enabled: true }))
      },
      async deleteKey(pid) {
        return patchProvider(pid, (p) => ({ ...p, hasKey: false }))
      },
      async toggleModel(pid, modelId, enabled) {
        return patchProvider(pid, (p) => ({
          ...p,
          models: p.models.map((m) => (m.id === modelId ? { ...m, enabled } : m))
        }))
      },
      async addModel(input) {
        const modelId = input.modelId.trim()
        if (!modelId) return false
        const p = findProvider(input.providerId)
        if (!p) return false
        if (p.models.some((m) => m.id === modelId)) return false
        // 新增模型时自动启用该服务商（同电脑端 addModels）。
        return patchProvider(input.providerId, (cur) => ({
          ...cur,
          enabled: true,
          models: [...cur.models, { id: modelId, name: modelId, enabled: true }]
        }))
      },
      async updateModel(pid, modelId, patch: PlusModelPatch) {
        return patchProvider(pid, (p) => ({
          ...p,
          models: p.models.map((m) => {
            if (m.id !== modelId) return m
            const next = { ...m }
            if (patch.name !== undefined) next.name = patch.name.trim() || m.id
            if ('contextWindow' in patch) {
              if (patch.contextWindow === null || patch.contextWindow === undefined) delete next.contextWindow
              else next.contextWindow = patch.contextWindow
            }
            if ('maxOutput' in patch) {
              if (patch.maxOutput === null || patch.maxOutput === undefined) delete next.maxOutput
              else next.maxOutput = patch.maxOutput
            }
            return next
          })
        }))
      },
      async removeModel(pid, modelId) {
        const p = findProvider(pid)
        if (!p || !p.models.some((m) => m.id === modelId)) return false
        return patchProvider(pid, (cur) => ({
          ...cur,
          models: cur.models.filter((m) => m.id !== modelId)
        }))
      }
    }
  }
}

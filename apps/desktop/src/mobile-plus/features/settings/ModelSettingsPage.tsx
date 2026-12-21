import { useState } from 'react'
import { AlertTriangle, ChevronLeft, ChevronRight, Eye, EyeOff, Pencil, Plus, RotateCcw, ShieldCheck, Trash2, X } from 'lucide-react'
import { t } from '../../strings'
import { Dialog } from '../../primitives/Dialog'
import type { PlusModel, PlusModelSource, PlusNav, PlusProvider, PlusProviderAdapter } from '../../plus-types'

/**
 * 手机端「模型设置」，按电脑端 `features/settings/ModelSettings.tsx` 的信息层级重排成一列：
 * 列表（状态点 + 名称 + N 个模型）→ 详情（返回/删除/启用 + 名称 + 协议 + 密钥 + 地址 + 模型清单）
 * → 模型详情（显示名 / 上下文窗口 / 最大输出，同 `ModelDetail.tsx`）。
 *
 * 电脑端不设显式「默认模型」（只记最近使用），所以这里也没有默认模型入口。
 * 数据来自 `PlusModelSource`：mock 是内存版；真实连接由 `plus_models` / `plus_models_delta` 下发。
 * 写操作不乐观改本地，成功后等电脑端 delta 刷新；失败由实现统一 toast。
 */

type View =
  | { kind: 'list' }
  | { kind: 'detail'; providerId: string }
  | { kind: 'model'; providerId: string; modelId: string }

/** mock 的「可拉取模型清单」：真实连接由电脑端向服务商拉取，这里给一份候选供选择。 */
const MODEL_CANDIDATES: Record<'openai' | 'anthropic', string[]> = {
  openai: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o3-mini'],
  anthropic: ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5']
}

function candidatesFor(adapter: PlusProviderAdapter): string[] {
  if (adapter === 'anthropic') return MODEL_CANDIDATES.anthropic
  if (adapter === 'jev') return []
  return MODEL_CANDIDATES.openai
}

const ADAPTER_LABEL: Record<PlusProviderAdapter, Parameters<typeof t>[0]> = {
  openai: 'modelProtocolOpenAI',
  responses: 'modelProtocolResponses',
  anthropic: 'modelProtocolAnthropic',
  jev: 'modelProtocolAnthropic'
}

export function ModelSettingsPage({ source, nav }: { source?: PlusModelSource; nav: PlusNav }): React.JSX.Element {
  const [view, setView] = useState<View>({ kind: 'list' })
  const [adding, setAdding] = useState(false)
  const provider = view.kind === 'list' ? undefined : source?.providers.find((p) => p.id === view.providerId)
  const model = view.kind === 'model' ? provider?.models.find((m) => m.id === view.modelId) : undefined

  const back = (): void => {
    if (view.kind === 'list') nav.back()
    else if (view.kind === 'detail') setView({ kind: 'list' })
    else setView({ kind: 'detail', providerId: view.providerId })
  }

  const addProvider = async (): Promise<void> => {
    if (!source || adding) return
    setAdding(true)
    const id = await source.act.addProvider(t('modelNewProviderName'))
    setAdding(false)
    if (id) setView({ kind: 'detail', providerId: id })
  }

  return (
    <div className="page mx mx-settings">
      <div className="mx-top">
        <button type="button" className="ib mx-iconbtn" aria-label={t('boardBack')} onClick={back}>
          <ChevronLeft size={26} strokeWidth={1.8} />
        </button>
        <h1 className="mx-top__title">{t('modelSettings')}</h1>
      </div>
      <div className="mx-scroll">
        {!source ? (
          <div className="mx-empty">{t('modelNeedDesktop')}</div>
        ) : view.kind === 'list' ? (
          <ProviderList
            source={source}
            adding={adding}
            onOpen={(id) => setView({ kind: 'detail', providerId: id })}
            onAdd={() => void addProvider()}
          />
        ) : view.kind === 'detail' && provider ? (
          <ProviderDetail
            source={source}
            provider={provider}
            onOpenModel={(modelId) => setView({ kind: 'model', providerId: provider.id, modelId })}
            onRemoved={() => setView({ kind: 'list' })}
          />
        ) : view.kind === 'model' && provider && model ? (
          <ModelDetail source={source} providerId={provider.id} model={model} />
        ) : (
          <div className="mx-empty">{t('modelNoProviders')}</div>
        )}
      </div>
    </div>
  )
}

/** 列表态（电脑端 `.models__head` + `.models__rows` + `.provider-row`）：只显示状态点、名称、模型数。 */
function ProviderList({
  source,
  adding,
  onOpen,
  onAdd
}: {
  source: PlusModelSource
  adding: boolean
  onOpen(id: string): void
  onAdd(): void
}): React.JSX.Element {
  // 与电脑端一致：只列「在用」的对话服务商（启用 / 已配密钥 / 自定义），决策模型与其余官方预置不进列表。
  const visible = source.providers.filter(
    (p) => p.purpose === 'llm' && (p.enabled || p.hasKey || p.kind === 'custom')
  )
  return (
    <div className="mx-models">
      <div className="mx-models__head">
        <h2 className="mx-models__title">{t('modelProvidersTitle')}</h2>
        <button
          type="button"
          className="mx-models__add"
          aria-label={t('modelAddProvider')}
          title={t('modelAddProvider')}
          disabled={adding}
          onClick={onAdd}
        >
          <Plus size={18} />
        </button>
      </div>
      <div className="mx-models__rows">
        {visible.length === 0 ? (
          <div className="mx-model-list__empty">{t('modelNoProviders')}</div>
        ) : (
          visible.map((p) => (
            <button key={p.id} type="button" className="mx-provider-row" onClick={() => onOpen(p.id)}>
              <span className={`mx-provider-row__dot${p.enabled ? ' is-on' : ''}`} aria-hidden="true" />
              <span className="mx-provider-row__main">
                <span className="mx-provider-row__name">{p.name}</span>
                <span className="mx-provider-row__sub">{t('modelModelsCount', { n: p.models.length })}</span>
              </span>
              <span className="mx-provider-row__aside">
                {p.enabled && !p.hasKey && <AlertTriangle className="mx-provider-row__warn" size={14} />}
                <ChevronRight size={16} />
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

/** 详情态（电脑端 `.provider-detail`）：工具条 → 名称 → 协议 → 密钥 → 地址 → 模型清单。 */
function ProviderDetail({
  source,
  provider,
  onOpenModel,
  onRemoved
}: {
  source: PlusModelSource
  provider: PlusProvider
  onOpenModel(id: string): void
  onRemoved(): void
}): React.JSX.Element {
  const [showKey, setShowKey] = useState(false)
  const [keyDraft, setKeyDraft] = useState('')
  const [keyState, setKeyState] = useState<'idle' | 'saved'>('idle')
  const [keyBusy, setKeyBusy] = useState(false)
  const [nameDraft, setNameDraft] = useState(provider.name)
  const [hostDraft, setHostDraft] = useState(provider.apiHost)
  const [removing, setRemoving] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newModelId, setNewModelId] = useState('')
  /** 加模型失败的原因（如 id 重复）：留在输入态并提示，不悄悄关掉输入框。 */
  const [addErr, setAddErr] = useState<string | null>(null)
  const tryAddModel = async (modelId: string): Promise<void> => {
    const id = modelId.trim()
    if (!id) return
    if (provider.models.some((m) => m.id === id)) {
      setAddErr(t('modelAddDuplicate', { id }))
      return
    }
    if (await source.act.addModel({ providerId: provider.id, modelId: id })) {
      setAdding(false)
      setNewModelId('')
      setAddErr(null)
    }
  }
  const startAdding = (): void => {
    setAdding(true)
    setAddErr(null)
  }
  const models = provider.models
  const candidates = candidatesFor(provider.adapter).filter(
    (id) => !models.some((m) => m.id === id) && (!newModelId.trim() || id.includes(newModelId.trim().toLowerCase()))
  )

  const commitName = async (): Promise<void> => {
    const next = nameDraft.trim() || provider.name
    if (next === provider.name) {
      setNameDraft(next)
      return
    }
    const ok = await source.act.renameProvider(provider.id, next)
    setNameDraft(ok ? next : provider.name)
  }
  const commitHost = async (): Promise<void> => {
    const v = hostDraft.trim().replace(/\/+$/, '')
    if (v === provider.apiHost) {
      setHostDraft(v)
      return
    }
    const ok = await source.act.setBaseUrl(provider.id, v)
    setHostDraft(ok ? v : provider.apiHost)
  }
  const commitKey = async (): Promise<void> => {
    const value = keyDraft.trim()
    if (!value) {
      if (keyDraft) setKeyDraft('')
      return
    }
    if (keyBusy) return
    setKeyBusy(true)
    const ok = await source.act.setKey(provider.id, value)
    setKeyBusy(false)
    if (ok) {
      setKeyDraft('')
      setKeyState('saved')
      setShowKey(false)
    } else {
      setKeyState('idle')
    }
  }
  const removeKey = async (): Promise<void> => {
    if (keyBusy) return
    setKeyBusy(true)
    const ok = await source.act.deleteKey(provider.id)
    setKeyBusy(false)
    if (ok) {
      setKeyDraft('')
      setKeyState('idle')
      setShowKey(false)
    }
  }
  const removeProvider = async (): Promise<void> => {
    const ok = await source.act.removeProvider(provider.id)
    setRemoving(false)
    if (ok) onRemoved()
  }

  return (
    <section className="mx-pd">
      {/* 顶部工具条：占位 + 删除 + 「启用服务商」+ 开关（对应电脑端 .provider-detail__topbar） */}
      <div className="mx-pd__topbar">
        <div className="mx-pd__spacer" />
        <button
          type="button"
          className="ib mx-iconbtn"
          aria-label={t('modelDeleteProvider')}
          title={t('modelDeleteProvider')}
          onClick={() => setRemoving(true)}
        >
          <Trash2 size={18} />
        </button>
        <span className="mx-pd__enable">{t('modelEnableProvider')}</span>
        <button
          type="button"
          className={`sw${provider.enabled ? ' is-on' : ''}`}
          aria-pressed={provider.enabled}
          aria-label={t('modelEnableProvider')}
          onClick={() => void source.act.toggleProvider(provider.id, !provider.enabled)}
        />
      </div>

      <header className="mx-pd__head">
        {provider.kind === 'custom' ? (
          <span className="mx-pd__name-edit">
            <input
              className="mx-pd__name-input"
              value={nameDraft}
              aria-label={t('modelProviderName')}
              placeholder={t('modelNewProviderName')}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => void commitName()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
            />
            <Pencil size={14} />
          </span>
        ) : (
          <h2 className="mx-pd__name">{provider.name}</h2>
        )}
      </header>

      {provider.enabled && !provider.hasKey && (
        <div className="mx-pd__warn">
          <AlertTriangle size={13} />
          {t('modelKeyMissingWarn')}
        </div>
      )}

      {provider.kind === 'custom' && provider.purpose === 'llm' && (
        <div className="mx-field">
          <label className="mx-field__label">{t('modelProtocol')}</label>
          <span className="seg" role="group" aria-label={t('modelProtocol')}>
            {(['openai', 'responses', 'anthropic'] as PlusProviderAdapter[]).map((p) => (
              <button
                key={p}
                type="button"
                className={provider.adapter === p ? 'is-on' : ''}
                aria-pressed={provider.adapter === p}
                onClick={() => void source.act.setAdapter(provider.id, p)}
              >
                {t(ADAPTER_LABEL[p])}
              </button>
            ))}
          </span>
        </div>
      )}

      {/* 密钥：眼睛按钮内嵌输入框右侧，失焦即保存，状态写在 label 里（电脑端无「保存」大按钮） */}
      <div className="mx-field">
        <label className="mx-field__label" htmlFor="mx-model-key">
          {t('modelKey')}
          {keyState === 'saved' || provider.hasKey ? (
            <span className="mx-field__status">
              <ShieldCheck size={12} />
              {provider.hasKey ? t('modelKeyConfigured') : t('modelKeySaved')}
            </span>
          ) : null}
        </label>
        <div className="mx-input-affix">
          <input
            id="mx-model-key"
            className="mx-input mx-input--affix-r"
            type={showKey ? 'text' : 'password'}
            value={keyDraft}
            disabled={!source.secretsAvailable || keyBusy}
            placeholder={provider.hasKey ? t('modelKeyReplaceHint') : t('modelKeyPlaceholder')}
            onChange={(e) => {
              setKeyDraft(e.target.value)
              setKeyState('idle')
            }}
            onBlur={() => void commitKey()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
          <button
            type="button"
            className="mx-input-affix__btn"
            aria-label={showKey ? t('modelKeyHide') : t('modelKeyShow')}
            title={showKey ? t('modelKeyHide') : t('modelKeyShow')}
            /* 刚输入、还没失焦的新密钥也要能看明文（值在输入框里，不需要 hasKey）；只有既没存过、也没输入时才禁用。 */
            disabled={!provider.hasKey && !keyDraft}
            onClick={() => setShowKey((v) => !v)}
          >
            {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        {!source.secretsAvailable && (
          <p className="mx-warn" role="alert">
            {t('modelSecretsUnavailable')}
          </p>
        )}
        {provider.hasKey && (
          <button type="button" className="mx-field__link" disabled={keyBusy} onClick={() => void removeKey()}>
            <Trash2 size={14} />
            {t('modelKeyDelete')}
          </button>
        )}
      </div>

      {/* API 地址：失焦保存；与当前保存值不同时给重置 */}
      <div className="mx-field">
        <label className="mx-field__label" htmlFor="mx-model-host">
          {t('modelBaseUrl')}
        </label>
        <div className="mx-field__control">
          <input
            id="mx-model-host"
            className="mx-input"
            type="text"
            value={hostDraft}
            onChange={(e) => setHostDraft(e.target.value)}
            onBlur={() => void commitHost()}
          />
          {provider.kind === 'official' && hostDraft !== provider.apiHost && (
            <button
              type="button"
              className="ib mx-iconbtn mx-iconbtn--sm"
              aria-label={t('modelResetHost')}
              title={t('modelResetHost')}
              onClick={() => setHostDraft(provider.apiHost)}
            >
              <RotateCcw size={16} />
            </button>
          )}
        </div>
      </div>

      {/* 模型清单：label 与「添加模型」同一行 */}
      <div className="mx-field">
        <div className="mx-field__row-between">
          <label className="mx-field__label">{t('modelModels')}</label>
          {!adding && (
            <button type="button" className="mx-field__link" onClick={startAdding}>
              <Plus size={14} />
              {t('modelAddModel')}
            </button>
          )}
        </div>

        {adding && (
          <div className="mx-model-add">
            <input
              className="mx-input"
              autoFocus
              placeholder={t('modelPickOrType')}
              value={newModelId}
              onChange={(e) => {
                setNewModelId(e.target.value)
                setAddErr(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void tryAddModel(newModelId)
              }}
            />
            <button
              type="button"
              className="mx-field__link"
              disabled={!newModelId.trim()}
              onClick={() => void tryAddModel(newModelId)}
            >
              {t('modelAdd')}
            </button>
            <button
              type="button"
              className="ib mx-iconbtn mx-iconbtn--sm"
              aria-label={t('cancel')}
              onClick={() => {
                setAdding(false)
                setNewModelId('')
                setAddErr(null)
              }}
            >
              <X size={16} />
            </button>
            {addErr && (
              <p className="mx-warn" role="alert">
                {addErr}
              </p>
            )}
            {candidates.length > 0 && (
              <div className="mx-model-add__opts">
                {candidates.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className="mx-model-add__opt"
                    onClick={() => void tryAddModel(id)}
                  >
                    {id}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="mx-model-list">
          {models.length === 0 && !adding && <div className="mx-model-list__empty">{t('modelNoModels')}</div>}
          {models.map((m) => (
            <div key={m.id} className="mx-model-row">
              <span className="mx-model-row__name">{m.name}</span>
              {m.name !== m.id && <span className="mx-model-row__id">{m.id}</span>}
              <div className="mx-model-row__spacer" />
              <button type="button" className="ib mx-iconbtn mx-iconbtn--sm" aria-label={t('modelEditModel')} title={t('modelEditModel')} onClick={() => onOpenModel(m.id)}>
                <Pencil size={16} />
              </button>
              <button
                type="button"
                className="ib mx-iconbtn mx-iconbtn--sm"
                aria-label={t('modelRemove')}
                title={t('modelRemove')}
                onClick={() => void source.act.removeModel(provider.id, m.id)}
              >
                <Trash2 size={16} />
              </button>
              <button
                type="button"
                className={`sw${m.enabled ? ' is-on' : ''}`}
                aria-pressed={m.enabled}
                aria-label={m.name}
                title={m.name}
                onClick={() => void source.act.toggleModel(provider.id, m.id, !m.enabled)}
              />
            </div>
          ))}
        </div>
      </div>

      {removing && (
        <Dialog
          title={t('modelDeleteProvider')}
          message={t('modelDeleteConfirm', { name: provider.name })}
          confirmLabel={t('delete')}
          danger
          onCancel={() => setRemoving(false)}
          onConfirm={() => void removeProvider()}
        />
      )}
    </section>
  )
}

/** 解析上下文窗口 / 最大输出的数字：非有限数或 `<= 0` 返回 `null`（调用方跳过该字段，不清空已有值）。 */
function parseLimit(raw: string): number | null {
  const digits = raw.replace(/\D/g, '')
  if (!digits) return null
  const n = Number(digits)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** 模型详情（电脑端 `ModelDetail.tsx`）：显示名 / 上下文窗口 / 最大输出；留空即自动。 */
function ModelDetail({
  source,
  providerId,
  model
}: {
  source: PlusModelSource
  providerId: string
  model: PlusModel
}): React.JSX.Element {
  const [name, setName] = useState(model.name)
  const [ctx, setCtx] = useState(model.contextWindow ? String(model.contextWindow) : '')
  const [out, setOut] = useState(model.maxOutput ? String(model.maxOutput) : '')
  const commitName = async (): Promise<void> => {
    const v = name.trim() || model.id
    if (v === model.name) {
      setName(v)
      return
    }
    const ok = await source.act.updateModel(providerId, model.id, { name: v })
    setName(ok ? v : model.name)
  }
  /**
   * 上下文窗口 / 最大输出失焦提交：正数写入并回显规范化后的数字；留空 = 自动（清掉该字段）；
   * 非法数字不写入、失焦回显已保存值，不把没生效的数留在输入框里。
   */
  const commitLimit = async (field: 'contextWindow' | 'maxOutput', raw: string): Promise<void> => {
    const n = parseLimit(raw)
    const cur = model[field]
    const show = (v: number | undefined): void => {
      const next = v !== undefined ? String(v) : ''
      if (field === 'contextWindow') setCtx(next)
      else setOut(next)
    }
    if (n !== null) {
      if (n === cur) {
        show(n)
        return
      }
      const ok = await source.act.updateModel(
        providerId,
        model.id,
        field === 'contextWindow' ? { contextWindow: n } : { maxOutput: n }
      )
      show(ok ? n : cur)
    } else if (raw.trim() === '') {
      if (cur === undefined) {
        show(undefined)
        return
      }
      const ok = await source.act.updateModel(
        providerId,
        model.id,
        field === 'contextWindow' ? { contextWindow: null } : { maxOutput: null }
      )
      show(ok ? undefined : cur)
    } else {
      show(cur)
    }
  }
  const resetModel = async (): Promise<void> => {
    const ok = await source.act.updateModel(providerId, model.id, {
      name: model.id,
      contextWindow: null,
      maxOutput: null
    })
    if (!ok) return
    setName(model.id)
    setCtx('')
    setOut('')
  }
  const customized = model.name !== model.id || model.contextWindow !== undefined || model.maxOutput !== undefined
  return (
    <section className="mx-pd">
      <div className="mx-field">
        <label className="mx-field__label" htmlFor="mx-model-name">
          {t('modelDisplayName')}
        </label>
        <div className="mx-field__control">
          <input
            id="mx-model-name"
            className="mx-input"
            value={name}
            placeholder={model.id}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void commitName()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
        </div>
        <p className="mx-field__note">{t('modelDisplayNameHint', { id: model.id })}</p>
      </div>

      <div className="mx-field">
        <label className="mx-field__label" htmlFor="mx-model-ctx">
          {t('modelContextWindow')}
          {model.contextWindow !== undefined && <span className="mx-field__tag">{t('modelLimitCustom')}</span>}
        </label>
        <div className="mx-field__control">
          <input
            id="mx-model-ctx"
            className="mx-input"
            inputMode="numeric"
            value={ctx}
            placeholder={t('modelLimitPlaceholder')}
            onChange={(e) => setCtx(e.target.value)}
            onBlur={() => void commitLimit('contextWindow', ctx)}
          />
          <span className="mx-field__unit">tokens</span>
        </div>
      </div>

      <div className="mx-field">
        <label className="mx-field__label" htmlFor="mx-model-out">
          {t('modelMaxOutput')}
          {model.maxOutput !== undefined && <span className="mx-field__tag">{t('modelLimitCustom')}</span>}
        </label>
        <div className="mx-field__control">
          <input
            id="mx-model-out"
            className="mx-input"
            inputMode="numeric"
            value={out}
            placeholder={t('modelLimitPlaceholder')}
            onChange={(e) => setOut(e.target.value)}
            onBlur={() => void commitLimit('maxOutput', out)}
          />
          <span className="mx-field__unit">tokens</span>
        </div>
      </div>

      {customized && (
        <button type="button" className="mx-field__link" onClick={() => void resetModel()}>
          <RotateCcw size={13} />
          {t('modelResetModel')}
        </button>
      )}
    </section>
  )
}

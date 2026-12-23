/**
 * 设置 › 联网调研（#144）：knowledge.network 段的行式设置。
 *
 * 字段：`enabled`（开关）/ `perTurnTasks`（1-5）/ `hourlyCap` / `cacheTtlMs`（界面按小时填、落盘仍存毫秒）。
 * 读 `window.deva.config.get()` 的 `knowledge.network`；写 `config.set({ knowledge: { network } })`——
 * 主进程对 `knowledge` 段做深合并，只写 `network` 不会抹掉同段其它键（如 `knowledge.xxx`）。
 *
 * 结构照 `GeneralPane` / `BoardSettings` 的既有写法：`.cf-set` + `.cf-set__row` 行；开关用 `Switch`，
 * 数字项用 `.cf-input`。缺省值与主进程一致：开 / 3 / 30 / 24h。
 */
import { useEffect, useState } from 'react'
import { useI18n } from '../../i18n/i18n'
import { Switch } from './Switch'

/** 与主进程默认一致：开 / 每轮 3 / 每小时 30 / 24 小时。 */
const DEFAULT_NETWORK = {
  enabled: true,
  perTurnTasks: 3,
  hourlyCap: 30,
  cacheTtlMs: 24 * 60 * 60 * 1000
} as const

type KnowledgeNetwork = {
  enabled: boolean
  perTurnTasks: number
  hourlyCap: number
  cacheTtlMs: number
}

/** 取整并夹到 [min, max]；非法值回落 fallback。 */
function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? Math.round(v) : Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 从 config 的 `knowledge.network` 读出四档，缺项用默认值补齐。 */
function readNetwork(raw: unknown): KnowledgeNetwork {
  const n = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    enabled: typeof n.enabled === 'boolean' ? n.enabled : DEFAULT_NETWORK.enabled,
    perTurnTasks: clampInt(n.perTurnTasks, 1, 5, DEFAULT_NETWORK.perTurnTasks),
    hourlyCap: clampInt(n.hourlyCap, 1, 9999, DEFAULT_NETWORK.hourlyCap),
    cacheTtlMs:
      typeof n.cacheTtlMs === 'number' && n.cacheTtlMs > 0 ? n.cacheTtlMs : DEFAULT_NETWORK.cacheTtlMs
  }
}

export function KnowledgeNetworkSettings(): React.JSX.Element {
  const { t } = useI18n()
  // 初始值先用同步通道（避免首帧闪默认值），再用异步 get 校正（首次启动同步通道可能还没就绪）。
  const [net, setNet] = useState<KnowledgeNetwork>(() => {
    const sync = window.deva?.config?.getSync?.() as Record<string, unknown> | undefined
    return readNetwork((sync?.knowledge as Record<string, unknown> | undefined)?.network)
  })
  // 小时输入框单独留字符串，方便用户清空重填（清空时按默认/上次值落盘，不做成 0）。
  const [hours, setHours] = useState<string>(() => String(Math.round(net.cacheTtlMs / 3600000)))

  useEffect(() => {
    let alive = true
    void window.deva.config.get().then((cfg) => {
      if (!alive) return
      const next = readNetwork((cfg?.knowledge as Record<string, unknown> | undefined)?.network)
      setNet(next)
      setHours(String(Math.round(next.cacheTtlMs / 3600000)))
    })
    return () => {
      alive = false
    }
  }, [])

  const persist = (next: KnowledgeNetwork): void => {
    setNet(next)
    void window.deva.config.set({ knowledge: { network: { ...next } } })
  }

  return (
    <>
      <h2 className="cf-pane__title">{t('settings.knowledgeNetwork.title')}</h2>
      <p className="cf-pane__desc">{t('settings.knowledgeNetwork.desc')}</p>
      <div className="cf-set">
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('settings.knowledgeNetwork.enabled')}
            <span className="cf-set__hint">{t('settings.knowledgeNetwork.enabledHint')}</span>
          </span>
          <Switch
            checked={net.enabled}
            onChange={(v) => persist({ ...net, enabled: v })}
            title={t('settings.knowledgeNetwork.enabled')}
          />
        </div>
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('settings.knowledgeNetwork.perTurnTasks')}
            <span className="cf-set__hint">{t('settings.knowledgeNetwork.perTurnTasksHint')}</span>
          </span>
          <input
            className="cf-input"
            type="number"
            min={1}
            max={5}
            step={1}
            value={net.perTurnTasks}
            disabled={!net.enabled}
            aria-label={t('settings.knowledgeNetwork.perTurnTasks')}
            style={{ width: 72 }}
            onChange={(e) => persist({ ...net, perTurnTasks: clampInt(e.target.value, 1, 5, net.perTurnTasks) })}
          />
        </div>
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('settings.knowledgeNetwork.hourlyCap')}
            <span className="cf-set__hint">{t('settings.knowledgeNetwork.hourlyCapHint')}</span>
          </span>
          <input
            className="cf-input"
            type="number"
            min={1}
            step={1}
            value={net.hourlyCap}
            disabled={!net.enabled}
            aria-label={t('settings.knowledgeNetwork.hourlyCap')}
            style={{ width: 88 }}
            onChange={(e) => persist({ ...net, hourlyCap: clampInt(e.target.value, 1, 9999, net.hourlyCap) })}
          />
        </div>
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('settings.knowledgeNetwork.cacheTtl')}
            <span className="cf-set__hint">{t('settings.knowledgeNetwork.cacheTtlHint')}</span>
          </span>
          <input
            className="cf-input"
            type="number"
            min={1}
            step={1}
            value={hours}
            disabled={!net.enabled}
            aria-label={t('settings.knowledgeNetwork.cacheTtl')}
            style={{ width: 88 }}
            onChange={(e) => {
              const raw = e.target.value
              setHours(raw)
              const h = clampInt(raw, 1, 24 * 365, Math.round(net.cacheTtlMs / 3600000))
              persist({ ...net, cacheTtlMs: h * 3600000 })
            }}
          />
        </div>
      </div>
    </>
  )
}

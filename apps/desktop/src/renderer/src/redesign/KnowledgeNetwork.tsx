/**
 * 设置 › 联网调研（#144）：knowledge.network 段的行式设置。
 *
 * 字段：`enabled`（开关）/ `perTurnTasks`（1-5）/ `hourlyCap` / `cacheTtlMs`（界面按小时填、落盘仍存毫秒）。
 * 读 `window.deva.config.get()` 的 `knowledge.network`；写 `config.set({ knowledge: { network } })`——
 * 主进程对 `knowledge` 段做深合并，只写 `network` 不会抹掉同段其它键（如 `knowledge.xxx`）。
 *
 * 结构照原版 `GeneralPane` 的写法：`h2.cf-pane__title` + `.cf-set` + `.cf-set__row` 行（`div.cf-set__label`
 * + 行尾控件），**行里不写解释文字**——原版的行没有任何 hint，说明写在这里。
 * 开关用设置页的 `Toggle`（`.cf-switch`，不是 `features/settings/Switch` 的 `.switch`），数字项用 `.cf-input`。
 * 两者都要自己贴右：`.cf-set__row` 没有 `justify-content`，靠控件自带的 `margin-left: auto` 推到行尾——
 * `.cf-switch` / `.cf-seg` 有，`.cf-input` 没有，所以数字框在 `NUM_INPUT_STYLE` 里补上，否则会停在标签右侧。
 * 各字段的意思（原先是行内 hint，用户要求删掉）：
 * - `enabled`：关掉后不弹联网确认卡，只在本地资料范围内作答；
 * - `perTurnTasks`：一轮里最多同时调研几个问题（1 到 5）；
 * - `hourlyCap`：每小时最多发起几次联网调研，超过后本轮不再提议；
 * - `cacheTtlMs`：同一问题的调研结果保存多久，期间不再重复联网。
 * 缺省值与主进程一致：开 / 3 / 30 / 24h。
 */
import { useEffect, useState } from 'react'
import { useI18n } from '../i18n/i18n'
import { Toggle } from './shell-common'

/** 与主进程默认一致：开 / 每轮 3 / 每小时 30 / 24 小时。 */
const DEFAULT_NETWORK = {
  enabled: true,
  perTurnTasks: 3,
  hourlyCap: 30,
  cacheTtlMs: 24 * 60 * 60 * 1000
} as const

/** 三个数字框同一宽度（放得下 4 位数 + 步进箭头），并靠 `margin-left: auto` 贴到行尾。 */
const NUM_INPUT_STYLE = { width: 88, marginLeft: 'auto', flex: 'none' } as const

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
      {/* 原有一个「联网调研」小节标题（`h2.cf-pane__title`），已删：原版每页只有 tab 名一个标题，
          同一页里再出现一个同样式的标题会像是第二个页面标题。分组靠 `.cf-set` 卡片区分。
          整段说明挂在卡片的 `title`（原生悬浮提示）上，每行各自的解释挂在行上。 */}
      <div className="cf-set" title={t('settings.knowledgeNetwork.desc')}>
        <div className="cf-set__row" title={t('settings.knowledgeNetwork.enabledHint')}>
          <div className="cf-set__label">{t('settings.knowledgeNetwork.enabled')}</div>
          <Toggle on={net.enabled} onChange={() => persist({ ...net, enabled: !net.enabled })} />
        </div>
        <div className="cf-set__row" title={t('settings.knowledgeNetwork.perTurnTasksHint')}>
          <div className="cf-set__label">{t('settings.knowledgeNetwork.perTurnTasks')}</div>
          <input
            className="cf-input"
            type="number"
            min={1}
            max={5}
            step={1}
            value={net.perTurnTasks}
            disabled={!net.enabled}
            aria-label={t('settings.knowledgeNetwork.perTurnTasks')}
            style={NUM_INPUT_STYLE}
            onChange={(e) => persist({ ...net, perTurnTasks: clampInt(e.target.value, 1, 5, net.perTurnTasks) })}
          />
        </div>
        <div className="cf-set__row" title={t('settings.knowledgeNetwork.hourlyCapHint')}>
          <div className="cf-set__label">{t('settings.knowledgeNetwork.hourlyCap')}</div>
          <input
            className="cf-input"
            type="number"
            min={1}
            step={1}
            value={net.hourlyCap}
            disabled={!net.enabled}
            aria-label={t('settings.knowledgeNetwork.hourlyCap')}
            style={NUM_INPUT_STYLE}
            onChange={(e) => persist({ ...net, hourlyCap: clampInt(e.target.value, 1, 9999, net.hourlyCap) })}
          />
        </div>
        <div className="cf-set__row" title={t('settings.knowledgeNetwork.cacheTtlHint')}>
          <div className="cf-set__label">{t('settings.knowledgeNetwork.cacheTtl')}</div>
          <input
            className="cf-input"
            type="number"
            min={1}
            step={1}
            value={hours}
            disabled={!net.enabled}
            aria-label={t('settings.knowledgeNetwork.cacheTtl')}
            style={NUM_INPUT_STYLE}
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

/**
 * 设置 › 对话 › 提示词扩展开关（#213）：`promptExtras.methodGranularity` / `promptExtras.observabilityTracing`。
 *
 * ## 这一块管什么
 *
 * 两个布尔开关，**默认关闭**。打开后主进程把对应规范拼进**每轮** systemPrompt
 * （`main/services/chat-prompts.ts`），关掉就撤掉；下一轮对话即生效，不用重启（主进程每轮现读 config）。
 * 规范正文在主进程侧（拆方法：函数粒度、按业务动作拆、拆完怎么证明行为没变；可观测性：先看项目现有
 * 日志与追踪基建，再决定埋点），渲染层只管把开关摆出来，不复制正文——两处各写一份必然漂移。
 *
 * ## 为什么自己拉值、自己保存
 *
 * 照 `AntiHandrollSetting.tsx` / `WorktreeRootSetting.tsx` 的模式：这一块自洽，`SettingsPane` 只负责挂上去。
 * 读用 `window.deva.config.getSync()`（首屏同步通道，读不到就按关闭显示，不闪烁）；
 * 写用 `window.deva.config.set({ promptExtras: { <key>: next } })`，**只发点名的那一个键**：
 * 同段兄弟键的保护由主进程 `config.ts` 的 `mergePromptExtrasPatch` 做（`config:set` 与导入队列两条
 * 写路径都过它）——渲染层不再整段读-改-写，两处各兜一层迟早出现两套合并口径。
 *
 * ## 失败态
 *
 * 写盘失败（`ok: false` 或通道抛错）**不改界面上的开关状态**，只在下方原样显示失败原因：
 * 开关显示必须与磁盘一致，不能点完就亮成新状态、实际下一轮并没有注入规范。
 * 读不到 / 非法值按「关闭」显示——这两个开关是新增能力，缺省就是关，读失败不能悄悄打开。
 *
 * ## 行结构
 *
 * 照原版 `GeneralPane`：`.cf-set` 卡片 + `.cf-set__row`（`div.cf-set__label` 只放标签，开关居右），
 * **行里不写解释文字**，说明挂在行的 `title`（原生悬浮提示）上。开关用上游现成的
 * `features/settings/Switch.tsx`（`.switch`，与本设置页的模型开关同一控件）。
 */
import { useState } from 'react'
import { Switch } from '../features/settings/Switch'
import { useI18n } from '../i18n/i18n'

/** 两个开关的 config 键（`config.json` 的 `promptExtras` 段，均为布尔，缺省 false）。 */
type ExtraKey = 'methodGranularity' | 'observabilityTracing'

const DEFAULT_EXTRAS: Record<ExtraKey, boolean> = {
  methodGranularity: false,
  observabilityTracing: false
}

/** 读两个开关的当前值：缺省 / 非法 / 读配置抛错一律按关闭（新能力，缺省关，不能因读失败被打开）。 */
function readExtras(): Record<ExtraKey, boolean> {
  try {
    const raw = window.deva?.config?.getSync?.()?.promptExtras as Record<string, unknown> | undefined
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_EXTRAS }
    return {
      methodGranularity: raw.methodGranularity === true,
      observabilityTracing: raw.observabilityTracing === true
    }
  } catch {
    return { ...DEFAULT_EXTRAS }
  }
}

export function PromptExtrasSetting(): React.JSX.Element {
  const { t } = useI18n()
  const [extras, setExtras] = useState<Record<ExtraKey, boolean>>(readExtras)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const toggle = async (key: ExtraKey, next: boolean): Promise<void> => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      /* 只发点名的那一个键：同段另一个开关由主进程 `mergePromptExtrasPatch` 保住（单一合并点）。 */
      const res = await window.deva.config.set({ promptExtras: { [key]: next } })
      if (!res?.ok) {
        /* 主进程只回错误码（如 `config-write-failed`），没有成句的 message，拼在文案后面当原文。 */
        setError(
          res?.error ? `${t('settings.promptExtras.saveFailed')}：${res.error}` : t('settings.promptExtras.saveFailed')
        )
        return
      }
      /* 只有主进程回 ok 才翻转显示：写失败保留原值（显示必须与磁盘一致）。 */
      setExtras((prev) => ({ ...prev, [key]: next }))
    } catch (e) {
      setError((e as Error)?.message ?? t('settings.promptExtras.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <div className="cf-set">
        {/* `.switch` 没有自带 `margin-left: auto`（`.cf-seg` / `.cf-input` 有），所以用一层 span 把它推到行尾。
            不给 `.switch` 加全局样式：上游其它地方用它时是按顺序紧贴文字的。 */}
        <div className="cf-set__row" title={t('settings.promptExtras.methodGranularityHint')}>
          <div className="cf-set__label">{t('settings.promptExtras.methodGranularity')}</div>
          <span style={{ marginLeft: 'auto', display: 'inline-flex' }}>
            <Switch
              checked={extras.methodGranularity}
              disabled={saving}
              onChange={(next) => void toggle('methodGranularity', next)}
            />
          </span>
        </div>
        <div className="cf-set__row" title={t('settings.promptExtras.observabilityTracingHint')}>
          <div className="cf-set__label">{t('settings.promptExtras.observabilityTracing')}</div>
          <span style={{ marginLeft: 'auto', display: 'inline-flex' }}>
            <Switch
              checked={extras.observabilityTracing}
              disabled={saving}
              onChange={(next) => void toggle('observabilityTracing', next)}
            />
          </span>
        </div>
        {error && (
          <div className="cf-set__row" role="alert">
            <span style={{ fontSize: 12, color: 'var(--danger)' }}>{error}</span>
          </div>
        )}
      </div>
    </>
  )
}

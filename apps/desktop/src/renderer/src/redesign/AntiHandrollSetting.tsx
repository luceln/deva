/**
 * 设置 › 看板 › 质量护栏（#100）：`antiHandroll.level` 三档选择行。
 *
 * ## 三档各管什么
 *
 * 档位定义在主进程 `quality-guard.ts` 与 `notes/proposed/2026-12-20-anti-handroll-impl.md` §8.2：
 * - `off`：全部拦截点关闭；
 * - `standard`（默认）：五个拦截点全开（上下文简报、界面基线对照、`exit_plan` 四段、验收标准推进门、提交前确认）；
 * - `strict`：在 `standard` 之上，`exit_plan` 每段正文 ≥ 20 字，且 `board_link_commit` 前本会话至少跑过 1 轮 `Review`。
 *
 * ## 为什么自己拉值、自己保存
 *
 * 照 `WorktreeRootSetting.tsx` 的模式：这一块完全自洽，设置页只负责挂上去。
 * 读用 `window.deva.config.getSync()`（首屏同步通道，`config.json` 的 `antiHandroll` 段），
 * 写用 `window.deva.config.set({ antiHandroll: { level } })` —— 顶层浅合并，整对象写、对象里只有 `level`。
 *
 * ## 失败态
 *
 * 写盘失败（`ok: false` 或通道抛错）**不改界面上的当前档**，只在下方原样显示失败原因：
 * 档位显示必须与磁盘一致，不能点完就亮成新档位、实际没存进去。
 * 读不到 / 非法值一律按 `standard` 显示，与主进程 `readGuardLevel()` 的回落一致——
 * 读配置失败不能悄悄显示成「关闭」。
 */
import { useState } from 'react'
import { Check } from 'lucide-react'
import { useI18n } from '../i18n/i18n'

/** 三档（与主进程 `quality-guard.ts` 的合法值一致）。 */
type Level = 'off' | 'standard' | 'strict'

const LEVELS: ReadonlyArray<{ value: Level; nameKey: string; descKey: string }> = [
  { value: 'off', nameKey: 'cf.antiHandroll.levelOff', descKey: 'cf.antiHandroll.descOff' },
  { value: 'standard', nameKey: 'cf.antiHandroll.levelStandard', descKey: 'cf.antiHandroll.descStandard' },
  { value: 'strict', nameKey: 'cf.antiHandroll.levelStrict', descKey: 'cf.antiHandroll.descStrict' }
]

function isLevel(v: unknown): v is Level {
  return v === 'off' || v === 'standard' || v === 'strict'
}

/** 读当前档位；缺失 / 非法 / 读配置抛错一律回落 `standard`（护栏不能因读失败被悄悄关掉）。 */
function readLevel(): Level {
  try {
    const raw = (window.deva?.config?.getSync?.()?.antiHandroll as { level?: unknown } | undefined)?.level
    return isLevel(raw) ? raw : 'standard'
  } catch {
    return 'standard'
  }
}

export function AntiHandrollSetting(): React.JSX.Element {
  const { t } = useI18n()
  const [level, setLevel] = useState<Level>(readLevel)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const pick = async (next: Level): Promise<void> => {
    if (next === level || saving) return
    setSaving(true)
    setError(null)
    try {
      const res = await window.deva.config.set({ antiHandroll: { level: next } })
      if (!res?.ok) {
        /* 主进程只回错误码（如 `config-write-failed`），没有成句的 message，拼在文案后面当原文。 */
        setError(res?.error ? `${t('cf.antiHandroll.saveFailed')}：${res.error}` : t('cf.antiHandroll.saveFailed'))
        return
      }
      setLevel(next)
    } catch (e) {
      setError((e as Error)?.message ?? t('cf.antiHandroll.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="cf-set" role="radiogroup" aria-label={t('cf.antiHandroll.label')}>
      <div className="cf-set__row">
        <span className="cf-set__label">
          {t('cf.antiHandroll.label')}
          <span className="cf-set__hint">{t('cf.antiHandroll.hint')}</span>
        </span>
      </div>
      {LEVELS.map(({ value, nameKey, descKey }) => {
        const on = value === level
        return (
          <div key={value} className="cf-set__row">
            <span className="cf-set__label">
              {t(nameKey)}
              <span className="cf-set__hint">{t(descKey)}</span>
            </span>
            <button
              type="button"
              role="radio"
              aria-checked={on}
              className={`btn btn--sm${on ? ' btn--primary' : ''}`}
              style={{ marginLeft: 'auto', flex: 'none' }}
              disabled={saving || on}
              onClick={() => void pick(value)}
            >
              {on && <Check size={13} aria-hidden />}
              {on ? t('cf.antiHandroll.current') : t('cf.antiHandroll.choose')}
            </button>
          </div>
        )
      })}
      {error && (
        <div className="cf-set__row" role="alert">
          <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontSize: 12, color: 'var(--danger)' }}>
            {error}
          </span>
        </div>
      )}
    </section>
  )
}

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
 * 读用 `window.deva.config.getSync()`（首屏同步通道，`config.json` 的 `antiHandroll` 段）。
 * 写用 `window.deva.config.set({ antiHandroll: {...} })`，**整段读-改-写**：先展开读到的
 * `antiHandroll`，只覆盖要改的那个键（`level` 或 `approval`），再整对象写回。
 * `config.set` 是顶层浅合并，直接写 `{ antiHandroll: { level } }` 会把同级的 `approval` / `modelTrust`
 * 抹掉；RMW 是双保险，主进程侧另有深合并。
 *
 * ## 审批方式（#130 + #135）：与 level 正交的第二轴
 *
 * `antiHandroll.approval` 管质量/调研门怎么判、何时弹卡，也管提交门（`git commit` / `git push` /
 * `board_link_commit`，见主进程 `checkApprovalGate`）；`level` 管哪些门存在，两者正交
 * （见 `notes/proposed/2026-12-21-quality-gate-model-approval.md` §4.2）：
 * - `manual`：每道门都等你手动确认，每次提交都问，等价现状（最烦）；
 * - `assisted`（默认）：信任分驱动、例行小改默认放行，扣到阈值才要调研或找人；提交确认一次后
 *   同一仓库一直放行（主目录与各工作区共用，重启仍有效，成员沿用主对话的放行）；
 * - `auto`：阈值调高，几乎全放，只在硬安全红线拦；本地提交自动放行，`git push` 仍要人工确认；
 * - `off`：质量/调研门与提交门都不拦 —— **但不等于 `level=off`**，方案四段校验与验收标准仍按 `level` 判定。
 *
 * ## 失败态
 *
 * 写盘失败（`ok: false` 或通道抛错）**不改界面上的当前档**，只在下方原样显示失败原因：
 * 档位显示必须与磁盘一致，不能点完就亮成新档位、实际没存进去。
 * 读不到 / 非法值：`level` 按 `standard`、`approval` 按 `assisted` 显示，与主进程回落一致——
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

/** 审批方式四档（与主进程 `readApprovalMode()` 的合法值一致，默认 `assisted`）。 */
type Approval = 'manual' | 'assisted' | 'auto' | 'off'

const APPROVALS: ReadonlyArray<{ value: Approval; nameKey: string; descKey: string }> = [
  { value: 'manual', nameKey: 'cf.antiHandroll.approvalManual', descKey: 'cf.antiHandroll.approvalDescManual' },
  { value: 'assisted', nameKey: 'cf.antiHandroll.approvalAssisted', descKey: 'cf.antiHandroll.approvalDescAssisted' },
  { value: 'auto', nameKey: 'cf.antiHandroll.approvalAuto', descKey: 'cf.antiHandroll.approvalDescAuto' },
  { value: 'off', nameKey: 'cf.antiHandroll.approvalOff', descKey: 'cf.antiHandroll.approvalDescOff' }
]

function isApproval(v: unknown): v is Approval {
  return v === 'manual' || v === 'assisted' || v === 'auto' || v === 'off'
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

/** 读审批方式；缺失 / 非法 / 读配置抛错一律回落 `assisted`（默认档，不是「关闭」）。 */
function readApproval(): Approval {
  try {
    const raw = (window.deva?.config?.getSync?.()?.antiHandroll as { approval?: unknown } | undefined)?.approval
    return isApproval(raw) ? raw : 'assisted'
  } catch {
    return 'assisted'
  }
}

/** 把当前 `antiHandroll` 整段读出来，避免浅合并抹掉同级的兄弟键。 */
function readAntiHandroll(): Record<string, unknown> {
  try {
    const raw = window.deva?.config?.getSync?.()?.antiHandroll as Record<string, unknown> | undefined
    return raw && typeof raw === 'object' ? { ...raw } : {}
  } catch {
    return {}
  }
}

/** 一组单选项的渲染：level 与 approval 两处结构相同，抽出来免得复制两份一模一样的行。 */
function OptionRows<T extends string>({
  options,
  current,
  saving,
  onPick
}: {
  options: ReadonlyArray<{ value: T; nameKey: string; descKey: string }>
  current: T
  saving: boolean
  onPick: (value: T) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {options.map(({ value, nameKey, descKey }) => {
        const on = value === current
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
              onClick={() => onPick(value)}
            >
              {on && <Check size={13} aria-hidden />}
              {on ? t('cf.antiHandroll.current') : t('cf.antiHandroll.choose')}
            </button>
          </div>
        )
      })}
    </>
  )
}

export function AntiHandrollSetting(): React.JSX.Element {
  const { t } = useI18n()
  const [level, setLevel] = useState<Level>(readLevel)
  const [savingLevel, setSavingLevel] = useState(false)
  const [levelError, setLevelError] = useState<string | null>(null)
  const [approval, setApproval] = useState<Approval>(readApproval)
  const [savingApproval, setSavingApproval] = useState(false)
  const [approvalError, setApprovalError] = useState<string | null>(null)

  const pickLevel = async (next: Level): Promise<void> => {
    if (next === level || savingLevel) return
    setSavingLevel(true)
    setLevelError(null)
    try {
      /* 读-改-写整段 antiHandroll：只覆盖 level，保住 approval / modelTrust。 */
      const res = await window.deva.config.set({ antiHandroll: { ...readAntiHandroll(), level: next } })
      if (!res?.ok) {
        /* 主进程只回错误码（如 `config-write-failed`），没有成句的 message，拼在文案后面当原文。 */
        setLevelError(res?.error ? `${t('cf.antiHandroll.saveFailed')}：${res.error}` : t('cf.antiHandroll.saveFailed'))
        return
      }
      setLevel(next)
    } catch (e) {
      setLevelError((e as Error)?.message ?? t('cf.antiHandroll.saveFailed'))
    } finally {
      setSavingLevel(false)
    }
  }

  const pickApproval = async (next: Approval): Promise<void> => {
    if (next === approval || savingApproval) return
    setSavingApproval(true)
    setApprovalError(null)
    try {
      /* 读-改-写整段 antiHandroll：只覆盖 approval，保住 level / modelTrust。 */
      const res = await window.deva.config.set({ antiHandroll: { ...readAntiHandroll(), approval: next } })
      if (!res?.ok) {
        setApprovalError(res?.error ? `${t('cf.antiHandroll.saveFailed')}：${res.error}` : t('cf.antiHandroll.saveFailed'))
        return
      }
      setApproval(next)
    } catch (e) {
      setApprovalError((e as Error)?.message ?? t('cf.antiHandroll.saveFailed'))
    } finally {
      setSavingApproval(false)
    }
  }

  return (
    <>
      <section className="cf-set" role="radiogroup" aria-label={t('cf.antiHandroll.label')}>
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('cf.antiHandroll.label')}
            <span className="cf-set__hint">{t('cf.antiHandroll.hint')}</span>
          </span>
        </div>
        <OptionRows options={LEVELS} current={level} saving={savingLevel} onPick={(v) => void pickLevel(v)} />
        {levelError && (
          <div className="cf-set__row" role="alert">
            <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontSize: 12, color: 'var(--danger)' }}>
              {levelError}
            </span>
          </div>
        )}
      </section>

      <section className="cf-set" role="radiogroup" aria-label={t('cf.antiHandroll.approvalLabel')}>
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('cf.antiHandroll.approvalLabel')}
            <span className="cf-set__hint">{t('cf.antiHandroll.approvalHint')}</span>
          </span>
        </div>
        <OptionRows options={APPROVALS} current={approval} saving={savingApproval} onPick={(v) => void pickApproval(v)} />
        {/* 跨档提醒：审批方式同时管质量/调研门与提交门，别把「不拦」误解成把质量护栏整关掉。 */}
        <div className="cf-set__row">
          <span className="cf-setrow__note cf-setrow__note--warn cf-ah__note">{t('cf.antiHandroll.approvalNote')}</span>
        </div>
        {approvalError && (
          <div className="cf-set__row" role="alert">
            <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontSize: 12, color: 'var(--danger)' }}>
              {approvalError}
            </span>
          </div>
        )}
      </section>
    </>
  )
}

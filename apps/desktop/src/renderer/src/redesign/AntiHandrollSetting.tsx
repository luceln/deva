/**
 * 设置 › 看板 › 质量护栏（#100）：`antiHandroll.level` 三档选择行。
 *
 * ## 三档各管什么
 *
 * 档位定义在主进程 `quality-guard.ts` 与 `notes/proposed/2026-12-20-anti-handroll-impl.md` §8.2：
 * - `off`（默认，2026-12-27 起）：全部拦截点关闭 —— 缺省不拦，要开由用户自己在设置页选；
 * - `standard`：五个拦截点全开（上下文简报、界面基线对照、`exit_plan` 四段、验收标准推进门、提交前确认）；
 * - `strict`：在 `standard` 之上，`exit_plan` 每段正文 ≥ 20 字，且 `board_link_commit` 前本会话至少跑过 1 轮 `Review`。
 *
 * ## 默认 `off` 的界面义务
 *
 * 主进程 `readGuardLevel()` 缺省给 `off`（缺省 / 非法 / 读失败一律 `off`），所以**没配过的人一进来看到的就是
 * 「关闭」**。光显示「关闭」不够：新用户不知道有这么一道门、也不知道上哪儿开、开了多出什么。
 * 档位选在 `off` 时，下面多出一行说明（`cf.antiHandroll.offGuide`）：默认关闭、在上面选「标准」或「严格」开启、
 * 开启后多出的五道门。选了别的档位这行就消失（不再是新用户，不再占版面）。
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
 * 读不到 / 非法值：`level` 按 `off`、`approval` 按 `assisted` 显示，与主进程回落一致——
 * 没明确选过档位 = 不拦；界面不能再把「没存过」显示成 `standard`（那会让用户以为门是开的）。
 */
import { useState } from 'react'
import { useI18n } from '../i18n/i18n'
import { Segmented } from './shell-common'

/** 三档（与主进程 `quality-guard.ts` 的合法值一致）。`descKey` 是悬浮提示：说明「当前这一档是什么意思」。 */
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

/** 取当前档位对应的说明键（行悬浮提示跟着选中档位走）。 */
function descKeyOf<T extends string>(list: ReadonlyArray<{ value: T; descKey: string }>, v: T): string {
  return list.find((o) => o.value === v)?.descKey ?? list[0].descKey
}

function isApproval(v: unknown): v is Approval {
  return v === 'manual' || v === 'assisted' || v === 'auto' || v === 'off'
}

/** 读当前档位；缺失 / 非法 / 读配置抛错一律回落 `off`（与主进程 `readGuardLevel()` 同一条规则：没明确选过就不拦）。 */
function readLevel(): Level {
  try {
    const raw = (window.deva?.config?.getSync?.()?.antiHandroll as { level?: unknown } | undefined)?.level
    return isLevel(raw) ? raw : 'off'
  } catch {
    return 'off'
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

/** 把 `{ value, nameKey }` 数组摊成 `Segmented` 要的 `{ v, label }`。 */
function segOptions<T extends string>(
  list: ReadonlyArray<{ value: T; nameKey: string }>,
  t: (k: string) => string
): Array<{ v: string; label: string }> {
  return list.map(({ value, nameKey }) => ({ v: value, label: t(nameKey) }))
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
      {/* 两行，一行一个分段控件——照原版 `GeneralPane` 的写法：`div.cf-set__label` 只放标签，
          控件靠 `.cf-seg` 自带的 `margin-left: auto` 贴右；行里不写解释文字。
          解释挂在原生 `title`（悬浮提示）上：区块总述在 `<section>` 上，两行的说明跟着**当前选中档位**变
          （hover 看到的正好是「这一档是什么意思」）。两轴正交：`level` 管哪些门存在，`approval` 管门怎么判、
          提交门何时拦。 */}
      <section className="cf-set" title={t('cf.antiHandroll.hint')}>
        <div className="cf-set__row" title={t(descKeyOf(LEVELS, level))}>
          <div className="cf-set__label">{t('cf.antiHandroll.label')}</div>
          <Segmented
            value={level}
            onChange={(v) => void pickLevel(v as Level)}
            ariaLabel={t('cf.antiHandroll.label')}
            options={segOptions(LEVELS, t)}
          />
        </div>
        {level === 'off' && (
          /* 默认档是 `off`，新用户一进来看到的就是「关闭」——这一行告诉他们门在哪、开了多出哪几道。
             用产品既有的 `.cf-set__hint`（11px 弱色，与 PhoneRelaySection 的引导同一写法）而不是
             `.cf-setrow__note--warn`：档位关闭是全体的正常起点，不是异常状态，橙色警示会把常态说成故障。
             选了别的档位这行就不出现。 */
          <div className="cf-set__row">
            <div className="cf-set__hint">{t('cf.antiHandroll.offGuide')}</div>
          </div>
        )}
        {levelError && (
          <div className="cf-set__row" role="alert">
            <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontSize: 12, color: 'var(--danger)' }}>
              {levelError}
            </span>
          </div>
        )}
        <div className="cf-set__row" title={t(descKeyOf(APPROVALS, approval))}>
          <div className="cf-set__label">{t('cf.antiHandroll.approvalLabel')}</div>
          <Segmented
            value={approval}
            onChange={(v) => void pickApproval(v as Approval)}
            ariaLabel={t('cf.antiHandroll.approvalLabel')}
            options={segOptions(APPROVALS, t)}
          />
        </div>
        {/* 这里原有一行橙色长提示（为什么「不拦」不等于把质量护栏关掉）。设置页行内不写解释文字
            （照原版 `GeneralPane`），那层含义记在这里与文件头注释里：`approval=off` 只关提交门，
            方案四段校验与验收标准检查仍按 `level` 判定。 */}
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

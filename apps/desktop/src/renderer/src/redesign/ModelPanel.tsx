/**
 * 输入框工具条右侧的模型区：上下文圆环、模型、思考等级三个贴片，各自弹出一个只做一件事的菜单，同一时间只开一个。
 *
 * - 上下文圆环（ContextRing.tsx）：灰色、不带数字，点开看已用/窗口与进度条，底部可切换上下文大小
 *   （ContextSizePicker.tsx）；没有读数（新对话、模型已删）时不出现。
 * - 模型：只写模型名（不放服务商色点）；点开是全部模型按服务商分组平铺（ModelMenu.tsx），点一下即切换并收起。
 * - 思考等级（EffortPicker.tsx）：灯泡 + 档位；模型不支持思考等级时不出现。
 *
 * 切换语义：只改本对话并立即落库（setSessionModel / setSessionEffort），同时记为「最近使用」
 * （setActiveModel / setActiveEffort），新对话未选时沿用最近使用。显示的是本对话生效模型：
 * 本对话已选 → 否则回落最近使用（与主进程 resolveModelRef 的兜底一致）。
 *
 * ## 失效标红 + 模型总览（二开专有，上游这条线没有这块功能）
 *
 * 解析不到（模型被删 / 服务商或模型被停用 / 缺密钥 / 引用本身坏了）**不再静默回落**：模型贴片标红、
 * 文案换成「模型不可用」/「缺少密钥」、右侧挂受影响会话数，点它直接打开「模型总览」——用户此刻
 * 唯一要处理的就是它，再弹常规模型菜单只会多一层。是否失效一处都不在这里算：结论来自主进程的 scan
 * （store 的 brokenModels），渲染层自己按 providers 推一遍必然与主进程漂移。
 *
 * 总览有两个入口，都是同一张表（`ModelRosterDialog`）：
 * - 红色失效贴片 → `preset: 'invalid'`（预选所有失效对象）；
 * - 常规模型菜单底部的「模型总览」→ `preset: null`（**不预选任何行**：用户没指定目标前，什么都不勾）。
 * 贴片与菜单的**单击**仍然只换当前对话这一个（单一切换入口没有变）。
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { BrokenRef } from '../store/modelSwap'
import { loadBlockedProviders } from '../store/modelSwap'
import { useChatActions, useChatState } from '../store/chat'
import { enabledLlmGroups, findActive, useModels } from '../store/models'
import { useI18n } from '../i18n/i18n'
import { ContextRing } from './ContextRing'
import { ContextSizePicker } from './ContextSizePicker'
import { ClearContextButton } from './ClearContextButton'
import { EffortPicker } from './EffortPicker'
import { ModelMenu, type ModelGroup } from './ModelMenu'
import { ModelRosterDialog } from './ModelRosterDialog'
import { useContextUsage } from './context-usage'
import './model-panel.css'

type Menu = 'context' | 'model' | 'effort'

export function ModelPanel(): React.JSX.Element {
  const { t } = useI18n()
  const { activeModel, providers, setActiveModel, activeEffort, setActiveEffort } = useModels()
  // #154：用 allSessions——团队会话（不在顶层 sessions 里）自己的模型 / 失效判定也查得到；
  // 它名下的成员会话要反查回它这条团队（而不是群）。
  const { currentBinding, currentSessionId, allSessions: sessions, brokenModels } = useChatState()
  const { setSessionModel, setSessionEffort } = useChatActions()
  const [open, setOpen] = useState<Menu | null>(null)
  /**
   * 模型总览对话框。`preset` 决定预选谁：
   * - `invalid` = 从红色失效贴片进来（用户此刻要处理的就是那些失效对象）；
   * - `null` = 从常规模型菜单进来（不预选任何行）。
   * 打开后不随 `broken` 变化（替换动作会清缓存重扫，见文件头）。
   */
  const [roster, setRoster] = useState<{ preset: 'invalid' | null } | null>(null)
  const toggle = (m: Menu): void => setOpen((o) => (o === m ? null : m))

  // 只列对话模型（purpose==='llm'）：决策模型（如 Jev）不生成文本，绝不可被选为对话模型。
  const groups: ModelGroup[] = enabledLlmGroups(providers)
  const active = findActive(providers, currentBinding.model ?? null) ?? activeModel
  const modelRef = active ? `${active.provider.id}:${active.model.id}` : null
  const usage = useContextUsage(
    currentSessionId,
    modelRef,
    `${active?.model.contextWindow ?? ''}|${active?.model.maxOutput ?? ''}`,
    sessions.find((s) => s.id === currentSessionId)?.updatedAt
  )
  const hasUsage = !!active && !!usage && usage.used != null
  const broken = brokenInfoOf(
    mainIdOf(sessions, currentSessionId),
    currentSessionId,
    currentBinding.model,
    brokenModels
  )
  const blocked = useBlockedProviders(open === 'model')

  // 「密钥用不了」的服务商最后还要与 broken 里的 nokey / keyunreadable 取并集（见模型菜单）：
  // 全量那份是 IPC 回来的，与「刚改完配置」之间有短暂时差，并上 scan 结论才不漏。
  const blockedIds = useMemo(() => {
    const cur = new Set(blocked)
    for (const b of brokenModels[mainIdOf(sessions, currentSessionId)] ?? []) {
      if (b.kind !== 'nokey' && b.kind !== 'keyunreadable') continue
      const pid = b.ref.slice(0, Math.max(0, b.ref.indexOf(':')))
      if (pid) cur.add(pid)
    }
    return cur
  }, [blocked, brokenModels, sessions, currentSessionId])

  // 换了对话就收起；读数没了（如删轮后）时，开着的卡片也跟着收起。
  useEffect(() => setOpen(null), [currentSessionId])
  useEffect(() => {
    if (!hasUsage) setOpen((o) => (o === 'context' ? null : o))
  }, [hasUsage])

  // Esc 收起。
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open])

  const modelName = active ? active.model.name : t('chat.selectModel')
  return (
    <div className="cf-mp">
      {open && <div className="model-pick__backdrop" onClick={() => setOpen(null)} />}
      {hasUsage && active && usage && (
        <ContextRing usage={usage} open={open === 'context'} onToggle={() => toggle('context')}>
          <ContextSizePicker provider={active.provider} model={active.model} />
          <ClearContextButton />
        </ContextRing>
      )}
      <div className="model-pick">
        {broken.broken ? (
          // 失效：贴片换成红色 / 警示色，点击直接开批量替换（不弹常规模型菜单）。
          // 沿用上游的 chip 样式类（cf-mp__model），不引入旧面板视觉。
          <BrokenChip
            broken={broken}
            onToggle={() => {
              setOpen(null)
              setRoster({ preset: 'invalid' })
            }}
          />
        ) : (
          <button
            className={`chip cf-mp__model${open === 'model' ? ' is-open' : ''}`}
            type="button"
            title={open === 'model' ? undefined : modelName}
            aria-label={modelName}
            aria-haspopup="menu"
            aria-expanded={open === 'model'}
            onClick={() => toggle('model')}
          >
            <span className="chip__label">{modelName}</span>
            <ChevronDown size={13} className="chip__caret" />
          </button>
        )}
        {/* 总览范围 = 当前所属的主对话（成员会话也一样）；预选由入口决定。 */}
        {roster && (
          <ModelRosterDialog
            mainId={broken.mainId}
            preset={roster.preset}
            onClose={() => setRoster(null)}
          />
        )}
        {!broken.broken && open === 'model' && (
          <ModelMenu
            groups={groups}
            activePid={active?.provider.id ?? null}
            activeMid={active?.model.id ?? null}
            blocked={blockedIds}
            onPick={(pid, mid) => {
              // ① 记入本对话属性；② 记为「最近使用」，充当后续新对话未选时的默认。
              setSessionModel(`${pid}:${mid}`)
              setActiveModel(pid, mid)
              setOpen(null)
            }}
            onOpenRoster={() => {
              setOpen(null)
              setRoster({ preset: null })
            }}
          />
        )}
      </div>
      <EffortPicker
        active={active}
        stored={currentBinding.effort ?? activeEffort}
        open={open === 'effort'}
        onToggle={() => toggle('effort')}
        onPick={(lv) => {
          setSessionEffort(lv)
          setActiveEffort(lv)
          setOpen(null)
        }}
      />
    </div>
  )
}

/* ==================== 二开：模型失效标红 + 批量替换（上游无此功能） ==================== */

/**
 * 失效态的模型贴片：危险色（真坏）或警示色（只是密钥的事）+ 一句话 + 受影响会话数徽标。
 *
 * 为什么分两色：`nokey` / `keyunreadable` 是「去设置里填一下密钥就好」，读成「这对话坏了」会让人以为
 * 得换模型；而真坏（模型被删 / 服务商停用 / 引用非法）就该被读成「现在不能用」。徽标恒显示——一个会话
 * 都不受影响时根本走不到这里，有红标就说明至少一处。
 *
 * 样式沿用上游贴片基类 `.chip cf-mp__model`（见 model-panel.css 的 .chip.cf-mp__model），
 * 危险 / 警示配色来自 app.css 的 `.chip.is-broken[*]`，不引入旧面板视觉。
 */
function BrokenChip({ broken, onToggle }: { broken: BrokenInfo; onToggle: () => void }): React.JSX.Element {
  const { t } = useI18n()
  const hint = t('cf.modelSwap.brokenHint').replace('{n}', String(broken.count))
  return (
    <button
      className={`chip cf-mp__model is-broken${broken.onlyNoKey ? ' is-nokey' : ''}`}
      type="button"
      title={hint}
      aria-label={hint}
      onClick={onToggle}
    >
      <span className="chip__label">{broken.onlyNoKey ? t('cf.modelSwap.noKey') : t('cf.modelSwap.broken')}</span>
      <span className="chip__badge">{broken.count}</span>
    </button>
  )
}

interface BrokenInfo {
  /** 本会话的模型是否已失效。 */
  broken: boolean
  /** 批量替换的范围：本对话（看成员会话时是它所属的主对话）。 */
  mainId: string
  /** 本对话 + 名下成员里受影响的会话数。 */
  count: number
  /** 本次要换掉的引用：优先本会话自己指向的那个，对不上再退回扫描结果第一条。 */
  swapFromRef: string
  /** 失效原因**全部**只是「密钥的事」：用警示色而非危险色。 */
  onlyNoKey: boolean
}

/**
 * 当前会话所属的主对话 id：成员会话不进 sessions 列表（名单挂在主对话上），得反查。
 * 与 ChatFirstShell 的 memberOf 同法；批量替换的范围也是「主对话 + 名下成员」，与主进程 scan 的口径一致。
 */
export function mainIdOf(
  sessions: { id: string; members?: { sessionId: string; team?: boolean }[] }[],
  currentSessionId: string
): string {
  // #154：`team: true` 的台账条目是群名下的团队（会话），不是成员会话——看团队会话时它算自己的主对话，
  // 不能反查到群上去（否则模型面板会列成群的名单、批量换模型也会换成群的）。
  return (
    sessions
      .find((s) => s.members?.some((m) => m.sessionId === currentSessionId && m.team !== true))
      ?.id ?? currentSessionId
  )
}

/**
 * 本会话的模型是否已失效。
 *
 * 只认主进程 scan 的结论（store 的 brokenModels），不在渲染层按 providers 复算。悬空的引用可能没人登记在
 * 本会话上（缓存里没有本会话的 sessionId 时也不标红），此时宁可保持原样——拿不到结论就标红，会把用户
 * 赶去换一个本来好好的模型。
 *
 * 纯函数（无 hook），导出是为了让 QA 脚本能直接跑真逻辑做断言，而不是只在浏览器里验一遍。
 */
export function brokenInfoOf(
  mainId: string,
  currentSessionId: string,
  boundModelRef: string | undefined,
  brokenModels: Record<string, BrokenRef[]>
): BrokenInfo {
  const all = brokenModels[mainId] ?? []
  const brokenHere = all.filter((b) => b.sessionId === currentSessionId)
  // 本对话的失效原因全都只是「密钥的事」时用警示色而非危险色：填上密钥就好，不该被读成「得换模型」。
  // keyunreadable（密文在但解不开）同属「密钥的事」：换模型解决不了，仍要引导去重填。
  const onlyNoKey = brokenHere.length > 0 && all.every((b) => b.kind === 'nokey' || b.kind === 'keyunreadable')
  // 本次要换掉的引用：优先本会话自己指向的那个（覆盖层 / 已落库值），对不上再退回扫描结果里的第一条。
  // 比较前 trim：主进程 apply 的匹配规则是归一后相等（见 model-swap.ts 的 normalizeRef），界面得跟它一致，
  // 否则带空格的会话会「界面认为不匹配、主进程却换了」（A24 的界面侧同形）。
  const boundNorm = boundModelRef ? boundModelRef.trim() : ''
  const swapFromRef =
    boundModelRef && brokenHere.some((b) => b.ref.trim() === boundNorm) ? boundModelRef : (brokenHere[0]?.ref ?? '')
  return { broken: brokenHere.length > 0, mainId, count: all.length, onlyNoKey, swapFromRef }
}

/**
 * 「密钥用不了」（无密钥 / 解不开）的服务商 id 集合，供模型菜单把它们名下的模型标成不可选。
 *
 * 判据由主进程给（loadBlockedProviders，与 resolveAvailability 同源），渲染层不自己推一遍。
 * 拉取失败时回空集：宁可让菜单看起来正常，也不要把一堆模型误标成不可选。
 *
 * 重拉时机：打开模型菜单时（open 变 'model'）。必须在**打开那一刻**重拉——用户可能刚在设置页填完密钥
 * 又回来选模型，缓存旧结论会把刚填好的服务商误标成不可选。故依赖只有 open。
 *
 * 导出给左栏「最近事项」面板的模型贴片（`ItemsModelChip.tsx`）：两处菜单是同一个 `ModelMenu`，
 * 「哪些服务商密钥用不了」的口径不能各算一份。
 */
export function useBlockedProviders(menuOpen: boolean): Set<string> {
  const [blocked, setBlocked] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    if (!menuOpen) return
    let live = true
    void loadBlockedProviders().then((list) => {
      if (live) setBlocked(new Set(list.map((b) => b.id)))
    })
    return () => {
      live = false
    }
  }, [menuOpen])
  return blocked
}

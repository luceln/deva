/**
 * 模型总览（A · 紧凑表格）：一个入口看全「主对话 + 每位成员现在用什么模型」，并在同一张表里
 * 按对象换、按筛选多选、统一目标或逐行指定。
 *
 * 与输入框贴片的分工（两者都在，别合成一个）：
 * - 贴片 = 换**当前这一个**对话的模型，点一下即生效；
 * - 总览 = 一次看全，并按对象分别指定（成员各自不同模型是常态）。
 *
 * 几条刻意的取舍：
 * - **当前模型只从会话自己的 `model` 读**（`allSessions` 里的成员会话也带 model），
 *   不在这里按「成员是否 mention / 是否 modelSet」推一遍——那套规则在主进程（chat-members.ts 的
 *   `memberModelRef`），渲染层复算必然漂移。
 * - **失效原因只认主进程 scan**（store 的 `brokenModels`），界面不自己判。
 * - **落地用 `chat:set-model` 逐对象写**，不用 `chat:model-swap-apply`：后者的语义是
 *   「本对话里所有引用 fromRef 的会话一起改」，在这张「每行目标可以不同」的表里会把没勾选的对象也改掉。
 *   逐对象写还顺带避开了 #45 那类口径问题（扫全部再按引用匹配 → 正常会话被算成「跳过」、
 *   绑定没落盘的用户看不见）：这里没有「按引用匹配」这一步，也就不存在 skipped / unbound 两档。
 * - **运行中的对象整行只读**（勾选框、下拉都禁用）：正在跑的回合用的是启动时那个模型，
 *   这时候改只会让人以为本轮已经换了。
 * - **草稿选项「保持不变」在每一行都存在**：勾了但没指定目标的对象不会被改，
 *   这比「一勾就暗改」可预期。
 *
 * ## 布局必须是「静止的」（实测重排后定的规矩，别退化）
 *
 * 这个对话框开在遮罩的 `align-items:center` 里，**卡片高度一变，整块就上下移动**；实测高度
 * 579↔936、top 位移过百像素。为此四条固定：
 * - 卡片高度由 CSS 固定（`model-roster.css` 的 `height: min(680px, ...)`），只有表格内部滚动；
 *   内容多少、有没有结果、筛选剩几行，都不改卡片外框。
 * - 每行高度恒定：目标下拉 32px + 固定 18px 的状态槽（没有状态也占位），状态文字一律单行省略。
 * - 滚动条槽常驻（`overflow-y: scroll` + `scrollbar-gutter: stable`）：不然开关一次滚动条，
 *   表格宽 739↔731 每列抖 4px，所有模型名重新省略一遍。
 * - 结果摘要只放页脚预留出的这一行，不插在表格与授权块之间（那会把两者一起往下顶）。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check } from 'lucide-react'
import { Modal } from '../components/Modal'
import { useToast } from '../components/ToastProvider'
import { Select, type SelectEntry } from '../components/Select'
import { Switch } from '../features/settings/Switch'
import { useI18n } from '../i18n/i18n'
import { useModels } from '../store/models'
import { useChatActions, useChatState } from '../store/chat'
import type { BlockedProviderRef, BrokenRef } from '../store/modelSwap'
import { loadBlockedProviders } from '../store/modelSwap'
import { fill } from './shell-common'
import { openModelSettings } from './modelSettingsBus'
import { useMemberModelAutonomy } from './member-model-autonomy'
import './model-roster.css'

/** 一行：一个可换模型的对象（主对话，或一位成员）。 */
interface RosterRow {
  /** 会话 id（主对话就是 mainId）。 */
  id: string
  name: string
  kind: 'main' | 'member'
  /** 成员职责 / 主对话写「主对话」。 */
  role: string
  /** 会话自己存的模型引用；空串 = 跟随全局默认。 */
  modelRef: string
  /** 运行中：本轮已启动，模型要等这轮结束再换。 */
  running: boolean
}

/** 逐行结果。三态对应三种真实结局，没有第四种（见文件头：没有「按引用匹配」这一步）。 */
type RowResult = { type: 'changed' | 'failed' | 'unchanged'; note?: string }

export function ModelRosterDialog({
  mainId,
  currentSessionId,
  preset,
  onClose
}: {
  /** 范围：这个主对话 + 它名下未移除的成员。 */
  mainId: string
  /** 当前正在看的会话：从「模型贴片」进来时预选它自己。 */
  currentSessionId: string
  /**
   * 预选哪一行：
   * - `invalid`：从红色失效贴片进来 → 勾上所有失效对象（用户此刻要处理的就是它们）；
   * - `current`：从常规模型菜单进来 → 只勾当前对象。
   */
  preset: 'invalid' | 'current'
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { allSessions, brokenModels, sessionStates } = useChatState()
  const { scanModelSwapState } = useChatActions()
  const { providers, activeModel } = useModels()

  const [filter, setFilter] = useState<'all' | 'invalid'>('all')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [targets, setTargets] = useState<Map<string, string>>(() => new Map())
  const [results, setResults] = useState<Map<string, RowResult>>(() => new Map())
  const [batch, setBatch] = useState('')
  const [busy, setBusy] = useState(false)
  const [summary, setSummary] = useState('')
  const [scanning, setScanning] = useState(true)
  const [blocked, setBlocked] = useState<BlockedProviderRef[]>([])
  const presetApplied = useRef(false)

  // 打开即重扫：缓存可能是上次进这个对话时的（模型刚在设置页删掉 / 禁用）。
  useEffect(() => {
    let live = true
    setScanning(true)
    void scanModelSwapState(mainId).finally(() => {
      if (live) setScanning(false)
    })
    return () => {
      live = false
    }
  }, [mainId, scanModelSwapState])

  // 全量服务商的密钥状态（与 scan 取并集，见 model-swap 的 B4 说明）：候选里要标出「先填密钥」的那些。
  useEffect(() => {
    let live = true
    void loadBlockedProviders().then((list) => {
      if (live) setBlocked(list)
    })
    return () => {
      live = false
    }
  }, [])

  /** 本对话的失效结论，按 sessionId 索引。 */
  const brokenBy = useMemo(() => {
    const map = new Map<string, BrokenRef['kind']>()
    for (const b of brokenModels[mainId] ?? []) map.set(b.sessionId, b.kind)
    return map
  }, [brokenModels, mainId])

  const rows = useMemo<RosterRow[]>(() => {
    const main = allSessions.find((s) => s.id === mainId)
    const out: RosterRow[] = [
      {
        id: mainId,
        name: main?.title ?? t('cf.modelRoster.colObject'),
        kind: 'main',
        role: t('cf.modelRoster.mainRole'),
        modelRef: main?.model ?? '',
        running: sessionStates[mainId]?.streaming === true
      }
    ]
    for (const m of main?.members ?? []) {
      if (m.removed) continue
      const sub = allSessions.find((s) => s.id === m.sessionId)
      out.push({
        id: m.sessionId,
        name: m.name,
        kind: 'member',
        role: m.duty || t('cf.modelRoster.colObject'),
        modelRef: sub?.model ?? '',
        running: sessionStates[m.sessionId]?.streaming === true
      })
    }
    return out
  }, [allSessions, mainId, sessionStates, t])

  // 预选只做一次（此后用户怎么勾都别被覆盖）。依赖 rows 是因为首帧 allSessions 可能还没到。
  useEffect(() => {
    if (presetApplied.current || rows.length === 0) return
    // 失效结论也要等：scan 没回来就预选不到失效行，用户会以为「它没发现」。
    if (preset === 'invalid' && scanning) return
    presetApplied.current = true
    const ids =
      preset === 'invalid'
        ? rows.filter((r) => brokenBy.has(r.id)).map((r) => r.id)
        : rows.filter((r) => r.id === (currentSessionId || mainId)).map((r) => r.id)
    setSelected(new Set(ids))
  }, [rows, preset, brokenBy, scanning, currentSessionId, mainId])

  /** 候选模型：已启用服务商 × 已启用模型，去掉已知失效的引用；缺密钥的服务商列出来但不可选。 */
  const items = useMemo<SelectEntry<string>[]>(() => {
    const brokenRefs = new Set((brokenModels[mainId] ?? []).map((b) => b.ref))
    const noKey = new Set(blocked.map((b) => b.id))
    for (const r of rows) {
      const kind = brokenBy.get(r.id)
      if (kind !== 'nokey' && kind !== 'keyunreadable') continue
      const pid = r.modelRef.slice(0, Math.max(0, r.modelRef.indexOf(':')))
      if (pid) noKey.add(pid)
    }
    const groups = providers
      .filter((p) => p.enabled && (p.purpose ?? 'llm') === 'llm')
      .map((p) => ({
        p,
        keyBlocked: noKey.has(p.id),
        models: p.models.filter((m) => m.enabled && !brokenRefs.has(`${p.id}:${m.id}`))
      }))
      .filter((g) => g.models.length > 0)
      .sort((a, b) => Number(a.keyBlocked) - Number(b.keyBlocked))
    return groups.flatMap(({ p, models, keyBlocked }): SelectEntry<string>[] => [
      { group: p.name },
      ...models.map((m) => ({
        value: `${p.id}:${m.id}`,
        label: m.name,
        ...(keyBlocked ? { disabled: true, sub: t('cf.modelSwap.providerNoKey') } : {})
      }))
    ])
  }, [providers, brokenModels, mainId, blocked, rows, brokenBy, t])

  // 「跟随默认」要写出实际在用哪个模型，否则用户不知道跟的是谁。
  const defaultName = activeModel ? activeModel.model.name : ''
  const nameOf = (ref: string): string => {
    if (!ref) return t('cf.modelRoster.followDefault')
    for (const p of providers) {
      const m = p.models.find((x) => `${p.id}:${x.id}` === ref)
      if (m) return m.name
    }
    return ref.slice(ref.indexOf(':') + 1) || ref
  }
  const providerOf = (ref: string): string => {
    if (!ref) return defaultName ? fill(t('cf.modelRoster.followDefaultActual'), { model: defaultName }) : ''
    const pid = ref.slice(0, Math.max(0, ref.indexOf(':')))
    return providers.find((p) => p.id === pid)?.name ?? ''
  }

  const visible = rows.filter((r) => filter === 'all' || brokenBy.has(r.id))
  const selectable = visible.filter((r) => !r.running)
  const pending = rows.filter(
    (r) => selected.has(r.id) && targets.has(r.id) && targets.get(r.id) !== r.modelRef && !r.running
  )
  const allChecked = selectable.length > 0 && selectable.every((r) => selected.has(r.id))
  const hiddenSelected = [...selected].filter((id) => !visible.some((r) => r.id === id)).length

  const toggleRow = (id: string, on: boolean): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const setTarget = (id: string, value: string): void => {
    setTargets((prev) => {
      const next = new Map(prev)
      if (value) next.set(id, value)
      else next.delete(id)
      return next
    })
    // 手动指定目标 = 明确想改这一行，顺手勾上（比让人先勾再选少一步）。
    if (value) setSelected((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
    setResults((prev) => {
      if (!prev.has(id)) return prev
      const next = new Map(prev)
      next.delete(id)
      return next
    })
  }

  const fillBatch = (): void => {
    if (!batch) return
    setTargets((prev) => {
      const next = new Map(prev)
      for (const r of rows) if (selected.has(r.id) && !r.running) next.set(r.id, batch)
      return next
    })
    setResults(new Map())
  }

  const run = async (retry = false): Promise<void> => {
    if (busy) return
    const list = retry
      ? rows.filter((r) => results.get(r.id)?.type === 'failed' && targets.has(r.id) && !r.running)
      : pending
    if (list.length === 0) return
    setBusy(true)
    setSummary('')
    const next = new Map(results)
    let ok = 0
    let bad = 0
    for (const r of list) {
      const target = targets.get(r.id)
      if (!target) continue
      let res: { ok: boolean } = { ok: false }
      try {
        res = await window.deva.chat.setModel({ sessionId: r.id, modelRef: target })
      } catch {
        res = { ok: false }
      }
      if (res?.ok) {
        ok += 1
        next.set(r.id, { type: 'changed' })
        setTargets((prev) => {
          const m = new Map(prev)
          m.delete(r.id)
          return m
        })
        setSelected((prev) => {
          if (!prev.has(r.id)) return prev
          const m = new Set(prev)
          m.delete(r.id)
          return m
        })
      } else {
        bad += 1
        next.set(r.id, { type: 'failed' })
      }
      setResults(new Map(next))
    }
    setBusy(false)
    setSummary(
      bad
        ? fill(t('cf.modelRoster.summaryPartial'), { n: String(ok), m: String(bad) })
        : retry
          ? fill(t('cf.modelRoster.summaryRetry'), { n: String(ok) })
          : fill(t('cf.modelRoster.summaryDone'), { n: String(ok) })
    )
    // 换完重扫：失效标记要跟着变，否则「仅失效」里还留着已经修好的行。
    void scanModelSwapState(mainId)
  }

  const hasFailed = [...results.values()].some((r) => r.type === 'failed')

  const autonomy = useMemberModelAutonomy(mainId)

  return (
    <Modal open onClose={() => !busy && onClose()} width={780} labelledBy="mr__title">
      <header className="mr__head">
        <div className="mr__heading">
          <h2 id="mr__title" className="mr__title">
            {t('cf.modelRoster.title')}
          </h2>
        </div>
        <button type="button" className="btn btn--sm btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.modelRoster.close')}
        </button>
      </header>

      <p className="mr__note">{t('cf.modelRoster.scopeNote')}</p>

      <div className="mr__filters">
        <div className="cf-seg" role="group" aria-label={t('cf.modelRoster.colSelect')}>
          {(['all', 'invalid'] as const).map((value) => {
            const n = value === 'all' ? rows.length : rows.filter((r) => brokenBy.has(r.id)).length
            return (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                className={`cf-seg__opt${filter === value ? ' is-on' : ''}`}
                onClick={() => setFilter(value)}
              >
                {value === 'all'
                  ? fill(t('cf.modelRoster.filterAll'), { n: String(n) })
                  : fill(t('cf.modelRoster.filterInvalid'), { n: String(n) })}
              </button>
            )
          })}
        </div>
        <span className="mr__running">
          {fill(t('cf.modelRoster.runningCount'), { n: String(rows.filter((r) => r.running).length) })}
        </span>
        <button
          type="button"
          className="btn btn--sm btn--ghost mr__clear"
          disabled={busy || selected.size === 0}
          onClick={() => {
            setSelected(new Set())
            setTargets(new Map())
            setResults(new Map())
            setSummary('')
          }}
        >
          {t('cf.modelRoster.clearSelection')}
        </button>
      </div>

      <div className="mr__work">
        <div className="mr__batch">
          <span className="mr__batchlabel">{t('cf.modelRoster.batchLabel')}</span>
          {/* 已选计数常驻这一格（0 时留空）：它一出现就把批量条顶高 3px、表格整体下移，
              而「刚勾了第一行」恰好是用户盯着看的那一刻。 */}
          <span className="mr__count">
            {selected.size > 0
              ? fill(t('cf.modelRoster.selectedCount'), { n: String(selected.size) }) +
                (hiddenSelected > 0 ? fill(t('cf.modelRoster.selectedHidden'), { n: String(hiddenSelected) }) : '')
              : ''}
          </span>
          <Select
            inline
            aria-label={t('cf.modelRoster.batchLabel')}
            items={items}
            value={batch}
            placeholder={items.length ? t('cf.modelRoster.batchPlaceholder') : t('cf.modelRoster.noCandidates')}
            onChange={setBatch}
            className="mr__batchsel"
          />
          <button type="button" className="btn btn--sm" onClick={fillBatch} disabled={busy || !batch || selected.size === 0}>
            {t('cf.modelRoster.fill')}
          </button>
          {items.length === 0 && (
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => {
                onClose()
                openModelSettings()
              }}
            >
              {t('cf.modelSwap.fillKey')}
            </button>
          )}
        </div>

        <div className="mr__scroll">
          <table className="mr__table">
            <thead>
              <tr>
                <th className="mr__checkcol">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    // 半选：只能通过 DOM 属性给（React 没有 indeterminate 属性）。
                    ref={(el) => {
                      if (el) el.indeterminate = selectable.some((r) => selected.has(r.id)) && !allChecked
                    }}
                    aria-label={t('cf.modelRoster.selectAllAria')}
                    disabled={busy || selectable.length === 0}
                    onChange={(e) => {
                      const on = e.target.checked
                      setSelected((prev) => {
                        const next = new Set(prev)
                        for (const r of selectable) {
                          if (on) next.add(r.id)
                          else next.delete(r.id)
                        }
                        return next
                      })
                    }}
                  />
                </th>
                <th>{t('cf.modelRoster.colObject')}</th>
                <th>{t('cf.modelRoster.colCurrent')}</th>
                <th className="mr__targetcol">{t('cf.modelRoster.colTarget')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={4} className="mr__empty">
                    {t('cf.modelRoster.emptyInvalid')}
                    <button type="button" className="btn btn--sm btn--ghost" onClick={() => setFilter('all')}>
                      {t('cf.modelRoster.viewAll')}
                    </button>
                  </td>
                </tr>
              ) : (
                visible.map((r) => {
                  const on = selected.has(r.id)
                  const kind = brokenBy.get(r.id)
                  const target = targets.get(r.id) ?? ''
                  const res = results.get(r.id)
                  return (
                    <tr key={r.id} className={`${on ? 'is-selected' : ''}${r.running ? ' is-running' : ''}`}>
                      <td className="mr__checkcol">
                        <input
                          type="checkbox"
                          checked={on}
                          disabled={busy || r.running}
                          title={r.running ? t('cf.modelRoster.runningTitle') : undefined}
                          aria-label={fill(t('cf.modelRoster.rowSelectAria'), { name: r.name })}
                          onChange={(e) => toggleRow(r.id, e.target.checked)}
                        />
                      </td>
                      <td>
                        <div className="mr__object">
                          <span className={`mr__ava${r.kind === 'main' ? ' is-main' : ''}`} aria-hidden>
                            {r.name.slice(0, 1)}
                          </span>
                          <span className="mr__name" title={r.role ? `${r.name} · ${r.role}` : r.name}>
                            {r.name}
                          </span>
                        </div>
                        <div className="mr__role">{r.role}</div>
                      </td>
                      <td>
                        {/* 窄窗用这个标签（列头在窄窗不显示），宽窗隐藏。 */}
                        <span className="mr__collabel">{t('cf.modelRoster.colCurrent')}</span>
                        <div className="mr__model" title={r.modelRef || undefined}>
                          {nameOf(r.modelRef)}
                        </div>
                        <div className="mr__meta">
                          {kind ? (
                            /* 行内只放短标签（整句 26 个字塞进 11px 的小字里，宽窗也只剩省略号，窄窗更读不出）；
                               完整句子走 title —— 它指向具体动作，不能省。 */
                            <span className="mr__status is-invalid" title={t(`cf.modelSwap.kind.${kind}`)}>
                              <AlertTriangle size={11} aria-hidden />
                              <span className="mr__statustext">{t(`cf.modelRoster.kindShort.${kind}`)}</span>
                            </span>
                          ) : r.running ? (
                            /* 只留「运行中」；「结束后可更换」挪进 title —— 两个词并排会在窄窗折行，
                               行高一变整行跟着动。 */
                            <span className="mr__status is-running" title={t('cf.modelRoster.runningTitle')}>
                              {t('cf.modelRoster.running')}
                            </span>
                          ) : (
                            <span>{providerOf(r.modelRef)}</span>
                          )}
                        </div>
                      </td>
                      <td className="mr__targetcol">
                        <span className="mr__collabel">{t('cf.modelRoster.colTarget')}</span>
                        {/* 运行中 / 正在应用 / 一个候选都没有时**不给下拉**：`Select` 的触发框没有
                            disabled 档，塞一个点得开却什么都选不了的框比一段静态文字更糟。
                            静态框与下拉同高 32px（见 css），否则这一行的行高会随状态变。 */}
                        {busy || r.running || items.length === 0 ? (
                          <span className="mr__rowsel is-disabled">
                            {target ? nameOf(target) : t('cf.modelRoster.keepUnchanged')}
                          </span>
                        ) : (
                          <Select
                            inline
                            aria-label={fill(t('cf.modelRoster.rowTargetAria'), { name: r.name })}
                            items={[{ value: '', label: t('cf.modelRoster.keepUnchanged') }, ...items]}
                            value={target}
                            onChange={(v) => setTarget(r.id, v)}
                            className="mr__rowsel"
                          />
                        )}
                        {/* 固定 18px 状态槽，**永远渲染**：待应用 / 已更换 / 失败 / 运行中说明都写这里。
                            内容变、槽位不变，行高才不变。 */}
                        <div
                          className={`mr__slot${
                            res ? ` is-${res.type}` : target && target !== r.modelRef ? ' is-pending' : ''
                          }`}
                        >
                          {res ? (
                            <>
                              {res.type === 'changed' && <Check size={11} aria-hidden />}
                              <span className="mr__slottext">
                                {t(
                                  res.type === 'changed'
                                    ? 'cf.modelRoster.resultChanged'
                                    : res.type === 'failed'
                                      ? 'cf.modelRoster.resultFailed'
                                      : 'cf.modelRoster.resultUnchanged'
                                )}
                              </span>
                            </>
                          ) : target && target !== r.modelRef ? (
                            <span className="mr__slottext">{t('cf.modelRoster.pendingApply')}</span>
                          ) : r.running ? (
                            <span className="mr__slottext" title={t('cf.modelRoster.runningTitle')}>
                              {t('cf.modelRoster.runningNote')}
                            </span>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 授权开关与表格同屏：两者讲的是同一件事（成员现在/以后能不能换模型），分开摆会各说一套。
          高度固定（见 css）：说明文字按两行截断、副行单行省略，全文在 title 里 —— 它不该随文案长短伸缩。 */}
      <section className="mr__autonomy">
        <div className="mr__autonomyrow">
          <div className="mr__autonomycopy">
            <div className="mr__autonomytitle">{t('cf.modelRoster.autonomyTitle')}</div>
            <p className="mr__autonomydesc" title={t('cf.modelRoster.autonomyDesc')}>
              {t('cf.modelRoster.autonomyDesc')}
            </p>
          </div>
          <Switch
            checked={autonomy.on}
            disabled={autonomy.busy}
            title={t('cf.modelRoster.autonomyTitle')}
            onChange={(next) => {
              // 切授权走真实 IPC：只有主进程回 ok 才翻转显示（hook 内部处理），失败保留原值并弹已有 toast。
              void autonomy.set(next).then((ok) => {
                if (!ok) {
                  toast.show({
                    variant: 'error',
                    message: t('cf.modelRoster.autonomySaveFailed'),
                    duration: 8000
                  })
                }
              })
            }}
          />
        </div>
        {/* 只在开启后说「关掉不回滚」这一句后果；关闭时这行留空（块高度由 CSS 固定，不会动）。 */}
        {autonomy.on && (
          <p className="mr__autonomynote" title={t('cf.modelRoster.autonomyOffNote')}>
            {t('cf.modelRoster.autonomyOffNote')}
          </p>
        )}
      </section>

      {/* 页脚：左边是「会怎么处理」或「刚才处理了什么」，右边是动作。
          结果是**替换**这里的那行状态，不是另外插一条横幅 —— 横幅会把授权块与页脚一起往下顶。 */}
      <footer className="mr__foot">
        <div className="mr__footstatus">
          <span className={`mr__footsum${hasFailed ? ' is-warn' : ''}`} role="status" aria-live="polite">
            {summary ? (
              <>
                {hasFailed && <AlertTriangle size={12} aria-hidden />}
                {summary}
              </>
            ) : busy ? (
              t('cf.modelRoster.applying')
            ) : pending.length > 0 ? (
              fill(t('cf.modelRoster.pendingN'), { n: String(pending.length) }) +
              (selected.size > pending.length ? t('cf.modelRoster.restKept') : '')
            ) : selected.size > 0 ? (
              t('cf.modelRoster.selectPrompt')
            ) : (
              t('cf.modelRoster.nothingSelected')
            )}
          </span>
          {/* 重试放在左侧状态区：右侧主按钮的位置不因它出现而左右挪。 */}
          {hasFailed && (
            <button type="button" className="btn btn--sm" onClick={() => void run(true)} disabled={busy}>
              {t('cf.modelRoster.retry')}
            </button>
          )}
        </div>
        <div className="mr__footbtns">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {t('cf.modelRoster.close')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || pending.length === 0}
            onClick={() => void run()}
          >
            {pending.length > 0
              ? fill(t('cf.modelRoster.applyN'), { n: String(pending.length) })
              : t('cf.modelRoster.apply')}
          </button>
        </div>
      </footer>
    </Modal>
  )
}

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
 * ## 高度口径（2026-12 定稿，别退化）
 *
 * 对话框开在遮罩的 `align-items:center` 里，卡片高度一变整块上下移动。所以：
 * - 卡片高度 = 各块之和，上限 `max-height: min(560px, 82vh)`（与设置弹窗 `.cf-modal` 同口径）。
 * - 表格区高度按**当前可见行数**（`--mr-rows`）算：行少只露几行、下面不留空段（不要空框）；
 *   行多到上限后由 `flex: 0 1 auto` 压短，只在表格内部滚。
 * - 同一组可见行内，勾选行 / 授权开关 / 结果摘要出现都不改卡片高度：行高恒定（36 + 1 边框），
 *   状态内联在行里（不占额外一行），授权那句说明内联在说明后（不另起一行）。
 * - 滚动条槽常驻（`overflow-y: scroll` + `scrollbar-gutter: stable`）：不然开关一次滚动条，
 *   表格宽 739↔731 每列抖 4px，所有模型名重新省略一遍。
 * - 切筛选会改可见行数 → 卡片随之改高（用户已明确接受：不要空框优先于外框不动）。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { TriangleAlert, Check, CheckCircle2 } from 'lucide-react'
import { Modal } from '../components/Modal'
import { useToast } from '../components/ToastProvider'
import { Select, type SelectEntry } from '../components/Select'
import { useI18n } from '../i18n/i18n'
import { useModels } from '../store/models'
import { useExtensions } from '../store/extensions'
import { useChatActions, useChatState } from '../store/chat'
import type { BlockedProviderRef, BrokenRef } from '../store/modelSwap'
import type { Persona } from '../mock/extensions'
import { loadBlockedProviders } from '../store/modelSwap'
import { Avatar, fill, Toggle } from './shell-common'
import { memberPersona } from './MemberBar'
import { openModelSettings } from './modelSettingsBus'
import { useMemberModelAutonomy } from './member-model-autonomy'
import './model-roster.css'

/** 一行：一个可换模型的对象（主对话，或一位成员）。 */
interface RosterRow {
  /** 会话 id（主对话就是 mainId）。 */
  id: string
  name: string
  /** 成员职责 / 主对话写「主对话」。 */
  role: string
  /** 会话自己存的模型引用；空串 = 跟随全局默认。 */
  modelRef: string
  /** 运行中：本轮已启动，模型要等这轮结束再换。 */
  running: boolean
  /** 角色头像的身份（成员走 `memberPersona`，主对话按 `session.personaId` 找）；找不到就是 undefined。 */
  persona?: Persona
}

/** 逐行结果。三态对应三种真实结局，没有第四种（见文件头：没有「按引用匹配」这一步）。 */
type RowResult = { type: 'changed' | 'failed' | 'unchanged'; note?: string }

export function ModelRosterDialog({
  mainId,
  preset,
  onClose
}: {
  /** 范围：这个主对话 + 它名下未移除的成员。 */
  mainId: string
  /**
   * 预选哪一行：
   * - `invalid`：从红色失效贴片进来 → 勾上所有失效对象（用户此刻要处理的就是它们）；
   * - `null`：从常规模型菜单进来 → **不预选**（用户没指定目标前，什么都不勾）。
   */
  preset: 'invalid' | null
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { allSessions, brokenModels, sessionStates } = useChatState()
  const { scanModelSwapState } = useChatActions()
  const { providers, activeModel } = useModels()
  const { personas } = useExtensions()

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
    // 主对话的头像 / 名字都用它所属的角色（`session.personaId`，与 ChatFirstShell / Rail 取主对话 owner 的写法一致）。
    // 模型总览列的是「对象」= 角色：主对话也写角色名（如 Deva），不用会话标题。
    const owner = personas.find((p) => p.id === main?.personaId)
    const out: RosterRow[] = [
      {
        id: mainId,
        // 角色已被删、找不到 persona 时退回会话标题，再退到通用「对象」占位。
        name: owner?.name || main?.title || t('cf.modelRoster.colObject'),
        role: t('cf.modelRoster.mainRole'),
        modelRef: main?.model ?? '',
        running: sessionStates[mainId]?.streaming === true,
        persona: owner
      }
    ]
    for (const m of main?.members ?? []) {
      if (m.removed) continue
      const sub = allSessions.find((s) => s.id === m.sessionId)
      out.push({
        id: m.sessionId,
        name: m.name,
        role: m.duty || t('cf.modelRoster.colObject'),
        modelRef: sub?.model ?? '',
        running: sessionStates[m.sessionId]?.streaming === true,
        // 成员头像的身份与成员条（MemberBar）同一取法：用户 @ 的角色用它本身；否则按成员会话 id 生成、父角色当底。
        persona: memberPersona(m, personas, owner)
      })
    }
    return out
  }, [allSessions, mainId, sessionStates, t, personas])

  // 预选只在「从失效贴片进来」时做一次（`preset: 'invalid'`）：勾上所有失效对象。
  // 常规入口（`preset: null`）**不预选任何行** —— 一点进去就默认勾中当前对象，用户会觉得
  // 「我没让你选它」。此后用户怎么勾都别再被覆盖（`presetApplied`）；依赖 rows 是因为首帧
  // allSessions 可能还没到。
  useEffect(() => {
    if (preset !== 'invalid' || presetApplied.current || rows.length === 0) return
    // 失效结论也要等：scan 没回来就预选不到失效行，用户会以为「它没发现」。
    if (scanning) return
    presetApplied.current = true
    setSelected(new Set(rows.filter((r) => brokenBy.has(r.id)).map((r) => r.id)))
  }, [rows, preset, brokenBy, scanning])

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
  /** 模型格的悬浮提示：服务商名 + 跟随默认时实际用的模型（原来这两样是列里的小字副行）。 */
  const providerOf = (ref: string): string => {
    if (!ref) return defaultName ? fill(t('cf.modelRoster.followDefaultActual'), { model: defaultName }) : ''
    const pid = ref.slice(0, Math.max(0, ref.indexOf(':')))
    return providers.find((p) => p.id === pid)?.name ?? ''
  }

  const visible = rows.filter((r) => filter === 'all' || brokenBy.has(r.id))
  const selectable = visible.filter((r) => !r.running)

  /*
   * 列表底部渐隐只在「真的溢出、且还没滚到底」时出现。
   *
   * 为什么必须按状态开关：`.mr__scroll::after` 是吸底伪元素，**始终占位**。行数在一屏内时
   * （6 位成员 = 6×36 + 表头 28 = 244，列表高 6×37 + 28 = 250）它照样盖住下缘 12px——
   * 最后一行下拉框的底边与圆角正好落在其中，浅色下像缺一条线、深色下像整行发雾。
   * 旧判据只断言了容器高度与圆角，没有断言「最后一行有没有被遮罩盖住」，所以放过了它。
   * 滚到底要收起渐隐，否则被压住的仍是最后一行（看板列滚动 `.bd__colbody__scroller`
   * 的 `data-at-bottom` 就是同一套判据，别另造一套）。
   */
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [scrollState, setScrollState] = useState<{ over: boolean; atEnd: boolean }>({ over: false, atEnd: true })
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const sync = (): void => {
      const over = el.scrollHeight - el.clientHeight > 1
      const atEnd = !over || el.scrollTop + el.clientHeight >= el.scrollHeight - 1
      setScrollState((prev) => (prev.over === over && prev.atEnd === atEnd ? prev : { over, atEnd }))
    }
    sync()
    const onScroll = (): void => sync()
    el.addEventListener('scroll', onScroll, { passive: true })
    /* 三处会变，缺一个渐隐就停在旧判断上：① 筛选/成员数改列表高度；② 窗口缩放改卡片可用高；
       ③ 行内文字换行改内容高度（内容盒本身不变，ResizeObserver 收不到，所以也观察表格）。 */
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    const table = el.querySelector('.mr__table')
    if (table) ro.observe(table)
    window.addEventListener('resize', onScroll)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
      window.removeEventListener('resize', onScroll)
    }
  }, [visible.length, rows.length])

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
    // 外框向设置弹窗 `.cf-modal` 看齐：宽 720（设置同款）、`max-height: min(560px, 82vh)`（设置同款）。
    // 头部复用 `.cf-modal__head` / `.cf-modal__title` / `.cf-modal__close`（✕ 图标式关闭），不再自造 `mr__head`。
    <Modal open onClose={() => !busy && onClose()} width={720} labelledBy="mr__title" className="mr__card">
      <div className="cf-modal__head">
        <span id="mr__title" className="cf-modal__title">
          {t('cf.modelRoster.title')}
        </span>
        {/* 范围说明按设置弹窗「标题 + 简介」的节奏：标题同一行接在右侧，弱色小字、单行省略。
            单独成一块会白吃一行高；它是定语不是正文（`.cf-pane__desc` 那类说明在这里没有面包屑层级可依）。 */}
        <p className="mr__note" title={t('cf.modelRoster.scopeNote')}>
          {t('cf.modelRoster.scopeNote')}
        </p>
        <button
          type="button"
          className="cf-modal__close"
          title={t('common.close')}
          aria-label={t('common.close')}
          onClick={onClose}
          disabled={busy}
        >
          ✕
        </button>
      </div>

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

        {/* 表格区高度按**实际露出的行数**（`visible.length`）给：2 行就只露 2 行，不留空段。
            切筛选行数变 → 卡片跟着改高（用户已明确「不要空框」，不为了不抖动留白）；
            上限仍由卡片 `max-height`（min(560px, 82vh)）兜住：行多到超过上限时，
            这里靠 `flex: 0 1 auto` 被压短，多出的行在容器里滚。空筛选（0 行）时
            走 `is-empty`：高度交给里面的空态块，不按行高算（否则图标与说明会被裁）。
            `is-scrollable` / `is-at-end` 只控制底部渐隐，见上方 `scrollState` 那段说明。 */}
        <div
          ref={scrollRef}
          className={`mr__scroll${visible.length === 0 ? ' is-empty' : ''}${scrollState.over ? ' is-scrollable' : ''}${
            scrollState.atEnd ? ' is-at-end' : ''
          }`}
          style={{ ['--mr-rows' as string]: String(Math.max(1, visible.length)) }}
        >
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
                  {/* 空筛选：整格交给 `.cf-empty`（产品既有空态块），行高交给它自己撑，
                      不要再套一行 36px 的固定高——那会把图标和说明裁掉。 */}
                  <td colSpan={4} className="mr__empty">
                    <div className="cf-empty">
                      <span className="cf-empty__icon" aria-hidden="true">
                        <CheckCircle2 size={20} />
                      </span>
                      <div>{t('cf.modelRoster.emptyInvalid')}</div>
                      <button type="button" className="cf-empty__action" onClick={() => setFilter('all')}>
                        {t('cf.modelRoster.viewAll')}
                      </button>
                    </div>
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
                        <div className="mr__object" title={r.role ? `${r.name} · ${r.role}` : r.name}>
                          {/* 角色头像走全应用统一组件（成员条同款 18px compact）；无 persona 时是空占位圈。 */}
                          <Avatar persona={r.persona} size={18} plain />
                          <span className="mr__name">{r.name}</span>
                        </div>
                      </td>
                      <td>
                        {/* 窄窗用这个标签（列头在窄窗不显示），宽窗隐藏。 */}
                        <span className="mr__collabel">{t('cf.modelRoster.colCurrent')}</span>
                        {/* 一行式：模型名 + 紧接其后的失效 / 运行中小标（同一行，不另起副行）。
                            服务商名与「实际使用 X」这类副行小字砍掉，改放 title。 */}
                        <div
                          className="mr__model"
                          title={[nameOf(r.modelRef), providerOf(r.modelRef)].filter(Boolean).join(' · ')}
                        >
                          <span className="mr__modelname">{nameOf(r.modelRef)}</span>
                          {kind ? (
                            /* 行内只放短标签（整句 26 个字塞进 11px 的小字里，宽窗也只剩省略号，窄窗更读不出）；
                               完整句子走 title —— 它指向具体动作，不能省。 */
                            <span className="mr__status is-invalid" title={t(`cf.modelSwap.kind.${kind}`)}>
                              <TriangleAlert size={11} aria-hidden />
                              <span className="mr__statustext">{t(`cf.modelRoster.kindShort.${kind}`)}</span>
                            </span>
                          ) : r.running ? (
                            /* 只留「运行中」；「结束后可更换」挪进 title。 */
                            <span className="mr__status is-running" title={t('cf.modelRoster.runningTitle')}>
                              {t('cf.modelRoster.running')}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="mr__targetcol">
                        {/* 窄窗的列标签 + 下拉 + 行内状态同一行（flex）；宽窗标签隐藏。 */}
                        <div className="mr__target">
                          <span className="mr__collabel">{t('cf.modelRoster.colTarget')}</span>
                          {/* 运行中 / 正在应用 / 一个候选都没有时**不给下拉**：`Select` 的触发框没有
                              disabled 档，塞一个点得开却什么都选不了的框比一段静态文字更糟。
                              静态框与下拉同高（见 css），否则这一行的行高会随状态变。 */}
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
                          {/* 行内状态（待应用 / 已更换 / 失败 / 运行中说明）按需出现、不常驻空位：
                              出现时与列出在同一行、占右侧不换行，因此不会把行撑高。 */}
                          {res ? (
                            <span
                              className={`mr__slot is-${res.type}`}
                              title={
                                res.type === 'failed'
                                  ? t('cf.modelRoster.resultFailed')
                                  : undefined
                              }
                            >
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
                            </span>
                          ) : target && target !== r.modelRef ? (
                            <span className="mr__slot is-pending">
                              <span className="mr__slottext">{t('cf.modelRoster.pendingApply')}</span>
                            </span>
                          ) : r.running ? (
                            <span className="mr__slot" title={t('cf.modelRoster.runningTitle')}>
                              <span className="mr__slottext">{t('cf.modelRoster.runningNote')}</span>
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
          结构直接复用设置弹窗的 `.cf-set` / `.cf-set__row`：一行「标题 + 说明（hint 小字）」、开关居右。
          「关掉不回滚」这句只在开时出现，且**接在说明同一行**（不另起一行）：另起一行会把这一块撑高
          18px、卡片在遮罩居中会整体上移 9px，开关一拨就跳。关时不渲染、不占位（不留空框）。 */}
      <section className="cf-set mr__autonomy">
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('cf.modelRoster.autonomyTitle')}
            <span className="cf-set__hint">
              {t('cf.modelRoster.autonomyDesc')}
              {autonomy.on && (
                <>
                  {' '}
                  <span className="mr__autonomynote" title={t('cf.modelRoster.autonomyOffNote')}>
                    {t('cf.modelRoster.autonomyOffNote')}
                  </span>
                </>
              )}
            </span>
          </span>
          <Toggle
            on={autonomy.on}
            disabled={autonomy.busy}
            onChange={() => {
              // 切授权走真实 IPC：只有主进程回 ok 才翻转显示（hook 内部处理），失败保留原值并弹已有 toast。
              void autonomy.set(!autonomy.on).then((ok) => {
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
      </section>

      {/* 页脚：左边是「会怎么处理」或「刚才处理了什么」，右边是动作。
          结果是**替换**这里的那行状态，不是另外插一条横幅 —— 横幅会把授权块与页脚一起往下顶。 */}
      <footer className="mr__foot">
        <div className="mr__footstatus">
          <span className={`mr__footsum${hasFailed ? ' is-warn' : ''}`} role="status" aria-live="polite">
            {summary ? (
              <>
                {hasFailed && <TriangleAlert size={12} aria-hidden />}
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

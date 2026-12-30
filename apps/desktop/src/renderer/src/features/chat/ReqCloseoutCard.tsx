import { useEffect, useState } from 'react'
import {
  TriangleAlert,
  Check,
  ClipboardCheck,
  Loader2,
  Plus,
  Sparkles,
  X,
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { useDialog } from '../../components/DialogProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import { PendingCardHead, fillVars, reqErrorKey, useDoubt, DoubtNote, DoubtFoot, DoubtButton } from './req-cards-shared'

/**
 * 结项四组的分区定义（`ReqCloseoutCard` 与卡详情「结项」只读页签 `BoardCloseoutPanel` 共用语义）。
 * 字段名必须与协议和主进程写入的形状逐字对齐（`stable1/stable2/improve1/improve2`）——
 * `reqcloseout.groups`（会话内确认入库）与结项屏写入用的是同一套四组键。
 *
 * 为什么不从 `redesign/` import 那份：`features/` 从不 import `redesign/`（依赖方向硬线）。
 * 就地写一份四行常量，不算「另造一套实现」。词条复用 `cf.board.closeoutStable1..2` 与 `improve1..2` 系列。
 */
type GroupField = 'stable1' | 'stable2' | 'improve1' | 'improve2'
const GROUPS: { field: GroupField; title: string; guide: string }[] = [
  { field: 'stable1', title: 'cf.board.closeoutStable1', guide: 'cf.board.closeoutStable1Guide' },
  { field: 'stable2', title: 'cf.board.closeoutStable2', guide: 'cf.board.closeoutStable2Guide' },
  { field: 'improve1', title: 'cf.board.closeoutImprove1', guide: 'cf.board.closeoutImprove1Guide' },
  { field: 'improve2', title: 'cf.board.closeoutImprove2', guide: 'cf.board.closeoutImprove2Guide' }
]

/* ─────────────────────── G. 结项提议卡（内嵌） ─────────────────────── */

/**
 * G. 结项提议卡：结项的过程放在会话里（不再有独立的结项屏）。
 *
 * ## 与卡详情「结项」页签的关系
 *
 * 卡详情里「结项」只读页签（`redesign/BoardCloseoutPanel`）展示**已经结项**的结果；
 * 本卡是**结项的过程**：AI 分析这张卡的留痕后给出四组候选（`stable1 / stable2 / improve1 / improve2`，
 * 与 `redesign` 那份同字段同顺序），用户逐条编辑 / 删除 / 添加，确认后写入。
 * 卡壳 / 卡头 / 键值行 / 底栏沿用 `.autotaskcard*` 骨架；四组候选区是本卡专属结构
 * （见 req-card.css 的 `.reqcard__co*`）——整屏那套 `.bd__co-*` 属于 `redesign/`，`features/` 不能反向 import。
 *
 * ## 三态（由会话流给出，靠 mock / 主进程造）
 *
 *  · **分析中**：四组皆空、无 `error`、用户未手动动过 —— 转圈 + 「正在分析这张卡的留痕…」；
 *  · **有候选**：四组填好 —— 直接编辑；
 *  · **降级手填**：四组皆空、有 `error` —— 顶部一行橙字提示「AI 没分析成功，请手填」。
 *
 * 判定顺序很重要：先判「有内容 / 有 error」，**全空、无 error、且用户没手动动过，才当分析中**——否则
 * 降级态（也是全空）会被误判成一直在转圈；用户把四组手动删空也不该误入「分析中」（否则底栏整块消失、
 * 无出路），靠 `touched` 标记区分（见 `analyzing` 处注释）。
 *
 * ## 处置（真 IPC）
 *
 *  · `确认入库` → `resolveReq(block.id, 'closeout', { groups: 当前编辑后的四组 })`；
 *  · `取消` → `resolveReq(block.id, 'cancel')`；
 *  · `重新分析` → 先弹确认框（会覆盖当前候选），确认后 `resolveReq(block.id, 'reanalyze')`；
 *    主进程把本卡在同一 `toolUseId` 上打回「分析中」（四组清空、清 error）并让本会话重跑，
 *    新结果回填到**同一块**（不新建卡）。成功后 store 按回执 `pending` 与后续广播重建。
 * 成功后 store 按回执 `status`（done / held）把本块收成终态。
 */
export function ReqCloseoutCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqcloseout' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()
  const { resolveReq } = useChatActions()
  /**
   * 终态：**由 `block.status` 派生**（后端回执 / 重开重建都在那里，见 B/F 卡同处注释）。
   * `stale` 与「取消」共用 `held` 外观，但文案分开（过期要说清「没入库」）。
   */
  const status: 'pending' | 'done' | 'held' | 'stale' =
    block.status === 'done' ? 'done' : block.status === 'held' ? 'held' : block.status === 'stale' ? 'stale' : 'pending'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /** 「有疑问」(#240)：点它不结案，露出可选输入 +「发给我」，把这张卡当上下文发回 AI 让它反问。 */
  const doubt = useDoubt(block.id)
  /** 详情默认收起（#50 第二步）：默认只露「一句话摘要 + 底栏按钮」，四组候选表单收进展开态。 */
  const [detailOpen, setDetailOpen] = useState(false)
  /**
   * 四组候选 → 可编辑行的种子。抽成具名函数是为了让「初值」与「block.groups 变化后重 seed」共用同一套规则：
   * `rows[i]` 是这一组的文本数组；空串代表「刚加的空条目」。
   * 降级态（`error` 有值）每组预置一条空行，用户可直接填、不用先点「添加」。
   */
  const seedRowsFrom = (groups: typeof block.groups, error?: string): Record<GroupField, string[]> => {
    const seed = (arr: string[]): string[] => (error && arr.length === 0 ? [''] : arr)
    return {
      stable1: seed(groups.stable1),
      stable2: seed(groups.stable2),
      improve1: seed(groups.improve1),
      improve2: seed(groups.improve2)
    }
  }
  const [rows, setRows] = useState<Record<GroupField, string[]>>(() => seedRowsFrom(block.groups, block.error))
  /**
   * 用户是否**手动动过**四组（改/删/加）。用来区分「数据恰好全空」的两种来源：
   *  · 真的在等 AI 分析（未动过，应显示转圈）；
   *  · 用户自己把最后一条删空（动过）。
   * 不加这个标记的话，用户把四组删光 → `allEmpty` 变 true → 卡被误判成「正在分析…」永久转圈，
   * 且底栏三颗按钮整块不渲染，无出路。**`reanalyze` 打回 pending 是新一轮分析，随 `block.groups`
   * 重 seed 时一并重置**（见下面 effect）。
   */
  const [touched, setTouched] = useState(false)
  /**
   * **必须跟随 `block.groups` 重 seed**：本卡「重新分析」时后端在同一 `toolUseId` 上把四组清空、清 error
   * 并广播 `card_resolved: pending`，store 会换掉 `block.groups` 引用。若 `rows` 只在挂载时 seed 一次，
   * 就会一直停在旧内容 → `allEmpty` 恒 false → 「分析中」态压根显示不出来、新结果也回填不进来。
   * 依赖是 `block.groups`（引用）与 `block.error`，store 每次都换新对象，故能可靠触发。
   * 同时重置 `touched`：这是新一批内容（重新分析打回 or 回填），用户此前的手动编辑不再适用。
   */
  useEffect(() => {
    setRows(seedRowsFrom(block.groups, block.error))
    setTouched(false)
  }, [block.groups, block.error])

  /**
   * 三态判定：整组是否全空 + 有没有 error + 用户是否动过。
   *  · `allEmpty`：四组合计没有任何非空文本；
   *  · `hasError`：降级 / 过期。
   * 分析中 = `allEmpty && !hasError && !touched`（用户手动删空时不算，底栏保留）。
   */
  const groupKeys = GROUPS.map((g) => g.field)
  /** 四组非空候选总数：压扁态那一行摘要里的「共 N 条候选」。 */
  const totalItems = groupKeys.reduce((sum, k) => sum + rows[k].filter((s) => s.trim()).length, 0)
  const allEmpty = groupKeys.every((k) => rows[k].every((s) => !s.trim()))
  const hasError = Boolean(block.error)
  const analyzing = allEmpty && !hasError && status === 'pending' && !touched

  /** 改某组某条。 */
  const editRow = (field: GroupField, idx: number, text: string): void => {
    setTouched(true)
    setRows((prev) => ({ ...prev, [field]: prev[field].map((s, i) => (i === idx ? text : s)) }))
  }
  /** 删某组某条。 */
  const removeRow = (field: GroupField, idx: number): void => {
    setTouched(true)
    setRows((prev) => ({ ...prev, [field]: prev[field].filter((_, i) => i !== idx) }))
  }
  /** 某组加一条空行（降级态额外给 `addRow` 的入口）。 */
  const addRow = (field: GroupField): void => {
    setTouched(true)
    setRows((prev) => ({ ...prev, [field]: [...prev[field], ''] }))
  }

  /**
   * 「重新分析」：让本会话 AI 就地重跑四组候选（同一 `toolUseId` 原地重算，不新建卡、不写板）。
   *
   * 契约（主进程 `req-resolve.ts` 的 `reanalyzeCloseout`）：调 `resolveReq(block.id, 'reanalyze')`，
   * **不传 payload**；回执 `{ ok:true, status:'pending' }` = 成功（卡被打回「分析中」：四组清空、error 清掉）。
   * 原地换内容会覆盖用户已编辑的四组，所以**无条件先弹确认框**；取消则什么都不做。
   * 失败按 `error` 给具体提示（`closed`/`discarded`/`not-building` 后端带人话 message，直接用）。
   * 连点对 pending 是幂等的（主进程 `entry.status === 'pending' && decision === 'reanalyze'` 放行），安全。
   */
  const reanalyze = async (): Promise<void> => {
    if (busy) return
    const ok = await dialog.confirm({
      title: t('cf.board.closeoutReanalyzeConfirmTitle'),
      message: t('cf.board.closeoutReanalyzeConfirmBody'),
      confirmText: t('cf.board.closeoutReanalyze'),
      variant: 'danger'
    })
    if (!ok) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, 'reanalyze')
    setBusy(false)
    if (res.ok) return // 卡由 store 按回执 pending 与后续广播重建为「分析中」，本端不臆造
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /**
   * 处置：把当前编辑后的四组（去空行、trim）交给 `chat:resolve-req`。
   * · `closeout`：确认入库，带 `payload.groups`；
   * · `cancel`：取消（不带 payload）。
   * 成功后 store 按回执 `status` 把本块收成 done / held；失败按 `error` 给具体提示并保持可重试。
   */
  const decide = async (decision: 'closeout' | 'cancel'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const payload =
      decision === 'closeout'
        ? {
            groups: Object.fromEntries(
              groupKeys.map((k) => [k, rows[k].map((s) => s.trim()).filter((s) => s.length > 0)])
            )
          }
        : undefined
    const res = await resolveReq(block.id, decision, payload)
    setBusy(false)
    if (res.ok) {
      toast.show({
        variant: 'success',
        message: t(decision === 'closeout' ? 'cf.board.closeoutDone' : 'cf.board.closeoutCardCanceled')
      })
      return
    }
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /* ── 终态：确认入库后（done）／取消或过期后（held）── 与 B/C/D/F 同构。 */
  if (status === 'held' || status === 'stale') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <ClipboardCheck size={16} />
        </span>
        <span className="autotaskcard__done-text">{t('cf.board.closeoutCardCanceled')}</span>
      </div>
    )
  }
  if (status === 'done') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <div className="autotaskcard__chead">
          <ClipboardCheck size={15} />
          <span className="autotaskcard__kind">{t('cf.board.closeoutCardKind')}</span>
          <span className="autotaskcard__ctitle">
            #{block.seq} {block.title}
          </span>
          <span className="autotaskcard__headacts">
            <span className="autotaskcard__ok" title={t('cf.board.closeoutDone')} aria-label={t('cf.board.closeoutDone')}>
              <Check size={15} />
            </span>
          </span>
        </div>
      </div>
    )
  }

  /* ── 分析中 ── */
  if (analyzing) {
    const steps = ['cf.board.closeoutAnalyzeStep1', 'cf.board.closeoutAnalyzeStep2', 'cf.board.closeoutAnalyzeStep3']
    return (
      <div className="autotaskcard autotaskcard--card">
        <div className="autotaskcard__chead">
          <ClipboardCheck size={15} />
          <span className="autotaskcard__kind">{t('cf.board.closeoutCardKind')}</span>
          <span className="autotaskcard__ctitle">
            #{block.seq} {block.title}
          </span>
        </div>
        <div className="reqcard__co-analyze">
          <Loader2 size={20} className="cf-spin" />
          <p className="reqcard__co-analyzetitle">{t('cf.board.closeoutAnalyzing')}</p>
          <ul className="reqcard__co-steps">
            {steps.map((k) => (
              <li key={k} className="reqcard__co-step">
                <span className="reqcard__co-stepdot" />
                {t(k)}
              </li>
            ))}
          </ul>
        </div>
      </div>
    )
  }

  /* ── 候选态 / 降级手填态（共用同一套表单；降级多一行橙字提示 + 每组预置一条空行）── */
  return (
    <div className="autotaskcard autotaskcard--card">
      <PendingCardHead
        icon={<ClipboardCheck size={15} />}
        kindLabel={t('cf.board.closeoutCardKind')}
        title={
          <>
            #{block.seq} {block.title}
          </>
        }
        detailOpen={detailOpen}
        onToggle={() => setDetailOpen((v) => !v)}
      />

      {/* 默认压扁：一句话摘要；降级手填态把橙字提示留在摘要位置。四组表单收进展开态。 */}
      {hasError ? (
        <div className="cf-setrow__note--warn reqcard__co-degraded">
          <TriangleAlert size={12} />
          <span>{t('cf.board.closeoutCardDegradedHint')}</span>
        </div>
      ) : (
        <p className="reqcard__cosummary">{fillVars(t('cf.board.closeoutSummary'), { n: String(totalItems) })}</p>
      )}

      <div className="reqcard__detail" hidden={!detailOpen}>
      <div className="reqcard__co-body">
        {/* 降级提示：AI 没分析成功，四组空、要手填。一行橙字（复用 .cf-setrow__note--warn 的风险提示样式）。 */}
        {/* 四组分区：标题（复用结项屏词条 title/guide）+ 条目列表 + 添加。 */}
        {GROUPS.map((g) => {
          const list = rows[g.field]
          /* 降级态下每组即使全空也给一条空行入口（初值已含 ['']），候选态空组则显示一行灰字提示。 */
          const showEmptyNote = !hasError && list.every((s) => !s.trim())
          return (
            <section key={g.field} className="reqcard__co-group">
              <div className="reqcard__co-grouphd">
                <h3 className="reqcard__co-legend">{t(g.title)}</h3>
              </div>
              <p className="reqcard__co-guide">{t(g.guide)}</p>
              <ul className="reqcard__co-cands">
                {list.map((text, idx) => (
                  <li key={idx} className="reqcard__co-cand">
                    <textarea
                      className="cf-textarea reqcard__co-edit"
                      value={text}
                      placeholder={t('cf.board.closeoutManualPh')}
                      onChange={(e) => editRow(g.field, idx, e.target.value)}
                    />
                    <button
                      type="button"
                      className="reqcard__co-del"
                      aria-label={t('cf.board.closeoutDeleteItem')}
                      title={t('cf.board.closeoutDeleteItem')}
                      onClick={() => removeRow(g.field, idx)}
                    >
                      <X size={14} />
                    </button>
                  </li>
                ))}
              </ul>
              {showEmptyNote && <p className="reqcard__co-empty">{t('cf.board.closeoutEmptyGroup')}</p>}
              <button
                type="button"
                className="btn btn--sm btn--ghost reqcard__co-add"
                onClick={() => addRow(g.field)}
              >
                <Plus size={14} />
                {t('cf.board.closeoutCardAdd')}
              </button>
            </section>
          )
        })}
      </div>
      </div>

      {err && <p className="reqcard__hint">{err}</p>}
      {doubt.opening && <DoubtNote note={doubt.note} onChange={doubt.setNote} />}

      {/* 底栏：重新分析（确认后真跑，busy 期间禁用）/ 取消 / 有疑问 / 确认入库（唯一 primary）。 */}
      <div className="autotaskcard__cfoot reqcard__co-foot">
        {doubt.opening ? (
          <DoubtFoot busy={doubt.busy} onCancel={doubt.cancel} onSend={doubt.send} />
        ) : (
          <>
            <button
              type="button"
              className="btn btn--sm btn--ghost reqcard__co-reanalyze"
              disabled={busy}
              onClick={() => void reanalyze()}
            >
              <Sparkles size={13} /> {t('cf.board.closeoutReanalyze')}
            </button>
            <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void decide('cancel')}>
              {t('cf.board.closeoutCancel')}
            </button>
            <DoubtButton busy={busy} onClick={doubt.open} />
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() => void decide('closeout')}
            >
              <Check size={13} /> {t('cf.board.closeoutConfirm')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * `RequirementCards` 里多张卡共用的小件：占位替换、失败文案查表、处置骨架 hook、
 * 待确认卡底栏、B/C 终态卡头与元信息行。
 *
 * 单独一个文件是为了让每张卡一个文件之后，这些小件不出现「谁先谁后」的循环 import ——
 * B（建卡）、C（草稿转正）都用到终态卡头，哪个文件持有它都会让另一个反向依赖。
 */

import { useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatActions, useChatActions } from '../../store/chat'
import type { ReqDecision } from '../../../../shared/chat-protocol'

/**
 * 待确认卡的「展开 / 收起详情」按钮（#50 第二步：压扁待确认卡的默认高度）。
 *
 * 默认只露「一句话结论 + 底栏按钮」，完整字段 / 依据 / 被否方案收进展开态。
 * 几张待确认卡都用这一颗，不各自造一套折叠控件；形态同聚合卡卡头那颗
 * （`.btn btn--ghost btn--sm` + 旋转箭头）。放在 `headacts` 里，不占卡面新行。
 */
export function PendingDetailToggle({
  open,
  onToggle
}: {
  open: boolean
  onToggle: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <button
      type="button"
      className="btn btn--ghost btn--sm autotaskcard__headact reqcard__detailtoggle"
      aria-expanded={open}
      onClick={onToggle}
    >
      <ChevronDown size={13} className={`reqcard__dtchev${open ? ' is-open' : ''}`} aria-hidden />
      {open ? t('cf.board.hideDetails') : t('cf.board.showDetails')}
    </button>
  )
}

/**
 * 待确认卡的共用卡头：图标 + 类型词 + 标题 + 头部位（默认一颗「展开 / 收起详情」）。
 *
 * DOM 结构与类名与原来各卡手写的那一段逐字一致（`.autotaskcard__chead` / `__kind` / `__ctitle` /
 * `__headacts`），只是把重复的 JSX 收到一处；`extraActs` 给头部还有别的动作的卡用
 * （C 卡的草稿徽标、D 卡的「编辑」按钮），排在详情按钮之前。
 */
export function PendingCardHead({
  icon,
  kindLabel,
  title,
  detailOpen,
  onToggle,
  extraActs
}: {
  icon: React.ReactNode
  kindLabel: React.ReactNode
  title: React.ReactNode
  detailOpen: boolean
  onToggle: () => void
  extraActs?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="autotaskcard__chead">
      {icon}
      <span className="autotaskcard__kind">{kindLabel}</span>
      <span className="autotaskcard__ctitle">{title}</span>
      <span className="autotaskcard__headacts">
        {extraActs}
        <PendingDetailToggle open={detailOpen} onToggle={onToggle} />
      </span>
    </div>
  )
}

/**
 * 文案占位替换：`{name}` → vars.name（同一占位可出现多次）。
 *
 * 为什么不在 `features/` 里 import `redesign/shell-common` 的 `fill`：`features/` **从不** import
 * `redesign/`（本仓依赖方向硬线，见 `features/AGENTS.md`）。就地写一份（同目录
 * `DispatchRequestCard.tsx` 也有同做法的先例）。
 */
export function fillVars(s: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s)
}

/** `{to}` → 列名（`fillVars` 的单占位用法）。 */
export function fillTo(s: string, to: string): string {
  return fillVars(s, { to })
}

/**
 * `chat:resolve-req` 的失败原因 → 给人看的一句话（i18n 键）。
 *
 * **每种 error 都有对应文案**（用户要求：不许一律「操作失败」）。后端那个英文码
 * （`no-session` / `no-proposal` / `locked` / `bad-action` / `invalid` / `stale` /
 * `write-failed` / `forbidden` / `not-found`）不进界面，只作查表用。
 *
 * `stale` 例外：后端 `message` 里已经写好了人话（含命中卡号、当前列），**优先用它**，
 * 这里的 `errStale` 只是它没给 message 时的兜底。
 */
export function reqErrorKey(error: string | undefined): string {
  switch (error) {
    case 'stale':
      return 'cf.board.errStale'
    case 'locked':
      return 'cf.board.errLocked'
    case 'no-proposal':
      return 'cf.board.errNoProposal'
    case 'write-failed':
      return 'cf.board.errWriteFailed'
    case 'bad-action':
      return 'cf.board.errBadAction'
    case 'invalid':
      return 'cf.board.errInvalid'
    case 'not-found':
      return 'cf.board.errNotFound'
    case 'forbidden':
      return 'cf.board.errForbidden'
    case 'no-session':
      return 'cf.board.errNoSession'
    default:
      return 'cf.board.errUnknown'
  }
}

/**
 * 请求卡边车状态 → 卡片自己的终态：`accepted` / `rejected` 原样收下，其余（含缺失）都算待确认。
 *
 * 终态由 `block.status` 派生、不在本地另存一份，这几张卡都按同一口径收；H 卡的 `stale`
 * 不在这个函数里，由调用方先判。
 */
export function reqTerminalStatus(status: string | undefined): 'pending' | 'accepted' | 'rejected' {
  return status === 'accepted' ? 'accepted' : status === 'rejected' ? 'rejected' : 'pending'
}

type ReqResolvePayload = Parameters<ChatActions['resolveReq']>[2]

export interface ReqResolveOptions {
  /** 随决策交给主进程的载荷（驳回理由 / 改过的结论 / 取代标记等）；没有就不传。 */
  payload?: ReqResolvePayload
  /** 成功时弹的那句成功 toast；不给就静默收终态（取消 / 驳回这类反向动作不报成功）。 */
  successMessage?: string
}

/**
 * 待确认请求卡的共用处置骨架：防重入 → 置 busy → 调 `resolveReq` → 成功按需弹成功 toast，
 * 失败把 `res.message || t(reqErrorKey(res.error))` 同时写进就地提示与错误 toast。
 *
 * 决策 D、知识入库 H、联网调研 I 三张卡点按钮之后做的事逐字相同，只有载荷与成功提示不同；
 * 卡片各自保留 `decide` 包装，把「哪条动作算正向、弹哪句成功词」留在卡里。
 */
export function useReqResolve(blockId: string): {
  busy: boolean
  err: string | null
  resolve: (decision: ReqDecision, options?: ReqResolveOptions) => Promise<boolean>
} {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const resolve = async (decision: ReqDecision, options?: ReqResolveOptions): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    setErr(null)
    const res = await resolveReq(blockId, decision, options?.payload)
    setBusy(false)
    if (res.ok) {
      if (options?.successMessage) {
        toast.show({ variant: 'success', message: options.successMessage })
      }
      return true
    }
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
    return false
  }

  return { busy, err, resolve }
}

/**
 * H / I 两张待确认卡的同构底栏：就地失败提示 + 「取消 / 确认」两颗按钮。
 *
 * DOM 与类名与原来各卡手写的那段逐字一致（`.reqcard__hint--inset` + `.autotaskcard__cfoot` +
 * `.btn`），文案由调用方传；D 卡底栏带驳回子流程，结构不同，不归这里。
 */
export function PendingCardFoot({
  hint,
  busy,
  cancelLabel,
  confirmLabel,
  onCancel,
  onConfirm
}: {
  hint: string | null
  busy: boolean
  cancelLabel: string
  confirmLabel: string
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  return (
    <>
      {hint && <p className="reqcard__hint reqcard__hint--inset">{hint}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={onConfirm}>
          <Check size={13} /> {confirmLabel}
        </button>
      </div>
    </>
  )
}

/**
 * B（建卡）/ C（草稿转正）两张卡**转终态后**（`is-done`）的同构卡头：
 * 图标 + 类型词 + 卡名 + 对勾徽标。两处只差这四样，其余逐字相同。
 *
 * 就地抽成小件而不是复制 JSX：卡头结构一改（位次、徽标写法）就得同时改两处，
 * 漏一处就是两张终态卡长得不一样。
 */
export function DoneCardHead({
  icon,
  kindLabel,
  title,
  doneLabel
}: {
  icon: React.ReactNode
  kindLabel: string
  title: React.ReactNode
  doneLabel: string
}): React.JSX.Element {
  return (
    <div className="autotaskcard__chead">
      {icon}
      <span className="autotaskcard__kind">{kindLabel}</span>
      <span className="autotaskcard__ctitle">{title}</span>
      <span className="autotaskcard__headacts">
        <span className="autotaskcard__ok" title={doneLabel} aria-label={doneLabel}>
          <Check size={15} />
        </span>
      </span>
    </div>
  )
}

/**
 * 同上两张终态卡的**两行元信息**：第一行（类型 / 所在列）+ 认领会话。
 * 标签与值都由调用方给，因为 B 是「类型 + 类型名」、C 是「所在列 + 列名」。
 */
export function DoneCardRows({
  firstLabel,
  firstValue,
  claimLabel,
  sessionTitle,
  claimValue
}: {
  firstLabel: string
  firstValue: string
  claimLabel: string
  sessionTitle: string
  /** 第二行「认领」的值：缺省用 `sessionTitle`；C 卡 `claim===false` 时传「仅转正，未认领」覆盖。 */
  claimValue?: string
}): React.JSX.Element {
  return (
    <div className="autotaskcard__rows">
      <span className="autotaskcard__k">{firstLabel}</span>
      <span className="autotaskcard__v">{firstValue}</span>
      <span className="autotaskcard__k">{claimLabel}</span>
      <span className="autotaskcard__v">{claimValue ?? sessionTitle}</span>
    </div>
  )
}

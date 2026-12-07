/**
 * `RequirementCards` 里多张卡共用的小件：占位替换、失败文案查表、B/C 终态卡头与元信息行。
 *
 * 单独一个文件是为了让每张卡一个文件之后，这些小件不出现「谁先谁后」的循环 import ——
 * B（建卡）、C（草稿转正）都用到终态卡头，哪个文件持有它都会让另一个反向依赖。
 */

import { Check } from 'lucide-react'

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
  sessionTitle
}: {
  firstLabel: string
  firstValue: string
  claimLabel: string
  sessionTitle: string
}): React.JSX.Element {
  return (
    <div className="autotaskcard__rows">
      <span className="autotaskcard__k">{firstLabel}</span>
      <span className="autotaskcard__v">{firstValue}</span>
      <span className="autotaskcard__k">{claimLabel}</span>
      <span className="autotaskcard__v">{sessionTitle}</span>
    </div>
  )
}

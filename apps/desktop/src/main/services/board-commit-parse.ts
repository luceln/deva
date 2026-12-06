/**
 * 提交信息 → 卡号解析（#23 自动留痕）。
 *
 * 只做一件事：从一条 commit message 里认出它挂了哪几张看板卡。规则与
 * `.deva/qa/check-commit-msg.cjs`（commit-msg hook / CI 校验）**同源**——那边是 JS 重写一份
 * （hook 不能直接 require TS），改规则时**两处同步**，别只改一边。
 *
 * 为什么放 `main/services` 而不是 `shared/`：消费方只有主进程（`git.ts` 的提交回执、
 * `board-commit-capture.ts`），渲染层不 import 它——符合 `shared/AGENTS.md`
 * 「只有一个环境用就留在本环境」。
 */

/** 不要求卡号的 type（提交信息约定里的豁免集）。 */
const EXEMPT_TYPES = new Set(['chore', 'docs', 'style', 'ci', 'build', 'refactor'])

/** 取第一条非空行（提交标题）。 */
function firstLineOf(message: string): string {
  const line = String(message ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return line ?? ''
}

/**
 * 首行 type 是否属于豁免集。
 *
 * 认 `type` / `type(scope)` / `type!` / `type(scope)!` 四种前缀（破坏性变更的 `!` 也算）。
 * 认不出 type 前缀（如 `Merge branch ...`）时返回 false——由 `isExemptCommit` 里
 * 那几条 merge / revert / fixup 单独兜。
 */
export function isExemptType(message: string): boolean {
  const m = /^([a-zA-Z]+)(\([^)]*\))?!?:/.exec(firstLineOf(message))
  if (!m) return false
  return EXEMPT_TYPES.has(m[1].toLowerCase())
}

/**
 * 这条提交是否**整体豁免**（不需要卡号）。
 *
 * 四种：豁免 type、显式 `[skip-board]`、`merge` / `revert`、`fixup!` / `squash!`。
 * 任何一个成立就不校验卡号，直接算过。
 */
export function isExemptCommit(message: string): boolean {
  const msg = String(message ?? '')
  if (msg.includes('[skip-board]')) return true
  if (isExemptType(msg)) return true
  const first = firstLineOf(msg)
  if (/^(merge|revert)\b/i.test(first)) return true
  if (/^(fixup!|squash!)/i.test(first)) return true
  return false
}

/**
 * 从提交信息里抽出要关联的卡号（去重、保序）。
 *
 * **只取中文侧**：中英双语标题是 `<type>(<scope>): <中文> / <English>`，先截第一个 ` / `
 * 之前的部分再抽 `#N`。这样 `fix(board): 修 #21 / ref #999` 里的 `#999`（英文侧的 PR 引用）
 * 不会被误当成卡号——这是最容易错的一处，判据里有专门的样例钉它。
 *
 * 返回 `[]` 的四种情形：豁免 type、含 `[skip-board]`、`merge` / `revert`、
 * `fixup!` / `squash!`。其余情况若中文侧一个 `#N` 都没有，也返回 `[]`（调用方据此知道
 * 「这条提交没声明卡号」，而不是「解析失败」）。
 */
export function parseCardSeqs(message: string): number[] {
  const msg = String(message ?? '')
  if (isExemptCommit(msg)) return []
  const first = firstLineOf(msg)
  const sep = first.indexOf(' / ')
  const cn = sep >= 0 ? first.slice(0, sep) : first
  const out: number[] = []
  const re = /#(\d+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cn)) !== null) {
    const n = Number(m[1])
    if (Number.isFinite(n) && !out.includes(n)) out.push(n)
  }
  return out
}
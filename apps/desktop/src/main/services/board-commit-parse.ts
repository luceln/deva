/**
 * 提交信息 → 卡号解析（#23 自动留痕）。
 *
 * 只做一件事：从一条 commit message 里认出它挂了哪几张看板卡。规则与
 * `.deva/qa/check-commit-msg.cjs`（commit-msg hook / CI 校验）**同源**——那边是 JS 重写一份
 * （hook 阶段跑的是 node，不能 import TS，所以双写无法消除），改规则时**两处同步**；
 * 一致性由 `.deva/qa/check-commit-parse-parity.cjs` 用同一批样例逐字比对，改歪一边就红。
 *
 * 为什么放 `main/services` 而不是 `shared/`：消费方只有主进程（`git.ts` 的提交回执、
 * `board-commit-capture.ts`），渲染层不 import 它——符合 `shared/AGENTS.md`
 * 「只有一个环境用就留在本环境」。
 *
 * ## 卡号格式：`Deva-N`
 *
 * 曾经写的是 `#N`（`feat: … #21`）。**已废弃**：GitHub 会把 `#N` 当 Issue 引用自动渲染成链接，
 * 而我们这个仓库 fork 自上游，编号对不上，页面上显示成 `上游#21` —— 看着像指向上游的 Issue，
 * 实际是 Deva 自己看板的卡号。改成本仓库自有的编号体系 `Deva-21`（与 Jira / Linear 的
 * `KEY-123` 同一惯例），GitHub 不会自动链接它。
 */

/** 不要求卡号的 type（提交信息约定里的豁免集）。 */
const EXEMPT_TYPES = new Set(['chore', 'docs', 'style', 'ci', 'build', 'refactor'])

/**
 * 卡号上限（超出即视为「不是卡号」）。
 *
 * 为什么需要一个上限、又为什么是常数：不设上限时 `Deva-1234567` 这种手滑/引用也能算合规，
 * hook 就形同放行。判「这张卡真的存在」要读 `board.json`——而 **hook 阶段读不到运行时数据**
 * （主进程还没起、数据在用户主目录），所以只做**范围**校验，不做存在性校验：存在性交给
 * `board-commit-capture.ts`（那时主进程在跑，卡不存在会返回 `not-found`）。
 *
 * 取值：看板 `seq` 全局递增，当前是个位到几百的规模；99999 是留足几十倍的余量，
 * 既能挡住明显的超大号，又不会在可预见的使用周期里误伤真卡。
 */
const CARD_SEQ_MAX = 99999

/**
 * 卡号正则。
 *
 * **大小写不敏感**：规范写法是 `Deva-21`，但 `deva-21` / `DEVA-21` 是同一个意思，
 * 手打时很难保证不变成小写；把它判成「没写卡号」只会让人反复改提交信息，纠正不了什么。
 * 编号体系的大小写不是我们需要守护的东西，**格式废弃才需要**（见下面 `parseCardSeqs`）。
 *
 * 用 `\b` 收尾而不是跟在 `(\d+)` 后面：`Deva-21abc` 不算卡号（`21abc` 不是一个号）。
 * 数字后面紧接中文是合法的（`Deva-21，顺手修了缩进`），`\b` 在「数字与汉字」之间成立。
 */
const CARD_REF_RE = /\bDeva-(\d+)\b/gi

/**
 * 历史遗留的 `#N` —— **只给「解析旧提交」用，新提交一律不认**。
 *
 * 为什么要留：自动留痕有两条路，一条是 `captureCommit`（新提交落进来的那一刻），另一条是
 * 扫 `git log` 反查历史提交补挂（`board-commits.ts`）。历史提交是**改不了**的，
 * 它们写的就是 `#21`；新规则一上线就不认旧格式，等于把过去所有提交的自动留痕一刀切断。
 * 所以按**用途**分，而不是按正则容错：`parseCardSeqs`（默认，判「这条提交要不要留痕」）
 * 只认新格式，`parseLegacyCardSeqs`（读历史时用）两种都认。判据里两边都有样例钉住。
 */
const LEGACY_CARD_REF_RE = /#(\d+)/g

/** 中文输入法下常打出全角 `＃`（U+FF03）：归一成半角 `#`，否则用户写 `＃23` 会被误拒。 */
export function normalizeCardHash(text: string): string {
  return String(text ?? '').replace(/\uFF03/g, '#')
}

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
 * 中文侧：中英双语标题是 `<type>(<scope>): <中文> / <English>`，取第一个 ` / ` 之前那段。
 *
 * 为什么只取中文侧：`fix(board): 修 Deva-21 / ref #999` 里的英文侧是给人看的引用
 * （PR、上游 issue），不是卡号——这是最容易错的一处，判据里有专门的样例钉它。
 */
function chineseSide(message: string): string {
  const first = normalizeCardHash(firstLineOf(message))
  const sep = first.indexOf(' / ')
  return sep >= 0 ? first.slice(0, sep) : first
}

/** 按给定正则抽号：去重、保序，只收 `1..CARD_SEQ_MAX`（`Deva-0`、超号丢掉）。 */
function collectSeqs(text: string, re: RegExp): number[] {
  const out: number[] = []
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const n = Number(m[1])
    if (Number.isFinite(n) && n >= 1 && n <= CARD_SEQ_MAX && !out.includes(n)) out.push(n)
  }
  return out
}

/**
 * 从提交信息里抽出要关联的卡号（去重、保序）。
 *
 * **新提交只认 `Deva-N`**，`#N` 已废弃、这里**不认**——旧写法正是要消灭的东西，宽容它
 * 等于规则还是两套。要读历史提交请用 `parseLegacyCardSeqs`。
 *
 * **范围**：只收 `1..CARD_SEQ_MAX` 的号（`Deva-0`、`Deva-1234567` 丢掉，理由见 `CARD_SEQ_MAX`）。
 *
 * 返回 `[]` 的四种情形：豁免 type、含 `[skip-board]`、`merge` / `revert`、
 * `fixup!` / `squash!`。其余情况若中文侧一个合规卡号都没有，也返回 `[]`（调用方据此知道
 * 「这条提交没声明卡号」，而不是「解析失败」）。
 */
export function parseCardSeqs(message: string): number[] {
  const msg = String(message ?? '')
  if (isExemptCommit(msg)) return []
  return collectSeqs(chineseSide(msg), CARD_REF_RE)
}

/**
 * 读**历史提交**时用的宽松版：`Deva-N` 与遗留的 `#N` 都认。
 *
 * 只该被「扫 `git log` 反查补挂」这条路调用（历史提交改不了，写的就是 `#21`）。
 * 新提交的解析一律走 `parseCardSeqs`——两套规则按用途分开，别把它塞回一个带开关的正则里。
 */
export function parseLegacyCardSeqs(message: string): number[] {
  const msg = String(message ?? '')
  if (isExemptCommit(msg)) return []
  const cn = chineseSide(msg)
  const out = collectSeqs(cn, CARD_REF_RE)
  for (const n of collectSeqs(cn, LEGACY_CARD_REF_RE)) if (!out.includes(n)) out.push(n)
  return out
}
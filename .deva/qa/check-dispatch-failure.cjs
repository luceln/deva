/*
 * 派发提交失败：必须有可见反馈，且原因来自主进程（W3 审查 HIGH）。
 *
 * 审查实测的缺陷：失败分支既不消费 `r.error`、也没有任何提示，用户看到的是
 * 「点按钮 → 卡片闪一下变回可点」——跟按钮坏了没法区分。把失败分支改成回 declined，
 * 原来的判据全绿，说明这条路径**完全没有守护**。
 *
 * 本判据守两条：
 *   1. 失败分支里 `r.error` 必须被消费（不是拿个真值判断就算，要真的传给了可见提示）
 *   2. 必须有可见提示（toast 或等价的卡内文案），且不是用固定文案覆盖原始原因
 *
 * ## 这是**静态**判据（说清局限，别拿它当行为证据）
 *
 * 它读源码 + 括号配对切片，证明「那段分支里有这个调用」，**不证明运行时真的走到**。
 * 「失败时到底弹不弹 toast、弹的什么」的行为级证据在
 * `check-dispatch-card.cjs`（真 SSR 渲染，读组件产出的 DOM）、
 * `check-dispatch-hub.cjs`（真跑总线）与 `check-dispatch-offer.cjs`（真跑 offer 工具）里。
 *
 * 已知局限：断言按「切片」判定，若把回执移到切片外面，本判据可能仍绿。
 * 所以写这类断言时尽量贴着**函数体内部的唯一位置**（下面用 braceBody/arrowBody 精确取体）。
 *
 * 用法：node check-dispatch-failure.cjs
 */
const { readFileSync } = require('fs')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')
const { join, dirname } = require('path')

const here = dirname(__filename)
const R = join(here, '..', '..', 'apps/desktop/src/renderer/src')
/*
 * 读源码后**立刻剥注释**：本脚本全是 `/re/.test(源码)` 的正则断言，而说明「为什么这么写」
 * 的注释里会原样引用这些片段（`onRespond(key, null,`、`decided: 'aborted' as const` 等）。
 * 不剥注释 → 把真实调用删掉、注释留着，断言照样绿。
 */
const src = (p) => stripComments(readFileSync(join(R, p), 'utf8'))
const card = src('features/chat/DispatchRequestCard.tsx')
const store = src('store/chat.tsx')

const fails = []
/** 断言总数由 check 自己数，不手写——硬编码的「N 项」在新加断言后会骗人。 */
let total = 0
const check = (ok, msg) => { total++; if (!ok) fails.push(msg) }

/** 从 openIdx 指向的 `{` 开始，按大括号配对取出整段体 */
function braceBody(src, openIdx) {
  let depth = 0
  for (let k = openIdx; k < src.length; k++) {
    if (src[k] === '{') depth++
    else if (src[k] === '}') {
      depth--
      if (depth === 0) return src.slice(openIdx, k + 1)
    }
  }
  return null
}

/**
 * 取一个箭头函数的函数体。
 *
 * 不能用「marker 之后第一个 `{`」——dispatchSession 的返回类型
 * `Promise<{ ok: true; ... } | { ok: false; ... }>` 里就有大括号，
 * 那样会从类型字面量开始配对，整段被截成类型注解本身。
 * 正确做法：先定位 `=>`，再从它后面第一个 `{` 开始配。
 */
function arrowBody(src, startMarker) {
  const i = src.indexOf(startMarker)
  if (i < 0) return null
  const arrow = src.indexOf('=>', i)
  if (arrow < 0) return null
  const open = src.indexOf('{', arrow)
  if (open < 0) return null
  return braceBody(src, open)
}

/** 取 fromIdx 之后第一条 `if (!r.ok) {` 的分支体 */
function ifBody(src, fromIdx) {
  const i = src.indexOf('if (!r.ok)', fromIdx)
  if (i < 0) return null
  const open = src.indexOf('{', i)
  if (open < 0) return null
  return braceBody(src, open)
}

const submitBody = arrowBody(card, 'const submit = (): void =>')
check(!!submitBody, 'A0 找不到 submit 函数体')

/*
 * 取 `if (!r.ok) { ... }` 的分支体。submit 里只有这一条（revision 过期的判断是它内部嵌套的
 * `if (fresh && fresh.revision !== revision)`，不是另一个 !r.ok 分支）。
 * 必须精确取这一段：按 `lastIndexOf` 取到函数末尾会把成功分支
 * （`onRespond(key, r.sessionId)`）也圈进来，A5 就会误报。
 */
const afterOk = submitBody ? ifBody(submitBody, 0) : null
check(!!afterOk, 'A0b 找不到 !r.ok 失败分支')
if (submitBody && afterOk) {
  /* ── 1. r.error 必须被消费 ── */
  check(/toast\.show\(\{[^}]*message:\s*r\.error/.test(afterOk), 'A1 失败时必须把 r.error 交给 toast 显示')
  check(/setPhase\(\{\s*kind:\s*'failed',\s*reason:\s*r\.error\s*\}\)/.test(afterOk),
    'A2 失败时必须把 r.error 存进失败态（卡上常驻显示，toast 8 秒后会消失）')

  /* ── 2. 不能静默 return ── */
  check(/toast\.show/.test(afterOk), 'A3 失败分支里必须有 toast（静默 return 会让用户以为按钮坏了）')

  /* ── 3. 卡不能收起（可重试） ── */
  check(!/onClose\?\.\(\)/.test(afterOk), 'A4 失败时不应收起卡（用户要能重试）')

  /* ── 4. 不给模型「假回执」，但必须真回执（否则永久挂住） ── */
  /*
   * 模型那边 `timedWait` 没有超时：失败时不回执 = 永久挂住，只有中止回合/退出才解得开。
   * 所以失败分支**必须**调 onRespond，且必须带 reason（带的是失败态，不是「用户拒绝」）。
   */
  check(/if \(pending && onRespond\) onRespond\(key, null, r\.error\)/.test(afterOk),
    'A5 失败分支必须回执给模型，且带 r.error 作为 reason（不回 = 模型永久挂住）')
  // 反向：不能只回 (key, null) 不带 reason —— 那会被模型读成「用户点了先不用」
  check(!/onRespond\(key, null\)/.test(afterOk),
    'A6 失败分支不能回不带 reason 的 null（会被当成用户拒绝）')
  check(!/onRespond\(key, r\.sessionId\)/.test(afterOk),
    'A7 失败分支不能回 ok:true（会让模型以为工作区在）')
}

/* ── 5. 可见载体存在：toast 用的是产品既有组件 ── */
check(/import \{ useToast \} from '\.\.\/\.\.\/components\/ToastProvider'/.test(card), 'B1 应复用产品既有 useToast')
check(/const toast = useToast\(\)/.test(card), 'B2 组件里应真的取了 toast')
check(/variant:\s*'warning'/.test(card), "B3 失败提示应用 variant:'warning'（与 mountFocus 同口径）")

/* ── 6. 卡内那行必须显示原始原因，不能被固定文案覆盖 ── */
check(/\{failReason && <div/.test(card), 'C1 卡上应渲染失败原因')
check(/const failReason = phase\.kind === 'failed' \? phase\.reason : null/.test(card), 'C2 failReason 必须来自 phase.reason')
// 反向：卡上那行不能是 t('...') 这种固定文案
check(!/<div[^>]*>\{t\('chat\.dispatch\.failed'\)\}<\/div>/.test(card), 'C3 卡上失败行不能是固定 i18n 文案（会盖掉具体原因）')

/* ── 7. store 侧：失败分支要把 error 交出去，并回退当前会话（审查 LOW a） ── */
const dsBody = arrowBody(store, 'const dispatchSession = async (')
check(!!dsBody, 'D0 找不到 dispatchSession')
if (dsBody) {
  check(/return \{ ok: false, error: r\.error \}/.test(dsBody), 'D1 dispatchSession 必须把 error 原样交给调用方')
  check(/if \(prevId && prevId !== id\) setCurrent\(prevId\)/.test(dsBody),
    'D2 失败时必须把当前会话退回原来那条（否则用户停在一条不存在的空对话上）')
}

/* ── 8. 「先不用」不带 reason：带 reason 会被主进程判成 failed（第三态） ── */
const declineBody = arrowBody(card, 'const decline = (): void =>')
check(!!declineBody, 'E0 找不到 decline')
if (declineBody) {
  check(/onRespond\(key, null\)/.test(declineBody), 'E1 「先不用」必须回 onRespond(key, null)')
  // 反向：不能带第三个参数（reason）
  check(!/onRespond\(key, null,/.test(declineBody), 'E2 「先不用」不能带 reason（会被当成失败）')
}

/* ── 9. 四态终态显示各自分开，不把 failed/aborted 画成用户拒绝 ── */
check(/decided\?: 'accepted' \| 'declined' \| 'failed' \| 'aborted'/.test(store),
  'F1 ChatBlock 的 decided 必须四态（accepted/declined/failed/aborted）')
/*
 * F2 按大括号配平取 `if (…未决派发…) { … }` 这一块，再在块内断言 aborted —— 原先用
 * `[\s\S]{0,200}` 字符窗口，窗口会越过本 if 的 `}` 扫到隔壁分支里同名赋值，等于放宽成
 * 「store 里任何地方有 aborted 就算过」。
 */
const abortedAt = store.indexOf("if (b.kind === 'dispatch' && !b.decided)")
const abortedBrace = abortedAt < 0 ? -1 : store.indexOf('{', abortedAt)
const abortedBlock = abortedBrace < 0 ? '' : sliceBraced(store, abortedBrace) ?? ''
check(
  abortedBlock.length > 0 && /decided: 'aborted' as const/.test(abortedBlock),
  'F2 回合结束（含中止）时未决派发卡必须收成 aborted（否则停在可点但模型已走）'
)
check(/const failed = state === 'failed'/.test(card), 'F3 卡上要单独识别 failed 态')
check(/const aborted = state === 'aborted'/.test(card), 'F4 卡上要单独识别 aborted 态')
// failed 的原因必须来自 failReason（主进程原文），固定文案只能是兜底
check(/\(block\?\.failReason \|\| t\('chat\.dispatch\.failedBody'\)\)/.test(card),
  'F5 failed 态必须优先显示 block.failReason（主进程原文），固定文案仅兜底')

/* ── 10. 用到的 i18n 键必须真的存在（t() 缺键会直接把键名画到界面上） ── */
const msgs = stripComments(readFileSync(join(R, 'i18n/messages.ts'), 'utf8'))
for (const k of ['declinedTitle', 'declinedBody', 'failedTitle', 'failedBadge', 'failedBody', 'abortedTitle', 'abortedBadge', 'abortedBody']) {
  const zh = new RegExp(`^\\s{6}${k}: '`, 'm').test(msgs)
  check(zh, `G-${k} 缺少 i18n 键 chat.dispatch.${k}`)
}

if (fails.length) {
  console.log('FAIL')
  for (const f of fails) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log(`ALL PASS（${total} 项）`)
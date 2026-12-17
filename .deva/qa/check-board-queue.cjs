#!/usr/bin/env node
/**
 * 看板：评论队列与认领 —— 判据。
 *
 * ## 为什么要有
 *
 * 这一批改动里最危险的不是界面，是**「AI 不回应」这类静默失效**：
 * 队列入错了会话、窗口重置写反了、模型不可用时把评论删了——三种都不会报错，
 * 表现都是「用户写了评论，AI 没动静」。从界面上完全看不出来，只能靠断言。
 *
 * ## 断言
 *
 * A. 队列只收**待处理（blocking）**的一级评论（记录型 / 二级 / 系统留痕都不入队）。
 * B. 合并窗口的 `dueAt` 必须**随新评论推后**（写反了会误报「卡住」）。
 * C. 模型不可用时**不得**删队列（删了评论永久丢失，日志还会说「原样保留」）。
 * D. `historyLocked` 时**不得**删队列（同理）。
 * E. 补发靠 `queuedAt`，且**只有数字**才算已投递（坏值不能被当成「已投过」）。
 * F. 指派是**替换**语义：新会话接管，其余清空。
 * G. `removeComment` 只许人调（AI 没有工具入口，服务层也要拒）。
 * H. `unclaim` 重复撤回必须 `not-found`，不能静默成功。
 * I. `board_get` 必须输出评论 id（否则 `parentId` 回复是死路）。
 * J. `normalizeCard` 的白名单必须覆盖 `BoardCard` 的全部键（漏一个就静默丢字段）。
 */
const fs = require('fs')
const path = require('path')
const { stripComments, sliceBraced, sliceBracket } = require('./lib/strip-comments.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
/**
 * 读源码并**立刻剥掉注释**。
 *
 * `.deva/qa/AGENTS.md` 硬要求：「正则断言前必须先剥注释」。
 * 这份脚本原来全部对原始源码做正则，实证假绿：把 `board-normalize.ts:374` 那行
 * `if (c.queuedAt !== undefined && !(typeof c.queuedAt === 'number' && ...))` 整行
 * 注释掉（校验彻底不生效），E2 仍 PASS 34/0——因为注释里还留着那段字面量。
 *
 * 边界说明：剥注释只能挡住「注释里的字面量」这一种干扰，挡不住「把执行体改成字符串
 * 或挪进 if(false)」。这类结构性破坏要靠下面 `bodyOf` 的空函数体检查 + 反向验证覆盖。
 */
const read = (p) => stripComments(fs.readFileSync(path.join(ROOT, p), 'utf8'))

const QUEUE = read('apps/desktop/src/main/services/board-comments-queue.ts')
/*
 * `board.ts` 只剩转导出，实体早已按职责拆到 `board-*.ts`。
 *
 * 这一批断言要看的符号分在四个模块里，**逐个按符号定位，不整块拼接**：
 * 拼接会让「这个函数被搬走后仍能匹配到别处的同名文本」这种假绿重新长出来
 * （反例：`touchClaim` 与 `claimCardByHuman` 曾同在 board.ts，拼接后 `bodyOf` 的
 * 「到下一个 function 为止」边界直接失效，切出整段隔壁模块的代码）。
 *
 * 找不到符号时返回空串，让 `bodyOf` 拿到空 → 断言自然变红，不会静默通过。
 */
const MODULES = {
  claim: read('apps/desktop/src/main/services/board-claim.ts'),
  comment: read('apps/desktop/src/main/services/board-comment.ts'),
  normalize: read('apps/desktop/src/main/services/board-normalize.ts'),
  store: read('apps/desktop/src/main/services/board-store.ts')
}
/** 按「这个函数在哪个模块里」取源码；没有就返回空串（→ 断言红）。 */
const findModuleOf = (name) =>
  Object.values(MODULES).find((src) => src.includes(`function ${name}(`)) ?? ''
const TOOLS = read('apps/desktop/src/main/services/tools.ts')
const PROTO = read('apps/desktop/src/shared/board-protocol.ts')
const PRELOAD = read('apps/desktop/src/preload/index.ts')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass += 1
  console.log(`  PASS ${n}${d ? ` :: ${d}` : ''}`)
}
const bad = (n, d) => {
  fail += 1
  console.log(`  FAIL ${n}${d ? ` :: ${d}` : ''}`)
}
const check = (cond, n, d) => (cond ? ok(n, d) : bad(n, d))

/**
 * 取一个函数体：从 `function xxx(` 起，**按大括号配平**切到函数结束。
 *
 * 原来是「到下一个顶层 function 声明为止」，那是在 `board.ts` 单文件时代写的。
 * 模块拆开后同文件里常有多个函数相互调用，那种切法会把隔壁函数体一起带进来，
 * 于是「隔壁函数里写着这段代码」也能让断言通过（假绿）。
 *
 * 两个必须处理的细节：
 * 1. **不能从声明后的第一个 `{` 起算**。返回类型里可以带对象字面量，
 *    `): BoardWriteResult<BoardCard> & { removed?: number } {` 的首个 `{` 是返回类型，
 *    切出来只有 `{ removed?: number }`，`requireHuman` 落在外面 → G1 假红。
 *    实测踩过：board-comment.ts 的 `removeComment`。
 * 2. 所以要「先配平参数列表的圆括号，再逐个跳过类型字面量，直到某个配平块的后面不再跟 `{`」，
 *    那一个才是函数体。
 *
 * 找不到声明、圆括号不配平、大括号不配平 → 返回空串 → 断言自然变红，不会静默通过。
 */
function bodyOf(src, name) {
  // 允许 `function name(` 与 `export function name(` 两种写法
  const i = src.indexOf(`function ${name}(`)
  if (i < 0) return ''
  // 1. 配平参数列表
  const paren = src.indexOf('(', i)
  if (paren < 0) return ''
  let depth = 0
  let after = -1
  for (let k = paren; k < src.length; k += 1) {
    if (src[k] === '(') depth += 1
    else if (src[k] === ')') {
      depth -= 1
      if (depth === 0) { after = k + 1; break }
    }
  }
  if (after < 0) return ''
  // 2. 逐个配平 `{...}`；配平块之后（跳过空白）仍是 `{` 就说明前一个是返回类型，继续
  let body = ''
  let p = after
  for (;;) {
    const open = src.indexOf('{', p)
    if (open < 0) return ''
    const block = sliceBraced(src, open)
    if (!block) return ''
    body = block
    p = open + block.length
    if (src.slice(p).trimStart()[0] !== '{') break
  }
  return body
}

console.log('\n── A. 队列只收 blocking 的一级评论 ──')
{
  const fn = bodyOf(QUEUE, 'enqueueBoardComment')
  check(/if \(!isBlockingComment\(comment\)\) return/.test(fn), 'A1 只收待处理（blocking）的一级评论')
  check(!/threadRoot/.test(fn), 'A2 记录型 / 二级 / 系统留痕不再单独放行（旧的 parentId 手工判断已删）')
}

console.log('\n── B. dueAt 随新评论推后 ──')
{
  const fn = bodyOf(QUEUE, 'enqueueBoardComment')
  check(/dueAt\s*=\s*Date\.now\(\)\s*\+\s*BOARD_COMMENT_MERGE_MS/.test(fn), 'B1 dueAt = now + 窗口')
  // 新评论到达时必须重写 dueAt（同一张卡第二次入队）
  check(/cur\.dueAt\s*=|dueAt:\s*Date\.now\(\)/.test(fn), 'B2 已有条目也刷新 dueAt')
}

console.log('\n── C/D. 不丢队列 ──')
{
  const fn = bodyOf(QUEUE, 'flushBoardComments')
  /*
   * 「删队列」有两类 delete，必须区分开：
   *  - `pending.delete(sessionId)` 在「会话不存在」分支（合理：会话没了队列无意义）
   *  - `byCard.delete(...)` / `pending.delete(sessionId)` 在**处理完一组之后**（这才是「消费」）
   *
   * 断言的对象是后者。用 `ready` 出现的位置当分界线：它之后才是真正的消费。
   *
   * ## 反向验证教训（第一版判据是假的）
   *
   * 第一版只在 `ready` 之前**多加一行** `resolveDefaultModel()` 做注入，判据仍全绿——
   * 因为原来那次调用还在前面。**要证明顺序，必须确认「只有一处调用，且它在 ready 之前」**，
   * 不是「至少有一处在前面」。
   */
  const readyIdx = fn.indexOf('const ready')
  const modelCalls = [...fn.matchAll(/resolveDefaultModel\(\)/g)].map((m) => m.index)
  const lockIdx = fn.indexOf('historyLocked')
  check(readyIdx > 0 && modelCalls.length > 0, 'C0 关键代码都在')
  check(modelCalls.every((i) => i < readyIdx), 'C1 **所有**模型解析都在 ready 之前',
    `调用点 ${modelCalls.length} 处，ready@${readyIdx}`)
  check(lockIdx > 0 && lockIdx < readyIdx, 'D1 锁检查在 ready 之前', `lock@${lockIdx} < ready@${readyIdx}`)
  const lockLine = fn.slice(lockIdx, fn.indexOf('\n', lockIdx))
  check(/return/.test(lockLine) && !/delete/.test(lockLine), 'D2 锁命中时 return 且不删', lockLine.trim().slice(0, 60))
  const modelBlock = fn.slice(modelCalls[0] ?? 0, readyIdx)
  check(/return/.test(modelBlock) && !/byCard\.delete/.test(modelBlock), 'C2 无模型时 return 且不消费队列')
}

console.log('\n── E. queuedAt 补发 ──')
{
  check(/queuedAt\?:\s*number/.test(PROTO), 'E1 协议有 queuedAt')
  /*
   * **不要 `||` 兜底**（`.deva/qa/AGENTS.md`）。原来写成
   * `/typeof c\.queuedAt === 'number'/ || /typeof .*queuedAt === 'number'/`，
   * 第二个模式几乎能匹配任何写着 `queuedAt` 的行，于是「判据永远绿」——
   * 这正是假绿的主要来源。只留主模式：必须精确是 `typeof c.queuedAt === 'number'`。
   *
   * 位置：`board-normalize.ts`（白名单校验），不是 `board.ts`。
   */
  check(/typeof c\.queuedAt === 'number'/.test(MODULES.normalize), 'E2 只有数字算已投递（精确模式，无兜底）')
  // 补发：claimCardByHuman 里要扫未投递的评论
  const claim = bodyOf(findModuleOf('claimCardByHuman'), 'claimCardByHuman')
  check(claim.length > 0, 'E3a 找到 claimCardByHuman（找不到就是模块又搬了）')
  /*
   * E3/E4 原来只查「出现了 queuedAt 字样」「出现了 enqueueBoardComment 字样」，
   * 反向验证实测：把过滤条件从 `cm.authorId !== 'user' || cm.queuedAt` 写反成
   * `cm.authorId === 'user' || cm.queuedAt`（合法评论全被跳过，补发彻底不生效），
   * 两条仍全绿。原因是它们只验「这些名字出现过」，不验方向。
   *
   * 改为断言**过滤语义**：必须是「待处理（`isBlockingComment`）且未投递过」，
   * 且 `continue` 落在循环里、`enqueueBoardComment` 在 continue 之后。
   * #79 起补发与入队共用同一道判据（记录型 / AI / 二级 / 系统留痕都不入队）。
   */
  const skipLine = claim.split('\n').find((l) => /continue/.test(l) && /queuedAt/.test(l)) ?? ''
  check(/!isBlockingComment\(cm\)/.test(skipLine), 'E3 认领时补发只跳过「非待处理」的评论（记录型 / AI / 二级 / 系统留痕）',
    skipLine.trim().slice(0, 70))
  check(/\|\|\s*cm\.queuedAt|cm\.queuedAt\s*\|\|/.test(skipLine), 'E3b 已投递过的（queuedAt 有值）跳过', skipLine.trim().slice(0, 70))
  const enqIdx = claim.indexOf('enqueueBoardComment(')
  const skipIdx = claim.indexOf(skipLine)
  check(enqIdx > skipIdx && skipIdx >= 0, 'E4 入队调用在跳过判断之后（真的会补发）',
    `skip@${skipIdx} < enqueue@${enqIdx}`)
}

console.log('\n── F. 指派是替换语义 ──')
{
  const claim = bodyOf(findModuleOf('claimCardByHuman'), 'claimCardByHuman')
  /*
   * 这条断言必须**排除「追加」写法**，不能只查「有 c.claims = [」。
   *
   * 反向验证教训：注入 `c.claims = [...(c.claims ?? []), {…}]`（改回追加）后，
   * 只查 `c.claims = [` 的写法**仍然匹配**——判据是假的。真正要抓的是
   * 「赋值右侧只含一个新对象，不展开旧数组」。
   *
   * 取赋值右侧用 `sliceBracket` 按方括号配平，不用 `[\s\S]{0,N}` 字符窗口：
   * 数组里嵌套 `['a']` 时，字符窗口会在**内层**的 `]` 处提前收口，把 `...c.claims`
   * 截在窗口之外 → F2 假绿。配平取到的是整个数组字面量，与嵌套深度无关。
   */
  const assignAt = claim.search(/c\.claims\s*=\s*\[/)
  const assign = assignAt < 0 ? '' : sliceBracket(claim, claim.indexOf('[', assignAt)) ?? ''
  check(!!assign, 'F1 有 claims 赋值')
  /*
   * F3 现在按大括号配平取到的是**本函数**（不再是「到下一个 function」的宽松边界），
   * 因此这里查到的 `rest.push` 一定是本函数里的。先补一条存在性断言：
   * 函数体取空时 F2/F3 会因为「没匹配到」而假绿。
   */
  check(claim.length > 0, 'F0 claimCardByHuman 函数体非空（别拿空串判「干净」）')
  check(!/\.\.\.\s*\(?\s*c\.claims/.test(assign), 'F2 右侧不展开旧 claims（替换而非追加）', assign.slice(0, 60))
  check(!/rest\.push/.test(claim), 'F3 不再 push 到 rest')
  // touchClaim 仍可追加：拆成两条精确断言（原先是 `/push/ || /\.\.\./` 兜底，
  // 命中任一即算过 —— 「从现有 claims 复制」和「push 新条目」缺哪条都能蒙过去）
  const touch = bodyOf(findModuleOf('touchClaim'), 'touchClaim')
  check(touch.length > 0, 'F4a 找到 touchClaim（在 board-store.ts）')
  check(
    /const list = \(c\.claims \?\? \[\]\)\.filter\(/.test(touch),
    'F4b touchClaim 从现有 claims 复制，只滤掉本会话（其它会话保留）'
  )
  check(/list\.push\(/.test(touch), 'F4c touchClaim 把本会话 push 回去（仍能追加）')
}

console.log('\n── G. removeComment 权限 ──')
{
  const fn = bodyOf(findModuleOf('removeComment'), 'removeComment')
  check(/requireHuman/.test(fn), 'G1 服务层 requireHuman')
  check(!/board_remove_comment/.test(TOOLS), 'G2 AI 侧没有对应工具')
  check(/removeComment/.test(PRELOAD), 'G3 preload 暴露了通道')
}

console.log('\n── H. unclaim 边界 ──')
{
  const fn = bodyOf(findModuleOf('unclaimCard'), 'unclaimCard')
  check(/not-found/.test(fn), 'H1 找不到时返回 not-found（不静默成功）')
  check(/claims\s*=\s*/.test(fn), 'H2 会写 claims')
  check(/unclaim/.test(PRELOAD), 'H3 preload 暴露了通道')
}

console.log('\n── I. board_get 输出评论 id ──')
{
  const fn = bodyOf(TOOLS, 'runBoardGet')
  /*
   * 必须精确到**评论的** id：`- id：` 这个字符串卡的 id 也在用（`tools.ts:1667`），
   * 只查 `/- id：/` 会被卡那处蒙过去。反向验证实证：把评论那行的 id 换成「无 id」后
   * 判据仍全绿，因为卡那一行还在。
   *
   * 所以锚点要用评论循环里的模板：含 `cm.id`。
   */
  check(/`- id：\\`\$\{cm\.id\}/.test(fn), 'I1 评论带 id（模板含 cm.id）')
  check(/level|parentId|↳ 回复/.test(fn), 'I2 二级能看出回复谁')
}

console.log('\n── J. 白名单覆盖 ──')
{
  const m = MODULES.normalize.match(/const BOARD_CARD_KNOWN_KEYS: readonly string\[\] = \[([\s\S]*?)\n\]/)
  check(!!m, 'J0 白名单存在')
  if (m) {
    const known = new Set(
      m[1]
        .split('\n')
        .map((l) => l.replace(/\/\/.*$/, '').trim())
        .filter((l) => l.startsWith("'"))
        .map((l) => l.match(/'([^']+)'/)?.[1])
        .filter(Boolean)
    )
    // 协议里 BoardCard 的字段
    const iface = PROTO.slice(PROTO.indexOf('export interface BoardCard'))
    const ifaceBody = iface.slice(0, iface.indexOf('\n}'))
    const fields = [...ifaceBody.matchAll(/^\s{2}(\w+)(\?)?:/gm)].map((x) => x[1])
    const missing = fields.filter((f) => !known.has(f))
    check(missing.length === 0, 'J1 白名单覆盖 BoardCard 全部字段', missing.length ? `漏: ${missing.join(',')}` : `${fields.length} 字段全覆盖`)
    // 告警真的在 normalizeCard 里且在 return 之前
    const fn = bodyOf(MODULES.normalize, 'normalizeCard')
    const warnIdx = fn.indexOf('未识别的字段将被丢弃')
    const retIdx = fn.indexOf('\n  return {')
    check(warnIdx > 0 && retIdx > warnIdx, 'J2 告警在 return 之前')
  }
}

console.log('\n── K. 合并双轮 ──')
{
  const BG = read('apps/desktop/src/main/services/background-tasks.ts')
  const fn = bodyOf(BG, 'wakeForNotices')
  // 主进程用的是**匿名回调**（不是命名参数 mergeNotices），断言实际形态
  check(/flushBoardComments\(sessionId,\s*\(\)\s*=>/.test(fn), 'K1 flush 收到第二参数（回调）')
  check(/const flushed\s*=\s*flushBoardComments\(/.test(fn), 'K1b 用返回值判断是否已起轮')
  check(/if\s*\(flushed\)\s*return\b/.test(fn), 'K2 评论起轮后不再起第二轮')
  // 通知的删除必须在回调里（否则早退分支会把通知吞掉）
  const cbStart = fn.indexOf('flushBoardComments(sessionId, () =>')
  const pendingDeleteIdx = fn.indexOf('pendingNotices.delete', cbStart)
  check(cbStart > 0 && pendingDeleteIdx > cbStart, 'K3 通知删除在回调内（早退分支不吞通知）')
}

console.log(`\n${'─'.repeat(50)}`)
console.log(`结果：${pass} PASS / ${fail} FAIL`)
process.exit(fail > 0 ? 1 : 0)

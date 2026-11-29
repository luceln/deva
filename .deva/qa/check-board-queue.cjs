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
 * A. 队列只收人写的一级评论与对一级的回复（对二级的回复不入队）。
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

const ROOT = path.resolve(__dirname, '..', '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const QUEUE = read('apps/desktop/src/main/services/board-comments-queue.ts')
const BOARD = read('apps/desktop/src/main/services/board.ts')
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

/** 取一个函数体（从 `function xxx` 到下一个顶层 `}` 或下一个函数声明）。 */
function bodyOf(src, name) {
  // 允许 `function name(` 与 `export function name(` 两种写法
  let i = src.indexOf(`function ${name}(`)
  if (i < 0) return ''
  const rest = src.slice(i)
  // 结束标记只认「下一行的函数声明」，不认 export —— 否则 `export function xxx` 会在开头自截
  const nextFn = rest.search(/\n(export\s+)?(async\s+)?function\s+\w+\s*\(/)
  return nextFn > 0 ? rest.slice(0, nextFn) : rest
}

console.log('\n── A. 队列只收人写的一级评论 ──')
{
  const fn = bodyOf(QUEUE, 'enqueueBoardComment')
  check(fn.includes("comment.authorId !== 'user'"), 'A1 非 user 直接 return')
  check(/parentId/.test(fn) && /threadRoot\?\.parentId/.test(fn), 'A2 对二级的回复不入队')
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
  check(/typeof c\.queuedAt === 'number'/.test(BOARD) || /typeof .*queuedAt === 'number'/.test(BOARD), 'E2 只有数字算已投递')
  // 补发：claimCardByHuman 里要扫未投递的评论
  const claim = bodyOf(BOARD, 'claimCardByHuman')
  check(/queuedAt/.test(claim), 'E3 认领时补发看 queuedAt')
  check(/enqueueBoardComment/.test(claim), 'E4 认领时真的入队')
}

console.log('\n── F. 指派是替换语义 ──')
{
  const claim = bodyOf(BOARD, 'claimCardByHuman')
  /*
   * 这条断言必须**排除「追加」写法**，不能只查「有 c.claims = [」。
   *
   * 反向验证教训：注入 `c.claims = [...(c.claims ?? []), {…}]`（改回追加）后，
   * 只查 `c.claims = [` 的写法**仍然匹配**——判据是假的。真正要抓的是
   * 「赋值右侧只含一个新对象，不展开旧数组」。
   */
  const assign = claim.match(/c\.claims\s*=\s*(\[[\s\S]{0,120}?\])/)?.[1] ?? ''
  check(!!assign, 'F1 有 claims 赋值')
  check(!/\.\.\.\s*\(?\s*c\.claims/.test(assign), 'F2 右侧不展开旧 claims（替换而非追加）', assign.slice(0, 60))
  check(!/rest\.push/.test(claim), 'F3 不再 push 到 rest')
  // touchClaim 仍可追加
  const touch = bodyOf(BOARD, 'touchClaim')
  check(/push/.test(touch) || /\.\.\./.test(touch), 'F4 touchClaim 仍能追加（多会话共存）')
}

console.log('\n── G. removeComment 权限 ──')
{
  const fn = bodyOf(BOARD, 'removeComment')
  check(/requireHuman/.test(fn), 'G1 服务层 requireHuman')
  check(!/board_remove_comment/.test(TOOLS), 'G2 AI 侧没有对应工具')
  check(/removeComment/.test(PRELOAD), 'G3 preload 暴露了通道')
}

console.log('\n── H. unclaim 边界 ──')
{
  const fn = bodyOf(BOARD, 'unclaimCard')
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
  const m = BOARD.match(/const BOARD_CARD_KNOWN_KEYS: readonly string\[\] = \[([\s\S]*?)\n\]/)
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
    const fn = bodyOf(BOARD, 'normalizeCard')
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
  check(/if\s*\(flushed\)/.test(fn) || /flushed\s*\)\s*return/.test(fn), 'K2 评论起轮后不再起第二轮')
  // 通知的删除必须在回调里（否则早退分支会把通知吞掉）
  const cbStart = fn.indexOf('flushBoardComments(sessionId, () =>')
  const pendingDeleteIdx = fn.indexOf('pendingNotices.delete', cbStart)
  check(cbStart > 0 && pendingDeleteIdx > cbStart, 'K3 通知删除在回调内（早退分支不吞通知）')
}

console.log(`\n${'─'.repeat(50)}`)
console.log(`结果：${pass} PASS / ${fail} FAIL`)
process.exit(fail > 0 ? 1 : 0)

#!/usr/bin/env node
/**
 * 工作区占用被拒时的界面回滚 —— 判据。
 *
 * ## 为什么要有
 *
 * 主进程拒绝挂载时返回 `{ ok: false, error }`，而 `preload` 的返回类型是联合类型：
 * **不读 `r.ok` 也能通过 typecheck**——`await` 出来的对象丢掉而已，TS 不报错。
 * 所以「界面把拒绝吞了」这件事只有专门断言才抓得住，编译器帮不上忙。
 *
 * 更要紧的是**回滚用哪个值**。覆盖层（`bindings`）是叠加在已落库真值之上的一层，
 * `currentBinding` 的门槛是 `ov.focusRoot !== undefined`：
 *
 *   - 覆盖层没这一项（`undefined`）→ 用 `meta.focusRoot`（落库真值）
 *   - 覆盖层是 `null`               → 界面认作「用户主动卸载」
 *
 * 于是「原来没覆盖」时撤回写 `null` 是**错的**：它会把落库里的 A 盖成「已卸载」，
 * 用户原本挂着的目录就这么被一次失败清掉了。正确做法是**删掉该键**。
 * 这个错写出来时界面看着完全正常（都是不挂载），只有对着合并口径推一遍才露。
 *
 * ## 断言
 *
 * A. `chat.setFocus` / `chat.createSession` 的返回值都被读取（不得裸 `await` 丢弃）。
 * B. `mountFocus` 的撤回区分 `before === undefined`（删键）与有值（写回原值）两条路。
 * C. 撤回后的新值必须能还原成 `before`——用与 `currentBinding` 同一套合并口径推演，
 *    覆盖「落库有 A / 落库为空」两种 meta。
 * D. 提示直接用主进程回传的 `r.error`，前端不自己拼「已被占用」。
 * E. 第二次建档失败（丢目录也建不成）必须另报，不能被前一条 toast 盖过去。
 */
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
const CHAT = path.join(ROOT, 'apps/desktop/src/renderer/src/store/chat.tsx')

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

/*
 * 读源码后**立刻剥注释**：本脚本对 chat.tsx 全是 `/re/.test(src)` 的正则断言，而说明
 * 「为什么这么写」的注释里会原样引用 `await window.deva.chat.setFocus(...)` 这类片段。
 * 不剥注释 → 把真实调用删掉、注释留着，A 组照样绿。
 */
const src = stripComments(fs.readFileSync(CHAT, 'utf8'))

/* ── A. 返回值都被读取 ──────────────────────────────────────
 * 裸 `await window.deva.chat.setFocus(...)` / `...createSession(...)` 一行不带赋值 = 丢弃。
 * 用「`await` 后紧跟调用、且该行没有 `=`」判定，比数调用次数更贴近「有没有读返回值」。 */
const bareCalls = [...src.matchAll(/^\s*await window\.deva\.chat\.(setFocus|createSession)\(/gm)].map(
  (m) => m[1]
)
check(
  bareCalls.length === 0,
  'A1 setFocus / createSession 的返回值没有被裸 await 丢弃',
  bareCalls.length ? `丢弃了：${bareCalls.join(', ')}` : `${countCall(src, 'setFocus')} 处 setFocus、${countCall(src, 'createSession')} 处 createSession 均读取返回`
)

// 至少要有一处真的读了 `.ok`
check(/const r = await window\.deva\.chat\.setFocus\(/.test(src), 'A2 setFocus 的结果赋给了 r 并检查 ok')
check(/if \(!r\.ok\)/.test(src), 'A3 有 `if (!r.ok)` 分支处理拒绝')

/* ── B. 撤回分两条路 ──────────────────────────────────────── */
check(
  /const before = bindingsRef\.current\.get\(sid\)\?\.focusRoot/.test(src),
  'B1 改值前记下了原值 before（不是在改值之后才读）'
)
check(
  /if \(before === undefined\) \{/.test(src),
  'B2 before 为 undefined 时走单独分支（不是和 null 混在一起写 null）'
)
check(
  /const \{ focusRoot: _drop, \.\.\.rest \} = cur/.test(src),
  'B3 撤回用「解构去掉 focusRoot 键」而不是写 null'
)
check(
  /setBinding\(sid, \{ focusRoot: before \}\)/.test(src),
  'B4 before 有值时写回原值 before'
)
check(
  /if \(optimistic && bindingsRef\.current\.get\(sid\)\?\.focusRoot === path\)/.test(src),
  'B5 只撤「自己刚写进去的那个值」，期间用户改了别的目录就不动'
)

/* ── C. 推演：撤回后必须还原成 before ──────────────────────
 * 合并口径抄自 store/chat.tsx 的 currentBinding：
 *   ov && ov.focusRoot !== undefined ? ov.focusRoot : (meta?.focusRoot ?? null)
 * 这里把「覆盖层状态」建模成 undefined（没这一项）| null | string，逐一推演。
 *
 * **先探源码里实际用的是哪种撤法**，再按它推演——否则这段推演只是抄了一份正确逻辑，
 * 源码改坏了这里照样绿（第一版就是这样，注入旧写法时 C1 仍 PASS）。 */
const mergeBinding = (ov, meta) =>
  ov !== undefined && ov.focusRoot !== undefined ? ov.focusRoot : (meta?.focusRoot ?? null)

/** 从源码判断撤法：删键（含 undefined 分支） vs 一律写 null。 */
const usesKeyDeletion = /const \{ focusRoot: _drop, \.\.\.rest \} = cur/.test(src)
const writesNullForUndefined = /focusRoot: before === undefined \? null : before/.test(src)

// 源码里的撤回，等价实现由源码探到的写法决定（不是无条件假设它正确）。
const rollbackActual = usesKeyDeletion && !writesNullForUndefined
  ? (before) => (before === undefined ? undefined : { focusRoot: before })
  : (before) => ({ focusRoot: before === undefined ? null : before })
/** 被否掉的旧写法。 */
const rollbackOld = (before) => ({ focusRoot: before === undefined ? null : before })

const scenes = [
  ['原本挂着 A，改挂被占的 B', 'A', { focusRoot: 'A' }],
  ['覆盖层没这一项，落库是 A', undefined, { focusRoot: 'A' }],
  ['覆盖层没这一项，落库也为空', undefined, null],
  ['原本就是卸载态 null', null, null]
]
let cOk = 0
const cFail = []
for (const [name, before, meta] of scenes) {
  // 期望：撤回后界面显示的值 === 未改动前的显示值
  const expected = mergeBinding({ focusRoot: before }, meta)
  const gotActual = mergeBinding(rollbackActual(before), meta)
  const gotOld = mergeBinding(rollbackOld(before), meta)
  if (gotActual === expected) cOk += 1
  else cFail.push(`${name}：实际写法显示 ${JSON.stringify(gotActual)}，应为 ${JSON.stringify(expected)}`)
  // 反向验证：旧写法在这批场景里必须至少错一次，否则说明这组场景测不出问题
  if (gotOld !== expected) cFail.push(`__reverse__${name}`)
}
const reverseHit = cFail.filter((x) => x.startsWith('__reverse__')).length
const realFail = cFail.filter((x) => !x.startsWith('__reverse__'))
check(
  realFail.length === 0,
  'C1 按源码实际的撤法推演，界面显示的值都还原成改动前',
  realFail.length ? realFail.join('；') : `${cOk}/${scenes.length} 个场景`
)
check(
  usesKeyDeletion && !writesNullForUndefined,
  'C2 源码用的是删键撤法（不是一律写 null）',
  usesKeyDeletion ? '' : '源码里找不到删键写法'
)
check(
  reverseHit > 0,
  'C3 反向验证：换回「一律写 null」的旧写法会被这组场景抓出来',
  reverseHit ? `抓到 ${reverseHit} 个` : '一个都没抓到 —— 这组场景测不出该错法，判据无效'
)

/* ── D. 文案不自己拼 ──────────────────────────────────────── */
const errUses = [...src.matchAll(/toast\.show\(\{[^}]*message: r\.error/g)].length
check(errUses >= 2, 'D1 拒绝文案直接用主进程回传的 r.error', `${errUses} 处`)
check(
  !/已被会话[「"]/.test(src),
  'D2 前端没有自己拼「已被会话…」文案（占用者信息只有主进程知道）'
)

/* ── E. 第二次建档失败要另报 ──────────────────────────────── */
check(
  /r = await window\.deva\.chat\.createSession\(\{ \.\.\.req, focusRoot: null \}\)/.test(src),
  'E1 建档被拒后按同一请求补发一次（丢掉目录、保住会话）'
)
check(
  /variant: 'error', message: r\.error/.test(src),
  'E2 补发也失败时另报一次（不能让用户以为只是没挂上目录）'
)

function countCall(s, name) {
  return (s.match(new RegExp(`window\\.deva\\.chat\\.${name}\\(`, 'g')) || []).length
}

console.log(`\n==RESULT== ${fail ? `FAIL（${fail} 项）` : 'ALL PASS'}（PASS ${pass}）`)
process.exit(fail ? 1 : 0)

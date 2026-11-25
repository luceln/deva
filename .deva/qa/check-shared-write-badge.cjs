#!/usr/bin/env node
/**
 * 工作区「违规共写」徽标 —— 判据。
 *
 * ## 为什么要有
 *
 * 徽标要报的是「两棵**互不相干**的协作树绑到了同一个 worktree 上」（AC2）。
 * 但它旁边那枚「N 个会话」在合法场景下也会是 2 —— 成员用 `folder='.'` 时
 * `resolveMemberFolder('.', mainRoot)` 解析结果就等于主对话目录，于是
 * 「主对话 + 一个成员」天然 `sessionCount === 2`，这是设计内的正常用法。
 *
 * 所以**判错的写法（`sessionCount > 1`）在多数数据上也「看起来对」**，
 * 只有拿到「主对话 + 成员」这一格才露馅。这条判据就守那一格。
 *
 * ## 判据怎么取源码
 *
 * 把 `WorktreePane.tsx` 里**真实的显示条件表达式**截出来求值，而不是在判据里
 * 重抄一遍逻辑 —— 重抄会掩盖源码写错（判据抄对了、源码写错了照样绿）。
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
const PANE = path.join(ROOT, 'apps/desktop/src/renderer/src/redesign/WorktreePane.tsx')
const I18N = path.join(ROOT, 'apps/desktop/src/renderer/src/i18n/fork.ts')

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

const src = fs.readFileSync(PANE, 'utf8')

/* ── A. 徽标真的挂上了，且判的是 independentSessionCount ───── */
const badgeBlock = (() => {
  // 取包含 sharedWrite 的那个 JSX 条件块
  const i = src.indexOf("t('cf.wt.sharedWrite')")
  if (i < 0) return null
  // 往前找最近的 `{` 起的条件表达式
  const start = src.lastIndexOf('{view.', i)
  return start < 0 ? null : src.slice(start, i)
})()

check(badgeBlock !== null, 'A1 徽标节点存在（引用了 cf.wt.sharedWrite）')
check(
  badgeBlock !== null && /independentSessionCount\s*>=\s*2/.test(badgeBlock),
  'A2 显示条件是 independentSessionCount >= 2',
  badgeBlock ? (badgeBlock.match(/\{view\.[^&|]*/) ?? [''])[0].slice(0, 60) : '找不到条件'
)
check(
  badgeBlock !== null && !/sessionCount\s*[><=]/.test(badgeBlock),
  'A3 条件里没有误用 sessionCount（那是「N 个会话」，合法共享时也会 ≥2）'
)
check(
  badgeBlock !== null && /cf-wt__badge/.test(badgeBlock),
  'A4 复用了既有 .cf-wt__badge 样式（没新造类名）'
)

/* ── B. 词条中英同键 ──────────────────────────────── */
const i18n = fs.readFileSync(I18N, 'utf8')
check(/sharedWrite:\s*'[^']+'/.test(i18n), 'B1 中文词条存在')
const enPart = i18n.slice(i18n.indexOf('forkEn'))
check(/sharedWrite:\s*'[^']+'/.test(enPart), 'B2 英文词条存在（中英同键）')

/* ── C. 条件表达式逐场景求值（核心）────────────────── */
if (!badgeBlock) {
  bad('C 条件表达式求值', 'A1 已失败，无法求值')
} else {
  const condSrc = (badgeBlock.match(/\{view\.independentSessionCount\s*>=\s*2/) ?? [])[0]
  if (!condSrc) {
    bad('C 条件表达式求值', '截不到条件，无法求值')
  } else {
    const cond = condSrc.slice(1) // 去掉开头的 `{`
    const evalCond = new Function('view', `return (${cond.replace(/\s+$/, '')})`)
    /*
     * 每一行都是一份真实会出现在界面上的数据。
     * 第 3 行与第 4 行 `sessionCount` 完全相同（都是 2），结论却相反 ——
     * 这就是「必须用 independentSessionCount 判」的直接证明。
     */
    const cases = [
      ['没人用', { sessionCount: 0, independentSessionCount: 0 }, false],
      ['一个会话独用', { sessionCount: 1, independentSessionCount: 1 }, false],
      ['主对话 + 一个成员（合法共享）', { sessionCount: 2, independentSessionCount: 1 }, false],
      ['两个不相干的会话（违规）', { sessionCount: 2, independentSessionCount: 2 }, true],
      ['两棵树各带成员（违规）', { sessionCount: 4, independentSessionCount: 2 }, true],
      ['三个独立写入者（违规）', { sessionCount: 3, independentSessionCount: 3 }, true]
    ]
    for (const [name, view, want] of cases) {
      const got = evalCond(view)
      check(
        got === want,
        `C ${name}：出现=${got}，应为 ${want}`,
        `sessionCount=${view.sessionCount} independent=${view.independentSessionCount}`
      )
    }
  }
}

/* ── D. 反向：这组场景能抓出两种常见错法 ─────────────── */
const reverseOf = (wrongCond) => {
  const f = new Function('view', `return (${wrongCond})`)
  const cases = [
    [{ sessionCount: 2, independentSessionCount: 1 }, false], // 主对话+成员，必须不报
    [{ sessionCount: 2, independentSessionCount: 2 }, true], // 两棵不相干的树，必须报
    [{ sessionCount: 1, independentSessionCount: 1 }, false] // 独用，必须不报
  ]
  return cases.filter(([v, want]) => f(v) !== want).length
}
check(
  reverseOf('view.sessionCount > 1') > 0,
  'D1 反向验证：误用 sessionCount > 1 会被这组场景抓出',
  `抓到 ${reverseOf('view.sessionCount > 1')} 个不符`
)
check(
  reverseOf('view.independentSessionCount >= 1') > 0,
  'D2 反向验证：把 >= 2 写成 >= 1 会被抓出',
  `抓到 ${reverseOf('view.independentSessionCount >= 1')} 个不符`
)

console.log(`\n==RESULT== ${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}（PASS ${pass}）`)
process.exit(fail === 0 ? 0 : 1)

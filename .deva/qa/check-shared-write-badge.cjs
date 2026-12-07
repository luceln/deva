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
// 断言看的是源码文本里「出现了什么」，必须剥注释：注释里提到 roots.add(s.id) 会把 E6 带绿
const { stripComments } = require('./lib/strip-comments.cjs')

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
 * 读源码后**立刻剥注释**（本文件早已 require 了 stripComments，只是没用在源码上）：
 * A/B/C 三组都是对 `src` / `i18n` / `occSrc` 做正则断言，注释里同样会出现 `sharedWrite`、
 * `independentSessionCount` 这些被断言的名字。不剥 → 注释留着、代码删掉，判据照样绿。
 */
const src = stripComments(fs.readFileSync(PANE, 'utf8'))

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
const i18n = stripComments(fs.readFileSync(I18N, 'utf8'))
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

/* ── E. 两个数的口径不同：total 含归档，independent 不含 ─────────
 *
 * 旧 sessionCounts() 是**全量**遍历（含归档），任务书的 preserve_behaviors 第 3 条
 * 明确要求「全量遍历口径不变」。改写成 countSessionsByWorkspace 时差点把它一起
 * 收窄成「排除归档」——那会让界面「N 个会话」数字变小，是既有行为回归。
 *
 * 这条判据把两种口径各自的期望值钉住，防止以后有人「统一口径」时把 total 改窄。
 */
const OCC = path.join(ROOT, 'apps/desktop/src/main/services/worktree/occupancy.ts')
const occSrc = stripComments(fs.readFileSync(OCC, 'utf8'))
const countFn = (() => {
  const i = occSrc.indexOf('export function countSessionsByWorkspace')
  if (i < 0) return null
  // 取到函数结束：从函数头往后配对花括号
  const bodyStart = occSrc.indexOf('{', i)
  let depth = 0
  for (let j = bodyStart; j < occSrc.length; j += 1) {
    if (occSrc[j] === '{') depth += 1
    else if (occSrc[j] === '}') {
      depth -= 1
      if (depth === 0) return occSrc.slice(i, j + 1)
    }
  }
  return null
})()

check(countFn !== null, 'E1 countSessionsByWorkspace 函数体可截出')
if (countFn) {
  /* 位置比较一律用**剥注释后**的函数体。
   * 未剥注释时，注释里提到 `agg.roots.add` / `if (s.archived) continue` 就会命中注释里的位置，
   * 让 E4/E5 的先后比较失真——实测在函数体内加一行注释「旧写法是 agg.roots.add(s.id)」
   * 就能把 E5 打成假红（roots@468 < arch@928）。同类问题两个方向都会出错。 */
  const countFnNoComment = stripComments(countFn)

  // total 的自增必须在 archived 过滤**之前**（否则归档被漏数）
  const totalIdx = countFnNoComment.indexOf('agg.total += 1')
  const archIdx = countFnNoComment.indexOf('if (s.archived) continue')
  check(totalIdx > 0, 'E2 total 有自增语句')
  check(archIdx > 0, 'E3 independent 前有 archived 过滤')
  check(
    archIdx < 0 || totalIdx < archIdx,
    'E4 total 的自增在 archived 过滤之前（含归档）',
    `total@${totalIdx} archived@${archIdx}`
  )
  // 归档过滤必须 continue 在 total 之后，且 roots.add 在它之后
  const rootsIdx = countFnNoComment.indexOf('agg.roots.add')
  check(rootsIdx > archIdx, 'E5 roots.add 在 archived 过滤之后（不含归档）', `roots@${rootsIdx} arch@${archIdx}`)

  /* ── E6：roots.add 的**实参**必须是树根口径，不能只是 s.id ─────────
   *
   * E1-E5 只比对字符先后位置，于是这个变异能整个逃过去：
   *     agg.roots.add(s.parentId ?? s.id)  →  agg.roots.add(s.id)
   * 后果是「主对话 + 2 个成员」被判成 3 个独立写入者 → 正常用法被误报违规共写，
   * 恰好把这条判据存在的理由（区分合法共享与真冲突）打掉。
   *
   * 所以此处必须看实参内容，而不是只看 `agg.roots.add` 这个前缀出现过。
   * （文档注释里写 `roots.add(s.id)` 不能影响判定，故用上面剥过注释的文本。）
   */
  const rootsCall = (() => {
    const i = countFnNoComment.indexOf('agg.roots.add')
    if (i < 0) return null
    const open = countFnNoComment.indexOf('(', i)
    if (open < 0) return null
    // 配对括号取实参文本
    let depth = 0
    for (let j = open; j < countFnNoComment.length; j += 1) {
      if (countFnNoComment[j] === '(') depth += 1
      else if (countFnNoComment[j] === ')') {
        depth -= 1
        if (depth === 0) return countFnNoComment.slice(open + 1, j)
      }
    }
    return null
  })()
  check(rootsCall !== null, 'E6a 能取到 agg.roots.add(...) 的实参', rootsCall === null ? '取不到' : rootsCall.trim())
  check(
    rootsCall !== null && /parentId/.test(rootsCall),
    'E6 roots.add 的实参含 parentId（树根口径，兄弟才合并成一个写入者）',
    rootsCall === null ? '取不到实参' : `实参是 \`${rootsCall.trim()}\``
  )
  check(
    rootsCall !== null && !/^s\.id$/.test(rootsCall.trim()),
    'E6b 实参不是裸 s.id（那会把每个成员各算一个写入者）',
    rootsCall === null ? '取不到实参' : `实参是 \`${rootsCall.trim()}\``
  )
}

console.log(`\n==RESULT== ${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}（PASS ${pass}）`)
process.exit(fail === 0 ? 0 : 1)

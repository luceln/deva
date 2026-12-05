#!/usr/bin/env node
/*
 * 派发卡（dispatch）链路判据的统一入口。
 *
 * ## 为什么分两档
 * 七条判据里有六条是「秒级」的（SSR / 静态 / 真跑总线 / 真跑工具），只有
 * `check-dispatch-seed-ui.cjs` 要起无头 Chrome（本机实测约 3 秒，但依赖本机装了 Chrome）。
 * 把浏览器那条无条件塞进每次 CI，会让没装 Chrome 的机器整条链路失败；塞进默认队列又会拖慢
 * 每次本地循环。所以：
 *
 *   node .deva/qa/run-dispatch-checks.mjs                      ← 六条快的（默认）
 *   node .deva/qa/run-dispatch-checks.mjs --ui                 ← 加上浏览器那条（本机用）
 *   node .deva/qa/run-dispatch-checks.mjs --ui --require-ui    ← CI 用：浏览器那条必须真跑
 *
 * `--ui` 找不到 Chrome 时**显式 SKIP 并说明**，不当 FAIL 报（那不是判据坏了，
 * 是这台机器没浏览器），但**也不静默 exit 0 假装跑过** —— 输出里点名哪个没执行。
 *
 * `--require-ui`（CI 用）：被 SKIP 就判失败。理由：CI 镜像预装 Chrome，若哪天没有，
 * SKIP 会让这条判据**静默变成永远不跑**，日志里只有一行「未执行」，没人会注意。
 * 本地不加这个开关，所以「我这台没装浏览器」不会挡住日常开发。
 *
 * ## 维护提示
 * 新增一条 dispatch 判据：加进下面 `FAST` 或 `UI`，别只留一个 `node check-*.cjs` 靠人记。
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const R = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 秒级判据：每次都能跑。 */
const FAST = [
  ['check-dispatch-card.cjs', '卡片四态与缺键（真 SSR 渲染）'],
  ['check-dispatch-entries.cjs', '两个入口的文案与类名（真 SSR 渲染）'],
  ['check-dispatch-failure.cjs', '失败分支静态结构（不证明运行时走到）'],
  ['check-dispatch-resolve.cjs', '回执链路静态结构（不证明运行时走到）'],
  ['check-dispatch-hub.cjs', '手机端派发总线（真跑 hub，含反向验证）'],
  ['check-dispatch-offer.cjs', 'offer 工具（真跑 runOfferDispatchTool）']
]

/** 需要真浏览器的判据：`--ui` 才跑。 */
const UI = [['check-dispatch-seed-ui.cjs', '清单界面：3 行 3 勾 / 取消一条 / 「还有 N 条未列出」']]

const wantUi = process.argv.includes('--ui')
/**
 * `--require-ui`：要求浏览器那条**必须真跑**。
 *
 * 给人用的时候，没装 Chrome 就 SKIP 是合理的（不该因为这台机器没浏览器就红）。
 * 但在 CI 上必须反过来：如果某天镜像不再预装浏览器，SKIP 会让这条判据
 * **静默变成永远不跑**，而日志里只有一行「未执行」，没人会注意。CI 用这个开关把它变成硬要求。
 */
const requireUi = process.argv.includes('--require-ui')

let fail = 0
let ran = 0
const skipped = []

const run = (file, label) => {
  const p = join(R, '.deva/qa', file)
  if (!existsSync(p)) {
    skipped.push([file, '文件不存在'])
    return
  }
  console.log(`\n── ${label}（${file}）`)
  const r = spawnSync(process.execPath, [p], { stdio: 'inherit', cwd: R })
  // 0 = 全绿；1 = 有断言红；2 = 判据自身崩了。三种都算「没通过」。
  if (r.status !== 0) {
    fail++
    if (r.status === 2) console.log(`  （退出码 2：判据自身异常，不是断言失败）`)
  }
  ran++
}

for (const [f, l] of FAST) run(f, l)

if (wantUi) {
  // 浏览器那条自己会探 Chrome；这里先探一次，好给出比「ERR 找不到 Chrome」清楚的 SKIP 说明。
  const { findChrome } = await import('./_render/browser-run.cjs').then((m) => m.default ?? m)
  let chrome = null
  let envError = null
  try {
    chrome = findChrome()
  } catch (e) {
    // `CHROME_PATH` 设了但路径不存在：这是用户配置错误，要显式说出来，不能当「没装浏览器」跳过
    envError = e && e.message
  }
  if (envError) {
    console.log(`\n==FAIL== CHROME_PATH 配置有误：${envError}`)
    console.log('  （指定了不存在的路径，不回落候选表——否则你以为在用指定的那个，实际不是）')
    fail++
    // 这条判据**一条断言都没跑**：记进未执行，别让它混进「跑过」的计数里
    skipped.push(['check-dispatch-seed-ui.cjs', 'CHROME_PATH 配置有误，根本没启动'])
  } else if (!chrome) {
    skipped.push(['check-dispatch-seed-ui.cjs', '本机没找到 Chrome（可用 CHROME_PATH 指定）'])
  } else {
    run('check-dispatch-seed-ui.cjs', UI[0][1])
  }
} else {
  skipped.push(['check-dispatch-seed-ui.cjs', '需要 --ui（要起真浏览器）'])
}

if (skipped.length) {
  // 标题保持中性：里面既有「这台机器没浏览器」这类合理跳过，也有「配置写错根本没启动」
  console.log('\n==未执行的判据（逐条看原因，不等于通过）==')
  for (const [f, why] of skipped) console.log(`  - ${f}：${why}`)
}

// CI 上要求必须真跑：被 SKIP 掉就是失败（否则这条判据会静默地永远不生效）
if (requireUi) {
  const uiSkipped = skipped.find(([f]) => f === 'check-dispatch-seed-ui.cjs')
  if (uiSkipped) {
    console.log(`\n==FAIL== --require-ui 要求浏览器判据必须执行，但它被跳过了：${uiSkipped[1]}`)
    fail++
  }
}

if (fail > 0) {
  const notRun = skipped.length
  console.log(
    `\n==RESULT== ${fail} 项失败（实际跑过 ${ran} 项${notRun ? `；另有 ${notRun} 项未执行` : ''}）`
  )
  process.exit(1)
}

console.log(
  `\n==RESULT== ${ran} 项判据通过${skipped.length ? `；${skipped.length} 项未执行（见上，不等于全绿）` : ''}`
)
process.exit(0)
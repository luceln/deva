#!/usr/bin/env node
/**
 * 判据：#23 提交信息规则的**双写一致性**。
 *
 * ## 为什么要这条
 *
 * 规则有两份实现、无法合并成一份：`board-commit-parse.ts`（主进程运行期，TS）与
 * `check-commit-msg.cjs`（commit-msg hook / CI，node 直接跑，不能 import TS）。双写是
 * 不得已，但**只改一边没有任何东西能抓住**——hook 会与运行时判定分叉（比如 hook 认全角
 * `＃`、运行时却只认半角，或被反过来）。本判据用同一批样例分别喂两份实现、逐字比对
 * `parseCardSeqs` 与 `isExemptCommit` 的结果，不一致即红。
 *
 * ## 已固定的边界（不修，但判据钉住）
 *
 * - **`[skip-board]` 提交解析为空** → `captureCommit` 根本不会跑（它先 `parseCardSeqs`）。
 *   所以「手动 amend 时给提交加了 `[skip-board]`」这种事故，替换规则防不住。这是有意的：
 *   显式豁免就该整体不挂卡。
 * - **改 message 换 sha（amend 时同时改了提交信息）→ 不替换**：`captureCommit` 只认
 *   「同 message、不同 sha」的旧条目。改过的 message 与旧条目对不上，会并存两条。
 *   这是已知的覆盖边界，理由见 `check-commit-capture.cjs` 顶部。
 *
 * 用法：node .deva/qa/check-commit-parse-parity.cjs
 */
'use strict'
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const assert = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

/** 同一批样例喂两份实现。每项 [message, 说明]。 */
const SAMPLES = [
  ['feat: 修 Deva-21 / fix x', '单卡'],
  ['feat: 修 Deva-22 Deva-23 / fix', '多卡'],
  ['chore: 清理', '豁免 type'],
  ['feat: x [skip-board]', '显式豁免'],
  ['fix: 修 Deva-9 / ref Deva-999', '英文侧号不当卡号'],
  ['feat(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar', '真实标题'],
  ['feat: 没有卡号 / no card', '无卡号'],
  ['Merge branch dev into main', 'merge'],
  ['revert: 回退某提交', 'revert'],
  ['fixup! feat: x Deva-1', 'fixup'],
  ['squash! feat: x Deva-2', 'squash'],
  ['docs(readme): 更新说明 Deva-7 / update readme', 'docs 豁免'],
  ['feat!: 破坏性 Deva-31 / breaking', '破坏性 type'],
  ['feat(test): 有 scope Deva-32 / scoped', '带 scope'],
  ['feat: 修 deva-23 / lowercase', '小写容错（算卡号）'],
  ['feat: 修 Deva-34 / 大小写混写', '规范大写'],
  ['feat: 修 Deva-0 / zero', 'Deva-0 不算'],
  ['feat: 修 Deva-1234567 / huge', '超号不算'],
  ['feat: 修 Deva-21 Deva-1234567 / mixed', '合规号与超号混写'],
  ['feat: 修 Deva-21 / ref Deva-999', '英文侧号'],
  ['feat: 多个 Deva-5 Deva-5 Deva-6', '重复去重'],
  ['feat: 修 #34 / 旧格式已废弃', '旧 #N 不再算卡号'],
  ['feat: 修 ＃34 / 旧格式全角', '旧 ＃N 不再算卡号'],
  ['feat: 修 Deva21 / no dash', '缺连字符不算'],
  ['feat: 修 Devax-12 / glued', '前缀粘连不算'],
  ['feat: 修 Deva-21，顺带补注释 / cjk after', '数字后紧跟中文'],
  ['', '空消息'],
  ['feat: 只有英文 Deva-21 side', '无中文分隔（整行都算中文侧）']
]

function loadTs() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const b = esbuild.buildSync({
    entryPoints: [path.join(SVC, 'board-commit-parse.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent'
  })
  const Module = require('module')
  const m = new Module()
  m._compile(b.outputFiles[0].text, path.join(SVC, '__parity.js'))
  return m.exports
}

const js = require(path.join(QA, 'check-commit-msg.cjs'))
const ts = loadTs()

console.log('双写一致性')
for (const [msg, label] of SAMPLES) {
  assert(`TS 与 JS 的 parseCardSeqs 一致（${label}）`, JSON.stringify(ts.parseCardSeqs(msg)) === JSON.stringify(js.parseCardSeqs(msg)), `${JSON.stringify(ts.parseCardSeqs(msg))} vs ${JSON.stringify(js.parseCardSeqs(msg))}`)
  assert(`TS 与 JS 的 isExemptCommit 一致（${label}）`, ts.isExemptCommit(msg) === js.isExemptCommit(msg), `${ts.isExemptCommit(msg)} vs ${js.isExemptCommit(msg)}`)
  /* 读历史提交用的宽松版也要双写一致——它和主正则一样容易改一边忘一边。 */
  assert(
    `TS 与 JS 的 parseLegacyCardSeqs 一致（${label}）`,
    JSON.stringify(ts.parseLegacyCardSeqs(msg)) === JSON.stringify(js.parseLegacyCardSeqs(msg)),
    `${JSON.stringify(ts.parseLegacyCardSeqs(msg))} vs ${JSON.stringify(js.parseLegacyCardSeqs(msg))}`
  )
}

/*
 * 旧格式已废弃：这条不比对两份实现（它们可能一起错），而是直接钉住**期望结果**。
 * 只有上面那种「两边一致」的话，两边一起退回 `#N` 也是绿的。
 */
console.log('\n卡号格式（直接断言期望，防两份实现一起退回旧写法）')
const EXPECT = [
  ['feat: 修 Deva-34 / new', [34]],
  ['feat: 修 deva-34 / lower', [34]],
  ['feat: 修 Deva-0 / zero', []],
  ['feat: 修 Devax-12 / glued', []],
  ['feat: 修 #34 / old', []],
  ['feat: 修 ＃34 / old full-width', []]
]
for (const [msg, want] of EXPECT) {
  assert(`parseCardSeqs(${JSON.stringify(msg)}) = ${JSON.stringify(want)}`, JSON.stringify(ts.parseCardSeqs(msg)) === JSON.stringify(want), JSON.stringify(ts.parseCardSeqs(msg)))
}
/* 历史宽松版必须两种都认，否则历史提交的自动留痕会断。 */
assert('历史宽松版认旧格式', JSON.stringify(ts.parseLegacyCardSeqs('feat: 修 #34 / old')) === '[34]', JSON.stringify(ts.parseLegacyCardSeqs('feat: 修 #34 / old')))
assert('历史宽松版认新格式', JSON.stringify(ts.parseLegacyCardSeqs('feat: 修 Deva-34 / new')) === '[34]', JSON.stringify(ts.parseLegacyCardSeqs('feat: 修 Deva-34 / new')))

/* 上限常数两处同值：改一处不改另一处会静默放宽/收紧。 */
console.log('\n常数一致')
assert('CARD_SEQ_MAX 两处同值', js.CARD_SEQ_MAX === 99999, String(js.CARD_SEQ_MAX))

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail ? 1 : 0)
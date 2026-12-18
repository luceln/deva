#!/usr/bin/env node
/**
 * 判据：#23 提交信息卡号解析（`board-commit-parse.ts`）的纯解析覆盖。
 *
 * ## 为什么只剩这一份
 *
 * 卡号改成**可选**、commit-msg hook 与 CI 的卡号校验都撤掉之后，`.deva/qa/` 里那份 JS 双写
 * （`check-commit-msg.cjs`）已经没有任何调用方，随之退役。规则现在只有
 * `apps/desktop/src/main/services/board-commit-parse.ts` 一份实现，本判据直接把 TS 打包起来
 * 断言它的**期望输出**——不再有「两份实现互相比对」这回事。
 *
 * ## 守什么
 *
 * - 卡号 `Deva-N` 可选：没有卡号返回 `[]`，不报错；
 * - `[skip-board]` 不再是特殊标记：它只是普通文本，中文侧有 `Deva-N` 就照常解析出来；
 * - 只认中文侧（首个 ` / ` 之前）、只认 `Deva-N`（旧 `#N` 新提交不认）、大小写不敏感、
 *   只收 `1..CARD_SEQ_MAX`（`Deva-0` / 超号丢掉）；
 * - 豁免 type 与 merge / revert / fixup! / squash! 返回 `[]`；
 * - `parseLegacyCardSeqs`（读历史提交）两种写法都认，且新格式在前。
 *
 * ## 反向验证（`--break`）
 *
 * 把 TS 源文本里的卡号正则换成只认旧写法 `#N` 后重新打包跑同一批断言，必须变红；
 * 破坏后仍全绿 = 判据量不到缺陷，脚本自己报错。
 *
 * 用法：
 *   node .deva/qa/check-commit-parse.cjs           # 正常（须全绿）
 *   node .deva/qa/check-commit-parse.cjs --break   # 反向（须变红）
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SRC = path.join(SVC, 'board-commit-parse.ts')
const BREAK = process.argv.includes('--break')

/** 打包 TS 解析模块；`breakMode` 时先把卡号正则换成只认旧写法 `#N` 再打包。 */
function loadTs(breakMode) {
  let src = fs.readFileSync(SRC, 'utf8')
  if (breakMode) {
    const from = 'const CARD_REF_RE = /\\bDeva-(\\d+)\\b/gi'
    const to = 'const CARD_REF_RE = /#(\\d+)/g'
    if (!src.includes(from)) {
      console.log(`  FAIL 反向注入锚点没命中：${from}`)
      return null
    }
    src = src.replace(from, to)
  }
  const tmp = path.join(SVC, `.__parse_${breakMode ? 'break' : 'real'}_${process.pid}.ts`)
  fs.writeFileSync(tmp, src)
  try {
    const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
    const b = esbuild.buildSync({
      entryPoints: [tmp],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'silent'
    })
    const Module = require('module')
    const m = new Module()
    m._compile(b.outputFiles[0].text, path.join(SVC, '__parse.js'))
    return m.exports
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/** 同一批断言，返回 { pass, fail, lines }。 */
function runScenarios(ts) {
  let pass = 0
  let fail = 0
  const lines = []
  const assert = (n, cond, d) => {
    if (cond) {
      pass++
      lines.push(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
    } else {
      fail++
      lines.push(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
    }
  }
  const eq = (n, got, want) => assert(n, JSON.stringify(got) === JSON.stringify(want), `${JSON.stringify(got)}（期望 ${JSON.stringify(want)}）`)

  /* 1. 新提交：parseCardSeqs 的期望输出（直接断言期望，不比对另一份实现）。 */
  const EXPECT = [
    ['feat: 修 Deva-21 / fix x', [21]],
    ['feat: 修 Deva-22 Deva-23 / fix', [22, 23]],
    ['feat(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar', [21]],
    ['feat: 修 deva-23 / lowercase', [23]],
    ['feat: 修 Deva-34 / 大小写混写', [34]],
    ['feat!: 破坏性 Deva-31 / breaking', [31]],
    ['feat(test): 有 scope Deva-32 / scoped', [32]],
    ['feat: 修 Deva-21，顺带补注释 / cjk after', [21]],
    ['feat: 多个 Deva-5 Deva-5 Deva-6', [5, 6]],
    ['fix: 修 Deva-9 / ref Deva-999', [9]],
    ['feat: 修 Deva-0 / zero', []],
    ['feat: 修 Deva-1234567 / huge', []],
    ['feat: 修 Deva-21 Deva-1234567 / mixed', [21]],
    ['feat: 修 Deva21 / no dash', []],
    ['feat: 修 Devax-12 / glued', []],
    /* 旧格式已废弃：新提交不认 `#N`（半角与全角都不认）。 */
    ['feat: 修 #34 / old', []],
    ['feat: 修 ＃34 / old full-width', []],
    /* 卡号可选：没有卡号就是 []，不是错误。 */
    ['feat: 没有卡号 / no card', []],
    ['fix: 只是改了注释 / only comments', []],
    /* `[skip-board]` 不再是特殊标记：它只是普通文本，中文侧有卡号照常解析。 */
    ['feat: 加了东西 Deva-1 [skip-board]', [1]],
    ['feat: x [skip-board]', []],
    /* 豁免 type 与 merge / revert / fixup! / squash! 返回 []。 */
    ['chore: 清理', []],
    ['docs(readme): 更新说明 Deva-7 / update readme', []],
    ['Merge branch dev into main', []],
    ['revert: 回退某提交 Deva-3', []],
    ['fixup! feat: x Deva-1', []],
    ['squash! feat: x Deva-2', []],
    ['', []]
  ]
  for (const [msg, want] of EXPECT) eq(`parseCardSeqs(${JSON.stringify(msg)}) = ${JSON.stringify(want)}`, ts.parseCardSeqs(msg), want)

  /* 2. 历史宽松版：两种写法都认，新格式在前；豁免同样跳过。 */
  const LEGACY = [
    ['feat: 修 Deva-21 / new', [21]],
    ['feat: 修 #21 / old', [21]],
    ['feat: 修 ＃21 / old full-width', [21]],
    ['feat: 修 #21 Deva-22 / mixed', [22, 21]],
    ['chore: 清理 #21', []],
    ['feat: 没有卡号 / no card', []]
  ]
  for (const [msg, want] of LEGACY) eq(`parseLegacyCardSeqs(${JSON.stringify(msg)}) = ${JSON.stringify(want)}`, ts.parseLegacyCardSeqs(msg), want)

  return { pass, fail, lines }
}

function main() {
  if (BREAK) {
    const ts = loadTs(true)
    if (!ts) process.exit(1)
    const r = runScenarios(ts)
    console.log('反向验证（把卡号正则换成只认旧写法 #N，断言应变红）')
    for (const l of r.lines) console.log(l)
    console.log(`\n结果：PASS ${r.pass} / FAIL ${r.fail}`)
    process.exit(r.fail > 0 ? 0 : 1)
  }
  const ts = loadTs(false)
  if (!ts) process.exit(1)
  const r = runScenarios(ts)
  console.log('提交信息卡号解析（TS 单一实现）')
  for (const l of r.lines) console.log(l)
  console.log(`\n结果：PASS ${r.pass} / FAIL ${r.fail}`)
  process.exit(r.fail ? 1 : 0)
}

main()

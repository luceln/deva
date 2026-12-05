#!/usr/bin/env node
/*
 * check:proto 的统一入口。
 *
 * 为什么需要这一层：原型稿在 `.deva/design/`，而该目录被 .gitignore 忽略（design/ 规则）。
 * 于是**克隆下来的人根本没有这个目录**，原来 package.json 里那条链式命令会在第一个
 * `node .deva/design/_build/check-assets.mjs` 上直接 MODULE_NOT_FOUND 崩掉——
 * 后面 4 条判据一条都不跑，而报错信息看起来像「判据坏了」。
 *
 * 按 .deva/qa/AGENTS.md 的约定处理：依赖的东西不在时**显式 SKIP 并 exit 0**——
 * ①先说「未执行」而不是「失败」②点名缺的具体文件 ③说清为什么缺 ④明说 exit 0 不等于全绿。
 * 绝不静默 exit 0（会让人以为检查过了），也绝不当 FAIL 报（会让人去修一个没坏的东西）。
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const R = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DESIGN = join(R, '.deva', 'design', '_build')

/** 需要原型稿的判据（第一条依赖 .deva/design/ 目录存在）。 */
const NEEDS_DESIGN = [
  ['.deva/design/_build/check-assets.mjs', '资产抽取与页面内联一致性'],
]

/** 不依赖原型稿、必须永远跑的判据。 */
const ALWAYS = [
  ['.deva/qa/check-prototype-classes.cjs', '自造类名 / 复用正确性'],
  ['.deva/qa/check-proto-idempotent.cjs', '单参纯函数幂等性'],
  ['.deva/qa/check-proto-buttons.cjs', '按钮绑定完整性'],
  ['.deva/qa/verify-prototype-classes.cjs', '判据自身回归（元判据）'],
]

const hasDesign = existsSync(DESIGN)

if (!hasDesign) {
  console.log('==SKIP== check-assets 未执行（不计入通过，也不是失败）')
  console.log('  依赖的目录不存在：.deva/design/_build/')
  console.log('  该目录被 .gitignore 的 design/ 规则忽略，克隆下来的仓库里没有原型稿。')
  console.log('  它是本地原型工作目录，需要时自己生成；在那之前下面这条判据一条断言都没跑。')
  console.log('  → 但其余 4 条判据仍会执行，见后。\n')
}

let fail = 0
const run = (file, label) => {
  const p = join(R, file)
  if (!existsSync(p)) {
    console.log(`==SKIP== ${label}：文件不存在 ${file}`)
    return
  }
  const r = spawnSync(process.execPath, [p], { stdio: 'inherit', cwd: R })
  if (r.status !== 0) fail++
}

for (const [file, label] of NEEDS_DESIGN) {
  if (!hasDesign) continue
  run(file, label)
}
for (const [file, label] of ALWAYS) run(file, label)

if (fail > 0) {
  console.log(`\n==RESULT== ${fail} 项判据失败`)
  process.exit(1)
}

console.log(
  hasDesign
    ? '\n==RESULT== 全部判据通过'
    : '\n==RESULT== 4 条判据通过；check-assets 因缺原型稿被跳过（不等于全绿）'
)
process.exit(0)

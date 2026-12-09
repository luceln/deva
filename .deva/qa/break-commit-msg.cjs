#!/usr/bin/env node
/**
 * `check-commit-msg.cjs` 的**反向验证**脚本（#23）。
 *
 * 造几条应当「过」和应当「不过」的样例，把 `check-commit-msg.cjs` 当黑盒跑，确认它
 * 真能区分——而不是「什么都放行」或「什么都拒」。这不是常规判据（不进 CI 主序列），
 * 是改规则后手工跑一次的自检。
 *
 * 用法：node .deva/qa/break-commit-msg.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const SCRIPT = path.join(__dirname, 'check-commit-msg.cjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-cm-'))

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`)
}

/** 把消息写进临时文件、跑 hook，返回退出码与输出。 */
function run(msg) {
  const f = path.join(dir, `m-${Math.random().toString(36).slice(2)}.txt`)
  fs.writeFileSync(f, msg)
  const r = spawnSync(process.execPath, [SCRIPT, f], { encoding: 'utf8' })
  fs.unlinkSync(f)
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
}

const shouldPass = [
  'feat: 修 Deva-21 / fix x',
  'fix(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar',
  'feat: 修 deva-22 / lowercase ok',
  'chore: 清理',
  'feat: x [skip-board]',
  'Merge branch dev into main'
]
/* 旧写法 `#N` 也在这里：它**已废弃**，被拒才是对的。 */
const shouldFail = [
  'feat: 没有卡号 / no card',
  'fix: 只是改了注释 / only comments',
  'feat: 旧格式 #21 / old format is gone',
  'feat: 旧格式全角 ＃23 / old full-width'
]

for (const m of shouldPass) {
  const r = run(m)
  if (r.code === 0) ok(`放行「${m}」`)
  else bad(`放行「${m}」应过却拒`, r.out.trim())
}
for (const m of shouldFail) {
  const r = run(m)
  if (r.code !== 0) ok(`拒绝「${m}」`)
  else bad(`拒绝「${m}」应拒却过`, r.out.trim())
}

/* 反向：英文侧 Deva-999 不能被当卡号（若被当卡号，缺卡号的中文侧会被误判为合规）。 */
{
  const r = run('fix: 只是改了注释 / ref Deva-999')
  if (r.code !== 0) ok('英文侧 Deva-999 不顶中文侧卡号（应拒）')
  else bad('英文侧 Deva-999 被误当卡号（应拒却过）', r.out.trim())
}

try {
  fs.rmSync(dir, { recursive: true, force: true })
} catch {
  /* ignore */
}
console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail > 0 ? 1 : 0)
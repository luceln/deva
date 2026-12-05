#!/usr/bin/env node
/**
 * 反向验证：往 `chat-display.ts` 的 `floatPendingCloseouts` 注入缺陷，确认 check-closeout-display.cjs 变红。
 * 只改副本、跑完即还原（finally 保证）。
 *
 * 用法：node .deva/qa/break-closeout-float.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FILE = 'apps/desktop/src/main/services/chat-display.ts'

const INJECTIONS = [
  {
    name: '① 干脆不浮底（pending 卡留在原位，被后面的旁白埋住）',
    from: "      if (b.kind === 'reqcloseout' && b.status === 'pending') floated.push(b)",
    to: "      if (false) floated.push(b as any)"
  },
  {
    name: '② 不判 pending，done/held 也一起浮到底（已结项的历史卡被搬到最底）',
    from: "      if (b.kind === 'reqcloseout' && b.status === 'pending') floated.push(b)",
    to: "      if (b.kind === 'reqcloseout') floated.push(b)"
  },
  {
    name: '③ 把所有卡都浮底（波及 reqcard 等其它卡片顺序）',
    from: "      if (b.kind === 'reqcloseout' && b.status === 'pending') floated.push(b)",
    to: "      if ((b.kind === 'reqcloseout' && b.status === 'pending') || b.kind === 'reqcard') floated.push(b as any)"
  }
]

function runJudge() {
  try {
    return { code: 0, out: execSync('node .deva/qa/check-closeout-display.cjs', { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) }
  } catch (e) {
    return { code: e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const baseline = runJudge()
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => /\bFAIL\b/.test(l)).join('\n'))
  process.exit(1)
}

let valid = 0
let weak = 0
for (const inj of INJECTIONS) {
  const abs = path.join(ROOT, FILE)
  const orig = fs.readFileSync(abs, 'utf8')
  if (!orig.includes(inj.from)) {
    console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，跳过: ${JSON.stringify(inj.from.slice(0, 70))}`)
    weak++
    continue
  }
  try {
    fs.writeFileSync(abs, orig.replace(inj.from, inj.to), 'utf8')
    const r = runJudge()
    const failed = (r.out.match(/^  FAIL /gm) || []).length
    const red = r.code !== 0 || failed > 0
    if (red) valid++
    else weak++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${failed} 条 | ${red ? '✅ 变红（判据有效）' : '❌ 仍全绿（判据无效！）'}`)
    r.out.split('\n').filter((l) => /^\s+FAIL /.test(l)).slice(0, 6).forEach((l) => console.log('   ', l.trim()))
  } finally {
    fs.writeFileSync(abs, orig, 'utf8')
  }
}

const final = runJudge()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条变红${weak ? `（${weak} 条未生效）` : ''}`)
try {
  const d = execSync(`git diff --stat -- ${FILE}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：\n' + d.trim())
} catch { /* ignore */ }
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)
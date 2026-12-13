#!/usr/bin/env node
/**
 * 反向验证 `repro-2b.ts` 的 model 级合并判据（`#7` 那一组）。
 *
 * 注入内容：把同 id provider 的合并改回**当前（改之前）的实现**——整份用 incoming 覆盖，
 * 不做 models 逐条合并。这正是 magpie 新增模型被陈旧快照抹掉的那个行为。
 *
 * 期望：
 *  · `#7 磁盘新增的模型被追加保留（末尾）` 必须变红（incoming 只有 a-model，b-model 被抹掉）；
 *  · 同一场景的其余断言（声明删除 / incoming 顺序 / 簿记键不落盘）应仍绿——
 *    它们不依赖「追加保留」，还是绿才说明红的是 ① 而不是整段崩掉。
 *
 * 跑法：node .deva/qa/break-merge-models.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FILE = 'apps/desktop/src/main/services/config.ts'

const INJECTION = {
  name: '① 同 id provider 整份覆盖（改回旧实现）',
  from: [
    '    const fromIncoming = inById.get(id)',
    '    // 同 id 用 incoming 覆盖，但 models 数组逐条合并（外部新增的模型要留住，用户删的靠 removedModels 声明）',
    '    merged.push(fromIncoming ? mergeProviderModels(fromIncoming, p, removedModels.get(id)) : p)'
  ].join('\n'),
  to: '    merged.push(inById.get(id) ?? p)',
  mustRed: ['#7 磁盘新增的模型被追加保留（末尾）'],
  mustStayGreen: ['#7 removedModels 里声明的 b-model 被删', '#7b 合并结果里没有 removedModels 键']
}

function runMerge() {
  try {
    return { code: 0, out: execSync('node .deva/qa/repro-2b.cjs merge', { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) }
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const ABS = path.join(ROOT, FILE)
const baseline = runMerge()
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => /\bFAIL\b/.test(l)).join('\n'))
  process.exit(1)
}

const orig = fs.readFileSync(ABS, 'utf8')
let exitCode = 1
try {
  if (!orig.includes(INJECTION.from)) {
    console.log(`\n${INJECTION.name}\n  ⚠️ 锚点没找到，无法注入`)
    process.exit(1)
  }
  fs.writeFileSync(ABS, orig.replace(INJECTION.from, INJECTION.to), 'utf8')
  const r = runMerge()
  const fails = (r.out.match(/^FAIL .*/gm) || []).map((l) => l.trim())
  const redHit = INJECTION.mustRed.filter((id) => fails.some((f) => f.startsWith(`FAIL ${id}`)))
  const stayGreenViolated = INJECTION.mustStayGreen.filter((id) => fails.some((f) => f.startsWith(`FAIL ${id}`)))
  const ok = redHit.length === INJECTION.mustRed.length && stayGreenViolated.length === 0
  console.log(`\n${INJECTION.name}`)
  console.log(`  退出码 ${r.code} | FAIL ${fails.length} 条 | 期望变红命中 ${redHit.length}/${INJECTION.mustRed.length} | 误红 ${stayGreenViolated.length}`)
  console.log(`  ${ok ? '✅ 变红且只红在预期处' : '❌ 反向验证不成立'}`)
  fails.forEach((l) => console.log('   ', l))
  if (stayGreenViolated.length > 0) console.log('   误红了：', stayGreenViolated.join(' / '))
  exitCode = ok ? 0 : 1
} finally {
  fs.writeFileSync(ABS, orig, 'utf8')
}

const final = runMerge()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${exitCode === 0 && final.code === 0 ? '1 / 1' : '0 / 1'}`)
try {
  const d = execSync(`git diff --stat -- ${FILE}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含真实改动，无注入残留）：\n' + d.trim())
} catch {
  /* ignore */
}
process.exit(exitCode === 0 && final.code === 0 ? 0 : 1)

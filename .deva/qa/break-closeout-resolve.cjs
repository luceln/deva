#!/usr/bin/env node
/**
 * 反向验证：往 `req-resolve.ts` 注入缺陷，确认 check-closeout-resolve.cjs 会变红。
 * 只改副本、跑完即还原（finally 保证）。
 *
 * 用法：node .deva/qa/break-closeout-resolve.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FILE = 'apps/desktop/src/main/services/req-resolve.ts'

const INJECTIONS = [
  {
    /* 本轮 Bug4：删掉「四组全空拒入库」→ 降级手填态四组空着也能落一张空结项卡、卡移出在看板。 */
    name: '① 四组全空也入库（Bug4：落一张四组全空的已结项卡）',
    from: '  if (!values.stable1 && !values.stable2 && !values.improve1 && !values.improve2)\n    return fail(s, toolUseId, \'empty-closeout\', \'至少填写一组结项内容再入库\')\n',
    to: ''
  },
  {
    /* 既有：确认入库不真正写板（把 closeoutCard 换成直接成功）→ C2/C3 红。 */
    name: '② 确认入库却不写板（closeoutCard 不落盘）',
    from: '  const r = closeoutCard(card.id, values)',
    to: '  const r = { ok: true as const, card }'
  }
]

function runJudge() {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/check-closeout-resolve.cjs', {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
      })
    }
  } catch (e) {
    return { code: e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const baseline = runJudge()
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => /^\s+FAIL /.test(l)).join('\n'))
  process.exit(1)
}

let valid = 0
let weak = 0
for (const inj of INJECTIONS) {
  const abs = path.join(ROOT, FILE)
  const orig = fs.readFileSync(abs, 'utf8')
  if (!orig.includes(inj.from)) {
    console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，跳过。找的是: ${JSON.stringify(inj.from.slice(0, 80))}`)
    weak++
    continue
  }
  try {
    fs.writeFileSync(abs, orig.replace(inj.from, inj.to), 'utf8')
    const r = runJudge()
    const failed = (r.out.match(/^\s+FAIL /gm) || []).length
    const red = r.code !== 0 || failed > 0
    if (red) valid++
    else weak++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${failed} 条 | ${red ? '✅ 变红（判据有效）' : '❌ 仍全绿（判据无效！）'}`)
    if (failed)
      r.out
        .split('\n')
        .filter((l) => /^\s+FAIL /.test(l))
        .slice(0, 6)
        .forEach((l) => console.log('   ', l.trim()))
  } finally {
    fs.writeFileSync(abs, orig, 'utf8')
  }
}

const final = runJudge()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条变红${weak ? `（${weak} 条未生效）` : ''}`)
try {
  const d = execSync(`git diff --stat -- ${FILE}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：')
  console.log(d.trim())
} catch {
  /* ignore */
}
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)

#!/usr/bin/env node
/**
 * 反向验证 `check-closeout-display.cjs` 的第 4 节（待确认结项卡**留在原锚点**）。
 *
 * `displayOf` 以前有个 `floatPendingCloseouts`，把 `pending` 的 `reqcloseout` 搬到气泡序列末尾。
 * G 卡改由输入框上方的停靠区显示后，那条搬运动作撤掉了——同一张卡若两个显示位都在，就会出现两张。
 *
 * 只改副本、跑完即还原（finally 保证）。两次注入都把旧实现**加回去**，看第 4 节会不会变红：
 *  ① 原样加回：只搬 `pending` 的（等于回到改之前）→ DB16 / DB17 必须变红；
 *  ② 放宽成不判 status 全搬 → DB19 / DB21（done / held 也在原位）必须变红。
 *
 * 做法：把 `displayOf` 改名成 `displayOfRaw`，在文件末尾追加一个「先取原结果、再搬」的包装。
 * 为什么不用一行替换：搬运动作是二十来行，一行注入表达不出来；而重命名 + 追加能保证
 * 注入进去的就是旧实现原样，不是「大致等价的东西」。
 *
 * 用法：node .deva/qa/break-closeout-norefloat.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FILE = 'apps/desktop/src/main/services/chat-display.ts'
const ANCHOR = 'export function displayOf(s: StoredSession): DisplayMessage[] {'

/** 旧实现的搬运段；`cond` 是搬哪些块的条件。 */
const wrapper = (cond) => `
/* ── 以下是 break-closeout-norefloat.cjs 注入的旧实现，跑完由 finally 还原 ── */
export function displayOf(s: StoredSession): DisplayMessage[] {
  const out = displayOfRaw(s)
  const floated: DisplayBlock[] = []
  let changed = false
  const stripped = out.map((m) => {
    if (m.role !== 'assistant') return m
    const keep: DisplayBlock[] = []
    for (const b of m.blocks) {
      if (${cond}) floated.push(b)
      else keep.push(b)
    }
    if (keep.length === m.blocks.length) return m
    changed = true
    return { ...m, blocks: keep }
  })
  if (!changed) return out
  const cleaned = stripped.filter((m) => m.role !== 'assistant' || m.blocks.length > 0)
  const last = cleaned[cleaned.length - 1]
  if (last?.role === 'assistant')
    return [...cleaned.slice(0, -1), { ...last, blocks: [...last.blocks, ...floated] }]
  return [...cleaned, { role: 'assistant', blocks: floated }]
}
`

const INJECTIONS = [
  {
    name: '① 把旧实现原样加回：只搬 pending 的 reqcloseout（回到改之前）',
    cond: "b.kind === 'reqcloseout' && b.status === 'pending'",
    expect: ['DB16', 'DB17']
  },
  {
    name: '② 放宽成不判 status、所有 reqcloseout 都搬',
    cond: "b.kind === 'reqcloseout'",
    expect: ['DB19', 'DB21']
  }
]

function runJudge() {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/check-closeout-display.cjs', { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    }
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const ABS = path.join(ROOT, FILE)
const baseline = runJudge()
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => /\bFAIL\b/.test(l)).join('\n'))
  process.exit(1)
}

let valid = 0
for (const inj of INJECTIONS) {
  const orig = fs.readFileSync(ABS, 'utf8')
  if (!orig.includes(ANCHOR)) {
    console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，跳过: ${JSON.stringify(ANCHOR)}`)
    continue
  }
  try {
    fs.writeFileSync(ABS, orig.replace(ANCHOR, 'function displayOfRaw(s: StoredSession): DisplayMessage[] {') + wrapper(inj.cond), 'utf8')
    const r = runJudge()
    const fails = (r.out.match(/^\s+FAIL .*/gm) || []).map((l) => l.trim())
    const hit = inj.expect.filter((id) => fails.some((f) => f.startsWith(`FAIL ${id}`)))
    const red = r.code !== 0 || fails.length > 0
    if (red && hit.length === inj.expect.length) valid++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${fails.length} 条 | 期望变红的 ${inj.expect.join('/')} 命中 ${hit.length}/${inj.expect.length}`)
    console.log(`  ${red ? '✅ 变红' : '❌ 仍全绿（判据无效！）'}`)
    fails.slice(0, 8).forEach((l) => console.log('   ', l))
  } finally {
    fs.writeFileSync(ABS, orig, 'utf8')
  }
}

const final = runJudge()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条`)
try {
  const d = execSync(`git diff --stat -- ${FILE}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：\n' + d.trim())
} catch { /* ignore */ }
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)

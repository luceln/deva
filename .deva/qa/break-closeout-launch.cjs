#!/usr/bin/env node
/**
 * 反向验证：往 `board-closeout-launch.ts` 注入缺陷，确认 check-closeout-launch.cjs 变红。
 * 只改副本、跑完即还原（finally 保证）。
 *
 * 用法：node .deva/qa/break-closeout-launch.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FILE = 'apps/desktop/src/main/services/board-closeout-launch.ts'

const INJECTIONS = [
  {
    name: '① 去掉扫描兜底（activeModelId 悬空后直接 no-model，用户被挡在门外）',
    from: '  const scanned = firstAvailableModel()\n  if (scanned) return toConfig(scanned)',
    to: '  const scanned = null as ResolvedModel | null\n  if (scanned) return toConfig(scanned)'
  },
  {
    name: '② 扫描不跳过停用的 provider（取到已停用的 → 等于没模型）',
    from: "  return !!p && p.enabled !== false && (p.purpose ?? 'llm') === 'llm'",
    to: "  return !!p && (p.purpose ?? 'llm') === 'llm'"
  },
  {
    name: '③ 扫描不跳过停用的模型（取到已停用的模型）',
    from: "    if (m && typeof m.id === 'string' && m.id && m.enabled !== false) return m.id",
    to: "    if (m && typeof m.id === 'string' && m.id) return m.id"
  },
  {
    name: '④ 有会话但无模型时发空壳通知、返回 ok:true（旧 bug：文案落到「稍后重试」）',
    from: "    if (!resolved) return { ok: false, reason: 'no-model', message: '没有可用模型，无法发起结项对话' }",
    to: '    if (!resolved) { enqueueNotice(sid, { toolUseId: `x-${Date.now()}`, headline: \'x\', body: noticeBody(card), wake: true, model: { adapter: \'openai\', providerId: \'\', baseURL: \'\', model: \'\' } as ChatModelConfig }); return { ok: true, sessionId: sid, created: false } }'
  },
  {
    /* 本轮真缺陷：用途判 `kind` 而非 `purpose`。真实 provider kind=custom/official → 全被跳过。 */
    name: '⑤ 用途判据误用 kind 而非 purpose（真缺陷：kind=custom/official 全被跳过 → 扫描恒空）',
    from: "  return !!p && p.enabled !== false && (p.purpose ?? 'llm') === 'llm'",
    to: "  return !!p && p.enabled !== false && ((p as any).kind ?? 'llm') === 'llm'"
  },
  {
    /* 本轮 Bug1：复用分支不把兜底模型写回 session.model → 起轮体检仍按失效引用抛「模型不可用」。 */
    name: '⑥ 复用会话时不写回可用模型（Bug1：扫描到却起轮抛「模型不可用」）',
    from: '    if (sess && sess.model && !resolveModelRefOrNull(sess.model)) {',
    to: '    if (false) {'
  }
]

function runJudge() {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/check-closeout-launch.cjs', {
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
    const failed = (r.out.match(/^  FAIL /gm) || []).length + (r.out.match(/^\s+FAIL /gm) || []).length
    const red = r.code !== 0 || failed > 0
    if (red) valid++
    else weak++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${failed} 条 | ${red ? '✅ 变红（判据有效）' : '❌ 仍全绿（判据无效！）'}`)
    r.out
      .split('\n')
      .filter((l) => /FAIL/.test(l))
      .filter((l) => !/共 \d+ 个场景/.test(l))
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
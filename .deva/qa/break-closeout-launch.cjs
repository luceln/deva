#!/usr/bin/env node
/**
 * 反向验证：往 `board-closeout-launch.ts` 注入缺陷，确认 check-closeout-launch.cjs 变红。
 * 只改副本、跑完即还原（finally 保证）。
 *
 * 本文件只覆盖「结项启动」本体（有会话复用 / 无会话新建 / 拒绝 / no-model）。
 * 模型扫描兜底（activeModelId 悬空 / purpose 判据 / session.model 写回）的反注入随「模型默认选择兜底」
 * 那条线一起提交，见 break-closeout-launch 的完整版。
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
    name: '① 有会话但无模型时发空壳通知、返回 ok:true（旧 bug：文案落到「稍后重试」）',
    from: "    if (!resolved) return { ok: false, reason: 'no-model', message: '没有可用模型，无法发起结项对话' }",
    to: '    if (!resolved) { enqueueNotice(sid, { toolUseId: `x-${Date.now()}`, headline: \'x\', body: noticeBody(card), wake: true, model: { adapter: \'openai\', providerId: \'\', baseURL: \'\', model: \'\' } as ChatModelConfig }); return { ok: true, sessionId: sid, created: false } }'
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

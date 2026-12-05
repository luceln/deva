#!/usr/bin/env node
/**
 * 反向验证：往真实现里注入缺陷，确认 check-closeout-reanalyze.cjs 会变红。
 * 只改副本、跑完即还原（finally 保证）。
 *
 * 用法：node .deva/qa/break-closeout-reanalyze.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const RESOLVE = 'apps/desktop/src/main/services/req-resolve.ts'
const PROPOSAL = 'apps/desktop/src/main/services/req-proposal.ts'
const PROTO = 'apps/desktop/src/shared/chat-protocol.ts'

const INJECTIONS = [
  {
    name: '① reanalyze 顺手把卡结项了（写板——数据级破坏）',
    file: RESOLVE,
    from: '  /* ② 不写板、不回灌：AI 不在循环里（回合早结束），没有 tool_result 可写；它会被通知叫起来。 */\n  saveProject(s.id)',
    to: '  closeoutCard(card.id, { stable1: "x", stable2: "", improve1: "", improve2: "" })\n  saveProject(s.id)'
  },
  {
    name: '② 不打回「分析中」（卡上什么都不变，用户看不出在重算）',
    file: RESOLVE,
    from: "        status: 'pending',\n        seed: { ...seed, groups: { stable1: [], stable2: [], improve1: [], improve2: [] } },\n        refresh: toolUseId",
    to: "        status: 'pending',\n        seed: { ...seed },\n        refresh: toolUseId"
  },
  {
    name: '③ 不写 refresh 指针（AI 新结果另开一条边车 → 两张卡）',
    file: RESOLVE,
    from: '        refresh: toolUseId\n',
    to: ''
  },
  {
    name: '④ 不投通知（卡永远停在「分析中」转圈）',
    file: RESOLVE,
    from: '  notifyReanalyze(s, card, model)\n',
    to: ''
  },
  {
    name: '④b 无模型时也让起轮（构造空壳 → 上游才报错；Bug3）',
    file: RESOLVE,
    from: "  if (!model)\n    return { ok: false, error: 'no-model', message: '没有可用模型，无法重新分析——请先在设置里选一个模型' }",
    to: "  // 撤掉 no-model 守卫（Bug3 注入）"
  },
  {
    name: '④c 会话模型失效时不写回（Bug1 同源：起轮体检抛「模型不可用」）',
    file: RESOLVE,
    from: '  if (!fromSession && s.model) s.model = `${model.providerId}:${model.model}`\n',
    to: ''
  },
  {
    name: '⑤ 回填条件放宽（已处置的终态也覆盖 → 卡片复活）',
    file: PROPOSAL,
    from: "    if (owner && owner.status === 'pending' && !owner.error) {",
    to: '    if (owner) {'
  },
  {
    name: '⑤b 回填不校验 seed.kind（别的卡种被写进结项条目；Bug2）',
    file: PROPOSAL,
    from: "    (id) => props[id]?.refresh && props[id]?.seed.kind === seed.kind",
    to: '    (id) => props[id]?.refresh'
  },
  {
    name: '⑥ 回填整个失效（新种子按自己 id 另开一条）',
    file: PROPOSAL,
    from: '    if (owner && owner.status === \'pending\' && !owner.error) {',
    to: '    if (false) {'
  },
  {
    name: '⑦ 协议删掉 reanalyze（前端传不进这个动作）',
    file: PROTO,
    from: "  | 'reanalyze'",
    to: ''
  },
  {
    name: '⑧ 卡条件放宽（已结项 / 不在实现中也让它重算）',
    file: RESOLVE,
    from: "  if (isClosed(card))\n    return fail(s, toolUseId, 'closed', `#${card.seq}「${card.title}」已经结项过了，不需要重新分析`)\n",
    to: ''
  }
]

function runJudge() {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/check-closeout-reanalyze.cjs', {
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
  const abs = path.join(ROOT, inj.file)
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
  const d = execSync(`git diff --stat -- ${RESOLVE} ${PROPOSAL} ${PROTO}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：')
  console.log(d.trim())
} catch {
  /* ignore */
}
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)
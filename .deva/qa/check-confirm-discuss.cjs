#!/usr/bin/env node
/**
 * 判据：#240 确认卡 `discuss` 中间态（用户对某张需求卡「有疑问，想先问清楚」）。
 *
 * ## 守什么
 *
 * 1. **不结案**：`resolveReq(..., 'discuss')` 之后，那条提议的边车 `status` 仍为 `pending`
 *    （卡片留在停靠区，可继续确认 / 驳回），且 `messages` 一条都不改（不落 tool_result、不追加消息）。
 * 2. **唤醒了 AI**：投递了一条 `wake:true` 的通知。
 * 3. **带得上「讨论的是哪一条」**（F3）：通知正文要带被讨论提案的**身份与内容**（从真实 seed 取），
 *    不能只写「用户对这张卡有疑问」——同类卡多张 / 同卡多条决策时要能精确定位：
 *    · 多张同类草稿：一张条正文只提被讨论那张的卡号标题，不提另一张；
 *    · 同卡多条决策：按 conclusion 区分，只提被讨论那条的结论；
 *    · B 建卡提案：带工具入参标题 + 种子描述；
 *    · 空 note：照样能定位，且不出现「补充说明」；
 *    · 非空 note：原话原样以「用户补充说明：<note>」带进通知正文（`payload.note` 真的传到了 `textDiscuss`）。
 * 4. **只陈述用户动作**：不替用户表态（不出现「希望 / 要求 / 认为 / 认可」）。
 *
 * ## 观察方式（照 `check-board-action-notice.cjs`）
 *
 * 上锁 `busySessions`，让 `flushBoardNotices → enqueueNotice → wakeForNotices` 因 `historyLocked`
 * 早退、不把通知消费掉；这样能观察到「投递出去的那条通知」本身，而不是让它真起一轮。
 *
 * 状态读真实内存会话（`ensureSession` 建的），不是断源码字符串。
 *
 * 用法：node .deva/qa/check-confirm-discuss.cjs [--scenario=<名>]
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

let pass = 0
let fail = 0
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const ok = (n, cond, d) => (cond ? (pass++, console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)) : bad(n, d))
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const SID = 'sess-discuss'

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'confirm-discuss')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as R from ${JSON.stringify(path.join(SRC_MAIN, 'req-resolve'))}`,
      `export * as notice from ${JSON.stringify(path.join(SRC_MAIN, 'board-notice'))}`,
      `export * as bg from ${JSON.stringify(path.join(SRC_MAIN, 'background-tasks'))}`,
      `export * as locks from ${JSON.stringify(path.join(SRC_MAIN, 'chat-locks'))}`,
      `export * as store from ${JSON.stringify(path.join(SRC_MAIN, 'chat-store'))}`
    ].join('\n')
  )
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

/* 种子工厂：只填 discuss 用得到的字段，够重建 / 定位即可。 */
const draftSeed = (over = {}) => ({ kind: 'reqdraft', cardId: 'c-draft', seq: 1, title: '草稿卡', columnLabel: '待澄清', sessionTitle: '讨论会话', ...over })
const decisionSeed = (over = {}) => ({ kind: 'reqdecision', cardId: 'd-card', seq: 2, title: '决策卡', cardTitle: '决策卡', conclusion: '结论', reason: '', stage: 'detail', ...over })
const bSeed = (over = {}) => ({ kind: 'reqcard', projectId: 'p1', sessionTitle: '讨论会话', description: '顶部导航加登录入口', ...over })

/** 带一条 tool_use（B 卡标题从入参取）的最小消息。 */
const msgWithToolUse = (toolUseId, input) => [
  { role: 'user', content: 'go' },
  { role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: toolUseId, name: 'board_propose_create', input }] },
  { role: 'user', content: [{ type: 'tool_result', toolUseId, content: 'ok', isError: false }] }
]

const SPECS = {
  'discuss-draft': {
    proposals: { 'tu-x': { status: 'pending', seed: draftSeed() } }, discuss: 'tu-x',
    includes: ['#1', '草稿卡']
  },
  'discuss-decision': {
    proposals: { 'tu-x': { status: 'pending', seed: decisionSeed() } }, discuss: 'tu-x',
    includes: ['#2', '决策卡', '结论']
  },
  /* 同类多张：讨论 tu-a，正文只提甲卡，不提乙卡。 */
  'distinct-drafts': {
    proposals: {
      'tu-a': { status: 'pending', seed: draftSeed({ cardId: 'c-a', seq: 1, title: '甲卡' }) },
      'tu-b': { status: 'pending', seed: draftSeed({ cardId: 'c-b', seq: 2, title: '乙卡' }) }
    },
    discuss: 'tu-a', includes: ['#1', '甲卡'], excludes: ['#2', '乙卡']
  },
  /* 同卡多条决策：讨论 tu-d1，按 conclusion 只提「用方案A」。 */
  'distinct-decisions': {
    proposals: {
      'tu-d1': { status: 'pending', seed: decisionSeed({ conclusion: '用方案A' }) },
      'tu-d2': { status: 'pending', seed: decisionSeed({ conclusion: '用方案B' }) }
    },
    discuss: 'tu-d1', includes: ['用方案A'], excludes: ['用方案B']
  },
  /* 空 note：仍能定位，且不出现「补充说明」。 */
  'empty-note': {
    proposals: { 'tu-x': { status: 'pending', seed: decisionSeed({ conclusion: '这个方案' }) } }, discuss: 'tu-x',
    includes: ['#2', '决策卡', '这个方案'], forbidNote: true
  },
  /* 非空 note（#240 携带 payload）：原话原样带进通知，且照常定位 + wake:true。 */
  'with-note': {
    proposals: { 'tu-x': { status: 'pending', seed: draftSeed({ cardId: 'c-note', seq: 7, title: '带疑问的草稿' }) } },
    discuss: 'tu-x',
    payload: { note: '这个要不要拆成两步做？' },
    includes: ['#7', '带疑问的草稿', '用户补充说明：这个要不要拆成两步做？']
  },
  /* B 建卡提案：带工具入参标题 + 种子描述。 */
  'b-title-desc': {
    proposals: { 'tu-b': { status: 'pending', seed: bSeed() } }, discuss: 'tu-b',
    messages: msgWithToolUse('tu-b', { title: '新建登录页' }),
    includes: ['新建登录页', '登录入口']
  }
}

async function runScenario(scen) {
  const M = await buildBundle()
  const boardFile = path.join(process.env.DEVA_HOME, 'board.json')
  fs.writeFileSync(boardFile, JSON.stringify({ version: 1, lastSeq: 2, projects: [{ id: 'p1', name: '测试项目' }], cards: [] }, null, 2))

  const spec = SPECS[scen]
  const s = M.store.ensureSession(SID, { personaId: 'general' })
  s.title = '讨论会话'
  s.createdAt = 1
  s.updatedAt = 1
  s.messages = spec.messages ?? [{ role: 'user', content: 'go' }]
  s.reqproposals = spec.proposals

  /* 上锁：让投递通知不真起轮、也不被消费（`historyLocked` 早退不删）。 */
  M.locks.busySessions.set(SID, 'turn-test')

  const beforeMsgs = JSON.stringify(s.messages)
  const r = M.R.resolveReq(SID, spec.discuss, 'discuss', spec.payload)

  /* ① 不结案：ok + 边车仍 pending + messages 不动。 */
  eq('D1 discuss 被受理（ok）', r.ok, true)
  eq('D2 回执 status 仍 pending（界面不收终态）', r.status, 'pending')
  eq('D3 边车终态没被改（仍 pending）', M.store.getSession(SID).reqproposals[spec.discuss].status, 'pending')
  eq('D4 messages 一条都没改（不落 tool_result）', JSON.stringify(M.store.getSession(SID).messages), beforeMsgs)

  /* ② 触发了一条 wake:true 通知。 */
  M.notice.flushBoardNotices(SID)
  const q = M.bg.pendingNotices.get(SID) ?? []
  eq('W1 投递了一条通知', q.length, 1)
  eq('W2 这条通知唤醒 AI（wake:true）', q[0] && q[0].wake, true)
  const body = q[0] ? q[0].body : ''
  ok('W3 正文陈述了「有疑问 / 想先问清楚」', /疑问|问清楚/.test(body), body.replace(/\n/g, '⏎'))
  ok('W4 正文不替用户表态（不出现「希望 / 要求 / 认为 / 认可」）', !/希望|要求|认为|认可/.test(body), body)

  /* ③ 精确定位：正文带上被讨论提案的身份与内容。 */
  for (const [i, inc] of (spec.includes ?? []).entries()) {
    ok(`L${i + 1} 正文含「${inc}」`, body.includes(inc), body.replace(/\n/g, '⏎'))
  }
  for (const [i, exc] of (spec.excludes ?? []).entries()) {
    ok(`E${i + 1} 正文不含「${exc}」（不串别的卡）`, !body.includes(exc), body.replace(/\n/g, '⏎'))
  }
  if (spec.forbidNote) ok('N0 空 note 时不出现「补充说明」', !/补充说明/.test(body), body.replace(/\n/g, '⏎'))
}

const SCENARIOS = Object.keys(SPECS)

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-cd-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    const app = path.join(root, 'app')
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] } }, null, 2))
    const env = { ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: app, TEST_HOME: home, TEST_APPDATA: app, TEST_TMP: root }
    fs.mkdirSync(env.USERPROFILE, { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(20)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

const MODE = process.argv[2] || ''
if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length)).catch((e) => { console.error('场景崩了：', e && e.stack ? e.stack : e); process.exit(1) })
} else {
  runAll()
}

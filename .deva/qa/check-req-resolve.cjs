#!/usr/bin/env node
/**
 * M2 `resolveReq`（chat:resolve-req 的真实逻辑）**端到端断言**。
 *
 * 为什么单独一个判据、不复用 `check-req-cards-m2-confirm.cjs`：
 * 那个判据只探 `setColumn` 等**能力层**，它的 `F-stale` / `N-noop` 两个场景因此只能 SKIP
 * （stale 与「板上零变化」是 `resolveReq` 这一层的规矩，不下沉到 setColumn）。
 * 本判据直接调 `resolveReq`（真入口），补上那两条，并把 C/D/F/四不/判重全部覆盖。
 *
 * 做法：esbuild 把 `req-resolve.ts` 打成一个包（electron 用桩），把真实的会话文件写进
 * 隔离的 `DEVA_HOME`，再调 `resolveReq`，逐条比对 board.json 与会话边车。
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME —— board-store 是进程级懒加载（`let loaded=false`），
 * 同进程改盘不重读（与 check-req-cards-m2-confirm.cjs 同一理由）。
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
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const SESSION = 'sess-QA'
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)
const readSession = () => JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json'), 'utf8'))
const snap = () => JSON.stringify(readBoard())
/* 取某 toolUseId 的全部 tool_result part（应当**恰好 1 条**——写回是就地改写，不是追加）。 */
const resultParts = (toolUseId) => {
  const s = readSession()
  const all = []
  for (const m of s.messages) if (Array.isArray(m.content)) for (const p of m.content) if (p.type === 'tool_result' && p.toolUseId === toolUseId) all.push(p)
  return all
}
const resultText = (toolUseId) => { const r = resultParts(toolUseId); return r.length ? r[0].content : '(无)' }

function buildReqResolve() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'reqresolve')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'req-resolve'))}\n`)
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB }
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

/* 会话文件的种法：StoredSession + 一条 assistant 的 tool_use（带入参）+ 指定的 reqproposals 边车。
 * tool_use 放在最后一条 assistant 消息里，`toolInputOf` 才能按 id 找到入参。 */
function sessionFixture(toolUseId, toolInput, proposal) {
  return {
    id: SESSION,
    title: 'QA 会话',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    messages: [
      { role: 'user', content: '搞一下' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '好的' },
          { type: 'tool_use', id: toolUseId, name: proposal.seed.kind === 'reqcard' ? 'board_propose_create' : proposal.seed.kind === 'reqdraft' ? 'board_create' : proposal.seed.kind === 'reqdecision' ? 'board_propose_decision' : 'board_move', input: toolInput }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId, content: 'ok', isError: false }] }
    ],
    reqproposals: { [toolUseId]: proposal }
  }
}

function writeHome(cards, session) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({ version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)), projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards }, null, 2))
  if (session) fs.writeFileSync(path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json'), JSON.stringify(session, null, 2))
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA-M2 卡', kind: o.kind ?? 'req', column: o.column ?? 'clarify',
  projectId: o.projectId ?? 'p1', draft: o.draft ?? false, createdAt: 1700000000000, updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000, comments: [], decisions: o.decisions ?? [], claims: o.claims ?? [],
  creator: { id: 'user', name: '本机用户' }, ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(o.closedAt ? { closedAt: o.closedAt } : {})
})

async function runScenario(scen) {
  const R = buildReqResolve()
  const resolveReq = R.resolveReq
  if (typeof resolveReq !== 'function') throw new Error('resolveReq 未导出')

  if (scen === 'C-confirm') {
    writeHome([mkCard({ id: 'c-draft', seq: 1, draft: true, column: 'clarify' })],
      sessionFixture('tu-c', { title: '草稿卡' }, { status: 'pending', seed: { kind: 'reqdraft', cardId: 'c-draft', seq: 1, title: '草稿卡', columnLabel: '待澄清', sessionTitle: 'QA 会话' } }))
    const r = resolveReq(SESSION, 'tu-c', 'confirm')
    eq('C1 resolveReq ok', r.ok, true)
    eq('C2 draft 转正式', cardOf('c-draft').draft, false)
    eq('C3 原地转正、不换列（仍 clarify）', cardOf('c-draft').column, 'clarify')
    eq('C3b enteredColumnAt 未被刷新', cardOf('c-draft').enteredColumnAt, 1700000000000)
    eq('C4 边车终态 accepted', readSession().reqproposals['tu-c'].status, 'accepted')
    return
  }

  if (scen === 'D-accept') {
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [{ id: 'dec-1', conclusion: 'QA结论', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', decidedAt: 1 }] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail' } }))
    const before = cardOf('d-card').decisions.length
    const r = resolveReq(SESSION, 'tu-d', 'accept')
    eq('D1 resolveReq ok', r.ok, true)
    const decs = cardOf('d-card').decisions
    eq('D2 decisions 不多不少（升格而非追加）', { before, after: decs.length }, { before: 1, after: 1 })
    eq('D3 那条候选升为 confirmed', decs[0].status, 'confirmed')
    return
  }

  if (scen === 'F-advance') {
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'clarify' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'clarify', to: 'clarified', basis: '' } }))
    const r = resolveReq(SESSION, 'tu-f', 'advance')
    eq('F1 resolveReq ok', r.ok, true)
    eq('F2 列变成目标列 clarified', cardOf('f-card').column, 'clarified')
    eq('F3 边车终态 done', readSession().reqproposals['tu-f'].status, 'done')
    /* F3+ 回灌：那条 tool_result 被就地改写（不是追加，仍恰好 1 条），含「已从…移到…」 */
    eq('F4 该 toolUseId 仍只有 1 条 tool_result（就地改写非追加）', resultParts('tu-f').length, 1)
    eq('F5 done 回灌含「用户确认了推进」', resultText('tu-f').includes('用户确认了推进'), true)
    eq('F6 done 回灌含目标列 clarified 的中文名', resultText('tu-f').includes('澄清确认'), true)
    eq('F7 回灌 isError=false', resultParts('tu-f')[0].isError, false)
    return
  }

  if (scen === 'F-stale') {
    /* 提议时 from='clarify'，但卡已被拖到 'building'。advance 必须 stale 且列不变。 */
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'building' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'clarify', to: 'planned', basis: '' } }))
    const s0 = snap()
    const r = resolveReq(SESSION, 'tu-f', 'advance')
    eq('S1 stale → ok:false error=stale', { ok: r.ok, error: r.error }, { ok: false, error: 'stale' })
    eq('S2 列不倒退（仍 building）', cardOf('f-card').column, 'building')
    eq('S3 板上完全没变（board.json 前后一致）', snap() === s0, true)
    eq('S4 边车转 held（过期）', readSession().reqproposals['tu-f'].status, 'held')
    /* S5 回灌：stale 也写回 AI（「已被改动」），仍恰好 1 条（就地改写） */
    eq('S5 stale 也回灌（含「已被改动」）', resultText('tu-f').includes('已被改动'), true)
    eq('S6 stale 回灌仍只有 1 条 tool_result', resultParts('tu-f').length, 1)
    return
  }

  if (scen === 'C-stale') {
    /* 提议时是草稿，但确认前卡已被别人转正（draft=false）。 */
    writeHome([mkCard({ id: 'c-draft', seq: 1, draft: false, column: 'clarify' })],
      sessionFixture('tu-c', { title: '草稿卡' }, { status: 'pending', seed: { kind: 'reqdraft', cardId: 'c-draft', seq: 1, title: '草稿卡', columnLabel: '待澄清', sessionTitle: 'QA 会话' } }))
    const s0 = snap()
    const r = resolveReq(SESSION, 'tu-c', 'confirm')
    eq('CS1 已非草稿 → stale', { ok: r.ok, error: r.error }, { ok: false, error: 'stale' })
    eq('CS2 板上没变', snap() === s0, true)
    eq('CS3 边车 held', readSession().reqproposals['tu-c'].status, 'held')
    return
  }

  if (scen === 'N-noop') {
    /* 四种「不」：不建 / 取消 / 驳回 / 先不动 → 板上必须零变化。四张卡各自的提议都种上。 */
    const cards = [
      mkCard({ id: 'b-none', seq: 1, column: 'clarify' }),
      mkCard({ id: 'c-draft', seq: 2, draft: true, column: 'clarify' }),
      mkCard({ id: 'd-card', seq: 3, column: 'building', decisions: [{ id: 'dec-1', conclusion: 'QA结论', reason: '', scope: '', stage: 'detail', status: 'proposed', decidedBy: 'ai', decidedAt: 1 }] }),
      mkCard({ id: 'f-card', seq: 4, column: 'clarify' })
    ]
    const session = sessionFixture('tu-b', { title: '新卡', kind: 'req' }, { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话' } })
    // 其余三张卡的提议追加到同一边车（各自 tool_use 也追加）
    for (const [tid, seed, input, name] of [
      ['tu-c', { kind: 'reqdraft', cardId: 'c-draft', seq: 2, title: '草稿卡', columnLabel: '待澄清', sessionTitle: 'QA 会话' }, { title: '草稿卡' }, 'board_create'],
      ['tu-d', { kind: 'reqdecision', cardId: 'd-card', seq: 3, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail' }, { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, 'board_propose_decision'],
      ['tu-f', { kind: 'reqadvance', cardId: 'f-card', seq: 4, title: 'T', from: 'clarify', to: 'clarified', basis: '' }, { cardId: 'f-card' }, 'board_move']
    ]) {
      session.reqproposals[tid] = { status: 'pending', seed }
      session.messages[1].content.push({ type: 'tool_use', id: tid, name, input })
      /* 每个 tool_use 都要有对应 tool_result（标准布局：同一条 assistant 的多个 tool_use →
       * 下一条 user 里各有 result）。缺了它们，writeBackResult 找不到就地改写的位置。 */
      session.messages[2].content.push({ type: 'tool_result', toolUseId: tid, content: 'ok', isError: false })
    }
    writeHome(cards, session)
    const s0 = snap()
    const rb = resolveReq(SESSION, 'tu-b', 'dismiss')   // 不建
    const rc = resolveReq(SESSION, 'tu-c', 'cancel')    // 取消
    const rd = resolveReq(SESSION, 'tu-d', 'reject')    // 驳回
    const rf = resolveReq(SESSION, 'tu-f', 'hold')      // 先不动
    eq('N1 四种「不」都返回 ok', [rb.ok, rc.ok, rd.ok, rf.ok], [true, true, true, true])
    eq('N2 板上一个字节都没变', snap() === s0, true)
    eq('N3 四张卡各落终态', ['tu-b', 'tu-c', 'tu-d', 'tu-f'].map((t) => readSession().reqproposals[t].status), ['rejected', 'rejected', 'rejected', 'held'])
    /* N4-N7 回灌：四种「不」各写回一条（只陈述事实），且都恰好 1 条 */
    eq('N4 B「不建」回灌含「拒绝了这个建卡提议」', resultText('tu-b').includes('拒绝了这个建卡提议'), true)
    eq('N5 C「取消」回灌含「仍是草稿，没有改动」', resultText('tu-c').includes('仍是草稿，没有改动'), true)
    eq('N6 D「驳回」回灌含「驳回了这个决策候选，没有入库」', resultText('tu-d').includes('驳回了这个决策候选，没有入库'), true)
    eq('N7 F「先不动」回灌含「暂不认可这次推进」且不含「按用户意见」（不替用户表态）',
      { hasFact: resultText('tu-f').includes('暂不认可这次推进'), noOpinion: resultText('tu-f').includes('按用户意见') }, { hasFact: true, noOpinion: false })
    eq('N8 四条回灌都恰好 1 条 tool_result', ['tu-b', 'tu-c', 'tu-d', 'tu-f'].map((t) => resultParts(t).length), [1, 1, 1, 1])
    return
  }

  if (scen === 'N-noop-control') {
    /* 对照组：同样的板子，走「确认」路径必须让 board.json 变（证明 N2 不是恒真）。 */
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'clarify' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'clarify', to: 'clarified', basis: '' } }))
    const s0 = snap()
    resolveReq(SESSION, 'tu-f', 'advance')
    eq('N-control 真推进后板子确实变了', snap() !== s0, true)
    return
  }

  if (scen === 'DUP-propose') {
    /* 判重：板上已有同项目同 kind 标题（规范化后相同）的卡 → board_propose_create 应提示。 */
    const B = buildBoard()
    writeHome([mkCard({ id: 'exist', seq: 7, title: '登录页 改版', kind: 'req', projectId: 'p1' })], null)
    const dup = B.findDuplicateCard({ title: '  登录页  改版 ', kind: 'req', projectId: 'p1' })
    eq('DUP1 精确判重命中已有 #7', dup && dup.seq, 7)
    const dup2 = B.findDuplicateCard({ title: '登录页改版（真机）', kind: 'req', projectId: 'p1' })
    eq('DUP2 不做模糊匹配（不同标题不命中）', dup2, null)
    const dup3 = B.findDuplicateCard({ title: '登录页  改版', kind: 'bug', projectId: 'p1' })
    eq('DUP3 kind 不同不命中', dup3, null)
    return
  }

  if (scen === 'DUP-b-stale') {
    /* B 卡「创建并认领」时若期间已长出同主题卡 → 不建、回 stale。 */
    writeHome([mkCard({ id: 'exist', seq: 9, title: '登录页 改版', kind: 'req', projectId: 'p1' })],
      sessionFixture('tu-b', { title: '  登录页   改版 ', kind: 'req', projectId: 'p1' }, { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话' } }))
    const s0 = snap()
    const r = resolveReq(SESSION, 'tu-b', 'create')
    eq('DUPS1 命中重复 → stale 不建', { ok: r.ok, error: r.error }, { ok: false, error: 'stale' })
    eq('DUPS2 板上没多建卡', snap() === s0, true)
    eq('DUPS3 边车 held', readSession().reqproposals['tu-b'].status, 'held')
    return
  }

  function buildBoard() {
    const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
    const outDir = path.join(QA, 'dist', 'reqresolve')
    fs.mkdirSync(outDir, { recursive: true })
    const out = path.join(outDir, `board-${process.pid}.cjs`)
    const entry = path.join(outDir, `board-entry-${process.pid}.ts`)
    fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board'))}\n`)
    const b = esbuild.buildSync({ entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent', alias: { electron: STUB } })
    fs.writeFileSync(out, b.outputFiles[0].text)
    try { fs.unlinkSync(entry) } catch { /* ignore */ }
    const m = require(out)
    try { fs.unlinkSync(out) } catch { /* ignore */ }
    return m
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['C-confirm', 'D-accept', 'F-advance', 'F-stale', 'C-stale', 'N-noop', 'N-noop-control', 'DUP-propose', 'DUP-b-stale']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-rr-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = { ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app') }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(16)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length)).catch((e) => { console.error('场景崩了：', e && e.stack ? e.stack : e); process.exit(1) })
} else {
  runAll()
}
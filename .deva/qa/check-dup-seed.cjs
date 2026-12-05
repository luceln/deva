#!/usr/bin/env node
/**
 * 判据：`board_propose_create` 撞上不同状态的卡时，`seed.dup` 的 `draft` / `closed` 判断依据是否正确；
 * 以及 `chat-display` 重建出的 `DisplayBlock.reqcard` 是否把 `dup` 搬过去。
 *
 * 要钉死（用户明确要求「主进程只给数据、句子界面按 i18n 词条组装」）：
 *  1. 撞草稿       → seed.dup.draft === true, closed === false
 *  2. 撞已结项     → seed.dup.closed === true（先 closed 后 draft，结项优先）
 *  3. 撞普通正式卡 → draft === false 且 closed === false
 *  4. 不撞         → **dup 键不存在**（不是 undefined）
 *  5. chat-display 重建 → DisplayBlock.reqcard 带 dup（重开对话能看到同样依据）
 *
 * 每个 create 场景独立子进程（board-store 模块级懒加载，同进程改盘不重读）。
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

let pass = 0, fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')

function bundle(entryRel, outName) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'dups')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `${outName}-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${outName}-${process.pid}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, entryRel))}\n`)
  const b = esbuild.buildSync({ entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent', alias: { electron: STUB } })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const m = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return m
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title, kind: o.kind ?? 'req', column: o.column ?? 'clarify',
  projectId: o.projectId ?? 'p1', draft: o.draft ?? false, createdAt: 1, updatedAt: 1, enteredColumnAt: 1,
  comments: [], decisions: [], claims: [], creator: { id: 'user', name: '本机用户' },
  ...(o.closedAt ? { closedAt: o.closedAt } : {})
})

function writeHome(cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: 'QA 项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
}

async function propose(title) {
  const T = bundle('tools', 'tools')
  const ctx = { sessionId: undefined, personaId: 'qa', workspaceRoot: null }
  return T.executeTool('board_propose_create', { title, kind: 'req', project: 'p1' }, ctx)
}

async function runScenario(scen) {
  if (scen === 'create-draft') {
    writeHome([mkCard({ id: 'd1', seq: 3, title: '登录页 改版', draft: true })])
    const r = await propose('  登录页   改版 ')
    const dup = r.reqproposal && r.reqproposal.dup
    eq('D1 撞草稿：dup.draft === true', dup && dup.draft, true)
    eq('D2 撞草稿：dup.closed === false', dup && dup.closed, false)
    eq('D3 撞草稿：dup 带 seq/title', { seq: dup && dup.seq, title: dup && dup.title }, { seq: 3, title: '登录页 改版' })
    return
  }
  if (scen === 'create-closed') {
    writeHome([mkCard({ id: 'c1', seq: 5, title: '登录页改版', closedAt: 1700000000000 })])
    const r = await propose('登录页改版')
    const dup = r.reqproposal && r.reqproposal.dup
    eq('C1 撞已结项：dup.closed === true', dup && dup.closed, true)
    eq('C2 撞已结项：dup.draft === false', dup && dup.draft, false)
    return
  }
  if (scen === 'create-normal') {
    writeHome([mkCard({ id: 'n1', seq: 7, title: '登录页改版', draft: false })])
    const r = await propose('登录页改版')
    const dup = r.reqproposal && r.reqproposal.dup
    eq('N1 撞普通正式卡：dup.draft === false', dup && dup.draft, false)
    eq('N2 撞普通正式卡：dup.closed === false', dup && dup.closed, false)
    return
  }
  if (scen === 'create-none') {
    writeHome([mkCard({ id: 'x1', seq: 9, title: '完全不同的另一件事', draft: false })])
    const r = await propose('登录页改版')
    const seed = r.reqproposal
    eq('Z1 不撞：seed.dup 键不存在（不是 undefined）', Object.prototype.hasOwnProperty.call(seed, 'dup'), false)
    eq('Z2 不撞：seed.kind 仍是 reqcard', seed && seed.kind, 'reqcard')
    return
  }
  if (scen === 'display-rebuild') {
    const D = bundle('chat-display', 'chat-display')
    const tu = 'tu-x'
    const messages = [
      { role: 'user', content: '帮我建个卡' },
      { role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: tu, name: 'board_propose_create', input: { title: '登录页改版', description: '正文', kind: 'req' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: tu, content: '已提议', isError: false }] }
    ]
    const sources = { reqproposals: { [tu]: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA', dup: { seq: 3, title: '登录页 改版', draft: true, closed: false } } } } }
    const out = D.toDisplayMessages(messages, sources)
    let block = null
    for (const m of out) if (Array.isArray(m.blocks)) for (const b of m.blocks) if (b.kind === 'reqcard') block = b
    ok('R1 重建出 reqcard 块', !!block, block ? JSON.stringify({ title: block.title }) : 'none')
    eq('R2 重建块带 dup（四项齐全）', block && block.dup, { seq: 3, title: '登录页 改版', draft: true, closed: false })
    /* 命中才带：再测一个无 dup 的种子，键不应存在 */
    const sources2 = { reqproposals: { [tu]: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA' } } } }
    const out2 = D.toDisplayMessages(messages, sources2)
    let block2 = null
    for (const m of out2) if (Array.isArray(m.blocks)) for (const b of m.blocks) if (b.kind === 'reqcard') block2 = b
    eq('R3 无命中时重建块不带 dup 键', block2 && Object.prototype.hasOwnProperty.call(block2, 'dup'), false)
    return
  }
  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['create-draft', 'create-closed', 'create-normal', 'create-none', 'display-rebuild']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-dup-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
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

if (MODE.startsWith('--scenario=')) runScenario(MODE.slice('--scenario='.length)).catch((e) => { console.error('崩了：', e && e.stack ? e.stack : e); process.exit(1) })
else runAll()

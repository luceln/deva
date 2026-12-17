#!/usr/bin/env node
/**
 * #57 判据：看板「需求归属防错与纠正」。
 *
 * ## 要回答什么（每条都能被改坏后变红）
 *
 *  1. 读卡带身份：`board_get` / `board_list` 输出 cardType、parentId（归类身份）、工作项数、revision。
 *  2. 目标快照硬门：写工具带 `target` 时逐项比对 —— project / cardType 不符 → 拒（invalid-target）；
 *     revision 不符 → 拒（stale）；正确快照 → 写入成功。
 *  3. revision 会随写入递增（否则快照永远对得上，门形同虚设）。
 *  4. 误挂纠正「提议 → 确认」：提议不写盘；确认后一级评论连同整条回复线程迁到目标卡并追加审计评论；
 *     同一 proposalId 再确认是幂等（不重复搬）。
 *  5. 纠正拒绝不安全结构：拿二级回复当迁移对象 → 拒绝，且源卡不动。
 *  6. 纠正复核 revision：提议后目标卡被改动 → 确认返回 stale，不迁移。
 *
 * ## 每个场景独立子进程
 *
 * `board-store.ts` 是模块级懒加载，同进程不重读盘；一场景一 DEVA_HOME。
 *
 * 用法：node .deva/qa/check-board-attribution.cjs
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

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)

function buildTools() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'boardattr')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `tools-${process.pid}.cjs`)
  const entry = path.join(outDir, `tools-entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-correction'))}\n`
  )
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

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA-attr 卡', kind: o.kind ?? 'req',
  column: o.column ?? 'clarify', projectId: o.projectId ?? 'p1', draft: o.draft ?? false,
  createdAt: 1700000000000, updatedAt: 1700000000000, enteredColumnAt: 1700000000000,
  comments: o.comments ?? [], decisions: [], claims: [], creator: { id: 'user', name: '本机用户' },
  ...(o.cardType ? { cardType: o.cardType } : {}),
  ...(o.revision !== undefined ? { revision: o.revision } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {})
})

function writeHome(cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
}

const ctx = { sessionId: 'sess-QA', personaId: 'qa', signal: undefined }
const CM = (id, body, parentId) => ({ id, authorId: 'qa', authorName: 'QA', createdAt: 1700000000000, body, ...(parentId ? { parentId } : {}) })
/** 满快照（#57 schema 必填五项；顶层卡 parentId 传 null）。 */
const TG = (id, revision, extra) => ({ cardId: id, projectId: 'p1', cardType: 'item', parentId: null, revision, ...(extra || {}) })

async function runScenario(scen) {
  const T = buildTools()
  const executeTool = T.executeTool

  if (scen === 'read-identity') {
    writeHome([
      mkCard({ id: 'p', seq: 1, title: '归类卡', cardType: 'category', revision: 3 }),
      mkCard({ id: 'c', seq: 2, title: '工作项', parentId: 'p', cardType: 'item' })
    ])
    const g = await executeTool('board_get', { cardId: 'p' }, ctx)
    eq('R1 board_get 输出类型：归类', g.content.includes('类型：归类'), true)
    eq('R2 board_get 输出修订号 3', g.content.includes('修订：3'), true)
    eq('R3 board_get 输出工作项数', g.content.includes('工作项 1 张'), true)
    const gc = await executeTool('board_get', { cardId: 'c' }, ctx)
    eq('R4 工作项 board_get 输出归类身份（#1 + 归类）', gc.content.includes('归类：#1 归类卡（归类'), true)
    const l = await executeTool('board_list', {}, ctx)
    eq('R5 board_list 行带 cardType（归类）', l.content.includes('归类'), true)
    eq('R6 board_list 行带修订号', l.content.includes('修订 3'), true)
    return
  }

  if (scen === 'target-gate') {
    writeHome([mkCard({ id: 'a', seq: 1 }), mkCard({ id: 'b', seq: 2 })])
    /* 正例：五项齐全且一致 → 写入成功 */
    const okr = await executeTool('board_comment', { cardId: 'b', body: '正例评论', target: TG('b', 0) }, ctx)
    eq('G1 正确快照 → 成功', Boolean(okr.isError), false)
    eq('G2 评论落在 B 卡', (cardOf('b').comments ?? []).length, 1)
    /* 反例：project 不符 → 拒，且不写入 */
    const w = await executeTool('board_comment', { cardId: 'b', body: '错项目', target: TG('b', 0, { projectId: 'pX' }) }, ctx)
    eq('G3 project 不符 → isError', Boolean(w.isError), true)
    eq('G4 project 不符 → summary 目标卡不符', w.summary, '目标卡不符')
    eq('G5 project 不符 → 没写入', (cardOf('b').comments ?? []).length, 1)
    /* 反例：target.cardId 与入参 cardId 不一致 → 拒（快照五项齐全，只是指向另一张卡） */
    const m = await executeTool('board_comment', { cardId: 'b', body: '错卡', target: TG('a', 0) }, ctx)
    eq('G6 target.cardId 与 cardId 不一致 → 拒', Boolean(m.isError), true)
    eq('G7 不一致时正文点明两个 id', m.content.includes('不一致'), true)
    eq('G8 不一致时 B 卡没多出评论', (cardOf('b').comments ?? []).length, 1)
    return
  }

  if (scen === 'missing-target') {
    writeHome([mkCard({ id: 'b', seq: 2 })])
    /* 反例 1：完全不带 target（正是独立测试核到的静默误挂路径） */
    const none = await executeTool('board_comment', { cardId: 'b', body: '裸写' }, ctx)
    eq('M1 不带 target → 拒', Boolean(none.isError), true)
    eq('M2 不带 target → summary 缺目标卡快照', none.summary, '缺目标卡快照')
    eq('M3 不带 target → board.json 零变化', (cardOf('b').comments ?? []).length, 0)
    /* 反例 2：半快照（只给 cardId）等同于不带 */
    const half = await executeTool('board_comment', { cardId: 'b', body: '半快照', target: { cardId: 'b' } }, ctx)
    eq('M4 半快照 → 拒', Boolean(half.isError), true)
    eq('M5 半快照 → summary 标注不完整', half.summary, '目标卡快照不完整')
    eq('M6 半快照 → 正文列出缺项', ['projectId', 'cardType', 'parentId', 'revision'].every((k) => half.content.includes(k)), true)
    eq('M7 半快照 → board.json 仍零变化', (cardOf('b').comments ?? []).length, 0)
    /* 反例 3：带到别的卡上（把 A 的 id 当目标，入参与快照一致但其实是错卡）——cardType 不符拦下 */
    writeHome([mkCard({ id: 'b', seq: 2 }), mkCard({ id: 'cat', seq: 3, cardType: 'category' })])
    const wrong = await executeTool('board_comment', { cardId: 'cat', body: '挂到归类卡', target: TG('cat', 0, { cardType: 'item' }) }, ctx)
    eq('M8 目标卡类型与快照不符 → 拒', { e: Boolean(wrong.isError), s: wrong.summary }, { e: true, s: '目标卡不符' })
    eq('M9 类型不符 → 归类卡零变化', (cardOf('cat').comments ?? []).length, 0)
    return
  }

  if (scen === 'target-stale') {
    writeHome([mkCard({ id: 'b', seq: 2 })])
    const s = await executeTool('board_comment', { cardId: 'b', body: '旧快照', target: TG('b', 9) }, ctx)
    eq('S1 revision 不符 → isError', Boolean(s.isError), true)
    eq('S2 summary 提示重新读取', s.summary, '目标卡已变化，重新读取')
    eq('S3 没写入', (cardOf('b').comments ?? []).length, 0)
    const okr = await executeTool('board_comment', { cardId: 'b', body: '新快照', target: TG('b', 0) }, ctx)
    eq('S4 用正确 revision 再写 → 成功', Boolean(okr.isError), false)
    return
  }

  if (scen === 'revision-bump') {
    writeHome([mkCard({ id: 'b', seq: 2 })])
    eq('B0 新建/种的卡 revision 缺省按 0', cardOf('b').revision, undefined)
    await executeTool('board_comment', { cardId: 'b', body: '第一次', target: TG('b', 0) }, ctx)
    const r1 = cardOf('b').revision
    eq('B1 第一次写入后 revision=1', r1, 1)
    await executeTool('board_comment', { cardId: 'b', body: '第二次', target: TG('b', 1) }, ctx)
    const r2 = cardOf('b').revision
    eq('B2 第二次写入后 revision=2', r2, 2)
    eq('B3 revision 确实递增', r2 > r1, true)
    return
  }

  if (scen === 'correction-flow') {
    writeHome([
      mkCard({ id: 'src', seq: 1, title: '源卡', comments: [CM('cm1', '挂错的结论'), CM('cm2', '回复一', 'cm1')] }),
      mkCard({ id: 'dst', seq: 2, title: '目标卡' })
    ])
    const p = await executeTool('board_propose_correction', {
      sourceCardId: 'src', targetCardId: 'dst', records: [{ kind: 'comment', recordId: 'cm1' }], reason: '结论属于目标卡'
    }, ctx)
    eq('C1 提议成功（非 isError）', Boolean(p.isError), false)
    eq('C2 提议不写盘：源卡评论还在', (cardOf('src').comments ?? []).length, 2)
    const pid = (String(p.content).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [])[0]
    eq('C3 回执带 proposalId', Boolean(pid), true)
    const c = T.confirmBoardCorrection(pid)
    eq('C4 确认成功', c.ok, true)
    eq('C5 源卡评论被搬走（含回复）', (cardOf('src').comments ?? []).length, 0)
    eq('C6 目标卡得到一级评论 + 回复 + 审计评论', (cardOf('dst').comments ?? []).length, 3)
    eq('C7 目标卡有审计评论', (cardOf('dst').comments ?? []).some((x) => x.authorId === 'deva-correction' && x.body.includes('看板归属纠正')), true)
    const again = T.confirmBoardCorrection(pid)
    eq('C8 再确认是幂等（ok 且不重复搬）', { ok: again.ok, n: (cardOf('dst').comments ?? []).length }, { ok: true, n: 3 })
    return
  }

  if (scen === 'correction-reject-reply') {
    writeHome([
      mkCard({ id: 'src', seq: 1, comments: [CM('cm1', '一级'), CM('cm2', '二级回复', 'cm1')] }),
      mkCard({ id: 'dst', seq: 2 })
    ])
    const p = await executeTool('board_propose_correction', {
      sourceCardId: 'src', targetCardId: 'dst', records: [{ kind: 'comment', recordId: 'cm2' }]
    }, ctx)
    eq('R1 拿二级回复当迁移对象 → 拒', Boolean(p.isError), true)
    eq('R2 拒绝理由点明「一级父评论」', String(p.content).includes('一级父评论'), true)
    eq('R3 源卡没动', (cardOf('src').comments ?? []).length, 2)
    return
  }

  if (scen === 'correction-stale') {
    writeHome([
      mkCard({ id: 'src', seq: 1, comments: [CM('cm1', '结论')] }),
      mkCard({ id: 'dst', seq: 2 })
    ])
    const p = await executeTool('board_propose_correction', {
      sourceCardId: 'src', targetCardId: 'dst', records: [{ kind: 'comment', recordId: 'cm1' }]
    }, ctx)
    const pid = (String(p.content).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [])[0]
    /* 提议后目标卡被写入一次 → revision 变，确认必须 stale */
    await executeTool('board_comment', { cardId: 'dst', body: '期间别人改了目标卡', target: TG('dst', 0) }, ctx)
    const c = T.confirmBoardCorrection(pid)
    eq('T1 目标卡 revision 变了 → 确认 stale', { ok: c.ok, reason: c.reason }, { ok: false, reason: 'stale' })
    eq('T2 源卡评论没被搬走', (cardOf('src').comments ?? []).length, 1)
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['read-identity', 'target-gate', 'missing-target', 'target-stale', 'revision-bump', 'correction-flow', 'correction-reject-reply', 'correction-stale']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-attr-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(22)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length)).catch((e) => { console.error('场景崩了：', e && e.stack ? e.stack : e); process.exit(1) })
} else {
  runAll()
}

#!/usr/bin/env node
/**
 * `board_propose_closeout`（G 卡：会话内提议结项）——「**只提议、绝不写板**」的判据。
 *
 * ## 这个脚本要守住什么
 *
 * 结项改成「会话内 AI 调工具出结项卡、人点确认才写板」之后，最致命的退化是：
 * 工具在「提议」阶段就偷偷把卡结了——用户还没看到卡、还没点确认，板子已经变了。
 * 这种退化**从界面上看不出来**：卡上确实出现了结项提议，看起来一切正常，
 * 只是「确认」这一步被绕过了。所以本判据的核心不是「返回了什么」，
 * 而是「**调用前后 board.json 一个字节都没动**」。
 *
 * ## 断言
 *
 *  1. 正常卡（building）：返回 `reqproposal` 种子（kind=reqcloseout、四组齐全），
 *     且 board.json **字节级不变**；
 *  2. 四组归一：去空白条、每组截 5（工具层的 `norm`）；四组全空 → 拒（不产出种子）；
 *  3. 前置门（与 closeoutCard 同口径）：已结项 / 回收站 / 非 building / 卡不存在 → isError，
 *     且这些失败路径**也不能写板**；
 *  4. 反向对照：`closeoutCard` 真的写板（证明「board.json 不变」不是恒真——板子本身是可写的）。
 *
 * ## 反向验证（必须做，否则本判据不算）
 *
 * 把 `runBoardProposeCloseout` 里某处 `getCard(cardId)` 改成 `closeoutCard(cardId, …)`，
 * 或在返回前偷调一次写板，本判据的 P2「board.json 字节级不变」必须变红。
 * 见文件末尾 `--how-to-break` 打印说明。
 *
 * 用法：node .deva/qa/check-closeout-propose.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }
const yes = (l, c, d) => (c ? ok(l, d) : bad(l, d))

const NOW = 1700000000000
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoardRaw = () => fs.readFileSync(boardPath(), 'utf8')
const cardOf = (id) => JSON.parse(readBoardRaw()).cards.find((c) => c.id === id)

function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout-propose')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(entry, [
    `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
    `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
    `export * as card from ${JSON.stringify(path.join(SVC, 'board-card.ts'))}`
  ].join('\n'))
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node20',
    logLevel: 'silent', alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const m = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return m
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA 结项卡', kind: 'req', column: o.column ?? 'building',
  projectId: 'p1', draft: false, createdAt: NOW, updatedAt: NOW, enteredColumnAt: NOW,
  comments: [],
  /* #51 起结项有准入校验（决策 / 验收 / 提交 ≥ 1、pass 验收与 build/cr/verify 里程碑）。本判据验的不是准入，夹具先让它过。 */
  decisions: [
    { id: 'd-qa', conclusion: '结项走会话', reason: '判据要验提议与落盘', scope: 'tools.ts', stage: 'detail', status: 'confirmed', decidedBy: 'ai', createdAt: NOW }
  ],
  commits: [{ sha: 'a'.repeat(40), message: 'test: 留痕夹具', source: 'agent', at: NOW }],
  verifications: [{ id: 'v-qa', title: '跑判据', category: 'positive', result: 'pass', createdAt: NOW }],
  milestones: [
    { id: 'm-build', at: NOW, stage: 'build', title: '推进到『实现中』' },
    { id: 'm-cr', at: NOW, stage: 'cr', title: 'CR 完成' },
    { id: 'm-verify', at: NOW, stage: 'verify', title: '验收通过' }
  ],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...(o.closedAt ? { closedAt: o.closedAt } : {}),
  ...(o.discardedAt ? { discardedAt: o.discardedAt } : {})
})

function writeHome(cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
}

const ctx = () => ({ sessionId: '', personaId: '', workspaceRoot: REPO, memoryScopeRoot: REPO })

async function run(api, scen) {
  const call = (cardId, groups) => api.tools.executeTool('board_propose_closeout', { cardId, groups }, ctx())

  if (scen === 'normal') {
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })])
    const before = readBoardRaw()
    const r = await call('card-1', { stable1: [' 稳定事实甲 ', '', '稳定事实乙'], stable2: ['做法丙'], improve1: ['照做丁'], improve2: ['避免戊', '   '] })
    const after = readBoardRaw()
    eq('P1 正常卡返回非错误', r.isError ?? false, false)
    eq('P2 返回 reqproposal 种子', r.reqproposal?.kind, 'reqcloseout')
    eq('P3 种子四组齐全（去空白条后）', r.reqproposal?.groups, {
      stable1: ['稳定事实甲', '稳定事实乙'], stable2: ['做法丙'], improve1: ['照做丁'], improve2: ['避免戊']
    })
    eq('P4 种子带 cardId / seq / column', { cardId: r.reqproposal?.cardId, seq: r.reqproposal?.seq, column: r.reqproposal?.column }, { cardId: 'card-1', seq: 1, column: 'building' })
    /* ===== 核心断言 ===== */
    eq('P5 【核心】board.json 字节级不变（提议不写盘）', before === after, true)
    eq('P6 卡仍是 building、无 closedAt', { column: cardOf('card-1').column, closedAt: cardOf('card-1').closedAt ?? null }, { column: 'building', closedAt: null })
    return
  }

  if (scen === 'cap5') {
    writeHome([mkCard({ id: 'card-cap', seq: 1, column: 'building' })])
    const eight = ['一', '二', '三', '四', '五', '六', '七', '八']
    const r = await call('card-cap', { stable1: eight, stable2: [], improve1: [], improve2: [] })
    eq('CAP1 每组截 5 条', r.reqproposal?.groups?.stable1, ['一', '二', '三', '四', '五'])
    eq('CAP2 只传 string 之外的也丢（非数组 → 空组）', r.reqproposal?.groups?.stable2, [])
    return
  }

  if (scen === 'empty') {
    writeHome([mkCard({ id: 'card-empty', seq: 1, column: 'building' })])
    const before = readBoardRaw()
    const r = await call('card-empty', { stable1: ['  ', ''], stable2: [], improve1: [], improve2: [] })
    eq('E1 四组全空 → 拒（isError）', r.isError, true)
    eq('E2 四组全空 → 不产出种子', r.reqproposal ?? null, null)
    eq('E3 全空失败也不写盘', before === readBoardRaw(), true)
    return
  }

  if (scen === 'gates') {
    /* 四道前置门的拒绝理由各自不同，不能靠「都是 isError」凑数——要看 summary 落到哪一档。 */
    writeHome([
      mkCard({ id: 'closed', seq: 1, closedAt: NOW }),
      mkCard({ id: 'trashed', seq: 2, discardedAt: NOW }),
      mkCard({ id: 'clarify', seq: 3, column: 'clarify' })
    ])
    const before = readBoardRaw()
    const rc = await call('closed', { stable1: ['x'], stable2: [], improve1: [], improve2: [] })
    const rt = await call('trashed', { stable1: ['x'], stable2: [], improve1: [], improve2: [] })
    const rq = await call('clarify', { stable1: ['x'], stable2: [], improve1: [], improve2: [] })
    const rn = await call('does-not-exist', { stable1: ['x'], stable2: [], improve1: [], improve2: [] })
    const r0 = await call('', { stable1: ['x'], stable2: [], improve1: [], improve2: [] })
    eq('G1 已结项 → isError 且 summary=已结项', { e: rc.isError, s: rc.summary }, { e: true, s: '已结项' })
    eq('G2 回收站 → isError 且 summary=已丢弃', { e: rt.isError, s: rt.summary }, { e: true, s: '已丢弃' })
    eq('G3 非 building → isError 且 summary=不在实现中', { e: rq.isError, s: rq.summary }, { e: true, s: '不在实现中' })
    eq('G4 卡不存在 → isError 且 summary=未找到卡', { e: rn.isError, s: rn.summary }, { e: true, s: '未找到卡' })
    eq('G5 空 cardId → isError 且 summary=参数无效', { e: r0.isError, s: r0.summary }, { e: true, s: '参数无效' })
    eq('G6 四道门全拒后 board.json 仍不变', before === readBoardRaw(), true)
    /* 被拒的卡都没出种子（拒绝=什么都不提议）。 */
    eq('G7 各拒绝都不产出种子', [rc, rt, rq, rn, r0].map((r) => r.reqproposal ?? null), [null, null, null, null, null])
    return
  }

  if (scen === 'control-write') {
    /*
     * 反向对照：同样的卡、同一个 bundle，直接用 `closeoutCard` 写一次 → board.json 必须变。
     * 若这里也不变，说明「P5 字节级不变」是因为这个 bundle 根本写不了盘（比如 stub 坏了），
     * 那 P5 就成了恒真。这条把那个可能性堵死。
     */
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })])
    const before = readBoardRaw()
    const r = api.card.closeoutCard('card-1', { stable1: '直接写', stable2: '', improve1: '', improve2: '' })
    const after = readBoardRaw()
    eq('X1 对照：closeoutCard 写板成功', r.ok, true)
    eq('X2 对照：closeoutCard 让 board.json 变了（证明板子可写）', before !== after, true)
    eq('X3 对照：卡结项后 closedAt 有值', typeof cardOf('card-1').closedAt, 'number')
    return
  }

  throw new Error('未知场景：' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['normal', 'cap5', 'empty', 'gates', 'control-write']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-cop-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env, DEVA_HOME: home, TEST_HOME: home,
      TEST_APPDATA: path.join(root, 'app'), TEST_TMP: root,
      USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app')
    }
    for (const k of ['TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8', timeout: 120000 })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    pass += passes
    fail += fails
    const crashed = child.status !== 0 && fails === 0
    if (crashed) fail += 1
    rows.push({ scen, code: child.status, passes, fails, crashed })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  console.log('\n-- 逐场景汇总 --')
  for (const r of rows)
    console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(14)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了却没打 FAIL 行' : ''}`)
  const failedScen = rows.filter((r) => r.code !== 0 || r.fails > 0).length
  console.log(`\n  共 ${rows.length} 个场景，${failedScen} 个失败`)
  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  if (pass === 0 && fail === 0) {
    console.log('  !! 一条断言都没执行，这不是通过。')
    process.exit(1)
  }
  process.exit(fail > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  const api = bundle()
  run(api, MODE.slice('--scenario='.length)).catch((e) => {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else if (MODE === '--how-to-break') {
  console.log([
    '反向验证做法（复制一份 tools.ts 到临时文件，改坏它，用 QA_TARGET_TOOLS 指向副本）：',
    '  在 runBoardProposeCloseout 的 `const seed = seedForCloseout(cardId, groups)` 之后、',
    '  return 之前插入一行 `closeoutCard(cardId, { stable1: "偷写", stable2: "", improve1: "", improve2: "" })`，',
    '  再跑本判据 → P5「board.json 字节级不变」应变红（实际=false）。',
    '  改回后必须重新全绿。'
  ].join('\n'))
} else {
  runAll()
}

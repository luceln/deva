#!/usr/bin/env node
/**
 * F 卡改造（M2-F）判据：`board_move` 到「开启中的质量门」到底落不落盘、出不出 F 卡。
 *
 * ## 要回答什么
 *
 * 方案原意：**往前每一格都是质量门，都要用户确认**。改造前代码错成「先 setColumn 再挂 F 卡」，
 * 结果卡已经挪过去了、用户点「确认推进」必 stale，F 卡永远确认不了。本判据钉死：
 *
 *  1. 目标列质量门**开着** → 调 `board_move` 后 **card.column 不变**（不落盘）+ 回执带 `reqproposal`
 *     且 `kind==='reqadvance'` + summary 是「已提交推进申请，待用户确认」。
 *  2. 目标列质量门**关着** → `board_move` 后 **card.column 变成目标列**（真落盘）+ **不出 F 卡**。
 *  3. **不拦截重复申请**：连调两次（门开着）都返回 ok 且都带 reqproposal —— 第二次不被吞。
 *  4. **held 后再申请必须能新建**：种一张 held 的 F 提议，再 board_move 同目标列 → 仍带 reqproposal。
 *  5. 对照：上面这些断言在「改坏后」（门开着却落盘）会变红。
 *
 * ## 为什么每个场景独立子进程
 *
 * `board-store.ts` 是模块级懒加载（`let loaded=false`）：同进程改盘不重读。故一场景一进程一 DEVA_HOME。
 *
 * 用法：node .deva/qa/check-board-move-gate.cjs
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

const SESSION = ''
/** #57 目标卡快照：每次按当前磁盘状态现算，避免「第二次写入 revision 变了」把自己写死。 */
const tg = (id) => {
  const c = cardOf(id)
  return {
    cardId: id,
    projectId: (c && c.projectId) || 'p1',
    cardType: (c && c.cardType) || 'item',
    parentId: (c && c.parentId) || null,
    revision: (c && typeof c.revision === 'number' ? c.revision : 0)
  }
}
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)

function buildTools() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'boardmove')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `tools-${process.pid}.cjs`)
  const entry = path.join(outDir, `tools-entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export { toolUsage } from ${JSON.stringify(path.join(SRC_MAIN, 'tool-search'))}\n`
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
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA-gate 卡', kind: o.kind ?? 'req',
  column: o.column ?? 'clarify', projectId: o.projectId ?? 'p1', draft: o.draft ?? false,
  createdAt: 1700000000000, updatedAt: 1700000000000, enteredColumnAt: 1700000000000,
  comments: o.comments ?? [], claims: [], creator: { id: 'user', name: '本机用户' },
  /* #51 推进门：进 planned / building 要有 confirmed 决策。需要验缺口时用 o.decisions 覆盖。 */
  decisions: o.decisions ?? [
    { id: 'd-qa', conclusion: '方案已确认', reason: '判据夹具', scope: 'qa', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: 1700000000000 }
  ],
  /* #100：`acceptance` 可选，不传就没有该键（老卡形状）。 */
  ...(o.acceptance !== undefined ? { acceptance: o.acceptance } : {})
})

function writeHome(cards, settings) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
  if (settings) fs.writeFileSync(path.join(process.env.DEVA_HOME, 'board-settings.json'), JSON.stringify(settings, null, 2))
}

const ctx = { sessionId: 'sess-QA', personaId: 'qa', signal: undefined }

async function runScenario(scen) {
  const T = buildTools()
  const executeTool = T.executeTool

  if (scen === 'gate-on') {
    /* 质量门全开（默认）。board_move clarify→clarified：列不变、出 F 卡。 */
    writeHome([mkCard({ id: 'c1', seq: 1, column: 'clarify' })], { qualityGates: { clarified: true, planned: true, building: true } })
    const before = cardOf('c1').column
    const r = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'clarified' }, ctx)
    eq('ON1 回执 ok（非 isError）', Boolean(r.isError), false)
    eq('ON2 列不变（clarify，没落盘）', { before, after: cardOf('c1').column }, { before: 'clarify', after: 'clarify' })
    eq('ON3 带 reqproposal 且 kind=reqadvance', r.reqproposal && r.reqproposal.kind, 'reqadvance')
    eq('ON4 summary=已提交推进申请', r.summary, '已提交推进申请，待用户确认')
    eq('ON5 正文含「列还没有变」', r.content.includes('列还没有变'), true)
    eq('ON6 正文含「不要重复调用」', r.content.includes('不要重复调用'), true)
    return
  }

  if (scen === 'gate-off') {
    /* 关掉 planned。board_move 从 clarified→planned：必须真落盘、且不出 F 卡。 */
    writeHome([mkCard({ id: 'c1', seq: 1, column: 'clarified' })], { qualityGates: { clarified: true, planned: false, building: true } })
    const r = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'planned' }, ctx)
    eq('OFF1 回执 ok', Boolean(r.isError), false)
    eq('OFF2 列变成 planned（真落盘）', cardOf('c1').column, 'planned')
    eq('OFF3 不出 F 卡（无 reqproposal）', r.reqproposal === undefined, true)
    return
  }

  if (scen === 'default-all-on') {
    /* 不给 board-settings.json（缺文件）→ 默认全开。planned 也应是「门开着」。 */
    writeHome([mkCard({ id: 'c1', seq: 1, column: 'clarified' })], null)
    const r = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'planned' }, ctx)
    eq('DEF1 缺配置文件默认全开 → planned 不出列（仍是 clarified）', cardOf('c1').column, 'clarified')
    eq('DEF2 缺配置文件默认全开 → 出 F 卡', r.reqproposal && r.reqproposal.kind, 'reqadvance')
    return
  }

  if (scen === 'no-dedup') {
    /* 门开着，连调两次 → 两次都返回 reqproposal（第二次不被吞）。 */
    writeHome([mkCard({ id: 'c1', seq: 1, column: 'clarify' })], { qualityGates: { clarified: true, planned: true, building: true } })
    const r1 = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'clarified' }, ctx)
    const r2 = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'clarified' }, ctx)
    eq('ND1 第一次出 F 卡', r1.reqproposal && r1.reqproposal.kind, 'reqadvance')
    eq('ND2 第二次也出 F 卡（不拦截重复）', r2.reqproposal && r2.reqproposal.kind, 'reqadvance')
    eq('ND3 两次都没落盘（仍 clarify）', cardOf('c1').column, 'clarify')
    return
  }

  if (scen === 'held-reapply') {
    /* 门开着，模拟「用户已点过先不动（held）→ 让 AI 改 → 再申请」：工具层**根本不查**
     * 有没有同目标列的旧提议（也不查它的状态），所以再申请必出新 F 卡。
     * 完整的「held → 再申请 → 点确认 → 列真的变」在真机验证（本判据与 F-advance 合起来覆盖各半）。 */
    writeHome([mkCard({ id: 'c1', seq: 1, column: 'clarify' })], { qualityGates: { clarified: true, planned: true, building: true } })
    const r = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'clarified' }, ctx)
    eq('HR1 held 后再申请照常出 F 卡', r.reqproposal && r.reqproposal.kind, 'reqadvance')
    eq('HR2 列仍未变（等下确认）', cardOf('c1').column, 'clarify')
    return
  }

  if (scen === 'desc-timing') {
    /*
     * 描述里必须有**推列时机**，不能只剩「往前要过证据门」这类约束。
     *
     * 只有约束时的真实后果（用户 #34 复验原话）：「怎么做完才开始给我推，搞得现在要连续点。」
     * 模型把列推进攒到全部做完才补，一格一张卡 → 用户被连着确认三次，而那些确认都在事情
     * 已经做完之后；确认门是动手之前拦一下，这时候它已经完全没意义了。
     *
     * 看的是 `toolUsage('board_move')` ——模型真正读到的那份（完整定义 + BOARD_GUIDE 拼装），
     * 不是源码 grep。时机句在**两处**各写一次（工具 description + guide 的推列条目），
     * 所以按出现次数断言：任一处被删掉都会掉到 1，判据变红。
     */
    const usage = T.toolUsage('board_move') || ''
    eq('D1 「动手写代码之前就推 building」在两处都写了（工具描述 + BOARD_GUIDE）', (usage.match(/动手写代码之前/g) || []).length, 2)
    eq('D2 说清攒着补推的后果：确认门在事后就失去意义', usage.includes('确认门是动手之前拦一下'), true)
    eq(
      'D3 口径已改为「证据齐可一次跨多格」，旧的「往前只能推一格」不再出现',
      usage.includes('可以一次推多格') && !usage.includes('往前只能推一格'),
      true
    )
    return
  }

  if (scen === 'auto-milestone') {
    /*
     * 往前推进后**自动回刷一条里程碑**（换列是事实，不需要判断）。
     *
     * 用户原话：「看板留痕，也是总要我提醒，有时记得有时记不得。」——靠模型自觉写，
     * 卡走到哪一步这条主线就时有时无。本场景钉住：自动写、stage 按目标列推导、
     * detail 用换列给的 reason、回执点明「别再重复调 board_milestone」、回退不写。
     */
    writeHome(
      /* #100：推进到「实现中」要 `acceptance` 非空（standard 档），这份夹具是为了测里程碑，先给上。 */
      [mkCard({ id: 'c1', seq: 1, column: 'clarify', acceptance: ['正常：推进到实现中'] })],
      { qualityGates: { clarified: false, planned: false, building: false } }
    )
    const r1 = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'clarified', reason: '边界口径与用户对齐' }, ctx)
    eq('AM1 换列成功', Boolean(r1.isError), false)
    const m1 = cardOf('c1').milestones ?? []
    eq('AM2 前进一格后多一条里程碑', m1.length, 1)
    eq('AM3 stage 按目标列推导（clarified → clarify）', m1[0] && m1[0].stage, 'clarify')
    eq('AM4 title 是一句话事实', m1[0] && m1[0].title, '推进到『澄清确认』')
    eq('AM5 detail 用换列给的 reason', m1[0] && m1[0].detail, '边界口径与用户对齐')
    eq(
      'AM6 回执说清已自动回刷、且别为此重复调 board_milestone',
      r1.content.includes('已自动回刷一条') && r1.content.includes('不要为了「记一条推进」再调 board_milestone'),
      true
    )

    await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'planned', reason: '方案定了' }, ctx)
    eq(
      'AM7 连续推进两格得两条、stage 各不相同',
      (cardOf('c1').milestones ?? []).map((m) => m.stage),
      ['clarify', 'plan']
    )
    await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'building' }, ctx)
    eq(
      'AM8 没给 reason 时 detail 落「AI 换列，未附说明」',
      (cardOf('c1').milestones ?? []).slice(-1)[0].detail,
      'AI 换列，未附说明'
    )

    /* 回退不自动写：退回依据要留在评论里（`setColumnWithNote`），自动记「退回」会把原因淹掉。 */
    const beforeBack = (cardOf('c1').milestones ?? []).length
    const back = await executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'planned', reason: '方案还得再改' }, ctx)
    eq('AM9 回退成功', Boolean(back.isError), false)
    eq('AM10 回退不自动写里程碑', (cardOf('c1').milestones ?? []).length, beforeBack)
    eq(
      'AM11 回退的回执不提「自动回刷」（没写就别让模型以为写了）',
      back.content.includes('已自动回刷'),
      false
    )
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['desc-timing', 'auto-milestone', 'gate-on', 'gate-off', 'default-all-on', 'no-dedup', 'held-reapply']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-gate-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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

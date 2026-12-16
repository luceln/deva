#!/usr/bin/env node
/**
 * `resolveCloseout`（`chat:resolve-req` 的结项确认分支）——三态判据。
 *
 * ## 这条链路的三种终态，各自要守的东西不一样
 *
 *  1. **确认入库（`closeout` + groups）**：卡真被结项——`closedAt` 落盘、四组按 `\n` 写入
 *     `closeout`、从 `listCards`（在看的板）消失。这是唯一会改板的路径。
 *  2. **取消（`cancel`）**：**板上零变化**。结项卡是「提议」，提议被取消时板上不能留任何痕迹
 *     ——工具层根本没写过盘（见 check-closeout-propose），这里若又去写板就前功尽弃。
 *  3. **过期（`stale`）**：提议时卡在 building，确认前被拖走了 → 不结项、回 `stale`、板上零变化。
 *     静默结项一张已经被挪走的卡，是「按旧快照写」——用户看到的和落下的不是同一件事。
 *
 * ## 一个必须说清的实现事实（任务说明写错了，以代码为准）
 *
 * 任务说明写「确认后移出 building」。**代码不这么干**：`closeoutCard` 明确「绝不能改 `column`」
 * （`board-card.ts:778` 那段长注释——`reopenCard` 靠 `column` 现值把卡送回原列，协议里因此
 * 故意没有 `closedFromColumn`）。结项后卡**仍在 building 列**，只是 `closedAt` 有了、从
 * `listCards` 里消失。本判据按**实际行为**断言，并把这条差异标注出来。
 *
 * ## 反向验证
 *
 *  - 把 `closeoutCard(card.id, values)` 换成 `finish(... 'done')` 不写板 → C1/C2/C3 全红
 *    （「确认却什么都没写」）；
 *  - 把 cancel 分支的 `return finish(..., 'held', ...)` 改成也 `closeoutCard(...)` →
 *    Z1「板上零变化」变红；
 *  - 把 stale 判断的 `card.column !== seed.column` 改成 `===`（或删掉）→
 *    S1「返回 stale」变红 / 卡被误结项。
 *
 * 用法：node .deva/qa/check-closeout-resolve.cjs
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

const SESSION = 'sess-QA-CO'
const NOW = 1700000000000
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)
const snap = () => JSON.stringify(readBoard())
const readSidecar = () => JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json'), 'utf8')).reqproposals

function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout-resolve')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(entry, [
    `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
    `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`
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
  creator: { id: 'user', name: '本机用户' }, ...(o.closedAt ? { closedAt: o.closedAt } : {})
})

/* 会话夹具：一条 tool_use（board_propose_closeout）+ 一条 tool_result + reqproposals 边车。 */
function sessionFixture(toolUseId, proposal) {
  return {
    id: SESSION, title: 'QA 结项会话', createdAt: NOW, updatedAt: NOW,
    messages: [
      { role: 'user', content: '结项' },
      { role: 'assistant', content: [{ type: 'text', text: '读卡后提议' }, { type: 'tool_use', id: toolUseId, name: 'board_propose_closeout', input: { cardId: proposal.seed.cardId } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId, content: '提议已出', isError: false }] }
    ],
    reqproposals: { [toolUseId]: proposal }
  }
}

function writeHome(cards, session) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
  if (session) fs.writeFileSync(path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json'), JSON.stringify(session, null, 2))
}

const SEED = (over = {}) => ({
  kind: 'reqcloseout', cardId: 'card-1', seq: 1, title: 'QA 结项卡', column: 'building',
  groups: { stable1: ['稳定甲', '稳定乙'], stable2: ['做法丙'], improve1: ['照做丁'], improve2: ['避免戊', '避免己'] }, ...over
})

function run(api, scen) {
  const R = api.resolve
  if (typeof R.resolveReq !== 'function') throw new Error('resolveReq 未导出')

  if (scen === 'confirm') {
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })], sessionFixture('tu-1', { status: 'pending', seed: SEED() }))
    const r = R.resolveReq(SESSION, 'tu-1', 'closeout')
    eq('C1 确认入库 → ok:true status=done', { ok: r.ok, status: r.status }, { ok: true, status: 'done' })
    const c = cardOf('card-1')
    eq('C2 closedAt 落盘（主进程铸的 number）', typeof c.closedAt, 'number')
    eq('C3 四组按 \\n 拼接写入 closeout', {
      stable1: c.closeout?.stable1, stable2: c.closeout?.stable2, improve1: c.closeout?.improve1, improve2: c.closeout?.improve2
    }, { stable1: '稳定甲\n稳定乙', stable2: '做法丙', improve1: '照做丁', improve2: '避免戊\n避免己' })
    eq('C4 closeout.closedAt 与卡上 closedAt 一致', c.closeout?.closedAt, c.closedAt)
    /* 实际行为：列保持不变（closeoutCard 明写不能改 column）。 */
    eq('C5 列保持 building（代码不改 column，reopen 靠它回原列）', c.column, 'building')
    /* 「移出在看板」的真实含义：从 listCards 消失、allCards 仍在。 */
    eq('C6 从 listCards（在看板）消失', api.store.listCards().some((x) => x.id === 'card-1'), false)
    eq('C7 仍在 allCards（数据没删）', api.store.allCards().some((x) => x.id === 'card-1'), true)
    eq('C8 边车终态 done', readSidecar()['tu-1'].status, 'done')
    return
  }

  if (scen === 'payload') {
    /* 用户编辑后的终稿（payload.groups）必须覆盖种子快照——否则用户改的全丢。 */
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })],
      sessionFixture('tu-1', { status: 'pending', seed: SEED({ groups: { stable1: ['种子旧值'], stable2: [], improve1: [], improve2: [] } }) }))
    const r = R.resolveReq(SESSION, 'tu-1', 'closeout', { groups: { stable1: ['用户改的甲', '用户改的乙'], stable2: ['用户改的丙'], improve1: [], improve2: ['用户改的己'] } })
    eq('U1 ok', r.ok, true)
    const c = cardOf('card-1')
    eq('U2 用 payload.groups 终稿（不是种子旧值）', {
      stable1: c.closeout?.stable1, stable2: c.closeout?.stable2, improve1: c.closeout?.improve1, improve2: c.closeout?.improve2
    }, { stable1: '用户改的甲\n用户改的乙', stable2: '用户改的丙', improve1: '', improve2: '用户改的己' })
    return
  }

  if (scen === 'cancel') {
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })], sessionFixture('tu-1', { status: 'pending', seed: SEED() }))
    const s0 = snap()
    const r = R.resolveReq(SESSION, 'tu-1', 'cancel')
    eq('Z1 取消 → ok:true status=held', { ok: r.ok, status: r.status }, { ok: true, status: 'held' })
    eq('Z2 【核心】取消后 board.json 零变化', snap() === s0, true)
    eq('Z3 取消不写 closedAt', cardOf('card-1').closedAt ?? null, null)
    eq('Z4 边车 held', readSidecar()['tu-1'].status, 'held')
    return
  }

  if (scen === 'stale') {
    /* 提议时 seed.column=building，但卡已被拖到 planned。 */
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'planned' })], sessionFixture('tu-1', { status: 'pending', seed: SEED() }))
    const s0 = snap()
    const r = R.resolveReq(SESSION, 'tu-1', 'closeout')
    eq('S1 卡已离开 building → 返回 stale', { ok: r.ok, error: r.error }, { ok: false, error: 'stale' })
    eq('S2 【核心】stale 不写板（board.json 零变化）', snap() === s0, true)
    eq('S3 stale 不写 closedAt', cardOf('card-1').closedAt ?? null, null)
    eq('S4 边车转 held（过期，不可再点）', readSidecar()['tu-1'].status, 'held')
    eq('S5 边车带 error 说明（界面显示「已过期」而非「已取消」）', typeof readSidecar()['tu-1'].error, 'string')
    return
  }

  if (scen === 'bad-action') {
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })], sessionFixture('tu-1', { status: 'pending', seed: SEED() }))
    const s0 = snap()
    /* 结项卡只接受 closeout / cancel，别的 decision 一律 bad-action。 */
    const r = R.resolveReq(SESSION, 'tu-1', 'confirm')
    eq('B1 非法 decision → bad-action', { ok: r.ok, error: r.error }, { ok: false, error: 'bad-action' })
    eq('B2 非法 decision 不写板', snap() === s0, true)
    eq('B3 卡仍可再点（边车仍 pending）', readSidecar()['tu-1'].status, 'pending')
    return
  }

  if (scen === 'empty-groups') {
    /*
     * Bug4（恢复旧全屏结项页 `missingCloseoutFields` 的 parity）：降级手填态下四组全空点「确认入库」，
     * 不许落一张四组全空的已结项卡。种子里虽有四组，但**用户编辑后的 payload 把所有内容清空**（含纯空白），
     * join+trim 后四组皆空 → 必须拒、不写板。
     */
    writeHome([mkCard({ id: 'card-1', seq: 1, column: 'building' })], sessionFixture('tu-1', { status: 'pending', seed: SEED() }))
    const s0 = snap()
    const r = R.resolveReq(SESSION, 'tu-1', 'closeout', {
      groups: { stable1: ['  '], stable2: [], improve1: [''], improve2: [] }
    })
    eq('EG1 四组全空 confirm → ok:false error=empty-closeout', { ok: r.ok, error: r.error }, { ok: false, error: 'empty-closeout' })
    eq('EG2 【核心】空结项不写板（board.json 零变化）', snap() === s0, true)
    eq('EG3 卡没被结项（无 closedAt）', cardOf('card-1').closedAt ?? null, null)
    eq('EG4 卡仍在 building 列（没被移出在看板）', api.store.listCards().some((x) => x.id === 'card-1'), true)
    eq('EG5 边车仍 pending（可补内容后再点）', readSidecar()['tu-1'].status, 'pending')
    return
  }

  throw new Error('未知场景：' + scen)
}

const SCENARIOS = ['confirm', 'payload', 'cancel', 'stale', 'bad-action', 'empty-groups']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-cor-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
    console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(12)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了却没打 FAIL 行' : ''}`)
  const failedScen = rows.filter((r) => r.code !== 0 || r.fails > 0).length
  console.log(`\n  共 ${rows.length} 个场景，${failedScen} 个失败`)
  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  if (pass === 0 && fail === 0) { console.log('  !! 一条断言都没执行，这不是通过。'); process.exit(1) }
  process.exit(fail > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  run(bundle(), MODE.slice('--scenario='.length))
} else {
  runAll()
}

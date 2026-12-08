/*
 * 决策「驳回留痕」的主进程契约（#28 决策候选卡驳回留痕 / feat/decision-veto-trace）。
 *
 * 为什么单独一个脚本：`check-req-decision-reject.cjs` 只拦得到渲染层交给 `resolveReq` 的**载荷**
 * （点驳回时带没带 `rejectReason`），`check-req-resolve.cjs` 只验到 `resolveReq` 的**驳回分支**。
 * 真正落盘的那几层——`setDecisionStatus` 的四态与 AI 闸门、`setDecisionRejectReason` 的前置条件、
 * `addDecision` 对 AI 传 `status` 的兜底、结项材料有没有把驳回理由带上——**没有一条判据覆盖**。
 * 这几处改坏了都不报错：驳回点了没反应、理由串到 `reason` 上、AI 能自己把候选标成已驳回，
 * 界面看起来一切正常。所以在这里逐条钉住。
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME：`board-store` 是进程级懒加载（`let loaded = false`），
 * 同进程改盘不重读。
 *
 * 用法：node .deva/qa/check-decision-veto-trace.cjs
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
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)
const decOf = (cardId, decId) => (cardOf(cardId).decisions ?? []).find((d) => d.id === decId)

/** 打包 `main/services/<entry>.ts`（electron 走桩）。 */
function bundle(entry) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'decision-veto-trace')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `${entry}-${process.pid}.cjs`)
  const ts = path.join(outDir, `entry-${entry}-${process.pid}.ts`)
  fs.writeFileSync(ts, `export * from ${JSON.stringify(path.join(SRC_MAIN, entry))}\n`)
  const b = esbuild.buildSync({
    entryPoints: [ts], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB }
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(ts) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA 卡', kind: o.kind ?? 'req', column: o.column ?? 'clarify',
  projectId: o.projectId ?? 'p1', draft: o.draft ?? false, createdAt: 1700000000000, updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000, comments: [], decisions: o.decisions ?? [], claims: [],
  creator: { id: 'user', name: '本机用户' }, ...(o.description ? { description: o.description } : {})
})

const dec = (o) => ({
  id: o.id, conclusion: o.conclusion, reason: o.reason ?? 'AI 当初的提议理由', scope: o.scope ?? 's',
  stage: o.stage ?? 'detail', status: o.status ?? 'proposed', decidedBy: o.decidedBy ?? 'ai',
  createdAt: 1700000000000, ...(o.rejected ? { rejected: o.rejected } : {})
})

function writeHome(cards) {
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
}

const HUMAN = { kind: 'human', id: 'user' }
const AI = { kind: 'ai', id: 'role-x' }

function runScenario(scen) {
  if (scen === 'reject-reason') {
    /* `setDecisionRejectReason`：只碰 rejected 条目；trim；空串=清回未说明。 */
    const D = bundle('board-decision')
    writeHome([mkCard({ id: 'c', seq: 1, decisions: [
      dec({ id: 'r', conclusion: 'R', status: 'rejected' }),
      dec({ id: 'p', conclusion: 'P', status: 'proposed' }),
      dec({ id: 'f', conclusion: 'F', status: 'confirmed', decidedBy: 'user' })
    ] })])
    const rOk = D.setDecisionRejectReason('c', 'r', '  首屏看不清  ', HUMAN)
    eq('RR1 rejected 条目可补理由', rOk.ok, true)
    eq('RR2 理由去空白后落盘', decOf('c', 'r').rejectReason, '首屏看不清')
    eq('RR3 补理由不动 status', decOf('c', 'r').status, 'rejected')

    const rProposed = D.setDecisionRejectReason('c', 'p', '不应写进去', HUMAN)
    eq('RR4 proposed 条目 → invalid（没被驳回就没有驳回理由）', { ok: rProposed.ok, reason: rProposed.reason }, { ok: false, reason: 'invalid' })
    eq('RR5 proposed 条目没被写入 rejectReason', 'rejectReason' in decOf('c', 'p'), false)

    const rConfirmed = D.setDecisionRejectReason('c', 'f', '不应写进去', HUMAN)
    eq('RR6 confirmed 条目 → invalid', { ok: rConfirmed.ok, reason: rConfirmed.reason }, { ok: false, reason: 'invalid' })
    eq('RR7 confirmed 条目没被写入 rejectReason', 'rejectReason' in decOf('c', 'f'), false)

    const rClear = D.setDecisionRejectReason('c', 'r', '   ', HUMAN)
    eq('RR8 空串=清回「未说明」', { ok: rClear.ok, has: 'rejectReason' in decOf('c', 'r') }, { ok: true, has: false })

    const rAi = D.setDecisionRejectReason('c', 'r', 'AI 想写', AI)
    eq('RR9 AI 不能补驳回理由（必须人决定）', { ok: rAi.ok, reason: rAi.reason }, { ok: false, reason: 'forbidden' })

    const rMissing = D.setDecisionRejectReason('c', 'nope', 'x', HUMAN)
    eq('RR10 决策不存在 → not-found', { ok: rMissing.ok, reason: rMissing.reason }, { ok: false, reason: 'not-found' })
    return
  }

  if (scen === 'status-four-states') {
    /* `setDecisionStatus`：四态合法；切出 rejected 要清掉 rejectReason（不留脏值）。 */
    const D = bundle('board-decision')
    writeHome([mkCard({ id: 'c', seq: 1, decisions: [
      dec({ id: 'a', conclusion: 'A', status: 'rejected' }),
      dec({ id: 'b', conclusion: 'B' }),
      dec({ id: 'c2', conclusion: 'C', status: 'rejected' })
    ] })])
    fs.writeFileSync(boardPath(), JSON.stringify({
      ...readBoard(),
      cards: readBoard().cards.map((c) => ({ ...c, decisions: c.decisions.map((d) => d.status === 'rejected' ? { ...d, rejectReason: '旧理由' } : d) }))
    }, null, 2))

    const rBogus = D.setDecisionStatus('c', 'b', { status: 'bogus' }, HUMAN)
    eq('S1 非法状态 → invalid（四态之外仍被挡）', { ok: rBogus.ok, reason: rBogus.reason }, { ok: false, reason: 'invalid' })

    const rRej = D.setDecisionStatus('c', 'b', { status: 'rejected', rejectReason: '  理由  ' }, HUMAN)
    eq('S2 rejected 是合法状态', rRej.ok, true)
    eq('S3 理由被写进去（trim）', decOf('c', 'b').rejectReason, '理由')
    eq('S4 驳回记为用户所为', decOf('c', 'b').decidedBy, 'user')

    const rConf = D.setDecisionStatus('c', 'b', { status: 'confirmed' }, HUMAN)
    eq('S5 rejected → confirmed 合法', rConf.ok, true)
    eq('S6 切出 rejected 清掉 rejectReason（不留脏值）', 'rejectReason' in decOf('c', 'b'), false)

    /*
     * S7/S8 由「rejected → superseded 合法」改判「被拒」（2026-12-08，取代链约束落地）：
     * 已驳回的决策再被标失效是自相矛盾——它的状态本来就在说「这条方案被否了」，
     * 让别的条目用 `supersedes` 指向它，读者顺着链找到的是一条已被否的条目，链在此断掉。
     * 现在只允许 `proposed` / `confirmed` 被取代（`board-decision.ts` 的 `setDecisionStatus`）。
     * 顺带验「被拒时一个字段都没动」：状态与 `rejectReason` 都必须原样留着。
     */
    const rSup = D.setDecisionStatus('c', 'c2', { status: 'superseded', supersedes: 'b' }, HUMAN)
    eq('S7 rejected → superseded 被拒（invalid）：已驳回的不进取代链', { ok: rSup.ok, reason: rSup.reason }, { ok: false, reason: 'invalid' })
    eq(
      'S8 被拒后状态与 rejectReason 都没动（不留半截写入）',
      { status: decOf('c', 'c2').status, rejectReason: decOf('c', 'c2').rejectReason },
      { status: 'rejected', rejectReason: '旧理由' }
    )
    return
  }

  if (scen === 'ai-gate') {
    /* AI 不能自己把候选标成已驳回 / 已确认；只能提 proposed。 */
    const D = bundle('board-decision')
    writeHome([mkCard({ id: 'c', seq: 1, decisions: [dec({ id: 'a', conclusion: 'A' })] })])
    const rRej = D.setDecisionStatus('c', 'a', { status: 'rejected', rejectReason: 'AI 自己驳回' }, AI)
    eq('AI1 AI 写 rejected → forbidden', { ok: rRej.ok, reason: rRej.reason }, { ok: false, reason: 'forbidden' })
    eq('AI2 AI 被挡后 status 仍 proposed', decOf('c', 'a').status, 'proposed')
    eq('AI3 AI 被挡后没写进 rejectReason', 'rejectReason' in decOf('c', 'a'), false)

    const rConf = D.setDecisionStatus('c', 'a', { status: 'confirmed' }, AI)
    eq('AI4 AI 写 confirmed → forbidden（原有闸门没被这次改动带松）', { ok: rConf.ok, reason: rConf.reason }, { ok: false, reason: 'forbidden' })
    return
  }

  if (scen === 'add-decision-ai-status') {
    /* 工具层的真正防线：AI 往 `addDecision` 里塞 `status: 'rejected'`，落盘必须仍是 proposed。 */
    const D = bundle('board-decision')
    writeHome([mkCard({ id: 'c', seq: 1 })])
    const rRej = D.addDecision('c', { conclusion: '结论', reason: '理由', scope: 's', stage: 'detail', status: 'rejected' }, AI)
    eq('AD1 AI 传 status:rejected 仍能加（不报错）', rRej.ok, true)
    eq('AD2 但落盘状态是 proposed（工具层兜底，rejected 只有人能写）', decOf('c', rRej.card.decisions[0].id).status, 'proposed')

    const rConf = D.addDecision('c', { conclusion: '结论2', reason: '理由2', scope: 's', status: 'confirmed' }, AI)
    eq('AD3 AI 传 status:confirmed → forbidden（升 confirmed 仍需人）', { ok: rConf.ok, reason: rConf.reason }, { ok: false, reason: 'forbidden' })

    const rBogus = D.addDecision('c', { conclusion: '结论3', reason: '理由3', scope: 's', status: '随便' }, HUMAN)
    eq('AD4 未知状态值一律落 proposed', rBogus.ok, true)
    eq('AD5 未知状态值落盘为 proposed', rBogus.card.decisions[rBogus.card.decisions.length - 1].status, 'proposed')
    return
  }

  if (scen === 'closeout-carries-reason') {
    /* 结项材料：驳回理由必须真的印出来，且与 AI 提议理由、被否方案三者并列不互相顶掉。 */
    const C = bundle('board-closeout-input')
    const card = mkCard({
      id: 'c', seq: 7, title: '看板卡', description: '描述',
      decisions: [{ ...dec({ id: 'a', conclusion: '用暗色主题', reason: '夜间使用为主', status: 'rejected', decidedBy: 'user', rejected: '亮色方案' }), rejectReason: '首屏截图看不清' }]
    })
    writeHome([card])
    const out = C.buildCloseoutInput(cardOf('c'), 'zh-CN')
    const txt = typeof out === 'string' ? out : JSON.stringify(out)
    eq('CO1 结项材料含驳回理由', txt.includes('驳回理由：首屏截图看不清'), true)
    eq('CO2 结项材料仍含 AI 提议理由（没被驳回理由顶掉）', txt.includes('理由：夜间使用为主'), true)
    eq('CO3 结项材料仍含被否掉的方案', txt.includes('否掉的方案：亮色方案'), true)
    eq('CO4 标记为 rejected 状态', txt.includes('[rejected]'), true)

    /* 负面：没填理由时不许印出「驳回理由：（空）」这类残行。 */
    writeHome([mkCard({ id: 'c2', seq: 8, title: '卡2', decisions: [dec({ id: 'b', conclusion: 'X', status: 'rejected', decidedBy: 'user' })] })])
    const out2 = C.buildCloseoutInput(cardOf('c2'), 'zh-CN')
    const txt2 = typeof out2 === 'string' ? out2 : JSON.stringify(out2)
    eq('CO5 没填理由 → 不印驳回理由行（不写哨兵串）', txt2.includes('驳回理由'), false)
    return
  }

  if (scen === 'draft-one-way') {
    /* `updateCard` 删掉 draft 分支后：正式卡不能被打回草稿，草稿也不能靠 updateCard 转正；
     * 转正只能走 `confirmDraft`——这条必须仍然可用，否则删分支把转正一起弄坏了。 */
    const B = bundle('board-card')
    writeHome([mkCard({ id: 'formal', seq: 1, draft: false }), mkCard({ id: 'draft', seq: 2, draft: true })])
    const r1 = B.updateCard({ id: 'formal', draft: true })
    eq('DF1 正式卡 updateCard({draft:true}) 不报错（键被忽略）', r1.ok, true)
    eq('DF2 正式卡没被打回草稿', cardOf('formal').draft, false)
    B.updateCard({ id: 'draft', draft: false })
    eq('DF3 草稿不能靠 updateCard 转正（转正是 confirmDraft 的事）', cardOf('draft').draft, true)
    const r3 = B.confirmDraft('draft', HUMAN)
    eq('DF4 confirmDraft 仍能把草稿转正', { ok: r3.ok, draft: cardOf('draft').draft }, { ok: true, draft: false })
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['reject-reason', 'status-four-states', 'ai-gate', 'add-decision-ai-status', 'closeout-carries-reason', 'draft-one-way']

function runAll() {
  const rows = []
  let totalPass = 0
  let totalFail = 0
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-dvt-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = { ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app') }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const p = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    totalPass += p
    totalFail += fails
    rows.push({ scen, code: child.status, fails })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(24)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n结论：${failed.length === 0 ? 'PASS' : 'FAIL'} —— ${totalPass} PASS, ${totalFail} FAIL`)
  process.exit(failed.length > 0 ? 1 : 0)
}

if (process.argv[2]?.startsWith('--scenario=')) {
  try {
    runScenario(process.argv[2].slice('--scenario='.length))
    process.exit(fail > 0 ? 1 : 0)
  } catch (e) {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  }
} else {
  runAll()
}

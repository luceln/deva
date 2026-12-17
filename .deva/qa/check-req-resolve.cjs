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
 *
 * F 卡改选目标列（#51）：F-advance（默认推进）/ F-back（回退到更早列 + 原因留痕）/
 * F-back-noreason（不填原因也能退，留痕提示 AI 先问）/ F-same-target（等于当前列被拒）/
 * F-forward-less（晚于当前列但比 seed.to 早 = 推得少一点，仍走推进、不留痕）。
 * 反向注入：`--break=no-back-trace | back-through-gate | allow-same`（onLoad 改 req-resolve.ts）。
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
/* 反向注入：主控从 `--break=` 取、经 QA_BREAK 传给每个场景子进程（子进程 argv 只有 --scenario=）。 */
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''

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
/* 比业务字段，不比整份 board 字节：`persist()` 会把 `claims: []` 略掉、`dragged` 补 false、
 * 项目补 `root: null`，那层序列化归一化会让「什么都没写」也看起来变了。 */
const bizCard = (c) => ({
  column: c.column, draft: c.draft, updatedAt: c.updatedAt, closedAt: c.closedAt ?? null,
  decisions: c.decisions ?? [], claims: c.claims ?? [], comments: c.comments ?? []
})
/* 取某 toolUseId 的全部 tool_result part（应当**恰好 1 条**——写回是就地改写，不是追加）。 */
const resultParts = (toolUseId) => {
  const s = readSession()
  const all = []
  for (const m of s.messages) if (Array.isArray(m.content)) for (const p of m.content) if (p.type === 'tool_result' && p.toolUseId === toolUseId) all.push(p)
  return all
}
const resultText = (toolUseId) => { const r = resultParts(toolUseId); return r.length ? r[0].content : '(无)' }

async function buildReqResolve() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'reqresolve')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'req-resolve'))}\n`)
  /*
   * 反向注入：`esbuild.buildSync` 不支持 plugins，所以这里改用 async `build`。
   * 一律在 req-resolve.ts 源码上改一个锚点，锚点不在了就抛错（静默不注入会假绿）。
   */
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /req-resolve\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-back-trace') {
            /* 回退不留痕：空 authorId / body → setColumnWithNote 回落成普通 setColumn。 */
            must(
              ': setColumnWithNote(card.id, target, backNote, caller)',
              ": setColumnWithNote(card.id, target, { authorId: '', authorName: '', body: '' }, caller)"
            )
          } else if (BREAK === 'back-through-gate') {
            /* 回退也拿去套推进门 → 门不满足时被拒。 */
            must(
              ': setColumnWithNote(card.id, target, backNote, caller)',
              ': advanceCard(card.id, target, caller, { reason: seed.basis })'
            )
          } else if (BREAK === 'allow-same') {
            must('toIdx < 0 || fromIdx < 0 || toIdx === fromIdx', 'toIdx < 0 || fromIdx < 0')
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB }, plugins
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
  const R = await buildReqResolve()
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

  if (scen === 'D-accept-idempotent') {
    /* `decisionId` 命中一条**已被确认**的决策：仍走「幂等成功」（回 accepted、不重复写板）。
     *
     * 这条专防「为了拒绝歧义把主路径也收紧」：收紧只针对**回落文本匹配**（旧边车），
     * 新提议有 `decisionId`，按 id 命中是确定的，没有歧义可言，不该被一起拒掉。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [{ id: 'dec-1', conclusion: 'QA结论', reason: 'r', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'user', createdAt: 1 }] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail', decisionId: 'dec-1' } }))
    const before = bizCard(cardOf('d-card'))
    const r = resolveReq(SESSION, 'tu-d', 'accept')
    eq('DI1 按 id 命中已确认 → 幂等成功', r.ok, true)
    eq('DI2 边车 accepted', readSession().reqproposals['tu-d'].status, 'accepted')
    eq('DI3 板上没被重复写一遍', bizCard(cardOf('d-card')), before)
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

  if (scen === 'D-accept-keep-old' || scen === 'D-accept-take-over') {
    /*
     * 第三选项「仅采纳新的」：确认带 `replaces` 的候选时，`payload.replace === false` 表示
     * **不**把旧结论标失效；省略 `replace` 则照旧取代。
     * 两条场景只差这一个字段 —— 证明这个载荷真的从 `resolveReq` 一路走到 `setDecisionStatus`，
     * 而不是「服务层支持、入口没接」。
     */
    writeHome(
      [
        mkCard({
          id: 'd-card',
          seq: 1,
          column: 'building',
          decisions: [
            { id: 'dec-0', conclusion: '旧结论', reason: 'r', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'user', createdAt: 1, decidedAt: 2 },
            { id: 'dec-1', conclusion: 'QA结论', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 3, replaces: 'dec-0' }
          ]
        })
      ],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail', decisionId: 'dec-1' } })
    )
    const keep = scen === 'D-accept-keep-old'
    const r = resolveReq(SESSION, 'tu-d', 'accept', keep ? { replace: false } : {})
    eq('R1 resolveReq ok', r.ok, true)
    const decs = cardOf('d-card').decisions
    const old = decs.find((d) => d.id === 'dec-0')
    const cur = decs.find((d) => d.id === 'dec-1')
    eq('R2 新条都升为 confirmed', cur.status, 'confirmed')
    eq(keep ? 'R3a 仅采纳新的：旧条仍 confirmed（没被标失效）' : 'R3b 省略 replace：旧条被标 superseded', old.status, keep ? 'confirmed' : 'superseded')
    eq(keep ? 'R4a 旧条没有被塞 supersedes' : 'R4b 旧条的 supersedes 指向新条', old.supersedes, keep ? undefined : 'dec-1')
    eq('R5 新条的 replaces 被清掉（链只存一个方向）', cur.replaces, undefined)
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

  if (scen === 'F-back') {
    /*
     * 回退到更早的列（用户在列推卡下拉里选了比当前列更早的列）：
     *  · 卡在 building 且 decisions 为空 —— planned / building 门都不满足，回退**不套门**仍要成功
     *    （套门就会 invalid，这一条同时证明门只给往前推用）；
     *  · 留痕走既有 `setColumnWithNote`：一条 systemNote=rollback 评论，带用户填的原因；
     *  · enteredColumnAt 按既有换列语义重置（停滞天数从今天重新算）；不回刷「推进到」里程碑。
     */
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'building' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'building', to: 'planned', basis: '' } }))
    const r = resolveReq(SESSION, 'tu-f', 'advance', { target: 'clarify', reason: '方向不对，先回到澄清' })
    eq('B1 回退到更早列 ok（门不满足也能退，回退不套门）', { ok: r.ok }, { ok: true })
    const c = cardOf('f-card')
    eq('B2 列变成 clarify', c.column, 'clarify')
    eq('B3 边车 done 且 seed.to 同步成实际落到的 clarify', { s: readSession().reqproposals['tu-f'].status, to: readSession().reqproposals['tu-f'].seed.to }, { s: 'done', to: 'clarify' })
    const notes = (c.comments ?? []).filter((x) => x.systemNote === 'rollback')
    eq('B4 留痕 1 条 systemNote=rollback', notes.length, 1)
    eq('B5 留痕原样含用户说的原因', notes[0]?.body.includes('原因：方向不对，先回到澄清'), true)
    eq('B6 留痕写明从哪列退回哪列（待澄清）', notes[0]?.body.includes('从「实现中」退回「待澄清」'), true)
    eq('B6b 有原因时提示 AI 据此重新确认、不要照旧再推', notes[0]?.body.includes('不要照旧再推一次'), true)
    eq('B7 留痕是记录型（不挡澄清门）', notes[0]?.blocking, false)
    eq('B8 enteredColumnAt 按换列语义重置（刷新为 now）', c.enteredColumnAt > 1700000000000, true)
    eq('B9 dragged 仍 false（用户确认，不是拖动）', c.dragged === true, false)
    eq('B10 回退不回刷「推进到」里程碑', (c.milestones ?? []).length, 0)
    eq('B11 回灌含「用户确认了回退」与目标列中文名', resultText('tu-f').includes('用户确认了回退') && resultText('tu-f').includes('待澄清'), true)
    eq('B12 没有强推/门类系统留痕（回退不伪造 gate）', (c.comments ?? []).some((x) => x.systemNote === 'advance-force'), false)
    return
  }

  if (scen === 'F-back-noreason') {
    /* 不填原因也能退；照样留一条写明「未填原因」。 */
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'building' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'building', to: 'planned', basis: '' } }))
    const r = resolveReq(SESSION, 'tu-f', 'advance', { target: 'clarify' })
    eq('BN1 不填原因也能退', { ok: r.ok }, { ok: true })
    const c = cardOf('f-card')
    eq('BN2 列变成 clarify', c.column, 'clarify')
    const notes = (c.comments ?? []).filter((x) => x.systemNote === 'rollback')
    eq('BN3 照样留痕 1 条且写明「未说明原因」', notes.length === 1 && notes[0].body.includes('未说明原因'), true)
    eq('BN4 无原因时提示 AI 先问用户（决策 / 方案 / 需求），别直接重推', notes[0]?.body.includes('请先问用户') && notes[0]?.body.includes('别直接重推'), true)
    return
  }

  if (scen === 'F-same-target') {
    /* 目标列等于当前列（渲染层已从下拉里排除；主进程仍要拒）。 */
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'building' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'building', to: 'planned', basis: '' } }))
    const s0 = bizCard(cardOf('f-card'))
    const r = resolveReq(SESSION, 'tu-f', 'advance', { target: 'building' })
    eq('ST1 目标列等于当前列 → 被拒 invalid', { ok: r.ok, error: r.error }, { ok: false, error: 'invalid' })
    eq('ST2 板上零变化（列与评论都没动）', bizCard(cardOf('f-card')), s0)
    eq('ST3 边车 held', readSession().reqproposals['tu-f'].status, 'held')
    return
  }

  if (scen === 'F-forward-less') {
    /*
     * 「推得少一点」不是回退：卡在 clarify，AI 原提议 to=planned，用户改选 clarified（仍晚于当前列）。
     * 走正常向前推进（套门、自动回刷里程碑），**不写回退留痕、不采原因**。
     */
    writeHome([mkCard({ id: 'f-card', seq: 1, column: 'clarify' })],
      sessionFixture('tu-f', { cardId: 'f-card' }, { status: 'pending', seed: { kind: 'reqadvance', cardId: 'f-card', seq: 1, title: 'T', from: 'clarify', to: 'planned', basis: '' } }))
    const r = resolveReq(SESSION, 'tu-f', 'advance', { target: 'clarified', reason: '向前不该用到原因' })
    eq('FL1 推得少一点（仍晚于当前列）→ ok', { ok: r.ok }, { ok: true })
    const c = cardOf('f-card')
    eq('FL2 列变成 clarified', c.column, 'clarified')
    eq('FL3 没有 rollback 留痕、也没把 reason 写进任何评论', (c.comments ?? []).length, 0)
    eq('FL4 回灌说「推进」不说「回退」', resultText('tu-f').includes('用户确认了推进') && !resultText('tu-f').includes('回退'), true)
    eq('FL5 向前照旧自动回刷「推进到」里程碑', (c.milestones ?? []).some((m) => m.stage === 'clarify'), true)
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
    /* 四种「不」：不建 / 取消 / 驳回 / 先不动。
     * **驳回是唯一例外**（#decision-veto-trace）：它要把那条候选就地写成 `rejected` + `rejectReason`，
     * 其余三种仍然板上零变化。断言因此分成「三种零变化」+「驳回只动那一条」两组，不是整体放宽。 */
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
    const before = JSON.parse(s0)
    const rb = resolveReq(SESSION, 'tu-b', 'dismiss')   // 不建
    const rc = resolveReq(SESSION, 'tu-c', 'cancel')    // 取消
    const rd = resolveReq(SESSION, 'tu-d', 'reject')    // 驳回
    const rf = resolveReq(SESSION, 'tu-f', 'hold')      // 先不动
    eq('N1 四种「不」都返回 ok', [rb.ok, rc.ok, rd.ok, rf.ok], [true, true, true, true])

    const after = readBoard()
    const cardB = (id) => before.cards.find((c) => c.id === id)
    const cardA = (id) => after.cards.find((c) => c.id === id)
    /* 比业务字段，不比整卡字节：`persist()` 会把 `claims: []` 略掉、`dragged` 补 false、项目补 `root: null`，
     * 那是序列化归一化，三张卡都会被「改」，拿字节比对会把这层噪音当成产品变化。 */
    const biz = (c) => ({ column: c.column, draft: c.draft, updatedAt: c.updatedAt, closedAt: c.closedAt ?? null, decisions: c.decisions ?? [], claims: c.claims ?? [], comments: c.comments ?? [] })
    const untouched = (id) => JSON.stringify(biz(cardB(id))) === JSON.stringify(biz(cardA(id)))
    eq('N2 不建 / 取消 / 先不动：三张卡的业务字段一个都没变', [untouched('b-none'), untouched('c-draft'), untouched('f-card')], [true, true, true])

    /* 驳回：只把那一张卡的**那一条**决策就地改掉（不追加、不删），其余字段原样。 */
    const d0 = cardB('d-card').decisions[0]
    const d1 = cardA('d-card').decisions
    eq('N2b 驳回留痕：决策条数不变（就地改，不追加不删）', d1.length, 1)
    eq('N2c 驳回留痕：那条候选标成 rejected', d1[0].status, 'rejected')
    eq('N2d 驳回不覆盖 AI 当初的提议理由', d1[0].reason, d0.reason)
    eq('N2e 驳回结论原文不动', d1[0].conclusion, d0.conclusion)
    eq('N2f 驳回记为用户所为', d1[0].decidedBy, 'user')
    eq('N2g 没填理由 → 不写 rejectReason（主进程不写中文哨兵串）', 'rejectReason' in d1[0], false)

    eq('N3 四张卡各落终态', ['tu-b', 'tu-c', 'tu-d', 'tu-f'].map((t) => readSession().reqproposals[t].status), ['rejected', 'rejected', 'rejected', 'held'])
    /* N4-N7 回灌：四种「不」各写回一条（只陈述事实），且都恰好 1 条 */
    eq('N4 B「不建」回灌含「拒绝了这个建卡提议」', resultText('tu-b').includes('拒绝了这个建卡提议'), true)
    eq('N5 C「取消」回灌含「仍是草稿，没有改动」', resultText('tu-c').includes('仍是草稿，没有改动'), true)
    eq('N6 D「驳回」回灌含「已在板上标记「已驳回」」', resultText('tu-d').includes('已在板上标记「已驳回」'), true)
    eq('N7 F「先不动」回灌含「暂不认可这次推进」且不含「按用户意见」（不替用户表态）',
      { hasFact: resultText('tu-f').includes('暂不认可这次推进'), noOpinion: resultText('tu-f').includes('按用户意见') }, { hasFact: true, noOpinion: false })
    eq('N8 四条回灌都恰好 1 条 tool_result', ['tu-b', 'tu-c', 'tu-d', 'tu-f'].map((t) => resultParts(t).length), [1, 1, 1, 1])
    return
  }

  if (scen === 'D-reject') {
    /* 驳回留痕的**载荷贯通**：用户填的理由要真的落到 `BoardDecision.rejectReason`，
     * 且 `reason`（AI 当初的提议理由）必须原样保留——两者是两句不同的理由。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [{ id: 'dec-1', conclusion: 'QA结论', reason: 'AI 提议因为夜间使用', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 1 }] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail', decisionId: 'dec-1' } }))
    const r = resolveReq(SESSION, 'tu-d', 'reject', { rejectReason: '  首屏看不清  ' })
    eq('DR1 resolveReq ok', r.ok, true)
    const d = cardOf('d-card').decisions
    eq('DR2 决策条数不变（就地改）', d.length, 1)
    eq('DR3 标成 rejected', d[0].status, 'rejected')
    eq('DR4 用户理由去空白后落进 rejectReason', d[0].rejectReason, '首屏看不清')
    eq('DR5 AI 当初的 reason 原样保留（没被驳回理由覆盖）', d[0].reason, 'AI 提议因为夜间使用')
    eq('DR6 边车终态 rejected', readSession().reqproposals['tu-d'].status, 'rejected')
    eq('DR7 回灌只有 1 条且含已驳回', { n: resultParts('tu-d').length, has: resultText('tu-d').includes('已在板上标记「已驳回」') }, { n: 1, has: true })
    return
  }

  if (scen === 'D-reject-dup') {
    /* 两条 conclusion 完全相同的候选：种子带 decisionId 时必须点中那一条，不许按文本取末条。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [
      { id: 'dec-A', conclusion: '同名结论', reason: 'rA', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 1 },
      { id: 'dec-B', conclusion: '同名结论', reason: 'rB', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 2 }
    ] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: '同名结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: '同名结论', stage: 'detail', decisionId: 'dec-A' } }))
    resolveReq(SESSION, 'tu-d', 'reject', { rejectReason: 'A 那条不要' })
    const d = cardOf('d-card').decisions
    eq('DD1 按 decisionId 点中第一条（dec-A）', { A: d[0].status, B: d[1].status }, { A: 'rejected', B: 'proposed' })
    eq('DD2 理由落在被点中的那条', d[0].rejectReason, 'A 那条不要')
    eq('DD3 另一条没被写理由', 'rejectReason' in d[1], false)
    return
  }

  if (scen === 'D-reject-dup-fallback') {
    /* 旧边车（无 `decisionId` / id 命不中）+ 同卡两条结论完全相同的**待确认**候选：
     * 回落匹配返回 `{ ambiguous: 2 }`，**明确报错、不猜**。
     *
     * 这条以前钉的是「取末条」，2026-12-08 产品收紧成「唯一才用、多条报错」——理由是取末条会
     * **静默认错条目**：把一条无关的决策写成「已驳回」，回灌还告诉 AI 是另一条被否了。
     * 现在宁可不做，也不能做错。
     *
     * 边界要求（与产品约定一致）：**不写板 / 边车不转终态 / 卡留在待确认**，
     * 用户清掉重复候选后可以原地点重试。 */
    const dupCards = [
      { id: 'dec-A', conclusion: '同名结论', reason: 'rA', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 1 },
      { id: 'dec-B', conclusion: '同名结论', reason: 'rB', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 2 }
    ]
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: dupCards })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: '同名结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: '同名结论', stage: 'detail', decisionId: 'dec-NOPE' } }))
    const before = bizCard(cardOf('d-card'))
    const r = resolveReq(SESSION, 'tu-d', 'reject', { rejectReason: 'x' })
    const d = cardOf('d-card').decisions
    eq('DF1 歧义 → 报 invalid（不再猜某一条）', { ok: r.ok, error: r.error }, { ok: false, error: 'invalid' })
    eq('DF2 报错说清有几条相同（2 条）', /2 条结论相同/.test(r.message ?? ''), true)
    eq('DF3 报错文案是「驳回」口径（不是确认口径）', /无法确定驳回的是哪一条/.test(r.message ?? ''), true)
    /* 这一支是「真·待确认多条」：文案该说「待确认候选」、让用户去「处理」，**不要**串到
     * 非 proposed 那一支的说法（「都不是「待确认」状态」/「查看」）。两种来源文案分开之后，
     * 这条是防「两句话被合成一句」或「分支写反」的第一道闸。 */
    eq('DF3b 文案说「待确认候选」（这一支确实都是待确认）', /2 条结论相同的待确认候选/.test(r.message ?? ''), true)
    eq('DF3c 不串非待确认那一支的说法', /都不是「待确认」状态/.test(r.message ?? ''), false)
    eq('DF3d 让用户去「处理」这些候选', /处理这些候选/.test(r.message ?? ''), true)
    eq('DF4 板上零写入（两条都还是 proposed）', [d[0].status, d[1].status], ['proposed', 'proposed'])
    eq('DF5 板上没有任何一条被写上驳回理由', ['rejectReason' in d[0], 'rejectReason' in d[1]], [false, false])
    eq('DF6 整卡业务字段一个都没变', bizCard(cardOf('d-card')), before)
    eq('DF7 边车不转终态（仍是 pending，可原地点重试）', readSession().reqproposals['tu-d'].status, 'pending')
    eq('DF8 没有回灌 tool_result（没做任何事，不留假回执）', resultText('tu-d'), 'ok')

    /* 确认那条路同样报错，只是文案换成「确认」口径——两条分支各说各的，不能只改一半。 */
    const r2 = resolveReq(SESSION, 'tu-d', 'accept')
    eq('DF9 确认分支也报 invalid', { ok: r2.ok, error: r2.error }, { ok: false, error: 'invalid' })
    eq('DF10 确认分支文案是「确认」口径', /无法确定确认的是哪一条/.test(r2.message ?? ''), true)
    eq('DF10b 确认分支同样说「待确认候选」', /2 条结论相同的待确认候选/.test(r2.message ?? ''), true)
    eq('DF10c 确认分支也不串非待确认那一支', /都不是「待确认」状态/.test(r2.message ?? ''), false)
    eq('DF11 确认分支同样零写入', cardOf('d-card').decisions.map((x) => x.status), ['proposed', 'proposed'])
    return
  }

  if (scen === 'D-locate-unique') {
    /* 收紧歧义**不能把正常路径一起拒了**：同结论里只有 1 条 `proposed`，其余是
     * confirmed / superseded / rejected（历史遗留的重名），旧边车回落仍应命中文那条唯一的待确认。
     * 这也是「命中唯一就正常用」的反向保险。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [
      { id: 'dec-old', conclusion: '同名结论', reason: 'r0', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'user', createdAt: 1 },
      { id: 'dec-sup', conclusion: '同名结论', reason: 'r1', scope: 's', stage: 'detail', status: 'superseded', decidedBy: 'user', createdAt: 2 },
      { id: 'dec-rej', conclusion: '同名结论', reason: 'r2', scope: 's', stage: 'detail', status: 'rejected', decidedBy: 'user', createdAt: 3 },
      { id: 'dec-live', conclusion: '同名结论', reason: 'r3', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 4 }
    ] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: '同名结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: '同名结论', stage: 'detail' } }))
    const r = resolveReq(SESSION, 'tu-d', 'reject', { rejectReason: '就是不要它' })
    eq('DU1 唯一的待确认候选 → 正常驳回', r.ok, true)
    const d = cardOf('d-card').decisions
    eq('DU2 只动了那一条待确认的', d.map((x) => x.status), ['confirmed', 'superseded', 'rejected', 'rejected'])
    eq('DU3 理由落在它身上', d[3].rejectReason, '就是不要它')
    eq('DU4 历史那三条一个都没被写理由', [0, 1, 2].map((i) => 'rejectReason' in d[i]), [false, false, false])
    eq('DU5 边车转 rejected', readSession().reqproposals['tu-d'].status, 'rejected')
    return
  }

  if (scen === 'D-old-sidecar-confirmed') {
    /* **旧边车 + 那条决策已经被确认过**：幂等成功（回 accepted、边车 accepted、板上零写入）。
     *
     * 这条的期望改过一次，记一下来由：
     *  - 最早（回落不筛状态、取末条）→ 命中 confirmed → 幂等 accepted。
     *  - 收紧歧义时改成「回落只在 proposed 里找」→ 0 条 → `stale` + 边车 held。
     *    **那一版是次优解**：用户看到的是「这条候选可能已被删除」，可它明明还在卡上、而且已经定过了。
     *    `stale` 的语义是「你手上这张卡过期了」，用在这里是**事实不符**的误导。
     *  - 现在（`locateTarget` 加了 `present` 一档）→ 认出「在卡上、已 confirmed」→ 回到幂等 accepted。
     *
     * 幂等在这里是**正确**语义：用户点「确认入库」想要的终态就是「它是已确认」，现在已经是了，
     * 该告诉他成功，而不是报一个查无此物的 stale。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [
      { id: 'dec-1', conclusion: 'QA结论', reason: 'r', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'user', createdAt: 1 }
    ] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail' } }))
    const before = bizCard(cardOf('d-card'))
    const r = resolveReq(SESSION, 'tu-d', 'accept')
    eq('OC1 旧边车 + 已确认 → 幂等 accepted（不再报 stale）', { ok: r.ok, error: r.error }, { ok: true, error: undefined })
    eq('OC2 边车 accepted', readSession().reqproposals['tu-d'].status, 'accepted')
    eq('OC3 板上零变化（没被重复写一遍 confirmed）', bizCard(cardOf('d-card')), before)
    return
  }

  if (scen === 'D-old-sidecar-rejected') {
    /* **旧边车 + 该决策已被驳回过 + 驳回时带了新理由**：理由要更新、状态不变。
     *
     * 这是上一轮实测到的静默丢失：`locateTarget` 只在 proposed 里找 → 0 条 → 当「候选不在卡上」，
     * 用户刚敲的那句理由**一个字都没落盘**，回灌还说「已不在卡上」（可它就在卡上，只是已驳回）。
     * 现在 `present` 一档认出它，走 `setDecisionRejectReason`：**只改理由、不动状态**——
     * 状态本来就是 rejected，不需要再过一次 `setDecisionStatus`（那会顺带刷 updatedAt / decidedBy）。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [
      { id: 'dec-1', conclusion: 'QA结论', reason: 'AI 当初的提议理由', scope: 's', stage: 'detail', status: 'rejected', decidedBy: 'user', createdAt: 1, rejectReason: '旧理由' }
    ] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail' } }))
    const r = resolveReq(SESSION, 'tu-d', 'reject', { rejectReason: '  用户补的新理由  ' })
    const d = cardOf('d-card').decisions[0]
    eq('OR1 仍回 rejected（用户的驳回意图成立）', r.ok, true)
    eq('OR2 新理由真的落盘（去空白）', d.rejectReason, '用户补的新理由')
    eq('OR3 状态仍是 rejected（只补理由，不动状态）', d.status, 'rejected')
    eq('OR4 决策条数不变（没有追加第二条）', cardOf('d-card').decisions.length, 1)
    eq('OR5 AI 当初的提议理由没被覆盖', d.reason, 'AI 当初的提议理由')
    eq('OR6 回灌说清「已更新驳回理由」', /已更新驳回理由/.test(resultText('tu-d')), true)
    eq('OR7 回灌不再说「已不在卡上」（事实不符）', /不在卡上/.test(resultText('tu-d')), false)
    eq('OR8 边车 rejected', readSession().reqproposals['tu-d'].status, 'rejected')
    return
  }

  if (scen === 'D-old-sidecar-rejected-noreason') {
    /* 同上，但**没填新理由**：不能把已有理由清掉，也不能白写一次盘。
     * （同进程内 board-store 只加载一次，所以这条单独开一个场景，不跟上面合并。） */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [
      { id: 'dec-1', conclusion: 'QA结论', reason: 'r', scope: 's', stage: 'detail', status: 'rejected', decidedBy: 'user', createdAt: 1, rejectReason: '旧理由' }
    ] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'QA结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'QA结论', stage: 'detail' } }))
    const before = bizCard(cardOf('d-card'))
    const r = resolveReq(SESSION, 'tu-d', 'reject')
    eq('ON1 不填理由也回 rejected', r.ok, true)
    eq('ON2 已有理由没被清掉', cardOf('d-card').decisions[0].rejectReason, '旧理由')
    eq('ON3 板上零写入（连 updatedAt 都不动）', bizCard(cardOf('d-card')), before)
    eq('ON4 回灌说清「未填新理由，未改板」', /未填新理由/.test(resultText('tu-d')), true)
    return
  }

  if (scen === 'D-ambiguous-present') {
    /* `ambiguous` 未被这次改动带偏：**proposed 0 条、但非 proposed 同结论 ≥2** 时，
     * 仍然报 ambiguous（不猜条目、不静默），而不是退化成「随便挑一条 present」。
     * 这是「加了 present 一档」最容易踩的回归：`matches.length === 1` 之外的分支若写漏，
     * 就会把 2 条里的一条当唯一命中。
     *
     * 文案口径（上一轮我**故意没钉**「待确认」这个词——那时产品两处 `ambiguous` 共用一句
     * 「N 条待确认候选」，而这支的候选一条都不是待确认，钉了等于把错的措辞固化）。
     * 现在产品按来源分了两句，可以钉死了：这一支必须说「都不是「待确认」状态」+ 真实状态罗列，
     * 且**不得**出现「待确认候选」——用户照那句去卡里找会一条都找不到。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [
      { id: 'dec-A', conclusion: '同名结论', reason: 'rA', scope: 's', stage: 'detail', status: 'rejected', decidedBy: 'user', createdAt: 1 },
      { id: 'dec-B', conclusion: '同名结论', reason: 'rB', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'user', createdAt: 2 }
    ] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: '同名结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: '同名结论', stage: 'detail' } }))
    const before = bizCard(cardOf('d-card'))
    const r = resolveReq(SESSION, 'tu-d', 'reject', { rejectReason: '不该落盘' })
    const m = r.message ?? ''
    eq('AP1 非 proposed 同结论 ≥2 → 仍报 invalid（不猜）', { ok: r.ok, error: r.error }, { ok: false, error: 'invalid' })
    eq('AP2 说清有几条相同（2 条）', /2 条结论相同/.test(m), true)
    eq('AP2b 说清这一支都不是待确认', /都不是「待确认」状态的候选/.test(m), true)
    eq('AP2c 不得出现「待确认候选」（用户会找不到）', /待确认候选/.test(m), false)
    eq('AP2d 罗列真实状态与条数', { confirmed: /已确认 1 条/.test(m), rejected: /已驳回 1 条/.test(m) }, { confirmed: true, rejected: true })
    eq('AP2e 状态按固定顺序（已确认 在 已驳回 之前）', m.indexOf('已确认 1 条') < m.indexOf('已驳回 1 条'), true)
    eq('AP2f 让用户去「查看」而不是「处理」这些候选', { view: /查看这些候选/.test(m), handle: /处理这些候选/.test(m) }, { view: true, handle: false })
    eq('AP3 板上零写入（没有挑一条补理由）', bizCard(cardOf('d-card')), before)
    eq('AP4 两条都没被写理由', cardOf('d-card').decisions.map((x) => 'rejectReason' in x), [false, false])
    eq('AP5 边车不转终态（仍 pending）', readSession().reqproposals['tu-d'].status, 'pending')
    const r2 = resolveReq(SESSION, 'tu-d', 'accept')
    const m2 = r2.message ?? ''
    eq('AP6 确认分支同样报 invalid', { ok: r2.ok, error: r2.error }, { ok: false, error: 'invalid' })
    eq('AP6b 确认分支同样是「都不是待确认」口径', { other: /都不是「待确认」状态的候选/.test(m2), noStale: /待确认候选/.test(m2) }, { other: true, noStale: false })
    eq('AP6c 确认分支动词是「确认」', /无法确定确认的是哪一条/.test(m2), true)
    eq('AP6d 确认分支也罗列真实状态', /已确认 1 条/.test(m2) && /已驳回 1 条/.test(m2), true)
    eq('AP7 确认分支同样零写入', bizCard(cardOf('d-card')), before)
    return
  }

  if (scen === 'D-present-other-status') {
    /* 已 confirmed / superseded 时点驳回 / 确认：文案要**说出真实状态**，不能再说「可能已被删除」。 */
    writeHome([
      mkCard({ id: 'd-conf', seq: 1, column: 'building', decisions: [
        { id: 'dec-c', conclusion: 'C1', reason: 'r', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'user', createdAt: 1 }
      ] }),
      mkCard({ id: 'd-sup', seq: 2, column: 'building', decisions: [
        { id: 'dec-s', conclusion: 'C2', reason: 'r', scope: 's', stage: 'detail', status: 'superseded', decidedBy: 'user', createdAt: 1 }
      ] })
    ],
      (() => {
        const sess = sessionFixture('tu-c', { cardId: 'd-conf', conclusion: 'C1', stage: 'detail' },
          { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-conf', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'C1', stage: 'detail' } })
        sess.reqproposals['tu-s'] = { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-sup', seq: 2, title: 'T2', cardTitle: 'T2', conclusion: 'C2', stage: 'detail' } }
        sess.messages[1].content.push({ type: 'tool_use', id: 'tu-s', name: 'board_propose_decision', input: { cardId: 'd-sup', conclusion: 'C2', stage: 'detail' } })
        sess.messages[2].content.push({ type: 'tool_result', toolUseId: 'tu-s', content: 'ok', isError: false })
        return sess
      })())
    const beforeC = bizCard(cardOf('d-conf'))
    const r1 = resolveReq(SESSION, 'tu-c', 'reject', { rejectReason: '想驳回' })
    eq('PS1 已 confirmed + 驳回 → 回 rejected（用户的动作被受理）', r1.ok, true)
    eq('PS2 文案说出「已确认」，而不是「可能已被删除」', { hasConfirmed: /已「已确认」/.test(resultText('tu-c')), hasGone: /可能已被删除|不在卡上/.test(resultText('tu-c')) }, { hasConfirmed: true, hasGone: false })
    eq('PS3 板上零写入', bizCard(cardOf('d-conf')), beforeC)

    const beforeS = bizCard(cardOf('d-sup'))
    const r2 = resolveReq(SESSION, 'tu-s', 'accept')
    eq('PS4 已 superseded + 确认 → invalid（不该幂等成功）', { ok: r2.ok, error: r2.error }, { ok: false, error: 'invalid' })
    eq('PS5 文案说出「已失效」（不是「可能已被删除」）', { has: /「已失效」/.test(r2.message ?? ''), wrong: /可能已被删除/.test(r2.message ?? '') }, { has: true, wrong: false })
    eq('PS6 板上零写入', bizCard(cardOf('d-sup')), beforeS)
    return
  }

  if (scen === 'B-edit') {
    /* B 卡编辑框**真的生效**：用户改的标题 / 描述要盖过 AI 工具入参，落到新建的那张卡上。
     * 只验渲染层载荷不够——载荷传出去了、主进程不读，照样是假的。 */
    writeHome([], sessionFixture('tu-b', { title: 'AI 原标题', description: 'AI 原描述', kind: 'req', projectId: 'p1' },
      { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话' } }))
    const r = resolveReq(SESSION, 'tu-b', 'create', { title: '  用户改的标题  ', description: '用户写的描述' })
    eq('BE1 resolveReq ok', r.ok, true)
    const created = readBoard().cards.find((c) => c.title === '用户改的标题')
    eq('BE2 新卡用的是用户改的标题（trim）', !!created, true)
    eq('BE3 新卡描述用用户写的', created?.description, '用户写的描述')
    eq('BE4 没有多建一张 AI 原标题的卡', readBoard().cards.filter((c) => c.title === 'AI 原标题').length, 0)
    return
  }

  if (scen === 'B-edit-none') {
    /* 反向的一半：payload 不带 title 时**必须**沿用工具入参（旧前端向后兼容）。 */
    writeHome([], sessionFixture('tu-b', { title: 'AI 原标题', description: 'AI 原描述', kind: 'req', projectId: 'p1' },
      { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话' } }))
    const r = resolveReq(SESSION, 'tu-b', 'create')
    eq('BN1 resolveReq ok', r.ok, true)
    eq('BN2 没带 payload 时沿用 AI 标题', readBoard().cards.filter((c) => c.title === 'AI 原标题').length, 1)
    return
  }

  if (scen === 'B-edit-cleared') {
    /* 标题被清空：**不静默沿用 AI 原值**，直接报「标题不能为空」让用户填。 */
    writeHome([], sessionFixture('tu-b', { title: 'AI 原标题', kind: 'req', projectId: 'p1' },
      { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话' } }))
    const s0 = snap()
    const r = resolveReq(SESSION, 'tu-b', 'create', { title: '   ' })
    eq('BC1 清空标题 → 失败', { ok: r.ok, error: r.error }, { ok: false, error: 'invalid' })
    eq('BC2 提示是「标题不能为空」而不是「提议里没有标题」', /标题不能为空/.test(r.message ?? ''), true)
    eq('BC3 板上没建出卡（也没偷偷用回 AI 原标题）', snap() === s0, true)
    return
  }

  if (scen === 'D-accept-edit') {
    /* D 卡改了结论再确认：`conclusion` 随确认一次写盘，没改过就保持原值。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [{ id: 'dec-1', conclusion: 'AI 原结论', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 1 }] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'AI 原结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'AI 原结论', stage: 'detail', decisionId: 'dec-1' } }))
    const r = resolveReq(SESSION, 'tu-d', 'accept', { conclusion: '  用户改过的结论  ' })
    eq('DE1 resolveReq ok', r.ok, true)
    const d = cardOf('d-card').decisions
    eq('DE2 结论被用户改的值覆盖（trim）', d[0].conclusion, '用户改过的结论')
    eq('DE3 状态升为 confirmed', d[0].status, 'confirmed')
    eq('DE4 条数不变（就地升格）', d.length, 1)
    eq('DE5 AI 的提议理由不受结论编辑影响', d[0].reason, 'r')
    return
  }

  if (scen === 'D-accept-cleared') {
    /* 结论被清空：结论必填，报错且不动板（不静默沿用旧值）。 */
    writeHome([mkCard({ id: 'd-card', seq: 1, column: 'building', decisions: [{ id: 'dec-1', conclusion: 'AI 原结论', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 1 }] })],
      sessionFixture('tu-d', { cardId: 'd-card', conclusion: 'AI 原结论', stage: 'detail' }, { status: 'pending', seed: { kind: 'reqdecision', cardId: 'd-card', seq: 1, title: 'T', cardTitle: 'T', conclusion: 'AI 原结论', stage: 'detail', decisionId: 'dec-1' } }))
    const s0 = snap()
    const r = resolveReq(SESSION, 'tu-d', 'accept', { conclusion: '   ' })
    eq('DC1 清空结论 → 失败 invalid', { ok: r.ok, error: r.error }, { ok: false, error: 'invalid' })
    eq('DC2 板上没变（没被升成 confirmed）', snap() === s0, true)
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
const SCENARIOS = ['C-confirm', 'D-accept', 'D-accept-idempotent', 'D-accept-edit', 'D-accept-cleared', 'D-reject', 'D-reject-dup', 'D-reject-dup-fallback', 'D-accept-keep-old', 'D-accept-take-over', 'D-locate-unique', 'D-old-sidecar-confirmed', 'D-old-sidecar-rejected', 'D-old-sidecar-rejected-noreason', 'D-ambiguous-present', 'D-present-other-status', 'B-edit', 'B-edit-none', 'B-edit-cleared', 'F-advance', 'F-back', 'F-back-noreason', 'F-same-target', 'F-forward-less', 'F-stale', 'C-stale', 'N-noop', 'N-noop-control', 'DUP-propose', 'DUP-b-stale']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-rr-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = { ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app') }
    if (BREAK) env.QA_BREAK = BREAK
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
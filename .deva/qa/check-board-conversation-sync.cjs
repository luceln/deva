#!/usr/bin/env node
/**
 * 判据：#17「看板 ↔ 会话流程同步」（决策 A–G）+ 结项准入校验。
 *
 * ## 守什么
 *
 * 1. **归类卡不随工作项换列**（#51）：归类卡（`effectiveCardType === 'category'`）不占列、不接受列推进；
 *    工作项进度只汇集到「全部结算 → 让 AI 调 board_propose_closeout」。
 * 2. **结项要 AI 自己拟**（决策 D）：工作项全部结算 → 回执让 AI 调 `board_propose_closeout`，
 *    **不**由聚合函数凭空造四组；那条路正常产出 G 卡种子（归类卡结项不依赖 `column === 'building'`）。
 * 3. **结项准入两道门**（决策 C/5 + #51 完成门）：
 *    · 有未结算工作项 → `closeoutCard` 与 `runBoardProposeCloseout` **都**拒；
 *    · 单张卡缺决策 / 验收 / 提交 → 拒，文案点名缺哪样；
 *    · **归类豁免留痕**（容器卡自己没有提交也能结）。
 * 4. **锁 L1 拆两段**（决策 E）：长回合进行中点「确认推进」→ `ok:true`；此刻 `messages` **一个字没变**，
 *    回灌进了延后队列，回合结束 / 下轮开始前才注入。
 * 5. **同目标档只弹一次**（决策 C 去重）。
 *
 * ## 反向验证（跑完判据后手工做，做完必须恢复）
 *
 * | 破坏方式 | 应变红的断言 |
 * | --- | --- |
 * | `board-child.ts` 的 `aggregateParentAction` 把 `beforeBuilding` 反写成 `!beforeBuilding` | A1 / A4 |
 * | 删掉 `board-card.ts` 里 `closeoutGate` 那两行 | G1 / G2 / G3 |
 * | `closeoutGate` 里删掉留痕那段（只留工作项那段） | T2 / T3 |
 * | `shouldPromptParent` 的返回值恒为 true（去掉去重） | D2 |
 * | `req-resolve.ts` 的 `finish` 把 `injectResult` 换回 `writeBackResult` | I4 |
 * | `chat-turns.ts` 删掉两处 `flushPendingResultInject` | I6 / I5（下一轮注入） |
 *
 * 为什么一个场景一个子进程：`board-store.ts` 是模块级懒加载（`loaded` 常驻内存），一个进程里
 * 第二次读到的 `board.json` 不会被重读，断言会假绿（同 `check-req-lock-scope.cjs`）。
 *
 * 用法：node .deva/qa/check-board-conversation-sync.cjs [--child <场景>]
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const NOW = 1700000000000
const SID = 'sess-sync'
const TU = 'tu-child-1'
const PARENT = 'card-parent'
const CHILD_A = 'card-child-a'
const CHILD_B = 'card-child-b'
const SOLO = 'card-solo'

/** 一张卡的面（协议字段一个不缺的骨架；`over` 覆盖差异项）。 */
const card = (id, seq, over) => ({
  id,
  seq,
  title: `卡 ${seq}`,
  kind: 'req',
  column: 'clarify',
  projectId: 'p1',
  draft: false,
  dragged: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...over
})

const child = (id, seq, state) =>
  card(id, seq, { parentId: PARENT, childState: state, childOrder: seq - 1, column: 'clarify' })

/** #57 目标卡快照：按当前磁盘状态现算（child_state 每次写入都会改 revision）。 */
const tg = (id) => {
  const c = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8')).cards.find((x) => x.id === id) || {}
  return {
    cardId: id,
    projectId: c.projectId ?? 'p1',
    cardType: c.cardType ?? 'item',
    parentId: c.parentId ?? null,
    revision: c.revision ?? 0
  }
}

const messagesOf = (tid) => [
  { role: 'user', content: 'go' },
  { role: 'assistant', content: [{ type: 'tool_use', id: tid, name: 'board_child_state', input: { cardId: CHILD_A, target: tg(CHILD_A), state: 'doing' } }] },
  { role: 'user', content: [{ type: 'tool_result', toolUseId: tid, content: '工作项状态已改为 doing', isError: false }] }
]

// ══ 子进程一侧 ═══════════════════════════════════════════════════════════════
async function runChild(scenario) {
  const ROOT = path.join(os.tmpdir(), `deva-board-sync-${process.pid}`)
  process.env.DEVA_HOME = path.join(ROOT, 'home')
  process.env.TEST_HOME = process.env.DEVA_HOME
  process.env.TEST_APPDATA = path.join(ROOT, 'app')
  process.env.TEST_TMP = ROOT
  for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP'])
    fs.mkdirSync(process.env[k], { recursive: true })
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'config.json'),
    JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] } }, null, 2)
  )

  let pass = 0
  let fail = 0
  const ok = (n, d) => {
    pass++
    console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
  }
  const bad = (n, d) => {
    fail++
    console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
  }
  const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-conversation-sync')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
      `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
      `export * as propose from ${JSON.stringify(path.join(SVC, 'req-proposal.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as cardMod from ${JSON.stringify(path.join(SVC, 'board-card.ts'))}`,
      `export * as boardStore from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as childMod from ${JSON.stringify(path.join(SVC, 'board-child.ts'))}`,
      `export * as inject from ${JSON.stringify(path.join(SVC, 'chat-result-inject.ts'))}`,
      `export * as locks from ${JSON.stringify(path.join(SVC, 'chat-locks.ts'))}`
    ].join('\n')
  )
  const b = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const M = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }

  const boardFile = path.join(process.env.DEVA_HOME, 'board.json')
  const chatsDir = path.join(process.env.DEVA_HOME, 'data', 'chats')
  const sessionFile = path.join(chatsDir, `${SID}.json`)
  const CTX = { workspaceRoot: null, memoryScopeRoot: null, sessionId: SID, personaId: 'general' }

  const writeBoard = (cards) => {
    fs.mkdirSync(chatsDir, { recursive: true })
    fs.writeFileSync(
      boardFile,
      JSON.stringify({ version: 1, cards, projects: [{ id: 'p1', name: '测试项目' }] }, null, 2)
    )
  }
  const diskCard = (id) => JSON.parse(fs.readFileSync(boardFile, 'utf8')).cards.find((c) => c.id === id)
  const boardBytes = () => (fs.existsSync(boardFile) ? fs.readFileSync(boardFile, 'utf8') : '')
  const seedSession = (tid) => {
    M.childMod.resetPromptMemo()
    const s = M.store.ensureSession(SID, { personaId: 'general' })
    s.title = '同步会话'
    s.createdAt = 1
    s.updatedAt = 1
    s.messages = messagesOf(tid)
    s.reqproposals = {}
    return s
  }

  // ── A：归类卡不随工作项推列（#51）；即使手工塞一张 F 提议，确认也会被拒且板上零变化 ──
  if (scenario === 'advance') {
    writeBoard([
      card(PARENT, 1, { column: 'clarify' }),
      child(CHILD_A, 2, 'pending'),
      child(CHILD_B, 3, 'pending')
    ])
    seedSession(TU)
    const r = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'doing' }, CTX)
    assert('A1 归类卡工作项转 doing 时不再出推进种子（归类卡不占列）', r.reqproposal === undefined, JSON.stringify(r.reqproposal ?? null))
    assert('A2 归类卡仍在 clarify（不随工作项换列）', diskCard(PARENT).column === 'clarify', diskCard(PARENT).column)
    assert('A3 工作项自己的状态确实变了（doing）', diskCard(CHILD_A).childState === 'doing', diskCard(CHILD_A).childState)

    /* 归类卡不接受 `advanceCard`：按老协议手动登记一张 F 提议，确认时必须拒绝、卡落 held、板上零变化。 */
    const s = M.store.getSession(SID)
    M.propose.registerReqProposal(s, TU, {
      kind: 'reqadvance', cardId: PARENT, seq: 1, title: '卡 1', from: 'clarify', to: 'building', basis: '工作项已开始'
    })
    const before = boardBytes()
    const res = M.resolve.resolveReq(SID, TU, 'advance')
    assert('A4 归类卡确认推进被拒（invalid）且落 held', res.ok === false && res.error === 'invalid' && res.status === 'held', JSON.stringify(res))
    assert('A5 归类卡列没变', diskCard(PARENT).column === 'clarify', diskCard(PARENT).column)
    assert('A6 确认被拒后 board.json 零写入', boardBytes() === before, boardBytes() === before ? '未写盘' : '被写了')
    assert('A7 工作项所在列没被顺手改（只动归类这条老逻辑已随归类卡推进删掉）', diskCard(CHILD_A).column === 'clarify', diskCard(CHILD_A).column)
  }

  // ── D：同目标档只弹一次（归类卡只汇集到「全部结算 → 提议结项」）────────────
  if (scenario === 'dedupe') {
    writeBoard([card(PARENT, 1, { column: 'clarify' }), child(CHILD_A, 2, 'pending')])
    seedSession(TU)
    const r1 = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'doing' }, CTX)
    const r2 = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'doing' }, CTX)
    assert('D1 工作项未结算时，归类归类不弹推进卡也不提结项', !r1.reqproposal && !/board_propose_closeout/.test(r1.content), r1.summary)
    assert('D2 状态没再变 → 仍不提结项', !r2.reqproposal && !/board_propose_closeout/.test(r2.content), r2.summary)
    const r3 = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'done' }, CTX)
    assert(
      'D3 工作项全结算 → 回执让 AI 调 board_propose_closeout（不凭空造种子，也不看归类卡所在列）',
      !r3.reqproposal && /board_propose_closeout/.test(r3.content),
      r3.summary
    )
    assert('D4 归类卡仍在 clarify（结项不依赖 building）', diskCard(PARENT).column === 'clarify', diskCard(PARENT).column)
    const r4 = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'done' }, CTX)
    assert('D5 状态没再变 → 同目标档不重复催（去重生效）', !/board_propose_closeout/.test(r4.content), r4.summary)
    const r5 = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'dropped' }, CTX)
    assert('D6 工作项状态再变 → 允许再提一次', /board_propose_closeout/.test(r5.content), r5.summary)
  }

  // ── C：工作项全结算 → 结项回执 + board_propose_closeout 出 G 卡种子 ─────────
  if (scenario === 'closeout-ask') {
    writeBoard([
      /* 归类卡不在 building 列也能结项（#51：旧归类卡根本不在列里，不要求 column === 'building'）。 */
      card(PARENT, 1, { column: 'clarify' }),
      child(CHILD_A, 2, 'doing'),
      child(CHILD_B, 3, 'pending')
    ])
    seedSession(TU)
    const r = await M.tools.executeTool('board_child_state', { cardId: CHILD_A, target: tg(CHILD_A), state: 'done' }, CTX)
    const r2 = await M.tools.executeTool('board_child_state', { cardId: CHILD_B, target: tg(CHILD_B), state: 'dropped' }, CTX)
    /* 只看最后那次调用（最后一张工作项结算时聚合才变成「结项」口径）。 */
    const asked = /board_propose_closeout/.test(r2.content)
    assert('C1 工作项全部结算后，回执让 AI 自己拟结项（决策 D）', asked, r2.summary)
    assert('C2 不凭空造结项种子（四组只能由 AI 拟）', !r.reqproposal && !r2.reqproposal, '无 reqproposal')

    const pr = await M.tools.executeTool(
      'board_propose_closeout',
      { cardId: PARENT, groups: { stable1: ['做完了'], stable2: [], improve1: [], improve2: [] } },
      CTX
    )
    assert('C3 调 board_propose_closeout 正常产出 reqcloseout 种子', pr.reqproposal?.kind === 'reqcloseout', JSON.stringify(pr.reqproposal ?? pr.content))
  }

  // ── G：结项硬拦（未结算工作项）人 / AI 两条路都拒 ────────────────────────────
  if (scenario === 'gate-children') {
    writeBoard([
      card(PARENT, 1, { column: 'building' }),
      child(CHILD_A, 2, 'done'),
      child(CHILD_B, 3, 'doing')
    ])
    seedSession(TU)
    const before = boardBytes()
    const r = M.cardMod.closeoutCard(PARENT, { stable1: 'x', stable2: '', improve1: '', improve2: '' })
    assert('G1 有未结算工作项 → closeoutCard 拒绝', r.ok === false && r.reason === 'invalid', JSON.stringify(r))
    assert('G2 拒绝文案给出还差几张', /还有 1 张工作项未完成/.test(r.message ?? ''), r.message)
    assert('G3 板上一个字节没动（拒绝就是零写入）', boardBytes() === before, boardBytes() === before ? '未写盘' : '被写了')

    const pr = await M.tools.executeTool(
      'board_propose_closeout',
      { cardId: PARENT, groups: { stable1: ['x'], stable2: [], improve1: [], improve2: [] } },
      CTX
    )
    assert('G4 会话里提议结项也被同一条判据拦下', pr.isError === true && /工作项未完成/.test(pr.content), pr.content)
  }

  // ── T：留痕完整性（单张卡缺决策 / 验收 / 提交）──────────────────────────────
  if (scenario === 'gate-trail') {
    writeBoard([card(SOLO, 5, { column: 'building' })])
    seedSession(TU)
    const groups = { stable1: 'x', stable2: '', improve1: '', improve2: '' }
    const r0 = M.cardMod.closeoutCard(SOLO, groups)
    assert(
      'T1 三样全缺 → 拒绝，文案点名决策 / 验收 / 提交',
      r0.ok === false && /决策/.test(r0.message) && /验收/.test(r0.message) && /提交/.test(r0.message),
      r0.message
    )

    /* 直接改内存里的那张卡：`board-store` 是懒加载，重写文件不会被重读（这正是分进程的原因）。 */
    M.boardStore.getCard(SOLO).decisions = [
      { id: 'd1', conclusion: 'c', reason: 'r', scope: 's', stage: 'detail', status: 'confirmed', decidedBy: 'ai', createdAt: NOW }
    ]
    const r1 = M.cardMod.closeoutCard(SOLO, groups)
    assert(
      'T2 补了决策 → 仍拒，缺项剩验收 / 提交与 build/cr/verify 里程碑、pass 验收',
      r1.ok === false &&
        /还缺 6 项结项条件，不能结项：验收、提交、build 阶段里程碑、cr 阶段里程碑、verify 阶段里程碑、pass 验收/.test(r1.message),
      r1.message
    )

    M.boardStore.getCard(SOLO).verifications = [{ id: 'v1', title: '跑判据', category: 'positive', result: 'pass', createdAt: NOW }]
    const r2 = M.cardMod.closeoutCard(SOLO, groups)
    assert(
      'T3 补了 pass 验收 → 仍拒，剩提交与三个里程碑',
      r2.ok === false && /还缺 4 项结项条件，不能结项：提交、build 阶段里程碑、cr 阶段里程碑、verify 阶段里程碑/.test(r2.message),
      r2.message
    )

    M.boardStore.getCard(SOLO).commits = [{ sha: 'abc1234', title: 'fix: x', at: NOW }]
    const r2b = M.cardMod.closeoutCard(SOLO, groups)
    assert(
      'T3b 补了提交 → 仍拒，只缺 build/cr/verify 三个阶段里程碑',
      r2b.ok === false && /还缺 3 项结项条件，不能结项：build 阶段里程碑、cr 阶段里程碑、verify 阶段里程碑/.test(r2b.message),
      r2b.message
    )

    M.boardStore.getCard(SOLO).milestones = [
      { id: 'm1', at: NOW, stage: 'build', title: '推进到『实现中』' },
      { id: 'm2', at: NOW, stage: 'cr', title: 'CR 完成' },
      { id: 'm3', at: NOW, stage: 'verify', title: '验收通过' }
    ]
    const r3 = M.cardMod.closeoutCard(SOLO, groups)
    assert('T4 全齐（含 build/cr/verify 里程碑与 pass 验收）→ 允许结项', r3.ok === true, JSON.stringify(r3).slice(0, 120))
  }

  // ── P：归类豁免留痕（容器卡自己没有提交也能结）────────────────────────────
  if (scenario === 'gate-parent') {
    writeBoard([
      card(PARENT, 1, { column: 'building' }),
      child(CHILD_A, 2, 'done'),
      child(CHILD_B, 3, 'dropped')
    ])
    seedSession(TU)
    const r = M.cardMod.closeoutCard(PARENT, { stable1: '子项都做完了', stable2: '', improve1: '', improve2: '' })
    assert('P1 归类（有工作项）没提交也允许结项（容器豁免）', r.ok === true, JSON.stringify(r))
  }

  // ── Q：`dropped` 卡豁免留痕，`done` 卡仍要留痕 ────────────────────────────
  if (scenario === 'gate-dropped') {
    writeBoard([
      card('card-dropped', 7, { column: 'building', childState: 'dropped' }),
      card('card-done', 8, { column: 'building', childState: 'done' })
    ])
    seedSession(TU)
    const groups = { stable1: '决定不做', stable2: '', improve1: '', improve2: '' }
    const rd = M.cardMod.closeoutCard('card-dropped', groups)
    assert('Q1 dropped 卡无留痕也能结项（决定不做本就无提交）', rd.ok === true, JSON.stringify(rd).slice(0, 100))
    const rn = M.cardMod.closeoutCard('card-done', groups)
    assert('Q2 done 卡无留痕仍被拒（豁免只给 dropped）', rn.ok === false && /还缺 7 项结项条件/.test(rn.message ?? ''), rn.message)
  }

  // ── I：锁 L1 —— 长回合里点确认成功，回灌延后到下一轮 ──────────────────────
  if (scenario === 'inject') {
    /* #51 推进门：进 building 需要 confirmed 决策；这里用显式工作项（非归类卡）才能走 advanceCard。 */
    /* #100：进 building 还要 `acceptance` 非空（standard 档），判据先给上。 */
    writeBoard([
      card(PARENT, 1, {
        column: 'clarify',
        cardType: 'item',
        acceptance: ['正常：确认推进后归类到实现中'],
        decisions: [
          { id: 'd1', conclusion: '方案确认', reason: 'r', scope: 's', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }
        ]
      }),
      child(CHILD_A, 2, 'doing')
    ])
    const s = seedSession(TU)
    M.propose.registerReqProposal(s, TU, {
      kind: 'reqadvance',
      cardId: PARENT,
      seq: 1,
      title: '卡 1',
      from: 'clarify',
      to: 'building',
      basis: '工作项已开始'
    })
    M.locks.busySessions.set(SID, 'turn-x')
    const msgsBefore = JSON.stringify(s.messages)

    const r = M.resolve.resolveReq(SID, TU, 'advance')
    assert('I1 回合进行中（busySessions 为真）点「确认推进」→ ok:true', r.ok === true, JSON.stringify(r))
    assert('I2 归类已落盘到 building（段 1 立即成功）', diskCard(PARENT).column === 'building', diskCard(PARENT).column)
    assert('I3 边车终态已落盘', JSON.parse(fs.readFileSync(sessionFile, 'utf8')).reqproposals[TU].status === 'done', JSON.stringify(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).reqproposals[TU]))
    assert('I4 此刻 messages 一个字没变（回灌延后，段 2）', JSON.stringify(M.store.getSession(SID).messages) === msgsBefore, JSON.stringify(M.store.getSession(SID).messages) === msgsBefore ? '未变' : '被改了')
    assert('I5 回灌进了延后队列（等下一轮注入）', M.inject.pendingResultInjectCount(SID) === 1, String(M.inject.pendingResultInjectCount(SID)))

    /* 模拟「本轮结束 / 下轮开始前」：忙标记消失后注入。 */
    M.locks.busySessions.delete(SID)
    const n = M.inject.flushPendingResultInject(SID)
    const after = JSON.stringify(M.store.getSession(SID).messages)
    assert('I6 空闲后注入 1 条', n === 1, String(n))
    assert('I7 注入后那条 tool_result 变成「用户确认了推进」', /用户确认了推进/.test(after), after.slice(-120))
    assert('I8 落盘的会话文件也带上了这条回灌', /用户确认了推进/.test(fs.readFileSync(sessionFile, 'utf8')), '已落盘')
    assert('I9 队列排空（不会重复注入）', M.inject.pendingResultInjectCount(SID) === 0, String(M.inject.pendingResultInjectCount(SID)))
  }

  console.log(`  〔${scenario}〕PASS ${pass} / FAIL ${fail}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  process.exit(fail ? 1 : 0)
}

// ══ 主进程一侧（汇总 + 静态结构）═════════════════════════════════════════════

function runParent() {
let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

const SCENARIOS = [
  ['advance', 'A 归类 clarify + 工作项 doing → 出推进卡，确认后到 building'],
  ['dedupe', 'D 同目标档只弹一次'],
  ['closeout-ask', 'C 工作项全结算 → 让 AI 自己调 board_propose_closeout'],
  ['gate-children', 'G 未结算工作项 → 结项两条路都拒'],
  ['gate-trail', 'T 留痕不齐 → 结项拒（决策 / 验收 / 提交逐项）'],
  ['gate-parent', 'P 归类豁免留痕'],
    ['gate-dropped', 'Q dropped 豁免留痕、done 仍要'],
  ['inject', 'I 锁 L1：忙时确认即时成功、回灌延后']
]

for (const [name, label] of SCENARIOS) {
  console.log(`\n${label}`)
  const r = spawnSync(process.execPath, [__filename, '--child', name], { encoding: 'utf8' })
  const out = (r.stdout || '') + (r.stderr || '')
  const p = (out.match(/^\s+PASS /gm) || []).length
  const f = (out.match(/^\s+FAIL /gm) || []).length
  for (const line of out.split('\n')) if (/^\s+(PASS|FAIL|〔)/.test(line)) console.log(line)
  pass += p
  fail += f
  if (r.status !== 0 && f === 0) {
    console.log(out.split('\n').slice(0, 25).join('\n'))
    bad(`${label} 子进程异常退出`, `code=${r.status}`)
  }
  assert(`${label} 有条断言`, p + f > 0, `PASS ${p} / FAIL ${f}`)
}

console.log('\n静态结构')
{
  /* 源码断言先剥注释（元判据 T1 / T8）：注释里写对了、代码里没做，不能算绿。 */
  const bc = stripComments(fs.readFileSync(path.join(SVC, 'board-child.ts'), 'utf8'))
  assert('S1 聚合判据是纯函数（`aggregateParentAction` 不读盘）', /export function aggregateParentAction\(/.test(bc), '有')
  /* #77 · A9 起 `closeoutGate` 的实现搬到了 `shared/board-gates.ts`（`board-child.ts` 只转出）；
     断言「定义只有一处」要读 shared 那份，再额外确认 main 侧没有第二份定义。 */
  const sharedGates = stripComments(fs.readFileSync(path.join(SRC, 'shared', 'board-gates.ts'), 'utf8'))
  assert(
    'S2 结项准入只有一处实现（`closeoutGate`）',
    (sharedGates.match(/export function closeoutGate\(/g) || []).length === 1 &&
      (bc.match(/export function closeoutGate\(/g) || []).length === 0,
    '一处（shared/board-gates.ts，board-child 只转出）'
  )

  const cardMod = stripComments(fs.readFileSync(path.join(SVC, 'board-card.ts'), 'utf8'))
  assert('S3 人拖结项走了准入校验', /closeoutGate\(/.test(cardMod), 'closeoutCard 里调了 closeoutGate')

  const tools = stripComments(fs.readFileSync(path.join(SVC, 'tools.ts'), 'utf8'))
  /*
   * 只认「调了 closeoutGate」，不写死入参名：`runBoardProposeCloseout` 现在是 `closeoutGate(fresh, cardsNow)`
   * （#58 自动跑测试后重读卡，变量名从 `c` / `cards` 改了），钉死具体实参会让判据随重命名假红。
   */
  assert('S4 会话里提议结项走了同一条准入校验', /const gate = closeoutGate\(/.test(tools), 'runBoardProposeCloseout 里调了 closeoutGate')

  const rr = stripComments(fs.readFileSync(path.join(SVC, 'req-resolve.ts'), 'utf8'))
  assert('S5 段 2 走延后注入（`finish` 里是 injectResult 不是 writeBackResult）', /injectResult\(s, toolUseId/.test(rr) && !/writeBackResult\(/.test(rr), 'injectResult')
  assert('S6 段 1 用的是窄锁 proposalWriting（不是 historyLocked）', /proposalWriting\.add\(sessionId\)/.test(rr) && !/historyLocked\s*\(/.test(rr), '窄锁')

  const turns = stripComments(fs.readFileSync(path.join(SVC, 'chat-turns.ts'), 'utf8'))
  const flushCalls = (turns.match(/flushPendingResultInject\(sessionId\)/g) || []).length
  assert('S7 注入有两个落点（本轮结束 / 下轮开始前）', flushCalls === 2, `出现 ${flushCalls} 次`)
}

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail ? 1 : 0)
}

if (process.argv[2] === '--child') void runChild(process.argv[3])
else runParent()
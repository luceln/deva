#!/usr/bin/env node
/**
 * 判据：「重新分析」= **同一张结项卡原地换内容**（不是「旧卡转已被取代 + 新开一张」）。
 *
 * ## 为什么这条要单独判
 *
 * 用户 2026-12 把方案从「superseded 旧卡 + 新卡接管」改成「原地重算」，而这条链上每一步都会**静默**坏：
 *
 *  · **写板**：`reanalyze` 只要误调一次 `closeoutCard`，用户点个「重新分析」就把卡结项了——数据级破坏，
 *    界面上却只是「卡没了」，看不出是谁干的。
 *  · **多一张卡**：回填没接上（`refresh` 指针丢了），AI 的新结果按自己的 `toolUseId` 另开一条边车，
 *    重开对话就出现「旧卡停在分析中 + 新卡」两块内容——正是这轮改方案要消灭的形态。
 *  · **没叫醒 AI**：通知没投出去，卡永远停在「分析中」转圈，没有任何东西会再推它。
 *
 * ## 为什么一个场景一个子进程
 *
 * `board-store.ts` 是 `let loaded = false` 的**模块级懒加载**：第一次读盘后整份板留在内存里，
 * 同进程再写 `board.json` 也不会被重读。若把「卡已结项 / 在回收站 / 不在实现中」几个场景放进同一进程，
 * 后两个准备的板内容根本不会被看到——断言会以**假绿**的方式通过（`resolveReq` 拿到的还是前一场景的卡）。
 * 这与 `check-closeout-fields.cjs` 开头那条硬要求同源。
 *
 * 另有一条：`reanalyze` 真的会起一轮（`enqueueNotice({wake:true})`），会话随即进入忙态；
 * 而 `resolveReq` 入口有 `historyLocked()`（`busySessions` 就在里面）。故每个场景结束时显式收轮。
 *
 * 用法：node .deva/qa/check-closeout-reanalyze.cjs [--child <场景名>]
 * 反向：node .deva/qa/break-closeout-reanalyze.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const NOW = 1700000000000
const CARD_ID = 'card-co-1'
const SEED_GROUPS = {
  stable1: ['旧候选一'],
  stable2: ['旧候选二'],
  improve1: ['旧候选三'],
  improve2: ['旧候选四']
}
const NEW_GROUPS = {
  stable1: ['新候选一', '新候选一之二'],
  stable2: ['新候选二'],
  improve1: ['新候选三'],
  improve2: []
}
const seedOf = (over = {}) => ({
  kind: 'reqcloseout',
  cardId: CARD_ID,
  seq: 12,
  title: '导入面板失败原因分三列',
  column: 'building',
  groups: SEED_GROUPS,
  ...over
})
const mkCard = (extra = {}) => ({
  id: CARD_ID,
  seq: 12,
  title: '导入面板失败原因分三列',
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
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
  ...extra
})

// ══ 子进程一侧 ═══════════════════════════════════════════════════════════════
if (process.argv[2] === '--child') {
  const scenario = process.argv[3]
  const ROOT = path.join(os.tmpdir(), `deva-co-ra-${process.pid}`)
  process.env.DEVA_HOME = path.join(ROOT, 'home')
  process.env.TEST_HOME = process.env.DEVA_HOME
  process.env.TEST_APPDATA = path.join(ROOT, 'app')
  process.env.TEST_TMP = ROOT
  for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP'])
    fs.mkdirSync(process.env[k], { recursive: true })

  /*
   * 一份可用的模型配置：`reanalyze` 起轮前要确认「有可用模型」，否则回 no-model（Bug3 新增的守卫）。
   * 本机 keyless provider（host=localhost）无需密钥，`resolveDefaultModel()` 能解析出 m1:gpt。
   */
  const CFG = {
    models: {
      activeModelId: 'm1:gpt',
      providers: [
        { id: 'm1', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://localhost:9/v1', enabled: true, models: [{ id: 'gpt', enabled: true }] }
      ]
    }
  }
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(CFG, null, 2))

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
  const eq = (n, a, e) => {
    const A = JSON.stringify(a)
    const E = JSON.stringify(e)
    A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
  }

  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout-reanalyze')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
      `export * as proposal from ${JSON.stringify(path.join(SVC, 'req-proposal.ts'))}`,
      `export * as display from ${JSON.stringify(path.join(SVC, 'chat-display.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as board from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as tasks from ${JSON.stringify(path.join(SVC, 'background-tasks.ts'))}`,
      `export * as turns from ${JSON.stringify(path.join(SVC, 'chat-turns.ts'))}`,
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
  const writeBoard = (cards) => {
    fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
    fs.writeFileSync(
      boardFile,
      JSON.stringify({ version: 1, cards, projects: [{ id: 'p1', name: '测试项目' }] }, null, 2)
    )
  }
  const boardBytes = () => (fs.existsSync(boardFile) ? fs.readFileSync(boardFile, 'utf8') : '')

  /** 会话（`ensureSession` 才接构造参数；`getSession` 读回同一个对象）。 */
  const useSession = (session) => {
    const s = M.store.ensureSession(session.id, { personaId: 'general' })
    s.title = session.title
    s.createdAt = 1
    s.updatedAt = 1
    s.messages = session.messages
    s.reqproposals = session.reqproposals
    return s
  }
  const sessionWith = (proposalMap, id) => ({
    id,
    title: '结项会话',
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-orig', name: 'board_propose_closeout', input: { cardId: CARD_ID } }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-orig', content: '已提议', isError: false }] }
    ],
    reqproposals: proposalMap
  })
  /**
   * 收掉这一轮的**真回合**（`reanalyze` 会起一轮）。不清的话后续 `resolveReq` 一律 `locked`，
   * 判据就变成在测锁、不是在测功能。
   */
  const settle = (sid) => {
    M.tasks.pendingNotices.delete(sid)
    const turnId = M.locks.busySessions.get(sid)
    if (turnId) M.turns.abortTurn(turnId)
    M.locks.busySessions.delete(sid)
    M.locks.compacting.delete(sid)
    M.locks.rewinding.delete(sid)
  }
  const doReanalyze = (sid = 'sess-a') => {
    writeBoard([mkCard()])
    const s = useSession(sessionWith({ 'tu-orig': { status: 'pending', seed: seedOf() } }, sid))
    const before = boardBytes()
    const r = M.resolve.resolveReq(sid, 'tu-orig', 'reanalyze')
    return { s, before, r }
  }

  // ── 场景：正常重算 ─────────────────────────────────────────────────────────
  if (scenario === 'ok') {
    const { s, before, r } = doReanalyze()

    assert('RA1 回执 ok', r.ok === true, JSON.stringify(r))
    eq('RA2 回执 status = pending（不是终态）', r.status, 'pending')

    const e = M.store.getSession(s.id).reqproposals['tu-orig']
    assert('RA3 边车仍是同一条（没有新增条目）', Object.keys(M.store.getSession(s.id).reqproposals).length === 1, Object.keys(M.store.getSession(s.id).reqproposals).join(','))
    eq('RA4 状态回到 pending', e.status, 'pending')
    eq('RA5 四组清空（= 分析中）', e.seed.groups, { stable1: [], stable2: [], improve1: [], improve2: [] })
    eq('RA6 写下 refresh 指针', e.refresh, 'tu-orig')
    assert('RA7 清掉 error（旧降级提示不残留）', e.error === undefined, JSON.stringify(e.error))

    /* ── 板上零变化 ── */
    assert('RA8 board.json 字节完全没变（不写板）', boardBytes() === before, `${before.length}B → ${boardBytes().length}B`)
    const cardNow = M.board.getCard(CARD_ID)
    assert('RA9 卡没有被结项（closedAt 仍空）', !cardNow?.closedAt, JSON.stringify(cardNow?.closedAt))
    eq('RA10 卡没有结项内容（四组仍未落盘）', [cardNow?.stable1 ?? '', cardNow?.stable2 ?? ''], ['', ''])

    /* ── 会话收到一条通知 ── */
    const hist = M.store.getSession(s.id).messages
    const notifyMsg = [...hist].reverse().find((m) => typeof m.content === 'string' && m.content.includes('⟦deva:notify⟧'))
    const noteBody = typeof notifyMsg?.content === 'string' ? notifyMsg.content : ''
    assert('RA11 会话收到一条通知（NOTIFY 消息已进历史）', !!notifyMsg, notifyMsg ? '已入历史' : '没有')
    assert('RA12 通知说清「这张卡现在是分析中」', /分析中/.test(noteBody), noteBody.split('\n')[0] ?? '')
    assert('RA13 通知给出下一步（board_get 读卡 + board_propose_closeout 提议）', /board_get/.test(noteBody) && /board_propose_closeout/.test(noteBody), '含两条工具指引')
    assert('RA14 通知不替用户表态（没有「用户认为/希望」）', !/用户(认为|希望|要求改)/.test(noteBody), '无表态词')
    assert('RA19 通知明确要求「不要新建第二张卡」', /不要新建第二张卡/.test(noteBody), '有该约束')
    assert('RA20 通知起了真实回合（会话进入忙态）', M.locks.busySessions.has(s.id), 'busy=true')
    settle(s.id)
  }

  // ── 场景：卡不满足条件 → 拒绝且不写板、不起轮 ────────────────────────────
  if (scenario === 'reject') {
    /*
     * 一个子场景一个子进程：`board-store` 是模块级懒加载，同一进程里第二次写 `board.json`
     * 不会被重读——那样「在回收站 / 不在实现中」两个场景实际读的还是第一份板，断言会假绿。
     */
    const which = process.argv[4]
    const cases = {
      closed: { patch: { closedAt: NOW }, label: '已结项', wantErr: 'closed' },
      discarded: { patch: { discardedAt: NOW }, label: '在回收站', wantErr: 'discarded' },
      'not-building': { patch: { column: 'clarified' }, label: '不在实现中', wantErr: 'not-building' }
    }
    const c = cases[which]
    writeBoard([mkCard(c.patch)])
    const sid = 'sess-rej'
    const s = useSession(sessionWith({ 'tu-orig': { status: 'pending', seed: seedOf() } }, sid))
    const before = boardBytes()
    const histBefore = s.messages.length
    const r = M.resolve.resolveReq(sid, 'tu-orig', 'reanalyze')
    assert(`RA15-${c.label} 拒绝（error=${c.wantErr}）`, r.ok === false && r.error === c.wantErr, JSON.stringify(r))
    assert(`RA16-${c.label} 板上零变化`, boardBytes() === before, '未写盘')
    assert(
      `RA17-${c.label} 没投通知、没起回合`,
      M.store.getSession(sid).messages.length === histBefore && !M.locks.busySessions.has(sid),
      '没起回合'
    )
    const e = M.store.getSession(sid).reqproposals['tu-orig']
    assert(`RA18-${c.label} 边车没被打回分析中`, e.status !== 'pending' || e.refresh === undefined, JSON.stringify(e.status))
    settle(sid)
  }

  // ── 场景：回填（AI 重跑的新种子落回原条目，不新增块）────────────────────
  if (scenario === 'refill') {
    const { s, r } = doReanalyze('sess-refill')
    assert('RB0 重新分析成功', r.ok === true, JSON.stringify(r))
    settle(s.id)

    /* AI 重跑：另一次 board_propose_closeout，**自己的 toolUseId 是 tu-new**。真运行时那次调用先落进历史。 */
    s.messages = [
      ...s.messages,
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-new', name: 'board_propose_closeout', input: { cardId: CARD_ID, groups: NEW_GROUPS } }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-new', content: '已提议', isError: false }] }
    ]
    M.proposal.registerReqProposal(s, 'tu-new', seedOf({ groups: NEW_GROUPS }))

    const keys = Object.keys(M.store.getSession(s.id).reqproposals)
    assert('RB1 边车只有一条（新种子没有另开条目）', keys.length === 1, keys.join(','))
    eq('RB2 那一条仍是原 toolUseId', keys, ['tu-orig'])
    const e = M.store.getSession(s.id).reqproposals['tu-orig']
    eq('RB3 四组换成了新结果', e.seed.groups, NEW_GROUPS)
    eq('RB4 状态回 pending（可编辑）', e.status, 'pending')
    assert('RB5 refresh 指针已清除（回填完成）', e.refresh === undefined, JSON.stringify(e.refresh))

    /* 重建只出一块，且内容是新的 ——「不残留旧块 + 新块」。 */
    const blocks = []
    for (const m of M.display.displayOf(M.store.getSession(s.id)))
      if (Array.isArray(m.blocks)) for (const x of m.blocks) blocks.push(x)
    const coBlocks = blocks.filter((x) => x.kind === 'reqcloseout')
    assert('RB6 重建出来只有 1 块结项卡（不出现旧块+新块）', coBlocks.length === 1, `实际 ${coBlocks.length} 块`)
    eq('RB7 那一块挂在原 toolUseId 上', coBlocks[0]?.id, 'tu-orig')
    eq('RB8 那一块显示新四组', coBlocks[0]?.groups, NEW_GROUPS)
    eq('RB9 状态 pending（分析完可编辑）', coBlocks[0]?.status, 'pending')
    assert('RB10 历史里只有一个结项入口（tu-new 没造第二张卡）', !coBlocks.some((x) => x.id === 'tu-new'), 'tu-new 不产卡')
  }

  // ── 场景：等待期间已被取消 → 不回填（卡片不复活）──────────────────────────
  if (scenario === 'cancel-first') {
    const { s, r } = doReanalyze('sess-cancel')
    assert('RB11 重新分析成功', r.ok === true, JSON.stringify(r))
    settle(s.id)
    const rc = M.resolve.resolveReq(s.id, 'tu-orig', 'cancel')
    assert('RB12 取消成功', rc.ok === true, JSON.stringify(rc))
    eq('RB13 终态是 held', M.store.getSession(s.id).reqproposals['tu-orig'].status, 'held')
    /* 手动留着 refresh（模拟「打回分析中后又点了取消」的时序） */
    M.store.getSession(s.id).reqproposals['tu-orig'].refresh = 'tu-orig'
    M.proposal.registerReqProposal(s, 'tu-new2', seedOf({ groups: NEW_GROUPS }))
    const e = M.store.getSession(s.id).reqproposals['tu-orig']
    assert('RB14 已处置的条目没被打回 pending（卡片不复活）', e.status !== 'pending', JSON.stringify(e.status))
    /* 关键：终态条目的四组**没被新种子换掉**（等于整条没被覆盖）。取消后四组本就是空的，故断言「仍是空的」。 */
    eq('RB15 终态条目的四组没被新种子覆盖', e.seed.groups, {
      stable1: [],
      stable2: [],
      improve1: [],
      improve2: []
    })
  }

  // ── 场景：同会话里结项「分析中」时，别的卡种被提议 → 不得写进结项条目（Bug2）──────
  if (scenario === 'refill-kind-guard') {
    writeBoard([mkCard()])
    const s = useSession(sessionWith({ 'tu-orig': { status: 'pending', seed: seedOf() } }, 'sess-kind'))
    /* 先正常「重新分析」把结项条目打成 pending + refresh 指针。 */
    const r = M.resolve.resolveReq('sess-kind', 'tu-orig', 'reanalyze')
    assert('RK0 重新分析成功（结项条目分析中）', r.ok === true, JSON.stringify(r))
    settle('sess-kind')
    /* 重算期间，同会话又提议了一张**草稿卡**（kind=reqdraft，不是结项）。 */
    const reqdraftSeed = { kind: 'reqdraft', cardId: 'other-card', seq: 99, title: '别的草稿', columnLabel: '澄清', sessionTitle: 'x' }
    M.proposal.registerReqProposal(s, 'tu-draft', reqdraftSeed)
    const props = M.store.getSession('sess-kind').reqproposals
    const co = props['tu-orig']
    /* 核心：草稿没有写进结项条目——结项条目四组仍是「分析中」的空，refresh 指针还在。 */
    eq('RK1 结项条目四组没被草稿种子换掉（仍全空=分析中）', co.seed.groups, { stable1: [], stable2: [], improve1: [], improve2: [] })
    eq('RK2 结项条目 refresh 指针还在（没被草稿吃掉）', co.refresh, 'tu-orig')
    /* 草稿按自己的 id 另开一条，不串卡。 */
    eq('RK3 草稿另开一条（tu-draft 在）', props['tu-draft']?.seed?.kind, 'reqdraft')
  }

  // ── 场景：会话模型已失效、但全局默认可用 → 写回会话模型、起轮不抛（与 Bug1 同源）──────
  if (scenario === 'model-fallback') {
    writeBoard([mkCard()])
    const s = useSession(sessionWith({ 'tu-orig': { status: 'pending', seed: seedOf() } }, 'sess-mf'))
    s.model = 'deletedmodel:xx' // 来源 provider 已被删（本轮真场景）
    const r = M.resolve.resolveReq('sess-mf', 'tu-orig', 'reanalyze')
    assert('RM1 会话模型失效 + 默认可用 → 重新分析仍成功', r.ok === true && r.status === 'pending', JSON.stringify(r))
    eq('RM2 会话模型被写回可用模型（m1:gpt，起轮体检才不会抛）', M.store.getSession('sess-mf').model, 'm1:gpt')
    const e = M.store.getSession('sess-mf').reqproposals['tu-orig']
    eq('RM3 边车进入分析中（pending）', e.status, 'pending')
    eq('RM4 写下 refresh 指针', e.refresh, 'tu-orig')
    settle('sess-mf')
  }

  // ── 场景：无可用模型 → 回 no-model、不进分析中、不空壳起轮（Bug3）──────────────
  if (scenario === 'no-model-guard') {
    /* 覆盖为「无可用模型」：provider 全停用。必须在第一次 getConfig 之前写（config 模块级缓存）。 */
    fs.writeFileSync(
      path.join(process.env.DEVA_HOME, 'config.json'),
      JSON.stringify(
        {
          models: {
            activeModelId: null,
            providers: [
              { id: 'off', enabled: false, purpose: 'llm', adapter: 'openai', apiHost: 'http://localhost:9', models: [{ id: 'a', enabled: true }] }
            ]
          }
        },
        null,
        2
      )
    )
    writeBoard([mkCard()])
    const s = useSession(sessionWith({ 'tu-orig': { status: 'pending', seed: seedOf() } }, 'sess-nm'))
    const before = boardBytes()
    const histBefore = s.messages.length
    const r = M.resolve.resolveReq('sess-nm', 'tu-orig', 'reanalyze')
    assert('RN1 无可用模型 → ok:false error=no-model（不空壳起轮）', r.ok === false && r.error === 'no-model', JSON.stringify(r))
    const e = M.store.getSession('sess-nm').reqproposals['tu-orig']
    assert('RN2 无模型不改边车状态（不进入分析中）', e.status === 'pending' && e.refresh === undefined, JSON.stringify({ status: e.status, refresh: e.refresh }))
    eq('RN3 四组原样保留（没被清空）', e.seed.groups, SEED_GROUPS)
    assert('RN4 没发通知、没起回合', M.store.getSession('sess-nm').messages.length === histBefore && !M.locks.busySessions.has('sess-nm'), '无副作用')
    assert('RN5 板上零变化', boardBytes() === before, '未写盘')
  }

  console.log(`  〔${scenario}〕PASS ${pass} / FAIL ${fail}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  process.exit(fail ? 1 : 0)
}

// ══ 主进程一侧（汇总 + 静态断言）═════════════════════════════════════════════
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
  ['ok', null, '正常重算：打回分析中 + 不写板 + 投通知'],
  ['reject', 'closed', '卡已结项：拒绝、不写板、不起轮'],
  ['reject', 'discarded', '卡在回收站：拒绝、不写板、不起轮'],
  ['reject', 'not-building', '卡不在实现中：拒绝、不写板、不起轮'],
  ['refill', null, '回填：新种子落回原条目、只一块卡'],
  ['refill-kind-guard', null, '结项分析中时提议别的卡种：不写进结项条目'],
  ['cancel-first', null, '等待期间已取消：不回填、卡片不复活'],
  ['model-fallback', null, '会话模型失效 + 默认可用：写回会话模型、起轮不抛'],
  ['no-model-guard', null, '无可用模型：回 no-model、不进分析中、不空壳起轮']
]

for (const [name, sub, label] of SCENARIOS) {
  console.log(`\n${label}`)
  const args = [__filename, '--child', name, ...(sub ? [sub] : [])]
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' })
  const out = (r.stdout || '') + (r.stderr || '')
  /* 只统计行首的断言结果，别把末尾汇总行「〔x〕PASS n / FAIL m」也数进去。 */
  const p = (out.match(/^\s+PASS /gm) || []).length
  const f = (out.match(/^\s+FAIL /gm) || []).length
  for (const line of out.split('\n')) if (/^\s+(PASS|FAIL|〔)/.test(line)) console.log(line)
  pass += p
  fail += f
  if (r.status !== 0 && f === 0) {
    console.log(out.split('\n').slice(0, 20).join('\n'))
    bad(`${label} 子进程异常退出`, `code=${r.status}`)
  }
  assert(`${label} 有条断言`, p + f > 0, `PASS ${p} / FAIL ${f}`)
}

console.log('\n静态结构')
{
  /*
   * 读源码后**立刻剥注释**：本段全是 `/re/.test(源码)` 的正则断言，注释里天然会提到
   * `'reanalyze'`、`refresh` 这类标识（尤其 C6 那段 `registerReqProposal` 的说明注释里
   * 就写着「只回填…带 `refresh` 指针的目标」）。不剥注释的话，把真正的回填代码删掉、
   * 注释留着，C6 照样绿 —— 判据被注释骗过。
   */
  const read = (p) => stripComments(fs.readFileSync(p, 'utf8'))
  const proto = read(path.join(SRC, 'shared', 'chat-protocol.ts'))
  const rr = read(path.join(SVC, 'req-resolve.ts'))
  const preload = read(path.join(SRC, 'preload', 'index.ts'))
  const prop = read(path.join(SVC, 'req-proposal.ts'))

  assert("C1 协议 ReqDecision 含 'reanalyze'", /\|\s*'reanalyze'/.test(proto), 'ReqDecision 有该取值')
  assert('C2 req-resolve 有 reanalyzeCloseout 实现', /function reanalyzeCloseout/.test(rr), '存在')

  /* 关键：reanalyze 这条路径里**不能**出现 closeoutCard（那就是写板）。 */
  const at = rr.indexOf('function reanalyzeCloseout')
  const nextFn = rr.indexOf('\n}\n', at)
  const body = rr.slice(at, nextFn + 3)
  assert('C3 reanalyzeCloseout 本身不调 closeoutCard（不写板）', !/closeoutCard\(/.test(body), '无 closeoutCard')
  /* 通知在隔壁函数里（`notifyReanalyze`），合起来看这两块。 */
  const nAt = rr.indexOf('function notifyReanalyze')
  const notifyBody = nAt > 0 ? rr.slice(nAt, rr.indexOf('\n}\n', nAt) + 3) : ''
  assert('C4 通知函数用 enqueueNotice 且 wake:true', /enqueueNotice\(/.test(notifyBody) && /wake:\s*true/.test(notifyBody), '有 enqueueNotice + wake')
  assert('C4b 通知函数不碰 closeoutCard（不写板）', !/closeoutCard\(/.test(notifyBody), '无')
  assert('C5 preload 无需为 reanalyze 改签名（走同一个 decision 参数）', /decision: ReqDecision/.test(preload), '签名未变')
  /*
   * C6 原先用 `[\s\S]{0,1500}?refresh` 从函数头一路扫到 `refresh`：1500 字符的窗口既可能
   * 越过函数尾扫到隔壁函数，也会命中函数内**说明注释**里的 `refresh`。改成按大括号配平取
   * 函数体，并在体内断言**真正的代码形态** `props[id]?.refresh`（不是随便哪处出现这三个字）。
   */
  const propAt = prop.indexOf('export function registerReqProposal')
  const propBrace = propAt < 0 ? -1 : prop.indexOf('{', propAt)
  const propBody = propBrace < 0 ? '' : sliceBraced(prop, propBrace) ?? ''
  assert('C6 回填逻辑在 registerReqProposal 里', propBody.length > 0 && /props\[id\]\?\.refresh/.test(propBody), '函数体内有 props[id]?.refresh')
  /* 零自拼：这两个文件都不许出现 streamChat。 */
  assert('C7 req-resolve 不拼模型请求（无 streamChat）', !/streamChat/.test(rr), '无')
}

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail ? 1 : 0)
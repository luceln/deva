#!/usr/bin/env node
/**
 * 判据：#239 AI 对**已有草稿**发起单张转正（board_propose_confirm_draft + resolve 只转正不认领）。
 *
 * ## 守什么
 *
 * 1. **新工具出的是「只转正、不认领」的 C 卡种子**：对一张已存在的草稿卡调
 *    `board_propose_confirm_draft` → 拿到 `kind:'reqdraft'` 的种子，且 `claim === false`。
 * 2. **只对真草稿开放**：非草稿卡 / 不存在的卡 → 工具拒绝（isError），不出种子。
 * 3. **确认走 plain confirmDraft，不写 claims**：边车 seed.claim===false 时，
 *    `resolveReq(..., 'confirm')` 把 `draft` 转成 false，但**不**给这张卡加本会话的认领。
 * 4. **项目校验（F2）**：与 `board_create` 同口径用 `resolveProjectArg(required:true)` 定位项目，
 *    草稿必须属于该项目——**跨项目拒绝、项目无法确定时明确拒绝（不回落全项目）、同项目跨会话放行**，
 *    且**显式 project 优先于挂载推导**（挂载绑的是别的项目时，显式给出草稿所属项目仍受理）。
 * 5. **重开还原 claim=false（回归，来自验收临时 harness）**：`chat-display.displayOf` 重建 C 卡时，
 *    种子里 `claim:false` 必须原样带出（不能丢成默认 true），且 status 以卡本身是否转正为准。
 *
 * ## 为什么用真实服务层（esbuild bundle + electron 桩）
 *
 * 断源码字符串会被注释 / 常量绕过去；这里真跑 `tools.ts` 的 `executeTool`、`req-resolve.ts`
 * 的 `resolveReq`、`chat-display.ts` 的 `displayOf`，读真实落盘的 board.json / 会话边车。
 *
 * ## 每个场景独立子进程 + 独立 DEVA_HOME
 *
 * `board-store.ts` 是进程级懒加载（`let loaded=false`），同进程第二次 `ensureLoaded()` 不重读盘，
 * 同进程跨场景会假绿 / 假红（同 `check-req-cards-m2-confirm.cjs`、`check-req-resolve.cjs`）。
 *
 * ## 两个踩过的坑（都在判据侧修，不改产品行为）
 *
 * 1. **单独跑 `--scenario=` 会崩**：`DEVA_HOME` 只有父进程 `runAll()` 注入，直跑时 `path.join(undefined)`
 *    直接抛 `ERR_INVALID_ARG_TYPE`，表现为「首跑几个场景失败、整套重跑全绿」。现在文件顶部自带兜底隔离。
 * 2. **场景跑完进程不退**：`resolveReq` 的认领成功路径会经 `claimCardByHuman → notifyBoardClaim →
 *    enqueueNotice → wakeForNotices` 真的起一轮 AI，没配模型时打空 baseURL 并按 2/4/8/16/30 秒退避重试，
 *    把子进程拖住约 122 秒。**修法不是强退**，而是在**本场景内隔离这个非目标副作用**：把会话预置成忙
 *    （既有 `busySessions`），`wakeForNotices` 走既有 `historyLocked()` 早退分支——通知照常入队（D4 断言它
 *    在）、但不起 `runTurn`、不发网络；断言仍覆盖生产行为（转正 / 认领 / 通知入队）。场景函数返回后进程自然退出。
 *
 * 用法：node .deva/qa/check-confirm-existing-draft.cjs [--scenario=<名>]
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
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const ok = (n, cond, d) => (cond ? (pass++, console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)) : bad(n, d))
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const SESSION = 'sess-QA'

/*
 * **直跑兜底（不依赖父进程注入 env）**。
 *
 * 为什么必须有：`--scenario=<名>` 直跑（单独复现某一个场景、界面 / 验收成员排查时就是这么跑的）
 * 时，`DEVA_HOME` 只有父进程 `runAll()` 才会注入；不注入时 `path.join(undefined, …)` 直接抛
 * `ERR_INVALID_ARG_TYPE`，场景在写夹具那一步就崩掉——表现成「首跑有几个场景失败、整套重跑又全绿」，
 * 因为整套重跑总是经父进程注入了 env。判据自己保证隔离，不把「必须有人喂环境变量」当前提。
 *
 * 只在**没给** DEVA_HOME 时建一个本次进程专用的临时 home；给了就尊重调用方（父进程注入的真实路径）。
 */
if (!process.env.DEVA_HOME) {
  const fallbackRoot = path.join(os.tmpdir(), `deva-ced-solo-${process.pid}-${Date.now()}`)
  const fallbackHome = path.join(fallbackRoot, 'devahome')
  const fallbackApp = path.join(fallbackRoot, 'app')
  const fallbackProfile = path.join(fallbackRoot, 'up')
  for (const d of [fallbackHome, fallbackApp, fallbackProfile]) fs.mkdirSync(d, { recursive: true })
  process.env.DEVA_HOME = fallbackHome
  process.env.TEST_HOME = fallbackHome
  process.env.TEST_APPDATA = fallbackApp
  process.env.TEST_TMP = fallbackRoot
  process.env.USERPROFILE = fallbackProfile
  process.env.HOME = fallbackProfile
  process.env.APPDATA = fallbackApp
  console.log(`  [solo] 未给 DEVA_HOME，本次使用临时隔离目录：${fallbackHome}`)
}

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const sessionPath = () => path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)
const readSession = () => JSON.parse(fs.readFileSync(sessionPath(), 'utf8'))
const hasSeed = (r) => Object.prototype.hasOwnProperty.call(r, 'reqproposal')

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'confirm-existing-draft')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as T from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}`,
      `export * as R from ${JSON.stringify(path.join(SRC_MAIN, 'req-resolve'))}`,
      `export * as D from ${JSON.stringify(path.join(SRC_MAIN, 'chat-display'))}`,
      /*
       * L / B 只为在判据里**从同一实例**触达既有生产机制（busySessions / pendingNotices）：
       * 把会话预置成「忙」，`wakeForNotices` 会走既有 `historyLocked()` 早退分支——通知照常入队、
       * 断言能读到，但不会 `runTurn` 起真实模型。打包成同一个文件，故这些都是同一份模块单例。
       */
      `export * as L from ${JSON.stringify(path.join(SRC_MAIN, 'chat-locks'))}`,
      `export * as B from ${JSON.stringify(path.join(SRC_MAIN, 'background-tasks'))}`,
      /* N：`queueBoardNotice` 的 1200ms 合并批只有显式 flush 才会进 `pendingNotices`——
         不冲批就读队列，「空」会被误当成「没有通知」（本判据踩过）。 */
      `export * as N from ${JSON.stringify(path.join(SRC_MAIN, 'board-notice'))}`
    ].join('\n')
  )
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA 草稿卡', kind: o.kind ?? 'req', column: o.column ?? 'clarify',
  projectId: o.projectId ?? 'p1', draft: o.draft ?? false, createdAt: 1700000000000, updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000, comments: [], decisions: o.decisions ?? [], claims: o.claims ?? [],
  creator: { id: 'user', name: '本机用户' }, ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(o.closedAt ? { closedAt: o.closedAt } : {})
})

/* 写 board.json / 会话。`projects` 缺省只有 p1；需要跨项目 / 挂载定位时显式传。 */
function writeHome(cards, session, projects) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  const projs = projects ?? [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }]
  fs.writeFileSync(boardPath(), JSON.stringify({ version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)), projects: projs, cards }, null, 2))
  if (session) fs.writeFileSync(sessionPath(), JSON.stringify(session, null, 2))
}

/* 一条最小会话：足够 getSession 取会话标题；resolve 场景再带一条 tool_use + tool_result 供回灌。 */
function sessionFixture(reqproposals, withToolResult) {
  const messages = [{ role: 'user', content: '搞一下' }]
  if (withToolResult) {
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: '好的' },
        { type: 'tool_use', id: withToolResult.toolUseId, name: 'board_create', input: { cardId: withToolResult.cardId } }
      ]
    })
    messages.push({ role: 'user', content: [{ type: 'tool_result', toolUseId: withToolResult.toolUseId, content: 'ok', isError: false }] })
  }
  return {
    id: SESSION, title: 'QA 会话', createdAt: 1700000000000, updatedAt: 1700000000000,
    messages, reqproposals: reqproposals ?? {}
  }
}

async function runScenario(scen) {
  const M = await buildBundle()
  const ctx = { sessionId: SESSION, personaId: 'qa', workspaceRoot: null }

  /* schema 里登记了新工具，入参有 cardId（必填）与 project（同族工具同口径）。 */
  if (scen === 'schema') {
    const spec = M.T.toolSpecs.find((t) => t.name === 'board_propose_confirm_draft')
    ok('SCH1 工具表里有 board_propose_confirm_draft', !!spec, spec ? spec.name : '缺失')
    eq('SCH2 入参声明 cardId 且必填', {
      has: !!(spec && spec.inputSchema && spec.inputSchema.properties && spec.inputSchema.properties.cardId),
      required: !!(spec && spec.inputSchema && Array.isArray(spec.inputSchema.required) && spec.inputSchema.required.includes('cardId'))
    }, { has: true, required: true })
    ok('SCH3 入参声明 project（与 board_propose_create 同口径）',
      !!(spec && spec.inputSchema && spec.inputSchema.properties && spec.inputSchema.properties.project),
      spec ? JSON.stringify(Object.keys((spec.inputSchema && spec.inputSchema.properties) || {})) : '')
    return
  }

  /* ① 对已存在草稿调工具 → reqdraft 种子且 claim===false（显式带同项目 project）。 */
  if (scen === 'propose-draft') {
    writeHome([mkCard({ id: 'c-draft', seq: 1, draft: true, title: '草稿卡' })], sessionFixture())
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-draft', project: 'p1' }, ctx)
    eq('P1 工具不报错', r.isError === true, false)
    const seed = r.reqproposal
    eq('P2 产出了 reqdraft 种子', seed && seed.kind, 'reqdraft')
    eq('P3 claim 为 false（只转正不认领）', seed && seed.claim, false)
    eq('P4 种子指向这张草稿卡', seed && seed.cardId, 'c-draft')
    eq('P5 工具没写盘（草稿仍 draft:true）', cardOf('c-draft').draft, true)
    return
  }

  /* ② 非草稿卡 → 拒绝。 */
  if (scen === 'reject-nondraft') {
    writeHome([mkCard({ id: 'c-live', seq: 2, draft: false })], sessionFixture())
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-live', project: 'p1' }, ctx)
    eq('N1 非草稿被拒（isError）', r.isError, true)
    eq('N2 不出种子', hasSeed(r), false)
    ok('N3 说明了原因（提到草稿/正式）', /草稿|正式/.test(String(r.content)), String(r.content).slice(0, 80))
    return
  }

  /* ② 不存在的卡 → 拒绝。 */
  if (scen === 'reject-missing') {
    writeHome([], sessionFixture())
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'no-such-card', project: 'p1' }, ctx)
    eq('M1 不存在的卡被拒（isError）', r.isError, true)
    eq('M2 不出种子', hasSeed(r), false)
    return
  }

  /* ③ 跨项目：卡属于 p1，却指定 p2 → 拒绝（不跨项目转正）。 */
  if (scen === 'reject-cross-project') {
    writeHome(
      [mkCard({ id: 'c-draft', seq: 1, draft: true, projectId: 'p1' })],
      sessionFixture(),
      [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }, { id: 'p2', name: '另一个项目', createdAt: 2, updatedAt: 2 }]
    )
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-draft', project: 'p2' }, ctx)
    eq('X1 跨项目被拒（isError）', r.isError, true)
    eq('X2 不出种子', hasSeed(r), false)
    ok('X3 说明项目不符（提到 项目/不属于/不符）', /项目|不属于|不符/.test(String(r.content)), String(r.content).slice(0, 120))
    return
  }

  /* ③ 项目无法确定（未挂载、未显式给 project）→ 明确拒绝，不回落全项目。 */
  if (scen === 'reject-undetermined-project') {
    writeHome([mkCard({ id: 'c-draft', seq: 1, draft: true, projectId: 'p1' })], sessionFixture())
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-draft' }, ctx)
    eq('U1 未确定项目被拒（isError）', r.isError, true)
    eq('U2 不出种子（不回落全项目）', hasSeed(r), false)
    ok('U3 提示要指定 project / 挂载对不上', /project|挂载|指定/.test(String(r.content)), String(r.content).slice(0, 120))
    return
  }

  /* ④ 同项目跨会话（手工建 / 别的会话残留的草稿）：显式同项目 project → 放行。 */
  if (scen === 'allow-same-project-cross-session') {
    writeHome([mkCard({ id: 'c-draft', seq: 1, draft: true, projectId: 'p1', sessionId: 'sess-other' })], sessionFixture())
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-draft', project: 'p1' }, ctx)
    eq('A1 同项目跨会话草稿被受理（不报错）', r.isError === true, false)
    eq('A2 产出 reqdraft 种子', r.reqproposal && r.reqproposal.kind, 'reqdraft')
    eq('A3 claim=false', r.reqproposal && r.reqproposal.claim, false)
    return
  }

  /* ④ 按当前挂载目录定位项目：不显式给 project，靠 workspaceRoot→项目 root 推导 → 放行。 */
  if (scen === 'allow-mounted-project') {
    const ws = path.join(process.env.DEVA_HOME, 'ws-mnt')
    fs.mkdirSync(ws, { recursive: true })
    writeHome(
      [mkCard({ id: 'c-draft', seq: 1, draft: true, projectId: 'p1' })],
      sessionFixture(),
      [{ id: 'p1', name: '挂载项目', createdAt: 1, updatedAt: 1, root: ws }]
    )
    const mctx = { sessionId: SESSION, personaId: 'qa', workspaceRoot: ws }
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-draft' }, mctx)
    eq('A4 按当前挂载定位项目 → 受理（不报错）', r.isError === true, false)
    eq('A5 产出种子', r.reqproposal && r.reqproposal.kind, 'reqdraft')
    return
  }

  /*
   * ④ 显式 project 优先于挂载推导：挂载目录绑的是 p1，但显式传 p2，草稿属于 p2
   * （且所属会话不是本会话）→ 必须受理。只认挂载的话会被误判成跨项目拒绝。
   */
  if (scen === 'allow-explicit-project-over-mounted') {
    const ws = path.join(process.env.DEVA_HOME, 'ws-mnt-other')
    fs.mkdirSync(ws, { recursive: true })
    writeHome(
      [mkCard({ id: 'c-draft', seq: 1, draft: true, projectId: 'p2', sessionId: 'sess-other' })],
      sessionFixture(),
      [
        { id: 'p1', name: '挂载项目', createdAt: 1, updatedAt: 1, root: ws },
        { id: 'p2', name: '另一项目', createdAt: 2, updatedAt: 2 }
      ]
    )
    const mctx = { sessionId: SESSION, personaId: 'qa', workspaceRoot: ws }
    const r = await M.T.executeTool('board_propose_confirm_draft', { cardId: 'c-draft', project: 'p2' }, mctx)
    eq('A6 显式 project 优先于挂载推导 → 受理（不报错）', r.isError === true, false)
    eq('A7 产出 reqdraft 种子且 claim=false', [r.reqproposal && r.reqproposal.kind, r.reqproposal && r.reqproposal.claim], ['reqdraft', false])
    eq('A8 种子指向这张草稿卡', r.reqproposal && r.reqproposal.cardId, 'c-draft')
    return
  }

  /* ③ seed.claim===false 的 resolve 确认 → plain confirmDraft，draft=false 且 claims 不新增。 */
  if (scen === 'resolve-no-claim') {
    writeHome(
      [mkCard({ id: 'c-draft', seq: 1, draft: true, title: '草稿卡' })],
      sessionFixture(
        { 'tu-c': { status: 'pending', seed: { kind: 'reqdraft', cardId: 'c-draft', seq: 1, title: '草稿卡', columnLabel: '待澄清', sessionTitle: 'QA 会话', claim: false } } },
        { toolUseId: 'tu-c', cardId: 'c-draft' }
      )
    )
    /*
     * **本场景确实会投一条 wake:true 的通知**，不是「不投」：
     * `req-resolve.ts` 的 C 卡确认在 `claim ? confirmDraftAndClaim : confirmDraft` 之后**无条件**执行
     * `queueBoardNotice(s.id, { text: textConfirmDraft(card), wake: true })`——认不认领都投。
     *
     * 但它先进 `queueBoardNotice` 的 1200ms 合并批（`board-notice.ts` 的 `batches`），不是直接进
     * `pendingNotices`。所以「调用后立刻读 `pendingNotices` 为空」**不能**证明没有通知，那是假证据。
     * 正确做法：显式 `flushBoardNotices(SESSION)` 冲掉批次，再看队列里是不是**恰好一条 wake:true**。
     *
     * 同时必须防「flush 之后真的起一轮模型」：`flushBoardNotices → enqueueNotice → wakeForNotices`，
     * 会话空闲时会 `runTurn` 打网络。故先预置既有 `busySessions` 忙态，让 `wakeForNotices` 走
     * `historyLocked()` 早退分支——通知照常入队、可断言，但不起真实轮、不发任何网络。
     * 收尾 `flushBoardNotices` 后立刻清忙态并清掉队列，保证场景自然退出。
     */
    const r = M.R.resolveReq(SESSION, 'tu-c', 'confirm')
    const c = cardOf('c-draft')
    eq('R1 resolve ok', r.ok, true)
    eq('R2 草稿已转正（draft=false）', c.draft, false)
    eq('R3 没有给这张卡加认领（claims 仍空）', (c.claims || []).map((x) => x.sessionId), [])
    eq('R4 边车终态 accepted', readSession().reqproposals['tu-c'].status, 'accepted')
    /* 批次已被 resolveReq 收进来：冲掉它（此时还没进 pendingNotices，正说明「空」不能当证据）。 */
    eq('R5a 冲批之前 pendingNotices 为空（不能据此判断无通知）', (M.B.pendingNotices.get(SESSION) || []).length, 0)
    M.L.busySessions.set(SESSION, 'qa-guard')
    M.N.flushBoardNotices(SESSION)
    const queued = M.B.pendingNotices.get(SESSION) || []
    eq('R5b flush 之后恰好一条通知', queued.length, 1)
    eq('R5c 该通知 wake:true（声称需要 AI 接着做）', queued.map((n) => n.wake), [true])
    eq('R6 会话忙态下未起真实轮（锁仍在，未被动过）', M.L.busySessions.get(SESSION), 'qa-guard')
    /* 收尾：清忙态、清通知队列，让进程自然退出（不倒腾用户的任何数据）。 */
    M.L.busySessions.delete(SESSION)
    M.B.pendingNotices.delete(SESSION)
    return
  }

  /* 对照：claim 缺省（true）时仍走 confirmDraftAndClaim，会认领给本会话——证明 R3 不是恒真。 */
  if (scen === 'resolve-default-claims') {
    writeHome(
      [mkCard({ id: 'c-draft', seq: 1, draft: true, title: '草稿卡' })],
      sessionFixture(
        { 'tu-c': { status: 'pending', seed: { kind: 'reqdraft', cardId: 'c-draft', seq: 1, title: '草稿卡', columnLabel: '待澄清', sessionTitle: 'QA 会话' } } },
        { toolUseId: 'tu-c', cardId: 'c-draft' }
      )
    )
    /*
     * **隔离非本场景目标的真实 AI 副作用**（不是删生产行为）：
     * 认领成功会经 `claimCardByHuman → notifyBoardClaim → enqueueNotice → wakeForNotices` 真的起一轮模型。
     * 这里把会话预置成「忙」（既有 `busySessions`），`wakeForNotices` 就会走既有 `historyLocked()` 早退分支：
     * 通知照常 `enqueueNotice` 进 `pendingNotices`（下面 D4 断言它确实在），但不起 `runTurn`、不发任何网络。
     * 断言仍覆盖生产行为本身：卡转正（D2）、认领给本会话（D3）、wake 通知入队（D4）。
     */
    M.L.busySessions.set(SESSION, 'qa-guard')
    const r = M.R.resolveReq(SESSION, 'tu-c', 'confirm')
    const c = cardOf('c-draft')
    eq('D1 resolve ok', r.ok, true)
    eq('D2 草稿已转正', c.draft, false)
    eq('D3 缺省 claim 时仍认领给本会话', (c.claims || []).map((x) => x.sessionId), [SESSION])
    eq(
      'D4 指派通知以 wake:true 被捕获（会话忙时入队、未起真实轮）',
      (M.B.pendingNotices.get(SESSION) || []).some((n) => n.wake === true),
      true
    )
    M.L.busySessions.delete(SESSION)
    return
  }

  /*
   * ⑤ 重开还原 claim=false（回归）：displayOf 重建 C 卡块时，种子的 claim:false 必须原样带出，
   * status 以卡本身是否转正为准（已转正→accepted，仍草稿→pending）。两张卡两种终态各测一次。
   */
  if (scen === 'reopen-claim-false') {
    writeHome(
      [mkCard({ id: 'c-ok', seq: 1, draft: false, title: '已转正草稿' }), mkCard({ id: 'c-draft', seq: 2, draft: true, title: '仍草稿' })],
      null
    )
    const sessWith = (cardId, seq, title) => ({
      id: SESSION, title: 'QA 会话', createdAt: 1700000000000, updatedAt: 1700000000000,
      messages: [
        { role: 'user', content: '搞一下' },
        { role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: 'tu-' + cardId, name: 'board_create', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-' + cardId, content: 'ok', isError: false }] }
      ],
      reqproposals: { ['tu-' + cardId]: { status: 'pending', seed: { kind: 'reqdraft', cardId, seq, title, columnLabel: '待澄清', sessionTitle: 'QA 会话', claim: false } } }
    })
    const draftBlockOf = (sess) => {
      for (const m of M.D.displayOf(sess)) {
        if (!m || !Array.isArray(m.blocks)) continue
        for (const b of m.blocks) if (b && b.kind === 'reqdraft') return b
      }
      return null
    }
    const b1 = draftBlockOf(sessWith('c-ok', 1, '已转正草稿'))
    eq('RC1 重开：卡已转正 → status accepted（以卡为准）', b1 && b1.status, 'accepted')
    eq('RC2 重开：claim=false 原样还原', b1 && b1.claim, false)
    const b2 = draftBlockOf(sessWith('c-draft', 2, '仍草稿'))
    eq('RC3 重开：卡仍草稿 → status pending', b2 && b2.status, 'pending')
    eq('RC4 重开：claim=false 原样还原（pending 时也带）', b2 && b2.claim, false)
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = [
  'schema', 'propose-draft', 'reject-nondraft', 'reject-missing',
  'reject-cross-project', 'reject-undetermined-project', 'allow-same-project-cross-session', 'allow-mounted-project', 'allow-explicit-project-over-mounted',
  'resolve-no-claim', 'resolve-default-claims', 'reopen-claim-false'
]

/**
 * 单场景期限（**诊断兜底，只负责把「挂住」记成一条失败，不是根因修复**）。
 *
 * 数值依据：本判据正常场景是**亚秒到 3 秒**（esbuild 打包一次 + 起 node 子进程），整套 11 场景约 7–10 秒。
 * 这里给单场景 **300 秒**，约为正常耗时的 **30 倍**（不是「近一个数量级」）。目的只有两个：
 * ① 判据不再无限等待（原 `spawnSync` 无超时会永久卡住）；② 真挂起时能拿到「哪个场景、挂多久、已输出什么」。
 * 它**不是**产品默认超时，也不代表「场景就该在 300 秒内跑完」；慢机器用 `QA_SCENARIO_TIMEOUT_MS` 覆盖。
 * 仅本判据使用，暂不推广到其它 QA 脚本。
 */
const SCENARIO_TIMEOUT_MS = Number(process.env.QA_SCENARIO_TIMEOUT_MS || 300000)

/** 诊断证据目录：失败 / 超时场景的原始输出落在这里，**不清理**，方便事后核对。 */
const EVIDENCE_DIR = path.join(QA, 'dist', 'confirm-existing-draft', 'evidence')

const nowIso = () => new Date().toISOString()

function runAll() {
  const rows = []
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  for (const scen of SCENARIOS) {
    /* 开始前就打出场景名与时间：万一下一秒挂死，看输出也知道停在哪。 */
    const startedAt = Date.now()
    console.log(`\n-- ${scen} -- [start ${nowIso()}]`)
    const root = path.join(os.tmpdir(), `deva-ced-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = { ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app'), TEST_HOME: home, TEST_APPDATA: path.join(root, 'app'), TEST_TMP: root }
    for (const k of ['USERPROFILE', 'APPDATA', 'TEST_APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8', timeout: SCENARIO_TIMEOUT_MS })
    const elapsed = Date.now() - startedAt
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(out.trimEnd() || '(无输出)')
    /*
     * 工具强制结束 / 子进程被杀都不等于成功，三种状态分开报：
     *  · `timedOut`：spawnSync 超时（`error.code === 'ETIMEDOUT'`，此时 `status` 为 null）；
     *  · `killed`：子进程被信号杀掉（`child.signal` 非空）；
     *  · 正常退出：看 `status` 与 FAIL 行数。
     * 另：`child.error` 只要是**任何**错误（ETIMEDOUT 以外的，如 ENOENT / EACCES / 杀进程失败）都算失败——
     * 这类情况下 `status` 同样可能为 null，只看 `status` 会当成「没有 FAIL 行的正常退出」，形成假绿。
     */
    const timedOut = !!child.error && child.error.code === 'ETIMEDOUT'
    const killedBySignal = !timedOut && !!child.signal
    const spawnErr = !timedOut && !!child.error
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const code = timedOut ? 'timeout' : killedBySignal ? `signal:${child.signal}` : spawnErr ? `error:${child.error.code ?? 'unknown'}` : child.status
    console.log(`  [end ${nowIso()}] ${scen} :: ${elapsed}ms :: exit=${child.status} signal=${child.signal ?? '-'}${timedOut ? ` TOOL-TIMEOUT(${SCENARIO_TIMEOUT_MS}ms)` : ''}`)
    if (timedOut) console.log(`  FAIL ${scen} 超过 ${SCENARIO_TIMEOUT_MS}ms 未结束（诊断兜底触发，判据挂起，不是通过）`)
    if (spawnErr) console.log(`  FAIL ${scen} 子进程报错 ${child.error.code ?? ''}：${child.error.message ?? ''}`)
    const bad = timedOut || killedBySignal || spawnErr || fails > 0 || child.status !== 0
    /*
     * **失败与超时的证据落盘保留**：含完整 stdout/stderr、子进程状态、耗时、以及父进程的活动句柄快照。
     * 失败的场景**连临时隔离目录一起保留**（隔离 root 里有现场所需的本地测试夹具，仅本机，不含用户数据），
     * 并在证据里写明位置；只有通过的场景清理临时目录，免得磁盘堆积。
     */
    if (bad) {
      const ev = path.join(EVIDENCE_DIR, `${stamp}-${scen}.log`)
      fs.writeFileSync(ev, [
        `scenario: ${scen}`,
        `startedAt: ${new Date(startedAt).toISOString()}  elapsedMs: ${elapsed}`,
        `exit=${child.status} signal=${child.signal ?? '-'} timedOut=${timedOut} spawnError=${spawnErr} fails=${fails}`,
        `timeoutMs: ${SCENARIO_TIMEOUT_MS} (诊断兜底，非产品默认)`,
        `child.error: ${child.error ? `${child.error.code ?? ''} ${child.error.message ?? ''}` : '-'}`,
        `activeResources(parent, 仅父进程；子进程已退出，无法取其快照): ${JSON.stringify(activeResourcesOf(process))}`,
        `isolatedRoot(保留，仅本机测试夹具、不含用户数据): ${root}`,
        '--- stdout/stderr ---',
        out || '(无输出)'
      ].join('\n'))
      console.log(`  证据已保留：${ev}`)
      console.log(`  隔离目录已保留：${root}`)
    } else {
      try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    rows.push({ scen, code, fails: fails + (timedOut ? 1 : 0) + (spawnErr ? 1 : 0), elapsed })
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(30)} fail=${r.fails} ${String(r.elapsed).padStart(6)}ms exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

/**
 * 父子进程的**活动资源快照**（挂起时用来判断「测试逻辑跑完了但进程不退」还是「逻辑本身没跑完」）。
 * 用 Node 自带的 `process.getActiveResourcesInfo()`（node 18+），不引第三方依赖。
 */
function activeResourcesOf(p) {
  try {
    return typeof p.getActiveResourcesInfo === 'function' ? p.getActiveResourcesInfo() : ['unavailable']
  } catch {
    return ['unavailable']
  }
}

const MODE = process.argv[2] || ''
if (MODE.startsWith('--scenario=')) {
  /*
   * 场景函数 return 后**不强制退出**：让进程按引用自然结束。若真有不属于本场景目标的资源没释放，
   * 应当在这一步暴露出来（父进程的 `spawnSync` 超时兜底会把它记成一条失败），而不是被 `process.exit` 吞掉。
   * 真实 AI 副作用已在成功路径里用 `busySessions` 隔离（见 `resolve-default-claims` 场景注释）。
   * 退出码：断言有 FAIL 就非零，正常自然退出为 0，供父进程判成败。
   */
  runScenario(MODE.slice('--scenario='.length))
    .then(() => { if (fail > 0) process.exitCode = 1 })
    .catch((e) => { console.error('场景崩了：', e && e.stack ? e.stack : e); process.exit(1) })
} else {
  runAll()
}

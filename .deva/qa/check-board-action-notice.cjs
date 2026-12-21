#!/usr/bin/env node
/**
 * 判据：#24 看板动作回灌会话通知。
 *
 * ## 守什么
 *
 * 1. **合并**：一次界面操作（可能同时触发两个 handler）、或用户连点几下，**只产一条**通知；
 *    同一批里只要有一条需要唤醒，合并后的那条就**唤醒**，且正文**不丢任何一条信息**。
 * 2. **人是唯一触发源**：确认推进 / 确认决策 / 确认草稿走 `req-resolve`，用户拖卡 / 改列 /
 *    改字段 / 改决策状态 / 撤回认领 / 解评论走 `board-ipc`，两条路都要出通知。
 * 3. **wake 分级**（照成员通知那套）：需要 AI 接着干的 `wake:true`；只需让它知道的 `wake:false`
 *    （进 `takeNotices`，下次输入带入）。`wake:false` 必须真进队列、不能被吞。
 * 4. **文案只陈述用户做了什么**（`m_6bce97f4`）：不出现「用户认可 / 用户希望 / 按用户意见」。
 *
 * ## 反向验证（跑完手工做，做完必须恢复）
 *
 * | 破坏方式 | 应变红的断言 |
 * | --- | --- |
 * | `board-notice.ts` 的 `flushBoardNotices` 改成「每条一个通知」（不合并） | `merge` 的 M1 / `mixed-wake` 的 X1 |
 * | `flushBoardNotices` 的 `wake` 改成只看最后一条 `items[items.length-1].wake` | `mixed-wake` 的 X2 |
 * | 删掉 `board-ipc.ts` `taskboard:set-column` 的 `noticeAfter` | `ipc` 的 P1 |
 * | 删掉 `board-ipc.ts` `taskboard:add-comment` 的 `noticeAfter` | `human-writes` 的 A1 |
 * | 删掉 `board-ipc.ts` `taskboard:remove-commit` 的 `noticeAfter` | `human-writes` 的 A8 |
 * | 删掉 `board-ipc.ts` `taskboard:child-state` 的 `noticeAfter` | `human-writes` 的 W A12、静态 `S taskboard:child-state 接了通知` |
 * | 把 `taskboard:child-state` 的 `shelved` 分支 wake 改成 `true` | 静态 `S child-state 的 wake 分档两档都在`、`human-writes` 的 W A13 |
 * | 删掉 `board-ipc.ts` `taskboard:assign-child` 的 `noticeAfter` | `human-writes` 的 W A15、静态 `S taskboard:assign-child 接了通知` |
 * | 把 `taskboard:assign-child` 的 `wake: false` 改成 `true` | 静态 `S 改归属恒 wake:false`、`human-writes` 的 W A15 |
 * | 把 `board-ipc.ts` `child-state` 的 `childStateNoop` 改成恒返回 false（或删掉 `if (!r.ok || noop) return r` 里的 `noop`） | `human-writes` 的 W A21（同值改状态）、A23（重复搁置）、A25（重复解冻） |
 * | 把 `board-ipc.ts` `assign-child` 的 `noop` 改成恒 false（或删掉 `if (!r.ok || noop) return r` 里的 `noop`） | `human-writes` 的 W A26–A28（独立卡移出）、A30（同父重复挂入） |
 * | 删掉 `req-resolve.ts` `resolveAdvance` 的 `queueBoardNotice` | `advance` 的 A1 |
 *
 * 用法：node .deva/qa/check-board-action-notice.cjs [--child <场景>]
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
const SID = 'sess-notice'

/** 一张卡的面（协议字段一个不缺；`over` 覆盖差异项）。 */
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

const CARD = 'card-n1'
const CARD2 = 'card-n2'

// ══ 子进程一侧 ═══════════════════════════════════════════════════════════════
async function runChild(scenario) {
  const ROOT = path.join(os.tmpdir(), `deva-board-notice-${process.pid}`)
  process.env.DEVA_HOME = path.join(ROOT, 'home')
  process.env.TEST_HOME = process.env.DEVA_HOME
  process.env.TEST_APPDATA = path.join(ROOT, 'app')
  process.env.TEST_TMP = ROOT
  for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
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
  const outDir = path.join(QA, 'dist', 'board-action-notice')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as notice from ${JSON.stringify(path.join(SVC, 'board-notice.ts'))}`,
      `export * as bg from ${JSON.stringify(path.join(SVC, 'background-tasks.ts'))}`,
      `export * as locks from ${JSON.stringify(path.join(SVC, 'chat-locks.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
      `export * as propose from ${JSON.stringify(path.join(SVC, 'req-proposal.ts'))}`,
      `export * as boardStore from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as ipc from ${JSON.stringify(path.join(SVC, 'board-ipc.ts'))}`,
      `export * as stub from ${JSON.stringify(STUB)}`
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

  const writeBoard = (cards) => {
    fs.mkdirSync(chatsDir, { recursive: true })
    fs.writeFileSync(boardFile, JSON.stringify({ version: 1, cards, projects: [{ id: 'p1', name: '测试项目' }] }, null, 2))
  }
  const seedSession = () => {
    const s = M.store.ensureSession(SID, { personaId: 'general' })
    s.title = '通知会话'
    s.createdAt = 1
    s.updatedAt = 1
    s.messages = [{ role: 'user', content: 'go' }]
    s.reqproposals = {}
    return s
  }
  /* 上锁：让 `flushBoardNotices → enqueueNotice → wakeForNotices` 不把通知消费掉（`historyLocked` 早退，不删）。
   * 判据要观察「投递出去的那条」本身，而不是让它真的起一轮。 */
  const lock = () => M.locks.busySessions.set(SID, 'turn-test')
  const notices = () => M.bg.pendingNotices.get(SID) ?? []

  // ── merge：一次操作两条 handler 记录 → 合成一条 ────────────────────────────
  if (scenario === 'merge') {
    writeBoard([card(CARD, 1, { column: 'clarify' })])
    seedSession()
    lock()
    M.notice.queueBoardNotice(SID, { text: '用户在看板上把 #1「卡 1」从「待澄清」移到「实现中」', wake: false })
    M.notice.queueBoardNotice(SID, { text: '用户改了 #1「卡 1」的优先级', wake: false })
    const sent = M.notice.flushBoardNotices(SID)
    const q = notices()
    assert('M1 一次操作的两处记录只产一条通知', sent === 1 && q.length === 1, `sent=${sent} q=${q.length}`)
    assert('M2 合并后的正文两条都在（不丢信息）', /移到「实现中」/.test(q[0].body) && /优先级/.test(q[0].body), q[0].body.replace(/\n/g, '⏎'))
    assert('M3 全是 wake:false → 合并后不唤醒', q[0].wake === false, String(q[0].wake))
  }

  // ── mixed-wake：一批里混有 true 与 false → 合并后唤醒且不丢信息 ───────────────
  if (scenario === 'mixed-wake') {
    writeBoard([card(CARD, 1, { column: 'planned' })])
    seedSession()
    lock()
    M.notice.queueBoardNotice(SID, { text: '用户确认把 #1「卡 1」推进到「实现中」', wake: true })
    M.notice.queueBoardNotice(SID, { text: '用户把 #1「卡 1」的标签改成了 bug', wake: false })
    const sent = M.notice.flushBoardNotices(SID)
    const q = notices()
    assert('X1 混批只产一条通知', sent === 1 && q.length === 1, `sent=${sent} q=${q.length}`)
    assert('X2 wake 取并集（有 true 就唤醒）', q[0].wake === true, String(q[0].wake))
    assert('X3 唤醒的正文里 false 那条也在（不因最后一条 false 被吞）', /推进到/.test(q[0].body) && /标签/.test(q[0].body), q[0].body.replace(/\n/g, '⏎'))
  }

  // ── text-split：收尾提示只进「专为通知起的一轮」，绝不进注入进行中的轮 ─────────────
  if (scenario === 'text-split') {
    writeBoard([card(CARD, 1, { column: 'planned' })])
    seedSession()
    lock()
    M.notice.queueBoardNotice(SID, { text: '用户确认把 #1「卡 1」推进到「实现中」', wake: true })
    M.notice.flushBoardNotices(SID)
    const q = notices()
    const ACK = /结束本轮/
    const flat = (s) => (s ?? '').replace(/\n/g, '⏎')
    assert('T1 唤醒通知的 body 不含收尾指令', q.length === 1 && !ACK.test(q[0].body), flat(q[0]?.body))
    assert('T2 body 里没有「停止 / 暂停」这类指令', !/(停止|暂停)/.test(q[0]?.body ?? ''), flat(q[0]?.body))
    assert('T3 唤醒通知带上 ackTurnEnd 标记', q[0]?.ackTurnEnd === true, String(q[0]?.ackTurnEnd))

    /* 会话忙（上面已上锁）→ 通知随工具结果注入**正在进行的**那一轮，走的就是 takeNotices。
     * 这一条咬的是「主任务被通知停掉」那个缺陷，别再被 body 顺带带回来。 */
    const injected = M.bg.takeNotices(SID)
    assert('T4 忙时注入的正文不含收尾指令', !!injected && !ACK.test(injected), flat(injected))
    assert('T5 忙时注入仍带通用尾注「请据此继续推进原来的任务」', /请据此继续推进原来的任务/.test(injected ?? ''), flat(injected))
    assert('T6 注入后队列清空（既有语义不变）', notices().length === 0, String(notices().length))

    /* 专为通知起一轮：那一轮上下文只有这条通知，收尾提示必须还在（否则模型会自己找活干）。 */
    const model = { adapter: 'openai', providerId: '', baseURL: '', model: '' }
    const fresh = M.bg.noticeTurnContent([
      {
        toolUseId: 'tu-t7',
        headline: '看板动作',
        body: '【看板动作】用户刚刚在界面上做了这些事：\n· 用户确认把 #1「卡 1」推进到「实现中」',
        wake: true,
        ackTurnEnd: true,
        model
      }
    ])
    assert('T7 专为通知起的那一轮带收尾提示', ACK.test(fresh), flat(fresh))
    assert('T8 起轮正文同样保留通用尾注', /请据此继续推进原来的任务/.test(fresh), flat(fresh))

    /* shown 分支（内容已直接显示给用户）文案不许被这次改动碰坏。 */
    const shownText = M.bg.noticeTurnContent([
      { toolUseId: 'tu-t9', headline: '成员已完成', body: '成员：前端\n状态：已完成', wake: false, shown: true, model }
    ])
    assert(
      'T9 shown 分支仍用「不必转述」尾注',
      /不必转述/.test(shownText) && !/请据此继续推进原来的任务/.test(shownText),
      flat(shownText)
    )
    assert('T10 shown 通知没有 ackTurnEnd 时不拼收尾指令', !ACK.test(shownText), flat(shownText))
  }

  // ── advance：确认推进 → wake:true 通知 ─────────────────────────────────────
  if (scenario === 'advance') {
    /* #51 推进门：clarify → building 的 building 门要求已有 confirmed 决策。 */
    /* #100：进 building 还要求 `acceptance` 非空（standard 档），判据先给上。 */
    writeBoard([
      card(CARD, 1, {
        column: 'clarify',
        acceptance: ['正常：确认推进后归类到实现中'],
        decisions: [
          { id: 'd1', conclusion: '方案确认', reason: 'r', scope: 's', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }
        ]
      })
    ])
    const s = seedSession()
    M.propose.registerReqProposal(s, 'tu-a', {
      kind: 'reqadvance',
      cardId: CARD,
      seq: 1,
      title: '卡 1',
      from: 'clarify',
      to: 'building',
      basis: '工作项已开始'
    })
    lock()
    const r = M.resolve.resolveReq(SID, 'tu-a', 'advance')
    M.notice.flushBoardNotices(SID)
    const q = notices()
    assert('A1 确认推进成功', r.ok === true, JSON.stringify(r).slice(0, 100))
    assert('A2 出了一条唤醒通知', q.length === 1 && q[0].wake === true, `q=${q.length} wake=${q[0]?.wake}`)
    assert('A3 文案陈述「用户确认把…推进到…」', /用户确认把/.test(q[0].body) && /推进到「实现中」/.test(q[0].body), q[0].body.replace(/\n/g, '⏎'))
  }

  // ── decision：确认决策 → wake:true 通知 ────────────────────────────────────
  if (scenario === 'decision') {
    writeBoard([
      card(CARD, 1, {
        column: 'planned',
        decisions: [
          { id: 'd1', conclusion: '用 overlay 方案', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: NOW }
        ]
      })
    ])
    const s = seedSession()
    s.messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-d', name: 'board_propose_decision', input: { cardId: CARD, conclusion: '用 overlay 方案', stage: 'detail' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-d', content: 'ok', isError: false }] }
    ]
    M.propose.registerReqProposal(s, 'tu-d', {
      kind: 'reqdecision',
      cardId: CARD,
      seq: 1,
      title: '卡 1',
      cardTitle: '卡 1',
      conclusion: '用 overlay 方案',
      stage: 'detail'
    })
    lock()
    const r = M.resolve.resolveReq(SID, 'tu-d', 'accept')
    M.notice.flushBoardNotices(SID)
    const q = notices()
    assert('D1 确认决策成功', r.ok === true, JSON.stringify(r).slice(0, 100))
    assert('D2 出了一条唤醒通知', q.length === 1 && q[0].wake === true, `q=${q.length} wake=${q[0]?.wake}`)
    assert('D3 文案陈述「用户确认了…决策」', /用户确认了/.test(q[0].body) && /决策/.test(q[0].body), q[0].body.replace(/\n/g, '⏎'))
  }

  // ── draft：确认草稿转正 → wake:true 通知 ──────────────────────────────────
  if (scenario === 'draft') {
    writeBoard([card(CARD, 1, { column: 'clarify', draft: true })])
    const s = seedSession()
    s.messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-c', name: 'board_propose_create', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-c', content: 'ok', isError: false }] }
    ]
    M.propose.registerReqProposal(s, 'tu-c', {
      kind: 'reqdraft',
      cardId: CARD,
      seq: 1,
      title: '卡 1',
      columnLabel: '待澄清',
      sessionTitle: '通知会话'
    })
    lock()
    const r = M.resolve.resolveReq(SID, 'tu-c', 'confirm')
    M.notice.flushBoardNotices(SID)
    /* `confirmDraftAndClaim` 顺带指派给本会话，会另发一条既有的「看板指派」通知——那是另一件事，
     * 这里只挑「看板动作」那一条（确认草稿本身）验。 */
    const board = notices().filter((n) => /【看板动作】/.test(n.body))
    assert('C1 确认草稿转正成功', r.ok === true, JSON.stringify(r).slice(0, 100))
    assert('C2 出了一条看板动作唤醒通知', board.length === 1 && board[0].wake === true, `board=${board.length} wake=${board[0]?.wake}`)
    assert('C3 文案陈述「用户确认了草稿卡」', /用户确认了草稿卡/.test(board[0]?.body ?? ''), (board[0]?.body ?? '').replace(/\n/g, '⏎'))
  }

  // ── hold：先不动 → wake:false 通知（进队列不丢）────────────────────────────
  if (scenario === 'hold') {
    writeBoard([card(CARD, 1, { column: 'clarify' })])
    const s = seedSession()
    M.propose.registerReqProposal(s, 'tu-h', {
      kind: 'reqadvance',
      cardId: CARD,
      seq: 1,
      title: '卡 1',
      from: 'clarify',
      to: 'building',
      basis: '工作项已开始'
    })
    lock()
    const r = M.resolve.resolveReq(SID, 'tu-h', 'hold')
    M.notice.flushBoardNotices(SID)
    const q = notices()
    assert('H1 「先不动」成功', r.ok === true, JSON.stringify(r).slice(0, 100))
    assert('H2 出了不唤醒的通知（wake:false，但仍进队列）', q.length === 1 && q[0].wake === false, `q=${q.length} wake=${q[0]?.wake}`)
    assert('H3 文案陈述「用户点了先不动」', /先不动/.test(q[0].body), q[0].body.replace(/\n/g, '⏎'))
  }

  // ── ipc：用户拖卡换列（board-ipc 人工入口）→ 一条合并通知 ─────────────────
  if (scenario === 'ipc') {
    /* #51 推进门：clarify → planned 的 planned 门要求已有 confirmed 决策。 */
    writeBoard([
      card(CARD, 1, {
        column: 'clarify',
        sessionId: SID,
        decisions: [
          { id: 'd1', conclusion: '方案确认', reason: 'r', scope: 's', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }
        ]
      })
    ])
    seedSession()
    lock()
    M.ipc.registerBoardIpc(() => M.stub.__test.makeWindow('main'))
    const handlers = M.stub.__test.ipcHandlers
    const setColumn = handlers.get('taskboard:set-column')
    assert('P0 taskboard:set-column 已注册', typeof setColumn === 'function', typeof setColumn)
    const r = setColumn(null, CARD, 'planned', true)
    M.notice.flushBoardNotices(SID)
    const q = notices()
    assert('P1 用户拖卡 → ok:true', r.ok === true, JSON.stringify(r).slice(0, 100))
    assert('P2 出了恰好一条通知', q.length === 1, `q=${q.length}`)
    assert('P3 wake:false（拖卡只需知道、不必打断）', q[0].wake === false, String(q[0]?.wake))
    assert('P4 文案陈述「用户在看板上把…移到…」', /用户在看板上把/.test(q[0].body) && /移到/.test(q[0].body), q[0].body.replace(/\n/g, '⏎'))
  }

  // ── human-writes：人工写入口各出一条通知（既有 11 条 wake:true；#36 两条新通道按档 wake）──
  if (scenario === 'human-writes') {
    const SHA = 'a'.repeat(40)
    const C2 = 'card-n2'
    const C3 = 'card-n3'
    const C4 = 'card-n4'
    /* #36 新通道用：一张归类（C5）、两张工作项（C6 / C7）、一张可挂入的独立卡（C8）。 */
    const C5 = 'card-n5'
    const C6 = 'card-n6'
    const C7 = 'card-n7'
    const C8 = 'card-n8'
    writeBoard([
      card(CARD, 1, {
        column: 'building',
        sessionId: SID,
        comments: [{ id: 'cm1', authorId: 'user', authorName: '本机用户', body: '旧评论', createdAt: NOW, resolved: false }],
        decisions: [
          { id: 'd1', conclusion: '用 wheel 方案', reason: 'r', scope: 'renderer', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: NOW }
        ]
      }),
      card(C2, 2, { sessionId: SID, discardedAt: NOW }),
      card(C3, 3, { sessionId: SID, closedAt: NOW }),
      card(C4, 4, { sessionId: SID }),
      card(C5, 5, { sessionId: SID }),
      card(C6, 6, { sessionId: SID, parentId: C5, childState: 'pending' }),
      card(C7, 7, { sessionId: SID, parentId: C5, childState: 'pending' }),
      card(C8, 8, { sessionId: SID })
    ])
    seedSession()
    lock()
    M.ipc.registerBoardIpc(() => M.stub.__test.makeWindow('main'))
    const h = M.stub.__test.ipcHandlers
    /** 每次调用后立刻 flush 并清空队列，这样每条断言只看这一次动作的通知。 */
    const flush = () => {
      M.notice.flushBoardNotices(SID)
      const q = notices()
      M.bg.pendingNotices.delete(SID)
      return q
    }
    const one = (label, ch, fn, textRe) => {
      assert(`W ${ch} 已注册`, typeof h.get(ch) === 'function', typeof h.get(ch))
      const r = fn()
      const q = flush()
      assert(`W ${label}：写成功`, r.ok === true, JSON.stringify(r).slice(0, 80))
      assert(`W ${label}：恰好一条通知、wake:true`, q.length === 1 && q[0].wake === true, `q=${q.length} wake=${q[0]?.wake}`)
      assert(`W ${label}：文案陈述用户做了什么`, textRe.test(q[0]?.body ?? ''), (q[0]?.body ?? '').replace(/\n/g, '⏎'))
      return q[0]?.body ?? ''
    }

    const bComment = one(
      'A1 人写评论',
      'taskboard:add-comment',
      () =>
        h.get('taskboard:add-comment')(null, CARD, {
          authorId: 'user',
          authorName: '本机用户',
          body: '这里应该改用 overlay 滚动条方案，否则右边的滚动条会把卡面压窄一圈'
        }),
      /用户在看板上给.*写了一条评论/
    )
    assert('W A1 评论只带摘要（长正文被截断加省略号）', /…/.test(bComment), bComment.replace(/\n/g, '⏎'))

    one(
      'A2 人删评论',
      'taskboard:remove-comment',
      () => h.get('taskboard:remove-comment')(null, CARD, 'cm1'),
      /用户删掉了.*上的一条评论/
    )

    one(
      'A3 人加决策',
      'taskboard:add-decision',
      () =>
        h.get('taskboard:add-decision')(null, CARD, {
          conclusion: '改用 overlay 方案',
          reason: '滚动条压卡面',
          scope: 'renderer',
          stage: 'detail',
          status: 'proposed',
          decidedBy: 'user'
        }),
      /用户给.*加了一条决策「改用 overlay 方案」/
    )

    one(
      'A4 人改决策层级',
      'taskboard:set-decision-stage',
      () => h.get('taskboard:set-decision-stage')(null, CARD, 'd1', 'scope'),
      /用户把.*上一条决策的层级改成了「范围」/
    )

    one(
      'A5 人删决策',
      'taskboard:remove-decision',
      () => h.get('taskboard:remove-decision')(null, CARD, 'd1'),
      /用户删掉了.*上的一条决策/
    )

    one(
      'A6 人挂提交',
      'taskboard:add-commit',
      () => h.get('taskboard:add-commit')(null, CARD, { sha: SHA, message: 'feat: x #1 / y' }),
      /用户手动把提交 aaaaaaaa 挂到了/
    )

    one(
      'A7 人给提交回评论',
      'taskboard:add-commit-comment',
      () => h.get('taskboard:add-commit-comment')(null, CARD, SHA, '这条提交和卡对不上，删掉它'),
      /回了一条评论/
    )

    one(
      'A8 人删提交关联',
      'taskboard:remove-commit',
      () => h.get('taskboard:remove-commit')(null, CARD, SHA),
      /用户删掉了.*上指向 aaaaaaaa 的提交关联/
    )

    one(
      'A9 人从回收站恢复',
      'taskboard:restore-discarded',
      () => h.get('taskboard:restore-discarded')(null, C2),
      /从回收站恢复到了看板/
    )

    one(
      'A10 人重新打开结项卡',
      'taskboard:reopen',
      () => h.get('taskboard:reopen')(null, C3),
      /用户重新打开了/
    )

    one(
      'A11 人把卡移进回收站',
      'taskboard:remove',
      () => h.get('taskboard:remove')(null, C4),
      /移进了回收站/
    )

    /* ── #36 两条新通道（`taskboard:child-state` / `taskboard:assign-child`）：wake 分档不一刀切 ──
     * 上面那组 11 条都该 wake:true；这两条里只有「改工作项状态」唤醒，搁置/解冻与改归属只记进队列。
     * 用带 wake 期望的写法单独钉，别混进上面 `one()` 的 wake:true 组里蒙过去。 */
    const oneWake = (label, ch, fn, wake, textRe) => {
      assert(`W ${ch} 已注册`, typeof h.get(ch) === 'function', typeof h.get(ch))
      const r = fn()
      const q = flush()
      assert(`W ${label}：写成功`, r.ok === true, JSON.stringify(r).slice(0, 80))
      assert(`W ${label}：恰好一条通知、wake:${wake}`, q.length === 1 && q[0].wake === wake, `q=${q.length} wake=${q[0]?.wake}`)
      assert(`W ${label}：文案陈述用户做了什么`, textRe.test(q[0]?.body ?? ''), (q[0]?.body ?? '').replace(/\n/g, '⏎'))
      return q[0]?.body ?? ''
    }

    oneWake(
      'A12 人改工作项状态',
      'taskboard:child-state',
      () => h.get('taskboard:child-state')(null, { cardId: C6, state: 'doing' }),
      true,
      /用户把工作项 #6「卡 6」 的状态改成了「进行中」/
    )

    oneWake(
      'A13 人搁置工作项',
      'taskboard:child-state',
      () => h.get('taskboard:child-state')(null, { cardId: C7, shelved: true }),
      false,
      /用户把工作项 #7「卡 7」 搁置了（状态保持不变）/
    )

    oneWake(
      'A14 人解冻工作项',
      'taskboard:child-state',
      () => h.get('taskboard:child-state')(null, { cardId: C7, shelved: false }),
      false,
      /用户把工作项 #7「卡 7」 解冻了/
    )

    oneWake(
      'A15 人把卡挂到归类',
      'taskboard:assign-child',
      () => h.get('taskboard:assign-child')(null, { cardId: C8, parentId: C5 }),
      false,
      /用户把 #8「卡 8」 挂到了归类 #5「卡 5」 下/
    )

    oneWake(
      'A16 人把卡移出归类（parentId:null）',
      'taskboard:assign-child',
      () => h.get('taskboard:assign-child')(null, { cardId: C8, parentId: null }),
      false,
      /用户把 #8「卡 8」 从归类里移出来了/
    )

    /* 移出另外两种写法（省略 / 空串）也按移出处理：先挂回去（这次的通知丢弃），再分别用两种写法移出。 */
    const reassign = () => {
      h.get('taskboard:assign-child')(null, { cardId: C8, parentId: C5 })
      flush()
    }
    reassign()
    oneWake(
      'A17 人把卡移出归类（省略 parentId）',
      'taskboard:assign-child',
      () => h.get('taskboard:assign-child')(null, { cardId: C8 }),
      false,
      /用户把 #8「卡 8」 从归类里移出来了/
    )
    reassign()
    oneWake(
      'A18 人把卡移出归类（parentId 空串）',
      'taskboard:assign-child',
      () => h.get('taskboard:assign-child')(null, { cardId: C8, parentId: '' }),
      false,
      /用户把 #8「卡 8」 从归类里移出来了/
    )

    /* state 与 shelved 互斥：都缺 / 都给一律 invalid，且不该记通知（不猜优先级）。 */
    {
      const both = h.get('taskboard:child-state')(null, { cardId: C6, state: 'done', shelved: true })
      const qBoth = flush()
      assert(
        'W A19 child-state 同时给 state 与 shelved → invalid 且不出通知',
        both.ok === false && both.reason === 'invalid' && qBoth.length === 0,
        `ok=${both.ok} reason=${both.reason} q=${qBoth.length}`
      )
      const neither = h.get('taskboard:child-state')(null, { cardId: C6 })
      const qNeither = flush()
      assert(
        'W A20 child-state 两者都不给 → invalid 且不出通知',
        neither.ok === false && neither.reason === 'invalid' && qNeither.length === 0,
        `ok=${neither.ok} reason=${neither.reason} q=${qNeither.length}`
      )
    }

    /* ── #36 幂等空操作（4979366）：同值改状态 / 重复搁置 / 重复解冻 / 同父重复挂入 / 独立卡移出 ──
     * 服务层照旧返回 ok，handler 据此**不发通知**（卡上一个字没变，发了只会让 AI 以为用户又操作了一次）。
     * 每条空操作都用「先来一次真变化」做对照（oneWake 那条），0 通知才不是通道失灵造成的假绿。 */
    const noop = (label, fn) => {
      const r = fn()
      const q = flush()
      assert(`W ${label}：返回 ok 且不发通知`, r.ok === true && q.length === 0, `ok=${r.ok} reason=${r.reason} q=${q.length}`)
      return r
    }
    const setState = (cardId, state) => () => h.get('taskboard:child-state')(null, { cardId, state })
    const setShelved = (cardId, shelved) => () => h.get('taskboard:child-state')(null, { cardId, shelved })
    const assign = (arg) => () => h.get('taskboard:assign-child')(null, arg)

    /* 同值改状态：C6 在 A12 已改成 doing，再传一次 doing。 */
    noop('A21 同值改状态（C6 再设 doing）', setState(C6, 'doing'))

    /* 重复搁置：先真搁置一次（对照，出 1 条 wake:false），再重复搁置（0 条）。 */
    oneWake(
      'A22 对照：C7 真搁置（真变化）',
      'taskboard:child-state',
      setShelved(C7, true),
      false,
      /用户把工作项 #7「卡 7」 搁置了（状态保持不变）/
    )
    noop('A23 重复搁置（C7 已搁置再搁置）', setShelved(C7, true))

    /* 重复解冻：先真解冻一次（对照），再重复解冻（0 条）。 */
    oneWake('A24 对照：C7 真解冻（真变化）', 'taskboard:child-state', setShelved(C7, false), false, /用户把工作项 #7「卡 7」 解冻了/)
    noop('A25 重复解冻（C7 已解冻再解冻）', setShelved(C7, false))

    /* 独立卡（C8 在 A18 已移出）再传移出：null / 省略 / 空串三种写法都是空操作。 */
    noop('A26 独立卡移出（parentId:null）', assign({ cardId: C8, parentId: null }))
    noop('A27 独立卡移出（省略 parentId）', assign({ cardId: C8 }))
    noop('A28 独立卡移出（parentId 空串）', assign({ cardId: C8, parentId: '' }))

    /* 同父重复挂入：先真挂一次（对照），再挂同一归类（0 条），且卡上的归属字段一个没变。 */
    oneWake(
      'A29 对照：C8 真挂到归类 C5（真变化）',
      'taskboard:assign-child',
      assign({ cardId: C8, parentId: C5 }),
      false,
      /用户把 #8「卡 8」 挂到了归类 #5「卡 5」 下/
    )
    const beforeRepeat = M.boardStore.getCard(C8)
    const beforeSnap = { parentId: beforeRepeat.parentId, childOrder: beforeRepeat.childOrder, updatedAt: beforeRepeat.updatedAt }
    noop('A30 同父重复挂入（C8 再挂 C5）', assign({ cardId: C8, parentId: C5 }))
    const afterRepeat = M.boardStore.getCard(C8)
    assert(
      'W A30 同父重复挂入不重排、不刷时间戳',
      afterRepeat.parentId === beforeSnap.parentId &&
        afterRepeat.childOrder === beforeSnap.childOrder &&
        afterRepeat.updatedAt === beforeSnap.updatedAt,
      JSON.stringify({ parentId: afterRepeat.parentId, childOrder: afterRepeat.childOrder, before: beforeSnap })
    )
  }

  console.log(`  〔${scenario}〕PASS ${pass} / FAIL ${fail}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  process.exit(fail ? 1 : 0)
}

/**
 * 从一段（已剥注释的）源码里抠出所有对象字面量片段：按花括号配平，跳过字符串与模板字面量里的花括号。
 * 静态检查读 `wake:` 时用它，免得依赖「一个分支一行」「函数名在 text: 后面」这类排版细节。
 */
function objectLiterals(src) {
  const out = []
  const stack = []
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === "'" || ch === '"') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') {
          i++
          continue
        }
        if (src[i] === ch) break
      }
      continue
    }
    if (ch === '`') {
      let depth = 0
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') {
          i++
          continue
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          depth++
          i++
          continue
        }
        if (src[i] === '}' && depth > 0) {
          depth--
          continue
        }
        if (src[i] === '`' && depth === 0) break
      }
      continue
    }
    if (ch === '{') stack.push(i)
    else if (ch === '}') {
      const start = stack.pop()
      if (start !== undefined) out.push(src.slice(start, i + 1))
    }
  }
  return out
}

/**
 * 取一个对象字面量的**顶层字段**（只看第一层花括号，嵌套对象 / 字符串里的 `wake:` 不算）。
 * 只认 `key: value` 写法；解构、简写属性、函数体块都自然落空。
 */
function topLevelFields(lit) {
  let i = 0
  const n = lit.length
  while (i < n && lit[i] !== '{') i++
  i++
  const fields = []
  let depth = 0
  let buf = ''
  for (; i < n; i++) {
    const ch = lit[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      buf += ch
      for (i++; i < n; i++) {
        buf += lit[i]
        if (lit[i] === '\\') {
          i++
          if (i < n) buf += lit[i]
          continue
        }
        if (lit[i] === q) break
      }
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth++
      buf += ch
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      if (depth === 0 && ch === '}') {
        fields.push(buf)
        buf = ''
        break
      }
      depth--
      buf += ch
      continue
    }
    if (ch === ',' && depth === 0) {
      fields.push(buf)
      buf = ''
      continue
    }
    buf += ch
  }
  if (buf.trim()) fields.push(buf)
  const props = {}
  for (const f of fields) {
    const m = f.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+?)\s*$/)
    if (m) props[m[1]] = m[2]
  }
  return props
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
    ['merge', 'M 一次操作两处记录 → 合并成一条'],
    ['mixed-wake', 'X 混批 wake 取并集、不丢信息'],
    ['text-split', 'T 收尾提示只进专为通知起的那一轮（忙时注入不带）'],
    ['advance', 'A 确认推进 → 唤醒通知'],
    ['decision', 'D 确认决策 → 唤醒通知'],
    ['draft', 'C 确认草稿 → 唤醒通知'],
    ['hold', 'H 先不动 → 不唤醒但进队列'],
    ['ipc', 'P 用户拖卡（board-ipc）→ 一条通知'],
    ['human-writes', 'W 人工写入口（含 #36 两条新通道）各出一条通知、wake 分档正确、幂等空操作不发通知']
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
      console.log(out.split('\n').slice(0, 30).join('\n'))
      bad(`${label} 子进程异常退出`, `code=${r.status}`)
    }
    assert(`${label} 有条断言`, p + f > 0, `PASS ${p} / FAIL ${f}`)
  }

  console.log('\n静态结构')
  {
    /* 源码断言先剥注释（元判据 T1/T8）。 */
    const ipc = stripComments(fs.readFileSync(path.join(SVC, 'board-ipc.ts'), 'utf8'))
    /* 人触发的看板写入口，逐个都要经过 noticeAfter（缺一个就是缺口）。 */
    const wired = [
      'taskboard:update',
      'taskboard:confirm-draft',
      'taskboard:unclaim',
      'taskboard:set-comment-resolved',
      /* #79 新增：人切换一级评论「待处理 / 记录」，同样要走通知（wake:false，见下面单钉）。 */
      'taskboard:set-comment-blocking',
      'taskboard:set-column',
      'taskboard:set-column-with-note',
      'taskboard:restore-column',
      'taskboard:set-decision-status',
      'taskboard:save-detail',
      /* #24 补漏的 11 个人工写入口 */
      'taskboard:add-comment',
      'taskboard:remove-comment',
      'taskboard:add-decision',
      'taskboard:remove-decision',
      'taskboard:set-decision-stage',
      'taskboard:add-commit',
      'taskboard:remove-commit',
      'taskboard:add-commit-comment',
      'taskboard:restore-discarded',
      'taskboard:reopen',
      'taskboard:remove',
      /* #36 补的两条人工写通道：工作项状态/搁置、改归属 */
      'taskboard:child-state',
      'taskboard:assign-child'
    ]
    for (const ch of wired) {
      /* 取该通道的 handler 片段（从通道名到下一个 ipcMain.handle 之前），看里面有没有通知调用。 */
      const at = ipc.indexOf(`'${ch}'`)
      const nxt = ipc.indexOf('ipcMain.handle', at + 1)
      const seg = at >= 0 ? ipc.slice(at, nxt < 0 ? undefined : nxt) : ''
      /* `taskboard:remove` 返回 `card:null`，走 `queueBoardNotice`（删前先取卡），两种都算接上。 */
      const hasNotice = /noticeAfter\(|queueBoardNotice\(/.test(seg)
      assert(`S ${ch} 接了通知`, at >= 0 && hasNotice, at >= 0 ? (hasNotice ? 'wired' : '未接') : '通道不存在')
    }

    /* #decision-veto-trace 新开的写入口：**不在上面那组**——那组都是 wake:true，
     * 而「后补一句驳回理由」只该记进队列、不该起一轮（`wake:false`）。单独钉，别混进 wake:true 组里蒙过去。 */
    {
      const CH = 'taskboard:set-decision-reject-reason'
      const at = ipc.indexOf(`'${CH}'`)
      const nxt = at >= 0 ? ipc.indexOf('ipcMain.handle', at + 1) : -1
      const seg = at >= 0 ? ipc.slice(at, nxt < 0 ? undefined : nxt) : ''
      assert(`S ${CH} 接了通知`, at >= 0 && /noticeAfter\(|queueBoardNotice\(/.test(seg), at >= 0 ? 'wired' : '通道不存在')
      const wake = seg.match(/wake:\s*(true|false)/)?.[1]
      assert('S 后补驳回理由 wake:false（补一句备注不值得起一轮）', wake === 'false', wake ?? '未找到 wake')
    }

    /* #36 新开的两条人工写通道：wake 分档不是一刀切——
     * `child-state` 有唤醒（改状态）与不唤醒（搁置/解冻）两个分支；`assign-child` 恒不唤醒。
     * 这里按**对象字面量的顶层字段**读 `wake`（嵌套对象 / 解构 / 函数体块都不算；不依赖单行格式、
     * 文案函数名与 `wake:` 出现次数），哪个分支对应哪种调用由 `human-writes` 的动态断言
     * （A12/A13/A14/A15）钉死。 */
    const wakeLiterals = (seg) =>
      objectLiterals(seg)
        .map((o) => topLevelFields(o))
        .filter((p) => 'wake' in p)
        .map((p) => ({
          hasText: 'text' in p,
          wake: /^(true|false)$/.test(p.wake) ? p.wake : null
        }))
    {
      const CH = 'taskboard:child-state'
      const at = ipc.indexOf(`'${CH}'`)
      const nxt = at >= 0 ? ipc.indexOf('ipcMain.handle', at + 1) : -1
      const seg = at >= 0 ? ipc.slice(at, nxt < 0 ? undefined : nxt) : ''
      assert(`S ${CH} 接了通知`, at >= 0 && /noticeAfter\(|queueBoardNotice\(/.test(seg), at >= 0 ? 'wired' : '通道不存在')
      const wl = wakeLiterals(seg)
      const wakes = new Set(wl.map((x) => x.wake))
      assert(
        'S child-state 的 wake 分档两档都在（true 与 false 各有一个带 text 的对象字面量）',
        wl.length >= 2 &&
          wl.every((x) => x.hasText && (x.wake === 'true' || x.wake === 'false')) &&
          wakes.has('true') &&
          wakes.has('false'),
        wl.map((x) => `${x.wake}${x.hasText ? '' : '(无 text)'}`).join(',') || '未找到 wake 字面量'
      )
    }
    {
      const CH = 'taskboard:assign-child'
      const at = ipc.indexOf(`'${CH}'`)
      const nxt = at >= 0 ? ipc.indexOf('ipcMain.handle', at + 1) : -1
      const seg = at >= 0 ? ipc.slice(at, nxt < 0 ? undefined : nxt) : ''
      assert(`S ${CH} 接了通知`, at >= 0 && /noticeAfter\(|queueBoardNotice\(/.test(seg), at >= 0 ? 'wired' : '通道不存在')
      const wl = wakeLiterals(seg)
      assert(
        'S 改归属恒 wake:false（带 text 的对象字面量里 wake 全是 false）',
        wl.length >= 1 && wl.every((x) => x.wake === 'false' && x.hasText),
        wl.map((x) => `${x.wake}${x.hasText ? '' : '(无 text)'}`).join(',') || '未找到 wake 字面量'
      )
    }

    const notice = stripComments(fs.readFileSync(path.join(SVC, 'board-notice.ts'), 'utf8'))
    assert('S1 通知统一走 enqueueNotice（没自造通道）', /enqueueNotice\(/.test(notice) && !/pendingNotices\.set\(/.test(notice), 'enqueueNotice')
    assert('S2 合并窗口是「一批一条」：flush 里对每个会话只 enqueueNotice 一次', (notice.match(/enqueueNotice\(/g) || []).length === 1, '一处')

    /* 文案不替用户表态（`m_6bce97f4`）：整个文件不许出现这些词。 */
    const banned = ['用户认可', '用户希望', '用户认为', '按用户意见', '用户同意']
    const hit = banned.filter((w) => notice.includes(w))
    assert('S3 文案不替用户表态（无「认可/希望/认为/按用户意见」）', hit.length === 0, hit.join(',') || '干净')

    const rr = stripComments(fs.readFileSync(path.join(SVC, 'req-resolve.ts'), 'utf8'))
    assert('S4 确认推进发了通知', /queueBoardNotice\(/.test(rr) && /textAdvance\(/.test(rr), 'textAdvance')
    assert('S5 确认决策发了通知', /textDecision\(/.test(rr), 'textDecision')
    assert('S6 确认草稿发了通知', /textConfirmDraft\(/.test(rr), 'textConfirmDraft')
    assert('S7 「先不动」也发了通知（wake:false）', /textAdvanceHold\(/.test(rr), 'textAdvanceHold')
  }

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}

if (process.argv[2] === '--child') void runChild(process.argv[3])
else runParent()

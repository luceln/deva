#!/usr/bin/env node
/**
 * #79 评论体系：**待处理（blocking）/ 记录型** 与澄清门口径。
 *
 * ## 要守的契约
 *
 *  - `resolved` 只表示「讨论闭环」，不再兼「待办完成」；挡「待澄清 → 澄清确认」的只有
 *    **一级、非系统、blocking 且未解决**的评论。
 *  - 老数据没有 `blocking` 字段 → 按作者推：`authorId === 'user'` 算待处理，其余算记录型
 *    （`shared/board-protocol.ts` 的 `isBlockingComment`，门禁与界面共用这一份）。
 *  - 人写一级评论缺省 `blocking: true`（可显式 `false`）；AI 写的一律 `false`，且 AI 传
 *    `blocking` 被拒（`invalid`，「待处理只能由人升级」）。
 *  - 二级回复不承载 `blocking`。
 *  - `setCommentBlocking` 只有人能调（镜像 `setCommentResolved`）；AI 调用被拒。
 *  - AI 现在能关自己写的评论（不再要求「下面有人回复」），也能关别人的。
 *
 * ## 场景（每个独立子进程 + 独立 DEVA_HOME；`board-store` 进程内只读一次盘）
 *
 *  1. `gate`        纯 `evaluateGate`：老数据按作者判、显式值优先、二级/系统留痕不挡门、
 *                   记录型未解决时在 evidence 里报条数但不进 missing。
 *  2. `add-blocking` 动态 `addComment`：人一级默认 true / 传 false、AI 恒 false、AI 传 blocked 被拒、
 *                   二级不落字段、systemNote 恒 false。
 *  3. `set-blocking` 动态 `setCommentBlocking`：人升/降、AI 被拒、二级 invalid、缺评论 not-found。
 *  4. `resolve-own`  动态 `setCommentResolved`：AI 关自己写的（无任何回复）成功、关别人的照旧。
 *  5. `ipc`          新通道 `taskboard:set-comment-blocking` 存在、改卡、发一条 wake:false 通知，
 *                   返回值形状与 set-comment-resolved 一致；文案取落盘值；preload 暴露对应方法。
 *  6. `get-label`    `board_get` 只在「待处理且未解决」的一级评论标题上标「（待处理）」。
 *  7. `queue`        评论唤醒队列只收 blocking 的一级评论（记录型 / 二级 / 系统留痕 / AI 都不入队）；
 *                   人回复一条待处理一级评论 → 重新入队**那条一级**（不是二级），以前投递过的能再投一次；
 *                   摘要文案改成「待处理（blocking）的一级评论」。
 *  8. `tool-blocking` AI 经 `board_comment` 工具传 blocking 拿到服务层原话（不是「未识别的参数」）。
 *
 * ## 反向注入（`--break=`，esbuild onLoad 改内存源码，不动磁盘）
 *
 * | break | 破坏 | 应变红 |
 * | --- | --- | --- |
 * | `gate-counts-records` | 门把非 blocking 的未解决也算缺口 | gate 的 G2 / G3 |
 * | `legacy-default-off`  | 老数据缺省改成「一律记录型」 | gate 的 G1 |
 * | `no-record-note`      | ok 时不再报「另有 N 条记录型」 | gate 的 G2 |
 * | `no-fail-record-note` | 拦下时不再报「另有 N 条记录型」 | gate 的 G10 |
 * | `human-default-off`   | 人写一级评论缺省 false | add-blocking 的 A1 |
 * | `ai-default-on`       | AI 写一级评论落 blocking: true | add-blocking 的 A3 |
 * | `ai-accept-blocking`  | 去掉「AI 传 blocking → invalid」 | add-blocking 的 A4 |
 * | `reply-keeps-blocking`| 二级也落 blocking | add-blocking 的 A6 |
 * | `set-blocking-no-human`| setCommentBlocking 去掉 requireHuman | set-blocking 的 S3 |
 * | `set-blocking-system-note`| 去掉「系统留痕 → invalid」 | set-blocking 的 S9 |
 * | `resolve-own-forbidden`| 恢复旧规则：AI 关自己的评论要求人回复 | resolve-own 的 R1 |
 * | `ipc-wake-true`       | 新通道通知 wake 改成 true | ipc 的 I4 |
 * | `ipc-text-from-arg`   | 通知文案改用 IPC 入参 | ipc 的 I7b |
 * | `no-blocking-label`   | board_get 给所有未解决评论都标「待处理」 | get-label 的 L2 / L3 |
 * | `queue-records-wake`  | 队列不再看 blocking（只按 authorId） | queue 的 Q2 / Q10 |
 * | `reply-queues-reply-itself`| 人回复时入队二级本身 | queue 的 Q9 |
 * | `tool-blocking-drop`  | 工具层丢掉 blocking | tool-blocking 的 B1 |
 *
 * 用法：node .deva/qa/check-board-comment-blocking.cjs [--break=<名字>]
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
const MODE = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

const NOW = 1700000000000
const HUMAN = { kind: 'human', id: 'user', name: '本机用户' }
const AI = { kind: 'ai', id: 'ai-1', name: 'AI' }
const SID = 'sess-blocking'

const card = (over = {}) => ({
  id: 'c1',
  seq: 1,
  title: 'QA 评论卡',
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

/** 一级评论夹具。`blocking` 为 undefined 时**不写这个键**（模拟老数据）。 */
const cm = (id, over = {}) => {
  const base = { id, authorId: 'user', authorName: '本机用户', body: `评论 ${id}`, createdAt: NOW }
  const { blocking, ...rest } = over
  return { ...base, ...rest, ...(blocking === undefined ? {} : { blocking }) }
}

// ══ 子进程：单场景 ═══════════════════════════════════════════════════════════
async function runScenario(scen) {
  const bundle = process.env.QA_BUNDLE
  if (!bundle) throw new Error('缺 QA_BUNDLE')
  const M = require(bundle)
  const home = process.env.DEVA_HOME
  const boardPath = path.join(home, 'board.json')
  fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })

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
  const eq = (n, a, e) => {
    const A = JSON.stringify(a)
    const E = JSON.stringify(e)
    A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
  }
  const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

  const writeBoard = (cards) => {
    fs.writeFileSync(
      boardPath,
      JSON.stringify(
        {
          version: 1,
          lastSeq: Math.max(0, ...cards.map((c) => c.seq ?? 1)),
          projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
          cards
        },
        null,
        2
      )
    )
  }
  const diskCard = (id = 'c1') => JSON.parse(fs.readFileSync(boardPath, 'utf8')).cards.find((c) => c.id === id)
  const diskComment = (id, cid) => (diskCard(id).comments ?? []).find((c) => c.id === cid)

  // ── 1. gate：澄清门口径 ────────────────────────────────────────────────────
  if (scen === 'gate') {
    const gate = (comments) => M.gates.evaluateGate(card({ comments }), 'clarified')

    /* G1 老数据：人写一级评论（没有 blocking 字段）未解决 → 仍挡门（按作者推）。 */
    const g1 = gate([cm('old-human', { resolved: false })])
    assert('G1 老数据人写评论未解决 → 挡门', g1.ok === false, JSON.stringify(g1))
    assert(
      'G1b 缺口文案点名「待处理的一级评论未解决」',
      (g1.missing ?? []).some((s) => /待处理的一级评论未解决/.test(s)),
      JSON.stringify(g1.missing)
    )

    /* G2 老数据：AI 写一级评论未解决 → 不挡门，但在 evidence 里报记录型条数。 */
    const g2 = gate([cm('old-ai', { authorId: 'ai-1', authorName: 'AI', resolved: false })])
    assert('G2 老数据 AI 评论未解决 → 不挡门', g2.ok === true, JSON.stringify(g2))
    assert(
      'G2b ok 的 evidence 带回「另有 1 条记录型评论未解决，不挡门」',
      (g2.evidence ?? []).some((s) => /另有 1 条记录型评论未解决，不挡门/.test(s)),
      JSON.stringify(g2.evidence)
    )
    eq('G2c 记录型评论不进 missing', g2.missing, [])

    /* G3 显式 blocking:false（人写）未解决 → 不挡门。 */
    const g3 = gate([cm('rec-human', { resolved: false, blocking: false })])
    assert('G3 人写但显式 blocking:false → 不挡门', g3.ok === true, JSON.stringify(g3))
    assert(
      'G3b 同样报记录型条数',
      (g3.evidence ?? []).some((s) => /另有 1 条记录型评论未解决/.test(s)),
      JSON.stringify(g3.evidence)
    )

    /* G4 显式 blocking:true 的 AI 评论（异常数据）→ 也挡门：显式值优先于作者。 */
    const g4 = gate([cm('ai-blocking', { authorId: 'ai-1', authorName: 'AI', resolved: false, blocking: true })])
    assert('G4 显式 blocking:true 优先于作者（AI 写的也挡门）', g4.ok === false, JSON.stringify(g4))

    /* G5 blocking 已解决 + 记录型未解决 → 通过。 */
    const g5 = gate([
      cm('done-human', { resolved: true, blocking: true }),
      cm('rec-open', { resolved: false, blocking: false })
    ])
    assert('G5 blocking 已解决、记录型未解决 → 通过', g5.ok === true, JSON.stringify(g5))

    /* G6 二级回复带 blocking:true 未解决 → 不挡门（二级不承载）。 */
    const g6 = gate([cm('reply', { parentId: 'x', resolved: false, blocking: true })])
    assert('G6 二级回复不承载 blocking → 不挡门', g6.ok === true, JSON.stringify(g6))

    /* G7 系统留痕（advance-force）即便 blocking:true 未解决也不挡门。 */
    const g7 = gate([cm('sys', { systemNote: 'advance-force', resolved: false, blocking: true })])
    assert('G7 系统留痕评论不计入澄清门', g7.ok === true, JSON.stringify(g7))

    /* G8 混合：1 条 blocking 未解决 + 2 条记录型未解决 → 缺口只算 1 条，记录型作附注。 */
    const g8 = gate([
      cm('b-open', { resolved: false, blocking: true }),
      cm('r1', { resolved: false, blocking: false }),
      cm('r2', { authorId: 'ai-1', authorName: 'AI', resolved: false })
    ])
    const g8Missing = g8.missing ?? []
    eq('G8 缺口只数 blocking（1 条）', [g8.ok, g8Missing.filter((s) => !/记录型/.test(s)).length], [false, 1])
    assert(
      'G8b 缺口文案里不含记录型评论 id',
      g8Missing.filter((s) => !/记录型/.test(s)).every((s) => !s.includes('r1') && !s.includes('r2')),
      JSON.stringify(g8Missing)
    )
    const g8Flat = g8Missing.join('；')
    assert('G10 拦下时也说清「待处理」与「另有 2 条记录型评论未解决，不挡门」', /待处理/.test(g8Flat) && /另有 2 条记录型评论未解决，不挡门/.test(g8Flat), g8Flat)

    /* G9 纯函数直测 isBlockingComment：缺省按作者、显式优先、二级恒 false。 */
    const isB = M.gates.isBlockingComment ?? M.proto.isBlockingComment
    eq('G9 isBlockingComment 老数据人写 → true', isB({ authorId: 'user' }), true)
    eq('G9b isBlockingComment 老数据 AI → false', isB({ authorId: 'ai-1' }), false)
    eq('G9c isBlockingComment 显式 false 优先', isB({ authorId: 'user', blocking: false }), false)
    eq('G9d isBlockingComment 显式 true 优先', isB({ authorId: 'ai-1', blocking: true }), true)
    eq('G9e isBlockingComment 二级恒 false', isB({ authorId: 'user', parentId: 'p', blocking: true }), false)
    return
  }

  // ── 2. add-blocking：addComment 落 blocking ────────────────────────────────
  if (scen === 'add-blocking') {
    writeBoard([card({ column: 'clarify' })])
    const add = (input, caller = HUMAN) => M.comment.addComment('c1', input, caller)

    const a1 = add({ authorId: 'user', authorName: '本机用户', body: '人写的一级评论' })
    assert('A1 人写一级评论缺省成功', a1.ok === true, JSON.stringify(a1).slice(0, 100))
    eq('A1b 落盘 blocking: true', diskComment('c1', a1.card.comments.at(-1).id).blocking, true)
    const a1Gate = M.gates.evaluateGate(a1.card, 'clarified')
    assert('A1c 这条评论挡澄清门', a1Gate.ok === false, JSON.stringify(a1Gate))

    const a2 = add({ authorId: 'user', authorName: '本机用户', body: '记录型', blocking: false })
    eq('A2 人传 blocking:false → 落 false', diskComment('c1', a2.card.comments.at(-1).id).blocking, false)
    const a2Only = { ...a2.card, comments: [a2.card.comments.at(-1)] }
    const a2Gate = M.gates.evaluateGate(a2Only, 'clarified')
    assert('A2b 它自己不挡门（只有它一张卡时门通过）', a2Gate.ok === true, JSON.stringify(a2Gate))

    const a3 = add({ authorId: 'ai-1', authorName: 'AI', body: 'AI 写的一级评论' }, AI)
    assert('A3 AI 写一级评论成功', a3.ok === true, JSON.stringify(a3).slice(0, 100))
    eq('A3b AI 评论落 blocking: false', diskComment('c1', a3.card.comments.at(-1).id).blocking, false)
    eq('A3c AI 评论 kind=report', diskComment('c1', a3.card.comments.at(-1).id).kind, 'report')

    const beforeCount = diskCard('c1').comments.length
    const a4 = add({ authorId: 'ai-1', authorName: 'AI', body: '想当待处理', blocking: true }, AI)
    assert('A4 AI 传 blocking:true → invalid', a4.ok === false && a4.reason === 'invalid', JSON.stringify(a4).slice(0, 120))
    assert('A4b 拒绝文案说清「待处理只能由人升级」', /待处理只能由人升级/.test(a4.message ?? ''), a4.message)
    eq('A4c 被拒后没有写入评论', diskCard('c1').comments.length, beforeCount)
    const a4b = add({ authorId: 'ai-1', authorName: 'AI', body: '传 false 也不行', blocking: false }, AI)
    assert('A4d AI 传 blocking:false 同样被拒（只要传了就拒）', a4b.ok === false && a4b.reason === 'invalid', JSON.stringify(a4b).slice(0, 120))

    const rootId = a1.card.comments[0].id
    const a5 = add({ authorId: 'user', authorName: '本机用户', body: '回复', parentId: rootId, blocking: true })
    assert('A5 人写二级回复成功', a5.ok === true, JSON.stringify(a5).slice(0, 100))
    assert('A5b 二级回复不落 blocking 字段', !('blocking' in diskComment('c1', a5.card.comments.at(-1).id)), JSON.stringify(diskComment('c1', a5.card.comments.at(-1).id)))

    const a6 = add({ authorId: 'ai-1', authorName: 'AI', body: '系统留痕', systemNote: 'rollback', blocking: undefined }, AI)
    const a6c = diskComment('c1', a6.card.comments.at(-1).id)
    eq('A6 AI + systemNote → kind=event 且 blocking:false', [a6c.kind, a6c.blocking], ['event', false])

    const a7 = add({ authorId: 'ai-1', authorName: 'AI', body: 'AI 回复', parentId: rootId }, AI)
    assert('A7 AI 二级回复不落 blocking', !('blocking' in diskComment('c1', a7.card.comments.at(-1).id)), JSON.stringify(diskComment('c1', a7.card.comments.at(-1).id)))
    return
  }

  // ── 3. set-blocking：只有人能切换 ───────────────────────────────────────────
  if (scen === 'set-blocking') {
    writeBoard([
      card({
        column: 'clarify',
        comments: [
          cm('root-block', { resolved: false, blocking: true }),
          cm('root-rec', { resolved: false, blocking: false }),
          cm('reply', { parentId: 'root-block', resolved: false }),
          cm('sys', { systemNote: 'rollback', resolved: false, blocking: false })
        ]
      }),
      card({ id: 'closed-card', seq: 2, column: 'building', closedAt: NOW, comments: [cm('c-root', { resolved: false, blocking: true })] })
    ])

    const s1 = M.comment.setCommentBlocking('c1', 'root-block', false, HUMAN)
    assert('S1 人把待处理评论降为记录型成功', s1.ok === true, JSON.stringify(s1).slice(0, 100))
    eq('S1b 落盘 blocking:false', diskComment('c1', 'root-block').blocking, false)
    const s1Gate = M.gates.evaluateGate(s1.card, 'clarified')
    assert('S1c 降级后澄清门通过', s1Gate.ok === true, JSON.stringify(s1Gate))

    const s2 = M.comment.setCommentBlocking('c1', 'root-rec', true, HUMAN)
    eq('S2 人把记录型升为待处理成功', [s2.ok, diskComment('c1', 'root-rec').blocking], [true, true])
    assert('S2b 升级后澄清门被挡', M.gates.evaluateGate(s2.card, 'clarified').ok === false, 'blocked')

    const s3 = M.comment.setCommentBlocking('c1', 'root-rec', false, AI)
    assert('S3 AI 调用 setCommentBlocking → forbidden', s3.ok === false && s3.reason === 'forbidden', JSON.stringify(s3).slice(0, 120))
    eq('S3b AI 被拒后值不变', diskComment('c1', 'root-rec').blocking, true)

    const s4 = M.comment.setCommentBlocking('c1', 'reply', true, HUMAN)
    assert('S4 二级评论 → invalid', s4.ok === false && s4.reason === 'invalid', JSON.stringify(s4).slice(0, 120))

    const s5 = M.comment.setCommentBlocking('c1', 'nope', true, HUMAN)
    assert('S5 评论不存在 → not-found', s5.ok === false && s5.reason === 'not-found', JSON.stringify(s5).slice(0, 120))

    const s6 = M.comment.setCommentBlocking('c1', 'root-rec', true, HUMAN)
    assert('S6 幂等：已是 true 再设一次成功', s6.ok === true, JSON.stringify(s6).slice(0, 100))
    eq('S6b 幂等后落盘值不变', diskComment('c1', 'root-rec').blocking, true)

    const s7 = M.comment.setCommentBlocking('ghost', 'root-rec', true, HUMAN)
    assert('S7 卡不存在 → not-found', s7.ok === false && s7.reason === 'not-found', JSON.stringify(s7).slice(0, 120))

    const s8 = M.comment.setCommentBlocking('closed-card', 'c-root', false, HUMAN)
    assert('S8 已结项卡 → invalid', s8.ok === false && s8.reason === 'invalid', JSON.stringify(s8).slice(0, 120))
    eq('S8b 已结项卡上的值没被改', diskComment('closed-card', 'c-root').blocking, true)

    const s9 = M.comment.setCommentBlocking('c1', 'sys', true, HUMAN)
    assert('S9 系统留痕 → invalid', s9.ok === false && s9.reason === 'invalid', JSON.stringify(s9).slice(0, 120))
    assert('S9b 拒绝文案说清「永远不挡澄清门」', /永远不挡澄清门/.test(s9.message ?? ''), s9.message)
    eq('S9c 系统留痕的值没被改', diskComment('c1', 'sys').blocking, false)
    return
  }

  // ── 4. resolve-own：AI 能关自己的评论 ──────────────────────────────────────
  if (scen === 'resolve-own') {
    writeBoard([
      card({
        column: 'clarify',
        comments: [
          cm('ai-mine', { authorId: 'ai-1', authorName: 'AI', resolved: false, blocking: false }),
          cm('ai-other', { authorId: 'ai-2', authorName: '另一个 AI', resolved: false, blocking: false }),
          cm('human-root', { resolved: false, blocking: true }),
          cm('reply', { parentId: 'ai-mine', resolved: false })
        ]
      })
    ])

    const r1 = M.comment.setCommentResolved('c1', 'ai-mine', true, AI)
    assert('R1 AI 关自己写的评论（没有任何回复）成功', r1.ok === true, JSON.stringify(r1).slice(0, 120))
    eq('R1b 落盘 resolved:true', diskComment('c1', 'ai-mine').resolved, true)

    const r2 = M.comment.setCommentResolved('c1', 'ai-other', true, AI)
    assert('R2 AI 关别人写的评论照旧成功', r2.ok === true, JSON.stringify(r2).slice(0, 120))

    const r3 = M.comment.setCommentResolved('c1', 'reply', true, AI)
    assert('R3 二级评论 → invalid', r3.ok === false && r3.reason === 'invalid', JSON.stringify(r3).slice(0, 120))

    const r4 = M.comment.setCommentResolved('c1', 'human-root', true, HUMAN)
    eq('R4 人关评论成功', [r4.ok, diskComment('c1', 'human-root').resolved], [true, true])
    return
  }

  // ── 5. ipc：新通道 + 通知 + preload ────────────────────────────────────────
  if (scen === 'ipc') {
    writeBoard([
      card({
        sessionId: SID,
        column: 'clarify',
        comments: [cm('root-b', { resolved: false, blocking: true }), cm('reply', { parentId: 'root-b' })]
      })
    ])
    const s = M.chatStore.ensureSession(SID, { personaId: 'general' })
    s.title = '评论通知会话'
    s.createdAt = 1
    s.updatedAt = 1
    s.messages = [{ role: 'user', content: 'go' }]
    s.reqproposals = {}
    M.locks.busySessions.set(SID, 'turn-test')
    M.ipc.registerBoardIpc(() => M.stub.__test.makeWindow('main'))
    const h = M.stub.__test.ipcHandlers
    const flush = () => {
      M.notice.flushBoardNotices(SID)
      const q = M.bg.pendingNotices.get(SID) ?? []
      M.bg.pendingNotices.delete(SID)
      return q
    }

    assert('I1 taskboard:set-comment-blocking 已注册', typeof h.get('taskboard:set-comment-blocking') === 'function', typeof h.get('taskboard:set-comment-blocking'))
    if (typeof h.get('taskboard:set-comment-blocking') !== 'function') return

    const r = h.get('taskboard:set-comment-blocking')(null, 'c1', 'root-b', false)
    assert('I2 人经 IPC 降为记录型成功', r.ok === true && !!r.card, JSON.stringify(r).slice(0, 100))
    eq('I2b 返回形状与 set-comment-resolved 一致（ok + card）', Object.keys(r).sort(), ['card', 'ok'])
    eq('I2c 落盘 blocking:false', diskComment('c1', 'root-b').blocking, false)
    const q = flush()
    assert('I3 恰好一条通知、wake:false', q.length === 1 && q[0].wake === false, `q=${q.length} wake=${q[0] && q[0].wake}`)
    assert('I3b 文案陈述用户改成了记录型', /记录型/.test(q[0]?.body ?? ''), (q[0]?.body ?? '').replace(/\n/g, '⏎'))

    const r2 = h.get('taskboard:set-comment-blocking')(null, 'c1', 'root-b', true)
    const q2 = flush()
    assert('I4 升回待处理成功且通知 wake:false', r2.ok === true && q2.length === 1 && q2[0].wake === false, `r=${r2.ok} q=${q2.length} wake=${q2[0] && q2[0].wake}`)
    assert('I4b 文案说清会挡澄清门', /待处理/.test(q2[0]?.body ?? ''), (q2[0]?.body ?? '').replace(/\n/g, '⏎'))

    const r3 = h.get('taskboard:set-comment-blocking')(null, 'c1', 'reply', true)
    assert('I5 二级评论经 IPC → invalid', r3.ok === false && r3.reason === 'invalid', JSON.stringify(r3).slice(0, 120))
    eq('I5b 被拒的那次不产生通知', flush().length, 0)

    /*
     * I7：文案必须取**写回后卡里**的值。`blocking` 传非 boolean 的 truthy（模拟调用方传错类型），
     * 服务层归一化成 `blocking === true` → 落盘 false；若文案拿入参判断就会写成「待处理」。
     */
    const r4 = h.get('taskboard:set-comment-blocking')(null, 'c1', 'root-b', 1)
    eq('I7 非 boolean 入参归一化后落盘 false', diskComment('c1', 'root-b').blocking, false)
    const q4 = flush()
    assert('I7b 文案按落盘值写成「记录型」', q4.length === 1 && /记录型/.test(q4[0].body) && !/待处理/.test(q4[0].body), (q4[0]?.body ?? '').replace(/\n/g, '⏎'))

    const preload = stripComments(fs.readFileSync(path.join(SRC, 'preload', 'index.ts'), 'utf8'))
    assert(
      'I6 preload 暴露 setCommentBlocking 并 invoke 同一通道',
      /setCommentBlocking:\s*\(/.test(preload) && /'taskboard:set-comment-blocking'/.test(preload),
      'setCommentBlocking'
    )
    return
  }

  // ── 6. get-label：board_get 输出里只有「待处理」一级评论带标记 ──────────────
  if (scen === 'get-label') {
    const toolsBundle = process.env.QA_TOOLS_BUNDLE
    if (!toolsBundle) throw new Error('缺 QA_TOOLS_BUNDLE')
    const T = require(toolsBundle)
    writeBoard([
      card({
        column: 'clarify',
        comments: [
          cm('b-open', { resolved: false, blocking: true }),
          cm('r-open', { resolved: false, blocking: false }),
          cm('ai-open', { authorId: 'ai-1', authorName: 'AI', resolved: false }),
          cm('b-done', { resolved: true, blocking: true }),
          cm('reply', { parentId: 'b-open', resolved: false })
        ]
      })
    ])
    const ctx = { sessionId: 'sess-QA', personaId: 'qa', signal: undefined }
    const r = await T.executeTool('board_get', { cardId: 'c1' }, ctx)
    const text = r.content ?? ''
    const lines = text.split('\n')
    /* 按 `### 作者 · 时间` 分段，取每条评论自己的标题行。 */
    const titleOf = (id) => {
      const i = lines.findIndex((l) => l === `- id：\`${id}\`` || l.startsWith(`- id：\`${id}\`　`))
      if (i < 0) return null
      for (let j = i; j >= 0; j--) if (lines[j].startsWith('### ')) return lines[j]
      return null
    }
    assert('L1 一级 blocking 未解决 → 标题带（待处理）', /（待处理）/.test(titleOf('b-open') ?? ''), titleOf('b-open'))
    assert('L2 人写记录型未解决 → 不带（待处理）', !/（待处理）/.test(titleOf('r-open') ?? ''), titleOf('r-open'))
    assert('L3 AI 写的老数据评论 → 不带（待处理）', !/（待处理）/.test(titleOf('ai-open') ?? ''), titleOf('ai-open'))
    assert('L4 已解决的 blocking → 标已解决、不标待处理', /（已解决）/.test(titleOf('b-done') ?? '') && !/（待处理）/.test(titleOf('b-done') ?? ''), titleOf('b-done'))
    assert('L5 二级回复 → 不带（待处理）', !/（待处理）/.test(titleOf('reply') ?? ''), titleOf('reply'))
    assert('L6 全文「（待处理）」只出现一次', (text.match(/（待处理）/g) ?? []).length === 1, String((text.match(/（待处理）/g) ?? []).length))
    return
  }

  // ── 7. queue：只有 blocking 的一级评论入队；人回复待处理评论 → 重新入队那条一级 ──
  if (scen === 'queue') {
    const claim = { sessionId: SID, name: '会话', lastActiveAt: NOW }
    writeBoard([card({ column: 'clarify', claims: [claim], comments: [] }), card({ id: 'c2', seq: 2, claims: [claim], comments: [] })])
    const c = M.store.getCard('c1')
    const enq = (over) => M.queue.enqueueBoardComment(c, cm(over.id, over))
    const size = () => M.queue.boardCommentQueueSize()

    enq({ id: 'ai-root', authorId: 'ai-1', authorName: 'AI', blocking: false })
    eq('Q1 AI 写的评论不入队', size().comments, 0)

    enq({ id: 'rec-root', blocking: false })
    eq('Q2 人写的记录型评论不入队', size().comments, 0)

    enq({ id: 'b-root', blocking: true })
    eq('Q3 人写的待处理一级评论入队', size().comments, 1)

    enq({ id: 'reply', parentId: 'b-root' })
    eq('Q4 二级回复不入队（队列仍是那 1 条）', size().comments, 1)

    enq({ id: 'sys', systemNote: 'rollback', blocking: true })
    eq('Q5 系统留痕不入队（即便数据里写成 blocking:true）', size().comments, 1)

    /* 老数据（没有 blocking 字段）按作者推：人写的一级评论仍入队，AI 的不入队。 */
    const oldHuman = cm('old-human', { resolved: false })
    delete oldHuman.blocking
    M.queue.enqueueBoardComment(c, oldHuman)
    eq('Q6 老数据人写一级评论（缺字段）入队', size().comments, 2)
    const oldAi = cm('old-ai', { authorId: 'ai-1', authorName: 'AI', resolved: false })
    delete oldAi.blocking
    M.queue.enqueueBoardComment(c, oldAi)
    eq('Q7 老数据 AI 一级评论不入队', size().comments, 2)

    const digestSrc = stripComments(fs.readFileSync(path.join(SVC, 'board-comments-queue.ts'), 'utf8'))
    assert('Q8 摘要文案改成「待处理（blocking）的一级评论」', /待处理（blocking）的一级评论/.test(digestSrc), 'digest')
    assert('Q8b 文案不再写「未解决的评论…请逐条处理」', !/条未解决的评论/.test(digestSrc), 'digest')

    /*
     * Q9–Q11 走真实路径 `addComment`（c2，带认领）：
     * 人回复一条待处理一级评论 → 入队的是**那条一级**（不是二级），且以前投递过的能再投一次；
     * 人回复记录型一级 / AI 回复待处理一级 → 都不入队。
     *
     * 清队列用 `flushBoardComments(SID)`：这个会话不存在 → 走「丢弃该会话队列」分支，
     * 不会起轮（`runTurn` 需要模型与会话）。会打一行 warn，可忽略。
     */
    const add = (over, caller = HUMAN) => M.comment.addComment('c2', over, caller)
    const clearQueue = () => M.queue.flushBoardComments(SID)
    const c2 = () => M.store.getCard('c2')

    const q9 = add({ authorId: 'user', authorName: '本机用户', body: '一级要求：这个要改' })
    const rootId = q9.card.comments.at(-1).id
    clearQueue()
    /* 模拟「这条以前投递过」：重开后必须能再投一次（queuedAt 刷新）。 */
    c2().comments.find((x) => x.id === rootId).queuedAt = 1
    const q9reply = add({ authorId: 'user', authorName: '本机用户', body: '补充：还有一点', parentId: rootId })
    const replyId = q9reply.card.comments.at(-1).id
    eq('Q9 人回复待处理一级评论 → 队列里有 1 条', size().comments, 1)
    assert(
      'Q9b 入队的是那条**一级**（以前投递过的被重新投递）',
      typeof c2().comments.find((x) => x.id === rootId).queuedAt === 'number' && c2().comments.find((x) => x.id === rootId).queuedAt > 1,
      String(c2().comments.find((x) => x.id === rootId).queuedAt)
    )
    eq('Q9c 二级本身没有 queuedAt（入队的不是它）', c2().comments.find((x) => x.id === replyId).queuedAt, undefined)
    assert('Q9d 队列摘要里列的是那条一级的正文', /一级要求/.test(M.queue.boardCommentQueueDump(SID)), 'dump')

    clearQueue()
    const q10 = add({ authorId: 'user', authorName: '本机用户', body: '这条只是记录', blocking: false })
    const recId = q10.card.comments.at(-1).id
    clearQueue()
    add({ authorId: 'user', authorName: '本机用户', body: '对记录的补充', parentId: recId })
    eq('Q10 人回复记录型一级评论 → 不入队', size().comments, 0)

    add({ authorId: 'ai-1', authorName: 'AI', body: 'AI 的补充', parentId: rootId }, AI)
    eq('Q11 AI 回复待处理一级评论 → 不入队（不形成 AI 回复自唤醒）', size().comments, 0)
    return
  }

  // ── 8. tool-blocking：AI 经工具传 blocking 拿到服务层原话 ──────────────────
  if (scen === 'tool-blocking') {
    const toolsBundle = process.env.QA_TOOLS_BUNDLE
    if (!toolsBundle) throw new Error('缺 QA_TOOLS_BUNDLE')
    const T = require(toolsBundle)
    writeBoard([card({ column: 'clarify' })])
    const ctx = { sessionId: 'sess-QA', personaId: 'qa', signal: undefined }
    const target = { cardId: 'c1', projectId: 'p1', cardType: 'item', parentId: null, revision: 0 }
    const r = await T.executeTool('board_comment', { cardId: 'c1', target, body: '想自封待处理', blocking: true }, ctx)
    assert('B1 AI 传 blocking:true → 工具返回错误', r.isError === true, JSON.stringify({ isError: r.isError, summary: r.summary }))
    assert('B1b 回执给的是服务层原话', /待处理只能由人升级/.test(r.content ?? ''), (r.content ?? '').slice(0, 120))
    assert('B1c 回执不是「未识别的参数」', !/未识别/.test(r.content ?? ''), (r.content ?? '').slice(0, 120))
    eq('B1d 没有写入评论', JSON.parse(fs.readFileSync(boardPath, 'utf8')).cards[0].comments.length, 0)

    const ok = await T.executeTool('board_comment', { cardId: 'c1', target, body: '正常记录', blocking: false }, ctx)
    assert('B2 AI 传 blocking:false 也被拒（只要传了就拒）', ok.isError === true && /待处理只能由人升级/.test(ok.content ?? ''), (ok.content ?? '').slice(0, 120))

    const plain = await T.executeTool('board_comment', { cardId: 'c1', target, body: '不带 blocking 的正常评论' }, ctx)
    assert('B3 不传 blocking → 正常写入', plain.isError !== true, (plain.content ?? '').slice(0, 120))
    const last = JSON.parse(fs.readFileSync(boardPath, 'utf8')).cards[0].comments.at(-1)
    eq('B3b 落盘 blocking:false', last && last.blocking, false)
    return
  }

  throw new Error('未知场景：' + scen)
}

// ══ 父进程：构建 + 逐场景 ═══════════════════════════════════════════════════
async function buildBundle(breakMode) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-comment-blocking')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, breakMode ? `bundle-break-${breakMode}.cjs` : 'bundle.cjs')
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as comment from ${JSON.stringify(path.join(SVC, 'board-comment.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as chatStore from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as gates from ${JSON.stringify(path.join(SRC, 'shared', 'board-gates.ts'))}`,
      `export * as proto from ${JSON.stringify(path.join(SRC, 'shared', 'board-protocol.ts'))}`,
      `export * as ipc from ${JSON.stringify(path.join(SVC, 'board-ipc.ts'))}`,
      `export * as queue from ${JSON.stringify(path.join(SVC, 'board-comments-queue.ts'))}`,
      `export * as notice from ${JSON.stringify(path.join(SVC, 'board-notice.ts'))}`,
      `export * as bg from ${JSON.stringify(path.join(SVC, 'background-tasks.ts'))}`,
      `export * as locks from ${JSON.stringify(path.join(SVC, 'chat-locks.ts'))}`,
      `export * as stub from ${JSON.stringify(STUB)}`
    ].join('\n')
  )
  const edit = (build, filter, from, to, mode) => {
    build.onLoad({ filter }, (args) => {
      let src = fs.readFileSync(args.path, 'utf8')
      if (!src.includes(from)) throw new Error(`break ${mode} 锚点没命中：${from}`)
      src = src.replace(from, to)
      return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
    })
  }
  const plugin = {
    name: 'break-comment-blocking',
    setup(build) {
      if (!breakMode) return
      if (breakMode === 'gate-counts-records') {
        /* 门把「所有未解决一级评论」当缺口（忽略 isBlockingComment）→ gate 的 G2/G3 变红。 */
        edit(build, /shared[\\/]board-gates\.ts$/, 'const blocking = top.filter((c) => isBlockingComment(c))', 'const blocking = top', breakMode)
      }
      if (breakMode === 'legacy-default-off') {
        /* 老数据缺省改成「一律记录型」→ G1（人写老数据不挡门）变红。 */
        edit(build, /shared[\\/]board-protocol\.ts$/, "return c.authorId === 'user'", 'return false', breakMode)
      }
      if (breakMode === 'no-record-note') {
        /* ok 时不再报记录型条数 → G2b 变红。 */
        edit(
          build,
          /shared[\\/]board-gates\.ts$/,
          "const recordNote = openRecords > 0 ? `另有 ${openRecords} 条记录型评论未解决，不挡门` : ''",
          "const recordNote = ''",
          breakMode
        )
      }
      if (breakMode === 'human-default-off') {
        /* 人写一级评论缺省落 false → A1b 变红。 */
        edit(
          build,
          /services[\\/]board-comment\.ts$/,
          'human ? input.blocking !== false : false',
          'human ? input.blocking === true : false',
          breakMode
        )
      }
      if (breakMode === 'ai-default-on') {
        /* AI 写一级评论落 true → A3b 变红。 */
        edit(
          build,
          /services[\\/]board-comment\.ts$/,
          'human ? input.blocking !== false : false',
          'human ? input.blocking !== false : true',
          breakMode
        )
      }
      if (breakMode === 'ai-accept-blocking') {
        /* 去掉「AI 传 blocking → invalid」→ A4 变红。 */
        edit(build, /services[\\/]board-comment\.ts$/, 'if (!human && input?.blocking !== undefined) {', 'if (false) {', breakMode)
      }
      if (breakMode === 'reply-keeps-blocking') {
        /* 二级也落 blocking → A5b 变红。 */
        edit(build, /services[\\/]board-comment\.ts$/, '...(isReply\n      ? {}', '...(false\n      ? {}', breakMode)
      }
      if (breakMode === 'set-blocking-no-human') {
        /* 去掉 requireHuman → S3 变红。 */
        edit(
          build,
          /services[\\/]board-comment\.ts$/,
          "const denied = requireHuman<BoardCard>(caller, '切换评论的待处理标记')",
          'const denied = null',
          breakMode
        )
      }
      if (breakMode === 'set-blocking-system-note') {
        /* 去掉系统留痕的拒绝 → S9 变红。 */
        edit(build, /services[\\/]board-comment\.ts$/, 'if (target.systemNote) {', 'if (false) {', breakMode)
      }
      if (breakMode === 'resolve-own-forbidden') {
        /* 恢复旧规则：AI 关自己写的评论要求「下面有人的回复」→ R1 变红。 */
        edit(
          build,
          /services[\\/]board-comment\.ts$/,
          '* `addComment` 的自动 resolve 与 `setCommentResolved` 各写一份。\n   */\n  return true',
          "* `addComment` 的自动 resolve 与 `setCommentResolved` 各写一份。\n   */\n  return isHuman(_caller) || _target.authorId !== _caller?.id",
          breakMode
        )
      }
      if (breakMode === 'ipc-text-from-arg') {
        /* 文案改回用 IPC 入参 → I7b 变红。 */
        edit(
          build,
          /services[\\/]board-ipc\.ts$/,
          'const actual = card.comments.find((x) => x.id === commentId)?.blocking === true',
          'const actual = Boolean(blocking)',
          breakMode
        )
      }
      if (breakMode === 'no-fail-record-note') {
        /* 拦下时不补「另有 N 条记录型」→ gate 的 G10 变红。 */
        edit(build, /shared[\\/]board-gates\.ts$/, 'if (recordNote) missing.push(recordNote)', 'if (false) missing.push(recordNote)', breakMode)
      }
      if (breakMode === 'reply-queues-reply-itself') {
        /* 人回复时入队的是二级本身（二级不入队）→ queue 的 Q9 变红。 */
        edit(
          build,
          /services[\\/]board-comment\.ts$/,
          'if (human) enqueueBoardComment(c, isReply && parent ? parent : comment)',
          'if (human) enqueueBoardComment(c, comment)',
          breakMode
        )
      }
      if (breakMode === 'queue-records-wake') {
        /* 入队不再看 blocking（只按 authorId）→ Q2 变红。 */
        edit(build, /services[\\/]board-comments-queue\.ts$/, 'if (!isBlockingComment(comment)) return', 'if (false) return', breakMode)
      }
      if (breakMode === 'tool-blocking-drop') {
        /* 工具层丢掉 blocking（回到「未识别的参数」时代）→ B1 变红。 */
        edit(
          build,
          /services[\\/]tools\.ts$/,
          '...(a.blocking !== undefined ? { blocking: a.blocking === true } : {}),',
          '...({}),',
          breakMode
        )
      }
      if (breakMode === 'ipc-wake-true') {
        /* 新通道通知 wake 改成 true → I4 变红。 */
        edit(
          build,
          /services[\\/]board-ipc\.ts$/,
          'return { text: textCommentBlocking(card, actual), wake: false }',
          'return { text: textCommentBlocking(card, actual), wake: true }',
          breakMode
        )
      }
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins: [plugin]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return out
}

/** `get-label` 场景要真跑 `board_get`：单独构建一份 tools 包（工具说明在 deferred 表里，须 import tools.ts）。 */
async function buildToolsBundle(breakMode) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-comment-blocking')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, breakMode ? `tools-break-${breakMode}.cjs` : 'tools.cjs')
  const entry = path.join(outDir, `tools-entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
      `export { toolUsage } from ${JSON.stringify(path.join(SVC, 'tool-search.ts'))}`
    ].join('\n')
  )
  const plugin = {
    name: 'break-tools-comment-blocking',
    setup(build) {
      if (!breakMode) return
      build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        const sub = (from, to) => {
          if (!src.includes(from)) throw new Error(`break ${breakMode} 锚点没命中：${from}`)
          src = src.replace(from, to)
        }
        if (breakMode === 'no-blocking-label') {
          sub(
            '!cm.parentId && !cm.systemNote && isBlockingComment(cm) && cm.resolved !== true',
            '!cm.parentId && !cm.systemNote && cm.resolved !== true'
          )
        }
        if (breakMode === 'tool-blocking-drop') {
          sub('...(a.blocking !== undefined ? { blocking: a.blocking === true } : {}),', '...({}),')
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins: [plugin]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return out
}

const SCENARIOS = ['gate', 'add-blocking', 'set-blocking', 'resolve-own', 'ipc', 'get-label', 'queue', 'tool-blocking']

const BREAK_TARGETS = {
  'gate-counts-records': ['gate'],
  'legacy-default-off': ['gate'],
  'no-record-note': ['gate'],
  'no-fail-record-note': ['gate'],
  'human-default-off': ['add-blocking'],
  'ai-default-on': ['add-blocking'],
  'ai-accept-blocking': ['add-blocking'],
  'reply-keeps-blocking': ['add-blocking'],
  'set-blocking-no-human': ['set-blocking'],
  'set-blocking-system-note': ['set-blocking'],
  'resolve-own-forbidden': ['resolve-own'],
  'ipc-wake-true': ['ipc'],
  'ipc-text-from-arg': ['ipc'],
  'no-blocking-label': ['get-label'],
  'queue-records-wake': ['queue'],
  'reply-queues-reply-itself': ['queue'],
  'tool-blocking-drop': ['tool-blocking']
}

/** 静态口径：工具说明 / 门禁只调一份纯函数。在父进程跑，不依赖场景。 */
function runStatic() {
  let pass = 0
  let fail = 0
  const assert = (n, cond, detail) => {
    cond ? pass++ : fail++
    console.log(`  ${cond ? 'PASS' : 'FAIL'} ${n}${detail !== undefined ? ' :: ' + detail : ''}`)
  }
  const tools = stripComments(fs.readFileSync(path.join(SVC, 'tools.ts'), 'utf8'))
  const boardCommentTool = tools.slice(tools.indexOf("name: 'board_comment'"), tools.indexOf("name: 'board_resolve'"))
  const boardCommentSchema = boardCommentTool.slice(boardCommentTool.indexOf('inputSchema:'))
  assert(
    'T1 board_comment 的 blocking 参数写清「不要传、会被拒」',
    /blocking:\s*\{/.test(boardCommentSchema) && /不要传/.test(boardCommentSchema) && /传任何值/.test(boardCommentSchema),
    'schema'
  )
  assert('T1b COMMENT_PARAMS 含 blocking（原样转发给服务层）', /const COMMENT_PARAMS = \[[^\]]*'blocking'/.test(tools), 'params')
  assert(
    'T2 board_comment 说明写清「AI 写的评论是记录型、不挡澄清门」',
    /记录型/.test(boardCommentTool) && /不挡澄清门/.test(boardCommentTool),
    'desc'
  )
  assert('T3 board_comment 说明指向 board_milestone 做进度回刷', /board_milestone/.test(boardCommentTool), 'milestone')
  const resolveTool = tools.slice(tools.indexOf("name: 'board_resolve'"), tools.indexOf("name: 'board_link_commit'"))
  assert('T4 board_resolve 说明写清「自己写的、别人的都能关」', /自己写的/.test(resolveTool), 'desc')

  const gates = stripComments(fs.readFileSync(path.join(SRC, 'shared', 'board-gates.ts'), 'utf8'))
  assert('T5 澄清门用共享的 isBlockingComment（不自己按 resolved 数）', /isBlockingComment\(/.test(gates), 'shared')
  const proto = stripComments(fs.readFileSync(path.join(SRC, 'shared', 'board-protocol.ts'), 'utf8'))
  assert('T6 协议导出 isBlockingComment', /export function isBlockingComment\(/.test(proto), 'export')
  return { pass, fail }
}

if (MODE) {
  Promise.resolve()
    .then(async () => {
      await runScenario(MODE)
    })
    .then(() => {
      console.log(`  〔${MODE}〕done`)
      process.exit(0)
    })
    .catch((e) => {
      console.error('判据崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    })
} else {
  main().catch((e) => {
    console.error('判据崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
}

async function main() {
  const bundle = await buildBundle(BREAK)
  const toolsBundle = !BREAK || BREAK === 'no-blocking-label' || BREAK === 'tool-blocking-drop' ? await buildToolsBundle(BREAK) : ''
  const only = BREAK ? BREAK_TARGETS[BREAK] ?? [] : SCENARIOS
  if (BREAK && only.length === 0) {
    console.log(`--break=${BREAK} 不认识（可选：${Object.keys(BREAK_TARGETS).join(' / ')}）`)
    process.exit(1)
  }
  const rows = []
  for (const scen of only) {
    const root = path.join(os.tmpdir(), `deva-blocking-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: home,
      TEST_APPDATA: path.join(root, 'app'),
      TEST_TMP: root,
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: bundle,
      QA_TOOLS_BUNDLE: toolsBundle
    }
    for (const k of ['TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, scen], { env, encoding: 'utf8', timeout: 120000 })
    const outText = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(outText.trimEnd() || '(无输出)')
    const passes = outText.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = outText.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const crashed = child.status !== 0 && fails === 0
    rows.push({ scen, code: child.status, passes, fails, crashed })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  if (!BREAK) {
    console.log('\n-- 静态口径 --')
    const st = runStatic()
    rows.push({ scen: 'static', code: 0, passes: st.pass, fails: st.fail, crashed: false })
  }

  console.log('\n-- 汇总 --')
  let totalP = 0
  let totalF = 0
  for (const r of rows) {
    totalP += r.passes
    totalF += r.fails + (r.crashed ? 1 : 0)
    console.log(
      `  ${r.code === 0 && r.fails === 0 && !r.crashed ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(14)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了' : ''}`
    )
  }
  console.log(`\n结果：PASS ${totalP} / FAIL ${totalF}`)
  if (BREAK) {
    const red = rows[0] && rows[0].fails > 0 && !rows[0].crashed
    console.log(`反向验证（--break=${BREAK}）：${only[0]} ${red ? '已变红，该断言有效' : '仍然全绿 —— 假绿！'}`)
    process.exit(red ? 0 : 1)
  }
  process.exit(totalF > 0 ? 1 : 0)
}

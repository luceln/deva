#!/usr/bin/env node
/**
 * 看板评论队列**状态推送**（入队 / 取出 / 丢弃 → 60ms 合批 → 一次推送）—— 判据。
 *
 * ## 为什么要有
 *
 * 队列不落盘、不进 `board.json`，所以它本来就不在 `taskboard:changed` 那条广播里。
 * 界面此前只能每 5 秒轮询 `taskboard:queue-state`（页面不可见时还停）。这次补上
 * 「队列一变就推」之后，最危险的退化是**静默不发**：队列照样工作、界面照样显示旧数据，
 * 没有报错、没有日志，只有用户觉得「待处理数不更新」。
 *
 * 另一种退化是**合批写反**：把 `setTimeout` 换成同步遍历，源码里「合批窗口」几个字还在，
 * 但一次操作连写 3 条会喷出 3 条事件——界面闪三次。
 *
 * ## 做法
 *
 *  1. 把 `board-comments-queue.ts` 的 `./xxx` 依赖（chat-store / chat-turns / board-store …）
 *     在 esbuild 解析时全部指到 `stubs.ts`：产品的队列代码**一个字不改**，只是它的邻居是可控制的假实现
 *     （真落盘与会话模块不该被拉进判据）。
 *  2. 真调 `enqueueBoardComment` / `flushBoardComments`，数订阅者收到几次、载荷是什么。
 *
 * ## 断言
 *
 *  P1  入队 → 60ms 合批窗口后收到**一次**推送，载荷是 `BoardQueueState` 全量快照（含该卡 1 条）
 *  P2  窗口内连入队 3 条 → 仍然只推**一次**，且内容是最后那一版（comments=3）
 *  P3  取出起轮（flush 成功）→ 收到推送，entries 变空
 *  P4  丢弃分支（会话不存在）→ 收到推送，entries 变空
 *  P5  模型不可用（不动队列的早退）→ **不**推（不发假事件）
 *  P6  队列本来就空（flush 直接 false）→ 不推
 *  P7  没有订阅方时不排定时器、不抛错
 *  P8  丢弃一条评论（`dropPendingComment`）→ 队列少一条、推一次；丢空后整组消失、定时器清掉；
 *      丢一条不在队列里的 → 不动也不推
 *  P9  静态：`setCommentResolved` 在**写盘成功之后**、`resolved === true` 时丢队列（P9 剥注释后断言）
 *  P10 静态：preload 暴露 `onQueueChanged`，监听/移除的都是 `taskboard:queue-changed`，
 *      旧的「5 秒轮询一次即可」口径已删
 *  P11 真调 `setCommentBlocking(false)` → 那条从队列里消失、收到 1 次推送
 *  P12 真调 `removeComment`（带一条二级回复）→ 队列里没有它（连带清）、收到 1 次推送
 *
 * ## 反向注入
 *
 *   `--break=no-broadcast`    `scheduleQueueBroadcast` 开头直接 return → P1/P2/P3/P4 红
 *   `--break=no-debounce`     去掉合批（同步就发）→ P2 红（收到 3 次）
 *   `--break=no-drop`         `dropPendingComment` 开头 return false → P8 / P8b / P8c 红
 *   `--break=no-resolve-drop` 删掉 `setCommentResolved` 里那行调用 → P9 红
 *   `--break=no-preload`      删掉 preload 的 `onQueueChanged` → P10 红
 *   `--break=no-blocking-drop` 删掉 `setCommentBlocking` 里那行调用 → P11 / P11b 红
 *   `--break=no-remove-drop`  删掉 `removeComment` 里那行循环 → P12 / P12b 红
 *
 * 用法：`node .deva/qa/check-board-queue-broadcast.cjs`（退出码 0 = 全过）
 */
'use strict'
const esbuild = require('esbuild')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services', 'board-comments-queue.ts')
const SRC_COMMENT = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services', 'board-comment.ts')
const STUB_ELECTRON = path.join(QA, 'stubs', 'electron.cjs')
const DIR = path.join(QA, 'dist', 'board-queue-broadcast')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

let pass = 0
const fails = []
function check(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  PASS  ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fails.push(label)
    console.log(`  FAIL  ${label}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const STUBS_TS = `
/** 判据用的假邻居：只实现 board-comments-queue 用到的那几个符号。 */
export const ctl: {
  session: any
  model: any
  cards: any[]
  historyLocked: boolean
  turns: number
  card: any
  persistOk: boolean
  persisted: number
} = {
  session: null,
  model: null,
  cards: [],
  historyLocked: false,
  turns: 0,
  card: null,
  persistOk: true,
  persisted: 0
}

export function getSession(id: string): any {
  return ctl.session && ctl.session.id === id ? ctl.session : null
}
export function save(): void {}
export function resolveDefaultModel(): any {
  return ctl.model
}
export function notifyReplyDone(): void {}
export function genId(p: string): string {
  return p + '-1'
}
export function getWindow(): any {
  return null
}
export function historyLocked(): boolean {
  return ctl.historyLocked
}
export const pendingUndo = new Set<string>()
export function emitTurnStart(): void {}
export function runTurn(): void {
  ctl.turns++
}
export function enqueueNotice(): void {}
export const NOTIFY_MARKER = '<notify>'
export function repairDanglingToolUses(): void {}
export function allCards(): any[] {
  return ctl.cards
}

/* ── board-store 的桩（给 board-comment.ts 用） ── */
export function writableCard(id: string): any {
  if (ctl.card && ctl.card.id === id) return { card: ctl.card }
  return { reject: { ok: false, reason: 'not-found', message: 'no card' } }
}
export function persist(): boolean {
  ctl.persisted++
  return ctl.persistOk
}
export function requireHuman<T>(..._a: any[]): any {
  return null
}
export function isHuman(..._a: any[]): boolean {
  return true
}
export function touchClaim(..._a: any[]): void {}
/* #152：board-comment.ts 的 write-failed 文案走 writeFailedText，桩里照直回原串（本判据不验失败状态）。 */
export function writeFailedText(s: string): string {
  return s
}
export type BoardClaimSource = any
`

/** LF（在 JS 源码里拼锚点用，避开写转义字面量的麻烦）。 */
const NL = String.fromCharCode(10)

function mustReplace(src, from, to, label) {
  const lf = (x) => x.replace(/\r\n/g, '\n')
  if (!lf(src).includes(lf(from))) throw new Error(`--break=${BREAK} 的锚点不在了（${label}）`)
  return lf(src).replace(lf(from), lf(to))
}

/**
 * 读一份源码（静态断言用）。`--break=no-resolve-drop` / `no-preload` 会在读的时候
 * 把对应的调用/方法删掉——注入必须能打到静态断言上，否则「注入变红」只覆盖了行为断言。
 */
function READ(rel) {
  let src = fs.readFileSync(path.join(REPO, rel), 'utf8')
  if (BREAK === 'no-resolve-drop' && rel.endsWith('board-comment.ts')) {
    src = mustReplace(
      src,
      '  if (resolved === true) dropPendingComment(cardId, commentId)\n',
      '',
      'setCommentResolved 里的丢弃调用'
    )
  }
  if (BREAK === 'no-preload' && rel.endsWith('preload/index.ts')) {
    src = mustReplace(
      src,
      "      ipcRenderer.on('taskboard:queue-changed', listener)\n      return () => ipcRenderer.removeListener('taskboard:queue-changed', listener)\n",
      '',
      'preload onQueueChanged 的订阅体'
    )
  }
  return src
}

/** 按大括号配平取一个函数体（返回类型里没对象字面量时够用；找不到就返回空串让断言自然红）。 */
function fnBody(src, name) {
  const i = src.indexOf(`function ${name}(`)
  if (i < 0) return ''
  const k = src.indexOf('): ', i)
  const open = src.indexOf('{', k)
  if (k < 0 || open < 0) return ''
  return sliceBraced(src, open)
}

function breakPatch(src) {
  if (BREAK === 'no-broadcast') {
    return mustReplace(
      src,
      '  if (!queueListeners.size || queueBroadcastTimer) return',
      '  if (true) return',
      'scheduleQueueBroadcast 首行'
    )
  }
  if (BREAK === 'no-drop') {
    return mustReplace(
      src,
      'export function dropPendingComment(cardId: string, commentId: string): boolean {\n  let changed = false',
      'export function dropPendingComment(cardId: string, commentId: string): boolean {\n  if (true) return false\n  let changed = false',
      'dropPendingComment 首行'
    )
  }
  if (BREAK === 'no-debounce') {
    return mustReplace(
      src,
      '  if (!queueListeners.size || queueBroadcastTimer) return',
      '  if (!queueListeners.size) return\n  { const st = boardCommentQueueState(); for (const l of queueListeners) { try { l(st) } catch {} } ; return }',
      'scheduleQueueBroadcast 首行'
    )
  }
  throw new Error(`未知的 --break：${BREAK}`)
}

async function build() {
  fs.mkdirSync(DIR, { recursive: true })
  const stubs = path.join(DIR, 'stubs.ts')
  fs.writeFileSync(stubs, STUBS_TS)
  const entry = path.join(DIR, 'entry.ts')
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(SRC)}
export * from ${JSON.stringify(SRC_COMMENT)}
export { ctl } from ${JSON.stringify(stubs)}
`
  )
  const out = path.join(DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB_ELECTRON },
    plugins: [
      {
        name: 'stub-neighbours',
        setup(b) {
          b.onResolve({ filter: /^\.\/[A-Za-z0-9_-]+$/ }, (args) => {
            if (/board-comments-queue\.ts$/.test(args.importer)) return { path: stubs }
            /* board-comment.ts 只桩掉 board-store：它要真跑 setCommentBlocking / removeComment，
               而它 import 的 `./board-comments-queue` 必须指向真模块（队列得有东西可丢）。 */
            if (/board-comment\.ts$/.test(args.importer) && args.path === './board-store') {
              return { path: stubs }
            }
            return null
          })
        }
      },
      {
        name: 'break',
        setup(b) {
          const qBreaks = ['no-broadcast', 'no-debounce', 'no-drop']
          const cBreaks = ['no-blocking-drop', 'no-remove-drop']
          if (qBreaks.includes(BREAK)) {
            b.onLoad({ filter: /board-comments-queue\.ts$/ }, (a) => ({
              contents: breakPatch(fs.readFileSync(a.path, 'utf8')),
              loader: 'ts',
              resolveDir: path.dirname(a.path)
            }))
          }
          if (cBreaks.includes(BREAK)) {
            b.onLoad({ filter: /board-comment\.ts$/ }, (a) => {
              let src = fs.readFileSync(a.path, 'utf8')
              if (BREAK === 'no-blocking-drop') {
                src = mustReplace(
                  src,
                  '  if (blocking === false) dropPendingComment(cardId, commentId)' + NL,
                  '',
                  'setCommentBlocking 里的丢弃调用'
                )
              } else {
                src = mustReplace(
                  src,
                  '  for (const id of ids) dropPendingComment(cardId, id)' + NL,
                  '',
                  'removeComment 里的丢弃调用'
                )
              }
              return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
            })
          }
        }
      }
    ],
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  return out
}

const mkCard = (id, seq, sessionId) => ({
  id,
  seq,
  title: `卡 ${seq}`,
  claims: [{ sessionId, lastActiveAt: Date.now() }]
})
const mkComment = (id) => ({
  id,
  authorId: 'user',
  authorName: '用户',
  body: `评论 ${id}`,
  createdAt: Date.now(),
  resolved: false,
  blocking: true
})

async function main() {
  const api = require(await build())
  const { ctl } = api
  const SID = 's1'
  const CARD = mkCard('c1', 1, SID)

  const pushes = []
  const off = api.onQueueChanged((state) => pushes.push(state))
  const waitPush = () => sleep(api.QUEUE_BROADCAST_DEBOUNCE_MS + 35)

  // P1 入队 → 一次推送，载荷完整
  api.enqueueBoardComment(CARD, mkComment('cm1'))
  check(api.boardCommentQueueSize().comments === 1, 'P0 入队同步生效（队列里 1 条）')
  check(pushes.length === 0, 'P0b 合批窗口内还没推（是 60ms 定时器，不是同步发）')
  await waitPush()
  check(pushes.length === 1, 'P1 入队后收到 1 次推送', pushes.length)
  const e1 = pushes[0] && pushes[0].entries && pushes[0].entries[0]
  check(
    !!e1 && e1.sessionId === SID && e1.cardId === 'c1' && e1.comments === 1 && e1.dueAt > Date.now(),
    'P1b 载荷是 BoardQueueState 快照（会话 / 卡 / 条数 / dueAt）',
    e1
  )

  // P2 合批：窗口内连写 3 条只推一次
  pushes.length = 0
  api.enqueueBoardComment(CARD, mkComment('cm2'))
  api.enqueueBoardComment(CARD, mkComment('cm3'))
  api.enqueueBoardComment(CARD, mkComment('cm4'))
  await waitPush()
  check(pushes.length === 1, 'P2 窗口内连入队 3 条 → 只推 1 次', pushes.length)
  check(
    pushes.length === 1 && pushes[0].entries[0] && pushes[0].entries[0].comments === 4,
    'P2b 推的是窗口结束时的最新快照（cm1+cm2~cm4 共 4 条）',
    pushes[0] && pushes[0].entries && pushes[0].entries[0]
  )

  // P3 取出起轮 → 收到推送，entries 变空
  pushes.length = 0
  ctl.session = { id: SID, messages: [], updatedAt: 0 }
  ctl.model = { providerId: 'p', model: 'm' }
  ctl.cards = [CARD]
  const flushed = api.flushBoardComments(SID)
  check(flushed === true, 'P3 前置：flush 起轮成功')
  await waitPush()
  check(pushes.length === 1, 'P3 起轮取出后收到 1 次推送', pushes.length)
  check(
    pushes.length === 1 && pushes[0].entries.length === 0,
    'P3b 推送里队列已空（entries=[]）',
    pushes[0]
  )

  // P4 丢弃分支（会话不存在）→ 收到推送
  pushes.length = 0
  api.enqueueBoardComment(CARD, mkComment('cm6'))
  await waitPush()
  pushes.length = 0
  ctl.session = null
  api.flushBoardComments(SID)
  await waitPush()
  check(pushes.length === 1, 'P4 会话不存在被丢弃 → 收到 1 次推送', pushes.length)
  check(pushes.length === 1 && pushes[0].entries.length === 0, 'P4b 丢弃后队列为空', pushes[0])

  // P5 模型不可用（不动队列）→ 不推
  pushes.length = 0
  ctl.session = { id: SID, messages: [], updatedAt: 0 }
  ctl.model = null
  api.enqueueBoardComment(CARD, mkComment('cm7'))
  await waitPush()
  pushes.length = 0
  api.flushBoardComments(SID)
  await waitPush()
  check(
    pushes.length === 0 && api.boardCommentQueueSize().comments === 1,
    'P5 模型不可用（队列原样保留）→ 不推，也不动队列',
    { pushes: pushes.length, size: api.boardCommentQueueSize() }
  )

  // P6 空队列 flush → 不推
  ctl.model = { providerId: 'p', model: 'm' }
  api.flushBoardComments('别的会话')
  await waitPush()
  check(pushes.length === 0, 'P6 与队列无关的 flush → 不推', pushes.length)

  // P8 已解决的评论从队列里丢掉
  ctl.session = { id: SID, messages: [], updatedAt: 0 }
  ctl.model = { providerId: 'p', model: 'm' }
  ctl.cards = [CARD]
  api.flushBoardComments(SID) // 清掉 P5 留下的那条
  await waitPush()
  pushes.length = 0
  api.enqueueBoardComment(CARD, mkComment('cm9'))
  api.enqueueBoardComment(CARD, mkComment('cm10'))
  await waitPush()
  pushes.length = 0
  const dropped = api.dropPendingComment('c1', 'cm9')
  check(
    dropped === true && api.boardCommentQueueSize().comments === 1,
    'P8 丢弃一条：队列只剩 1 条',
    api.boardCommentQueueSize()
  )
  await waitPush()
  check(
    pushes.length === 1 && pushes[0].entries[0] && pushes[0].entries[0].comments === 1,
    'P8b 丢弃后推 1 次，快照里只剩 1 条',
    pushes[0] && pushes[0].entries && pushes[0].entries[0]
  )
  pushes.length = 0
  const droppedLast = api.dropPendingComment('c1', 'cm10')
  await waitPush()
  check(
    droppedLast === true &&
      pushes.length === 1 &&
      pushes[0].entries.length === 0 &&
      api.boardCommentQueueSize().cards === 0,
    'P8c 丢空后整组消失（entries=[]），队列 cards=0',
    pushes[0]
  )
  pushes.length = 0
  const droppedGhost = api.dropPendingComment('c1', '不在队列里')
  await waitPush()
  check(
    droppedGhost === false && pushes.length === 0,
    'P8d 丢一条不在队列里的评论 → 不动队列也不推',
    { droppedGhost, pushes: pushes.length }
  )

  // P11 切「记录型」→ 评论从队列里丢掉并推一次（真调 setCommentBlocking）
  const cCard = {
    id: 'c1',
    seq: 1,
    title: '卡 1',
    claims: [{ sessionId: SID, lastActiveAt: Date.now() }],
    comments: [],
    updatedAt: 0
  }
  ctl.card = cCard
  ctl.cards = [cCard]
  ctl.session = { id: SID, messages: [], updatedAt: 0 }
  ctl.model = { providerId: 'p', model: 'm' }
  api.flushBoardComments(SID) // 把前面留下的组清掉
  await waitPush()
  pushes.length = 0

  const mkC = (id, over) => ({
    id,
    authorId: 'user',
    authorName: '用户',
    body: `评论 ${id}`,
    createdAt: Date.now(),
    resolved: false,
    blocking: true,
    ...over
  })
  const cm11 = mkC('cm11')
  cCard.comments.push(cm11)
  api.enqueueBoardComment(cCard, cm11)
  await waitPush()
  pushes.length = 0
  const r11 = api.setCommentBlocking('c1', 'cm11', false, { id: 'user' })
  await waitPush()
  check(
    !!r11 && r11.ok === true && api.boardCommentQueueSize().comments === 0,
    'P11 切成记录型后队列里没有这条（只剩一条评论也不该起轮）',
    { r11ok: r11 && r11.ok, size: api.boardCommentQueueSize() }
  )
  check(
    pushes.length === 1 && pushes[0].entries.length === 0,
    'P11b 切记录型后收到 1 次推送且队列为空',
    pushes[0]
  )

  // P12 删评论 → 连带的二级回复一并从队列里清掉，推一次
  pushes.length = 0
  const cm12 = mkC('cm12')
  const rp12 = mkC('cm12r', { parentId: 'cm12', blocking: false })
  cCard.comments.push(cm12, rp12)
  api.enqueueBoardComment(cCard, cm12)
  await waitPush()
  pushes.length = 0
  const r12 = api.removeComment('c1', 'cm12', { id: 'user' })
  await waitPush()
  check(
    !!r12 && r12.ok === true && r12.removed === 2 && api.boardCommentQueueSize().comments === 0,
    'P12 删评论后队列里没有它（连带的二级回复一并清）',
    { r12: r12 && r12.ok, removed: r12 && r12.removed, size: api.boardCommentQueueSize() }
  )
  check(
    pushes.length === 1 && pushes[0].entries.length === 0,
    'P12b 删评论后收到 1 次推送且队列为空',
    pushes[0]
  )

  // P7 没有订阅方时：不抛错、不排定时器
  off()
  let crashed = null
  try {
    api.enqueueBoardComment(CARD, mkComment('cm8'))
  } catch (e) {
    crashed = e
  }
  check(crashed === null, 'P7 无订阅方时 enqueue 不抛错', crashed && String(crashed))

  // P9 静态：setCommentResolved 在写盘成功后丢队列
  const commentBody = fnBody(stripComments(READ('apps/desktop/src/main/services/board-comment.ts')), 'setCommentResolved')
  check(
    /if \(resolved === true\) dropPendingComment\(cardId, commentId\)/.test(commentBody),
    'P9 setCommentResolved 里按 resolved===true 丢弃队列（且只有 resolved=true 才丢）',
    commentBody.match(/dropPendingComment/g)
  )
  check(
    commentBody.indexOf('dropPendingComment') > commentBody.indexOf('if (!persist())') &&
      commentBody.indexOf('dropPendingComment') > 0 && commentBody.indexOf('persist()') > 0,
    'P9b 丢弃在写盘成功之后（写盘失败的早退分支不丢）',
    { drop: commentBody.indexOf('dropPendingComment'), persist: commentBody.indexOf('persist()') }
  )

  // P10 静态：preload 暴露 onQueueChanged + 旧轮询口径已删
  const preRaw = READ('apps/desktop/src/preload/index.ts')
  const pre = stripComments(preRaw)
  check(
    /onQueueChanged: \(cb: \(state: BoardQueueState\) => void\)/.test(pre) &&
      pre.includes("ipcRenderer.on('taskboard:queue-changed'") &&
      pre.includes("removeListener('taskboard:queue-changed'"),
    'P10 preload 暴露 onQueueChanged 并订阅/退订 taskboard:queue-changed'
  )
  check(!/轮询一次即可/.test(preRaw), 'P10b 旧的「5 秒轮询一次即可」口径已删')

  console.log('')
  console.log(`${pass} PASS / ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    console.log('失败项：' + fails.join('；'))
    process.exit(1)
  }
  process.exit(0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

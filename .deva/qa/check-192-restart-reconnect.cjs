#!/usr/bin/env node
/**
 * #191 / #192 判据：手机端「重启并安装」后的重连间隔与等待态、以及对齐 PC 端的更新文案。
 *
 * ## 守什么
 *
 *   S  接线与常量（读源码，剥注释后断言）：
 *      link.ts 有 setFastReconnect(on: boolean) 与 FAST_RECONNECT_MIN_MS=1000 / FAST_RECONNECT_MAX_MS=5000，
 *      scheduleReconnect 在 fastReconnect 时用 [FAST_RECONNECT_MIN_MS, FAST_RECONNECT_MAX_MS]；
 *      update-restart.ts 的 RESTART_SLOW_MS=60_000、RESTART_TIMEOUT_MS=600_000，slow 用 RESTART_SLOW_MS 判定；
 *      plus-bridge.tsx 在 restartPending 变化时调 link.setFastReconnect(restarting)，清理时关掉；
 *      #191 四条文案（中英）不再含旧的口语片段，且与 PC 端 messages.ts 的 installHint 同档书面句式
 *   L  真 Link + 假时钟 + 假 WebSocket（握手走真 remote-crypto，假桌面端回真 ok 帧）：
 *      L1 默认重连间隔：offline 5s→10s→20s→40s→60s→60s；非 offline 1s→2s→4s→8s→16s→32s→60s→60s
 *      L2 打开 fastReconnect：offline 1s→2s→4s→5s→5s→5s（封顶 5s）；非 offline 同样封顶 5s
 *      L3 setFastReconnect(true) 若正在等退避计时：取消计时、立刻连一次，旧计时不再补连
 *      L4 setFastReconnect(false) 之后下一次 offline 失败回到默认间隔 5s（不是 1s）
 *      L5 重复 setFastReconnect(true) 不多连；setFastReconnect(false) 不取消已排的计时
 *      L6 页面在后台（hidden）：setFastReconnect(true) 不立刻连、到点的计时也不连；回前台立刻连
 *   R  真 update-restart（假时钟 + 假 localStorage）：
 *      R1 常量 60_000 / 600_000
 *      R2 markRestartPending 落盘 before / sawDisconnected=false；没观察到断开时 connected=true + 新版本快照不清
 *      R3 观察到断开 → sawDisconnected=true，等待态仍在
 *      R4 重连了但还没收到带版本号的 plus_update（hasUpdate=false / version 空串）→ 不清
 *      R5 重连后版本与重启前相同 → 清掉但不弹成功提示；版本变了 → 清掉并回调一次新版本号
 *      R6 10 分钟兜底：到点再观察即清掉且不弹提示
 *      R7 跨刷新保留：重新 require（模拟刷新）后等待态还在，仍需「断开 → 回来 + 快照」才清
 *      R8 超过 10 分钟的残留等待态载入即丢弃
 *      R9 没有等待态时 observe 不弹提示、不抛错
 *
 * 桩：window / document / location / navigator / localStorage / WebSocket / Date.now 全是本地假实现，
 * 不连网络、不写盘；Link 与 update-restart 都是 esbuild 打包的真身（不在判据里复刻逻辑）。
 *
 * ## 反向（--break）
 *   no-fast-reconnect   把 setFastReconnect 里的赋值改成 false → L2a / L2b 必红
 *   fast-cap-60s        把 FAST_RECONNECT_MAX_MS 改回 60_000 → L2a / L2b 必红
 *   no-cancel-timer     setFastReconnect 里去掉 clearTimeout → L3b 必红
 *   slow-120s           RESTART_SLOW_MS 改回 120_000 → R1 必红
 *   no-disconnect-guard 去掉 sawDisconnected 守卫 → R2 必红
 *   no-timeout-clear    去掉 observe 里的 10 分钟兜底 → R6 必红
 *   old-copy            把 updRestartSlow 改回旧口语句 → S191c / S191f 必红
 *
 * 用法：
 *   node .deva/qa/check-192-restart-reconnect.cjs
 *   node .deva/qa/check-192-restart-reconnect.cjs --break=no-fast-reconnect
 * 退出码：0 全通过（反向则「对应断言确实变红」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { QA, SRC } = H
const MOBILE = path.join(SRC, 'mobile')
const MOBILE_PLUS = path.join(SRC, 'mobile-plus')
const OUT = path.join(QA, 'dist', 'check-192-restart')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

const LINK_SRC = path.join(MOBILE, 'link.ts')
const RESTART_SRC = path.join(MOBILE_PLUS, 'update-restart.ts')
const BRIDGE_SRC = path.join(MOBILE_PLUS, 'plus-bridge.tsx')
const PC_MESSAGES_SRC = path.join(SRC, 'renderer', 'src', 'i18n', 'messages.ts')

/* ── 假时钟：Date.now + 定时器队列，全部同步推进（advance 里按到期时刻依次触发） ── */
const realDateNow = Date.now
let now = 1_800_000_000_000
const timers = new Map()
let timerSeq = 0

function addTimer(fn, ms, every) {
  const id = ++timerSeq
  timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, every })
  return id
}
function fakeSetTimeout(fn, ms) {
  return addTimer(fn, ms, null)
}
function fakeClearTimeout(id) {
  timers.delete(id)
}
function fakeSetInterval(fn, ms) {
  return addTimer(fn, ms, Math.max(1, Number(ms) || 1))
}
function fakeClearInterval(id) {
  timers.delete(id)
}
/** 把时钟往前推 ms，途中到点的计时按时间顺序触发。 */
function advance(ms) {
  const target = now + ms
  for (;;) {
    let pick = null
    for (const [id, t] of timers) {
      if (t.at > target) continue
      if (!pick || t.at < pick[1].at || (t.at === pick[1].at && id < pick[0])) pick = [id, t]
    }
    if (!pick) break
    const [id, t] = pick
    now = t.at
    if (t.every !== null) t.at = now + t.every
    else timers.delete(id)
    t.fn()
  }
  now = target
}

/* ── 假 DOM：Link 用到的只有 visibilityState、visibilitychange / online 监听、location、matchMedia ── */
const winListeners = new Map()
const docListeners = new Map()
const addL = (map) => (ev, fn) => {
  if (!map.has(ev)) map.set(ev, new Set())
  map.get(ev).add(fn)
}
const remL = (map) => (ev, fn) => map.get(ev)?.delete(fn)
let visibility = 'visible'
function fireVisibility() {
  for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn()
}

Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true, writable: true })
globalThis.window = {
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  setInterval: fakeSetInterval,
  clearInterval: fakeClearInterval,
  addEventListener: addL(winListeners),
  removeEventListener: remL(winListeners),
  matchMedia: () => ({ matches: false })
}
globalThis.document = {
  get visibilityState() {
    return visibility
  },
  addEventListener: addL(docListeners),
  removeEventListener: remL(docListeners)
}
globalThis.location = { protocol: 'https:', host: 'relay.qa', pathname: '/' }

/* ── 假 localStorage（vault 的 prefGet / prefSet 与 update-restart 的等待态都走它） ── */
const lsStore = new Map()
globalThis.localStorage = {
  getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => lsStore.set(k, String(v)),
  removeItem: (k) => lsStore.delete(k)
}

/* ── 假 WebSocket：不连网络；up() 模拟连上、recv() 模拟收到明文帧、drop() 模拟连接死掉 ── */
const KEY = new Uint8Array(32).map((_, i) => (i * 7 + 5) & 0xff)
let sockets = []
let MOD = null

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
    this.channel = null
    this.autoDesk = false
    sockets.push(this)
  }
  send(data) {
    this.sent.push(data)
    if (this.autoDesk && this.readyState === 1) driveDesk(this, String(data))
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    if (this.onclose) this.onclose()
  }
  /** 模拟网络断开 / 握手失败：连接已死，触发 onclose。 */
  drop() {
    this.readyState = 3
    if (this.onclose) this.onclose()
  }
  /** 模拟连接建立（中转 / 局域网接受连接）。 */
  up() {
    if (this.readyState !== 0) return
    this.readyState = 1
    if (this.onopen) this.onopen()
  }
  /** 模拟收到一帧明文（JSON）。 */
  recv(frame) {
    if (this.readyState !== 1) return
    if (this.onmessage) this.onmessage({ data: JSON.stringify(frame) })
  }
}
FakeSocket.CONNECTING = 0
FakeSocket.OPEN = 1
FakeSocket.CLOSING = 2
FakeSocket.CLOSED = 3
globalThis.WebSocket = FakeSocket

/** 假桌面端：收手机明文 hi → 真 deskAccept 回握手 → 收加密 hello → 回真 ok 帧（走真 SecureChannel）。 */
function driveDesk(ws, text) {
  let f
  try {
    f = JSON.parse(text)
  } catch {
    return
  }
  if (f.t === 'ping') return ws.recv({ t: 'pong' })
  if (f.t === 'hi') {
    const acc = MOD.deskAccept(f, KEY)
    if (!acc) return ws.drop()
    ws.channel = acc.channel
    ws.sawHi = true
    return ws.recv(acc.reply)
  }
  if (f.t === 'x' && ws.channel) {
    const p = ws.channel.open(f)
    if (!p) return ws.drop()
    if (p.t === 'hello') {
      ws.sawHello = true
      ws.recv(ws.channel.seal({ t: 'ok', v: 1, desk: { id: 'desk1', computer: 'QA-PC' }, device: { id: 'dev1', name: 'QA' }, sessions: [], prompts: [], vapid: null }))
    }
  }
}

const noEvents = { onPhase() {}, onFrame() {}, onPaired() {} }

function makeLink() {
  return new MOD.Link('desk1', { kind: 'resume', device: 'dev1', key: KEY }, noEvents, 'QA')
}
function lastSocket() {
  return sockets[sockets.length - 1]
}
function resetEnv() {
  timers.clear()
  sockets = []
  visibility = 'visible'
  lsStore.clear()
  now = 1_800_000_000_000
}

/** 重新 require bundle：模块级状态（等待态、EN 语言判定）从 localStorage / navigator 重新载入，相当于刷新页面。 */
function fresh(bundle) {
  delete require.cache[require.resolve(bundle)]
  return require(bundle)
}

/* ── L：真 Link 的重连间隔与 fastReconnect 开关 ───────────────────────────────── */

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

/** 推进假时钟直到出现一条新的 WebSocket（返回等了多久；120s 还没出现返回 null）。 */
function waitNextSocket() {
  const before = sockets.length
  let waited = 0
  while (sockets.length === before && waited < 120000) {
    advance(100)
    waited += 100
  }
  return sockets.length === before ? null : waited
}

/** 反复让当前连接失败，记下每次「失败 → 下一条连接建立」的间隔（ms）。 */
function reconnectGaps({ fast, offline, steps }) {
  resetEnv()
  const link = makeLink()
  link.start()
  if (fast) link.setFastReconnect(true)
  const gaps = []
  for (let i = 0; i < steps; i++) {
    const ws = lastSocket()
    if (!ws) break
    if (offline) {
      ws.up()
      ws.recv({ t: 'offline' })
    } else ws.drop()
    const waited = waitNextSocket()
    if (waited === null) {
      gaps.push(null)
      break
    }
    gaps.push(waited)
  }
  link.stop()
  return gaps
}

function linkTests() {
  /* L0：假桌面端确实跑通了真握手（真 remote-crypto），Link 进 ready —— 防探针本身是空转 */
  resetEnv()
  {
    const phases = []
    const link = new MOD.Link('desk1', { kind: 'resume', device: 'dev1', key: KEY }, { onPhase: (p) => phases.push(p.kind), onFrame() {}, onPaired() {} }, 'QA')
    link.start()
    const ws = lastSocket()
    ws.autoDesk = true
    ws.up()
    check(
      'L0',
      '假桌面端走真握手（deskAccept/phoneFinish）后 Link 进 ready',
      link.ready === true && ws.sawHi === true && ws.sawHello === true && phases.includes('ready'),
      JSON.stringify({ ready: link.ready, sawHi: ws.sawHi, sawHello: ws.sawHello, phases })
    )
    const t0 = now
    ws.drop()
    check('L0b', 'ready 后断线按默认 1s 重连', waitNextSocket() === 1000 && now - t0 === 1000, JSON.stringify({ gap: now - t0 }))
    link.stop()
  }

  const off = reconnectGaps({ offline: true, steps: 6 })
  check('L1a', '默认（未开 fastReconnect）中转 offline：5s→10s→20s→40s→60s→60s', sameList(off, [5000, 10000, 20000, 40000, 60000, 60000]), JSON.stringify(off))

  const net = reconnectGaps({ offline: false, steps: 8 })
  check(
    'L1b',
    '默认非 offline（握手失败 / 网络断开）：1s→2s→4s→8s→16s→32s→60s→60s',
    sameList(net, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]),
    JSON.stringify(net)
  )

  const fastOff = reconnectGaps({ fast: true, offline: true, steps: 6 })
  check('L2a', 'fastReconnect 下 offline：1s→2s→4s→5s→5s→5s（封顶 5s）', sameList(fastOff, [1000, 2000, 4000, 5000, 5000, 5000]), JSON.stringify(fastOff))

  const fastNet = reconnectGaps({ fast: true, offline: false, steps: 5 })
  check('L2b', 'fastReconnect 下非 offline：1s→2s→4s→5s→5s（封顶 5s）', sameList(fastNet, [1000, 2000, 4000, 5000, 5000]), JSON.stringify(fastNet))

  /* L3 / L4：正在等 40s 退避时打开 fastReconnect → 取消计时立刻连；之后关掉 → 回到默认 5s */
  resetEnv()
  {
    const link = makeLink()
    link.start()
    const gaps = []
    for (let i = 0; i < 3; i++) {
      const ws = lastSocket()
      ws.up()
      ws.recv({ t: 'offline' })
      gaps.push(waitNextSocket())
    }
    // 第四次失败 → 已排在 40s 后的计时，此刻再过 1s 仍剩 39s
    const ws4 = lastSocket()
    ws4.up()
    ws4.recv({ t: 'offline' })
    advance(1000)
    const before = sockets.length
    link.setFastReconnect(true)
    check(
      'L3a',
      'fastReconnect(true) 取消正在等的退避计时并立刻连（不等 40s）',
      sockets.length === before + 1 && sameList(gaps, [5000, 10000, 20000]),
      JSON.stringify({ gaps, sockets: sockets.length })
    )
    const afterOpen = sockets.length
    advance(60000)
    check('L3b', '旧计时被取消：之后 60s 内不再多连', sockets.length === afterOpen, JSON.stringify({ atOpen: afterOpen, after60s: sockets.length }))

    link.setFastReconnect(false)
    const ws = lastSocket()
    const t0 = now
    ws.up()
    ws.recv({ t: 'offline' })
    const waited4 = waitNextSocket()
    check(
      'L4',
      'setFastReconnect(false) 后下一次 offline 失败回到默认间隔 5s（不是 fast 的 1s）',
      waited4 === 5000 && now - t0 === 5000,
      JSON.stringify({ gap: waited4, elapsed: now - t0 })
    )
    link.stop()
  }

  /* L5：重复打开不多连；关掉不取消已排的计时 */
  resetEnv()
  {
    const link = makeLink()
    link.start()
    link.setFastReconnect(true) // 此刻没有待触发的计时：只置标志
    const ws = lastSocket()
    ws.up()
    ws.recv({ t: 'offline' }) // fast：排 1s
    const n1 = sockets.length
    link.setFastReconnect(true)
    check('L5a', '重复 setFastReconnect(true) 不多连', sockets.length === n1, JSON.stringify({ before: n1, after: sockets.length }))
    link.setFastReconnect(false)
    check('L5b', 'setFastReconnect(false) 不立刻连、也不取消已排的计时', sockets.length === n1, JSON.stringify({ sockets: sockets.length }))
    advance(1000)
    check('L5c', '已排的 1s 计时照常触发', sockets.length === n1 + 1, JSON.stringify({ sockets: sockets.length }))
    link.stop()
  }

  /* L6：页面在后台（hidden）时不立刻连、到点也不连；回前台立刻连 */
  resetEnv()
  {
    const link = makeLink()
    link.start()
    const ws = lastSocket()
    ws.up()
    ws.recv({ t: 'offline' }) // 默认：排 5s
    visibility = 'hidden'
    const n = sockets.length
    link.setFastReconnect(true)
    check('L6a', '后台（hidden）时 setFastReconnect(true) 不立刻连', sockets.length === n, JSON.stringify({ sockets: sockets.length }))
    advance(5000)
    check('L6b', '后台时到点的重连计时不连（等回前台）', sockets.length === n, JSON.stringify({ sockets: sockets.length }))
    visibility = 'visible'
    fireVisibility()
    check('L6c', '回到前台立刻重连', sockets.length === n + 1, JSON.stringify({ sockets: sockets.length }))
    link.stop()
  }
}

/* ── R：真 update-restart 的等待态规则 ─────────────────────────────────────────── */

function pendingJson() {
  const raw = localStorage.getItem('deva.pref.updateRestartPending')
  return raw ? JSON.parse(raw) : null
}
function resetRestart() {
  timers.clear()
  lsStore.clear()
  now = 1_800_000_000_000
  MOD.clearRestartPending()
}

function restartTests(bundle) {
  check(
    'R1',
    'RESTART_SLOW_MS=60_000、RESTART_TIMEOUT_MS=600_000',
    MOD.RESTART_SLOW_MS === 60_000 && MOD.RESTART_TIMEOUT_MS === 600_000,
    JSON.stringify({ slow: MOD.RESTART_SLOW_MS, timeout: MOD.RESTART_TIMEOUT_MS })
  )

  resetRestart()
  let calls = []
  const cb = (v) => calls.push(v)

  MOD.markRestartPending('0.1.18-plus.8')
  const p0 = pendingJson()
  check('R2a', 'markRestartPending 落盘 before / sawDisconnected=false', !!p0 && p0.before === '0.1.18-plus.8' && p0.sawDisconnected === false, JSON.stringify(p0))

  MOD.observeRestartConnection(true, true, '0.1.18-plus.9', cb)
  const p1 = pendingJson()
  check('R2', '没观察到断开时 connected=true + 新版本快照 → 不清等待态、不弹提示', !!p1 && calls.length === 0, JSON.stringify({ pending: !!p1, calls }))

  MOD.observeRestartConnection(false, false, null, cb)
  const p2 = pendingJson()
  check('R3', '观察到断开 → sawDisconnected=true，等待态仍在', !!p2 && p2.sawDisconnected === true && calls.length === 0, JSON.stringify(p2))

  MOD.observeRestartConnection(true, false, null, cb)
  const p3 = pendingJson()
  check('R4a', '重连了但还没收到 plus_update 快照 → 不清', !!p3, JSON.stringify(p3))
  MOD.observeRestartConnection(true, true, '', cb)
  const p4 = pendingJson()
  check('R4b', '快照里版本号为空串 → 不清', !!p4, JSON.stringify(p4))

  MOD.observeRestartConnection(true, true, '0.1.18-plus.8', cb)
  check('R5a', '重连后版本与重启前相同 → 清等待态但不弹成功提示', pendingJson() === null && calls.length === 0, JSON.stringify({ pending: pendingJson(), calls }))

  MOD.markRestartPending('0.1.18-plus.8')
  MOD.observeRestartConnection(false, false, null, cb)
  MOD.observeRestartConnection(true, true, '0.1.18-plus.9', cb)
  check(
    'R5b',
    '重连后版本变了 → 清等待态并回调一次新版本号',
    pendingJson() === null && calls.length === 1 && calls[0] === '0.1.18-plus.9',
    JSON.stringify({ pending: pendingJson(), calls })
  )

  /* R6：10 分钟兜底 */
  resetRestart()
  calls = []
  MOD.markRestartPending('0.1.18-plus.8')
  advance(600_000)
  MOD.observeRestartConnection(true, true, '0.1.18-plus.9', cb)
  check('R6', '10 分钟兜底：到点后清掉等待态、不弹成功提示', pendingJson() === null && calls.length === 0, JSON.stringify({ pending: pendingJson(), calls }))

  /* R7：跨刷新保留（重新 require 相当于刷新页面，等待态从 localStorage 重新载入） */
  resetRestart()
  calls = []
  MOD.markRestartPending('0.1.18-plus.8')
  MOD.observeRestartConnection(false, false, null, cb)
  MOD = fresh(bundle)
  const p7 = pendingJson()
  check('R7a', '刷新后等待态从 localStorage 恢复（sawDisconnected=true 保留）', !!p7 && p7.sawDisconnected === true && p7.before === '0.1.18-plus.8', JSON.stringify(p7))
  MOD.observeRestartConnection(true, true, '0.1.18-plus.9', cb)
  check(
    'R7b',
    '刷新后重连 + 新版本快照 → 清掉并弹一次提示',
    pendingJson() === null && calls.length === 1 && calls[0] === '0.1.18-plus.9',
    JSON.stringify({ pending: pendingJson(), calls })
  )

  /* R8：超过 10 分钟的残留等待态载入即丢弃 */
  resetRestart()
  localStorage.setItem('deva.pref.updateRestartPending', JSON.stringify({ before: '0.1.18-plus.8', at: now - 600_001, sawDisconnected: true }))
  MOD = fresh(bundle)
  check('R8', '超过 10 分钟的残留等待态在载入时丢弃', localStorage.getItem('deva.pref.updateRestartPending') === null, String(localStorage.getItem('deva.pref.updateRestartPending')))

  /* R9：没有等待态时 observe 什么都不做 */
  resetRestart()
  calls = []
  MOD.observeRestartConnection(true, true, '0.1.18-plus.9', cb)
  check('R9', '没有等待态时 observe 不弹提示、不抛错', calls.length === 0 && pendingJson() === null, JSON.stringify({ calls }))
}

/* ── S：源码接线（剥注释后断言）与 #191 文案 ──────────────────────────────────── */

function staticTests() {
  const linkSrc = stripComments(fs.readFileSync(LINK_SRC, 'utf8'))
  const restartSrc = stripComments(fs.readFileSync(RESTART_SRC, 'utf8'))
  const bridgeSrc = stripComments(fs.readFileSync(BRIDGE_SRC, 'utf8'))
  const pcSrc = stripComments(fs.readFileSync(PC_MESSAGES_SRC, 'utf8'))

  check(
    'S1',
    'link.ts：setFastReconnect(on: boolean) 与 FAST_RECONNECT_MIN_MS=1000 / FAST_RECONNECT_MAX_MS=5000',
    /setFastReconnect\(on: boolean\): void/.test(linkSrc) &&
      /const FAST_RECONNECT_MIN_MS = 1000/.test(linkSrc) &&
      /const FAST_RECONNECT_MAX_MS = 5000/.test(linkSrc),
    JSON.stringify({
      fn: /setFastReconnect\(on: boolean\): void/.test(linkSrc),
      min: /const FAST_RECONNECT_MIN_MS = 1000/.test(linkSrc),
      max: /const FAST_RECONNECT_MAX_MS = 5000/.test(linkSrc)
    })
  )
  check(
    'S2',
    'link.ts：scheduleReconnect 在 fastReconnect 时用 [FAST_RECONNECT_MIN_MS, FAST_RECONNECT_MAX_MS]',
    /this\.fastReconnect\s*\?\s*\[FAST_RECONNECT_MIN_MS, FAST_RECONNECT_MAX_MS\]/.test(linkSrc),
    ''
  )
  check(
    'S3',
    'update-restart.ts：RESTART_SLOW_MS = 60_000、RESTART_TIMEOUT_MS = 600_000、slow 用 RESTART_SLOW_MS 判定',
    /export const RESTART_SLOW_MS = 60_000/.test(restartSrc) &&
      /export const RESTART_TIMEOUT_MS = 600_000/.test(restartSrc) &&
      /slow: age >= RESTART_SLOW_MS/.test(restartSrc),
    JSON.stringify({
      slow: /export const RESTART_SLOW_MS = 60_000/.test(restartSrc),
      timeout: /export const RESTART_TIMEOUT_MS = 600_000/.test(restartSrc),
      use: /slow: age >= RESTART_SLOW_MS/.test(restartSrc)
    })
  )
  check(
    'S4',
    'plus-bridge.tsx：restartPending 变化时 link.setFastReconnect(restarting)，清理时关掉，依赖 [link, restarting]',
    /const restarting = restartPending !== null/.test(bridgeSrc) &&
      /link\?\.setFastReconnect\?\.\(restarting\)/.test(bridgeSrc) &&
      /return \(\) => link\?\.setFastReconnect\?\.\(false\)/.test(bridgeSrc) &&
      /\}, \[link, restarting\]\)/.test(bridgeSrc),
    JSON.stringify({
      flag: /const restarting = restartPending !== null/.test(bridgeSrc),
      on: /link\?\.setFastReconnect\?\.\(restarting\)/.test(bridgeSrc),
      off: /return \(\) => link\?\.setFastReconnect\?\.\(false\)/.test(bridgeSrc),
      deps: /\}, \[link, restarting\]\)/.test(bridgeSrc)
    })
  )

  /* #191：手机端四条文案（中英）与 PC 端 installHint 同档书面句式，不再含旧口语片段 */
  const pcHints = [...pcSrc.replace(/\s+/g, ' ').matchAll(/installHint: '([^']*)'/g)].map((m) => m[1])
  navigator.language = 'zh-CN'
  MOD = fresh(BUNDLE)
  const zh = {
    installHint: MOD.plusT('updInstallHint'),
    installBusy: MOD.plusT('updInstallBusy', { n: 3 }),
    restartingHint: MOD.plusT('updRestartingHint'),
    restartSlow: MOD.plusT('updRestartSlow')
  }
  navigator.language = 'en-US'
  MOD = fresh(BUNDLE)
  const en = {
    installHint: MOD.plusT('updInstallHint'),
    installBusy: MOD.plusT('updInstallBusy', { n: 3 }),
    restartingHint: MOD.plusT('updRestartingHint'),
    restartSlow: MOD.plusT('updRestartSlow')
  }
  navigator.language = 'zh-CN'
  MOD = fresh(BUNDLE)

  const pcZh = pcHints[0] ?? ''
  const pcEn = pcHints[1] ?? ''
  check(
    'S191a',
    'updInstallHint 与 PC 端 installHint 同档书面句式（中文：安装期间…如暂不安装，更新将在下次退出 Deva 时自动完成。）',
    pcHints.length === 2 && zh.installHint.includes('安装期间') && zh.installHint.includes('如暂不安装，更新将在下次退出 Deva 时自动完成。') && pcZh.includes('安装期间') && pcZh.includes('如暂不安装，更新将在下次退出 Deva 时自动完成。'),
    JSON.stringify({ mobile: zh.installHint, pc: pcZh })
  )
  check(
    'S191b',
    'updInstallHint 与 PC 端 installHint 同档书面句式（英文：… will restart to complete the installation. Otherwise, the update will be installed automatically …）',
    pcHints.length === 2 &&
      en.installHint.includes('will restart to complete the installation. Otherwise, the update will be installed automatically the next time you quit Deva.') &&
      pcEn.includes('will restart to complete the installation. Otherwise, the update will be installed automatically the next time you quit Deva.'),
    JSON.stringify({ mobile: en.installHint, pc: pcEn })
  )
  const colloquial = ['暂不安装的话', '装好后', '还没连上？', '通常十几秒', '会中止', 'If you skip now', 'usually 10 to 20 seconds', 'Still not connected?']
  const all = [...Object.values(zh), ...Object.values(en)]
  const hit = colloquial.filter((s) => all.some((x) => x.includes(s)))
  check('S191c', '#191 四条文案（中英）不再含旧的口语片段', hit.length === 0, JSON.stringify({ hit }))
  check(
    'S191d',
    'updInstallBusy：「电脑端有 {n} 个对话正在进行，重启将中止这些对话。」',
    zh.installBusy.includes('电脑端有 3 个对话正在进行') && zh.installBusy.includes('重启将中止这些对话'),
    zh.installBusy
  )
  check('S191e', 'updRestartingHint：「安装完成后将自动重连，通常约需一分钟。」', zh.restartingHint.includes('安装完成后将自动重连') && zh.restartingHint.includes('一分钟'), zh.restartingHint)
  check('S191f', 'updRestartSlow：「尚未连接。请确认电脑上的 Deva 已启动。」', zh.restartSlow.includes('尚未连接。请确认电脑上的 Deva 已启动。'), zh.restartSlow)
}

/* ── 反向注入清单与入口 ─────────────────────────────────────────────────────── */

const BREAKS = {
  'no-fast-reconnect': {
    file: /mobile[\\/]link\.ts$/,
    edits: [['    this.fastReconnect = on\n', '    this.fastReconnect = false\n']]
  },
  'fast-cap-60s': {
    file: /mobile[\\/]link\.ts$/,
    edits: [['const FAST_RECONNECT_MAX_MS = 5000', 'const FAST_RECONNECT_MAX_MS = 60_000']]
  },
  'no-cancel-timer': {
    file: /mobile[\\/]link\.ts$/,
    edits: [['    window.clearTimeout(this.timer)\n    this.timer = null\n    this.attempt = 0\n    this.connect()\n', '    this.attempt = 0\n    this.connect()\n']]
  },
  'slow-120s': {
    file: /mobile-plus[\\/]update-restart\.ts$/,
    edits: [['export const RESTART_SLOW_MS = 60_000', 'export const RESTART_SLOW_MS = 120_000']]
  },
  'no-disconnect-guard': {
    file: /mobile-plus[\\/]update-restart\.ts$/,
    edits: [['  if (!current.sawDisconnected) return\n', '']]
  },
  'no-timeout-clear': {
    file: /mobile-plus[\\/]update-restart\.ts$/,
    edits: [['  if (Date.now() - current.at >= RESTART_TIMEOUT_MS) {\n    clearRestartPending()\n    return\n  }\n  if (!connected) {', '  if (!connected) {']]
  },
  'old-copy': {
    file: /mobile-plus[\\/]strings\.ts$/,
    edits: [
      [
        "updRestartSlow: ['尚未连接。请确认电脑上的 Deva 已启动。', 'Not connected yet. Make sure Deva is running on the computer.']",
        "updRestartSlow: ['还没连上？请确认电脑上的 Deva 已启动。', 'Still not connected? Make sure Deva is running on the computer.']"
      ]
    ]
  }
}

const BREAK_WANT = {
  'no-fast-reconnect': ['L2a', 'L2b'],
  'fast-cap-60s': ['L2a', 'L2b'],
  'no-cancel-timer': ['L3b'],
  'slow-120s': ['R1'],
  'no-disconnect-guard': ['R2'],
  'no-timeout-clear': ['R6'],
  'old-copy': ['S191c', 'S191f']
}

let BUNDLE = ''

const ENTRY = [
  `export { Link } from ${JSON.stringify(LINK_SRC)}`,
  `export { deskAccept } from ${JSON.stringify(path.join(SRC, 'shared', 'remote-crypto.ts'))}`,
  `export { markRestartPending, clearRestartPending, observeRestartConnection, useRestartPending, RESTART_SLOW_MS, RESTART_TIMEOUT_MS } from ${JSON.stringify(RESTART_SRC)}`,
  `export { t as plusT } from ${JSON.stringify(path.join(MOBILE_PLUS, 'strings.ts'))}`
].join('\n')

async function main() {
  BUNDLE = await H.buildBundle({ outDir: OUT, entryCode: ENTRY, stubs: {}, BREAK, BREAKS })
  Date.now = () => now
  H.onExit(() => {
    Date.now = realDateNow
  })
  H.onExit(() => fs.rmSync(OUT, { recursive: true, force: true }))
  MOD = require(BUNDLE)

  staticTests()
  linkTests()
  restartTests(BUNDLE)

  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})

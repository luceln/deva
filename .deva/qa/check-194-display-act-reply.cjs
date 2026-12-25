#!/usr/bin/env node
/**
 * #194 判据：手机端改「消息显示档位」的回执不被「按新档位重发历史」拖住。
 *
 * 用户报的现象：手机上调显示档位，要卡三四秒档位文字才换。根因在主进程的同步调用链上——
 * `plus_display_act` 先在 `writeDisplayLevel` 里写盘（必须同步：回执要如实反映写盘结果），
 * 写盘成功 `publishConfigChanged({keys:['display']})`，adapter 的 `onConfigChanged` 订阅**同步**
 * 调 `syncDisplayLevel()`，对每个正在看会话的连接 `loadDisplay` + `toWebRange` 重发最新一页历史；
 * 回执帧排在这一大段同步投影之后，会话越长手机等得越久。
 *
 * 判据口径：
 *   S  静态（剥注释）：订阅里走 `scheduleDisplaySync()`、`scheduleDisplaySync` 用 `setImmediate` +
 *      `stopped` 守卫；`handlePlusDisplayAct` 仍以 `writeDisplayLevel` 的返回值同步回执（写盘语义没被挪走）
 *   R  运行时（真 adapter + 真 config + 真 chat-store，临时 DEVA_HOME；一个正被 conn.viewing 的会话）：
 *      R1 发 `plus_display_act` 后**同一个 tick** 里已有 `plus_display_act_result ok`，且**没有** history 帧
 *      R2 下一轮事件循环（setImmediate）之后才发出按新档位投影的 history 帧（all → 有 tool 块 / noTools → 无）
 *      R3 去抖 300ms 后仍照常广播 `plus_display_delta`（档位下发的既有口径没变）
 *      R4 非法 level 仍回 invalid，且不写 config
 *
 * 用法：
 *   node .deva/qa/check-194-display-act-reply.cjs
 *   node .deva/qa/check-194-display-act-reply.cjs --break=sync-resync
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { QA, WEB, SVC } = H
const OUT = path.join(QA, 'dist', 'qa-194')
const BREAK = H.breakArg()

const { root: ROOT, readCfg } = H.makeTempHome('deva-plus-194-')

/* ── 反向注入：把重发历史的 setImmediate 改回同步执行（旧行为） ─────────────────── */
const BREAKS = {
  'sync-resync': {
    file: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [
      ['    setImmediate(() => {\n      this.displaySyncPending = false', '    ;(() => {\n      this.displaySyncPending = false'],
      ['      this.syncDisplayLevel()\n    })\n  }', '      this.syncDisplayLevel()\n    })()\n  }']
    ]
  }
}

const { check, state } = H.createReporter()

const CONTROL = {
  version: '0.0.0-test',
  packaged: false,
  ipcHandlers: {},
  openCalls: [],
  netCalls: [],
  netRequests: [],
  updChecks: 0,
  quitCalls: [],
  euDownloads: [],
  httpCalls: []
}

const SID = 'sess-194'
const DEV = 'dev_194'

/* ── S：静态 ─────────────────────────────────────────────────────────────── */

function staticTests() {
  const ad = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const dp = stripComments(fs.readFileSync(path.join(WEB, 'display.ts'), 'utf8'))

  check(
    'S1',
    'adapter 的 display 订阅走 scheduleDisplaySync（onConfigChanged / onConfigWritten 两处）',
    (ad.match(/this\.scheduleDisplaySync\(\)/g) || []).length === 2,
    String((ad.match(/this\.scheduleDisplaySync\(\)/g) || []).length)
  )
  check(
    'S2',
    'syncDisplayLevel 只在 scheduleDisplaySync 内部被调一次（订阅里不再直接调）',
    (ad.match(/this\.syncDisplayLevel\(\)/g) || []).length === 1,
    String((ad.match(/this\.syncDisplayLevel\(\)/g) || []).length)
  )
  const at = ad.indexOf('private scheduleDisplaySync(): void {')
  const end = at >= 0 ? ad.indexOf('\n  }\n', at) : -1
  const body = at >= 0 && end > at ? ad.slice(at, end) : ''
  check(
    'S3',
    'scheduleDisplaySync 用 setImmediate 排到下一轮，并有 displaySyncPending / stopped 守卫',
    /if \(this\.displaySyncPending\) return/.test(body) &&
      /setImmediate\(\(\) => \{/.test(body) &&
      /if \(this\.stopped\) return/.test(body) &&
      /this\.syncDisplayLevel\(\)/.test(body) &&
      body.indexOf('setImmediate') < body.indexOf('this.syncDisplayLevel()'),
    body.replace(/\s+/g, ' ').slice(0, 120)
  )
  check(
    'S4',
    'handlePlusDisplayAct 仍以 writeDisplayLevel 的返回值同步回执（写盘成功才回 ok）',
    /reply\(writeDisplayLevel\(a\.level\)\)/.test(dp)
  )
}

/* ── R：运行时（真 adapter） ──────────────────────────────────────────────── */

async function buildAdapterBundle() {
  const bundle = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as ad from ${JSON.stringify(path.join(WEB, 'adapter.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`
    ].join('\n'),
    stubs: H.updaterStubs('__Q194__'),
    BREAK,
    BREAKS
  })
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })
  return bundle
}

/** 给会话塞一条带工具调用 + 结果的消息对（档位 'all' 看得到 tool 块，'noTools' 看不到）。 */
function seedSession(store) {
  const s = store.ensureSession(SID, { personaId: 'general' })
  s.title = '#194 判据会话'
  s.createdAt = 1
  s.updatedAt = 2
  s.messages = [
    { role: 'user', content: '帮我看一下' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '先跑个命令看看。' },
        { type: 'tool_use', id: 'toolu_194', name: 'run_command', input: { command: 'echo hi' } }
      ]
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_194', content: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '看完了，一切正常。' }] }
  ]
  s.todos = []
  return s
}

function toolPartsOf(frame) {
  let n = 0
  for (const m of frame.messages || []) for (const p of m.parts || []) if (p.k === 'tool') n += 1
  return n
}

async function runtimeTests() {
  globalThis.__Q194__ = CONTROL
  const bundle = await buildAdapterBundle()
  delete require.cache[require.resolve(bundle)]
  const AB = require(bundle)

  const adapter = new AB.ad.PhoneAdapter('web', { deskId: 'desk_194', onDevicesChanged() {}, onPaired() {} })
  await adapter.start({ onMessage() {}, onAction: async () => ({ ok: true }), onState() {} })

  seedSession(AB.store)

  const frames = []
  const conn = {
    via: 'lan',
    remote: 'test',
    auth: { kind: 'resume', id: DEV },
    device: DEV,
    visible: true,
    viewing: undefined,
    send: (f) => frames.push(f),
    close() {}
  }
  const handlers = adapter.attach(conn)

  const results = () => frames.filter((f) => f.t === 'plus_display_act_result')
  const histories = () => frames.filter((f) => f.t === 'history')
  const deltas = () => frames.filter((f) => f.t === 'plus_display_delta')
  const tick = () => new Promise((r) => setImmediate(r))

  /* 先把档位切成 all（基线），并让重发落定 */
  conn.viewing = SID
  handlers.onFrame({ t: 'plus_display_act', rid: 'r0', act: { op: 'set', level: 'all' } })
  await tick()
  await H.wait(20)
  const hAll = histories()
  check(
    'R0',
    '前置：档位切到 all 后，下一轮事件循环发出按 all 投影的 history（含 tool 块）',
    results().some((f) => f.rid === 'r0' && f.result && f.result.ok === true) &&
      hAll.length >= 1 &&
      toolPartsOf(hAll[hAll.length - 1]) >= 1,
    JSON.stringify({ results: results().length, histories: hAll.length, tools: hAll.length ? toolPartsOf(hAll[hAll.length - 1]) : -1 })
  )

  /* 让 displayFeed 建立基线（delta 只在「已有连接收到过快照」后才发）：请求一次 plus_display 快照 */
  handlers.onFrame({ t: 'plus_display' })
  await tick()
  const snap = frames.filter((f) => f.t === 'plus_display')
  check(
    'R0b',
    '前置：plus_display 快照把基线建在 all 上',
    snap.length >= 1 && snap[snap.length - 1].level === 'all',
    JSON.stringify(snap.map((f) => f.level))
  )

  /* R1：同一 tick 里先拿回执、没有 history */
  frames.length = 0
  handlers.onFrame({ t: 'plus_display_act', rid: 'r1', act: { op: 'set', level: 'noTools' } })
  const syncRes = results()
  const syncHist = histories()
  check(
    'R1',
    '发 plus_display_act 后同一个 tick 里已回 plus_display_act_result（ok、level=noTools）',
    syncRes.length === 1 && syncRes[0].rid === 'r1' && syncRes[0].result && syncRes[0].result.ok === true && syncRes[0].result.level === 'noTools',
    JSON.stringify(syncRes)
  )
  check(
    'R1b',
    '同一个 tick 里没有 history 帧（重发历史不在回执的调用栈上）',
    syncHist.length === 0,
    JSON.stringify(syncHist.map((f) => f.t))
  )
  check(
    'R1c',
    '回执排在 history 之前（同 tick 内回执是唯一一帧）',
    frames.length === 1 && frames[0].t === 'plus_display_act_result',
    JSON.stringify(frames.map((f) => f.t))
  )

  /* R2：下一轮事件循环才重发，且按新档位投影（noTools → 无 tool 块） */
  await new Promise((r) => setImmediate(r))
  const h2 = histories()
  check(
    'R2',
    '下一轮事件循环（setImmediate）之后发出 history，按 noTools 投影（无 tool 块）',
    h2.length >= 1 && toolPartsOf(h2[h2.length - 1]) === 0,
    JSON.stringify({ histories: h2.length, tools: h2.length ? toolPartsOf(h2[h2.length - 1]) : -1 })
  )
  check(
    'R2b',
    'history 帧带 sid 与 total（真正的重发而非占位）',
    !!h2.length && h2[h2.length - 1].sid === SID && typeof h2[h2.length - 1].total === 'number',
    JSON.stringify(h2[h2.length - 1] && { sid: h2[h2.length - 1].sid, total: h2[h2.length - 1].total })
  )

  /* R3：300ms 去抖后仍广播 plus_display_delta */
  await H.wait(420)
  const dl = deltas()
  check(
    'R3',
    '去抖后仍广播 plus_display_delta（level=noTools）',
    dl.length >= 1 && dl[dl.length - 1].level === 'noTools',
    JSON.stringify(dl.map((f) => f.level))
  )

  /* R4：非法 level 回 invalid 且不写 config */
  frames.length = 0
  handlers.onFrame({ t: 'plus_display_act', rid: 'r4', act: { op: 'set', level: 'bogus' } })
  await tick()
  const bad = results()
  check(
    'R4',
    '非法 level 回 invalid、不写 config 档位（仍是 noTools）',
    bad.length === 1 &&
      bad[0].result &&
      bad[0].result.ok === false &&
      bad[0].result.error === 'invalid' &&
      (readCfg().display || {}).messageLevel === 'noTools',
    JSON.stringify({ bad, cfg: readCfg().display })
  )

  await adapter.stop()
}

const BREAK_WANT = {
  'sync-resync': ['R1b', 'R1c']
}

async function main() {
  console.log('=== S 静态 ===')
  staticTests()
  console.log('\n=== R 运行时（真 adapter + 真 config + 真 chat-store） ===')
  await runtimeTests()
  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})

H.onExit(() => fs.rmSync(ROOT, { recursive: true, force: true }))

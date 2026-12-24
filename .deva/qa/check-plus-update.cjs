#!/usr/bin/env node
/**
 * #140 判据：手机端远程更新（`plus_update` 快照 / 增量、`plus_update_act` 操作、手机端消费）。
 *
 * 测产品真身（esbuild 打包后 import，不在判据里复刻逻辑）：
 *   S  协议与接线：caps 的 features 含 `update`、帧定义、adapter 分派与快照位置
 *   F  UpdateFeed（真 DeltaFeed）：快照 / 增量帧形状、rev 递增、同状态不发、percent 变化发一帧、
 *      无连接不发且不耗 rev
 *   G  handlePlusUpdateAct + 真 updater：非法 phase 回 busy / unsupported 且不触发底层
 *      （httpFetch / shell.openExternal / quitAndInstall 计数 0）；合法 downloaded 下 install 先回执、
 *      约 300ms 后恰好触发一次
 *   M  手机端 RealPlusClient：无 `update` 能力不出 update 源、快照 / 增量 / 过期帧 / 脏帧、
 *      act 回执与失败文案、20s 超时、reset 清空
 *
 * 桩：electron（app / shell / net / ipcMain）、electron-updater（autoUpdater）、updater 依赖的
 * `../http` / `./chat` / `./portable`，全部经 esbuild onResolve 换成虚拟模块，计数挂在
 * `globalThis.__UPD__` 上供判据读取。updater 被真身打包（不是替身），所以 phase 守卫验的是真代码。
 *
 * 平台：自动下载（installMode === 'auto'）只在 win32 + 安装版成立，脚本运行期间把
 * `process.platform` 临时置为 'win32'（结束时还原），保证在 mac / linux 上也能跑。
 *
 * 用法：
 *   node .deva/qa/check-plus-update.cjs
 *   node .deva/qa/check-plus-update.cjs --break=<name>   （可选见 BREAKS）
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const MOBILE_PLUS = path.join(SRC, 'mobile-plus')
const OUT = path.join(QA, 'dist', 'plus-update')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

/* ── 浏览器全局桩（mobile/strings 模块加载时读 navigator.language；plus-real 用 window 定时器） ── */
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true, writable: true })
const timers = new Map()
let timerSeq = 0
globalThis.window = {
  setTimeout: (fn, ms) => {
    const id = ++timerSeq
    timers.set(id, { fn, ms })
    return id
  },
  clearTimeout: (id) => timers.delete(id)
}

/* 平台临时固定为 win32（auto 安装方式判定要看 process.platform） */
const realPlatform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

/* ── 反向注入：esbuild onLoad 改内存里的源码，不动磁盘 ─────────────────────────── */

const BREAKS = {
  'no-install-guard': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [
      [
        "        if (snap.state.phase !== 'downloaded') {\n          reply({ ok: false, error: 'busy', message: '更新还没下载完成，暂时不能安装' })\n          return\n        }\n",
        ''
      ]
    ]
  },
  'no-unsupported-guard': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [["      if (act === 'download' && snap.installMode !== 'auto') {", '      if (false) {']]
  },
  'no-rid-check': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [
      [
        "  if (typeof rid !== 'string' || !rid) {\n    send({ t: 'err', code: 'bad_request', message: 'plus_update_act 缺少 rid，无法回执' })\n    return\n  }",
        "  if (false) {\n    send({ t: 'err', code: 'bad_request', message: 'plus_update_act 缺少 rid，无法回执' })\n    return\n  }"
      ]
    ]
  },
  'delta-always': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [['    if (base === JSON.stringify(st.state)) return null', '    if (false) return null']]
  },
  'rev-frozen': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [['      rev: nextRev(),', '      rev: 1,']]
  },
  'snapshot-no-rid': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [['        ...(rid ? { rid } : {}),', '']]
  },
  'install-instant': {
    file: /remote[\\/]web[\\/]update\.ts$/,
    edits: [['        }, 300)', '        }, 0)']]
  },
  'mobile-ungated': {
    file: /mobile-plus[\\/]plus-real\.ts$/,
    edits: [
      [
        '      ...(this.supported && this.updateSupported ? { update: this.buildUpdateSource() } : {}),',
        '      update: this.buildUpdateSource(),'
      ]
    ]
  },
  'no-timeout': {
    file: /mobile-plus[\\/]plus-real\.ts$/,
    edits: [['const UPDATE_ACT_TIMEOUT_MS = 20_000', 'const UPDATE_ACT_TIMEOUT_MS = 50']]
  }
}

/* ── 虚拟桩模块源码 ─────────────────────────────────────────────────────────── */

const STUBS = {
  electron: `
const C = globalThis.__UPD__
exports.app = {
  getVersion: () => C.version,
  get isPackaged() { return C.packaged },
  get runningUnderARM64Translation() { return false },
  whenReady: () => Promise.resolve(),
  on() {},
  once() {}
}
exports.ipcMain = { handle() {} }
exports.shell = {
  openExternal: (u) => { C.openCalls.push(String(u)); return Promise.resolve() }
}
exports.net = {
  fetch: (u) => { C.netCalls.push(String(u)); return Promise.reject(new Error('net.fetch 不应被调用')) },
  request: () => { C.netRequests.push(1); throw new Error('net.request 不应被调用') }
}
exports.BrowserWindow = class {}
`,
  'electron-updater': `
const C = globalThis.__UPD__
const handlers = Object.create(null)
const au = {
  autoDownload: true,
  allowPrerelease: true,
  autoInstallOnAppQuit: false,
  on(ev, fn) { (handlers[ev] || (handlers[ev] = [])).push(fn); return au },
  emit(ev, payload) { for (const fn of handlers[ev] || []) fn(payload) },
  async checkForUpdates() { C.updChecks += 1; return { updateInfo: { version: C.latestYmlVersion } } },
  async downloadUpdate() {
    if (C.downloadGate) await C.downloadGate
    if (C.downloadError) throw new Error(C.downloadError)
  },
  quitAndInstall(a, b) { C.quitCalls.push({ at: Date.now(), args: [a, b] }) }
}
C.autoUpdater = au
exports.autoUpdater = au
`,
  http: `
const C = globalThis.__UPD__
exports.httpFetch = async (url) => {
  C.httpCalls.push(String(url))
  if (C.httpGate) await C.httpGate
  if (C.httpError) throw new Error(C.httpError)
  return { ok: true, status: 200, json: async () => ({ tag_name: C.latestTag, assets: C.assets }) }
}
`,
  chat: `
const C = globalThis.__UPD__
exports.settleActiveTurns = async (ms) => { C.settleCalls.push(ms) }
`,
  portable: `
const C = globalThis.__UPD__
exports.installedByNsis = () => C.installedByNsis
exports.isPortable = () => C.portable
`
}

/* ── 构建 bundle（真 update.ts / delta-feed.ts / updater.ts / plus-real.ts） ───────── */

let BUNDLE = ''

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as update from ${JSON.stringify(path.join(WEB, 'update.ts'))}`,
      `export * as delta from ${JSON.stringify(path.join(WEB, 'delta-feed.ts'))}`,
      `export * as updater from ${JSON.stringify(path.join(SVC, 'updater.ts'))}`,
      `export * as plusReal from ${JSON.stringify(path.join(MOBILE_PLUS, 'plus-real.ts'))}`,
      `export * as strings from ${JSON.stringify(path.join(MOBILE_PLUS, 'strings.ts'))}`,
      `export * as rwp from ${JSON.stringify(path.join(SHARED, 'remote-web-plus.ts'))}`
    ].join('\n')
  )
  const plugins = [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onResolve({ filter: /^electron-updater$/ }, () => ({ path: 'electron-updater', namespace: 'stub' }))
        b.onResolve({ filter: /^\.\.\/http$/ }, (a) =>
          /updater\.ts$/.test(a.importer) ? { path: 'http', namespace: 'stub' } : undefined
        )
        b.onResolve({ filter: /^\.\/chat$/ }, (a) =>
          /updater\.ts$/.test(a.importer) ? { path: 'chat', namespace: 'stub' } : undefined
        )
        b.onResolve({ filter: /^\.\/portable$/ }, (a) =>
          /updater\.ts$/.test(a.importer) ? { path: 'portable', namespace: 'stub' } : undefined
        )
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
          contents: STUBS[a.path],
          loader: 'js',
          resolveDir: OUT
        }))
      }
    }
  ]
  if (BREAK) {
    const spec = BREAKS[BREAK]
    if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: spec.file }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          for (const [from, to] of spec.edits) {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
            src = src.replace(from, to)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins
  })
  BUNDLE = path.join(OUT, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(BUNDLE, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
}

const ASSETS = [
  { name: 'DevaPlus-9.9.9-setup.exe', state: 'uploaded' },
  { name: 'DevaPlus-9.9.9-portable.zip', state: 'uploaded' },
  { name: 'latest.yml', state: 'uploaded' }
]

/** 每次 fresh() 都造一份新控制对象 + 重新 require bundle（updater / plus-real 的模块状态全新）。 */
function fresh(over) {
  const C = {
    version: '0.1.18',
    packaged: false,
    installedByNsis: false,
    portable: false,
    latestTag: 'v9.9.9',
    latestYmlVersion: '9.9.9',
    assets: ASSETS,
    httpCalls: [],
    openCalls: [],
    netCalls: [],
    netRequests: [],
    quitCalls: [],
    settleCalls: [],
    updChecks: 0,
    httpGate: null,
    httpError: null,
    downloadGate: null,
    downloadError: null,
    autoUpdater: null,
    ...over
  }
  globalThis.__UPD__ = C
  delete require.cache[require.resolve(BUNDLE)]
  const mod = require(BUNDLE)
  return { mod, C }
}

/* ── 断言与工具 ────────────────────────────────────────────────────────────── */

let pass = 0
let fail = 0
const results = []
function check(id, label, cond, detail) {
  const good = !!cond
  results.push({ id, good })
  if (good) {
    pass += 1
    console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail += 1
    console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 800) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await wait(5)
  }
  return !!fn()
}
const deferred = () => {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}

function statics() {
  const rwp = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))
  const ad = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))

  check(
    'S1',
    'PlusFeature 含 update',
    /export type PlusFeature = 'board' \| 'board-write' \| 'members' \| 'requests' \| 'models' \| 'display' \| 'update'(?: \| 'preview')?(?: \| '[a-z-]+')*/.test(
      rwp
    )
  )
  check(
    'S2',
    'plus_update 帧（rid? / rev / version / installMode / state）',
    /\|\s*\{\s*t:\s*'plus_update';\s*rid\?:\s*string;\s*rev:\s*number;\s*version:\s*string;\s*installMode:\s*UpdateMode;\s*state:\s*UpdateState\s*\}/.test(
      rwp
    )
  )
  check(
    'S3',
    'plus_update_act 请求帧（rid / op）',
    /\|\s*\{\s*t:\s*'plus_update_act';\s*rid:\s*string;\s*op:\s*PlusUpdateOp\s*\}/.test(rwp)
  )
  check(
    'S4',
    'plus_update_act_result 回执帧（rid / result）',
    /\|\s*\{\s*t:\s*'plus_update_act_result';\s*rid:\s*string;\s*result:\s*PlusUpdateActResult\s*\}/.test(rwp)
  )
  check(
    'S5',
    'PlusUpdateOp 三值、PlusUpdateActResult 错误码（bad-op / invalid / busy / unsupported / error）',
    /export type PlusUpdateOp = 'check' \| 'download' \| 'install'/.test(rwp) &&
      /export type PlusUpdateActResult =\s*\|\s*\{ ok: true \}\s*\|\s*\{ ok: false; error: 'bad-op' \| 'invalid' \| 'busy' \| 'unsupported' \| 'error'; message\?: string \}/.test(
        rwp
      )
  )
  check(
    'S6',
    'caps 的 features 含 update',
    /features:\s*\['board',\s*'board-write',\s*'members',\s*'requests',\s*'models',\s*'display',\s*'update'(?:,\s*'preview')?(?:,\s*'[a-z-]+')*\]/.test(ad)
  )
  check(
    'S7a',
    'adapter：new UpdateFeed(() => this.feedBroadcast())',
    /new UpdateFeed\(\(\) => this\.feedBroadcast\(\)\)/.test(ad)
  )
  check(
    'S7b',
    'adapter：onUpdateState(() => this.updateFeed.schedule())',
    /onUpdateState\(\(\) => this\.updateFeed\.schedule\(\)\)/.test(ad)
  )
  check(
    'S7c',
    'adapter：快照里 updateFeed.snapshotTo 只调一次（hello / refresh 共用 pushPlusSnapshot）',
    (ad.match(/this\.updateFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/g) || []).length === 1
  )
  check(
    'S7d',
    'adapter：plus_update_act 交给 handlePlusUpdateAct((f) => conn.send(f), f.rid, f.op)',
    /case 'plus_update_act':\s*\n\s*return handlePlusUpdateAct\(\(f\) => conn\.send\(f\), f\.rid, f\.op\)/.test(ad)
  )
  check('S7e', 'adapter：stop() 里 updateFeed.stop()', /this\.updateFeed\.stop\(\)/.test(ad))
  const authAt = ad.indexOf('if (!did) return conn.close()')
  const caseAt = ad.indexOf("case 'plus_update_act':")
  check('S8', 'plus_update_act 分派在已认证连接检查之后', authAt > 0 && caseAt > authAt, `auth=${authAt} case=${caseAt}`)
}

/* ── F：UpdateFeed（真 DeltaFeed） ───────────────────────────────────────────── */

async function feedTests() {
  const { mod, C } = fresh({ packaged: true, installedByNsis: true })
  const U = mod.update
  const deltas = []
  const feed = new U.UpdateFeed(() => (f) => deltas.push(f))

  /* 快照：带 rid / 不带 rid / rev 递增 */
  const out1 = []
  feed.snapshotTo((f) => out1.push(f), 'rid-1')
  const out2 = []
  feed.snapshotTo((f) => out2.push(f))
  const f1 = out1[0]
  const keys = f1 ? Object.keys(f1).sort() : []
  check(
    'F1',
    '快照帧形状：t=plus_update 且含 rid / rev / version / installMode / state，值与 updateSnapshot 一致',
    !!f1 &&
      f1.t === 'plus_update' &&
      JSON.stringify(keys) === JSON.stringify(['installMode', 'rev', 'rid', 'state', 't', 'version']) &&
      f1.rid === 'rid-1' &&
      f1.rev === 1 &&
      f1.version === '0.1.18' &&
      f1.installMode === 'auto' &&
      f1.state.phase === 'idle',
    JSON.stringify(f1)
  )
  const f2 = out2[0]
  check('F2', '不带 rid 的快照没有 rid 字段', !!f2 && !('rid' in f2), JSON.stringify(f2 && Object.keys(f2)))
  check('F3', '两次快照 rev 递增（1 → 2）', out1[0]?.rev === 1 && out2[0]?.rev === 2, `${out1[0]?.rev} → ${out2[0]?.rev}`)

  /* 状态变化 → 去抖后推一帧增量（不带 rid、rev 递增） */
  mod.updater.onUpdateState(() => feed.schedule())
  const all = []
  const send = (f) => all.push(f)
  const replyOf = (rid) => all.find((f) => f.t === 'plus_update_act_result' && f.rid === rid)

  U.handlePlusUpdateAct(send, 'f-check', 'check')
  await waitFor(() => replyOf('f-check'))
  await wait(360)
  const d1 = deltas[0]
  check(
    'F4',
    '状态变化（idle → available）后推 1 帧增量：不带 rid、rev 递增（3）、state 为最新',
    deltas.length === 1 &&
      !!d1 &&
      d1.t === 'plus_update' &&
      !('rid' in d1) &&
      d1.rev === 3 &&
      d1.version === '0.1.18' &&
      d1.installMode === 'auto' &&
      d1.state.phase === 'available',
    JSON.stringify(d1)
  )
  check('F4b', '增量帧 rev 单调递增（快照 2 → 增量 3）', out2[0].rev === 2 && d1 && d1.rev === 3, `${out2[0].rev} → ${d1 && d1.rev}`)

  /* 同状态重复 schedule → 不发多余增量 */
  feed.schedule()
  await wait(360)
  check('F5', '同状态重复 schedule 不发多余增量', deltas.length === 1, `帧数=${deltas.length}`)

  /* percent 变化产生一帧；同 percent 不再发 */
  const gate = deferred()
  C.downloadGate = gate.promise
  U.handlePlusUpdateAct(send, 'f-dl', 'download')
  await waitFor(() => replyOf('f-dl'))
  await wait(360)
  check(
    'F6a',
    '进入 downloading（percent 0）推一帧（rev 4）',
    deltas.length === 2 && deltas[1].rev === 4 && deltas[1].state.phase === 'downloading' && deltas[1].state.percent === 0,
    JSON.stringify(deltas[1])
  )
  C.autoUpdater.emit('download-progress', { percent: 42.6 })
  await wait(360)
  check(
    'F6b',
    'state.percent 变化（0 → 42）产生一帧（rev 5）',
    deltas.length === 3 && deltas[2].rev === 5 && deltas[2].state.percent === 42,
    JSON.stringify(deltas[2] && deltas[2].state)
  )
  C.autoUpdater.emit('download-progress', { percent: 42.9 })
  await wait(360)
  check('F7', 'percent 向下取整后没变（42 → 42）不再发帧', deltas.length === 3, `帧数=${deltas.length}`)

  gate.resolve()
  await waitFor(() => mod.updater.updateSnapshot().state.phase === 'downloaded')
  await wait(360)
  check(
    'F8a',
    '下载完成（downloaded）再推一帧（rev 6）',
    deltas.length === 4 && deltas[3].rev === 6 && deltas[3].state.phase === 'downloaded',
    JSON.stringify(deltas[3] && deltas[3].state)
  )
  feed.schedule()
  await wait(360)
  check('F8b', '状态没变时再 schedule 不发帧', deltas.length === 4, `帧数=${deltas.length}`)
  feed.stop()

  /* 无连接（broadcast 返回 null）：不发帧、不动基线、不耗 rev */
  {
    const { mod: m2 } = fresh()
    let sendFn = null
    const got = []
    const feed2 = new m2.update.UpdateFeed(() => sendFn)
    feed2.snapshotTo((f) => got.push(f))
    m2.updater.onUpdateState(() => feed2.schedule())
    m2.update.handlePlusUpdateAct((f) => f, 'n1', 'check')
    await wait(360)
    check('F9a', '无连接时不发增量（广播 null）', got.length === 1, `帧数=${got.length}`)
    sendFn = (f) => got.push(f)
    feed2.schedule()
    await wait(360)
    check(
      'F9b',
      '无连接那次的 rev 没被消耗：恢复连接后增量 rev 仍为 2（1 → 2）',
      got.length === 2 && got[1].t === 'plus_update' && got[1].rev === 2 && !('rid' in got[1]),
      JSON.stringify(got[1] && { rev: got[1].rev, phase: got[1].state && got[1].state.phase })
    )
    feed2.stop()
  }
}

/* ── G：handlePlusUpdateAct + 真 updater ───────────────────────────────────── */

async function actTests() {
  /* G1..G4：manual 安装方式（app.isPackaged=false） */
  {
    const { mod, C } = fresh()
    const U = mod.update
    const all = []
    const send = (f) => all.push(f)
    const replyOf = (rid) => all.find((f) => f.t === 'plus_update_act_result' && f.rid === rid)
    const snap = () => mod.updater.updateSnapshot()

    U.handlePlusUpdateAct(send, 'c1', 'check')
    await waitFor(() => replyOf('c1'))
    check(
      'G0',
      'manual 下 check 被受理：ok、state=available、installMode=manual',
      replyOf('c1')?.result?.ok === true && snap().state.phase === 'available' && snap().installMode === 'manual',
      JSON.stringify({ r: replyOf('c1')?.result, phase: snap().state.phase, mode: snap().installMode })
    )

    U.handlePlusUpdateAct(send, 'c2', 'download')
    await waitFor(() => replyOf('c2'))
    check(
      'G1a',
      'manual 下 download → ok:false / unsupported',
      replyOf('c2')?.result?.ok === false && replyOf('c2').result.error === 'unsupported',
      JSON.stringify(replyOf('c2')?.result)
    )
    check('G1b', 'manual 下 download 不触发底层（shell.openExternal 0 次）', C.openCalls.length === 0, `openCalls=${C.openCalls.length}`)
    check('G1c', 'manual 下 download 不改状态（仍 available）', snap().state.phase === 'available', snap().state.phase)

    U.handlePlusUpdateAct(send, 'c3', 'install')
    await waitFor(() => replyOf('c3'))
    check(
      'G2a',
      '非 downloaded 下 install → ok:false / busy',
      replyOf('c3')?.result?.ok === false && replyOf('c3').result.error === 'busy',
      JSON.stringify(replyOf('c3')?.result)
    )
    await wait(360)
    check('G2b', '非 downloaded 下 install 不触发底层（quitAndInstall 0 次）', C.quitCalls.length === 0, `quitCalls=${C.quitCalls.length}`)

    U.handlePlusUpdateAct(send, 'c4', 'reboot')
    await waitFor(() => replyOf('c4'))
    check('G3', '未知 op → ok:false / bad-op', replyOf('c4')?.result?.ok === false && replyOf('c4').result.error === 'bad-op', JSON.stringify(replyOf('c4')?.result))

    /* 缺 rid / 空串 / 非字符串 → 现有 err 帧，不发回执也不触发底层 */
    const badRids = [undefined, '', 42, null]
    const g4 = []
    const httpBefore = C.httpCalls.length
    for (const bad of badRids) {
      const out = []
      U.handlePlusUpdateAct((f) => out.push(f), bad, 'check')
      g4.push({ bad, out })
    }
    const ok4 = g4.every(
      (x) =>
        x.out.length === 1 &&
        x.out[0].t === 'err' &&
        x.out[0].code === 'bad_request' &&
        !x.out.some((f) => f.t === 'plus_update_act_result')
    )
    check('G4a', '缺 rid / 空串 / 非字符串 → 回现有 err 帧（bad_request），不发回执', ok4, JSON.stringify(g4.map((x) => x.out.map((f) => f.t))))
    check('G4b', '缺 rid 时不触发底层（httpFetch 不增加）', C.httpCalls.length === httpBefore, `${httpBefore} → ${C.httpCalls.length}`)
  }

  /* G5 / G6：checking 阶段（httpFetch 挂起，检查正在跑） */
  {
    const gate = deferred()
    const { mod, C } = fresh({ httpGate: gate.promise })
    const U = mod.update
    const all = []
    const send = (f) => all.push(f)
    const replyOf = (rid) => all.find((f) => f.t === 'plus_update_act_result' && f.rid === rid)
    const snap = () => mod.updater.updateSnapshot()

    U.handlePlusUpdateAct(send, 'k1', 'check')
    await waitFor(() => C.httpCalls.length === 1)
    check(
      'G5a',
      'idle 下 check 受理：state=checking 且 httpFetch 1 次',
      snap().state.phase === 'checking' && C.httpCalls.length === 1,
      JSON.stringify({ phase: snap().state.phase, http: C.httpCalls.length })
    )

    U.handlePlusUpdateAct(send, 'k2', 'check')
    await waitFor(() => replyOf('k2'))
    check(
      'G5b',
      'checking 下 check → ok:false / busy',
      replyOf('k2')?.result?.ok === false && replyOf('k2').result.error === 'busy',
      JSON.stringify(replyOf('k2')?.result)
    )
    check('G5c', 'checking 下 check 不触发底层（httpFetch 仍 1 次）', C.httpCalls.length === 1, `httpCalls=${C.httpCalls.length}`)

    U.handlePlusUpdateAct(send, 'k3', 'install')
    await waitFor(() => replyOf('k3'))
    check(
      'G6a',
      'checking 下 install → ok:false / busy',
      replyOf('k3')?.result?.ok === false && replyOf('k3').result.error === 'busy',
      JSON.stringify(replyOf('k3')?.result)
    )
    await wait(360)
    check('G6b', 'checking 下 install 不触发底层（quitAndInstall 0 次）', C.quitCalls.length === 0, `quitCalls=${C.quitCalls.length}`)

    gate.resolve()
    await waitFor(() => replyOf('k1'))
    check('G6c', '挂起的 check 放行后回执 ok、state=available', replyOf('k1')?.result?.ok === true && snap().state.phase === 'available', JSON.stringify({ r: replyOf('k1')?.result, phase: snap().state.phase }))
  }

  /* G7 / G8：auto 安装方式，合法 phase 下 install 恰好触发一次 */
  {
    const { mod, C } = fresh({ packaged: true, installedByNsis: true })
    const U = mod.update
    const all = []
    const send = (f) => all.push(f)
    const replyOf = (rid) => all.find((f) => f.t === 'plus_update_act_result' && f.rid === rid)
    const snap = () => mod.updater.updateSnapshot()

    U.handlePlusUpdateAct(send, 'd1', 'check')
    await waitFor(() => replyOf('d1'))
    check(
      'G8a',
      'auto 下 check → ok，state=available（mode=auto、file=setup.exe）',
      replyOf('d1')?.result?.ok === true &&
        snap().state.phase === 'available' &&
        snap().state.mode === 'auto' &&
        snap().state.file === 'DevaPlus-9.9.9-setup.exe',
      JSON.stringify(snap().state)
    )

    U.handlePlusUpdateAct(send, 'd2', 'download')
    await waitFor(() => replyOf('d2'))
    await waitFor(() => snap().state.phase === 'downloaded')
    check(
      'G8b',
      'auto 下 download → ok 且 state 走到 downloaded（electron-updater 被调 1 次）',
      replyOf('d2')?.result?.ok === true && snap().state.phase === 'downloaded' && C.updChecks === 1,
      JSON.stringify({ r: replyOf('d2')?.result, phase: snap().state.phase, updChecks: C.updChecks })
    )

    const t0 = Date.now()
    U.handlePlusUpdateAct(send, 'd3', 'install')
    const r3 = replyOf('d3')
    check('G8c', 'downloaded 下 install：回执 ok 先发（调用当时已收到）', !!r3 && r3.result.ok === true, JSON.stringify(r3 && r3.result))
    check('G8d', '收到回执的时刻 quitAndInstall 调用次数为 0（尚未触发）', C.quitCalls.length === 0, `quitCalls=${C.quitCalls.length}`)
    await wait(120)
    check('G8e', '120ms 时还没触发（不是立刻调用）', C.quitCalls.length === 0, `quitCalls=${C.quitCalls.length}`)
    await wait(280)
    check(
      'G8f',
      '约 300ms 后恰好触发一次 quitAndInstall(true, true)',
      C.quitCalls.length === 1 && C.quitCalls[0].args[0] === true && C.quitCalls[0].args[1] === true,
      JSON.stringify(C.quitCalls.map((x) => x.args))
    )
    const dt = C.quitCalls.length ? C.quitCalls[0].at - t0 : -1
    check('G8g', '触发时刻距发起约 300ms（250ms ≤ dt ≤ 900ms）', dt >= 250 && dt <= 900, `dt=${dt}ms`)
    check(
      'G8h',
      'install 前先等 settleActiveTurns(3000) 收尾',
      C.settleCalls.length === 1 && C.settleCalls[0] === 3000,
      JSON.stringify(C.settleCalls)
    )

    const httpBefore = C.httpCalls.length
    U.handlePlusUpdateAct(send, 'd4', 'check')
    await waitFor(() => replyOf('d4'))
    check(
      'G7a',
      'downloaded 下 check → ok:false / busy',
      replyOf('d4')?.result?.ok === false && replyOf('d4').result.error === 'busy',
      JSON.stringify(replyOf('d4')?.result)
    )
    check('G7b', 'downloaded 下 check 不触发底层（httpFetch 不增加）', C.httpCalls.length === httpBefore, `${httpBefore} → ${C.httpCalls.length}`)
  }
}

/* ── M：手机端 RealPlusClient ───────────────────────────────────────────────── */

async function mobileTests() {
  const { mod } = fresh()
  const Client = mod.plusReal.RealPlusClient
  const V = mod.rwp.PLUS_PROTOCOL_VERSION
  const t = mod.strings.t
  const BASE = ['board', 'board-write', 'members', 'requests', 'models', 'display']
  const RELEASE = { version: '9.9.9', pageUrl: 'https://github.com/luceln/deva/releases/tag/v9.9.9' }

  const mkClient = () => {
    const client = new Client()
    const sent = []
    client.setSender((f) => {
      sent.push(f)
      return true
    })
    return { client, sent }
  }
  const caps = (client, features) => client.handleFrame({ t: 'plus_caps', v: V, features })
  const lastAct = (sent, skip = []) => sent.find((f) => f.t === 'plus_update_act' && !skip.includes(f.rid))

  {
    const { client, sent } = mkClient()

    caps(client, BASE)
    const s1 = client.getPlus()
    check(
      'M1',
      'caps 无 update 能力（旧电脑端）→ 手机端不出现 update 源',
      !!s1 && s1.update === undefined && !('update' in s1),
      JSON.stringify(s1 ? Object.keys(s1) : null)
    )

    caps(client, [...BASE, 'update'])
    const s2 = client.getPlus()
    check(
      'M2',
      'caps 含 update → 出现 update 源（version 空串 / installMode manual / state idle / 三个 act）',
      !!s2 &&
        !!s2.update &&
        s2.update.version === '' &&
        s2.update.installMode === 'manual' &&
        s2.update.state.phase === 'idle' &&
        ['check', 'download', 'install'].every((k) => typeof s2.update.act[k] === 'function'),
      JSON.stringify(s2 && s2.update && { v: s2.update.version, m: s2.update.installMode, p: s2.update.state.phase })
    )

    client.handleFrame({ t: 'plus_update', rev: 1, version: '0.1.18', installMode: 'auto', state: { phase: 'downloaded', release: RELEASE } })
    const s3 = client.getPlus()
    check(
      'M3',
      'plus_update 快照 → version / installMode / state 更新',
      s3.update.version === '0.1.18' && s3.update.installMode === 'auto' && s3.update.state.phase === 'downloaded',
      JSON.stringify({ v: s3.update.version, m: s3.update.installMode, p: s3.update.state.phase })
    )

    client.handleFrame({ t: 'plus_update', rev: 1, version: '0.0.1', installMode: 'auto', state: { phase: 'latest' } })
    client.handleFrame({ t: 'plus_update', rev: 0, version: '0.0.2', installMode: 'auto', state: { phase: 'latest' } })
    const s4 = client.getPlus()
    check(
      'M4a',
      'rev 相同 / 更小的 plus_update 被丢弃（客户端只认更大的 rev）',
      s4.update.version === '0.1.18' && s4.update.state.phase === 'downloaded',
      JSON.stringify({ v: s4.update.version, p: s4.update.state.phase })
    )
    client.handleFrame({ t: 'plus_update', rev: 2, version: '0.1.18', installMode: 'auto', state: { phase: 'latest' } })
    check('M4b', 'rev 更大的增量被应用', client.getPlus().update.state.phase === 'latest', client.getPlus().update.state.phase)

    const badFrames = [
      { t: 'plus_update', rev: 3, version: '', installMode: 'auto', state: { phase: 'latest' } },
      { t: 'plus_update', rev: 4, version: '0.1.18', installMode: 'weird', state: { phase: 'latest' } },
      { t: 'plus_update', rev: 5, version: '0.1.18', installMode: 'auto', state: { phase: 'downloading', release: RELEASE, percent: 'x' } },
      { t: 'plus_update', rev: 6, version: '0.1.18', installMode: 'auto', state: { phase: 'nope' } }
    ]
    for (const f of badFrames) client.handleFrame(f)
    const s6 = client.getPlus()
    check(
      'M5',
      '版本空 / 非法 installMode / 非法 state 的帧全被丢弃（含 downloading 的非数字 percent）',
      s6.update.version === '0.1.18' && s6.update.installMode === 'auto' && s6.update.state.phase === 'latest',
      JSON.stringify({ v: s6.update.version, m: s6.update.installMode, p: s6.update.state.phase })
    )

    /* act：发帧 + 回执 */
    const p1 = client.getPlus().update.act.check()
    await wait(0)
    const f1 = lastAct(sent)
    check('M6a', 'act.check() 发 plus_update_act（rid 形如 pu_*、op=check）', !!f1 && /^pu_/.test(f1.rid) && f1.op === 'check', JSON.stringify(f1))
    client.handleFrame({ t: 'plus_update_act_result', rid: f1.rid, result: { ok: true } })
    const r1 = await p1
    check('M6b', 'ok 回执 → act 结果 {ok:true}', r1.ok === true, JSON.stringify(r1))

    const p2 = client.getPlus().update.act.download()
    await wait(0)
    const f2 = lastAct(sent, [f1.rid])
    check('M6c', 'act.download() 发 op=download 的帧', !!f2 && f2.op === 'download', JSON.stringify(f2))
    client.handleFrame({ t: 'plus_update_act_result', rid: f2.rid, result: { ok: false, error: 'unsupported', message: '请在电脑上操作' } })
    const r2 = await p2
    check('M7a', '失败回执带 message → 用电脑端原文', r2.ok === false && r2.message === '请在电脑上操作', JSON.stringify(r2))

    const p3 = client.getPlus().update.act.install()
    await wait(0)
    const f3 = lastAct(sent, [f1.rid, f2.rid])
    check('M6d', 'act.install() 发 op=install 的帧', !!f3 && f3.op === 'install', JSON.stringify(f3))
    client.handleFrame({ t: 'plus_update_act_result', rid: f3.rid, result: { ok: false, error: 'busy' } })
    const r3 = await p3
    check('M7b', '失败回执无 message → busy 用「无法完成更新」', r3.ok === false && r3.message === t('updFailed'), JSON.stringify(r3))

    const p4 = client.getPlus().update.act.download()
    await wait(0)
    const f4 = lastAct(sent, [f1.rid, f2.rid, f3.rid])
    client.handleFrame({ t: 'plus_update_act_result', rid: f4.rid, result: { ok: false, error: 'unsupported' } })
    const r4 = await p4
    check('M7c', '失败回执无 message → unsupported 用「不支持远程安装」', r4.ok === false && r4.message === t('updManual'), JSON.stringify(r4))

    /* 20s 超时 */
    timers.clear()
    const p5 = client.getPlus().update.act.check()
    await wait(0)
    const f5 = lastAct(sent, [f1.rid, f2.rid, f3.rid, f4.rid])
    const pendingTimers = [...timers.values()]
    const entry = pendingTimers.find((e) => e.ms === 20000)
    check('M8a', 'act 超时定时器 20000ms', !!entry, `ms=${pendingTimers.map((e) => e.ms).join(',') || '无'}`)
    for (const e of pendingTimers) e.fn()
    const r5 = await Promise.race([p5, wait(500).then(() => ({ ok: null, message: 'TIMEOUT' }))])
    check('M8b', '20s 无回执 → {ok:false, message=updTimeout}', r5.ok === false && r5.message === t('updTimeout'), JSON.stringify(r5))
    let threw = false
    try {
      client.handleFrame({ t: 'plus_update_act_result', rid: f5.rid, result: { ok: true } })
    } catch {
      threw = true
    }
    check('M8c', '超时后的迟到回执被忽略（不抛错、不重复收口）', !threw)
  }

  /* M9：还没收到 update 快照 → act 不发帧，直接失败 */
  {
    const { client, sent } = mkClient()
    caps(client, [...BASE, 'update'])
    const r = await client.getPlus().update.act.check()
    check(
      'M9',
      '未收到 update 快照前 act → 不发送并回「连接已断开」',
      r.ok === false && r.message === t('plusActDisconnected') && sent.filter((f) => f.t === 'plus_update_act').length === 0,
      JSON.stringify(r)
    )
  }

  /* M10：caps 撤销 update 能力 → update 源消失、在途 act 以只读失败 */
  {
    const { client } = mkClient()
    caps(client, [...BASE, 'update'])
    client.handleFrame({ t: 'plus_update', rev: 1, version: '0.1.18', installMode: 'auto', state: { phase: 'latest' } })
    const pending = client.getPlus().update.act.check()
    await wait(0)
    caps(client, BASE)
    const r = await pending
    const s = client.getPlus()
    check('M10a', 'caps 撤销 update 后 source.update 消失', !!s && s.update === undefined, JSON.stringify(s ? Object.keys(s) : null))
    check('M10b', '在途 update act 以「只读」失败收口', r.ok === false && r.message === t('plusReadOnly'), JSON.stringify(r))
  }

  /* M11：reset() 清空 */
  {
    const { client } = mkClient()
    caps(client, [...BASE, 'update'])
    client.handleFrame({ t: 'plus_update', rev: 1, version: '0.1.18', installMode: 'auto', state: { phase: 'latest' } })
    check('M11a', 'reset 前 source.update 有值', client.getPlus().update.version === '0.1.18', client.getPlus().update.version)
    client.reset()
    check('M11b', 'reset() 后 source 清空（getPlus() === undefined）', client.getPlus() === undefined)
    caps(client, [...BASE, 'update'])
    const s8 = client.getPlus()
    check(
      'M11c',
      'reset 后重新 caps：update 回到初始（version 空串 / manual / idle），旧快照不残留',
      !!s8 && !!s8.update && s8.update.version === '' && s8.update.installMode === 'manual' && s8.update.state.phase === 'idle',
      JSON.stringify(s8 && s8.update && { v: s8.update.version, m: s8.update.installMode, p: s8.update.state.phase })
    )
    client.handleFrame({ t: 'plus_update', rev: 1, version: '0.2.0', installMode: 'manual', state: { phase: 'idle' } })
    check('M11d', 'reset 后 rev 归零（rev 1 的快照可再次应用）', client.getPlus().update.version === '0.2.0', client.getPlus().update.version)
  }
}

/* ── 主入口 ──────────────────────────────────────────────────────────────── */

const BREAK_WANT = {
  'no-install-guard': ['G2a', 'G6a'],
  'no-unsupported-guard': ['G1a', 'G1b'],
  'no-rid-check': ['G4a'],
  'delta-always': ['F5'],
  'rev-frozen': ['F4'],
  'snapshot-no-rid': ['F1'],
  'install-instant': ['G8g'],
  'mobile-ungated': ['M1'],
  'no-timeout': ['M8a']
}

async function main() {
  await build()

  console.log('=== S 协议与接线（静态） ===')
  statics()

  console.log('\n=== F UpdateFeed 快照 / 增量 ===')
  await feedTests()

  console.log('\n=== G handlePlusUpdateAct + 真 updater ===')
  await actTests()

  console.log('\n=== M 手机端 RealPlusClient ===')
  await mobileTests()

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)

  if (!BREAK) {
    process.exit(fail > 0 ? 1 : 0)
  }

  const want = BREAK_WANT[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAK_WANT).join(' / ')}）`)
    process.exit(1)
  }
  const red = new Set(results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 ? 1 : 0)
}

main()
  .catch((e) => {
    console.error('判据崩了：', e && e.stack ? e.stack : e)
    process.exitCode = 1
  })

/* process.exit 会跳过 finally，临时 bundle 与平台还原放到 exit 钩子里（同步执行）。 */
process.on('exit', () => {
  try {
    if (BUNDLE) fs.unlinkSync(BUNDLE)
  } catch {
    /* ignore */
  }
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
})

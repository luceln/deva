#!/usr/bin/env node
/**
 * #196 判据：主进程运行日志（按天落盘 + 脱敏 + 导出）。
 *
 * ## 判什么
 *
 *   S  静态（剥注释）：按天文件名常量、同步追加、清理只认 `app-*.log*`、console 桥接的先后顺序、
 *      crash-log 与 app-log 共用 `log-format`（不各写一份）、导出走 `ZipWriter`、preload 的 `logs` 命名空间
 *   R  运行时（真源码 esbuild 打包，临时 userData）：
 *      R1 bind 前攒队列、bind 后补写
 *      R2 文件名 `app-YYYY-MM-DD.log`、行格式 `[ISO] [WARN] [来源] 正文`
 *      R3 多次写入是追加
 *      R4 写盘前脱敏（落盘即干净）
 *      R5 `redact` 单条规则（sk- / Bearer / Authorization / x-api-key / URL 查询串 / 用户目录 / 邮箱）
 *      R6 单文件 10MB 轮转成 `.1`
 *      R7 同一 (来源, 消息) 1 秒内只记一条，窗口结束后补一条合并计数
 *      R8 14 天清理只删 `app-*.log*`，不动 `main-crash.log`
 *      R9 跨日首次写入触发清理
 *      R10 `logs:write` 通道（warn/error/info 写入；空消息与未知级别拒）
 *      R11 `logs:export` 打包近 3 天 + `main-crash.log*`，zip 内容过 `redact`，不留 `.part`
 *      R12 默认文件名 `devaplus-logs-YYYY-MM-DD.zip` 与 zip 过滤器
 *      R13 取消导出 → `code: 'cancel-discard'`；没有日志文件 → 失败文案且不带 `code`、不留 `.part`
 *
 * 用法：
 *   node .deva/qa/check-app-log.cjs
 *   node .deva/qa/check-app-log.cjs --break=no-redact      # 其它见 BREAKS（含 no-cancel-code / empty-has-code）
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { QA, REPO, SRC, SVC } = H
const OUT = path.join(QA, 'dist', 'qa-195')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

const appLogSrc = stripComments(fs.readFileSync(path.join(SVC, 'app-log.ts'), 'utf8'))
const logsIpcSrc = stripComments(fs.readFileSync(path.join(SVC, 'logs-ipc.ts'), 'utf8'))
const crashSrc = stripComments(fs.readFileSync(path.join(SVC, 'crash-log.ts'), 'utf8'))
const indexSrc = stripComments(fs.readFileSync(path.join(SRC, 'main', 'index.ts'), 'utf8'))
const preloadSrc = stripComments(fs.readFileSync(path.join(SRC, 'preload', 'index.ts'), 'utf8'))
const preloadLogsSrc = stripComments(fs.readFileSync(path.join(SRC, 'preload', 'logs.ts'), 'utf8'))

/* ── 反向注入 ──────────────────────────────────────────────────────────────── */

const BREAKS = {
  'no-redact': {
    file: /log-redact\.ts$/,
    edits: [['export function redact(text: string): string {\n', 'export function redact(text: string): string {\n  if (text || true) return text\n']]
  },
  'no-cleanup': {
    file: /services[\\/]app-log\.ts$/,
    edits: [
      [
        'export function cleanupOldLogs(now = Date.now()): number {\n  if (!logDir) return 0\n',
        'export function cleanupOldLogs(now = Date.now()): number {\n  return 0\n  if (!logDir) return 0\n'
      ]
    ]
  },
  'no-rate-limit': {
    file: /services[\\/]app-log\.ts$/,
    edits: [['  if (hit && now < hit.windowEnd) {', '  if (false && hit && now < hit.windowEnd) {']]
  },
  'no-rotate': {
    file: /services[\\/]app-log\.ts$/,
    edits: [['    rotateIfNeeded(path, MAX_BYTES)\n', '    void path\n']]
  },
  /* 取消不再带机器可判的 code（退回只靠文案猜）→ R13 必红 */
  'no-cancel-code': {
    file: /logs-ipc\.ts$/,
    edits: [[
      "    return { ok: false, code: 'cancel-discard', message: '已取消导出' }",
      "    return { ok: false, message: '已取消导出' }"
    ]]
  },
  /* 「没有日志文件」误带 cancel-discard（界面会静默吞掉真失败）→ R13 必红 */
  'empty-has-code': {
    file: /logs-ipc\.ts$/,
    edits: [[
      "      return { ok: false, message: '近 3 天没有日志文件' }",
      "      return { ok: false, code: 'cancel-discard', message: '近 3 天没有日志文件' }"
    ]]
  }
}

const BREAK_WANT = {
  'no-redact': ['R4', 'R5'],
  'no-cleanup': ['R8', 'R9'],
  'no-rate-limit': ['R7'],
  'no-rotate': ['R6'],
  'no-cancel-code': ['R13'],
  'empty-has-code': ['R13']
}

/* ── S：静态 ─────────────────────────────────────────────────────────────── */

function staticTests() {
  const s1 = [
    /MAX_BYTES\s*=\s*10 \* 1024 \* 1024/.test(appLogSrc),
    /RETAIN_DAYS\s*=\s*14/.test(appLogSrc),
    /RATE_WINDOW_MS\s*=\s*1000/.test(appLogSrc),
    appLogSrc.includes("const FILE_PREFIX = 'app-'"),
    appLogSrc.includes("const FILE_SUFFIX = '.log'")
  ]
  check('S1', 'app-log：10MB 上限 / 14 天保留 / 1 秒限流窗口 / app- 前缀', s1.every(Boolean), JSON.stringify(s1))

  const syncOk = /appendFileSync\(/.test(appLogSrc) && !/createWriteStream\(|fs\/promises/.test(appLogSrc)
  check('S2', 'app-log 同步 appendFileSync（与 crash-log 同一理由）', syncOk)

  const cleanName = appLogSrc.includes('const m = /^app-(\\d{4}-\\d{2}-\\d{2})\\.log(?:\\.1)?$/.exec(name)')
  const cleanByList = appLogSrc.includes('for (const name of listAppLogs(logDir))') && /rmSync\(join\(logDir, name\)/.test(appLogSrc)
  const noDirWipe = !/rmSync\(\s*logDir\b/.test(appLogSrc)
  check('S3', '清理只删匹配 app-*.log(?:.1) 的文件，不整体删 logs 目录', cleanName && cleanByList && noDirWipe)

  const installAt = indexSrc.indexOf('installCrashHandlers()')
  const bridgeAt = indexSrc.indexOf('installConsoleLogBridge()')
  const readyAt = indexSrc.indexOf('app.whenReady()')
  check(
    'S4',
    'index.ts：console 桥接装在崩溃兜底之后，且早于 whenReady',
    installAt >= 0 && bridgeAt > installAt && readyAt > bridgeAt,
    `install@${installAt} bridge@${bridgeAt} ready@${readyAt}`
  )

  const bindCrashAt = indexSrc.indexOf('bindCrashLogPath()')
  const bindAppAt = indexSrc.indexOf('bindAppLogPath()')
  check(
    'S5',
    'index.ts：bindAppLogPath 在 bindCrashLogPath 之后（whenReady 内）',
    bindCrashAt >= 0 && bindAppAt > bindCrashAt && readyAt >= 0 && bindAppAt > readyAt,
    `crash@${bindCrashAt} app@${bindAppAt}`
  )
  check('S6', 'index.ts：registerLogsIpc 已接线', indexSrc.includes('registerLogsIpc(() => mainWindow)'))

  const sharedImport = crashSrc.includes("from './log-format'") && appLogSrc.includes("from './log-format'")
  const crashNoOwn = !/function safeJson/.test(crashSrc) && !/renameSync\(/.test(crashSrc) && !/statSync\(/.test(crashSrc)
  check('S7', 'crash-log 与 app-log 共用 log-format（format / safeJson / 轮转只一份）', sharedImport && crashNoOwn)

  const zipOk = logsIpcSrc.includes("import { ZipWriter } from './bundle-zip-writer'") && /ZipWriter\.create\(/.test(logsIpcSrc)
  const partOk = logsIpcSrc.includes('.part') && /rename\(part, target\)/.test(logsIpcSrc)
  check('S8', 'logs-ipc：复用 ZipWriter（不用 fflate Zip）、先写 .part 成功才 rename', zipOk && partOk)

  const chOk = logsIpcSrc.includes("ipcMain.handle('logs:write'") && logsIpcSrc.includes("ipcMain.handle('logs:export'")
  check('S9', 'logs-ipc：两个通道都注册了', chOk)

  const plOk =
    preloadSrc.includes("import { logsApi } from './logs'") &&
    preloadSrc.includes('logs: logsApi') &&
    preloadLogsSrc.includes("'logs:write'") &&
    preloadLogsSrc.includes("'logs:export'") &&
    preloadLogsSrc.includes('exportLogs')
  check('S10', 'preload：logs 命名空间挂在 window.deva 上，通道名对得上', plOk)

  const shapeSrc = fs.readFileSync(path.join(QA, 'check-preload-shape.cjs'), 'utf8')
  const shapeOk =
    shapeSrc.includes("logs: ['exportLogs', 'write']") &&
    shapeSrc.includes("'logs:write'") &&
    shapeSrc.includes("'logs:export'")
  check('S11', 'check-preload-shape 的 BASELINE / KEY_CHANNELS 已收录 logs', shapeOk)

  const bridgeFn = /console\.warn = \(\.\.\.args: unknown\[\]\): void =>/.test(appLogSrc) &&
    /console\.error = \(\.\.\.args: unknown\[\]\): void =>/.test(appLogSrc) &&
    /original\(\.\.\.args\)/.test(appLogSrc)
  check('S12', 'console 桥接仍原样输出到 stdout（dev 可见）', bridgeFn)

  /* 失败码契约：类型上有 code 可选，取消分支带 cancel-discard、「没日志」分支不带。 */
  const codeType = logsIpcSrc.includes("code?: 'cancel-discard' | 'write-failed'")
  const cancelCode = logsIpcSrc.includes("return { ok: false, code: 'cancel-discard', message: '已取消导出' }")
  const emptyNoCode = logsIpcSrc.includes("if (!files.length) {") &&
    logsIpcSrc.includes("return { ok: false, message: '近 3 天没有日志文件' }")
  /* 打包 / 落盘失败也要带 code，界面才不会把它当取消静默掉。 */
  const writeFailCode = logsIpcSrc.includes("return { ok: false, code: 'write-failed', message: `导出失败：${message}` }")
  /* 渲染层只对 cancel-discard 静默：两条判静的路径写在 `ExportLogRow.tsx` 的 `isCancel()` 一处。 */
  const rowSrc = stripComments(fs.readFileSync(path.join(SRC, 'renderer', 'src', 'redesign', 'ExportLogRow.tsx'), 'utf8'))
  const rowCancel = rowSrc.includes("if (r.code === 'cancel-discard') return true")
  /* 旧主进程兼容路径认的那句文案必须与主进程取消回执同一句，否则真失败会被误当取消吞掉。 */
  const rowMsg = rowSrc.includes("const CANCEL_MESSAGE = '已取消导出'") &&
    logsIpcSrc.includes("message: '已取消导出'")
  check(
    'S13',
    'logs:export 失败码契约：类型含 cancel-discard / write-failed，取消与写盘失败各带其 code、无日志分支不带；ExportLogRow 认 code 静默且兼容文案同一句',
    codeType && cancelCode && emptyNoCode && writeFailCode && rowCancel && rowMsg,
    JSON.stringify({ codeType, cancelCode, emptyNoCode, writeFailCode, rowCancel, rowMsg })
  )
}

/* ── 打包与加载 ─────────────────────────────────────────────────────────── */

const STUB_ELECTRON = `
const C = globalThis.__Q195__
exports.app = {
  getPath: (k) => {
    if (k === 'userData') return C.userData
    throw new Error('unexpected getPath ' + k)
  },
  whenReady: () => Promise.resolve(),
  on() {},
  once() {}
}
exports.ipcMain = { handle(ch, fn) { C.handlers[ch] = fn } }
exports.dialog = { showSaveDialog: async (...a) => C.saveDialog(...a) }
exports.BrowserWindow = class {}
exports.shell = { openExternal: () => Promise.resolve() }
`

let bundlePath = null
async function buildBundleOnce() {
  bundlePath = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as appLog from ${JSON.stringify(path.join(SVC, 'app-log.ts'))}`,
      `export * as redactMod from ${JSON.stringify(path.join(SVC, 'log-redact.ts'))}`,
      `export * as logsIpc from ${JSON.stringify(path.join(SVC, 'logs-ipc.ts'))}`
    ].join('\n'),
    stubs: { electron: STUB_ELECTRON },
    BREAK,
    BREAKS
  })
  H.onExit(() => {
    try {
      fs.unlinkSync(bundlePath)
    } catch {
      /* ignore */
    }
  })
}

/** 全新模块状态 + 指定 userData。 */
function fresh(userData) {
  delete require.cache[require.resolve(bundlePath)]
  globalThis.__Q195__ = {
    userData,
    handlers: {},
    saveDialog: async () => ({ canceled: true }),
    lastSaveOpts: null
  }
  return { mod: require(bundlePath), C: globalThis.__Q195__ }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-applog-'))
H.onExit(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

const LINE_RE = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[(INFO|WARN|ERROR)\] \[([^\]]+)\] /
const FILE_RE = /^app-\d{4}-\d{2}-\d{2}\.log$/

function withFakeNow(fixedMs, fn) {
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...a) {
      if (a.length === 0) super(fixedMs)
      else super(...a)
    }
    static now() {
      return fixedMs
    }
  }
  globalThis.Date = FakeDate
  try {
    return fn()
  } finally {
    globalThis.Date = RealDate
  }
}

/* ── R：运行时 ────────────────────────────────────────────────────────────── */

function readLines(dir, file) {
  try {
    return fs
      .readFileSync(path.join(dir, file), 'utf8')
      .split('\n')
      .filter((l) => l.trim())
  } catch {
    return []
  }
}

function todayName() {
  return globalThis.__Q195Ctl.dayFileFor()
}

function makeDir(tag) {
  const d = path.join(tmpRoot, tag)
  fs.mkdirSync(d, { recursive: true })
  return d
}

async function runtimeTests() {
  await buildBundleOnce()
  globalThis.__Q195Ctl = {}

  /* R1：bind 前先攒着，bind 后补写、顺序在前 */
  {
    const ud = makeDir('r1')
    const { mod } = fresh(ud)
    mod.appLog.logWarn('early-src', 'BEFORE-BIND')
    mod.appLog.bindAppLogPath()
    mod.appLog.logWarn('late-src', 'AFTER-BIND')
    const files = fs.readdirSync(path.join(ud, 'logs')).filter((n) => FILE_RE.test(n))
    const lines = files.length ? readLines(path.join(ud, 'logs'), files[0]) : []
    check(
      'R1',
      'bind 前的行攒在内存，bind 后补写且顺序在前',
      lines.length === 2 &&
        lines[0].includes('BEFORE-BIND') &&
        lines[1].includes('AFTER-BIND') &&
        lines[0].includes('[early-src]'),
      JSON.stringify(lines).slice(0, 160)
    )
  }

  /* R2：文件名按天 + 行格式 `[ISO] [级别] [来源] 正文` */
  {
    const ud = makeDir('r2')
    const { mod } = fresh(ud)
    globalThis.__Q195Ctl.dayFileFor = mod.appLog.dayFileFor
    mod.appLog.bindAppLogPath()
    mod.appLog.logError('console', 'something broke')
    const files = fs.readdirSync(path.join(ud, 'logs')).filter((n) => FILE_RE.test(n))
    const nameOk = files.length === 1 && files[0] === mod.appLog.dayFileFor()
    const lines = files.length ? readLines(path.join(ud, 'logs'), files[0]) : []
    check(
      'R2',
      '文件名 app-YYYY-MM-DD.log，行头 [ISO] [ERROR] [console]',
      nameOk && lines.length === 1 && LINE_RE.test(lines[0]) && lines[0].includes('[ERROR] [console] something broke'),
      lines[0] || '(无)'
    )
  }

  /* R3：追加而非覆盖 */
  {
    const ud = makeDir('r3')
    const { mod } = fresh(ud)
    mod.appLog.bindAppLogPath()
    mod.appLog.logWarn('src-a', 'FIRST-LINE')
    mod.appLog.logWarn('src-b', 'SECOND-LINE')
    const files = fs.readdirSync(path.join(ud, 'logs')).filter((n) => FILE_RE.test(n))
    const lines = files.length ? readLines(path.join(ud, 'logs'), files[0]) : []
    check(
      'R3',
      '两次写入是追加（两行都在）',
      lines.length === 2 && lines[0].includes('FIRST-LINE') && lines[1].includes('SECOND-LINE'),
      `lines=${lines.length}`
    )
  }

  /* R4：写盘前脱敏（落盘即干净） */
  {
    const ud = makeDir('r4')
    const { mod } = fresh(ud)
    mod.appLog.bindAppLogPath()
    mod.appLog.logWarn('net', 'request failed with sk-ant-api03-SECRETSECRET and Bearer tok1234567890abcdef', {
      path: 'C:\\Users\\alice\\AppData\\deva',
      url: 'https://x.test/a?token=abcdef123&x=1'
    })
    const files = fs.readdirSync(path.join(ud, 'logs')).filter((n) => FILE_RE.test(n))
    const raw = files.length ? fs.readFileSync(path.join(ud, 'logs', files[0]), 'utf8') : ''
    check(
      'R4',
      '写盘前脱敏：密钥 / Bearer / 用户目录 / URL 查询串都不落盘',
      raw &&
        !raw.includes('SECRETSECRET') &&
        !raw.includes('tok1234567890abcdef') &&
        !raw.includes('alice') &&
        !raw.includes('abcdef123') &&
        raw.includes('sk-***') &&
        raw.includes('Bearer ***') &&
        raw.includes('~'),
      raw.replace(/\n/g, ' | ').slice(0, 200)
    )
  }

  /* R5：redact 单条规则 */
  {
    const ud = makeDir('r5')
    const { mod } = fresh(ud)
    const R = mod.redactMod.redact
    const cases = [
      ['sk-key', 'key sk-proj-ABCDEF123456 end', 'sk-***', 'ABCDEF123456'],
      ['bearer', 'use Bearer abcdef1234567890', 'Bearer ***', 'abcdef1234567890'],
      ['authorization', 'Authorization: Bearer zzzz9999', 'Authorization: ***', 'zzzz9999'],
      ['x-api-key', 'x-api-key: hunter2secret', 'x-api-key: ***', 'hunter2secret'],
      ['url-query', 'https://a.test/?token=abc123&key=kk', 'token=***', 'abc123'],
      ['win-path', 'C:\\Users\\bob\\deva\\x.log', '~\\deva', 'bob'],
      ['home-path', '/home/carol/.deva/x', '~/.deva', 'carol'],
      ['email', 'mail bob@example.com now', '***@***', 'bob@example.com']
    ]
    const fails = cases.filter(([, input, wantHit, mustNot]) => {
      const out = R(input)
      return !out.includes(wantHit) || out.includes(mustNot)
    })
    check(
      'R5',
      'redact 覆盖 sk- / Bearer / Authorization / x-api-key / 查询串 / 两种用户目录 / 邮箱',
      fails.length === 0,
      fails.length ? fails.map((c) => c[0]).join(',') : `${cases.length} 条全过`
    )
  }

  /* R6：单文件 10MB 上限，超了轮转成 .1 */
  {
    const ud = makeDir('r6')
    const { mod } = fresh(ud)
    mod.appLog.bindAppLogPath()
    const dir = path.join(ud, 'logs')
    const name = mod.appLog.dayFileFor()
    fs.writeFileSync(path.join(dir, name), 'x'.repeat(10 * 1024 * 1024 + 16), 'utf8')
    mod.appLog.logWarn('rot-src', 'AFTER-ROTATE')
    const hasOne = fs.existsSync(`${path.join(dir, name)}.1`)
    const newSize = fs.existsSync(path.join(dir, name)) ? fs.statSync(path.join(dir, name)).size : -1
    check(
      'R6',
      '写满 10MB 后轮转成 .1、新文件从头写',
      hasOne && newSize > 0 && newSize < 1024,
      `one=${hasOne} newSize=${newSize}`
    )
  }

  /* R7：限流（1 秒窗口内同一来源同一消息只记一条；窗口结束后补合并计数） */
  {
    const ud = makeDir('r7')
    const { mod } = fresh(ud)
    mod.appLog.bindAppLogPath()
    for (let i = 0; i < 5; i++) mod.appLog.logWarn('hub', 'reconnect failed')
    const dir = path.join(ud, 'logs')
    const first = readLines(dir, mod.appLog.dayFileFor())
    await H.wait(1300)
    const after = readLines(dir, mod.appLog.dayFileFor())
    check(
      'R7',
      '1 秒内 5 条相同日志只写 1 条，窗口结束后补一条「同类日志 4 次合并未记」',
      first.length === 1 &&
        after.length === 2 &&
        after[1].includes('同类日志 4 次合并未记') &&
        after[1].includes('reconnect failed'),
      `first=${first.length} after=${after.length} :: ${after[1] || '(无)'}`
    )
  }

  /* R8：14 天清理只删 app-*.log*，不动 main-crash.log */
  {
    const ud = makeDir('r8')
    const dir = path.join(ud, 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const day = (n) => {
      const d = new Date(Date.now() - n * 24 * 3600 * 1000)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    fs.writeFileSync(path.join(dir, `app-${day(20)}.log`), 'old\n')
    fs.writeFileSync(path.join(dir, `app-${day(20)}.log.1`), 'old\n')
    fs.writeFileSync(path.join(dir, `app-${day(2)}.log`), 'recent\n')
    fs.writeFileSync(path.join(dir, 'main-crash.log'), 'crash\n')
    fs.writeFileSync(path.join(dir, 'other.txt'), 'x\n')
    const { mod } = fresh(ud)
    mod.appLog.bindAppLogPath()
    const names = fs.readdirSync(dir).sort()
    check(
      'R8',
      '清理 14 天前的 app-*.log*，保留近的与 main-crash.log、非日志文件',
      !names.some((n) => n.includes(day(20))) &&
        names.includes(`app-${day(2)}.log`) &&
        names.includes('main-crash.log') &&
        names.includes('other.txt'),
      names.join(',')
    )
  }

  /* R9：跨日首次写入触发清理 */
  {
    const ud = makeDir('r9')
    const { mod } = fresh(ud)
    const dir = path.join(ud, 'logs')
    const dayStr = (ms) => {
      const d = new Date(ms)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    const nowMs = Date.parse('2026-06-15T12:00:00')
    withFakeNow(nowMs, () => {
      mod.appLog.bindAppLogPath()
      mod.appLog.logWarn('d1', 'day-one')
      // 15 天前（相对明天）的一个旧文件：今天的清理不会删它，跨日后会
    })
    const oldName = `app-${dayStr(nowMs + 24 * 3600 * 1000 - 15 * 24 * 3600 * 1000)}.log`
    fs.writeFileSync(path.join(dir, oldName), 'stale\n')
    withFakeNow(nowMs + 24 * 3600 * 1000, () => {
      mod.appLog.logWarn('d2', 'day-two')
    })
    const names = fs.readdirSync(dir)
    check(
      'R9',
      '跨日首次写入触发一次清理（昨天之后变旧的 app-*.log 被删）',
      !names.includes(oldName) && names.includes('app-2026-06-16.log'),
      names.sort().join(',')
    )
  }

  /* R10：logs:write 通道 */
  {
    const ud = makeDir('r10')
    const { mod, C } = fresh(ud)
    mod.appLog.bindAppLogPath()
    mod.logsIpc.registerLogsIpc(() => null)
    const w = C.handlers['logs:write']
    const r1 = w(null, { level: 'warn', message: 'renderer warn', source: 'renderer' })
    const r2 = w(null, { level: 'error', message: 'renderer error', source: 'renderer' })
    const r3 = w(null, { level: 'info', message: 'renderer info' })
    const r4 = w(null, { level: 'warn', message: '   ' })
    const r5 = w(null, { level: 'trace', message: 'x' })
    const lines = readLines(path.join(ud, 'logs'), mod.appLog.dayFileFor())
    check(
      'R10',
      'logs:write：warn/error/info 入同一文件；空消息与未知级别拒（ok=false）',
      r1.ok === true &&
        r2.ok === true &&
        r3.ok === true &&
        r4.ok === false &&
        r5.ok === false &&
        lines.length === 3 &&
        lines.map((l) => LINE_RE.exec(l)?.[1]).join(',') === 'WARN,ERROR,INFO',
      `results=${JSON.stringify([r1, r2, r3, r4, r5])}`
    )
  }

  /* R11–R13：logs:export */
  {
    const ud = makeDir('r11')
    const { mod, C } = fresh(ud)
    mod.appLog.bindAppLogPath()
    const dir = path.join(ud, 'logs')
    const today = mod.appLog.dayFileFor()
    mod.appLog.logWarn('exp-src', 'today line')
    // 手动往今天的文件里塞一条未脱敏的旧行（模拟旧版本写出的文件）：导出时必须被脱敏
    fs.appendFileSync(path.join(dir, today), '[2026-01-01T00:00:00.000Z] [WARN] [old] key sk-ant-OLDLEAK123456\n')
    // 近 3 天内另一天、以及 10 天前的文件
    const dayName = (n) => {
      const d = new Date(Date.now() - n * 24 * 3600 * 1000)
      return `app-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.log`
    }
    fs.writeFileSync(path.join(dir, dayName(1)), '[x] [WARN] [old] yesterday\n')
    fs.writeFileSync(path.join(dir, dayName(10)), '[x] [WARN] [old] ten-days-ago\n')
    fs.writeFileSync(path.join(dir, 'main-crash.log'), '[x] [uncaughtException] crash-probe\n')

    const target = path.join(ud, 'exported.zip')
    let saveOpts = null
    C.saveDialog = async (...a) => {
      saveOpts = a
      return { canceled: false, filePath: target }
    }
    mod.logsIpc.registerLogsIpc(() => ({ __win: true }))
    const res = await C.handlers['logs:export'](null)
    const zipExists = fs.existsSync(target)
    const partLeft = fs.existsSync(`${target}.part`)
    let entries = {}
    if (zipExists) {
      const { unzipSync } = require(path.join(REPO, 'node_modules', 'fflate'))
      entries = unzipSync(new Uint8Array(fs.readFileSync(target)))
    }
    const names = Object.keys(entries).sort()
    const todayText = entries[today] ? Buffer.from(entries[today]).toString('utf8') : ''
    check(
      'R11',
      '导出 zip 含今天 + 昨天的 app-*.log + main-crash.log，不含 10 天前的，且包内已脱敏',
      res.ok === true &&
        zipExists &&
        !partLeft &&
        names.includes(today) &&
        names.includes(dayName(1)) &&
        names.includes('main-crash.log') &&
        !names.includes(dayName(10)) &&
        !todayText.includes('OLDLEAK123456') &&
        todayText.includes('sk-***') &&
        todayText.includes('today line'),
      `ok=${res.ok} names=${names.join(',')}`
    )
    const opts = saveOpts && saveOpts[1] ? saveOpts[1] : {}
    check(
      'R12',
      '保存对话框：默认名 devaplus-logs-YYYY-MM-DD.zip，zip 过滤器',
      /^devaplus-logs-\d{4}-\d{2}-\d{2}\.zip$/.test(String(opts.defaultPath || '')) &&
        Array.isArray(opts.filters) &&
        opts.filters.some((f) => (f.extensions || []).includes('zip')),
      JSON.stringify(opts).slice(0, 120)
    )

    /* R13：取消 / 没有日志 */
    const ud2 = makeDir('r13')
    const f2 = fresh(ud2)
    f2.mod.appLog.bindAppLogPath()
    f2.mod.logsIpc.registerLogsIpc(() => null)
    const cancel = await f2.C.handlers['logs:export'](null)
    f2.C.saveDialog = async () => ({ canceled: false, filePath: path.join(ud2, 'empty.zip') })
    f2.mod.logsIpc.registerLogsIpc(() => ({ __win: true }))
    const empty = await f2.C.handlers['logs:export'](null)
    /*
     * 取消回执必须带机器可判的 `code: 'cancel-discard'`（界面据此静默，不再靠文案猜，见 ExportLogRow.tsx）；
     * 「没有日志文件」是真失败，**不带 code**——带了就会被界面当取消吞掉，用户看不到提示。
     */
    check(
      'R13',
      '取消导出 → ok=false 有文案且 code=cancel-discard；没有日志文件 → ok=false 有文案、不带 code，且不留 .part',
      cancel.ok === false &&
        cancel.code === 'cancel-discard' &&
        typeof cancel.message === 'string' &&
        empty.ok === false &&
        empty.code === undefined &&
        typeof empty.message === 'string' &&
        !fs.existsSync(path.join(ud2, 'empty.zip.part')),
      JSON.stringify({ cancel, empty }).slice(0, 200)
    )
  }
}

;(async () => {
  staticTests()
  await runtimeTests()
  H.finish({ state, BREAK, BREAK_WANT })
})().catch((e) => {
  console.error(e)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * #196 第②步判据：渲染层错误回传 + 「导出日志」入口 —— 页面这一半。
 *
 * ## 为什么要有
 *
 * 主进程那半由 `check-app-log.cjs` 管（落盘、脱敏、导出 zip）。这一半是渲染层：
 * ① 错误钩子装没装、挂了有没有**真的**走 `window.deva.logs.write`；
 * ② 8 处生产 `console.*` 是否改成了经同一个 logger（原来直接打控制台，正式版没人看得见）；
 * ③ 设置 › 关于 有没有「导出日志」按钮，且走的通道对；
 * ④ `dev-mock/` 与 `mock/` 的 16 处 console **没被顺手改**（预览本来就在开发控制台，不该回传）；
 * ⑤ preload 形状里 `logs` 已登记（主进程侧已改，这里只核对）。
 *
 * ## 判据分两类
 *   S*  静态（剥注释）：源码里该有的在、不该有的不在。
 *   R*  运行时（esbuild 打包真 `log-bridge.ts` + 桩 `window`，Node 里跑）：
 *       R1 `reportError` 保留原 console.error 输出，同时调 logs.write('error', …)
 *       R2 `reportWarn` 同理走 'warn'
 *       R3 同一 message 1 秒内只发一条（限流）；换 message / 过 1 秒后恢复
 *       R4 `installLogBridge` 装的是 window 的 'error' 与 'unhandledrejection' 两个监听
 *       R5 派一个 error 事件 → logs.write 收到摘要（message + 栈首帧），不是整个对象
 *       R6 派一个 unhandledrejection（reason 是字符串）→ 同样回传，摘要就是那串
 *       R7 `installLogBridge` 幂等（连调两次只挂一次监听）
 *       R8 没有 `window.deva.logs` 时不抛错、不崩
 *       R9 摘要不含 `[object Object]`；Error 文本截到上限（1000）
 *       R10 取消 / 失败 / 成功三种返回的判定：ExportLogRow 的 `isCancel` 行为（esbuild 打包真组件不划算，
 *           这里用源码断言钉 `code === 'cancel-discard'` 与固定文案两条路径）
 *
 * ## 反向验证（`--break=<name>`，esbuild 只改内存源码）
 *   no-hook-error       去掉 'error' 监听 → R4 / R5 必须红
 *   no-hook-rejection   去掉 'unhandledrejection' 监听 → R4 / R6 必须红
 *   no-rate-limit       去掉限流判断 → R3 必须红
 *   no-console-keep     把 reportError 改成只发 IPC 不打 console → R1 必须红
 *   silent-drop         把 sendLog 改成直接 return false → R1/R2/R5/R6 必须红
 *
 * 用法：node .deva/qa/check-renderer-log.cjs [--break=<name>]
 * 退出码：0 全通过 / 反向注入该红的都红了；1 有失败。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const RENDER = path.join(SRC, 'renderer', 'src')
const BRIDGE = path.join(RENDER, 'log-bridge.ts')
const MAIN_TSX = path.join(RENDER, 'main.tsx')
const BROWSER_TSX = path.join(RENDER, 'browser-main.tsx')
const LANDING = path.join(RENDER, 'redesign', 'ExportLogRow.tsx')
const SETTINGS = path.join(RENDER, 'redesign', 'SettingsPane.tsx')
const FORK = path.join(RENDER, 'i18n', 'fork.ts')
const PRELOAD_LOGS = path.join(SRC, 'preload', 'logs.ts')
const PRELOAD_INDEX = path.join(SRC, 'preload', 'index.ts')
const PRELOAD_SHAPE = path.join(QA, 'check-preload-shape.cjs')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

let pass = 0
const fails = []
function chk(id, label, cond, detail) {
  if (cond) {
    pass += 1
    console.log(`  PASS ${id} ${label}${detail !== undefined ? ' :: ' + detail : ''}`)
  } else {
    fails.push(id)
    console.log(`  FAIL ${id} ${label}${detail !== undefined ? ' :: ' + detail : ''}`)
  }
}

const read = (p) => stripComments(fs.readFileSync(p, 'utf8'))

/* ══════════════════ S：静态 ══════════════════ */

console.log('== S. 静态断言（剥注释）==')
const bridgeSrc = read(BRIDGE)
const mainSrc = read(MAIN_TSX)
const browserSrc = read(BROWSER_TSX)
const landingSrc = read(LANDING)
const settingsSrc = read(SETTINGS)
const forkSrc = read(FORK)
const preloadLogsSrc = read(PRELOAD_LOGS)
const preloadIndexSrc = read(PRELOAD_INDEX)

/* S1 两个入口都装了钩子 */
chk('S1', 'main.tsx 调 installLogBridge()', /installLogBridge\(\)/.test(mainSrc))
chk('S2', 'browser-main.tsx 也调 installLogBridge()', /installLogBridge\(\)/.test(browserSrc))

/* S3 桥本身：两个事件监听都在，且都走 sendLog */
chk(
  'S3',
  'bridge 装了 error 与 unhandledrejection 两个监听',
  /addEventListener\('error'/.test(bridgeSrc) && /addEventListener\('unhandledrejection'/.test(bridgeSrc)
)
chk(
  'S4',
  'bridge 走 window.deva.logs.write（不是别的通道）',
  /window\.deva\?\.logs\?\.write\?\.\(/.test(bridgeSrc)
)
chk('S5', 'bridge 有 1 秒限流（LOG_RATE_WINDOW_MS = 1000）', /LOG_RATE_WINDOW_MS\s*=\s*1000/.test(bridgeSrc))

/* S6 8 处生产 console.* 都已改掉；dev-mock / mock 不动 */
const PROD_FILES = [
  'redesign/composer-editor.ts',
  'redesign/NewWorktreePicker.tsx',
  'redesign/RichText.tsx',
  'store/models.tsx'
]
const consoleRe = /console\.(error|warn|log|info)\s*\(/g
const reportRe = /\breport(Error|Warn)\(/g
const leftover = []
let reportCalls = 0
for (const rel of PROD_FILES) {
  const text = read(path.join(RENDER, rel))
  const hits = [...text.matchAll(consoleRe)]
  if (hits.length) leftover.push(`${rel}(${hits.length})`)
  reportCalls += [...text.matchAll(reportRe)].length
}
chk('S6', '生产 4 文件已无 console.*，report* 调用点正好 8 个', leftover.length === 0 && reportCalls === 8, `console 残留 ${leftover.join(' / ') || '0'}，report* ${reportCalls} 处`)

const reportImports = PROD_FILES.map((rel) => read(path.join(RENDER, rel))).filter((t) => /from '\.\.\/log-bridge'/.test(t)).length
chk('S7', '4 个文件都从 ../log-bridge 引了 report*', reportImports === 4, `${reportImports}/4`)

/* S8 dev-mock / mock 里的 console 不动（这不是缺陷，是刻意：预览用开发控制台） */
const MOCK_CONSOLE_COUNT = (() => {
  let n = 0
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(e.name)) n += [...read(p).matchAll(consoleRe)].length
    }
  }
  walk(path.join(RENDER, 'dev-mock'))
  walk(path.join(RENDER, 'mock'))
  return n
})()
chk('S8', 'dev-mock / mock 的 console 保持原样（不回传）', MOCK_CONSOLE_COUNT >= 10, `${MOCK_CONSOLE_COUNT} 处`)

/* S9 设置页 DataPane（「数据」tab）挂了导出日志那一行
   —— 原在关于页（#196），2026-12 tab 重分配后挪到「数据」：关于页只留原版 hero + 检查更新。 */
chk(
  'S9',
  'DataPane 渲染 <ExportLogRow />',
  /function DataPane[\s\S]*?<ExportLogRow\s*\/>/.test(settingsSrc),
  'DataPane 内'
)
chk('S10', '设置页引入 ExportLogRow', /import\s*\{\s*ExportLogRow\s*\}\s*from\s*'\.\/ExportLogRow'/.test(settingsSrc))

/* S11 导出按钮用 .btn，不用 .cf-btn；行结构用 .cf-set / .cf-set__row */
chk('S11', 'ExportLogRow 用 .btn 不用 .cf-btn', /className="btn btn--sm"/.test(landingSrc) && !/cf-btn/.test(landingSrc))
chk(
  'S12',
  'ExportLogRow 用 .cf-set / .cf-set__row 行结构',
  /className="cf-set"/.test(landingSrc) && /className="cf-set__row"/.test(landingSrc)
)
chk('S13', 'ExportLogRow 调 window.deva.logs.exportLogs()', /window\.deva\.logs\.exportLogs\(\)/.test(landingSrc))

/* S14 取消判定两条路径都在：code === 'cancel-discard' 与固定文案 */
chk(
  'S14',
  '取消判定先认 code === \'cancel-discard\'，退回认固定文案',
  /code === 'cancel-discard'/.test(landingSrc) && /已取消导出/.test(landingSrc)
)

/* S15 成功显示保存路径（fill done），失败显示 message */
chk(
  'S15',
  '成功显示路径、失败显示 message（不吞）',
  /fill\(t\('cf\.logExport\.done'\),\s*\{\s*path:/.test(landingSrc) && /r\?\.message \?\?/.test(landingSrc)
)

/* S16 i18n：中英同键 */
const zhBlock = forkSrc.slice(0, forkSrc.indexOf('export const forkEn'))
const enBlock = forkSrc.slice(forkSrc.indexOf('export const forkEn'))
const KEYS = ['title', 'hint', 'btn', 'exporting', 'done', 'failed']
const zhMiss = KEYS.filter((k) => !new RegExp(`\\b${k}:\\s*'`).test(zhBlock))
const enMiss = KEYS.filter((k) => !new RegExp(`\\b${k}:\\s*'`).test(enBlock))
chk('S16', 'cf.logExport 六个键中英都存在', zhMiss.length === 0 && enMiss.length === 0, `zh 缺 ${zhMiss.join(',') || '无'} / en 缺 ${enMiss.join(',') || '无'}`)

/* S17 文案正式度：不出现「请稍后重试」这种无条件的说法 */
const zhLogBlock = (zhBlock.match(/logExport:\s*\{[\s\S]*?\}/) || [''])[0]
chk('S17', 'logExport 文案无「请稍后重试」「不了/不出来」', !/请稍后重试|不了|不出来/.test(zhLogBlock))

/* S18 preload：logs 命名空间已挂到 api；形状脚本已登记 logs */
chk('S18', 'preload/index.ts 挂了 logs: logsApi', /logs:\s*logsApi/.test(preloadIndexSrc))
chk(
  'S19',
  'preload/index.ts 引入了 ./logs',
  /import\s*\{\s*logsApi\s*\}\s*from\s*'\.\/logs'/.test(preloadIndexSrc)
)
chk(
  'S20',
  'preload/logs.ts 定义了 logs:write 与 logs:export 两个通道',
  /ipcRenderer\.invoke\('logs:write'/.test(preloadLogsSrc) && /ipcRenderer\.invoke\('logs:export'/.test(preloadLogsSrc)
)
const shapeSrc = fs.readFileSync(PRELOAD_SHAPE, 'utf8')
chk(
  'S21',
  'check-preload-shape.cjs 基线登记了 logs 两个方法与两条通道',
  /logs:\s*\[\s*'exportLogs',\s*'write'\s*\]/.test(shapeSrc) &&
    /'logs:write'/.test(shapeSrc) &&
    /'logs:export'/.test(shapeSrc)
)

/* ══════════════════ R：运行时（真 log-bridge.ts，桩 window） ══════════════════ */

const BREAKS = {
  'no-hook-error': {
    file: /log-bridge\.ts$/,
    edits: [["  window.addEventListener('error', onError)\n", '']]
  },
  'no-hook-rejection': {
    file: /log-bridge\.ts$/,
    edits: [["  window.addEventListener('unhandledrejection', onRejection)\n", '']]
  },
  'no-rate-limit': {
    file: /log-bridge\.ts$/,
    edits: [['  if (prev !== undefined && now - prev < LOG_RATE_WINDOW_MS) return false\n', '']]
  },
  'no-console-keep': {
    file: /log-bridge\.ts$/,
    edits: [['  console.error(...args)\n', '']]
  },
  'silent-drop': {
    file: /log-bridge\.ts$/,
    edits: [['  const text = message.trim()\n', '  return false\n  const text = message.trim()\n']]
  }
}
const BREAK_WANT = {
  'no-hook-error': ['R4', 'R5'],
  'no-hook-rejection': ['R4', 'R6'],
  'no-rate-limit': ['R3'],
  'no-console-keep': ['R1'],
  'silent-drop': ['R1', 'R2', 'R5', 'R6']
}

const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
const OUT = path.join(QA, 'dist', 'renderer-log')
fs.mkdirSync(OUT, { recursive: true })
const ENTRY = path.join(OUT, `entry-${process.pid}.ts`)
fs.writeFileSync(
  ENTRY,
  `export * as bridge from ${JSON.stringify(BRIDGE.split(path.sep).join('/'))}\n`
)
let b
let BUNDLE = ''
function makeBreakPlugin() {
  if (!BREAK) return []
  const spec = BREAKS[BREAK]
  if (!spec) throw new Error(`--break=${BREAK} 不认识`)
  return [
    {
      name: 'break',
      setup(build) {
        build.onLoad({ filter: spec.file }, (a) => {
          let s = fs.readFileSync(a.path, 'utf8').split(String.fromCharCode(13) + String.fromCharCode(10)).join(String.fromCharCode(10))
          for (const [from, to] of spec.edits) {
            if (!s.includes(from)) throw new Error(`--break=${BREAK} 锚点不在：${from.slice(0, 50)}`)
            s = s.replace(from, to)
          }
          return { contents: s, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    }
  ]
}
async function buildBridge() {
  fs.writeFileSync(
    ENTRY,
    `export * as bridge from ${JSON.stringify(BRIDGE.split(path.sep).join('/'))}
`
  )
  try {
    b = await esbuild.build({
      entryPoints: [ENTRY],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'error',
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
      plugins: makeBreakPlugin()
    })
  } finally {
    try {
      fs.unlinkSync(ENTRY)
    } catch {
      /* ignore */
    }
  }
  BUNDLE = path.join(OUT, `bundle-${process.pid}-${Math.random().toString(36).slice(2, 8)}.cjs`)
  fs.writeFileSync(BUNDLE, b.outputFiles[0].text)
  process.on('exit', () => {
    try {
      fs.unlinkSync(BUNDLE)
    } catch {
      /* ignore */
    }
  })
}

/** 造一个最小的 window 桩：监听表 + deva.logs.write 记录。 */
function makeWindow(opts = {}) {
  const listeners = new Map()
  const calls = []
  const win = {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    removeEventListener: (type, fn) => {
      const arr = listeners.get(type) || []
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    },
    dispatch: (type, ev) => {
      for (const fn of listeners.get(type) || []) fn(ev)
    },
    listenerCount: (type) => (listeners.get(type) || []).length,
    deva: opts.noLogs
      ? {}
      : {
          logs: {
            write: (level, message, source) => {
              calls.push({ level, message, source })
              return Promise.resolve({ ok: true })
            }
          }
        }
  }
  return { win, calls }
}

function freshBridge() {
  delete require.cache[require.resolve(BUNDLE)]
  return require(BUNDLE).bridge
}

async function runtimeTests() {
  console.log('\n== R. 运行时（真 log-bridge.ts，桩 window）==')
  const origWindow = globalThis.window
  const origErr = console.error
  const origWarn = console.warn
  const errCalls = []
  const warnCalls = []
  console.error = (...a) => {
    errCalls.push(a)
  }
  console.warn = (...a) => {
    warnCalls.push(a)
  }
  const restore = () => {
    globalThis.window = origWindow
    console.error = origErr
    console.warn = origWarn
  }
  try {
    /* R1 reportError 保留 console 的输出，同时回传 error */
    {
      const { win, calls } = makeWindow()
      globalThis.window = win
      errCalls.length = 0
      const mod = freshBridge()
      mod.reportError('[composer]', new Error('boom'))
      chk(
        'R1',
        'reportError 保留 console.error 输出且回传 logs.write(error)',
        errCalls.length === 1 &&
          calls.length === 1 &&
          calls[0].level === 'error' &&
          calls[0].source === 'renderer' &&
          calls[0].message.includes('[composer]') &&
          calls[0].message.includes('boom'),
        JSON.stringify(calls[0] || null).slice(0, 140)
      )
    }

    /* R2 reportWarn 走 warn */
    {
      const { win, calls } = makeWindow()
      globalThis.window = win
      warnCalls.length = 0
      const mod = freshBridge()
      mod.reportWarn('[models] config write failed', 'disk full')
      chk(
        'R2',
        'reportWarn 保留 console.warn 输出且回传 logs.write(warn)',
        warnCalls.length === 1 &&
          calls.length === 1 &&
          calls[0].level === 'warn' &&
          calls[0].message.includes('[models] config write failed') &&
          calls[0].message.includes('disk full'),
        JSON.stringify(calls[0] || null).slice(0, 140)
      )
    }

    /* R3 限流：同 message 1 秒内只一条 */
    {
      const { win, calls } = makeWindow()
      globalThis.window = win
      const mod = freshBridge()
      mod.reportError('same')
      mod.reportError('same')
      mod.reportError('same')
      const afterSame = calls.length
      mod.reportError('different')
      const afterDiff = calls.length
      chk(
        'R3',
        '同一 message 1 秒内只发 1 条，不同 message 照发',
        afterSame === 1 && afterDiff === 2,
        `同消息 ${afterSame} 条 / 换消息 ${afterDiff} 条`
      )
    }

    /* R4 钩子装了两个监听 */
    {
      const { win } = makeWindow()
      globalThis.window = win
      const mod = freshBridge()
      mod.installLogBridge()
      chk(
        'R4',
        'installLogBridge 装了 error 与 unhandledrejection 监听',
        win.listenerCount('error') === 1 && win.listenerCount('unhandledrejection') === 1,
        `error=${win.listenerCount('error')} rej=${win.listenerCount('unhandledrejection')}`
      )
    }

    /* R5 error 事件：摘要含 message + 栈首帧，不含 [object Object] */
    {
      const { win, calls } = makeWindow()
      globalThis.window = win
      const mod = freshBridge()
      mod.installLogBridge()
      const e = new Error('kaboom')
      win.dispatch('error', { error: e, message: e.message })
      const msg = calls[0]?.message || ''
      chk(
        'R5',
        'error 事件回传摘要（含消息与栈帧），不是整对象',
        calls.length === 1 &&
          calls[0].level === 'error' &&
          msg.includes('[window.error]') &&
          msg.includes('kaboom') &&
          /at\s/.test(msg) &&
          !msg.includes('[object Object]'),
        msg.slice(0, 120)
      )
    }

    /* R6 unhandledrejection：reason 是字符串 */
    {
      const { win, calls } = makeWindow()
      globalThis.window = win
      const mod = freshBridge()
      mod.installLogBridge()
      win.dispatch('unhandledrejection', { reason: 'plain-reason' })
      chk(
        'R6',
        'unhandledrejection 回传（字符串 reason 原样）',
        calls.length === 1 &&
          calls[0].level === 'error' &&
          calls[0].message.includes('[unhandledrejection]') &&
          calls[0].message.includes('plain-reason'),
        JSON.stringify(calls[0] || null).slice(0, 120)
      )
    }

    /* R7 幂等：连装两次只挂一次（用 --break=no-hook-* 的反向也能看出 count 变了） */
    {
      const { win } = makeWindow()
      globalThis.window = win
      const mod = freshBridge()
      mod.installLogBridge()
      mod.installLogBridge()
      chk(
        'R7',
        'installLogBridge 幂等（连调两次仍各只 1 个监听）',
        win.listenerCount('error') <= 1 && win.listenerCount('unhandledrejection') <= 1,
        `error=${win.listenerCount('error')} rej=${win.listenerCount('unhandledrejection')}`
      )
    }

    /* R8 缺 window.deva.logs 时不抛错 */
    {
      const { win } = makeWindow({ noLogs: true })
      globalThis.window = win
      const mod = freshBridge()
      let threw = false
      try {
        mod.reportError('no-logs-channel')
        mod.installLogBridge()
        win.dispatch('error', { error: new Error('x'), message: 'x' })
        win.dispatch('unhandledrejection', { reason: 'y' })
      } catch {
        threw = true
      }
      chk('R8', '没有 logs 通道时不抛错', !threw)
    }

    /* R9 摘要有上限、Error 走 message|frame，不是 [object Object] */
    {
      const { win, calls } = makeWindow()
      globalThis.window = win
      const mod = freshBridge()
      const long = 'x'.repeat(3000)
      mod.reportError(new Error(long))
      const msg = calls[0]?.message || ''
      chk(
        'R9',
        '摘要被截到 1000 字符上限',
        msg.length <= 1000 && msg.length > 500,
        `len=${msg.length}`
      )
    }
  } finally {
    restore()
  }
}

;(async () => {
  await buildBridge()
  await runtimeTests()
  console.log(`\n结果：PASS ${pass} / FAIL ${fails.length}`)
  if (BREAK) {
    const want = BREAK_WANT[BREAK]
    if (!want) {
      console.log(`--break=${BREAK} 不认识（可选：${Object.keys(BREAK_WANT).join(' / ')}）`)
      process.exit(1)
    }
    const red = new Set(fails)
    const missed = want.filter((id) => !red.has(id))
    for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
    console.log(missed.length ? `\n反向失败：${missed.join(', ')} 没变色` : '\n反向通过：该红的都红了')
    process.exit(missed.length > 0 ? 1 : 0)
  }
  process.exit(fails.length > 0 ? 1 : 0)
})()

#!/usr/bin/env node
/**
 * 判据：内置浏览器静音 + 掐掉网页的屏幕唤醒锁 + 系统通知静音。
 *
 * 背景：夜间跑长回合 / 验证脚本时屏幕被点亮。Chromium 会把网页的 Screen Wake Lock 映射成 Windows 的
 * 显示器保持请求（PowerRequestDisplayRequired），网页音频会申请「系统保持」；内置浏览器是 Deva 里唯一
 * 能把这些带进来的地方。系统通知默认带提示音（Windows 上 `silent: false`）。
 *
 * 锁这些事：
 *   1. `WAKE_LOCK_SHIM` 把 `navigator.wakeLock.request` 改成永远拒绝（NotAllowedError + 'wake lock disabled'）；
 *   2. 没有全局 `WakeLock` 构造器、只有 `navigator.wakeLock` 实例时同样拒；
 *   3. 页面根本没有 wakeLock 时不抛错（不能把网页搞崩）；
 *   4. 重复注入仍是拒绝（幂等）；
 *   5. `pages.ts` 的 `NEW_DOCUMENT_SHIM` 带上 WAKE_LOCK_SHIM（每个新文档开始时注入，早于页面脚本）；
 *   6. `pages.ts` 的 `dom-ready` 也补注一次（没走 ensureCdp 的页面兜底）；
 *   7. 两种宿主（window / offscreen）都 `setAudioMuted(true)`，不再只静音 offscreen；
 *   8. `backgroundThrottling: false` 保留（浏览器要能后台跑）；
 *   9. `reply-notify` 与 `scheduler` 的系统通知都带 `silent: true`（文案与触发时机不变）；
 *  10. main/services 下没有第三处 `new Notification(` 漏掉 silent。
 *
 * 反向注入（`--break=`）：
 *   - `no-wake-shim`：WAKE_LOCK_SHIM 变成空操作 → 判据 1/2/4 必红；
 *   - `audio-offscreen-only`：setAudioMuted 改回只静音 offscreen → 判据 7 必红；
 *   - `no-silent`：两处 Notification 去掉 silent → 判据 9/10 必红。
 *
 * 用法：`node .deva/qa/check-browser-silence.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const vm = require('vm')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const BROWSER = path.join(SVC, 'browser')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'browser-silence')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-browser-silence-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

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
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

const PAGES = path.join(BROWSER, 'pages.ts')
const SCRIPTS = path.join(BROWSER, 'page-scripts.ts')
const REPLY = path.join(SVC, 'reply-notify.ts')
const SCHED = path.join(SVC, 'scheduler.ts')

/** 按 --break 改写源码；静态断言与 bundle 用同一份改写后的文本。 */
function patch(file, src) {
  if (!BREAK) return src
  if (BREAK === 'no-wake-shim' && file === SCRIPTS) {
    const i = src.indexOf('export const WAKE_LOCK_SHIM')
    if (i < 0) throw new Error('QA_BREAK 锚点不在了：WAKE_LOCK_SHIM')
    const j = src.indexOf('})()`', i)
    if (j < 0) throw new Error('QA_BREAK 锚点不在了：WAKE_LOCK_SHIM 结尾')
    return src.slice(0, i) + 'export const WAKE_LOCK_SHIM = String.raw`(() => {})()`' + src.slice(j + 5)
  }
  if (BREAK === 'audio-offscreen-only' && file === PAGES) {
    if (!src.includes('wc.setAudioMuted(true)')) throw new Error('QA_BREAK 锚点不在了：setAudioMuted(true)')
    return src.replace('wc.setAudioMuted(true)', "wc.setAudioMuted(kind === 'offscreen')")
  }
  if (BREAK === 'no-silent' && (file === REPLY || file === SCHED)) {
    if (!src.includes(', silent: true')) throw new Error('QA_BREAK 锚点不在了：silent: true')
    return src.replace(', silent: true', '')
  }
  return src
}

const read = (f) => patch(f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n'))

async function build(entrySrc, outName) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `${outName}-entry-${process.pid}.ts`)
  fs.writeFileSync(entry, entrySrc)
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    external: ['electron'],
    plugins: [
      {
        name: 'patch',
        setup(b) {
          b.onLoad({ filter: /\.ts$/ }, (a) => ({
            contents: read(a.path),
            loader: 'ts',
            resolveDir: path.dirname(a.path)
          }))
        }
      }
    ]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  // electron 保持 external：bundle 里的 require('electron') 指向同一个桩实例，断言才能看到它记下的通知参数
  const Module = require('module')
  const m = new Module()
  const origLoad = Module._load
  Module._load = function (req, parent, isMain) {
    if (req === 'electron') return require(STUB)
    return origLoad.call(this, req, parent, isMain)
  }
  try {
    m._compile(r.outputFiles[0].text, path.join(OUT, `${outName}.cjs`))
  } finally {
    Module._load = origLoad
  }
  return m.exports
}

/** 在独立上下文里跑注入脚本，返回拒因（非拒绝返回 null）。 */
function runShim(shim, ctx) {
  vm.createContext(ctx)
  vm.runInContext(shim, ctx)
  return ctx.navigator.wakeLock.request('screen').then(
    () => null,
    (e) => e
  )
}

async function main() {
  const scripts = await build(
    `export { WAKE_LOCK_SHIM, BADGE_SHIM, DIALOG_SHIM } from ${JSON.stringify(SCRIPTS)}\n`,
    'page-scripts'
  )
  const SHIM = scripts.WAKE_LOCK_SHIM

  /* 1. 标准环境：全局 WakeLock + navigator.wakeLock */
  {
    const ctx = {
      WakeLock: class WakeLock {
        request(type) {
          return Promise.resolve({ type })
        }
      },
      navigator: {},
      DOMException
    }
    ctx.navigator.wakeLock = new ctx.WakeLock()
    const err = await runShim(SHIM, ctx)
    yes(
      '① 网页申请 wake lock 被拒（NotAllowedError / wake lock disabled）',
      !!err && err.name === 'NotAllowedError' && /wake lock disabled/.test(String(err.message)),
      err ? `${err.name}: ${err.message}` : '居然 resolve 了'
    )

    /* 4. 幂等：再注入一次仍拒 */
    const err2 = await runShim(SHIM, ctx)
    yes('④ 重复注入仍被拒（幂等）', !!err2 && err2.name === 'NotAllowedError')
  }

  /* 2. 没有全局 WakeLock 构造器，只有实例（按原型覆盖） */
  {
    const proto = {
      request() {
        return Promise.resolve('ok')
      }
    }
    const wl = Object.create(proto)
    const ctx = { navigator: { wakeLock: wl }, DOMException }
    const err = await runShim(SHIM, ctx)
    yes('② 无全局 WakeLock 时按实例原型仍拒', !!err && err.name === 'NotAllowedError')
  }

  /* 3. 页面没有 wakeLock：不能抛错 */
  {
    const ctx = { navigator: {}, DOMException }
    let threw = null
    try {
      vm.createContext(ctx)
      vm.runInContext(SHIM, ctx)
    } catch (e) {
      threw = e
    }
    yes('③ 页面没有 wakeLock 时不抛错', threw === null, threw ? String(threw) : '')
  }

  const pagesSrc = read(PAGES)
  const scriptSrc = read(SCRIPTS)

  /* 5. 新文档注入：NEW_DOCUMENT_SHIM 含 WAKE_LOCK_SHIM */
  {
    const m = /const NEW_DOCUMENT_SHIM = ([^\n]+)/.exec(pagesSrc)
    const line = m ? m[1] : ''
    yes(
      '⑤ NEW_DOCUMENT_SHIM 带 WAKE_LOCK_SHIM（每个新文档先装上）',
      /WAKE_LOCK_SHIM/.test(line) && /DIALOG_SHIM/.test(line) && /BADGE_SHIM/.test(line),
      line.trim()
    )
  }

  /* 6. dom-ready 兜底注入 */
  {
    const i = pagesSrc.indexOf("wc.on('dom-ready'")
    const block = i >= 0 ? pagesSrc.slice(i, i + 500) : ''
    yes('⑥ dom-ready 里兜底 executeJavaScript(WAKE_LOCK_SHIM)', /executeJavaScript\(WAKE_LOCK_SHIM\)/.test(block))
  }

  /* 7. 两种宿主都静音 */
  {
    const calls = pagesSrc.match(/setAudioMuted\([^)]*\)/g) || []
    yes(
      '⑦ 两种宿主都 setAudioMuted(true)（不再只静音 offscreen）',
      calls.length > 0 && calls.every((c) => c === 'setAudioMuted(true)'),
      calls.join(' | ')
    )
  }

  /* 8. backgroundThrottling 保持 false */
  {
    const n = (pagesSrc.match(/backgroundThrottling:\s*false/g) || []).length
    yes('⑧ backgroundThrottling: false 保留', n >= 1, `出现 ${n} 次`)
  }

  /* 9. reply-notify 行为：通知带 silent: true，标题正文不变 */
  {
    const mod = await build(`export { notifyReplyDone } from ${JSON.stringify(REPLY)}\n`, 'reply-notify')
    const stub = require(STUB)
    stub.__test.notifications.length = 0
    const win = { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false, show() {}, focus() {}, webContents: { send() {} } }
    mod.notifyReplyDone(() => win, { sessionId: 's1', title: '会话标题', text: '做完了' })
    const got = stub.__test.notifications
    const n = got[got.length - 1] || {}
    yes(
      '⑨ reply-notify 通知带 silent: true（文案不变）',
      got.length === 1 && n.silent === true && n.title === '会话标题' && typeof n.body === 'string' && n.body.length > 0,
      JSON.stringify(n)
    )
  }

  /* 10. scheduler 与 reply-notify 的 Notification 都带 silent */
  {
    const schedSrc = read(SCHED)
    const both = [REPLY, SCHED].map((f) => ({ f, src: read(f) }))
    const all = both.map(({ f, src }) => {
      const calls = src.match(/new Notification\(\{[\s\S]*?\}\)/g) || []
      return { f: path.basename(f), calls }
    })
    const allSilent = all.every(({ calls }) => calls.length > 0 && calls.every((c) => /silent:\s*true/.test(c)))
    yes(
      '⑩ reply-notify 与 scheduler 的 new Notification 都带 silent: true',
      allSilent,
      all.map((a) => `${a.f}:${a.calls.length}`).join(' ')
    )
    // 顺带：scheduler 里的那处也在
    yes('⑩b scheduler 源码里确有 silent: true', /new Notification\(\{[^}]*silent:\s*true/.test(schedSrc))
  }

  /* 11. main/services 下没有漏掉 silent 的第三处 Notification */
  {
    const hits = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) {
          const src = fs.readFileSync(p, 'utf8')
          for (const m of src.matchAll(/new Notification\(\{[\s\S]*?\}\)/g)) {
            hits.push({ f: path.relative(SVC, p), call: m[0].replace(/\s+/g, ' ') })
          }
        }
      }
    }
    walk(SVC)
    const badOnes = hits.filter((h) => !/silent:\s*true/.test(h.call))
    yes('⑪ services 下所有 new Notification 都带 silent: true', hits.length >= 2 && badOnes.length === 0, `共 ${hits.length} 处`)
  }

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} browser-silence: ${pass} pass / ${fail} fail`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

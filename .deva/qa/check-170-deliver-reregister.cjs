#!/usr/bin/env node
/**
 * #170 判据：电脑端交付卡「原型入口未登记时的『重新登记』按钮」（真 dev-mock 预览 + 真无头 Chrome）。
 *
 * ## 守什么
 * 交付卡（`DeliverablesCard.tsx`）里一条交付物是原型入口（`out/mobile-preview/index.html` /
 * `out/pc-preview/index.html`）但 `deliverables:inspect` 没带 `preview`（主进程自动托管失败）时：
 *   A  静态：按钮用 `.btn` 体系（`btn btn--sm`）不用 `.cf-btn`；路径判定只有一份
 *      （`shared/previews.ts` 的 `previewKindOfSource`，主进程 / 交付卡 / dev-mock 都 import 它）；
 *   B  手机原型入口（未登记）：有「重新登记」按钮、无原型徽标；点它调
 *      `previews.ensure(sid, { kind: 'mobile', source: 该条路径 })`；成功后重拉 inspect →
 *      该行变成原型行（原型徽标 + 整行 title 带「查看原型」，按钮消失、无报错残留）；
 *   C  PC 原型入口（未登记）：进行中按钮禁用 + 转圈、连点不重复调用；ensure 的 kind 按路径判成
 *      `pc`；成功后同样变成原型行；
 *   D  已登记的原型（inspect 带 preview）：直接是原型行，没有「重新登记」；
 *   E  普通文件：没有「重新登记」；
 *   F  失败（`?deliverPreview=fail`，mock 的 ensure 回 `ok:false` + 主进程同款 message）：
 *      行内出现 `.deliv__err`（role=alert + 警示图标）显示 `message`，不弹窗 / 不 toast，
 *      该行仍是可重试的未登记行（按钮恢复可用、无转圈），报错块紧跟该行之后且不横向溢出；
 *      重试先清旧报错再显示，不叠成两条。
 *
 * ## 反向注入（`--break=<name>`，vite transform 只改内存里的源码，不写磁盘；每条都要让指定断言变红）
 *   - `no-button`  → 不渲染「重新登记」按钮 → B1 红
 *   - `no-refresh` → 成功后的 inspect 不重拉（不刷新成原型行）→ B3 红
 *   - `no-error`   → 失败不写行内报错 → F2 红
 *   - `wrong-kind` → 调 ensure 固定传 mobile（不按路径判）→ C2 红
 *   - `no-disable` → 进行中不禁用按钮 → C1 红
 *   - `repo-tail`  → mock 的 ensure 失败文案塞回本仓绝对路径 + `npm run …` 尾巴 → F3 红
 *
 * 用法：
 *   node .deva/qa/check-170-deliver-reregister.cjs
 *   node .deva/qa/check-170-deliver-reregister.cjs --break=no-button
 * 退出码：0 全通过（反向 = 指定断言确实变红才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 *
 * 自起 vite（`dev:renderer` 同一份 `rendererShared`，临时配置 `apps/desktop/.qa170.tmp.config.ts`，
 * 结束即删），不依赖已跑的 5173。
 */
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const APP = path.join(REPO, 'apps', 'desktop')
const RSRC = path.join(APP, 'src', 'renderer', 'src')
const PORT = Number(process.env.QA170_PORT || 5231)
const BASE = `http://127.0.0.1:${PORT}`
const CFG = path.join(APP, '.qa170.tmp.config.ts')
const BREAK_ARG = process.argv.find((a) => a.startsWith('--break'))
const BREAK = BREAK_ARG ? BREAK_ARG.split('=')[1] || '' : ''

const BREAKS = ['no-button', 'no-refresh', 'no-error', 'wrong-kind', 'no-disable', 'repo-tail']
/** 每个反向注入必须变红的断言（断言 id 见各 `check(...)`）。 */
const BREAK_WANT = {
  'no-button': ['B1 手机原型入口（未登记）有「重新登记」按钮'],
  'no-refresh': ['B3 成功后该行变为原型行（原型徽标 + 查看原型，按钮消失）'],
  'no-error': ['F2 失败后行内出现报错（.deliv__err，role=alert，带警示图标）'],
  'wrong-kind': ['C2 ensure 的 kind 按路径判为 pc'],
  'no-disable': ['C1 进行中按钮禁用 + 转圈，连点不重复调 ensure'],
  'repo-tail': ['F3 行内文本 = ensure 返回的 message（含「手机原型产物不存在」与产物路径约定，且无本仓绝对路径 / npm 脚本名），不是 toast / 弹窗']
}
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

const MOBILE_SRC = 'E:\\deva\\demo\\mobile-demo\\out\\mobile-preview\\index.html'
const PC_SRC = 'E:\\deva\\demo\\pc-demo\\out\\pc-preview\\index.html'
const REGISTERED_PC_SRC = 'E:\\deva\\demo\\pc-registered\\out\\pc-preview\\index.html'
const SID = 'sess_preview_deliver'
const OUT = path.join(QA, 'dist', 'check-170')

const results = []
function check(id, cond, detail) {
  const good = !!cond
  results.push({ id, good })
  console.log(`  ${good ? 'PASS' : 'FAIL'} ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 临时 vite 配置（同一份 rendererShared；break 时加 transform 插件） ── */
function writeConfig() {
  const cfg = `import { resolve } from 'path'
import { defineConfig } from 'vite'
import { rendererShared } from './vite.renderer-shared'

const BREAK = process.env.QA170_BREAK || ''
const PORT = Number(process.env.QA170_PORT || ${PORT})
const REPL: Record<string, [RegExp, string]> = {
  'no-button': [/const pendingKind = proto \\? null : previewKindOfSource\\(f\\.path\\)/, 'const pendingKind = null as null | "mobile" | "pc"'],
  'no-refresh': [/\\.then\\(\\(list\\) => applyInspect\\(list, \\(\\) => true\\)\\)/, '.then(() => {})'],
  'no-error': [/setReregisterErrors\\(\\(prev\\) => \\(\\{ \\.\\.\\.prev, \\[i\\]: r\\.message \\|\\| t\\('chat\\.deliver\\.reregisterFailed'\\) \\}\\)\\)/, 'void r'],
  'wrong-kind': [/onClick=\\{\\(\\) => reregister\\(i, f\\.path, pendingKind\\)\\}/, 'onClick={() => reregister(i, f.path, "mobile")}'],
  'no-disable': [/disabled=\\{reregBusy\\}/, 'disabled={false}'],
  'repo-tail': [/产物不存在：请先把原型生成到该目录/, '产物不存在：E:\\\\deva\\\\out\\\\请先跑 npm run 生成到该目录']
}
/* 反向注入改哪个文件：默认是交付卡，repo-tail 改的是 mock 桥（文案源头）。 */
const TARGET: Record<string, string> = { 'repo-tail': 'dev-mock/bridge.ts' }
function qa170Break() {
  return {
    name: 'qa170-break',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!BREAK) return null
      const sfx = TARGET[BREAK] || 'features/chat/DeliverablesCard.tsx'
      if (!id.replace(/\\\\/g, '/').endsWith(sfx)) return null
      const r = REPL[BREAK]
      if (!r) throw new Error('[qa170] 未知 --break=' + BREAK)
      if (!r[0].test(code)) throw new Error('[qa170] break 没命中源码：' + r[0])
      return { code: code.replace(r[0], r[1]), map: null }
    }
  }
}
const shared = rendererShared(__dirname)
export default defineConfig({
  root: resolve('src/renderer'),
  ...shared,
  plugins: [qa170Break(), ...shared.plugins],
  server: { host: '127.0.0.1', port: PORT, strictPort: true }
})
`
  fs.writeFileSync(CFG, cfg)
}

let server = null
let serverLog = ''
function startServer() {
  writeConfig()
  const viteBin = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')
  server = spawn(process.execPath, [viteBin, '--config', CFG], {
    cwd: APP,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, QA170_BREAK: BREAK, QA170_PORT: String(PORT) }
  })
  server.stdout.on('data', (d) => (serverLog += d.toString()))
  server.stderr.on('data', (d) => (serverLog += d.toString()))
  console.log(`[qa] vite pid=${server.pid} port=${PORT}${BREAK ? ` break=${BREAK}` : ''}`)
}
function httpGet(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume()
      resolve(res.statusCode || 0)
    })
    req.on('error', () => resolve(0))
    req.setTimeout(1000, () => {
      req.destroy()
      resolve(0)
    })
  })
}
async function waitServer(ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if ((await httpGet(BASE + '/')) === 200) return true
    await sleep(300)
  }
  return false
}
function stopServer() {
  if (server) {
    const pid = server.pid
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
      else process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        server.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
    server = null
  }
  try {
    if (process.env.QA170_KEEP === '1') {
      console.log('[qa] 保留临时配置：' + CFG)
      return
    }
    fs.rmSync(CFG, { force: true })
  } catch {
    /* ignore */
  }
  /* vite 可能在 config 旁落临时 bundle，一并清掉。 */
  for (const f of fs.readdirSync(APP)) {
    if (f.startsWith('.qa170.tmp.config.ts.')) {
      try {
        fs.rmSync(path.join(APP, f), { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

async function waitFn(page, fn, arg, timeout = 6000, interval = 100) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await page.evaluate(fn, arg).catch(() => null)
    if (v) return v
    await sleep(interval)
  }
  return null
}

/* ── 页面内读取工具 ── */
/** 展开交付卡里的各行（`deliv__item`）：名称 / 徽标 / 整行 title / 动作按钮（文字、类名、禁用）。 */
function readRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.deliv__item')].map((el) => {
      const main = el.querySelector('.deliv__main')
      const acts = el.querySelector('.deliv__actions')
      const btns = [...(acts ? acts.querySelectorAll('button') : [])].map((b) => ({
        text: (b.textContent || '').trim(),
        cls: b.className || '',
        disabled: !!b.disabled,
        title: b.getAttribute('title') || '',
        spin: !!b.querySelector('svg.spin')
      }))
      return {
        name: (el.querySelector('.deliv__name')?.textContent || '').trim(),
        badge: (el.querySelector('.deliv__badge')?.textContent || '').trim() || null,
        title: main?.getAttribute('title') || '',
        isProto: el.classList.contains('is-proto'),
        btns
      }
    })
  )
}
const rowOf = (rows, marker) => rows.find((r) => r.title.includes(marker))
const reregBtn = (row) => (row ? row.btns.find((b) => b.text === '重新登记') : undefined)

async function openSession(page, query) {
  await page.goto(BASE + '/' + (query || ''), { waitUntil: 'domcontentloaded', timeout: 20000 })
  const listReady = await waitFn(page, () => (document.querySelectorAll('.cf-thread').length > 0 ? true : null), null, 15000)
  if (!listReady) return false
  await page.evaluate(() => {
    const hit = [...document.querySelectorAll('.cf-thread')].find((e) => (e.textContent || '').includes('原型交付卡与重新登记'))
    hit?.click()
  })
  const cardReady = await waitFn(page, () => (document.querySelectorAll('.deliv__item').length >= 4 ? true : null), null, 8000)
  await sleep(200)
  return !!cardReady
}

async function run(browser) {
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })
  const errors = []
  const dialogs = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  page.on('dialog', (d) => {
    dialogs.push(d.message())
    d.dismiss().catch(() => {})
  })

  /* ── 正常页（?无 query）：A/B/C/D/E ── */
  const opened = await openSession(page)
  check('A1 预览就绪并打开「原型交付卡与重新登记」会话，交付卡渲染 4 行', opened, JSON.stringify(errors))
  if (opened) {
    const rows = await readRows(page)
    const delivEl = await page.$('.deliv')
    if (delivEl) await delivEl.screenshot({ path: path.join(OUT, 'rows-normal.png') }).catch(() => {})
    check(
      'A2 四行 = 3 个 index.html + 1 个 release-summary.md',
      JSON.stringify(rows.map((r) => r.name)) === JSON.stringify(['index.html', 'index.html', 'index.html', 'release-summary.md']),
      JSON.stringify(rows.map((r) => r.name))
    )

    const mRow = rowOf(rows, 'mobile-demo')
    const pRow = rowOf(rows, 'pc-demo')
    const regRow = rowOf(rows, 'pc-registered')
    const mdRow = rowOf(rows, 'release-summary.md')

    const mBtn = reregBtn(mRow)
    check('B1 手机原型入口（未登记）有「重新登记」按钮', !!mBtn, JSON.stringify(mRow?.btns))
    check(
      'B2 「重新登记」按钮用 .btn 体系（btn btn--sm），不是 .cf-btn / deliv__act',
      !!mBtn && /\bbtn\b/.test(mBtn.cls) && /\bbtn--sm\b/.test(mBtn.cls) && !/cf-btn/.test(mBtn.cls) && !/deliv__act/.test(mBtn.cls),
      mBtn?.cls
    )
    check(
      'B2b 未登记的手机原型行：无原型徽标、不是原型行',
      !!mRow && mRow.badge === null && mRow.isProto === false,
      JSON.stringify({ badge: mRow?.badge, isProto: mRow?.isProto })
    )
    const pBtn = reregBtn(pRow)
    check('C0 未登记的 PC 原型入口同样有「重新登记」按钮', !!pBtn, JSON.stringify(pRow?.btns))
    check(
      'D1 已登记的 PC 原型：原型行（徽标「原型」+ 整行 title 含「查看原型」），没有「重新登记」',
      !!regRow &&
        regRow.badge === '原型' &&
        regRow.isProto === true &&
        regRow.title.includes('查看原型') &&
        !reregBtn(regRow) &&
        regRow.btns.length === 0,
      JSON.stringify(regRow)
    )
    check('E1 普通文件（release-summary.md）没有「重新登记」按钮', !!mdRow && !reregBtn(mdRow), JSON.stringify(mdRow?.btns))

    /* 装 spy：记录 ensure 入参，仍走真实 mock 实现（成功） */
    await page.evaluate(() => {
      window.__ens = []
      const ns = window.deva.previews
      const orig = ns.ensure.bind(ns)
      window.__ensOrig = orig
      ns.ensure = (sid, opts) => {
        window.__ens.push({ sid, opts })
        return orig(sid, opts)
      }
    })

    /* ── 点手机原型入口的「重新登记」 ── */
    const clickedMobile = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.deliv__item')].find((el) =>
        (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('mobile-demo')
      )
      const b = [...(row?.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      if (!b) return false
      b.click()
      return true
    })
    check('B1b 可以点到手机原型入口的「重新登记」按钮', clickedMobile)
    const calls = clickedMobile ? await page.evaluate(() => window.__ens) : []
    check(
      'B1c 点「重新登记」调 previews.ensure(sid, { kind: "mobile", source: 该条路径 })',
      calls.length === 1 &&
        calls[0].sid === SID &&
        calls[0].opts &&
        calls[0].opts.kind === 'mobile' &&
        calls[0].opts.source === MOBILE_SRC,
      JSON.stringify(calls)
    )
    const mProto = await waitFn(
      page,
      (src) => {
        const el = [...document.querySelectorAll('.deliv__item')].find((x) =>
          (x.querySelector('.deliv__main')?.getAttribute('title') || '').includes('mobile-demo')
        )
        if (!el) return null
        return el.classList.contains('is-proto') && (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('查看原型')
          ? { badge: (el.querySelector('.deliv__badge')?.textContent || '').trim(), title: el.querySelector('.deliv__main')?.getAttribute('title') }
          : null
      },
      null,
      5000
    )
    check('B3 成功后该行变为原型行（原型徽标 + 查看原型，按钮消失）', !!mProto && mProto.badge === '原型', JSON.stringify(mProto))
    const afterRows = await readRows(page)
    const mA = rowOf(afterRows, 'mobile-demo')
    check(
      'B4 成功后该行没有「重新登记」按钮、无报错残留',
      !!mA && !reregBtn(mA) && (await page.evaluate(() => document.querySelectorAll('.deliv__err').length)) === 0,
      JSON.stringify({ btns: mA?.btns, errs: await page.evaluate(() => document.querySelectorAll('.deliv__err').length) })
    )

    /* ── PC 原型入口：进行中禁用 / 转圈 / 连点不重复 / kind=pc ── */
    await page.evaluate(() => {
      window.__ens2 = []
      const ns = window.deva.previews
      const orig = window.__ensOrig
      ns.ensure = (sid, opts) => {
        window.__ens2.push({ sid, opts })
        return new Promise((resolve) => {
          window.__release = () => orig(sid, opts).then(resolve)
        })
      }
    })
    const clickedPc = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.deliv__item')].find((el) =>
        (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('pc-demo')
      )
      const b = [...(row?.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      if (!b) return false
      b.click()
      return true
    })
    await sleep(150)
    const busy = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.deliv__item')].find((el) =>
        (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('pc-demo')
      )
      const b = [...(row?.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      if (!b) return null
      return { disabled: !!b.disabled, spin: !!b.querySelector('svg.spin'), calls: window.__ens2.length }
    })
    /* 连点：再点两次（禁用下 click 不应生效） */
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.deliv__item')].find((el) =>
        (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('pc-demo')
      )
      const b = [...(row?.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      if (!b) return
      b.click()
      b.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(150)
    const calls2 = await page.evaluate(() => window.__ens2.length)
    check(
      'C1 进行中按钮禁用 + 转圈，连点不重复调 ensure',
      clickedPc && !!busy && busy.disabled === true && busy.spin === true && busy.calls === 1 && calls2 === 1,
      JSON.stringify({ clickedPc, busy, calls2 })
    )
    await page.evaluate(() => window.__release && window.__release())
    const pProto = await waitFn(
      page,
      () => {
        const el = [...document.querySelectorAll('.deliv__item')].find((x) =>
          (x.querySelector('.deliv__main')?.getAttribute('title') || '').includes('pc-demo')
        )
        if (!el) return null
        return el.classList.contains('is-proto') && (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('查看原型')
          ? { badge: (el.querySelector('.deliv__badge')?.textContent || '').trim() }
          : null
      },
      null,
      5000
    )
    const ens2 = await page.evaluate(() => window.__ens2)
    check(
      'C2 ensure 的 kind 按路径判为 pc',
      ens2.length >= 1 && ens2[0].sid === SID && ens2[0].opts && ens2[0].opts.kind === 'pc' && ens2[0].opts.source === PC_SRC,
      JSON.stringify(ens2)
    )
    check('C3 PC 成功后该行变为原型行（原型徽标）', !!pProto && pProto.badge === '原型', JSON.stringify(pProto))
    check('C4 正常链路零 pageerror / 零 dialog', errors.length === 0 && dialogs.length === 0, JSON.stringify({ errors, dialogs }))
    /* 取每条的按钮文字留档（B5：无任何 .cf-btn） */
    const badBtn = await page.evaluate(() => document.querySelectorAll('.deliv .cf-btn').length)
    check('B5 交付卡里没有 .cf-btn', badBtn === 0, String(badBtn))
  }

  /* ── 失败页（?deliverPreview=fail）：F ── */
  const openedFail = await openSession(page, '?deliverPreview=fail')
  check('F0 失败场景（?deliverPreview=fail）能打开同一会话', openedFail, JSON.stringify(errors))
  if (openedFail) {
    const failsBefore = dialogs.length
    const errBefore = await page.evaluate(() => document.querySelectorAll('.deliv__err').length)
    check('F1 初始无行内报错', errBefore === 0, String(errBefore))
    await page.evaluate(() => {
      window.__ens3 = []
      const ns = window.deva.previews
      const orig = ns.ensure.bind(ns)
      ns.ensure = (sid, opts) => {
        const p = orig(sid, opts)
        p.then((r) => window.__ens3.push({ sid, opts, result: r }))
        return p
      }
    })
    const clickedFail = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.deliv__item')].find((el) =>
        (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('mobile-demo')
      )
      const b = [...(row?.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      if (!b) return false
      b.click()
      return true
    })
    const errInfo = await waitFn(
      page,
      () => {
        const err = document.querySelector('.deliv__err')
        if (!err) return null
        const prev = err.previousElementSibling
        const prevTitle = prev ? prev.querySelector('.deliv__main')?.getAttribute('title') || '' : ''
        return {
          text: (err.textContent || '').trim(),
          role: err.getAttribute('role') || '',
          hasIcon: !!err.querySelector('svg'),
          prevIsMobile: prevTitle.includes('mobile-demo'),
          prevIsItem: !!(prev && prev.classList.contains('deliv__item')),
          sw: err.scrollWidth,
          cw: err.clientWidth
        }
      },
      null,
      5000
    )
    check('F2 失败后行内出现报错（.deliv__err，role=alert，带警示图标）', !!errInfo && errInfo.role === 'alert' && errInfo.hasIcon, JSON.stringify(errInfo))
    const ens3 = await page.evaluate(() => window.__ens3)
    const msg = ens3.length ? ens3[0].result?.message || '' : ''
    const failEl = await page.$('.deliv')
    if (failEl) await failEl.screenshot({ path: path.join(OUT, 'rows-fail.png') }).catch(() => {})
    check(
      'F3 行内文本 = ensure 返回的 message（含「手机原型产物不存在」与产物路径约定，且无本仓绝对路径 / npm 脚本名），不是 toast / 弹窗',
      !!errInfo &&
        !!msg &&
        errInfo.text === msg &&
        msg.includes('手机原型产物不存在') &&
        msg.includes('out/mobile-preview/index.html') &&
        !/build:mobile-preview/.test(msg) &&
        /* 本仓尾巴：文案是给所有用户看的，不能出现本机绝对路径或本仓 npm 脚本名 */
        !/E:\\deva/i.test(msg) &&
        !/npm run/.test(msg) &&
        dialogs.length === failsBefore,
      JSON.stringify({ text: errInfo?.text, msg, dialogs: dialogs.length })
    )
    const failRow = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.deliv__item')].find((x) =>
        (x.querySelector('.deliv__main')?.getAttribute('title') || '').includes('mobile-demo')
      )
      if (!el) return null
      const b = [...(el.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      return {
        isProto: el.classList.contains('is-proto'),
        badge: (el.querySelector('.deliv__badge')?.textContent || '').trim() || null,
        btnDisabled: b ? !!b.disabled : null,
        btnSpin: b ? !!b.querySelector('svg.spin') : null
      }
    })
    check(
      'F4 失败后该行仍是未登记行（无原型徽标、按钮恢复可用、无转圈）',
      !!failRow && failRow.isProto === false && failRow.badge === null && failRow.btnDisabled === false && failRow.btnSpin === false,
      JSON.stringify(failRow)
    )
    check('F5 报错块紧跟对应那一行之后（previousElementSibling 是该原型行）', !!errInfo && errInfo.prevIsItem && errInfo.prevIsMobile, JSON.stringify(errInfo))
    check('F6 报错块不横向溢出（scrollWidth <= clientWidth）', !!errInfo && errInfo.sw <= errInfo.cw + 1, JSON.stringify({ sw: errInfo?.sw, cw: errInfo?.cw }))

    /* 重试：点击后旧报错先清掉（React 重渲染，轮询 500ms 内必须出现 0 条），失败后再出现且只有一条 */
    const clickedRetry = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.deliv__item')].find((el) =>
        (el.querySelector('.deliv__main')?.getAttribute('title') || '').includes('mobile-demo')
      )
      const b = [...(row?.querySelectorAll('.deliv__actions button') || [])].find((x) => (x.textContent || '').trim() === '重新登记')
      if (!b) return false
      b.click()
      return true
    })
    const cleared = clickedRetry
      ? await waitFn(page, () => (document.querySelectorAll('.deliv__err').length === 0 ? true : null), null, 800, 10)
      : null
    const errAgain = await waitFn(page, () => (document.querySelector('.deliv__err') ? true : null), null, 5000)
    await sleep(150)
    const errCount = await page.evaluate(() => document.querySelectorAll('.deliv__err').length)
    check(
      'F7 重试先清旧报错、失败后再显示且不叠成两条',
      !!cleared && !!errAgain && errCount === 1,
      JSON.stringify({ clickedRetry, cleared: !!cleared, errAgain: !!errAgain, errCount })
    )
    check('F8 失败链路零 pageerror', errors.length === 0, JSON.stringify(errors))
  }

  await page.close()
}

async function main() {
  /* 静态断言（读磁盘源码，与 --break 无关）。T1 要求正则断言跑在剥注释后的源码上，避免注释里的字样骗过判据。 */
  fs.mkdirSync(OUT, { recursive: true })
  const { stripComments } = require(path.join(QA, 'lib', 'strip-comments.cjs'))
  const cardSrc = stripComments(fs.readFileSync(path.join(RSRC, 'features', 'chat', 'DeliverablesCard.tsx'), 'utf8'))
  const sharedSrc = stripComments(fs.readFileSync(path.join(APP, 'src', 'shared', 'previews.ts'), 'utf8'))
  const mockSrc = stripComments(fs.readFileSync(path.join(RSRC, 'dev-mock', 'bridge.ts'), 'utf8'))
  check('S1 交付卡按钮用 .btn 体系（className="btn btn--sm"）且没用 .cf-btn', cardSrc.includes('className="btn btn--sm"') && !cardSrc.includes('.cf-btn'))
  check(
    'S2 路径判定单一来源：previewKindOfSource 只在 shared/previews.ts 定义，交付卡与 dev-mock 都从 shared import（渲染层不再自带一份）',
    /export function previewKindOfSource\(/.test(sharedSrc) &&
      !fs.existsSync(path.join(RSRC, 'features', 'chat', 'deliver-preview-kind.ts')) &&
      /previewKindOfSource/.test(cardSrc) &&
      /from '\.\.\/\.\.\/\.\.\/\.\.\/shared\/previews'/.test(cardSrc) &&
      /previewKindOfSource/.test(mockSrc) &&
      /from '\.\.\/\.\.\/\.\.\/shared\/previews'/.test(mockSrc)
  )

  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  startServer()
  const up = await waitServer(30000)
  if (!up) throw new Error('vite 没起来\n' + serverLog.slice(-2000))
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  let browser = null
  try {
    browser = await launchQaBrowser(puppeteer, {
      label: 'check-170-deliver-reregister',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu'],
      viewport: { width: 1280, height: 900 }
    })
    await run(browser)
  } finally {
    if (browser) await browser.close().catch(() => {})
    stopServer()
  }

  const fails = results.filter((r) => !r.good)
  if (BREAK) {
    const want = BREAK_WANT[BREAK] || []
    const red = fails.map((r) => r.id)
    const hit = want.every((id) => red.some((r) => r.startsWith(id)))
    console.log(`\n反向注入 --break=${BREAK}：期望变红 ${JSON.stringify(want)}；实际红 ${JSON.stringify(red)}`)
    if (!hit) {
      console.log('\n结论：FAIL —— 反向注入没让指定断言变红（断言可能是空断言）')
      process.exitCode = 1
    } else {
      console.log('\n结论：PASS —— 反向注入已让指定断言变红')
      process.exitCode = 0
    }
    return
  }
  if (fails.length) {
    console.log(`\n结论：FAIL —— ${fails.length} 条断言失败`)
    process.exitCode = 1
  } else {
    console.log(`\n结论：PASS —— ${results.length} 条断言全通过`)
    process.exitCode = 0
  }
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  stopServer()
  process.exit(1)
})

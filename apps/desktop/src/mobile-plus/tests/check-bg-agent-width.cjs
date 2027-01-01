#!/usr/bin/env node
/**
 * 手机端后台任务胶囊 / 弹层：`.mx-bg__agent` 不再写死 `max-width: 45%`（与桌面 #274/#275 同形态）。
 *
 * 根因：`plus.css` 的 `.mx .mx-bg__agent` 写死 `flex: none; max-width: 45%`，它处在两处「名称 + 右侧文本」行：
 *   1. 胶囊副标题 `.mx-bg__sub`：agent + step
 *   2. 弹层条目 `.mx-bg__imeta`：agent + 状态（进行中 / 已结束），右边还有停止按钮
 * 长名称在 45% 处就省略、右侧还有一大片空白；容器再宽也不会长，窄容器又固定吃掉 45%。
 *
 * 修法（同桌面端思路，取该行实际布局的等效写法）：两行改为 `display:grid; grid-auto-flow:column;
 * grid-auto-columns:auto; justify-content:start`（每段一列、按内容占宽，用 auto 列而不是定死两列，
 * 单段时也能占满整行再省略），`.mx-bg__agent` 去掉 flex:none 与 max-width:45%，只留 `min-width:0;
 * overflow:hidden; text-overflow:ellipsis; white-space:nowrap`，状态文字补 `white-space:nowrap`。
 * 放不下时两列一起收缩：短的一方保住内容，长的一方把剩余宽度用完再省略，省略号紧贴右侧文本，
 * 中间不留空白，也不横向溢出。（纯 flex 下 `flex:1 1 auto` 会让短 agent 被拉宽、或把 step 压成 0，实测不行，故用 grid。）
 *
 * 纯前端 + mock，无头 Chrome 320 / 390 / 900 三档：
 *   M mock 预览页（`?mock=1#o=mock-desk.mock-chat-blocks`）：胶囊 + 点开弹层（含超长 agent 样例 bg_2）
 *   H plus-harness 真实帧 `plus_chat_bg`：短/长 agent × 短/长 step 四组合 + 单段四组合（只有 agent / 只有 step）
 * 反向注入：
 *   node apps/desktop/src/mobile-plus/tests/check-bg-agent-width.cjs --break=old-agent-45
 *   （把 CSS 还原成旧的 flex + max-width:45% → 长 agent 断言必须变红；间隔内改磁盘、跑完还原）
 */
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn } = require('child_process')

const REPO = path.resolve(__dirname, '../../../../..')
const APP = path.join(REPO, 'apps/desktop')
const PORT = Number(process.env.QA274M_PORT || 5237)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const VITE_CFG = path.join(APP, 'vite.mobile-plus.config.ts')
const CSS = path.join(APP, 'src/mobile-plus/plus.css')

const OLD_SUB = `.mx .mx-bg__sub {
  display: flex;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--fg-subtle);
}`
const OLD_AGENT = `.mx .mx-bg__agent {
  flex: none;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}`
const OLD_STEP = `.mx .mx-bg__step {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}`
const OLD_IMETA = `.mx .mx-bg__imeta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: var(--fg-subtle);
}`

const { launchQaBrowser } = require(path.join(REPO, '.deva/qa/lib/qa-browser.cjs'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
const failedIds = []
function check(id, cond, detail) {
  if (cond) { pass++; console.log(`  PASS ${id}${detail !== undefined ? ` :: ${detail}` : ''}`) }
  else { fail++; failedIds.push(id); console.log(`  FAIL ${id}${detail !== undefined ? ` :: ${detail}` : ''}`) }
}

let server = null
let serverLog = ''
let origCss = null
/** 把 plus.css 里某个选择器的规则块整段换成旧写法（反向注入用，注释不参与匹配）。 */
function replaceRule(css, selector, repl) {
  const esc = selector.replace(/[.]/g, '\\.')
  const re = new RegExp(esc + ' \\{[^}]*\\}')
  if (!re.test(css)) throw new Error(`反向注入锚点未命中：plus.css 缺 ${selector} 规则`)
  return css.replace(re, repl)
}
function patchOld() {
  if (BREAK !== 'old-agent-45') return
  const cur = fs.readFileSync(CSS, 'utf8')
  if (!/\.mx-bg__agent \{[^}]*text-overflow: ellipsis/.test(cur)) throw new Error('反向注入锚点未命中：plus.css 不是本次修复后的写法')
  origCss = cur
  let next = cur
  next = replaceRule(next, '.mx .mx-bg__sub', OLD_SUB)
  next = replaceRule(next, '.mx .mx-bg__agent', OLD_AGENT)
  next = replaceRule(next, '.mx .mx-bg__step', OLD_STEP)
  next = replaceRule(next, '.mx .mx-bg__imeta', OLD_IMETA)
  fs.writeFileSync(CSS, next)
}
function restoreCss() {
  if (origCss != null) fs.writeFileSync(CSS, origCss)
  origCss = null
}
function startServer() {
  const viteBin = path.join(REPO, 'node_modules/vite/bin/vite.js')
  // 直接复用正式构建配置 vite.mobile-plus.config.ts，只用命令行覆盖监听地址与端口，避免手抄配置漂移。
  server = spawn(process.execPath, [viteBin, '--config', VITE_CFG, '--host', '127.0.0.1', '--port', String(PORT)], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  server.stdout.on('data', (d) => (serverLog += d.toString()))
  server.stderr.on('data', (d) => (serverLog += d.toString()))
}
function stopServer() {
  const pid = server && server.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else process.kill(pid, 'SIGTERM')
  } catch { /* ignore */ }
  server = null
}
function httpGet(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode || 0) })
    req.on('error', () => resolve(0))
    req.setTimeout(2000, () => { req.destroy(); resolve(0) })
  })
}
async function waitServer(timeout) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if ((await httpGet(BASE + '/index.html')) === 200) return true
    await sleep(300)
  }
  return false
}

const emitFrame = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
const overflow = (page) => page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }))

/** 胶囊副标题行量测：agent / step / sub 的几何与截断状态。 */
const measureSub = (page) =>
  page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const bx = (e) => {
      if (!e) return null
      const r = e.getBoundingClientRect()
      return { l: +r.left.toFixed(1), r: +r.right.toFixed(1), w: +r.width.toFixed(1), t: +r.top.toFixed(1), sw: e.scrollWidth, cw: e.clientWidth, text: e.textContent || '' }
    }
    const sub = q('.mx-bg__sub')
    const a = q('.mx-bg__agent')
    const st = q('.mx-bg__step')
    const textW = (e) => {
      if (!e) return 0
      const r = document.createRange()
      r.selectNodeContents(e)
      return +r.getBoundingClientRect().width.toFixed(1)
    }
    return {
      a: bx(a), s: bx(st), sub: bx(sub),
      sTextW: textW(st), aTextW: textW(a),
      gap: sub ? parseFloat(getComputedStyle(sub).columnGap || getComputedStyle(sub).gap) || 0 : 0
    }
  })

/** 弹层列表量测：每条 item 的 agent / 状态 / 停止按钮 / info 行几何。 */
const measureSheet = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('dialog.sheet .mx-bg__item')].map((li) => {
      const bx = (s) => {
        const e = li.querySelector(s)
        if (!e) return null
        const r = e.getBoundingClientRect()
        const rg = document.createRange()
        rg.selectNodeContents(e)
        const textW = +rg.getBoundingClientRect().width.toFixed(1)
        return { l: +r.left.toFixed(1), r: +r.right.toFixed(1), w: +r.width.toFixed(1), t: +r.top.toFixed(1), b: +r.bottom.toFixed(1), sw: e.scrollWidth, cw: e.clientWidth, textW, text: (e.textContent || '').slice(0, 12) }
      }
      const imeta = li.querySelector('.mx-bg__imeta')
      return {
        a: bx('.mx-bg__agent'), st: bx('.mx-bg__state-txt'), stop: bx('.mx-bg__stop'), info: bx('.mx-bg__info'), imeta: bx('.mx-bg__imeta'),
        gap: imeta ? parseFloat(getComputedStyle(imeta).columnGap || getComputedStyle(imeta).gap) || 0 : 0
      }
    })
  )

const mkPage = async (browser, width, errors) => {
  const page = await browser.newPage()
  await page.setViewport({ width, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  return page
}

const SHORT_AGENT = '后端'
const LONG_AGENT = '负责后台任务调度的超长成员名称样例用来验证胶囊弹层里的成员名在窄屏下能正常折行而不把状态和停止按钮挤出屏幕再补一些文字确保超过六十字'
const SHORT_STEP = '短步骤'
const LONG_STEP = '正在跑类型检查，等结果回来正在跑类型检查，等结果回来再延长一些确保超过容器宽度'

async function openHarness(browser, width, errors) {
  const page = await mkPage(browser, width, errors)
  await page.goto(BASE + '/plus-harness.html#o=harness-desk.s1', { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForSelector('.page--chat', { timeout: 15000 })
  await emitFrame(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'chat-bg'] })
  return page
}

const bgTask = (id, agent, step, running = true) => ({ id, title: '后台任务', running, ...(agent ? { agent } : {}), ...(step ? { step } : {}) })

async function main() {
  fs.mkdirSync(path.join(REPO, 'out'), { recursive: true })
  patchOld()
  startServer()
  let browser
  try {
    if (!(await waitServer(60000))) throw new Error(`dev server 未起来：${serverLog.slice(-800)}`)
    const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
    browser = await launchQaBrowser(puppeteer, {
      label: 'bg-agent-width',
      executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      args: ['--no-sandbox']
    })

    // ── M mock 预览页（纯前端 + mock）：默认数据下的胶囊 + 弹层 ─────────────────────
    for (const width of [320, 390, 900]) {
      const errors = []
      const page = await mkPage(browser, width, errors)
      try {
        await page.goto(BASE + '/index.html?mock=1#o=mock-desk.mock-chat-blocks', { waitUntil: 'domcontentloaded', timeout: 20000 })
        await page.waitForSelector('.mx-bg__step', { timeout: 15000 })
        // 胶囊：bg_1 短 agent「后端」+ 长 step → agent 保持内容宽，step 省略号贴右缘
        const cap = await measureSub(page)
        check(`M${width} 胶囊短 agent 保持内容宽度（不被拉伸）`, Math.abs(cap.a.w - cap.aTextW) <= 2, `agentW=${cap.a.w} agentTextW=${cap.aTextW}`)
        check(`M${width} 胶囊 agent 与 step 间距等于列间距`, Math.abs((cap.s.l - cap.a.r) - cap.gap) <= 0.6, `gap=${(cap.s.l - cap.a.r).toFixed(1)}`)
        check(`M${width} 胶囊 step 不溢出且行尾无多余空白`, cap.sub.sw <= cap.sub.cw + 1 && cap.s.sw <= cap.s.cw + 1 && (cap.s.sw > cap.s.cw + 1 ? Math.abs(cap.s.r - cap.sub.r) <= 1 : Math.abs(cap.s.w - cap.sTextW) <= 2), `stepW=${cap.s.w} stepTextW=${cap.sTextW} stepR=${cap.s.r} subR=${cap.sub.r}`)
        const ov1 = await overflow(page)
        check(`M${width} 胶囊页无横向溢出`, ov1.sw <= ov1.cw + 1, `${ov1.sw}/${ov1.cw}`)
        await page.screenshot({ path: path.join(REPO, 'out', `qa-274m-mock-capsule-${width}.png`) })

        // 弹层：bg_2 是超长 agent 样例 + 状态「进行中」+ 停止按钮
        await page.click('.mx-bg')
        await page.waitForSelector('dialog.sheet .mx-bg__item', { timeout: 8000 })
        await sleep(150)
        const items = await measureSheet(page)
        const long = items[1]
        const short = items[0]
        check(`M${width} 弹层短 agent 行保持自然宽度`, !!short && Math.abs(short.a.w - short.a.textW) <= 2 && short.st.sw <= short.st.cw + 1, JSON.stringify(short && { a: short.a.w, aTextW: short.a.textW, st: short.st.w }))
        check(`M${width} 弹层超长 agent 宽度用满右侧状态之外的空间（不再卡 45%）`, !!long && long.a.w > long.imeta.w * 0.45 + 20 && long.a.sw > long.a.cw + 1, `agentW=${long.a.w} imetaW=${long.imeta.w} 45%=${(long.imeta.w * 0.45).toFixed(1)}`)
        check(`M${width} 弹层超长 agent 省略号紧贴状态文字（无大段空白）`, Math.abs((long.st.l - long.a.r) - long.gap) <= 0.6 && long.st.b - long.st.t <= 20 && long.st.sw <= long.st.cw + 1, `gap=${(long.st.l - long.a.r).toFixed(1)} stH=${(long.st.b - long.st.t).toFixed(1)}`)
        check(`M${width} 弹层状态文字单行不折行`, long.st.b - long.st.t <= 20 && long.st.sw <= long.st.cw + 1, `stH=${(long.st.b - long.st.t).toFixed(1)} sw=${long.st.sw}/${long.st.cw}`)
        check(`M${width} 弹层状态文字贴 info 右缘（与停止按钮相邻、无空白）`, Math.abs(long.st.r - long.info.r) <= 1 && long.st.sw <= long.st.cw + 1, `stR=${long.st.r} infoR=${long.info.r}`)
        check(`M${width} 弹层停止按钮仍在屏内未被挤出`, !!long.stop && long.stop.r <= width - 4 && long.stop.sw <= long.stop.cw + 1, JSON.stringify(long.stop && { l: long.stop.l, r: long.stop.r }))
        const ov2 = await overflow(page)
        check(`M${width} 弹层无横向溢出`, ov2.sw <= ov2.cw + 1, `${ov2.sw}/${ov2.cw}`)
        await page.screenshot({ path: path.join(REPO, 'out', `qa-274m-mock-sheet-${width}.png`) })
        check(`M${width} 无 pageerror`, errors.length === 0, errors.join(' | '))
      } finally { await page.close().catch(() => {}) }
    }

    // ── H harness 真实帧：短/长 agent × 短/长 step 四种组合（390 与 900）────────────────
    const combos = [
      { key: 'shortAgent_shortStep', agent: SHORT_AGENT, step: SHORT_STEP },
      { key: 'shortAgent_longStep', agent: SHORT_AGENT, step: LONG_STEP },
      { key: 'longAgent_shortStep', agent: LONG_AGENT, step: SHORT_STEP },
      { key: 'longAgent_longStep', agent: LONG_AGENT, step: LONG_STEP },
      { key: 'onlyLongAgent', agent: LONG_AGENT, step: undefined },
      { key: 'onlyShortAgent', agent: SHORT_AGENT, step: undefined },
      { key: 'onlyLongStep', agent: undefined, step: LONG_STEP },
      { key: 'onlyShortStep', agent: undefined, step: SHORT_STEP }
    ]
    for (const width of [320, 390, 900]) {
      const errors = []
      const page = await openHarness(browser, width, errors)
      try {
        for (const c of combos) {
          await emitFrame(page, { t: 'plus_chat_bg', sid: 's1', list: [bgTask('t1', c.agent, c.step), bgTask('t2', SHORT_AGENT, undefined, false)] })
          await sleep(120)
          const m = await measureSub(page)
          const pref = `H${width} ${c.key}`
          check(`${pref} sub 不横向溢出`, m.sub.sw <= m.sub.cw + 1, `sub ${m.sub.sw}/${m.sub.cw}`)
          if (m.a) check(`${pref} agent 宽度不是容器 45%`, Math.abs(m.a.w - (m.sub.w * 0.45)) > 4, `agentW=${m.a.w} subW=${m.sub.w}`)
          if (m.a && m.s) check(`${pref} agent 与 step 间距等于列间距`, Math.abs((m.s.l - m.a.r) - m.gap) <= 0.6, `gap=${(m.s.l - m.a.r).toFixed(1)}`)
          if (c.key.startsWith('only')) {
            check(`${pref} 单段时内容不溢出且盒子不超出 sub`, !!((m.a || m.s).r <= m.sub.r + 1), JSON.stringify({ a: m.a && m.a.w, s: m.s && m.s.w, subR: m.sub.r }))
            if (c.key === 'onlyLongAgent' || c.key === 'onlyLongStep') {
              const el = m.a || m.s
              check(`${pref} 单段超长时放得下则贴合内容、放不下则铺满 sub 后省略`, el.sw <= el.cw + 1 ? Math.abs(el.w - el.sw) <= 2 : Math.abs(el.r - m.sub.r) <= 1, `w=${el.w} sw=${el.sw} r=${el.r} subR=${m.sub.r}`)
            } else {
              const el = m.a || m.s
              check(`${pref} 单段短文本保持内容宽不被拉伸`, Math.abs(el.w - el.sw) <= 2 && el.r < m.sub.r - 1, `w=${el.w} sw=${el.sw} subR=${m.sub.r}`)
            }
          }
          if (m.a && m.s) check(`${pref} 行尾无多余空白（截断即贴右缘，放得下则盒子贴合文字）`, m.s.sw <= m.s.cw + 1 ? Math.abs(m.s.w - m.sTextW) <= 2 : Math.abs(m.s.r - m.sub.r) <= 1, `s ${m.s.sw}/${m.s.cw} w=${m.s.w} textW=${m.sTextW} sR=${m.s.r} subR=${m.sub.r}`)
          if (c.key === 'longAgent_shortStep') {
            // 核心场景：长 agent 被截断的同时短 step 完整可见，且省略号紧贴 step
            check(`${pref} 长 agent 截断且短 step 完整可见`, m.a.sw > m.a.cw + 1 && m.s.sw <= m.s.cw + 1, `a ${m.a.sw}/${m.a.cw} s ${m.s.sw}/${m.s.cw}`)
            check(`${pref} step 贴 sub 右缘且行尾无大片空白（不再卡 45%）`, Math.abs(m.s.w - m.sTextW) <= 2 && m.sub.r - (m.s.l + m.sTextW) <= 1.5, `sW=${m.s.w} sTextW=${m.sTextW} sR=${m.s.r} subR=${m.sub.r}`)
            await page.screenshot({ path: path.join(REPO, 'out', `qa-274m-harness-longAgent-${width}.png`) })
          }
          if (c.key === 'longAgent_longStep') {
            check(`${pref} 两段都按实际宽度收缩且各自截断`, m.a.sw > m.a.cw + 1 && m.s.sw > m.s.cw + 1 && Math.abs(m.s.r - m.sub.r) <= 1, `a ${m.a.sw}/${m.a.cw} s ${m.s.sw}/${m.s.cw} sR=${m.s.r}/${m.sub.r}`)
          }
          if (c.key === 'shortAgent_longStep') {
            check(`${pref} 短 agent 保持内容宽且不被拉伸`, Math.abs(m.a.w - m.aTextW) <= 2 && m.a.sw <= m.a.cw + 1 && m.sub.sw <= m.sub.cw + 1 && (m.s.sw <= m.s.cw + 1 || Math.abs(m.s.r - m.sub.r) <= 1), `a=${m.a.w} aTextW=${m.aTextW} s ${m.s.sw}/${m.s.cw}`)
          }
          if (c.key === 'shortAgent_shortStep') {
            check(`${pref} 两段都短时都按内容宽完整显示（不被拉宽）`, Math.abs(m.a.w - m.aTextW) <= 2 && Math.abs(m.s.w - m.sTextW) <= 1.5 && m.s.sw <= m.s.cw + 1 && m.a.sw <= m.a.cw + 1, `a=${m.a.w} aTextW=${m.aTextW} s=${m.s.w} sTextW=${m.sTextW}`)
          }
        }
        // 弹层：在 harness 下用真实帧列出全部组合
        await emitFrame(page, {
          t: 'plus_chat_bg', sid: 's1',
          list: [bgTask('t1', LONG_AGENT, SHORT_STEP), bgTask('t2', LONG_AGENT, LONG_STEP), bgTask('t3', SHORT_AGENT, LONG_STEP), bgTask('t4', SHORT_AGENT, undefined, false), bgTask('t5', undefined, undefined)]
        })
        await sleep(150)
        await page.click('.mx-bg')
        await page.waitForSelector('dialog.sheet .mx-bg__item', { timeout: 8000 })
        await sleep(150)
        const items = await measureSheet(page)
        const it = items[0]
        const pref = `H${width} sheet`
        check(`${pref} 长 agent 宽用满（不卡 45%）且省略号贴状态文字`, it.a.w > it.imeta.w * 0.45 + 20 && it.a.sw > it.a.cw + 1 && Math.abs(it.st.l - it.a.r - it.gap) <= 0.6, `a=${it.a.w}/${it.a.sw} imeta=${it.imeta.w} gap=${(it.st.l - it.a.r).toFixed(1)}`)
        check(`${pref} 状态文字贴 info 右缘、单行未折行`, Math.abs(it.st.r - it.info.r) <= 1 && it.st.b - it.st.t <= 20 && it.st.sw <= it.st.cw + 1, `stR=${it.st.r} infoR=${it.info.r} stH=${(it.st.b - it.st.t).toFixed(1)}`)
        check(`${pref} 超长 agent 与状态单行且无溢出`, it.a.sw > it.a.cw + 1 && it.st.sw <= it.st.cw + 1 && it.imeta.sw <= it.imeta.cw + 1, `a ${it.a.sw}/${it.a.cw} st ${it.st.sw}/${it.st.cw} imeta ${it.imeta.sw}/${it.imeta.cw}`)
        const empty = items[4]
        check(`${pref} 无 agent 时只有状态文字：贴 info 左缘、不被拉宽、单行不溢出`, !!empty && !empty.a && Math.abs(empty.st.l - empty.info.l) <= 1 && Math.abs(empty.st.w - empty.st.textW) <= 2 && empty.st.b - empty.st.t <= 20 && empty.st.sw <= empty.st.cw + 1 && empty.imeta.sw <= empty.imeta.cw + 1, JSON.stringify(empty && { stL: empty.st.l, infoL: empty.info.l, stW: empty.st.w, stTextW: empty.st.textW, stH: +(empty.st.b - empty.st.t).toFixed(1) }))
        check(`${pref} 停止按钮仍在屏内`, !!it.stop && it.stop.r <= width - 4, JSON.stringify(it.stop && { r: it.stop.r }))
        const ov = await overflow(page)
        check(`${pref} 弹层无横向溢出`, ov.sw <= ov.cw + 1, `${ov.sw}/${ov.cw}`)
        check(`H${width} 无 pageerror`, errors.length === 0, errors.join(' | '))
        await page.screenshot({ path: path.join(REPO, 'out', `qa-274m-harness-sheet-${width}.png`) })
      } finally { await page.close().catch(() => {}) }
    }

    console.log(`\n[qa] ${pass} pass / ${fail} fail`)
    if (BREAK) {
      const hit = failedIds.some((id) => /longAgent_shortStep|弹层超长 agent|sheet 长 agent/.test(id))
      console.log(hit ? `[反向通过] old-agent-45 注入让长 agent 断言变红（${failedIds.length} 项失败）` : `[反向失败] old-agent-45 注入后长 agent 断言仍绿（注入没生效）`)
      process.exitCode = hit ? 0 : 1
      return
    }
    process.exitCode = fail === 0 ? 0 : 1
  } finally {
    if (browser) await browser.close().catch(() => {})
    stopServer()
    restoreCss()
  }
}

main().catch((e) => {
  console.error(e)
  restoreCss()
  stopServer()
  process.exit(1)
})

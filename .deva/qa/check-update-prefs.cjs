#!/usr/bin/env node
/**
 * #277 判据（界面层）：设置 › 更新 —— 更新源前缀、公共 GitHub 代理开关、首选源与测速。
 *
 * 走真实渲染层（esbuild 打包 `renderer/src/main.tsx` + dev-mock 假桥，file:// 无头 Chrome），
 * 不断言内部状态，只断界面真把它显示出来、真会刷新：
 *
 *   U1 结构：标题「更新」+ `.cf-set` 四行（接收预览版更新 / 更新源前缀 / 使用公共 GitHub 代理加速 / 首选源），
 *      无横向溢出；首选源的值不含中点 `·`（design-system 第 12 条）。
 *   U2 缺省态：输入框回填 mock 缺省前缀（超长 URL）、placeholder `https://120.46.60.188`；两个开关都关；
 *      首选源显示缺省前缀的 host + `1.0 MB/s`（mock 缺省态）。
 *   U3 切换预览通道后测速报告重新取一次（#277 第三轮审查修的缺陷）：给 `getSources` 挂探针（第 n 次调用
 *      返回不同的首选），点「接收预览版更新」→ 调用数 +1、开关翻到开、首选源换成新报告里的源与速度。
 *   U4 重复切换：再点一次 → 调用数再 +1、开关回关、首选源换成第二份报告；第三下又换回第一份。
 *   U5 只填 host 的前缀保存：填 `120.46.60.188` → 保存 → 回填 `https://120.46.60.188`、弹成功 toast、
 *      无行内报错、报告重取一次且首选源变成 `120.46.60.188` `1.5 MB/s`。
 *   U6 清空 = 预置源：清空保存 → 输入框空、toast「已清空」、首选源落回预置 feed `120.46.60.188` `256 KB/s`。
 *   U7 错误态与恢复：`ftp://bad` 保存 → 行内 `.cf-schedprev.is-invalid` 报错、输入保留原值、不弹成功 toast、
 *      主进程值不变、报告不重取；改输入即清错；改对后保存成功。
 *   U8 未测速三种来源：`expired`（一条 chosen 都没有）、`placeholder`（chosen 有但 measuredAt 为 null）、
 *      `sources: []`（空报告）→ 都显示「未测速」且没有速度段；且报告本身的 `speedBps` / `ttfbMs` / `measuredAt`
 *      在过期与占位两种态下全是 null（旧速不留）；恢复后仍显示 host + 速度。
 *   U9 公共代理开关（冷缓存）：`__previewUpdateSourcesMode('cold')`（feed 侧没有缓存条目）再开代理 → 报告重取、
 *      候选里出现三条公共代理、首选源变成 `wget.la` `2.0 MB/s`；关掉后代理行消失、首选源「未测速」。
 *   U9b feed 可达（有缓存条目）时开代理 → 报告重取但候选里仍不出现代理行（同主进程 feedReachable 口径），
 *      首选源仍是 feed `120.46.60.188` `1.5 MB/s`。
 *   U10 900 宽：无横向溢出、超长 host 省略且速度段不被压掉。
 *   U11 600 宽：无横向溢出、输入框不窄于 96px、首选源标签仍单行（`.cf-srcrow` 的 `flex: none`）、host 省略、速度段可见。
 *   U12 全程无 pageerror / console error。
 *   U13 并发 / 防重入：预览开关同一时刻连点两下 → 只翻一次（停在开）、按钮不卡在禁用态。
 *
 * 所有断言共用同一个页面（按上序执行）；U10/U11 前整页 reload 回 mock 缺省态（长 host），保证量的是缺省数据。
 *
 * 反向注入（`--break=<名>`，内存里改源码，不碰磁盘）：
 *   no-refresh        `toggleAcceptPreview` 成功后不再 `loadSources()`（退回第 2 轮的原样）→ U3 / U4 必须红
 *   no-shortcut       `normalizeSourcePrefix` 不补 `https://`（退回旧的 normalizeMirrorUrl 口径）→ U5 必须红
 *   no-flex-none      首选源那行的标签不再 `flex: none`（长 host 会把「首选源」挤成两行）→ U11 必须红
 *   expired-keeps-speed mock 的 expired 态仍把旧 `speedBps` / `ttfbMs` 留给报告 → U8 必须红
 *   proxy-when-feed   mock 不管 feed 有没有缓存条目都列代理行 → U9b 必须红
 *
 * 用法：
 *   node .deva/qa/check-update-prefs.cjs
 *   node .deva/qa/check-update-prefs.cjs --break=no-refresh
 * 产物：.deva/qa/dist/update-prefs/*.png
 * 退出码：0 全通过（注入模式下 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const OUT = path.join(QA, 'dist', 'update-prefs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

const BREAK_ANCHOR = {
  // 切完预览通道不重取报告（第 2 轮的原样）→ U3 / U4 红
  'no-refresh': {
    file: 'renderer/src/redesign/UpdatePrefsPane.tsx',
    from: [
      '        setAcceptPreview(next)',
      '        // #277 通道（正式 / 预览）决定候选源与 feed 频道，切换后测速报告跟着变，重新取一次',
      '        loadSources()'
    ].join('\n'),
    to: ['        setAcceptPreview(next)'].join('\n')
  },
  // 无协议前缀不补 https://（旧 normalizeMirrorUrl 口径）→ U5 红
  'no-shortcut': {
    file: 'shared/update.ts',
    from: '  const withScheme = /^[a-z][a-z0-9+.-]*:\\/\\//i.test(s) ? s : `https://${s}`',
    to: '  const withScheme = s'
  },
  // 首选源标签不 flex:none → 600 宽下长 host 把「首选源」挤成两行 → U11 红
  'no-flex-none': {
    file: 'renderer/src/redesign/redesign.css',
    from: '.cf-set__row.cf-srcrow .cf-set__label {\n  flex: none;\n}',
    to: '.cf-set__row.cf-srcrow .cf-set__label {\n  flex: 0 1 auto;\n}'
  },
  // mock 的 expired 态仍把旧 speedBps / ttfbMs 留给报告（本轮修的缺陷 1）→ U8 红
  'expired-keeps-speed': {
    file: 'renderer/src/dev-mock/bridge.ts',
    from: '        speedBps: measured ? speedBps : null,\n        ttfbMs: measured ? ttfbMs : null,',
    to: '        speedBps: speedBps,\n        ttfbMs: ttfbMs,'
  },
  // mock 不管 feed 有没有缓存条目都列代理行（本轮修的缺陷 2）→ U9b 红
  'proxy-when-feed': {
    file: 'renderer/src/dev-mock/bridge.ts',
    from: '    if (!feedReachable) {',
    to: '    if (true) {'
  }
}
const BREAK_WANT = {
  'no-refresh': ['U3', 'U4'],
  'no-shortcut': ['U5'],
  'no-flex-none': ['U11'],
  'expired-keeps-speed': ['U8'],
  'proxy-when-feed': ['U9b']
}

const results = []
function check(id, label, fn) {
  let p
  try {
    p = fn()
  } catch (e) {
    p = ['断言抛错：' + (e && e.message)]
  }
  const ok = p === true || (Array.isArray(p) && p.length === 0)
  results.push({ id, label, ok, p })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id} ${label}`)
  if (!ok) for (const x of Array.isArray(p) ? p : [String(p)]) console.log('       → ' + x)
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-277-update-prefs-'))
  const anchorHits = []
  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const a = BREAK_ANCHOR[BREAK]
      if (!a) throw new Error(`未知的 --break=${BREAK}`)
      const loader = a.file.endsWith('.css') ? 'css' : a.file.endsWith('.tsx') ? 'tsx' : 'ts'
      const filter = a.file.endsWith('.css') ? /\.css$/ : /\.(ts|tsx)$/
      b.onLoad({ filter }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        if (!norm.endsWith('/' + a.file)) return null
        const src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        const hits = src.split(a.from).length - 1
        anchorHits.push({ file: a.file, hits })
        if (hits !== 1)
          throw new Error(
            `--break=${BREAK} 的锚点在 ${a.file} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(a.from.slice(0, 60))}`
          )
        return { contents: src.replace(a.from, () => a.to), loader }
      })
    }
  }

  await esbuild.build({
    plugins: [breakPlugin],
    entryPoints: [path.join(SRC, 'renderer/src/main.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  const browser = await launchQaBrowser(puppeteer, {
    label: '277-update-prefs',
    executablePath: chromePath,
    args: ['--no-sandbox']
  })
  const errs = []
  const f = {}
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console: ' + m.text())
    })
    await page.setViewport({ width: 1280, height: 900 })
    /* 每次加载都从干净状态起：清掉上一轮留下的 mock 配置（v4 缓存）与语言，固定 zh-CN 好断中文文案。 */
    await page.evaluateOnNewDocument(() => {
      try {
        localStorage.clear()
        localStorage.setItem('deva.locale', 'zh-CN')
      } catch {
        /* ignore */
      }
    })
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(1800)

    const q = (fn, ...args) => page.evaluate(fn, ...args)
    const shot = (name) =>
      page.screenshot({ path: path.join(OUT, name), fullPage: false, animations: 'disabled' })

    /** 点左栏「设置」→ 设置导航「更新」→ 等 `.cf-set` 出来。 */
    const openUpdatePane = async () => {
      await q(() => {
        const btn = [...document.querySelectorAll('button')].find(
          (b) => (b.getAttribute('aria-label') || b.getAttribute('title') || '') === '设置'
        )
        if (!btn) throw new Error('左栏没有「设置」按钮')
        btn.click()
      })
      await page.waitForSelector('.cf-modal', { timeout: 8000 })
      await q(() => {
        const tab = [...document.querySelectorAll('.cf-nav__item')].find((b) => (b.textContent || '').trim() === '更新')
        if (!tab) throw new Error('设置导航里没有「更新」')
        tab.click()
      })
      await page.waitForSelector('.cf-pane .cf-set', { timeout: 8000 })
      await sleep(500)
    }

    /** 整个「更新」面板的快照：只读 DOM / 几何，不碰组件内部状态。 */
    const paneSnap = () =>
      q(() => {
        const pane = document.querySelector('.cf-pane')
        const rows = [...(pane?.querySelectorAll('.cf-set__row') || [])]
        const sws = [...(pane?.querySelectorAll('.cf-set__row .cf-switch') || [])]
        const input = pane?.querySelector('input.cf-input')
        const host = pane?.querySelector('.cf-srcval__host')
        const speed = pane?.querySelector('.cf-srcval__speed')
        const val = pane?.querySelector('.cf-srcval')
        const srcRow = pane?.querySelector('.cf-set__row.cf-srcrow')
        const srcLabel = srcRow?.querySelector('.cf-set__label') || null
        const lineCount = (el) => {
          if (!el) return 0
          const r = document.createRange()
          r.selectNodeContents(el)
          return r.getClientRects().length
        }
        const rect = (el) => (el ? el.getBoundingClientRect() : null)
        return {
          title: (pane?.querySelector('.cf-pane__title')?.textContent || '').trim(),
          rowLabels: rows.map((r) => (r.querySelector('.cf-set__label')?.textContent || '').trim()),
          toggles: sws.map((s) => s.getAttribute('aria-pressed') === 'true'),
          swDisabled: sws.map((s) => s.disabled),
          inputValue: input ? input.value : null,
          placeholder: input ? input.getAttribute('placeholder') : null,
          inputW: rect(input) ? Math.round(rect(input).width) : 0,
          valText: (val?.textContent || '').trim(),
          hostText: (host?.textContent || '').trim(),
          hostTitle: host?.getAttribute('title') || null,
          hostClipped: host ? host.scrollWidth > host.clientWidth + 1 : false,
          hostW: rect(host) ? Math.round(rect(host).width) : 0,
          speedText: (speed?.textContent || '').trim(),
          speedW: rect(speed) ? Math.round(rect(speed).width) : 0,
          srcLabelLines: lineCount(srcLabel),
          err: (pane?.querySelector('.cf-schedprev.is-invalid')?.textContent || '').trim() || null,
          /* toast 会堆叠（每条 3.5 秒才消失），取最后一条 = 本次动作刚弹的那条 */
          toast: (() => {
            const all = [...document.querySelectorAll('.toast .toast__msg')]
            return (all[all.length - 1]?.textContent || '').trim() || null
          })(),
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : 0
        }
      })

    /** 等所有会禁用控件的异步动作结束（开关 / 保存按钮都恢复可点）。 */
    const waitIdle = async () => {
      await sleep(100)
      await page.waitForFunction(
        () => {
          const sws = [...document.querySelectorAll('.cf-pane .cf-switch')]
          const btn = document.querySelector('.cf-pane .btn--primary')
          return sws.every((s) => !s.disabled) && (!btn || !btn.disabled)
        },
        { timeout: 4000 }
      )
      await sleep(200)
    }

    const clickToggle = async (idx) => {
      await q((i) => {
        const sws = [...document.querySelectorAll('.cf-pane .cf-set__row .cf-switch')]
        const s = sws[i]
        if (!s) throw new Error('找不到第 ' + i + ' 个开关')
        s.click()
      }, idx)
      await waitIdle()
    }

    const clickSave = async () => {
      await q(() => {
        const b = document.querySelector('.cf-pane .btn--primary')
        if (!b) throw new Error('找不到保存按钮')
        b.click()
      })
      await waitIdle()
      await sleep(150)
    }

    const setInput = async (v) => {
      await q((val) => {
        const input = document.querySelector('.cf-pane input.cf-input')
        if (!input) throw new Error('找不到更新源前缀输入框')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, val)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }, v)
      await sleep(120)
    }

    const getMirror = () => q(() => window.deva.update.getMirror())

    /**
     * 给 `window.deva.update.getSources` 挂探针：记调用次数；`alternate` 模式下第 n 次返回一份不同的报告
     * （奇数 → 120.46.60.188 1.5 MB/s，偶数 → wget.la 2.0 MB/s），用来证明「切换后确实重取了报告并重绘」。
     * `passthrough` 模式下照旧走 mock 的 getSources（仍计数）。
     */
    const setSourcesProbe = async (mode) => {
      await q((m) => {
        const u = window.deva.update
        if (!window.__qaOrigGetSources) {
          window.__qaOrigGetSources = u.getSources.bind(u)
          window.__qaGetSourcesCalls = 0
          u.getSources = () => {
            window.__qaGetSourcesCalls += 1
            const n = window.__qaGetSourcesCalls
            if (window.__qaSourcesMode === 'alternate') {
              const odd = n % 2 === 1
              return Promise.resolve({
                sources: [
                  {
                    prefix: odd ? 'https://120.46.60.188' : 'https://wget.la',
                    kind: odd ? 'feed' : 'proxy',
                    speedBps: odd ? 1572864 : 2097152,
                    ttfbMs: 80,
                    chosen: true,
                    measuredAt: Date.now() - 1000
                  }
                ]
              })
            }
            return window.__qaOrigGetSources()
          }
        }
        window.__qaSourcesMode = m
      }, mode)
    }
    const sourceCalls = () => q(() => window.__qaGetSourcesCalls)

    await openUpdatePane()

    // ── U1 / U2：结构与缺省态 ────────────────────────────────────────────────
    f.s0 = await paneSnap()
    await shot('277-update-prefs-default.png')
    f.mirror0 = await getMirror()

    check('U1', '设置 › 更新四行结构齐、无横向溢出、首选源不含中点', () => {
      const p = []
      const s = f.s0
      if (s.title !== '更新') p.push('标题不是「更新」：' + JSON.stringify(s.title))
      const want = ['接收预览版更新', '更新源前缀', '使用公共 GitHub 代理加速', '首选源']
      if (JSON.stringify(s.rowLabels) !== JSON.stringify(want))
        p.push('四行标签不是预期的：' + JSON.stringify(s.rowLabels))
      if (s.toggles.length !== 2) p.push('开关数量应为 2，实为 ' + s.toggles.length)
      if (s.docOverflow > 0) p.push('页面横向溢出 ' + s.docOverflow + 'px')
      if (s.paneOverflow > 0) p.push('面板横向溢出 ' + s.paneOverflow + 'px')
      if (s.valText.includes('·')) p.push('首选源文本里有中点：' + JSON.stringify(s.valText))
      return p
    })

    check('U2', '缺省态：回填缺省前缀、placeholder 为 120.46.60.188、两开关关、首选源为缺省前缀 1.0 MB/s', () => {
      const p = []
      const s = f.s0
      if (!s.inputValue || !s.inputValue.startsWith('https://') || s.inputValue.length < 40)
        p.push('输入框没有回填缺省前缀（超长样例）：' + JSON.stringify(s.inputValue))
      if (s.placeholder !== 'https://120.46.60.188') p.push('placeholder 不是 https://120.46.60.188：' + JSON.stringify(s.placeholder))
      if (JSON.stringify(s.toggles) !== JSON.stringify([false, false]))
        p.push('两个开关缺省应都关：' + JSON.stringify(s.toggles))
      if (!s.hostText || s.hostText.length < 40) p.push('首选源 host 不是缺省长 host：' + JSON.stringify(s.hostText))
      if (s.speedText !== '1.0 MB/s') p.push('首选源速度不是 1.0 MB/s：' + JSON.stringify(s.speedText))
      if (s.hostTitle !== s.inputValue) p.push('首选源 host 的 title 应等于缺省前缀（完整前缀）：' + JSON.stringify(s.hostTitle))
      if (s.err !== null) p.push('缺省态不该有行内报错：' + JSON.stringify(s.err))
      return p
    })

    // ── U3 / U4：切换预览通道后报告重取（#277 第三轮修的核心） ────────────────
    await setSourcesProbe('alternate')
    const callsBeforeToggle = await sourceCalls()
    f.srcRowTextBefore = f.s0.valText
    await clickToggle(0)
    f.s3 = await paneSnap()
    f.calls3 = await sourceCalls()

    check('U3', '切预览通道后 getSources 重取一次、开关翻开、首选源换成新报告的源与速度', () => {
      const p = []
      const s = f.s3
      if (f.calls3 !== callsBeforeToggle + 1)
        p.push('切换后 getSources 调用次数应为 ' + (callsBeforeToggle + 1) + '，实为 ' + f.calls3 + '（没重取报告）')
      if (s.toggles[0] !== true) p.push('预览开关没翻开：' + JSON.stringify(s.toggles))
      if (s.hostText !== '120.46.60.188') p.push('首选源 host 没换成新报告的 120.46.60.188：' + JSON.stringify(s.hostText))
      if (s.speedText !== '1.5 MB/s') p.push('首选源速度没换成新报告的 1.5 MB/s：' + JSON.stringify(s.speedText))
      return p
    })

    await clickToggle(0)
    f.s4a = await paneSnap()
    f.calls4a = await sourceCalls()
    await clickToggle(0)
    f.s4b = await paneSnap()
    f.calls4b = await sourceCalls()

    check('U4', '重复切换两次：每次重取一次报告、开关与首选源来回正确切换', () => {
      const p = []
      if (f.calls4a !== f.calls3 + 1) p.push('第二次切换后调用次数应为 ' + (f.calls3 + 1) + '，实为 ' + f.calls4a)
      if (f.s4a.toggles[0] !== false) p.push('第二次切换后开关应回关：' + JSON.stringify(f.s4a.toggles))
      if (f.s4a.hostText !== 'wget.la' || f.s4a.speedText !== '2.0 MB/s')
        p.push('第二次切换后首选源应为 wget.la 2.0 MB/s：' + JSON.stringify([f.s4a.hostText, f.s4a.speedText]))
      if (f.calls4b !== f.calls4a + 1) p.push('第三次切换后调用次数应为 ' + (f.calls4a + 1) + '，实为 ' + f.calls4b)
      if (f.s4b.toggles[0] !== true) p.push('第三次切换后开关应又翻开：' + JSON.stringify(f.s4b.toggles))
      if (f.s4b.hostText !== '120.46.60.188' || f.s4b.speedText !== '1.5 MB/s')
        p.push('第三次切换后首选源应回到 120.46.60.188 1.5 MB/s：' + JSON.stringify([f.s4b.hostText, f.s4b.speedText]))
      return p
    })

    // 后面都走 mock 自己的 getSources（仍旧计数）
    await setSourcesProbe('passthrough')

    // ── U5：只填 host 的前缀保存 ─────────────────────────────────────────────
    const callsBefore5 = await sourceCalls()
    await setInput('120.46.60.188')
    await clickSave()
    f.s5 = await paneSnap()
    f.calls5 = await sourceCalls()
    f.mirror5 = await getMirror()

    check('U5', '只填 host 的前缀保存成功：回填 https://120.46.60.188、成功 toast、报告重取且首选源跟着变', () => {
      const p = []
      const s = f.s5
      if (s.inputValue !== 'https://120.46.60.188') p.push('输入框没回填 https://120.46.60.188：' + JSON.stringify(s.inputValue))
      if (f.mirror5 !== 'https://120.46.60.188') p.push('getMirror 不是 https://120.46.60.188：' + JSON.stringify(f.mirror5))
      if (s.err !== null) p.push('不该有行内报错：' + JSON.stringify(s.err))
      if (!s.toast || !s.toast.includes('已保存')) p.push('没弹「已保存」toast：' + JSON.stringify(s.toast))
      if (f.calls5 !== callsBefore5 + 1) p.push('保存后 getSources 应重取一次：' + callsBefore5 + ' → ' + f.calls5)
      if (s.hostText !== '120.46.60.188' || s.speedText !== '1.5 MB/s')
        p.push('首选源应为 120.46.60.188 1.5 MB/s：' + JSON.stringify([s.hostText, s.speedText]))
      return p
    })

    // ── U6：清空 = 预置源 ───────────────────────────────────────────────────
    const callsBefore6 = await sourceCalls()
    await setInput('')
    await clickSave()
    f.s6 = await paneSnap()
    f.mirror6 = await getMirror()
    f.calls6 = await sourceCalls()

    check('U6', '清空保存 = 用预置源：输入框空、toast「已清空」、首选源落回预置 feed 256 KB/s', () => {
      const p = []
      const s = f.s6
      if (s.inputValue !== '') p.push('清空后输入框应为空：' + JSON.stringify(s.inputValue))
      if (f.mirror6 !== '') p.push('清空后 getMirror 应为空串：' + JSON.stringify(f.mirror6))
      if (!s.toast || !s.toast.includes('已清空')) p.push('没弹「已清空」toast：' + JSON.stringify(s.toast))
      if (f.calls6 !== callsBefore6 + 1) p.push('清空保存后 getSources 应重取一次：' + callsBefore6 + ' → ' + f.calls6)
      if (s.hostText !== '120.46.60.188' || s.speedText !== '256 KB/s')
        p.push('首选源应为预置 feed 120.46.60.188 256 KB/s：' + JSON.stringify([s.hostText, s.speedText]))
      return p
    })

    // ── U7：错误态与恢复 ─────────────────────────────────────────────────────
    const callsBefore7 = await sourceCalls()
    const mirrorBefore7 = await getMirror()
    f.toastBefore7 = (await paneSnap()).toast
    await setInput('ftp://bad')
    await clickSave()
    f.s7bad = await paneSnap()
    f.mirror7bad = await getMirror()
    f.calls7bad = await sourceCalls()
    // 改输入即清错；改对后保存成功
    await setInput('https://120.46.60.188')
    f.s7typed = await paneSnap()
    await clickSave()
    f.s7ok = await paneSnap()
    f.mirror7ok = await getMirror()

    check('U7', '非法前缀保存被拒：行内 .cf-schedprev.is-invalid 报错、保留输入、不 toast、值不变、不重取报告；改对后恢复', () => {
      const p = []
      const b = f.s7bad
      if (!b.err || !b.err.includes('无法保存更新源前缀')) p.push('没有行内错误提示：' + JSON.stringify(b.err))
      if (b.inputValue !== 'ftp://bad') p.push('非法输入被清掉了（应保留用户原值）：' + JSON.stringify(b.inputValue))
      if (f.mirror7bad !== mirrorBefore7) p.push('非法保存不该改主进程值：' + JSON.stringify([mirrorBefore7, f.mirror7bad]))
      if (b.toast !== f.toastBefore7) p.push('非法保存不该弹新 toast（上一条还是「已清空」时不该冒出「已保存」）：' + JSON.stringify([f.toastBefore7, b.toast]))
      if (f.calls7bad !== callsBefore7) p.push('非法保存不该重取报告：' + callsBefore7 + ' → ' + f.calls7bad)
      if (f.s7typed.err !== null) p.push('改输入后错误提示没清掉：' + JSON.stringify(f.s7typed.err))
      if (f.s7ok.err !== null) p.push('改对保存后仍有报错：' + JSON.stringify(f.s7ok.err))
      if (f.mirror7ok !== 'https://120.46.60.188') p.push('改对保存后 getMirror 不对：' + JSON.stringify(f.mirror7ok))
      if (f.s7ok.inputValue !== 'https://120.46.60.188') p.push('改对保存后输入框没回填：' + JSON.stringify(f.s7ok.inputValue))
      return p
    })

    // ── U8：未测速三态（++) ──────────────────────────────────────────────────
    const readAfterProxyToggle = async () => {
      await clickToggle(1)
      await clickToggle(1) // 复原，保持代理开关关，后面 U9 从确定的关态起
      return paneSnap() // 取复原（代理关）后的快照：此时首选源应是缺省前缀那条，而不是 wget.la
    }
    const getSourcesRaw = () => q(() => window.deva.update.getSources())
    await q(() => window.deva.update.__previewUpdateSourcesMode('expired'))
    f.raw8expired = await getSourcesRaw()
    f.s8expired = await readAfterProxyToggle()
    await shot('277-update-prefs-unmeasured.png')
    await q(() => window.deva.update.__previewUpdateSourcesMode('placeholder'))
    f.raw8placeholder = await getSourcesRaw()
    f.s8placeholder = await readAfterProxyToggle()
    await q(() => window.deva.update.__previewUpdateSources({ sources: [] }))
    f.s8empty = await readAfterProxyToggle()
    await q(() => {
      window.deva.update.__previewUpdateSources(null)
      window.deva.update.__previewUpdateSourcesMode('fresh')
    })
    f.s8restored = await readAfterProxyToggle()

    check('U8', '未测速三态（全过期无 chosen / 占位有 chosen 但没测速 / 空报告）都写「未测速」且不画速度，报告里测速字段全 null，恢复后照旧显示', () => {
      const p = []
      for (const [name, s] of [
        ['全过期（无 chosen）', f.s8expired],
        ['占位（chosen 但 measuredAt=null）', f.s8placeholder],
        ['空报告 sources=[]', f.s8empty]
      ]) {
        if (s.valText !== '未测速') p.push(`${name}：首选源应写「未测速」，实为 ${JSON.stringify(s.valText)}`)
        if (s.speedW !== 0 || s.speedText !== '') p.push(`${name}：不该画速度段，实为 ${JSON.stringify([s.speedText, s.speedW])}`)
      }
      /* 报告本身的口径（同主进程 getSourcesReport）：过期条目与占位条目的 speedBps / ttfbMs / measuredAt
         必须全是 null——旧速 / 旧 TTFB 不能留给界面、调用方看到（否则「显示的」和「实际用的」不是同一个值）。 */
      for (const [name, raw] of [
        ['全过期', f.raw8expired],
        ['占位', f.raw8placeholder]
      ]) {
        const bad = (raw?.sources || []).filter(
          (r) => r.speedBps !== null || r.ttfbMs !== null || r.measuredAt !== null
        )
        if (bad.length) p.push(`${name}：报告行仍有非 null 的测速字段：` + JSON.stringify(bad.map((r) => [r.prefix, r.speedBps, r.ttfbMs, r.measuredAt])))
      }
      const expChosen = (f.raw8expired?.sources || []).filter((r) => r.chosen)
      if (expChosen.length) p.push('全过期态不该有 chosen 行：' + JSON.stringify(expChosen.map((r) => r.prefix)))
      const phChosen = (f.raw8placeholder?.sources || []).filter((r) => r.chosen)
      if (phChosen.length !== 1 || phChosen[0].prefix !== 'https://120.46.60.188')
        p.push('占位态应只有一条 chosen 且是预置 feed：' + JSON.stringify(phChosen.map((r) => r.prefix)))
      if (f.s8restored.hostText !== '120.46.60.188' || f.s8restored.speedText !== '1.5 MB/s')
        p.push('恢复后首选源应为 120.46.60.188 1.5 MB/s：' + JSON.stringify([f.s8restored.hostText, f.s8restored.speedText]))
      return p
    })

    // ── U9：公共代理开关（冷缓存：feed 侧没有缓存条目 → 列代理） ────────────────
    const PROXIES = ['https://wget.la', 'https://gh-proxy.org', 'https://gh-proxy.com']
    const proxyRowsOf = (raw) => (raw?.sources || []).filter((r) => r.kind === 'proxy').map((r) => r.prefix)
    await q(() => window.deva.update.__previewUpdateSourcesMode('cold'))
    const callsBefore9 = await sourceCalls()
    await clickToggle(1)
    const calls9on = await sourceCalls() // 先记次数再发 raw 读：raw 自己也走同一个计数包装
    f.s9on = await paneSnap()
    f.raw9on = await getSourcesRaw()
    const callsBefore9off = await sourceCalls() // raw 读也走同一个计数包装，关代理前重新记基线
    await clickToggle(1)
    const calls9off = await sourceCalls()
    f.s9off = await paneSnap()
    f.raw9off = await getSourcesRaw()

    check('U9', '冷缓存（feed 无缓存条目）+ 开代理：候选里出现三条公共代理、首选源变 wget.la 2.0 MB/s；关掉后代理行消失、首选源未测速', () => {
      const p = []
      if (f.s9on.toggles[1] !== true) p.push('代理开关没翻开：' + JSON.stringify(f.s9on.toggles))
      if (calls9on !== callsBefore9 + 1) p.push('开代理后 getSources 应重取一次：' + callsBefore9 + ' → ' + calls9on)
      if (JSON.stringify(proxyRowsOf(f.raw9on)) !== JSON.stringify(PROXIES))
        p.push('冷缓存开代理后候选里应有三条公共代理：' + JSON.stringify(proxyRowsOf(f.raw9on)))
      if (f.s9on.hostText !== 'wget.la' || f.s9on.speedText !== '2.0 MB/s')
        p.push('开代理后首选源应为 wget.la 2.0 MB/s：' + JSON.stringify([f.s9on.hostText, f.s9on.speedText]))
      if (f.s9off.toggles[1] !== false) p.push('再点一次后代理开关应回关：' + JSON.stringify(f.s9off.toggles))
      if (calls9off !== callsBefore9off + 1) p.push('关代理后 getSources 应再重取一次：' + callsBefore9off + ' → ' + calls9off)
      if (proxyRowsOf(f.raw9off).length) p.push('关代理后不该再有代理行：' + JSON.stringify(proxyRowsOf(f.raw9off)))
      if (f.s9off.valText !== '未测速') p.push('冷缓存关代理后首选源应写「未测速」：' + JSON.stringify(f.s9off.valText))
      return p
    })

    // ── U9b：feed 可达时开代理仍不列代理行（同主进程 getSourcesReport 的 feedReachable） ──
    await q(() => window.deva.update.__previewUpdateSourcesMode('fresh'))
    const callsBefore9b = await sourceCalls()
    await clickToggle(1)
    const calls9b = await sourceCalls()
    f.s9b = await paneSnap()
    f.raw9b = await getSourcesRaw()
    await clickToggle(1) // 复原
    f.raw9boff = await getSourcesRaw()

    check('U9b', 'feed 可达（有缓存条目）时开代理：报告重取但不出现代理行，首选源仍是 feed（120.46.60.188 1.5 MB/s）', () => {
      const p = []
      if (f.s9b.toggles[1] !== true) p.push('代理开关没翻开：' + JSON.stringify(f.s9b.toggles))
      if (calls9b !== callsBefore9b + 1) p.push('开代理后 getSources 应重取一次：' + callsBefore9b + ' → ' + calls9b)
      if (proxyRowsOf(f.raw9b).length)
        p.push('feed 可达时不该列代理行：' + JSON.stringify(proxyRowsOf(f.raw9b)))
      const kinds = (f.raw9b?.sources || []).map((r) => [r.kind, r.prefix])
      if (JSON.stringify(kinds) !== JSON.stringify([['feed', 'https://120.46.60.188'], ['github', 'https://github.com/luceln/deva/releases']]))
        p.push('feed 可达时候选应只有 feed + GitHub 直连：' + JSON.stringify(kinds))
      if (f.s9b.hostText !== '120.46.60.188' || f.s9b.speedText !== '1.5 MB/s')
        p.push('开代理后首选源仍应为 120.46.60.188 1.5 MB/s：' + JSON.stringify([f.s9b.hostText, f.s9b.speedText]))
      if (proxyRowsOf(f.raw9boff).length) p.push('关代理后不该有代理行：' + JSON.stringify(proxyRowsOf(f.raw9boff)))
      return p
    })

    // ── U10 / U11：900 / 600 宽（先整页 reload 回 mock 缺省态：长 host 才有得量省略） ──
    await page.reload({ waitUntil: 'load' })
    await sleep(1800)
    await openUpdatePane()
    f.s1280reload = await paneSnap()

    await page.setViewport({ width: 900, height: 900 })
    await sleep(400)
    f.s900 = await paneSnap()
    await shot('277-update-prefs-900.png')

    await page.setViewport({ width: 600, height: 900 })
    await sleep(400)
    f.s600 = await paneSnap()
    await shot('277-update-prefs-600.png')

    check('U10', '900 宽：无横向溢出、超长 host 省略且速度段仍在', () => {
      const p = []
      const s = f.s900
      if (s.docOverflow > 0) p.push('900 宽页面横向溢出 ' + s.docOverflow + 'px')
      if (s.paneOverflow > 0) p.push('900 宽面板横向溢出 ' + s.paneOverflow + 'px')
      if (!s.hostClipped) p.push('900 宽下超长 host 没有省略：' + JSON.stringify([s.hostW, s.hostText.length]))
      if (!(s.speedW > 0) || s.speedText !== '1.0 MB/s') p.push('900 宽下速度段不可见：' + JSON.stringify([s.speedText, s.speedW]))
      return p
    })

    check('U11', '600 宽：无横向溢出、输入框不窄于 96px、首选源标签单行、host 仍省略、速度段仍在', () => {
      const p = []
      const s = f.s600
      if (s.docOverflow > 0) p.push('600 宽页面横向溢出 ' + s.docOverflow + 'px')
      if (s.paneOverflow > 0) p.push('600 宽面板横向溢出 ' + s.paneOverflow + 'px')
      if (!(s.inputW >= 96)) p.push('600 宽下输入框宽度不足 96px：' + s.inputW)
      if (s.srcLabelLines !== 1)
        p.push('600 宽下「首选源」标签折成了 ' + s.srcLabelLines + ' 行（应单行，`.cf-srcrow` 缺 flex: none？）')
      if (!s.hostClipped) p.push('600 宽下超长 host 没有省略：' + JSON.stringify([s.hostW, s.hostText.length]))
      if (!(s.speedW > 0) || s.speedText !== '1.0 MB/s') p.push('600 宽下速度段不可见：' + JSON.stringify([s.speedText, s.speedW]))
      return p
    })

    // ── U13：同一开关快速连点两下（并发 / 防重入） ─────────────────────────────
    await page.setViewport({ width: 1280, height: 900 })
    await sleep(300)
    await q(() => {
      const sw = document.querySelector('.cf-pane .cf-set__row .cf-switch')
      if (!sw) throw new Error('找不到预览开关')
      sw.click()
      sw.click()
    })
    await waitIdle()
    f.s13 = await paneSnap()

    check('U13', '预览开关同一时刻连点两下：仍是一次翻转（防重入），不卡在禁用态、不报错', () => {
      const p = []
      const s = f.s13
      if (s.toggles[0] !== true) p.push('连点两下后开关应停在开（第二下被 savingPreview 挡住）：' + JSON.stringify(s.toggles))
      if (s.swDisabled.some(Boolean)) p.push('等待结束后还有开关卡在禁用态：' + JSON.stringify(s.swDisabled))
      return p
    })

    check('U12', '全程无 pageerror / console error', () => errs)

    const failed = results.filter((r) => !r.ok)
    console.log(`\nPASS ${results.length - failed.length} / FAIL ${failed.length}`)
    console.log('截图：' + OUT)
    if (BREAK) {
      const failedIds = failed.map((r) => r.id)
      const want = BREAK_WANT[BREAK] || []
      const missed = want.filter((id) => !failedIds.includes(id))
      const extra = failedIds.filter((id) => !want.includes(id))
      console.log(`\n[反向注入 --break=${BREAK}] 锚点命中：${JSON.stringify(anchorHits)}`)
      console.log(`  应红：${want.join(' / ')}；实红：${failedIds.join(' / ') || '（无）'}`)
      if (!anchorHits.length || anchorHits.some((h) => h.hits !== 1)) console.log('  MISSED（注入没生效：锚点没命中）')
      if (missed.length) console.log(`  MISSED（注入没打红）：${missed.join(' / ')}`)
      if (extra.length) console.log(`  EXTRA（预期外的红）：${extra.join(' / ')}`)
      if (missed.length || extra.length || !anchorHits.length) process.exit(1)
      console.log('  注入验证通过：该红的都红了，没有预期外的红')
      process.exit(0)
    }
    process.exit(failed.length ? 1 : 0)
  } finally {
    await browser.close().catch(() => {})
  }
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * #285 判据（界面层）：设置 › 关于 › 检查更新 —— 下载中能取消、失败后能重新检查。
 *
 * 走真实渲染层（esbuild 打包 `renderer/src/main.tsx` + dev-mock 假桥，file:// 无头 Chrome），
 * 只断界面真的这么显示、按钮真的调了对应的 IPC：
 *
 *   U1  idle：`.cf-update` 里只有「检查更新」，无进度条、无取消按钮
 *   U2  available(auto) 点「下载更新」→ downloading：状态行「正在下载 N%」、有进度条、
 *       出现「取消下载」按钮（`.btn` 体系、不是 `.cf-btn`、可点）
 *   U3  点「取消下载」→ 调了 `update.cancel` 1 次，状态回 idle（进度条 / 取消按钮消失，回到「检查更新」）
 *   U4  重入保护：cancel 挂起时连点两下只调 1 次、按钮禁用；挂起的 cancel 落定后按钮解锁（不卡禁用），
 *       再点一次发出第 2 次 cancel 并回到 idle
 *   U5  error/download 带候选：「重试」+「重新检查」+「前往下载页」；重试 → download，重新检查 → check
 *   U6  error/check 无候选：「重试」= 重新检查（只调 check），不出现同义的第二个按钮
 *   U7  error/download 无候选（更新源变化清了候选）：「重试」也走 check，不调 download
 *   U8  600 / 380 宽：错误态（两按钮 + 链接）与下载态都不横向溢出（页面 / `.cf-about` / `.cf-update` / 操作行）
 *   U9  全程无 pageerror / console error
 * 反向注入（`--break=<名>`，内存里改源码，不碰磁盘）：
 *   no-cancel-btn      下载态不渲染「取消下载」按钮 → U2 / U3 / U4 红
 *   cancel-noop        取消按钮点了不调 `update.cancel`（发一个空 promise）→ U3 红
 *   no-cancel-guard    取消按钮不去重（去掉 `cancelling` 守卫与 disabled）→ U4 红
 *   retry-always-check error 态重试总是 check → U5 红
 *   no-recheck-btn     不渲染「重新检查」按钮 → U5 红
 *
 * 用法：
 *   node .deva/qa/check-update-cancel.cjs
 *   node .deva/qa/check-update-cancel.cjs --break=no-cancel-btn
 * 产物：.deva/qa/dist/update-cancel/*.png
 * 退出码：0 全通过（注入模式下 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const OUT = path.join(QA, 'dist', 'update-cancel')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

/* 每条注入是一组内存替换（数组，按顺序生效）；每条锚点在自己的文件里必须恰好命中 1 次。 */
const CANCEL_BLOCK = [
  '        <div className="cf-update__actions">',
  '          <button className="btn btn--sm" onClick={cancel} disabled={cancelling}>',
  '            {cancelling ? <Loader2 size={13} className="spin" /> : <X size={13} />}',
  "            {t('settings.update.cancelDownload')}",
  '          </button>',
  '        </div>'
].join('\n')
const BREAK_ANCHOR = {
  'no-cancel-btn': [{ file: 'renderer/src/redesign/UpdateSection.tsx', from: CANCEL_BLOCK, to: '        {null}' }],
  'cancel-noop': [
    {
      file: 'renderer/src/redesign/UpdateSection.tsx',
      from: "    void window.deva.update\n      .cancel()\n      .catch((e) => reportWarn('[update] 取消下载失败', e))",
      to: "    void Promise.resolve()\n      .catch((e) => reportWarn('[update] 取消下载失败', e))"
    }
  ],
  'no-cancel-guard': [
    {
      file: 'renderer/src/redesign/UpdateSection.tsx',
      from: 'if (cancellingRef.current) return',
      to: 'if (false) return'
    },
    {
      file: 'renderer/src/redesign/UpdateSection.tsx',
      from: 'onClick={cancel} disabled={cancelling}',
      to: 'onClick={cancel}'
    }
  ],
  'retry-always-check': [
    {
      file: 'renderer/src/redesign/UpdateSection.tsx',
      from: 'onClick={retryDownload ? download : check}',
      to: 'onClick={check}'
    }
  ],
  'no-recheck-btn': [
    { file: 'renderer/src/redesign/UpdateSection.tsx', from: '{retryDownload && (', to: '{false && (' }
  ]
}
const BREAK_WANT = {
  /* 注入点都在同一块界面里，后一条依赖前一条的联动也会跟着红（U4 依赖取消真调了、U8 依赖按钮在），一并列出。 */
  'no-cancel-btn': ['U2', 'U3', 'U4', 'U8'],
  'cancel-noop': ['U3', 'U4'],
  'no-cancel-guard': ['U4'],
  'retry-always-check': ['U5'],
  'no-recheck-btn': ['U5', 'U8']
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

const REL = { version: '0.1.19-plus.1.dev.7', pageUrl: 'https://github.com/luceln/deva/releases/tag/v0.1.19-plus.1.dev.7' }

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

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-285-update-cancel-'))
  /* process.exit() 不会跑 finally：uiDir 的删除挂在退出前（cleanup()），否则每跑一次就在 %TEMP% 留一个 7MB 的 deva-285-update-cancel-* 目录。 */
  const cleanup = () => {
    try {
      fs.rmSync(uiDir, { recursive: true, force: true })
    } catch {}
  }
  const anchorHits = []
  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const edits = BREAK_ANCHOR[BREAK]
      if (!edits) throw new Error(`未知的 --break=${BREAK}`)
      const filters = [...new Set(edits.map((e) => e.file))]
      const loaderOf = (f) => (f.endsWith('.css') ? 'css' : f.endsWith('.tsx') ? 'tsx' : 'ts')
      b.onLoad({ filter: /\.(ts|tsx)$/ }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        const hits = edits.filter((e) => norm.endsWith('/' + e.file))
        if (!hits.length) return null
        let src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        for (const e of hits) {
          const n = src.split(e.from).length - 1
          anchorHits.push({ file: e.file, hits: n })
          if (n !== 1)
            throw new Error(
              `--break=${BREAK} 的锚点在 ${e.file} 里命中 ${n} 次（必须恰好 1 次）：${JSON.stringify(e.from.slice(0, 60))}`
            )
          src = src.replace(e.from, () => e.to)
        }
        return { contents: src, loader: loaderOf(hits[0].file) }
      })
      if (filters.some((f) => f.endsWith('.css'))) throw new Error('本判据的注入点都在 tsx 里')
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
    define: {
      'process.env.NODE_ENV': '"development"',
      /* 关于页 `AboutPane` 读它（vite.renderer-shared.ts 里注入的是桌面 package.json 的 version）。 */
      __APP_VERSION__: JSON.stringify(require(path.join(REPO, 'apps', 'desktop', 'package.json')).version)
    },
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
    label: '285-update-cancel',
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
    const shot = (name) => page.screenshot({ path: path.join(OUT, name), fullPage: false, animations: 'disabled' })

    /* 给 update.download / check / cancel 挂计数探针（只加计数，照旧转调 mock 原方法）。 */
    await q(() => {
      const u = window.deva.update
      window.__qaOrig = {
        download: u.download.bind(u),
        check: u.check.bind(u),
        cancel: u.cancel.bind(u)
      }
      window.__qaCalls = { download: 0, check: 0, cancel: 0 }
      u.download = () => {
        window.__qaCalls.download += 1
        return window.__qaOrig.download()
      }
      u.check = () => {
        window.__qaCalls.check += 1
        return window.__qaOrig.check()
      }
      u.cancel = () => {
        window.__qaCalls.cancel += 1
        return window.__qaOrig.cancel()
      }
    })
    const calls = () => q(() => ({ ...window.__qaCalls }))

    /** 点左栏「设置」→ 设置导航「关于」→ 等 `.cf-about .cf-update` 出来。 */
    const openAbout = async () => {
      await q(() => {
        const btn = [...document.querySelectorAll('button')].find(
          (b) => (b.getAttribute('aria-label') || b.getAttribute('title') || '') === '设置'
        )
        if (!btn) throw new Error('左栏没有「设置」按钮')
        btn.click()
      })
      await page.waitForSelector('.cf-modal', { timeout: 8000 })
      await q(() => {
        const tab = [...document.querySelectorAll('.cf-nav__item')].find((b) => (b.textContent || '').trim() === '关于')
        if (!tab) throw new Error('设置导航里没有「关于」')
        tab.click()
      })
      await page.waitForSelector('.cf-about .cf-update', { timeout: 8000 })
      await sleep(300)
    }

    /** `.cf-update` 区块的快照：只读 DOM / 几何。 */
    const snap = () =>
      q(() => {
        const root = document.querySelector('.cf-about .cf-update')
        const btns = [...(root ? root.querySelectorAll('button') : [])]
        const links = [...(root ? root.querySelectorAll('a') : [])]
        const bar = root ? root.querySelector('.cf-update__bar') : null
        const fill = root ? root.querySelector('.cf-update__fill') : null
        const actions = root ? root.querySelector('.cf-update__actions') : null
        const about = document.querySelector('.cf-about')
        const over = (el) => (el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0)
        const cancelBtn = btns.find((b) => (b.textContent || '').trim() === '取消下载')
        return {
          exists: !!root,
          text: (root?.textContent || '').replace(/\s+/g, ' ').trim(),
          buttons: btns.map((b) => ({
            text: (b.textContent || '').trim(),
            cls: b.className,
            disabled: b.disabled
          })),
          links: links.map((a) => (a.textContent || '').trim()),
          hasBar: !!bar,
          barW: bar ? Math.round(bar.getBoundingClientRect().width) : 0,
          fillW: fill ? Math.round(fill.getBoundingClientRect().width) : 0,
          cancelBtn: cancelBtn ? { cls: cancelBtn.className, disabled: cancelBtn.disabled } : null,
          docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          aboutOver: over(about),
          updateOver: over(root),
          actionsOver: over(actions)
        }
      })

    /** 点 `.cf-update` 里文案完全等于 text 的按钮；返回 'ok' / 'missing' / 'disabled'（不抛，交给 check 记红）。 */
    const clickBtn = async (text) => {
      const r = await q((t) => {
        const root = document.querySelector('.cf-about .cf-update')
        const b = [...(root ? root.querySelectorAll('button') : [])].find(
          (x) => (x.textContent || '').trim() === t
        )
        if (!b) return 'missing'
        if (b.disabled) return 'disabled'
        b.click()
        return 'ok'
      }, text)
      await sleep(120)
      return r
    }

    const pushState = async (s) => {
      await q((next) => window.deva.update.__previewUpdate(next), s)
      await sleep(140)
    }

    await openAbout()
    f.idle = await snap()
    await shot('285-update-idle.png')

    check('U1', 'idle：只有「检查更新」，没有进度条与取消按钮', () => {
      const p = []
      const s = f.idle
      if (!s.exists) p.push('关于页没有 .cf-update 区块')
      if (JSON.stringify(s.buttons.map((b) => b.text)) !== JSON.stringify(['检查更新']))
        p.push('idle 按钮应为 [检查更新]，实为 ' + JSON.stringify(s.buttons.map((b) => b.text)))
      if (s.hasBar) p.push('idle 不该有进度条')
      if (s.cancelBtn) p.push('idle 不该有取消下载按钮')
      return p
    })

    // ── U2 / U3：下载中 → 取消下载 → 回 idle ────────────────────────────────
    await pushState({ phase: 'available', acceptPreview: true, mode: 'auto', file: null, release: REL })
    await clickBtn('下载更新')
    f.dl = await snap()
    await shot('285-update-downloading.png')

    check('U2', '点「下载更新」进入 downloading：状态行「正在下载 N%」、进度条、出现「取消下载」按钮（.btn 体系、可点）', () => {
      const p = []
      const s = f.dl
      if (!/正在下载\s*\d+%/.test(s.text)) p.push('状态行不是「正在下载 N%」：' + JSON.stringify(s.text))
      if (!s.hasBar || !(s.barW > 0)) p.push('没有进度条：' + JSON.stringify([s.hasBar, s.barW]))
      if (!s.cancelBtn) p.push('下载态没有「取消下载」按钮')
      else {
        if (!/\bbtn\b/.test(s.cancelBtn.cls)) p.push('取消按钮没用 .btn 体系：' + JSON.stringify(s.cancelBtn.cls))
        if (/cf-btn/.test(s.cancelBtn.cls)) p.push('取消按钮用了 .cf-btn：' + JSON.stringify(s.cancelBtn.cls))
        if (s.cancelBtn.disabled) p.push('取消按钮一开始就是禁用的')
      }
      return p
    })

    const beforeCancel = await calls()
    f.clickCancel3 = await clickBtn('取消下载')
    f.afterCancel = await snap()
    const afterCancel = await calls()
    await shot('285-update-cancelled.png')

    check('U3', '点「取消下载」：调了 update.cancel 一次，状态回 idle（进度条与取消按钮消失，回到「检查更新」）', () => {
      const p = []
      const s = f.afterCancel
      if (f.clickCancel3 !== 'ok') p.push('点「取消下载」没成：' + f.clickCancel3)
      if (afterCancel.cancel !== beforeCancel.cancel + 1)
        p.push('cancel 调用次数应为 ' + (beforeCancel.cancel + 1) + '，实为 ' + afterCancel.cancel)
      if (JSON.stringify(s.buttons.map((b) => b.text)) !== JSON.stringify(['检查更新']))
        p.push('取消后应回到「检查更新」，实为 ' + JSON.stringify(s.buttons.map((b) => b.text)))
      if (s.hasBar) p.push('取消后进度条还在')
      if (s.cancelBtn) p.push('取消后取消按钮还在')
      return p
    })

    // ── U4：cancel 挂起时连点两下（重入保护）+ 落定后解锁 ────────────────────
    /* 一个稳定的 wrapper：`hold=true` 时返回挂起的 promise（模拟主进程还没回），
       置回 false 后转调 mock 真 cancel（推回 idle）。不能在测试中途换 `u.cancel`——
       组件里的 `cancelDownload` 是渲染时取的，换掉要等下一次重渲染才生效。 */
    await q(() => {
      const u = window.deva.update
      window.__qaHoldCancel = true
      u.cancel = () => {
        window.__qaCalls.cancel += 1
        if (!window.__qaHoldCancel) return window.__qaOrig.cancel()
        return new Promise((res) => {
          window.__qaCancelResolve = res
        })
      }
    })
    await pushState({ phase: 'downloading', acceptPreview: true, percent: 40, release: REL })
    const beforeDbl = await calls()
    f.dblClick = await q(() => {
      const root = document.querySelector('.cf-about .cf-update')
      const b = [...(root ? root.querySelectorAll('button') : [])].find(
        (x) => (x.textContent || '').trim() === '取消下载'
      )
      if (!b) return 'missing'
      if (b.disabled) return 'disabled'
      b.click()
      b.click()
      return 'ok'
    })
    await sleep(160)
    f.dbl = await snap()
    const afterDbl = await calls()
    await q(() => {
      if (window.__qaCancelResolve) window.__qaCancelResolve()
    })
    await sleep(160)
    f.afterResolve = await snap()
    const afterResolve = await calls()

    // 挂起结束：wrapper 转调 mock 真 cancel，再点一次 → 取消成功、回 idle
    await q(() => {
      window.__qaHoldCancel = false
    })
    f.clickCancel4 = await clickBtn('取消下载')
    f.afterSecondCancel = await snap()
    const afterSecond = await calls()

    check('U4', '取消挂起时连点两下只发一次 cancel、按钮禁用；落定后解锁不卡禁用，再点一次照常取消回 idle', () => {
      const p = []
      if (f.dblClick !== 'ok') p.push('连点两下没点到取消按钮：' + f.dblClick)
      if (f.clickCancel4 !== 'ok') p.push('解锁后再点没点到取消按钮：' + f.clickCancel4)
      if (afterDbl.cancel !== beforeDbl.cancel + 1)
        p.push('连点两下后 cancel 应只加 1 次：' + beforeDbl.cancel + ' → ' + afterDbl.cancel)
      if (!f.dbl.cancelBtn || !f.dbl.cancelBtn.disabled) p.push('点击后、挂起中取消按钮应禁用')
      if (afterResolve.cancel !== afterDbl.cancel) p.push('挂起期间不该再有 cancel 调用')
      if (!f.afterResolve.cancelBtn || f.afterResolve.cancelBtn.disabled)
        p.push('cancel 落定后按钮应恢复可点（卡在禁用态）：' + JSON.stringify(f.afterResolve.cancelBtn))
      if (afterSecond.cancel !== afterResolve.cancel + 1)
        p.push('解锁后再点应再发一次 cancel：' + afterResolve.cancel + ' → ' + afterSecond.cancel)
      if (JSON.stringify(f.afterSecondCancel.buttons.map((b) => b.text)) !== JSON.stringify(['检查更新']))
        p.push('第二次取消后应回到「检查更新」：' + JSON.stringify(f.afterSecondCancel.buttons.map((b) => b.text)))
      return p
    })

    // ── U5：error/download 带候选：重试 = 重发下载，重新检查 = check ──────────
    await pushState({ phase: 'error', stage: 'download', message: 'ENOENT: no such file or directory, unlink', release: REL, acceptPreview: true })
    f.errDownload = await snap()
    await shot('285-update-error-download.png')
    const c0 = await calls()
    f.clickRetry5 = await clickBtn('重试')
    const c1 = await calls()
    f.afterRetry = await snap()
    f.clickRecheck5 = await clickBtn('重新检查')
    const c2 = await calls()
    await sleep(500) // 让 mock 的 check 走完（checking → available）

    check('U5', '下载失败（候选还在）：状态行「下载更新失败」+「重试」+「重新检查」+ 链接；重试 → download，重新检查 → check', () => {
      const p = []
      const s = f.errDownload
      if (f.clickRetry5 !== 'ok') p.push('点「重试」没成：' + f.clickRetry5)
      if (f.clickRecheck5 !== 'ok') p.push('点「重新检查」没成：' + f.clickRecheck5)
      if (!s.text.includes('下载更新失败')) p.push('状态行不是「下载更新失败」：' + JSON.stringify(s.text))
      const wantBtns = ['重试', '重新检查']
      if (JSON.stringify(s.buttons.map((b) => b.text)) !== JSON.stringify(wantBtns))
        p.push('按钮应为 ' + JSON.stringify(wantBtns) + '，实为 ' + JSON.stringify(s.buttons.map((b) => b.text)))
      if (!s.links.includes('前往下载页')) p.push('缺少「前往下载页」链接：' + JSON.stringify(s.links))
      if (c1.download !== c0.download + 1) p.push('点重试应调 download 一次：' + c0.download + ' → ' + c1.download)
      if (c1.check !== c0.check) p.push('点重试不该调 check：' + c0.check + ' → ' + c1.check)
      if (c2.check !== c1.check + 1) p.push('点重新检查应调 check 一次：' + c1.check + ' → ' + c2.check)
      if (c2.download !== c1.download) p.push('点重新检查不该调 download：' + c1.download + ' → ' + c2.download)
      return p
    })

    // ── U6：error/check 无候选：重试 = 重新检查（没有第二个同义按钮） ────────────
    await pushState({ phase: 'error', stage: 'check', message: 'fetch failed', acceptPreview: true })
    f.errCheck = await snap()
    const c3 = await calls()
    await clickBtn('重试')
    const c4 = await calls()
    await sleep(500)

    check('U6', '检查失败（无候选）：「重试」就是重新检查（只调 check、不调 download），不出现第二个「重新检查」', () => {
      const p = []
      const s = f.errCheck
      if (!s.text.includes('检查更新失败')) p.push('状态行不是「检查更新失败」：' + JSON.stringify(s.text))
      if (JSON.stringify(s.buttons.map((b) => b.text)) !== JSON.stringify(['重试']))
        p.push('按钮应只有 [重试]，实为 ' + JSON.stringify(s.buttons.map((b) => b.text)))
      if (!s.links.includes('前往下载页')) p.push('缺少「前往下载页」链接')
      if (c4.check !== c3.check + 1) p.push('点重试应调 check 一次：' + c3.check + ' → ' + c4.check)
      if (c4.download !== c3.download) p.push('此时点重试不该调 download：' + c3.download + ' → ' + c4.download)
      return p
    })

    // ── U7：error/download 但候选已被清（更新源变化）：重试走 check ────────────
    await pushState({
      phase: 'error',
      stage: 'download',
      message: '更新源已变化（实际可用 0.1.20），请重新检查更新',
      acceptPreview: true
    })
    f.errDownloadNoRel = await snap()
    const c5 = await calls()
    await clickBtn('重试')
    const c6 = await calls()
    await sleep(500)

    check('U7', '下载失败但候选已被清：状态行「下载更新失败」，「重试」走 check 不调 download，也不摆第二个「重新检查」', () => {
      const p = []
      const s = f.errDownloadNoRel
      if (!s.text.includes('下载更新失败')) p.push('状态行不是「下载更新失败」：' + JSON.stringify(s.text))
      if (JSON.stringify(s.buttons.map((b) => b.text)) !== JSON.stringify(['重试']))
        p.push('按钮应只有 [重试]，实为 ' + JSON.stringify(s.buttons.map((b) => b.text)))
      if (c6.check !== c5.check + 1) p.push('点重试应调 check 一次：' + c5.check + ' → ' + c6.check)
      if (c6.download !== c5.download) p.push('候选已清时点重试不该调 download：' + c5.download + ' → ' + c6.download)
      return p
    })

    // ── U8：窄宽 600：错误态（超长报错文案 + 两按钮 + 链接）与下载态都不横向溢出 ──
    const LONG_MSG =
      "ENOENT: no such file or directory, unlink 'C:\\Users\\someone\\AppData\\Local\\Programs\\devaplus\\resources\\app-update.yml-pending\\devaplus-0.1.19-plus.1.dev.7-setup.exe-very-long-pending-file-name.2-temp'"
    await pushState({ phase: 'error', stage: 'download', message: LONG_MSG, release: REL, acceptPreview: true })
    await page.setViewport({ width: 600, height: 900 })
    await sleep(400)
    f.err600 = await snap()
    await shot('285-update-error-600.png')
    await pushState({ phase: 'downloading', acceptPreview: true, percent: 60, release: REL })
    f.dl600 = await snap()
    await shot('285-update-downloading-600.png')
    await page.setViewport({ width: 380, height: 900 })
    await sleep(400)
    f.dl380 = await snap()
    await shot('285-update-downloading-380.png')

    check('U8', '600 宽与 380 宽窄窗：错误态（超长报错文案 + 两按钮 + 链接）与下载态都不横向溢出（页面 / .cf-about / .cf-update / 操作行）', () => {
      const p = []
      for (const [name, s] of [
        ['600 宽错误态', f.err600],
        ['600 宽下载态', f.dl600],
        ['窄宽下载态', f.dl380]
      ]) {
        if (s.docOver > 0) p.push(`${name}：页面横向溢出 ${s.docOver}px`)
        if (s.aboutOver > 0) p.push(`${name}：.cf-about 横向溢出 ${s.aboutOver}px`)
        if (s.updateOver > 0) p.push(`${name}：.cf-update 横向溢出 ${s.updateOver}px`)
        if (s.actionsOver > 0) p.push(`${name}：.cf-update__actions 横向溢出 ${s.actionsOver}px`)
      }
      if (JSON.stringify(f.err600.buttons.map((b) => b.text)) !== JSON.stringify(['重试', '重新检查']))
        p.push('600 宽错误态下两个按钮应都在：' + JSON.stringify(f.err600.buttons.map((b) => b.text)))
      if (!f.dl600.cancelBtn) p.push('600 宽下载态下取消按钮不见了')
      if (!f.dl380.cancelBtn) p.push('窄宽下载态下取消按钮不见了')
      return p
    })

    check('U9', '全程无 pageerror / console error', () => errs)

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
      if (missed.length || extra.length || !anchorHits.length) { cleanup(); process.exit(1) }
      console.log('  注入验证通过：该红的都红了，没有预期外的红')
      cleanup(); process.exit(0)
    }
    cleanup()
    process.exit(failed.length ? 1 : 0)
  } finally {
    await browser.close().catch(() => {})
  }
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})

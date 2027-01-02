#!/usr/bin/env node
/**
 * #285 判据（手机端界面层）：设置页「电脑端更新」的「取消下载」按钮不会永久卡在禁用态。
 *
 * 走真实组件（esbuild 打包 `mobile-plus/features/settings/UpdateSection.tsx`，挂在一个可推状态的壳里，
 * 无头 Chrome file:// 打开），只断按钮真的这么变：
 *
 *   M1  downloading 态：「取消下载」按钮（`.btn` 体系）可点，状态行「正在下载 N%」
 *   M2  cancel 回执 `{ok:true}` 但电脑端**没推** `plus_update`（推送丢了）：回执落定后按钮必须解锁
 *       （还能再点），不卡在禁用态 —— 这一条是本判据的核心，旧实现（只在 phase 变化时解锁）会红
 *   M3  连点防重：cancel 挂起时再点一次只发 1 次 cancel、期间按钮禁用；回执落定后解锁
 *   M4  取消挂起期间电脑端推回 idle → 取消按钮消失、回到「检查更新」（phase 解锁照旧）
 *   M5  回执 `{ok:false, error:'busy'}`（电脑端已不在下载中）→ 不显示失败提示、按钮解锁
 *   M6  回执 `{ok:false, error:'error'}` → 显示电脑端给的原因、按钮解锁
 *   M7  全程无 pageerror / console error
 * 反向注入（`--break=<名>`，内存里改源码，不碰磁盘）：
 *   no-finally    去掉回执落定后的解锁（只剩 phase 变化时解锁，= 旧实现）→ M2 / M3 / M5 / M6 红
 *   no-guard      去掉连点守卫与按钮 disabled → M3 红
 *   no-phase-open 去掉 phase 离开 downloading 时的解锁 → M4 红
 *
 * 用法：
 *   node .deva/qa/check-285-mobile-cancel.cjs
 *   node .deva/qa/check-285-mobile-cancel.cjs --break=no-finally
 * 退出码：0 全通过（注入模式下 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SECTION = path.join(SRC, 'mobile-plus', 'features', 'settings', 'UpdateSection.tsx')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

/* 每条注入是一组内存替换（数组，按顺序生效）；每条锚点必须恰好命中 1 次。 */
const BREAK_ANCHOR = {
  'no-finally': [
    {
      from: '    } finally {\n      setCancelling(false)\n    }\n',
      to: '    } finally {\n    }\n'
    }
  ],
  'no-guard': [
    { from: 'if (cancelling || blocked) return', to: 'if (false) return' },
    { from: 'disabled={blocked || cancelling}', to: 'disabled={blocked}' }
  ],
  'no-phase-open': [
    { from: '    if (state.phase !== \'downloading\') setCancelling(false)\n', to: '    if (false) setCancelling(false)\n' }
  ]
}
const BREAK_WANT = {
  /* 去掉落定解锁 = 旧实现：回执 ok 后按钮一直禁用，M2 / M3 / M5 / M6 都该红（M4 靠 phase 变化解锁，仍绿）。 */
  'no-finally': ['M2', 'M3', 'M5', 'M6'],
  'no-guard': ['M3'],
  'no-phase-open': ['M4']
}

let pass = 0
let fail = 0
const failedIds = []
function check(label, cond, detail) {
  const good = !!cond
  const extra = detail !== undefined ? ` :: ${detail}` : ''
  const id = (label.match(/^[A-Z]\d+/) || [''])[0]
  if (good) {
    pass++
    console.log(`  PASS ${label}${extra}`)
  } else {
    fail++
    if (id) failedIds.push(id)
    console.log(`  FAIL ${label}${extra}`)
  }
}

const HARNESS = `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { UpdateSection } from ${JSON.stringify(SECTION.split(path.sep).join('/'))}
import type { PlusUpdateSource } from ${JSON.stringify(path.join(SRC, 'mobile-plus', 'plus-types.ts').replace(/\\/g, '/'))}

const RELEASE = {
  version: '0.1.19-plus.1.dev.7',
  pageUrl: 'https://github.com/luceln/deva/releases/tag/v0.1.19-plus.1.dev.7'
}
const qa: any = {
  calls: { cancel: 0, check: 0, download: 0, install: 0 },
  cancelImpl: (): Promise<any> => Promise.resolve({ ok: true }),
  setState: (_s: any) => {}
}
;(window as any).__qa = qa

function Host(): any {
  const [state, setState] = useState<any>({ phase: 'downloading', release: RELEASE, percent: 40, acceptPreview: false })
  qa.setState = (s: any) => setState(s)
  const update: PlusUpdateSource = {
    version: RELEASE.version,
    installMode: 'auto',
    state,
    acceptPreview: false,
    act: {
      check: async () => { qa.calls.check += 1; return { ok: true } },
      download: async () => { qa.calls.download += 1; return { ok: true } },
      install: async () => { qa.calls.install += 1; return { ok: true } },
      cancel: () => { qa.calls.cancel += 1; return qa.cancelImpl() },
      setAcceptPreview: async () => ({ ok: true })
    }
  }
  return <UpdateSection update={update} ready busy={0} />
}

createRoot(document.getElementById('root') as HTMLElement).render(<Host />)
`

async function main() {
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-285-mobile-cancel-'))
  const entry = path.join(uiDir, 'harness.tsx')
  fs.writeFileSync(entry, HARNESS)

  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const edits = BREAK_ANCHOR[BREAK]
      if (!edits) throw new Error(`未知的 --break=${BREAK}`)
      b.onLoad({ filter: /\.tsx$/ }, (args) => {
        if (path.resolve(args.path) !== path.resolve(SECTION)) return null
        let src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        for (const e of edits) {
          const n = src.split(e.from).length - 1
          if (n !== 1)
            throw new Error(
              `--break=${BREAK} 的锚点在 UpdateSection.tsx 里命中 ${n} 次（必须恰好 1 次）：${JSON.stringify(e.from.slice(0, 60))}`
            )
          src = src.replace(e.from, () => e.to)
        }
        return { contents: src, loader: 'tsx' }
      })
    }
  }

  await esbuild.build({
    plugins: [breakPlugin],
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')]
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>285 mobile cancel</title></head>',
      '<body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  const browser = await launchQaBrowser(puppeteer, {
    label: '285-mobile-cancel',
    executablePath: chromePath,
    args: ['--no-sandbox', '--lang=zh-CN']
  })
  const errs = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errs.push('console: ' + m.text())
    })
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'language', { get: () => 'zh-CN', configurable: true })
    })
    await page.setViewport({ width: 390, height: 844 })
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(500)

    const q = (fn, ...args) => page.evaluate(fn, ...args)
    const snap = () =>
      q(() => {
        const root = document.getElementById('root')
        const btns = [...root.querySelectorAll('button')]
        const byText = (t) => btns.find((b) => (b.textContent || '').trim() === t)
        const cancel = byText('取消下载')
        return {
          text: (root.innerText || '').replace(/\s+/g, ' ').trim(),
          cancel: cancel ? { disabled: cancel.disabled, cls: cancel.className } : null,
          checkBtn: !!byText('检查更新')
        }
      })
    const calls = () => q(() => ({ ...window.__qa.calls }))
    const setImpl = (kind) =>
      q((k) => {
        if (k === 'ok') window.__qa.cancelImpl = () => Promise.resolve({ ok: true })
        else if (k === 'busy') window.__qa.cancelImpl = () => Promise.resolve({ ok: false, error: 'busy', message: '当前没有在下载更新' })
        else if (k === 'error')
          window.__qa.cancelImpl = () => Promise.resolve({ ok: false, error: 'error', message: '电脑端无法取消下载' })
        else if (k === 'pending')
          window.__qa.cancelImpl = () =>
            new Promise((res) => {
              window.__qa.resolveCancel = res
            })
      }, kind)
    const clickCancel = () =>
      q(() => {
        const b = [...document.querySelectorAll('#root button')].find((x) => (x.textContent || '').trim() === '取消下载')
        if (!b) return 'missing'
        if (b.disabled) return 'disabled'
        b.click()
        return 'ok'
      })
    const pushState = (s) =>
      q((next) => window.__qa.setState(next), s).then(() => sleep(120))
    const DL = (percent) => ({ phase: 'downloading', release: { version: '0.1.19-plus.1.dev.7', pageUrl: 'https://example.invalid/r' }, percent, acceptPreview: false })
    const IDLE = { phase: 'idle', acceptPreview: false }

    /* M1 downloading 态 */
    let s = await snap()
    check(
      'M1 downloading 态：「取消下载」按钮（.btn 体系）可点，状态行「正在下载 40%」',
      s.cancel && s.cancel.disabled === false && /\bbtn\b/.test(s.cancel.cls) && s.text.includes('正在下载 40%'),
      JSON.stringify(s)
    )

    /* 每次用例之间用 idle → downloading 复位（phase 变化会清掉上一次的取消中状态，用例互不串扰）。 */
    const reset = async () => {
      await pushState(IDLE)
      await pushState(DL(40))
    }

    /* M2 回执 ok 但电脑端不推新状态（推送丢了）→ 回执落定后按钮必须解锁 */
    await setImpl('ok')
    const before2 = (await calls()).cancel
    const click2 = await clickCancel()
    await sleep(250)
    s = await snap()
    check(
      'M2 cancel 回 `{ok:true}` 且电脑端不推新状态：回执落定后「取消下载」解锁（不卡禁用）',
      click2 === 'ok' && s.cancel && s.cancel.disabled === false && !s.text.includes('无法'),
      `click=${click2} calls=${(await calls()).cancel - before2} ${JSON.stringify(s)}`
    )
    await reset()

    /* M3 连点防重：cancel 挂起时再点一次只发 1 次、期间禁用；落定后解锁 */
    await setImpl('pending')
    const before3 = (await calls()).cancel
    const c3a = await clickCancel()
    await sleep(60)
    const mid3 = await snap()
    const c3b = await clickCancel()
    await sleep(60)
    const calls3 = (await calls()).cancel - before3
    await q(() => {
      if (typeof window.__qa.resolveCancel === 'function') window.__qa.resolveCancel({ ok: true })
    })
    await sleep(200)
    s = await snap()
    check(
      'M3 连点防重：cancel 挂起时按钮禁用、再点只算 1 次；回执落定后解锁',
      c3a === 'ok' && mid3.cancel && mid3.cancel.disabled === true && c3b === 'disabled' && calls3 === 1 && s.cancel && s.cancel.disabled === false,
      `a=${c3a} midDisabled=${mid3.cancel && mid3.cancel.disabled} b=${c3b} calls=${calls3} afterDisabled=${s.cancel && s.cancel.disabled}`
    )
    await reset()

    /* M4 取消挂起期间电脑端推回 idle → 取消按钮消失、回到「检查更新」；再进下载态时按钮可点（phase 变化解锁） */
    await setImpl('pending')
    const c4 = await clickCancel()
    await pushState(IDLE)
    const s4a = await snap()
    await pushState(DL(40))
    const s4b = await snap()
    check(
      'M4 取消挂起期间电脑端推回 idle：取消按钮消失、出现「检查更新」；再进下载态「取消下载」可点',
      c4 === 'ok' && s4a.cancel === null && s4a.checkBtn === true && s4b.cancel && s4b.cancel.disabled === false,
      `click=${c4} idle=${JSON.stringify(s4a)} again=${JSON.stringify(s4b.cancel)}`
    )
    await q(() => {
      if (typeof window.__qa.resolveCancel === 'function') window.__qa.resolveCancel({ ok: true })
    })
    await sleep(120)
    await reset()

    /* M5 回执 busy（电脑端已不在下载中）→ 不报错、按钮解锁 */
    await setImpl('busy')
    const c5 = await clickCancel()
    await sleep(250)
    s = await snap()
    check(
      'M5 cancel 回 `{ok:false,error:"busy"}`：不显示失败提示、按钮解锁',
      c5 === 'ok' && s.cancel && s.cancel.disabled === false && !s.text.includes('当前没有在下载更新'),
      JSON.stringify(s)
    )
    await reset()

    /* M6 回执 error → 显示电脑端原因、按钮解锁 */
    await setImpl('error')
    const c6 = await clickCancel()
    await sleep(250)
    s = await snap()
    check(
      'M6 cancel 回 `{ok:false,error:"error"}`：显示电脑端给的原因、按钮解锁',
      c6 === 'ok' && s.cancel && s.cancel.disabled === false && s.text.includes('电脑端无法取消下载'),
      JSON.stringify(s)
    )

    check('M7 无 pageerror / console error', errs.length === 0, errs.join(' | '))
  } finally {
    await browser.close().catch(() => {})
    try {
      fs.rmSync(uiDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  console.log(`结果：PASS ${pass} / FAIL ${fail}`)
  if (BREAK) {
    const want = BREAK_WANT[BREAK]
    const okBreak = want.every((id) => failedIds.includes(id)) && failedIds.every((id) => want.includes(id))
    console.log(
      okBreak
        ? `[qa] 反向通过：--break=${BREAK} 后预期变红的断言确全红了（${want.join(' / ')}）`
        : `[qa] 反向未通过：--break=${BREAK} 期望红 ${want.join(' / ')}，实际红 ${failedIds.join(' / ') || '（无）'}`
    )
    process.exit(okBreak ? 0 : 1)
  }
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

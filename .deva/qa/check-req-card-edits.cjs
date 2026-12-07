/*
 * B 卡（建卡并认领）与 D 卡（确认入库）的**编辑值真的传出去**。
 *
 * 为什么必须跑起来验：这两个框一直只驱动本地 state，`resolveReq` 不带 payload，
 * 主进程读的是 AI 的工具入参——「用户改了几个字再点确认」当时是假的，而静态看代码
 * （`<input value={title} onChange=…>` 都在）完全看不出来。只有拦住 `resolveReq` 的第三参数
 * 才能证明「改过的字」真的外发了、以及「没改」时**没有**被回填。
 *
 * 判据：
 *   · B：不改 → 不带 `title`/`description`；只改标题 → 只带 `title`（trim）；改两处 → 两键都在；
 *         只加空格 → 视为没改；标题清空 → 确认按钮禁用（空标题发不出去）。
 *   · D：不改 → 不带 `conclusion`；改结论 → 带 `conclusion`（trim）；改回原值（带空格）→ 不带。
 *
 * 用法：node .deva/qa/check-req-card-edits.cjs
 * 产物：.deva/qa/dist/req-card-edits/
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'req-card-edits')
const CARDS = R('features/chat/RequirementCards.tsx')

const CSS = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('features/chat/req-card.css')
]

const B_BLOCK = {
  kind: 'reqcard',
  id: 'tool-b-1',
  title: '登录页要一个回车提交',
  desc: '按 Enter 直接提交表单，不用去够按钮。',
  cardKind: 'req',
  sessionTitle: '登录页交互'
}
const D_BLOCK = {
  kind: 'reqdecision',
  id: 'tool-d-1',
  conclusion: '页面默认走暗色主题',
  reason: '多数使用者长时间在夜间开着它。',
  stage: 'detail',
  seq: 12,
  cardTitle: '看板卡详情页的决策区',
  status: 'pending'
}

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { ReqCreateCard, ReqDecisionCard } from ${JSON.stringify(CARDS.split(path.sep).join('/'))}

const B = ${JSON.stringify(B_BLOCK)}
const D = ${JSON.stringify(D_BLOCK)}

createRoot(document.getElementById('root')).render(
  <main className="cf-conv" style={{ padding: '24px' }}>
    <div id="b" style={{ width: 560, maxWidth: '100%', marginBottom: 24 }}>
      <ReqCreateCard block={B} />
    </div>
    <div id="d" style={{ width: 560, maxWidth: '100%' }}>
      <ReqDecisionCard block={D} />
    </div>
  </main>
)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvcard-'))
  const shim = [
    'const j=(...a)=>a.filter(Boolean).join("/").split("\\\\").join("/").replace(/\\/{2,}/g,"/")',
    'const path=j',
    'path.join=j',
    'path.resolve=j',
    'path.dirname=(p)=>j(p).split("/").slice(0,-1).join("/")',
    'path.sep="/"',
    'path.default=path',
    'module.exports=path'
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'path-shim.cjs'), shim)
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)

  fs.writeFileSync(
    path.join(dir, 'store-stub.ts'),
    [
      'export function useChatActions() {',
      '  return {',
      '    resolveReq: async (id: string, decision: string, payload?: unknown) => {',
      '      ;(window as any).__calls.push({ id, decision, payload: payload ?? null })',
      '      return { ok: true, status: decision === "reject" ? "rejected" : "accepted" }',
      '    }',
      '  }',
      '}',
      'export function useChatState() { return { currentSessionId: "sess-root", currentBinding: { model: null } } }',
      'export function useChatStream() { return { messages: [], streaming: false } }'
    ].join('\n')
  )

  await esbuild.build({
    entryPoints: [path.join(dir, 'entry.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(dir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [
      {
        name: 'stub',
        setup(b) {
          b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
          b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir, 'i18n-zh-shim.cjs') }))
          b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /components\/ToastProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /components\/DialogProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /store\/chat$/ }, () => ({ path: path.join(dir, 'store-stub.ts') }))
        }
      }
    ]
  })

  const css = CSS.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.__calls = []</script>',
      '</head><body><div id="root"></div>',
      '<script src="./app.js"></script></body></html>'
    ].join('\n')
  )
  return dir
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

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  const url = 'file://' + path.join(dir, 'index.html').split(path.sep).join('/')
  const browser = await puppeteer.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] })
  let pass = 0
  const fails = []
  const chk = (c, label, detail) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${detail ? ` :: ${detail}` : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ''}`)
    }
  }
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 640, height: 1000, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('#b .autotaskcard')

    /** 点某个容器里的某颗按钮（选择器或按钮里的文字）。 */
    const click = (within, { sel, text }) =>
      page.evaluate(
        async (root, s, label) => {
          const box = document.querySelector(root)
          const btn = s
            ? box?.querySelector(s)
            : [...(box?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === label)
          if (!btn) return { found: false, disabled: null }
          const disabled = !!btn.disabled
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          await new Promise((r) => setTimeout(r, 80))
          return { found: true, disabled }
        },
        within,
        sel || null,
        text || null
      )

    /** 往受控 input / textarea 里塞值（React 只认 setter + input 事件）。 */
    const type = (within, sel, value) =>
      page.evaluate(
        async (root, s, v) => {
          const el = document.querySelector(`${root} ${s}`)
          if (!el) return { found: false }
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise((r) => setTimeout(r, 60))
          return { found: true, value: el.value }
        },
        within,
        sel,
        value
      )

    const lastCall = () =>
      page.evaluate(() => {
        const c = window.__calls[window.__calls.length - 1]
        return c ? { decision: c.decision, payload: c.payload } : null
      })
    const clearCalls = () =>
      page.evaluate(() => {
        window.__calls.length = 0
      })

    /* ── B 卡：建卡并认领 ── */
    const bTitle = await page.evaluate(
      () => document.querySelector('#b .autotaskcard__input')?.value ?? null
    )
    chk(bTitle === B_BLOCK.title, 'B 卡标题框以 AI 原值为初值', JSON.stringify(bTitle))

    await click('#b', { sel: '.reqcard__actions .btn--primary' })
    chk(
      (await lastCall())?.payload == null,
      'B：一个字段都没改 → 不带任何编辑值（不回填 AI 原值）',
      JSON.stringify(await lastCall())
    )

    await clearCalls()
    await type('#b', '.autotaskcard__input', '  登录页回车提交  ')
    await click('#b', { sel: '.reqcard__actions .btn--primary' })
    const onlyTitle = await lastCall()
    chk(
      onlyTitle?.payload?.title === '登录页回车提交',
      'B：只改标题 → 只带 `title`（已 trim）',
      JSON.stringify(onlyTitle)
    )
    chk(onlyTitle?.payload?.description === undefined, 'B：改标题时不带 `description`', JSON.stringify(onlyTitle))

    await clearCalls()
    await type('#b', '.autotaskcard__textarea', '回车 = 提交，Shift+回车 = 换行。')
    await click('#b', { sel: '.reqcard__actions .btn--primary' })
    const both = await lastCall()
    chk(
      both?.payload?.title === '登录页回车提交' && both?.payload?.description === '回车 = 提交，Shift+回车 = 换行。',
      'B：两处都改过 → `title` 与 `description` 一起带',
      JSON.stringify(both)
    )

    await clearCalls()
    /* 只加空格：trim 后与 AI 原值相同 → 不算编辑。 */
    await type('#b', '.autotaskcard__input', '登录页要一个回车提交   ')
    await click('#b', { sel: '.reqcard__actions .btn--primary' })
    const spaces = await lastCall()
    chk(spaces?.payload?.title === undefined, 'B：只加了空格 → 视为没改，不带 `title`', JSON.stringify(spaces))

    const emptied = await type('#b', '.autotaskcard__input', '   ')
    const blocked = await click('#b', { sel: '.reqcard__actions .btn--primary' })
    chk(emptied.value === '   ', 'B：标题可以被清空（输入框接受空值）', JSON.stringify(emptied.value))
    chk(blocked.disabled === true, 'B：标题 trim 为空时「建卡并认领」禁用（空标题发不出去）')
    await page.screenshot({ path: path.join(OUT, 'b-emptied.png'), fullPage: true })

    /* ── D 卡：确认入库 ── */
    await clearCalls()
    await type('#b', '.autotaskcard__input', B_BLOCK.title)
    await page.evaluate(async () => {
      const d = document.querySelector('#d')
      const edit = [...(d?.querySelectorAll('button') ?? [])].find((b) => b.classList.contains('autotaskcard__headact'))
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 80))
    })
    const dConclusion = await page.evaluate(
      () => document.querySelector('#d .autotaskcard__rows .autotaskcard__input')?.value ?? null
    )
    chk(dConclusion === D_BLOCK.conclusion, 'D 卡「编辑」展开后结论框是 AI 原值', JSON.stringify(dConclusion))

    await click('#d', { sel: '.autotaskcard__cfoot .btn--primary' })
    chk((await lastCall())?.payload == null, 'D：结论没改 → 不带 `conclusion`', JSON.stringify(await lastCall()))

    await clearCalls()
    await type('#d', '.autotaskcard__rows .autotaskcard__input', '  页面默认跟随系统主题  ')
    await click('#d', { sel: '.autotaskcard__cfoot .btn--primary' })
    const dEdited = await lastCall()
    chk(
      dEdited?.payload?.conclusion === '页面默认跟随系统主题',
      'D：改过结论 → 带 `conclusion`（已 trim）',
      JSON.stringify(dEdited)
    )
    chk(dEdited?.decision === 'accept', 'D：走的是 `accept`（驳回那条路带的是 `rejectReason`，另一脚本覆盖）')

    await clearCalls()
    await type('#d', '.autotaskcard__rows .autotaskcard__input', `${D_BLOCK.conclusion} `)
    await click('#d', { sel: '.autotaskcard__cfoot .btn--primary' })
    chk(
      (await lastCall())?.payload == null,
      'D：改回原值（只多一个尾空格）→ 不带 `conclusion`',
      JSON.stringify(await lastCall())
    )
    await page.screenshot({ path: path.join(OUT, 'cards.png'), fullPage: true })

    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    console.log(`截图：${path.join(OUT, 'cards.png')}`)
    if (fails.length) process.exitCode = 1
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
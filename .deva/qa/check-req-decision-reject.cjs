/*
 * 会话内「决策候选卡」（D 卡）的驳回留痕：**驳回不再一步落终态**，要先展开一行可选理由框。
 *
 * 为什么单独一个脚本：这是**交互 + 载荷**两件事，typecheck 只看得出签名对不对，看不出
 * 「点驳回有没有真把理由带进 `resolveReq` 的第三个参数」——而那正是主进程写
 * `BoardDecision.rejectReason` 的唯一来源，漏了它整个留痕功能就是空的。
 *
 * 用 esbuild 打包真的 `ReqDecisionCard`（`store/chat` / provider 用桩，词条取产品真实 messages），
 * 把 `req-card.css` 等产品 CSS 原文注进页面，在真 Chrome 里点一遍：
 *   驳回 → 输入框开 → 填字 → 确认驳回 → 断言 `resolveReq(id, 'reject', { rejectReason })`。
 *
 * 用法：node .deva/qa/check-req-decision-reject.cjs
 * 产物：.deva/qa/dist/req-decision-reject/
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'req-decision-reject')
const CARD = R('features/chat/RequirementCards.tsx')

const CSS = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('features/chat/req-card.css')
]

/* 两张卡：待确认的（验证驳回流程）、已驳回的（验证回执文案换成「已记入 #seq 的决策区」）。 */
const PENDING = {
  kind: 'reqdecision',
  id: 'tool-dec-1',
  conclusion: '页面默认走暗色主题',
  reason: '多数使用者长时间在夜间开着它。',
  stage: 'detail',
  seq: 12,
  cardTitle: '看板卡详情页的决策区',
  status: 'pending'
}
const DONE = { ...PENDING, id: 'tool-dec-2', status: 'rejected' }

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { ReqDecisionCard } from ${JSON.stringify(CARD.split(path.sep).join('/'))}

const PENDING = ${JSON.stringify(PENDING)}
const DONE = ${JSON.stringify(DONE)}

function Stage() {
  return (
    <main className="cf-conv" style={{ padding: '24px' }}>
      <div id="pending" style={{ width: 560, maxWidth: '100%', marginBottom: 24 }}>
        <ReqDecisionCard block={PENDING} />
      </div>
      <div id="done" style={{ width: 560, maxWidth: '100%' }}>
        <ReqDecisionCard block={DONE} />
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')).render(<Stage />)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvrej-'))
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

  /* 判据桩：`resolveReq` 把 (id, decision, payload) 记到 window，好断言「理由真的带上了」。 */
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
      'export function useChatStream() { return { messages: [], streaming: false } }',
      'export const useI18n = undefined'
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
    await page.setViewport({ width: 640, height: 900, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('#pending .autotaskcard')

    /** 点「待确认」卡里文字匹配的按钮；`within` 给出选择器范围。 */
    const click = (within, text) =>
      page.evaluate(
        async (sel, label) => {
          const root = document.querySelector(sel)
          const btn = [...(root?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === label)
          if (!btn) return { found: false }
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          await new Promise((r) => setTimeout(r, 80))
          return { found: true }
        },
        within,
        text
      )

    /** 读「待确认」卡当前形态：按钮文字、有没有理由框、框的类名与占位。 */
    const shape = (within) =>
      page.evaluate((sel) => {
        const root = document.querySelector(sel)
        const ta = root?.querySelector('textarea')
        return {
          btns: [...(root?.querySelectorAll('.autotaskcard__cfoot button') ?? [])].map((b) => b.textContent.trim()),
          hasTextarea: !!ta,
          cls: ta?.className ?? '',
          placeholder: ta?.getAttribute('placeholder') ?? '',
          inlineStyle: ta?.getAttribute('style') ?? ''
        }
      }, within)

    const before = await shape('#pending')
    chk(before.btns.join('/') === '驳回/确认入库', '初始底栏：驳回 + 确认入库', JSON.stringify(before.btns))
    chk(before.hasTextarea === false, '初始没有理由框（驳回不该一步执行）')

    /* ── ① 点「驳回」：应展开理由框，不是直接落终态 ── */
    await click('#pending', '驳回')
    const opened = await shape('#pending')
    chk(opened.hasTextarea === true, '点「驳回」展开一行理由框（没有直接执行）')
    chk(opened.btns.join('/') === '取消/确认驳回', '底栏换成：取消 + 确认驳回', JSON.stringify(opened.btns))
    chk(opened.cls.includes('cf-textarea'), '理由框用 `.cf-textarea`（不手写内联输入样式）', JSON.stringify(opened.cls))
    chk(opened.inlineStyle === '', '理由框没有内联样式（内联样式会丢焦点光圈、露浏览器默认框）', JSON.stringify(opened.inlineStyle))
    chk(opened.placeholder === '为什么不要它（可选）', '占位说清「可选」', JSON.stringify(opened.placeholder))
    await page.screenshot({ path: path.join(OUT, 'opened.png'), fullPage: true })
    chk((await page.evaluate(() => window.__calls.length)) === 0, '展开理由框本身不提交（等「确认驳回」）')

    /* ── ② 填一行理由 → 确认驳回：载荷必须带 rejectReason ── */
    await page.evaluate(async () => {
      const ta = document.querySelector('#pending textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '首屏截图要进文档，暗色看不清')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 60))
    })
    await click('#pending', '确认驳回')
    const calls = await page.evaluate(() => window.__calls)
    chk(calls.length === 1, '确认驳回只提交一次', JSON.stringify(calls.length))
    chk(calls[0]?.decision === 'reject', '提交的是 reject', JSON.stringify(calls[0]?.decision))
    chk(
      calls[0]?.payload?.rejectReason === '首屏截图要进文档，暗色看不清',
      '载荷带上 rejectReason（原话，不加工）',
      JSON.stringify(calls[0]?.payload)
    )

    /* ── ③ 不填理由也能驳：载荷不带 rejectReason（= 主进程按「未说明」处理） ── */
    await page.evaluate(() => {
      window.__calls.length = 0
    })
    await click('#pending', '驳回')
    /* 清空草稿：上一次填的字还留在组件 state 里（草稿保留是对的），这里显式清掉才验得到「没填」那条路径。 */
    await page.evaluate(async () => {
      const ta = document.querySelector('#pending textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 60))
    })
    await click('#pending', '确认驳回')
    const calls2 = await page.evaluate(() => window.__calls)
    chk(calls2.length === 1 && calls2[0]?.decision === 'reject', '空理由也能确认驳回', JSON.stringify(calls2))
    chk(calls2[0]?.payload == null, '没填理由时**不带** rejectReason（不传空串哨兵）', JSON.stringify(calls2[0]?.payload))

    /* ── ④ 「取消」能收：不提交、回到初始底栏 ── */
    await page.evaluate(() => {
      window.__calls.length = 0
    })
    await click('#pending', '驳回')
    await click('#pending', '取消')
    const afterCancel = await shape('#pending')
    chk(afterCancel.hasTextarea === false, '「取消」收起理由框')
    chk(afterCancel.btns.join('/') === '驳回/确认入库', '「取消」后底栏回到驳回 + 确认入库', JSON.stringify(afterCancel.btns))
    chk((await page.evaluate(() => window.__calls.length)) === 0, '「取消」不提交')

    /* ── ⑤ 已驳回的回执：文案写清记进哪张卡的决策区 ── */
    const doneText = await page.evaluate(() => document.querySelector('#done')?.textContent ?? '')
    chk(doneText.includes('#12'), '已驳回回执写出卡号（「已记入 #12 的决策区」）', JSON.stringify(doneText))
    chk(!doneText.includes('不留痕'), '已驳回回执不再说「不留痕」', JSON.stringify(doneText))
    await page.screenshot({ path: path.join(OUT, 'done.png'), fullPage: true })

    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    console.log(`截图：${path.join(OUT, 'opened.png')}`)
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
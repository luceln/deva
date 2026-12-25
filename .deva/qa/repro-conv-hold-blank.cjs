#!/usr/bin/env node
/**
 * #200「对话区偶发整片空白」——改法落地后的判据：不靠留白占位，改按内容位移补 `scrollTop`。
 *
 * ## 原来的故障（已修）
 *
 * `redesign/ConvMessage.tsx` 曾把进行中末条消息出现过的最大高度写进 `.msg__content` 的内联
 * `min-height`（峰值撑高），回合结束后若不跟随就继续撑着。内容比峰值矮时，差额就是**纯空白**：
 * 位置在正文之下、滚动区之内，贴底时正落满整屏 —— 这就是用户看到的「整片空白，结论出来又回来」。
 *
 * ## 现在的机制
 *
 * 撑高整段删除（消息不再写 `min-height`），改由对话区在内容高度变化时补 `scrollTop`：
 * `redesign/Conversation.tsx` 的 `captureVisual` / `restoreVisual` 记下视野上沿那个元素相对视口顶的
 * 偏移，变化后按位移把 `scrollTop` 补回来（`drift` 扣掉用户自己滚的那段）。`.cf-msgs` 上
 * `overflow-anchor: none`，原生锚定关着，位置完全由这层自己负责。
 *
 * ## 判据（期望行为）
 *
 *   S1 源码：`ConvMessage` 不再写内联 `min-height`（留白占位彻底去掉）
 *   S2 源码：`Conversation` 有 `restoreVisual`，且两条路都调（内容变化副作用 + 尺寸观察）
 *   S3 样式：`.cf-msgs` 仍关掉原生滚动锚定（否则与手写补偿各算一遍）
 *   R0 贴底起一轮、末条带一张待确认卡：内容盒内没有空白（基线）
 *   R1 贴底：卡收进时间轴之后，内容盒内不留空白，且没有内联 `min-height`
 *   R2 贴底：回合结束后同样不留空白
 *   R3 脱离跟随（上滚 60px）：卡收进时间轴 / 回合结束都不留空白
 *   R4 下一轮新消息到达后仍然没有空白
 *   R5 页面无报错
 *   C1 脱离跟随时，收缩发生在视野上方：`scrollTop` 按收缩量减少（Δtop ≈ 内容高度掉量）
 *   C2 同一场景：距底距离不变（读者视野没被带走）
 *
 * ## 反向验证（`--break`）
 *
 * 把 `restoreVisual` 短路掉（不再补 `scrollTop`）→ C1 / C2 必须变红：证明这两条盯的正是新机制，
 * 而不是空白消失带来的副作用。R 系列由「删掉撑高」保证，`--break` 不影响它们。
 *
 * 用法：
 *   node .deva/qa/repro-conv-hold-blank.cjs           # 正常，期望全部 PASS
 *   node .deva/qa/repro-conv-hold-blank.cjs --break   # 注入「不补 scrollTop」，期望 C1 / C2 变红
 * 产物：.deva/qa/dist/conv-hold-blank/{page.html,bundle.js}
 */
'use strict'
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))
const { stripComments } = require(path.join(__dirname, 'lib', 'strip-comments.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const STREAM = path.join(QA, 'stream-scroll')
const OUT = path.join(QA, 'dist', 'conv-hold-blank')
const MSG = path.join(SRC, 'redesign', 'ConvMessage.tsx')
const CONV = path.join(SRC, 'redesign', 'Conversation.tsx')
const CSS = path.join(SRC, 'redesign', 'redesign.css')
const BREAK = process.argv.includes('--break')

/** 内容盒内允许残留的空白（px）。正常状态实测是 0（校验器只在越界时给余量）。 */
const BLANK_MAX = 24
/** 视野钉住的容差（px）：md 排版取整、滚动条取整都在 1px 量级。 */
const ANCHOR_EPS = 4

const posix = (p) => p.split(path.sep).join('/')

let pass = 0
const fails = []
function chk(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  PASS ${label}${detail ? ` :: ${detail}` : ''}`)
  } else {
    fails.push(label)
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ''}`)
  }
}

/* ══════════════════ 反向注入：把「补 scrollTop」短路掉（仅 --break） ══════════════════ */

const ALIAS = { filter: /redesign[\\/]Conversation$/ }
/** 反向注入用的副本（与真源码同目录，相对 import 才解析得到；跑完删）。 */
const BREAK_COPY = path.join(SRC, 'redesign', 'Conversation.__norestore.tsx')
function breakPlugin() {
  const src = fs.readFileSync(CONV, 'utf8')
  const from = 'function restoreVisual(el: HTMLDivElement): void {'
  if (!src.includes(from)) throw new Error('--break 找不到 restoreVisual 定义：' + from)
  fs.writeFileSync(BREAK_COPY, src.split(from).join(`${from}\n  return // --break：不补 scrollTop`), 'utf8')
  return {
    name: 'norestore-alias',
    setup(b) {
      b.onResolve(ALIAS, () => ({ path: BREAK_COPY }))
    }
  }
}

/* ══════════════════ S 源码断言（先剥注释） ══════════════════ */

function staticChecks() {
  const msg = stripComments(fs.readFileSync(MSG, 'utf8'))
  chk(!msg.includes('style.minHeight') && !msg.includes('style.transition'), 'S1 消息不再写内联 min-height（留白占位已去掉）')

  const conv = stripComments(fs.readFileSync(CONV, 'utf8'))
  const calls = conv.split('restoreVisual(el)').length - 1
  chk(
    conv.includes('function restoreVisual(el: HTMLDivElement): void {') && calls >= 2,
    'S2 对话区有 restoreVisual，且内容变化副作用与尺寸观察都调它',
    `调用 ${calls} 处`
  )

  const css = stripComments(fs.readFileSync(CSS, 'utf8'))
  const iCss = css.indexOf('.cf-msgs {')
  chk(iCss > 0 && css.slice(iCss, iCss + 1600).includes('overflow-anchor: none'), 'S3 .cf-msgs 关掉原生滚动锚定（位置自己负责）')
}

/* ══════════════════ 页面（真组件 + 受控 messages） ══════════════════ */

const ENTRY = `
import { createRoot } from 'react-dom/client'
import { useReducer, useEffect } from 'react'
import { Conversation } from '${posix(path.join(SRC, 'redesign/Conversation'))}'
import { I18nProvider } from '${posix(path.join(SRC, 'i18n/i18n'))}'
import { ToastProvider } from '${posix(path.join(SRC, 'components/ToastProvider'))}'
import { ProfileProvider } from '${posix(path.join(SRC, 'store/profile'))}'

const noop = () => undefined
const store = { messages: [], streaming: false, listeners: new Set(), set(p) { Object.assign(store, p); for (const l of store.listeners) l() } }
window.__setChat = (p) => store.set(p)

function Harness() {
  const [, force] = useReducer((n) => n + 1, 0)
  useEffect(() => { store.listeners.add(force); return () => store.listeners.delete(force) }, [force])
  return (
    <Conversation
      currentSessionId="s1"
      messages={store.messages}
      streaming={store.streaming}
      streamStatus={{ elapsedSec: 1, reconnecting: null, compacting: false }}
      focusRoot={null}
      onOpenProfile={noop} onSend={() => Promise.resolve(true)} onStop={noop} onMount={noop}
      onAsk={noop} onPlan={noop} onMountReq={noop} onOpenProposal={noop} onOpenAutotask={noop}
      onDeleteTurns={() => Promise.resolve(false)} archived={false} onUnarchive={noop}
      attention={false} prefill={null} onPrefill={noop} onPrefillConsumed={noop}
      members={[]} formerMembers={[]} sessionStates={{}} mentionables={[]}
      onOpenMember={noop} onRemoveMember={noop} pendingCards={{}} boundTasks={[]}
      taskPersonaOf={() => undefined} onOpenTask={noop} onRunTask={noop}
      onToggleTask={noop} onDeleteTask={noop} onEditTask={noop}
    />
  )
}

let root = null
window.__mountConv = (w = 900, h = 620) => {
  if (root) { root.unmount(); root = null }
  const old = document.getElementById('host')
  if (old) old.remove()
  const host = document.createElement('div')
  host.id = 'host'
  host.style.cssText = 'position:fixed;left:0;top:0;width:' + w + 'px;height:' + h + 'px;display:flex;flex-direction:column'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(
    <I18nProvider><ProfileProvider><ToastProvider><Harness /></ToastProvider></ProfileProvider></I18nProvider>
  )
}
`

const HARNESS = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const scroller = () => document.querySelector('.cf-msgs')
/** 量：滚动容器 + 末条消息内容盒 + 内容盒里「最后一个子元素之下」的纯空白。 */
window.__snap = () => {
  const el = scroller()
  if (!el) return null
  const contents = [...el.querySelectorAll('.msg__content')]
  const last = contents[contents.length - 1]
  return {
    top: +el.scrollTop.toFixed(1),
    sh: el.scrollHeight,
    ch: el.clientHeight,
    dist: +(el.scrollHeight - el.scrollTop - el.clientHeight).toFixed(1),
    lastContentH: last ? +last.getBoundingClientRect().height.toFixed(1) : 0,
    lastMinH: last ? last.style.minHeight : '',
    blank: (() => {
      if (!last) return 0
      const kids = [...last.children].filter((k) => k.getBoundingClientRect().height > 0.5)
      if (!kids.length) return +last.getBoundingClientRect().height.toFixed(1)
      return +(last.getBoundingClientRect().bottom - kids[kids.length - 1].getBoundingClientRect().bottom).toFixed(1)
    })()
  }
}

let seq = 0
const mk = (role, text) => ({ id: 'm' + ++seq, role, blocks: text ? [{ kind: 'text', text, id: 'b' + seq }] : [] })
let msgs = []
const hist = (turns, repeat) => {
  const out = []
  for (let i = 0; i < turns; i++) {
    out.push(mk('user', '第 ' + (i + 1) + ' 个问题'))
    out.push(mk('assistant', '第 ' + (i + 1) + ' 个回答。\\n\\n' + '这是一段比较长的正文，用来把内容撑高。'.repeat(repeat)))
  }
  return out
}
/** 铺历史 → 滚到底 → 起一轮流式，末条助手带给定块。 */
window.__boot = async (turns, repeat, w, h, blocks) => {
  window.__mountConv(w, h)
  await sleep(250)
  msgs = hist(turns, repeat)
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(300)
  const el = scroller()
  el.scrollTop = el.scrollHeight
  await sleep(200)
  msgs.push(mk('user', '现在请处理这些文件'))
  msgs.push({ id: 'm' + ++seq, role: 'assistant', blocks })
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(250)
  return window.__snap()
}
window.__setBlocks = async (blocks) => {
  const last = msgs[msgs.length - 1]
  msgs[msgs.length - 1] = { ...last, blocks }
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(250)
  return window.__snap()
}
/**
 * 用户上滚一格：真 wheel（派在消息区里，与真滚轮同目标）+ 位移。
 * 位移本身也会触发 scroll，组件的方向判据同样会判脱离；派 wheel 是为了覆盖「靠输入事件脱离」那条路。
 */
window.__scrollUp = async (px) => {
  const el = scroller()
  el.dispatchEvent(new WheelEvent('wheel', { deltaY: -px, bubbles: true }))
  el.scrollTop = el.scrollTop - px
  await sleep(200)
  return window.__snap()
}
window.__endTurn = async () => {
  const last = msgs[msgs.length - 1]
  msgs[msgs.length - 1] = { ...last, durationMs: 612000 }
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(250)
  return window.__snap()
}
window.__nextTurn = async (text) => {
  msgs.push(mk('user', '继续'))
  msgs.push(mk('assistant', text))
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(300)
  return window.__snap()
}
/** 是否已脱离跟随（浮标「回到最新」挂着即脱离）。 */
window.__detached = () => {
  const el = scroller()
  const btn = document.querySelector('.cf-jump')
  return { dist: el ? +(el.scrollHeight - el.scrollTop - el.clientHeight).toFixed(1) : 0, btn: !!btn }
}
/** 视野上沿那个元素相对视口顶的偏移：读者「正在读的那一行」在屏幕上的位置，稳定性就看它。 */
window.__topProbe = () => {
  const el = scroller()
  const box = el.getBoundingClientRect()
  const n = document
    .elementsFromPoint(box.left + el.clientWidth / 2, box.top + 2)
    .find((x) => x !== el && el.contains(x) && !['sticky', 'fixed'].includes(getComputedStyle(x).position))
  return n ? { off: +(n.getBoundingClientRect().top - box.top).toFixed(1), cls: String(n.className || '') } : null
}
/** 把视野上方第一条消息缩短 px（负外边距，等价于视野上方内容少掉这么多）。 */
window.__shrinkAbove = async (px) => {
  const el = scroller()
  const box = el.getBoundingClientRect()
  const target = [...el.querySelectorAll('[data-msg-id]')].find((n) => n.getBoundingClientRect().bottom < box.top - 5)
  if (!target) return null
  target.style.marginTop = '-' + px + 'px'
  await sleep(300)
  return { id: target.dataset.msgId }
}
window.__ready = true
`

/** 一张待确认的需求提议卡（`reqcard`）：处置后按 #197 收进「工作过程」时间轴，高度从整张卡变成一行。 */
const CARD = {
  kind: 'reqcard',
  id: 'rc1',
  title: '把对话区空白问题单独开一张卡',
  desc: '现象：跑长任务时对话区整片空白，结论出来后又回来。'.repeat(6),
  cardKind: 'req',
  sessionTitle: 'Deva 二次开发'
}
const TAIL = { kind: 'text', id: 'bx', text: '已交给 验收 独立复核 #198' }
/** 卡下面再接一段长正文：滚到底时卡留在视野上方，用来量「收缩在视野上方」的补偿。 */
const LONG = {
  kind: 'text',
  id: 'by',
  text: Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段正文：这段话用来把内容撑满一屏以上，让那张卡落在视野上沿之外。`).join('\n\n')
}

async function build() {
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, 'entry.tsx'), ENTRY, 'utf8')
  await esbuild.build({
    entryPoints: [path.join(OUT, 'entry.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome120',
    outfile: path.join(OUT, 'bundle.js'),
    jsx: 'automatic',
    loader: { '.tsx': 'tsx', '.ts': 'ts', '.css': 'css' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      ...(BREAK ? [breakPlugin()] : []),
      {
        name: 'stub',
        setup(b) {
          b.onResolve({ filter: /\/store\/chat$/ }, () => ({ path: path.join(STREAM, 'stub-chat.js') }))
          b.onResolve({ filter: /\/store\/models$/ }, () => ({ path: path.join(STREAM, 'stub-models.js') }))
          b.onResolve({ filter: /\/store\/extensions$/ }, () => ({ path: path.join(STREAM, 'stub-extensions.js') }))
          b.onResolve({ filter: /\/features\/browser\/shared$/ }, () => ({ path: path.join(STREAM, 'stub-browser.js') }))
        }
      }
    ],
    logLevel: 'error',
    nodePaths: [path.join(REPO, 'node_modules')]
  })
  const read = (p) => fs.readFileSync(p, 'utf8')
  const css = ['styles/tokens.css', 'styles/app.css', 'redesign/redesign.css']
    .map((p) => `<style>${read(path.join(SRC, p))}</style>`)
    .join('\n')
  const pagePath = path.join(OUT, 'page.html')
  fs.writeFileSync(
    pagePath,
    `<!doctype html><html data-theme="light"><head><meta charset="utf-8">
${css}<style>html,body{margin:0;height:100%;background:var(--bg);font-family:sans-serif}#root{height:100%}</style>
</head><body><div id="root"></div>
<script>window.__errors=[];window.addEventListener('error',function(e){window.__errors.push(String(e.message||e.error||e))})</script>
<script>${read(path.join(STREAM, 'deva-stub.js'))}</script>
<script>${read(path.join(STREAM, 'stub-chat.js')).replace(/export /g, '')}</script>
<script>try{${read(path.join(OUT, 'bundle.js'))}}catch(e){window.__errors.push('bundle threw: '+(e&&(e.stack||e.message)))}</script>
<script>${HARNESS}</script>
</body></html>`,
    'utf8'
  )
  return pagePath
}

function findChrome() {
  return [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter((p) => fs.existsSync(p))[0]
}

async function behavior() {
  const puppeteer = require('puppeteer')
  const pagePath = await build()
  const browser = await launchQaBrowser(puppeteer, {
    label: 'conv-hold-blank',
    executablePath: findChrome(),
    args: ['--no-sandbox', '--disable-gpu']
  })
  const show = (label, o) => console.log('    ' + label.padEnd(10) + JSON.stringify(o))
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 1000, height: 680, deviceScaleFactor: 1 })
    page.on('pageerror', (e) => console.log('    PAGEERROR ' + String(e.message || e).slice(0, 200)))
    await page.goto('file://' + posix(pagePath), { waitUntil: 'networkidle0' })
    await page.waitForFunction('window.__ready === true', { timeout: 20000 })

    /* ── 场景 A：贴底，卡收进时间轴，回合结束 ── */
    console.log('\n  场景 A（贴底）：待确认卡 → 已处置收进时间轴')
    const a0 = await page.evaluate((b) => window.__boot(20, 4, 900, 520, b), [CARD, TAIL])
    show('boot', a0)
    chk(a0.blank <= BLANK_MAX, 'R0 起一轮时内容盒内没有空白（基线）', `blank=${a0.blank}`)
    const a1 = await page.evaluate((b) => window.__setBlocks(b), [{ ...CARD, status: 'accepted' }, TAIL])
    show('settle', a1)
    chk(a1.blank <= BLANK_MAX, 'R1 贴底：卡收进时间轴后内容盒内不留空白', `blank=${a1.blank} minH=${a1.lastMinH}`)
    chk(a1.lastMinH === '', 'R1b 贴底：末条消息没有内联 min-height（不靠留白占位）', `minH="${a1.lastMinH}"`)
    const a2 = await page.evaluate(() => window.__endTurn())
    show('endTurn', a2)
    chk(a2.blank <= BLANK_MAX, 'R2 贴底：回合结束后不留空白', `blank=${a2.blank} minH=${a2.lastMinH}`)

    /* ── 场景 B：脱离跟随（上滚 60px），同样的收缩 + 回合结束 + 下一轮 ── */
    console.log('\n  场景 B（上滚 60px 脱离跟随）：同样的收缩 + 回合结束')
    await page.evaluate((b) => window.__boot(20, 4, 900, 520, b), [CARD, TAIL])
    const b0 = await page.evaluate(() => window.__scrollUp(60))
    show('scrollUp', b0)
    // 脱离跟随的判据不能用「回到最新」浮标：它按 BOTTOM_THRESHOLD(200px) 的宽松口径显隐，
    // 上滚 60px 时不显示也不代表还在跟随。改成看向上滚之后内容变长会不会把视口拽走。
    const bGrow = await page.evaluate(
      (b) => window.__setBlocks(b),
      [CARD, { ...TAIL, text: TAIL.text + '\n\n' + '再续一段正文。'.repeat(30) }]
    )
    show('grow', bGrow)
    chk(Math.abs(bGrow.top - b0.top) <= 2, 'B0 上滚 60px 后已脱离跟随（内容变长，视口没被拽走）', `top ${b0.top} → ${bGrow.top}`)
    const b1 = await page.evaluate((b) => window.__setBlocks(b), [{ ...CARD, status: 'accepted' }, TAIL])
    show('settle', b1)
    chk(b1.blank <= BLANK_MAX, 'R3a 脱离跟随：卡收进时间轴后不留空白', `blank=${b1.blank} minH=${b1.lastMinH}`)
    const b2 = await page.evaluate(() => window.__endTurn())
    show('endTurn', b2)
    chk(b2.blank <= BLANK_MAX, 'R3b 脱离跟随：回合结束后不留空白', `blank=${b2.blank} minH=${b2.lastMinH}`)
    const b3 = await page.evaluate(() => window.__nextTurn('新结论一：内容回来了'))
    show('nextTurn', b3)
    chk(b3.blank <= BLANK_MAX, 'R4 下一轮新消息到达后仍然没有空白', `blank=${b3.blank} minH=${b3.lastMinH}`)

    /* ── 场景 C：脱离跟随时「视野上沿那一行」必须钉住 ──
       C1 收缩发生在视野下方（卡收进时间轴）：读者正在读的那一行不该动，scrollTop 也不该动。
       C2 收缩发生在视野上方（把上一条消息缩短 200px）：scrollTop 必须同步减少 200，那一行仍不动。
          这是新机制的正题——不补 scrollTop 的话画面会整体下移 200px（`--break` 就红在这里）。 */
    console.log('\n  场景 C（脱离跟随）：视野上沿那一行钉住')
    await page.evaluate((b) => window.__boot(20, 4, 900, 520, b), [CARD, LONG])
    const c0 = await page.evaluate(() => window.__scrollUp(600))
    const cProbe0 = await page.evaluate(() => window.__topProbe())
    show('scrollUp', { ...c0, probe: cProbe0 })
    const c1 = await page.evaluate((b) => window.__setBlocks(b), [{ ...CARD, status: 'accepted' }, LONG])
    const cProbe1 = await page.evaluate(() => window.__topProbe())
    show('settle', { ...c1, probe: cProbe1 })
    chk(Math.abs(c1.top - c0.top) <= 2, 'C1a 收缩在视野下方：scrollTop 不动（不该无端上移）', `top ${c0.top} → ${c1.top}`)
    chk(Math.abs(cProbe1.off - cProbe0.off) <= 2, 'C1b 收缩在视野下方：那一行仍在原处', `off ${cProbe0.off} → ${cProbe1.off}`)

    const SHRINK = 200
    const c2sh = await page.evaluate((px) => window.__shrinkAbove(px), SHRINK)
    const c2 = await page.evaluate(() => window.__snap())
    const cProbe2 = await page.evaluate(() => window.__topProbe())
    show('shrinkAbove', { ...c2, id: c2sh && c2sh.id, probe: cProbe2 })
    chk(c2sh !== null, 'C2a 找到视野上方的消息并缩短它（构造「收缩在视野上方」）', `id=${c2sh && c2sh.id}`)
    chk(
      Math.abs(c0.top - c2.top - SHRINK) <= 4,
      'C2b 收缩在视野上方：scrollTop 同步减少收缩量（画面不跟着内容上移）',
      `Δtop=${(c0.top - c2.top).toFixed(1)} 应 ≈ ${SHRINK}`
    )
    chk(Math.abs(cProbe2.off - cProbe0.off) <= 2, 'C2c 收缩在视野上方：那一行仍在原处', `off ${cProbe0.off} → ${cProbe2.off}`)
    chk(c2.lastMinH === '', 'C3 同一场景：没有内联 min-height（不靠留白占位）', `minH="${c2.lastMinH}"`)

    const errs = await page.evaluate(() => window.__errors)
    chk(!errs || errs.length === 0, 'R5 页面无报错', errs && errs.length ? JSON.stringify(errs).slice(0, 200) : '')
  } finally {
    await browser.close()
    if (fs.existsSync(BREAK_COPY)) fs.unlinkSync(BREAK_COPY)
  }
}

async function main() {
  console.log(`== 对话区空白 / 视野锚定（${BREAK ? '反向注入：不补 scrollTop' : '正常'}） ==`)
  staticChecks()
  await behavior()
  console.log(`\n结果：${pass} PASS / ${fails.length} FAIL`)
  if (fails.length) console.log('FAIL: ' + fails.join(' | '))
  process.exit(fails.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

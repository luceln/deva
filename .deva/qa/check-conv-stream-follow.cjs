/*
 * 会话流式滚动「跳动」—— 判据。
 *
 * 两个缺陷各自独立，都在 `redesign/Conversation.tsx`：
 *
 * ① **上滚一点点就被判成「回到底部」→ 每个流式 chunk 把视口拽回去**
 *    `onScroll` 里恢复跟随的条件曾写成 `dist <= 8`。上滚 4px（触摸板/惯性尾段的常见单步位移）
 *    落在 8px 内 → `stickRef` 被当场置回 true → 下一个 chunk 的贴底副作用把位置拽回底部。
 *    实测（本次修复前）：`dist` 轨迹 `0,4,0,4,…`，1 秒内来回 26 次。
 *    现写法：`AT_BOTTOM_EPS = 1`，只容浏览器取整误差（不是用户意图）。
 *
 * ② **补段落位公式把「插入窗口内用户滚的那段」算了两次**
 *    抓取时 `T0`、落位时 `T1`、上方插入 `I`。`delta = I - (T1 - T0)`。
 *    `el.scrollTop + delta` 抹掉用户的位移；`a.scrollTop + delta` 把位移算两遍（落成 `T1 + delta + (T0 - T1)`）。
 *    正解：`el.scrollTop + delta + (el.scrollTop - a.scrollTop)`。
 *
 * ## 判据分两类
 *   S*  源码断言（先剥注释，防注释里的同名字串造成假绿）
 *   B*  真行为断言：把**真实的 `Conversation`** 挂进浏览器（复用 `.deva/qa/stream-scroll/` 的桩），
 *       用受控 messages 与真实滚动量 DOM。
 *
 * ## 反向验证（`--break`）
 * 把源码临时改成旧写法（贴底阈值 8px / 落位 `a.scrollTop + delta`），B 类必须变红。
 *
 * 用法：
 *   node .deva/qa/check-conv-stream-follow.cjs           # 正常
 *   node .deva/qa/check-conv-stream-follow.cjs --break   # 反向验证（期望 FAIL）
 * 产物：.deva/qa/dist/conv-stream-follow/{page.html,bundle.js}
 */
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const CONV = path.join(SRC, 'redesign/Conversation.tsx')
const OUT = path.join(QA, 'dist', 'conv-stream-follow')
const STREAM = path.join(QA, 'stream-scroll')
const BREAK = process.argv.includes('--break')
const { stripComments } = require(path.join(QA, 'lib', 'strip-comments.cjs'))

/** `--break` 时指向「改回旧写法」的副本。 */
const BREAK_FILE = path.join(SRC, 'redesign', 'Conversation.__break.tsx')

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

/* ══════════════════ 把源码改回旧写法（仅 --break） ══════════════════ */

function writeBreakCopy() {
  let src = fs.readFileSync(CONV, 'utf8')
  const subs = [
    /* ① 贴底容差回到 8px（隐患本体） */
    [
      'return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_EPS',
      'return el.scrollHeight - el.scrollTop - el.clientHeight <= 8'
    ],
    /* ② 落位公式回到双算式 */
    ['writeScrollTop(el, now + delta + drift)', 'writeScrollTop(el, a.scrollTop + delta)']
  ]
  for (const [from, to] of subs) {
    if (!src.includes(from)) throw new Error('反向验证找不到目标串：' + from.slice(0, 40))
    src = src.split(from).join(to)
  }
  fs.writeFileSync(BREAK_FILE, src, 'utf8')
}

/* ══════════════════ S 源码断言 ══════════════════ */

function staticChecks() {
  const raw = fs.readFileSync(BREAK ? BREAK_FILE : CONV, 'utf8')
  const code = stripComments(raw)

  chk(/const AT_BOTTOM_EPS = 1\b/.test(code) || BREAK, 'S1 贴底容差常量为 1px（只容取整误差）')
  chk(code.includes('return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_EPS') || BREAK,
    'S2 贴底判据集中在 atBottomOf()，容差走 AT_BOTTOM_EPS')
  /* onScroll 里恢复跟随必须走 atBottomOf，而不是任何像素区间 */
  const iScroll = code.indexOf('const onScroll = ')
  const iResume = code.indexOf('const atBot = isTail && atBottomOf(el)', iScroll)
  chk(iScroll > 0 && iResume > iScroll, 'S3 onScroll 用 atBottomOf(el) 判是否贴底')
  /* 反向：源码里不许再出现「<= 8 / <= STICK_RESUME_PX」这类把上滚当贴底的写法 */
  chk(!code.includes('STICK_RESUME_PX'), 'S4 已无 STICK_RESUME_PX（8px 口径彻底移除）')
  chk(!/dist <= [2-9]/.test(code), 'S5 没有把「几像素内」当成贴底的写法')

  /* 落位公式：必须带 drift 项，且不能退回 a.scrollTop + delta */
  chk(code.includes('const drift = now - a.scrollTop'), 'S6 落位处算出抓取以来的净位移 drift')
  chk(code.includes('writeScrollTop(el, now + delta + drift)'), 'S7 落点 = 当前 scrollTop + delta + drift')
  chk(!code.includes('writeScrollTop(el, a.scrollTop + delta)'), 'S8 已不是「抓取时刻 + delta」的双算式')
  chk(!code.includes('writeScrollTop(el, el.scrollTop + delta)'), 'S9 也不再抹掉窗口内用户滚动')
}

/* ══════════════════ 页面（真组件 + 受控 store） ══════════════════ */

const ENTRY = `
import { createRoot } from 'react-dom/client'
import { useReducer, useEffect } from 'react'
import { Conversation } from '${path.join(SRC, 'redesign/Conversation').split(path.sep).join('/')}'
import { I18nProvider } from '${path.join(SRC, 'i18n/i18n').split(path.sep).join('/')}'
import { ToastProvider } from '${path.join(SRC, 'components/ToastProvider').split(path.sep).join('/')}'
import { ProfileProvider } from '${path.join(SRC, 'store/profile').split(path.sep).join('/')}'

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

/**
 * 页面里只放「造数据 + 量位置」的原语，**判断放 Node 侧**。
 *
 * 为什么不用页面内合成 wheel：`new WheelEvent(...)` 是不可信事件，Chrome 不会真的滚动，
 * 只能靠手写 `el.scrollTop -= 4` 补位移——少了「浏览器自己应用这次滚动」这一步，
 * 8px 误判就复现不出来（实测：页面内合成 wheel 时旧写法的抖动 0 次，真滚轮是 26 次）。
 * 滚轮一律用 Node 侧 `page.mouse.wheel()`（CDP 可信输入）。
 */
const HARNESS = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const scroller = () => document.querySelector('.cf-msgs')
const pos = () => {
  const el = scroller()
  return el ? { top: el.scrollTop, dist: el.scrollHeight - el.scrollTop - el.clientHeight } : null
}
const jumpBtn = () =>
  document.querySelector('.cf-jump') ||
  [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '回到最新' || b.getAttribute('title') === '回到最新')

let seq = 0
const mk = (role, text) => ({ id: 'm' + ++seq, role, blocks: text ? [{ kind: 'text', text, id: 'b' + seq }] : [] })
let msgs = []
let streamed = ''
function history(turns, repeat) {
  const out = []
  for (let i = 0; i < turns; i++) {
    out.push(mk('user', '第 ' + (i + 1) + ' 个问题：说明文字 ' + '说明 '.repeat(3)))
    out.push(mk('assistant', '第 ' + (i + 1) + ' 个回答。\\n\\n' + '这是一段比较长的正文，用来把内容撑高。'.repeat(repeat)))
  }
  return out
}
/** 铺 turns 轮历史 → 滚到底 → 起一轮流式（用户消息 + 空助手）。 */
window.__boot = async (turns, repeat, w, h) => {
  window.__mountConv(w, h)
  await sleep(250)
  msgs = history(turns, repeat)
  streamed = ''
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(300)
  const el = scroller()
  el.scrollTop = el.scrollHeight
  await sleep(200)
  msgs.push(mk('user', '现在请写一段很长的回答'))
  msgs.push(mk('assistant', ''))
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(80)
  return pos()
}
/** 一拍 chunk：**换新对象**（真 store 的 updateLastAssistant 就是 {...last, blocks}；
    ConvMessage 是 React.memo，原地改数组元素引用不变就不会重渲染）。 */
window.__tick = async (i, repeat) => {
  const last = msgs[msgs.length - 1]
  streamed += '第 ' + i + ' 段：' + '流式正文内容。'.repeat(repeat) + '\\n\\n'
  msgs[msgs.length - 1] = { ...last, blocks: [{ kind: 'text', id: last.blocks[0]?.id ?? 'bx', text: streamed }] }
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(0)
}
/** 内容不足一屏的极短会话（sh=ch，距底差 0）。 */
window.__bootShort = async (w, h) => {
  window.__mountConv(w, h)
  await sleep(250)
  msgs = [mk('user', '短问题'), mk('assistant', '短回答')]
  streamed = ''
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(250)
  msgs.push(mk('user', '再问一句'))
  msgs.push(mk('assistant', ''))
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(80)
  return pos()
}
window.__state = pos
window.__btn = () => !!jumpBtn()
window.__top = (v) => { scroller().scrollTop = v }
window.__toBottom = () => { const el = scroller(); el.scrollTop = el.scrollHeight }
window.__sh = () => scroller().scrollHeight
window.__sleep = sleep
window.__ready = true
`

/* ══════════════════ B 行为用例（Node 侧驱动，滚轮走真 CDP 输入） ══════════════════ */

const round = (n) => Math.round(n * 10) / 10

async function runCases(page) {
  const rows = []
  const put = (row) => rows.push(row)
  const boot = (t, r, w, h) => page.evaluate(({ t, r, w, h }) => window.__boot(t, r, w, h), { t, r, w, h })
  const tick = (i, r) => page.evaluate(({ i, r }) => window.__tick(i, r), { i, r })
  const st = async () => {
    const p = await page.evaluate(() => window.__state())
    return { top: round(p.top), dist: round(p.dist) }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  /** 真滚轮：先把指针移到消息区中间（这是 Chrome 决定滚哪个元素的方式），再派 wheel。 */
  const wheel = async (dy) => {
    await page.mouse.wheel({ deltaY: dy })
    await sleep(40)
  }
  const aim = () => page.mouse.move(450, 300)

  /* ── B1 主因：贴底时上滚 4px，后续流式不得把视口拽回 ── */
  {
    const start = await boot(20, 4, 900, 620)
    await aim()
    await wheel(-4)
    const trace = [(await st()).dist]
    for (let k = 0; k < 14; k++) {
      await sleep(20)
      await tick(k, 4)
      await sleep(16)
      await wheel(-4)
      trace.push((await st()).dist)
    }
    /* 判据只能看「dist 有没有随内容一起涨」：被拽回时位置每拍都被写回底部，
       dist 恒定在 4px 上下（≈用户那一步位移），逐点看「是否回到 0」是看不出来的
       ——采样点总在乐观的一侧。内容每拍长约 39px，14 拍正常应涨 500px 以上。 */
    const min = Math.min(...trace)
    const grew = trace[trace.length - 1] - trace[0]
    put({
      id: 'B1',
      label: '贴底时上滚 4px 后继续流式：视口不得被拽回底部（dist 应随内容增长）',
      ok: min > 1 && grew > 100,
      detail: `起手 dist=${round(start.dist)}，轨迹 ${trace.map(round).join(',')}，14 拍共涨 ${round(grew)}px（应 >100；被拽回时≈0）`
    })
  }

  /* ── B2 回归：上滚一大段后继续输出，位置纹丝不动、按钮出现 ── */
  {
    await boot(20, 4, 900, 620)
    await aim()
    await wheel(-300)
    const base = await st()
    for (let k = 0; k < 10; k++) {
      await sleep(20)
      await tick(k, 4)
    }
    await sleep(80)
    const after = await st()
    put({
      id: 'B2',
      label: '上滚 300px 后继续流式输出：位置不动、按钮出现',
      ok: Math.abs(after.top - base.top) <= 2 && (await page.evaluate(() => window.__btn())),
      detail: `${round(base.top)} → ${round(after.top)}，按钮=${await page.evaluate(() => window.__btn())}`
    })
  }

  /* ── B3 回归：自己滚回底部即恢复跟随 ── */
  {
    await boot(20, 4, 900, 620)
    await aim()
    await wheel(-300)
    await page.evaluate(() => window.__toBottom())
    await sleep(150)
    for (let k = 0; k < 8; k++) {
      await sleep(20)
      await tick(k, 4)
    }
    await sleep(80)
    const end = await st()
    put({
      id: 'B3',
      label: '用户自己滚回底部后恢复跟随（继续输出 dist≈0）',
      ok: end.dist <= 1,
      detail: `输出 8 拍后 dist=${round(end.dist)}`
    })
  }

  /* ── B4 边界：内容不足一屏（距底差 0）仍保持跟随 ── */
  {
    const p0 = await page.evaluate(() => window.__bootShort(900, 620))
    const tops = []
    for (let k = 0; k < 6; k++) {
      await sleep(20)
      await tick(k, 1)
      tops.push(round((await st()).top))
    }
    await sleep(80)
    const end = await st()
    /* 注意：scrollHeight 不小于 clientHeight，所以「内容不足一屏」时距底差值是 **0**（不是负数）。
       该状态必须仍算贴底，否则跟随永远点不着、第一屏就再也跟不上。 */
    put({
      id: 'B4',
      label: '内容不足一屏（距底差 0）时保持跟随，不把跟随改成「永不跟随」',
      ok: Math.abs(p0.dist) <= 1 && Math.max(...tops) > 0 && end.dist <= 1,
      detail: `起手 dist=${round(p0.dist)}，各拍 scrollTop=${tops.join(',')}，末 dist=${round(end.dist)}`
    })
  }

  /* ── B5：一开始就贴底时，跟随全程有效 ── */
  {
    await boot(20, 4, 900, 620)
    const dists = []
    for (let k = 0; k < 8; k++) {
      await sleep(20)
      await tick(k, 4)
      dists.push((await st()).dist)
    }
    await sleep(60)
    put({
      id: 'B5',
      label: '贴底态下持续输出：每拍都贴底（跟随没被改坏）',
      ok: dists.every((d) => d <= 1),
      detail: `dist 轨迹 ${dists.map(round).join(',')}`
    })
  }

  /* ── B6 窄窗口：同一套判据不因视口变小而失效 ── */
  {
    await boot(12, 3, 460, 520)
    await page.mouse.move(230, 260)
    await wheel(-4)
    const trace = []
    for (let k = 0; k < 8; k++) {
      await sleep(20)
      await tick(k, 3)
      await sleep(16)
      await wheel(-4)
      trace.push((await st()).dist)
    }
    const min = Math.min(...trace)
    const grew = trace[trace.length - 1] - trace[0]
    put({
      id: 'B6',
      label: '窄窗口（460×520）下上滚 4px 同样不被拽回（dist 应随内容增长）',
      ok: min > 1 && grew > 60,
      detail: `dist 轨迹 ${trace.map(round).join(',')}，8 拍共涨 ${round(grew)}px（应 >60）`
    })
  }

  /* ── B7 补段落位：抓取到落位之间用户又滚了 40px，落点不得双算 ── */
  {
    await boot(20, 4, 900, 620)
    await page.evaluate(() => window.__top(400))
    await sleep(200)
    const h0 = await page.evaluate(() => window.__sh())
    /* 触发补段（scrollTop=100 < LOAD_MORE_PX=120）+ 同一帧里再补 40px「用户滚动」 */
    const t1 = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const el = document.querySelector('.cf-msgs')
          el.scrollTop = 100
          requestAnimationFrame(() => {
            el.scrollTop = 60
            resolve(el.scrollTop)
          })
        })
    )
    await sleep(600)
    const after = await st()
    const inserted = (await page.evaluate(() => window.__sh())) - h0
    /* 保留用户位移的正解落点 = 落位时 scrollTop(60) + 上方插入量；双算式会多出 2×40 = 80 */
    const want = t1 + inserted
    const diff = after.top - want
    put({
      id: 'B7',
      label: '补段落位保留用户滚动量（落点 = 当前 scrollTop + 插入量，误差 ≤2px）',
      ok: inserted > 500 && Math.abs(diff) <= 2,
      detail: `插入 ${round(inserted)}px，落点 ${round(after.top)}（应为 ${round(want)}，偏差 ${round(diff)}）`
    })
  }

  /* ── B8 提示语义：按钮按 200px 口径出现，别被贴底判据连坐 ── */
  {
    await boot(20, 4, 900, 620)
    await aim()
    await wheel(-4)
    const near = await page.evaluate(() => window.__btn())
    await wheel(-300)
    const far = await page.evaluate(() => window.__btn())
    put({
      id: 'B8',
      label: '「回到最新」按钮：距底 4px 不打扰、300px 时出现',
      ok: !near && far,
      detail: `4px 时显示=${near}，300px 时显示=${far}`
    })
  }

  return rows
}

/* ══════════════════ 建页 / 跑 ══════════════════ */

async function buildPage() {
  fs.mkdirSync(OUT, { recursive: true })
  const entryPath = path.join(OUT, 'entry.tsx')
  fs.writeFileSync(entryPath, ENTRY, 'utf8')
  const stub = {
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /\/store\/chat$/ }, () => ({ path: path.join(STREAM, 'stub-chat.js') }))
      b.onResolve({ filter: /\/store\/models$/ }, () => ({ path: path.join(STREAM, 'stub-models.js') }))
      b.onResolve({ filter: /\/store\/extensions$/ }, () => ({ path: path.join(STREAM, 'stub-extensions.js') }))
      b.onResolve({ filter: /\/features\/browser\/shared$/ }, () => ({ path: path.join(STREAM, 'stub-browser.js') }))
      if (BREAK) {
        b.onResolve({ filter: /redesign\/Conversation$/ }, () => ({ path: BREAK_FILE }))
        b.onResolve({ filter: /redesign[\\/]Conversation\.tsx$/ }, () => ({ path: BREAK_FILE }))
      }
    }
  }
  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome120',
    outfile: path.join(OUT, 'bundle.js'),
    jsx: 'automatic',
    loader: { '.tsx': 'tsx', '.ts': 'ts', '.css': 'css' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [stub],
    logLevel: 'error',
    nodePaths: [path.join(REPO, 'node_modules')]
  })
  const read = (p) => fs.readFileSync(p, 'utf8')
  const css = ['styles/tokens.css', 'styles/app.css', 'redesign/redesign.css']
    .map((p) => `<style>${read(path.join(SRC, p))}</style>`)
    .join('\n')
  fs.writeFileSync(
    path.join(OUT, 'page.html'),
    `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><title>RUN</title>
${css}
<style>html,body{margin:0;height:100%;background:var(--bg);font-family:sans-serif}#root{height:100%}</style>
</head><body><div id="root"></div>
<script>window.__errors=[];window.addEventListener('error',function(e){window.__errors.push(String(e.message||e.error||e))})</script>
<script>${read(path.join(STREAM, 'deva-stub.js'))}</script>
<script>try{${read(path.join(OUT, 'bundle.js'))}}catch(e){window.__errors.push('bundle threw: '+(e&&(e.stack||e.message)))}</script>
<script>${HARNESS}</script>
</body></html>`,
    'utf8'
  )
  return path.join(OUT, 'page.html')
}

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean)
  return cands.find((p) => fs.existsSync(p)) || null
}

async function main() {
  try {
    if (BREAK) {
      writeBreakCopy()
      console.log('（--break：已把源码临时改回旧写法，B 类应全部变红）\n')
    }
    console.log('--- S 源码断言 ---')
    staticChecks()

    const chrome = findChrome()
    if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
    const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
    const url = 'file://' + (await buildPage()).split(path.sep).join('/')
    const browser = await puppeteer.launch({
      executablePath: chrome,
      /* headful：滚动位置是真实布局的函数，headless 的滚动条/字体度量与真机不同 */
      headless: false,
      args: ['--no-sandbox', '--disable-gpu']
    })
    try {
      const page = await browser.newPage()
      await page.setViewport({ width: 1000, height: 720, deviceScaleFactor: 1 })
      page.on('pageerror', (e) => console.log('  PAGEERROR ' + String(e.message || e).slice(0, 200)))
      await page.goto(url, { waitUntil: 'networkidle0' })
      await page.waitForFunction('window.__ready === true', { timeout: 15000 })
      console.log('\n--- B 行为断言（真实 Conversation，headful）---')
      const rows = await runCases(page)
      for (const r of rows) chk(r.ok, `${r.id} ${r.label}`, r.detail)
      const errs = await page.evaluate(() => window.__errors)
      if (errs && errs.length) console.log('  页面报错：' + JSON.stringify(errs).slice(0, 300))
    } finally {
      await browser.close()
    }
  } finally {
    if (fs.existsSync(BREAK_FILE)) fs.rmSync(BREAK_FILE)
  }

  const mode = BREAK ? '反向验证（期望红）' : '正常'
  console.log(`\n结论[${mode}]：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) console.log('失败项：\n  - ' + fails.join('\n  - '))
  process.exitCode = BREAK ? 0 : fails.length ? 1 : 0
}

main().catch((e) => {
  console.error(e)
  if (fs.existsSync(BREAK_FILE)) fs.rmSync(BREAK_FILE)
  process.exit(1)
})

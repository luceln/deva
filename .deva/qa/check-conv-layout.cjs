#!/usr/bin/env node
/**
 * 判据：#245 滚轮死区修复 + #247 会话内容列拖宽（含真实持久化 `layout.contentWidth`）。
 *
 * ## 守什么
 *
 * #245（已确认方案 ce52b43f：全高消息视口 + 底部输入区覆盖 + 外壳穿透 / 交互面 auto + 单一真实高度补白）
 *   L*  布局不变量：输入区实际高度是唯一补白来源；消息底部留白 = 输入区高 + 既有间距（--space-5 + --space-3）；
 *       渐隐与轮次索引底边都收在输入区顶边；滚到底时最后一条到输入区顶的间距恒等于既有间距；
 *       四侧真实滚轮（输入区左 / 右、停靠区左 / 右、两区之间）命中 `.cf-msgs` 原生滚动；
 *       内部溢出（停靠区正文、多行输入）滚自己、不带走消息；拖高输入框 / 停靠区后补白跟随、间距不变；
 *       拖柄上的滚轮仍是原生滚动；上滚后流式追加 / 拖高都不抢跟随；空会话、长会话、选择底栏、真实 ≥4 轮索引。
 *   S*  源码断言（剥注释）：覆盖叠底、穿透、单一高度来源、无负 margin 补偿、无 wheel 转发。
 *
 * #247（宽度）：默认宽唯一来源是 CSS `--cf-main`（780px，JS 不抄）；下限 480、按 `.cf-msgs` 可用宽 − 2×GUTTER 夹显示；
 *   偏好存用户意图值到 config 的 `layout.contentWidth`（复用 loadLayout / saveLayout，不新建存储）；
 *   窄窗只夹显示不改偏好、放宽即恢复；重开（真实 reload）从配置恢复；无位移点击不保存；取消恢复；双击复位删键；
 *   键盘步进（16 / Shift 48，居中列 ±2 倍）后落盘；空会话不启用偏好；选择删除态不画柄。
 * #247 样式对齐 DSH（2026-12-31）：两柄在内容列外侧、内缘离线 24px、左右到输入盒距离相等（同一轴 = 输入区列心，
 *   用 `--cf-sbw` 补回滚动条槽的半宽）；宽 min(10px, 外侧余量 − 24px)，940 窄窗仍留 4px；柄底收在输入区顶边
 *   （输入区一带不是拖宽热区）；悬停是 2px 渐变光带并跟着指针 Y（不是整根强调色竖线）。
 *
 * ## 反向验证（--break）
 *   - 把 CSS 临时改回 #245 之前的上下两块布局（输入区回到流内、消息区不再铺到底、补白回旧值）：
 *     L* 行为断言必须变红，证明判据量得到这个缺陷。
 *   - 把 `main-width.tsx` 换成「只在内存里记偏好、不读不写 config」的副本：
 *     W* 持久化断言必须变红，证明判据量得到「刷新就丢」。
 *   - 把主列手柄 CSS 退回对齐 DSH 之前（列内、左右不等距、整根强调色竖线、不裁到输入区顶）：
 *     A* 断言必须变红，证明判据量得到「两条线到输入框距离不一样」和整根竖线。
 *
 * 用法：
 *   node .deva/qa/check-conv-layout.cjs           # 正常
 *   node .deva/qa/check-conv-layout.cjs --break   # 反向验证（期望 FAIL）
 * 产物：.deva/qa/dist/conv-layout/page.html 与正常模式下的两张截图（不落产品目录）。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))
const { stripComments } = require(path.join(__dirname, 'lib', 'strip-comments.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const OUT = path.join(QA, 'dist', 'conv-layout')
const STREAM = path.join(QA, 'stream-scroll')
const BREAK = process.argv.includes('--break')

const F_CONV = path.join(SRC, 'redesign/Conversation.tsx')
const F_COMPOSER = path.join(SRC, 'redesign/Composer.tsx')
const F_MAIN = path.join(SRC, 'redesign/main-width.tsx')
const F_RESIZ = path.join(SRC, 'redesign/resizable.tsx')
const F_CSS = path.join(SRC, 'redesign/redesign.css')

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

/* ══════════════════ --break：临时副本（写在 dist，不动源码） ══════════════════ */
const BREAK_CSS = path.join(OUT, 'redesign.__break.css')
const BREAK_MAIN = path.join(OUT, 'main-width.__break.tsx')

function writeBreakCopies() {
  /* ① CSS 改回 #245 之前的上下两块布局：输入区回到流内、消息区不再铺到底、补白 / 渐隐 / 索引底边回旧值 */
  let css = fs.readFileSync(F_CSS, 'utf8')
  const cssSubs = [
    [
      '.cf-composer {\n  position: absolute;\n  left: 0;\n  right: 0;\n  bottom: 0;\n  padding: 0 var(--space-4) var(--space-4);\n  border-top: 1px solid transparent;\n  pointer-events: none;\n}',
      '.cf-composer {\n  position: relative;\n  padding: 0 var(--space-4) var(--space-4);\n  border-top: 1px solid transparent;\n}'
    ],
    [
      'display: grid;\n  grid-template-rows: minmax(0, 1fr);\n  flex: 1;\n  min-height: 0;\n}',
      'display: flex;\n  flex-direction: column;\n  flex: 1;\n  min-height: 0;\n}'
    ],
    [
      '.cf-conv:has(> .cf-composer) .cf-msgs {\n  padding-bottom: calc(var(--cf-composer-h, 0px) + var(--space-5) + var(--space-3));\n}',
      '.cf-conv:has(> .cf-composer) .cf-msgs {\n  padding-bottom: var(--space-5);\n}'
    ],
    ['  bottom: var(--cf-composer-h, 0px);\n  height: var(--space-3);', '  bottom: 0px;\n  height: var(--space-3);'],
    ['  bottom: var(--cf-composer-h, 0px);\n  display: flex;', '  bottom: 0px;\n  display: flex;']
  ]
  for (const [from, to] of cssSubs) {
    if (!css.includes(from)) throw new Error(`--break CSS 替换失败（源码已变）：${from.slice(0, 60)}`)
    css = css.replace(from, to)
  }
  /* ③ 手柄退回对齐 DSH 之前的样子（在列自家内边距里、左右到输入盒不等距、整根强调色竖线、不裁到输入区顶）：
        A 组断言应转红，证明它量得到「两条线到输入框距离不一样」与整根竖线。 */
  const handleSubs = [
    [
      '--cf-hw: min(10px, max(0px, calc((100% - var(--cf-main)) / 2 - var(--cf-sbw, 0px) / 2 - 24px)));',
      '--cf-hw: min(10px, max(0px, calc((100% - var(--cf-main)) / 2 - 24px)));'
    ],
    [
      '  right: min(calc(50% - var(--cf-sbw, 0px) / 2 + var(--cf-main) / 2 + 24px), calc(100% - max(var(--cf-hw), 1px)));',
      '  right: calc(50% + var(--cf-main) / 2 - 14px);'
    ],
    [
      '  left: min(calc(50% + var(--cf-sbw, 0px) / 2 + var(--cf-main) / 2 + 24px), calc(100% - max(var(--cf-hw), 1px)));',
      '  left: calc(50% + var(--cf-main) / 2 - 14px);'
    ],
    ['height: max(0px, calc(var(--cf-mainh, 0px) - var(--cf-composer-h, 0px)));', 'height: var(--cf-mainh, 0px);']
  ]
  for (const [from, to] of handleSubs) {
    if (!css.includes(from)) throw new Error(`--break 手柄 CSS 替换失败（源码已变）：${from.slice(0, 60)}`)
    css = css.replace(from, to)
  }
  css += '\n.cf-mainhandles { z-index: 20; }\n.cf-resizer--main::after { left: 2px; border-radius: 0; background: var(--accent); }\n'
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(BREAK_CSS, css)

  /* ② main-width 换成「只在内存里记偏好」的副本：不读 loadLayout、不写 saveLayout */
  let mw = fs.readFileSync(F_MAIN, 'utf8')
  const absRes = F_RESIZ.split(path.sep).join('/')
  if (mw.includes('loadLayout().contentWidth')) {
    const mwSubs = [
      ["import { ResizeHandle, loadLayout, saveLayout } from './resizable'", `import { ResizeHandle } from '${absRes}'`],
      ['useState<number | null>(() => loadLayout().contentWidth ?? null)', 'useState<number | null>(null)'],
      ['saveLayout({ contentWidth: shownRef.current })', 'void shownRef.current'],
      ['saveLayout({ contentWidth: undefined })', 'void 0']
    ]
    for (const [from, to] of mwSubs) {
      if (!mw.includes(from)) throw new Error(`--break main-width 替换失败（源码已变）：${from}`)
      mw = mw.replace(from, to)
    }
  } else {
    /* 源码还没接持久化时它本身就是内存态：只需把相对 import 换成绝对路径，放进 dist 也能解析 */
    mw = mw.replace("import { ResizeHandle } from './resizable'", `import { ResizeHandle } from '${absRes}'`)
  }
  fs.writeFileSync(BREAK_MAIN, mw)
}

/* ══════════════════ S：源码断言（剥注释） ══════════════════ */
function blockOf(css, selector) {
  const i = css.indexOf(`${selector} {`)
  if (i < 0) return ''
  const j = css.indexOf('}', i)
  return j > i ? css.slice(i, j + 1) : ''
}

function staticChecks() {
  const mw = stripComments(fs.readFileSync(F_MAIN, 'utf8'))
  const css = stripComments(fs.readFileSync(F_CSS, 'utf8'))
  const comp = stripComments(fs.readFileSync(F_COMPOSER, 'utf8'))
  const conv = stripComments(fs.readFileSync(F_CONV, 'utf8'))
  const res = stripComments(fs.readFileSync(F_RESIZ, 'utf8'))

  /* ── #247 宽度：默认 / 夹取 / 持久化 ── */
  chk(!/\b780\b/.test(mw), 'S1a main-width 里没有 780 字面量（默认宽只认 CSS --cf-main）')
  chk(mw.includes("getPropertyValue('--cf-main')"), 'S1b 默认宽从计算样式的 --cf-main 读')
  chk(
    /const MAIN_WIDTH_MIN = 480\b/.test(mw) && /const MAIN_WIDTH_GUTTER = 32\b/.test(mw),
    'S1c 下限 480 / 每侧留白 32 的常量在 main-width 里'
  )
  chk(
    mw.includes('Math.min(Math.max(w, MAIN_WIDTH_MIN), Math.max(MAIN_WIDTH_MIN, avail - MAIN_WIDTH_GUTTER * 2))'),
    'S1d 夹取 = min(max(w, 480), max(480, avail − 64))'
  )
  chk(!/localStorage|sessionStorage/.test(mw), 'S1e main-width 不碰 localStorage / sessionStorage（不新建存储）')
  chk(!/'wheel'|"wheel"|onWheel/.test(mw), 'S1f main-width 不挂 wheel 监听（原生滚动，不转发）')
  chk(
    /loadLayout\(\)\.contentWidth/.test(mw) && /saveLayout\(\{\s*contentWidth/.test(mw),
    'S1g 偏好走 loadLayout().contentWidth / saveLayout({ contentWidth })（复用现有布局存储）'
  )
  chk(/contentWidth\?: number/.test(res), 'S1h Layout 类型新增可选字段 contentWidth')

  /* ── #245 布局：叠底 / 穿透 / 单一高度来源 / 无负 margin / 无转发 ── */
  const shell = blockOf(css, '.cf-shell')
  chk(/--cf-main:\s*780px/.test(shell), 'S2a .cf-shell 上 --cf-main: 780px 是默认宽唯一来源')
  const composerBlk = blockOf(css, '.cf-composer')
  chk(/position:\s*absolute/.test(composerBlk), 'S2b .cf-composer 绝对定位叠底')
  chk(/pointer-events:\s*none/.test(composerBlk), 'S2c .cf-composer 外壳鼠标穿透')
  chk(
    /\.cf-composer > \.cf-composer__inner,\s*\n\.cf-composer > \.cf-pending,\s*\n\.cf-composer > \.cf-jump \{\s*\n\s*pointer-events:\s*auto;/.test(css),
    'S2d 三个交互面（输入盒 / 停靠区 / 回到最新）恢复命中'
  )
  chk(
    css.includes(
      '.cf-conv:has(> .cf-composer) .cf-msgs {\n  padding-bottom: calc(var(--cf-composer-h, 0px) + var(--space-5) + var(--space-3));\n}'
    ),
    'S2e 消息底部补白 = 输入区实际高 + --space-5 + --space-3（间距走 token，不写死数字）'
  )
  chk(
    css.includes('.cf-conv:has(> .cf-composer) .cf-convmid::after {') &&
      css.includes('  bottom: var(--cf-composer-h, 0px);\n  height: var(--space-3);'),
    'S2f 渐隐底边跟着输入区实际高'
  )
  chk(
    blockOf(css, '.cf-toc').includes('bottom: var(--cf-composer-h, 0px);'),
    'S2g 轮次索引底边收在输入区顶边'
  )
  chk(
    !/margin-(bottom|top):\s*calc\(\s*-/.test(composerBlk) && !/margin-(bottom|top):\s*-\d/.test(composerBlk),
    'S2h 输入区没有负 margin 补偿'
  )
  /* Conversation 里有一条既有的 window wheel 监听：只用来判「用户上滚 → 脱离跟随」（#200），
     不是把滚轮转给别处。转发会碰 scrollTop / scrollTo / preventDefault——这三样都不许出现。 */
  const wheelHandler = (() => {
    const i = conv.indexOf('const onWheel = (e: WheelEvent)')
    const j = i >= 0 ? conv.indexOf('let touchY', i) : -1
    return i >= 0 && j > i ? conv.slice(i, j) : ''
  })()
  chk(
    wheelHandler.length > 0 && !/scrollTop|scrollTo|scrollBy|preventDefault/.test(wheelHandler),
    'S2i Conversation 的 wheel 监听只判脱离跟随，不转发滚动（不碰 scrollTop / 不 preventDefault）'
  )
  chk(!/addEventListener\(\s*['"]wheel/.test(comp) && !/onWheel/.test(comp), 'S2j Composer 没有 wheel 监听')

  /* 单一高度来源：--cf-composer-h 只由 Composer 用 RO 量 .cf-composer 边框盒写一次 */
  chk(
    /const write = \(\): void => \{\s*\n\s*conv\.style\.setProperty\('--cf-composer-h', `\$\{el\.getBoundingClientRect\(\)\.height\}px`\)/.test(comp),
    'S3a 高度来源 = .cf-composer 的 getBoundingClientRect().height，写到 .cf-conv 的 --cf-composer-h'
  )
  chk(/conv\.style\.removeProperty\('--cf-composer-h'\)/.test(comp), 'S3b 卸载时清掉 --cf-composer-h（选择底栏时索引底边回 0）')
  const writers = [conv, comp, mw].filter((s) => s.includes("setProperty('--cf-composer-h'"))
  chk(writers.length === 1, 'S3c 只有 Composer 一处写 --cf-composer-h', `写入处 ${writers.length}`)

  /* 拖柄宿主在滚动容器里（原生 wheel），空会话不启用、选择态不画 */
  const iMsgs = conv.indexOf('className="cf-msgs"')
  const iHandles = conv.indexOf('<MainWidthHandles')
  const iInner = conv.indexOf('className={`cf-msgs__inner')
  chk(iMsgs > 0 && iHandles > iMsgs && iInner > iHandles, 'S4a MainWidthHandles 挂在 .cf-msgs 内、.cf-msgs__inner 之前')
  chk(
    /enabled=\{messages\.length > 0\}/.test(conv) && /show=\{!selecting && messages\.length > 0\}/.test(conv),
    'S4b 空会话不启用宽度偏好；选择删除态不画柄'
  )
  chk(
    blockOf(css, '.cf-mainhandles').includes('position: sticky') && /height:\s*0;/.test(blockOf(css, '.cf-mainhandles')),
    'S4c 拖柄宿主是零高 sticky（不占内容高度、不撑滚动范围）'
  )
  chk(
    /scale = 1/.test(res) && /restoreValue/.test(res) && /onCancel\?\.\(d\.restore\)/.test(res),
    'S5a ResizeHandle 的 scale / restoreValue / onCancel(恢复原偏好) 扩展在'
  )
}

/* ══════════════════ 测试台：真实 Conversation（含真实 Composer / PendingDock）+ 真实 config 桩 ══════════════════ */
const p = (rel) => path.join(SRC, rel).split(path.sep).join('/')

const ENTRY = `
import { createRoot } from 'react-dom/client'
import { useReducer, useEffect } from 'react'
import { Conversation } from '${p('redesign/Conversation')}'
import { I18nProvider } from '${p('i18n/i18n')}'
import { ToastProvider } from '${p('components/ToastProvider')}'
import { DialogProvider } from '${p('components/DialogProvider')}'
import { ProfileProvider } from '${p('store/profile')}'
import { ChatFirstShell } from '${p('redesign/ChatFirstShell')}'

let root = null
const noop = () => undefined
const store = { messages: [], streaming: false, listeners: new Set() }
window.__setChat = (patch) => {
  Object.assign(store, patch)
  for (const l of store.listeners) l()
}

function Harness() {
  const [, force] = useReducer((n) => n + 1, 0)
  useEffect(() => {
    store.listeners.add(force)
    return () => store.listeners.delete(force)
  }, [force])
  return (
    <Conversation
      currentSessionId="s1"
      messages={store.messages}
      streaming={store.streaming}
      streamStatus={{ elapsedSec: 1, reconnecting: null, compacting: false }}
      focusRoot={null}
      onOpenProfile={noop}
      onSend={() => Promise.resolve(true)}
      onStop={noop}
      onMount={noop}
      onAsk={noop}
      onPlan={noop}
      onMountReq={noop}
      onOpenProposal={noop}
      onOpenAutotask={noop}
      onDeleteTurns={() => Promise.resolve(false)}
      archived={false}
      onUnarchive={noop}
      attention={false}
      prefill={null}
      onPrefill={noop}
      onPrefillConsumed={noop}
      members={[]}
      formerMembers={[]}
      sessionStates={{}}
      mentionables={[]}
      onOpenMember={noop}
      onRemoveMember={noop}
      pendingCards={{}}
      boundTasks={[]}
      taskPersonaOf={() => undefined}
      onOpenTask={noop}
      onRunTask={noop}
      onToggleTask={noop}
      onDeleteTask={noop}
      onEditTask={noop}
    />
  )
}

window.__mount = () => {
  if (root) root.unmount()
  root = createRoot(document.getElementById('host'))
  root.render(
    <I18nProvider>
      <ProfileProvider>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </ProfileProvider>
    </I18nProvider>
  )
}

/* 外壳整壳挂载（空会话 → QuickStart，但侧栏及其 ResizeHandle 真实渲染）：用于侧栏手柄的键盘边界回归。
   store 走 stream-scroll 桩（已补外壳解构字段）；任务 / 工作区 / worktree 由本脚本生成的桩兜住。 */
window.__mountShell = () => {
  if (root) root.unmount()
  root = createRoot(document.getElementById('host'))
  root.render(
    <I18nProvider>
      <DialogProvider>
        <ToastProvider>
          <ProfileProvider>
            <ChatFirstShell />
          </ProfileProvider>
        </ToastProvider>
      </DialogProvider>
    </I18nProvider>
  )
}
`

/* 真实 config 桩：getSync / set 照主进程语义（顶层浅合并、值为 undefined 的键删除），落 localStorage 以支持真实 reload。
   其余 window.deva.* 沿用「万能异步函数」兜底（本用例不验那些能力）。 */
const STUB = `
(function () {
  var KEY = 'deva:conv-layout-check:cfg'
  var seed = { locale: 'zh-CN', layout: { sidebarWidth: 300, composerHeight: 80, pendingDockHeight: 300 } }
  var read = function () {
    try {
      var raw = localStorage.getItem(KEY)
      if (!raw) return JSON.parse(JSON.stringify(seed))
      var p = JSON.parse(raw)
      return p && typeof p === 'object' ? p : JSON.parse(JSON.stringify(seed))
    } catch (e) {
      return JSON.parse(JSON.stringify(seed))
    }
  }
  window.__cfgKey = KEY
  window.__cfg = read()
  window.__cfgWrites = []
  function anything() {
    var fn = function () { return Promise.resolve() }
    fn.onState = function () { return function () {} }
    fn.onLiveFrame = function () { return function () {} }
    fn.onEvent = function () { return function () {} }
    fn.onChanged = function () { return function () {} }
    fn.onQueueChanged = function () { return function () {} }
    return new Proxy(fn, {
      get: function (t, k) {
        if (k === 'then') return undefined
        if (k in t) return t[k]
        return anything()
      },
      apply: function () { return Promise.resolve() }
    })
  }
  var real = {
    platform: 'win32',
    config: {
      getSync: function () { return window.__cfg },
      get: function () { return Promise.resolve(window.__cfg) },
      set: function (patch) {
        window.__cfgWrites.push(JSON.parse(JSON.stringify(patch)))
        var next = Object.assign({}, window.__cfg, patch)
        for (var k in next) if (next[k] === undefined) delete next[k]
        window.__cfg = next
        try { localStorage.setItem(KEY, JSON.stringify(next)) } catch (e) {}
        return Promise.resolve({ ok: true })
      },
      onChanged: function () { return function () {} }
    },
    /* 外壳 ChatFirstShell 挂载时会订阅 tasks.onNavigate（返回取消订阅函数）；缺了会在重渲染清理时报错卸载整棵树 */
    tasks: {
      list: function () { return Promise.resolve([]) },
      onChanged: function () { return function () {} },
      onNavigate: function () { return function () {} }
    }
  }
  window.deva = new Proxy(real, {
    get: function (t, k) {
      if (k in t) return t[k]
      return anything()
    }
  })
})()
`

/* 页面内量测助手：只读 DOM 与计算样式，不判对错。 */
const HELPERS = `
window.__h = {
  sleep: function (ms) { return new Promise(function (r) { setTimeout(r, ms) }) },
  q: function (s) { return document.querySelector(s) },
  qa: function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)) },
  rect: function (el) {
    if (!el) return null
    var r = el.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
  },
  px: function (v) { return parseFloat(v) || 0 },
  space: function () {
    var cs = getComputedStyle(document.documentElement)
    return { s5: parseFloat(cs.getPropertyValue('--space-5')) || 0, s3: parseFloat(cs.getPropertyValue('--space-3')) || 0 }
  },
  msgs: function () { return document.querySelector('.cf-msgs') },
  conv: function () { return document.querySelector('.cf-conv') },
  composer: function () { return document.querySelector('.cf-composer') },
  inner: function () { return document.querySelector('.cf-msgs__inner') },
  composerH: function () { var c = this.composer(); return c ? c.getBoundingClientRect().height : 0 },
  padBottom: function () { return this.px(getComputedStyle(this.msgs()).paddingBottom) },
  fadeBottom: function () {
    var m = document.querySelector('.cf-convmid')
    if (!m) return null
    var cs = getComputedStyle(m, '::after')
    if (cs.content === 'none') return null
    return parseFloat(cs.bottom) || 0
  },
  tocBottom: function () {
    var el = document.querySelector('.cf-toc')
    return el ? parseFloat(getComputedStyle(el).bottom) || 0 : null
  },
  dockNonEmpty: function () {
    var d = document.querySelector('.cf-composer .cf-dock')
    return !!d && d.children.length > 0
  },
  dockRoom: function () { return parseFloat(getComputedStyle(this.conv()).getPropertyValue('--cf-dock-room')) || 0 },
  expectedPad: function () {
    return this.composerH() + this.space().s5 + this.space().s3 + (this.dockNonEmpty() ? this.dockRoom() : 0)
  },
  /* 滚到底后：最后一条内容底到输入区顶边的间距（贴底跟随落定后量） */
  bottomGap: function () {
    var el = this.msgs()
    el.scrollTop = el.scrollHeight
    var inner = this.inner()
    var c = this.composer()
    return Math.round(c.getBoundingClientRect().top - inner.getBoundingClientRect().bottom)
  },
  dist: function () {
    var el = this.msgs()
    return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)
  },
  widths: function () {
    var msgs = this.msgs()
    var ci = document.querySelector('.cf-composer__inner')
    var pd = document.querySelector('.cf-pending')
    return {
      conv: Math.round(this.conv().getBoundingClientRect().width),
      avail: msgs ? msgs.clientWidth : 0,
      inner: this.inner() ? Math.round(this.inner().getBoundingClientRect().width) : null,
      composerInner: ci ? Math.round(ci.getBoundingClientRect().width) : null,
      pending: pd ? Math.round(pd.getBoundingClientRect().width) : null,
      inlineMain: this.conv().style.getPropertyValue('--cf-main') || '',
      cssMain: parseFloat(getComputedStyle(this.conv()).getPropertyValue('--cf-main')) || 0
    }
  },
  handles: function () { return this.qa('.cf-resizer--main') },
  handleBox: function (side) {
    var el = document.querySelector('.cf-resizer--main' + side)
    if (!el) return null
    var r = el.getBoundingClientRect()
    var m = this.msgs().getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, x: r.left + r.width / 2, y: m.top + Math.min(200, m.height / 2) }
  },
  /* 四侧空白 / 两区之间 / 输入区内部 的取样点 */
  points: function () {
    var conv = this.rect(this.conv())
    var ci = this.rect(document.querySelector('.cf-composer__inner'))
    var pd = this.rect(document.querySelector('.cf-pending'))
    var ms = this.rect(this.msgs())
    var out = {}
    var cy = function (r) { return (r.top + r.bottom) / 2 }
    if (ci) {
      out.composerLeft = { x: (conv.left + ci.left) / 2, y: cy(ci) }
      out.composerRight = { x: (ci.right + conv.right) / 2, y: cy(ci) }
      out.aboveComposer = { x: (conv.left + ci.left) / 2, y: ms.top + Math.min(60, ms.height / 4) }
    }
    if (pd) {
      out.pendingLeft = { x: (conv.left + pd.left) / 2, y: cy(pd) }
      out.pendingRight = { x: (pd.right + conv.right) / 2, y: cy(pd) }
      if (ci) out.between = { x: (pd.left + pd.right) / 2, y: (pd.bottom + ci.top) / 2 }
    }
    return out
  }
}
`

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean)
  return cands.find((p) => fs.existsSync(p)) || null
}

async function buildPage() {
  fs.mkdirSync(OUT, { recursive: true })
  const entryPath = path.join(OUT, 'entry.tsx')
  fs.writeFileSync(entryPath, ENTRY)
  /* 外壳（ChatFirstShell）模块图会 import store/tasks、store/workspace、store/worktree；本用例只为渲染侧栏手柄，
     给三个最小桩（不改变 Conversation 的行为：Conversation 树不读它们）。 */
  fs.writeFileSync(
    path.join(OUT, 'stub-tasks.js'),
    `const noop = () => undefined
export function useTasks() { return { tasks: [], create: () => Promise.resolve({ ok: true }), setStatus: noop, runNow: () => Promise.resolve({ ok: true }), update: () => Promise.resolve(null), remove: noop } }
export function TasksProvider({ children }) { return children }
`
  )
  fs.writeFileSync(
    path.join(OUT, 'stub-workspace.js'),
    `export function useWorkspace() { return {} }
export function WorkspaceProvider({ children }) { return children }
`
  )
  fs.writeFileSync(
    path.join(OUT, 'stub-worktree.js'),
    `export function useWorktree() { return {} }
export function useWorktreeViewOfSafe() { return () => null }
export function useWorktreeViewSafe() { return null }
export function useWorktreeViewOf() { return null }
`
  )
  const stub = {
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /\/store\/chat$/ }, () => ({ path: path.join(STREAM, 'stub-chat.js') }))
      b.onResolve({ filter: /\/store\/models$/ }, () => ({ path: path.join(STREAM, 'stub-models.js') }))
      b.onResolve({ filter: /\/store\/extensions$/ }, () => ({ path: path.join(STREAM, 'stub-extensions.js') }))
      b.onResolve({ filter: /\/store\/tasks$/ }, () => ({ path: path.join(OUT, 'stub-tasks.js') }))
      b.onResolve({ filter: /\/store\/workspace$/ }, () => ({ path: path.join(OUT, 'stub-workspace.js') }))
      b.onResolve({ filter: /\/store\/worktree$/ }, () => ({ path: path.join(OUT, 'stub-worktree.js') }))
      b.onResolve({ filter: /\/features\/browser\/shared$/ }, () => ({ path: path.join(STREAM, 'stub-browser.js') }))
      if (BREAK) {
        b.onResolve({ filter: /redesign[\\/]main-width$/ }, () => ({ path: BREAK_MAIN }))
        b.onResolve({ filter: /redesign[\\/]main-width\.tsx$/ }, () => ({ path: BREAK_MAIN }))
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
    loader: { '.tsx': 'tsx', '.ts': 'ts', '.css': 'css', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [stub],
    logLevel: 'error',
    nodePaths: [path.join(REPO, 'node_modules')]
  })
  const read = (f) => fs.readFileSync(f, 'utf8')
  const cssFiles = [path.join(SRC, 'styles/tokens.css'), path.join(SRC, 'styles/app.css'), BREAK ? BREAK_CSS : F_CSS]
  const css = cssFiles.map((f) => `<style>${read(f)}</style>`).join('\n')
  fs.writeFileSync(
    path.join(OUT, 'index.html'),
    `<!doctype html><html data-theme="light" lang="zh-CN"><head><meta charset="utf-8">
${css}
<style>html,body{margin:0;height:100%;background:var(--bg);font-family:sans-serif}#host{grid-column:3;display:grid;grid-template-rows:minmax(0,1fr);min-height:0;min-width:0}</style>
</head><body>
<div class="cf-shell" id="shell"><div class="cf-body" style="--cf-rail-w:56px;--cf-side:300px;grid-template-columns:56px 300px minmax(0,1fr)"><div id="host"></div></div></div>
<script>${STUB}</script>
<script>${read(path.join(OUT, 'bundle.js'))}</script>
<script>${HELPERS}</script>
</body></html>`
  )
  return path.join(OUT, 'index.html')
}

/** 静态服务（127.0.0.1 随机端口）：localStorage 在 http 源下稳定，支持真实 reload。 */
function serve(dir) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(String(req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'index.html'
    const f = path.join(dir, rel)
    if (!f.startsWith(dir) || !fs.existsSync(f)) {
      res.writeHead(404)
      return res.end('not found')
    }
    res.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' })
    res.end(fs.readFileSync(f))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/index.html` })))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ══════════════════ 夹具消息 ══════════════════ */
let mid = 0
const mkMsg = (role, t) => ({ id: 'm' + ++mid, role, blocks: [{ kind: 'text', id: 'b' + mid, text: t }] })
function history(turns) {
  const out = []
  for (let i = 0; i < turns; i++) {
    out.push(mkMsg('user', '第 ' + (i + 1) + ' 个问题：' + '说明文字 '.repeat(6)))
    out.push(mkMsg('assistant', '第 ' + (i + 1) + ' 个回答。\n\n' + '这是一段比较长的正文，用来把内容撑高。'.repeat(10)))
  }
  return out
}
const decision = (i) => ({
  kind: 'reqdecision',
  id: 'dec-' + i,
  conclusion: '单条结论 ' + i,
  reason: '单条理由 ' + i,
  stage: 'scope',
  seq: 200 + i,
  cardTitle: '待定卡 ' + i,
  cardId: 'card-' + (200 + i)
})
/** 长会话 + 一批待确认单条决策卡（进停靠区，多到内部溢出） */
function withPending(turns, n) {
  return [...history(turns), { id: 'mp', role: 'assistant', blocks: Array.from({ length: n }, (_, i) => decision(i)) }]
}

/* ══════════════════ 浏览器侧动作 ══════════════════ */
async function mount(page, msgs, streaming = false) {
  await page.evaluate(
    ([m, s]) => {
      window.__mount()
      window.__setChat({ messages: m, streaming: s })
    },
    [msgs, streaming]
  )
  await sleep(500)
}

async function settle(page) {
  let prev = null
  for (let i = 0; i < 24; i++) {
    const cur = await page.evaluate(() => Math.round(window.__h.msgs().scrollTop))
    if (cur === prev) return cur
    prev = cur
    await sleep(50)
  }
  return prev
}

async function probe(page, x, y) {
  return page.evaluate(
    ([x, y]) => {
      const el = document.elementFromPoint(x, y)
      return {
        cls: el ? String(el.className) : null,
        tag: el ? el.tagName : null,
        inMsgs: !!(el && el.closest('.cf-msgs'))
      }
    },
    [x, y]
  )
}

/** 在 (x, y) 落真实滚轮（puppeteer 的 Input.dispatchMouseEvent wheel），等滚动落定后回前后位置与命中元素。 */
async function wheelAt(page, x, y, dy = 120) {
  await page.mouse.move(x, y)
  await sleep(60)
  const hit = await probe(page, x, y)
  const before = await page.evaluate(() => window.__h.msgs().scrollTop)
  await page.mouse.wheel({ deltaY: dy })
  await sleep(120)
  const after = await settle(page)
  return { hit, before, after, delta: after - before }
}

/** 真实指针拖动（pointerdown → 多步 move → pointerup），坐标取元素当前包围盒内的指定点。 */
async function dragFrom(page, pt, dx, dy, opts = {}) {
  await page.mouse.move(pt.x, pt.y)
  await sleep(40)
  await page.mouse.down()
  const steps = opts.steps || 8
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(pt.x + (dx * i) / steps, pt.y + (dy * i) / steps)
    await sleep(18)
  }
  if (opts.cancel) {
    await page.evaluate(
      ([x, y]) => {
        const el = document.elementFromPoint(x, y)
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      },
      [pt.x + dx, pt.y + dy]
    )
  }
  await page.mouse.up()
  await sleep(150)
}

/** 取某个元素包围盒内一点（默认中心；y 取 msgs 视口上沿往下 200px，避免落在消息文字外的空白上也算） */
async function pointIn(page, sel, yFrac = 0.5) {
  return page.evaluate(
    ([sel, yFrac]) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height * yFrac, w: r.width, h: r.height }
    },
    [sel, yFrac]
  )
}

/** 清掉本用例的 config 桩存储并重开页面（模拟「重开应用」：新 JS 上下文 + 旧配置）。 */
async function reopen(page, msgs, streaming = false) {
  await page.reload({ waitUntil: 'networkidle0' })
  await mount(page, msgs, streaming)
}

/** 直接改 config 桩里的 layout.contentWidth（并落 localStorage），作为「配置里已有偏好」的独立前置。 */
async function seedWidth(page, w) {
  await page.evaluate((w) => {
    const raw = localStorage.getItem(window.__cfgKey)
    const cfg = raw ? JSON.parse(raw) : { locale: 'zh-CN', layout: { sidebarWidth: 300, composerHeight: 80, pendingDockHeight: 300 } }
    cfg.layout = { ...(cfg.layout || {}) }
    if (w === null) delete cfg.layout.contentWidth
    else cfg.layout.contentWidth = w
    localStorage.setItem(window.__cfgKey, JSON.stringify(cfg))
  }, w)
}

/** 直接改 config 桩里 layout 的任意键（并落 localStorage），作为「配置里已有偏好」的独立前置。 */
async function seedLayout(page, patch) {
  await page.evaluate((patch) => {
    const raw = localStorage.getItem(window.__cfgKey)
    const cfg = raw ? JSON.parse(raw) : { locale: 'zh-CN', layout: { sidebarWidth: 300, composerHeight: 80, pendingDockHeight: 300 } }
    cfg.layout = { ...(cfg.layout || {}) }
    for (const k of Object.keys(patch)) {
      if (patch[k] === undefined) delete cfg.layout[k]
      else cfg.layout[k] = patch[k]
    }
    localStorage.setItem(window.__cfgKey, JSON.stringify(cfg))
  }, patch)
}

const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol
const r0 = (n) => Math.round(n)

/** 页面里取一处 DOM 数值快照（布局不变量一次量齐）。 */
function snap(page) {
  return page.evaluate(() => ({
    composerH: Math.round(window.__h.composerH()),
    padBottom: Math.round(window.__h.padBottom()),
    expectedPad: Math.round(window.__h.expectedPad()),
    fadeBottom: window.__h.fadeBottom() === null ? null : Math.round(window.__h.fadeBottom()),
    tocBottom: window.__h.tocBottom() === null ? null : Math.round(window.__h.tocBottom()),
    space: window.__h.space(),
    dockRoom: window.__h.dockRoom(),
    dockNonEmpty: window.__h.dockNonEmpty()
  }))
}

async function runBehavior(page) {
  /* ═════════════ #245 布局不变量 ═════════════ */
  await page.evaluate(() => localStorage.removeItem('deva:conv-layout-check:cfg'))
  await reopen(page, history(12))

  /* ── L1 基线（无待确认卡）：补白 / 渐隐 / 底边间距 / 两侧空白滚轮 ── */
  {
    const s = await snap(page)
    chk(s.composerH > 40, 'L1a 量得到输入区实际高度', `composerH=${s.composerH}`)
    chk(near(s.padBottom, s.expectedPad), 'L1b 消息底部补白 = 输入区实际高 + --space-5 + --space-3', `${s.padBottom} vs ${s.expectedPad}`)
    chk(s.fadeBottom !== null && near(s.fadeBottom, s.composerH), 'L1c 渐隐底边 = 输入区实际高', `${s.fadeBottom} vs ${s.composerH}`)

    const gap = await page.evaluate(async () => {
      const g = window.__h.bottomGap()
      await window.__h.sleep(250)
      return { g, dist: window.__h.dist() }
    })
    chk(near(gap.g, s.space.s5 + s.space.s3), 'L1d 滚到底：最后一条到输入区顶 = --space-5 + --space-3（既有间距，未变）', `实测 ${gap.g}，期望 ${s.space.s5 + s.space.s3}`)
    chk(gap.dist <= 2, 'L1e 滚到底后贴底（dist≈0）', `dist=${gap.dist}`)

    const pts = await page.evaluate(() => window.__h.points())
    for (const key of ['composerLeft', 'composerRight']) {
      await page.evaluate(() => { window.__h.msgs().scrollTop = 200 })
      await sleep(80)
      const w = await wheelAt(page, pts[key].x, pts[key].y, 120)
      chk(w.hit.inMsgs && w.delta > 20, `L1f 输入区${key === 'composerLeft' ? '左' : '右'}侧空白真实滚轮 → 会话原生滚动`, `hit=${w.hit.cls} ${w.before}→${w.after}`)
    }

    /* 输入区内部溢出（多行输入）：滚自己，不带走消息 */
    const editor = await page.evaluate(() => {
      const el = document.querySelector('.cf-draft__input')
      if (!el) return null
      el.focus()
      const text = ('这是一段很长的输入内容，用来把固定高度的输入框撑出内部滚动。').repeat(30)
      let ok = false
      try {
        ok = document.execCommand('insertText', false, text)
      } catch (e) {}
      return { ok, len: (el.textContent || '').length, scrollH: el.scrollHeight, clientH: el.clientHeight }
    })
    if (!editor || editor.len === 0) {
      /* execCommand 没进去时退回真实键盘输入（Lexical 认输入事件） */
      const pt = await pointIn(page, '.cf-draft__input', 0.5)
      await page.mouse.click(pt.x, pt.y)
      await page.keyboard.type('这是一段很长的输入内容，用来把固定高度的输入框撑出内部滚动。'.repeat(12), { delay: 0 })
      await sleep(200)
    }
    const ed = await page.evaluate(() => {
      const el = document.querySelector('.cf-draft__input')
      el.scrollTop = 0
      return { scrollH: el.scrollHeight, clientH: el.clientHeight, len: (el.textContent || '').length }
    })
    chk(ed.scrollH > ed.clientH, 'L1g 多行输入撑出输入框内部溢出', `scrollH=${ed.scrollH} clientH=${ed.clientH} len=${ed.len}`)
    {
      const ep = await pointIn(page, '.cf-draft__input', 0.5)
      await page.evaluate(() => { window.__h.msgs().scrollTop = 200 })
      const before = await page.evaluate(() => ({ ed: document.querySelector('.cf-draft__input').scrollTop, msgs: window.__h.msgs().scrollTop }))
      await page.mouse.move(ep.x, ep.y)
      await page.mouse.wheel({ deltaY: 120 })
      await sleep(350)
      const after = await page.evaluate(() => ({ ed: document.querySelector('.cf-draft__input').scrollTop, msgs: window.__h.msgs().scrollTop }))
      chk(after.ed > before.ed && after.msgs === before.msgs, 'L1h 输入框内部滚轮滚自己，不带走消息', `editor ${before.ed}→${after.ed}，msgs ${before.msgs}→${after.msgs}`)
    }
    /* 清掉输入内容，后面场景从空输入开始 */
    await page.evaluate(() => {
      const el = document.querySelector('.cf-draft__input')
      el.focus()
      const sel = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      sel.removeAllRanges()
      sel.addRange(range)
    })
    await page.keyboard.press('Backspace')
    await sleep(150)
  }

  /* ── L2 待确认停靠区：补白 / 四侧空白 / 内部溢出 / 拖高 ── */
  await reopen(page, withPending(10, 10))
  {
    const has = await page.evaluate(() => ({
      pending: !!document.querySelector('.cf-pending'),
      body: !!document.querySelector('.cf-pending__body'),
      bodyOverflow: (() => {
        const b = document.querySelector('.cf-pending__body')
        return b ? { scrollH: b.scrollHeight, clientH: b.clientHeight } : null
      })()
    }))
    chk(has.pending && has.body, 'L2a 待确认停靠区渲染出来了')
    const s = await snap(page)
    chk(near(s.padBottom, s.expectedPad), 'L2b 有停靠区时补白仍 = 输入区实际高 + --space-5 + --space-3（停靠区在输入区里，不另加）', `${s.padBottom} vs ${s.expectedPad} composerH=${s.composerH}`)
    chk(s.dockNonEmpty === false, 'L2c 无胶囊排时补白不含 dock-room', `dockNonEmpty=${s.dockNonEmpty}`)
    chk(!!has.bodyOverflow && has.bodyOverflow.scrollH > has.bodyOverflow.clientH, 'L2d 停靠区正文内部溢出（可滚）', JSON.stringify(has.bodyOverflow))

    const pts = await page.evaluate(() => window.__h.points())
    for (const [key, label] of [
      ['pendingLeft', '停靠区左侧空白'],
      ['pendingRight', '停靠区右侧空白'],
      ['between', '停靠区与输入区之间'],
      ['composerLeft', '输入区左侧空白'],
      ['composerRight', '输入区右侧空白']
    ]) {
      await page.evaluate(() => { window.__h.msgs().scrollTop = 200 })
      await sleep(80)
      const w = await wheelAt(page, pts[key].x, pts[key].y, 120)
      chk(w.hit.inMsgs && w.delta > 20, `L2e ${label}真实滚轮 → 会话原生滚动`, `hit=${w.hit.cls} ${w.before}→${w.after}`)
    }

    /* 停靠区内部滚轮：滚自己，不带走消息 */
    {
      const bp = await pointIn(page, '.cf-pending__body', 0.5)
      await page.evaluate(() => {
        window.__h.msgs().scrollTop = 200
        document.querySelector('.cf-pending__body').scrollTop = 0
      })
      const before = await page.evaluate(() => ({ body: document.querySelector('.cf-pending__body').scrollTop, msgs: window.__h.msgs().scrollTop }))
      await page.mouse.move(bp.x, bp.y)
      await page.mouse.wheel({ deltaY: 120 })
      await sleep(350)
      const after = await page.evaluate(() => ({ body: document.querySelector('.cf-pending__body').scrollTop, msgs: window.__h.msgs().scrollTop }))
      chk(after.body > before.body && after.msgs === before.msgs, 'L2f 停靠区正文内部滚轮滚自己，不带走消息', `body ${before.body}→${after.body}，msgs ${before.msgs}→${after.msgs}`)
    }

    /* 拖高停靠区：补白跟随、底边间距不变 */
    {
      const before = await snap(page)
      const gapBefore = await page.evaluate(() => window.__h.bottomGap())
      const pt = await pointIn(page, '.cf-resizer--pending', 0.5)
      await dragFrom(page, pt, 0, -60)
      const after = await snap(page)
      const gapAfter = await page.evaluate(() => window.__h.bottomGap())
      chk(after.composerH > before.composerH + 20, 'L2g 拖高停靠区 → 输入区实际高度变大', `${before.composerH}→${after.composerH}`)
      chk(near(after.padBottom, after.expectedPad), 'L2h 拖高停靠区后补白跟随（仍 = 输入区实际高 + 间距）', `${after.padBottom} vs ${after.expectedPad}`)
      chk(near(gapAfter, gapBefore), 'L2i 拖高停靠区后底边间距不变', `${gapBefore}→${gapAfter}`)
    }
  }

  /* ── L3 拖高输入框 + 轮次索引（真实 ≥4 轮） ── */
  await reopen(page, history(12))
  {
    const s0 = await snap(page)
    const toc = await page.evaluate(() => {
      const el = document.querySelector('.cf-toc')
      if (!el) return null
      const r = el.getBoundingClientRect()
      const c = document.querySelector('.cf-composer').getBoundingClientRect()
      return { bottom: Math.round(r.bottom), composerTop: Math.round(c.top), items: document.querySelectorAll('.cf-toc__item').length, styleBottom: Math.round(parseFloat(getComputedStyle(el).bottom) || 0) }
    })
    chk(!!toc && toc.items >= 4, 'L3a 真实 12 轮会话出现轮次索引（≥4 项）', toc ? `items=${toc.items}` : '没有 .cf-toc')
    chk(!!toc && near(toc.styleBottom, s0.composerH), 'L3b 索引面板底边 = 输入区实际高', toc ? `${toc.styleBottom} vs ${s0.composerH}` : '')
    chk(!!toc && near(toc.bottom, toc.composerTop), 'L3c 索引面板底边贴着输入区顶边', toc ? `toc.bottom=${toc.bottom} composer.top=${toc.composerTop}` : '')

    /* 拖高输入框：补白跟随、间距不变、贴底保持 */
    await page.evaluate(() => { window.__h.msgs().scrollTop = window.__h.msgs().scrollHeight })
    await sleep(200)
    const pt = await pointIn(page, '.cf-resizer--box', 0.5)
    await dragFrom(page, pt, 0, -50)
    const s1 = await snap(page)
    const gap = await page.evaluate(() => window.__h.bottomGap())
    const dist = await page.evaluate(() => window.__h.dist())
    chk(s1.composerH > s0.composerH + 20, 'L3d 拖高输入框 → 输入区实际高度变大', `${s0.composerH}→${s1.composerH}`)
    chk(near(s1.padBottom, s1.expectedPad), 'L3e 拖高输入框后补白跟随', `${s1.padBottom} vs ${s1.expectedPad}`)
    chk(near(s1.fadeBottom, s1.composerH), 'L3f 拖高输入框后渐隐底边跟随', `${s1.fadeBottom} vs ${s1.composerH}`)
    chk(near(gap, s1.space.s5 + s1.space.s3), 'L3g 拖高输入框后底边间距不变', `实测 ${gap}，期望 ${s1.space.s5 + s1.space.s3}`)
    chk(dist <= 2, 'L3h 拖高输入框时仍在贴底', `dist=${dist}`)
    const toc2 = await page.evaluate(() => Math.round(parseFloat(getComputedStyle(document.querySelector('.cf-toc')).bottom) || 0))
    chk(near(toc2, s1.composerH), 'L3i 拖高输入框后索引面板底边跟随', `${toc2} vs ${s1.composerH}`)
  }

  /* ── L4 拖柄上的滚轮 = 原生滚动（不转发） ── */
  {
    await page.evaluate(() => { window.__h.msgs().scrollTop = 200 })
    await sleep(80)
    const hb = await page.evaluate(() => window.__h.handleBox('right'))
    const w = await wheelAt(page, hb.x, hb.y, 120)
    chk(!!w.hit.cls && w.hit.cls.includes('cf-resizer--main') && w.hit.inMsgs && w.delta > 20, 'L4a 滚轮落在拖柄上：命中的是滚动容器后代，消息照常原生滚动', `hit=${w.hit.cls} ${w.before}→${w.after}`)
  }

  /* ── L5 上滚后流式追加 / 拖高不抢跟随；点「回到最新」回底 ── */
  {
    const msgs0 = history(12)
    await reopen(page, msgs0)
    await page.evaluate(() => { window.__h.msgs().scrollTop = window.__h.msgs().scrollHeight })
    await sleep(200)
    /* 真实滚轮往上滚 3 下 */
    const mp = await pointIn(page, '.cf-msgs', 0.45)
    for (let i = 0; i < 3; i++) {
      await page.mouse.move(mp.x, mp.y)
      await page.mouse.wheel({ deltaY: -120 })
      await sleep(220)
    }
    await settle(page)
    const up = await page.evaluate(() => ({
      top: Math.round(window.__h.msgs().scrollTop),
      dist: window.__h.dist(),
      jump: !!document.querySelector('.cf-jump')
    }))
    chk(up.dist > 200, 'L5a 真实滚轮上滚后离开底部', `dist=${up.dist} top=${up.top}`)
    chk(up.jump, 'L5b 上滚后出现「回到最新」')

    /* 流式追加：不抢跟随 */
    const extra = mkMsg('assistant', '流式新内容。\n\n' + '新的一行正文。'.repeat(20))
    await page.evaluate((m) => window.__setChat({ messages: m, streaming: true }), [...msgs0, extra])
    await sleep(450)
    const st = await page.evaluate(() => ({ top: Math.round(window.__h.msgs().scrollTop), dist: window.__h.dist() }))
    chk(Math.abs(st.top - up.top) <= 60 && st.dist > 200, 'L5c 上滚后流式追加不把视口拉回底部', `top ${up.top}→${st.top} dist=${st.dist}`)

    /* 拖高输入框：仍不抢跟随 */
    const pt = await pointIn(page, '.cf-resizer--box', 0.5)
    await dragFrom(page, pt, 0, -50)
    const dr = await page.evaluate(() => ({ top: Math.round(window.__h.msgs().scrollTop), dist: window.__h.dist() }))
    chk(dr.dist > 200 && Math.abs(dr.top - st.top) <= 80, 'L5d 上滚时拖高输入框不把视口拉回底部', `top ${st.top}→${dr.top} dist=${dr.dist}`)

    /* 点「回到最新」：回底、贴底跟随恢复 */
    const jp = await pointIn(page, '.cf-jump', 0.5)
    await page.mouse.click(jp.x, jp.y)
    await sleep(400)
    const back = await page.evaluate(() => ({ dist: window.__h.dist(), jump: !!document.querySelector('.cf-jump') }))
    chk(back.dist <= 2 && !back.jump, 'L5e 点「回到最新」回到底部且浮标消失', `dist=${back.dist} jump=${back.jump}`)

    /* 贴底状态下追加：保持贴底 */
    const extra2 = mkMsg('assistant', '贴底时的新内容。')
    await page.evaluate((m) => window.__setChat({ messages: m, streaming: true }), [...msgs0, extra, extra2])
    await sleep(350)
    const stick = await page.evaluate(() => window.__h.dist())
    chk(stick <= 2, 'L5f 贴底时流式追加保持贴底', `dist=${stick}`)
  }

  /* ── L6 空会话 ── */
  await reopen(page, [])
  {
    const s = await page.evaluate(() => ({
      handles: window.__h.handles().length,
      inlineMain: window.__h.conv().style.getPropertyValue('--cf-main') || '',
      inner: window.__h.inner() ? Math.round(window.__h.inner().getBoundingClientRect().width) : null,
      empty: !!document.querySelector('.cf-empty'),
      snap: { composerH: Math.round(window.__h.composerH()), pad: Math.round(window.__h.padBottom()), exp: Math.round(window.__h.expectedPad()) }
    }))
    chk(s.empty, 'L6a 空会话空态在')
    chk(s.handles === 0, 'L6b 空会话不画宽度拖柄', `handles=${s.handles}`)
    chk(s.inlineMain === '', 'L6c 空会话不写行内 --cf-main（回 CSS 默认）', `inline="${s.inlineMain}"`)
    chk(s.inner === 780, 'L6d 空会话内容列 = 默认 780', `inner=${s.inner}`)
    chk(near(s.snap.pad, s.snap.exp), 'L6e 空会话补白仍成立（输入区照样叠底）', `${s.snap.pad} vs ${s.snap.exp}`)
  }

  /* ── L7 选择底栏（选择删除态） ── */
  await reopen(page, history(6))
  {
    /* 右键用户消息 → 选择删除（先把消息区滚到顶，第 1 轮才在视口里） */
    await page.evaluate(() => { window.__h.msgs().scrollTop = 0 })
    await sleep(200)
    const target = await page.evaluate(() => {
      const n = [...document.querySelectorAll('[data-turn]')].find((x) => /第 1 个问题/.test(x.textContent || ''))
      if (!n) return null
      const r = n.getBoundingClientRect()
      return { x: r.left + 20, y: r.top + 10 }
    })
    chk(!!target, 'L7a 找得到第 1 轮用户消息')
    await page.mouse.click(target.x, target.y, { button: 'right' })
    await sleep(250)
    const clicked = await page.evaluate(() => {
      const it = [...document.querySelectorAll('.cf-ctx__item')].find((n) => /删除对话|选择删除/.test(n.textContent || ''))
      if (!it) return false
      it.click()
      return true
    })
    chk(clicked, 'L7b 右键菜单里有「选择删除」并点了')
    await sleep(400)
    const sel = await page.evaluate(() => {
      const bar = document.querySelector('.cf-selbar')
      const conv = window.__h.conv()
      const mid = document.querySelector('.cf-convmid')
      const msgs = window.__h.msgs()
      return {
        bar: !!bar,
        composer: !!document.querySelector('.cf-composer'),
        composerVar: conv.style.getPropertyValue('--cf-composer-h') || '',
        pad: Math.round(window.__h.padBottom()),
        s5: window.__h.space().s5,
        handles: window.__h.handles().length,
        tocBottom: window.__h.tocBottom() === null ? null : Math.round(window.__h.tocBottom()),
        overlap: bar && mid ? Math.round(mid.getBoundingClientRect().bottom - bar.getBoundingClientRect().top) : null,
        msgsH: msgs.clientHeight
      }
    })
    chk(sel.bar && !sel.composer, 'L7c 选择态底栏出现、输入区卸下')
    chk(sel.composerVar === '', 'L7d 输入区卸下时清掉 --cf-composer-h', `"${sel.composerVar}"`)
    chk(near(sel.pad, sel.s5), 'L7e 选择态补白回到 .cf-msgs 默认（--space-5）', `${sel.pad} vs ${sel.s5}`)
    chk(sel.handles === 0, 'L7f 选择态不画宽度拖柄', `handles=${sel.handles}`)
    chk(sel.tocBottom === null, 'L7g 选择态不画轮次索引面板（选择态只留底栏）', `tocBottom=${sel.tocBottom}`)
    chk(sel.overlap === 0, 'L7h 选择态底栏在流内、与消息区不重叠', `overlap=${sel.overlap}`)
    chk(sel.msgsH > 100, 'L7i 选择态消息区仍可用', `msgsH=${sel.msgsH}`)

    /* 退出选择态：取消 → 输入区回来，补白恢复 */
    await page.evaluate(() => {
      const b = document.querySelector('.cf-selbar__btn')
      if (b) b.click()
    })
    await sleep(400)
    const back = await snap(page)
    const h = await page.evaluate(() => window.__h.handles().length)
    chk(near(back.padBottom, back.expectedPad) && h === 2, 'L7j 取消选择后输入区回来、补白与拖柄恢复', `pad=${back.padBottom}/${back.expectedPad} handles=${h}`)
  }

  /* ── L8 长会话（30 轮）：不变量仍成立 ── */
  await reopen(page, history(30))
  {
    const s = await snap(page)
    const gap = await page.evaluate(() => window.__h.bottomGap())
    const tocItems = await page.evaluate(() => document.querySelectorAll('.cf-toc__item').length)
    chk(near(s.padBottom, s.expectedPad) && near(s.fadeBottom, s.composerH), 'L8a 30 轮长会话补白 / 渐隐不变量成立', `pad=${s.padBottom}/${s.expectedPad} fade=${s.fadeBottom}/${s.composerH}`)
    chk(near(gap, s.space.s5 + s.space.s3), 'L8b 30 轮长会话滚到底间距不变', `gap=${gap}`)
    chk(tocItems === 30, 'L8c 30 轮全部进索引', `items=${tocItems}`)
  }

  /* ═════════════ #247 宽度与真实持久化 ═════════════ */
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
  await page.evaluate(() => localStorage.removeItem('deva:conv-layout-check:cfg'))
  await reopen(page, history(12))
  {
    /* ── W1 默认宽 780、三块同宽、无行内变量 ── */
    const w = await page.evaluate(() => window.__h.widths())
    chk(w.inner === 780 && w.cssMain === 780, 'W1a 默认内容列 780（读 CSS --cf-main）', JSON.stringify(w))
    chk(w.composerInner === 780, 'W1b 输入区与消息列同宽', `composerInner=${w.composerInner}`)
    chk(w.inlineMain === '' || w.inlineMain === '780px', 'W1c 没拖过时显示宽就是 CSS 默认（行内为空或同一个 780px，不另抄数）', `inline="${w.inlineMain}"`)
    const keys = await page.evaluate(() => Object.keys(localStorage))
    chk(keys.every((k) => k === 'deva:conv-layout-check:cfg'), 'W1d 没有新建 localStorage 键（不另起存储）', keys.join(','))

    /* ── W2 真实拖右柄 +50px → 宽 +100、落盘 layout.contentWidth ── */
    const hb = await page.evaluate(() => window.__h.handleBox('right'))
    chk(!!hb && hb.width > 0, 'W2a 右侧拖柄存在且可命中', hb ? `x=${Math.round(hb.x)} w=${hb.width}` : '没有')
    await dragFrom(page, { x: hb.x, y: hb.y }, 50, 0)
    const w2 = await page.evaluate(() => window.__h.widths())
    const cfg2 = await page.evaluate(() => ({ layout: window.__cfg.layout, writes: window.__cfgWrites }))
    chk(w2.inner === 880 && w2.composerInner === 880, 'W2b 拖 +50px → 内容列 880（居中列 ±2 倍）', JSON.stringify(w2))
    chk(w2.pending === null || w2.pending === 880, 'W2c 停靠区（若有）同宽', `pending=${w2.pending}`)
    const saved = cfg2.writes.map((p) => p.layout).filter((l) => l && 'contentWidth' in l)
    chk(saved.length > 0 && saved[saved.length - 1].contentWidth === 880, 'W2d 松手落盘 config.layout.contentWidth = 880', JSON.stringify(cfg2.writes).slice(0, 200))
    chk(!!cfg2.layout && cfg2.layout.sidebarWidth === 300 && cfg2.layout.composerHeight === 80, 'W2e 落盘合并保留 layout 其他键（sidebarWidth / composerHeight）', JSON.stringify(cfg2.layout))

    /* ── W3 重开（真实 reload）从配置恢复（独立前置：直接写 config 再 reload，不依赖 W2 的落盘） ── */
    await seedWidth(page, 880)
    await reopen(page, history(12))
    const w3 = await page.evaluate(() => window.__h.widths())
    chk(w3.inner === 880, 'W3 重开后从 layout.contentWidth 恢复 880', `inner=${w3.inner}`)

    /* ── W4 窄窗只夹显示、不改偏好；放宽恢复（独立前置：偏好 880 来自 config） ── */
    await seedWidth(page, 880)
    await reopen(page, history(12))
    await page.setViewport({ width: 940, height: 900, deviceScaleFactor: 1 })
    await sleep(450)
    const w4 = await page.evaluate(() => window.__h.widths())
    const cfg4 = await page.evaluate(() => window.__cfg.layout)
    chk(w4.inner === w4.avail - 64, 'W4a 940 窗：显示夹到 avail − 64（= 512）', `inner=${w4.inner} avail=${w4.avail}`)
    chk(cfg4 && cfg4.contentWidth === 880, 'W4b 窄窗不改配置里的偏好（仍 880）', `contentWidth=${cfg4 && cfg4.contentWidth}`)
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
    await sleep(450)
    const w4c = await page.evaluate(() => window.__h.widths())
    chk(w4c.inner === 880, 'W4c 放宽回 1440 后恢复 880', `inner=${w4c.inner}`)

    /* ── W4d 窄窗之后拖动的基准是当前显示值，不是上一帧的旧值（窗口变窄再放宽后按手柄不跳） ── */
    {
      await page.setViewport({ width: 940, height: 900, deviceScaleFactor: 1 })
      await sleep(400)
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
      await sleep(400)
      const hb4 = await page.evaluate(() => window.__h.handleBox('right'))
      await dragFrom(page, { x: hb4.x, y: hb4.y }, 10, 0)
      const w4d = await page.evaluate(() => window.__h.widths().inner)
      chk(w4d === 900, 'W4d 窄→宽之后拖 +10px：从当前显示宽 880 起算 → 900（不是从夹取时的 512 起跳）', `inner=${w4d}`)
      /* 恢复偏好 880 供后续场景 */
      await seedWidth(page, 880)
    }

    /* ── W5 无位移点击不保存（独立前置：偏好 880 来自 config） ── */
    await reopen(page, history(12))
    await page.evaluate(() => { window.__cfgWrites = [] })
    const hb5 = await page.evaluate(() => window.__h.handleBox('right'))
    await page.mouse.click(hb5.x, hb5.y)
    await sleep(450)
    const w5 = await page.evaluate(() => window.__h.widths())
    const writes5 = await page.evaluate(() => window.__cfgWrites)
    chk(w5.inner === 880, 'W5a 无位移点击不改显示宽', `inner=${w5.inner}`)
    chk(!writes5.some((p) => p.layout && 'contentWidth' in p.layout), 'W5b 无位移点击不写 config', JSON.stringify(writes5))

    /* ── W6 指针被系统收回（pointercancel）→ 恢复原值、不保存（独立前置：偏好 880 来自 config） ── */
    await reopen(page, history(12))
    await page.evaluate(() => { window.__cfgWrites = [] })
    const hb6 = await page.evaluate(() => window.__h.handleBox('right'))
    await page.mouse.move(hb6.x, hb6.y)
    await page.mouse.down()
    for (let i = 1; i <= 6; i++) {
      await page.mouse.move(hb6.x + (30 * i) / 6, hb6.y)
      await sleep(18)
    }
    const mid6 = await page.evaluate(() => window.__h.widths().inner)
    await page.evaluate(() => {
      const el = document.querySelector('.cf-resizer--mainright')
      if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
    })
    await page.mouse.up()
    await sleep(200)
    const w6 = await page.evaluate(() => window.__h.widths())
    const writes6 = await page.evaluate(() => window.__cfgWrites)
    chk(mid6 === 940, 'W6a 拖动中显示宽跟着变（880 → 940）', `拖动中 ${mid6}`)
    chk(w6.inner === 880, 'W6b 取消后显示恢复原值 880', `inner=${w6.inner}`)
    chk(!writes6.some((p) => p.layout && 'contentWidth' in p.layout), 'W6c 取消不写 config', JSON.stringify(writes6))

    /* ── W7 键盘步进并落盘（独立前置：偏好 880 来自 config） ── */
    await reopen(page, history(12))
    await page.evaluate(() => { window.__cfgWrites = [] })
    await page.evaluate(() => {
      const el = document.querySelector('.cf-resizer--mainright')
      el.focus()
    })
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement
      if (!el) return null
      const cs = getComputedStyle(el)
      return { cls: String(el.className), outline: cs.outlineStyle, boxShadow: cs.boxShadow }
    })
    chk(!!focusInfo && focusInfo.cls.includes('cf-resizer--mainright'), 'W7a 拖柄可聚焦', JSON.stringify(focusInfo))
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await sleep(200)
    const w7 = await page.evaluate(() => window.__h.widths())
    const cfg7 = await page.evaluate(() => window.__cfg.layout)
    chk(w7.inner === 912, 'W7b 右方向键 ×2 → 宽 +32（912）', `inner=${w7.inner}`)
    chk(cfg7 && cfg7.contentWidth === 912, 'W7c 键盘松键落盘 contentWidth = 912', `contentWidth=${cfg7 && cfg7.contentWidth}`)
    await page.keyboard.press('ArrowLeft')
    await sleep(200)
    const w7d = await page.evaluate(() => ({ w: window.__h.widths().inner, cw: window.__cfg.layout.contentWidth }))
    chk(w7d.w === 896 && w7d.cw === 896, 'W7d 左方向键 −16 → 896 并落盘', JSON.stringify(w7d))

    /* ── W8 双击复位：回 780、配置里删掉 contentWidth（独立前置：偏好 896 来自 config） ── */
    await seedWidth(page, 896)
    await reopen(page, history(12))
    const hb8 = await page.evaluate(() => window.__h.handleBox('right'))
    await page.mouse.click(hb8.x, hb8.y)
    await sleep(90)
    await page.mouse.click(hb8.x, hb8.y)
    await sleep(350)
    const w8 = await page.evaluate(() => window.__h.widths())
    const cfg8 = await page.evaluate(() => window.__cfg.layout)
    chk(w8.inner === 780, 'W8a 双击复位 → 宽回 780', `inner=${w8.inner}`)
    chk(!cfg8 || !('contentWidth' in cfg8), 'W8b 双击复位把 layout.contentWidth 删掉', JSON.stringify(cfg8))
    chk(!!cfg8 && cfg8.sidebarWidth === 300, 'W8c 复位不影响 layout 其他键', JSON.stringify(cfg8))

    /* ── W9 空会话不启用偏好（配置里有值也不跟着变） ── */
    await seedWidth(page, 912)
    await reopen(page, [])
    const w9 = await page.evaluate(() => ({ ...window.__h.widths(), handles: window.__h.handles().length }))
    chk(w9.inner === 780 && w9.inlineMain === '' && w9.handles === 0, 'W9a 空会话不跟偏好（仍 780、无行内变量、无柄）', JSON.stringify(w9))
    await reopen(page, history(12))
    const w9b = await page.evaluate(() => window.__h.widths())
    chk(w9b.inner === 912, 'W9b 有消息时按偏好 912 显示', `inner=${w9b.inner}`)

    /* ── H 短会话：宽度拖柄不得把消息区撑出滚动（height 不能超过消息区视口） ── */
    for (const hs of [
      { tag: 'H1', name: '单条短消息', msgs: [mkMsg('user', '短消息')] },
      {
        tag: 'H2',
        name: '两轮短会话',
        msgs: [mkMsg('user', '短问一'), mkMsg('assistant', '短答一'), mkMsg('user', '短问二'), mkMsg('assistant', '短答二')]
      }
    ]) {
      await page.evaluate(() => localStorage.removeItem(window.__cfgKey))
      await reopen(page, hs.msgs)
      await sleep(400)
      const short = await page.evaluate(() => {
        const msgs = window.__h.msgs()
        const first = document.querySelector('.cf-msg')
        const h = document.querySelector('.cf-resizer--mainright')
        const mr = msgs.getBoundingClientRect()
        const fr = first && first.getBoundingClientRect()
        const hr = h && h.getBoundingClientRect()
        return {
          sh: msgs.scrollHeight,
          ch: msgs.clientHeight,
          st: msgs.scrollTop,
          mTop: mr.top,
          mBottom: mr.bottom,
          firstTop: fr ? fr.top : null,
          firstBottom: fr ? fr.bottom : null,
          hTop: hr ? hr.top : null,
          hBottom: hr ? hr.bottom : null
        }
      })
      chk(short.sh <= short.ch, `${hs.tag}a ${hs.name}：消息区不可滚动（scrollHeight ≤ clientHeight）`, `scrollH=${short.sh} clientH=${short.ch}`)
      chk(short.firstTop !== null && short.firstTop >= short.mTop - 1, `${hs.tag}b ${hs.name}：首条消息顶部完整可见（未被贴底顶走）`, `firstTop=${short.firstTop} msgsTop=${short.mTop}`)
      chk(short.firstBottom !== null && short.firstBottom <= short.mBottom + 1, `${hs.tag}c ${hs.name}：首条消息底部也在消息区内`, `firstBottom=${short.firstBottom} msgsBottom=${short.mBottom}`)
      chk(short.hBottom !== null && short.hBottom <= short.mBottom + 1, `${hs.tag}d ${hs.name}：宽度拖柄底边不越过消息区底边`, `handleBottom=${short.hBottom} msgsBottom=${short.mBottom}`)
      const afterScroll = await page.evaluate(async () => {
        const msgs = window.__h.msgs()
        msgs.scrollTop = 99999
        await window.__h.sleep(150)
        const first = document.querySelector('.cf-msg').getBoundingClientRect()
        const mr = msgs.getBoundingClientRect()
        return { st: Math.round(msgs.scrollTop), firstTop: first.top, mTop: mr.top }
      })
      chk(afterScroll.st === 0 && afterScroll.firstTop >= afterScroll.mTop - 1, `${hs.tag}e ${hs.name}：滚不到别处，scrollTop 仍 0、首条顶完整`, JSON.stringify(afterScroll))
    }

    /* ── K 键盘边界 / 失焦提交 / 无位移与取消（ResizeHandle 四个调用方） ── */
    const readW = () => page.evaluate(() => window.__h.widths().inner)
    const readBoxH = () =>
      page.evaluate(() => {
        const el = document.querySelector('.cf-draft')
        return el ? Math.round(parseFloat(el.style.height) || el.getBoundingClientRect().height) : null
      })
    const readPendingH = () =>
      page.evaluate(() => {
        const el = document.querySelector('.cf-pending')
        return el ? Math.round(parseFloat(el.style.getPropertyValue('--pending-h')) || 0) : null
      })
    const writeCount = (key) =>
      page.evaluate((k) => window.__cfgWrites.filter((p) => p.layout && k in p.layout).length, key)
    const lastLayout = (key) => page.evaluate((k) => (window.__cfg.layout || {})[k], key)

    /* K1 主列宽：到上限后反向一次立即响应；到下限后反向一次立即响应 */
    await page.evaluate(() => {
      localStorage.removeItem(window.__cfgKey)
      window.__cfgWrites = []
    })
    await reopen(page, history(12))
    {
      const max = await page.evaluate(() => window.__h.widths().avail - 64)
      await page.evaluate(() => document.querySelector('.cf-resizer--mainright').focus())
      await page.keyboard.down('Shift')
      for (let i = 0; i < 5; i++) await page.keyboard.down('ArrowRight')
      await sleep(200)
      const hi = await readW()
      chk(hi === max, 'K1a 主列宽：Shift+→ ×5 到达上限并夹住', `显示 ${hi}，上限 ${max}`)
      await page.keyboard.down('ArrowLeft')
      await sleep(200)
      const back = await readW()
      chk(back === max - 48, 'K1b 主列宽：到上限后 ← 一次立即响应（按夹取后的值起步）', `显示 ${back}，期望 ${max - 48}`)
      await page.keyboard.up('ArrowLeft')
      await page.keyboard.up('ArrowRight')
      await page.keyboard.up('Shift')
      await sleep(200)
      chk((await lastLayout('contentWidth')) === max - 48, 'K1c 主列宽：键盘松键落盘夹取后的值', `contentWidth=${await lastLayout('contentWidth')}`)

      /* 下限：继续 Shift+← 到 480，再 → 一次立即 +48 */
      await page.evaluate(() => document.querySelector('.cf-resizer--mainright').focus())
      await page.keyboard.down('Shift')
      for (let i = 0; i < 11; i++) await page.keyboard.down('ArrowLeft')
      await sleep(200)
      const lo = await readW()
      chk(lo === 480, 'K1d 主列宽：Shift+← 到达下限 480 并夹住', `显示 ${lo}`)
      await page.keyboard.down('ArrowRight')
      await sleep(200)
      const back2 = await readW()
      chk(back2 === 528, 'K1e 主列宽：到下限后 → 一次立即响应（480 + 48 = 528）', `显示 ${back2}，期望 528`)
      await page.keyboard.up('ArrowRight')
      await page.keyboard.up('ArrowLeft')
      await page.keyboard.up('Shift')
      await sleep(200)
    }

    /* K2 主列宽：keydown 后未 keyup 就失焦 → 提交变更一次；随后 keyup 不重复提交 */
    await page.evaluate(() => {
      localStorage.removeItem(window.__cfgKey)
      window.__cfgWrites = []
    })
    await reopen(page, history(12))
    {
      await page.evaluate(() => document.querySelector('.cf-resizer--mainright').focus())
      await page.keyboard.down('ArrowRight')
      await sleep(120)
      const moved = await readW()
      await page.evaluate(() => document.activeElement && document.activeElement.blur())
      await sleep(200)
      const w1 = await writeCount('contentWidth')
      const saved = await lastLayout('contentWidth')
      /* blur 后焦点已到 body，真实松开可能落不到手柄；直接在拖柄元素上补派发 keyup，
         才能真的验「同一手势 keyup 不再重复提交」（否则这条断言恒真、测不到去重） */
      await page.evaluate(() => {
        const el = document.querySelector('.cf-resizer--mainright')
        if (el) el.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
      })
      await sleep(200)
      const w2 = await writeCount('contentWidth')
      chk(moved === 796, 'K2a 主列宽：→ 按下显示 796（780 + 16）', `显示 ${moved}`)
      chk(saved === 796 && w1 === 1, 'K2b 未 keyup 就失焦：提交一次 contentWidth = 796', `saved=${saved} writes=${w1}`)
      chk(w2 === 1, 'K2c 失焦提交后 keyup 不再重复 onCommit', `writes=${w2}`)
    }

    /* K3 输入框高度：到上限后反向一次立即响应；松键落盘夹取后的值 */
    await page.evaluate(() => {
      localStorage.removeItem(window.__cfgKey)
      window.__cfgWrites = []
    })
    await reopen(page, history(12))
    {
      await page.evaluate(() => document.querySelector('.cf-resizer--box').focus())
      await page.keyboard.down('Shift')
      for (let i = 0; i < 7; i++) await page.keyboard.down('ArrowUp')
      await sleep(200)
      const hi = await readBoxH()
      chk(hi === 400, 'K3a 输入框高度：Shift+↑ 到达上限 400 并夹住', `显示 ${hi}`)
      await page.keyboard.down('ArrowDown')
      await sleep(200)
      const back = await readBoxH()
      chk(back === 352, 'K3b 输入框高度：到上限后 ↓ 一次立即响应（400 − 48 = 352）', `显示 ${back}，期望 352`)
      await page.keyboard.up('ArrowDown')
      await page.keyboard.up('ArrowUp')
      await page.keyboard.up('Shift')
      await sleep(200)
      chk((await lastLayout('composerHeight')) === 352, 'K3c 输入框高度：松键落盘夹取后的值', `composerHeight=${await lastLayout('composerHeight')}`)

      /* 失焦提交一次（输入框） */
      await page.evaluate(() => {
        window.__cfgWrites = []
        document.querySelector('.cf-resizer--box').focus()
      })
      await page.keyboard.down('ArrowDown')
      await sleep(120)
      const moved = await readBoxH()
      await page.evaluate(() => document.activeElement && document.activeElement.blur())
      await sleep(200)
      const w1 = await writeCount('composerHeight')
      const saved = await lastLayout('composerHeight')
      /* 同 K2c：blur 后补派发 keyup 到拖柄，真的验「keyup 不再重复提交」 */
      await page.evaluate(() => {
        const el = document.querySelector('.cf-resizer--box')
        if (el) el.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }))
      })
      await sleep(200)
      const w2 = await writeCount('composerHeight')
      chk(moved === 336 && saved === 336 && w1 === 1 && w2 === 1, 'K3d 输入框高度：未 keyup 失焦提交一次（336），keyup 不重复', `moved=${moved} saved=${saved} writes=${w1}→${w2}`)

      /* 无位移点击不保存；取消恢复原值不保存 */
      await page.evaluate(() => {
        window.__cfgWrites = []
      })
      const hb = await pointIn(page, '.cf-resizer--box', 0.5)
      await page.mouse.click(hb.x, hb.y)
      await sleep(400)
      const afterClick = { h: await readBoxH(), w: await writeCount('composerHeight'), saved: await lastLayout('composerHeight') }
      chk(afterClick.h === 336 && afterClick.w === 0 && afterClick.saved === 336, 'K3e 输入框高度：无位移点击不改高度、不写 config', JSON.stringify(afterClick))
      await page.evaluate(() => {
        window.__cfgWrites = []
      })
      const hb2 = await pointIn(page, '.cf-resizer--box', 0.5)
      await page.mouse.move(hb2.x, hb2.y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(hb2.x, hb2.y - (30 * i) / 5)
        await sleep(18)
      }
      const mid = await readBoxH()
      await page.evaluate(() => {
        const el = document.querySelector('.cf-resizer--box')
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      })
      await page.mouse.up()
      await sleep(250)
      const afterCancel = { h: await readBoxH(), saved: await lastLayout('composerHeight'), w: await writeCount('composerHeight') }
      chk(mid === 366, 'K3f 输入框高度：拖动中跟手变大（336 → 366）', `拖动中 ${mid}`)
      chk(afterCancel.h === 336 && afterCancel.saved === 336 && afterCancel.w === 0, 'K3g 输入框高度：pointercancel 恢复原值 336、不写 config', JSON.stringify(afterCancel))
    }

    /* K4 停靠区高度：到上限后反向一次立即响应；松键落盘夹取后的值 */
    await page.evaluate(() => {
      localStorage.removeItem(window.__cfgKey)
      window.__cfgWrites = []
    })
    await reopen(page, withPending(12, 3))
    {
      const pmax = await page.evaluate(() => {
        const vh = window.innerHeight
        return Math.min(600, Math.floor(vh * 0.6), vh - 376)
      })
      await page.evaluate(() => document.querySelector('.cf-resizer--pending').focus())
      await page.keyboard.down('Shift')
      for (let i = 0; i < 6; i++) await page.keyboard.down('ArrowUp')
      await sleep(200)
      const hi = await readPendingH()
      chk(hi === pmax, 'K4a 停靠区高度：Shift+↑ 到达上限并夹住', `显示 ${hi}，上限 ${pmax}`)
      await page.keyboard.down('ArrowDown')
      await sleep(200)
      const back = await readPendingH()
      chk(back === pmax - 48, 'K4b 停靠区高度：到上限后 ↓ 一次立即响应（按夹取后的值起步）', `显示 ${back}，期望 ${pmax - 48}`)
      await page.keyboard.up('ArrowDown')
      await page.keyboard.up('ArrowUp')
      await page.keyboard.up('Shift')
      await sleep(200)
      chk((await lastLayout('pendingDockHeight')) === pmax - 48, 'K4c 停靠区高度：松键落盘夹取后的值', `pendingDockHeight=${await lastLayout('pendingDockHeight')}，期望 ${pmax - 48}`)

      /* 无位移点击：高度与偏好都不变 */
      await page.evaluate(() => {
        window.__cfgWrites = []
      })
      const hpt = await pointIn(page, '.cf-resizer--pending', 0.5)
      await page.mouse.click(hpt.x, hpt.y)
      await sleep(350)
      const pdClick = { h: await readPendingH(), w: await writeCount('pendingDockHeight'), saved: await lastLayout('pendingDockHeight') }
      chk(pdClick.h === pmax - 48 && pdClick.w === 0 && pdClick.saved === pmax - 48, 'K4d 停靠区高度：无位移点击不改高度、不写 config', JSON.stringify(pdClick))

      /* pointercancel：不落盘 */
      await page.evaluate(() => {
        window.__cfgWrites = []
      })
      const hpt2 = await pointIn(page, '.cf-resizer--pending', 0.5)
      await page.mouse.move(hpt2.x, hpt2.y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(hpt2.x, hpt2.y - (30 * i) / 5)
        await sleep(18)
      }
      const pdMid = await readPendingH()
      await page.evaluate(() => {
        const el = document.querySelector('.cf-resizer--pending')
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      })
      await page.mouse.up()
      await sleep(250)
      const pdCancel = { h: await readPendingH(), saved: await lastLayout('pendingDockHeight'), w: await writeCount('pendingDockHeight') }
      chk(pdMid === pmax - 18, 'K4e 停靠区高度：拖动中跟手变高（+30）', `拖动中 ${pdMid}，原 ${pmax - 48}`)
      chk(pdCancel.h === pmax - 48 && pdCancel.saved === pmax - 48 && pdCancel.w === 0, 'K4f 停靠区高度：pointercancel 恢复原值、不写 config', JSON.stringify(pdCancel))
    }

    /* K5 侧栏宽（真实 ChatFirstShell 挂载）：到上限 / 下限后反向一次立即响应；落盘夹取后的值 */
    await page.evaluate(() => {
      localStorage.removeItem(window.__cfgKey)
      window.__cfgWrites = []
      window.__mountShell()
    })
    await sleep(600)
    {
      const readSide = () =>
        page.evaluate(() => {
          const b = document.querySelector('#host .cf-body')
          return b ? Math.round(parseFloat(getComputedStyle(b).getPropertyValue('--cf-side')) || 0) : null
        })
      const handle = await page.evaluate(() => {
        const h = document.querySelector('#host .cf-resizer--x')
        if (!h) return null
        h.focus()
        return { cls: String(h.className) }
      })
      chk(!!handle && handle.cls.includes('cf-resizer--x'), 'K5a 真实外壳渲染侧栏拖柄且可聚焦', JSON.stringify(handle))
      await page.keyboard.down('Shift')
      for (let i = 0; i < 4; i++) await page.keyboard.down('ArrowRight')
      await sleep(200)
      const hi = await readSide()
      chk(hi === 480, 'K5b 侧栏宽：Shift+→ ×4 到达上限 480 并夹住', `显示 ${hi}`)
      await page.keyboard.down('ArrowLeft')
      await sleep(200)
      const back = await readSide()
      chk(back === 432, 'K5c 侧栏宽：到上限后 ← 一次立即响应（480 − 48 = 432）', `显示 ${back}，期望 432`)
      await page.keyboard.up('ArrowLeft')
      await page.keyboard.up('ArrowRight')
      await sleep(200)
      chk((await lastLayout('sidebarWidth')) === 432, 'K5d 侧栏宽：松键落盘夹取后的值 432', `sidebarWidth=${await lastLayout('sidebarWidth')}`)
      await page.keyboard.down('Shift')
      for (let i = 0; i < 5; i++) await page.keyboard.down('ArrowLeft')
      await sleep(200)
      const lo = await readSide()
      chk(lo === 220, 'K5e 侧栏宽：Shift+← 到达下限 220 并夹住', `显示 ${lo}`)
      await page.keyboard.down('ArrowRight')
      await sleep(200)
      const back2 = await readSide()
      chk(back2 === 268, 'K5f 侧栏宽：到下限后 → 一次立即响应（220 + 48 = 268）', `显示 ${back2}，期望 268`)
      await page.keyboard.up('ArrowRight')
      await page.keyboard.up('ArrowLeft')
      await page.keyboard.up('Shift')
      await sleep(200)
      chk((await lastLayout('sidebarWidth')) === 268, 'K5g 侧栏宽：松键落盘 268', `sidebarWidth=${await lastLayout('sidebarWidth')}`)

      /* 无位移点击：宽度与偏好不变（不意外触发收起） */
      await page.evaluate(() => {
        window.__cfgWrites = []
      })
      const shp = await pointIn(page, '#host .cf-resizer--x', 0.5)
      await page.mouse.click(shp.x, shp.y)
      await sleep(400)
      const sideClick = { w: await readSide(), writes: await writeCount('sidebarWidth'), saved: await lastLayout('sidebarWidth') }
      chk(sideClick.w === 268 && sideClick.writes === 0 && sideClick.saved === 268, 'K5h 侧栏宽：无位移点击不改宽、不写 config', JSON.stringify(sideClick))

      /* pointercancel：不落盘 */
      await page.evaluate(() => {
        window.__cfgWrites = []
      })
      const shp2 = await pointIn(page, '#host .cf-resizer--x', 0.5)
      await page.mouse.move(shp2.x, shp2.y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(shp2.x + (30 * i) / 5, shp2.y)
        await sleep(18)
      }
      const sideMid = await readSide()
      await page.evaluate(() => {
        const el = document.querySelector('#host .cf-resizer--x')
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      })
      await page.mouse.up()
      await sleep(300)
      const sideCancel = { w: await readSide(), saved: await lastLayout('sidebarWidth'), writes: await writeCount('sidebarWidth') }
      chk(sideMid === 298, 'K5i 侧栏宽：拖动中跟手变宽（268 → 298）', `拖动中 ${sideMid}`)
      chk(sideCancel.w === 268 && sideCancel.saved === 268 && sideCancel.writes === 0, 'K5j 侧栏宽：pointercancel 恢复原值 268、不写 config', JSON.stringify(sideCancel))
    }

    /* ── P 取消不得把「被窗口夹取的显示值」当成新偏好 ──
       前置：偏好大于当前窗口允许的上限（显示被夹取）。拖动中被系统收回（pointercancel）＝取消，
       应恢复**原偏好**；随后放宽窗口，显示必须回到原偏好。旧实现 onCancel(base) 把夹取后的
       显示值写回偏好，放宽后会停在夹取值。三个调用方（侧栏 / 输入框 / 停靠区）各测一条。 */

    /* P1 侧栏宽：940 窄窗下偏好 460 被夹到 404；取消后放宽到 1440 应显示 460 */
    await page.setViewport({ width: 940, height: 900, deviceScaleFactor: 1 })
    await page.evaluate(() => localStorage.removeItem(window.__cfgKey))
    await seedLayout(page, { sidebarWidth: 460 })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.evaluate(() => window.__mountShell())
    await sleep(600)
    {
      const readSideP = () =>
        page.evaluate(() => {
          const b = document.querySelector('#host .cf-body')
          return b ? Math.round(parseFloat(getComputedStyle(b).getPropertyValue('--cf-side')) || 0) : null
        })
      const shownNarrow = await readSideP()
      await page.evaluate(() => { window.__cfgWrites = [] })
      const sp = await pointIn(page, '#host .cf-resizer--x', 0.5)
      await page.mouse.move(sp.x, sp.y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(sp.x - (30 * i) / 5, sp.y)
        await sleep(18)
      }
      await page.evaluate(() => {
        const el = document.querySelector('#host .cf-resizer--x')
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      })
      await page.mouse.up()
      await sleep(250)
      const cancelNarrow = {
        w: await readSideP(),
        writes: await page.evaluate(() => window.__cfgWrites.filter((p) => p.layout && 'sidebarWidth' in p.layout).length)
      }
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
      await sleep(300)
      const afterWide = await readSideP()
      chk(shownNarrow === 404, 'P1a 侧栏宽：940 窄窗偏好 460 被夹到 404', `显示 ${shownNarrow}`)
      chk(cancelNarrow.w === 404 && cancelNarrow.writes === 0, 'P1b 侧栏宽：取消后显示仍是被夹取的 404、不写 config', JSON.stringify(cancelNarrow))
      chk(afterWide === 460, 'P1c 侧栏宽：取消后放宽窗口显示回到原偏好 460（不把夹取值当新偏好）', `显示 ${afterWide}，期望 460`)
    }

    /* P2 输入框高：700 高窗口下偏好 400 被夹到 315；取消后抬高到 1000 应显示 400 */
    await page.setViewport({ width: 1440, height: 700, deviceScaleFactor: 1 })
    await page.evaluate(() => localStorage.removeItem(window.__cfgKey))
    await seedLayout(page, { composerHeight: 400 })
    await reopen(page, history(12))
    await sleep(300)
    {
      const shownNarrow = await readBoxH()
      await page.evaluate(() => { window.__cfgWrites = [] })
      const bp = await pointIn(page, '.cf-resizer--box', 0.5)
      await page.mouse.move(bp.x, bp.y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(bp.x, bp.y + (20 * i) / 5)
        await sleep(18)
      }
      await page.evaluate(() => {
        const el = document.querySelector('.cf-resizer--box')
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      })
      await page.mouse.up()
      await sleep(250)
      const cancelNarrow = { h: await readBoxH(), writes: await writeCount('composerHeight') }
      await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 })
      await sleep(300)
      const afterWide = await readBoxH()
      chk(shownNarrow === 315, 'P2a 输入框高：700 高窗口偏好 400 被夹到 315', `显示 ${shownNarrow}`)
      chk(cancelNarrow.h === 315 && cancelNarrow.writes === 0, 'P2b 输入框高：取消后显示仍是夹取的 315、不写 config', JSON.stringify(cancelNarrow))
      chk(afterWide === 400, 'P2c 输入框高：取消后抬高窗口显示回到原偏好 400（不把夹取值当新偏好）', `显示 ${afterWide}，期望 400`)
    }

    /* P3 停靠区高：700 高窗口下偏好 500 被夹到 324；取消后抬高到 1000 应显示 500 */
    await page.setViewport({ width: 1440, height: 700, deviceScaleFactor: 1 })
    await page.evaluate(() => localStorage.removeItem(window.__cfgKey))
    await seedLayout(page, { pendingDockHeight: 500 })
    await reopen(page, withPending(12, 3))
    await sleep(300)
    {
      const shownNarrow = await readPendingH()
      await page.evaluate(() => { window.__cfgWrites = [] })
      const pp = await pointIn(page, '.cf-resizer--pending', 0.5)
      await page.mouse.move(pp.x, pp.y)
      await page.mouse.down()
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(pp.x, pp.y + (20 * i) / 5)
        await sleep(18)
      }
      await page.evaluate(() => {
        const el = document.querySelector('.cf-resizer--pending')
        if (el) el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
      })
      await page.mouse.up()
      await sleep(250)
      const cancelNarrow = { h: await readPendingH(), writes: await writeCount('pendingDockHeight') }
      await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 })
      await sleep(300)
      const afterWide = await readPendingH()
      chk(shownNarrow === 324, 'P3a 停靠区高：700 高窗口偏好 500 被夹到 324', `显示 ${shownNarrow}`)
      chk(cancelNarrow.h === 324 && cancelNarrow.writes === 0, 'P3b 停靠区高：取消后显示仍是夹取的 324、不写 config', JSON.stringify(cancelNarrow))
      chk(afterWide === 500, 'P3c 停靠区高：取消后抬高窗口显示回到原偏好 500（不把夹取值当新偏好）', `显示 ${afterWide}，期望 500`)
    }

    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })

    /* ── N 940 窄窗：列宽顶到上限时，主列右柄与右侧轮次索引不重叠、两者各自可命中 ── */
    await page.setViewport({ width: 940, height: 900, deviceScaleFactor: 1 })
    await seedWidth(page, 9999)
    await reopen(page, history(12))
    await sleep(500)
    {
      const n = await page.evaluate(() => {
        const rect = (el) => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom) } }
        const h = document.querySelector('.cf-resizer--mainright')
        const toc = document.querySelector('.cf-toc')
        const list = document.querySelector('.cf-toc__list')
        const inner = document.querySelector('.cf-msgs__inner')
        if (!h || !toc || !list || !inner) return null
        const hr = rect(h), tr = rect(toc), lr = rect(list)
        const ox = Math.max(0, Math.min(hr.r, tr.r) - Math.max(hr.l, tr.l))
        const hit = (x, y) => { const el = document.elementFromPoint(x, y); return el ? String(el.className) : null }
        const innerBox = inner.getBoundingClientRect()
        const padR = parseFloat(getComputedStyle(inner).paddingRight) || 0
        return {
          hr, tr, lr, ox,
          // 轮次索引竖向中段 = 曾互相打架的那一段
          midY: Math.round(lr.t + 40),
          handleHitMid: hit(Math.round((hr.l + hr.r) / 2), Math.round(lr.t + 40)),
          tocHit: hit(Math.round((lr.l + lr.r) / 2 + 6), Math.round(lr.t + 40)),
          textRight: Math.round(innerBox.right - padR),
          main: getComputedStyle(document.querySelector('.cf-conv')).getPropertyValue('--cf-main').trim(),
          avail: window.__h.msgs().clientWidth
        }
      })
      chk(!!n, 'N0 940 窄窗、列宽顶上限：主列右柄与轮次索引都在', JSON.stringify(n && { handle: n.hr, toc: n.tr, main: n.main, avail: n.avail }))
      chk(!!n && n.ox === 0, 'N1a 右柄与轮次索引面板横向不重叠（手柄不压控件）', n ? `handle=${n.hr.l}..${n.hr.r} toc=${n.tr.l}..${n.tr.r} 重叠=${n.ox} main=${n.main}` : '缺元素')
      chk(!!n && !!n.handleHitMid && n.handleHitMid.includes('cf-resizer--main'), 'N1b 索引竖向中段处命中右柄本身（可起拖）', n ? String(n.handleHitMid) : '')
      chk(!!n && !!n.tocHit && n.tocHit.includes('cf-toc__item'), 'N1c 索引刻度仍命中索引项（没被柄抢走）', n ? String(n.tocHit) : '')
      chk(!!n && n.hr.l >= n.textRight, 'N1d 右柄不压正文（柄左边 ≥ 文字右缘）', n ? `handle.l=${n.hr.l} textRight=${n.textRight}` : '')
      /* 从索引中段高度上起拖：列宽应真的变小（拖得动） */
      const before = await page.evaluate(() => window.__h.widths().inner)
      await dragFrom(page, { x: n.hr.l + n.hr.w / 2 || Math.round((n.hr.l + n.hr.r) / 2), y: n.midY }, -20, 0)
      const after = await page.evaluate(() => window.__h.widths().inner)
      chk(after < before, 'N1e 在索引中段的高度上拖右柄：列宽真的变化（不被索引挡住）', `${before} → ${after}`)
    }

    /* ── A 手柄样式对齐 DSH（2026-12-31）：在内容列外侧 24px、左右对称（同一轴 = 输入区列心）、
          宽 min(10px, 外侧余量 − 24px)、光带是 2px 指针跟随条、输入区一带不是热区 ── */
    await page.setViewport({ width: 940, height: 900, deviceScaleFactor: 1 })
    await seedWidth(page, null)
    await reopen(page, history(12))
    await sleep(500)
    {
      const geomOf = () => page.evaluate(() => {
        const box = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width } }
        return { L: box('.cf-resizer--mainleft'), R: box('.cf-resizer--mainright'), C: box('.cf-composer__inner'), M: box('.cf-msgs'), comp: box('.cf-composer') }
      })
      const sides = (tag, g) => {
        const gapL = g.C.l - g.L.r, gapR = g.R.l - g.C.r
        chk(near(gapL, gapR, 0.5), `${tag}a 左右两条手柄到输入盒的距离相等`, `左 ${gapL.toFixed(1)} / 右 ${gapR.toFixed(1)}`)
        chk(near(gapL, 24, 0.5) && near(gapR, 24, 0.5), `${tag}b 手柄内缘离线 24px（DSH 的间隔）`, `左 ${gapL.toFixed(1)} / 右 ${gapR.toFixed(1)}`)
        chk(g.L.r <= g.C.l && g.R.l >= g.C.r, `${tag}c 手柄整个在输入盒外侧（不压正文、不压输入盒）`, `左柄右缘 ${r0(g.L.r)} / 盒左缘 ${r0(g.C.l)}；右柄左缘 ${r0(g.R.l)} / 盒右缘 ${r0(g.C.r)}`)
        chk(near(g.L.w, g.R.w, 0.01) && g.L.w > 0 && g.L.w <= 10, `${tag}d 两柄等宽、宽在 (0, 10]px`, `左 ${g.L.w} / 右 ${g.R.w}`)
        chk(g.L.b <= g.comp.t + 0.5 && g.R.b <= g.comp.t + 0.5, `${tag}e 柄的下端收在输入区顶边（不伸进输入区 / 停靠区）`, `柄底 ${r0(g.L.b)} / 输入区顶 ${r0(g.comp.t)}`)
      }
      const g940 = await geomOf()
      sides('A1 940 窄窗（列宽顶到上限 512）', g940)
      chk(g940.L.w >= 4, 'A1f 940 窄窗手柄仍有宽度（余量只剩 28px 时宽 4px，不隐藏）', `w=${g940.L.w}`)

      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
      await sleep(450)
      const g1440 = await geomOf()
      sides('A2 1440 默认宽', g1440)
      chk(near(g1440.L.w, 10, 0.01), 'A2f 宽屏手柄吃满 10px', `w=${g1440.L.w}`)

      /* 悬停：光带（2px 渐变条）在指针 Y 出现，不是整根强调色竖线；输入区一带不再是热区 */
      const hx = Math.round((g1440.R.l + g1440.R.r) / 2)
      const hy = Math.round((g1440.R.t + g1440.R.b) / 2)
      await page.mouse.move(hx, hy)
      await sleep(240)
      const hover = await page.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x, y)
        const h = document.querySelector('.cf-resizer--mainright')
        const a = getComputedStyle(h, '::after')
        return {
          hit: el ? String(el.className) : null, op: a.opacity, bgImage: a.backgroundImage, bgColor: a.backgroundColor, w: a.width,
          y: h.style.getPropertyValue('--cf-handle-y'), expected: `${y - h.getBoundingClientRect().top}px`
        }
      }, [hx, hy])
      chk(!!hover.hit && hover.hit.includes('cf-resizer--main'), 'A3a 悬停点命中柄本身', String(hover.hit))
      chk(hover.op === '1' && /^linear-gradient\(/.test(hover.bgImage) && hover.bgColor === 'rgba(0, 0, 0, 0)' && hover.w === '2px', 'A3b 悬停显 2px 光带（渐变条、无整根纯色强调线）', JSON.stringify({ op: hover.op, w: hover.w, bgColor: hover.bgColor, bg: hover.bgImage.slice(0, 80) }))
      chk(hover.y === hover.expected && hover.y !== '', 'A3c 光带跟着指针 Y（--cf-handle-y = 指针相对手柄的 Y）', `y=${hover.y} 期望 ${hover.expected}`)
      const under = await page.evaluate(([x]) => {
        const comp = document.querySelector('.cf-composer').getBoundingClientRect()
        const y = Math.round(comp.top + Math.min(60, (comp.bottom - comp.top) / 2))
        const el = document.elementFromPoint(x, y)
        return { y, cls: el ? String(el.className) : null }
      }, [hx])
      chk(!under.cls || !under.cls.includes('cf-resizer--main'), 'A3d 同 x 落进输入区一带时命中不是手柄（输入区不是拖宽热区）', `y=${under.y} hit=${under.cls}`)
    }

    /* ── Q 640 窄窗（发布候选阻塞，`check-154-group-chat` L2 红）：列宽被夹到下限 480，而 `.cf-msgs` 内容宽只剩
          356 —「列心 ± (列宽/2 + 24)」算出的拖柄位置落到容器外；柄宽此时被 max(0) 收到 0（看不见），但绝对定位
          元素照样被计入 scrollWidth（实测 447 > 356）。要求：拖柄外缘（含 0 宽）夹在容器内，`.cf-msgs` 不被撑出横向滚动。 */
    await page.setViewport({ width: 640, height: 820, deviceScaleFactor: 1 })
    await seedWidth(page, null)
    await reopen(page, history(12))
    await sleep(500)
    {
      const q = await page.evaluate(() => {
        const m = document.querySelector('.cf-msgs')
        const host = document.querySelector('.cf-mainhandles')
        const b = (el) => { const x = el.getBoundingClientRect(); return { l: x.left, r: x.right, w: x.width } }
        return {
          sw: m.scrollWidth, cw: m.clientWidth, host: b(host), L: b(document.querySelector('.cf-resizer--mainleft')), R: b(document.querySelector('.cf-resizer--mainright')),
          docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          main: getComputedStyle(document.querySelector('.cf-conv')).getPropertyValue('--cf-main').trim()
        }
      })
      chk(q.sw <= q.cw + 1, 'Q1 640 窄窗：.cf-msgs 不被主列拖柄撑出横向滚动（scrollWidth ≤ clientWidth + 1）', `scrollWidth=${q.sw} clientWidth=${q.cw} main=${q.main}`)
      chk(q.R.r <= q.host.r + 0.5 && q.L.l >= q.host.l - 0.5, 'Q2 640 窄窗：两个拖柄的外缘都在容器内（0 宽也不得跑到容器外）', `host=${r0(q.host.l)}..${r0(q.host.r)} L=${r0(q.L.l)}..${r0(q.L.r)} R=${r0(q.R.l)}..${r0(q.R.r)}`)
      chk(q.docOver <= 1, 'Q3 640 窄窗：整页无横向溢出', `docOver=${q.docOver}`)
    }
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
    await page.evaluate(() => localStorage.removeItem(window.__cfgKey))
    await sleep(200)

    /* 清掉本用例写下的 config 桩，避免残留影响复跑 */
    await page.evaluate(() => localStorage.removeItem('deva:conv-layout-check:cfg'))
  }
}

/* ══════════════════ 入口 ══════════════════ */
async function main() {
  if (BREAK) {
    writeBreakCopies()
    console.log('（--break：CSS 改回 #245 之前的上下两块布局、main-width 换成内存态副本，判据应出现红项）\n')
  }
  try {
    console.log('--- S 源码断言 ---')
    staticChecks()

    const chrome = findChrome()
    if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
    await buildPage()
    const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
    const { server, url } = await serve(OUT)
    const browser = await launchQaBrowser(puppeteer, {
      label: 'check-conv-layout',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu']
    })
    const pageErrors = []
    try {
      const page = await browser.newPage()
      page.on('pageerror', (e) => pageErrors.push(String(e)))
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
      await page.goto(url, { waitUntil: 'networkidle0' })
      console.log('\n--- B 行为断言（真实 Conversation + Composer + PendingDock，无头）---')
      await runBehavior(page)
      chk(pageErrors.length === 0, 'Z 页面无未捕获异常', pageErrors.slice(0, 3).join(' | ') || '无')
    } finally {
      await browser.close()
      server.close()
    }
  } finally {
    if (BREAK) {
      for (const f of [BREAK_CSS, BREAK_MAIN]) if (fs.existsSync(f)) fs.rmSync(f)
    }
  }

  const mode = BREAK ? '反向验证（期望红）' : '正常'
  console.log(`\n结论[${mode}]：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) console.log('失败项：\n  - ' + fails.join('\n  - '))
  process.exitCode = BREAK ? 0 : fails.length ? 1 : 0
}

main().catch((e) => {
  console.error(e)
  for (const f of [BREAK_CSS, BREAK_MAIN]) if (fs.existsSync(f)) fs.rmSync(f)
  process.exit(1)
})

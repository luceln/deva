/*
 * 会话轮次索引（右侧缩略条）与补段补偿 —— 判据。
 *
 * ## 两个缺陷不同源，各修各的（见 `redesign/Conversation.tsx` 的注释）
 *
 * ① **缩略条高亮位置偏上**
 *    - `recomputeActive` 把「回到最新按钮的显隐阈值 200px」借来当「当前在哪一轮」的身份判据；
 *    - 判定线写死 48px，不随视口高度变；
 *    - 尺寸变化（窗口拉宽、异步 markdown 排版、折叠块改高度）不产生 `scroll` 事件，
 *      而高亮只在 `onScroll` / `[messages]` / `[win]` 时重算 → 那时高亮停在旧轮上。
 *
 * ② **往上翻历史时被拽走**
 *    - 补段落位用「当前 scrollTop + delta」当基准，而 delta 是按**抓取那一刻**的锚点偏移算的。
 *      抓取 → 渲染 → 落位之间用户继续滚的那一段被一起抹掉，等于强制拉回抓取时刻的绝对位置；
 *    - 补段 effect 的依赖里有 `messages`，流式每个 chunk 都跑一遍「贴边就补一段」。
 *
 * ## 判据分两类
 *   S*  源码断言（先剥注释，防注释里的同名串造成假绿）
 *   B*  真行为断言：把**真实的 `Conversation`** 挂进浏览器（复用 `stream-scroll/` 的桩），
 *       用受控 messages 与真实滚动事件量 DOM。不是只看源码字符串。
 *
 * ## 反向验证（`--break`）
 * 把源码临时改回旧写法（`el.scrollTop + delta` / RO 里摘掉 `scheduleActive` / 判定线固定 48），
 * 静态与行为判据都必须变红。红不了就说明判据量不到这个缺陷，等于假绿。
 *
 * 用法：
 *   node .deva/qa/check-conv-toc-anchor.cjs           # 正常
 *   node .deva/qa/check-conv-toc-anchor.cjs --break   # 反向验证（期望 FAIL）
 * 产物：.deva/qa/dist/conv-toc/{toc-offset,resize}.png（仅正常模式）
 */
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const CONV = path.join(SRC, 'redesign/Conversation.tsx')
const OUT = path.join(QA, 'dist', 'conv-toc')
const STREAM = path.join(QA, 'stream-scroll')
const BREAK = process.argv.includes('--break')
const { stripComments } = require(path.join(QA, 'lib', 'strip-comments.cjs'))

/** `--break` 时指向「临时改回旧写法」的副本，正常模式指向真源码。 */
const BREAK_FILE = path.join(SRC, 'redesign', 'Conversation.__break.tsx')
const CONV_PATH = BREAK ? BREAK_FILE : CONV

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
  let s = fs.readFileSync(CONV, 'utf8')
  const subs = [
    // ① 判定线写死 48
    ['const TOC_ACTIVE_OFFSET_MAX = 96', 'const TOC_ACTIVE_OFFSET_MAX = 48'],
    ['const TOC_ACTIVE_OFFSET_RATIO = 0.2', 'const TOC_ACTIVE_OFFSET_RATIO = 0'],
    // ② 贴底判据换回 200px 旁路
    ['if (stickRef.current) {', 'if (el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD) {'],
    // ③ 补段落位换回「抓取时刻的 scrollTop + delta」（双算式，把窗口内用户滚动算两遍）
    ['writeScrollTop(el, now + delta + drift)', 'writeScrollTop(el, a.scrollTop + delta)'],
    // ④ 补段 effect 依赖加回 messages。只打 loadLater 之后那一个 `}, [win])`：
    //    layout effect 也以 `}, [win])` 结尾，用裸字符串会替换到错的那一个。
    [
      'loadLater()\n    // eslint-disable-next-line react-hooks/exhaustive-deps\n  }, [win])',
      'loadLater()\n    // eslint-disable-next-line react-hooks/exhaustive-deps\n  }, [win, messages])'
    ],
    // ⑥ 首次摆放改回「已可见就不动」（#25 修的正是这个）
    ['if (list.scrollTop !== target) list.scrollTop = target', "item.scrollIntoView({ block: 'nearest' })"],
    // ⑦ 摘掉指针守卫（在条上时也照样自动滚）
    [
      '    if (pointerInsideRef.current) return\n    const list = listRef.current\n',
      '    const list = listRef.current\n'
    ]
  ]
  for (const [from, to] of subs) {
    if (!s.includes(from)) throw new Error(`--break 替换失败（源码已变）：${from}`)
    s = s.replace(from, to)
  }
  // ⑤ RO 回调里摘掉 scheduleActive()（只摘回调内那一处，不碰 onScroll / layoutEffect 里的）
  const roIdx = s.indexOf('const ro = new ResizeObserver(() => {')
  const roEnd = s.indexOf('ro.observe(el)', roIdx)
  if (roIdx < 0 || roEnd < 0) throw new Error('--break：找不到 RO 回调')
  const body = s.slice(roIdx, roEnd)
  if (!body.includes('scheduleActive()')) throw new Error('--break：RO 回调里没有 scheduleActive()')
  s = s.slice(0, roIdx) + body.replace(/^\s*scheduleActive\(\)\s*$/m, '') + s.slice(roEnd)
  fs.writeFileSync(BREAK_FILE, s)
}

/* ══════════════════ S：源码断言 ══════════════════ */
function staticChecks() {
  const raw = fs.readFileSync(CONV_PATH, 'utf8')
  const code = stripComments(raw)

  /* S1 当前轮判定不再借按钮显隐阈值 */
  const recompute = (() => {
    const i = code.indexOf('const recomputeActive = useCallback(')
    const j = code.indexOf('const scheduleActive = useCallback(', i)
    if (i < 0 || j < 0) return ''
    return code.slice(i, j)
  })()
  chk(recompute.length > 0, 'S1a 找得到 recomputeActive 函数体')
  chk(
    !/BOTTOM_THRESHOLD/.test(recompute),
    'S1b recomputeActive 不再引用 BOTTOM_THRESHOLD（按钮阈值不能当轮次判据）'
  )
  chk(/if \(stickRef\.current\) \{/.test(recompute), 'S1c 贴底态由 stickRef 判定')
  chk(
    /Number\(nodes\[nodes\.length - 1\]\.dataset\.turn\)/.test(recompute),
    'S1d 贴底时取最后一轮'
  )

  /* S2 判定线随视口高度自适应 */
  chk(/const TOC_ACTIVE_OFFSET_MAX = 96\b/.test(code), 'S2a 偏移上限 96px')
  chk(/const TOC_ACTIVE_OFFSET_RATIO = 0\.2\b/.test(code), 'S2b 偏移比例 0.2')
  chk(
    /function tocActiveOffset\(el: HTMLElement\): number \{\s*return Math\.min\(TOC_ACTIVE_OFFSET_MAX, el\.clientHeight \* TOC_ACTIVE_OFFSET_RATIO\)/.test(
      code
    ),
    'S2c tocActiveOffset = min(上限, clientHeight × 比例)'
  )
  chk(
    /const line = el\.getBoundingClientRect\(\)\.top \+ tocActiveOffset\(el\)/.test(code),
    'S2d 判定线调用 tocActiveOffset(el)，不再用常量'
  )
  const off = (h) => Math.min(96, h * 0.2)
  chk(off(1200) === 96 && off(300) === 60, 'S2e 数值：1200 高 → 96，300 高 → 60', `${off(1200)} / ${off(300)}`)

  /* S3 RO 回调里重算高亮 */
  const roStart = code.indexOf('const ro = new ResizeObserver(() => {')
  const roEnd = code.indexOf('ro.observe(el)', roStart)
  const roBody = roStart >= 0 && roEnd > roStart ? code.slice(roStart, roEnd) : ''
  chk(roBody.length > 0, 'S3a 找得到 RO 回调体')
  chk(/scheduleActive\(\)/.test(roBody), 'S3b RO 回调里调用 scheduleActive()')
  chk(
    roBody.indexOf('scheduleActive()') < roBody.indexOf('return'),
    'S3c 且写在第一处 return 之前（三条早退分支都得覆盖）'
  )

  /* S4 锚点补偿以「抓取时刻」的 scrollTop 为基准 */
  chk(
    /anchorRef = useRef<\{ id: string; offset: number; scrollTop: number \} \| null>/.test(code),
    'S4a anchorRef 类型含 scrollTop'
  )
  chk(/scrollTop: el\.scrollTop/.test(code), 'S4b captureAnchor 记下 el.scrollTop')
  const m = code.match(/writeScrollTop\(el,\s*([^)]+?)\)\s*\n\s*\}\s*\n\s*const loadEarlier/)
  chk(!!m, 'S4c 找得到 restoreAnchor 的落点表达式', m ? m[1] : '(未找到)')
  /* 落点必须是「当前 scrollTop + delta + 抓取以来的净位移」，推导见 Conversation.tsx 的 restoreAnchor。
     旧写法 `a.scrollTop + delta` 把窗口内用户滚的那段算了**两遍**（#25 引入的回归，2026-12-07 修）。 */
  chk(!!m && m[1].replace(/\s+/g, '') === 'now+delta+drift', 'S4d 落点 = now + delta + drift')
  chk(code.indexOf('const now = el.scrollTop') >= 0, 'S4e 落位处先把当前 scrollTop 读进 now（同一式子里不重复读）')
  chk(code.indexOf('const drift = now - a.scrollTop') >= 0, 'S4f drift = now − a.scrollTop（抓取以来的净位移）')
  if (m) {
    /* 数值用例：直接拿源码里那条表达式求值，不另写一份公式（否则测的是脚本不是代码）。 */
    const f = new Function('a', 'delta', 'el', 'now', 'drift', `return (${m[1]})`)
    const calc = (t0, t1, d) => f({ scrollTop: t0 }, d, { scrollTop: t1 }, t1, t1 - t0)
    const g1 = calc(100, 100, 50)
    chk(g1 === 150, 'S4g 窗口内没滚动：a=now=100, delta=50 → 150（与旧写法等价）', `实测 ${g1}`)
    const g2 = calc(100, 60, 50)
    chk(
      g2 === 70,
      'S4h 窗口内用户上滚 40：a=100, now=60, delta=50 → 70（保留用户位移；旧写法给 150）',
      `实测 ${g2}`
    )
  }

  /* S5 补段 effect 只由 win 驱动。
     不用 `[\s\S]{0,160}?` 这类跨行窗口：它能跨过任意 160 个字符，中间夹什么都算过。
     改成「精确串 + 先后顺序」，位置有歧义就用 indexOf 的第二参数从上一处往后找。 */
  const iLoadLater = code.indexOf('loadLater()')
  chk(iLoadLater >= 0, 'S5a 找得到补段 effect 里的 loadLater()')
  const iWinDeps = iLoadLater >= 0 ? code.indexOf('}, [win])', iLoadLater) : -1
  chk(iWinDeps > iLoadLater, 'S5b 补段 effect 的依赖数组原文就是 }, [win])', iWinDeps > iLoadLater ? '找到' : '找不到')
  /* 剥注释后再数 messages：注释里提到 messages 不算 */
  chk(!/}, \[win, messages\]\)/.test(code), 'S5c 剥注释后没有 [win, messages] 残留')

  /* S6 索引展开时把当前轮摆到中间；之后只在不可见时才滚。
     同样不用跨行窗口：分别断言「算」和「赋」两件事都在、且先后顺序正确，
     再补一条真正想说的话——两者之间不许出现 scrollIntoView。 */
  const iCenter = code.indexOf('const target = tocCenterTarget(list, item)')
  const iAssign = code.indexOf('list.scrollTop = target')
  chk(iCenter >= 0, 'S6a 展开首帧用 tocCenterTarget 算出目标')
  chk(iAssign >= 0, 'S6aa 展开首帧直接把目标赋给 list.scrollTop')
  chk(iCenter >= 0 && iAssign > iCenter, 'S6ab 先算后赋（顺序不能反）', `center@${iCenter} assign@${iAssign}`)
  chk(
    iCenter >= 0 && iAssign > iCenter && !code.slice(iCenter, iAssign).includes('scrollIntoView'),
    'S6ac 算与赋之间没有 scrollIntoView（首帧不是靠它）'
  )
  /* follow effect = 唯一还带 scrollIntoView 的那处（`block: 'nearest'` 语义就是「不可见才滚到最近边缘」） */
  const into = code.match(/item\.scrollIntoView\(\{ block: 'nearest' \}\)\s*\n\s*\}, \[([^\]]*)\]\)/)
  chk(!!into, 'S6b 跟随用 scrollIntoView 且找得到它的依赖数组')
  chk(
    !!into && /\bactive\b/.test(into[1]) && /\bopen\b/.test(into[1]),
    'S6c 跟随依赖含 active 与 open',
    into ? `[${into[1]}]` : ''
  )
  chk(
    (code.match(/scrollIntoView\(/g) || []).length === 1,
    'S6d 全文件只剩一处 scrollIntoView（首帧不再靠它）',
    `出现 ${(code.match(/scrollIntoView\(/g) || []).length} 次`
  )
  /* 已可见就不动：先判可见再滚，顺序不能反 */
  const follow = (() => {
    const i = code.indexOf('if (!open || !placedRef.current) return')
    const j = code.indexOf('}, [active, open])', i)
    return i >= 0 && j > i ? code.slice(i, j) : ''
  })()
  chk(follow.length > 0, 'S6e 找得到跟随 effect 的函数体')
  chk(/if \(tocItemVisible\(list, item\)\) return/.test(follow), 'S6f 已可见就直接 return（不居中、不动）')

  /* S7 指针守卫 + 收起复位 */
  chk(/if \(pointerInsideRef\.current\) return/.test(follow), 'S7a 跟随里被 pointerInsideRef.current 早退')
  chk(
    follow.indexOf('pointerInsideRef.current') < follow.indexOf('scrollIntoView('),
    'S7b 守卫写在滚之前（写在后面等于没守）'
  )
  const openEffect = (() => {
    const i = code.indexOf('if (!open) {\n      placedRef.current = false')
    const j = code.indexOf('}, [open])', i)
    return i >= 0 && j > i ? code.slice(i, j) : ''
  })()
  chk(openEffect.length > 0, 'S7c 收起时把 placedRef 复位（下次展开重新居中）')
  chk(
    /onPointerEnter=\{\(\) => \{\s*pointerInsideRef\.current = true/.test(code) &&
      /onPointerLeave=\{\(\) => \{\s*pointerInsideRef\.current = false/.test(code),
    'S7d onPointerEnter / onPointerLeave 维护 pointerInsideRef'
  )
}

/* ══════════════════ B：真行为断言（浏览器里挂真实 Conversation） ══════════════════ */
const ENTRY = `
import { createRoot } from 'react-dom/client'
import { useReducer, useEffect } from 'react'
import { Conversation } from '${path.join(SRC, 'redesign/Conversation.tsx').split(path.sep).join('/')}'
import { I18nProvider } from '${path.join(SRC, 'i18n/i18n').split(path.sep).join('/')}'
import { ToastProvider } from '${path.join(SRC, 'components/ToastProvider').split(path.sep).join('/')}'
import { ProfileProvider } from '${path.join(SRC, 'store/profile').split(path.sep).join('/')}'

let root = null
let host = null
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

window.__mount = (h) => {
  if (root) root.unmount()
  if (host) host.remove()
  host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:' + h + 'px;display:flex;flex-direction:column'
  document.body.appendChild(host)
  root = createRoot(host)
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
window.__resize = (h) => {
  host.style.height = h + 'px'
}
`

/* 页面里的场景：只量 DOM，不看源码字符串。 */
const SCENARIO = `
window.__run = async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const scroller = () => document.querySelector('.cf-msgs')
  /* 索引项按钮上没有 data-turn（产品代码没给），顺序即 tocItems 顺序；本场景没有成员交差轮，
     故「第几项」就是「第几轮」。 */
  const activeIndex = () => {
    const items = [...document.querySelectorAll('.cf-toc__item')]
    const i = items.findIndex((n) => n.classList.contains('is-active'))
    return { index: i, count: items.length, turn: i >= 0 ? i : null }
  }
  /* 锚点里带 turn 的：用户消息根节点。 */
  const anchors = () => {
    const el = scroller()
    const vTop = el.getBoundingClientRect().top
    return [...el.querySelectorAll('[data-turn]')]
      .filter((n) => /第 \\d+ 个问题/.test(n.textContent || ''))
      .map((n) => ({
        turn: Number(n.dataset.turn),
        /* 相对滚动容器视口顶的偏移 */
        off: Math.round(n.getBoundingClientRect().top - vTop)
      }))
      .sort((a, b) => a.off - b.off)
  }
  const setAnchorOff = (turn, off) => {
    const el = scroller()
    const vTop = el.getBoundingClientRect().top
    const n = [...el.querySelectorAll('[data-turn]')].find(
      (x) => Number(x.dataset.turn) === turn && /第 \\d+ 个问题/.test(x.textContent || '')
    )
    if (!n)
      throw new Error(
        '找不到第 ' + turn + ' 轮的锚点；DOM 里有的：' +
          [...el.querySelectorAll('[data-turn]')].map((x) => x.dataset.turn).join(',')
      )
    const cur = n.getBoundingClientRect().top - vTop
    el.scrollTop = el.scrollTop + cur - off
  }
  const state = () => {
    const el = scroller()
    return {
      h: Math.round(el.clientHeight),
      top: Math.round(el.scrollTop),
      scrollH: Math.round(el.scrollHeight),
      dist: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)
    }
  }
  const mk = (role, text) => ({ id: 'm' + (++mk.n), role, blocks: [{ kind: 'text', id: 'b' + mk.n, text }] })
  mk.n = 0
  const history = (turns) => {
    const out = []
    for (let i = 0; i < turns; i++) {
      out.push(mk('user', '第 ' + (i + 1) + ' 个问题：' + '说明文字 '.repeat(6)))
      out.push(mk('assistant', '第 ' + (i + 1) + ' 个回答。\\n\\n' + '这是一段比较长的正文，用来把内容撑高。'.repeat(10)))
    }
    return out
  }
  const boot = async (turns, h) => {
    window.__mount(h)
    await sleep(300)
    window.__setChat({ messages: history(turns), streaming: false })
    await sleep(400)
  }

  const out = []

  /* ── B1 判定线位置：锚点落在「视口顶 + 自适应偏移」之下即算当前轮 ── */
  await boot(20, 600)
  {
    const st = state()
    const off = Math.min(96, st.h * 0.2)
    setAnchorOff(14, off - 6)
    await sleep(200)
    const a = activeIndex()
    out.push({
      id: 'B1a',
      label: '判定线随视口高度（锚点落在 offset-6 处 → 该轮即当前轮）',
      ok: a.turn === 14,
      detail: 'clientH=' + st.h + ' 判定线≈' + Math.round(off) + ' 期望 14 实得 ' + a.turn
    })
    setAnchorOff(14, off + 6)
    await sleep(200)
    const b = activeIndex()
    out.push({
      id: 'B1b',
      label: '锚点落到判定线下方 → 高亮退回上一轮',
      ok: b.turn === 13,
      detail: '期望 13 实得 ' + b.turn
    })
  }

  /* ── B2 窗口尺寸变化后重算（旧代码这里会停在旧轮） ── */
  {
    setAnchorOff(16, 50)
    await sleep(200)
    const tall = activeIndex()
    const stTall = state()
    const offTall = Math.min(96, stTall.h * 0.2)
    window.__resize(300)
    await sleep(400)
    const short = activeIndex()
    const stShort = state()
    const offShort = Math.min(96, stShort.h * 0.2)
    out.push({
      id: 'B2',
      label: '窗口变矮后高亮跟着重算（不靠 scroll 事件）',
      ok: tall.turn !== short.turn,
      detail:
        'h ' + stTall.h + '→' + stShort.h + '，判定线 ' + Math.round(offTall) + '→' + Math.round(offShort) +
        '，高亮 ' + tall.turn + '→' + short.turn
    })
    window.__resize(600)
    await sleep(400)
  }

  /* ── B3 幂等：同一位置连算两次必须同值 ── */
  {
    setAnchorOff(17, 40)
    await sleep(150)
    const one = activeIndex()
    scroller().dispatchEvent(new Event('scroll'))
    await sleep(200)
    const two = activeIndex()
    scroller().dispatchEvent(new Event('scroll'))
    await sleep(200)
    const three = activeIndex()
    out.push({
      id: 'B3',
      label: '同一滚动位置连算三次高亮一致',
      ok: one.turn === two.turn && two.turn === three.turn && one.turn !== null,
      detail: one.turn + ' / ' + two.turn + ' / ' + three.turn
    })

    /* 索引数据本身幂等：同一批消息重渲染多次（换尺寸、再滚一下）后条目与文案必须一模一样。
       tocItems 虽是 useMemo，纯函数连调两次仍须同值——这里用「渲染两次的结果」来锁。 */
    const labels = () =>
      [...document.querySelectorAll('.cf-toc__item')].map((n) => n.textContent || '').join('|')
    const l1 = labels()
    window.__resize(560)
    await sleep(300)
    const l2 = labels()
    window.__resize(600)
    await sleep(300)
    const l3 = labels()
    out.push({
      id: 'B3b',
      label: '索引条目与文案在重渲染后不变（幂等）',
      ok: l1 === l2 && l2 === l3 && l1.length > 0,
      detail: '三次长度 ' + [l1, l2, l3].map((x) => x.length).join(' / ')
    })
  }

  /* ── B4 贴底 → 最后一轮 ── */
  {
    const el = scroller()
    el.scrollTop = el.scrollHeight
    await sleep(250)
    const a = activeIndex()
    out.push({
      id: 'B4',
      label: '贴底时高亮最后一轮',
      ok: a.turn === 19,
      detail: '期望 19 实得 ' + a.turn + '（共 ' + a.count + ' 条索引）'
    })
  }

/* ═════ 缩略条展开定位（#25）：首次展开把当前轮摆在中间，之后只在不可见时才滚 ═════ */

  /* React 的 onMouseEnter 由根节点的 mouseover 合成，直接派 mouseenter 不会触发；
     指针守卫（onPointerEnter）同理走 pointerover。这两个 helper 就是「用鼠标进面板」。 */
  const toc = () => document.querySelector('.cf-toc')
  const tocOpen = async () => {
    toc().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    await sleep(450)
    return toc().classList.contains('is-open')
  }
  const tocClose = async () => {
    toc().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    await sleep(250)
    return !toc().classList.contains('is-open')
  }
  const tocHoverPointer = async (inside) => {
    if (inside) toc().dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    else toc().dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
    await sleep(80)
  }
  /* 列表与当前轮的几何：scrollTop / 上限 / 当前轮中心在可视高度里的相对位置（0=顶 1=底）。 */
  const tocGeom = () => {
    const list = document.querySelector('.cf-toc__list')
    const item = document.querySelector('.cf-toc__item.is-active')
    if (!list || !item) return null
    const lr = list.getBoundingClientRect()
    const ir = item.getBoundingClientRect()
    const max = Math.max(0, list.scrollHeight - list.clientHeight)
    const rel = list.clientHeight > 0 ? (ir.top + ir.height / 2 - lr.top) / list.clientHeight : 0
    return { top: Math.round(list.scrollTop), max: Math.round(max), rel: +rel.toFixed(2), h: list.clientHeight, ch: list.scrollHeight }
  }
  /* 让主视图停到「第 turn 轮成为当前轮」的位置（锚点落在判定线下方 6px 处）。 */
  const makeActive = async (turn) => {
    const st = state()
    const off = Math.min(96, st.h * 0.2)
    setAnchorOff(turn, off - 6)
    await sleep(200)
    return activeIndex().turn
  }

  /* ── B5 首次展开：当前轮在中间，而不是「已可见就不动」把最早 10 条留在视野里 ── */
  {
    await boot(20, 600)
    const act = await makeActive(15)
    const opened = await tocOpen()
    const g = tocGeom()
    out.push({
      id: 'B5',
      label: '首次展开把当前轮摆在列表中间（相对位置落在中 1/3）',
      ok: opened && !!g && g.top > 0 && g.rel >= 0.33 && g.rel <= 0.67,
      detail: 'opened=' + opened + ' active=' + act + ' ' + JSON.stringify(g) + '（中 1/3 = 0.33~0.67）'
    })
    await tocClose()
  }

  /* ── B6 当前轮是最后一轮：贴底且不越界 ── */
  {
    const el = scroller()
    el.scrollTop = el.scrollHeight
    await sleep(250)
    const opened = await tocOpen()
    const g = tocGeom()
    const act = activeIndex().turn
    out.push({
      id: 'B6',
      label: '首次展开而当前轮在最后一轮 → 贴底（scrollTop === max），不越界',
      ok: opened && !!g && act === 19 && g.top === g.max && g.top <= g.max,
      detail: 'active=' + act + ' ' + JSON.stringify(g)
    })
    await tocClose()
  }

  /* ── B7 当前轮是第一轮：贴顶 0，不出现负值 ── */
  {
    const el = scroller()
    /* 分段渲染只挂最后 10 轮，先一路补到第一轮（补段是异步的，多滚几次） */
    for (let i = 0; i < 8 && activeIndex().turn !== 0; i++) {
      el.scrollTop = 0
      await sleep(300)
    }
    const opened = await tocOpen()
    const g = tocGeom()
    out.push({
      id: 'B7',
      label: '首次展开而当前轮在首条 → scrollTop 为 0（clamp 下界）',
      ok: opened && !!g && activeIndex().turn === 0 && g.top === 0,
      detail: 'active=' + activeIndex().turn + ' ' + JSON.stringify(g)
    })
    await tocClose()
  }

  /* ── B8 已可见就不动：主视图继续滚、当前轮仍在这 10 条里 → 列表 scrollTop 不变 ── */
  {
    await boot(20, 600)
    await makeActive(16)
    await tocOpen()
    const before = tocGeom()
    /* 指针离开面板（面板仍展开），再让当前轮变一次但仍落在可视区里 */
    await tocHoverPointer(false)
    await makeActive(17)
    const after = tocGeom()
    out.push({
      id: 'B8',
      label: '当前轮仍可见时不动列表（不每次抢回中间）',
      ok: !!before && !!after && before.top === after.top && after.rel >= 0 && after.rel <= 1,
      detail: 'scrollTop ' + (before && before.top) + ' → ' + (after && after.top) + '，新当前轮相对位置 ' + (after && after.rel)
    })
    await tocClose()
  }

  /* ── B9 指针停在面板上：主视图滚到当前轮完全不可见，列表也不许动 ── */
  {
    await boot(20, 600)
    await makeActive(16)
    await tocOpen()
    await tocHoverPointer(true)
    const before = tocGeom()
    const el = scroller()
    el.scrollTop = el.scrollHeight
    await sleep(300)
    const after = tocGeom()
    out.push({
      id: 'B9',
      label: '指针在面板上时不自动滚（正在点，别让列表自己跑）',
      ok: !!before && !!after && before.top === after.top && activeIndex().turn === 19,
      detail: 'scrollTop ' + (before && before.top) + ' → ' + (after && after.top) + '，active=' + activeIndex().turn
    })
    await tocHoverPointer(false)
    await tocClose()
  }

  /* ── B10 收起再展开要重新居中（placedRef 复位） ── */
  {
    await boot(20, 600)
    await makeActive(15)
    await tocOpen()
    const first = tocGeom()
    await tocClose()
    await sleep(150)
    await tocOpen()
    const second = tocGeom()
    out.push({
      id: 'B10',
      label: '收起再展开 → 重新居中（与首次同一个位置）',
      ok: !!first && !!second && first.top > 0 && second.top === first.top,
      detail: '首次 ' + (first && first.top) + ' → 再次 ' + (second && second.top)
    })
    await tocClose()
  }

  /* ── B11 条目不足一屏（≤10 条）：没有内部滚动，不动 ── */
  {
    await boot(6, 600)
    const el = scroller()
    el.scrollTop = el.scrollHeight
    await sleep(250)
    const opened = await tocOpen()
    const g = tocGeom()
    out.push({
      id: 'B11',
      label: '6 轮（不足一屏）展开 → max=0，scrollTop 保持 0',
      ok: opened && !!g && g.max === 0 && g.top === 0,
      detail: JSON.stringify(g)
    })
    await tocClose()
  }

  /* ── B12 幂等：同一状态连算两次居中，第二次算出同一个目标 ── */
  {
    await boot(20, 600)
    await makeActive(15)
    await tocOpen()
    const a = tocGeom()
    await tocClose()
    await sleep(120)
    await tocOpen()
    const b = tocGeom()
    out.push({
      id: 'B12',
      label: '居中可重算且幂等：同一状态两次算出的 scrollTop 相同',
      ok: !!a && !!b && a.top === b.top && a.top > 0,
      detail: a && b ? a.top + ' / ' + b.top : '取不到几何'
    })
    await tocClose()
  }

  return out
}
`

async function buildPage() {
  fs.mkdirSync(OUT, { recursive: true })
  /* 入口/产物一律写 dist（已被 .gitignore 忽略），不在 .deva/qa 下留临时目录 */
  const entryPath = path.join(OUT, 'entry.tsx')
  fs.writeFileSync(entryPath, ENTRY)
  const stub = {
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /\/store\/chat$/ }, () => ({ path: path.join(STREAM, 'stub-chat.js') }))
      b.onResolve({ filter: /\/store\/models$/ }, () => ({ path: path.join(STREAM, 'stub-models.js') }))
      b.onResolve({ filter: /\/store\/extensions$/ }, () => ({ path: path.join(STREAM, 'stub-extensions.js') }))
      b.onResolve({ filter: /\/features\/browser\/shared$/ }, () => ({ path: path.join(STREAM, 'stub-browser.js') }))
      /* --break：入口引的是真源码路径，这里把它换成「改回旧写法」的副本。 */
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
    `<!doctype html><html data-theme="light"><head><meta charset="utf-8">
${css}
<style>html,body{margin:0;height:100%;background:var(--bg);font-family:sans-serif}#root{height:100%}</style>
</head><body><div id="root"></div>
<script>${read(path.join(STREAM, 'deva-stub.js'))}</script>
<script>${read(path.join(OUT, 'bundle.js'))}</script>
<script>${SCENARIO}</script>
</body></html>`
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

async function behaviorChecks(page) {
  const out = await page.evaluate(() => window.__run())
  for (const r of out) chk(r.ok, `${r.id} ${r.label}`, r.detail)
  return out
}

async function main() {
  if (BREAK) {
    writeBreakCopy()
    console.log('（--break：已把源码临时改回旧写法，判据应全部变红）\n')
  }
  try {
    console.log('--- S 源码断言 ---')
    staticChecks()

    const chrome = findChrome()
    if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
    const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
    const url = 'file://' + (await buildPage()).split(path.sep).join('/')
    /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
    const browser = await launchQaBrowser(puppeteer, {
      label: 'check-conv-toc-anchor',
      executablePath: chrome,
      /* headful：高亮判定与滚动位置都是真实布局的函数，headless 的滚动条/字体度量与真机不同，
         而且 headless 里 `scrollHeight`/`clientHeight` 的取值路径不同，容易量出假通过。 */
      headless: false,
      args: ['--no-sandbox', '--disable-gpu']
    })
    try {
      const page = await browser.newPage()
      await page.setViewport({ width: 1000, height: 720, deviceScaleFactor: 1 })
      await page.goto(url, { waitUntil: 'networkidle0' })
      console.log('\n--- B 行为断言（真实 Conversation，headful）---')
      const rows = await behaviorChecks(page)
      if (!BREAK) {
        /* 留一张「展开且当前轮在中间」的图：这是 #25 修的那件事，判据是数字，图给人看。 */
        await page.evaluate(() => {
          document.querySelector('.cf-toc')?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
        })
        await new Promise((r) => setTimeout(r, 500))
        await page.screenshot({ path: path.join(OUT, 'toc-open-centered.png') })
        await page.evaluate(() => {
          const list = document.querySelector('.cf-toc__list')
          const item = document.querySelector('.cf-toc__item.is-active')
          return list && item ? { top: Math.round(list.scrollTop), max: Math.round(list.scrollHeight - list.clientHeight) } : null
        })
        console.log('  截图：' + path.join(OUT, 'toc-open-centered.png'))
        if (rows.some((r) => r.id === 'B5')) console.log('  截图：' + path.join(OUT, 'toc-offset.png'))
      }
    } finally {
      await browser.close()
    }
  } finally {
    if (BREAK && fs.existsSync(BREAK_FILE)) fs.rmSync(BREAK_FILE)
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
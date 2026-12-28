/*
 * 会话流式滚动「跳动」—— 判据。
 *
 * 两个缺陷各自独立，都在 `redesign/Conversation.tsx`：
 *
 * ① **上滚一点点就被判成「回到底部」→ 每个流式 chunk 把视口拽回去**
 *    `onScroll` 里恢复跟随的条件曾写成 `dist <= 8`。上滚 4px（触摸板/惯性尾段的常见单步位移）
 *    落在 8px 内 → `stickRef` 被当场置回 true → 下一个 chunk 的贴底副作用把位置拽回底部。
 *    实测（本次修复前）：`dist` 轨迹 `0,4,0,4,…`，1 秒内来回 26 次。
 *    现写法：**位置 + 方向双条件** —— `isTail && !movingUp && resumeNearBottom(el)`，
 *    方向取自前后 `scrollTop` 之差，且**排除「内容变矮导致的夹小」**（{@link lastHeightMap}：
 *    `scrollHeight` 也小了的「变小」不是用户意图，Deva-25 实测收起工作过程块时 `scrollTop`
 *    14361 → 13606 而高度只降 34px，旧判据直接断开跟随）。
 *    容差分两档：`AT_BOTTOM_EPS = 0.5` 判**程序性**贴底（落位精确到底，实测残差 0.14px）；
 *    `RESUME_EPS = 12` 判**人手滚**回到底（真机停在 3~8px 外，0.5 判不中 → 脱离后永远回不来）。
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
 * ## 鼠标滚轮的真实量级（B9 / B10）
 *
 * 上面 ① 的窗口不是「触摸板才有」。真滚轮一档 100px（Windows 默认 3 行）在 Chrome 上
 * 是**分帧动画**：实测 11 帧、约 166ms、首帧位移只有 **1.71px**，中段峰值 16px。
 * 贴底判据看的是那一帧的距底差，所以「上滚一点点」在鼠标上同样存在 —— 只要首帧位移
 * 落进阈值，下来的那一拍 chunk 就把视口拽回底部（实测 `scrollTop` 1582 → 2048，一次 +466px）。
 *
 * 因此 B9 / B10 不回放 CDP `mouse.wheel` 的「一次到底 100px」，而是**回放实测的逐帧曲线**
 * （`window.__NOTCH_100`）并在首帧之后塞一拍 chunk。这样旧写法（`dist <= 8`）必红，
 * 而一次性到底的 100px 在两版上都是绿的 —— 那个量级测不出这个故障。
 *
 * ## 已知残留（故意不断言）
 *
 * 无。曾经的残留——「细档（1 行 ≈ 33px 一格，首帧 0.57px）下 `AT_BOTTOM_EPS = 1` 也会重新武装，
 * 13ms 后那一拍 chunk 把 `scrollTop` 从 1582 拽到 2048」——已由方向判据 + 0.5 容差关上，
 * 由 **B11** 钉住。
 *
 * ## 方向判据的风险面：回到底部必须还能恢复跟随
 *
 * 恢复跟随改成「位置 + 方向」后，唯一可能被改坏的是「用户自己回到最新」这条路：
 * 如果加方向后回不去，等于把 bug 换成「永远回不到最新」，比原 bug 更糟。三条入口各有用例：
 *   B3  程序/用户滚回底部（逐段下滚，只有 scroll 事件）
 *   B12 拖滚动条到最底（无 wheel / touch / key，只有 scroll 事件；详见下）
 *   键盘 `Ctrl+End` / `PageDown` 到底 —— 走的是浏览器自身滚动，同样只有 scroll 事件，
 *   与 B12 同一条路径（另在真机探针里验过，见回报）
 *
 * ## 反向验证（`--break=<名>`）
 * 把源码临时改成旧写法（只在内存副本 `Conversation.__break.tsx` 里改，不动仓库文件），看判据是否真能变红。
 * 每条注入带**预期红清单**（`BREAK_WANT`），该红没红 = 注入没打中；预期外的红 = EXTRA 判失败。
 *
 *   --break=no-clamp          落点不 clamp（`target = base - (thenDoc - nowDoc)`）→ 只红 **S7**
 *   --break=anchor-temp-node  锚点直接用节点本身、不回退消息根 → 红 **B21**（临时节点卸载那一拍）
 *   --break=no-reconcile      reconcileScroll 直接 return（RO / 收缩两条路都不补）→ 红 **B7**（补段落位）与
 *                             **B15**（回合结束把视野上方的预览卸载掉，脱离跟随的 RO 分支不补 → 读者那一行被顶走）
 *
 * **`no-clamp` 为什么只红静态断言 S7、行为断言测不到**：`writeScrollTop` 就是 `el.scrollTop = top`，
 * 浏览器自己会把越界值夹到 `[0, scrollHeight - clientHeight]`；去掉 clamp 之后算出的负数落点与
 * 「算对了但被夹到 0」在 DOM 上读到的是同一个 `scrollTop`，行为层没有可观测差异（B17 / B18 因此都不红，
 * B18 还额外把「落在 [0,max] 内」当断言，两边都满足）。所以 clamp 只能由 S7 盯源码，别为它硬造行为用例。
 *
 * **`anchor-temp-node` 打在 B21 上**：B15 / B20 的锚点落在消息根（`.msg__text` / `.cf-msg`）上，
 * 探针实测（`elementsFromPoint` 命中 `.cf-msg` / 预览行），跟临时节点无关；临时节点那一拍由 B21 单独钉
 * （B21 的锚点是 `.msg__process-preview` 里的行，回合结束该预览被卸载）。
 *
 * 用法：
 *   node .deva/qa/check-conv-stream-follow.cjs                     # 正常
 *   node .deva/qa/check-conv-stream-follow.cjs --break=no-clamp
 *   node .deva/qa/check-conv-stream-follow.cjs --break=anchor-temp-node
 *   node .deva/qa/check-conv-stream-follow.cjs --break=no-reconcile
 *   node .deva/qa/check-conv-stream-follow.cjs --break             # 旧写法（多条一起回退）
 * 产物：.deva/qa/dist/conv-stream-follow/{page.html,bundle.js}
 * 退出码：0 全通过（反向 = 该红的红了且无 EXTRA）；1 有失败 / 反向没打中 / 有 EXTRA。
 */
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const CONV = path.join(SRC, 'redesign/Conversation.tsx')
const CONVMSG = path.join(SRC, 'redesign/ConvMessage.tsx')
const OUT = path.join(QA, 'dist', 'conv-stream-follow')
const STREAM = path.join(QA, 'stream-scroll')
const BREAK_ARG = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAK = process.argv.includes('--break') || !!BREAK_ARG
const BREAK_NAME = BREAK_ARG || 'all'
if (BREAK_ARG && !['no-clamp', 'anchor-temp-node', 'no-reconcile', 'all'].includes(BREAK_ARG))
  throw new Error('未知的 --break 名：' + BREAK_ARG)
/**
 * 每条注入的**预期红清单**（`--break` 模式下逐条核）：该红没红 = 注入没打中；预期外的红 = EXTRA。
 * 两者都判失败（见 main 的收尾）。`no-clamp` 只红静态 S7 的理由见文件头注释。
 */
const BREAK_WANT = {
  'no-clamp': ['S7'],
  'anchor-temp-node': ['B21'],
  'no-reconcile': ['B7', 'B15'],
  /* 旧 `--break`（不带名）：多条一起回退（贴底容差 8px / 只看位置 / 无 clamp / 预览不卸载），按实测红项列。 */
  all: ['S7', 'B1', 'B6', 'B9', 'B10', 'B11', 'B15', 'B21']
}
const { stripComments } = require(path.join(QA, 'lib', 'strip-comments.cjs'))

/** `--break` 时指向「改回旧写法」的副本。 */
const BREAK_FILE = path.join(SRC, 'redesign', 'Conversation.__break.tsx')
/** `--break` 时「回合结束就收回撑住的高度」的旧写法副本（不看读者在不在底部）。 */
const BREAK_MSG_FILE = path.join(SRC, 'redesign', 'ConvMessage.__break.tsx')
/** ConvMessage 的旧写法副本只给旧 `--break`（不带名 = all）用；命名注入只改锚点那一条，别连带把预览留到回合结束后。 */
const BREAK_MSG = BREAK && BREAK_NAME === 'all'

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
  const all = [
    /* ① 贴底容差回到 8px（隐患本体） */
    [
      'return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_EPS',
      'return el.scrollHeight - el.scrollTop - el.clientHeight <= 8'
    ],
    /* ② 恢复跟随退回「只看位置」（没有方向条件） */
    [
      'const atBot = isTail && !movingUp && resumeNearBottom(el)',
      'const atBot = isTail && resumeNearBottom(el)'
    ],
    /* ②b 方向判断退回「只看 scrollTop 变小」，等于把内容变矮当用户上滚 */
    ['const movingUp = top < prevTop - 0.01 && !shrunk', 'const movingUp = top < prevTop - 0.01'],
    /* ③ 落位公式回到「无 clamp」：删除 clamp 后锚点被复用/挪位时 target 可为负，B17 / B18 应红 */
    [
      'const target = Math.max(0, Math.min(base - (thenDoc - nowDoc), max))',
      'const target = base - (thenDoc - nowDoc)'
    ]
  ]
  const named = {
    /* #221 新增的三条定向注入（旧 --break 不带名 = all） */
    'no-clamp': [
      [
        'const target = Math.max(0, Math.min(base - (thenDoc - nowDoc), max))',
        'const target = base - (thenDoc - nowDoc)'
      ]
    ],
    /* 旧行为：锚点身份就是那个节点本身，不校验它还在不在、还属于同一条消息根。
       临时节点（当前步骤预览等）在回合结束被卸载后，docPosOf 读到的是一张全零的包围盒，
       补出来的位移是错的 —— B21 必须因此变红。 */
    'anchor-temp-node': [
      [
        'if (a.node && a.node.isConnected && (!rootNow || rootNow.contains(a.node))) {',
        'if (a.node) {'
      ]
    ],
    'no-reconcile': [
      [
        'function reconcileScroll(el: HTMLDivElement, preferCurrent = false): void {',
        'function reconcileScroll(el: HTMLDivElement, preferCurrent = false): void {\n  if (true) return'
      ]
    ]
  }
  const subs = BREAK_NAME === 'all' ? all : named[BREAK_NAME]
  for (const [from, to] of subs) {
    if (!src.includes(from)) throw new Error('反向验证找不到目标串：' + from.slice(0, 40))
    src = src.split(from).join(to)
  }
  fs.writeFileSync(BREAK_FILE, src, 'utf8')
}

/**
 * `--break` 的 ③：把 ConvMessage 的「回合结束时按读者位置决定能不能收回」改回旧写法
 * （回合一结束就收回撑住的高度，不看读者在不在底部）—— B13 / B14 应因此变红。
 */
function writeBreakMsgCopy() {
  const src0 = fs.readFileSync(CONVMSG, 'utf8')
  /* 旧锚点 `const canCollapse = !latest || following` 已被 eb18dccf 删掉；现等价锚点是「回合结束后
     仍把当前步骤预览挂出来」（旧行为：回合一结束就收回撑住的高度，不看读者在不在底部）。 */
  const from = 'const current = split && active ? currentSteps(msg.blocks) : []'
  const to = 'const current = split ? currentSteps(msg.blocks) : []'
  if (!src0.includes(from)) throw new Error('反向验证找不到目标串：' + from)
  fs.writeFileSync(BREAK_MSG_FILE, src0.split(from).join(to), 'utf8')
}

/* ══════════════════ S 源码断言 ══════════════════ */

function staticChecks() {
  const raw = fs.readFileSync(BREAK ? BREAK_FILE : CONV, 'utf8')
  const code = stripComments(raw)

  chk(/const AT_BOTTOM_EPS = 0\.5\b/.test(code) || BREAK, 'S1 贴底容差为 0.5px（挡住 0.57px 的细档首帧，又容得下 0.14px 取整误差）')
  chk(code.includes('return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_EPS') || BREAK,
    'S2 贴底判据集中在 atBottomOf()，容差走 AT_BOTTOM_EPS')
  /* onScroll 里「人回到底」必须走 resumeNearBottom（宽容差），而不是 atBottomOf（0.5 只给程序性贴底）。
     两个尺度分开是 Deva-25 的结论：人手滚停在 3~8px 外，0.5 一律判不中 → 脱离后永远回不来。 */
  const iScroll = code.indexOf('const onScroll = ')
  const iResume = Math.max(
    code.indexOf('const atBot = isTail && !movingUp && resumeNearBottom(el)', iScroll),
    code.indexOf('const atBot = isTail && resumeNearBottom(el)', iScroll)
  )
  chk(iScroll > 0 && iResume > iScroll, 'S3 onScroll 用 resumeNearBottom(el) 判「人回到底」（与程序性贴底分开）')
  /* 恢复跟随必须是双条件：位置 + 方向。方向由前后 scrollTop 差算出（拖滚动条也会触发 scroll），
     且比较容差是 0.01 而不是 1 —— 1px 的宽限会把 0.57px 的细档首帧漏成「没在往上」 */
  const iMovingUp = code.indexOf('const movingUp = top < prevTop - 0.01 && !shrunk', iScroll)
  const iDouble = code.indexOf('const atBot = isTail && !movingUp && resumeNearBottom(el)', iScroll)
  chk(iScroll > 0 && iMovingUp > iScroll && iDouble > iMovingUp || BREAK,
    'S10 恢复跟随 = 位置够近 且 不是向上（方向 = scrollTop 变小 且 内容没变矮，容差 0.01）')
  /* S11：宽松容差必须落在 8~16，且只在 resumeNearBottom 里；atBottomOf 仍是 0.5（S1 已盯） */
  const mEps = code.match(/const RESUME_EPS = (\d+)/)
  const nEps = mEps ? Number(mEps[1]) : NaN
  chk(nEps >= 8 && nEps <= 16 || BREAK, 'S11 RESUME_EPS 落在 8~16（真机贴底观感偏差 3~8px 之上）', 'RESUME_EPS=' + nEps)
  /* S12：内容变矮 → scrollTop 变小 不算上滚（shrunk 由上一次 scroll 时的高度算出） */
  chk(
    code.includes('const shrunk = el.scrollHeight < lastHeightOf(el) - 0.5') &&
      code.includes('lastHeightOf(el, el.scrollHeight)') || BREAK,
    'S12 方向判断排除「内容变矮导致的夹小」（对比上次 scroll 时的 scrollHeight）'
  )
  /* 反向：源码里不许再出现「<= 8 / <= STICK_RESUME_PX」这类把上滚当贴底的写法 */
  chk(!code.includes('STICK_RESUME_PX'), 'S4 已无 STICK_RESUME_PX（8px 口径彻底移除）')
  chk(!/dist <= [2-9]/.test(code), 'S5 没有把「几像素内」当成贴底的写法')

  /*
   * 视野锚点（restoreVisual）：量「锚点在内容坐标系里挪了多少」，落点 = 变化前 scrollTop 减去这个量。
   *
   * 为什么不用「相对视口偏移 delta」：内容变矮到滚动余量不够时，浏览器会在布局那一刻把 scrollTop 夹到新上限，
   * 画面自己就滑了一截；相对视口的位移把夹位量和收缩量加在一起，分不开，真机实测把 200px 的收缩补成 290px。
   * 内容坐标系里夹位不影响锚点位置，量到的才是纯粹的内容位移。
   */
  const iVis = code.indexOf('function reconcileScroll(')
  const visCode = iVis > 0 ? code.slice(iVis, code.indexOf('\n}\n', iVis)) : ''
  chk(iVis > 0 && visCode.includes('docPosOf(el, a.node)'), 'S6 视野锚点按内容坐标系量位移（不受浏览器夹位干扰）')
  chk(
    visCode.includes('Math.max(0, Math.min(base - (thenDoc - nowDoc), max))'),
    'S7 落点 = 变化前的 scrollTop 减去「锚点在上方挪了多少」，并 clamp 到 [0, max]'
  )
  chk(
    !visCode.includes('now + delta') && !visCode.includes('drift'),
    'S8 视野锚点不再用「相对视口 delta + drift」那套（夹位量会在里面重复计算）'
  )
  chk(visCode.includes('a.scrollTop = el.scrollTop'), 'S9 落位后同步基线，保证 RO 与 scroll 两条路径各调一次也幂等')
  /* 补段与视野锚点现在共用同一套 reconcileScroll：不再有第二份 scrollTop 公式（S9b 按 #221 新语义重写）。 */
  chk(
    code.includes('const restoreAnchor = (el: HTMLDivElement): void => reconcileScroll(el, true)') &&
      !code.includes('now + delta + drift'),
    'S9b 补段落位与视野锚点共用 reconcileScroll，不再有第二套 scrollTop 公式'
  )

  /* S13：回合结束时不再往消息里写内联 min-height 撑高（那块空白就是 #200 的整片空白）；
     视野改由对话区按内容位移补 scrollTop 保住（`restoreVisual`），行为判据见
     `.deva/qa/repro-conv-hold-blank.cjs` 的 C1/C2。 */
  const msgCode = stripComments(fs.readFileSync(CONVMSG, 'utf8'))
  chk(
    !msgCode.includes('style.minHeight') &&
      stripComments(fs.readFileSync(CONV, 'utf8')).includes('function reconcileScroll(el: HTMLDivElement') ||
      BREAK,
    'S13 消息不再写内联 min-height 撑高，视野改由对话区按位移补 scrollTop'
  )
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
/*
 * ── 真滚轮的逐帧位移曲线 ──
 *
 * 鼠标**一档 100px** 在 Chrome 上不是一次跳过去的，而是被浏览器做成分帧动画：
 * 实测（本机 Windows，user32 mouse_event 打真实 Chrome 窗口，逐帧差分 scrollTop）
 * 共 11 帧、约 166ms、首帧只有 **1.71px**，中段峰值 16px。
 * 判据里回放这条曲线，因为「上滚一点点被当成回到底部」的那个窗口，**整个都在这几帧里**：
 * 一次到底的 100px（CDP mouse.wheel 就是这种）永远跨不过阈值，测不出这个故障。
 */
window.__NOTCH_100 = [1.71, 5.15, 8.57, 12, 14.28, 16, 12.29, 12, 9.14, 5.15, 1.71]
window.__notchCurve = (px) => window.__NOTCH_100.map((d) => d * (px / 100))
/**
 * 回放「用户滚一格」：先派真 wheel 事件（组件靠它 detach），再按实测曲线逐帧位移，
 * 并在**第 1 帧之后**塞一拍 chunk —— 真实流式就是在这个窗口里到达的。
 *
 * 位移必须相对当前值减（浏览器动画本来就是相对应用 delta）。写成绝对位置的话，
 * 被打回底部之后下一帧又被拉回原位，恰好把这个故障盖掉。
 */
window.__replayNotch = async (px, opt) => {
  const o = opt || {}
  const el = scroller()
  if (o.reset !== false) {
    el.scrollTop = el.scrollHeight
    await sleep(50)
  }
  window.dispatchEvent(new WheelEvent('wheel', { deltaY: -px, bubbles: true }))
  const curve = window.__notchCurve(px)
  const dists = []
  const tops = []
  const at = () => +(el.scrollHeight - el.scrollTop - el.clientHeight).toFixed(2)
  for (let i = 0; i < curve.length; i++) {
    el.scrollTop = el.scrollTop - curve[i]
    await new Promise((r) => requestAnimationFrame(r))
    dists.push(at())
    tops.push(+el.scrollTop.toFixed(2))
    if (i === 0 && o.tick !== false) await window.__tick(9000 + i, 4)
  }
  await sleep(60)
  dists.push(at())
  tops.push(+el.scrollTop.toFixed(2))
  /* tops 是判别「被拽回」的硬证据：用户正在往上滚，scrollTop 只该减小；
     任何一次 +几像素的**跳回底部**都只可能来自「恢复跟随 → 补写贴底」。 */
  return { dists, tops, btn: !!jumpBtn() }
}

window.__btn = () => !!jumpBtn()
/** 末条消息内容盒的内联 min-height（撑住的高度，空串=没撑）。 */
window.__mh = () => {
  const all = [...document.querySelectorAll('.msg__content')]
  const el = all[all.length - 1]
  return el ? el.style.minHeight : ''
}
/** 给末条助手消息挂一张未作答的问答卡（NO_HOLD：进行中不撑高度）。 */
const tool = (i, status) => ({
  kind: 'tool',
  id: 't' + i,
  name: 'read_file',
  args: { path: 'E:/deva/x' + i + '.ts', limit: 40 },
  status,
  summary: 'src/x' + i + '.ts'
})
/**
 * 「并行跑着 5 个工具 → 收成 1 行 + 正文 → 挂一张未作答的问答卡」的整轮，最后返回位置。
 * 这一串正是 #25 的现场：进行中折叠条下露着当前步骤（占高度），等你作答的卡出现后 NO_HOLD 把撑住的
 * 高度放掉，回合结束当前步骤一撤、内容变矮。
 */
window.__bootAsk = async () => {
  window.__mountConv()
  await sleep(250)
  msgs = history(20, 4)
  streamed = ''
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(300)
  const el = scroller()
  el.scrollTop = el.scrollHeight
  await sleep(200)
  msgs.push(mk('user', '现在请处理这些文件'))
  msgs.push({ id: 'm' + ++seq, role: 'assistant', blocks: [0, 1, 2, 3, 4].map((i) => tool(i, 'running')) })
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(120)
  const last = msgs[msgs.length - 1]
  msgs[msgs.length - 1] = {
    ...last,
    blocks: [
      ...last.blocks.map((b) => ({ ...b, status: 'ok' })),
      { kind: 'text', id: 'bx', text: '第 0 段：' + '流式正文内容。'.repeat(4) }
    ]
  }
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(60)
  return window.__ask()
}
window.__ask = async () => {
  const last = msgs[msgs.length - 1]
  const ask = {
    kind: 'ask',
    id: 'ask1',
    questions: [{ question: '按哪个方案改？', options: [{ label: '方案 A' }, { label: '方案 B' }] }]
  }
  msgs[msgs.length - 1] = { ...last, blocks: [...last.blocks, ask] }
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(120)
  return pos()
}
/** 模拟 done 事件：收敛未决卡（问答卡落已答）、记本轮耗时、streaming 置 false。 */
window.__endTurn = async () => {
  const last = msgs[msgs.length - 1]
  const blocks = last.blocks.map((b) => (b.kind === 'ask' && !b.answers ? { ...b, answers: [] } : b))
  msgs[msgs.length - 1] = { ...last, blocks, durationMs: 612000 }
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(0)
  return pos()
}
/** 再来一轮（检查跟随是否已恢复）：追加 user + 流式助手。 */
window.__newTurn = async (i) => {
  msgs.push(mk('user', '再来一轮 ' + i))
  msgs.push({ id: 'm' + ++seq, role: 'assistant', blocks: [{ kind: 'text', id: 'bn' + i, text: '新一轮正文。'.repeat(30) }] })
  streamed = ''
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(80)
  return pos()
}
window.__top = (v) => { scroller().scrollTop = v }
/** #221 B18：删掉最前面 n 条消息（锚点所在的消息被删 → 不得抛错、不得跳到 [0,max] 之外）。 */
window.__dropFirst = (n) => {
  msgs = msgs.slice(n)
  window.__setChat({ messages: msgs.slice(), streaming: false })
}
/** #221 B19：同一份内容连发两次渲染（两次 reconcileScroll），用来验幂等。 */
window.__rerenderSame = () => {
  window.__setChat({ messages: msgs.slice(), streaming: false })
  return new Promise((r) => requestAnimationFrame(() => { window.__setChat({ messages: msgs.slice(), streaming: false }); r(true) }))
}
window.__toBottom = () => { const el = scroller(); el.scrollTop = el.scrollHeight }
/* 「拖滚动条」的等价模型：逐段改 scrollTop，**不派 wheel / touch / key**，
   产生的只有 scroll 事件 —— 与真拖滚动条在事件层面完全一致（真机拖拽另在探针里验过）。 */
window.__stepDownToBottom = async (step) => {
  const el = scroller()
  let guard = 0
  while (el.scrollHeight - el.scrollTop - el.clientHeight > 0 && guard++ < 200) {
    el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + (step || 60))
    await new Promise((r) => requestAnimationFrame(r))
  }
  return pos()
}
window.__sh = () => scroller().scrollHeight
/*
 * ── #221 B21 / B15(b) 共用的夹具 ──
 *
 * 流式末条 = 5 个还在跑的工具（折叠条下露着「当前步骤」预览，最多 5 行）+ 长正文。
 * 那行预览（.msg__process-preview）正是**回合结束就卸载的临时节点**（active 转 false 后 currentSteps 为空），
 * 它塌掉时在正文**上方** —— 正文那一行会被整段顶上去，必须由 reconcileScroll 补回来。
 *   B21 把锚点落在预览自己身上（临时节点卸载那一拍：不得按失效锚点算位移）；
 *   B15(b) 把锚点落在它下方的正文上（视野上方收缩那一拍：正文相对视口顶不得位移）。
 */
const lastMsgEl = () => [...document.querySelectorAll('.cf-msg')].pop()
window.__bootTempAnchor = async () => {
  window.__mountConv(900, 620)
  await sleep(250)
  msgs = history(20, 4)
  streamed = ''
  window.__setChat({ messages: msgs.slice(), streaming: false })
  await sleep(300)
  const el = scroller()
  el.scrollTop = el.scrollHeight
  await sleep(200)
  msgs.push(mk('user', '现在请处理这些文件'))
  msgs.push({
    id: 'm' + ++seq,
    role: 'assistant',
    blocks: [0, 1, 2, 3, 4].map((i) => tool(i, 'running')).concat([
      { kind: 'text', id: 'bx', text: '第 0 段：' + '流式正文内容。'.repeat(220) }
    ])
  })
  window.__setChat({ messages: msgs.slice(), streaming: true })
  await sleep(150)
  return pos()
}
/**
 * 把末条消息里 sel 命中的元素挪到视口顶（+2px 正是 topElementOf 的采样点），
 * 让 onScroll 里的 captureVisual 把它当成锚点。返回命中的是哪个元素（用来证明用例没空转）。
 */
window.__anchorOn = async (sel) => {
  const el = scroller()
  const last = lastMsgEl()
  const target = last && last.querySelector(sel)
  if (!el || !target) return null
  const box = el.getBoundingClientRect()
  const doc = target.getBoundingClientRect().top - box.top + el.scrollTop
  el.scrollTop = Math.max(0, doc - 2)
  await sleep(160)
  const list = document.elementsFromPoint(box.left + el.clientWidth / 2, box.top + 2)
  const hit = list.find((n) => n !== el && el.contains(n) && !['sticky', 'fixed'].includes(getComputedStyle(n).position))
  const cls = hit ? (typeof hit.className === 'string' ? hit.className : hit.tagName) : null
  return {
    top: el.scrollTop,
    hit: cls,
    hitInSel: !!(hit && target.contains(hit)),
    hitInRoot: !!(hit && hit.closest('[data-msg-id]'))
  }
}
/** 末条消息正文容器相对视口顶的偏移：读者那一行在屏幕上的位置（不受内容坐标系变化影响）。 */
window.__textOffset = () => {
  const el = scroller()
  const last = lastMsgEl()
  const t = last && last.querySelector('.msg__text')
  if (!el || !t) return null
  return +(t.getBoundingClientRect().top - el.getBoundingClientRect().top).toFixed(1)
}
/** 末条消息里某个选择器命中的元素是否还在（卸载了就 false）。 */
window.__hasInLast = (sel) => {
  const last = lastMsgEl()
  return !!(last && last.querySelector(sel))
}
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

  /* ── B9 鼠标滚轮一档（100px，按实测的分帧动画回放）：不得被拽回底部 ──
     为什么必须按帧回放：真滚轮一档 100px 是浏览器分帧动画，首帧位移只有 1.71px。
     贴底判据看的是**那一帧的距底差**，所以故障窗口整个落在动画头两帧。
     一次性到底的 100px（CDP mouse.wheel）跨不过阈值，两个版本都「通过」，没有鉴别力。 */
  {
    await boot(20, 4, 900, 620)
    await aim()
    const r = await page.evaluate(() => window.__replayNotch(100, { tick: true }))
    const d = r.dists
    const drops = d.slice(1).map((x, i) => x - d[i]).filter((x) => x < -1)
    const grew = d[d.length - 1] - d[0]
    put({
      id: 'B9',
      label: '鼠标滚轮上滚一档（100px，真实分帧动画）后继续流式：dist 只涨不跌',
      ok: drops.length === 0 && grew > 90,
      detail: `逐帧 dist ${d.join(',')}；共涨 ${round(grew)}px（应 >90），回退帧 ${drops.length} 个（应 0）；一档后距底 131px 未过 200px 提示线，按钮不出现是对的（见 B8）`
    })
  }

  /* ── B10 连续 5 档 × 100px：每一档都不得被打回，累计应涨 500px 上下 ── */
  {
    await boot(20, 4, 900, 620)
    await aim()
    const all = []
    let btn = false
    for (let k = 0; k < 5; k++) {
      const r = await page.evaluate((reset) => window.__replayNotch(100, { tick: true, reset }), k === 0)
      all.push(...r.dists)
      btn = r.btn
    }
    const drops = all.slice(1).map((x, i) => x - all[i]).filter((x) => x < -1)
    const grew = all[all.length - 1] - all[0]
    put({
      id: 'B10',
      label: '鼠标连续上滚 5 档（每档 100px）后仍在流式：累计 dist 只涨不跌、按钮出现',
      ok: drops.length === 0 && grew > 450 && btn,
      detail: `逐帧 dist 首/末 ${all[0]}→${all[all.length - 1]}，共涨 ${round(grew)}px（应 >450），回退帧 ${drops.length} 个（应 0），按钮=${btn}`
    })
  }

  /* ── B11 细档（1 行 ≈ 33px 一格）连滚 3 档：首帧只有 0.57px，旧写法必被拽回 ──
     这是「位置判据单独用」的残留窗口：0.57px 落在 1px 容差内，13ms 后那一拍 chunk
     把 scrollTop 从 1582 拽到 2048。方向判据 + 0.5 容差后必须 0 次回退。 */
  {
    await boot(20, 4, 900, 620)
    await aim()
    const all = []
    const tops = []
    let btn = false
    for (let k = 0; k < 5; k++) {
      const r = await page.evaluate((reset) => window.__replayNotch(33, { tick: true, reset }), k === 0)
      all.push(...r.dists)
      tops.push(...r.tops)
      btn = r.btn
    }
    /* 细档的 dist 判据不够灵敏：拽回只把这一拍的 0.57px + 内容增量一起吃掉，dist 曲线看不出来。
       硬证据是 scrollTop 有没**往上跳回** —— 用户正在上滚，scrollTop 只该减小。 */
    const jumps = tops.slice(1).map((x, i) => x - tops[i]).filter((d) => d > 2)
    const grew = all[all.length - 1] - all[0]
    put({
      id: 'B11',
      label: '细档上滚 5 格（每格 33px，首帧 0.57px）后仍在流式：不被拽回（scrollTop 不得跳回）',
      ok: jumps.length === 0 && grew > 150,
      detail: `共涨 ${round(grew)}px（应 >150），拽回跳变 ${jumps.length} 次（应 0，跳回量 ${jumps.map(round).join('/') || '无'}），按钮=${btn}`
    })
  }

  /* ── B12 拖滚动条到最底必须能恢复跟随（加方向判据后的主要风险面）──
     拖滚动条不走 wheel / touch / key，但一定产生 scroll 事件，方向照样算得出来。
     若这条坏了，等于把「输出时跳」换成「永远回不到最新」，比原 bug 更糟。 */
  {
    await boot(20, 4, 900, 620)
    await aim()
    await wheel(-300)
    await sleep(120)
    const detached = await st()
    /* 只改 scrollTop、不派任何输入事件 —— 与拖滚动条到底事件层面等价 */
    const bottom = await page.evaluate(() => window.__stepDownToBottom(60))
    await sleep(120)
    /* 恢复跟随后继续流式：每拍都应贴底 */
    const dists = []
    for (let k = 0; k < 6; k++) {
      await sleep(20)
      await tick(k, 4)
      dists.push((await st()).dist)
    }
    await sleep(60)
    const end = await st()
    put({
      id: 'B12',
      label: '拖滚动条到最底（只有 scroll 事件、无 wheel/key）恢复自动跟随',
      ok: detached.dist > 250 && round(bottom.dist) <= 1 && dists.every((d) => d <= 1) && end.dist <= 1,
      detail: `脱离后 dist=${detached.dist}，滚到底 dist=${round(bottom.dist)}，之后 6 拍流式 dist=${dists.map(round).join(',')}`
    })
  }

  /* ── B13 上滚后回合结束：视口不得被「内容变矮的夹位」拽到更早的内容上（#25）──
     回合结束时末条消息会变矮（等你作答的问答卡收敛成已答、撑住的空白收回）。读者在上方不远处时，
     浏览器把 scrollTop 夹到新的最大值 —— 视口一次性上跳（实测旧写法上跳 101px，看到的是上一轮内容）。
     硬证据同 B11：scrollTop 只该因用户滚动而变化，回合结束不该让它变小。 */
  {
    await aim()
    await page.evaluate(() => window.__bootAsk())
    await sleep(80)
    await wheel(-60)
    await sleep(120)
    const detached = await st()
    const shBefore = await page.evaluate(() => window.__sh())
    await page.evaluate(() => window.__endTurn())
    await sleep(420)
    const after = await st()
    const shAfter = await page.evaluate(() => window.__sh())
    /* ── B13 上滚 60px 后回合结束（问答卡收敛、末条消息变矮）──
       旧判据是「scrollTop 位移必须为 0」，靠的是消息把峰值高度撑成 `min-height`（#200 的整片空白就是它）。
       撑高去掉后，这里的收缩全部发生在视野底边之内（读者距底 60px，收缩 89px），内容总高不够，
       浏览器必然把位置夹到新的底部：位移 = 「收缩量 - 距底余量」，物理上不可能为 0。
       所以判据改成守住这条下限：不得比不可避免的夹位更糟（不许被额外拽到底、也不许把内容推到更早处）。 */
    const chBefore = shBefore - detached.top - detached.dist
    const clampMost = Math.max(0, detached.top - (shAfter - chBefore))
    const shift = detached.top - after.top
    put({
      id: 'B13',
      label: '上滚 60px 后回合结束（问答卡收敛、末条消息变矮）：视口不得被拽到更早的内容',
      ok: shift >= -2 && shift <= clampMost + 2,
      detail: `脱离时 top=${round(detached.top)}（sh=${shBefore}，dist=${round(detached.dist)}），回合结束后 top=${round(after.top)}（sh=${shAfter}）；位移 ${round(shift)}px（应落在 0~${round(clampMost)}px：收缩 ${shBefore - shAfter}px 超出余量 ${round(detached.dist)}px 的那部分无法避免）`
    })

    /* ── B14 回到底部后：多余的撑高不能留着，跟随也要恢复 ──
       B13 那一拍留下的临时高度到这里必须收干净，且这之后的新内容照常跟随。 */
    await page.evaluate(() => window.__toBottom())
    await sleep(600)
    const back = await st()
    const shBack = await page.evaluate(() => window.__sh())
    const mhBack = await page.evaluate(() => window.__mh())
    const t = await page.evaluate(() => window.__newTurn(1))
    put({
      id: 'B14',
      label: '回到底部后不留多余高度，随后新内容照常跟随',
      ok: shBefore - shBack > 60 && mhBack === '' && t.dist <= 1,
      detail: `回合结束前 sh=${shBefore} → 回到底后 sh=${shBack}（应掉 >60px），min-height="${mhBack}"（应空），新一轮 dist=${round(t.dist)}（应 0）`
    })
  }

  /* ── B15 正常（#221）：回合结束视口不跳 ──
     两段：(a) 上滚 60px 后回合结束，scrollTop 不动（卡上验收第 2 条）；
          (b) 上滚到正文处、回合结束把**视野上方**的临时节点（当前步骤预览）卸载掉：
              内容变矮 158px，脱离跟随的 RO 分支必须把读者那一行钉住（正文相对视口顶不位移）。
              (b) 是「ResizeObserver 脱离分支不补」的场景：`--break=no-reconcile` 必红这条。 */
  {
    await boot(16, 4, 900, 620)
    await aim()
    await wheel(-60)
    await sleep(200)
    const before = await st()
    await page.evaluate(() => window.__endTurn())
    await sleep(300)
    const after = await st()
    const aOk = after.top > 0 && Math.abs(after.top - before.top) <= 2

    await page.evaluate(() => window.__bootTempAnchor())
    const anchored = await page.evaluate(() => window.__anchorOn('.msg__text'))
    await sleep(160)
    const beforeTop = (await st()).top
    const beforeOff = await page.evaluate(() => window.__textOffset())
    const shBefore = await page.evaluate(() => window.__sh())
    await page.evaluate(() => window.__endTurn())
    await sleep(320)
    const afterTop = (await st()).top
    const afterOff = await page.evaluate(() => window.__textOffset())
    const shAfter = await page.evaluate(() => window.__sh())
    const moved = afterOff === null || beforeOff === null ? NaN : afterOff - beforeOff
    const shrank = shBefore - shAfter
    const bOk = !!anchored && anchored.hitInRoot && shrank > 20 && Number.isFinite(moved) && Math.abs(moved) <= 2 && afterTop > 0
    put({
      id: 'B15',
      label: '#221 回合结束视口不跳：上滚 60px 后 top 不动；视野上方的预览卸载后读者那一行不位移',
      ok: aOk && bOk,
      detail: `(a) top ${round(before.top)} → ${round(after.top)}（位移 ${round(after.top - before.top)}px，应 ≤2）；(b) 锚点命中 ${anchored?.hit}（在消息根内=${anchored?.hitInRoot}），内容高度 ${round(shBefore)} → ${round(shAfter)}（收缩 ${round(shrank)}px），正文相对视口顶 ${round(beforeOff)} → ${round(afterOff)}（位移 ${round(moved)}px，应 ≤2），top ${round(beforeTop)} → ${round(afterTop)}`
    })
  }

  /* ── B16 空（#221）：不足一屏的空/短对话，滚动补位不抛错、落点在 [0, max] ── */
  {
    await page.evaluate(() => window.__bootShort(900, 620))
    const before = await st()
    await page.evaluate(() => window.__endTurn())
    await sleep(200)
    const after = await st()
    put({
      id: 'B16',
      label: '#221 空 / 不足一屏：不抛错，scrollTop 落在 [0, max]',
      ok: after && after.top >= 0 && after.dist >= 0,
      detail: `前 top=${round(before?.top)} → 后 top=${round(after?.top)} dist=${round(after?.dist)}`
    })
  }

  /* ── B17 长（#221）：20 轮长文 + 20 拍 chunk：scrollTop 单调不增且不跌到 0 ── */
  {
    await boot(20, 4, 900, 620)
    await aim()
    await wheel(-200)
    await sleep(200)
    const tops = [(await st()).top]
    for (let k = 0; k < 20; k++) {
      await tick(k, 4)
      await sleep(10)
      tops.push((await st()).top)
    }
    const nonIncrease = tops.every((t, i) => i === 0 || t <= tops[i - 1] + 1)
    const minTop = Math.min(...tops)
    put({
      id: 'B17',
      label: '#221 20 轮长文 + 20 拍 chunk：scrollTop 单调不增且不跌到 0',
      ok: nonIncrease && minTop > 0,
      detail: `首 ${round(tops[0])} → 末 ${round(tops[tops.length - 1])}，最小 ${round(minTop)}`
    })
  }

  /* ── B18 错（#221）：锚点所在消息被删：不抛错、落点在 [0, max] ── */
  {
    await boot(20, 4, 900, 620)
    await aim()
    await page.evaluate(() => window.__top(900))
    await sleep(250)
    const errs0 = []
    page.on('pageerror', (e) => errs0.push(e.message))
    await page.evaluate(() => window.__dropFirst(6))
    await sleep(300)
    const after = await st()
    const max = await page.evaluate(() => {
      const el = document.querySelector('.cf-msgs')
      return el.scrollHeight - el.clientHeight
    })
    put({
      id: 'B18',
      label: '#221 锚点消息被删：不抛错，scrollTop 仍在 [0, max]',
      ok: errs0.length === 0 && after && after.top >= 0 && after.top <= max + 1,
      detail: `错误 ${errs0.length} 个，top=${round(after?.top)} max=${round(max)}`
    })
  }

  /* ── B19 重复（#221）：同 tick 两次 reconcileScroll 差 < 1px ── */
  {
    await boot(16, 4, 900, 620)
    await aim()
    await wheel(-200)
    await sleep(250)
    const t0 = (await st()).top
    await page.evaluate(() => window.__rerenderSame())
    await sleep(120)
    const t1 = (await st()).top
    await page.evaluate(() => window.__rerenderSame())
    await sleep(120)
    const t2 = (await st()).top
    put({
      id: 'B19',
      label: '#221 同一内容连发两次渲染（两次 reconcile）：scrollTop 差 < 1px（幂等）',
      ok: Math.abs(t1 - t0) < 1 && Math.abs(t2 - t1) < 1,
      detail: `top ${round(t0)} → ${round(t1)} → ${round(t2)}`
    })
  }

  /* ── B20 并发（#221）：上滚 + RO（改视口）+ chunk 同来，不恢复跟随 ── */
  {
    await boot(16, 4, 900, 620)
    await aim()
    await wheel(-300)
    await sleep(80)
    await page.setViewport({ width: 880, height: 600 })
    await tick(77, 4)
    await sleep(250)
    const after = await st()
    const btn = await page.evaluate(() => window.__btn())
    put({
      id: 'B20',
      label: '#221 上滚 + 尺寸变化 + chunk 同来：不恢复跟随（仍在脱离态、距底 > 0）',
      ok: after.dist > 0 && btn,
      detail: `dist=${round(after.dist)}，按钮=${btn}`
    })
  }

  /* ── B21 正常（#221）：锚点落在「回合结束会卸载的临时节点」上，回合结束后视口不跳 ──
     锚点身份必须落在消息根 `[data-msg-id]` 上：视野上沿是当前步骤预览这类临时节点，
     回合结束就被卸载，拿它当锚点算出来的位移是错的（`--break=anchor-temp-node` 必红这条）。 */
  {
    await page.setViewport({ width: 1000, height: 720, deviceScaleFactor: 1 })
    await page.evaluate(() => window.__bootTempAnchor())
    const anchored = await page.evaluate(() => window.__anchorOn('.msg__process-preview'))
    await sleep(160)
    const before = await st()
    const hadPreview = await page.evaluate(() => window.__hasInLast('.msg__process-preview'))
    await page.evaluate(() => window.__endTurn())
    await sleep(320)
    const after = await st()
    const gonePreview = !(await page.evaluate(() => window.__hasInLast('.msg__process-preview')))
    const delta = after.top - before.top
    put({
      id: 'B21',
      label: '#221 锚点落在回合结束会卸载的临时节点（当前步骤预览）上：回合结束后 scrollTop 不跳',
      ok:
        !!anchored &&
        anchored.hitInSel &&
        anchored.hitInRoot &&
        hadPreview &&
        gonePreview &&
        Math.abs(delta) <= 2 &&
        after.top > 0,
      detail: `锚点命中 ${anchored?.hit}（在预览内=${anchored?.hitInSel}，在消息根内=${anchored?.hitInRoot}）；预览回合结束前在=${hadPreview}、结束后卸载=${gonePreview}；top ${round(before.top)} → ${round(after.top)}（位移 ${round(delta)}px，应 ≤2px）`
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
        if (BREAK_MSG) {
          b.onResolve({ filter: /(^|\/)ConvMessage$/ }, () => ({ path: BREAK_MSG_FILE }))
          b.onResolve({ filter: /redesign[\\/]ConvMessage\.tsx$/ }, () => ({ path: BREAK_MSG_FILE }))
        }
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
      if (BREAK_MSG) writeBreakMsgCopy()
      console.log('（--break：已把源码临时改回旧写法，B 类应全部变红）\n')
    }
    console.log('--- S 源码断言 ---')
    staticChecks()

    const chrome = findChrome()
    if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
    const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
    const url = 'file://' + (await buildPage()).split(path.sep).join('/')
    /* 默认无头（见 lib/qa-browser.cjs）：滚动位置与字体度量在无头 / headed 下一致（2026-12-21 复跑）。 */
    const browser = await launchQaBrowser(puppeteer, {
      label: 'check-conv-stream-follow',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu']
    })
    try {
      const page = await browser.newPage()
      await page.setViewport({ width: 1000, height: 720, deviceScaleFactor: 1 })
      page.on('pageerror', (e) => console.log('  PAGEERROR ' + String(e.message || e).slice(0, 200)))
      await page.goto(url, { waitUntil: 'networkidle0' })
      await page.waitForFunction('window.__ready === true', { timeout: 15000 })
      console.log('\n--- B 行为断言（真实 Conversation，无头）---')
      const rows = await runCases(page)
      for (const r of rows) chk(r.ok, `${r.id} ${r.label}`, r.detail)
      const errs = await page.evaluate(() => window.__errors)
      if (errs && errs.length) console.log('  页面报错：' + JSON.stringify(errs).slice(0, 300))
    } finally {
      await browser.close()
    }
  } finally {
    if (fs.existsSync(BREAK_FILE)) fs.rmSync(BREAK_FILE)
    if (fs.existsSync(BREAK_MSG_FILE)) fs.rmSync(BREAK_MSG_FILE)
  }

  const mode = BREAK ? '反向验证（期望红）' : '正常'
  console.log(`\n结论[${mode}]：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) console.log('失败项：\n  - ' + fails.join('\n  - '))
  let breakBad = 0
  if (BREAK) {
    const want = BREAK_WANT[BREAK_NAME] || []
    const red = fails.map((l) => l.split(' ')[0])
    const missed = want.filter((id) => !red.includes(id))
    const extra = red.filter((id) => !want.includes(id))
    console.log(`\n反向注入 ${BREAK_NAME}：预期红 [${want.join(', ') || '无'}]，实际红 [${red.join(', ') || '无'}]`)
    for (const id of want) console.log(`  ${red.includes(id) ? 'RED  ' : 'GREEN'} ${id}（注入后应当变红）`)
    if (missed.length) console.log(`  未打中：${missed.join(', ')}（该红没红）`)
    if (extra.length) console.log(`  EXTRA：${extra.join(', ')}（预期外的红）`)
    breakBad = missed.length + extra.length
    if (breakBad) console.log('  反向验证不通过：' + (missed.length ? '有注入没打中 ' : '') + (extra.length ? '有预期外的红' : ''))
  }
  process.exitCode = BREAK ? (breakBad ? 1 : 0) : fails.length ? 1 : 0
}

main().catch((e) => {
  console.error(e)
  if (fs.existsSync(BREAK_FILE)) fs.rmSync(BREAK_FILE)
  if (fs.existsSync(BREAK_MSG_FILE)) fs.rmSync(BREAK_MSG_FILE)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * 判据：处置卡的 **UI 提示方向**必须与用户刚做的动作一致。
 *
 * ## 为什么要单写一条
 *
 * 2026-12-10 修了两个同形状的 bug：
 *   · `features/chat/ReqDraftCard.tsx`：草稿转正卡，点**取消**也弹「已确认为正式卡，并关联到本会话」。
 *   · `features/chat/ReqDecisionCard.tsx`：决策候选卡，点**驳回**也弹「已入库为这张卡的决策」。
 *
 * 修完后发现**没有任何既有判据会因为这个 bug 变红**：那几个行为判据都把 `ToastProvider`
 * stub 掉了（`_render/stub-env.cjs` 只记 `toastCalls`，没人断言它），只验终态文本与写盘载荷；
 * `draftDone` 在整个 `.deva/qa/` 里零引用。也就是说把这两处修复改回去，既有判据全绿——回归盲区。
 *
 * ## 判据（真渲染真组件，按下真按钮，断言 toast 的实际调用）
 *
 *   A  `ReqDraftCard` + `cancel`  → resolveReq 收到 `cancel`；**没有**任何 success toast
 *   B  `ReqDraftCard` + `confirm` → resolveReq 收到 `confirm`；**有** success + `draftDone` 文案
 *   C  `ReqDecisionCard` + `reject`（两步：驳回 → 确认驳回）→ 收到 `reject`；**没有** success
 *   D  `ReqDecisionCard` + `accept` → 收到 `accept`；**有** success + `decisionDone` 文案
 *   E  夹具自检：按钮分类断言（负向按钮与正向按钮确实被分开认出），否则 A/C 可能点在错按钮上
 *
 * B 与 D 是**防一刀切静默**：只断言「取消/驳回不弹」的话，把 toast 整段删掉也会绿
 * （`--break=silence` 就是把那两行删掉，B/D 必须红）。
 *
 * ## 为什么不用 puppeteer（也就没有「点按钮」的 DOM）
 *
 * 这条判据要的是**按钮被按下那一刻 toast 收到什么**，不是布局。所以不需要真浏览器：
 * 把组件打进 CJS，在 Node 里用一套「最小 hooks 容器」跑组件函数——`useState` 换成可写的
 * 本地槽（真组件、真分支、真闭包），`jsx` 换成会记录 `onClick` 的包装（拿到**组件自己生成的
 * 那个闭包**），`useI18n` / `useToast` / `useChatActions` 仍走 `_render/stub-env.cjs`。
 * 于是：
 *   · 不是源码 grep——`toast.show` 挪进别处、换个写法，这里都按**实际调用**判；
 *   · 不启动 Chrome，可进 CI 的纯 node 阶段。
 *
 * 与 SSR 的区别：SSR 只跑首帧、拿不到 `onClick`，也测不了「点一次 → 状态变了 → 再点第二颗」
 * （决策卡的驳回要两步）。这里自己驱动重渲染，所以两步能测。
 *
 * ## 反向（`--break=`，esbuild onLoad 改内存源码，不动磁盘）
 *   `--break=draft`    → 把草稿卡的 `if (decision === 'confirm')` 去掉（回到修复前）→ A 红
 *   `--break=decision` → 把决策卡的 `if (decision === 'accept')` 去掉 → C 红（`successMessage` 不再按动作分流：
 *                         改为无条件 `t('cf.board.decisionDone')`，驳回也会弹成功提示）
 *   `--break=silence`  → 把两处 success toast 整个关掉 → B 与 D 红（证明正向断言不是恒真）
 *   `--break=shared`   → 把共用 `useReqResolve` 里的 toast 调用整段删掉 → B 与 D 红（共享 hook 删除后必须红）
 *
 * ## 局限（必须知道）
 *   · 只验「toast 弹没弹、弹的哪句」。卡片自身的终态文本（`draftCancelled` / `decisionRejected`）
 *     由各自的终态判据管，这里不重复。
 *   · 依赖组件只用 `useState`（当前两张卡就是）。将来某张卡引入 `useEffect` / `useRef`，
 *     本判据会在 mount 处抛「未支持的 hook」——那是**有意的**：宁可当场红，也不要静默跳过。
 *
 * 用法：node .deva/qa/check-card-toast-direction.cjs [--break=draft|decision|silence]
 */
'use strict'
const path = require('path')
const esbuild = require('esbuild')
const { stubPlugin } = require('./_render/render-tsx.cjs')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const DIST = path.join(QA, 'dist')

const BREAK = (() => {
  const a = process.argv.find((x) => x === '--break' || x.startsWith('--break='))
  return a === '--break' ? 'draft' : (a || '').split('=')[1] || ''
})()

let pass = 0
const fails = []
function check(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`  PASS ${name}${detail !== undefined ? ' :: ' + detail : ''}`)
  } else {
    fails.push(name)
    console.log(`  FAIL ${name}${detail !== undefined ? ' :: ' + detail : ''}`)
  }
}

/* ────────────────────── 1. 把 React 的 useState 换成可写槽 ────────────────────── */

const ReactReal = require(path.join(REPO, 'node_modules/react'))
const jsxRuntime = require(path.join(REPO, 'node_modules/react/jsx-runtime'))

/** 当前正在渲染的组件实例（见 `mount`）。不在渲染期就是 null。 */
let currentCtx = null

/**
 * 只接管 `useState`：返回本地的槽与写入口，**不经过 React 的 dispatcher**。
 * 这样组件函数可以在 Node 里被反复调用，且「点一次 → 状态变 → 再渲染」成立。
 * 其它 hook 一律不接管——用了就在下面抛错，避免「静默当成空实现」。
 */
ReactReal.useState = function qaUseState(init) {
  const ctx = currentCtx
  if (!ctx) throw new Error('useState 在 mount 之外被调用（本判据只支持组件内使用）')
  const i = ctx.i++
  if (!(i in ctx.store)) ctx.store[i] = typeof init === 'function' ? init() : init
  return [
    ctx.store[i],
    (v) => {
      ctx.store[i] = typeof v === 'function' ? v(ctx.store[i]) : v
    }
  ]
}
for (const h of ['useEffect', 'useLayoutEffect', 'useRef', 'useMemo', 'useCallback', 'useReducer', 'useContext']) {
  const orig = ReactReal[h]
  ReactReal[h] = function qaUnsupportedHook(...args) {
    if (currentCtx) throw new Error(`本判据尚未支持 ${h}（组件新引入了 hook，请扩展 check-card-toast-direction）`)
    return orig.apply(ReactReal, args)
  }
}

/* ────────────────────── 2. 记录 jsx 里带 onClick 的按钮 ────────────────────── */

/** 本次渲染期间产生的、带 onClick 的元素（按渲染顺序）。 */
let captured = []

function flatText(children) {
  const out = []
  const walk = (c) => {
    if (c === null || c === undefined || c === false || c === true) return
    if (Array.isArray(c)) return c.forEach(walk)
    if (typeof c === 'string' || typeof c === 'number') out.push(String(c))
  }
  walk(children)
  return out.join('').replace(/\s+/g, ' ').trim()
}

function wrapJsx(real) {
  return function qaJsx(type, props, key) {
    if (props && typeof props.onClick === 'function') {
      captured.push({ type, className: String(props.className || ''), text: flatText(props.children), onClick: props.onClick })
    }
    return real(type, props, key)
  }
}
jsxRuntime.jsx = wrapJsx(jsxRuntime.jsx)
jsxRuntime.jsxs = wrapJsx(jsxRuntime.jsxs)

/* ────────────────────── 3. 最小渲染器 ────────────────────── */

/**
 * 跑一次组件函数，返回「当前这一帧的按钮清单」。
 * `store` 跨帧保留 = 组件自己的 useState 值；道具（props）由调用方给。
 */
function mount(Component, props) {
  const ctx = { store: [], i: 0 }
  const view = {
    render() {
      const prev = currentCtx
      currentCtx = ctx
      ctx.i = 0
      captured = []
      try {
        Component(props)
      } finally {
        currentCtx = prev
      }
      return view
    },
    /** 当前帧里满足条件的按钮。 */
    find(pred) {
      return captured.filter(pred)
    }
  }
  return view.render()
}

/** 等 `decide()` 那条 async 链走完（桩的 resolveReq 立即 resolve，两三个 tick 够）。 */
async function flush() {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
}

/** 负向断言要等够再下结论：先让 handler 跑完，再多给一点时间。 */
async function flushQuiet() {
  await flush()
  await new Promise((r) => setTimeout(r, 30))
  await flush()
}

/* ────────────────────── 4. 打包（可注入反向改写）────────────────────── */

/**
 * 反向改写：把「修复」退回修复前的样子。
 * 匹配不到就直接抛——反向不能因为「没改到」而假绿。
 */
function breakOnLoad() {
  if (!BREAK) return null
  return {
    name: 'qa-toast-break',
    setup(build) {
      build.onLoad({ filter: /Req(Draft|Decision)Card\.tsx$|req-cards-shared\.tsx$/ }, (args) => {
        let code = require('fs').readFileSync(args.path, 'utf8')
        const file = path.basename(args.path)
        if (BREAK === 'draft') {
          if (file !== 'ReqDraftCard.tsx') return { contents: code, loader: 'tsx' }
          const before = code
          code = code.replace(
            /if \(decision === 'confirm'\) \{\s*\n\s*(toast\.show\(\{ variant: 'success', message: t\('cf\.board\.draftDone'\) \}\))\s*\n\s*\}/,
            '$1'
          )
          if (code === before) throw new Error('反向 draft 没改到 ReqDraftCard 的 success 分流（源码形状变了）')
        } else if (BREAK === 'decision') {
          if (file !== 'ReqDecisionCard.tsx') return { contents: code, loader: 'tsx' }
          const before = code
          /* 处置逻辑收进 `useReqResolve` 后，卡片只留 `successMessage` 的分流表达式：
             去掉分流改传常量，等于退回「驳回也弹已入库」的修复前行为。 */
          code = code.replace(
            /successMessage:\s*decision === 'accept'\s*\?\s*t\('cf\.board\.decisionDone'\)\s*:\s*undefined/,
            "successMessage: t('cf.board.decisionDone')"
          )
          if (code === before) throw new Error('反向 decision 没改到 ReqDecisionCard 的 success 分流（源码形状变了）')
        } else if (BREAK === 'silence') {
          if (file === 'req-cards-shared.tsx') {
            const before = code
            code = code.replace(
              /^\s*toast\.show\(\{ variant: 'success', message: options\.successMessage \}\)\n/m,
              ''
            )
            if (code === before) throw new Error('反向 silence 没删到 req-cards-shared.tsx 的 success toast')
            const before2 = code
            code = code.replace(/^\s*toast\.show\(\{ variant: 'error', message: msg \}\)\n/m, '')
            if (code === before2) throw new Error('反向 silence 没删到 req-cards-shared.tsx 的 error toast')
          } else if (file === 'ReqDraftCard.tsx') {
            const before = code
            code = code.replace(/^\s*toast\.show\(\{ variant: 'success', message: t\('cf\.board\.draftDone'\) \}\)\n/m, '')
            if (code === before) throw new Error('反向 silence 没删到 ReqDraftCard.tsx 里的 success toast')
          } else {
            return { contents: code, loader: 'tsx' }
          }
        } else if (BREAK === 'shared') {
          if (file !== 'req-cards-shared.tsx') return { contents: code, loader: 'tsx' }
          const before = code
          code = code.replace(/^\s*if \(options\?\.successMessage\) \{\n(\s*toast\.show[\s\S]*?\n)\s*\}\n/m, '')
          if (code === before) throw new Error('反向 shared 没改到 req-cards-shared.tsx 的 success toast 分支')
        } else {
          throw new Error(`未知的 --break=${BREAK}`)
        }
        return { contents: code, loader: 'tsx' }
      })
    }
  }
}

async function buildCard(file, name) {
  const out = path.join(DIST, `${name}.cjs`)
  const plugins = [stubPlugin()]
  const brk = breakOnLoad()
  if (brk) plugins.push(brk)
  await esbuild.build({
    entryPoints: [path.join(SRC, 'features/chat', file)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
    plugins,
    logLevel: 'warning'
  })
  delete require.cache[require.resolve(out)]
  return require(out)
}

/* ────────────────────── 5. 夹具 ────────────────────── */

const DRAFT_BLOCK = {
  kind: 'reqdraft',
  id: 'blk-draft',
  seq: 26,
  title: 'QA 草稿卡',
  status: 'pending',
  columnLabel: '待澄清',
  sessionTitle: 'QA 会话'
}

const DECISION_BLOCK = {
  kind: 'reqdecision',
  id: 'blk-dec',
  seq: 26,
  cardTitle: 'QA 卡',
  conclusion: 'QA 候选结论',
  stage: 'detail',
  reason: 'QA 理由',
  status: 'pending'
}

/* 按钮分类：负向（取消 / 驳回）与正向（确认 / 入库）在两张卡里都是 `btn btn--sm` 与
   `btn btn--primary btn--sm`，靠这个分。带 ghost 的是「取消展开」之类的次级动作，要排除。 */
const isPrimary = (b) => /(^|\s)btn--primary(\s|$)/.test(b.className)
const isGhost = (b) => /(^|\s)btn--ghost(\s|$)/.test(b.className)

;(async () => {
  const stub = require('./_render/stub-env.cjs')
  const { toastCalls } = stub
  const resolveCalls = []
  stub.setStubAction('resolveReq', async (id, decision, payload) => {
    resolveCalls.push({ id, decision, payload })
    return { ok: true }
  })

  const draft = await buildCard('ReqDraftCard.tsx', 'qa-card-toast-draft')
  const decision = await buildCard('ReqDecisionCard.tsx', 'qa-card-toast-decision')

  const successCalls = () => toastCalls.filter((c) => c && c.variant === 'success')
  const resetCalls = () => {
    toastCalls.length = 0
    resolveCalls.length = 0
  }

  /* ── A/B：草稿转正卡 ── */
  console.log('\n--- A/B. 草稿转正卡（ReqDraftCard）---')
  resetCalls()
  const dv = mount(draft.ReqDraftCard, { block: DRAFT_BLOCK })
  const dCancel = dv.find((b) => /(^|\s)btn--sm(\s|$)/.test(b.className) && !isPrimary(b) && !isGhost(b))
  const dConfirm = dv.find(isPrimary)
  check(
    dCancel.length === 1 && dConfirm.length === 1,
    'E1 草稿卡的「取消」「确认成立」两颗按钮被分开认出（不靠位置猜）',
    `cancel=${JSON.stringify(dCancel.map((b) => b.text))} confirm=${JSON.stringify(dConfirm.map((b) => b.text))}`
  )

  /* A：取消 */
  resetCalls()
  dCancel[0].onClick()
  await flushQuiet()
  const aResolve = resolveCalls.map((c) => c.decision)
  check(aResolve.length === 1 && aResolve[0] === 'cancel', 'A1 点「取消」真的调了 resolveReq(cancel)（证明点对了按钮）', JSON.stringify(resolveCalls.map((c) => ({ d: c.decision, p: c.payload }))))
  check(successCalls().length === 0, 'A2 ★ 点「取消」不弹任何 success 提示（修复前会弹「已确认为正式卡」）', JSON.stringify(successCalls().map((c) => c.message)))
  check(
    !toastCalls.some((c) => (c.message || '').includes('已确认为正式卡')),
    'A3 取消路径上没有 `draftDone` 那句（按文案再兜一次）',
    JSON.stringify(toastCalls.map((c) => c.message))
  )

  /* B：确认（防一刀切静默） */
  resetCalls()
  const dv2 = mount(draft.ReqDraftCard, { block: DRAFT_BLOCK })
  const dConfirm2 = dv2.find(isPrimary)
  dConfirm2[0].onClick()
  await flushQuiet()
  const bResolve = resolveCalls.map((c) => c.decision)
  check(bResolve.length === 1 && bResolve[0] === 'confirm', 'B1 点「确认成立」调了 resolveReq(confirm)', JSON.stringify(bResolve))
  check(
    successCalls().some((c) => (c.message || '').includes('已确认为正式卡')),
    'B2 ★ 点「确认成立」**要**弹 success + draftDone（否则就成了一刀切静默）',
    JSON.stringify(toastCalls.map((c) => `${c.variant}:${c.message}`))
  )

  /* ── C/D：决策候选卡 ── */
  console.log('\n--- C/D. 决策候选卡（ReqDecisionCard）---')
  resetCalls()
  const cv = mount(decision.ReqDecisionCard, { block: DECISION_BLOCK })
  const dReject = cv.find((b) => /(^|\s)btn--sm(\s|$)/.test(b.className) && !isPrimary(b) && !isGhost(b))
  const dAccept = cv.find(isPrimary)
  check(
    dReject.length === 1 && dAccept.length === 1,
    'E2 决策卡的「驳回」「确认入库」被分开认出',
    `reject=${JSON.stringify(dReject.map((b) => b.text))} accept=${JSON.stringify(dAccept.map((b) => b.text))}`
  )

  /* C：驳回是两步——先展开理由框，再点「确认驳回」 */
  dReject[0].onClick()
  await flush()
  cv.render()
  const dRejectConfirm = cv.find((b) => /(^|\s)btn--sm(\s|$)/.test(b.className) && !isPrimary(b) && !isGhost(b))
  check(
    dRejectConfirm.length === 1,
    'C0 驳回落成两步：展开后出现「确认驳回」一颗（这一步本身不落终态）',
    JSON.stringify(dRejectConfirm.map((b) => b.text)) + ' resolveCalls=' + JSON.stringify(resolveCalls)
  )
  check(resolveCalls.length === 0, 'C0b 只展开理由框**没有**调 resolveReq（一步驳回才会调）', JSON.stringify(resolveCalls))

  resetCalls()
  if (dRejectConfirm.length === 1) dRejectConfirm[0].onClick()
  await flushQuiet()
  const cResolve = resolveCalls.map((c) => c.decision)
  check(cResolve.length === 1 && cResolve[0] === 'reject', 'C1 「确认驳回」调了 resolveReq(reject)', JSON.stringify(resolveCalls.map((c) => ({ d: c.decision, p: c.payload }))))
  check(successCalls().length === 0, 'C2 ★ 驳回不弹任何 success 提示（修复前会弹「已入库为这张卡的决策」）', JSON.stringify(successCalls().map((c) => c.message)))
  check(
    !toastCalls.some((c) => (c.message || '').includes('已入库为这张卡的决策')),
    'C3 驳回路径上没有 `decisionDone` 那句',
    JSON.stringify(toastCalls.map((c) => c.message))
  )

  /* D：确认入库（防一刀切静默） */
  resetCalls()
  const dv3 = mount(decision.ReqDecisionCard, { block: DECISION_BLOCK })
  dv3.find(isPrimary)[0].onClick()
  await flushQuiet()
  const dResolve = resolveCalls.map((c) => c.decision)
  check(dResolve.length === 1 && dResolve[0] === 'accept', 'D1 点「确认入库」调了 resolveReq(accept)', JSON.stringify(dResolve))
  check(
    successCalls().some((c) => (c.message || '').includes('已入库为这张卡的决策')),
    'D2 ★ 点「确认入库」**要**弹 success + decisionDone',
    JSON.stringify(toastCalls.map((c) => `${c.variant}:${c.message}`))
  )

  /* ── 收尾 ── */
  const mode = BREAK ? `反向 ${BREAK}（期望红）` : '正常'
  console.log(`\n结论[${mode}]：${fails.length === 0 ? 'PASS' : 'FAIL'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    console.log('  失败项：')
    for (const f of fails) console.log(`   · ${f}`)
  }
  process.exit(fails.length === 0 ? 0 : 1)
})().catch((e) => {
  console.log(`\n结论：FAIL —— 判据自己崩了 :: ${String((e && e.message) || e).slice(0, 400)}`)
  process.exit(1)
})
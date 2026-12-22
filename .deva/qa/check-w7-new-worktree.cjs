/**
 * W7 判据：点「＋ 新工作区」→ 浮出极小起点选择器 → 选起点 → 真的建出目录 → 空白会话挂上去。
 *
 * ## 为什么需要这份判据
 * W7 的验收对象是**行为**，不是结构：「磁盘上真的出现一个 worktree 目录」「新会话挂在这个目录上」。
 * 实现方的自测里，主进程链用真 git 验过、组件结构用 SSR 验过，唯独「点按钮 → 选起点 → 建好」
 * 这一跳没走完（窗口点击在无人值守下会因 DPI 错位打偏）。这一跳正是用户会亲手做的事，
 * 缺了它等于 AC12 没验。
 *
 * ## 怎么测
 * 用 `browser-run.cjs`：真 Chrome + 真组件 + 真 React effect。
 * 只在 **IPC 边界**桩（`window.deva.worktree.precheck/create`、`window.deva.git.branches`），
 * 组件自己的状态机、防抖、分支派生、失败分支全是真的。
 *
 * ## 反向验证（本判据自我证明）
 * 每条断言都配对一条「故意做错」的探针，见文件末尾 `PROBES`。
 * 判据若对做错的东西照样 PASS，它就不是判据、只是一段打印。
 *
 * 用法：node .deva/qa/check-w7-new-worktree.cjs        退出码 0 / 1
 *       node .deva/qa/check-w7-new-worktree.cjs --probe  只跑反向探针
 */
const { join } = require('path')
const fs = require('fs')
const { createHash } = require('crypto')
const { stripComments } = require(join(__dirname, 'lib', 'strip-comments.cjs'))

const here = __dirname
const R = join(here, '..', '..', 'apps/desktop/src/renderer/src')
const { runInBrowser } = require(join(here, '_render/browser-run.cjs'))

const fails = []
let total = 0
const check = (ok, msg) => {
  total++
  if (!ok) fails.push(msg)
  console.log(ok ? 'PASS' : 'FAIL', msg)
}

/** 判据里要断言的「产品真身」，P1 自证要求它在本次运行中没被改动。 */
const PICKER = join(R, 'redesign/NewWorktreePicker.tsx')
/* entrySource 的默认入口 = 产品文件。**只在这一处定义**，主用例不接受路径参数，
   否则调用方换个值就能让「渲染的是什么」与「判据以为的是什么」分叉（R1 W7-R1-01）。 */
const PROD_PICKER = PICKER
const COMPOSER = join(R, 'redesign/Composer.tsx')
const SHELL = join(R, 'redesign/ChatFirstShell.tsx')
/* 「建过的每个工作区都记得」的组件级实现（#6 从 ChatFirstShell 组件体抽出来）。P7 直接 import 它测行为。 */
const FRESH = join(R, 'redesign/fresh-worktrees.ts')
const md5 = (p) => createHash('md5').update(fs.readFileSync(p)).digest('hex')

/**
 * 浏览器入口：把真组件挂上去，并注入 IPC 边界。
 *
 * `window.deva` 的其余部分由 `stub-env.cjs` 提供；这里只补 worktree 与 git 两组——
 * 它们不在 stub 里（W7 才第一次从渲染层调 worktree.create）。
 *
 * ## 入口必须可证
 * 上一版让调用方传 `pickerPath`，P1「自证」只是前后各取一次产品文件 md5 比对——
 * 那只证明「判据自己没改产品文件」，**完全没有**证明「被渲染的就是产品文件」：
 * 把 `pickerPath` 指向任意副本，P1 照样全绿（R1 finding W7-R1-01）。
 *
 * 现在改成：入口**固定**为产品文件（`PROD_PICKER`），不再接受路径参数；
 * 探针要换副本时，把自己的副本路径写进 `window.__probeEntry`，
 * 由下面的 `P1_PROOF` 从**渲染后的 DOM** 里读回来比对。这样「渲染的是谁」不再靠判据自述。
 */
function entrySource(opts = {}) {
  const {
    /* 探针：把 precheck 的成功结果改成「起点不存在」，看判据会不会跟着红 */
    breakPrecheck = false,
    /* 探针：create 返回失败（模拟「磁盘写不动」），界面对了吗 */
    breakCreate = false,
    /* 探针用：组件副本的**绝对路径**。只在探针里传；主用例一律不传 = 用产品文件。
       传给 esbuild 时用同一份 import，确保「判据声称的入口」与「实际打包的入口」是同一个字符串。 */
    pickerPath = PROD_PICKER,
    /* 探针用：用改坏的 css 顶替真样式（不落盘产品文件） */
    cssOverride = null,
    /* 判据用：让 precheck 慢下来。R4-01 的窗口「与探测耗时无关」，但**采样**要抓到它
       需要窗口够宽——探测即时返回时窗口只剩几毫秒，15ms 采样容易整个跳过。 */
    precheckDelay = 0
  } = opts
  const importFrom = pickerPath.split('\\').join('/').replace(/\.tsx$/, '')
  return `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { NewWorktreePicker } from '${importFrom}'
import { resolveWorktreeRepoRoot } from '${join(R, 'redesign/path-compare').split('\\').join('/')}'
import { samePath } from '${join(R, 'redesign/path-compare').split('\\').join('/')}'

/* P3 要直接喂输入测「该建在哪棵主检出上」——那段逻辑不在组件渲染路径上，靠 DOM 断言够不着。
   从 path-compare 拿（纯函数、无 i18n/humation/store 依赖）；**不能**从 shell-common 拿：
   那串顶层 import 会跑在本入口建 window.deva 之前，把 window.__calls 冲成 undefined（实测）。 */
window.__resolveRepoRoot = resolveWorktreeRepoRoot
/* P7 三步序列要用真 samePath 复刻组件层的 Map 遍历——不能用自己写的归一化，
   否则「大小写/斜杠」这一类真实差异会被判据的复刻逻辑吃掉（AGENTS「能力→唯一实现」）。 */
window.__samePath = samePath

/* P1 凭据：把**实际 import 的路径**写进全局。
   判据在浏览器里读它，与它自己期望的路径比对——两边不是同一个字符串就红。
   这比「md5 前后比对」硬：md5 只能证明文件没被改，证明不了被渲染的是它。 */
window.__entry = ${JSON.stringify(importFrom)}

/* 组件自己 import 的 css 被 esbuild 的 '.css':'empty' 吃掉了（驱动只跑结构、不带样式）。
   本判据要断「浮层是 absolute、宽 340」，那是**布局**断言，必须把真样式挂上。
   直接注入产品 css 原文：判据断的就是产品 css，不是另写一份像的。 */
const STYLE = ${JSON.stringify(cssOverride ?? fs.readFileSync(join(R, 'redesign/worktree-picker.css'), 'utf8'))}
const styleEl = document.createElement('style')
styleEl.textContent = STYLE
document.head.appendChild(styleEl)

/* 组件尺寸依赖产品 token（--space-2 / --radius / --z-select 等）：没有它们，
   width:340px 里的 calc 会算成 0。把装载 tokens 的样式也一起带上。 */
const TOKENS = ${JSON.stringify(fs.readFileSync(join(R, 'styles/tokens.css'), 'utf8'))}
const tokenEl = document.createElement('style')
tokenEl.textContent = TOKENS
document.head.appendChild(tokenEl)

/* 真值：一次 precheck 之后，path / branch / 摘要都来自这里 */
const pathFor = (branch) => 'D:/code/deva-worktrees/' + branch
const BRANCH = 'worktree-d-2'

const calls = { precheck: 0, create: 0, branches: 0 }
window.__calls = calls
window.__created = null
window.__closed = false

window.deva = Object.assign(window.deva || {}, {
  /* shell-common.tsx 的 samePath 读它决定大小写/斜杠规则；不补会在 P3 里抛 undefined。 */
  platform: 'win32',
  git: {
    /* 真实返回是**数组**（见组件 splitBranches(list) 的签名）：{ name, remote, current }[]。
       第一版我返回了 { ok, local, remote, current } 对象，组件直接报「list is not iterable」崩掉。 */
    branches: async () => {
      calls.branches++
      return [
        { name: 'main', remote: null, current: false },
        { name: 'feat/worktree-redo', remote: null, current: true },
        { name: 'chore/cleanup', remote: null, current: false },
        { name: 'main', remote: 'origin', current: false }
      ]
    }
  },
  worktree: {
    precheck: async (req) => {
      calls.precheck++
      /* 延迟要**在计数之后、返回之前**：计数是「发起过几次」，与桩的慢无关。 */
      if (${precheckDelay} > 0) await new Promise((r) => setTimeout(r, ${precheckDelay}))
      /* 起点不存在的失败态：只在探针里走。
         **按"值是不是这个专门用来触发的字符串"判断**，不按 baseRef 也不按 branch 有无：
         这个探针要模拟的是「用户先输入了有效起点（探测成功、ready 建立），随后改成无效值」，
         所以必须让**第一次**探测成功、**第二次**失败。按 branch 有无判断做不到这一点
         （首次带分支的探测就失败，ready 从未建立，按钮一直禁用，探针测不到缺陷）。 */
      if (${breakPrecheck ? 'true' : 'false'} && req && typeof req.branch === 'string' && req.branch.indexOf('no-such-branch') >= 0) {
        return { ok: false, reason: 'bad-base', message: '起点不存在' }
      }
      /* 成功时**结果本身就是 check**，字段全在顶层（见 shared/worktree-protocol.ts:37 的
         WorktreePrecheckOk）。第一版我写成 { ok:true, check:{...} }，组件读 res.branch 时
         拿到 undefined → 后面 .trim() 连环 TypeError。 */
      const wantBranch = (req && req.branch) || 'worktree-d-2'
      return {
        ok: true,
        repoRoot: 'D:/code/deva',
        defaultBase: 'feat/worktree-redo',
        defaultBaseLabel: 'feat/worktree-redo',
        baseSha: 'be63b63',
        baseLabel: 'feat/worktree-redo',
        targetBranch: 'main',
        primaryDetached: false,
        /* 路径必须跟着名字走：P4 要断「按钮亮着时，输入框名字 == 摘要里的已探测名字」。
           桩若返回固定路径，名字始终对不上，那条断言无论产品好坏都恒假（等于没测）。 */
        path: 'D:/code/deva-worktrees/' + wantBranch,
        branch: wantBranch,
        slug: wantBranch,
        dirtyCount: 0,
        needsConfirm: false,
        existingCount: 1
      }
    },
    create: async (req) => {
      calls.create++
      window.__created = req
      /* 失败态探针：返回真实形状的失败（见 WorktreePrecheckFail） */
      if (${breakCreate ? 'true' : 'false'}) {
        return { ok: false, reason: 'path-exists', message: '这个路径已经存在' }
      }
      return { ok: true }
    }
  }
})

function Host() {
  const [open, setOpen] = React.useState(true)
  return React.createElement('div', { className: 'cf-composer__inner', style: { position: 'relative', height: '200px', width: '740px', marginTop: '420px' } },
    React.createElement('div', { className: 'cf-box', style: { height: '112px' } },
      React.createElement('div', { className: 'cf-box__bar' }, 'toolbar')),
    open ? React.createElement(NewWorktreePicker, {
      repoRoot: 'D:/code/deva',
      onClose: () => { window.__closed = true; setOpen(false) },
      /* 与产品的 onWorktreeCreated 同构：父组件负责收起浮层（ChatFirstShell.tsx:499-503）。
         第一版这里只记了 path、没 setOpen(false)，于是判据报「浮层没收起」——
         那是判据的 Host 写漏了，不是产品缺陷。 */
      onCreated: (p) => { window.__createdPath = p; window.__closed = true; setOpen(false) }
    }) : null
  )
}

createRoot(document.getElementById('root')).render(React.createElement(Host))
`
}

/**
 * P7b 的浏览器入口：挂一个用 `useFreshWorktrees()` 的宿主组件，把 hook 返回的两个动作暴露到 window。
 * 同时暴露真 `resolveWorktreeRepoRoot`（P7 序列用它算最终结论）。
 */
function freshEntrySource(freshPath = FRESH) {
  const importFrom = freshPath.split('\\').join('/').replace(/\.tsx?$/, '')
  return `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { useFreshWorktrees } from '${importFrom}'
import { resolveWorktreeRepoRoot } from '${join(R, 'redesign/path-compare').split('\\').join('/')}'

window.__freshEntry = ${JSON.stringify(importFrom)}
window.__resolveRepoRoot = resolveWorktreeRepoRoot
/* samePath 读 window.deva.platform 判 Windows 大小写/斜杠规则（path-compare.ts） */
window.deva = Object.assign(window.deva || {}, { platform: 'win32' })

function Host() {
  const fw = useFreshWorktrees()
  const [n, setN] = React.useState(0)
  /* 每次渲染后把最新的 fw 暴露出来；__rerender 强制重渲染，用来验「重渲染后 Map 还在」。 */
  React.useEffect(() => {
    window.__fw = fw
    window.__rerender = () => setN((x) => x + 1)
  })
  return React.createElement('div', null, String(n))
}

createRoot(document.getElementById('root')).render(React.createElement(Host))
`
}

/**
 * 跑 P7 的三步序列（建 A → 建 B → 回到 A/B），对任意一份 fresh-worktrees 模块（产品文件或探针副本）都适用。
 */
async function runFreshSequence(freshPath = FRESH) {
  return runInBrowser({
    entry: freshPath,
    entrySource: freshEntrySource(freshPath),
    settleMs: 400,
    drive: async (page) => {
      const entry = await page.evaluate(() => window.__freshEntry)
      await page.evaluate(() => {
        window.__fw.remember('D:/code/deva-worktrees/a-1', 'D:/code/deva')
        window.__fw.remember('D:/code/deva-worktrees/b-2', 'D:/code/deva')
        window.__rerender()
      })
      await new Promise((r) => setTimeout(r, 200))
      const seq = await page.evaluate(() => {
        const MAIN = 'D:/code/deva'
        const A = 'D:/code/deva-worktrees/a-1'
        const B = 'D:/code/deva-worktrees/b-2'
        const fw = window.__fw
        const resolve = window.__resolveRepoRoot
        /* 快照未回：hit 恒 null（这正是刚建完的真实形态） */
        const at = (focus) => resolve({ focus, fresh: fw.find(focus), hit: null, activeProjectPath: MAIN })
        return {
          backToA: at(A),
          backToB: at(B),
          caseDiff: at('D:\\CODE\\DEVA-WORKTREES\\A-1\\'),
          unknown: at('D:/code/other-dir'),
          /* 对照：单槽位（只记最近一个）会返回什么——证明三步序列真有鉴别力 */
          singleSlot: resolve({ focus: A, fresh: { path: B, repoRoot: MAIN }, hit: null, activeProjectPath: MAIN })
        }
      })
      return { entry, seq }
    }
  })
}

/**
 * P7c 反向探针：把 fresh-worktrees 模块的**副本**（同目录、__w7probe_ 前缀，跑完即删）改坏，
 * 跑同一段三步序列，断言结果与产品不同（被抓到）。
 */
async function probeFresh(name, mutate) {
  const src = fs.readFileSync(FRESH, 'utf8')
  const broken = mutate(src)
  if (broken === src) {
    check(false, `[探针] ${name} → 破坏点没找到（正则已漂移，这条等于没测）`)
    return
  }
  const copy = join(R, 'redesign/__w7probe_fresh-worktrees.ts')
  fs.writeFileSync(copy, broken)
  try {
    const { result, pageErrors } = await runFreshSequence(copy)
    if (pageErrors.length) {
      check(false, `[探针] ${name} → 页面报错（探针没走到断言） :: ${pageErrors.join(' | ')}`)
      return
    }
    const s = result?.seq ?? {}
    const caught = s.backToA !== 'D:/code/deva' || s.backToB !== 'D:/code/deva'
    check(caught, `[探针] ${name} :: backToA=${s.backToA} backToB=${s.backToB}`)
  } finally {
    fs.rmSync(copy, { force: true })
  }
}

async function main() {
  const onlyProbe = process.argv.includes('--probe')

  /* ── P1 自证：产品文件在判据期间没被换掉 ── */
  const before = { picker: md5(PICKER), composer: md5(COMPOSER), shell: md5(SHELL), fresh: md5(FRESH) }

  if (!onlyProbe) {
    const { result, pageErrors, build } = await runInBrowser({
      entry: PICKER,
      entrySource: entrySource(),
      settleMs: 1200,
      drive: async (page) => {
        const out = {}
        /* ⓪ P1 凭据：浏览器里实际 import 的路径必须就是产品文件。
             这一条**必须放在最前**：后面所有断言都建立在「渲染的是产品组件」之上。
             上一版只有 md5 前后比对，把入口指向副本也能全绿（R1 W7-R1-01）。 */
        out.entry = await page.evaluate(() => window.__entry)
        /* ① 浮层画出来了、尺寸对 */
        out.box = await page.evaluate(() => {
          const el = document.querySelector('.wtpick')
          if (!el) return null
          const r = el.getBoundingClientRect()
          const cs = getComputedStyle(el)
          return { w: Math.round(r.width), h: Math.round(r.height), pos: cs.position, z: cs.zIndex }
        })
        /* ② 起点输入框：必须是 .cf-input（手写 input 会露橙色 focus 框） */
        out.baseInput = await page.evaluate(() => {
          const el = document.querySelector('.wtpick input')
          if (!el) return null
          return { cls: el.className, hasCfInput: el.classList.contains('cf-input') }
        })
        /* ②b 分支名可编辑（用户 2026-11-27 拍板）：浮层里必须有**两个**输入框，
            第二个是名字，且默认填了派生值、用的是 .cf-input。
            断言两个而不只是「有名字框」：只数到一个说明布局回退了（又变回只读摘要）。 */
        out.nameInput = await page.evaluate(() => {
          const els = Array.from(document.querySelectorAll('.wtpick input'))
          if (els.length < 2) return { count: els.length }
          const el = els[1]
          return {
            count: els.length,
            hasCfInput: el.classList.contains('cf-input'),
            value: el.value,
            /* 只读摘要那条路会给 label 加 `wtpick__sum`；输入框这条路必须是可编辑的 */
            readOnly: el.readOnly || el.disabled
          }
        })
        /* ⑤ 自激检测：等一段远超防抖（350ms）的时间，precheck 调用次数必须**静止**。
           为什么单独做这一条：`setReady({check:res})` 每次都是新对象，若 `ready?.check`
           在防抖 effect 的依赖里，就会「effect→probe→setReady→effect」无限转，
           而所有静态断言照样全绿（R1 W7-R1-03 只在人工读代码时才发现）。 */
        const callsBefore = await page.evaluate(() => window.__calls.precheck)
        await new Promise((r) => setTimeout(r, 2000))
        const callsAfter = await page.evaluate(() => window.__calls.precheck)
        out.calls = { before: callsBefore, after: callsAfter }

        /* ⑥ n 层树（R1 W7-R1-04）：刚建完的那一帧，store 快照还没回来，
              `viewOf(focus)` 返回 null。此时必须仍然解析到**主检出**，
             否则 `git worktree add` 会在工作区里再 add 一层（git 不报错，只悄悄长树）。 */
        out.repoRoot = await page.evaluate(() => {
          const f = window.__resolveRepoRoot
          const MAIN = 'D:/code/deva'
          const WT = 'D:/code/deva-worktrees/d-2'
          const OTHER = 'D:/code/deva-worktrees/d-3'
          return {
            /* 关键用例：快照没回来（hit=null），靠 fresh 记的事实挡住 */
            freshNonNull: f({ focus: WT, fresh: { path: WT, repoRoot: MAIN }, hit: null, activeProjectPath: null }),
            /* 快照还没回来，但焦点在**另一棵**刚建的 worktree 上（R2 finding W7-R2-02）：
               `fresh` 记的是 OTHER、`focus` 是 WT。这是单槽位实现漏掉的那一形态——
               `fresh` 只留最近一个时，这一形态匹配不上。 */
            freshOther: f({ focus: WT, fresh: { path: OTHER, repoRoot: MAIN }, hit: null, activeProjectPath: null }),
            /* 大小写/斜杠不同也算同一个目录（Windows 上真实存在） */
            freshCaseDiff: f({
              focus: 'D:\\CODE\\DEVA-WORKTREES\\D-2\\',
              fresh: { path: WT, repoRoot: MAIN },
              hit: null,
              activeProjectPath: null
            }),
            /* 快照已回来：走 hit */
            snapshotHit: f({ focus: WT, fresh: null, hit: { repoRoot: MAIN }, activeProjectPath: null }),
            /* 挂的就是主目录本身：无记录 → 用自己 */
            mainItself: f({ focus: MAIN, fresh: null, hit: null, activeProjectPath: null }),
            /* 没有 focus：落到当前打开的项目 */
            noFocus: f({ focus: null, fresh: null, hit: null, activeProjectPath: MAIN })
          }
        })

        /* ④ 主按钮初始即可点（默认选当前 HEAD，零输入能建） */
        out.submit = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('.wtpick button'))
          const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
          if (!primary) return null
          return { text: primary.textContent.trim(), disabled: primary.disabled }
        })
        /* ④ 摘要只有「建在」一行（路径），名字已是上面那个可编辑输入框。
           名字由 precheck 回显填入、路径由 precheck 算，渲染层不拼（A22 不许覆盖已有目录）。 */
        out.summary = await page.evaluate(() => {
          const el = document.querySelector('.wtpick')
          const txt = el ? el.textContent : ''
          return { text: txt.replace(/\s+/g, ' ').trim().slice(0, 300), hasPath: txt.includes('deva-worktrees/') }
        })
        /* ④b 改名后建出来的分支必须是用户写的那个（本轮改动的核心）。
             顺序：先改名 → 等探测落定 → 再取基线 → 点建。
             不断言这一步就等于没验「名字能改」——判据会绿，功能可能没接上。 */
        await page.evaluate(() => {
          const els = Array.from(document.querySelectorAll('.wtpick input'))
          const el = els[1]
          if (!el) throw new Error('分支名输入框不存在')
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(el, 'my-own-name')
          el.dispatchEvent(new Event('input', { bubbles: true }))
        })
        /* 防抖 350ms + 一次 IPC：等改名后的探测落定 */
        await new Promise((r) => setTimeout(r, 900))
        out.renamed = await page.evaluate(() => {
          const els = Array.from(document.querySelectorAll('.wtpick input'))
          const sumEl = document.querySelector('.wtpick__sum')
          return {
            value: els[1] ? els[1].value : null,
            /* 同步取摘要：改名后两者必须一致（P4 的时段断言靠这条先钉住稳定态）。 */
            summaryText: sumEl ? sumEl.textContent.replace(/\s+/g, ' ').trim() : null
          }
        })

        /* ⑤ 真点主按钮 → 走到 create */
        const beforeCalls = await page.evaluate(() => window.__calls.create)
        await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('.wtpick button'))
          const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
          if (primary) primary.click()
        })
        await new Promise((r) => setTimeout(r, 600))
        out.afterCreate = await page.evaluate(() => ({
          createCalls: window.__calls.create,
          created: window.__created,
          createdPath: window.__createdPath,
          closed: window.__closed
        }))
        out.beforeCreateCalls = beforeCalls
        return out
      }
    })

    check(pageErrors.length === 0, `页面无运行期错误 :: ${pageErrors.join(' | ') || 'none'}`)

    /* P1：渲染的是产品文件，不是副本。
       期望值用**产品文件去扩展名后的绝对路径**，与 entrySource 里 import 的那个字符串同形。
       这条与末尾的 md5 比对各管一半：md5 管「文件没被改」，这条管「被渲染的就是它」。 */
    const expectedEntry = PROD_PICKER.split('\\').join('/').replace(/\.tsx$/, '')
    check(result.entry === expectedEntry, `P1 渲染入口就是产品文件 :: ${JSON.stringify(result.entry)}`)

    /* P1b 打包清单：esbuild 这一次**真的**把产品文件打进去了。
       上一条读的是组件自己写进 window 的字符串，证明的是「让它 import 谁」；
       这一条读的是打包器的清单，证明的是「实际打了谁」。两条各管一半，缺一条都能被绕。 */
    const inputs = (build && build.inputs) || []
    const norm = (p) => p.split('\\').join('/').toLowerCase()
    const packed = inputs.map(norm)
    check(
      packed.some((p) => p.endsWith('/redesign/newworktreepicker.tsx')),
      `P1b 打包清单含产品组件 :: ${packed.filter((p) => p.includes('newworktreepicker')).join(', ') || '未找到'}`
    )
    /* 反向：清单里不该出现任何副本（`__w7probe_` / `__probe_`）。 */
    check(
      !packed.some((p) => /__(w7)?probe_/.test(p)),
      `P1b 打包清单不含探针副本 :: ${packed.filter((p) => /__(w7)?probe_/.test(p)).join(', ') || 'clean'}`
    )

    /* P2 静止性：浮层开着不动，precheck 不该被反复调用。
       R1 之前依赖里有 `ready?.check`，构成「effect→probe→setReady→effect」闭环，
       这条会红；删掉依赖后应当静止。阈值给 +1 的余量（一次在途请求可能刚好回来）。 */
    check(
      result.calls && result.calls.after - result.calls.before <= 1,
      `P2 浮层静止时 precheck 不自激 :: before=${result.calls?.before} after=${result.calls?.after}`
    )

    /* P3 n 层树：五个用例都必须指回主检出 `D:/code/deva`（noFocus 那支除外，它本就该是项目目录）。
       最关键的是 `freshNonNull` / `freshCaseDiff`——快照没回来时仍要挡住。 */
    const rr = result.repoRoot || {}
    const MAIN = 'D:/code/deva'
    check(rr.freshNonNull === MAIN, `P3 刚建完立刻再点仍解析到主检出（快照未回） :: ${rr.freshNonNull}`)
    /* `freshOther` 说明纯函数拿到「不匹配的 fresh」时只能退化成用它自己。
       这不是缺陷，是分工：**匹配哪条 fresh 是组件层的事**（`freshWorktreesRef` 是 Map，
       每个建过的目录都记着，按焦点查出对应那条）。这里把它钉成期望值，
       免得以后有人把 Map 改回单槽位、还指望纯函数兜住（R2 finding W7-R2-02）。 */
    check(
      rr.freshOther === 'D:/code/deva-worktrees/d-2',
      `P3 纯函数对不匹配的 fresh 退化为用它自己（匹配交由组件层 Map） :: ${rr.freshOther}`
    )
    check(rr.freshCaseDiff === MAIN, `P3 同一目录的不同写法也认 :: ${rr.freshCaseDiff}`)
    check(rr.snapshotHit === MAIN, `P3 快照已回来时走记录里的 repoRoot :: ${rr.snapshotHit}`)
    check(rr.mainItself === MAIN, `P3 挂的是主目录本身时用自己 :: ${rr.mainItself}`)
    check(rr.noFocus === MAIN, `P3 没有 focus 时用当前项目目录 :: ${rr.noFocus}`)

    check(!!result.box, '起点选择器真的渲染出来了（.wtpick）')
    if (result.box) {
      /* 340 是原型定稿的宽度。给 ±20 容差：图标/字体差异会让它浮动几个 px，
         但「铺满对话宽度」（700+）或「窄到看不清」（<300）必须被抓到。 */
      check(Math.abs(result.box.w - 340) <= 20, `选择器宽度贴着 340 :: 实际 ${result.box.w}px`)
      check(result.box.pos === 'absolute', `选择器是浮层（position:absolute），不是文档流 :: ${result.box.pos}`)
      /* 小：绝不能铺满输入盒宽度。输入盒 740，浮层不超过它一半才算「极小」。 */
      check(result.box.w < 740 / 2, `选择器确实是"极小"（远窄于输入盒 740） :: ${result.box.w}px`)
    }

    check(!!result.baseInput, '起点字段存在')
    if (result.baseInput) {
      check(result.baseInput.hasCfInput, `起点输入框用的是 .cf-input（不是手写 input） :: class="${result.baseInput.cls}"`)
    }
    /* 分支名可编辑：两个输入框、第二个是 .cf-input、默认可写且有值。 */
    const ni = result.nameInput || {}
    check(ni.count === 2, `浮层里是两个输入框（起点 + 分支名） :: ${ni.count}`)
    check(!!ni.hasCfInput, '分支名输入框用的是 .cf-input')
    check(ni.readOnly === false, '分支名输入框可编辑（不是只读摘要）')
    check(typeof ni.value === 'string' && ni.value.length > 0, `分支名默认已填入派生值 :: ${JSON.stringify(ni.value)}`)

    /* 改名后 create 收到的必须是用户写的那个名字。
       这一条是「名字能改」的唯一硬证据：输入框显示 `my-own-name` 却仍用派生名建，
       就是「显示的值与实际用的值不是同一个」。 */
    check(result.renamed?.value === 'my-own-name', `改名后输入框保留用户写的值 :: ${JSON.stringify(result.renamed?.value)}`)
    check(
      result.afterCreate?.created?.branch === 'my-own-name',
      `create 收到的分支名就是用户改的那个 :: ${JSON.stringify(result.afterCreate?.created?.branch)}`
    )

    check(!!result.submit, '主按钮存在')
    if (result.submit) {
      /* 默认选当前 HEAD → 第一帧就该能点。要是它默认禁用，用户会盯着一个点不动的按钮。 */
      check(result.submit.disabled === false, `主按钮第一帧即可点（默认选当前分支） :: disabled=${result.submit.disabled}`)
    }

    check(
      result.summary.hasPath,
      `摘要里给出真实路径（来自 precheck，不是渲染层拼的） :: ${result.summary.text.slice(0, 120)}`
    )
    /* 摘要里的路径必须是**当前名字**算出来的那个，不是一个固定值。
       这条与下面 `createdPath` 那条各管一半：这条断「摘要跟着名字走」，那条断「建完回报的也是它」。 */
    check(
      (result.renamed?.summaryText || '').includes('deva-worktrees/my-own-name'),
      `摘要路径跟着用户改的名字走 :: ${JSON.stringify(result.renamed?.summaryText)}`
    )

    check(result.afterCreate.createCalls > result.beforeCreateCalls, `点主按钮真的调了 worktree.create :: ${result.beforeCreateCalls} → ${result.afterCreate.createCalls}`)
    check(!!result.afterCreate.created, 'create 收到了请求体')
    if (result.afterCreate.created) {
      const req = result.afterCreate.created
      /* 这几条是契约的硬要求：path 必须是 precheck 给的那个、branch 不能空
         （git worktree add -b <branch>，空分支名直接报 usage）。 */
      check(typeof req.path === 'string' && req.path.length > 0, `create.path 非空 :: ${JSON.stringify(req.path)}`)
      check(typeof req.branch === 'string' && req.branch.length > 0, `create.branch 非空（空值会让 git 报 usage） :: ${JSON.stringify(req.branch)}`)
      check(req.repoRoot === 'D:/code/deva', `create.repoRoot 传的是主目录 :: ${JSON.stringify(req.repoRoot)}`)
      check(req.confirmedDirty === true, `confirmedDirty 显式传了 true（dirty 只警示不拦截） :: ${req.confirmedDirty}`)
    }
    check(
      result.afterCreate.createdPath === `D:/code/deva-worktrees/${result.afterCreate.created?.branch}`,
      `onCreated 收到的路径与 create 的分支名一致（同一个 precheck 结果） :: ${JSON.stringify(result.afterCreate.createdPath)} / ${JSON.stringify(result.afterCreate.created?.branch)}`
    )
    check(result.afterCreate.closed === true, '建好之后浮层自己收起了')
  }

  /* ── 反向探针：判据对「做错的实现」必须变红 ──
 * 每条探针都改动**组件副本**（绝不碰产品文件——见 p_fd492992：注入验证只改副本）。
 * 副本放在与原文件同目录、换名，跑完即删；换到别处会因相对 import 解析不到而「全红」，那是假红。
 */
console.log('\n── 反向探针（每条都该被抓到）──')

/**
 * 在临时副本上做破坏，跑一遍，用 `isCaught` 判断判据是否抓到了。
 * `isCaught` 返回 true = 抓到了 = 探针成立（说明判据有鉴别力，不是恒 PASS）。
 */
async function probe(name, mutate, isCaught, ipcOpts = {}, targetFile = PICKER, driveOverride = null) {
  const src = fs.readFileSync(targetFile, 'utf8')
  const broken = mutate(src)
  if (broken === src) {
    check(false, `[探针] ${name} → 破坏点没找到（正则已漂移，这条等于没测）`)
    return
  }
  /* 破坏的若是 css：直接改产品 css 是不允许的（注入验证只改副本）。
     这里把改坏的 css 作为**样式注入串**传给入口，不落盘任何产品文件。 */
  const isCss = targetFile.endsWith('.css')
  if (isCss) {
    const { result } = await runInBrowser({
      entry: PICKER,
      entrySource: entrySource({ ...ipcOpts, cssOverride: broken }),
      settleMs: 1200,
      drive: async (page) => ({
        box: await page.evaluate(() => {
          const el = document.querySelector('.wtpick')
          if (!el) return null
          return { w: Math.round(el.getBoundingClientRect().width), pos: getComputedStyle(el).position }
        }),
        submit: await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('.wtpick button'))
          const p = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
          return p ? { disabled: p.disabled } : null
        }),
        created: await page.evaluate(() => window.__created),
        closed: await page.evaluate(() => window.__closed)
      })
    })
    check(isCaught(result), `[探针] ${name}`)
    return
  }
  /* 副本必须与原文件**同目录**：组件里是 './worktree-picker.css' 这类相对引用，
   拷到别处 esbuild 解析不到（实测报 Could not resolve）。
   代价是它短暂落在产品源码目录里——所以：① 用 __ 前缀 + PROBE 命名，肉眼可辨；
   ② `finally` 里必删；③ 跑完断言目录里没有残留（否则一次崩溃就把它留在仓库里）。 */
  const copy = join(R, 'redesign/__w7probe_NewWorktreePicker.tsx')
  fs.writeFileSync(copy, broken)
  try {
    const { result, pageErrors } = await runInBrowser({
      entry: copy,
      entrySource: entrySource({ ...ipcOpts, pickerPath: copy }),
      settleMs: 1200,
      drive: driveOverride
        ? async (page) => {
            /* 探针自带的动作：这一步是探针「真做事」的地方，不做事就会恒 PASS。 */
            const r = await driveOverride(page)
            return {
              box: await page.evaluate(() => {
                const el = document.querySelector('.wtpick')
                if (!el) return null
                return { w: Math.round(el.getBoundingClientRect().width), pos: getComputedStyle(el).position }
              }),
              submit: await page.evaluate(() => {
                const btns = Array.from(document.querySelectorAll('.wtpick button'))
                const p = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
                return p ? { disabled: p.disabled } : null
              }),
              created: await page.evaluate(() => window.__created),
              closed: await page.evaluate(() => window.__closed),
              ...r
            }
          }
        : async (page) => {
            /* 统一先点一次主按钮：三条 tsx 探针（空分支名 / 失败当成功）都要走到 create
               才对得上。第一版漏了这一步，于是 created 恒为 null，三条探针全部「没抓到」——
               那是探针自己没做事，不是判据没鉴别力。 */
            await page.evaluate(() => {
              const btns = Array.from(document.querySelectorAll('.wtpick button'))
              const p = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
              if (p) p.click()
            })
            await new Promise((r) => setTimeout(r, 500))
            return {
              box: await page.evaluate(() => {
                const el = document.querySelector('.wtpick')
                if (!el) return null
                return { w: Math.round(el.getBoundingClientRect().width), pos: getComputedStyle(el).position }
              }),
              submit: await page.evaluate(() => {
                const btns = Array.from(document.querySelectorAll('.wtpick button'))
                const p = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
                return p ? { disabled: p.disabled } : null
              }),
              created: await page.evaluate(() => window.__created),
              closed: await page.evaluate(() => window.__closed)
            }
          }
    })
    check(isCaught({ ...result, pageErrors }), `[探针] ${name}`)
    if (process.env.W7_PROBE_DEBUG) {
      console.log('    [debug]', name, '→', JSON.stringify({ created: result.created, closed: result.closed, submit: result.submit, before: result.submitBeforeTyping, errs: pageErrors }))
    }
  } finally {
    fs.rmSync(copy, { force: true })
  }
}

/* ① 浮层改成文档流里的块（不再"浮"在输入框上方）——破坏的是 css 原文，不是 tsx */
await probe(
  '浮层改成文档流（position:static）',
  (s) => s.replace(/position: absolute;/, 'position: static;'),
  (r) => r.box !== null && r.box.pos === 'static',
  {},
  join(R, 'redesign/worktree-picker.css')
)

/* ② 起点无效时主按钮必须禁用。
   这是**真缺陷**的守门：`probe()` 失败曾经只 `setFail` 而不清 `ready`，
   于是界面写着「起点不存在」、按钮却亮着，点下去用**旧起点**建出工作区——
   用户看到的起点与实际用的起点不是同一个。

   探针的 mutate 就是把这个缺陷改回来（删掉 `setReady(null)`），
   判据断「主按钮禁用」。若判据写 `created !== null` 则永远为假（起点无效时 create 根本不会被调用、
   `created` 恒 null），那种写法无法证伪，等于没测。 */
await probe(
  '起点无效时主按钮仍可点（不清 ready）',
  (s) => s.replace(/applyReady\(null\)(\r?\n)\s*setFail\(toFail\(res, t\)\)/, 'setFail(toFail(res, t))'),
  (r) => r.submit !== null && r.submit.disabled === false,
  { breakPrecheck: true },
  PICKER,
  /* 探针必须**真的把起点改成无效值**，否则走不到失败分支（第一版没这一步，
     桩条件又写错，探针一路建成功，判据恒 PASS —— 属于「探针没做事」）。 */
  async (page) => {
    /* 先等**首次探测成功**（`ready` 建立、按钮可点），再改成无效起点。
       顺序反了就没意义：一上来就改，`ready` 从未建立过，删不删 `setReady(null)`
       按钮都是禁用的 —— 探针测不到那个缺陷（实测）。 */
    await new Promise((r) => setTimeout(r, 600))
    const before = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.wtpick button'))
      const p = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
      return p ? { disabled: p.disabled } : null
    })
    /* 用 React 的 value setter 改值，否则 React 看不到变化（`el.value = x` 不触发 onChange）。 */
    await page.evaluate(() => {
      const el = document.querySelector('.wtpick input')
      if (!el) throw new Error('起点输入框不存在')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(el, 'no-such-branch')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    /* 防抖 350ms + 一次 IPC：等 900ms 让失败态落定 */
    await new Promise((r) => setTimeout(r, 900))
    return { submitBeforeTyping: before }
  }
)

/* ③ branch 传空串（git worktree add -b 空名会报 usage） */
await probe(
  'create 传空分支名',
  (s) => s.replace(/branch: target\.branch,/, "branch: '',"),
  (r) => r.created !== null && r.created.branch === ''
)

/* ④ create 失败却当成功（界面以为建好了、磁盘没有） */
await probe(
  'create 失败却当成功',
  (s) => s.replace(/(const submit = useCallback\(async \(\): Promise<void> => \{[\s\S]*?)if \(res\.ok\) \{/, '$1if (true) {'),
  (r) => r.created !== null && r.closed === true,
  { breakCreate: true }
)
  /* ── P4 时序：改名后**立刻**提交，建出来的必须也是新名字 ──
 *
 * R3 finding W7-R3-01 的正题。上面主用例的 `④b` 特意等了 900ms，看到的只是「等够久的
 * 稳定状态」；真实打字每字符约 40ms，敲完到回车远小于 350ms 防抖 + IPC，
 * 那个窗口判据根本没走到。产品在修复前的表现是：输入框显示新名字、create 收到旧名字。
 *
 * 单独一段会话而不是塞进主用例：这一段会真的建一次并关掉浮层，
 * 与主用例共用会话会让后面的断言点不到按钮。
 */
{
  const { result, pageErrors } = await runInBrowser({
    entry: PICKER,
    entrySource: entrySource(),
    settleMs: 1200,
    drive: async (page) => {
      const out = {}
      /* 改名并**零等待**点主按钮——模拟「打完字立刻回车」 */
      out.atOnce = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('.wtpick input'))
        const el = els[1]
        if (!el) return { missing: true }
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(el, 'timing-race-name')
        el.dispatchEvent(new Event('input', { bubbles: true }))
        const btns = Array.from(document.querySelectorAll('.wtpick button'))
        const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
        const before = { disabled: primary ? primary.disabled : null, shown: el.value }
        /* 按钮此刻应当已经被按住（`checking` 立刻为 true），点不动就不该有 create */
        if (primary && !primary.disabled) primary.click()
        return before
      })
      await new Promise((r) => setTimeout(r, 1600))
      out.after = await page.evaluate(() => ({
        shown: (() => {
          const els = Array.from(document.querySelectorAll('.wtpick input'))
          return els[1] ? els[1].value : null
        })(),
        created: window.__created,
        createCalls: window.__calls.create
      }))
      return out
    }
  })
  check(pageErrors.length === 0, `P4 页面无运行期错误 :: ${pageErrors.join(' | ') || 'none'}`)
  /* 名字一改，按钮必须立刻按住（不给用户「敲完立刻回车」踩旧值的窗口）。 */
  check(result.atOnce?.disabled === true, `P4 改名瞬间主按钮即被按住 :: disabled=${JSON.stringify(result.atOnce?.disabled)}`)
  /* 若真被点到了（按住失效），建出来的名字必须是新的，不能是旧名。 */
  const timedCreated = result.after?.created
  if (timedCreated) {
    check(
      timedCreated.branch === 'timing-race-name',
      `P4 立刻提交建出的分支名是新的（不是旧值） :: ${JSON.stringify(timedCreated.branch)}`
    )
  } else {
    /* 没建也合格：按钮按住了，点不动。记录清楚，不静默跳过。 */
    check(result.after?.createCalls === 0, `P4 按钮按住时没发起 create :: ${result.after?.createCalls}`)
  }
}

/* ── P5 清空名字后点建，不能悄悄用旧名建 ──
 *
 * R3 finding W7-R3-03。修复前：清空 → 按钮变灰（对的）→ 鼠标点按钮 →
 * `onBlur` 先把旧名填回、按钮重新变亮 → 点下去建出**旧名**。
 * 用户看到的是「空 → 不能建」，实际发生的是「悄悄填回旧名 → 建了」。
 *
 * 断言取「输入框仍为空 + 没有发起 create」：两件事都必须成立。
 * 只断言「按钮灰」不够——灰过之后又被点亮的全过程不会出现在任何一张快照里。
 */
{
  const { result, pageErrors } = await runInBrowser({
    entry: PICKER,
    entrySource: entrySource(),
    settleMs: 1200,
    drive: async (page) => {
      const out = {}
      /* 默认视口 800×600：浮层（`.wtpick`，向上浮 8px）高约 400px，贴在页面底部时
         主按钮会跑到视口外（实测 top=-34），真实鼠标点击就打到别处、把浮层关掉。
         这是判据环境的视口问题，不是产品缺陷——给出足够高度。 */
      await page.setViewport({ width: 900, height: 1000 })
      await new Promise((r) => setTimeout(r, 200))
      /* 清空名字：spread 里唯一一个能清空的输入框就是分支名 */
      out.cleared = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('.wtpick input'))
        const el = els[1]
        if (!el) return { missing: true }
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(el, '')
        el.dispatchEvent(new Event('input', { bubbles: true }))
        const btns = Array.from(document.querySelectorAll('.wtpick button'))
        const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
        return { value: el.value, disabled: primary ? primary.disabled : null }
      })
      /* 现在**真的去点**主按钮：blur 会先跑。修复前这一步会把旧名填回。
         用 mousedown+mouseup 触发真实焦点迁移，而不是只 click()——
         click() 在某些实现里不产生 blur，那会让缺陷藏起来。 */
      /* 现在**用真实鼠标点主按钮**：`page.mouse` 会产生真正的焦点迁移，
         这正是 `onBlur` 的 `relatedTarget` 有值的场景。用 DOM 派发 `MouseEvent`
         测不到它：实测点击 disabled 按钮时浏览器不迁移焦点（`blurCount` 恒 0），
         断言于是变成「什么都没发生」，永远绿。 */
      const box = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('.wtpick input'))
        const btns = Array.from(document.querySelectorAll('.wtpick button'))
        const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
        if (!primary) return null
        /* 浮层可能超出视口（实测按钮 top=-34），负坐标点下去会命中别处、
           把浮层关掉，断言于是读到「浮层没了」。必须先滚进来。 */
        primary.scrollIntoView({ block: 'center' })
        els[1]?.focus()
        const r = primary.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      /* 找不到主按钮就**必须报错**，不能静默跳过：跳过之后 `valueAfterPress` 读到 `''`、
         `createCalls` 读到 `0`，三条断言全绿——这正是「断言等于什么都没发生」的形态
         （R4 finding W7-R4-08；我第一版用 DOM 派发鼠标事件时踩的就是它）。 */
      check(box !== null, 'P5 能定位到主按钮并真的点它（否则后面几条读到的都是空值）')
      if (box) await page.mouse.click(box.x, box.y)
      /* React 的 onBlur 走 setState，必须等一帧才能读到回填后的值。 */
      await new Promise((r) => setTimeout(r, 200))
      out.pressed = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('.wtpick input'))
        const btns = Array.from(document.querySelectorAll('.wtpick button'))
        const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
        return {
          valueAfterPress: els[1] ? els[1].value : null,
          disabledAfterPress: primary ? primary.disabled : null
        }
      })
      await new Promise((r) => setTimeout(r, 900))
      out.final = await page.evaluate(() => ({
        shown: (() => {
          const els = Array.from(document.querySelectorAll('.wtpick input'))
          return els[1] ? els[1].value : null
        })(),
        created: window.__created,
        createCalls: window.__calls.create
      }))
      return out
    }
  })
  check(pageErrors.length === 0, `P5 页面无运行期错误 :: ${pageErrors.join(' | ') || 'none'}`)
  /* 清空之后按钮必须灰（这一条修复前就是对的，留着防回归） */
  check(result.cleared?.disabled === true, `P5 清空名字后主按钮变灰 :: disabled=${JSON.stringify(result.cleared?.disabled)}`)
  /* 核心：点下去不能把旧名填回来。 */
  check(
    result.pressed?.valueAfterPress === '',
    `P5 点主按钮不会把旧名填回输入框 :: ${JSON.stringify(result.pressed?.valueAfterPress)}`
  )
  /* 也不能悄悄建出旧名。 */
  check(result.final?.createCalls === 0, `P5 清空后不会发起 create :: ${result.final?.createCalls}`)
}

/* ── P6 时段断言：按钮亮着的**每一刻**，名字都必须已被探测 ──
 *
 * **这条判据的能力边界要说清楚，别当成万能防线。**
 *
 * **它能抓到什么、抓不到什么（实测清单，别再靠猜）**
 *
 * | 变异 | P6 |
 * | --- | --- |
 * | 名字路径的 `finally` 去掉 `seq` 守卫（收尾被拆）+ 门禁回退看 `checking` | **红**——30 个违例，首个 `t=705ms shown="sample-second" 摘要=".../sample-first"` |
 * | 仅门禁回退看 `checking`（名字路径守卫完好） | 绿 |
 * | 仅 `setBranch(res.branch)` 无条件回写 | 绿 |
 *
 * 也就是说它守的是「**名字路径的收尾守卫不得被拆掉**」——那正是 R4-01 的真实成因：
 * 名字探测回来时 `seq !== seqRef.current`，被判为过期而跳过收尾，`checking` 提前解假。
 * 不守的是「门禁单独回退」：因为 `checking` 只在探测成功后才解假，那一刻摘要也已更新，
 * 不存在错配窗口。**不要把这段当成万能防线**：真正的结构保障是
 * `canSubmit` 只看名字比对（让错配不可能），P4 + 主用例 ④b 守行为。
 *
 * （上一版这里写的「试了三种变异都没红」是错的：其中「名字路径 finally 改无条件」
 * 实际会红，当时是变异构造没命中。R5 审查逐个变异实测后纠正了这一点。）
 *
 * 采样为什么必须慢 precheck（800ms）：真实窗口 = 两次改名间隔 − 探测耗时。
 * 探测即时返回时窗口缩到几毫秒，15ms 采样会整个跳过（实测 0ms 延迟下 0 个可点样本）。
 */
{
  const { result, pageErrors } = await runInBrowser({
    entry: PICKER,
    entrySource: entrySource({ precheckDelay: 800 }),
    settleMs: 1600,
    drive: async (page) => {
      const out = {}
      out.samples = await page.evaluate(async () => {
        const pick = () => {
          const els = Array.from(document.querySelectorAll('.wtpick input'))
          const btns = Array.from(document.querySelectorAll('.wtpick button'))
          const sum = document.querySelector('.wtpick__sum')
          const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
          return {
            el: els[1],
            primary,
            /* 摘要文案里含 `ready.check.path`，末段就是「已探测的名字」 */
            sumText: sum ? sum.textContent.replace(/\s+/g, ' ').trim() : ''
          }
        }
        const setText = (el, v) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(el, v)
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        const { el } = pick()
        if (!el) return { missing: true }
        setText(el, 'sample-first')
        /* 等一拍让第一次探测进入在途（350ms 防抖 + 800ms IPC） */
        await new Promise((r) => setTimeout(r, 450))
        setText(el, 'sample-second')
        /*
         * **还要动一次起点**，否则抓不到 R4-01 的竞态。
         *
         * 竞态的形状是：两条路径各有自己的 `seq = ++seqRef.current`，谁推进之后
         * 另一条回来时 `seq !== seqRef.current` 就提前**放弃**自己的收尾。
         * 只改名时，起点那条 effect 没被触发、`seqRef` 不会被推进，竞态不出现——
         * 实测「只改名」这一路即使有窗口，摘要也已随名字更新（无错名），
         * 所以单改名**无法证伪**门禁是否回退（实测：把门禁改回看 `checking` 仍然全绿）。
         * 这里改一次起点，起点探测立刻同步推进 `seqRef`，名字探测随后回来被判为过期。
         */
        const baseInput = document.querySelectorAll('.wtpick input')[0]
        if (baseInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(baseInput, 'feat/worktree-redo')
          baseInput.dispatchEvent(new Event('input', { bubbles: true }))
          /* 再触发一次 input 让 effect 真的跑（值没变时 React 可能不重渲染） */
          setter.call(baseInput, 'feat/worktree-redo ')
          baseInput.dispatchEvent(new Event('input', { bubbles: true }))
          setter.call(baseInput, 'feat/worktree-redo')
          baseInput.dispatchEvent(new Event('input', { bubbles: true }))
        }

        const samples = []
        const t0 = Date.now()
        /* 采样窗口必须盖住**两次探测都回来**：A 在 350+800=1150ms、B 在 450+350+800=1600ms。
           只采 1400ms 的话 B 还没回来，全程 `checking` 为 true、按钮一直灰，
           可点样本里不会出现「名字已变、摘要未变」的组合（实测：窗口太短时缺陷变体也全绿）。 */
        while (Date.now() - t0 < 2400) {
          const p = pick()
          samples.push({
            t: Date.now() - t0,
            disabled: p.primary ? p.primary.disabled : null,
            shown: p.el ? p.el.value : null,
            sum: p.sumText
          })
          await new Promise((r) => setTimeout(r, 15))
        }
        return { samples }
      })
      return out
    }
  })
  check(pageErrors.length === 0, `P6 页面无运行期错误 :: ${pageErrors.join(' | ') || 'none'}`)

  const samples = result.samples?.samples || []
  /* 采样本身要有效：不能空转（否则「一条违例都没有」是因为什么都没采到）。 */
  check(samples.length >= 40, `P6 采样点足够多（不然『没抓到违例』可能是没采到） :: ${samples.length} 个`)
  const clickable = samples.filter((s) => s.disabled === false)
  /* 也必须真的出现过可点的时刻：否则「改名后一直灰」也会让违例数为 0。 */
  check(clickable.length > 0, `P6 采样期间按钮确实亮过（否则违例为 0 是假绿） :: ${clickable.length}/${samples.length}`)

  /* 正题：按钮亮着的每一刻，输入框名字必须等于摘要里已探测的名字。 */
  const tail = (p) => (p || '').split('/').filter(Boolean).pop() || ''
  const violations = clickable.filter((s) => s.shown !== tail(s.sum))
  check(
    violations.length === 0,
    `P6 按钮亮着的每一刻名字都已被探测（R4-01 的时段洞） :: ${violations.length} 个违例` +
      (violations.length ? `，首个 t=${violations[0].t}ms shown=${JSON.stringify(violations[0].shown)} 摘要=${JSON.stringify(violations[0].sum)}` : '')
  )
}
  /* ── P7 建过的每个工作区都记得（#6：逻辑已抽到 fresh-worktrees.ts，判据直接测真身） ──
 *
 * 缺陷形态：`fresh` 只记「最近建的那一个」。三步序列「建 A → 建 B → 回到 A」
 * 里 `fresh` 记的是 B、`focus` 是 A，匹配不上就退化成 A 自己，`worktreeRepoRoot`
 * 判成 A 的工作区目录 → 再建一层 → 悄悄长出 n 层树。
 *
 * 三半各管一件事：
 * - **P7a 接线守卫**：组件真的 import / 调用 `useFreshWorktrees()`，把 `remember` 与 `find` 接在
 *   `worktreeRepoRoot` 上，且不再内联旧 Map —— 保证 P7b 测的那份实现就是产品在跑的那份。
 * - **P7b 三步序列（行为）**：在浏览器里直接 import 产品的 `useFreshWorktrees()`，跑「建 A → 建 B →
 *   回到 A / B」，断言解析到主检出；重渲染后记忆仍在（hook 的 ref 没被重建）。
 * - **P7c 反向探针**：把 `fresh-worktrees.ts` 的副本改成单槽位 / `repoRoot` 取 `p` / `samePath` 短路，
 *   同一段序列必须给出错误答案（被抓住）——证明 P7b 对「形状对、语义错」有鉴别力。
 */
{
  /* 剥注释再断言：本仓注释爱写「原来错在哪」，不剥的话注释里的旧代码名也会让正则绿。 */
  const shellSrc = stripComments(fs.readFileSync(SHELL, 'utf8'))
  check(
    /import\s*\{\s*useFreshWorktrees\s*\}\s*from\s*'\.\/fresh-worktrees'/.test(shellSrc),
    'P7a 组件 import 抽出的 fresh-worktrees 模块（判据测的就是它在跑的那份）'
  )
  check(
    /const\s+freshWorktrees\s*=\s*useFreshWorktrees\(\)/.test(shellSrc),
    'P7a 组件调用 useFreshWorktrees() 拿记忆表'
  )
  check(
    /fresh:\s*freshWorktrees\.find\(focus\)/.test(shellSrc),
    'P7a 解析主检出时用 find(focus) 查记忆表'
  )
  check(
    /freshWorktrees\.remember\(path,\s*worktreeRepoRoot \?\? path\)/.test(shellSrc),
    'P7a 建完把 (目录 → 主检出) 写进记忆表（右侧是主检出，不是刚建的目录本身）'
  )
  check(
    !/freshWorktreesRef/.test(shellSrc) && !/new Map<string,\s*string>\(\)/.test(shellSrc),
    'P7a 旧的组件体内联 Map 已移除（不留两套实现）'
  )

  const { result, pageErrors } = await runFreshSequence(FRESH)
  check(pageErrors.length === 0, `P7b 页面无运行期错误 :: ${pageErrors.join(' | ') || 'none'}`)
  const expectedFreshEntry = FRESH.split('\\').join('/').replace(/\.ts$/, '')
  check(
    result.entry === expectedFreshEntry,
    `P7b 测的是产品 fresh-worktrees 模块 :: ${JSON.stringify(result.entry)}`
  )
  const seq = result.seq || {}
  check(seq.backToA === 'D:/code/deva', `P7b 建 A → 建 B → 回到 A 仍解析到主检出（不长 n 层树） :: ${seq.backToA}`)
  check(seq.backToB === 'D:/code/deva', `P7b 回到 B 同样解析到主检出 :: ${seq.backToB}`)
  check(seq.caseDiff === 'D:/code/deva', `P7b 同一目录的不同写法（大小写 / 斜杠）也认 :: ${seq.caseDiff}`)
  check(seq.unknown === 'D:/code/other-dir', `P7b 没建过的目录不误认（回落它自己） :: ${seq.unknown}`)
  /* 这条证明「三步序列真的能区分两种实现」：单槽位必须给出不同答案，
     否则 P7b 通过就只是因为两条路都走通了，什么都没验。 */
  check(
    seq.singleSlot !== seq.backToA,
    `P7b 单槽位实现会给出不同答案（说明三步序列真有鉴别力） :: Map=${seq.backToA} 单槽位=${seq.singleSlot}`
  )

  /* P7c 反向探针：每条都该被抓住 */
  await probeFresh('单槽位（只记最近一个）', (s) =>
    s.replace('map.set(path, repoRoot)', 'map.clear()\n  map.set(path, repoRoot)')
  )
  await probeFresh('记的方向反了（repoRoot 取 p 不取 root）', (s) =>
    s.replace('return { path: p, repoRoot: root }', 'return { path: p, repoRoot: p }')
  )
  await probeFresh('samePath 匹配被恒假短路', (s) =>
    s.replace('if (samePath(p, focus))', 'if (false && samePath(p, focus))')
  )
}
  const after = { picker: md5(PICKER), composer: md5(COMPOSER), shell: md5(SHELL), fresh: md5(FRESH) }
  check(
    before.picker === after.picker &&
      before.composer === after.composer &&
      before.shell === after.shell &&
      before.fresh === after.fresh,
    'P1 产品文件在判据期间未被改动（含未被换成注入副本）'
  )
  /* 探针的副本短暂落在产品源码目录里（同目录才能解析相对 import）。
     这里断言它没有残留：一次崩溃或 Ctrl-C 就会把它留在仓库里，而上面的 md5 白名单照不出来。 */
  const leftovers = fs.readdirSync(join(R, 'redesign')).filter((f) => f.startsWith('__w7probe_'))
  check(leftovers.length === 0, `探针副本没有残留在产品目录 :: ${leftovers.join(', ') || 'clean'}`)

  console.log(`\n==RESULT== ${total - fails.length}/${total} 通过`)
  if (fails.length) {
    console.log('\n失败项：')
    fails.forEach((f) => console.log(' -', f))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('判据自身异常（不等于被判定为红）：', e)
  process.exit(2)
})
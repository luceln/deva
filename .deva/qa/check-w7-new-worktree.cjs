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
const COMPOSER = join(R, 'redesign/Composer.tsx')
const SHELL = join(R, 'redesign/ChatFirstShell.tsx')
const md5 = (p) => createHash('md5').update(fs.readFileSync(p)).digest('hex')

/**
 * 浏览器入口：把真组件挂上去，并注入 IPC 边界。
 *
 * `window.deva` 的其余部分由 `stub-env.cjs` 提供；这里只补 worktree 与 git 两组——
 * 它们不在 stub 里（W7 才第一次从渲染层调 worktree.create）。
 */
function entrySource(opts = {}) {
  const {
    /* 探针：把 precheck 的成功结果改成「起点不存在」，看判据会不会跟着红 */
    breakPrecheck = false,
    /* 探针：create 返回失败（模拟「磁盘写不动」），界面对了吗 */
    breakCreate = false,
    /* 探针用：把入口换成组件副本（同目录换名，相对 import 仍能解析） */
    pickerPath = PICKER,
    /* 探针用：用改坏的 css 顶替真样式（不落盘产品文件） */
    cssOverride = null
  } = opts
  return `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { NewWorktreePicker } from '${pickerPath.split('\\').join('/').replace(/\.tsx$/, '')}'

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
const PATH = 'D:/code/deva-worktrees/d-2'
const BRANCH = 'worktree-d-2'

const calls = { precheck: 0, create: 0, branches: 0 }
window.__calls = calls
window.__created = null
window.__closed = false

window.deva = Object.assign(window.deva || {}, {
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
      /* 起点不存在的失败态：只在探针里走 */
      if (${breakPrecheck ? 'true' : 'false'} && req && req.baseRef) {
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
        path: PATH,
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
  return React.createElement('div', { className: 'cf-composer__inner', style: { position: 'relative', height: '200px', width: '740px' } },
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

async function main() {
  const onlyProbe = process.argv.includes('--probe')

  /* ── P1 自证：产品文件在判据期间没被换掉 ── */
  const before = { picker: md5(PICKER), composer: md5(COMPOSER), shell: md5(SHELL) }

  if (!onlyProbe) {
    const { result, pageErrors } = await runInBrowser({
      entry: PICKER,
      entrySource: entrySource(),
      settleMs: 1200,
      drive: async (page) => {
        const out = {}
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
        /* ③ 主按钮初始即可点（默认选当前 HEAD，零输入能建） */
        out.submit = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('.wtpick button'))
          const primary = btns.find((b) => /建好|创建|新建/.test(b.textContent || ''))
          if (!primary) return null
          return { text: primary.textContent.trim(), disabled: primary.disabled }
        })
        /* ④ 摘要是只读的两行（名字 / 建在），来自 precheck，不是拼的 */
        out.summary = await page.evaluate(() => {
          const el = document.querySelector('.wtpick')
          const txt = el ? el.textContent : ''
          return { text: txt.replace(/\s+/g, ' ').trim().slice(0, 300), hasPath: txt.includes('d-2') }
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

    check(!!result.submit, '主按钮存在')
    if (result.submit) {
      /* 默认选当前 HEAD → 第一帧就该能点。要是它默认禁用，用户会盯着一个点不动的按钮。 */
      check(result.submit.disabled === false, `主按钮第一帧即可点（默认选当前分支） :: disabled=${result.submit.disabled}`)
    }

    check(result.summary.hasPath, `摘要里给出真实路径（来自 precheck，不是渲染层拼的） :: ${result.summary.text.slice(0, 120)}`)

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
    check(result.afterCreate.createdPath === 'D:/code/deva-worktrees/d-2', `onCreated 收到的是 precheck 给的路径 :: ${JSON.stringify(result.afterCreate.createdPath)}`)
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
async function probe(name, mutate, isCaught, ipcOpts = {}, targetFile = PICKER) {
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
  const copy = join(R, 'redesign/__probe_NewWorktreePicker.tsx')
  fs.writeFileSync(copy, broken)
  try {
    const { result, pageErrors } = await runInBrowser({
      entry: copy,
      entrySource: entrySource({ ...ipcOpts, pickerPath: copy }),
      settleMs: 1200,
      drive: async (page) => {
      /* 统一先点一次主按钮：三条 tsx 探针（空分支名 / 失败当成功 / 起点不存在）都要走到 create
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
      console.log('    [debug]', name, '→', JSON.stringify({ created: result.created, closed: result.closed, submit: result.submit, errs: pageErrors }))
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

/* ② 起点不存在时不当失败（precheck 报 bad-base，界面该拦住）
   ⚠ 必须定位到 create 那一处 `if (res.ok)`（371 行），String.replace 默认只改第一处（183 行的
   初始探测），改错了地方等于什么都没测。用「所在函数名」做锚点。 */
await probe(
  '起点不存在却当作成功',
  (s) => s.replace(/(const submit = useCallback\(async \(\): Promise<void> => \{[\s\S]*?)if \(res\.ok\) \{/, '$1if (true) {'),
  (r) => r.created !== null,
  { breakPrecheck: true }
)

/* ③ branch 传空串（git worktree add -b 空名会报 usage） */
await probe(
  'create 传空分支名',
  (s) => s.replace(/branch: check\.branch,/, "branch: '',"),
  (r) => r.created !== null && r.created.branch === ''
)

/* ④ create 失败却当成功（界面以为建好了、磁盘没有） */
await probe(
  'create 失败却当成功',
  (s) => s.replace(/(const submit = useCallback\(async \(\): Promise<void> => \{[\s\S]*?)if \(res\.ok\) \{/, '$1if (true) {'),
  (r) => r.created !== null && r.closed === true,
  { breakCreate: true }
)
  const after = { picker: md5(PICKER), composer: md5(COMPOSER), shell: md5(SHELL) }
  check(
    before.picker === after.picker && before.composer === after.composer && before.shell === after.shell,
    'P1 产品文件在判据期间未被改动（含未被换成注入副本）'
  )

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
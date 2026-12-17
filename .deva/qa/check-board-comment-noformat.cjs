/*
 * 看板评论**不再有格式校验**的判据（#35，2026-12-08 用户拍板）。
 *
 * 背景：三段模板（`## 事实源读取` / `## 关键发现` / `## 待确认口径`）是二开时自造的界面约定，
 * 表现在**每一条 AI 评论上方都挂一条橙色「这份评论缺一段：…」**。用户问「现在所有评论上面都挂着
 * 一条警告，看看微信文章里原始做法是什么」，选了「删掉原有的，改成文章的做法」：
 * `.deva/art/article.md` 3.4 的硬要求是「每条评论都带 commit link、CR link 和验证证据，方便后续回溯」，
 * **不是段落标题必须三段**。所以：删掉缺段警告；「缺失」筛选口径从「没有合规评论」改成「没有评论」；
 * 只在**提交前**用一句**普通灰字**建议「带 sha / 验证结果」，不拦、不挂到已有评论上。
 *
 * ## 判据（真渲染 `BoardCommentThread`，不看源码串）
 *   N1 一条不含任何三段标题的 AI 评论渲染后，页面里**没有任何「缺一段」字样**，也没有 `.bd__cwarn`
 *   N2 `missingKindOf`：有 1 条评论 → `null`；0 条评论 → `'noComment'`
 *   N3 提交前提示：无证据的草稿显示提示且是**普通灰字**；带 sha / 代码块 / PASS 的草稿都不显示
 *   N4 提示不拦提交：无证据草稿点「提交评论」照样发出（onSubmit 被调）
 *
 * ## 反向（`--break=a|b`，esbuild onLoad 改内存里的源码，不动磁盘）
 *   A. `missingKindOf` 改回「按三段判定」→ N2 红（有评论的卡被判成缺东西）
 *   B. 提示换成橙色警告类（`cf-setrow__note--warn`）→ N3 红（灰字断言）
 *
 * 用法：node .deva/qa/check-board-comment-noformat.cjs [--break=a|b]
 * 产物：.deva/qa/dist/comment-noformat/hint.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'comment-noformat')
const THREAD = R('redesign/BoardCommentThread.tsx')
const SHARED = R('redesign/board-shared.ts')
const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''

const CSS_FILES = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

/* 一条**不含任何三段标题**的 AI 评论：正是用户说的那种「所有评论上面都挂着一条警告」的形态。 */
const COMMENTS = [
  {
    id: 'c1',
    authorId: 'general',
    authorName: 'Deva',
    createdAt: 1765000000000,
    body: '原因列那句我按你的意思改了，语气还是偏硬，你再看看。',
    resolved: false
  },
  {
    id: 'c2',
    authorId: 'persona-front',
    authorName: '界面',
    createdAt: 1765000600000,
    body: '补丁在 `3f2a91c`，`node .deva/qa/check-copy-tone.cjs` 跑出来 PASS。',
    resolved: false
  }
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCommentThread } from ${JSON.stringify(THREAD.split(path.sep).join('/'))}
import { missingKindOf, commentHasEvidence } from ${JSON.stringify(SHARED.split(path.sep).join('/'))}

const COMMENTS = ${JSON.stringify(COMMENTS)}
const FENCE_DEMO = ${JSON.stringify('```foo()```')}

/* 判据要能改草稿（触发提交前提示），所以把 setDraft / setEditing 挂到 window。 */
function App() {
  const [draft, setDraft] = React.useState('')
  const [editing, setEditing] = React.useState(true)
  const [submitted, setSubmitted] = React.useState([])
  React.useEffect(() => {
    ;(window as any).__setDraft = setDraft
    ;(window as any).__setEditing = setEditing
    ;(window as any).__submitted = submitted
  }, [submitted])
  return (
    <div className="cf-shell">
      <BoardCommentThread
        comments={COMMENTS as any}
        draft={draft}
        onDraftChange={setDraft}
        onSubmit={() => { ;(window as any).__submitted = [...submitted, draft]; setSubmitted((s) => [...s, draft]); setDraft('') }}
        onResolve={() => {}}
        onReply={async () => {}}
        onDelete={async () => {}}
        editing={editing}
        onEditingChange={setEditing}
        blocked={[]}
        emptyWarn={false}
      />
      {/* 纯函数口径的探针：判据从这里读，不重复实现一遍逻辑。 */}
      <div id="probe-kinds">
        <span id="k-one">{String(missingKindOf({ comments: COMMENTS } as any))}</span>
        <span id="k-none">{String(missingKindOf({ comments: [] } as any))}</span>
        <span id="k-sha">{String(commentHasEvidence('补丁 3f2a91c 已合'))}</span>
        <span id="k-plain">{String(commentHasEvidence('语气还是偏硬'))}</span>
        <span id="k-pass">{String(commentHasEvidence('验证结果：PASS'))}</span>
        <span id="k-fence">{String(commentHasEvidence(FENCE_DEMO))}</span>
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

function patchShared(src) {
  if (BREAK !== 'a') return src
  /* 反向 A：口径退回「按三段判定」——有评论的卡会被判成缺东西。 */
  const a = "  if (card.comments.length === 0) return 'noComment'"
  if (src.split(a).length - 1 !== 1) throw new Error('反向 A 的锚点不唯一')
  return src.replace(
    a,
    [
      '  const heads = (b: string) => b.split("\\n").map((l) => /^#{2,3}\\s+(.+?)\\s*$/.exec(l)).filter(Boolean).map((m) => m![1])',
      "  const ok = card.comments.some((c) => ['事实源读取', '关键发现', '待确认口径'].every((s) => heads(c.body).includes(s)))",
      "  if (!ok) return 'noComment'"
    ].join('\n')
  )
}

function patchThread(src) {
  if (BREAK !== 'b') return src
  /* 反向 B：灰字建议换成橙色警告——N3 的「普通灰字」断言必须红。 */
  const a = 'className="cf-setrow__note bd__cevidence"'
  /* 一级与二级回复两处都有这条提示，一起换（反向要验的是「提示变成警告」，不是某一处）。 */
  if (src.split(a).length - 1 !== 2) throw new Error('反向 B 的锚点不是 2 处，页面结构变了')
  return src.split(a).join('className="cf-setrow__note--warn bd__cevidence"')
}

/**
 * 反向 R（**证明「超时掩盖崩溃」这条守卫真的会红**）：把渲染改崩——引一个不存在的钩子。
 *
 * 现实里这种崩最常见的原因是「删了 import 但变量还在用」或「i18n 键改名没同步」，
 * 现象都是 `.bd__comments` 永远等不到。以前脚本只会干等 15 秒超时、报一句无头绪的
 * `Waiting for selector failed`；现在 R1 前置断言要当场红在「页面有未捕获异常」上。
 */
function patchThreadCrash(src) {
  if (BREAK !== 'r') return src
  const a = '  const { t } = useI18n()'
  if (src.split(a).length - 1 !== 1) throw new Error('反向 R 的锚点不唯一')
  return src.replace(a, a + '\n  const boom = useMissingSectionsGone()\n  void boom')
}

async function build() {
  /* 词条走产品 `messages.ts` 的产物（不手抄）：先确保 `dist/messages.cjs` 在，再打成浏览器能吃的 shim。
     `_render/i18n-zh.cjs` 是运行时 `require`，直接进 bundle 会「Dynamic require not supported」。 */
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-'))
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
  fs.writeFileSync(
    path.join(dir, 'path-shim.cjs'),
    [
      'const j = (...a) => a.filter(Boolean).join("/").replace(/\\/{2,}/g, "/")',
      'const p = { join: j, resolve: j, dirname: (x) => j(x).split("/").slice(0, -1).join("/"), sep: "/" }',
      'p.default = p',
      'module.exports = p'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(dir, 'store-stub.ts'),
    [
      'export function useChatActions() { return { resolveReq: async () => ({ ok: true }) } }',
      'export function useChatState() { return {} }',
      'export function useChatStream() { return { messages: [] } }',
      'export const useI18n = undefined'
    ].join('\n')
  )
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)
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
          b.onLoad({ filter: /BoardCommentThread\.tsx$/ }, (args) =>
            args.path === THREAD
              ? { contents: patchThreadCrash(patchThread(fs.readFileSync(THREAD, 'utf8'))), loader: 'tsx' }
              : null
          )
          b.onLoad({ filter: /board-shared\.ts$/ }, (args) =>
            args.path === SHARED ? { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' } : null
          )
        }
      }
    ]
  })
  const css = CSS_FILES.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.process = { env: {}, platform: "browser", versions: {} }</script>',
      /* 产品里 `redesign/shell-common.tsx` 在**模块作用域**读 `window.deva.platform`（判 mac 快捷键），
         判据环境没有 preload → 给它最小形状，否则整个 bundle 一进来就抛。 */
      '<script>window.deva = window.deva || { platform: "win32" }</script>',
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

/* 提示是否在场、是不是「普通灰字」、有没有警告类。 */
const HINT = () => {
  const el = document.querySelector('.bd__cevidence')
  if (!el) return { present: false }
  const cls = String(el.className)
  return {
    present: true,
    text: (el.textContent || '').trim(),
    warn: /--warn|bd__cwarn/.test(cls),
    color: getComputedStyle(el).color,
    warnsOnPage: document.querySelectorAll('.bd__cwarn, .cf-setrow__note--warn').length
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
  const browser = await launchQaBrowser(puppeteer, { label: 'check-board-comment-noformat', executablePath: chrome, headless: false, args: ['--no-sandbox', '--disable-gpu'] })
  let pass = 0
  const fails = []
  const chk = (c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${d ? ` :: ${d}` : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${d ? ` :: ${d}` : ''}`)
    }
  }
  /* 页面上所有未捕获异常与 console.error 都收在这里：**渲染崩了要当场说崩了**，
     而不是让 waitForSelector 干等 15 秒超时（本仓踩过多次「超时掩盖崩溃」）。
     超时那条也在这里判——它只是症状，真正的证据是 pageErrors / consoleErrors。 */
  const pageErrors = []
  const consoleErrors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => {
      pageErrors.push(String((e && e.stack) || (e && e.message) || e))
      console.log('  [pageerror]', String((e && e.message) || e))
    })
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      consoleErrors.push(m.text())
      console.log('  [console.error]', m.text())
    })
    await page.setViewport({ width: 900, height: 1000 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    /* R1 前置回归：渲染没崩过。放在所有业务断言之前——崩了后面的断言全无意义。 */
    const rendered = await page
      .waitForSelector('.bd__comments', { timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    console.log(`
R1 → 渲染成功=${rendered} pageErrors=${pageErrors.length} consoleErrors=${consoleErrors.length}`)
    chk(
      pageErrors.length === 0,
      'R1 页面无未捕获异常（渲染没崩）',
      pageErrors.length ? pageErrors.join(' | ').slice(0, 400) : 'pageErrors=0'
    )
    chk(
      rendered,
      'R1 评论线程渲染出来了（不是等超时）',
      rendered ? '.bd__comments 已出现' : '15s 内未出现 .bd__comments'
    )
    /* 崩了就没有后续可断言的对象，直接收尾：否则会连出一堆误导性的 FAIL。 */
    if (!rendered) throw new Error('渲染未完成，后续断言无意义')

    /* ── N1：不含三段标题的 AI 评论，页面上不该有任何「缺一段」字样或警告块 ── */
    const n1 = await page.evaluate(() => ({
      text: document.body.innerText,
      warns: document.querySelectorAll('.bd__cwarn').length,
      dangerCounts: [...document.querySelectorAll('*')].filter((e) => /缺一段|缺一段/.test(e.textContent || '')).length,
      aiCommentRendered: document.querySelectorAll('.bd__comments .bd__cbody, .bd__comments .bd__csum').length
    }))
    console.log(`\nN1 → warns=${n1.warns} 含「缺一段」元素=${n1.dangerCounts}`)
    chk(!/缺一段|missing a section/.test(n1.text), 'N1 不含三段标题的 AI 评论上没有任何「缺一段」字样')
    chk(n1.warns === 0, 'N1 页面上没有橙色缺段警告块（.bd__cwarn）', `warns=${n1.warns}`)

    /* ── N2：缺失口径是「有没有评论」 ── */
    const kinds = await page.evaluate(() => ({
      one: document.getElementById('k-one').textContent,
      none: document.getElementById('k-none').textContent,
      sha: document.getElementById('k-sha').textContent,
      plain: document.getElementById('k-plain').textContent,
      pass: document.getElementById('k-pass').textContent,
      fence: document.getElementById('k-fence').textContent
    }))
    console.log(`\nN2 → 1条评论=${kinds.one} 0条评论=${kinds.none}；证据判定 sha=${kinds.sha} plain=${kinds.plain} PASS=${kinds.pass} fence=${kinds.fence}`)
    chk(kinds.one === 'null', 'N2 有 1 条评论的卡返回 null（不再判评论合不合格式）', `missingKindOf=${kinds.one}`)
    chk(kinds.none === 'noComment', 'N2 0 条评论的卡返回 noComment', `missingKindOf=${kinds.none}`)
    chk(
      kinds.sha === 'true' && kinds.plain === 'false' && kinds.pass === 'true' && kinds.fence === 'true',
      'N2 证据判定：sha / PASS / 代码块算带了证据，纯叙述不算',
      `sha=${kinds.sha} plain=${kinds.plain} pass=${kinds.pass} fence=${kinds.fence}`
    )

    /* ── N3：无证据草稿 → 灰字提示；带证据 → 不提示 ── */
    await page.evaluate(() => window.__setDraft('这条只是补充说明：原因列那句我改了，语气你再看看。'))
    await new Promise((r) => setTimeout(r, 200))
    const hint = await page.evaluate(HINT)
    console.log(`\nN3 无证据草稿 → ${JSON.stringify(hint)}`)
    chk(hint.present === true, 'N3 无证据草稿时显示提示', `present=${hint.present}`)
    chk(
      hint.present && /补充说明/.test(hint.text || '') && /sha/.test(hint.text || ''),
      'N3 提示文案说的是「没带 sha / 验证结果，补充说明可以直接发」',
      `text=${hint.text}`
    )
    chk(hint.present && hint.warn === false, 'N3 提示是普通灰字，不是橙色警告', `warn=${hint.warn}`)

    const evidenceDrafts = ['补丁在 3f2a91c，已合', '验证结果：PASS', '改法是：\n\n```\nfoo()\n```']
    for (const d of evidenceDrafts) {
      await page.evaluate((v) => window.__setDraft(v), d)
      await new Promise((r) => setTimeout(r, 150))
      const h = await page.evaluate(HINT)
      chk(h.present === false, `N3 带证据的草稿不提示（${d.split('\n')[0]}）`, `present=${h.present}`)
    }

    /* ── N4：提示不拦提交 ── */
    await page.evaluate(() => window.__setDraft('这条只是补充说明，先记一下'))
    await new Promise((r) => setTimeout(r, 150))
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '提交评论')
      btn.click()
    })
    await new Promise((r) => setTimeout(r, 250))
    const submitted = await page.evaluate(() => window.__submitted)
    console.log(`\nN4 → submitted=${JSON.stringify(submitted)}`)
    chk(Array.isArray(submitted) && submitted.length === 1, 'N4 没有证据也能直接提交（提示不拦截）', `n=${submitted.length}`)

    await page.screenshot({ path: path.join(OUT, BREAK ? `break-${BREAK}.png` : 'hint.png') })
  } catch (e) {
    /* 崩了 / 超时：把真正的证据打出来，别只留一句无头绪的超时。 */
    fails.push(`运行中断：${(e && e.message) || e}`)
    console.log(`  FAIL 运行中断 :: ${(e && e.message) || e}`)
    if (pageErrors.length) console.log('  页面异常：\n    ' + pageErrors.join('\n    '))
    if (consoleErrors.length) console.log('  控制台错误：\n    ' + consoleErrors.join('\n    '))
  } finally {
    await browser.close()
  }
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    for (const f of fails) console.log('  · ' + f)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

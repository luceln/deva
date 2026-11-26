/*
 * 输入框旁的「＋ 新工作区」按钮：**真渲染**判据（W3 立，W7b 收敛）。
 *
 * ## 为什么只剩一颗
 *
 * 原本这里是**两颗**：「＋ 新工作区」（空白开局）与「带当前讨论新建」（拉出派发确认卡）。
 * 第二颗在 2026-11-27 被用户拍板删除：派发卡该由**模型在讨论里主动提议**时出现
 * （`agent-loop.ts` 发 `dispatch_request` → `store/chat.tsx` 收下 → `features/chat/blocks.tsx`
 * 的 `DispatchRequestCard` 渲染成卡），而不是在输入框旁挂一颗常驻按钮等用户去点。
 * 用户原话：「不然你完全没有讨论，用户去点了怎么搞，还不如不要，让用户直接新建工作区，
 * 在那个新会话聊算了」。
 *
 * 于是本判据改成「一颗按钮照旧守，另一颗**必须不存在**」：后者是反向断言，
 * 防的是有人把常驻入口又加回来（那会被判据拦住，不需要等用户再看见一次）。
 *
 * ## 为什么真渲染
 *
 * 旧版把按钮写成脚本里的常量（手抄模板串）再断言这些常量，从不读 `Composer.tsx`。
 * 实测：把组件里的文字改成 `ZZZ-PROBE`，旧判据仍 `ALL PASS`。它测的是脚本自己抄的字符串。
 *
 * 现在：esbuild 打包真实 `Composer.tsx` → SSR 渲出它产出的 DOM → 从 DOM 里**提取**这颗按钮
 * → 断言其文字 / 图标 / title / 类名。改组件一个字，断言就红。
 *
 * ## 局限（明说）
 *   - 视觉层面的间距/颜色只能靠 CSS 规则文本断言，具体像素值不做断言——那要用真浏览器量。
 *   - 本判据只覆盖「按钮在不在、长什么样」，不覆盖「点了会不会真建 worktree」。
 *     后者是 `check-worktree-root-ui.cjs`（禁渲染层拼路径）与真机验证的事。
 *
 * 用法：node check-dispatch-entries.cjs [--html]
 */
const { writeFileSync, readFileSync } = require('fs')
const { join, dirname } = require('path')

const here = dirname(__filename)
const R = join(here, '..', '..', 'apps/desktop/src/renderer/src')
const { installDomGlobals } = require('./_render/dom-globals.cjs')
installDomGlobals()
const render = require('./_render/render-tsx.cjs')

const fails = []
let total = 0
const check = (ok, msg) => {
  total++
  if (!ok) fails.push(msg)
}

/** Composer 的最小必填 props（本判据只关心输入框那一行的按钮） */
function composerProps(extra = {}) {
  return {
    sessionId: 'sess-probe',
    mentionables: [],
    streaming: false,
    focusRoot: null,
    onMount: () => {},
    onSend: async () => true,
    onStop: () => {},
    showJump: false,
    onJump: () => {},
    onRewind: () => false,
    prefill: null,
    onPrefillConsumed: () => {},
    onDispatch: () => {},
    ...extra
  }
}

/**
 * 从真实 DOM 里切出某个 `<button ...>...</button>`（按 `aria-label` 认，最稳）。
 * 用括号式扫描而不是正则贪婪：按钮里还嵌套 `<svg><path/></svg>`。
 */
function buttonByLabel(html, label) {
  const idx = html.indexOf(`aria-label="${label}"`)
  if (idx < 0) return null
  // 往回找这个 button 的开始标签
  const start = html.lastIndexOf('<button', idx)
  if (start < 0) return null
  // 从开始标签往后扫，按 <button>/</button> 配对（按钮不嵌套按钮）
  const end = html.indexOf('</button>', idx)
  if (end < 0) return null
  return html.slice(start, end + '</button>'.length)
}

const stripTags = (s) => s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
const countSvg = (s) => (s.match(/<svg/g) || []).length

async function main() {
  /*
   * 先把词条打包好再取 `zh`：`i18n-zh.cjs` 的 `zh` 是 getter，第一次访问就去 require
   * `dist/messages*.cjs`。若先取 `zh`、后调 `makeRenderer`（它内部才 `ensureMessages`），
   * 用 `QA_I18N_ENTRY` 指定副本时会因为产物还没生成而 MODULE_NOT_FOUND。
   */
  await render.ensureMessages()

  const zh = require(join(here, '_render/i18n-zh.cjs')).zh
  const D = zh.chat.dispatch

  /*
   * P1 自证：产品 Composer.tsx 在判据期间没被改动（含被换成注入副本）。
   * 有它才敢说「渲染值来自产品组件」，而不是某个副本冒充的。
   */
  const { createHash } = require('crypto')
  const COMPOSER = join(R, 'redesign/Composer.tsx')
  const composerMd5 = createHash('md5').update(readFileSync(COMPOSER)).digest('hex')

  const { makeRenderer } = render
  /** 渲染入口。显式抽成一个常量，好让 P1b 能断言「它就是产品文件」。 */
  const ENTRY = join(R, 'redesign/Composer.tsx')
  const { render: renderComposer } = await makeRenderer({
    entry: ENTRY,
    name: 'composer',
    exportName: 'Composer'
  })

  const html = renderComposer(composerProps())

  /*
   * 认这颗按钮：用它的 title 文案（产品词条）来定位。
   *
   * **定位**用词条是合理的：它只是「找到那颗按钮」，不承担内容判断（找不到时下面的
   * 断言会红，但那说明的是「按钮没渲染」，与「文字对不对」是两件事）。
   *
   * 但**断言**必须用字面量，见下。上一版连断言也用 `D.*`，渲染值与期望值同源，
   * 把 `withCtx` 改成 `ZZZ-PROBE` 时两边一起变，20 项照样 ALL PASS。
   */
  const blank = buttonByLabel(html, D.newBlankHint)

  check(!!blank, `没渲染出「${D.newBlankHint}」那颗按钮（Composer 未渲染 onDispatch？）`)

  if (blank) {
    /* ── 文字：期望值写死字面量，不从词条取（取自词条 = 自证，永远成立） ── */
    check(stripTags(blank) === '新工作区', `这颗按钮的可见文字应为「新工作区」，实际「${stripTags(blank)}」`)

    /* ── 图标：要有（左边挂载胶囊也有，缺一颗就不对称）── */
    check(countSvg(blank) > 0, '「新工作区」那颗应带图标（原型 worktree-tree.html 的 #composerNewWs 有）')

    /* ── title 说清它是什么（期望值写死字面量，不从词条取）──
     * 文案刻意不提「空白开局」了：现在点它是**先选起点、真建一个 worktree**，再开空白会话。
     * 旧文案「空白开局，不带当前讨论」描述的是旧行为（只开条空会话、不建目录），会误导。
     */
    check(
      blank.includes('title="新工作区"'),
      `这颗按钮的 title 应为「新工作区」 :: 实际 title=${JSON.stringify(blank.match(/title="[^"]*"/)?.[0] ?? '无')}`
    )

    /* ── 复用产品既有类，无自造 ── */
    check(/class="cf-wschip"/.test(blank), '这颗按钮应复用 .cf-wschip（不带变体类）')
    check(!/class="[^"]*proto-/.test(blank), '这颗按钮不该引入 proto- 自造类')
    check(!/cf-btn/.test(blank), '不该用二开自造的 .cf-btn')
  }

  /* ── 反向断言：「带结论新建」那颗常驻按钮必须不存在（用户拍板删除）──
   * 只按文案断：词条已从 messages.ts 删掉，`t()` 拿不到时会把键名画出来，
   * 所以这里同时断「旧文案不在」与「旧键名不在」，两条都不过才算真的没渲染。
   */
  const oldCtxLabel = '带结论新建'
  const oldCtxKey = 'chat.dispatch.withCtx'
  check(!html.includes(oldCtxLabel), `「${oldCtxLabel}」常驻按钮应已删除（用户拍板 2026-11-27），但 DOM 里还有`)
  check(!html.includes(oldCtxKey), `DOM 里出现了未定义的词条键 ${oldCtxKey}（说明还在渲染那颗已删的按钮）`)

  /* ── 视觉区分靠 CSS 规则（静态断言）──
   * `.cf-wschip--ctx` 那条已随按钮删除；这里反过来守「它不该复活」：
   * 留着一条没人用的样式会在下一次有人想加回按钮时变成「现成的」，等于默许。
   */
  const css = readFileSync(join(R, 'redesign/redesign.css'), 'utf8')
  check(!/\.cf-wschip--ctx\s*\{/.test(css), 'CSS 里不该再有 .cf-wschip--ctx 规则（按钮已删，样式一并删掉）')

  /* ── 缺省行为：没传 onDispatch 就不渲染（旧壳不受影响） ──
   * 期望值是字面量：用词条当否定基准的话，词条一改这里跟着改，永远否不掉东西。
   */
  const noHandler = await Promise.resolve(renderComposer(composerProps({ onDispatch: undefined })))
  check(!noHandler.includes('title="新工作区"'), '未传 onDispatch 时不该渲染「新工作区」按钮')

  /* ── 用到的词条必须真实存在（t() 缺键会直接画键名） ── */
  const composerSrc = readFileSync(join(R, 'redesign/Composer.tsx'), 'utf8')
  const keys = [...new Set([...composerSrc.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]))]
  const has = (k) => {
    let cur = zh
    for (const p of k.split('.')) {
      if (typeof cur !== 'object' || cur === null || !(p in cur)) return false
      cur = cur[p]
    }
    return typeof cur === 'string'
  }
  const missing = keys.filter((k) => !has(k))
  check(missing.length === 0, `Composer 用到了不存在的 i18n 键：${missing.join(', ')}`)

  /* ── 输出：真渲染的这颗按钮 ── */
  if (process.argv.includes('--html')) {
    const htmlOut = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>派发入口 · 真渲染</title>
<style>${readFileSync(join(R, 'styles/tokens.css'), 'utf8')}
${readFileSync(join(R, 'redesign/redesign.css'), 'utf8')}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font-family:var(--font-ui,system-ui,sans-serif)}
.note{font-size:12px;color:var(--fg-muted);margin:0 0 12px;max-width:640px}
.bar{display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--border);border-radius:var(--radius);max-width:640px}
</style></head><body>
<p class="note">下面这颗是从 <code>Composer.tsx</code> 真渲染出来的 DOM（不是手抄模板）：
点它浮出起点选择器、真建一个 worktree。旁边<b>不该</b>再有「带结论新建」——派发卡由模型提议时出现。</p>
<div class="bar">${blank ?? ''}</div>
</body></html>`
    const out = join(here, 'dispatch-entries.html')
    writeFileSync(out, htmlOut, 'utf8')
    console.log('HTML: ' + out)
  }

  /*
   * P1 自证：产品 Composer.tsx 在判据期间没变，且渲染入口就是它本身。
   * 两条缺一不可（理由见 `check-dispatch-card.cjs` 的同名断言）。
   */
  const composerMd5After = createHash('md5').update(readFileSync(COMPOSER)).digest('hex')
  check(
    composerMd5After === composerMd5,
    `P1a 产品 Composer.tsx 在判据期间未被改动 :: ${composerMd5} → ${composerMd5After}`
  )
  check(ENTRY === COMPOSER, `P1b 渲染入口就是产品文件 :: ENTRY=${ENTRY}`)

  if (fails.length) {
    console.log('FAIL')
    for (const f of fails) console.log('  ✗ ' + f)
    process.exit(1)
  }
  console.log(`ALL PASS（${total} 项，真渲染）`)
}

main().catch((e) => {
  console.error(e)
  process.exit(3)
})
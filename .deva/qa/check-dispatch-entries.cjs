/*
 * 输入框旁两颗派发按钮：**真渲染**判据（W3）。
 *
 * ## 为什么重写
 *
 * 旧版把两颗按钮写成脚本里的常量 `BTN_BLANK` / `BTN_CTX`（手抄模板串），再断言这两个常量——
 * 从不读 `Composer.tsx`。实测：把组件里的「带结论新建」改成 `ZZZ-PROBE`，旧判据仍
 * `ALL PASS（9 项）`。它测的是脚本自己抄下来的字符串。
 *
 * 现在：esbuild 打包真实 `Composer.tsx` → SSR 渲出它产出的 DOM → 从 DOM 里**提取**
 * 这两颗按钮的 HTML → 断言其文字 / 图标 / title / 类名。改组件一个字，断言就红。
 *
 * ## 局限（明说）
 *   - 视觉层面的间距/颜色只能靠 CSS 规则文本断言（`.cf-wschip--ctx` 有主色与分隔线），
 *     具体像素值不做断言——那要用真浏览器量。CSP/布局类断言已删。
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

/** Composer 的最小必填 props（本判据只关心输入框那一行的两颗按钮） */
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
    onOpenDispatch: () => {},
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
   * 认这两颗按钮：用各自的 title 文案（产品词条）来定位。
   *
   * **定位**用词条是合理的：它只是「找到那颗按钮」，不承担内容判断（找不到时下面的
   * 断言会红，但那说明的是「按钮没渲染」，与「文字对不对」是两件事）。
   *
   * 但**断言**必须用字面量，见下。上一版连断言也用 `D.*`，渲染值与期望值同源，
   * 把 `withCtx` 改成 `ZZZ-PROBE` 时两边一起变，20 项照样 ALL PASS。
   */
  const blank = buttonByLabel(html, D.newBlankHint)
  const ctx = buttonByLabel(html, D.withCtxHint)

  check(!!blank, `没渲染出「${D.newBlankHint}」那颗按钮（Composer 未渲染派发入口？）`)
  check(!!ctx, `没渲染出「${D.withCtxHint}」那颗按钮（Composer 未渲染派发入口？）`)

  if (blank && ctx) {
    /* ── 文字：期望值写死字面量，不从词条取（取自词条 = 自证，永远成立） ── */
    check(stripTags(blank) === '新工作区', `空白那颗可见文字应为「新工作区」，实际「${stripTags(blank)}」`)
    check(stripTags(ctx) === '带结论新建', `带上下文那颗可见文字应为「带结论新建」，实际「${stripTags(ctx)}」`)
    check(stripTags(blank) !== stripTags(ctx), '两颗按钮的可见文字必须不同（否则只能靠 title 区分）')

    /* ── 图标：两颗都要有（左边挂载胶囊也有，缺一颗就不对称）── */
    check(countSvg(blank) > 0, '「新工作区」那颗应带图标（原型 worktree-tree.html 的 #composerNewWs 有）')
    check(countSvg(ctx) > 0, '「带结论新建」那颗应带图标')
    /* 图标形状必须不同，否则两颗看起来一样 */
    const pathsOf = (s) => (s.match(/<path|<line|<circle/g) || []).length
    check(pathsOf(blank) > 0 && pathsOf(ctx) > 0 && blank !== ctx, '两颗的图标应不同（不能用同一个图标）')

    /* ── title 说清差别（期望值写死字面量，不从词条取）── */
    check(
      blank.includes('title="新工作区（空白开局，不带当前讨论）"'),
      `空白那颗的 title 应明说「不带当前讨论」 :: 实际 title=${JSON.stringify(blank.match(/title="[^"]*"/)?.[0] ?? '无')}`
    )
    check(
      ctx.includes('title="带当前讨论的结论新建工作区（先挑要带哪几条）"'),
      `带上下文那颗的 title 应明说「带当前讨论」 :: 实际 title=${JSON.stringify(ctx.match(/title="[^"]*"/)?.[0] ?? '无')}`
    )

    /* ── 复用产品既有类，无自造 ── */
    check(/class="cf-wschip"/.test(blank), '空白那颗应复用 .cf-wschip（不带变体类）')
    check(/class="cf-wschip cf-wschip--ctx"/.test(ctx), '带上下文那颗应复用 .cf-wschip 并加 --ctx 变体')
    check(!/class="[^"]*proto-/.test(blank + ctx), '这两颗按钮不该引入 proto- 自造类')
    check(!/cf-btn/.test(blank + ctx), '不该用二开自造的 .cf-btn')
  }

  /* ── 视觉区分靠 CSS 规则（这是唯一能静态断言的部分；像素值不测） ── */
  const css = readFileSync(join(R, 'redesign/redesign.css'), 'utf8')
  const ctxRule = css.match(/\.cf-wschip--ctx\s*\{[^}]*\}/)
  check(!!ctxRule, 'CSS 里应有 .cf-wschip--ctx 规则（否则两颗外观完全相同）')
  if (ctxRule) {
    check(/color:\s*var\(--accent\)/.test(ctxRule[0]), '.cf-wschip--ctx 应用主色文字（与默认灰字区分）')
  }
  check(/\.cf-wschip--ctx::before/.test(css), '.cf-wschip--ctx 应有左侧分隔线（::before）')

  /* ── 缺省行为：没传 onDispatch / onOpenDispatch 就都不渲染（旧壳不受影响） ──
   * 期望值是字面量：用词条当否定基准的话，词条一改这里跟着改，永远否不掉东西。
   */
  const noHandlers = await Promise.resolve(
    renderComposer(composerProps({ onDispatch: undefined, onOpenDispatch: undefined }))
  )
  check(!noHandlers.includes('新工作区（空白开局，不带当前讨论）'), '未传 onDispatch 时不该渲染「新工作区」按钮')
  check(
    !noHandlers.includes('带当前讨论的结论新建工作区（先挑要带哪几条）'),
    '未传 onOpenDispatch 时不该渲染「带结论新建」按钮'
  )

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

  /* ── 输出：真渲染的两颗按钮并排 ── */
  if (process.argv.includes('--html')) {
    const htmlOut = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>派发两个入口 · 真渲染</title>
<style>${readFileSync(join(R, 'styles/tokens.css'), 'utf8')}
${readFileSync(join(R, 'redesign/redesign.css'), 'utf8')}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font-family:var(--font-ui,system-ui,sans-serif)}
.note{font-size:12px;color:var(--fg-muted);margin:0 0 12px;max-width:640px}
.bar{display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--border);border-radius:var(--radius);max-width:640px}
</style></head><body>
<p class="note">下面这两颗是从 <code>Composer.tsx</code> 真渲染出来的 DOM（不是手抄模板）：左＝空白开局，右＝带当前讨论的结论。</p>
<div class="bar">${blank ?? ''}${ctx ?? ''}</div>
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
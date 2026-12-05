#!/usr/bin/env node
/**
 * 把关：原型里每一个可见的按钮都必须绑了事件，不能是「画上去但点不动」。
 *
 * 为什么需要这条：W1 有 4 个按钮没绑 handler（输入框旁「＋ 开工作区」、树视图两个
 * `.btn--primary`、设置页若干）。这类问题静态看代码「像有功能」，只有点一下才知道没反应；
 * 而审查只能靠人眼逐个点，成本高还会漏。
 *
 * 判据怎么判：
 *  - 静态 HTML 里的 `<button>`：要求 id 在 JS 里被赋过 `onclick`，或 class 含某个
 *    「已知由 JS 统一绑定」的选择器。
 *  - JS 动态创建的按钮：`el('button', ...)` / `createElement('button')` 之后，
 *    同一函数作用域内必须出现 `.onclick =` 或 `addEventListener`。
 *
 * 明确豁免的（打印出来，不静默跳过）：
 *  - 带 `disabled` 属性的（原型里表示未启用的控件）
 *  - 纯装饰用 `aria-hidden="true"`
 *  - `type="submit"` 的表单按钮（提交由 form 处理）
 *
 * 用法：node .deva/qa/check-proto-buttons.cjs [--dir <原型目录>]
 * 退出码：0 全通过；1 有没绑事件的按钮
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '../..')
const DEFAULT_DIR = path.join(ROOT, '.deva/design')

const argDir = process.argv.indexOf('--dir')
const DESIGN_DIR = argDir > 0 ? path.resolve(process.argv[argDir + 1]) : DEFAULT_DIR

if (!fs.existsSync(DESIGN_DIR)) {
  console.log('==SKIP== 本判据未执行（不计入通过，也不是失败）')
  console.log(`  判据对象不在此处：${path.relative(ROOT, DESIGN_DIR)}（被 .gitignore 的 design/ 规则忽略）`)
  console.log('  → 退出码 0，但请把它当作「没跑」，不要当作「全绿」。')
  process.exit(0)
}

/*
 * 历史原型：写在判据建立之前，保留原样，不追改。
 *
 * 白名单不是放宽判定：新原型不在这里面，照样要过。
 * 加入条件——这份原型不会再被实现（已完成使命、或被新原型取代）。
 *
 * `worktree-root-setting-prod.html` 是「工作区根目录」设置的成品对照稿，已随 0.1.16-plus.6 实现；
 * `backup-pane-prod.html` 是备份面板的成品对照稿——两者都不再继续演进，
 * 其中的惰性按钮属当时遗留，不影响其历史价值，故豁免。
 */
const LEGACY = new Set([
  'rail-grouping.html',
  'worktree-parallel.html',
  'worktree-root-setting-prod.html',
  'backup-pane-prod.html'
])

const protos = fs.readdirSync(DESIGN_DIR).filter((f) => f.endsWith('.html') && !f.startsWith('_'))

let fail = 0
let checked = 0

for (const file of protos) {
  const src = fs.readFileSync(path.join(DESIGN_DIR, file), 'utf8')
  const si = src.indexOf('<script')
  const script = si < 0 ? '' : src.slice(si, src.indexOf('</script>', si))
  const html = si < 0 ? src : src.slice(0, si)

  /* ① 静态 <button>：必须能证明被绑过事件 */
  const statics = []
  for (const m of html.matchAll(/<button\b([^>]*)>/g)) {
    const attrs = m[1]
    if (/\bdisabled\b/.test(attrs)) continue
    if (/aria-hidden\s*=\s*"true"/.test(attrs)) continue
    if (/type\s*=\s*"submit"/.test(attrs)) continue
    const id = (attrs.match(/\bid\s*=\s*"([^"]+)"/) || [])[1]
    const cls = (attrs.match(/\bclass\s*=\s*"([^"]+)"/) || [])[1] || ''
    const data = [...attrs.matchAll(/\b(data-[\w-]+)(?==)/g)].map((x) => x[1])
    statics.push({ id, cls, data, raw: m[0] })
  }

  const unbound = []
  for (const b of statics) {
    // id 被赋过 onclick / 被 addEventListener 过
    if (b.id) {
      const assigned = new RegExp(`\\$?\\(?\\s*['"]${b.id}['"]\\s*\\)?\\.onclick\\s*=`)
      const listened = new RegExp(`getElementById\\(\\s*['"]${b.id}['"]\\s*\\)[^\\n]*addEventListener`)
      const dollar = new RegExp(`\\$\\('${b.id}'\\)\\.onclick\\s*=`)
      if (assigned.test(script) || listened.test(script) || dollar.test(script)) continue
    }
    // 通过类选择器统一绑定
    const classes = b.cls.split(/\s+/).filter(Boolean)
    if (classes.some((c) => new RegExp(`querySelectorAll?\\(['"][^'"]*\\.${c}[^'"]*['"]\\)[^\\n]*addEventListener`).test(script))) continue
    // 通过 data-* 属性统一绑定（原型里常用 `[data-s]` 这类选择器做分组，
    // 选择器里可能带父级限定如 `.states button[data-s]`，所以不锚定在 querySelector 后紧跟）
    const dataAttrs = b.data || []
    if (dataAttrs.some((a) => new RegExp(`querySelectorAll\\([^)]*\\[${a}\\]`).test(script))) continue
    // 通过父容器事件委托（在祖先上监听，按钮靠冒泡触发）
    if (/addEventListener\(\s*['"]click['"][\s\S]{0,200}?closest\(/.test(script)) continue

    unbound.push(b)
  }

  /* ② 动态创建的按钮：创建之后必须绑事件（同一文件里出现 .onclick / addEventListener 即可，
     因为原型都是「创建后紧跟绑定」的写法）。这里检查总量：动态创建数与绑定数是否匹配。 */
  const created = (script.match(/\bel\(\s*['"]button['"]/g) || []).length
  const bound = (script.match(/\.onclick\s*=/g) || []).length + (script.match(/addEventListener\(\s*['"]click['"]/g) || []).length

  console.log(`\n${file}`)
  /*
   * 动态创建的按钮：每个都必须绑事件。
   *
   * 第一版只比对「创建数 > 绑定数」并打印注意，不判 FAIL——审查实测设置页有 3 个
   * 「在文件夹中显示」死按钮，被判据判成 PASS。这类漏绑是真实缺陷，必须拦住。
   *
   * 判法：找出每个 `el('button'...)` / `createElement('button')` 的赋值变量，
   * 在赋值点之后找该变量的 `.onclick =` 或 `addEventListener('click'`。
   *
   * 例外：**按钮工厂函数**里创建的按钮（`function iconBtn(){ const b = el('button'...); return b }`），
   * 绑定发生在调用方（`const b1 = iconBtn(...); b1.onclick = ...`）。这类不该报，
   * 判法是把工厂函数体内创建的变量视为已绑定——只要该函数有 `return` 语句，
   * 就假定调用方会绑定（下面是逐调用点检查）。
   */
  /*
   * 按钮工厂：只创建**一个**按钮并 return 的短函数（`iconBtn` 这类）。
   * 不能把渲染函数（`renderList`）误当工厂——它内部也创建按钮、也 return，
   * 但每个按钮各自绑定，必须逐个检查（第一版就是这么把设置页的死按钮误判成已绑定的）。
   *
   * 判据：函数体里 `el('button'` 只出现 1 次，且有 `return`。
   */
  const factoryFns = new Set()
  for (const m of script.matchAll(/function\s+(\w+)\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/g)) {
    const body = m[2]
    const n = (body.match(/el\(\s*['"]button['"]|createElement\(\s*['"]button['"]/g) || []).length
    if (n === 1 && /\breturn\b/.test(body)) factoryFns.add(m[1])
  }
  /* 工厂函数的所有调用点：`const X = factory(...)`，检查 X.onclick 是否出现 */
  const factoryCallVars = new Map()
  for (const fn of factoryFns) {
    const callRe = new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*${fn}\\(`, 'g')
    for (const m of script.matchAll(callRe)) factoryCallVars.set(m[1], fn)
  }

  const dynUnbound = []
  const btnVarRe =
    /(?:const|let|var)\s+(\w+)\s*=\s*(?:el\(\s*['"]button['"]|document\.createElement\(\s*['"]button['"]\s*\))/g
  for (const m of script.matchAll(btnVarRe)) {
    const v = m[1]
    /* 这个变量是否属于某个按钮工厂函数体内 */
    const before = script.slice(0, m.index)
    const inFactory = [...before.matchAll(/function\s+(\w+)\s*\([^)]*\)\s*\{/g)]
      .some((f) => factoryFns.has(f[1]) && script.slice(f.index).indexOf(m[0]) < script.slice(f.index).indexOf('\n}'))

    if (inFactory) {
      /* 工厂内创建：要求调用方都绑了事件，否则仍算漏绑 */
      const callers = [...factoryCallVars.keys()]
      if (callers.length && callers.every((cv) =>
        new RegExp(`\\b${cv}\\.onclick\\s*=`).test(script) ||
        new RegExp(`\\b${cv}\\.addEventListener\\(\\s*['"]click`).test(script))) continue
      dynUnbound.push(v + '（工厂内，调用方未绑定）')
      continue
    }

    /* 原型都是「创建后紧跟绑定」；1500 字符足够覆盖到 onclick 赋值 */
    const after = script.slice(m.index, m.index + 1500)
    const bound =
      new RegExp(`\\b${v}\\.onclick\\s*=`).test(after) ||
      new RegExp(`\\b${v}\\.addEventListener\\(\\s*['"]click`).test(after)
    if (!bound) dynUnbound.push(v)
  }

  console.log(`\n${file}`)
  if (LEGACY.has(file)) {
    console.log(`  SKIP 历史原型，豁免按钮绑定判定（${unbound.length} 静态 + ${dynUnbound.length} 动态未证明绑定）`)
    continue
  }
  if (unbound.length) {
    for (const b of unbound) {
      const desc = b.id ? `id="${b.id}"` : b.cls ? `class="${b.cls}"` : '无 id/class'
      console.log(`  FAIL 静态按钮没绑事件：${desc}`)
      console.log(`        ${b.raw.slice(0, 100)}`)
    }
    fail++
  }
  if (dynUnbound.length) {
    for (const v of dynUnbound) {
      console.log(`  FAIL 动态创建的按钮没绑事件：变量 ${v}`)
      console.log('        创建后找不到 `.onclick =` 或 `addEventListener("click"`')
    }
    fail++
  }
  checked++
  if (!unbound.length && !dynUnbound.length) console.log('  PASS 静态与动态按钮均已绑定事件')
}

console.log(fail ? `\n==RESULT== ${fail} FAIL` : `\n==RESULT== ALL PASS（检查 ${checked} 个文件）`)
process.exit(fail ? 1 : 0)

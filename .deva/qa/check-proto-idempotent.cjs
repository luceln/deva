#!/usr/bin/env node
/**
 * 把关：原型里的纯函数必须幂等 —— 同一个输入连调两次，必须返回同一个值。
 *
 * 为什么需要这条：W1 的 `dirOf()` 每次调用都 `'task-' + (++nameGen)`，于是
 * 「预览路径」与「实际落库路径」是两个值，占用检测永远对不上。这类 bug 在截图上
 * 完全看不出来（两次调用各自都「有值」），到实现阶段就是「功能静默失效」。
 *
 * ## 做法为什么这么绕
 *
 * 第一版用 `new Function(param, body)` 各自独立求值，两次调用各起一个全新实例，
 * 模块级的计数器自然都从初值开始，结果永远相同 —— **注入 bug 也报 PASS**，是假绿。
 * 正确做法必须让**同一份模块状态**在两次调用间保持存活：
 *
 *  - 把「探针参数」之外的模块级 `let`/`var` 声明一起塞进同一个函数作用域，
 *    这样计数器、Map 记忆等状态被两次调用共享。
 *  - 声明里有 DOM 依赖（`document.getElementById`）就不纳入：那是渲染层状态，
 *    原型里这类函数本来就在页面加载时才可用。
 *
 * 判据只对**不含副作用**且**返回单值**的单参函数生效。
 *
 * 用法：node .deva/qa/check-proto-idempotent.cjs [--dir <原型目录>]
 * 退出码：0 全通过；1 有非幂等函数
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

const protos = fs.readdirSync(DESIGN_DIR).filter((f) => f.endsWith('.html') && !f.startsWith('_'))

/* 有副作用的函数不适用幂等判定：写 DOM、发请求、弹窗。 */
/*
 * 判定「这个函数不碰 DOM / 外部状态」。碰了就不能当纯函数测（跳过）。
 *
 * 除了显式 DOM API，还必须认出**项目自己的 DOM 辅助函数**：原型里 `$()`（getElementById）、
 * `text()`（设 textContent）、`el()`（建元素）都是薄封装，函数体里只写 `text('x', y)`
 * 时上面那些 API 一个都不出现。不认它们，这类函数会落进「沙箱构造失败」——分类错了，
 * 看输出的人会以为「沙箱有 bug」而不是「这个函数本来就不该测」。
 */
const SIDE_EFFECT =
  /\b(document|window|localStorage|fetch|alert)\b|\.value\s*=|\.textContent\s*=|\.innerHTML\s*=|\.appendChild|\.replaceChildren|\.dataset\s*=|\.remove\(|\.showModal\(|\.close\(\)|\b(?:text|el|\$|mount|render\w*)\s*\(/

/* 模块级可变状态的声明：两次调用必须共享同一份，才能测出「累积」型 bug。 */
/*
 * 收集**模块级**状态声明，注入到探针沙箱里，让纯函数能读到它依赖的常量/变量。
 *
 * 三个必须同时满足的点（少一个就会让判据空转，历史上三种都踩过）：
 * ① 含 `const`：原型里的查找表都是 const，只认 let/var 会让引用它们的函数抛
 *    ReferenceError，而探针的 catch 会把它当「不适用」吞掉，判据一条断言没跑却打印 PASS。
 * ② 必须顶格（`^` 后无缩进）：函数体内部的局部 `const parts = ...` 与模块级写法相同，
 *    一并注入会让沙箱出现重复声明，`new Function` 直接抛错，整个函数被 skip。
 * ③ 多行字面量要**整块**取（下面 readDecl 按大括号/方括号配平），只截到 `{` 会语法错误。
 */
const STATE_DECL = /^(?:const|let|var)\s+(\w+)\s*=/gm

/**
 * 从 `=` 之后读到这条声明结束：字面量按括号配平截整块，普通表达式截到行尾。
 * 目的是让 `const CTX = {...}` 这种多行对象完整进沙箱，而不是只拿到一个 `{`。
 */
function readDecl(script, eqIndex) {
  let i = eqIndex + 1
  while (i < script.length && /\s/.test(script[i])) i++
  const opener = script[i]
  if (opener === '{' || opener === '[' || opener === '(') {
    const closer = opener === '{' ? '}' : opener === '[' ? ']' : ')'
    let depth = 0
    for (; i < script.length; i++) {
      if (script[i] === opener) depth++
      else if (script[i] === closer) {
        depth--
        if (depth === 0) { i++; break }
      }
    }
    return script.slice(eqIndex + 1, i)
  }
  const eol = script.indexOf('\n', eqIndex)
  return script.slice(eqIndex + 1, eol < 0 ? script.length : eol)
}

/* 探针：空、中文、ASCII、超长、带空格、已知名字。 */
const PROBES = ['', '修个登录', 'fix-login', 'a'.repeat(200), 'my branch', '导出进度计数', '0']

/*
 * 明确声明「这个探针在该函数上确实不适用」的名单，形如 'fnName#probe前12字符'。
 * 只允许放**已验证过原因**的条目，并在此写明原因；空集合是常态。
 * 存在的意义：让「跳过」变成一件需要签字的事，而不是 catch 里默默 continue。
 */
const KNOWN_UNSUPPORTED = new Set([])

let fail = 0
let checked = 0
/* 跳过原因分开记：混在一个总数里，就看不出「本该测却没测成」的那部分（审查提过这一点）。 */
const skipReasons = { sideEffect: [], noReturn: [], constructFail: [] }

for (const file of protos) {
  const src = fs.readFileSync(path.join(DESIGN_DIR, file), 'utf8')
  const si = src.indexOf('<script')
  if (si < 0) continue
  const script = src.slice(si, src.indexOf('</script>', si))
  if (!script) continue

  // 收集可共享的模块级状态声明（不含 DOM 依赖的那些）
  const stateLines = []
  for (const m of script.matchAll(STATE_DECL)) {
    const rhs = readDecl(script, m.index + m[0].length - 1)
    if (/document|window|getElementById|querySelector/.test(rhs)) continue
    // DOM 查询（$('id') 等）在沙箱里没有 $ 可用，注入只会换来 ReferenceError
    if (/^\s*\w+\s*\(/.test(rhs)) continue
    stateLines.push(`const ${m[1]} =${rhs}`)
  }
  const stateBlock = stateLines.map((s) => s.endsWith(';') ? s : s + ';').join('\n')

  // 抓具名函数声明与函数体（大括号配平）。这里收**全部**单参函数，
  // 既用来当被测对象，也用来当依赖注入（dirOf 依赖 hashName 这类纯函数）。
  const fns = []
  for (const m of script.matchAll(/function\s+(\w+)\s*\(([^)]*)\)\s*\{/g)) {
    const name = m[1]
    const params = m[2].split(',').map((p) => p.trim()).filter(Boolean)
    const start = m.index + m[0].length
    let depth = 1
    let i = start
    for (; i < script.length && depth > 0; i++) {
      if (script[i] === '{') depth++
      else if (script[i] === '}') depth--
    }
    fns.push({ name, param: params[0], params, body: script.slice(start, i - 1) })
  }

  /*
   * 先把所有具名函数按「为什么不测」分好类，再挑出可测的。
   *
   * 分类必须先于挑选：只写 `fns.filter(可测)` 的话，被排除的函数会从统计里彻底消失，
   * 输出只剩「检查 5 个」，看不出「还有 9 个为什么没测」。
   * 更糟的是「沙箱构造失败」会被混进「有副作用」里 —— 前者是本该测却没测成，
   * 后者是本来就不该测，两者性质完全不同（审查提过这一点）。
   */
  for (const fn of fns) {
    if (fn.params.length !== 1) continue
    if (SIDE_EFFECT.test(fn.body)) skipReasons.sideEffect.push(fn.name)
    else if (!/\breturn\b/.test(fn.body)) skipReasons.noReturn.push(fn.name)
  }

  /*
   * 可注入沙箱的辅助函数：单参、无副作用、有 return。
   * 被依赖的纯函数（如 hashName 供 dirOf 用）必须随之进去，否则被测函数一调用就
   * ReferenceError —— 那会退化成「判据没跑」而不是「函数有问题」。
   */
  const helpers = fns.filter(
    (f) => f.params.length === 1 && !SIDE_EFFECT.test(f.body) && /\breturn\b/.test(f.body)
  )
  const helperBlock = helpers
    .map((h) => `function ${h.name}(${h.param}) {${h.body}}`)
    .join('\n')

  const mine = []
  for (const fn of helpers) {
    /* 这里不再重复统计「有副作用 / 无 return」——上面已按全量分好类了。 */

    /*
     * 关键：状态声明与函数体放进**同一个函数作用域**，两次调用共享同一份状态。
     * 这样「每次调用都 ++ 计数器」这类 bug 才会显出两次结果不同。
     */
    let runner
    try {
      runner = new Function(
        'probe',
        `/* DOM 查询桩：被测的是纯函数，$() 的结果不参与计算；给它一个桩好让被依赖的
   辅助函数能构造成功，而不是让整个函数因缺少 $ 而被 skip（那就成了「没跑」）。
   必须放在 stateBlock 之前：模块级 ${'$'} 若被收进 stateBlock，它会先声明、后赋值，落在 TDZ 里。 */
const $ = () => null;
${stateBlock}
${helperBlock}
function __target(${fn.param}) {${fn.body}}
return [__target(probe), __target(probe), __target(probe)];`
      )
    } catch (e) {
      skipReasons.constructFail.push(fn.name)
      continue
    }

    const bad = []
    const errors = []
    for (const probe of PROBES) {
      let out
      try {
        out = runner(probe)
      } catch (e) {
        /*
         * 探针抛错不能静默跳过。曾经这里写 `continue // 探针不适用`，结果常量没注入时
         * 每个探针都抛 ReferenceError、全被吞掉，判据却 because checked++ 而打印 PASS。
         * 现在一律记为错误：要么状态注入补全（改 STATE_DECL），要么显式写进下面的
         * KNOWN_UNSUPPORTED 名单并说明理由——不允许「悄悄跳过」。
         */
        if (!KNOWN_UNSUPPORTED.has(`${fn.name}#${probe.slice(0, 12)}`)) {
          errors.push(`${fn.name}(${JSON.stringify(probe.slice(0, 20))}) 抛出 ${e && e.message ? e.message : e}`)
        }
        continue
      }
      const [a, b, c] = out
      const sa = JSON.stringify(a)
      if (sa !== JSON.stringify(b) || sa !== JSON.stringify(c)) {
        bad.push({ probe, a, b, c })
      }
    }
    checked++
    if (errors.length) throw new Error(`探针在 ${fn.name} 上抛错（判据无法判定，不等于通过）：\n  ` + errors.join('\n  '))
    if (bad.length) mine.push({ fn: fn.name, bad })
  }

  console.log(`\n${file}`)
  if (mine.length) {
    for (const m of mine) {
      const s = m.bad[0]
      console.log(`  FAIL 非幂等：${m.fn}() 同一个输入返回了不同值`)
      console.log(`        输入 ${JSON.stringify(s.probe)}`)
      console.log(`        连调三次 → ${JSON.stringify(s.a)} / ${JSON.stringify(s.b)} / ${JSON.stringify(s.c)}`)
      console.log('        预览值与落库值会不一致，依赖它的检测（如占用检测）会静默失效。')
      fail++
    }
  } else if (checked > 0) {
    console.log('  PASS 单参纯函数重复调用结果一致（共享模块状态后仍一致）')
  } else {
    console.log('  注意 本文件没有可测的单参纯函数')
  }
}

/* 跳过项按原因分行打印：构造失败是「本该测却没测成」，与「有副作用/无 return」性质完全不同。 */
const skippedTotal =
  skipReasons.sideEffect.length + skipReasons.noReturn.length + skipReasons.constructFail.length
if (skippedTotal) {
  const parts = []
  if (skipReasons.sideEffect.length) parts.push(`有副作用 ${skipReasons.sideEffect.length} 个（${skipReasons.sideEffect.join(', ')}）`)
  if (skipReasons.noReturn.length) parts.push(`无 return ${skipReasons.noReturn.length} 个（${skipReasons.noReturn.join(', ')}）`)
  if (skipReasons.constructFail.length) parts.push(`沙箱构造失败 ${skipReasons.constructFail.length} 个（${skipReasons.constructFail.join(', ')}）`)
  console.log('\n跳过明细：' + parts.join('；'))
}

console.log(
  fail
    ? `\n==RESULT== ${fail} FAIL（检查 ${checked} 个函数，跳过 ${skippedTotal} 个）`
    : `\n==RESULT== ALL PASS（检查 ${checked} 个函数，跳过 ${skippedTotal} 个）`
)
process.exit(fail ? 1 : 0)

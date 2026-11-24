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
const SIDE_EFFECT =
  /\b(document|window|localStorage|fetch|alert)\b|\.value\s*=|\.textContent\s*=|\.innerHTML\s*=|\.appendChild|\.replaceChildren|\.dataset\s*=|\.remove\(/

/* 模块级可变状态的声明：两次调用必须共享同一份，才能测出「累积」型 bug。 */
const STATE_DECL = /^\s*(?:let|var)\s+(\w+)\s*=\s*([^\n;]+)/gm

/* 探针：空、中文、ASCII、超长、带空格、已知名字。 */
const PROBES = ['', '修个登录', 'fix-login', 'a'.repeat(200), 'my branch', '导出进度计数', '0']

let fail = 0
let checked = 0
let skipped = 0

for (const file of protos) {
  const src = fs.readFileSync(path.join(DESIGN_DIR, file), 'utf8')
  const si = src.indexOf('<script')
  if (si < 0) continue
  const script = src.slice(si, src.indexOf('</script>', si))
  if (!script) continue

  // 收集可共享的模块级状态声明（不含 DOM 依赖的那些）
  const stateLines = []
  for (const m of script.matchAll(STATE_DECL)) {
    if (/document|window|getElementById|querySelector/.test(m[2])) continue
    stateLines.push(m[0].trim())
  }
  const stateBlock = stateLines.map((s) => s.endsWith(';') ? s : s + ';').join('\n')

  // 抓具名函数声明与函数体（大括号配平）
  const fns = []
  for (const m of script.matchAll(/function\s+(\w+)\s*\(([^)]*)\)\s*\{/g)) {
    const name = m[1]
    const params = m[2].split(',').map((p) => p.trim()).filter(Boolean)
    if (params.length !== 1) continue
    const start = m.index + m[0].length
    let depth = 1
    let i = start
    for (; i < script.length && depth > 0; i++) {
      if (script[i] === '{') depth++
      else if (script[i] === '}') depth--
    }
    fns.push({ name, param: params[0], body: script.slice(start, i - 1) })
  }

  const mine = []
  for (const fn of fns) {
    if (SIDE_EFFECT.test(fn.body)) { skipped++; continue }
    if (!/\breturn\b/.test(fn.body)) { skipped++; continue }

    /*
     * 关键：状态声明与函数体放进**同一个函数作用域**，两次调用共享同一份状态。
     * 这样「每次调用都 ++ 计数器」这类 bug 才会显出两次结果不同。
     */
    let runner
    try {
      runner = new Function(
        'probe',
        `${stateBlock}
function __target(${fn.param}) {${fn.body}}
return [__target(probe), __target(probe), __target(probe)];`
      )
    } catch (e) {
      skipped++
      continue
    }

    const bad = []
    for (const probe of PROBES) {
      let out
      try {
        out = runner(probe)
      } catch (e) {
        continue // 探针不适用（如期望特定格式），不算缺陷
      }
      const [a, b, c] = out
      const sa = JSON.stringify(a)
      if (sa !== JSON.stringify(b) || sa !== JSON.stringify(c)) {
        bad.push({ probe, a, b, c })
      }
    }
    checked++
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

console.log(
  fail
    ? `\n==RESULT== ${fail} FAIL（检查 ${checked} 个函数，跳过 ${skipped} 个有副作用/非单参）`
    : `\n==RESULT== ALL PASS（检查 ${checked} 个函数，跳过 ${skipped} 个有副作用/非单参）`
)
process.exit(fail ? 1 : 0)

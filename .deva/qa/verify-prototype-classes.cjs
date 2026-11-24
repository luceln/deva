#!/usr/bin/env node
/**
 * 反向验证：向 check-prototype-classes.cjs 注入已知缺陷，确认它真能抓到。
 *
 * 为什么必须做：审查实测过 16 个注入用例，第一版判据漏了 7 类写法
 * （双引号 el、模板字符串、三元、setAttribute、innerHTML、classList.toggle、查表展开），
 * 却仍然报「ALL PASS」。不做注入验证的判据永远不知道自己漏了什么。
 *
 * 用法：node .deva/qa/verify-prototype-classes.cjs
 * 退出码：0 全部符合预期；1 有用例不符合预期
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.resolve(__dirname, '../..')
const CHECKER = path.join(__dirname, 'check-prototype-classes.cjs')

/* 一个干净的底座页面：只含产品里存在的类，不带任何缺陷。 */
const BASE = `<!doctype html><html><head><style>
.cf-badge{font-size:10.5px}
</style></head><body>
<div class="cf-set"><div class="cf-set__row"><span class="cf-badge is-accent">ok</span></div></div>
<script>
'use strict';
function el(t, c, x){ const n=document.createElement(t); if(c) n.className=c; if(x) n.textContent=x; return n }
el('span', 'cf-badge is-accent', 'hi');
</script></body></html>`

/**
 * 每个用例：往 BASE 里插一段代码，期望判据报 FAIL（defect）
 * 或报 PASS（clean——确认不误报）。
 */
const CASES = [
  // ---- 应当抓到（7 类第一版漏掉的写法） ----
  { name: 'el 双引号第二参', code: `el("span", "cf-badge is-ok");`, defect: true },
  { name: 'el 模板字符串', code: 'el(`span`, `cf-badge is-ok`);', defect: true },
  { name: '三元表达式', code: `el('span', cond ? 'cf-badge is-ok' : 'cf-badge');`, defect: true },
  { name: 'setAttribute class', code: `node.setAttribute('class', 'cf-badge is-ok');`, defect: true },
  { name: 'innerHTML 里的 class', code: `node.innerHTML = '<span class="cf-badge is-ok"></span>';`, defect: true },
  { name: 'classList.add', code: `node.classList.add('cf-badge', 'is-ok');`, defect: true },
  /*
   * 已知限制：`classList.toggle('is-ok')` 只有修饰类一个参数，判据无从知道它作用在哪个元素上，
   * 因此无法判断 `.X.is-ok` 是否成立。单参数 toggle 一律视为「不可判定」而放过，
   * 这是有意为之——硬报会产生大量误报（`is-ok` 本身在产品里存在）。
   * 真实原型里目前没有这种写法；若将来出现，靠人眼或 add 的成对写法覆盖。
   */
  { name: 'classList.toggle 单参（已知不可判定，期望放过）', code: `node.classList.toggle('is-ok');`, defect: false },
  { name: 'classList.add', code: `node.classList.add('cf-badge', 'is-ok');`, defect: true },
  { name: '查表展开', code: `const T={a:'is-ok'}; el('span', 'cf-badge ' + T.a);`, defect: true },
  { name: 'className 赋值', code: `node.className = 'cf-badge is-ok';`, defect: true },
  { name: '静态 class 双引号', code: `node.outerHTML='<i class="cf-badge is-ok"></i>'`, defect: true },
  { name: '完全自造类名', code: `el('span', 'cf-proto-toast');`, defect: true },
  // ---- 不应当误报（1 处审查实测过的误报） ----
  { name: 'note + note--warn 连用（产品真实写法）', code: `el('span', 'cf-setrow__note cf-setrow__note--warn');`, defect: false },
  { name: '单个真实修饰类', code: `el('span', 'cf-badge is-accent');`, defect: false },
  { name: '只有基类', code: `el('div', 'cf-set');`, defect: false }
]

let bad = 0
for (const c of CASES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcls-'))
  const html = BASE.replace('</script>', `${c.code}\n</script>`)
  fs.writeFileSync(path.join(dir, 'probe.html'), html, 'utf8')

  let out = ''
  let failed = false
  try {
    out = execFileSync(process.execPath, [CHECKER, '--dir', dir], { encoding: 'utf8' })
  } catch (e) {
    failed = true
    out = String(e.stdout || '') + String(e.stderr || '')
  }
  fs.rmSync(dir, { recursive: true, force: true })

  const gotDefect = failed
  const ok = gotDefect === c.defect
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}：期望${c.defect ? '报缺陷' : '通过'}，实际${gotDefect ? '报缺陷' : '通过'}`)
  if (!ok) {
    bad++
    console.log('      ' + out.split('\n').filter((l) => l.includes('FAIL') || l.includes('RESULT')).join(' | '))
  }
}

console.log(bad ? `\n==RESULT== ${bad}/${CASES.length} 个用例不符合预期` : `\n==RESULT== ${CASES.length} 个用例全部符合预期`)
process.exit(bad ? 1 : 0)

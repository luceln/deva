#!/usr/bin/env node
/**
 * `MemberWorktreePanel` 用到的每个 `cf.member.memberWorktree.*` 词条，在中英两区是否真的能取到文案。
 *
 * ## 为什么不能只查字面存在
 *
 * `i18n.tsx` 的 `resolve()` 在缺 key 时**直接返回 key 字符串本身**（`return key`）：
 *
 *     if (typeof cur !== 'object' || cur === null || !(p in cur)) return key
 *
 * 所以缺词条**不会报错、不会空白**，界面上就显示成 `cf.member.memberWorktree.title` 这样一行
 * 点分标识符。用 grep 去查「messages.ts 里有没有 memberWorktree.title」这种字面检查，
 * 查的是一份**手写清单**，跟运行时能不能取到是两件事 —— 手写清单漏一个 key，判据仍然全绿。
 *
 * 本脚本的做法：**把生产 `messages.ts` 真的打包出来 require**，拿真实对象按 key 逐层下钻，
 * 并断言取到的是「非空字符串且不等于 key 本身」。这样就等价于运行时 `t()` 的结果。
 *
 * 用的 key 清单也不是手写：从 `MemberWorktreePanel.tsx` 源码里扫出来，源码加一个 key 判据自动跟上。
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const DESKTOP = path.resolve(__dirname, '..', '..', 'apps', 'desktop')
const REPO = path.resolve(DESKTOP, '..', '..')
const PANEL = path.join(DESKTOP, 'src/renderer/src/redesign/MemberWorktreePanel.tsx')
const TMP = path.join(DESKTOP, '.tmp-check')

/** esbuild 装在仓库根 node_modules（pnpm 提升），先找根再退到 desktop。 */
const ESBUILD = [
  path.join(REPO, 'node_modules/@esbuild/win32-x64/esbuild.exe'),
  path.join(REPO, 'node_modules/.bin/esbuild'),
  path.join(DESKTOP, 'node_modules/.bin/esbuild')
].find((p) => fs.existsSync(p))

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass += 1
  console.log(`  PASS ${n}${d ? ` :: ${d}` : ''}`)
}
const bad = (n, d) => {
  fail += 1
  console.log(`  FAIL ${n}${d ? ` :: ${d}` : ''}`)
}

/* ── 1. 把生产词条表真的打出来 ── */
console.log('== 1. 加载生产 messages.ts（打包后 require，不是读文本）==')
fs.mkdirSync(TMP, { recursive: true })
const out = path.join(TMP, 'messages.cjs')
if (!ESBUILD) {
  bad('找不到 esbuild', '无法打包 messages.ts')
  console.log('\n==RESULT== 环境缺 esbuild')
  process.exit(1)
}
try {
  execFileSync(
    ESBUILD,
    [
      path.join(DESKTOP, 'src/renderer/src/i18n/messages.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${out}`,
      '--log-level=error'
    ],
    { cwd: DESKTOP, stdio: 'pipe' }
  )
  ok('messages.ts 打包成功', path.relative(DESKTOP, out))
} catch (e) {
  bad('messages.ts 打包失败', String(e.stderr || e.message).split('\n')[0])
  console.log('\n==RESULT== 打包失败，后续断言无法进行')
  process.exit(1)
}

const { messages } = require(out)
const LOCALES = ['zh-CN', 'en']
for (const l of LOCALES) {
  if (messages[l] && typeof messages[l] === 'object') ok(`词条表含 ${l}`)
  else bad(`词条表缺 ${l}`, '界面切换该语言会整片显示 key')
}

/**
 * 与 `i18n.tsx` 的 `resolve()` 逐字同构（那边不导出，只能照抄一份）。
 * 关键点：缺 key 时返回 `key` 本身 —— 这正是界面显示点分标识符的原因，也是本判据的判据。
 */
function resolve(tree, key) {
  const parts = key.split('.')
  let cur = tree
  for (const p of parts) {
    if (typeof cur !== 'object' || cur === null || !(p in cur)) return key
    cur = cur[p]
  }
  return typeof cur === 'string' ? cur : key
}

/* ── 2. 从面板源码扫出真实用到的 key ── */
console.log('\n== 2. 从 MemberWorktreePanel.tsx 扫出实际用到的 key ==')
const panel = fs.readFileSync(PANEL, 'utf8')
const used = [...new Set([...panel.matchAll(/cf\.member\.memberWorktree\.[A-Za-z0-9]+/g)].map((m) => m[0]))].sort()
if (used.length === 0) {
  bad('扫不到任何 key', '面板可能改了取值方式，判据清单需同步更新')
} else {
  ok('扫到面板用到的 key', `${used.length} 个`)
}

/* ── 3. 逐 key 在中英两区解析，必须取到真文案 ── */
console.log('\n== 3. 逐 key 在两区解析（结果不得等于 key 本身）==')
const missing = { 'zh-CN': [], en: [] }
for (const key of used) {
  for (const l of LOCALES) {
    const v = resolve(messages[l], key)
    /*
     * 判「能用」而不是「有定义」：值必须是非空字符串，且**不等于 key**。
     * 后者就是 `resolve()` 的缺省返回，缺词条时界面上看到的就是它。
     */
    if (typeof v !== 'string' || v.trim() === '' || v === key) missing[l].push(key)
  }
}
for (const l of LOCALES) {
  if (missing[l].length === 0) ok(`${l} 全部 ${used.length} 个 key 都能取到文案`)
  else {
    bad(
      `${l} 有 ${missing[l].length}/${used.length} 个 key 取不到文案`,
      `界面会显示成点分标识符：${missing[l].slice(0, 3).join(', ')}${missing[l].length > 3 ? ' …' : ''}`
    )
    for (const k of missing[l]) console.log(`       ↳ ${l} 缺: ${k}`)
  }
}

/* ── 4. 占位符必须都在对应词条里（否则 t().replace 白做）── */
console.log('\n== 4. 源码里 t(key).replace(占位符) 的配对，词条里确实有该占位符 ==')
/*
 * 面板会做 `t('...headline').replace('{name}', props.name)` 这类填充。
 * 判据必须按 **key ↔ 占位符配对**来查，不能只查「整个词条表里有这个占位符」：
 * `{name}` 在 headline、titleActive 之外的多条词条里都出现过，只查表级存在的话，
 * 把 headline 里的 `{name}` 删掉、别的词条还带着，判据照样全绿（实测确认过）。
 */
const pairs = [...panel.matchAll(/t\('(cf\.member\.memberWorktree\.[A-Za-z0-9]+)'\)\s*\.replace\('(\{[a-zA-Z]+\})'/g)]
  .map((m) => ({ key: m[1], ph: m[2] }))
  .sort((a, b) => (a.key + a.ph).localeCompare(b.key + b.ph))
if (pairs.length === 0) ok('面板无 t(key).replace 配对', '跳过')
else {
  ok('面板占位符配对', pairs.map((p) => `${p.key.split('.').pop()}${p.ph}`).join(' '))
  for (const l of LOCALES) {
    const broken = pairs.filter((p) => !resolve(messages[l], p.key).includes(p.ph))
    if (broken.length === 0) ok(`${l} 每对 key↔占位符都对得上`, `${pairs.length} 对`)
    else {
      bad(
        `${l} 有 ${broken.length} 对 key↔占位符对不上`,
        broken.map((p) => `${p.key.split('.').pop()} 缺 ${p.ph}`).join('；') + ' —— 填充是空操作'
      )
    }
  }
}

/* ── 5. 两区 key 集合一致（防止只补了一边）── */
console.log('\n== 5. 中英两区 memberWorktree 的 key 集合一致 ==')
const keysOf = (l) => {
  const node = (messages[l] || {}).cf && messages[l].cf.member && messages[l].cf.member.memberWorktree
  return node && typeof node === 'object' ? Object.keys(node).sort() : []
}
const kzh = keysOf('zh-CN')
const ken = keysOf('en')
if (kzh.length === 0) bad('zh 区没有 memberWorktree 块')
else if (ken.length === 0) bad('en 区没有 memberWorktree 块')
else if (kzh.join('\0') === ken.join('\0')) ok('两区 key 一致', `${kzh.length} 个（面板用 ${used.length}，其余留给待重写的 Dialog）`)
else {
  const onlyZh = kzh.filter((k) => !ken.includes(k))
  const onlyEn = ken.filter((k) => !kzh.includes(k))
  bad('两区 key 不一致', `仅 zh: ${onlyZh.join(',') || '无'}；仅 en: ${onlyEn.join(',') || '无'}`)
}

console.log(
  fail === 0 ? `\n==RESULT== ${pass} PASS / 0 FAIL` : `\n==RESULT== ${pass} PASS / ${fail} FAIL`
)
process.exit(fail === 0 ? 0 : 1)

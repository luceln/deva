/**
 * 工具名中文映射覆盖率判据：**主进程注册的每一个工具，渲染层的 `TOOL_META` 都得有中文名**。
 *
 * ## 为什么需要它
 *
 * 2026-12-11 用户截图：时间轴上「已查看用法」那一步的正文是
 * 「看板列表、看板详情、看板决策、**board_verify**、移动看板卡、**board_propose_closeout**、看板评…」——
 * `main/services/tool-catalog.ts` 注册了 17 个 board 工具，`features/chat/blocks.tsx` 的 `TOOL_META`
 * 只登记了 11 个，缺的 6 个退回原始工具名，`snake_case` 直接印在界面上。
 *
 * 这类漏账编译器抓不到：`TOOL_META` 是普通对象，`t()` 的键是拼接出来的字符串（`chat.tool.${key}`），
 * 少一个键既不报类型错、也不报键错，只在那一屏恰好渲染到它时才露出来。所以只能对表：
 * 一边是主进程的工具表，一边是渲染层的映射表，**差集必须为空**。
 *
 * ## 三条判据
 *
 * 1. `tool-catalog.ts` 的键 − `TOOL_META` 的键 = ∅（本次要堵的口子）。
 * 2. `TOOL_META` 的每个键，四份词条都在：`chat.tool.<key>` + `chat.flow.{base|done|doing}.<key>`，
 *    中英各一份。只加 `chat.tool` 不加 flow → 界面上露出 `chat.flow.done.boardXxx` 裸键。
 * 3. 未登记的工具**必须原样显示标识符**：`flowObject` 的未知分支 `return { text: name, full: name }`、
 *    `usageObject` 认不出就写 `n`，且不能出现「另 N 个工具」这类归并兜底。
 *    理由见 `blocks.tsx` 里 `usageObject` 的注释：兜底的价值在于暴露问题，不在于好看——
 *    归并成中性说法会让「映射漏了」这件事在界面上消失。MCP 工具（`<serverId>__<tool>`）走同一条路，
 *    那是用户自己配的名字，显示原名正确。
 *
 * 用法：`node .deva/qa/check-tool-meta.cjs`（退出码 0 = PASS）。
 */
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.resolve(__dirname, '../..')
const SRC = path.join(ROOT, 'apps/desktop/src')
const CATALOG = path.join(SRC, 'main/services/tool-catalog.ts')
const BLOCKS = path.join(SRC, 'renderer/src/features/chat/blocks.tsx')
const FORK = path.join(SRC, 'renderer/src/i18n/fork.ts')
const MESSAGES = path.join(SRC, 'renderer/src/i18n/messages.ts')
// 判据 3 对源码做正则断言，必须先剥注释，否则注释里的同名片段能让断言假绿。
const { stripComments } = require('./lib/strip-comments.cjs')

const fail = (msg) => {
  console.error(`FAIL ${msg}`)
  process.exitCode = 1
}
const ok = (msg) => console.log(`PASS ${msg}`)

/** 把 TS 模块打成 CJS 再 require（同 check-i18n-keys.cjs：文件名带路径 hash + 序号，防 require 缓存串味）。 */
let seq = 0
function requireBundled(entry) {
  const bundle = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent'
  })
  seq += 1
  const tag = require('node:crypto').createHash('sha1').update(path.resolve(entry)).digest('hex').slice(0, 8)
  const tmp = path.join(__dirname, `.toolmeta-probe-${tag}-${seq}-${process.pid}.cjs`)
  fs.writeFileSync(tmp, bundle.outputFiles[0].text)
  try {
    return require(tmp)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/** `tool-catalog.ts` 的工具表键（顶格两空格的 `name: {`，注释里出现的名字不算）。 */
function catalogTools() {
  const src = fs.readFileSync(CATALOG, 'utf8')
  const names = new Set()
  for (const m of src.matchAll(/^ {2}([a-z][a-z0-9_]*): \{/gm)) names.add(m[1])
  if (names.size < 30) throw new Error(`tool-catalog.ts 只解析出 ${names.size} 个工具，正则多半过期了`)
  return names
}

/** `blocks.tsx` 的 `TOOL_META` 键。 */
function metaTools() {
  const src = fs.readFileSync(BLOCKS, 'utf8')
  const start = src.indexOf('const TOOL_META')
  if (start < 0) throw new Error('blocks.tsx 里找不到 TOOL_META')
  const end = src.indexOf('/** browser 工具的各个动作', start)
  if (end < 0) throw new Error('找不到 TOOL_META 块的结尾标记（/ ** browser 工具的各个动作）')
  const block = src.slice(start, end)
  const keys = new Set()
  for (const m of block.matchAll(/^ {2}([a-z][a-z0-9_]*): \{ key: '([A-Za-z0-9]+)'/gm)) keys.add(m[1])
  if (!keys.size) throw new Error('TOOL_META 解析出 0 个键')
  return keys
}

/** fork 深合并到 messages 之上，取某语言的点分键集合。 */
function i18nKeys(locale) {
  const base = requireBundled(MESSAGES).messages[locale]
  const fork = locale === 'en' ? requireBundled(FORK).forkEn : requireBundled(FORK).forkZhCN
  const merge = (a, b) => {
    const out = { ...a }
    for (const [k, v] of Object.entries(b)) {
      out[k] = v && typeof v === 'object' && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v
    }
    return out
  }
  const flat = (node, prefix = '', acc = []) => {
    for (const [k, v] of Object.entries(node)) {
      const key = prefix ? `${prefix}.${k}` : k
      if (v && typeof v === 'object') flat(v, key, acc)
      else acc.push(key)
    }
    return acc
  }
  return new Set(flat(merge(base, fork)))
}

const catalog = catalogTools()
const meta = metaTools()

// ── 判据 1：主进程注册的工具都配了中文名 ──
const missing = [...catalog].filter((n) => !meta.has(n)).sort()
if (missing.length) {
  fail(`tool-catalog.ts 里这 ${missing.length} 个工具在 TOOL_META 里没有映射（界面上会露原始工具名）：\n    ${missing.join('\n    ')}`)
} else {
  ok(`tool-catalog.ts 的 ${catalog.size} 个工具全部有 TOOL_META 映射（差集为空）`)
}

// ── 判据 2：每个映射键的四份词条都在，中英各一份 ──
const zh = i18nKeys('zh-CN')
const en = i18nKeys('en')
const missingKeys = []
const keyOf = new Map()
{
  const src = fs.readFileSync(BLOCKS, 'utf8')
  const start = src.indexOf('const TOOL_META')
  const end = src.indexOf('/** browser 工具的各个动作', start)
  for (const m of src.slice(start, end).matchAll(/^ {2}([a-z][a-z0-9_]*): \{ key: '([A-Za-z0-9]+)'/gm)) keyOf.set(m[1], m[2])
}
for (const [name, key] of [...keyOf].sort((a, b) => a[0].localeCompare(b[0]))) {
  for (const dict of [['zh-CN', zh], ['en', en]]) {
    for (const k of [`chat.tool.${key}`, `chat.flow.base.${key}`, `chat.flow.done.${key}`, `chat.flow.doing.${key}`]) {
      if (!dict[1].has(k)) missingKeys.push(`${name} → ${dict[0]} 缺 ${k}`)
    }
  }
}
if (missingKeys.length) {
  fail(`以下映射缺词条（会露出裸键或空文案）：\n    ${missingKeys.join('\n    ')}`)
} else {
  ok(`${keyOf.size} 个映射键的 chat.tool + chat.flow.{base,done,doing} 中英各一份，齐全`)
}

// ── 判据 3：未登记的工具**必须原样显示标识符**（兜底的价值在于暴露问题，不在于好看） ──
const blocksSrc = stripComments(fs.readFileSync(BLOCKS, 'utf8'))
const checks = [
  ['flowObject 的未知分支原样返回工具名', /if \(!TOOL_META\[name\]\) return \{ text: name, full: name \}/.test(blocksSrc)],
  ['usageObject 认不出的名字原样写进列表', /return t && key \? t\(`chat\.tool\.\$\{key\}`\) : n/.test(blocksSrc)],
  ['不能出现「另 N 个工具」这类归并兜底', !blocksSrc.includes('unknownOthers')],
  ['词条里也没有 unknownOthers', !zh.has('chat.tool.unknownOthers') && !en.has('chat.tool.unknownOthers')]
]
for (const [label, pass] of checks) {
  if (pass) ok(label)
  else fail(label)
}

if (process.exitCode) console.error('\n有一条判据没过，见上面 FAIL。')
else console.log('\n全部 PASS：内置工具映射 100% 覆盖（漏了 CI 红 + 界面露原名），未登记工具原样显示标识符。')

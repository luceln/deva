#!/usr/bin/env node
/**
 * 判据：#166 第 3 条「工作区界面目录探测（方案①）」。
 *
 * 锁这些事（纯函数 + 解析层 + 真实目录集成）：
 *   1. `shared/research-brief.ts` 的 `detectUiBaselineDirs`：按技术栈缩候选（react/next… → app/pages；
 *      vite 配置也判栈），只取真实存在的候选、按候选顺序、去重、裸 `src` 永不入选、探测不到返回空；
 *   2. `detectCoreSegments`：历史核心目录里真实存在的那些，缺哪个不出哪个；
 *   3. `quality-guard.ts` 的 `resolveBaselineDirs` / `resolveCoreSegments`：配置 `antiHandroll.baselineDirs`
 *      / `coreSegments` 优先（不探测），否则按工作区探测，探测为空回落历史默认（renderer/mobile、
 *      shared/main/providers）——空返回是纯函数的事，兜底是调用方的事；
 *   4. 集成：真实临时工作区（package.json 依赖 + 目录树）经 `workspaceSignals` 读盘后命中预期目录；
 *      配置存在时以配置优先、不返回探测结果；`isBaselinePath` 用探测结果判段，裸 `src` 不算界面。
 *
 * 为什么对纯函数做单测：选目录逻辑与读盘分离（`WorkspaceSignals` 纯数据），构造信号即可断言，
 * 不碰 fs、不受工作区变化影响，稳定。读盘/兜底那层用临时工作区 + 临时 DEVA_HOME 配置验证。
 *
 * 反向注入（`--break=`，锚点带上下文并校验命中恰好 1 次；BREAK_WANT 按实际行为校准，预期外的红报 EXTRA）：
 *   - `no-stack`        栈信号判了等于没判（永远回全候选）→ U2b / U7b 红；
 *   - `src-allowed`     裸 src 也当界面目录 → U5 / U5b / U6 / U7 红；
 *   - `dup-per-dir`     按 dirs 逐段推、不去重 → U2 / U4 / U4b / U6 红（顺序也乱、重复也出）；
 *   - `core-all`        核心段不看存在性、永远回全三 → C2 / W4 红；
 *   - `no-fallback`     探测为空不回兜底（返回空）→ R1 / R4 / W2 红；
 *   - `config-ignored`  解析层无视配置、永远探测/兜底 → R2 / R3 / R5 / W3 红。
 *
 * 天然失败证据：实现是后补的，正常模式之外用 `QA_166_OLD=1` 走旧源码（`git show HEAD:<path>` 覆写
 * `shared/research-brief.ts` / `services/quality-guard.ts`）打包，断言在旧代码上天然红（不是 --break 造的红）：
 *   `QA_166_OLD=1 node .deva/qa/check-166-ui-dir-probe.cjs`
 *
 * 用法：`node .deva/qa/check-166-ui-dir-probe.cjs [--break=<name>]`（退出码 0 = 全过 / 反向通过）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SHARED = path.join(SRC, 'shared', 'research-brief.ts')
const QG = path.join(SRC, 'main', 'services', 'quality-guard.ts')
const CFG = path.join(SRC, 'main', 'services', 'config.ts')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'ui-dir-probe')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const OLD_SOURCE = process.env.QA_166_OLD === '1'

const BREAKS = ['no-stack', 'src-allowed', 'dup-per-dir', 'core-all', 'no-fallback', 'config-ignored']
/** 每条反向注入必须变红的断言 id（按实际行为校准；不在此表里的红算 EXTRA，判失败）。 */
const BREAK_WANT = {
  'no-stack': ['U2b', 'U7b'],
  'src-allowed': ['U5', 'U5b', 'U6', 'U7'],
  'dup-per-dir': ['U2', 'U4', 'U4b', 'U6'],
  'core-all': ['C2', 'W4'],
  'no-fallback': ['R1', 'R4', 'W2'],
  'config-ignored': ['R2', 'R3', 'R5', 'W3']
}

/* 临时工作区 / 配置根：绝不指向真实用户目录。 */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-166-ui-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

const passes = []
const fails = []
function ok(id, label) {
  passes.push(id)
  console.log(`  PASS ${id} ${label}`)
}
function bad(id, label, detail) {
  fails.push(id)
  console.log(`  FAIL ${id} ${label}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`)
}
/** 单条断言：fn 返回 true 通过；返回 { detail } 或其它值失败；抛错也算失败（旧代码上函数可能不存在）。 */
function check(id, label, fn) {
  let r
  try {
    r = fn()
  } catch (e) {
    bad(id, label, 'EXC ' + (e && e.message))
    return
  }
  if (r === true) ok(id, label)
  else bad(id, label, r && typeof r === 'object' && 'detail' in r ? r.detail : r)
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const show = (v) => ({ detail: { got: v } })

/** esbuild `--break` 注入：读源码、逐条替换、每条校验命中恰好 1 次。 */
function breakEdits() {
  const L = (s) => s // 仅作可读性
  if (BREAK === 'no-stack') {
    return [
      {
        filter: /shared[\\/]research-brief\.ts$/,
        edits: [
          [
            'function stackUiCandidates(sig: WorkspaceSignals): readonly string[] {\n  const deps = new Set(sig.deps.map((d) => d.toLowerCase()))',
            'function stackUiCandidates(sig: WorkspaceSignals): readonly string[] {\n  return UI_BASELINE_CANDIDATES\n  const deps = new Set(sig.deps.map((d) => d.toLowerCase()))'
          ]
        ]
      }
    ]
  }
  if (BREAK === 'src-allowed') {
    return [
      {
        filter: /shared[\\/]research-brief\.ts$/,
        edits: [
          [
            '  const out: string[] = []\n  for (const c of cands) if (names.has(c) && !out.includes(c)) out.push(c)\n  return out',
            '  const out: string[] = []\n  for (const c of cands) if (names.has(c) && !out.includes(c)) out.push(c)\n  if (names.has(\'src\') && !out.includes(\'src\')) out.push(\'src\')\n  return out'
          ]
        ]
      }
    ]
  }
  if (BREAK === 'dup-per-dir') {
    return [
      {
        filter: /shared[\\/]research-brief\.ts$/,
        edits: [
          [
            '  const out: string[] = []\n  for (const c of cands) if (names.has(c) && !out.includes(c)) out.push(c)\n  return out',
            '  const out: string[] = []\n  for (const d of sig.dirs) for (const seg of d.split(\'/\')) if (cands.includes(seg)) out.push(seg)\n  return out'
          ]
        ]
      }
    ]
  }
  if (BREAK === 'core-all') {
    return [
      {
        filter: /shared[\\/]research-brief\.ts$/,
        edits: [
          [
            '  for (const c of DEFAULT_CORE_SEGMENTS) if (names.has(c) && !out.includes(c)) out.push(c)',
            '  for (const c of DEFAULT_CORE_SEGMENTS) if (!out.includes(c)) out.push(c)'
          ]
        ]
      }
    ]
  }
  if (BREAK === 'no-fallback') {
    return [
      {
        filter: /services[\\/]quality-guard\.ts$/,
        edits: [
          [
            '  const detected = detectUiBaselineDirs(workspaceSignals(root))\n  return detected.length ? detected : [...DEFAULT_BASELINE_DIRS]',
            '  const detected = detectUiBaselineDirs(workspaceSignals(root))\n  return detected'
          ],
          [
            '  const detected = detectCoreSegments(workspaceSignals(root))\n  return detected.length ? detected : [...DEFAULT_CORE_SEGMENTS]',
            '  const detected = detectCoreSegments(workspaceSignals(root))\n  return detected'
          ]
        ]
      }
    ]
  }
  if (BREAK === 'config-ignored') {
    return [
      {
        filter: /services[\\/]quality-guard\.ts$/,
        edits: [
          [
            '    const raw = getConfig().antiHandroll\n    return raw && typeof raw === \'object\' ? (raw as Record<string, unknown>) : undefined',
            '    return undefined'
          ]
        ]
      }
    ]
  }
  throw new Error('未知 QA_BREAK=' + BREAK)
}

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(SHARED)}\n` +
      `export * from ${JSON.stringify(QG)}\n` +
      `export { reloadConfigFromDisk } from ${JSON.stringify(CFG)}\n`
  )
  const plugins = []
  if (OLD_SOURCE) {
    /* 旧源码证据：用 HEAD 版本覆写这两个被测文件，其余（config/依赖图）保持工作区当前版本，
       证明「没有本次改动时这些断言天然红」。 */
    const oldMap = [
      [/shared[\\/]research-brief\.ts$/, 'apps/desktop/src/shared/research-brief.ts'],
      [/services[\\/]quality-guard\.ts$/, 'apps/desktop/src/main/services/quality-guard.ts']
    ]
    plugins.push({
      name: 'old-source',
      setup(b) {
        for (const [filter, rel] of oldMap) {
          b.onLoad({ filter }, (a) => {
            const src = execFileSync('git', ['show', `HEAD:${rel}`], { cwd: REPO, encoding: 'utf8' })
            return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
          })
        }
      }
    })
  }
  if (BREAK) {
    const groups = breakEdits()
    plugins.push({
      name: 'qa-break',
      setup(b) {
        for (const g of groups) {
          b.onLoad({ filter: g.filter }, (a) => {
            let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
            for (const [from, to] of g.edits) {
              const n = src.split(from).length - 1
              if (n !== 1) throw new Error(`QA_BREAK=${BREAK} 锚点命中 ${n} 次（应为 1）：${from.slice(0, 70)}`)
              src = src.replace(from, to)
            }
            return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
          })
        }
      }
    })
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const Module = require('module')
  const m = new Module()
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

const sig = (o) => ({ dirs: [], deps: [], configFiles: [], ...o })

function writeConfig(obj) {
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(obj))
  M.reloadConfigFromDisk()
}
/** 建临时工作区：files 是「文件/目录路径 → 内容」；目录写成空串会建成空目录。返回根。 */
function makeWorkspace(name, layout) {
  const root = path.join(ROOT, name)
  fs.mkdirSync(root, { recursive: true })
  for (const [rel, content] of Object.entries(layout)) {
    const abs = path.join(root, rel)
    if (content === null) fs.mkdirSync(abs, { recursive: true })
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, content)
    }
  }
  return root
}

let M

async function main() {
  M = await load()

  console.log('-- 纯函数 detectUiBaselineDirs（U）--')
  check('U1', '正常 react → [app]', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: ['react'], dirs: ['app'] }))
    return eq(g, ['app']) || show(g)
  })
  check('U2', '正常 next → [app, pages]（按候选顺序）', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: ['next'], dirs: ['pages', 'app'] }))
    return eq(g, ['app', 'pages']) || show(g)
  })
  check('U2b', '技术栈缩候选：react 时 web/frontend 不算（仍在 app/pages 内）', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: ['react'], dirs: ['app', 'web', 'frontend'] }))
    return eq(g, ['app']) || show(g)
  })
  check('U3', '空：有信号但候选都不存在 → []', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: ['next'], dirs: ['docs', 'lib'] }))
    return eq(g, []) || show(g)
  })
  check('U3b', '空：完全无信号无目录 → []', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], dirs: [] }))
    return eq(g, []) || show(g)
  })
  check('U4', '无信号：按候选顺序（renderer 在前、frontend 在后）', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], dirs: ['frontend', 'renderer'] }))
    return eq(g, ['renderer', 'frontend']) || show(g)
  })
  check('U4b', '无信号：全候选按候选表顺序返回', () => {
    const g = M.detectUiBaselineDirs(
      sig({ deps: [], dirs: ['client', 'ui', 'web', 'frontend', 'pages', 'app', 'mobile', 'renderer'] })
    )
    return eq(g, ['renderer', 'mobile', 'app', 'pages', 'web', 'frontend', 'ui', 'client']) || show(g)
  })
  check('U5', '裸 src 排除：{src, app} → 只 app', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], dirs: ['src', 'app'] }))
    return (eq(g, ['app']) && !g.includes('src')) || show(g)
  })
  check('U5b', '裸 src 单独存在 → []（src 永不入选）', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], dirs: ['src'] }))
    return eq(g, []) || show(g)
  })
  check('U6', '重复：{app, src/app} 只出一次 app', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], dirs: ['app', 'src/app'] }))
    return eq(g, ['app']) || show(g)
  })
  check('U7', '多级：{src/app, packages/web} → [app, web]', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], dirs: ['src/app', 'packages/web'] }))
    return eq(g, ['app', 'web']) || show(g)
  })
  check('U7b', '配置判栈：vite.config.ts → 缩到 app/pages（web 不算）', () => {
    const g = M.detectUiBaselineDirs(sig({ deps: [], configFiles: ['vite.config.ts'], dirs: ['app', 'pages', 'web'] }))
    return eq(g, ['app', 'pages']) || show(g)
  })
  check('K3', '候选表不含裸 src（UI_BASELINE_CANDIDATES）', () => {
    const c = M.UI_BASELINE_CANDIDATES
    return (Array.isArray(c) && !c.includes('src') && c.includes('renderer') && c.includes('client')) || show(c)
  })

  console.log('-- 纯函数 detectCoreSegments（C）--')
  check('C1', '三核心段都在 → 全出', () => {
    const g = M.detectCoreSegments(sig({ dirs: ['shared', 'main', 'providers'] }))
    return eq(g, ['shared', 'main', 'providers']) || show(g)
  })
  check('C2', '缺则不出：{shared, src} → [shared]', () => {
    const g = M.detectCoreSegments(sig({ dirs: ['shared', 'src'] }))
    return eq(g, ['shared']) || show(g)
  })
  check('C2b', '按历史默认顺序（与 dirs 顺序无关）', () => {
    const g = M.detectCoreSegments(sig({ dirs: ['providers', 'main', 'shared'] }))
    return eq(g, ['shared', 'main', 'providers']) || show(g)
  })

  console.log('-- 解析层配置 / 兜底（R）--')
  writeConfig({}) // 无 antiHandroll
  check('R1', '无配置 + 无根 → 回落 DEFAULT_UI_BASELINE_DIRS = [renderer, mobile]', () => {
    const g = M.resolveBaselineDirs(null)
    return eq(g, ['renderer', 'mobile']) || show(g)
  })
  check('R4', '无配置 + 无根 → 回落 DEFAULT_CORE_SEGMENTS = [shared, main, providers]', () => {
    const g = M.resolveCoreSegments(null)
    return eq(g, ['shared', 'main', 'providers']) || show(g)
  })
  writeConfig({ antiHandroll: { baselineDirs: ['ui'] } })
  check('R2', '配置 baselineDirs 优先 → [ui]', () => {
    const g = M.resolveBaselineDirs(null)
    return eq(g, ['ui']) || show(g)
  })
  writeConfig({ antiHandroll: { baselineDirs: [' ui ', '\\web\\'] } })
  check('R3', '配置归一化（去空白 / 反斜杠 / 首尾斜杠）→ [ui, web]', () => {
    const g = M.resolveBaselineDirs(null)
    return eq(g, ['ui', 'web']) || show(g)
  })
  writeConfig({ antiHandroll: { coreSegments: ['core-x', 'core-y'] } })
  check('R5', '配置 coreSegments 优先 → [core-x, core-y]', () => {
    const g = M.resolveCoreSegments(null)
    return eq(g, ['core-x', 'core-y']) || show(g)
  })

  console.log('-- 集成：真实工作区读盘（W）--')
  writeConfig({})
  const wsReact = makeWorkspace('ws-react', {
    'package.json': JSON.stringify({ dependencies: { react: '^18.0.0' } }),
    app: null
  })
  const wsEmpty = makeWorkspace('ws-empty', { 'package.json': JSON.stringify({ name: 'x' }), docs: null })
  const wsCore = makeWorkspace('ws-core', { shared: null, main: null })
  const wsCfg = makeWorkspace('ws-cfg', {
    'package.json': JSON.stringify({ dependencies: { react: '^18.0.0' } }),
    app: null
  })
  check('W1', '探测正例：react + app/ → resolveBaselineDirs(root) = [app]', () => {
    const g = M.resolveBaselineDirs(wsReact)
    return eq(g, ['app']) || show(g)
  })
  check('W2', '探测空 → 回落默认 [renderer, mobile]', () => {
    const g = M.resolveBaselineDirs(wsEmpty)
    return eq(g, ['renderer', 'mobile']) || show(g)
  })
  check('W4', '核心探测：shared/ main/ → resolveCoreSegments(root) = [shared, main]', () => {
    const g = M.resolveCoreSegments(wsCore)
    return eq(g, ['shared', 'main']) || show(g)
  })
  check('W5', 'isBaselinePath 用探测结果判段：app/x 真、src/x 假', () => {
    const dirs = M.resolveBaselineDirs(wsReact)
    const a = M.isBaselinePath('app/x.tsx', dirs)
    const b = M.isBaselinePath('src/x.ts', dirs)
    return (a === true && b === false) || { detail: { app: a, src: b, dirs } }
  })
  writeConfig({ antiHandroll: { baselineDirs: ['ui'] } })
  check('W3', '配置优先于探测：react+app 工作区仍按配置 [ui]，不返回探测的 app', () => {
    const g = M.resolveBaselineDirs(wsCfg)
    return eq(g, ['ui']) || show(g)
  })

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }

  /* 汇总 */
  if (BREAK) {
    const want = BREAK_WANT[BREAK] || []
    const extra = fails.filter((id) => !want.includes(id))
    const missing = want.filter((id) => !fails.includes(id))
    const verOk = extra.length === 0 && missing.length === 0
    console.log(`\n结果：PASS ${passes.length} / FAIL ${fails.length}（--break=${BREAK}）`)
    console.log(`  预期红：${want.join(', ') || '（无）'}　实际红：${fails.join(', ') || '（无）'}`)
    if (missing.length) console.log(`  缺少预期红（MISSING）：${missing.join(', ')}`)
    if (extra.length) console.log(`  预期外的红（EXTRA）：${extra.join(', ')}`)
    console.log(`结论：${verOk ? 'PASS —— 反向通过：预期红的都红了，其余保持通过' : 'FAIL —— 反向注入不符合预期'}`)
    process.exit(verOk ? 0 : 1)
  } else {
    console.log(`\n结果：PASS ${passes.length} / FAIL ${fails.length}${OLD_SOURCE ? '（QA_166_OLD=1 旧源码）' : ''}`)
    console.log(`结论：${fails.length ? 'FAIL' : 'PASS —— 全部断言通过'}`)
    process.exit(fails.length ? 1 : 0)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

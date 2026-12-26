#!/usr/bin/env node
/**
 * 判据：#106 路 1 本地检索（`main/services/knowledge-local.ts`）。
 *
 * 锁这些事：
 *   1. 排除规则：`.d.ts` / `.map` / `*.min.js` 与二进制扩展名不打开；`IGNORE_DIRS`（node_modules / .git …）
 *      不进入；二进制文件（含 NUL 字节）不打开；单文件超 512KB 跳过；
 *   2. 上限：top-k 默认 5、到数即停；`maxFiles` 到顶截断并在 `gaps` 写明；
 *   3. 常量：`LOCAL_MAX_FILES = 8000`、`LOCAL_MAX_FILE_BYTES = 512KB`、`LOCAL_TOP_K = 5`、`LOCAL_EXCERPT_CHARS = 160`；
 *   4. `AGENTS.md` / `notes/` 的定点检索范围与 `loadProjectDocChain` 一致（`node_modules` 里的 AGENTS.md 不读）；
 *   5. 未挂载工作区（`root = null`）不扫，`gaps` 写明。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 knowledge-local.ts）：
 *   - `no-exclude`：`isExcludedFile` 不排除 `.d.ts` / `.map` / `.min.js` → `exclude` 场景红；
 *   - `no-topk-stop`：去掉 top-k 截断（`.slice(0, topK)` 放开）→ `topk-truncate` 场景红（命中数超过 5）；
 *   - `no-tokenize`：`tokenizeQuery` 退回整串（不切词）→ `token-hit` 场景红（中文整句命中 0）；
 *   - `no-truncate-gap`：截断时不写 `gaps` → `topk-truncate` 场景红。
 *
 * 用法：`node .deva/qa/check-knowledge-local.cjs [--break=<name>]`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-local')
const BUNDLE = path.join(BUNDLE_DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const eq = (l, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`)
}
const yes = (l, cond, detail) => (cond ? ok(l, detail) : bad(l, detail))

/** 在临时目录里建一棵测试树（路径相对 root）。 */
function plant(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'knowledge-local'))}\n`)
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]knowledge-local\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（knowledge-local.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-exclude') {
            must(
              "  if (name.endsWith('.d.ts') || name.endsWith('.map') || name.endsWith('.min.js')) return true",
              '  if (false) return true'
            )
          } else if (BREAK === 'no-topk-stop') {
            must('    .slice(0, topK)', '    .slice(0, 100000)')
          } else if (BREAK === 'no-tokenize') {
            must('  const tokens = new Set<string>()', '  if (raw) return [raw]\n  const tokens = new Set<string>()')
          } else if (BREAK === 'no-truncate-gap') {
            must('  if (state.truncated) gaps.push(`只扫了前 ${maxFiles} 个文件（目录太大，到上限即停）`)', '  void state')
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'silent'
  }).then((r) => fs.writeFileSync(BUNDLE, r.outputFiles[0].text))
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

async function runScenario(scen) {
  const L = require(BUNDLE)
  const work = path.join(process.env.DEVA_HOME, 'ws')

  if (scen === 'constants') {
    eq('N1 LOCAL_MAX_FILES=8000', L.LOCAL_MAX_FILES, 8000)
    eq('N2 LOCAL_MAX_FILE_BYTES=512KB', L.LOCAL_MAX_FILE_BYTES, 512 * 1024)
    eq('N3 LOCAL_TOP_K=5', L.LOCAL_TOP_K, 5)
    eq('N4 LOCAL_EXCERPT_CHARS=160', L.LOCAL_EXCERPT_CHARS, 160)
    eq('N5 不建索引（模块只导出检索函数，没有 buildIndex 之类）', typeof L.buildIndex, 'undefined')
    return
  }

  if (scen === 'exclude') {
    plant(work, {
      'a.ts': 'const needle = 1\n',
      'b.d.ts': 'declare const needle: 1\n',
      'c.js.map': '{"needle":1}\n',
      'x.min.js': 'var needle=1\n',
      'bin.dat': Buffer.concat([Buffer.from('needle'), Buffer.from([0, 1, 2, 0])]),
      'big.txt': 'needle\n' + 'x'.repeat(513 * 1024),
      'node_modules/m.ts': 'needle\n',
      '.git/g.ts': 'needle\n',
      'sub/deep.ts': 'needle in deep\n'
    })
    eq('E1 isExcludedFile 排 .d.ts', L.isExcludedFile('src/b.d.ts'), true)
    eq('E2 isExcludedFile 排 .map', L.isExcludedFile('c.js.map'), true)
    eq('E3 isExcludedFile 排 *.min.js', L.isExcludedFile('x.min.js'), true)
    eq('E4 isExcludedFile 排二进制扩展名', L.isExcludedFile('pics/a.png'), true)
    eq('E5 isExcludedFile 不排普通源码', L.isExcludedFile('src/a.ts'), false)
    const r = await L.searchLocal(work, 'needle', { topK: 50 })
    const paths = r.hits.map((h) => h.path).sort()
    eq('E6 只命中未被排除的文本文件', paths, ['a.ts', 'sub/deep.ts'])
    eq('E7 命中行号与摘录', r.hits.find((h) => h.path === 'a.ts').line, 1)
    yes('E8 摘录含命中词', r.hits.find((h) => h.path === 'a.ts').excerpt.includes('needle'), r.hits[0].excerpt)
    yes('E9 没把被排除的文件读进来（scanned 不计它们？只要求命中集正确）', !paths.includes('b.d.ts'), paths.join(','))
    return
  }

  if (scen === 'topk-truncate') {
    const files = {}
    for (let i = 1; i <= 12; i++) files[`f${String(i).padStart(2, '0')}.txt`] = `needle ${i}\n`
    plant(work, files)
    const r = await L.searchLocal(work, 'needle', { topK: 5 })
    eq('T1 默认到 top-k=5 即停', r.hits.length, 5)
    eq('T2 没到文件上限不标 truncated', r.truncated, false)
    const r2 = await L.searchLocal(work, 'needle', { topK: 5, maxFiles: 3 })
    eq('T3 maxFiles 到顶只扫 3 个文件', r2.scanned, 3)
    eq('T4 截断标记 truncated=true', r2.truncated, true)
    yes('T5 截断写进 gaps（提到上限）', r2.gaps.some((g) => g.includes('前 3 个文件')), JSON.stringify(r2.gaps))
    const r3 = await L.searchLocal(work, 'zzz-nothing', { topK: 5 })
    eq('T6 无命中给空数组、不算截断', [r3.hits.length, r3.truncated], [0, false])
    return
  }

  if (scen === 'token-hit') {
    /* 自然语言整句（中文）：整句 substring 命中≈0；分词 bigram 后应命中「设置页」「模型」等文件。 */
    plant(work, {
      'a.ts': 'const 设置页 = 1\n',
      'b.ts': 'const 模型下拉 = 1\n',
      'c.ts': 'const unrelated = 1\n'
    })
    const r = await L.searchLocal(work, '设置页新增模型下拉', { topK: 5 })
    yes('K1 中文自然语言整句分词后命中 ≥2 个文件（旧 substring 命中≈0）', r.hits.length >= 2, JSON.stringify(r.hits.map((h) => h.path)))
    const paths = r.hits.map((h) => h.path).sort()
    yes('K2 命中含「设置页」「模型」两文件', paths.includes('a.ts') && paths.includes('b.ts'), paths.join(','))
    yes('K3 无关文件不命中', !r.hits.some((h) => h.path === 'c.ts'), paths.join(','))
    return
  }

  if (scen === 'docs-scope') {
    plant(work, {
      'AGENTS.md': '# 根\nneedle 根说明\n',
      'sub/AGENTS.md': '# 子\nneedle 子说明\n',
      'node_modules/AGENTS.md': 'needle 不该读\n',
      'notes/implemented/x.md': '## 小节\nneedle 笔记\n',
      'notes/proposed/y.md': 'needle 提案\n'
    })
    const r = await L.searchProjectDocs(work, 'needle', 20)
    const paths = r.hits.map((h) => h.path)
    yes('D1 读到根 AGENTS.md', paths.includes('AGENTS.md'), paths.join(','))
    yes('D2 读到子目录 AGENTS.md', paths.includes('sub/AGENTS.md'), paths.join(','))
    yes('D3 读到 notes/implemented', paths.some((p) => p.startsWith('notes/implemented/')), paths.join(','))
    yes('D4 不读 node_modules 里的 AGENTS.md（与 loadProjectDocChain 同范围）', !paths.includes('node_modules/AGENTS.md'), paths.join(','))
    yes('D5 命中带行号', r.hits.every((h) => typeof h.line === 'number' && h.line >= 1), JSON.stringify(r.hits[0]))
    return
  }

  if (scen === 'no-root') {
    const a = await L.searchLocal(null, 'needle')
    yes('R1 未挂载工作区：不扫，gaps 写明', a.hits.length === 0 && a.gaps.some((g) => g.includes('未挂载工作区')), JSON.stringify(a.gaps))
    const b = await L.searchProjectDocs(null, 'needle')
    yes('R2 未挂载工作区：定点检索也不扫，gaps 写明', b.hits.length === 0 && b.gaps.some((g) => g.includes('未挂载工作区')), JSON.stringify(b.gaps))
    const c = await L.searchLocal(work, '   ')
    yes('R3 空查询不扫，gaps 写明', c.hits.length === 0 && c.gaps.some((g) => g.includes('查询为空')), JSON.stringify(c.gaps))
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['constants', 'exclude', 'topk-truncate', 'token-hit', 'docs-scope', 'no-root']

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      await runScenario(MODE.slice('--scenario='.length))
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-kl-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: BUNDLE
    }
    if (BREAK) env.QA_BREAK = BREAK
    for (const k of ['TEST_HOME', 'TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(20)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

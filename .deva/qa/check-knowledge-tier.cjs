#!/usr/bin/env node
/**
 * 判据：#106 简报分档函数 `classifyBriefTier()`（`main/services/research-brief.ts`）。
 *
 * 锁这些事（note §7：三档、**没有模型档位**，只看四个机器可判信号）：
 *   - 档 0：`trivial: true`；
 *   - 档 2：本地无命中 / 命中动协议或主进程（`shared/` `main/` `providers/`）/ 新依赖或新算法 / 返工次数 ≥ 2（`REWORK_RESEARCH_AT`，2026-12-31 从 3 改 2）；
 *   - 档 1：其余（默认）。
 * 另外锁 `pathsTouchCore` / `pathsTouchUi` 的路径判定与 `buildBrief` 的档 0 空壳（字段齐全、不跑检索）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 research-brief.ts）：
 *   - `always-tier1`：`trivial` 不落档 0 → 档 0 断言红；
 *   - `no-repeat-escalate`：返工次数不再升档 2 → 返工断言红；
 *   - `no-core-escalate`：动协议 / 主进程不升档 2 → 对应断言红。
 *
 * 用法：`node .deva/qa/check-knowledge-tier.cjs [--break=<name>]`（退出码 0 = 全过）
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
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-tier')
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

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'research-brief'))}\n`)
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        /* 只盯 main/services 那份：shared/research-brief.ts 同名，也会被这个 filter 命中（经质量守卫 import 进包）。 */
        b.onLoad({ filter: /[\\/]services[\\/]research-brief\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（research-brief.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'always-tier1') {
            must('  if (input.trivial) return 0', '  if (input.trivial) return 1')
          } else if (BREAK === 'no-repeat-escalate') {
            must('    (input.repeatCount ?? 0) >= REWORK_RESEARCH_AT', '    (input.repeatCount ?? 0) >= 999')
          } else if (BREAK === 'no-core-escalate') {
            must('    input.touchesProtocolOrMain ||', '    false ||')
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
  const B = require(BUNDLE)
  const base = { localHits: 3, touchesProtocolOrMain: false, newDepOrAlgo: false }

  if (scen === 'tier') {
    eq('T1 trivial → 档 0（即使本地无命中）', B.classifyBriefTier({ ...base, localHits: 0, trivial: true }), 0)
    eq('T2 本地无命中 → 档 2', B.classifyBriefTier({ ...base, localHits: 0 }), 2)
    eq('T3 动协议或主进程 → 档 2', B.classifyBriefTier({ ...base, touchesProtocolOrMain: true }), 2)
    eq('T4 新依赖或新算法 → 档 2', B.classifyBriefTier({ ...base, newDepOrAlgo: true }), 2)
    eq('T5 返工次数 2（REWORK_RESEARCH_AT）→ 档 2', B.classifyBriefTier({ ...base, repeatCount: 2 }), 2)
    eq('T6 返工次数 1 → 仍是档 1', B.classifyBriefTier({ ...base, repeatCount: 1 }), 1)
    eq('T6b 返工次数 3 → 档 2（更高值也升档）', B.classifyBriefTier({ ...base, repeatCount: 3 }), 2)
    eq('T7 默认（有命中、不动核心、无新东西）→ 档 1', B.classifyBriefTier(base), 1)
    eq('T8 不传 trivial 时不会落档 0', B.classifyBriefTier({ ...base }), 1)
    /* 没有模型档位：分档函数只认这五个信号，入参多给 model 字段也不改变结果 */
    eq('T9 模型字段不影响分档（没有模型档位）', B.classifyBriefTier({ ...base, model: 'deepseek-chat' }), 1)
    return
  }

  if (scen === 'paths') {
    eq('P1 shared/ 路径算动核心', B.pathsTouchCore(['apps/desktop/src/shared/chat-protocol.ts']), true)
    eq('P2 main/ 路径算动核心', B.pathsTouchCore(['apps/desktop/src/main/services/tools.ts']), true)
    eq('P3 providers/ 路径算动核心', B.pathsTouchCore(['apps/desktop/src/main/providers/index.ts']), true)
    eq('P4 反斜杠路径同样识别', B.pathsTouchCore(['apps\\desktop\\src\\main\\x.ts']), true)
    eq('P5 只碰文档不算动核心', B.pathsTouchCore(['README.md', 'docs/guide.md']), false)
    eq('P6 名字里含 shared 的普通文件不算（要目录边界）', B.pathsTouchCore(['docs/shared-notes.md']), false)
    eq('P7 renderer/ 算改界面', B.pathsTouchUi(['apps/desktop/src/renderer/src/redesign/Shell.tsx']), true)
    eq('P8 mobile/ 算改界面', B.pathsTouchUi(['apps/desktop/src/mobile/App.tsx']), true)
    eq('P9 main/ 不算改界面', B.pathsTouchUi(['apps/desktop/src/main/x.ts']), false)
    return
  }

  if (scen === 'trivial-brief') {
    const r = await B.buildBrief({ query: '随便问问', root: null, trivial: true })
    eq('B1 trivial 简报 tier=0', r.tier, 0)
    eq('B2 trivial 简报字段齐全（空壳）', {
      tier: r.brief.tier,
      reuse: r.brief.reuse,
      rejected: r.brief.rejected,
      selfBuild: r.brief.selfBuild,
      outOfScope: r.brief.outOfScope,
      acceptance: r.brief.acceptance,
      gaps: r.brief.gaps,
      terms: r.brief.terms,
      citations: r.brief.citations,
      pendingReview: r.brief.pendingReview
    }, { tier: 0, reuse: [], rejected: [], selfBuild: '', outOfScope: [], acceptance: [], gaps: [], terms: [], citations: [], pendingReview: [] })
    eq('B3 trivial 不出联网确认种子', r.researchSeed, null)
    eq('B4 trivial 没命中任何条目', r.hitIds, [])
    return
  }

  if (scen === 'blank-brief') {
    const b = B.blankBrief('关掉了', '知识模块已关闭（测试）')
    eq('Z1 空壳简报字段齐全且带关闭原因', [b.tier, b.gaps, Array.isArray(b.reuse)], [1, ['知识模块已关闭（测试）'], true])
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['tier', 'paths', 'trivial-brief', 'blank-brief']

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
    const root = path.join(os.tmpdir(), `deva-kt-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(16)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

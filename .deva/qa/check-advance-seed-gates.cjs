/**
 * 判据：列推卡（`reqadvance`）的提议载荷随卡一起带齐「推进门」判定。
 *
 * 用户报的现象：列推卡先只出文字，过一会「推进门（已满足 / 缺什么）」与目标列下拉才出来。
 * 根因在渲染层流式铸卡漏拷 `gates` / `targets`（界面侧已修，见 `check-advance-first-render.cjs`）。
 * 主进程这一侧本判据锁三件事：
 *   1. 两处产生列推提议（`board_move` 与归类工作项结算后的 `parentFollowUp`）都经
 *      `fillAdvanceSeed`，它在**提议那一刻**就用 `shared/board-gates.ts` 算好，不推给界面再调 IPC；
 *   2. `gates` / `targets` 是「产出方恒带的键」：卡读不到时给空数组，`chat-display.ts` 重建对
 *      旧边车也补空数组（读方不用判键在不在）；
 *   3. 内容与 `evaluateGate` / `evaluateAdvance` / `evaluateAdvanceTargets` 同口径，
 *      **未通过的状态也是完整数据**：`ok=false` 的门带 `missing`，`targets[].ok` 与逐门一致。
 *
 * 反向注入：`--break=no-gates` 让 `fillAdvanceSeed` 返回空 `gates` / `targets` → G1 / G2 / G4 / G5 红。
 *
 * 用法：`node .deva/qa/check-advance-seed-gates.cjs`（退出码 0 = 全过）
 */
'use strict'
const esbuild = require('esbuild')
const { stripComments } = require('./lib/strip-comments.cjs')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_DIR = path.join(REPO, 'apps', 'desktop', 'src')
const PROPOSAL = path.join(SRC_DIR, 'main', 'services', 'req-proposal.ts')
const GUARD = path.join(SRC_DIR, 'main', 'services', 'quality-guard.ts')
const GATES_SRC = path.join(SRC_DIR, 'shared', 'board-gates.ts')
const DIR = path.join(QA, 'dist', 'advance-seed-gates')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

let pass = 0
const fails = []
function check(cond, label, detail) {
  if (cond) {
    pass++
    console.log(`  PASS  ${label}`)
  } else {
    fails.push(label)
    console.log(`  FAIL  ${label}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`)
  }
}

const STUBS_TS = `
/** 判据用的假邻居：req-proposal 只从 ./board 取 getCard。 */
export const ctl: { card: any } = { card: null }
export function getCard(id: string): any {
  return ctl.card && ctl.card.id === id ? ctl.card : null
}
`

/*
 * #100 起 `req-proposal.ts` 经 `./quality-guard` 间接引到 `./config`（读 electron）与 `./research-brief`
 * （引 board-store 等一大片）。这份判据只测 seed 的 gates / targets，两处都换成最小桩，避免拉进 electron。
 */
const STUB_CONFIG_TS = `export function getConfig(): any { return {} }\n`
const STUB_RESEARCH_BRIEF_TS = `export function saveBrief(): void {}\n`

async function build() {
  fs.mkdirSync(DIR, { recursive: true })
  const stubs = path.join(DIR, 'stubs.ts')
  fs.writeFileSync(stubs, STUBS_TS)
  const stubConfig = path.join(DIR, 'stub-config.ts')
  fs.writeFileSync(stubConfig, STUB_CONFIG_TS)
  const stubBrief = path.join(DIR, 'stub-research-brief.ts')
  fs.writeFileSync(stubBrief, STUB_RESEARCH_BRIEF_TS)
  const entry = path.join(DIR, 'entry.ts')
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(PROPOSAL)}
export * from ${JSON.stringify(GATES_SRC)}
export { gateOpts } from ${JSON.stringify(GUARD)}
export { ctl } from ${JSON.stringify(stubs)}
`
  )
  const out = path.join(DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  const plugins = [
    {
      name: 'stub-board',
      setup(b) {
        b.onResolve({ filter: /^\.\/board$/ }, (args) => {
          if (/req-proposal\.ts$/.test(args.importer)) return { path: stubs }
          return null
        })
        b.onResolve({ filter: /^\.\/config$/ }, (args) => {
          if (/quality-guard\.ts$/.test(args.importer)) return { path: stubConfig }
          return null
        })
        b.onResolve({ filter: /^\.\/research-brief$/ }, (args) => {
          if (/quality-guard\.ts$/.test(args.importer)) return { path: stubBrief }
          return null
        })
        b.onResolve({ filter: /^\.\/brief-store$/ }, (args) => {
          if (/quality-guard\.ts$/.test(args.importer)) return { path: stubBrief }
          return null
        })
      }
    },
    /*
     * electron 桩：`config.ts`（以及它身后一片 services）顶部 `import { app, ipcMain } from 'electron'`，
     * 不桩就会把 node_modules/electron 的 index.js 打进来——它按 `__dirname` 找 `path.txt`，在 bundle 所在目录
     * 找不到就抛 `Electron failed to install correctly`（本判据只测 gates / targets，根本不需要真的 electron）。
     */
    {
      name: 'stub-electron',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
        b.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
          contents: `export const app = { getPath: () => ${JSON.stringify(process.env.DEVA_HOME || os.homedir())} }
export const ipcMain = { on() {}, handle() {}, removeHandler() {} }
export const BrowserWindow = class {}
export default { app, ipcMain }
`,
          loader: 'js'
        }))
      }
    }
  ]
  if (BREAK === 'no-gates') {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /req-proposal\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          if (!src.includes('gates: check.gates,')) throw new Error('--break=no-gates 的锚点不在了（gates）')
          src = src.replace('gates: check.gates,', 'gates: [],')
          if (!/\n    targets\n  \}\n\}/.test(src)) throw new Error('--break=no-gates 的锚点不在了（targets）')
          src = src.replace(/\n    targets\n  \}\n\}/, '\n    targets: []\n  }\n}')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  return out
}

const mkCard = (over) => ({
  id: 'c1',
  seq: 7,
  title: '列推卡判据',
  column: 'planned',
  draft: false,
  cardType: 'item',
  decisions: [{ id: 'd1', status: 'confirmed', conclusion: '方案确认' }],
  comments: [],
  milestones: [],
  commits: [],
  verifications: [],
  features: [],
  ...over
})

async function main() {
  const out = await build()
  const api = require(out)
  const { ctl } = api
  const gatesOn = { clarified: true, planned: true, building: true }

  // ── 卡 B：planned → building，两道门都满足 ──
  const card = mkCard({})
  ctl.card = card
  const seed = api.classifyMove('planned', 'building', '留痕齐了', gatesOn)
  check(!!seed && seed.kind === 'reqadvance', 'G0 向前经过开着的质量门 → 列推提议')
  const filled = api.fillAdvanceSeed(seed, 'c1')
  /*
   * 期望值用 `gateOpts()` 算，别省掉 opts：`fillAdvanceSeed` 每次按当前档位现算 opts
   * （`quality-guard.ts` 的 `gateOpts()`，缺省档 off → `requireAcceptance: false`）。
   * #165 把缺省档从 standard 改成 off 之后，不传 opts 的 `evaluateAdvance` 仍按缺省 `true` 判，
   * 两边口径不再相等——不是产品行为变了，是判据的参照物没跟着档位走。
   */
  const opts = api.gateOpts()
  const toGates = api.gatesBetween(card, 'building', opts)
  const checkTo = api.evaluateAdvance(card, 'building', opts)
  const expectTargets = api.evaluateAdvanceTargets(card, opts).targets
  check(
    Array.isArray(filled.gates) &&
      filled.gates.length > 0 &&
      JSON.stringify(filled.gates) === JSON.stringify(toGates),
    'G1 种子带 gates，且与 evaluateGate / gatesBetween 同口径（提议那一刻算好）',
    filled.gates
  )
  check(
    'gates' in filled &&
      'targets' in filled &&
      JSON.stringify(filled.targets) === JSON.stringify(expectTargets),
    'G2 种子恒带 targets，且与 evaluateAdvanceTargets 同口径（含各目标 ok 与逐门）',
    filled.targets
  )
  check(
    filled.gates.every((g) => g.ok) === checkTo.ok,
    'G3 卡上「门是否全部满足」与 evaluateAdvance.ok 一致',
    { all: filled.gates.every((g) => g.ok), ok: checkTo.ok }
  )

  // ── 卡 A：clarify → planned，planned 门不满足（未通过状态也要完整可读）──
  const card2 = mkCard({ id: 'c2', seq: 8, column: 'clarify', decisions: [] })
  ctl.card = card2
  const seed2 = api.classifyMove('clarify', 'planned', '想推进', gatesOn)
  const filled2 = api.fillAdvanceSeed(seed2, 'c2')
  const bad = filled2.targets.find((t) => t.to === 'planned')
  check(
    !!bad &&
      bad.ok === false &&
      bad.gates.some((g) => g.ok === false && g.missing.length > 0 && Array.isArray(g.evidence)),
    'G4 未通过的目标照实给 ok=false，缺什么写在 missing（渲染层直接读，不用再查）',
    bad
  )
  check(
    filled2.gates.some((g) => g.ok === false && g.missing.length > 0),
    'G5 seed.gates 里未通过的那道门带 missing（卡片默认目标同口径）',
    filled2.gates
  )
  const allOk = filled2.targets.every((t) => t.ok === t.gates.every((g) => g.ok))
  check(allOk, 'G5b 每个目标的 ok 都等于它逐门结果的合取（通过 / 未通过两态同一口径）')

  // ── 卡读不到：两个键仍以空数组占位 ──
  ctl.card = null
  const ghost = api.fillAdvanceSeed(seed2, 'nope')
  check(
    'gates' in ghost && 'targets' in ghost && Array.isArray(ghost.gates) && Array.isArray(ghost.targets),
    'G6 卡读不到时两个键仍以空数组占位（不退回「缺键」的缺省分支）',
    ghost
  )

  // ── 静态：两处产生点都经 fillAdvanceSeed；产出方不再条件省略键 ──
  const proposalSrc = stripComments(fs.readFileSync(path.join(SRC_DIR, 'main', 'services', 'req-proposal.ts'), 'utf8'))
  const displaySrc = stripComments(fs.readFileSync(path.join(SRC_DIR, 'main', 'services', 'chat-display.ts'), 'utf8'))
  const toolsSrc = stripComments(fs.readFileSync(path.join(SRC_DIR, 'main', 'services', 'tools.ts'), 'utf8'))
  check(
    !/\.\.\.\(check\.gates\.length > 0/.test(proposalSrc) && !/\.\.\.\(targets\.length > 0/.test(proposalSrc),
    'G7 fillAdvanceSeed 不再按长度条件省略 gates / targets（恒带两个键）'
  )
  check(
    displaySrc.includes('gates: seed.gates ?? []') && displaySrc.includes('targets: seed.targets ?? []'),
    'G8 chat-display.ts 重建恒带两个键（旧边车补空数组）'
  )
  check(
    toolsSrc.includes('const filled = fillAdvanceSeed(proposal, cardId)') &&
      toolsSrc.includes('reqproposal: filled') &&
      toolsSrc.includes('reqproposal: fillAdvanceSeed(seed, parent.id)'),
    'G9 两处列推提议产生点（board_move / parentFollowUp）都经 fillAdvanceSeed 当场算门',
    {
      move: toolsSrc.includes('const filled = fillAdvanceSeed(proposal, cardId)'),
      parent: toolsSrc.includes('reqproposal: fillAdvanceSeed(seed, parent.id)')
    }
  )

  console.log(`\n${pass} PASS / ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

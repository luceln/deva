#!/usr/bin/env node
/**
 * 判据：#144 方案 A——默认自动联网 + 按回合预算。
 *
 * 锁这些事：
 *   1. 档 2 自动联网、不出 `researchSeed` / 不弹卡，来源引用写进简报；
 *   2. 模型显式 `networkApproved:false` 才关闭；同 query 最近一次被取消则不再自动联网；
 *   3. `tools.ts` 二次调用（带回填字段）进校验落盘，不再返回种子（不再提前短路）；
 *   4. 相同 / 近似查询 24h 缓存命中：不触网、不重复消耗预算；
 *   5. 每回合最多 3 个调研任务（硬上限 5）：同回合并发不超发，换回合恢复；`knowledge_search(network)` 共用同一预算；
 *   6. 设置 `knowledge.network.enabled=false` 可关；全局每小时速率超限时明确写缺口；
 *   7. 超预算 / extract 失败时明确标注「未做 / 预算用尽」且 `citations` 为空、不编引用；
 *   8. 成员会话的待决 `reqresearch` 通过 `pendingMemberReqBlocks(主会话)` 可见；处置后投影消失，回执落原成员会话。
 *
 * 反向注入（`--break=`，esbuild 只改内存源码）：
 *   - `auto-returns-seed`：档 2 不看 `networkAuto`（仍走旧确认卡）→ auto 场景红；
 *   - `short-circuit`：`if (!fillbackFields)` 改成恒真 → fillback 场景红；
 *   - `no-cache`：跳过缓存查询 → cache 场景红；
 *   - `no-budget`：不检查回合预算 → budget 场景红；
 *   - `no-disabled`：不看开关 → disabled 场景红；
 *   - `no-rate`：不看全局速率 → disabled 场景里速率项红；
 *   - `member-raw`：成员投影按 `meta.id === 主会话`（原始 id 相等）→ member 场景红。
 *
 * 用法：`node .deva/qa/check-144-network-gate.cjs [--break=<name>]`（退出码 0 = 全过）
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
const BUNDLE_DIR = path.join(QA, 'dist', '144-network-gate')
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

const dataDir = () => path.join(process.env.DEVA_HOME, 'data')
const ws = () => path.join(process.env.DEVA_HOME, 'ws')

function plantWorkspace() {
  const root = ws()
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'widget.ts'), 'export const widget = "缓存逻辑"\n')
  return root
}

function plantBoard() {
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        lastSeq: 0,
        projects: [{ id: 'p1', name: 'QA 项目', root: ws(), createdAt: 1, updatedAt: 1 }],
        cards: []
      },
      null,
      2
    )
  )
}

function setAnysearch(mode = 'ok') {
  globalThis.__QA_ANYSEARCH__ = { connected: true, mode, calls: [] }
}
const calls = () => (globalThis.__QA_ANYSEARCH__ && globalThis.__QA_ANYSEARCH__.calls) || []
const ctxOf = (root, sessionId, turnId) => ({
  sessionId,
  turnId,
  personaId: 'qa',
  workspaceRoot: root,
  memoryScopeRoot: root
})

const STUB_MCP_TS = `
export interface ConnectedMcpTool { fqName: string; origName: string }
const ctl = () => (globalThis as any).__QA_ANYSEARCH__
export function findConnectedTools(_serverFragment: string, toolFragment = ''): ConnectedMcpTool[] {
  const c = ctl()
  if (!c || !c.connected) return []
  const all = [
    { fqName: 'anysearch__search', origName: 'search' },
    { fqName: 'anysearch__extract', origName: 'extract' }
  ]
  return toolFragment ? all.filter((t) => t.origName.includes(toolFragment)) : all
}
export async function dispatchMcpTool(
  fqName: string,
  args: Record<string, unknown>,
  _signal?: AbortSignal,
  _sessionId?: string
): Promise<{ content: string; isError?: boolean }> {
  const c = ctl()
  if (c) c.calls.push({ fqName, args })
  await new Promise((r) => setTimeout(r, 1))
  if (c && c.mode === 'fail-search' && fqName.includes('search')) return { content: 'search boom', isError: true }
  if (c && c.mode === 'fail-extract' && fqName.includes('extract')) return { content: 'extract boom', isError: true }
  if (fqName.includes('search')) {
    const q = encodeURIComponent(String(args.query ?? ''))
    return { content: 'https://example.test/' + q + '-a\\nhttps://example.test/' + q + '-b', isError: false }
  }
  if (fqName.includes('extract')) {
    const url = String(args.url ?? '')
    return { content: JSON.stringify({ title: 'T ' + url, publishedDate: '2026-01-01' }), isError: false }
  }
  return { content: '', isError: false }
}
`

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const stubFile = path.join(BUNDLE_DIR, 'stub-mcp-144.ts')
  fs.writeFileSync(stubFile, STUB_MCP_TS)
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  const J = (p) => JSON.stringify(path.join(SRC_MAIN, p))
  fs.writeFileSync(
    entry,
    `export * from ${J('research-brief')}\n` +
      `export * from ${J('network-research-gate')}\n` +
      `export { executeTool } from ${J('tools')}\n` +
      `export { reloadConfigFromDisk } from ${J('config')}\n` +
      `export { pendingMemberReqBlocks } from ${J('chat-display')}\n` +
      `export * as store from ${J('chat-store')}\n` +
      `export { resolveReq } from ${J('req-resolve')}\n`
  )
  const plugins = [
    {
      name: 'stub-mcp',
      setup(b) {
        b.onResolve({ filter: /^\.\/mcp$/ }, (args) => {
          if (/research-brief\.ts$/.test(args.importer)) return { path: stubFile }
          return null
        })
      }
    }
  ]
  if (BREAK) {
    const replace = (src, from, to) => {
      if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
      return src.replace(from, to)
    }
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]research-brief\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'auto-returns-seed') {
            src = replace(src, '} else if (input.networkApproved === true || input.networkAuto === true) {', '} else if (input.networkApproved === true) {')
          } else if (BREAK === 'no-cache') {
            src = replace(src, '  const cached = lookupNetworkCache(input.query)\n', '  const cached = null\n')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]tools\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'short-circuit') {
            src = replace(src, '  if (!fillbackFields) {\n', '  if (true) {\n')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]network-research-gate\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'no-budget') {
            src = replace(src, '  if (used >= cfg.perTurnTasks) {', '  if (false) {')
          } else if (BREAK === 'no-disabled') {
            src = replace(src, '  if (!cfg.enabled) {', '  if (false) {')
          } else if (BREAK === 'no-rate') {
            src = replace(src, '  if (hourStamps.length >= cfg.hourlyCap) {', '  if (false) {')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]chat-display\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'member-raw') {
            src = replace(src, '    if (meta.parentId !== mainSessionId) continue', '    if (meta.id !== mainSessionId) continue')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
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
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'silent'
  })
  fs.writeFileSync(BUNDLE, r.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

async function scenarioAuto() {
  const B = require(BUNDLE)
  const root = plantWorkspace()
  plantBoard()
  setAnysearch('ok')
  const r = await B.executeTool('knowledge_brief', { query: 'widget', flags: { newDepOrAlgo: true } }, ctxOf(root, 'sess-auto', 'turn-auto-1'))
  eq('A1 档 2 自动联网不弹卡（无 reqproposal）', r.reqproposal, undefined)
  yes('A2 回执摘要写档 2 自动联网', String(r.summary).includes('自动联网'), r.summary)
  const saved = B.loadLatestBrief('sess-auto', 'widget')
  yes('A3 简报落盘且来源引用写进 citations', !!saved && Array.isArray(saved.citations) && saved.citations.length >= 1, JSON.stringify(saved && saved.citations))
  yes('A4 引用 URL 来自 extract 过的页面', !!saved && saved.citations.every((c) => /^https:\/\/example\.test\//.test(c.url)), JSON.stringify(saved && saved.citations))
  yes('A5 不再写「待用户同意联网」', !!saved && !saved.gaps.some((g) => g.includes('待用户同意联网')), JSON.stringify(saved && saved.gaps))
  yes('A6 确实触网（search + extract）', calls().some((c) => c.fqName.includes('search')) && calls().some((c) => c.fqName.includes('extract')), String(calls().length))

  /* 模型显式 networkApproved:false → 关闭，不触网、不出卡 */
  const before = calls().length
  const off = await B.executeTool('knowledge_brief', { query: 'widget', flags: { newDepOrAlgo: true }, networkApproved: false }, ctxOf(root, 'sess-off', 'turn-off-1'))
  eq('A7 显式 false：不出卡', off.reqproposal, undefined)
  eq('A8 显式 false：不触网', calls().length, before)
  const offBrief = B.loadLatestBrief('sess-off', 'widget')
  yes('A9 显式 false：gaps 写「未做网络调研（已关闭联网）」', !!offBrief && offBrief.gaps.some((g) => g === '未做网络调研（已关闭联网）'), JSON.stringify(offBrief && offBrief.gaps))

  /* 会话同意位：同 query 最近一次 reqresearch 被取消 → 不再自动联网 */
  const s = B.store.ensureSession('sess-declined')
  s.reqproposals = {
    'tu-old': {
      status: 'rejected',
      seed: { kind: 'reqresearch', query: 'widget', found: '本地查到 1 条', gaps: ['缺'], queries: ['widget'], maxRounds: 2 }
    }
  }
  B.store.save('sess-declined')
  const beforeD = calls().length
  const dec = await B.executeTool('knowledge_brief', { query: 'widget', flags: { newDepOrAlgo: true } }, ctxOf(root, 'sess-declined', 'turn-dec-1'))
  eq('A10 已取消：不出卡', dec.reqproposal, undefined)
  eq('A11 已取消：不触网', calls().length, beforeD)
  const decBrief = B.loadLatestBrief('sess-declined', 'widget')
  yes('A12 已取消：gaps 写用户未同意', !!decBrief && decBrief.gaps.includes('未做网络调研（用户未同意）'), JSON.stringify(decBrief && decBrief.gaps))
}

async function scenarioFillback() {
  const B = require(BUNDLE)
  const root = plantWorkspace()
  plantBoard()
  setAnysearch('ok')
  const ctx = ctxOf(root, 'sess-fill', 'turn-fill-1')
  const first = await B.executeTool('knowledge_brief', { query: 'widget', flags: { newDepOrAlgo: true } }, ctx)
  eq('F1 首次：不出种子 / 不弹卡', first.reqproposal, undefined)
  eq('F2 首次：不是「已通过校验」', first.summary !== '简报已通过校验', true)
  /* 删掉已落盘简报，逼第二次调用重新走 buildBrief 后的校验分支（不能靠复用路径绕过） */
  fs.rmSync(path.join(dataDir(), 'knowledge', 'briefs', 'sess-fill'), { recursive: true, force: true })
  /* #151 口径：full 档除 rejected / acceptance 外还要 restatement + externalAcceptance，
     术语还要四要素（plain / quote / sourceRef / askFor）且 sourceRef 可核（这里指 reuse 已登记的 src/widget.ts:1）。 */
  const second = await B.executeTool(
    'knowledge_brief',
    {
      query: 'widget',
      flags: { newDepOrAlgo: true },
      rejected: ['不复用现成库：同步 API 不适用'],
      selfBuild: '',
      outOfScope: ['不改渲染层'],
      acceptance: ['正常：自动联网出引用'],
      restatement: '按缓存（cache）的做法：先读盘上原文再合并，冲突时不写盘',
      externalAcceptance: ['跑 node .deva/qa/check-144-network-gate.cjs 全绿'],
      terms: [
        {
          term: '缓存（cache）',
          source: '业界通用叫法',
          plain: '把查过的结果存起来，下次同样的查询直接用',
          quote: '缓存',
          sourceRef: 'src/widget.ts:1',
          askFor: '让 agent 先查本会话有没有同查询的旧结果，有就直接复用'
        }
      ]
    },
    ctx
  )
  eq('F3 二次带回填：不再短路返回种子', second.reqproposal, undefined)
  eq('F4 二次带回填：进校验并落盘', second.summary, '简报已通过校验')
  yes('F5 回执含「已落盘」', String(second.content).includes('已落盘'), String(second.content).slice(0, 160))
  const verified = B.loadLatestBrief('sess-fill', 'widget')
  yes('F6 落盘简报已合进回填字段', !!verified && verified.rejected.includes('不复用现成库：同步 API 不适用') && verified.acceptance.includes('正常：自动联网出引用'), JSON.stringify(verified && { r: verified.rejected, a: verified.acceptance }))
}

async function scenarioCache() {
  const B = require(BUNDLE)
  const root = plantWorkspace()
  plantBoard()
  setAnysearch('ok')
  const ctx = ctxOf(root, 'sess-cache', 'turn-cache-1')
  const r1 = await B.executeTool('knowledge_brief', { query: 'Quantum Cache', flags: { newDepOrAlgo: true } }, ctx)
  const n1 = calls().length
  yes('C1 首次查询联网成功', n1 >= 2 && r1.reqproposal === undefined, String(n1))
  const before = calls().length
  const r2 = await B.executeTool('knowledge_brief', { query: '  quantum   cache！ ', flags: { newDepOrAlgo: true } }, ctx)
  eq('C2 近似 query 命中缓存：不再触网', calls().length, before)
  const b2 = B.loadLatestBrief('sess-cache', '  quantum   cache！ ')
  yes('C3 缓存命中仍返回引用', !!b2 && b2.citations.length >= 1, JSON.stringify(b2 && b2.citations.map((c) => c.url)))
  yes('C4 缓存命中不出卡', r2.reqproposal === undefined)

  /* 缓存不消耗预算：同回合还剩 2 个新查询 + 1 个超额查询 */
  const c2 = await B.executeTool('knowledge_brief', { query: 'fresh query two', flags: { newDepOrAlgo: true } }, ctx)
  const c3 = await B.executeTool('knowledge_brief', { query: 'fresh query three', flags: { newDepOrAlgo: true } }, ctx)
  const c4 = await B.executeTool('knowledge_brief', { query: 'fresh query four', flags: { newDepOrAlgo: true } }, ctx)
  eq('C5 缓存命中未扣预算：第 2、3 个新任务仍可跑', [c2.summary, c3.summary], ['档 2 简报（已自动联网调研）', '档 2 简报（已自动联网调研）'])
  const b4 = B.loadLatestBrief('sess-cache', 'fresh query four')
  yes('C6 第 4 个新任务被本回合预算拦下并写缺口', !!b4 && b4.citations.length === 0 && b4.gaps.some((g) => g.includes('预算已用尽')), JSON.stringify(b4 && b4.gaps))
  eq('C7 超预算不出卡', c4.reqproposal, undefined)
}

async function scenarioBudget() {
  const B = require(BUNDLE)
  setAnysearch('ok')
  const run = (q, turnId) => B.runNetworkResearch({ query: q, queries: [q], turnId, sessionId: 'sess-budget' })
  /* 同一回合 4 个并发（在第一个 await 之前同步扣减，不能超发） */
  const res = await Promise.all([run('p1', 'turn-b'), run('p2', 'turn-b'), run('p3', 'turn-b'), run('p4', 'turn-b')])
  const okCount = res.filter((r) => r.citations.length > 0).length
  const blocked = res.filter((r) => r.citations.length === 0)
  eq('B1 同回合并发 4 个：只放行 3 个', okCount, 3)
  eq('B2 第 4 个被拦且不编引用', blocked.length, 1)
  yes('B3 被拦原因写「预算已用尽 / 未做网络调研」', !!blocked[0] && blocked[0].gaps.some((g) => g.includes('预算已用尽') && g.includes('未做网络调研')), JSON.stringify(blocked[0] && blocked[0].gaps))

  /* 同回合的第 5 个任务仍被拦（不直连、不超发） */
  const before = calls().length
  const ks = await B.runNetworkResearch({ query: 'p5', queries: ['p5'], turnId: 'turn-b', sessionId: 'sess-budget' })
  eq('B4 同回合第 5 个任务仍被拦（不直连）', [ks.citations.length, calls().length], [0, before])
  yes('B5 缺口含预算已用尽', ks.gaps.some((g) => g.includes('预算已用尽')), JSON.stringify(ks.gaps))

  /* 换一个回合恢复额度（回合预算不跨回合累计） */
  const t2 = await run('p6', 'turn-c')
  yes('B6 换新回合（turn-c）额度恢复', t2.citations.length > 0, JSON.stringify(t2.gaps))
  /* 释放回合后同一 turnId 可重新用（runTurn finally 的口径） */
  B.releaseTurnBudget('turn-b')
  const t3 = await run('p7', 'turn-b')
  yes('B7 releaseTurnBudget 释放后该回合可再用', t3.citations.length > 0, JSON.stringify(t3.gaps))
}

async function scenarioSearchUnified() {
  const B = require(BUNDLE)
  const root = plantWorkspace()
  plantBoard()
  setAnysearch('ok')
  const ctx = ctxOf(root, 'sess-search', 'turn-search-1')
  for (const q of ['s one', 's two', 's three']) {
    await B.executeTool('knowledge_search', { query: q, route: 'network' }, ctx)
  }
  const before = calls().length
  const four = await B.executeTool('knowledge_search', { query: 's four', route: 'network' }, ctx)
  eq('U1 knowledge_search(network) 同回合第 4 次不触网', calls().length, before)
  yes('U2 回执缺口写预算用尽', String(four.content).includes('预算已用尽') && String(four.content).includes('未做网络调研'), String(four.content).slice(0, 240))
}

async function scenarioDisabled() {
  const B = require(BUNDLE)
  const root = plantWorkspace()
  plantBoard()
  setAnysearch('ok')
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ knowledge: { network: { enabled: false } } }))
  B.reloadConfigFromDisk()
  const before = calls().length
  const r = await B.executeTool('knowledge_brief', { query: 'widget', flags: { newDepOrAlgo: true } }, ctxOf(root, 'sess-dis', 'turn-dis-1'))
  eq('D1 关闭自动联网：不触网', calls().length, before)
  eq('D2 关闭自动联网：不出确认卡', r.reqproposal, undefined)
  const b = B.loadLatestBrief('sess-dis', 'widget')
  yes('D3 关闭时 gaps 写明未做 / 已关闭', !!b && b.citations.length === 0 && b.gaps.some((g) => g.includes('联网调研已关闭') && g.includes('未做网络调研')), JSON.stringify(b && b.gaps))
  /* 配置里的速率上限：hourlyCap=1 时第 2 个任务被全局速率拦下 */
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ knowledge: { network: { hourlyCap: 1, cacheTtlMs: 0 } } }))
  B.reloadConfigFromDisk()
  const r1 = await B.runNetworkResearch({ query: 'rate one', queries: ['rate one'], turnId: 'turn-rate-1', sessionId: 'sess-rate' })
  const r2 = await B.runNetworkResearch({ query: 'rate two', queries: ['rate two'], turnId: 'turn-rate-2', sessionId: 'sess-rate' })
  yes('D4 hourlyCap=1：第 1 个放行', r1.citations.length > 0, JSON.stringify(r1.gaps))
  yes('D5 hourlyCap=1：第 2 个被全局速率拦下并标未做', r2.citations.length === 0 && r2.gaps.some((g) => g.includes('速率上限') && g.includes('未做网络调研')), JSON.stringify(r2.gaps))
}

async function scenarioFailure() {
  const B = require(BUNDLE)
  const root = plantWorkspace()
  plantBoard()
  setAnysearch('fail-extract')
  const r = await B.buildBrief({
    query: 'widget',
    root,
    flags: { newDepOrAlgo: true },
    networkAuto: true,
    sessionId: 'sess-fail',
    turnId: 'turn-fail-1'
  })
  eq('E1 extract 失败：引用为空（不编引用）', r.brief.citations, [])
  yes('E2 缺口写明 extract 失败 + 未做网络调研', r.brief.gaps.some((g) => g.includes('extract 失败')) && r.brief.gaps.some((g) => g.includes('未做网络调研')), JSON.stringify(r.brief.gaps))
  eq('E3 不出确认卡种子', r.researchSeed, null)
}

function writeSessionFile(id, obj) {
  const dir = path.join(dataDir(), 'chats')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(obj, null, 2))
}

async function scenarioMember() {
  const B = require(BUNDLE)
  fs.mkdirSync(dataDir(), { recursive: true })
  writeSessionFile('main-1', {
    id: 'main-1',
    title: '主对话',
    createdAt: 1,
    updatedAt: 2,
    members: [
      { sessionId: 'mem-1', name: '前端', origin: 'created', personaId: 'general', root: null, duty: '界面', addedAt: 1 }
    ],
    messages: []
  })
  writeSessionFile('mem-1', {
    id: 'mem-1',
    title: '成员会话标题',
    parentId: 'main-1',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      { role: 'user', content: '查一下' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '先看本地' },
          { type: 'tool_use', id: 'tu-r1', name: 'knowledge_brief', input: { query: 'widget' } }
        ]
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 'tu-r1', content: '档 2 简报（待确认联网）', isError: false }]
      }
    ],
    reqproposals: {
      'tu-r1': {
        status: 'pending',
        seed: { kind: 'reqresearch', query: 'widget', found: '本地查到 1 条', gaps: ['缺业界'], queries: ['widget'], maxRounds: 2 }
      }
    }
  })
  const list = B.pendingMemberReqBlocks('main-1')
  eq('M1 主会话投影：看到成员待决卡 1 条', list.length, 1)
  eq('M2 投影带成员会话 sid 与成员名', [list[0] && list[0].sid, list[0] && list[0].memberName], ['mem-1', '前端'])
  eq('M3 投影块是 reqresearch 且 pending', [list[0] && list[0].block.kind, list[0] && list[0].block.status], ['reqresearch', 'pending'])
  eq('M4 别的会话看不到这张成员卡', B.pendingMemberReqBlocks('some-other').length, 0)

  const res = B.resolveReq('mem-1', 'tu-r1', 'cancel')
  eq('M5 处置回执落原成员会话（ok/rejected）', [res.ok, res.status], [true, 'rejected'])
  eq('M6 处置后主会话投影消失', B.pendingMemberReqBlocks('main-1').length, 0)
  const mem = B.store.getSession('mem-1')
  eq('M7 边车终态写在成员会话', mem && mem.reqproposals && mem.reqproposals['tu-r1'].status, 'rejected')
  const tr = (mem.messages || [])
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .find((p) => p.type === 'tool_result' && p.toolUseId === 'tu-r1')
  yes('M8 回执写进成员会话的 tool_result（写明未同意）', !!tr && String(tr.content).includes('未同意'), tr && String(tr.content))
  const main = B.store.getSession('main-1')
  eq('M9 主会话没有收到回执 / 边车', [main && main.reqproposals, (main && main.messages) || []], [undefined, []])
}

async function runScenario(scen) {
  const map = {
    auto: scenarioAuto,
    fillback: scenarioFillback,
    cache: scenarioCache,
    budget: scenarioBudget,
    'search-unified': scenarioSearchUnified,
    disabled: scenarioDisabled,
    failure: scenarioFailure,
    member: scenarioMember
  }
  const fn = map[scen]
  if (!fn) throw new Error('未知场景 ' + scen)
  await fn()
}

const SCENARIOS = ['auto', 'fillback', 'cache', 'budget', 'search-unified', 'disabled', 'failure', 'member']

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
    const root = path.join(os.tmpdir(), `deva-n144-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    rows.push({ scen, code: child.status, fails, passes })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const totalFail = rows.reduce((n, r) => n + (r.code === 0 ? 0 : Math.max(1, r.fails)), 0)
  const totalPass = rows.reduce((n, r) => n + r.passes, 0)
  console.log(
    `\n${totalFail === 0 ? 'PASS' : 'FAIL'} —— ${totalPass} PASS, ${totalFail} FAIL（--break=${BREAK || '无'}）`
  )
  process.exit(totalFail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

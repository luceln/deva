#!/usr/bin/env node
/**
 * 反向验证：#57 的两道硬门「真的在挡事」吗？
 *
 * 注入两个错误实现后，对应行为必须**变**（判据才会红）：
 *  1. 让 `guardBoardTarget` 直接放行 → project 不符的写入不再被拒；
 *  2. 让 `persist()` 不再递增 `revision` → 两次写入后 revision 仍是 0。
 *
 * 若注入后行为**没变**，说明判据没测到这两处（假绿），本脚本以非零退出报警。
 *
 * 跑法：node .deva/qa/break-board-attribution.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const TMP = path.join(os.tmpdir(), `deva-break-attr-${Date.now()}`)
fs.mkdirSync(path.join(TMP, 'devahome', 'data', 'chats'), { recursive: true })
const boardPath = path.join(TMP, 'devahome', 'board.json')

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: '卡', kind: 'req', column: 'clarify', projectId: 'p1',
  draft: false, createdAt: 1, updatedAt: 1, enteredColumnAt: 1, comments: [], decisions: [], claims: [],
  creator: { id: 'user', name: 'u' }
})
fs.writeFileSync(boardPath, JSON.stringify({
  version: 1, lastSeq: 2, projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
  cards: [mkCard({ id: 'b', seq: 2 })]
}, null, 2))

async function buildBroken() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const out = path.join(TMP, 'tools.cjs')
  const entry = path.join(TMP, 'entry.ts')
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n`)
  let brokeGuard = 0
  let brokeRev = 0
  const plugin = {
    name: 'break-attr',
    setup(b) {
      b.onLoad({ filter: /tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        const sig = 'function guardBoardTarget(a: Record<string, unknown>, cardId: string): ToolResult | null {'
        if (src.includes(sig)) {
          src = src.replace(sig, sig + '\n  return null // [break] 硬门被短路')
          brokeGuard++
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
      b.onLoad({ filter: /board-store\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        const line = 'c.revision = (c.revision ?? 0) + 1'
        if (src.includes(line)) {
          src = src.replace(line, 'c.revision = c.revision // [break] 不再递增')
          brokeRev++
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  await esbuild.build({
    entryPoints: [entry], bundle: true, outfile: out, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB }, plugins: [plugin],
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  return require(out)
}

;(async () => {
  process.env.DEVA_HOME = path.join(TMP, 'devahome')
  let bad = 0
  if (!fs.existsSync(path.join(REPO, 'node_modules', 'esbuild'))) {
    console.log('SKIP 找不到 esbuild，无法做反向验证')
    process.exit(0)
  }
  const T = await buildBroken()
  const ctx = { sessionId: 'break', personaId: 'qa', signal: undefined }

  const r = await T.executeTool('board_comment', { cardId: 'b', body: 'x', target: { cardId: 'b', projectId: 'pX', cardType: 'item', parentId: null, revision: 0 } }, ctx)
  if (!r.isError) console.log('PASS 硬门短路后 project 不符不再被拒（判据 target-gate 会变红）')
  else { console.log(`FAIL 短路后仍被拒：${r.summary} —— target-gate 没测到硬门`); bad++ }

  const before = JSON.parse(fs.readFileSync(boardPath, 'utf8')).cards.find((c) => c.id === 'b').revision
  await T.executeTool('board_comment', { cardId: 'b', body: 'y', target: { cardId: 'b', projectId: 'p1', cardType: 'item', parentId: null, revision: before ?? 0 } }, ctx)
  const after = JSON.parse(fs.readFileSync(boardPath, 'utf8')).cards.find((c) => c.id === 'b').revision
  if ((after ?? 0) === (before ?? 0)) console.log('PASS 去掉递增后 revision 不再变（判据 revision-bump 会变红）')
  else { console.log(`FAIL revision 仍从 ${before} 变到 ${after} —— revision-bump 没测到递增`); bad++ }

  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
  console.log(bad === 0 ? '\n反向验证通过：两处注入都让对应行为改变' : `\n反向验证失败：${bad} 处没变`)
  process.exit(bad === 0 ? 0 : 1)
})().catch((e) => { console.error('反向脚本崩了：', e && e.stack ? e.stack : e); process.exit(1) })

#!/usr/bin/env node
/*
 * S3：回执内嵌留痕缺口 —— `board_get` / `board_propose_decision` 的末尾会带一段「留痕缺口」。
 *
 * 验的是**模型真正读到的那份文本**（`executeTool` 返回的 `content`），不是注释、不是描述。
 *
 *   G1 缺决策的卡：`board_get` 回执里有「## 留痕缺口」段
 *   G2 段里点出了缺的是什么（「还没有任何决策」）
 *   G3 段里给了补法（`board_propose_decision`）—— 只报缺口不给下一步，模型会自己编
 *   G4 每行一件事：缺口行都以 `- ` 起头
 *   G5 齐备的卡：回执里**没有**「留痕缺口」四个字（齐备就一个字都不加，回执变长会挤上下文）
 *   G6 父卡：回执里也没有 —— 父卡的账记在子卡上，报它是噪音
 *   G7 `board_propose_decision` 回执同样带段（刚补完决策，其余缺口顺手报出来）
 *   G8 结项/回收站的卡：`recordGaps` 本来就返回空，回执不带段
 *
 * 跑法：node .deva/qa/check-board-get-gaps.cjs [--break=a|b|c]
 * 反向（注入产品源码内存副本，不改盘）：
 *   a 去掉 `board_get` 的回执挂点        → G1/G2/G3/G4 红
 *   b 齐备也拼段（不判空）              → G5 红
 *   c 不剔父卡                          → G6 红
 * 跑完会逐条核对「该红的红了没」，只看退出码会漏掉「红的不是那条断言」。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)
const DAY = 86400000

let pass = 0
let fail = 0
/* 每条断言的名字以 `G<n>` 起头，反向核对据此判断「红的是不是那条」。 */
const results = []
const ok = (n, d) => { pass++; results.push({ id: n.split(' ')[0], good: true }); console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; results.push({ id: n.split(' ')[0], good: false }); console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (n, a, e) => {
  const A = JSON.stringify(a), E = JSON.stringify(e)
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-gaps-'))
process.env.DEVA_HOME = home
fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })
const boardPath = () => path.join(home, 'board.json')

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? '缺口卡', kind: 'req',
  column: o.column ?? 'building', projectId: 'p1', draft: false, dragged: false,
  createdAt: Date.now() - 3 * DAY, updatedAt: Date.now() - DAY, enteredColumnAt: Date.now() - DAY,
  comments: [], decisions: [], claims: [], creator: { id: 'user', name: '本机用户' },
  ...(o.verifications ? { verifications: o.verifications } : {}),
  ...(o.commits ? { commits: o.commits } : {}),
  ...(o.milestones ? { milestones: o.milestones } : {}),
  ...(o.decisions ? { decisions: o.decisions } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {}),
  ...(o.childState ? { childState: o.childState } : {}),
  ...(o.discardedAt ? { discardedAt: o.discardedAt } : {})
})

/*
 * 「齐备」：决策、里程碑、验收、提交四样都有，且活动时间够新（不会因停滞被报）。
 *
 * 用**工厂**而不是共享常量：`{ ...FULL }` 只是浅拷贝，几处用例会把同一批数组对象塞进卡里，
 * 谁改一下另一处就跟着变。每次要都现造一份。
 */
const fullRecords = () => ({
  decisions: [{ id: 'd0', conclusion: '定了', reason: '因为 X', scope: 'main', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: Date.now() - DAY }],
  verifications: [{ id: 'v0', title: '用例', category: 'positive', result: 'pass', createdAt: Date.now() - DAY, runs: [] }],
  commits: [{ sha: 'abcdef1234', message: 'feat: x', at: Date.now() - DAY }],
  milestones: [{ id: 'm0', at: Date.now() - DAY, stage: 'build', title: '推进到实现中' }]
})

function writeHome(cards) {
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
}

async function buildTools() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-get-gaps')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const outFile = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export { cache as boardCache } from ${JSON.stringify(path.join(SRC_MAIN, 'board-store'))}\n`
  )
  const breakPlugin = {
    name: 'break-get-gaps',
    setup(build) {
      build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'a') {
          /* a：`board_get` 的回执不再挂缺口段。 */
          src = src.replace("return { content: lines.join('\\n') + gapTail(c!),", "return { content: lines.join('\\n'),")
        }
        if (BREAK === 'b') {
          /* b：齐备也拼段。 */
          /* 直接掐掉「没有缺口就返回空串」这个守卫——保留它后面的收尾 `}`。 */
          src = src.replace("if (!gaps.length) return ''", '')
        }
        if (BREAK === 'c') {
          /* c：不剔父卡（两处都撤：回执那处与收尾提醒那处，否则只剩收尾那条路还剔着）。 */
          src = src.replaceAll('if (allCards().some((c) => c.parentId === card.id)) return []', '')
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB },
    plugins: BREAK ? [breakPlugin] : []
  })
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(outFile)
  try { fs.unlinkSync(outFile) } catch { /* ignore */ }
  return mod
}

const SECTION = '## 留痕缺口'
const sectionOf = (content) => {
  const at = String(content).indexOf(SECTION)
  return at < 0 ? null : String(content).slice(at)
}

/* 正向断言都要求「卡真的取到了」：`board_get` 取不到卡时返回的是「没有这张卡：x」，
   那种回执当然不含缺口段，拿它断言「不报缺口」会永远绿。 */
const cardRead = (r) => r.isError !== true && !String(r.content).startsWith('没有这张卡')

/* 同一进程里 `board-store` 只读一次盘（`ensureLoaded` 是一次性的）。先在一种卡上验完，
   再换盘时**必须清 `cache`**；而清完再读的那一次，碰上「一张父卡 + 它的子卡」这种关联结构
   会走 `alignChildDraft()`，那条路径在同一进程里读第二次并不稳（实测只剩空表）。
   所以「不报缺口」的三个用例**统一写在文件开头、换盘之前**：开一次读盘，验完所有的卡。 */

const ctx = { sessionId: 'sess-gaps', personaId: 'qa', workspaceRoot: null, memoryScopeRoot: null, signal: undefined }

const BREAKS = {
  a: ['G1', 'G2', 'G3'],
  b: ['G5'],
  c: ['G6']
}

async function main() {
  const T = await buildTools()
  const { executeTool } = T

  /*
   * 一张盘装下所有用例的卡（理由见文件里 `cardRead` 下面的注释）：缺决策的卡、齐备的卡、
   * 父卡 + 子卡、回收站的卡。整段只读一次盘。
   */
  writeHome([
    mkCard({ id: 'c1', seq: 1, title: '缺口卡' }),
    mkCard({ id: 'r1', seq: 2, title: '齐备卡', ...fullRecords() }),
    mkCard({ id: 'p9', seq: 3, title: '父卡' }),
    mkCard({ id: 'k9', seq: 4, title: '子卡', parentId: 'p9' }),
    mkCard({ id: 'x1', seq: 5, title: '回收站卡', discardedAt: Date.now() - DAY })
  ])
  T.boardCache.loaded = false
  T.boardCache.clear()

  /* G1–G4：缺决策的卡，回执末尾带一段「留痕缺口」。 */
  const get1 = await executeTool('board_get', { cardId: 'c1' }, ctx)
  const sec = sectionOf(get1.content)
  eq('G1 缺决策的卡，回执带「留痕缺口」段', sec !== null, true)
  const body = sec ?? ''
  eq('G2 段里说出缺的是什么', body.includes('还没有任何决策'), true)
  eq('G3 段里给了补法（board_propose_decision）', body.includes('board_propose_decision'), true)
  const gapLines = body.split('\n').slice(1).filter((l) => l.trim())
  eq('G4 一条缺口一行、都以「- 」起头', gapLines.every((l) => l.startsWith('- ')), true)

  /* G5 / G6 / G8：不该报的三种卡，一个字都不加。 */
  const ready = await executeTool('board_get', { cardId: 'r1' }, ctx)
  eq('G5 齐备的卡一个字不加', [cardRead(ready), sectionOf(ready.content)], [true, null])
  const parent = await executeTool('board_get', { cardId: 'p9' }, ctx)
  eq('G6 父卡不报缺口（账在子卡上）', [cardRead(parent), sectionOf(parent.content)], [true, null])
  const gone = await executeTool('board_get', { cardId: 'x1' }, ctx)
  eq('G8 回收站的卡不报缺口', [cardRead(gone), sectionOf(gone.content)], [true, null])

  /* G7：`board_propose_decision` 回执同样带段（刚补完决策，其余缺口顺手报出来）。 */
  const dec = await executeTool(
    'board_propose_decision',
    { cardId: 'c1', conclusion: '用方案 A', reason: '改动面小，回滚容易', scope: 'main' },
    ctx
  )
  eq('G7 提决策候选后，回执也带段', sectionOf(dec.content) !== null, true)

  console.log(`
结果：PASS ${pass} / FAIL ${fail}`)

  if (!BREAK) {
    process.exit(fail > 0 ? 1 : 0)
  }
  /* 反向核对：注入后「该红的那几条」必须真红——只看退出码会漏掉「红的不是那条断言」。 */
  const want = BREAKS[BREAK]
  if (!want) {
    console.log(`
  --break=${BREAK} 不认识（可选：${Object.keys(BREAKS).join(' / ')}）`)
    process.exit(1)
  }
  const red = new Set(results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(
    missed.length
      ? `\n  反向失败：${missed.join(', ')} 没变色`
      : '\n  反向通过：该红的都红了'
  )
  process.exit(missed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})

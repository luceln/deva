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
 *   G6 归类：回执里也没有 —— 归类的账记在工作项上，报它是噪音
 *   G7 `board_propose_decision` 回执同样带段（刚补完决策，其余缺口顺手报出来）
 *   G8 结项/回收站的卡：`recordGaps` 本来就返回空，回执不带段
 *
 * 跑法：node .deva/qa/check-board-get-gaps.cjs [--break=a|b|c]
 * 反向（注入产品源码内存副本，不改盘）：
 *   a 去掉 `board_get` 的回执挂点        → G1/G2/G3/G4 红
 *   b 齐备也拼段（不判空）              → G5 红
 *   c 不剔归类                          → G6 红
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

/* 进列时刻钉死在一个**固定旧 epoch**（2023-11-14），不许写 `Date.now() - N`：
 * #209 的 fail-first 门按「进列时刻 < FAIL_FIRST_SINCE（2026-12-27 00:00 +08）」豁免老卡。
 * 用相对此刻造出来的卡，今天（12-27）还在豁免区、明天（12-28）起就不豁免了——一次就过的验收会被
 * 报成缺口，本判据 G5 会在没人改代码的情况下自己变红。这里的卡一律算老卡（门另有 check-board-fail-first 在验）。 */
const OLD_EPOCH = 1700000000000

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? '缺口卡', kind: 'req',
  column: o.column ?? 'building', projectId: 'p1', draft: false, dragged: false,
  createdAt: Date.now() - 3 * DAY, updatedAt: Date.now() - DAY, enteredColumnAt: OLD_EPOCH,
  comments: [], decisions: [], claims: [], creator: { id: 'user', name: '本机用户' },
  /* 这几个字段**必须从 `o` 里显式搬过来**：`mkCard` 吃的是一个扁平对象，用例是
   * `mkCard({ ...unevenRecords(), updatedAt })` 这样把各区块摊平传进来的。
   * 2026-12-08 这里漏了 `comments` 展开，结果「评论 3 条」永远读成 0 条——
   * 而断言看的是回执文本，数字错了照样「格式对、通过」。 */
  ...(o.comments ? { comments: o.comments } : {}),
  ...(o.verifications ? { verifications: o.verifications } : {}),
  ...(o.commits ? { commits: o.commits } : {}),
  ...(o.milestones ? { milestones: o.milestones } : {}),
  ...(o.decisions ? { decisions: o.decisions } : {}),
  ...(o.updatedAt ? { updatedAt: o.updatedAt } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {}),
  ...(o.childState ? { childState: o.childState } : {}),
  ...(o.cardType ? { cardType: o.cardType } : {}),
  /* #84：功能点参与缺口判定（「决策没落成功能点」），漏搬会让那条缺口永远报在齐备卡上。 */
  ...(o.features ? { features: o.features } : {}),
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
  /* #51 结项条件也齐：build / cr / verify 三个阶段里程碑 + 至少一条 pass 验收。
     #214 起 cr 那条不只要求「有这个 stage」：要带 CR 引用（`link.kind: 'cr'`）或写明为什么没走 CR，
     否则这张卡会报「cr 阶段里程碑既没有 CR 引用，也没写明为什么没走 CR」——它就不是「齐备」了。 */
  milestones: [
    { id: 'm0', at: Date.now() - DAY, stage: 'build', title: '推进到实现中' },
    { id: 'm1', at: Date.now() - DAY, stage: 'cr', title: 'CR 完成', link: { kind: 'cr', ref: '#123' } },
    { id: 'm2', at: Date.now() - DAY, stage: 'verify', title: '验收通过' }
  ],
  /* 「齐备」是**五块**齐备：评论也算一块，漏了它这张卡就是「评论 0 条（空）」，
   * 而 G12 恰恰要验「五块都不缺、一个字不加」。 */
  comments: [{ id: 'cm0', body: '评论', authorName: 'QA', authorId: 'qa', createdAt: Date.now() - DAY }],
  /* #84：有已确认的决策却没有功能点会报「决策没落成功能点」——「齐备」现在也包含这一条。 */
  features: [{ id: 'f0', text: '这件事做到了', status: 'done' }]
})

/*
 * 区块状态要验的三张卡。`NOW` 就是「此刻」：各块写成「N 天前」时，判据读取时刻与造数据时刻
 * 只差几毫秒，`Math.floor` 不会跨档。**别把 NOW 往前挪**：一挪，「12 天前」就成了「19 天前」，
 * 整段期望值全得跟着改，而它只是想验「同一把尺子量出来的相对关系」。
 */
const NOW = Date.now()
const ref = (days) => NOW - days * DAY

/* G9/G10：决策 5 条（12 天前）、提交 4 条（1 天前）、验收 0 条、里程碑 2 条（40 天前）、
 * 评论 3 条（25 天前）。整卡 `updatedAt` = 2 天前（比提交晚一天，所以提交不落后、评论落后 23 天）。 */
const unevenRecords = () => ({
  decisions: [0, 1, 2, 3, 4].map((i) => ({
    id: `d${i}`, conclusion: `定了 ${i}`, reason: '因为 X', scope: 'main', stage: 'scope',
    status: 'confirmed', decidedBy: 'user', createdAt: ref(12)
  })),
  commits: [0, 1, 2, 3].map((i) => ({ sha: `abcdef${1000 + i}`, message: `feat: c${i}`, at: ref(1) })),
  verifications: [],
  milestones: [0, 1].map((i) => ({ id: `m${i}`, at: ref(40), stage: 'build', title: `里程碑 ${i}` })),
  comments: [0, 1, 2].map((i) => ({
    id: `cm${i}`, body: `评论 ${i}`, authorName: 'QA', authorId: 'qa', createdAt: ref(25)
  }))
})

/* G11：五个区块一条不缺，且**最早的那块才落后 `STALE_DAYS` 天**——
 * 用来验「报不报是看落后天数，不是看空不空」：这里一个空的都没有。 */
const sturdyRecords = () => ({
  decisions: [{ id: 'd0', conclusion: '定了', reason: '因为 X', scope: 'main', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: ref(10) }],
  commits: [{ sha: 'abcdef1234', message: 'feat: x', at: ref(1) }],
  verifications: [{ id: 'v0', title: '用例', category: 'positive', result: 'pass', createdAt: ref(1), runs: [] }],
  milestones: [{ id: 'm0', at: ref(9), stage: 'build', title: '推进到实现中' }],
  comments: [{ id: 'cm0', body: '评论', authorName: 'QA', authorId: 'qa', createdAt: ref(1) }]
})

/*
 * G13：「今天」这个词。整卡 `updatedAt` = 2 天前，评论 1 天前（比整卡新，不落后）；
 * 决策 **6 小时前**（同一天，`daysAgo` 向下取整是 0）。只验这一块落成「今天」而不是「0 天前」。
 */
const freshMixRecords = () => ({
  decisions: [{ id: 'd0', conclusion: '定了', reason: '因为 X', scope: 'main', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW - 6 * 3600000 }],
  commits: [{ sha: 'abcdef1234', message: 'feat: x', at: ref(10) }],
  verifications: [{ id: 'v0', title: '用例', category: 'positive', result: 'pass', createdAt: ref(1), runs: [] }],
  milestones: [{ id: 'm0', at: ref(9), stage: 'build', title: '推进到实现中' }],
  comments: [{ id: 'cm0', body: '评论', authorName: 'QA', authorId: 'qa', createdAt: ref(1) }]
})

function writeHome(cards) {  fs.writeFileSync(boardPath(), JSON.stringify({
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
          const anchor = "lines.join('\\n') + gapTail(c!) + blockTail(c!)"
          if (!src.includes(anchor)) throw new Error('break a 锚点没命中：回执里拼两段的那一句')
          src = src.replace(anchor, "lines.join('\\\\n')")
        }
        if (BREAK === 'b') {
          /* b：齐备也拼段。 */
          /* 直接掐掉「两处都没有缺口就返回空串」这个守卫——保留它后面的收尾 `}`。 */
          const anchor = "if (!gaps.length && !closeoutGaps.length) return ''"
          if (!src.includes(anchor)) throw new Error('break b 锚点没命中：缺口空守卫')
          src = src.replace(anchor, '')
        }
        if (BREAK === 'c') {
          /* c：不剔归类（三处都撤：缺口回执、缺口收尾提醒、区块状态段；只撤一处会有另一条路还剔着）。 */
          src = src.replaceAll('if (allCards().some((c) => c.parentId === card.id)) return []', '')
        }
        if (BREAK === 'd') {
          /* d: `blockStates` 恒返回空数组 → 段根本不会出现。 */
          /* 注意：这个插件只拦 `tools.ts`，`blockStates` 在 `board-record-gaps.ts` 里——
           * 所以要换的是回执里那一句调用，不是被调方的实现。 */
          const anchor = 'const states = blockStates(card, now)'
          if (!src.includes(anchor)) throw new Error('break d 锚点没命中： const states = blockStates(card, now)')
          src = src.replace(anchor, 'const states = []')
        }
        if (BREAK === 'e') {
          /* e: 首行把五块全算成「要留意」 → G11b 的「有 2 块」变红。 */
          const anchor = 'const needs = states.filter('
          if (!src.includes(anchor)) throw new Error('break e 锚点没命中： const needs = states.filter(')
          src = src.replace(anchor, 'const needs = states.length + 0 * states.filter(')
        }
        if (BREAK === 'f') {
          /* f: 首行永远说「五块都不缺」 → G10 的「有 4 块」变红。 */
          const anchor = 'needs === 0\n      ?'
          if (!src.includes(anchor)) throw new Error('break f 锚点没命中')
          src = src.replace(anchor, 'true\n      ?')
        }
        if (BREAK === 'g') {
          /* g：当天也说成「0 天前」→ G13 变红。 */
          src = src.replace("const ago = s.daysAgo === 0 ? '今天' : `${s.daysAgo} 天前`", 'const ago = `${s.daysAgo} 天前`')
        }
        if (BREAK === 'h') {
          /* h：`blockTail` 不剔归类（只撤这一处，缺口那两处不动）→ G14 变红。 */
          src = src.replace("function blockTail(card: BoardCard, now: number = Date.now()): string {\n  if (allCards().some((c) => c.parentId === card.id)) return ''\n", 'function blockTail(card: BoardCard, now: number = Date.now()): string {\n')
        }
        if (BREAK === 'i') {
          /* i：空块也当成「有记录」 → 说「0 条，最近 今天」而不是「（空）」。 */
          const anchor = 'if (s.count === 0 || s.lastAt === null) {'
          if (!src.includes(anchor)) throw new Error('break i 锚点没命中')
          src = src.replace(anchor, 'if (false) {')
        }
        if (BREAK === 'j') {
          /* j：#51 口径回退——`gapTail` 的跳过条件改回「只看有无工作项」（不再与 closeoutGate
           * 共用 `closeoutGateExempt` 的 effectiveCardType 判定）→ G16（显式 category 无工作项）变红。 */
          const anchor =
            "  const skipCloseout =\n" +
            "    (typeof card.closedAt === 'number' && card.closedAt > 0) ||\n" +
            '    closeoutGateExempt(card, allCards())'
          if (!src.includes(anchor)) throw new Error('break j 锚点没命中：gapTail 的 skipCloseout')
          src = src.replace(
            anchor,
            '  const skipCloseout =\n' +
              '    allCards().some((c) => c.parentId === card.id) ||\n' +
              '    card.discardedAt ||\n' +
              '    card.closedAt ||\n' +
              "    card.childState === 'dropped'"
          )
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
const BLOCK_SECTION = '## 各区块状态'
/* 段落到下一个 `## ` 标题为止：缺口段后面现在还跟着「各区块状态」段，不截断会把两段混着数。 */
const sectionSlice = (content, title) => {
  const s = String(content)
  const at = s.indexOf(title)
  if (at < 0) return null
  const rest = s.slice(at + title.length)
  const next = rest.indexOf('\n## ')
  return title + (next < 0 ? rest : rest.slice(0, next))
}
const sectionOf = (content) => sectionSlice(content, SECTION)
const blockSectionOf = (content) => sectionSlice(content, BLOCK_SECTION)

/* 正向断言都要求「卡真的取到了」：`board_get` 取不到卡时返回的是「没有这张卡：x」，
   那种回执当然不含缺口段，拿它断言「不报缺口」会永远绿。 */
const cardRead = (r) => r.isError !== true && !String(r.content).startsWith('没有这张卡')

/* 同一进程里 `board-store` 只读一次盘（`ensureLoaded` 是一次性的）。先在一种卡上验完，
   再换盘时**必须清 `cache`**；而清完再读的那一次，碰上「一张归类 + 它的工作项」这种关联结构
   会走 `alignChildDraft()`，那条路径在同一进程里读第二次并不稳（实测只剩空表）。
   所以「不报缺口」的三个用例**统一写在文件开头、换盘之前**：开一次读盘，验完所有的卡。 */

const ctx = { sessionId: 'sess-gaps', personaId: 'qa', workspaceRoot: null, memoryScopeRoot: null, signal: undefined }

const BREAKS = {
  a: ['G1', 'G2', 'G3', 'G9', 'G10', 'G11', 'G11b', 'G15'],
  b: ['G5'],
  c: ['G6'],
  d: ['G9', 'G10', 'G11', 'G11b', 'G15'],
  e: ['G11b'],
  f: ['G10'],
  g: ['G13'],
  h: ['G14'],
  i: ['G10'],
  /* j：gapTail 的免检判定从 `closeoutGateExempt` 改回「有无工作项」→ 两条显式 cardType 的用例都变色。 */
  j: ['G16', 'G17']
}

async function main() {
  const T = await buildTools()
  const { executeTool } = T

  /*
   * 一张盘装下所有用例的卡（理由见文件里 `cardRead` 下面的注释）：缺决策的卡、齐备的卡、
   * 归类 + 工作项、回收站的卡。整段只读一次盘。
   */
  writeHome([
    mkCard({ id: 'c1', seq: 1, title: '缺口卡' }),
    mkCard({ id: 'r1', seq: 2, title: '齐备卡', ...fullRecords() }),
    mkCard({ id: 'p9', seq: 3, title: '归类' }),
    mkCard({ id: 'k9', seq: 4, title: '工作项', parentId: 'p9' }),
    mkCard({ id: 'x1', seq: 5, title: '回收站卡', discardedAt: Date.now() - DAY }),
    mkCard({ id: 'b1', seq: 6, title: '区块状态卡', ...unevenRecords(), updatedAt: NOW - 2 * DAY }),
    mkCard({ id: 'b2', seq: 7, title: '稳定落后卡', ...sturdyRecords(), updatedAt: NOW - 2 * DAY }),
    mkCard({ id: 'b3', seq: 8, title: '新鲜落后卡', ...freshMixRecords(), updatedAt: NOW - 2 * DAY }),
    /* #51 口径一致性：显式 category 即使没有工作项也免结项条件（与 closeoutGate 同判）； */
    mkCard({ id: 'cat1', seq: 9, title: '显式归类卡', column: 'clarify', cardType: 'category' }),
    /* 显式 item 即使有工作项，也不豁免结项条件（不再按「有无工作项」判）。 */
    mkCard({ id: 'it1', seq: 10, title: '显式工作项卡', column: 'clarify', cardType: 'item' }),
    mkCard({ id: 'it1k', seq: 11, title: '挂在 item 下的工作项', column: 'clarify', parentId: 'it1' })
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
  eq('G6 归类不报缺口（账在工作项上）', [cardRead(parent), sectionOf(parent.content)], [true, null])
  const gone = await executeTool('board_get', { cardId: 'x1' }, ctx)
  eq('G8 回收站的卡不报缺口', [cardRead(gone), sectionOf(gone.content)], [true, null])

  /* G7：`board_propose_decision` 回执同样带段（刚补完决策，其余缺口顺手报出来）。 */
  const c1Disk = JSON.parse(fs.readFileSync(boardPath(), 'utf8')).cards.find((c) => c.id === 'c1')
  const dec = await executeTool(
    'board_propose_decision',
    {
      cardId: 'c1',
      target: {
        cardId: 'c1',
        projectId: c1Disk.projectId ?? 'p1',
        cardType: c1Disk.cardType ?? 'item',
        parentId: c1Disk.parentId ?? null,
        revision: c1Disk.revision ?? 0
      },
      conclusion: '用方案 A',
      reason: '改动面小，回滚容易',
      scope: 'main'
    },
    ctx
  )
  eq('G7 提决策候选后，回执也带段', sectionOf(dec.content) !== null, true)

  /*
   * G9–G14：区块级状态（每个页签空没空、多久没动）。
   *
   * 这些断言**一起排在所有 `board_get` 之后**：`board_propose_decision` 会写盘（给 c1 加候选），
   * 而 `board-store` 的 `ensureLoaded()` 是一次性的、同进程里换盘不可靠（见文件上方注释）。
   * 所以先一次性把要读的卡全读完，最后才做写操作。
   */
  const blk = await executeTool('board_get', { cardId: 'b1' }, ctx)
  const blkSec = blockSectionOf(blk.content)
  eq('G9 有块为空 / 有块落后的卡，回执带「各区块状态」段', [cardRead(blk), blkSec !== null], [true, true])
  const blkLines = (blkSec ?? '').split('\n').slice(1).filter((l) => l.trim())
  /* G10：五个区块各一行，且「条数 + 多久没动 + 落后整卡多少天」都算对。
   *
   * 整卡 `updatedAt` = `NOW - 2 天`；各块的相对关系固定（提交 1 天前 = 比整卡新，不落后）。
   * 行尾那半句「——用 `xxx` 补」只出现在**空块或落后 ≥ 7 天**的块上（G9 这张卡是验收空、
   * 决策 / 里程碑 / 评论落后够了）。 */
  const wantLines = [
    '有 4 块要留意（空的，或落后整卡 ≥ 7 天）',
    '- 决策：5 条，最近 12 天前（落后整卡 10 天）——很久没进东西，用 `board_propose_decision` 补',
    '- 提交：4 条，最近 1 天前',
    '- 验收：0 条（空）——还没有内容，用 `board_verify` 补',
    '- 里程碑：2 条，最近 40 天前（落后整卡 38 天）——很久没进东西，用 `board_milestone` 补',
    '- 评论：3 条，最近 25 天前（落后整卡 23 天）——很久没进东西，用 `board_comment` 补'
  ]
  eq('G10 五块各一行，条数 / 多久没动 / 落后整卡 / 补法都对', blkLines, wantLines)

  /* G11：一个空的都没有，但有一块落后 ≥7 天 → 也报全五块，且只有那块带补法。 */
  const sturdy = await executeTool('board_get', { cardId: 'b2' }, ctx)
  const sturdySec = blockSectionOf(sturdy.content)
  eq('G11 无空块、但有一块落后 ≥7 天时也报', [cardRead(sturdy), sturdySec !== null], [true, true])
  eq('G11b 五块都列出，两块落后够了的带补法、其余三行不带',
    (sturdySec ?? '').split('\n').slice(1).filter((l) => l.trim()),
    [
      '有 2 块要留意（空的，或落后整卡 ≥ 7 天）',
      '- 决策：1 条，最近 10 天前（落后整卡 8 天）——很久没进东西，用 `board_propose_decision` 补',
      '- 提交：1 条，最近 1 天前',
      '- 验收：1 条，最近 1 天前',
      '- 里程碑：1 条，最近 9 天前（落后整卡 7 天）——很久没进东西，用 `board_milestone` 补',
      '- 评论：1 条，最近 1 天前'
    ])

  /* G12：五块齐备、且没一块落后 ≥7 天 → 首行明说「都不缺」，一个「要留意」都没有。 */
  const ready2 = await executeTool('board_get', { cardId: 'r1' }, ctx)
  const readySec = blockSectionOf(ready2.content)
  eq('G12 齐备且都不落差的卡，首行说「都不缺」，且没有「要留意」',
    [cardRead(ready2), (readySec ?? '').includes('要留意'), (readySec ?? '').split('\n')[1]?.startsWith('五块都不缺') ?? false],
    [true, false, true])

  /* G13：同一天（6 小时前）说「今天」，整段不出现「0 天前」（只有决策那行是今天，其余各块都在
   * 更早以前；整卡 `updatedAt` 2 天前，所以决策不落后，行尾也不该带补法）。 */
  const fresh = await executeTool('board_get', { cardId: 'b3' }, ctx)
  const freshSec = blockSectionOf(fresh.content)
  eq('G13 当天的区块写「今天」，整段不出现「0 天前」',
    [cardRead(fresh), (freshSec ?? '').includes('最近 今天'), /(?:^|[^\d])0 天前/.test(freshSec ?? '')],
    [true, true, false])

  /* G14：归类不报区块状态（账在工作项上，逐块报是噪音）。 */
  const parent2 = await executeTool('board_get', { cardId: 'p9' }, ctx)
  eq('G14 归类不报区块状态', [cardRead(parent2), blockSectionOf(parent2.content)], [true, null])

  /* G15：五个区块一行不少（不含「动态」——它不是独立数据，混进来会把里程碑那块重复计数）。 */
  eq('G15 恰好五块、顺序固定、没有「动态」这一块',
    (blkSec ?? '').split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2, l.indexOf('：'))),
    ['决策', '提交', '验收', '里程碑', '评论'])

  /*
   * G16 / G17：#51 收口——`gapTail` 的结项免检必须与 `closeoutGate` 同一口径（`effectiveCardType`），
   * 不能一边按「有没有工作项」一边按有效类型。
   */
  const cat = await executeTool('board_get', { cardId: 'cat1' }, ctx)
  eq('G16 显式 category 无工作项：不报结项缺口（与 closeoutGate 同判豁免）', [cardRead(cat), sectionOf(cat.content)], [true, null])
  const it = await executeTool('board_get', { cardId: 'it1' }, ctx)
  eq(
    'G17 显式 item 带工作项：仍报结项缺口（不按「有无工作项」豁免）',
    [cardRead(it), (sectionOf(it.content) ?? '').includes('结项还缺')],
    [true, true]
  )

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

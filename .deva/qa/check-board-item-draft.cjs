/**
 * 判据：**工作项（item）一律草稿，人确认才成立**（用户 2026-12-17 拍板）。
 *
 * 被测行为：
 *  1. 在**已正式**的归类下建工作项（工具 `board_create` 与服务层 `createCard` 两条路）都落草稿，
 *     且不出现在「正式卡」集合里（`listCards().filter(c => !c.draft)`）；
 *  2. 人确认（`confirmDraft`）后转正式，**列与进列时刻都不动**；
 *  3. 归类（`category`）建卡行为不变：缺省草稿，显式 `draft: false` 仍可建正式；
 *  4. 老卡不受影响：夹具里已正式的工作项载入后仍是正式、列不变；
 *  5. `confirmDraft` 允许单独确认**工作项**（否则草稿工作项没有确认入口）；
 *  6. `assignChild` 挂入归类**不改 `draft`**（堵住「建草稿卡再挂进正式归类就自动转正」的绕过）。
 *
 * 做法：真跑主进程的 `tools.ts` / `board-card.ts` / `board-child.ts`（esbuild bundle + electron 桩），
 * 一份临时 DEVA_HOME（**绝不碰真实 ~/.deva-plus**）。
 *
 * 用法：`node .deva/qa/check-board-item-draft.cjs`（退出码 0 = 全过）
 *       `node .deva/qa/check-board-item-draft.cjs --break=follow-parent`（建卡改回跟随归类，判据 1 应变红）
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'board-item-draft')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fails.push(name + (detail !== undefined ? '  → ' + JSON.stringify(detail) : ''))
    console.log(`FAIL  ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail) : ''}`)
  }
}

async function buildBundle() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  const J = (p) => JSON.stringify(path.join(SRC, 'main/services', p))
  fs.writeFileSync(
    entry,
    [
      `export { executeTool } from ${J('tools.ts')}`,
      `export { createCard, confirmDraft, setColumn, updateCard } from ${J('board-card.ts')}`,
      `export { advanceCard } from ${J('board-advance.ts')}`,
      `export { assignChild, setChildState } from ${J('board-child.ts')}`,
      `export { listCards } from ${J('board-store.ts')}`,
      ''
    ].join('\n')
  )
  const out = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  const plugins = []
  if (BREAK === 'follow-parent') {
    plugins.push({
      name: 'break-follow-parent',
      setup(b) {
        b.onLoad({ filter: /board-card\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          const oldLine = '  const draft = cardType === \'item\' ? true : input.draft !== false'
          if (!src.includes(oldLine)) throw new Error('注入锚点（item 恒草稿那行）找不到')
          src = src.replace(oldLine, '  const draft = parent ? parent.draft !== false : input.draft !== false')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  } else if (BREAK === 'draft-move') {
    /*
     * 反向注入：把「草稿卡不许推列」的守卫去掉。判据 7a / 7c 应变红——
     * 若不变红，说明那两条断言的其实不是这个守卫（比如被别的门挡住了），判据是假绿。
     */
    plugins.push({
      name: 'break-draft-move',
      setup(b) {
        b.onLoad({ filter: /board-card\.ts$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const anchor =
            '  if (draftNotConfirmed(c, [...cache.values()].some((x) => x.parentId === c.id))) {\n' +
            "    return { reject: { ok: false, reason: 'forbidden', message: draftNotConfirmedMessage(c) } }\n" +
            '  }'
          if (!src.includes(anchor)) throw new Error('注入锚点（草稿卡推列守卫）找不到')
          return {
            contents: src.replace(anchor, '  /* 注入：草稿卡推列守卫已移除 */'),
            loader: 'ts',
            resolveDir: path.dirname(a.path)
          }
        })
        /* 工具层那处提前判断也一起摘掉，否则 board_move 仍会给出正确文案、判据 7 看不出破。 */
        b.onLoad({ filter: /(^|[\\/])tools\.ts$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const anchor =
            '  if (before && draftMoveBlocked(before, allCards().some((c) => c.parentId === before.id))) {\n' +
            "    return { content: draftMoveMessage(before), summary: '草稿卡不能推进列', isError: true }\n" +
            '  }'
          if (!src.includes(anchor)) throw new Error('注入锚点（board_move 草稿判断）找不到')
          return {
            contents: src.replace(anchor, '  /* 注入：board_move 草稿判断已移除 */'),
            loader: 'ts',
            resolveDir: path.dirname(a.path)
          }
        })
      }
    })
  } else if (BREAK === 'draft-child-state') {
    /*
     * 反向注入：把「草稿卡不许改工作状态」的守卫去掉。判据 10 应变红。
     */
    plugins.push({
      name: 'break-draft-child-state',
      setup(b) {
        b.onLoad({ filter: /board-child\.ts$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const anchor =
            '  if (draftNotConfirmed(c, [...cache.values()].some((x) => x.parentId === c.id))) {\n' +
            "    return { ok: false, reason: 'forbidden', message: draftNotConfirmedMessage(c), card: c }\n" +
            '  }'
          if (!src.includes(anchor)) throw new Error('注入锚点（草稿卡工作状态守卫）找不到')
          return {
            contents: src.replace(anchor, '  /* 注入：草稿卡工作状态守卫已移除 */'),
            loader: 'ts',
            resolveDir: path.dirname(a.path)
          }
        })
      }
    })
  } else if (BREAK) {
    throw new Error(`未知的 --break：${BREAK}（只有 follow-parent / draft-move / draft-child-state）`)
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  return out
}

const PROJECT = 'p-draft-qa'
const CREATOR = { id: 'user', name: '用户' }

function makeHome(tag, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `deva-item-draft-${tag}-`))
  const lastSeq = cards.reduce((m, c) => Math.max(m, c.seq || 0), 0)
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({ version: 1, lastSeq, projects: [{ id: PROJECT, name: 'QA', root: null }], cards }, null, 2)
  )
  return home
}

async function main() {
  const bundle = await buildBundle()
  if (BREAK) console.log(`（注入模式：--break=${BREAK}）\n`)

  /* 夹具：一张已正式的归类 + 一张已正式的老工作项（挂在归类下）。 */
  const parent = {
    id: 'cat1',
    seq: 1,
    title: '归类',
    kind: 'req',
    cardType: 'category',
    column: 'clarify',
    draft: false,
    dragged: false,
    createdAt: 1,
    updatedAt: 1,
    projectId: PROJECT,
    creator: CREATOR
  }
  const oldItem = {
    id: 'old1',
    seq: 2,
    title: '老工作项',
    kind: 'req',
    cardType: 'item',
    column: 'building',
    draft: false,
    dragged: false,
    createdAt: 1,
    updatedAt: 1,
    projectId: PROJECT,
    parentId: 'cat1',
    childOrder: 1,
    childState: 'doing',
    creator: CREATOR
  }
  const home = makeHome('main', [parent, oldItem])
  process.env.DEVA_HOME = home
  const api = require(bundle)
  const ctx = { workspaceRoot: null, memoryScopeRoot: null, personaId: 'general', personaName: 'Deva' }

  // ── 判据 4：老卡不受影响 ──
  {
    const o = api.listCards().find((c) => c.id === 'old1')
    ok(o && o.draft === false, '判据4a：夹具里已正式的老工作项载入后仍是正式', o && { draft: o.draft })
    ok(o && o.column === 'building', '判据4b：老工作项的列没被改动', o && { column: o.column })
  }

  // ── 判据 1：工具层在正式归类下建 item → 草稿 ──
  let createdId = ''
  {
    const r = await api.executeTool(
      'board_create',
      { title: '正式归类下的新工作项', cardType: 'item', parentId: 'cat1' },
      ctx
    )
    ok(!r.isError, '判据1a：工具建工作项成功', String(r.content).slice(0, 120))
    const m = /id `([^`]+)`/.exec(String(r.content))
    createdId = m ? m[1] : ''
    const c = createdId ? api.listCards().find((x) => x.id === createdId) : undefined
    ok(!!c && c.draft === true, '判据1b：正式归类下建出来的工作项是草稿', c && { draft: c.draft })
    ok(!!c && c.column === 'clarify', '判据1c：列继承父归类（clarify）', c && { column: c.column })
    ok(!api.listCards().filter((x) => !x.draft).some((x) => x.id === createdId), '判据1d：新卡不出现在正式卡集合里')
    ok(String(r.content).includes('草稿'), '判据1e：工具回执明确告诉 AI「它是草稿」', String(r.content).slice(0, 160))
  }

  // ── 判据 1f：服务层同样不放行（不变量在服务层，不只工具层）──
  {
    const r = api.createCard({ title: '服务层工作项', cardType: 'item', parentId: 'cat1', creator: CREATOR, draft: false })
    ok(r.ok && r.card.draft === true, '判据1f：服务层 createCard 传 draft:false 也落草稿', r.ok && { draft: r.card.draft })
  }

  // ── 判据 2：人确认后转正式，列与进列时刻不动 ──
  {
    const before = api.listCards().find((x) => x.id === createdId)
    const r = api.confirmDraft(createdId, { kind: 'human', id: 'user', name: '用户' })
    const after = api.listCards().find((x) => x.id === createdId)
    ok(r.ok, '判据2a：人确认草稿工作项成功（不再被拒）', r.ok ? undefined : r.message)
    ok(after && after.draft === false, '判据2b：确认后转正式', after && { draft: after.draft })
    ok(after && after.column === before.column, '判据2c：确认不换列', { before: before.column, after: after.column })
    ok(after && after.enteredColumnAt === before.enteredColumnAt, '判据2d：确认不刷新进列时刻')
    ok(api.listCards().filter((x) => !x.draft).some((x) => x.id === createdId), '判据2e：确认后出现在正式卡集合里')
  }

  // ── 判据 5：AI 不能自己确认（黑名单）──
  {
    const r = api.confirmDraft(
      api.listCards().find((x) => x.title === '服务层工作项').id,
      { kind: 'ai', id: 'general', name: 'AI' }
    )
    ok(!r.ok && r.reason === 'forbidden', '判据5：AI 确认草稿卡仍被拒（forbidden）', r.ok ? 'ok' : r.reason)
  }

  // ── 判据 3：归类建卡行为不变 ──
  {
    const a = api.createCard({ title: '新归类', cardType: 'category', creator: CREATOR })
    ok(a.ok && a.card.draft === true, '判据3a：归类缺省仍是草稿', a.ok && { draft: a.card.draft })
    const b = api.createCard({ title: '正式归类', cardType: 'category', creator: CREATOR, draft: false })
    ok(b.ok && b.card.draft === false, '判据3b：归类仍可显式建成正式（行为不变）', b.ok && { draft: b.card.draft })
  }

  // ── 判据 6：assignChild 挂入不改 draft ──
  {
    const loose = api.createCard({ title: '散卡', cardType: 'item', creator: CREATOR, projectId: PROJECT })
    ok(loose.ok && loose.card.draft === true, '判据6a：顶层新工作项也是草稿', loose.ok && { draft: loose.card.draft })
    const r = api.assignChild(loose.card.id, 'cat1', { sessionId: 's1', personaId: 'general' })
    const after = api.listCards().find((x) => x.id === loose.card.id)
    ok(r.ok, '判据6b：把草稿工作项挂进正式归类成功', r.ok ? undefined : r.message)
    ok(after && after.draft === true, '判据6c：挂入不改 draft（草稿卡仍是草稿，不能借挂卡绕过确认门）', after && { draft: after.draft })
    ok(after && after.parentId === 'cat1', '判据6d：确实挂上了', after && { parentId: after.parentId })
  }

  /* target 快照：写接口必须带，否则报「缺目标卡快照」。 */
  const tgt = (id) => {
    const x = api.listCards().find((c) => c.id === id)
    return {
      cardId: x.id,
      projectId: x.projectId ?? null,
      cardType: x.cardType ?? null,
      parentId: x.parentId ?? null,
      revision: x.revision ?? null
    }
  }

  // ── 判据 7：草稿卡推列被拒（确认门在服务层，不在界面）──
  {
    const draftId = api.listCards().find((x) => x.title === '散卡').id
    const r = await api.executeTool(
      'board_move',
      { cardId: draftId, column: 'clarified', target: tgt(draftId) },
      ctx
    )
    ok(
      r.isError === true && /还是草稿/.test(String(r.content)),
      '判据7a：草稿工作项经 board_move 推列被拒，且回执说明原因是草稿',
      String(r.content).slice(0, 120)
    )
    ok(
      /草稿/.test(String(r.content)) && /确认/.test(String(r.content)),
      '判据7b：拒绝文案说清「先确认、再推列」',
      String(r.content).slice(0, 160)
    )
    const s = api.setColumn(draftId, 'clarified', false, { kind: 'human', id: 'user', name: '用户' })
    ok(!s.ok && s.reason === 'forbidden', '判据7c：服务层同样拒（人拖卡也拦，不只在工具层）', s.ok ? 'ok' : s.reason)
    const after = api.listCards().find((x) => x.id === draftId)
    ok(after.column === 'clarify', '判据7d：被拒后列没变', { column: after.column })
  }

  // ── 判据 8：确认过就能推进（守卫只拦草稿，不拦正常推进；向前走唯一入口 advanceCard）──
  {
    const r = api.advanceCard(createdId, 'clarified', { kind: 'human', id: 'user', name: '用户' })
    ok(r.ok === true, '判据8：已确认的工作项经 advanceCard 照常推进一列', r.ok ? undefined : r.message)
  }

  // ── 判据 9：归类不受草稿守卫限制（容器不占列；向前也只走 advanceCard，这里用回退证明）──
  {
    const catR = api.createCard({ title: '带列归类', cardType: 'category', creator: CREATOR, column: 'clarified' })
    ok(catR.ok && catR.card.draft === true && catR.card.column === 'clarified', '判据9a：夹具归类在 clarified 且是草稿', catR.ok && { draft: catR.card.draft, column: catR.card.column })
    const r = api.setColumn(catR.card.id, 'clarify', false, { kind: 'human', id: 'user', name: '用户' })
    ok(r.ok === true, '判据9：草稿归类回退不被草稿守卫拦（跟人/模型同口径照常写）', r.ok ? undefined : r.message)
  }

  // ── 判据 10：草稿卡也不许改工作状态（与换列同一道门、同一句文案）──
  {
    const draftId = api.listCards().find((x) => x.title === '散卡').id
    const before = api.listCards().find((x) => x.id === draftId)
    const s = api.setChildState(draftId, 'doing', { sessionId: 's1', personaId: 'general' })
    ok(!s.ok && s.reason === 'forbidden', '判据10a：草稿工作项改 childState 被拒（forbidden）', s.ok ? 'ok' : s.reason)
    ok(
      /还是草稿/.test(String((s && s.message) || '')),
      '判据10b：拒绝文案与换列同一句（含「还是草稿」）',
      String((s && s.message) || '').slice(0, 140)
    )
    const after = api.listCards().find((x) => x.id === draftId)
    ok(
      after.childState === before.childState,
      '判据10c：状态没被改动',
      { before: before.childState, after: after.childState }
    )
    const r = await api.executeTool(
      'board_child_state',
      { cardId: draftId, state: 'doing', target: tgt(draftId) },
      ctx
    )
    ok(
      r.isError === true && /还是草稿/.test(String(r.content)),
      '判据10d：board_child_state 工具同样被拒、文案一致',
      String(r.content).slice(0, 140)
    )
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    fails.forEach((f) => console.log(`  红：${f}`))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('中止：', e.message)
  process.exit(1)
})

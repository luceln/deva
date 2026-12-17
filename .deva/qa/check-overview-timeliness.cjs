/**
 * 判据：#84「概览（描述 / 功能点）随留痕保持最新」。
 *
 * 被测行为：
 *  1. `board_update` 真改描述 → 写 `descriptionUpdatedAt` / `descriptionUpdatedBy`，被覆盖的旧正文进
 *     `descriptionHistory`（最多 5 版）；内容没变（重复提交同一份）→ 时间戳不动、历史不增；
 *  2. 人（详情页 `saveDetail`）改描述 → 历史里 `by` 记成 `user`；
 *  3. `board_get` 打出「描述最后更新」与历史摘要；
 *  4. 缺口 `description-stale`：描述比最近留痕旧 → 报；描述更新 → 不报；老卡没有时间戳 → 不报；
 *  5. 缺口 `features-empty`：已确认决策 ≥1 而功能点空 → 报；只有待确认决策 → 不报；
 *  6. 结项门：还有 `todo` 功能点 → `feature-open` 拦；全 done / dropped → 放行；
 *  7. `board_search` 命中里程碑 / 提交信息 / sha 前缀 / 功能点（不只是描述）。
 *
 * 反向注入（每条都该让上面某条变红）：
 *   `--break=stale`  去掉「描述落后」判定
 *   `--break=history` 改描述但不写历史
 *   `--break=openfeat` 去掉结项门的「功能点未完成」
 *   `--break=search` 去掉 `board_search` 的里程碑匹配
 *
 * 用法：`node .deva/qa/check-overview-timeliness.cjs`（退出码 0 = 全过）
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'overview-timeliness')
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

/** 统一 LF 再比：源码有 CRLF 文件，多行锚点直接用 \n 匹配会假报「锚点过期」。 */
function mustReplace(src, from, to, label) {
  const lf = (s) => s.replace(/\r\n/g, '\n')
  if (!lf(src).includes(lf(from))) throw new Error(`--break=${BREAK} 的锚点已不在源码里（${label}）`)
  return lf(src).replace(lf(from), lf(to))
}

const J = (p) => JSON.stringify(path.join(SRC, 'main', 'services', p))
const S = (p) => JSON.stringify(path.join(SRC, 'shared', p))

function breakPatch(name, src, file) {
  /*
   * 每个注入只对**它那一个文件**生效：onLoad 会把四类文件都过一遍，
   * 不按文件名分派的话，别的文件上找不到锚点就会误报「锚点过期」。
   */
  const base = path.basename(file)
  /*
   * 只看 basename 不够：`main/services/board-record-gaps.ts` 与 `shared/board-record-gaps.ts`
   * 同名，前者只是转导出（`export *`），在它身上找不到锚点。
   */
  const inShared = file.split(path.sep).includes('shared')
  const wantShared = name === 'stale' || name === 'openfeat'
  if (inShared !== wantShared) return src
  const only =
    name === 'stale' ? 'board-record-gaps.ts' : name === 'history' ? 'board-card.ts' : name === 'openfeat' ? 'board-gates.ts' : 'tools.ts'
  if (base !== only) return src
  if (name === 'stale') {
    return mustReplace(
      src,
      'if (!Number.isNaN(descAt) && lastRecord - descAt > DAY_MS) {',
      'if (false) {',
      '描述落后判定'
    )
  }
  if (name === 'history') {
    return mustReplace(src, 'c.descriptionHistory = next.slice(-5)', 'c.descriptionHistory = c.descriptionHistory', '描述历史写入')
  }
  if (name === 'openfeat') {
    return mustReplace(src, 'if (openFeatures.length > 0) {', 'if (false) {', '结项门功能点未完成')
  }
  if (name === 'search') {
    return mustReplace(
      src,
      `    if ((c.milestones ?? []).some((m) => [m.title, m.detail ?? ''].join(' ').toLowerCase().includes(q)))
      where.push('里程碑')`,
      '',
      'board_search 里程碑匹配'
    )
  }
  throw new Error(`未知的 --break：${name}`)
}

async function buildBundle() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  fs.writeFileSync(
    entry,
    [
      `export { executeTool } from ${J('tools.ts')}`,
      `export { createCard, updateCard, saveDetail } from ${J('board-card.ts')}`,
      `export { getCard, persist } from ${J('board-store.ts')}`,
      `export { closeoutItemGaps } from ${S('board-gates.ts')}`,
      `export { recordGaps } from ${S('board-record-gaps.ts')}`,
      ''
    ].join('\n')
  )
  const out = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  const plugins = BREAK
    ? [
        {
          name: 'break',
          setup(b) {
            b.onLoad({ filter: /board-(record-gaps|gates|card)\.ts$|(^|[\\/])tools\.ts$/ }, (a) => {
              let src = fs.readFileSync(a.path, 'utf8')
              src = breakPatch(BREAK, src, a.path)
              return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
            })
          }
        }
      ]
    : []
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

const DAY = 24 * 60 * 60 * 1000
const PROJECT = 'p-overview'
const NOW = Date.now()
const CREATOR = { id: 'user', name: '用户' }

const cardBase = (over) => ({
  kind: 'req',
  cardType: 'item',
  column: 'building',
  draft: false,
  dragged: false,
  createdAt: NOW - 30 * DAY,
  updatedAt: NOW - 2 * DAY,
  projectId: PROJECT,
  creator: CREATOR,
  ...over
})

function makeHome(cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-overview-'))
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({
      version: 1,
      lastSeq: cards.reduce((m, c) => Math.max(m, c.seq || 0), 0),
      projects: [{ id: PROJECT, name: 'QA', root: null }],
      cards
    })
  )
  return home
}

async function main() {
  const bundle = await buildBundle()
  if (BREAK) console.log(`（注入模式：--break=${BREAK}）\n`)

  const cards = [
    /* 描述 10 天前、里程碑 3 天前 → 描述落后。 */
    cardBase({
      id: 'lag',
      seq: 1,
      title: '描述落后',
      description: '还是老样子',
      descriptionUpdatedAt: new Date(NOW - 10 * DAY).toISOString(),
      descriptionUpdatedBy: 'Deva',
      milestones: [{ id: 'm1', at: NOW - 3 * DAY, stage: 'build', title: '澄清对齐完成' }]
    }),
    /* 描述 1 天前、里程碑 3 天前 → 不落后。 */
    cardBase({
      id: 'fresh',
      seq: 2,
      title: '描述是新的',
      description: '新的概览',
      descriptionUpdatedAt: new Date(NOW - 1 * DAY).toISOString(),
      milestones: [{ id: 'm2', at: NOW - 3 * DAY, stage: 'build', title: '澄清对齐完成' }]
    }),
    /* 老卡：有描述但没有时间戳 → 不报落后。 */
    cardBase({ id: 'legacy', seq: 3, title: '老卡', description: '老描述', milestones: [{ id: 'm3', at: NOW - 3 * DAY, stage: 'build', title: '旧里程碑' }] }),
    /* 已确认决策 + 功能点空 → 报 features-empty。 */
    cardBase({
      id: 'featgap',
      seq: 4,
      title: '决策没落成功能点',
      decisions: [
        {
          id: 'd1',
          conclusion: '用方案 B',
          reason: 'A 会改公共接口',
          scope: 'main/x.ts',
          stage: 'detail',
          status: 'confirmed',
          createdBy: 'user',
          createdAt: NOW - 5 * DAY
        }
      ]
    }),
    /* 只有待确认决策 → 不报。 */
    cardBase({
      id: 'proposed',
      seq: 5,
      title: '只有待确认决策',
      decisions: [
        {
          id: 'd2',
          conclusion: '也许用 C',
          reason: '待定',
          scope: 'main/y.ts',
          stage: 'detail',
          status: 'proposed',
          createdBy: 'ai',
          createdAt: NOW - 5 * DAY
        }
      ]
    }),
    /* 结项门：还有 todo 功能点。 */
    cardBase({
      id: 'opentask',
      seq: 6,
      title: '还有没做完的功能点',
      commits: [{ sha: 'abcdef1234567890', message: 'feat: 某件事' }],
      verifications: [{ id: 'v1', title: '跑一遍', category: 'positive', result: 'pass', createdAt: NOW - 1 * DAY }],
      decisions: [
        {
          id: 'd3',
          conclusion: '就这样',
          reason: '够了',
          scope: 'main/z.ts',
          stage: 'detail',
          status: 'confirmed',
          createdBy: 'user',
          createdAt: NOW - 4 * DAY
        }
      ],
      features: [
        { id: 'f1', text: '已经做完的那条', status: 'done' },
        { id: 'f2', text: '还没做的那条', status: 'todo' }
      ],
      milestones: [
        { id: 'm4', at: NOW - 4 * DAY, stage: 'build', title: 'bg' },
        { id: 'm5', at: NOW - 3 * DAY, stage: 'cr', title: 'cr' },
        { id: 'm6', at: NOW - 2 * DAY, stage: 'verify', title: 'vf' }
      ]
    }),
    /* 结项门：功能点全了结 → 放行。 */
    cardBase({
      id: 'doneall',
      seq: 7,
      title: '功能点都了结了',
      commits: [{ sha: 'fedcba9876543210', message: 'feat: 收尾' }],
      verifications: [{ id: 'v2', title: '跑一遍', category: 'positive', result: 'pass', createdAt: NOW - 1 * DAY }],
      decisions: [
        {
          id: 'd4',
          conclusion: '就这样',
          reason: '够了',
          scope: 'main/z.ts',
          stage: 'detail',
          status: 'confirmed',
          createdBy: 'user',
          createdAt: NOW - 4 * DAY
        }
      ],
      features: [
        { id: 'f3', text: '做完了', status: 'done' },
        { id: 'f4', text: '决定不做', status: 'dropped', dropReason: '不需要了' }
      ],
      milestones: [
        { id: 'm7', at: NOW - 4 * DAY, stage: 'build', title: 'bg' },
        { id: 'm8', at: NOW - 3 * DAY, stage: 'cr', title: 'cr' },
        { id: 'm9', at: NOW - 2 * DAY, stage: 'verify', title: 'vf' }
      ]
    })
  ]

  const home = makeHome(cards)
  process.env.DEVA_HOME = home
  const api = require(bundle)
  const ctx = { workspaceRoot: null, memoryScopeRoot: null, sessionId: 'sess-1', personaId: 'deva', personaName: 'Deva' }
  const H = { kind: 'human', id: 'user', name: '本机用户' }

  /* 写接口要 `target` 目标卡快照（board_get 读到的五项原样带回）：这里按当前卡现取一份。 */
  const targetOf = (id) => {
    const c = api.getCard(id)
    return {
      cardId: id,
      projectId: c.projectId ?? null,
      cardType: c.cardType ?? null,
      parentId: c.parentId ?? null,
      revision: c.revision ?? null
    }
  }
  const upd = (id, description) => api.executeTool('board_update', { cardId: id, description, target: targetOf(id) }, ctx)

  /* ── 1. board_update 改描述：时间戳 + 历史 ── */
  {
    const c0 = api.getCard('opentask')
    ok(!c0.descriptionUpdatedAt, '1a 初始没有描述时间戳')
    const r1 = await upd('opentask', '第一版概览')
    const c1 = api.getCard('opentask')
    ok(!r1.isError && !!c1.descriptionUpdatedAt, '1b 改描述写入 descriptionUpdatedAt', c1.descriptionUpdatedAt)
    ok(c1.descriptionUpdatedBy === 'Deva', '1c 记下「谁改的」（AI 走工具 → 角色名）', c1.descriptionUpdatedBy)
    ok((c1.descriptionHistory ?? []).length === 0, '1d 第一次改：旧正文是空，不进历史', (c1.descriptionHistory ?? []).length)

    const r2 = await upd('opentask', '第二版概览')
    const c2 = api.getCard('opentask')
    const hist = c2.descriptionHistory ?? []
    ok(hist.length === 1 && hist[0].text === '第一版概览', '1e 第二次改：旧正文进历史', hist.map((h) => h.text))
    ok(!!hist[0] && hist[0].by === 'ai' && hist[0].byName === 'Deva', '1f 历史条目记 AI 来源', hist[0] ? { by: hist[0].by, byName: hist[0].byName } : hist)
    ok(c2.descriptionUpdatedAt >= c1.descriptionUpdatedAt, '1g 时间戳前移', [c1.descriptionUpdatedAt, c2.descriptionUpdatedAt])

    /* 重复写同一份：不该堆历史、不该刷新时间戳。 */
    const before = c2.descriptionUpdatedAt
    await new Promise((r) => setTimeout(r, 5))
    await upd('opentask', '第二版概览')
    const c3 = api.getCard('opentask')
    ok((c3.descriptionHistory ?? []).length === 1, '1h 内容没变：历史不增', (c3.descriptionHistory ?? []).length)
    ok(c3.descriptionUpdatedAt === before, '1i 内容没变：时间戳不刷新', c3.descriptionUpdatedAt)
    ok(!r2.isError, '1j 回执正常', String(r2.content).slice(0, 80))

    /* 连续改 7 次：历史最多 5 版。 */
    for (let i = 0; i < 7; i++) await upd('opentask', `第 ${i + 3} 版`)
    const c4 = api.getCard('opentask')
    ok((c4.descriptionHistory ?? []).length === 5, '1k 历史最多留 5 版', (c4.descriptionHistory ?? []).length)
  }

  /* ── 2. 人改描述：来源记 user ── */
  {
    api.saveDetail('doneall', { description: '人改的概览' })
    const c = api.getCard('doneall')
    ok(c.descriptionUpdatedBy === '本机用户', '2a 详情页改描述记成人的名字', c.descriptionUpdatedBy)
    ok(!!c.descriptionUpdatedAt, '2b 人改也写时间戳')
  }

  /* ── 3. board_get 打出时效与历史 ── */
  {
    const g = await api.executeTool('board_get', { cardId: 'opentask' }, ctx)
    ok(g.content.includes('描述最后更新'), '3a board_get 打出「描述最后更新」')
    ok(g.content.includes('描述历史：5 版'), '3b board_get 打出历史条数', g.content.includes('描述历史'))
    const g2 = await api.executeTool('board_get', { cardId: 'legacy' }, ctx)
    ok(g2.content.includes('未知（老卡没有记录）'), '3c 老卡明确写「未知」，不拿 updatedAt 冒充')
  }

  /* ── 4. 缺口：描述落后 ── */
  {
    const gaps = api.recordGaps(api.getCard('lag'), NOW)
    ok(gaps.some((g) => g.kind === 'description-stale'), '4a 描述比留痕旧 → 报 description-stale', gaps.map((g) => g.kind))
    const fresh = api.recordGaps(api.getCard('fresh'), NOW)
    ok(!fresh.some((g) => g.kind === 'description-stale'), '4b 描述比留痕新 → 不报', fresh.map((g) => g.kind))
    const legacy = api.recordGaps(api.getCard('legacy'), NOW)
    ok(!legacy.some((g) => g.kind === 'description-stale'), '4c 老卡没时间戳 → 不报（不制造满屏假缺口）', legacy.map((g) => g.kind))
  }

  /* ── 5. 缺口：决策没落成功能点 ── */
  {
    const g = api.recordGaps(api.getCard('featgap'), NOW)
    ok(g.some((x) => x.kind === 'features-empty'), '5a 已确认决策 ≥1 且功能点空 → 报 features-empty', g.map((x) => x.kind))
    const p = api.recordGaps(api.getCard('proposed'), NOW)
    ok(!p.some((x) => x.kind === 'features-empty'), '5b 只有待确认决策 → 不报', p.map((x) => x.kind))
    const o = api.recordGaps(api.getCard('opentask'), NOW)
    ok(!o.some((x) => x.kind === 'features-empty'), '5c 有功能点 → 不报', o.map((x) => x.kind))
  }

  /* ── 6. 结项门：功能点未完成 ── */
  {
    const open = api.closeoutItemGaps(api.getCard('opentask'))
    ok(open.some((g) => g.key === 'feature-open'), '6a 还有 todo 功能点 → 结项被拦（feature-open）', open.map((g) => g.key))
    const done = api.closeoutItemGaps(api.getCard('doneall'))
    ok(!done.some((g) => g.key === 'feature-open'), '6b 全 done / dropped → 放行', done.map((g) => g.key))
    ok(done.length === 0 || done.every((g) => g.key !== 'feature-open'), '6c 放行时其它条件也不拦（这条卡夹具备齐）', done.map((g) => g.key))
  }

  /* ── 7. board_search 扩到留痕 ── */
  {
    const byMilestone = await api.executeTool('board_search', { query: '澄清对齐' }, ctx)
    const byCommit = await api.executeTool('board_search', { query: '收尾' }, ctx)
    const bySha = await api.executeTool('board_search', { query: 'fedcba98' }, ctx)
    const byFeature = await api.executeTool('board_search', { query: '决定不做' }, ctx)
    /* 断言「命中字段」这一栏，不能只判整段文本里有这几个字——卡标题 / 项目名里也会有。 */
    const hitIn = (content, field) =>
      content
        .split(/\r?\n/)
        .some((l) => l.includes('命中：') && l.includes(field))
    ok(hitIn(byMilestone.content, '里程碑'), '7a 里程碑文本能搜到（命中字段标「里程碑」）', String(byMilestone.content).slice(0, 160))
    ok(hitIn(byCommit.content, '提交'), '7b 提交信息能搜到', String(byCommit.content).slice(0, 160))
    ok(hitIn(bySha.content, '提交'), '7c 短 sha 能搜到', String(bySha.content).slice(0, 160))
    ok(hitIn(byFeature.content, '功能点'), '7d 功能点文本参与匹配', String(byFeature.content).slice(0, 160))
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

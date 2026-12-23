#!/usr/bin/env node
/**
 * 判据：#150 拆卡联动（归类状态派生 + 发版完整性 + 父子互锁）。
 *
 * 锁这些事（#150 的**集成 / 互锁**部分）：
 *   1. `computeReleaseSummary().incomplete`（集成：真 git 区间 + 真 board.json）：
 *      本次有提交 / 本次新建 / 有 doing 子卡的归类算「涉及」；涉及且有未结算（去掉搁置）工作项才进清单，
 *      列出 open 子卡与 delivered/dropped/shelved/stage；搁置单独计数、不阻塞；**已结项归类一律不进清单**；
 *      本次没碰任何归类 → 空数组；无项目 → 空数组；
 *   2. `setChildState` / `setChildShelved` / `assignChild`（互锁）：所属归类已结项 → 拒绝并提示先重开归类，
 *      内存与落盘数据都不变；归类没结项时照常成功（不误伤）。
 *
 * 分工说明：`categoryStatus` 纯函数的规则矩阵（空 / backlog / doing / done / closed / 搁置计数 / 与
 * `categoryProgress` 同口径 / 幂等）在 `check-113-release-summary.cjs` 数据层判据里全量验（C 组），
 * 本文件不再重复单测该纯函数——它在 `incomplete` 集成里被间接覆盖。两份判据去掉重复、各管一层。
 *
 * 反向注入（`--break=`，esbuild 只改内存源码）：
 *   - `no-closed-lock`：`closedParentReject` 恒返回 null → L1/L2/L3 变红；
 *   - `incomplete-all-cats`：`if (open.length === 0) continue` 改成 `if (false) continue` → R1/R2 变红；
 *   - `no-closed-cat-filter`：删掉 `collectIncomplete` 里「已结项归类跳过」那行
 *      （`if (isClosed(cat)) continue`）→ 已结项的 C5 漏进清单 → R2b 变红；
 *   - `group-completed`：`categoryProgress` 的 `delivered` 恒返回 0 → incomplete 计数断言 R3 变红；
 *   - `shelved-as-open`：`categoryStatus` 里 `if (k.shelvedAt)` 改成 `if (false)`（搁置不再单独计）→ R3 的 shelved 计数变红。
 *
 * 用法：`node .deva/qa/check-150-board-link.cjs`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stub-electron.cjs')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const DIST = path.join(QA, 'dist', '150-board-link')
const BUNDLE = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fails.push(name + (detail !== undefined ? '  → ' + JSON.stringify(detail) : ''))
    console.log(`  FAIL ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail) : ''}`)
  }
}
const eq = (name, a, e) => ok(JSON.stringify(a) === JSON.stringify(e), name, `实际=${JSON.stringify(a)} 期望=${JSON.stringify(e)}`)

const DAY = 24 * 3600
function git(cwd, args, dateSec) {
  const env = { ...process.env }
  if (dateSec) {
    const s = `@${dateSec} +0000`
    env.GIT_AUTHOR_DATE = s
    env.GIT_COMMITTER_DATE = s
  }
  return spawnSync('git', args, { cwd, encoding: 'utf8', env })
}
function commit(root, msg, file, dateSec) {
  const p = path.join(root, file)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, `// ${msg}\n`)
  git(root, ['add', '-A'])
  const r = git(root, ['commit', '-q', '-m', msg], dateSec)
  if (r.status !== 0) throw new Error('git commit 失败：' + (r.stderr || r.stdout))
}
function initRepo(root) {
  fs.mkdirSync(root, { recursive: true })
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'qa@example.test'])
  git(root, ['config', 'user.name', 'QA'])
  git(root, ['config', 'commit.gpgsign', 'false'])
}
const commitTimeMs = (root, ref) => Number(git(root, ['show', '-s', '--format=%ct', ref]).stdout.trim()) * 1000

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  fs.writeFileSync(
    entry,
    [
      `export { categoryStatus, categoryProgress } from ${JSON.stringify(path.join(SRC, 'shared/board-shared-logic.ts'))}`,
      `export { computeReleaseSummary } from ${JSON.stringify(path.join(SRC, 'main/services/release-summary.ts'))}`,
      `export { setChildState, setChildShelved, assignChild } from ${JSON.stringify(path.join(SRC, 'main/services/board-child.ts'))}`,
      `export { listCards } from ${JSON.stringify(path.join(SRC, 'main/services/board-store.ts'))}`,
      ''
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    const patch = (re, anchor, to, tag) => ({
      name: `break-${tag}`,
      setup(b) {
        b.onLoad({ filter: re }, (a) => {
          /* 路径用 `/` 归一（Windows 下 esbuild 给的是反斜杠）：过滤正则只含 `/`，与 `shared/`、
             `services/` 的前缀段对得上；同名的另一个文件（shared/release-summary.ts）不会误命中。 */
          const norm = a.path.replace(/\\/g, '/')
          if (!re.test(norm)) return undefined
          const src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (!src.includes(anchor)) throw new Error(`--break=${BREAK} 的锚点不在了：${anchor}`)
          return { contents: src.replace(anchor, to), loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
    if (BREAK === 'group-completed') {
      plugins.push(patch(/board-shared-logic\.ts$/, '  return { delivered, dropped, total: kids.length }\n}', '  return { delivered: 0, dropped, total: kids.length }\n}', 'completed'))
    } else if (BREAK === 'no-closed-lock') {
      /* #150 收尾：互锁谓词与文案已提到 `shared/board-gates.ts` 的 closedParentMessage，锚点跟着搬过去。 */
      plugins.push(
        patch(
          /shared.board-gates\.ts$/,
          '  if (!child.parentId || !parent || !isClosedCard(parent)) return null\n',
          '  return null\n  if (!child.parentId || !parent || !isClosedCard(parent)) return null\n',
          'lock'
        )
      )
    } else if (BREAK === 'incomplete-all-cats') {
      /* 把「没 open 就跳过」拆掉 → 已结项 / 全搁置 / backlog 的涉归类也会被列进清单（R1/R2 红）。 */
      plugins.push(patch(/services.release-summary\.ts$/, '    if (open.length === 0) continue\n', '    if (false) continue\n', 'allcats'))
    } else if (BREAK === 'no-closed-cat-filter') {
      /* 删掉「已结项归类跳过」那行 → 已结项 C5 会漏进清单（R2b 红）。锚点是实现里的真实过滤行。 */
      plugins.push(patch(/services.release-summary\.ts$/, '    if (isClosed(cat)) continue\n', '', 'closed-cat'))
    } else if (BREAK === 'shelved-as-open') {
      plugins.push(patch(/board-shared-logic\.ts$/, '    if (k.shelvedAt) {\n', '    if (false) {\n', 'shelved'))
    } else {
      throw new Error(`未知的 --break：${BREAK}`)
    }
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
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

/* ── 1. computeReleaseSummary().incomplete（categoryStatus 单测见 check-113）── */
const PROJECT = 'p-150-qa'
const CREATOR = { id: 'user', name: '用户' }

function card(over) {
  return {
    id: 'c_x',
    seq: 1,
    title: '卡',
    kind: 'req',
    cardType: 'item',
    projectId: PROJECT,
    column: 'building',
    draft: false,
    dragged: false,
    createdAt: 1,
    updatedAt: 1,
    comments: [],
    creator: CREATOR,
    ...over
  }
}

function plantBoard(projectRoot, cards) {
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'board.json'), JSON.stringify({
    version: 1,
    lastSeq: cards.reduce((m, c) => Math.max(m, c.seq), 0),
    projects: [{ id: PROJECT, name: 'QA', root: projectRoot, createdAt: 1, updatedAt: 1 }],
    cards
  }, null, 2))
}

async function checkIncomplete(B) {
  console.log('-- computeReleaseSummary().incomplete --')
  const root = path.join(process.env.DEVA_HOME, 'repo')
  initRepo(root)
  commit(root, 'chore: 初始', 'a.txt', 1000 * DAY)
  git(root, ['tag', 'v1.0.0'])
  const baseMs = commitTimeMs(root, 'v1.0.0')
  /* 本次发版：提交提到卡 #10（归类 C1 下的工作项）、#20（C2 下搁置的工作项）、#30（C3 下的工作项）、
     #50（**已结项归类 C5** 下、结项时漏结算的工作项）、#60（独立卡） */
  commit(root, 'feat(board): 手机端一 Deva-10 / m1', 'b.txt', 1001 * DAY)
  commit(root, 'fix(board): 独立修复 Deva-60 / fix', 'c.txt', 1002 * DAY)
  commit(root, 'fix(board): 搁置归类下的提交 Deva-20 / shelved item commit', 'c2.txt', 1002 * DAY)
  commit(root, 'feat(board): 归类下有提交 Deva-30 / c3', 'd.txt', 1003 * DAY)
  commit(root, 'fix(board): 已结项归类下的漏结算 Deva-50 / closed cat leftover', 'd2.txt', 1003 * DAY)
  commit(root, 'chore: 无关提交 / misc', 'e.txt', 1004 * DAY)

  const cat1 = card({ id: 'cat1', seq: 1, title: '手机端操作', cardType: 'category', column: 'building', createdAt: baseMs - 30 * DAY * 1000 })
  const c1 = [
    card({ id: 'k10', seq: 10, title: '工作项 10 未做', cardType: 'item', parentId: 'cat1', childOrder: 1, childState: 'pending', column: 'building', createdAt: baseMs - 20 * DAY * 1000 }),
    card({ id: 'k11', seq: 11, title: '工作项 11 已做', cardType: 'item', parentId: 'cat1', childOrder: 2, childState: 'done', column: 'building', createdAt: baseMs - 20 * DAY * 1000 }),
    card({ id: 'k12', seq: 12, title: '工作项 12 搁置', cardType: 'item', parentId: 'cat1', childOrder: 3, childState: 'pending', shelvedAt: baseMs - 1 * DAY, column: 'building', createdAt: baseMs - 20 * DAY * 1000 }),
    card({ id: 'k13', seq: 13, title: '工作项 13 取消', cardType: 'item', parentId: 'cat1', childOrder: 4, childState: 'dropped', column: 'building', createdAt: baseMs - 20 * DAY * 1000 }),
    card({ id: 'k14', seq: 14, title: '工作项 14 在做', cardType: 'item', parentId: 'cat1', childOrder: 5, childState: 'doing', column: 'building', createdAt: baseMs - 20 * DAY * 1000 })
  ]
  /* C2：有 doing 工作项，但本次没有任何提交 / 新建 → 仍算「涉及」；全搁置 → 没有 open，不进清单 */
  const cat2 = card({ id: 'cat2', seq: 2, title: '全搁置归类', cardType: 'category', column: 'building', createdAt: baseMs - 30 * DAY * 1000 })
  const c2 = [
    card({ id: 'k20', seq: 20, title: '搁置的活', cardType: 'item', parentId: 'cat2', childOrder: 1, childState: 'pending', shelvedAt: baseMs - 2 * DAY, column: 'clarify', createdAt: baseMs - 20 * DAY * 1000 }),
    card({ id: 'k21', seq: 21, title: '已完成的', cardType: 'item', parentId: 'cat2', childOrder: 2, childState: 'done', column: 'clarify', createdAt: baseMs - 20 * DAY * 1000 })
  ]
  /* C3：本次新建的归类（无提交，但本次新建）→ 涉及，下面有 pending → 进清单 */
  const cat3 = card({ id: 'cat3', seq: 3, title: '新归类', cardType: 'category', column: 'building', createdAt: baseMs + 5000 })
  const c3 = [card({ id: 'k30', seq: 30, title: '新归类下没做的', cardType: 'item', parentId: 'cat3', childOrder: 1, childState: 'pending', column: 'building', createdAt: baseMs + 5000 })]
  /* C4：全 pending 无活动，本次没碰 → 不是「涉及」，不进清单 */
  const cat4 = card({ id: 'cat4', seq: 4, title: '旧 backlog 归类', cardType: 'category', column: 'building', createdAt: baseMs - 30 * DAY * 1000 })
  const c4 = [card({ id: 'k40', seq: 40, title: '旧 backlog 工作项', cardType: 'item', parentId: 'cat4', childOrder: 1, childState: 'pending', column: 'clarify', createdAt: baseMs - 20 * DAY * 1000 })]
  /* C5：已结项归类，本次有它的提交、下面还有未结算 → 不进清单（已结项不在本检查里） */
  const cat5 = card({ id: 'cat5', seq: 5, title: '已结项的归类', cardType: 'category', column: 'building', closedAt: baseMs - 1 * DAY, createdAt: baseMs - 30 * DAY * 1000 })
  const c5 = [card({ id: 'k50', seq: 50, title: '结项时漏结算的', cardType: 'item', parentId: 'cat5', childOrder: 1, childState: 'pending', column: 'building', createdAt: baseMs - 20 * DAY * 1000 })]
  const solo = card({ id: 'solo60', seq: 60, title: '独立卡', column: 'building', createdAt: baseMs - 10 * DAY * 1000 })

  plantBoard(root, [cat1, ...c1, cat2, ...c2, cat3, ...c3, cat4, ...c4, cat5, ...c5, solo])

  const s = await B.computeReleaseSummary(root)
  const seqs = s.incomplete.map((x) => x.category.seq)
  eq('R1 涉及的归类按 seq 升序：C1（有提交）、C3（本次新建）', seqs, [1, 3])
  ok(!seqs.includes(4) && !seqs.includes(2),
    'R2a C4（旧 backlog 未涉及）不进清单；C2（全搁置、无可结算）不进清单', seqs)
  /* 关键真断言：C5 是**已结项归类**，本次有它的提交（Deva-50）、下面还有未结算工作项。
     实现必须按 closedAt 过滤掉它；漏过滤时 seqs 会含 5，这里就红。 */
  ok(!seqs.includes(5),
    'R2b C5（已结项归类，本次有提交且下面还有未结算）不进清单', seqs)

  const i1 = s.incomplete.find((x) => x.category.seq === 1)
  ok(i1.delivered === 1 && i1.dropped === 1 && i1.shelved === 1, 'R3 C1 计数：delivered=1 / dropped=1 / shelved=1', i1 && { d: i1.delivered, x: i1.dropped, sh: i1.shelved })
  eq('R4 C1 open 只列未结算未搁置（按 childOrder：10 pending、14 doing）', i1.open.map((x) => x.seq), [10, 14])
  eq('R5 C1 open 子卡带 parentSeq=1', i1.open.map((x) => x.parentSeq), [1, 1])
  eq('R6 C1 stage=in-progress（有 doing）', i1.stage, 'in-progress')
  ok(i1.category.cardId === 'cat1' && i1.category.kind === 'category' && i1.category.title === '手机端操作',
    'R7 C1 category 是归类 ref 且带 kind=category', i1.category)

  const i3 = s.incomplete.find((x) => x.category.seq === 3)
  eq('R8 C3（本次新建）进清单，open=[30]，stage=backlog', [i3.open.map((x) => x.seq), i3.stage], [[30], 'backlog'])

  /* 本次没碰任何归类：只做无关提交 */
  const root2 = path.join(process.env.DEVA_HOME, 'repo2')
  initRepo(root2)
  commit(root2, 'chore: 初始', 'a.txt', 1000 * DAY)
  git(root2, ['tag', 'v1.0.0'])
  commit(root2, 'chore: 无关提交 / misc', 'b.txt', 1001 * DAY)
  plantBoard(root2, [cat1, ...c1, cat2, ...c2, cat4, ...c4])
  const s2 = await B.computeReleaseSummary(root2)
  eq('R9 本次没碰任何归类（C2 的 doing 仍在）→ C2 有 doing 算涉及但其下没有 open，清单为空', s2.incomplete, [])
}

/* ── 3. 父子互锁（board-child.ts）─────────────────────────────────────────── */
function checkLock(B) {
  console.log('-- 父子互锁 --')
  const closedCat = card({ id: 'closed-cat', seq: 100, title: '已结项归类', cardType: 'category', column: 'building', closedAt: Date.now() - 1000 })
  const openCat = card({ id: 'open-cat', seq: 101, title: '进行中归类', cardType: 'category', column: 'building' })
  const kidInClosed = card({ id: 'kid-closed', seq: 102, title: '已结项归类下的工作项', cardType: 'item', parentId: 'closed-cat', childOrder: 1, childState: 'pending' })
  const kidInOpen = card({ id: 'kid-open', seq: 103, title: '进行中归类下的工作项', cardType: 'item', parentId: 'open-cat', childOrder: 1, childState: 'pending' })
  const loose = card({ id: 'loose', seq: 104, title: '散卡', cardType: 'item', column: 'clarify' })
  plantBoard(null, [closedCat, openCat, kidInClosed, kidInOpen, loose])

  const r1 = B.setChildState('kid-closed', 'doing')
  ok(r1.ok === false && /已结项/.test(r1.message) && /重开归类/.test(r1.message), 'L1 setChildState：归类已结项 → 拒绝', r1.message)
  ok(/#100/.test(String(r1.message)), 'L1b 拒绝文案点出归类卡号 #100', r1.message)
  eq('L1c 被拒后状态没改', B.listCards().find((c) => c.id === 'kid-closed').childState, 'pending')

  const r2 = B.setChildShelved('kid-closed', true)
  ok(r2.ok === false && /重开归类/.test(r2.message), 'L2 setChildShelved：归类已结项 → 拒绝', r2.message)
  ok(typeof B.listCards().find((c) => c.id === 'kid-closed').shelvedAt !== 'number', 'L2b 被拒后未搁置', B.listCards().find((c) => c.id === 'kid-closed').shelvedAt)

  const r3 = B.assignChild('kid-closed', null)
  ok(r3.ok === false && /重开归类/.test(r3.message), 'L3 assignChild 移出：归类已结项 → 拒绝', r3.message)
  ok(B.listCards().find((c) => c.id === 'kid-closed').parentId === 'closed-cat', 'L3c 移出被拒后 parentId 没变')
  const r4 = B.assignChild('kid-closed', 'open-cat')
  ok(r4.ok === false && /重开归类/.test(r4.message), 'L3b assignChild 改挂：归类已结项 → 拒绝', r4.message)
  ok(B.listCards().find((c) => c.id === 'kid-closed').parentId === 'closed-cat', 'L3d 改挂被拒后 parentId 没变')
  /* 同归类再 assign 一次也算「改挂」动作，同样应被已结项拦下（对齐 check-113 原 L9）。 */
  const r4c = B.assignChild('kid-closed', 'closed-cat')
  ok(r4c.ok === false && /重开归类/.test(r4c.message), 'L3e assignChild 同归类：已结项 → 拒绝', r4c.message)
  /* 落盘校验：两次被拒的写操作不能污染 board.json（对齐 check-113 原 L10）。 */
  const diskNow = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
  const dk = (diskNow.cards || []).find((c) => c.id === 'kid-closed') || {}
  eq('L5 被拒写入未落盘（closed 子卡状态/搁置/归属都不变）',
    [dk.childState, typeof dk.shelvedAt === 'number' ? 'shelved' : '', dk.parentId], ['pending', '', 'closed-cat'])

  const r5 = B.setChildState('kid-open', 'doing')
  ok(r5.ok === true, 'L4 归类没结项：setChildState 照常成功（不误伤）', r5.message)
  const r6 = B.setChildShelved('kid-open', true)
  ok(r6.ok === true, 'L4b 归类没结项：setChildShelved 照常成功', r6.message)
  const r7 = B.assignChild('kid-open', 'open-cat')
  ok(r7.ok === true, 'L4c 归类没结项：assignChild 同归类照常成功', r7.message)
}

async function main() {
  const bundle = await buildBundle()
  const home = process.env.QA_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'deva-150-'))
  fs.mkdirSync(home, { recursive: true })
  process.env.DEVA_HOME = home
  const B = require(bundle)
  try {
    await checkIncomplete(B)
    /* 互锁场景换一份 board.json：board-store 只读一次盘（同一进程内换夹具要重新起进程） */
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-150-lock-'))
    const child = spawnSync(process.execPath, [__filename, '--lock-part', '--bundle=' + bundle], {
      env: { ...process.env, DEVA_HOME: home2, QA_LOCK: '1' },
      encoding: 'utf8'
    })
    process.stdout.write(child.stdout || '')
    process.stderr.write(child.stderr || '')
    for (const l of String(child.stdout || '').split('\n')) {
      if (l.startsWith('  PASS ')) pass++
      if (l.startsWith('  FAIL ')) fails.push(l.trim())
    }
    if (child.status !== 0 && !String(child.stdout || '').includes('  FAIL ')) {
      console.error('互锁子进程异常退出：', child.status)
      process.exit(1)
    }
    /* 空项目：另起一个进程（board-store 只读一次盘），DEVA_HOME 里没有 board.json / 没有项目 */
    const home3 = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-150-empty-'))
    const child3 = spawnSync(process.execPath, [__filename, '--empty-part', '--bundle=' + bundle], {
      env: { ...process.env, DEVA_HOME: home3 },
      encoding: 'utf8'
    })
    process.stdout.write(child3.stdout || '')
    process.stderr.write(child3.stderr || '')
    for (const l of String(child3.stdout || '').split('\n')) {
      if (l.startsWith('  PASS ')) pass++
      if (l.startsWith('  FAIL ')) fails.push(l.trim())
    }
    if (child3.status !== 0 && !String(child3.stdout || '').includes('  FAIL ')) {
      console.error('空项目子进程异常退出：', child3.status)
      process.exit(1)
    }
  } finally {
    if (!process.env.QA_HOME) {
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) fails.forEach((f) => console.log('  红：' + f))
  process.exit(fails.length ? 1 : 0)
}

if (process.argv.includes('--lock-part')) {
  const b = (process.argv.find((a) => a.startsWith('--bundle=')) || '').slice('--bundle='.length)
  checkLock(require(b))
  process.exit(fails.length ? 1 : 0)
} else if (process.argv.includes('--empty-part')) {
  const b = (process.argv.find((a) => a.startsWith('--bundle=')) || '').slice('--bundle='.length)
  console.log('-- 无项目 --')
  require(b)
    .computeReleaseSummary(undefined)
    .then((s) => {
      ok(Array.isArray(s.incomplete) && s.incomplete.length === 0, 'R10 无项目（空壳）→ incomplete=[]', s.incomplete)
      process.exit(fails.length ? 1 : 0)
    })
} else {
  main().catch((e) => {
    console.error(e && e.stack ? e.stack : e)
    process.exit(1)
  })
}

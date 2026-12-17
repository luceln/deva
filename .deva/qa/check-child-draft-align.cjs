/**
 * 判据：**载入期不再自动把「归类正式、工作项草稿」的工作项转正**（`alignChildDraft` 已废止）。
 *
 * 被测行为（见 `board-store.ts` 的 `ensureLoaded` 与「已废止」那段说明）：用户 2026-12-17 拍板
 * 「工作项恒草稿、人确认才成立」后，载入期那条自动对齐必须不存在——否则 AI 刚建、还没被人确认的
 * 草稿工作项会在下次启动时被悄悄转正，直接绕开确认门。
 *
 * 断言：
 *  1. 父正式 + 子草稿 → **载入后工作项仍是草稿**，且**不写盘**（幂等）；
 *  2. 父草稿 + 子草稿 → 不动、不写盘；
 *  3. 顶层草稿 → 不动、不写盘；
 *  4. 悬空 parentId → 不臆断、不写盘；
 *  5. 反向注入：把旧的自动对齐加回 `board-store.ts`（`--break=align`），判据 1 必须变红。
 *
 * 做法：真跑主进程的 `board-store`（esbuild bundle + electron 桩），每个场景一份临时 DEVA_HOME
 * （**绝不碰真实 ~/.deva-plus**）。`ensureLoaded` 每进程只跑一次，所以每个场景/每次载入都开独立
 * 子进程。写盘与否用**文件 mtime** 判：载入前把 board.json 的 mtime 固定到很久以前，载入后
 * 若 mtime 变新 = 写过了；不变 = 没写。
 *
 * 用法：`node .deva/qa/check-child-draft-align.cjs`（退出码 0 = 全过）
 *       `node .deva/qa/check-child-draft-align.cjs --break=align`（注入旧行为，判据 1 应变红）
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'child-draft-align')
const OLD = new Date('2000-01-01T00:00:00Z').getTime()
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

/** 旧实现原文：只被 `--break=align` 用来证明判据能抓住「自动转正」。 */
const OLD_ALIGN = `
function alignChildDraft(): void {
  let changed = false
  for (const c of cache.values()) {
    if (!c.parentId) continue
    if (c.draft !== true) continue
    const parent = cache.get(c.parentId)
    if (!parent) continue
    if (parent.draft === true) continue
    c.draft = false
    changed = true
  }
  if (changed) persist()
}
`

async function buildBundle() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  const J = (p) => JSON.stringify(path.join(SRC, 'main/services', p))
  fs.writeFileSync(entry, `export { ensureLoaded, listCards, boardFile } from ${J('board-store.ts')}\n`)
  const out = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  const plugins = []
  if (BREAK === 'align') {
    plugins.push({
      name: 'break-align-child-draft',
      setup(b) {
        b.onLoad({ filter: /board-store\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          const anchor = '    // 载入期不再把'
          if (!src.includes(anchor)) throw new Error('注入锚点「载入期不再把」找不到')
          src = src.replace(anchor, `    alignChildDraft()\n${anchor}`)
          src += OLD_ALIGN
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  } else if (BREAK) {
    throw new Error(`未知的 --break：${BREAK}（只有 align）`)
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

/** 在独立子进程里跑一次 ensureLoaded，回传内存态与磁盘态。 */
function loadOnce(bundle, home) {
  const code = `
const api = require(${JSON.stringify(bundle)})
api.ensureLoaded()
const cards = api.listCards().map((c) => ({ id: c.id, parentId: c.parentId ?? null, draft: c.draft }))
const raw = JSON.parse(require('fs').readFileSync(api.boardFile(), 'utf8'))
const onDisk = Object.fromEntries(raw.cards.map((c) => [c.id, c.draft]))
process.stdout.write('@@' + JSON.stringify({ cards, onDisk }))
`
  const env = { ...process.env, DEVA_HOME: home, TEST_HOME: home, TEST_APPDATA: path.join(home, 'appdata'), TEST_APP_PATH: REPO }
  const out = cp.execFileSync(process.execPath, ['-e', code], { env, encoding: 'utf8' })
  const at = out.indexOf('@@')
  return JSON.parse(out.slice(at + 2))
}

/** 建一份临时 home + 写入给定卡数组。返回 home 与 board.json 路径。 */
function makeHome(tag, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `deva-child-draft-${tag}-`))
  const file = path.join(home, 'board.json')
  const lastSeq = cards.reduce((m, c) => Math.max(m, c.seq || 0), 0)
  fs.writeFileSync(file, JSON.stringify({ version: 1, lastSeq, cards }, null, 2))
  fs.utimesSync(file, new Date(OLD), new Date(OLD))
  return { home, file }
}

function mtime(file) {
  return fs.statSync(file).mtimeMs
}

async function main() {
  const bundle = await buildBundle()
  if (BREAK) console.log(`（注入模式：--break=${BREAK}）\n`)

  // ── 判据 1：父正式 + 子草稿 → 工作项**保持草稿**，且不写盘 ──
  {
    const { home, file } = makeHome('s1', [
      { id: 'p1', seq: 1, title: 'P', draft: false },
      { id: 'c1', seq: 2, title: 'C', parentId: 'p1', draft: true }
    ])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    const c1 = r.cards.find((c) => c.id === 'c1')
    ok(c1 && c1.draft === true, '判据1a：父正式 + 子草稿 → 工作项仍是草稿（不再自动转正）', c1)
    ok(r.onDisk.c1 === true, '判据1b：落盘后工作项仍 draft=true', r.onDisk)
    ok(mtime(file) === before, '判据1c：没有任何变化 → 不写盘（mtime 不变）', { before, after: mtime(file) })

    // ── 判据 1d：连续载入两次结果一致、都不写盘 ──
    fs.utimesSync(file, new Date(OLD), new Date(OLD))
    const before2 = mtime(file)
    const r2 = loadOnce(bundle, home)
    ok(r2.cards.find((c) => c.id === 'c1')?.draft === true, '判据1d：第二次载入工作项仍是草稿', r2.cards)
    ok(mtime(file) === before2, '判据1e：第二次载入也不写盘', { before2, after: mtime(file) })
  }

  // ── 判据 2：父草稿 + 子草稿 → 都不动、不写盘 ──
  {
    const { home, file } = makeHome('s2', [
      { id: 'p2', seq: 1, title: 'P', draft: true },
      { id: 'c2', seq: 2, title: 'C', parentId: 'p2', draft: true }
    ])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 'c2').draft === true, '判据2a：父草稿 → 工作项保持草稿', r.cards)
    ok(r.cards.find((c) => c.id === 'p2').draft === true, '判据2b：归类仍草稿')
    ok(mtime(file) === before, '判据2c：无变化 → 不写盘', { before, after: mtime(file) })
  }

  // ── 判据 3：顶层草稿 → 不动、不写盘 ──
  {
    const { home, file } = makeHome('s3', [{ id: 't1', seq: 1, title: 'T', draft: true }])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 't1').draft === true, '判据3a：顶层卡保持草稿', r.cards)
    ok(mtime(file) === before, '判据3b：无变化 → 不写盘', { before, after: mtime(file) })
  }

  // ── 判据 4：悬空 parentId → 不臆断、不写盘 ──
  {
    const { home, file } = makeHome('s5', [{ id: 'c9', seq: 1, title: 'C', parentId: 'ghost', draft: true }])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 'c9').draft === true, '判据4a：悬空 parentId 工作项不动', r.cards)
    ok(mtime(file) === before, '判据4b：悬空 parentId 不写盘', { before, after: mtime(file) })
  }

  // ── 判据 5：存量里「父正式 + 子草稿」的卡不会被改写（老数据不动）──
  {
    const { home, file } = makeHome('s6', [
      { id: 'p3', seq: 3, title: 'P', draft: false },
      { id: 'c3', seq: 4, title: 'C', parentId: 'p3', draft: true, childState: 'pending' },
      { id: 'c4', seq: 5, title: 'C2', parentId: 'p3', draft: false, childState: 'done' }
    ])
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 'c3').draft === true, '判据5a：存量草稿工作项保持草稿', r.cards)
    ok(r.cards.find((c) => c.id === 'c4').draft === false, '判据5b：存量正式工作项保持正式', r.cards)
    ok(r.onDisk.c3 === true && r.onDisk.c4 === false, '判据5c：磁盘上两种状态都没被改写', r.onDisk)
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    fails.forEach((f) => console.log(`  红：${f}`))
    process.exit(1)
  }
}

main()

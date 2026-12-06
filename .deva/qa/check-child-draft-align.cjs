/**
 * 判据：`board-store.ts` 载入期「子卡草稿跟随父卡」的存量对齐。
 *
 * 被测行为（见 board-store.ts 的 `alignChildDraft`）：读 board.json 之后，凡有 `parentId`
 * 且父卡 `draft !== true` 的子卡，把自身 `draft` 清成 false；父卡仍草稿 / 顶层卡不动；只在真有
 * 变化时写盘（幂等，第二次载入不再写）。
 *
 * 做法：真跑主进程的 `board-store`（esbuild bundle + electron 桩），每个场景一份临时 DEVA_HOME
 * （**绝不碰真实 ~/.deva-plus**）。`ensureLoaded` 每进程只跑一次，所以每个场景/每次载入都开独立
 * 子进程。写盘与否用**文件 mtime** 判：载入前把 board.json 的 mtime 固定到很久以前，载入后
 * 若 mtime 变新 = 写过了；不变 = 没写。
 *
 * 用法：`node .deva/qa/check-child-draft-align.cjs`（退出码 0 = 全过）。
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

function buildBundle() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  const J = (p) => JSON.stringify(path.join(SRC, 'main/services', p))
  fs.writeFileSync(entry, `export { ensureLoaded, listCards, boardFile } from ${J('board-store.ts')}\n`)
  const out = path.join(DIST, 'bundle.cjs')
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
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

function main() {
  const bundle = buildBundle()

  // ── 判据 1：父正式 + 子草稿 → 子 draft=false，且确实写盘 ──
  {
    const { home, file } = makeHome('s1', [
      { id: 'p1', seq: 1, title: 'P', draft: false },
      { id: 'c1', seq: 2, title: 'C', parentId: 'p1', draft: true }
    ])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    const c1 = r.cards.find((c) => c.id === 'c1')
    ok(c1 && c1.draft === false, '判据1a：父正式+子草稿 → 子卡内存 draft=false', c1)
    ok(r.onDisk.c1 === false, '判据1b：落盘后子卡 draft=false', r.onDisk)
    ok(mtime(file) > before + 1000, '判据1c：确有变化 → 写了盘（mtime 变新）', { before, after: mtime(file) })

    // ── 判据 4：连续载入两次一致、第二次不再写盘 ──
    fs.utimesSync(file, new Date(OLD), new Date(OLD))
    const before2 = mtime(file)
    const r2 = loadOnce(bundle, home)
    const c1b = r2.cards.find((c) => c.id === 'c1')
    ok(c1b && c1b.draft === false, '判据4a：第二次载入结果一致（子卡仍 false）', c1b)
    ok(mtime(file) === before2, '判据4b：第二次载入无变化 → 不再写盘（mtime 不变）', { before2, after: mtime(file) })
  }

  // ── 判据 2：父草稿 + 子草稿 → 都不动、不写盘 ──
  {
    const { home, file } = makeHome('s2', [
      { id: 'p2', seq: 1, title: 'P', draft: true },
      { id: 'c2', seq: 2, title: 'C', parentId: 'p2', draft: true }
    ])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 'c2').draft === true, '判据2a：父草稿 → 子卡保持草稿', r.cards)
    ok(r.cards.find((c) => c.id === 'p2').draft === true, '判据2b：父卡仍草稿')
    ok(mtime(file) === before, '判据2c：无变化 → 不写盘', { before, after: mtime(file) })
  }

  // ── 判据 3：顶层草稿 → 不动、不写盘 ──
  {
    const { home, file } = makeHome('s3', [{ id: 't1', seq: 1, title: 'T', draft: true }])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 't1').draft === true, '判据3a：顶层卡保持草稿（恒草稿规则不动）', r.cards)
    ok(mtime(file) === before, '判据3b：无变化 → 不写盘', { before, after: mtime(file) })
  }

  // ── bonus：悬空 parentId → 不臆断、不写盘 ──
  {
    const { home, file } = makeHome('s5', [{ id: 'c9', seq: 1, title: 'C', parentId: 'ghost', draft: true }])
    const before = mtime(file)
    const r = loadOnce(bundle, home)
    ok(r.cards.find((c) => c.id === 'c9').draft === true, 'bonus：悬空 parentId 子卡不动', r.cards)
    ok(mtime(file) === before, 'bonus：悬空 parentId 不写盘', { before, after: mtime(file) })
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    fails.forEach((f) => console.log(`  红：${f}`))
    process.exit(1)
  }
}

main()
#!/usr/bin/env node
/**
 * 判据：#85 看板落盘不被多写方静默覆盖。
 *
 * 锁的事：`board-store.ts` 只在启动时读一次盘，之后每次 `persist()` 拿内存整份覆盖 board.json。
 * 运行期间别的进程（另一个实例 / 成员脚本 / 外部 node 进程）写进盘上的内容，会在本进程下一次写盘时
 * 被静默抹掉（2026-12-17 真的丢过 9 条验收与 2 张迁移卡）。本判据锁三件事：
 *
 *   1. **写前比对 + 卡级三方合并**：盘上被外部改过时，`persist()` 把外部改动并进来再写——
 *      我们改的卡、外部改的卡、外部新增的卡（含验收）、外部删的卡、项目、`lastSeq` 都各验一条；
 *   2. **合不了就拒写**（fail-closed）：同一张卡两边都改且不一样、一边删一边改、盘上文件读不出来、
 *      被外部删除 → `persist()` 返回 false，盘上那份原样保留（逐字节没动）；
 *   3. **备份轮转**：写盘前留一份盘上原文的备份（`board.json.bak-*`），只留最近 N 份，
 *      最新那份就是上一次落盘的内容（可回退）。
 *
 * 反向注入（`--break=`，用 esbuild onLoad 改 board-store.ts 源码）：
 *   - `no-conflict-check`：跳过写前指纹比对（永远当作盘上没变）→ E3/E4/E5 红（外部改动被抹掉）；
 *   - `conflict-take-memory`：同卡冲突时不拒写、拿内存覆盖 → C1/C2 红；
 *   - `no-backup`：不备份 → BK 系列红。
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME：board-store 的 `loaded` / 基线是进程级懒加载，同进程换盘不可靠。
 *
 * 用法：`node .deva/qa/check-board-store-conflict.cjs`（退出码 0 = 全过）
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
const { CHAT_STORE_STUB } = require('./lib/updater-harness.cjs')
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'board-store-conflict')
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

const boardFile = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardFile(), 'utf8'))
const writeBoard = (b) => fs.writeFileSync(boardFile(), JSON.stringify(b, null, 2))
const rawBoard = () => fs.readFileSync(boardFile(), 'utf8')

const mkCard = (o) => ({
  id: o.id,
  seq: o.seq ?? 1,
  title: o.title ?? '卡',
  kind: 'req',
  column: o.column ?? 'clarify',
  draft: false,
  dragged: false,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000,
  comments: [],
  decisions: [],
  claims: [],
  ...(o.extra || {})
})

/** 外部写方（另一个进程）的典型动作：读盘 → 改 → 写回。 */
function externalEdit(fn) {
  const b = readBoard()
  fn(b)
  writeBoard(b)
}

const VER = (id) => ({ id, title: '验收 ' + id, category: 'positive', result: 'pass', createdAt: 1700000000001 })

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-store'))}\nexport { transaction } from ${JSON.stringify(path.join(SRC_MAIN, 'board-tx'))}\n`
  )
  /* 判据不碰会话：`./chat-store` 换成空桩，免得把会话那一整串模块拖进来。 */
  const chatStub = path.join(BUNDLE_DIR, 'chat-store-stub.ts')
  fs.writeFileSync(chatStub, CHAT_STORE_STUB)
  const plugins = [
    {
      name: 'stub-chat-store',
      setup(b) {
        b.onResolve({ filter: /^\.\/chat-store$/ }, (args) => {
          if (/board-store\.ts$/.test(args.importer)) return { path: chatStub }
          return null
        })
      }
    }
  ]
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /board-(store|merge)\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（${path.basename(a.path)}）：${from}`)
            src = src.replace(from, to)
          }
          /* #85 的写前比对 / 合并逻辑在 `board-merge.ts`，写盘调用在 `board-store.ts`：按文件分别改。 */
          const isMerge = path.basename(a.path) === 'board-merge.ts'
          if (BREAK === 'no-conflict-check') {
            if (isMerge) must('if (fp === this.fingerprint) return { ok: true, diskText, lastSeq: mem.lastSeq }', 'if (fp === this.fingerprint || true) return { ok: true, diskText, lastSeq: mem.lastSeq }')
          } else if (BREAK === 'conflict-take-memory') {
            if (isMerge) must('    } else {\n      conflicts.push(id)\n    }', '    } else {\n      if (mCard !== undefined) out.set(id, mCard)\n    }')
          } else if (BREAK === 'no-backup') {
            if (!isMerge) must('    backupBoardBeforeWrite(boardFile(), sync.diskText, BOARD_BACKUP_KEEP)', '    void sync.diskText')
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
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
    outfile: BUNDLE,
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

function runScenario(scen) {
  const B = require(BUNDLE)
  const { ensureLoaded, persist, getCard, nextSeq, projectCache } = B

  if (scen === 'single-writer') {
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'A' })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    eq('W1 单写方照旧写盘成功', persist(), true)
    const d = readBoard()
    eq('W2 盘上是我们的改动', d.cards.find((c) => c.id === 'a').title, 'A-ours')
    eq('W3 revision 照旧 +1', d.cards.find((c) => c.id === 'a').revision, 1)
    return
  }

  if (scen === 'external-other-card') {
    /* 今天丢数据的场景：外部进程写了几条验收 + 新卡，本进程同时在改另一张卡 */
    writeBoard({
      version: 1,
      lastSeq: 2,
      cards: [mkCard({ id: 'a', seq: 1, title: 'A' }), mkCard({ id: 'b', seq: 2, title: 'B' })]
    })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    externalEdit((b) => {
      b.cards.find((c) => c.id === 'b').title = 'B-ext'
      b.cards.push(mkCard({ id: 'c', seq: 3, title: 'C-ext', extra: { verifications: [VER('v1'), VER('v2')] } }))
      b.lastSeq = 3
    })
    eq('E1 外部写入后本进程 persist 成功（走合并）', persist(), true)
    const d = readBoard()
    eq('E2 我们改的卡落盘（a.title）', d.cards.find((c) => c.id === 'a').title, 'A-ours')
    eq('E3 外部改的卡没被抹掉（b.title）', d.cards.find((c) => c.id === 'b').title, 'B-ext')
    eq('E4 外部新增的卡没被抹掉（c 在盘上）', !!d.cards.find((c) => c.id === 'c'), true)
    eq('E5 外部写在 c 上的两条验收没被抹掉', (d.cards.find((c) => c.id === 'c').verifications || []).length, 2)
    eq('E6 盘上 lastSeq 取两边最大（3）', d.lastSeq, 3)
    return
  }

  if (scen === 'external-delete-unmodified') {
    /* 我们没碰的卡被外部删了 → 跟着盘上删，不算冲突 */
    writeBoard({ version: 1, lastSeq: 2, cards: [mkCard({ id: 'a', seq: 1 }), mkCard({ id: 'b', seq: 2 })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    externalEdit((b) => {
      b.cards = b.cards.filter((c) => c.id !== 'b')
    })
    eq('D1 外部删了我们没碰的卡 → 合并成功', persist(), true)
    const d = readBoard()
    eq('D2 我们改的 a 仍在盘上', d.cards.find((c) => c.id === 'a').title, 'A-ours')
    eq('D3 外部删掉的 b 不在盘上（不复活）', !!d.cards.find((c) => c.id === 'b'), false)
    return
  }

  if (scen === 'delete-conflict') {
    /* 一边删、一边改同一张卡 → 合不了，拒写并保留盘上那份 */
    writeBoard({ version: 1, lastSeq: 2, cards: [mkCard({ id: 'a', seq: 1 }), mkCard({ id: 'b', seq: 2 })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    externalEdit((b) => {
      b.cards = b.cards.filter((c) => c.id !== 'a')
    })
    const before = rawBoard()
    eq('X1 一边删一边改同一张卡 → 拒写（false）', persist(), false)
    eq('X2 盘上那份原样保留（逐字节没动）', rawBoard() === before, true)
    eq('X3 盘上仍是外部删掉 a 之后的状态', !!readBoard().cards.find((c) => c.id === 'a'), false)
    eq('X4 内存里我们的改动还在（不被回滚）', getCard('a').title, 'A-ours')
    return
  }

  if (scen === 'same-card-conflict') {
    /* 两边都改了同一张卡且不一样 → 拒写，盘上留外部的版本 */
    writeBoard({ version: 1, lastSeq: 2, cards: [mkCard({ id: 'a', seq: 1, title: 'A' }), mkCard({ id: 'b', seq: 2, title: 'B' })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    externalEdit((b) => {
      b.cards.find((c) => c.id === 'a').title = 'A-ext'
    })
    const before = rawBoard()
    eq('C1 同卡双改（不同值）→ 拒写（false）', persist(), false)
    eq('C2 盘上那份原样保留（逐字节没动，仍是 A-ext）', rawBoard() === before && readBoard().cards.find((c) => c.id === 'a').title === 'A-ext', true)
    eq('C3 内存里仍是我们的版本（不静默丢弃）', getCard('a').title, 'A-ours')
    return
  }

  if (scen === 'converge') {
    /* 两边改成同一个值 → 收敛，照常写盘 */
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'A' })] })
    ensureLoaded()
    getCard('a').title = 'A-same'
    externalEdit((b) => {
      b.cards.find((c) => c.id === 'a').title = 'A-same'
    })
    eq('V1 两边改成同一个值 → 合得上，写盘成功', persist(), true)
    eq('V2 盘上是那个共同值', readBoard().cards.find((c) => c.id === 'a').title, 'A-same')
    return
  }

  if (scen === 'lastseq-max') {
    /* 外部新建的卡已用掉更大的号 → 我们这边的 lastSeq 要取两边最大，不能撞号 */
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1 })] })
    ensureLoaded()
    const mine = nextSeq()
    B.cache.set('mine', mkCard({ id: 'mine', seq: mine, title: '我们新建的' }))
    externalEdit((b) => {
      b.cards.push(mkCard({ id: 'z', seq: 50, title: '外部新建的' }))
      b.lastSeq = 50
    })
    eq('L1 合并成功', persist(), true)
    const d = readBoard()
    eq('L2 盘上 lastSeq 取两边最大（50）', d.lastSeq, 50)
    eq('L3 我们的新卡在盘上（seq=2）', d.cards.find((c) => c.id === 'mine').seq, 2)
    eq('L4 外部的新卡在盘上（seq=50）', d.cards.find((c) => c.id === 'z').seq, 50)
    eq('L5 下一张新卡从 51 发号（不撞 50）', nextSeq(), 51)
    return
  }

  if (scen === 'external-corrupt') {
    /* 盘上被外部写成坏 JSON → 拒写、盘上那份原样保留（不拿内存覆盖坏文件现场） */
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1 })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    fs.writeFileSync(boardFile(), '{ 这不是 JSON', 'utf8')
    eq('K1 盘上文件读不出来 → 拒写（false）', persist(), false)
    eq('K2 盘上那份原样保留', rawBoard(), '{ 这不是 JSON')
    return
  }

  if (scen === 'external-file-deleted') {
    /* 盘上文件被外部删了（本进程之前读到过）→ 拒写，不凭空重建 */
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1 })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    fs.unlinkSync(boardFile())
    eq('F1 盘上文件被删 → 拒写（false）', persist(), false)
    eq('F2 文件没有被凭空重建', fs.existsSync(boardFile()), false)
    return
  }

  if (scen === 'projects-merge') {
    /* 项目列表同样三方合并：我们改 p1，外部新增 p2 */
    writeBoard({
      version: 1,
      lastSeq: 1,
      cards: [mkCard({ id: 'a', seq: 1, extra: { projectId: 'p1' } })],
      projects: [{ id: 'p1', name: 'P1', root: null, createdAt: 1, updatedAt: 1 }]
    })
    ensureLoaded()
    projectCache.get('p1').name = 'P1-ours'
    externalEdit((b) => {
      b.projects.push({ id: 'p2', name: 'P2-ext', root: null, createdAt: 2, updatedAt: 2 })
    })
    eq('P1 项目合并成功', persist(), true)
    const d = readBoard()
    eq('P2 我们改的项目名落盘', d.projects.find((p) => p.id === 'p1').name, 'P1-ours')
    eq('P3 外部新增的项目没被抹掉', !!d.projects.find((p) => p.id === 'p2'), true)
    return
  }

  if (scen === 'backup-rotation') {
    /* 写盘前留备份，只留最近 10 份；最新那份是上一次落盘的内容（可回退） */
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'T0' })] })
    ensureLoaded()
    for (let i = 1; i <= 14; i++) {
      getCard('a').title = 'T' + i
      if (!persist()) throw new Error('第 ' + i + ' 次写盘失败')
    }
    const dir = process.env.DEVA_HOME
    const baks = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('board.json.bak-') && !f.endsWith('.tmp'))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((x, y) => x.m - y.m || x.f.localeCompare(y.f))
    eq('BK1 备份轮转只留最近 10 份', baks.length, 10)
    const newest = JSON.parse(fs.readFileSync(path.join(dir, baks[baks.length - 1].f), 'utf8'))
    eq('BK2 最新备份是上一次落盘的内容（T13）', newest.cards.find((c) => c.id === 'a').title, 'T13')
    const oldest = JSON.parse(fs.readFileSync(path.join(dir, baks[0].f), 'utf8'))
    eq('BK3 最旧的留存备份是更早的内容（T4），能从它回退', oldest.cards.find((c) => c.id === 'a').title, 'T4')
    return
  }

  if (scen === 'no-backup-first-write') {
    /* 首次建文件（盘上原本没有）不产生空备份 */
    ensureLoaded()
    B.cache.set('a', mkCard({ id: 'a', seq: 1, title: 'A' }))
    eq('N1 首次写盘成功', persist(), true)
    const baks = fs.readdirSync(process.env.DEVA_HOME).filter((f) => f.startsWith('board.json.bak-'))
    eq('N2 盘上原本没有文件 → 不留备份', baks.length, 0)
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = [
  'single-writer',
  'external-other-card',
  'external-delete-unmodified',
  'delete-conflict',
  'same-card-conflict',
  'converge',
  'lastseq-max',
  'external-corrupt',
  'external-file-deleted',
  'projects-merge',
  'backup-rotation',
  'no-backup-first-write'
]

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      runScenario(MODE.slice('--scenario='.length))
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-bsc-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app')
    }
    if (BREAK) env.QA_BREAK = BREAK
    for (const k of ['TEST_HOME', 'TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(26)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

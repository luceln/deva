#!/usr/bin/env node
/**
 * 判据：#152 看板写盘失败状态 + 「重新载入看板」出口。
 *
 * 锁的事：
 *  1. 外部写入冲突（同卡两边都改 / 项目冲突 / 盘上被删）后 `persist()` 拒写，且失败状态记成
 *     `kind: 'conflict'`，message 说清「检测到外部写入与本次改动冲突」并点出是哪张卡、指出
 *     「重新载入看板」这条恢复办法；写入口的 `write-failed` 文案（`writeFailedText`）也带同一份原因；
 *  2. `reloadBoardFromDisk()` 之后（内存以盘上为准、失败状态清空、同步基线按盘上重设）能正常写盘；
 *  3. 在盘上由外部删掉文件的情况下重载，也能重新写盘（验证重载后基线重建，不是沿用旧指纹）；
 *  4. IO 失败（盘上 board.json 读不出来）记成 `kind: 'io'`，不被误报为冲突；
 *  5. 文件坏 JSON 时重载走 `quarantineCorruptBoard` 语义：原文件改名保留、如实回 `ok:false`、
 *     失败状态为 `load-failed`、写盘仍被守卫拦住；文件已不在后再重载能以空看板重新开始；
 *  6. 写盘成功会清掉失败状态；
 *  7. 状态变化会通知订阅方（`onWriteFailureChanged`：冲突→'conflict'，重载成功→null），
 *     重载会广播看板变更（`onBoardChanged`）。
 *
 * 反向注入（`--break=`，用 esbuild onLoad 改源码；每个变体都要让对应断言变红）：
 *   - `conflict-as-io`：把 board-merge 里冲突分支的 `kind: 'conflict'` 改成 `'io'`
 *     → conflict-state / conflict-reload 的 kind 与文案断言红；
 *   - `no-reload-reset`：重载时不复位 `loaded`（重载不重读盘，内存被清成空看板）→ conflict-reload 红；
 *   - `no-baseline-reset`：重载时不清 `diskBaseline`（盘上文件被删后重载，旧指纹还在 → 下次写盘仍被拒）
 *     → reload-deleted 红；
 *   - `state-not-cleared`：重载成功不清写盘失败状态 → conflict-reload 的 R2/R3 红。
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME：board-store 的 `loaded` / 基线是进程级状态，同进程换盘不可靠。
 *
 * 用法：`node .deva/qa/check-board-write-failure.cjs`（退出码 0 = 全过）
 *       `node .deva/qa/check-board-write-failure.cjs --break=conflict-as-io`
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
const BUNDLE_DIR = path.join(QA, 'dist', 'board-write-failure')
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

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-store'))}`,
      `export { onWriteFailureChanged, setWriteFailure } from ${JSON.stringify(path.join(SRC_MAIN, 'board-write-state'))}`,
      `export { transaction } from ${JSON.stringify(path.join(SRC_MAIN, 'board-tx'))}`,
      ''
    ].join('\n')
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
        b.onLoad({ filter: /board-(store|merge|write-state)\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          const base = path.basename(a.path)
          const isMerge = base === 'board-merge.ts'
          const isStore = base === 'board-store.ts'
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（${base}）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'conflict-as-io') {
            if (isMerge) {
              if (!src.includes("kind: 'conflict'")) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（${base}）：kind: 'conflict'`)
              src = src.split("kind: 'conflict'").join("kind: 'io'")
            }
          } else if (BREAK === 'no-reload-reset') {
            if (isStore) must('  loaded = false\n  loadFailed = false', '  loadFailed = false')
          } else if (BREAK === 'no-baseline-reset') {
            if (isStore) must('  diskBaseline.reset()\n  ensureLoaded()', '  ensureLoaded()')
          } else if (BREAK === 'state-not-cleared') {
            if (isStore) must('  clearWriteFailure()\n  cache.clear()', '  cache.clear()')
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
  const { ensureLoaded, persist, getCard, getWriteFailure, writeFailedText, reloadBoardFromDisk, onBoardChanged } = B

  if (scen === 'conflict-state') {
    writeBoard({
      version: 1,
      lastSeq: 2,
      cards: [mkCard({ id: 'a', seq: 1, title: 'A' }), mkCard({ id: 'b', seq: 2, title: 'B' })]
    })
    ensureLoaded()
    eq('W0 初始没有写盘失败状态', getWriteFailure(), null)
    const pushed = []
    const offPush = B.onWriteFailureChanged((s) => pushed.push(s ? s.kind : null))
    let changed = 0
    const offChanged = onBoardChanged(() => {
      changed++
    })
    getCard('a').title = 'A-ours'
    externalEdit((b) => {
      b.cards.find((c) => c.id === 'a').title = 'A-ext'
    })
    /* 外部写盘之后再取基线：冲突拒写后盘上应仍是我们没动过的那份（外部版本 A-ext），不是内存版本 */
    const afterExternal = rawBoard()
    eq('W1 同卡双改 → persist 拒写', persist(), false)
    const f = getWriteFailure()
    ok('W2 失败状态已记录', !!f)
    eq('W3 种类为 conflict', f && f.kind, 'conflict')
    ok('W4 at 是时间戳', !!f && typeof f.at === 'number' && f.at > 0)
    ok('W5 message 说清外部写入冲突', !!f && f.message.includes('检测到外部写入与本次改动冲突'))
    ok('W6 message 点出哪张卡（#1「A-ours」）', !!f && f.message.includes('#1「A-ours」'))
    ok('W7 message 指出恢复办法（重新载入看板）', !!f && f.message.includes('重新载入看板'))
    ok(
      'W8 写入口文案（writeFailedText）带同一份冲突原因',
      writeFailedText('内存已更新，但写入 board.json 失败').includes('检测到外部写入与本次改动冲突')
    )
    eq('W9 推送了一次 conflict 状态', pushed, ['conflict'])
    eq('W10 盘上那份原样保留（逐字节没动，仍是外部版本）', rawBoard(), afterExternal)
    eq('W10b 盘上是外部版本 A-ext（没被内存 A-ours 覆盖）', readBoard().cards.find((c) => c.id === 'a').title, 'A-ext')
    eq('W11 内存里仍是我们的版本（不回滚）', getCard('a').title, 'A-ours')
    ok('W12 落盘失败也广播了看板变更（既有口径）', changed >= 1)
    persist()
    eq('W13 同一失败重复发生不重复推送', pushed.length, 1)
    offPush()
    offChanged()
    return
  }

  if (scen === 'conflict-reload') {
    writeBoard({
      version: 1,
      lastSeq: 2,
      cards: [mkCard({ id: 'a', seq: 1, title: 'A' }), mkCard({ id: 'b', seq: 2, title: 'B' })]
    })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    externalEdit((b) => {
      b.cards.find((c) => c.id === 'a').title = 'A-ext'
    })
    eq('R0a 冲突后拒写', persist(), false)
    eq('R0b 冲突后状态是 conflict', getWriteFailure() && getWriteFailure().kind, 'conflict')
    const pushed = []
    const offPush = B.onWriteFailureChanged((s) => pushed.push(s ? s.kind : null))
    let changed = 0
    const offChanged = onBoardChanged(() => {
      changed++
    })
    const r = reloadBoardFromDisk()
    eq('R1 重载返回 ok', r.ok, true)
    eq('R2 重载后失败状态清空', getWriteFailure(), null)
    eq('R3 重载推送了 null（界面收起提示）', pushed, [null])
    eq('R4 重载后内存以磁盘为准（A-ext）', getCard('a').title, 'A-ext')
    ok('R5 重载广播了看板变更', changed >= 1)
    getCard('a').title = 'A-after'
    eq('R6 重载后写盘成功', persist(), true)
    eq('R7 落盘结果正确', readBoard().cards.find((c) => c.id === 'a').title, 'A-after')
    eq('R8 写盘成功后状态仍为空', getWriteFailure(), null)
    /* 内存里没落盘的改动，重载后以盘上为准丢掉 */
    getCard('b').title = 'B-mem-only'
    const r2 = reloadBoardFromDisk()
    eq('R9 再次重载成功', r2.ok, true)
    eq('R10 未落盘的改动被丢弃（回到盘上的 B）', getCard('b') && getCard('b').title, 'B')
    eq('R11 第二次重载后状态仍为空', getWriteFailure(), null)
    offPush()
    offChanged()
    return
  }

  if (scen === 'io-failure') {
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'A' })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    /* 把 board.json 换成同名目录：读它必然抛非 ENOENT 错误（Windows EISDIR / EPERM，Linux EISDIR） */
    fs.unlinkSync(boardFile())
    fs.mkdirSync(boardFile())
    eq('I1 盘上读不出来 → persist 拒写', persist(), false)
    const f = getWriteFailure()
    eq('I2 种类为 io（不是 conflict）', f && f.kind, 'io')
    ok('I3 message 不含「冲突」', !!f && !f.message.includes('冲突'))
    ok('I4 message 说清读取盘上文件失败', !!f && f.message.includes('读取盘上 board.json 失败'))
    ok(
      'I5 写入口文案带 IO 原因且与冲突文案不同',
      writeFailedText('内存已更新，但写入 board.json 失败').includes('读取盘上 board.json 失败') &&
        !writeFailedText('内存已更新，但写入 board.json 失败').includes('检测到外部写入与本次改动冲突')
    )
    return
  }

  if (scen === 'reload-deleted') {
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'A' })] })
    ensureLoaded()
    getCard('a').title = 'A-ours'
    fs.unlinkSync(boardFile())
    eq('D1 盘上文件被外部删 → persist 拒写', persist(), false)
    eq('D2 种类为 conflict（盘上被删）', getWriteFailure() && getWriteFailure().kind, 'conflict')
    const r = reloadBoardFromDisk()
    eq('D3 重载成功（文件不存在=空看板）', r.ok, true)
    eq('D4 重载后内存为空看板', getCard('a'), null)
    eq('D5 重载后失败状态清空', getWriteFailure(), null)
    B.cache.set('n', mkCard({ id: 'n', seq: 1, title: '新的一张' }))
    eq('D6 重载后写盘成功（基线已按盘上重设，可重新建文件）', persist(), true)
    eq('D7 新文件里有新卡', readBoard().cards.find((c) => c.id === 'n').title, '新的一张')
    return
  }

  if (scen === 'reload-corrupt') {
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'A' })] })
    ensureLoaded()
    fs.writeFileSync(boardFile(), '{ 这不是 JSON', 'utf8')
    const r = reloadBoardFromDisk()
    eq('C1 文件坏 → 重载如实返回 ok:false', r.ok, false)
    ok('C2 message 写明「重新载入看板失败」', typeof r.message === 'string' && r.message.includes('重新载入看板失败'))
    ok('C3 message 写明原文件保留位置', typeof r.message === 'string' && r.message.includes('board.json.corrupt-'))
    const files = fs.readdirSync(process.env.DEVA_HOME)
    ok('C4 原文件按 quarantine 改名保留', files.some((f) => f.startsWith('board.json.corrupt-')))
    eq('C5 当前 board.json 已不在', fs.existsSync(boardFile()), false)
    eq('C6 失败状态为 load-failed', getWriteFailure() && getWriteFailure().kind, 'load-failed')
    B.cache.set('z', mkCard({ id: 'z', seq: 2, title: 'Z' }))
    eq('C7 载入失败后写盘被守卫拒绝', persist(), false)
    eq('C8 写盘仍被拒且状态仍为 load-failed', getWriteFailure() && getWriteFailure().kind, 'load-failed')
    const r2 = reloadBoardFromDisk()
    eq('C9 再次重载（原文件已改名，board.json 不存在）→ ok', r2.ok, true)
    eq('C10 第二次重载后失败状态清空', getWriteFailure(), null)
    B.cache.set('n', mkCard({ id: 'n', seq: 1, title: '新' }))
    eq('C11 可重新写盘（新文件）', persist(), true)
    eq('C12 新文件里有新卡', readBoard().cards.find((c) => c.id === 'n').title, '新')
    return
  }

  if (scen === 'success-clears') {
    writeBoard({ version: 1, lastSeq: 1, cards: [mkCard({ id: 'a', seq: 1, title: 'A' })] })
    ensureLoaded()
    B.setWriteFailure('io', '模拟的写盘失败')
    eq('S0 失败状态已设置', getWriteFailure() && getWriteFailure().kind, 'io')
    const pushed = []
    const off = B.onWriteFailureChanged((s) => pushed.push(s ? s.kind : null))
    getCard('a').title = 'A2'
    eq('S1 写盘成功', persist(), true)
    eq('S2 写盘成功后失败状态清空', getWriteFailure(), null)
    eq('S3 清空时推送了 null', pushed, [null])
    off()
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['conflict-state', 'conflict-reload', 'io-failure', 'reload-deleted', 'reload-corrupt', 'success-clears']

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
    const root = path.join(os.tmpdir(), `deva-bwf-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(20)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

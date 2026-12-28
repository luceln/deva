#!/usr/bin/env node
/**
 * 判据：手机端 plus 扩展的看板只读下发（`main/services/remote/web/board.ts` + `shared/remote-web-plus.ts` 的 plus 帧）。
 *
 * ## 守什么
 *
 *  1. **分批**：`chunkCards` 不丢卡、不换序，每批 JSON ≤ 上限（单张卡自己超限时单独一批，不拆卡）；空看板 0 批。
 *  2. **快照帧**：头帧带 rev / projects / total / chunks / testGate，rid 只在请求带了时才回；卡帧 i 从 0 起、
 *     与头帧同 rev，卡总数与 total 一致。
 *  3. **增量**：只推变了的卡（含新增），删掉的卡进 `removed`，项目改名走 metaChanged；没有任何变化就不发帧。
 *  4. **指纹**：`testCheck` 变了（revision 不变）也要算变更——测试结果被排除在内容指纹外，靠这一条补上。
 *  5. **测试门上下文**：只有配了测试命令的卡有条目；项目根不可用给 rootFound:false；同根只读一次 HEAD。
 *  6. **rev 单调**：快照 → 增量 → 新连接快照 → 增量，rev 一路变大（客户端据此丢乱序帧）。
 *  7. **没连接不发**：一条已认证连接都没有时不发帧、不动基线（等连接来时 hello 发整份）。
 *  8. **协议不升版**：`WEB_PROTOCOL_VERSION` 仍为 1，`PLUS_PROTOCOL_VERSION` = 1；adapter 仍订阅 onBoardChanged 并回 plus_board。
 *
 * ## 反向（`--break=`）
 *  - `one-chunk`：`chunkCards` 永远只给一批 → 判据 1 红；
 *  - `sig-ignores-check`：指纹不看 testCheck → 判据 4 红；
 *  - `no-removed`：diff 不报 removed → 判据 3 红；
 *  - `always-send`：无变化也发增量 → 判据 3 红；
 *  - `rev-fixed`：rev 不递增 → 判据 6 红。
 *
 * 用法：`node .deva/qa/check-plus-board.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const WEB = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services', 'remote', 'web')
const SHARED = path.join(REPO, 'apps', 'desktop', 'src', 'shared')
const OUT = path.join(QA, 'dist', 'plus-board')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-board-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })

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
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* 桩：把 board-store / board-project / board-checks 换成可控的假数据源（只测 board.ts 自己的逻辑）。 */
const STUBS = {
  '../../board-store': `
    let cards = []
    export function __setCards(c) { cards = c }
    export function allCards() { return cards }
  `,
  '../../board-project': `
    let projects = []
    export function __setProjects(p) { projects = p }
    export function listProjects(includeArchived = false) {
      return projects.filter((p) => includeArchived || p.archivedAt === undefined)
    }
  `,
  '../../board-checks': `
    let headCalls = []
    export function __headCalls() { return headCalls }
    export function __resetHeadCalls() { headCalls = [] }
    export function cardTestCommand(c) {
      return typeof c.testCommand === 'string' && c.testCommand.trim() ? c.testCommand.trim() : null
    }
    export function resolveTestRoot(c) {
      return c.testRoot ? { ok: true, root: c.testRoot } : { ok: false, message: 'no root' }
    }
    export function currentHeadShaSync(root) {
      headCalls.push(root)
      return 'head@' + root
    }
  `
}

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(WEB, 'board'))}\n` +
      `export { __setCards } from ${JSON.stringify(path.join(WEB, '../../board-store'))}\n` +
      `export { __setProjects } from ${JSON.stringify(path.join(WEB, '../../board-project'))}\n` +
      `export { __headCalls, __resetHeadCalls } from ${JSON.stringify(path.join(WEB, '../../board-checks'))}\n`
  )
  const plugins = [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /(^|[\\/])(board-store|board-project|board-checks)$/ }, (a) => ({
          path: 'stub:' + a.path.split(/[\\/]/).pop(),
          namespace: 'stub'
        }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS['../../' + a.path.slice(5)], loader: 'js' }))
      }
    }
  ]
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        /* 去重后 rev 的递增搬到了 DeltaFeed.snapshotTo（delta-feed.ts），其余锚点仍在 board.ts。 */
        const patch = (filter, fn) =>
          b.onLoad({ filter }, (a) => {
            let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
            const must = (from, to) => {
              if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
              src = src.replace(from, to)
            }
            const out = fn(must, src)
            return { contents: typeof out === 'string' ? out : src, loader: 'ts', resolveDir: path.dirname(a.path) }
          })
        if (BREAK === 'one-chunk') {
          patch(/remote[\\/]web[\\/]board\.ts$/, (_must, src) => {
            const i = src.indexOf('export function chunkCards')
            const j = src.indexOf('\n}', i)
            return src.slice(0, i) + 'export function chunkCards(cards: BoardCard[]): BoardCard[][] { return cards.length ? [cards] : [] }' + src.slice(j + 2)
          })
        } else if (BREAK === 'sig-ignores-check') {
          patch(/remote[\\/]web[\\/]board\.ts$/, (must) => must("  return `${c.revision ?? 0}|${check}`", '  return `${c.revision ?? 0}`'))
        } else if (BREAK === 'no-removed') {
          patch(/remote[\\/]web[\\/]board\.ts$/, (must) =>
            must('  for (const id of base.sigs.keys()) if (!ids.has(id)) removed.push(id)', '  void ids')
          )
        } else if (BREAK === 'always-send') {
          patch(/remote[\\/]web[\\/]board\.ts$/, (must) =>
            must('    if (!d.changed.length && !d.removed.length && !d.metaChanged) return null', '    void d')
          )
        } else if (BREAK === 'rev-fixed') {
          patch(/remote[\\/]web[\\/]delta-feed\.ts$/, (must) => must('    const rev = ++this.rev', '    const rev = (this.rev = 1)'))
        } else throw new Error('未知 QA_BREAK=' + BREAK)
      }
    })
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const Module = require('module')
  const m = new Module()
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

const card = (id, extra = {}) => ({
  id,
  seq: Number(id.replace(/\D/g, '')) || 1,
  title: '卡 ' + id,
  kind: 'req',
  column: 'building',
  draft: false,
  dragged: false,
  createdAt: 1,
  updatedAt: 1,
  creator: { kind: 'user', name: 'u' },
  revision: 1,
  ...extra
})

async function main() {
  const B = await load()

  /* ── 1. 分批 ─────────────────────────────────────────────── */
  const many = Array.from({ length: 30 }, (_, i) => card('c' + (i + 1), { description: 'x'.repeat(300) }))
  const chunks = B.chunkCards(many, 1000)
  yes('① 分批：卡数守恒且顺序不变', chunks.flat().map((c) => c.id).join(',') === many.map((c) => c.id).join(','))
  yes('① 分批：每批 ≤ 上限', chunks.every((ch) => JSON.stringify(ch).length <= 1000), chunks.map((c) => JSON.stringify(c).length).join('/'))
  yes('① 分批：确实切成了多批', chunks.length > 1, 'chunks=' + chunks.length)
  yes('① 空看板 → 0 批', B.chunkCards([], 1000).length === 0)
  const huge = card('huge', { description: 'y'.repeat(2000) })
  const hc = B.chunkCards([card('a'), huge, card('b')], 500)
  yes('① 单张超限卡自己一批、不拆卡', hc.length === 3 && hc[1][0].id === 'huge' && hc[1].length === 1, hc.map((c) => c.map((x) => x.id).join('+')).join(' | '))

  /* ── 2. 快照帧 ───────────────────────────────────────────── */
  B.__setProjects([
    { id: 'p1', name: '主项目', createdAt: 1 },
    { id: 'p2', name: '归档项目', createdAt: 2, archivedAt: 3 }
  ])
  B.__setCards([
    card('c1', { projectId: 'p1', testCommand: 'npm test', testRoot: '/r/a' }),
    card('c2', { projectId: 'p1', testCommand: 'npm test', testRoot: '/r/a', revision: 2 }),
    card('c3', { testCommand: 'npm test' }),
    card('c4', { closedAt: 5 }),
    card('c5', { discardedAt: 6 })
  ])
  const st = B.readBoardState()
  yes('② 快照含结项与回收站卡', st.cards.length === 5 && st.cards.some((c) => c.closedAt) && st.cards.some((c) => c.discardedAt))
  yes('② 项目含已归档', st.projects.length === 2)
  B.__resetHeadCalls()
  const st2 = B.readBoardState()
  yes('② 同项目根只读一次 HEAD', B.__headCalls().length === 1, JSON.stringify(B.__headCalls()))
  yes('② 测试门：只给配了命令的卡', Object.keys(st2.testGate).sort().join(',') === 'c1,c2,c3', Object.keys(st2.testGate).join(','))
  yes('② 测试门：有根给 headSha', st2.testGate.c1.headSha === 'head@/r/a' && st2.testGate.c1.rootFound === true, JSON.stringify(st2.testGate.c1))
  yes('② 测试门：没根给 rootFound:false', st2.testGate.c3.rootFound === false && st2.testGate.c3.headSha === null, JSON.stringify(st2.testGate.c3))

  const frames = B.snapshotFrames(st2, 7)
  const head = frames[0]
  const cardFrames = frames.slice(1)
  yes('② 头帧字段', head.t === 'plus_board' && head.rev === 7 && head.total === 5 && head.chunks === cardFrames.length && !('rid' in head), JSON.stringify({ rev: head.rev, total: head.total, chunks: head.chunks }))
  yes('② 卡帧与头帧同 rev、i 从 0 递增', cardFrames.every((f, i) => f.t === 'plus_board_chunk' && f.rev === 7 && f.i === i))
  yes('② 卡帧里的卡合起来 = 全部卡', cardFrames.flatMap((f) => f.cards).length === 5)
  const withRid = B.snapshotFrames(st2, 8, 'r1')[0]
  yes('② rid 原样带回', withRid.rid === 'r1')
  yes('② 空看板：chunks=0、头帧就够', (() => { B.__setCards([]); const f = B.snapshotFrames(B.readBoardState(), 9); return f.length === 1 && f[0].chunks === 0 && f[0].total === 0 })())

  /* ── 3~7. BoardFeed：快照 / 增量 / rev / 无连接 ───────────── */
  B.__setProjects([{ id: 'p1', name: '主项目', createdAt: 1 }])
  B.__setCards([card('c1'), card('c2', { revision: 3 }), card('c3', { revision: 4 })])
  const sent = []
  let online = true
  const feed = new B.BoardFeed(() => (online ? (f) => sent.push(f) : null))

  feed.snapshotTo((f) => sent.push(f), 'rq')
  const snapHead = sent[0]
  yes('③ 快照：头帧带 rid、rev=1', snapHead.t === 'plus_board' && snapHead.rid === 'rq' && snapHead.rev === 1, JSON.stringify({ rev: snapHead.rev }))

  // 没有变化：不推
  const n0 = sent.length
  feed.schedule()
  await sleep(420)
  yes('③ 无变化不发帧', sent.length === n0, 'frames=' + sent.length)

  // 改一张卡
  B.__setCards([card('c1', { title: '改了', revision: 2 }), card('c2', { revision: 3 }), card('c3', { revision: 4 })])
  const nBefore1 = sent.length
  feed.schedule()
  await sleep(420)
  const d1 = sent[sent.length - 1]
  yes('③ 增量：只推一帧、只带变了的那张', sent.length === nBefore1 + 1 && d1.t === 'plus_board_delta' && d1.changed.length === 1 && d1.changed[0].id === 'c1' && d1.removed.length === 0, JSON.stringify({ frames: sent.length - nBefore1, changed: d1.changed.map((c) => c.id) }))
  yes('③ 增量 rev 比快照大', d1.rev > snapHead.rev, `${snapHead.rev} → ${d1.rev}`)

  // testCheck 变了但 revision 没变
  B.__setCards([
    card('c1', { title: '改了', revision: 2, testCheck: { at: 100, ok: true, exitCode: 0, timedOut: false, command: 'npm test', headSha: 'h' } }),
    card('c2', { revision: 3 }),
    card('c3', { revision: 4 })
  ])
  const nBefore2 = sent.length
  feed.schedule()
  await sleep(420)
  const d2 = sent[sent.length - 1]
  yes('④ testCheck 变了（revision 不变）也要新推一帧', sent.length === nBefore2 + 1 && d2.t === 'plus_board_delta' && d2.changed.length === 1 && d2.changed[0].id === 'c1' && d2.changed[0].testCheck?.at === 100, JSON.stringify({ frames: sent.length - nBefore2, changed: d2.changed.map((c) => c.id) }))

  // 删一张、加一张
  B.__setCards([card('c1', { title: '改了', revision: 2, testCheck: { at: 100, ok: true, exitCode: 0, timedOut: false, command: 'npm test', headSha: 'h' } }), card('c4')])
  feed.schedule()
  await sleep(420)
  const d3 = sent[sent.length - 1]
  yes('③ 删除进 removed、新增进 changed', d3.t === 'plus_board_delta' && d3.removed.sort().join(',') === 'c2,c3' && d3.changed.map((c) => c.id).join(',') === 'c4', JSON.stringify({ removed: d3.removed, changed: d3.changed.map((c) => c.id) }))

  // 只改项目名
  B.__setProjects([{ id: 'p1', name: '改了名', createdAt: 1 }])
  feed.schedule()
  await sleep(420)
  const d4 = sent[sent.length - 1]
  yes('③ 项目改名走 metaChanged（changed/removed 为空）', d4.t === 'plus_board_delta' && d4.changed.length === 0 && d4.removed.length === 0 && d4.projects[0].name === '改了名')

  // 没连接：不发
  online = false
  const n1 = sent.length
  B.__setCards([card('c1', { title: '离线改的', revision: 9 })])
  feed.schedule()
  await sleep(420)
  yes('⑦ 没有已认证连接时不发帧', sent.length === n1)

  // 新连接进来（快照），随后再增量：rev 继续递增
  online = true
  const revBefore = Math.max(...sent.filter((f) => typeof f.rev === 'number').map((f) => f.rev))
  feed.snapshotTo((f) => sent.push(f))
  const snap2 = sent.find((f) => f.t === 'plus_board' && f.rev > revBefore)
  yes('⑥ 新连接快照的 rev 比之前所有帧都大', !!snap2, `${revBefore} → ${snap2 && snap2.rev}`)
  B.__setCards([card('c1', { title: '离线改的', revision: 9 }), card('c5')])
  feed.schedule()
  await sleep(420)
  const d5 = sent[sent.length - 1]
  yes('⑥ 新快照之后的增量 rev 仍递增', !!snap2 && d5.t === 'plus_board_delta' && d5.rev > snap2.rev, `${snap2 && snap2.rev} → ${d5.rev}`)
  yes('⑥ 离线期间的改动在新快照里已包含', !!snap2 && snap2.total === 1, snap2 && String(snap2.total))
  feed.stop()

  /* ── 8. 协议与接线 ───────────────────────────────────────── */
  const sharedSrc = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web.ts'), 'utf8'))
  const plusSrc = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))
  yes('⑧ WEB_PROTOCOL_VERSION 仍为 1', /export const WEB_PROTOCOL_VERSION = 1\b/.test(sharedSrc))
  yes('⑧ PLUS_PROTOCOL_VERSION = 1', /export const PLUS_PROTOCOL_VERSION = 1\b/.test(plusSrc))
  yes('⑧ 帧清单齐全', ['plus_caps', 'plus_board', 'plus_board_chunk', 'plus_board_delta'].every((t) => plusSrc.includes(`t: '${t}'`)))
  yes('⑧ 不留无产出方的预留帧（plus_board_result 已删）', !plusSrc.includes('plus_board_result'))
  yes(
    '⑧ remote-web.ts 只留接线（两处 PlusClientFrame / PlusServerFrame，不写 plus 帧定义）',
    /\|\s*PlusClientFrame/.test(sharedSrc) && /\|\s*PlusServerFrame/.test(sharedSrc) && !sharedSrc.includes("t: 'plus_")
  )
  const adapterSrc = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  yes('⑧ adapter 订阅 onBoardChanged', /onBoardChanged\(\(\) => \{?\s*\n?\s*this\.boardFeed\.schedule\(\)/.test(adapterSrc))
  yes('⑧ adapter 处理 plus_board 请求并回快照', adapterSrc.includes("case 'plus_board':") && adapterSrc.includes('this.boardFeed.snapshotTo('))
  /*
   * hello 与 refresh 的初始快照共用 `pushPlusSnapshot`（#123 二开去重）：能力声明 + 看板快照在它体内，
   * 两个入口各 await 调它一次。所以断言改成「体内有 caps → board 快照」+「两处调用」。
   */
  const pushSnap = (adapterSrc.match(/private async pushPlusSnapshot\([\s\S]*?\n  \}\n/) || [''])[0]
  yes(
    '⑧ adapter 在 hello / refresh 里声明能力并推快照（共用 pushPlusSnapshot）',
    /conn\.send\(this\.capsFrame\(\)\)\n\s*(?:this\.previewFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?(?:this\.updateFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?(?:this\.membersFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?this\.boardFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/.test(pushSnap) &&
      (adapterSrc.match(/await this\.pushPlusSnapshot\(conn\)/g) || []).length === 2,
    `pushPlusSnapshot 体内=${pushSnap.length} 字符，调用=${(adapterSrc.match(/await this\.pushPlusSnapshot\(conn\)/g) || []).length}`
  )

  console.log(`\n${fail === 0 ? 'OK' : 'FAILED'} ${pass} passed, ${fail} failed${BREAK ? ' (break=' + BREAK + ')' : ''}`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * #193 判据（现象 1「手机远程进会话空白几秒」）：首屏不再被 `plus_requests` 的全量读盘挡住。
 *
 * 根因（实测，见 .deva/qa 探针结论）：手机收到 `ok` 后立刻发 `history`，但主进程在 hello 的同步快照链里
 * 跑 `requestsFeed.snapshotTo` → `readRequestsState`，把 53 个会话 105MB 逐个 `readFileSync + JSON.parse`
 * （实测 2.8 秒），event loop 被占死，`history` 的回调排不进去。修法是给会话索引补 `pendingReq` 布尔：
 * 索引里已确定没有待确认卡的会话，一个文件都不必开。
 *
 * 判据口径：
 *   S  静态（剥注释）：`readRequestsState` 只在「`meta.pendingReq === false` **且不在 sessionCache 里**」
 *      时跳过、改用 `peekPendingReq`（不再用 `peekReqProposals`）；`metaOf` 写入
 *      `pendingReq: hasPendingReq(s.reqproposals)`；`peekPendingReq` 保留「读不出来」这一态
 *      （不把坏文件当「没有」）；回填后落盘一次；R7/R8 的造景与 `registerReqProposal` 同形（只写边车、不 save）。
 *   R  运行时（真 chat-store + 真 requests，临时 DEVA_HOME；20 个 ~0.8MB 会话，1 张 pending 卡 + 1 张终态卡）：
 *      R0 前置：第一次调用确实读了盘（读盘计数生效，旧索引走的是读盘老路）
 *      R1 第一次就列出 pending 卡、不列终态卡（语义没被优化改坏）
 *      R2 第一次之后索引里每条都带 `pendingReq`（回填落盘了）
 *      R3 **第二次一个会话文件都不读**（读盘计数 0）——这条就是「首屏不再被挡」的判据
 *      R4 第二次耗时 < 50ms（改前全量读盘 2.8 秒）
 *      R5 连调两次结果逐字相同
 *      R6 坏文件：不抛错、不被标成「没有 pending」（仍缺 `pendingReq`、下次还会重试）
 *      R7a 前置：卡只登记在内存里，磁盘索引仍写 `pendingReq: false`（漏帧窗口的起手式）
 *      R7 这种会话**仍然列出那张卡**（不按索引跳过内存里的会话）——这条是漏帧窗口的判据
 *      R8 索引 false、在缓存里但边车只有终态 → 不凭空出卡，也不为它读盘（防过度纠正）
 *
 * 用法：
 *   node .deva/qa/check-193-first-frame.cjs
 *   node .deva/qa/check-193-first-frame.cjs --break=no-index-hint   # 去掉跳过分支 → R3/R4 必红
 *   node .deva/qa/check-193-first-frame.cjs --break=no-backfill     # 不落盘回填 → R2/R3b 必红
 *   node .deva/qa/check-193-first-frame.cjs --break=no-tristate     # 把「读不出」当成「没有」→ R6 必红
 *   node .deva/qa/check-193-first-frame.cjs --break=skip-mem        # 跳过时不看是否在内存里 → R7 必红
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { QA, WEB, SVC } = H
const OUT = path.join(QA, 'dist', 'qa-193')
const BREAK = H.breakArg()

const { root: ROOT, home } = H.makeTempHome('deva-plus-193-')
const CHATS = path.join(home, 'data', 'chats')
const INDEX = path.join(CHATS, '_index.json')

/* ── 反向注入 ────────────────────────────────────────────────────────────── */

const BREAKS = {
  // 「删掉缓存」：把索引跳过分支去掉，每次都老老实实读盘
  'no-index-hint': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['    if (meta.pendingReq === false && !cached) continue\n', '']]
  },
  // 回填了但不落盘：内存里这次有效，下次还得重新读一遍
  'no-backfill': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['  if (backfilled) persistIndex()\n', '  void backfilled\n']]
  },
  // 把「文件读不出来」压成「没有 pending」：坏文件里的卡从此永久消失
  'no-tristate': {
    file: /chat-store\.ts$/,
    edits: [['  } catch {\n    return { ok: false }\n  }\n}', '  } catch {\n    return { ok: true, props: {} }\n  }\n}']]
  },
  // 索引说 false 就跳过、不看是否在内存里：内存里刚登记、索引还没刷新的卡在那一帧消失（复核的漏帧窗口）
  'skip-mem': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['    if (meta.pendingReq === false && !cached) continue\n', '    if (meta.pendingReq === false) continue\n']]
  }
}

const { check, state } = H.createReporter()

const CONTROL = {
  version: '0.0.0-test',
  packaged: false,
  ipcHandlers: {},
  openCalls: [],
  netCalls: [],
  netRequests: [],
  updChecks: 0,
  quitCalls: [],
  euDownloads: [],
  httpCalls: []
}

const N = 20
const BIG = 100_000 // 每个会话 8 条 × 100KB ≈ 0.8MB，20 个约 16MB（读盘约 400ms）
const PENDING_IDX = 0
const DONE_IDX = 1
/** 「内存里刚登记、索引还没刷新」那条会话（R7/R8 用）。 */
const MEM_ID = 'sess-193-mem'
const MEM_TU = 'tu_req_mem'

/* ── S：静态 ─────────────────────────────────────────────────────────────── */

function staticTests() {
  const rq = stripComments(fs.readFileSync(path.join(WEB, 'requests.ts'), 'utf8'))
  const cs = stripComments(fs.readFileSync(path.join(SVC, 'chat-store.ts'), 'utf8'))

  const at = rq.indexOf('export function readRequestsState(): RequestsState {')
  const end = at >= 0 ? rq.indexOf('\n}\n', at) : -1
  const body = at >= 0 && end > at ? rq.slice(at, end) : ''

  check(
    'S1',
    'readRequestsState 只在「索引 false 且不在 sessionCache」时跳过（continue），且跳过在 peekPendingReq 之前',
    /if \(meta\.pendingReq === false && !cached\) continue/.test(body) &&
      /const cached = cachedSession\(meta\.id\)/.test(body) &&
      body.indexOf('meta.pendingReq === false') < body.indexOf('peekPendingReq('),
    body.replace(/\s+/g, ' ').slice(0, 160)
  )
  check(
    'S2',
    'readRequestsState 改用 peekPendingReq，不再调 peekReqProposals（读盘不再是唯一判据）',
    /peekPendingReq\(meta\.id\)/.test(body) && !/peekReqProposals\(/.test(body),
    JSON.stringify({ peekPendingReq: /peekPendingReq\(meta\.id\)/.test(body), peekReqProposals: /peekReqProposals\(/.test(body) })
  )
  check(
    'S3',
    'metaOf 写入 pendingReq: hasPendingReq(s.reqproposals)，且 hasPendingReq 判 status === pending',
    /pendingReq: hasPendingReq\(s\.reqproposals\)/.test(cs) && /status === 'pending'/.test(cs)
  )
  check(
    'S4',
    'peekPendingReq 保留三态：probeReqProposals 读不出返回 ok:false，peekPendingReq 对 !ok 返回 undefined',
    /function probeReqProposals\(id: string\): \{ ok: true; props: Record<string, ReqProposalEntry> \} \| \{ ok: false \}/.test(cs) &&
      /if \(!r\.ok\) return undefined/.test(cs) &&
      /return \{ ok: false \}/.test(cs)
  )
  check(
    'S5',
    '回填之后落盘一次（persistIndex 导出并被 readRequestsState 调用）',
    /export function persistIndex\(\): boolean/.test(cs) && /if \(backfilled\) persistIndex\(\)/.test(body)
  )
  /*
   * R7/R8 不加载 req-proposal.ts（它经 quality-guard 引到 config，起重依赖），造景是直接往会话对象上写
   * 一条 `{ status: 'pending', seed }`。这条静态断言把造景钉在真实登记行为上：`registerReqProposal` 只改
   * `s.reqproposals`、不写盘——它一旦改成顺手 save，R7 造出来的「索引还没刷新」就不再是真实可能的窗口。
   */
  const rp = stripComments(fs.readFileSync(path.join(SVC, 'req-proposal.ts'), 'utf8'))
  check(
    'S6',
    'R7/R8 造景与真实登记同形：registerReqProposal 只写 s.reqproposals（不调用 save）',
    /props\[toolUseId\] = \{ status: 'pending', seed \}/.test(rp) && !/\bsave\(/.test(rp)
  )
}

/* ── R：运行时 ───────────────────────────────────────────────────────────── */

async function buildBundle() {
  const bundle = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as req from ${JSON.stringify(path.join(WEB, 'requests.ts'))}`
    ].join('\n'),
    stubs: H.updaterStubs('__Q193__'),
    BREAK,
    BREAKS
  })
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })
  return bundle
}

/** 读盘计数：只算 chats 目录下的会话**主文件**（不含 `_index.json`：索引本来就该读；也不含 `<id>.cold.json`：
 *  冷字段旁文件是同一会话的一部分，读它不算「多开了一条别的会话」）。 */
let reads = []
function patchReads() {
  const fsm = require('fs')
  const orig = fsm.readFileSync
  fsm.readFileSync = function (p, ...rest) {
    const s = String(p)
    if (s.startsWith(CHATS) && !s.endsWith('_index.json') && !s.endsWith('.cold.json') && s.endsWith('.json')) reads.push(path.basename(s))
    return orig.call(fsm, p, ...rest)
  }
  return () => {
    fsm.readFileSync = orig
  }
}

function seedSessions(store) {
  for (let i = 0; i < N; i++) {
    const id = `sess-193-${i}`
    const s = store.ensureSession(id, { personaId: 'general' })
    s.title = `#193 大会话 ${i}`
    s.createdAt = 1
    s.updatedAt = 1000 - i
    const msgs = []
    for (let k = 0; k < 8; k++) msgs.push({ role: k % 2 === 0 ? 'user' : 'assistant', content: `${i}:${k}:` + 'A'.repeat(BIG) })
    if (i === PENDING_IDX || i === DONE_IDX) {
      const tid = `tu_req_${i}`
      msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: tid, name: 'board_draft', input: { title: '草稿卡' } }] })
      s.reqproposals = {
        [tid]: {
          status: i === PENDING_IDX ? 'pending' : 'accepted',
          seed: { kind: 'reqdraft', seq: 1, title: '草稿卡', columnLabel: '待办', sessionTitle: s.title }
        }
      }
    }
    s.messages = msgs
    s.todos = []
    store.save(id)
  }
}

/**
 * 造一条「有 tool_use、但边车还没有卡」的会话并存盘：索引里 `pendingReq: false`，
 * 之后的卡只登记在内存里（不 save），复现复核说的漏帧窗口。
 */
function seedMemSession(store) {
  const s = store.ensureSession(MEM_ID, { personaId: 'general' })
  s.title = '#193 内存登记会话'
  s.createdAt = 1
  s.updatedAt = 500
  s.messages = [
    { role: 'user', content: '先建一张草稿卡' },
    { role: 'assistant', content: [{ type: 'tool_use', id: MEM_TU, name: 'board_draft', input: { title: '内存新卡' } }] }
  ]
  s.todos = []
  store.save(MEM_ID)
}

/** 把索引改写成「旧版」（每条去掉 pendingReq），模拟升级前的 _index.json。 */
function writeLegacyIndex() {
  const arr = JSON.parse(fs.readFileSync(INDEX, 'utf8'))
  for (const m of arr) delete m.pendingReq
  fs.writeFileSync(INDEX, JSON.stringify(arr, null, 2))
  return arr.length
}

function readIndex() {
  return JSON.parse(fs.readFileSync(INDEX, 'utf8'))
}

function fresh(bundle) {
  delete require.cache[require.resolve(bundle)]
  return require(bundle)
}

async function runtimeTests() {
  globalThis.__Q193__ = CONTROL
  const bundle = await buildBundle()
  const restore = patchReads()

  /* ── 造数据 ── */
  let B = fresh(bundle)
  seedSessions(B.store)
  const legacyCount = writeLegacyIndex()
  check(
    'R0b',
    '前置：索引已写成旧版（每条无 pendingReq）',
    legacyCount === N && readIndex().every((m) => !('pendingReq' in m)),
    JSON.stringify({ count: legacyCount, sample: Object.keys(readIndex()[0] || {}).slice(-3) })
  )

  /* ── 第一次：旧索引 → 必须读盘、回填 ── */
  B = fresh(bundle)
  reads = []
  const t1 = Date.now()
  const st1 = B.req.readRequestsState()
  const firstMs = Date.now() - t1
  const firstReads = reads.length

  check(
    'R0',
    '前置：第一次确实读了盘（读盘计数生效，旧索引走的是读盘老路；pending 那条还会被 getSession 再读一次）',
    firstReads >= N,
    JSON.stringify({ reads: firstReads, ms: firstMs })
  )
  check(
    'R1',
    '第一次就列出 pending 卡、不列终态卡（优化没改坏语义）',
    st1.requests.length === 1 && st1.requests[0].sid === `sess-193-${PENDING_IDX}` && !!st1.requests[0].block,
    JSON.stringify({ n: st1.requests.length, sid: st1.requests[0] && st1.requests[0].sid, kind: st1.requests[0] && st1.requests[0].block && st1.requests[0].block.kind })
  )

  const idx1 = readIndex()
  const pMeta = idx1.find((m) => m.id === `sess-193-${PENDING_IDX}`)
  const dMeta = idx1.find((m) => m.id === `sess-193-${DONE_IDX}`)
  const oMeta = idx1.find((m) => m.id === 'sess-193-5')
  check(
    'R2',
    '第一次之后索引里每条都带 pendingReq（pending/终态/普通分别为 true/false/false）',
    idx1.every((m) => typeof m.pendingReq === 'boolean') &&
      pMeta?.pendingReq === true &&
      dMeta?.pendingReq === false &&
      oMeta?.pendingReq === false,
    JSON.stringify({ pending: pMeta?.pendingReq, done: dMeta?.pendingReq, plain: oMeta?.pendingReq })
  )

  /* ── 第二次：一个会话文件都不该读 ── */
  reads = []
  const t2 = Date.now()
  const st2 = B.req.readRequestsState()
  const secondMs = Date.now() - t2
  const secondReads = reads.length

  check(
    'R3',
    '第二次一个会话文件都不读（索引已够用，首屏不再被全量读盘挡住）',
    secondReads === 0,
    JSON.stringify({ reads: secondReads, files: reads.slice(0, 3) })
  )
  check(
    'R4',
    '第二次耗时 < 50ms（改前要读 20 个会话 / 2.8 秒级）',
    secondMs < 50,
    JSON.stringify({ secondMs, firstMs })
  )
  check(
    'R5',
    '连调两次结果逐字相同',
    JSON.stringify(st1) === JSON.stringify(st2),
    JSON.stringify({ first: st1.requests.length, second: st2.requests.length })
  )

  /* ── R3b：重启后（新实例只读磁盘索引）只该读那条真有 pending 的会话 ── */
  B = fresh(bundle)
  reads = []
  const stRestart = B.req.readRequestsState()
  check(
    'R3b',
    '重启后（新实例读磁盘上的索引）只读那 1 条真有 pending 的会话，其余一个都不开（回填真的落盘了）',
    reads.length === 1 && reads[0] === `sess-193-${PENDING_IDX}.json` && JSON.stringify(stRestart) === JSON.stringify(st1),
    JSON.stringify({ reads: reads.length, files: reads.slice(0, 3) })
  )

  /* ── R7a/R7/R8：内存里刚登记的卡，不能因为索引还没刷新而漏掉 ──
   *
   * 复核指出的漏帧窗口：`registerReqProposal` 只改内存边车，`pendingReq` 要等本轮结束 `saveOutcome`
   * 才刷进索引，这中间索引还写着 `false`。若照索引跳过，这一帧 `plus_requests_delta` 就不带新卡，
   * 而保存完也没人再 schedule——手机要等下一次触发（再登记 / 看板变更 / 打开会话 / 重连）才看得见。
   * R8 是它的反面：不能为了不漏帧，把「在缓存里但只有终态」的会话也当有卡，那会凭空出卡。
   */
  B = fresh(bundle)
  seedMemSession(B.store)
  const memMetaSaved = readIndex().find((m) => m.id === MEM_ID)
  const mem = B.store.cachedSession(MEM_ID) ?? B.store.getSession(MEM_ID)
  // 与 `req-proposal.ts` 的 registerReqProposal 同形（S6 守着这条）：只改内存、不写盘。
  mem.reqproposals = {
    [MEM_TU]: {
      status: 'pending',
      seed: { kind: 'reqdraft', seq: 9, title: '内存新卡', columnLabel: '待办', sessionTitle: mem.title }
    }
  }
  const memMetaAfter = readIndex().find((m) => m.id === MEM_ID)
  check(
    'R7a',
    '前置：卡只登记在内存里（pending），磁盘索引仍写 pendingReq: false（这一轮还没 save）',
    memMetaSaved?.pendingReq === false &&
      memMetaAfter?.pendingReq === false &&
      mem.reqproposals[MEM_TU]?.status === 'pending',
    JSON.stringify({ saved: memMetaSaved?.pendingReq, after: memMetaAfter?.pendingReq })
  )

  /* R8 用现成那条终态会话：R2 已确认它索引是 false；先把它载进缓存，让「在缓存里但没 pending」成立。 */
  B.store.getSession(`sess-193-${DONE_IDX}`)
  reads = []
  const stMem = B.req.readRequestsState()
  const memCard = stMem.requests.find((r) => r.sid === MEM_ID)
  check(
    'R7',
    '索引说 false 但会话在 sessionCache 里 → 刚登记的卡仍然列出（不按索引跳过内存里的会话）',
    !!memCard &&
      memCard.block.kind === 'reqdraft' &&
      memCard.block.title === '内存新卡' &&
      memCard.block.status === 'pending',
    JSON.stringify({ n: stMem.requests.length, sids: stMem.requests.map((r) => r.sid), block: memCard && memCard.block })
  )
  check(
    'R8',
    '索引 false、在缓存里但边车只有终态 → 不凭空出卡，也不为它读盘（没出卡不是靠重新读盘换来的）',
    stMem.requests.every((r) => r.sid !== `sess-193-${DONE_IDX}`) &&
      !reads.includes(`sess-193-${DONE_IDX}.json`) &&
      !reads.includes(`${MEM_ID}.json`),
    JSON.stringify({ sids: stMem.requests.map((r) => r.sid), reads: reads.slice(0, 4) })
  )

  /* ── R6：坏文件不能被标成「没有 pending」 ── */
  const badId = 'sess-193-bad'
  fs.writeFileSync(path.join(CHATS, `${badId}.json`), '{"id":"sess-193-bad", 还没写完')
  const arr = readIndex()
  arr.push({ id: badId, title: '坏文件', createdAt: 1, updatedAt: 1, focusRoot: null })
  fs.writeFileSync(INDEX, JSON.stringify(arr, null, 2))

  B = fresh(bundle)
  reads = []
  let badThrew = ''
  let st3 = null
  try {
    st3 = B.req.readRequestsState()
  } catch (e) {
    badThrew = (e && e.message) || String(e)
  }
  const badMeta = readIndex().find((m) => m.id === badId)
  const readsWhenBad = reads.filter((f) => f === `${badId}.json`).length
  check(
    'R6',
    '坏文件：不抛错、不被回填成「没有 pending」（索引里仍缺该字段），下次仍会重试',
    !badThrew && !!st3 && !('pendingReq' in badMeta) && readsWhenBad >= 1,
    JSON.stringify({ badThrew, hasField: badMeta ? 'pendingReq' in badMeta : null, readsWhenBad })
  )

  restore()
}

const BREAK_WANT = {
  'no-index-hint': ['R3', 'R4'],
  'no-backfill': ['R2', 'R3b'],
  'no-tristate': ['R6'],
  'skip-mem': ['R7']
}

async function main() {
  console.log('=== S 静态 ===')
  staticTests()
  console.log('\n=== R 运行时（真 chat-store + 真 requests，临时 DEVA_HOME） ===')
  await runtimeTests()
  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})

H.onExit(() => fs.rmSync(ROOT, { recursive: true, force: true }))

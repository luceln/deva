#!/usr/bin/env node
/**
 * 判据：#112 第 5 步——待确认请求（停靠区卡）与处置 / 结项发起帧的后端侧。
 *
 * 覆盖：`plus_requests` / `plus_requests_delta`（快照与增量）、`plus_resolve_req` → `plus_resolve_req_result`、
 * `plus_closeout_launch` → `plus_closeout_launch_result`。
 *
 * ## 守什么
 *
 *  1. **协议与接线**：`shared/remote-web-plus.ts` 有这几条帧与 `PlusFeature` 的 `requests`；adapter 在 hello / refresh
 *     后紧跟成员快照发请求快照、按事件（`card_resolved(req)` / 带 `reqproposal` 的 `tool_result` / 会话变化 /
 *     看板变化）去抖推增量；两条处置帧的分派在已认证检查之后；协议版本都不升（旧手机忽略新帧）。
 *  2. **投影与电脑端同源**：请求就是会话 `reqproposals` 边车经 `chat-display` 的 `reqCardBlock` 重建出的
 *     `req*` 块（只留 `status === 'pending'`，含 C 卡以卡本身是否转正为准），七种卡（B/C/D/F/G/H/I）的
 *     字段齐全（类型、标题、正文、选项、批次项、卡 id 等）；已处置 / 已剪 / 卡已转正的不在。
 *  3. **增量**：只带变了的（changed 按 `block.id` 整项覆盖）与没了的（removed 给 id）；无变化不发；去抖；
 *     rev 单调；没连接不发、基线不动；没基线不发；stop 后不发。
 *  4. **处置走同一个服务层入口**：`plus_resolve_req` 按卡种把 choice 翻成 decision 后交给
 *     `resolveReqWithTestGate`（与 `chat:resolve-req` 同一入口，含结项测试门预跑）；七种卡的 accept / reject
 *     正例各验一次真实写入；非法 choice、卡种不接受的选择、已处理、未知会话 / 提议、缺 rid 都有明确回执；
 *     payload 只留已知键（非法 target 被丢掉而不是拿去报错）。
 *  5. **结项发起**：`plus_closeout_launch` 调 `launchCloseoutConversation`，把真实的 `{ok, sessionId, created}`
 *     / 失败原因原样回给手机端；复用与新建两条路都对。
 *  6. **旧端无 `requests` 能力**：原版 `mobile/` 不引用这些帧（经通用扩展点接入）、onFrame 有 default 忽略未知帧。
 *  7. **反向注入**（`--break=`）：每个变体都要让至少一条断言红（见 BREAKS）。
 *
 * 用法：`node .deva/qa/check-plus-requests.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plus-requests')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-requests-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })

const T = 1700000000000
const CFG = {
  models: {
    activeModelId: 'm1:gpt',
    providers: [
      {
        id: 'm1',
        adapter: 'openai',
        kind: 'official',
        purpose: 'llm',
        apiHost: 'http://127.0.0.1:9/v1',
        enabled: true,
        models: [{ id: 'gpt', enabled: true }]
      }
    ]
  }
}
fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(CFG, null, 2))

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
const eq = (n, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 夹具（板子先写盘，bundle 载入后 board-store 只读一次） ─────────────────── */

const SID_MAIN = 'sess_main'
const SID_MEM = 'mem_1'
const SID_EMPTY = 'sess_empty'
const SID_EXIST = 'sess_exist'
const SID_REJ = 'sess_rej'
const SID_CONC = 'sess_conc'
const SID_DISK = 'sess_disk' /* 只写盘、不载入内存的会话（新口径：只要边车里有 pending 就进投影，覆盖未打开过的会话） */

const mkCard = (id, seq, o = {}) => ({
  id,
  seq,
  title: o.title ?? `卡${seq}`,
  kind: o.kind ?? 'req',
  column: o.column ?? 'clarify',
  projectId: 'p1',
  draft: o.draft ?? false,
  createdAt: T,
  updatedAt: T,
  enteredColumnAt: T,
  comments: o.comments ?? [],
  decisions: o.decisions ?? [],
  commits: o.commits ?? [],
  verifications: o.verifications ?? [],
  milestones: o.milestones ?? [],
  claims: o.claims ?? [],
  creator: { id: 'user', name: '本机用户' },
  ...(o.sessionId ? { sessionId: o.sessionId } : {}),
  ...(o.closedAt ? { closedAt: o.closedAt } : {}),
  ...(o.discardedAt ? { discardedAt: o.discardedAt } : {})
})

const closeoutTrace = (id) => ({
  decisions: [
    {
      id: `d-${id}`,
      conclusion: '结项走会话',
      reason: '判据要验提议与落盘',
      scope: 'tools.ts',
      stage: 'detail',
      status: 'confirmed',
      decidedBy: 'ai',
      createdAt: T
    }
  ],
  commits: [{ sha: 'a'.repeat(40), message: 'test: 留痕夹具', source: 'agent', at: T }],
  verifications: [{ id: `v-${id}`, title: '跑判据', category: 'positive', result: 'pass', createdAt: T }],
  milestones: [
    { id: `m1-${id}`, at: T, stage: 'build', title: '推进到实现中' },
    { id: `m2-${id}`, at: T, stage: 'cr', title: 'CR 完成' },
    { id: `m3-${id}`, at: T, stage: 'verify', title: '验收通过' }
  ]
})

const CARDS = [
  mkCard('c_draft', 10, { title: '草稿卡', draft: true, sessionId: SID_MAIN }),
  mkCard('c_draft_done', 11, { title: '已转正草稿', draft: false, sessionId: SID_MAIN }),
  mkCard('c_dec', 12, {
    title: '决策卡',
    column: 'building',
    decisions: [
      {
        id: 'd1',
        conclusion: '采用方案A',
        reason: '因为快',
        scope: 'qa',
        stage: 'scope',
        status: 'proposed',
        decidedBy: 'ai',
        createdAt: T
      }
    ]
  }),
  mkCard('c_adv', 13, { title: '推进卡', column: 'clarify' }),
  mkCard('c_close', 14, { title: '结项卡', column: 'building', ...closeoutTrace('c_close') }),
  mkCard('c_launch_reuse', 15, { title: '复用会话卡', column: 'building', sessionId: SID_EXIST }),
  mkCard('c_launch_new', 16, { title: '新会话卡', column: 'building' }),
  mkCard('c_launch_planned', 17, { title: '未开工卡', column: 'planned' }),
  mkCard('c_rdraft', 18, { title: '驳回草稿', draft: true }),
  mkCard('c_rdec', 19, {
    title: '驳回决策卡',
    column: 'building',
    decisions: [
      {
        id: 'd2',
        conclusion: '候选B',
        reason: '因为稳',
        scope: 'qa',
        stage: 'detail',
        status: 'proposed',
        decidedBy: 'ai',
        createdAt: T
      }
    ]
  }),
  mkCard('c_radv', 20, { title: '驳回推进卡', column: 'clarify' }),
  mkCard('c_rclose', 21, { title: '驳回结项卡', column: 'building', ...closeoutTrace('c_rclose') }),
  mkCard('c_conc', 22, { title: '并发卡', column: 'clarify' }),
  mkCard('c_disk', 23, { title: '磁盘会话的卡', draft: true }),
  mkCard('c_radv2', 24, { title: '驳回推进卡2', column: 'clarify' })
]

fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'board.json'),
  JSON.stringify(
    {
      version: 1,
      lastSeq: 24,
      projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
      cards: CARDS
    },
    null,
    2
  )
)

/* 只写盘、不在内存里的会话：B13 验「边车里有 pending 的未载入会话也进投影」（先只读边车判有没有 pending，
 * 有才载入；没有 pending 的不载入）。索引由首启扫描带上它。 */
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'data', 'chats', 'sess_disk.json'),
  JSON.stringify({
    id: 'sess_disk',
    title: '磁盘会话',
    createdAt: T,
    updatedAt: T + 2,
    messages: [
      { role: 'user', content: '磁盘' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_disk', name: 'board_propose_draft', input: { cardId: 'c_disk' } }] }
    ],
    reqproposals: {
      tu_disk: {
        status: 'pending',
        seed: { kind: 'reqdraft', cardId: 'c_disk', seq: 23, title: '磁盘会话的卡', columnLabel: '待澄清', sessionTitle: '磁盘会话' }
      }
    }
  })
)

/* ── 反向注入的锚点与改法（esbuild onLoad 改内存里的源码，不动磁盘） ─────────── */

const BREAKS = {
  'no-pending-filter': {
    file: /chat-display\.ts$/,
    edits: [
      [
        "if (b && PENDING_REQ_KINDS.has(b.kind) && (b as { status?: string }).status === 'pending') out.push(b as PendingReqBlock)",
        'if (b && PENDING_REQ_KINDS.has(b.kind)) out.push(b as PendingReqBlock)'
      ]
    ]
  },
  'no-draft-live': {
    file: /chat-display\.ts$/,
    edits: [["const resolved = live && live.draft === false ? 'accepted' : status", 'const resolved = status']]
  },
  'delta-all': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['if (base.sigs.get(r.block.id) !== requestSig(r)) changed.push(r)', 'changed.push(r)']]
  },
  'no-removed': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['for (const id of base.sigs.keys()) if (!ids.has(id)) removed.push(id)', 'void ids']]
  },
  'rev-fixed': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [
      [
        "return { t: 'plus_requests_delta', rev: nextRev(), changed: d.changed, removed: d.removed }",
        "return { t: 'plus_requests_delta', rev: 0, changed: d.changed, removed: d.removed }"
      ]
    ]
  },
  'always-send': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['if (!d.changed.length && !d.removed.length) return null', 'void d']]
  },
  'choice-accept-all': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [
      [
        'const decision = DECISION_OF[entry.seed.kind][choice]',
        "const decision = choice === 'accept' ? ('accept' as ReqDecision) : DECISION_OF[entry.seed.kind][choice]"
      ]
    ]
  },
  'no-hold-map': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [["reqadvance: { accept: 'advance', reject: 'hold', hold: 'hold' },", "reqadvance: { accept: 'advance', reject: 'hold' },"]]
  },
  'payload-raw': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [
      [
        'reply(await resolveReqWithTestGate(sid, reqId, decision, cleanPayload(f.payload)))',
        'reply(await resolveReqWithTestGate(sid, reqId, decision, f.payload as ChatResolveReqPayload))'
      ]
    ]
  },
  'launch-stub': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [['reply(launchCloseoutConversation(cardId))', "reply({ ok: false, reason: 'unknown' })"]]
  },
  'no-rid': {
    file: /remote[\\/]web[\\/]requests\.ts$/,
    edits: [
      [
        "  if (typeof rid !== 'string' || !rid) {\n    send({ t: 'err', code: 'bad_request', message: 'plus_resolve_req 缺少 rid，无法回执' })\n    return\n  }",
        '  void rid'
      ]
    ]
  }
}

/* ── 构建 bundle（真 chat-store / chat-display / req-resolve / board-store / requests） ── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as req from ${JSON.stringify(path.join(WEB, 'requests.ts'))}`,
      `export * as disp from ${JSON.stringify(path.join(SVC, 'chat-display.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
      `export * as board from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as launch from ${JSON.stringify(path.join(SVC, 'board-closeout-launch.ts'))}`,
      `export * as rw from ${JSON.stringify(path.join(SHARED, 'remote-web.ts'))}`,
      `export * as rwp from ${JSON.stringify(path.join(SHARED, 'remote-web-plus.ts'))}`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    const spec = BREAKS[BREAK]
    if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: spec.file }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          for (const [from, to] of spec.edits) {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
            src = src.replace(from, to)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins
  })
  const out = path.join(OUT, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  return mod
}

/* ── 静态：协议帧、类型与 adapter 接线 ───────────────────────────────────────── */

function statics() {
  const rw = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web.ts'), 'utf8'))
  const rwp = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))
  const ad = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const rq = stripComments(fs.readFileSync(path.join(WEB, 'requests.ts'), 'utf8'))
  const chat = stripComments(fs.readFileSync(path.join(SVC, 'chat.ts'), 'utf8'))
  const rr = stripComments(fs.readFileSync(path.join(SVC, 'req-resolve.ts'), 'utf8'))

  yes('A1 PlusFeature 多了 requests（#137 追加 display）', /export type PlusFeature = 'board' \| 'board-write' \| 'members' \| 'requests' \| 'models' \| 'display'(?: \| 'update')?(?: \| 'preview')?(?: \| '[a-z-]+')*/.test(rwp))
  yes(
    'A2 有 plus_resolve_req 请求帧（rid / sid / reqId / choice / payload?）',
    /\|\s*\{\s*t:\s*'plus_resolve_req'[\s;]+rid:\s*string[\s;]+sid:\s*string[\s;]+reqId:\s*string[\s;]+choice:\s*PlusReqChoice[\s;]+payload\?:\s*ChatResolveReqPayload[\s;]*\}/.test(
      rwp
    )
  )
  yes('A3 有 plus_closeout_launch 请求帧（rid / cardId）', /\|\s*\{\s*t:\s*'plus_closeout_launch';\s*rid:\s*string;\s*cardId:\s*string\s*\}/.test(rwp))
  yes('A4 有 plus_requests 快照帧（rev / requests）', /\|\s*\{\s*t:\s*'plus_requests';\s*rev:\s*number;\s*requests:\s*PlusRequest\[\]\s*\}/.test(rwp))
  yes(
    'A5 有 plus_requests_delta 增量帧（rev / changed / removed）',
    /\|\s*\{\s*t:\s*'plus_requests_delta';\s*rev:\s*number;\s*changed:\s*PlusRequest\[\];\s*removed:\s*string\[\]\s*\}/.test(rwp)
  )
  yes(
    'A6 有 plus_resolve_req_result 回执帧（rid / result: ResolveReqResult）',
    /\|\s*\{\s*t:\s*'plus_resolve_req_result';\s*rid:\s*string;\s*result:\s*ResolveReqResult\s*\}/.test(rwp)
  )
  yes(
    'A7 有 plus_closeout_launch_result 回执帧（rid / result: BoardCloseoutLaunchResult）',
    /\|\s*\{\s*t:\s*'plus_closeout_launch_result';\s*rid:\s*string;\s*result:\s*BoardCloseoutLaunchResult\s*\}/.test(rwp)
  )
  const blk = rwp.slice(rwp.indexOf('export type PlusRequestBlock'), rwp.indexOf('export type PlusRequestBlock') + 400)
  yes(
    'A8 PlusRequestBlock 覆盖七种需求卡块，PlusRequest = { sid, block }，PlusReqChoice 三值',
    ['ReqCardBlock', 'ReqDraftBlock', 'ReqDecisionBlock', 'ReqAdvanceBlock', 'ReqCloseoutBlock', 'ReqKnowledgeBlock', 'ReqResearchBlock'].every((k) =>
      blk.includes(k)
    ) &&
      /export interface PlusRequest \{[\s;]*sid:\s*string[\s;]*block:\s*PlusRequestBlock[\s;]*\}/.test(rwp) &&
      /export type PlusReqChoice = 'accept' \| 'reject' \| 'hold'/.test(rwp)
  )
  yes('A9 协议不升版（PLUS_PROTOCOL_VERSION / WEB_PROTOCOL_VERSION 仍为 1）', /export const WEB_PROTOCOL_VERSION = 1\b/.test(rw) && /export const PLUS_PROTOCOL_VERSION = 1\b/.test(rwp))
  yes(
    'A10 caps 声明 requests 能力（#137 追加 display）',
    /features:\s*\['board',\s*'board-write',\s*'members',\s*'requests',\s*'models',\s*'display'(?:,\s*'update')?(?:,\s*'preview')?(?:,\s*'update')?(?:,\s*'[a-z-]+')*\]/.test(ad)
  )
  yes(
    'A11 adapter 分派 plus_resolve_req / plus_closeout_launch 到 handlePlusReqFrame',
    /case 'plus_resolve_req':\s*\n\s*case 'plus_closeout_launch':\s*\n\s*return handlePlusReqFrame\(\(f\) => conn\.send\(f\), f\)/.test(ad)
  )
  const authAt = ad.indexOf('if (!did) return conn.close()')
  const caseAt = ad.indexOf("case 'plus_resolve_req':")
  yes('A12 两条处置帧的分派在已认证连接检查之后', authAt > 0 && caseAt > authAt, `auth=${authAt} case=${caseAt}`)
  const snapCalls = ad.match(/this\.requestsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/g) || []
  const pushCalls = ad.match(/await this\.pushPlusSnapshot\(conn\)/g) || []
  yes(
    'A13 hello 与 refresh 各发一次请求快照（两处共用 pushPlusSnapshot，体内只调一次）',
    snapCalls.length === 1 && pushCalls.length === 2,
    `快照=${snapCalls.length} 调用=${pushCalls.length}`
  )
  yes(
    'A14 请求快照排在成员 / 看板快照之后，模型快照排最后并 await',
    /conn\.send\(this\.capsFrame\(\)\)\n\s*(?:this\.previewFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?(?:this\.updateFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?this\.membersFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*this\.boardFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*this\.requestsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*await this\.modelsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/.test(
      ad
    )
  )
  yes(
    'A15 订阅请求变化：流事件（requestChanged）+ 会话变化 + 看板变化 + stop',
    /if \(requestChanged\(p\.event\)\) this\.requestsFeed\.schedule\(\)/.test(ad) &&
      /onSessionsChanged\(\(\) => \{[\s\S]*?this\.requestsFeed\.schedule\(\)/.test(ad) &&
      /onBoardChanged\(\(\) => \{\s*\n\s*this\.boardFeed\.schedule\(\)\s*\n\s*this\.requestsFeed\.schedule\(\)\s*\n\s*\}\)/.test(ad) &&
      /this\.requestsFeed\.stop\(\)/.test(ad)
  )
  yes(
    'A16 处置走同一个服务层入口 resolveReqWithTestGate（IPC 与 plus 都是），且入口里先 ensureTestCheck 再 resolveReq',
    /resolveReqWithTestGate\(sessionId, toolUseId, decision, payload\)/.test(chat) &&
      /resolveReqWithTestGate\(sid, reqId, decision, cleanPayload\(f\.payload\)\)/.test(rq) &&
      /if \(decision === 'closeout'\)[\s\S]*?await ensureTestCheck\(entry\.seed\.cardId\)[\s\S]*?return resolveReq\(sessionId, toolUseId, decision, payload\)/.test(rr) &&
      !/ensureTestCheck/.test(chat)
  )
  yes(
    'A17 结项发起调 launchCloseoutConversation（不另写一套）',
    /import \{ launchCloseoutConversation \} from '\.\.\/\.\.\/board-closeout-launch'/.test(rq) && /launchCloseoutConversation\(cardId\)/.test(rq)
  )
  yes(
    'A18 请求投影复用 chat-display 的 pendingReqBlocks（不另造重建）',
    /import \{ pendingReqBlocks \} from '\.\.\/\.\.\/chat-display'/.test(rq) &&
      /pendingReqBlocks\(s\)/.test(rq) &&
      /const b = reqCardBlock\(p\.id, p\.name, p\.input, props\)/.test(stripComments(fs.readFileSync(path.join(SVC, 'chat-display.ts'), 'utf8')))
  )
  /* 原版 mobile/ 不引用 plus 请求帧（经通用扩展点接入）；旧手机靠 onFrame 的 default 忽略不认识的帧。 */
  const mobileDir = path.join(SRC, 'mobile')
  const hits = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(ent.name)) {
        const src = stripComments(fs.readFileSync(full, 'utf8'))
        if (/plus_requests|plus_resolve_req|plus_closeout_launch|plus_caps/.test(src)) hits.push(path.relative(SRC, full))
      }
    }
  }
  walk(mobileDir)
  yes('A19 原版 mobile/ 不引用 plus 请求帧（经通用扩展点接入）', hits.length === 0, hits.join(','))
  const appTsx = stripComments(fs.readFileSync(path.join(mobileDir, 'App.tsx'), 'utf8'))
  yes('A20 旧手机的 onFrame 有 default 分支（不认识的帧直接忽略）', /const onFrame[\s\S]*?switch \(f\.t\) \{[\s\S]*?default:/.test(appTsx))
}

/* ── 运行时 ─────────────────────────────────────────────────────────────────── */

const SID_DIFF = 'sess_diff'

function setupSessions(M) {
  const store = M.store
  const tu = (id, name, input) => ({ type: 'tool_use', id, name, input })
  const asst = (...parts) => ({ role: 'assistant', content: parts })
  const set = (id, o) => {
    const s = store.ensureSession(id, { personaId: 'general', ...(o.model ? { model: o.model } : {}) })
    s.title = o.title
    s.createdAt = T
    s.updatedAt = o.updatedAt ?? T
    if (o.parentId) s.parentId = o.parentId
    s.messages = o.messages
    s.reqproposals = o.reqproposals ?? {}
    store.save(id)
    return s
  }

  set(SID_MAIN, {
    title: '主会话',
    updatedAt: T + 50,
    messages: [
      { role: 'user', content: '主会话' },
      asst(
        tu('tu_card', 'board_propose_create', { title: '新建需求卡', description: '把这件事落成看板卡', kind: 'req' }),
        tu('tu_draft', 'board_propose_draft', { cardId: 'c_draft' }),
        tu('tu_decision', 'board_propose_decision', { cardId: 'c_dec', conclusion: '采用方案A', reason: '因为快', stage: 'scope' }),
        tu('tu_advance', 'board_propose_advance', { cardId: 'c_adv', to: 'clarified' }),
        tu('tu_closeout', 'board_propose_closeout', { cardId: 'c_close' }),
        tu('tu_knowledge', 'knowledge_propose_write', { title: '知识标题' }),
        tu('tu_research', 'knowledge_brief', { query: '联网查什么' }),
        tu('tu_done', 'board_propose_decision', { cardId: 'c_dec' }),
        tu('tu_held', 'board_propose_advance', { cardId: 'c_adv' }),
        tu('tu_draft_done', 'board_propose_draft', { cardId: 'c_draft_done' })
      )
    ],
    reqproposals: {
      tu_card: {
        status: 'pending',
        seed: {
          kind: 'reqcard',
          projectId: 'p1',
          sessionTitle: '主会话',
          dup: { seq: 3, title: '旧需求', draft: false, closed: false }
        }
      },
      tu_draft: {
        status: 'pending',
        seed: { kind: 'reqdraft', cardId: 'c_draft', seq: 10, title: '草稿卡', columnLabel: '待澄清', sessionTitle: '主会话' }
      },
      tu_decision: {
        status: 'pending',
        seed: {
          kind: 'reqdecision',
          cardId: 'c_dec',
          seq: 12,
          title: '决策卡',
          cardTitle: '决策卡',
          conclusion: '采用方案A',
          reason: '因为快',
          stage: 'scope',
          decisionId: 'd1'
        }
      },
      tu_advance: {
        status: 'pending',
        seed: {
          kind: 'reqadvance',
          cardId: 'c_adv',
          seq: 13,
          title: '推进卡',
          from: 'clarify',
          to: 'clarified',
          basis: '澄清已完成',
          gates: [{ column: 'clarified', ok: true, evidence: ['没有未解决的待处理评论'], missing: [] }],
          targets: [{ to: 'clarified', ok: true, gates: [] }]
        }
      },
      tu_closeout: {
        status: 'pending',
        seed: {
          kind: 'reqcloseout',
          cardId: 'c_close',
          seq: 14,
          title: '结项卡',
          column: 'building',
          groups: { stable1: ['稳定甲'], stable2: ['稳定乙'], improve1: ['改进甲'], improve2: ['改进乙'] }
        }
      },
      tu_knowledge: {
        status: 'pending',
        seed: { kind: 'reqknowledge', title: '知识标题', body: '知识正文', tags: ['qa', '流程'], source: { kind: 'manual' } }
      },
      tu_research: {
        status: 'pending',
        seed: {
          kind: 'reqresearch',
          query: '联网查什么',
          found: '本地已有结论',
          gaps: ['缺A'],
          queries: ['q1', 'q2'],
          maxRounds: 2
        }
      },
      tu_done: {
        status: 'accepted',
        seed: {
          kind: 'reqdecision',
          cardId: 'c_dec',
          seq: 12,
          title: '已处理决策',
          cardTitle: '决策卡',
          conclusion: '已定',
          reason: '过',
          stage: 'scope'
        }
      },
      tu_held: {
        status: 'held',
        seed: { kind: 'reqadvance', cardId: 'c_adv', seq: 13, title: '已搁置推进', from: 'clarify', to: 'clarified', basis: '先不动' }
      },
      tu_draft_done: {
        status: 'pending',
        seed: { kind: 'reqdraft', cardId: 'c_draft_done', seq: 11, title: '已转正草稿', columnLabel: '待澄清', sessionTitle: '主会话' }
      },
      /* 边车里还 pending，但消息里那条 tool_use 已被剪掉 → 不该出现在快照里 */
      tu_pruned: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '主会话' } }
    }
  })

  set(SID_MEM, {
    title: '成员会话',
    parentId: SID_MAIN,
    updatedAt: T + 40,
    messages: [
      { role: 'user', content: '成员' },
      asst(tu('tu_m_card', 'board_propose_create', { title: '成员建的卡', description: '成员会话里的请求', kind: 'bug' }))
    ],
    reqproposals: {
      tu_m_card: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '成员会话' } }
    }
  })

  set(SID_EMPTY, {
    title: '空会话',
    updatedAt: T + 30,
    messages: [{ role: 'user', content: '空' }],
    reqproposals: {}
  })

  set(SID_EXIST, {
    title: '已有会话',
    updatedAt: T + 20,
    model: 'm1:gpt',
    messages: [{ role: 'user', content: '旧' }],
    reqproposals: {}
  })

  set(SID_REJ, {
    title: '驳回会话',
    updatedAt: T + 10,
    messages: [
      { role: 'user', content: '驳回' },
      asst(
        tu('r_card', 'board_propose_create', { title: '不该建的卡', description: '驳回用', kind: 'req' }),
        tu('r_draft', 'board_propose_draft', { cardId: 'c_rdraft' }),
        tu('r_decision', 'board_propose_decision', { cardId: 'c_rdec', conclusion: '候选B', reason: '因为稳', stage: 'detail' }),
        tu('r_advance', 'board_propose_advance', { cardId: 'c_radv', to: 'clarified' }),
        tu('r_advance_hold', 'board_propose_advance', { cardId: 'c_radv2', to: 'clarified' }),
        tu('r_closeout', 'board_propose_closeout', { cardId: 'c_rclose' }),
        tu('r_knowledge', 'knowledge_propose_write', { title: '不该入库的知识' }),
        tu('r_research', 'knowledge_brief', { query: '不联网' })
      )
    ],
    reqproposals: {
      r_card: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '驳回会话' } },
      r_draft: {
        status: 'pending',
        seed: { kind: 'reqdraft', cardId: 'c_rdraft', seq: 18, title: '驳回草稿', columnLabel: '待澄清', sessionTitle: '驳回会话' }
      },
      r_decision: {
        status: 'pending',
        seed: {
          kind: 'reqdecision',
          cardId: 'c_rdec',
          seq: 19,
          title: '驳回决策卡',
          cardTitle: '驳回决策卡',
          conclusion: '候选B',
          reason: '因为稳',
          stage: 'detail',
          decisionId: 'd2'
        }
      },
      r_advance: {
        status: 'pending',
        seed: { kind: 'reqadvance', cardId: 'c_radv', seq: 20, title: '驳回推进卡', from: 'clarify', to: 'clarified', basis: '试推' }
      },
      r_advance_hold: {
        status: 'pending',
        seed: { kind: 'reqadvance', cardId: 'c_radv2', seq: 24, title: '驳回推进卡2', from: 'clarify', to: 'clarified', basis: '先不动' }
      },
      r_closeout: {
        status: 'pending',
        seed: {
          kind: 'reqcloseout',
          cardId: 'c_rclose',
          seq: 21,
          title: '驳回结项卡',
          column: 'building',
          groups: { stable1: ['稳'], stable2: [], improve1: [], improve2: [] }
        }
      },
      r_knowledge: {
        status: 'pending',
        seed: { kind: 'reqknowledge', title: '不该入库的知识', body: '正文', tags: [], source: { kind: 'manual' } }
      },
      r_research: {
        status: 'pending',
        seed: { kind: 'reqresearch', query: '不联网', found: '', gaps: ['缺'], queries: [], maxRounds: 1 }
      }
    }
  })

  set(SID_CONC, {
    title: '并发会话',
    updatedAt: T + 5,
    messages: [
      { role: 'user', content: '并发' },
      asst(tu('c_conc1', 'board_propose_advance', { cardId: 'c_conc', to: 'clarified' }))
    ],
    reqproposals: {
      c_conc1: {
        status: 'pending',
        seed: { kind: 'reqadvance', cardId: 'c_conc', seq: 22, title: '并发卡', from: 'clarify', to: 'clarified', basis: '并发试推' }
      }
    }
  })

  set(SID_DIFF, {
    title: '增量会话',
    updatedAt: T + 1,
    messages: [
      { role: 'user', content: '增量' },
      asst(
        tu('tu_diff', 'board_propose_create', { title: '增量卡1', description: 'd1', kind: 'req' }),
        tu('tu_diff2', 'board_propose_create', { title: '增量卡2', description: 'd2', kind: 'req' })
      )
    ],
    reqproposals: {
      tu_diff: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '增量会话' } },
      tu_diff2: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '增量会话' } }
    }
  })
}

function cardOf(M, id) {
  return M.board.getCard(id) || null
}

const cardById = (M, id) => M.board.getCard(id) || null

async function main() {
  console.log(`[check-plus-requests] ${BREAK ? `反向注入 --break=${BREAK}` : '正常'}`)
  console.log('\n-- A. 静态：协议、类型与接线 --')
  statics()

  const M = await build()
  const R = M.req

  /* ── B. 快照与字段 ─────────────────────────────────────────────────────── */
  console.log('\n-- B. 快照与字段 --')
  eq('B1 只写盘、未载入的会话：边车里有 pending 的也进快照（覆盖未打开过的会话）', R.readRequestsState().requests.map((r) => `${r.sid}:${r.block.id}`), [`${SID_DISK}:tu_disk`])

  setupSessions(M)
  const st = R.readRequestsState()
  const snap = R.snapshotFrame(st, 1)
  eq('B2 快照帧形状（t / rev / requests）', { t: snap.t, rev: snap.rev, n: snap.requests.length }, { t: 'plus_requests', rev: 1, n: 20 })
  eq(
    'B3 顺序：会话列表顺序（updatedAt 倒序）× 会话内消息先后，sid 正确',
    st.requests.map((r) => `${r.sid}:${r.block.id}`),
    [
      `${SID_MAIN}:tu_card`,
      `${SID_MAIN}:tu_draft`,
      `${SID_MAIN}:tu_decision`,
      `${SID_MAIN}:tu_advance`,
      `${SID_MAIN}:tu_closeout`,
      `${SID_MAIN}:tu_knowledge`,
      `${SID_MAIN}:tu_research`,
      `${SID_MEM}:tu_m_card`,
      `${SID_REJ}:r_card`,
      `${SID_REJ}:r_draft`,
      `${SID_REJ}:r_decision`,
      `${SID_REJ}:r_advance`,
      `${SID_REJ}:r_advance_hold`,
      `${SID_REJ}:r_closeout`,
      `${SID_REJ}:r_knowledge`,
      `${SID_REJ}:r_research`,
      `${SID_CONC}:c_conc1`,
      `${SID_DISK}:tu_disk`,
      `${SID_DIFF}:tu_diff`,
      `${SID_DIFF}:tu_diff2`
    ]
  )
  const blk = (id) => (st.requests.find((r) => r.block.id === id) || {}).block || {}
  eq(
    'B4 reqcard：标题 / 正文 / 类型 / 会话名 / 判重命中 / 状态',
    {
      kind: blk('tu_card').kind,
      title: blk('tu_card').title,
      desc: blk('tu_card').desc,
      cardKind: blk('tu_card').cardKind,
      sessionTitle: blk('tu_card').sessionTitle,
      dup: blk('tu_card').dup,
      status: blk('tu_card').status
    },
    {
      kind: 'reqcard',
      title: '新建需求卡',
      desc: '把这件事落成看板卡',
      cardKind: 'req',
      sessionTitle: '主会话',
      dup: { seq: 3, title: '旧需求', draft: false, closed: false },
      status: 'pending'
    }
  )
  eq(
    'B5 reqdraft：卡 id / seq / 标题 / 列名 / 会话名 / 状态',
    {
      kind: blk('tu_draft').kind,
      cardId: blk('tu_draft').cardId,
      seq: blk('tu_draft').seq,
      title: blk('tu_draft').title,
      columnLabel: blk('tu_draft').columnLabel,
      sessionTitle: blk('tu_draft').sessionTitle,
      status: blk('tu_draft').status
    },
    { kind: 'reqdraft', cardId: 'c_draft', seq: 10, title: '草稿卡', columnLabel: '待澄清', sessionTitle: '主会话', status: 'pending' }
  )
  eq(
    'B6 reqdecision：结论 / 理由 / stage / 卡 seq 与标题 / 卡 id / 状态',
    {
      kind: blk('tu_decision').kind,
      conclusion: blk('tu_decision').conclusion,
      reason: blk('tu_decision').reason,
      stage: blk('tu_decision').stage,
      seq: blk('tu_decision').seq,
      cardTitle: blk('tu_decision').cardTitle,
      cardId: blk('tu_decision').cardId,
      status: blk('tu_decision').status
    },
    {
      kind: 'reqdecision',
      conclusion: '采用方案A',
      reason: '因为快',
      stage: 'scope',
      seq: 12,
      cardTitle: '决策卡',
      cardId: 'c_dec',
      status: 'pending'
    }
  )
  eq(
    'B7 reqadvance：from / to / basis / 逐门证据 gates / 可选目标 targets',
    {
      kind: blk('tu_advance').kind,
      cardId: blk('tu_advance').cardId,
      seq: blk('tu_advance').seq,
      title: blk('tu_advance').title,
      from: blk('tu_advance').from,
      to: blk('tu_advance').to,
      basis: blk('tu_advance').basis,
      gates: blk('tu_advance').gates,
      targets: blk('tu_advance').targets,
      status: blk('tu_advance').status
    },
    {
      kind: 'reqadvance',
      cardId: 'c_adv',
      seq: 13,
      title: '推进卡',
      from: 'clarify',
      to: 'clarified',
      basis: '澄清已完成',
      gates: [{ column: 'clarified', ok: true, evidence: ['没有未解决的待处理评论'], missing: [] }],
      targets: [{ to: 'clarified', ok: true, gates: [] }],
      status: 'pending'
    }
  )
  eq(
    'B8 reqcloseout：卡 id / seq / 标题 / 四组候选 / 状态',
    {
      kind: blk('tu_closeout').kind,
      cardId: blk('tu_closeout').cardId,
      seq: blk('tu_closeout').seq,
      title: blk('tu_closeout').title,
      groups: blk('tu_closeout').groups,
      status: blk('tu_closeout').status
    },
    {
      kind: 'reqcloseout',
      cardId: 'c_close',
      seq: 14,
      title: '结项卡',
      groups: { stable1: ['稳定甲'], stable2: ['稳定乙'], improve1: ['改进甲'], improve2: ['改进乙'] },
      status: 'pending'
    }
  )
  eq(
    'B9 reqknowledge：标题 / 正文 / 标签 / 来源 / 状态',
    {
      kind: blk('tu_knowledge').kind,
      title: blk('tu_knowledge').title,
      body: blk('tu_knowledge').body,
      tags: blk('tu_knowledge').tags,
      source: blk('tu_knowledge').source,
      status: blk('tu_knowledge').status
    },
    {
      kind: 'reqknowledge',
      title: '知识标题',
      body: '知识正文',
      tags: ['qa', '流程'],
      source: { kind: 'manual' },
      status: 'pending'
    }
  )
  eq(
    'B10 reqresearch：query / found / gaps / queries / maxRounds / 状态',
    {
      kind: blk('tu_research').kind,
      query: blk('tu_research').query,
      found: blk('tu_research').found,
      gaps: blk('tu_research').gaps,
      queries: blk('tu_research').queries,
      maxRounds: blk('tu_research').maxRounds,
      status: blk('tu_research').status
    },
    {
      kind: 'reqresearch',
      query: '联网查什么',
      found: '本地已有结论',
      gaps: ['缺A'],
      queries: ['q1', 'q2'],
      maxRounds: 2,
      status: 'pending'
    }
  )
  const ids = st.requests.map((r) => r.block.id)
  yes(
    'B11 已处置 / 被剪 / 卡已转正（C 卡以卡本身为准）的都不在快照里',
    ['tu_done', 'tu_held', 'tu_pruned', 'tu_draft_done'].every((x) => !ids.includes(x)),
    `ids=${ids.join(',')}`
  )
  const dispReq = M.disp
    .loadDisplay(SID_MAIN)
    .flatMap((m) => m.blocks || [])
    .filter((b) => b.kind !== 'reqmove' && /^req/.test(b.kind) && b.status === 'pending')
  eq('B12 投影与电脑端展示同源（pendingReqBlocks 与 displayOf 的 pending req 块一致）', M.disp.pendingReqBlocks(M.store.getSession(SID_MAIN)), dispReq)
  yes('B13a 只写盘、未载入的会话（未打开过）也进快照', ids.includes('tu_disk'))
  M.store.getSession(SID_DISK)
  const st2 = R.readRequestsState()
  yes('B13b 之后仍出现在快照里（载入后无变化）', st2.requests.some((r) => r.sid === SID_DISK && r.block.id === 'tu_disk'))

  /* ── C. 增量 ──────────────────────────────────────────────────────────── */
  console.log('\n-- C. 增量 --')
  const stA = R.readRequestsState()
  const baseA = R.baselineOf(stA)
  eq('C1 无变化 → changed / removed 都空', R.diffRequests(baseA, stA), { changed: [], removed: [] })
  const sDiff = M.store.getSession(SID_DIFF)
  sDiff.reqproposals.tu_diff.status = 'rejected'
  M.store.save(SID_DIFF)
  const stB = R.readRequestsState()
  eq('C2 处置掉一条 → removed 带它的 id，changed 空', R.diffRequests(baseA, stB), { changed: [], removed: ['tu_diff'] })
  sDiff.messages[1].content.push({ type: 'tool_use', id: 'tu_diff3', name: 'board_propose_create', input: { title: '增量卡3', description: 'd3', kind: 'req' } })
  sDiff.reqproposals.tu_diff3 = { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '增量会话' } }
  M.store.save(SID_DIFF)
  const stC = R.readRequestsState()
  const dC = R.diffRequests(R.baselineOf(stB), stC)
  eq(
    'C3 新增一条 → changed 带整项（sid + block），removed 空',
    { n: dC.changed.length, sid: dC.changed[0] && dC.changed[0].sid, id: dC.changed[0] && dC.changed[0].block.id, title: dC.changed[0] && dC.changed[0].block.title, removed: dC.removed },
    { n: 1, sid: SID_DIFF, id: 'tu_diff3', title: '增量卡3', removed: [] }
  )

  /* Feed 状态机：快照、无变化不发、增量、rev 单调、去抖、离线不发、无基线不发、stop */
  {
    const frames = []
    let online = true
    const feed = new R.RequestsFeed(() => (online ? (f) => frames.push(f) : null))
    feed.snapshotTo((f) => frames.push(f))
    eq('C4 快照发 rev=1 且带全部请求', { t: frames[0].t, rev: frames[0].rev, n: frames[0].requests.length }, { t: 'plus_requests', rev: 1, n: frames[0].requests.length })
    yes('C4b 快照里确实有请求', frames[0].requests.length >= 8, `n=${frames[0].requests.length}`)
    feed.schedule()
    await sleep(380)
    eq('C5 无变化 schedule 不发帧', frames.length, 1)

    sDiff.reqproposals.tu_diff2.status = 'rejected'
    M.store.save(SID_DIFF)
    feed.schedule()
    await sleep(380)
    const f1 = frames[1] || {}
    eq(
      'C6 变化后发 delta（rev=2，removed 带 id）',
      { t: f1.t, rev: f1.rev, changed: f1.changed, removed: f1.removed },
      { t: 'plus_requests_delta', rev: 2, changed: [], removed: ['tu_diff2'] }
    )

    sDiff.messages[1].content.push({ type: 'tool_use', id: 'tu_diff4', name: 'board_propose_create', input: { title: '增量卡4', description: 'd4', kind: 'req' } })
    sDiff.reqproposals.tu_diff4 = { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '增量会话' } }
    M.store.save(SID_DIFF)
    /* 连打两次 schedule：去抖后只发一帧 */
    feed.schedule()
    feed.schedule()
    await sleep(380)
    const f2 = frames[2] || {}
    eq(
      'C7 再次变化 → rev 单调增（3），changed 带新增项；连打 schedule 只发一帧',
      { t: f2.t, rev: f2.rev, ids: (f2.changed || []).map((r) => r.block.id), removed: f2.removed, frames: frames.length },
      { t: 'plus_requests_delta', rev: 3, ids: ['tu_diff4'], removed: [], frames: 3 }
    )

    online = false
    sDiff.reqproposals.tu_diff4.status = 'accepted'
    M.store.save(SID_DIFF)
    feed.schedule()
    await sleep(380)
    eq('C8 没连接时不发帧（基线不动）', frames.length, 3)
    online = true
    feed.schedule()
    await sleep(380)
    const f3 = frames[3] || {}
    eq('C9 连接恢复后补发离线期间的变化（rev 继续增）', { rev: f3.rev, removed: f3.removed }, { rev: 4, removed: ['tu_diff4'] })

    feed.schedule()
    feed.stop()
    sDiff.reqproposals.tu_diff3.status = 'rejected'
    M.store.save(SID_DIFF)
    await sleep(380)
    eq('C10 stop 后不再发帧', frames.length, 4)
  }
  {
    const frames = []
    const feed = new R.RequestsFeed(() => (f) => frames.push(f))
    /* 没发过快照（无基线）：即使有变化也不发 */
    feed.schedule()
    await sleep(380)
    eq('C11 没基线（没发过快照）不推增量', frames.length, 0)
    feed.stop()
  }
  eq(
    'C12 requestChanged：只认 req 的 card_resolved 与带 reqproposal 的 tool_result',
    {
      reqResolved: R.requestChanged({ type: 'card_resolved', card: 'req' }),
      otherResolved: R.requestChanged({ type: 'card_resolved', card: 'advance' }),
      proposal: R.requestChanged({ type: 'tool_result', reqproposal: { kind: 'reqcard' } }),
      plain: R.requestChanged({ type: 'tool_result' }),
      turnDone: R.requestChanged({ type: 'done' })
    },
    { reqResolved: true, otherResolved: false, proposal: true, plain: false, turnDone: false }
  )

  /* ── D. 处置正例（真实 resolveReqWithTestGate + 真 board） ─────────────── */
  console.log('\n-- D. 处置正例 --')
  const call = async (rid, f) => {
    const out = []
    await R.handlePlusResolveReq((x) => out.push(x), rid, f)
    return out
  }

  {
    const out = await call('rid-card', {
      sid: SID_MAIN,
      reqId: 'tu_card',
      choice: 'accept',
      payload: { title: '手机改的标题', description: '手机改的描述' }
    })
    const f = out[0] || {}
    eq('D1a reqcard accept → 回执帧带 rid + ok/status', { t: f.t, rid: f.rid, ok: f.result && f.result.ok, status: f.result && f.result.status }, { t: 'plus_resolve_req_result', rid: 'rid-card', ok: true, status: 'accepted' })
    const cards = M.board.listCards().filter((c) => c.title === '手机改的标题')
    eq(
      'D1b 板上真建出卡：标题 / 描述 / 认领给本会话',
      { n: cards.length, desc: cards[0] && cards[0].description, claims: ((cards[0] && cards[0].claims) || []).map((c) => c.sessionId) },
      { n: 1, desc: '手机改的描述', claims: [SID_MAIN] }
    )
    yes('D1c 请求从待确认里消失', !R.readRequestsState().requests.some((r) => r.block.id === 'tu_card'))
  }
  {
    const out = await call('rid-draft', { sid: SID_MAIN, reqId: 'tu_draft', choice: 'accept' })
    const f = out[0] || {}
    eq('D2a reqdraft accept → ok/accepted', { ok: f.result && f.result.ok, status: f.result && f.result.status }, { ok: true, status: 'accepted' })
    const c = cardById(M, 'c_draft')
    eq('D2b 草稿卡原地转正（draft=false，列不变）', { draft: c && c.draft, column: c && c.column }, { draft: false, column: 'clarify' })
    yes('D2c 请求消失', !R.readRequestsState().requests.some((r) => r.block.id === 'tu_draft'))
  }
  {
    const out = await call('rid-dec', { sid: SID_MAIN, reqId: 'tu_decision', choice: 'accept', payload: { conclusion: '手机改的结论' } })
    const f = out[0] || {}
    eq('D3a reqdecision accept → ok/accepted', { ok: f.result && f.result.ok, status: f.result && f.result.status }, { ok: true, status: 'accepted' })
    const d = ((cardById(M, 'c_dec') || {}).decisions || []).find((x) => x.id === 'd1')
    eq('D3b 决策入库：status=confirmed 且结论用 payload 覆盖', { status: d && d.status, conclusion: d && d.conclusion }, { status: 'confirmed', conclusion: '手机改的结论' })
  }
  {
    /* payload 里的非法 target 被 cleanPayload 丢掉 → 沿用 seed.to（clarified）推进成功 */
    const out = await call('rid-adv', { sid: SID_MAIN, reqId: 'tu_advance', choice: 'accept', payload: { target: 'bogus' } })
    const f = out[0] || {}
    eq('D4a reqadvance accept → ok/done', { ok: f.result && f.result.ok, status: f.result && f.result.status }, { ok: true, status: 'done' })
    eq('D4b 卡推到 clarified；非法 target 被丢弃（不是拿它去报错）', (cardById(M, 'c_adv') || {}).column, 'clarified')
  }
  {
    const out = await call('rid-close', {
      sid: SID_MAIN,
      reqId: 'tu_closeout',
      choice: 'accept',
      payload: { groups: { stable1: ['手机终稿稳1'], stable2: [], improve1: [], improve2: [] } }
    })
    const f = out[0] || {}
    eq('D5a reqcloseout accept → ok/done', { ok: f.result && f.result.ok, status: f.result && f.result.status }, { ok: true, status: 'done' })
    const c = cardById(M, 'c_close') || {}
    eq(
      'D5b 结项落盘：closedAt 是 number，四组用 payload 终稿',
      { closed: typeof c.closedAt, closedAtInCloseout: typeof (c.closeout || {}).closedAt, stable1: (c.closeout || {}).stable1 },
      { closed: 'number', closedAtInCloseout: 'number', stable1: '手机终稿稳1' }
    )
  }
  {
    const out = await call('rid-know', { sid: SID_MAIN, reqId: 'tu_knowledge', choice: 'accept' })
    const f = out[0] || {}
    eq('D6a reqknowledge accept → ok/accepted', { ok: f.result && f.result.ok, status: f.result && f.result.status }, { ok: true, status: 'accepted' })
    const kPath = path.join(process.env.DEVA_HOME, 'knowledge', 'items.json')
    const items = fs.existsSync(kPath) ? JSON.parse(fs.readFileSync(kPath, 'utf8')).items || [] : []
    yes('D6b 知识库里真写入了这条', items.some((i) => i.title === '知识标题'), `items=${items.length}`)
  }
  {
    const out = await call('rid-res', { sid: SID_MAIN, reqId: 'tu_research', choice: 'accept' })
    const f = out[0] || {}
    eq('D7 reqresearch accept → ok/accepted', { ok: f.result && f.result.ok, status: f.result && f.result.status }, { ok: true, status: 'accepted' })
  }
  yes(
    'D8 七种卡处置完后主会话不再有待确认请求',
    !R.readRequestsState().requests.some((r) => r.sid === SID_MAIN),
    R.readRequestsState()
      .requests.filter((r) => r.sid === SID_MAIN)
      .map((r) => r.block.id)
      .join(',')
  )

  /* 驳回 / 不动：七种卡各一次 */
  console.log('\n-- D2. 驳回（reject / hold）映射 --')
  {
    const rej = async (id, choice, payload) => {
      const out = await call('rid-' + id, { sid: SID_REJ, reqId: id, choice, payload })
      return (out[0] || {}).result || {}
    }
    const r1 = await rej('r_card', 'reject')
    eq('D9 reqcard reject → rejected（不建卡）', { ok: r1.ok, status: r1.status }, { ok: true, status: 'rejected' })
    const r2 = await rej('r_draft', 'reject')
    eq('D10 reqdraft reject → rejected（草稿仍草稿）', { ok: r2.ok, status: r2.status, draft: (cardById(M, 'c_rdraft') || {}).draft }, { ok: true, status: 'rejected', draft: true })
    const r3 = await rej('r_decision', 'reject', { rejectReason: '手机驳回理由' })
    const d2 = ((cardById(M, 'c_rdec') || {}).decisions || []).find((x) => x.id === 'd2')
    eq('D11 reqdecision reject → rejected 且理由落盘', { ok: r3.ok, status: r3.status, dStatus: d2 && d2.status, reason: d2 && d2.rejectReason }, { ok: true, status: 'rejected', dStatus: 'rejected', reason: '手机驳回理由' })
    const r4 = await rej('r_advance', 'reject')
    eq('D12 reqadvance reject → held（列不变）', { ok: r4.ok, status: r4.status, column: (cardById(M, 'c_radv') || {}).column }, { ok: true, status: 'held', column: 'clarify' })
    const r5 = await rej('r_closeout', 'reject')
    eq('D13 reqcloseout reject → held（卡没结项）', { ok: r5.ok, status: r5.status, closed: (cardById(M, 'c_rclose') || {}).closedAt }, { ok: true, status: 'held', closed: undefined })
    const r6 = await rej('r_knowledge', 'reject')
    eq('D14 reqknowledge reject → rejected', { ok: r6.ok, status: r6.status }, { ok: true, status: 'rejected' })
    const r7 = await rej('r_research', 'reject')
    eq('D15 reqresearch reject → rejected', { ok: r7.ok, status: r7.status }, { ok: true, status: 'rejected' })
    const r8 = await rej('r_advance_hold', 'hold')
    eq('D16 reqadvance hold → held（列不变；手机「先不动」走 hold）', { ok: r8.ok, status: r8.status, column: (cardById(M, 'c_radv2') || {}).column }, { ok: true, status: 'held', column: 'clarify' })
  }

  /* ── E. 非法 / 已处理反例 ─────────────────────────────────────────────── */
  console.log('\n-- E. 非法 / 已处理反例 --')
  {
    const out = await call('rid-x1', { sid: 'no-such-session', reqId: 'tu_card', choice: 'accept' })
    eq('E1 未知会话 → no-session', { rid: out[0] && out[0].rid, ok: out[0] && out[0].result.ok, error: out[0] && out[0].result.error }, { rid: 'rid-x1', ok: false, error: 'no-session' })
    const out2 = await call('rid-x2', { sid: SID_MAIN, reqId: 'no-such-req', choice: 'accept' })
    eq('E2 未知提议 → no-proposal', { ok: out2[0].result.ok, error: out2[0].result.error }, { ok: false, error: 'no-proposal' })
    const out3 = await call('rid-x3', { sid: SID_CONC, reqId: 'c_conc1', choice: 'maybe' })
    eq('E3 非法 choice → bad-action', { ok: out3[0].result.ok, error: out3[0].result.error }, { ok: false, error: 'bad-action' })
    const out4 = await call('rid-x4', { sid: SID_REJ, reqId: 'r_card', choice: 'hold' })
    eq('E4 卡种不接受的选择（reqcard + hold）→ bad-action', { ok: out4[0].result.ok, error: out4[0].result.error }, { ok: false, error: 'bad-action' })
    const out5 = await call('rid-x5', { sid: SID_MAIN, reqId: 'tu_card', choice: 'accept' })
    eq('E5 已处理过的请求再点 → bad-action', { ok: out5[0].result.ok, error: out5[0].result.error }, { ok: false, error: 'bad-action' })
    const out6 = []
    await R.handlePlusResolveReq((x) => out6.push(x), '', { sid: SID_MAIN, reqId: 'tu_draft', choice: 'accept' })
    eq('E6 缺 rid → err（bad_request），不是回执帧', { t: out6[0] && out6[0].t, code: out6[0] && out6[0].code }, { t: 'err', code: 'bad_request' })
    /* 并发：同一张卡同时点两下 → 只有一下成功，第二下被拒 */
    const both = await Promise.all([
      call('rid-c1', { sid: SID_CONC, reqId: 'c_conc1', choice: 'accept' }),
      call('rid-c2', { sid: SID_CONC, reqId: 'c_conc1', choice: 'accept' })
    ])
    const oks = [both[0][0].result, both[1][0].result].filter((r) => r.ok)
    const bads = [both[0][0].result, both[1][0].result].filter((r) => !r.ok)
    eq('E7 并发连点同一张卡：恰好一次成功、一次被拒', { ok: oks.length, bad: bads.length, code: bads[0] && bads[0].error }, { ok: 1, bad: 1, code: 'bad-action' })
  }

  /* ── F. 结项发起（plus_closeout_launch） ──────────────────────────────── */
  console.log('\n-- F. 结项发起 --')
  {
    const launchCall = (rid, cardId) => {
      const out = []
      R.handlePlusCloseoutLaunch((x) => out.push(x), rid, cardId)
      return out
    }
    const out1 = launchCall('rid-l1', 'c_launch_reuse')
    const f1 = out1[0] || {}
    const direct = M.launch.launchCloseoutConversation('c_launch_reuse')
    eq(
      'F1 复用已有会话：回执帧 + result 与直接调 launchCloseoutConversation 一致（{ok, sessionId, created}）',
      { t: f1.t, rid: f1.rid, result: f1.result },
      { t: 'plus_closeout_launch_result', rid: 'rid-l1', result: direct }
    )
    eq('F1b 复用的 result 是 { ok:true, sessionId:SID_EXIST, created:false }', f1.result, { ok: true, sessionId: SID_EXIST, created: false })
    const out2 = launchCall('rid-l2', 'c_launch_new')
    const r2 = (out2[0] || {}).result || {}
    yes('F2a 无会话 → 新建会话（created=true，带新 sessionId）', r2.ok === true && r2.created === true && typeof r2.sessionId === 'string' && r2.sessionId.length > 0, JSON.stringify(r2))
    yes('F2b 新会话已落盘可读', !!M.store.getSession(r2.sessionId), String(r2.sessionId))
    const out3 = launchCall('rid-l3', 'no-such-card')
    eq('F3 卡不存在 → not-found（带 message）', { ok: out3[0].result.ok, reason: out3[0].result.reason, hasMsg: typeof out3[0].result.message === 'string' }, { ok: false, reason: 'not-found', hasMsg: true })
    const out4 = launchCall('rid-l4', 'c_launch_planned')
    eq('F4 非 building 的卡 → not-building', { ok: out4[0].result.ok, reason: out4[0].result.reason }, { ok: false, reason: 'not-building' })
    const out5 = launchCall('', 'c_launch_reuse')
    eq('F5 缺 rid → err（bad_request）', { t: out5[0] && out5[0].t, code: out5[0] && out5[0].code }, { t: 'err', code: 'bad_request' })
  }

  /* ── G. 协议常量与旧端 ─────────────────────────────────────────────────── */
  console.log('\n-- G. 协议常量与旧端 --')
  yes('G1 PLUS_PROTOCOL_VERSION === 1', M.rwp.PLUS_PROTOCOL_VERSION === 1, String(M.rwp.PLUS_PROTOCOL_VERSION))
  yes('G2 WEB_PROTOCOL_VERSION === 1', M.rw.WEB_PROTOCOL_VERSION === 1, String(M.rw.WEB_PROTOCOL_VERSION))
  yes(
    'G3 新增帧全是 plus_ 前缀',
    ['plus_requests', 'plus_requests_delta', 'plus_resolve_req', 'plus_resolve_req_result', 'plus_closeout_launch', 'plus_closeout_launch_result'].every((t) => t.startsWith('plus_'))
  )

  console.log(`\n${pass} 通过 / ${fail} 失败${BREAK ? `（--break=${BREAK}）` : ''}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响判据结论 */
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * 判据：#112 第 4 步——手机端 plus 成员与成员会话、运行态的下发帧（`plus_members` / `plus_members_delta` /
 * `plus_member_session` / `plus_member_history`）的后端侧。
 *
 * ## 守什么
 *
 *  1. **协议与接线**：`shared/remote-web-plus.ts` 有成员快照 / 增量 / 成员会话请求与历史帧；`PlusFeature` 多一项
 *     `members`；`PLUS_PROTOCOL_VERSION` / `WEB_PROTOCOL_VERSION` 都不升版（旧手机忽略新帧、新手机见旧电脑的
 *     caps 没有 `members` 就不走成员帧）；adapter 在 hello / refresh 后发成员快照、订阅会话与回合事件推增量、
 *     `plus_member_session` 分派在已认证检查之后；原版 `visible()` 仍挡成员会话、#154 起也挡群会话（手机端群聊还没做）、
 *     原版 `mobile/` 不引用 plus 成员帧（经通用扩展点接入）。
 *  2. **快照字段齐全**：真 `chat-store`（临时 DEVA_HOME）里的主对话名单 → 成员条目字段与 `MemberRef` 一一对应
 *     （id / parentSid / parentName / name / duty / origin / personaId / shape / task / last / removed / runtime）；
 *     已移除的成员也在（带 `removed`）；没标题的主对话回退「新对话」；结论原文不进列表。
 *  3. **运行态**：空闲 / 工作中（带 since 与任务）/ 等用户处理（ask / plan / mount / dispatch）；
 *     「在等用户」优先于「工作中」（同电脑端 MemberBar）；等主智能体答复（pendingAskMain）不算等用户。
 *  4. **增量只带变化成员**：只有改了的 / 新增的成员进 `changed`，整项消失的进 `gone`；无变化不发帧；
 *     去抖（连打多次只发一帧）；rev 单调递增；没连接时不发、也不动基线（恢复连接后补发）。
 *  5. **成员会话历史与增量**：`memberHistoryPage` 只认成员会话（主对话 / 不存在 → null）；分页（before / limit /
 *     默认 40 / 上限 200 / 越界夹紧）与主对话 history 同口径；消息与主对话同形（WebMessage）；最新一页
 *     subscribe=true 并记在连接上；进行中推送帧是 `plus_member_history` 且带 live；主对话 history 帧不变。
 *     主智能体派来的任务消息（成员会话里那条 user 消息）投影要带上任务说明（`task.note`），
 *     三段顺序 title → quote（旧记录）→ note，与 PC 的 `ConvMessage` 一致（H21 / H22）。
 *  6. **空态**：没有成员时快照是空数组、没有增量帧；没收到过快照（无基线）时不发增量。
 *  7. **反向注入**（`--break=`）：每个变体都要让至少一条断言红（见 BREAKS）。
 *  8. **手机端列表口径**（A17 / A17b）：`visible()` 必须排除成员会话与群会话（#154：手机端群聊还没做，群会话暂不下发，
 *     免得手机点进去看到一条没有成员区、没有分发入口的空会话——理由写在该方法上方注释里，改注释也红）。
 *     A17b 按 `visible()` 的方法体真跑夹具（普通会话通过；成员会话 / 群会话 / 群里的团队会话都不通过），
 *     `--break=group-visible` 把 `m.group !== true` 从实现里拿掉时它必须红。
 *
 * 用法：`node .deva/qa/check-plus-members.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plus-members')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-members-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'config.json'),
  JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] } }, null, 2)
)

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

/* ── 反向注入的锚点与改法（每个变体都改 members.ts 的源码） ───────────────────── */

const BREAKS = {
  'no-runtime': [
    [
      'export function runtimeOf(ref: MemberRef): PlusMemberRuntime {\n  const id = ref.sessionId',
      "export function runtimeOf(ref: MemberRef): PlusMemberRuntime {\n  return { state: 'idle' }\n  const id = ref.sessionId"
    ]
  ],
  'busy-before-wait': [
    [
      '  const wait = waitKindOf(id)\n  if (wait) return',
      '  const wait = busySessions.has(id) ? undefined : waitKindOf(id)\n  if (wait) return'
    ]
  ],
  'delta-all': [['    if (base.sigs.get(m.id) !== memberSig(m)) changed.push(m)', '    changed.push(m)']],
  'no-gone': [['  for (const id of base.sigs.keys()) if (!ids.has(id)) gone.push(id)', '  void ids']],
  'always-send': [['    if (!d.changed.length && !d.gone.length) return null', '    void d']],
  'rev-fixed': [
    [
      '    return { t: \'plus_members_delta\', rev: nextRev(), changed: d.changed, gone: d.gone }',
      '    return { t: \'plus_members_delta\', rev: 0, changed: d.changed, gone: d.gone }'
    ]
  ],
  'drop-removed': [
    [
      '    for (const ref of meta.members) members.push(memberEntry(ref, meta.id, parentName))',
      '    for (const ref of meta.members) if (!ref.removed) members.push(memberEntry(ref, meta.id, parentName))'
    ]
  ],
  'history-any-session': [['  if (!s || !s.parentId) return null', '  if (!s) return null']],
  'live-not-member': [
    [
      "  return { t: 'plus_member_history', memberId, messages, start, end, total: end, live: true }",
      "  return { t: 'history', sid: memberId, messages, start, end, total: end, live: true }"
    ]
  ],
  'subscribe-always': [['  if (r.subscribe) conn.viewing = r.frame.memberId', '  conn.viewing = r.frame.memberId']],
  /* 手机端任务消息漏 note（用户报的现象）：改回「只拼标题 + 用户原话」→ H21 / H22 必须变红 */
  'no-task-note': [
    [
      "    let text = m.task ? [m.task.title, m.task.quote, m.task.note].filter(Boolean).join('\\n\\n') || m.text : m.text",
      "    let text = m.task ? [m.task.title, m.task.quote].filter(Boolean).join('\\n') || m.text : m.text"
    ]
  ],
  /* #154：把「群会话暂不下发」从 visible() 里拿掉（退回只看 parentId）→ 群会话会漏进手机端列表，A17b 必须变红 */
  'group-visible': [['    return !m.parentId && m.group !== true', '    return !m.parentId']]
}

/* 注入改哪个文件：原有一律改 `remote/web/members.ts`（历史与增量口径）；任务消息投影在 `views.ts` 的 user 分支。 */
const BREAK_TARGETS = {
  'no-task-note': /web[\\/]views\.ts$/,
  'group-visible': /web[\\/]adapter\.ts$/
}

/**
 * `--break` 指向 `adapter.ts` 时，把注入改法应用到内存副本（只影响本判据的静态/行为断言，不写仓库文件）。
 * `null` 表示本次注入不改 adapter：调用方按原样读。
 */
function applyAdapterBreak(src) {
  const target = BREAK_TARGETS[BREAK]
  if (!BREAK || !target || !target.test(path.join(WEB, 'adapter.ts'))) return src
  let out = src
  for (const [from, to] of BREAKS[BREAK]) {
    if (!out.includes(from)) throw new Error(`--break=${BREAK} 的锚点在 adapter.ts 找不到：${from.slice(0, 60)}`)
    out = out.replace(from, to)
  }
  return out
}

/* ── 构建 bundle（真 chat-store / chat-state / views，不桩业务模块） ─────────────── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as M from ${JSON.stringify(path.join(WEB, 'members.ts'))}`,
      `export * as state from ${JSON.stringify(path.join(SVC, 'chat-state.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as rw from ${JSON.stringify(path.join(SHARED, 'remote-web.ts'))}`,
      `export * as rwp from ${JSON.stringify(path.join(SHARED, 'remote-web-plus.ts'))}`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    const edits = BREAKS[BREAK]
    if (!edits) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: BREAK_TARGETS[BREAK] || /remote[\\/]web[\\/]members\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          for (const [from, to] of edits) {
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
  const M = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  return M
}

/* ── 静态：协议帧、类型与 adapter 接线 ───────────────────────────────────────── */

function statics() {
  const rw = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web.ts'), 'utf8'))
  const rwp = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))
  const adSrc = fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8')
  const ad = stripComments(adSrc)
  const mb = stripComments(fs.readFileSync(path.join(WEB, 'members.ts'), 'utf8'))

  yes('A1 PlusFeature 多了 members', /export type PlusFeature = [^\n]*'members'/.test(rwp))
  yes(
    'A2 有 plus_member_session 请求帧（memberId / before / limit）',
    /\|\s*\{\s*t:\s*'plus_member_session';\s*memberId:\s*string;\s*before\?:\s*number;\s*limit\?:\s*number\s*\}/.test(rwp)
  )
  yes('A3 有 plus_members 快照帧（rev / members）', /\|\s*\{\s*t:\s*'plus_members';\s*rev:\s*number;\s*members:\s*PlusMemberEntry\[\]\s*\}/.test(rwp))
  yes(
    'A4 有 plus_members_delta 增量帧（rev / changed / gone）',
    /\|\s*\{\s*t:\s*'plus_members_delta';\s*rev:\s*number;\s*changed:\s*PlusMemberEntry\[\];\s*gone:\s*string\[\]\s*\}/.test(rwp)
  )
  const hist = rwp.slice(rwp.indexOf("t: 'plus_member_history'"))
  yes(
    'A5 有 plus_member_history 帧（复用 WebMessage 与 start/end/total/live）',
    /messages:\s*WebMessage\[\]/.test(hist) && /start:\s*number/.test(hist) && /end:\s*number/.test(hist) && /total:\s*number/.test(hist) && /live\?:\s*true/.test(hist)
  )
  const entry = rwp.slice(rwp.indexOf('export interface PlusMemberEntry'), rwp.indexOf('export interface PlusMemberEntry') + 1200)
  const reqFields = ['id: string', 'parentSid: string', 'parentName: string', 'name: string', 'origin:', 'personaId: string', 'runtime: PlusMemberRuntime']
  yes('A6 PlusMemberEntry 字段齐全（含可选的 duty / shape / task / last / removed）', reqFields.every((f) => entry.includes(f)) && ['duty?', 'shape?', 'task?', 'last?', 'removed?'].every((f) => entry.includes(f)), reqFields.filter((f) => !entry.includes(f)).join(','))
  yes(
    'A7 PlusMemberRuntime / State / Wait / Last 定义齐全',
    /export type PlusMemberState = 'idle' \| 'working' \| 'waiting-user'/.test(rwp) &&
      /export type PlusMemberWait = 'ask' \| 'plan' \| 'mount' \| 'dispatch'/.test(rwp) &&
      /export interface PlusMemberRuntime \{/.test(rwp) &&
      /export interface PlusMemberLast \{/.test(rwp) &&
      /status: MemberRunStatus/.test(rwp)
  )
  yes('A8 协议不升版（PLUS_PROTOCOL_VERSION / WEB_PROTOCOL_VERSION 仍为 1）', /export const WEB_PROTOCOL_VERSION = 1\b/.test(rw) && /export const PLUS_PROTOCOL_VERSION = 1\b/.test(rwp))
  yes('A9 caps 声明 members 能力', /features:\s*\[[^\]]*'members'[^\]]*\]/.test(ad))
  yes(
    'A10 adapter 分派 plus_member_session 到 handleMemberSession',
    /case 'plus_member_session':\s*\n\s*handleMemberSession\(conn, f\.memberId, f\.before, f\.limit\)/.test(ad)
  )
  const authAt = ad.indexOf('if (!did) return conn.close()')
  const caseAt = ad.indexOf("case 'plus_member_session':")
  yes('A11 plus_member_session 分派在已认证连接检查之后', authAt > 0 && caseAt > authAt, `auth=${authAt} case=${caseAt}`)
  const snapCalls = ad.match(/this\.membersFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/g) || []
  const pushCalls = ad.match(/await this\.pushPlusSnapshot\(conn\)/g) || []
  yes(
    'A12 hello 与 refresh 各发一次成员快照（两处共用 pushPlusSnapshot，体内只调一次）',
    snapCalls.length === 1 && pushCalls.length === 2,
    `快照=${snapCalls.length} 调用=${pushCalls.length}`
  )
  yes(
    'A13 成员快照紧跟 caps（#219 提到看板快照之前），模型快照排最后并 await',
    /conn\.send\(this\.capsFrame\(\)\)\n\s*(?:this\.previewFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?(?:this\.updateFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*)?this\.membersFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*this\.boardFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*this\.requestsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*await this\.modelsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/.test(
      ad
    )
  )
  yes(
    'A14 订阅成员变化：会话事件（按 memberStateChanged 过滤）+ onSessionsChanged + stop',
    /if \(memberStateChanged\(p\.event\.type\)\) this\.membersFeed\.schedule\(\)/.test(ad) &&
      /onSessionsChanged\(\(\) => \{[\s\S]*?this\.membersFeed\.schedule\(\)[\s\S]*?\}\)/.test(ad) &&
      /this\.membersFeed\.stop\(\)/.test(ad)
  )
  yes(
    'A15 pushTurn：成员会话走 memberLiveFrame，主对话仍是 history 帧',
    /getSession\(sid\)\?\.parentId\s*\n\s*\? memberLiveFrame\(sid, messages, start, all\.length\)\s*\n\s*: \{ t: 'history', sid, messages, start, end: all\.length, total: all\.length, live: true \}/.test(ad) &&
      /t: 'plus_member_history', memberId, messages, start, end, total: end, live: true/.test(mb)
  )
  yes(
    'A16 pushSession：成员会话不再广播 session_gone（只有真没了才发）',
    (() => {
      // 只断言「真没了才广播 session_gone、其后紧跟成员会话的静默返回」；forget 归 check-plus-chat-stream 的 S15 管，免得挪个位置就无关变红。
      const at = ad.indexOf('if (!m) {')
      const brace = at >= 0 ? ad.indexOf('{', at) : -1
      const body = brace >= 0 ? sliceBraced(ad, brace) : null
      if (!body) return false
      const after = ad.slice(brace + body.length)
      return /return this\.broadcast\(\{ t: 'session_gone', sid \}\)/.test(body) && /^\s*if \(!this\.visible\(m\)\) return/.test(after)
    })()
  )
  /*
   * A17 / A17b：手机端会话列表的口径。
   * #154 起 `visible()` 必须连群会话一起挡（手机端群聊还没做，暂不下发）：`return !m.parentId && m.group !== true`。
   * A17 是静态守口径 + 理由注释（注释被删也红）；A17b 直接拿 `visible()` 的方法体跑夹具，验行为。
   * `--break=group-visible` 只在内存副本里改代码（A17b 读注入副本），所以它只红 A17b、不影响 A17 的原文守门——
   * 这样即使有人改坏注释，A17 也仍会独立红。
   */
  const visReasonKept =
    adSrc.includes('成员会话不发；**群会话（#154）本阶段也不发**') && adSrc.includes('手机端群聊还没做')
  const visNewLiteral = /private visible\(m: ChatSessionMeta\): boolean \{\n\s*return !m\.parentId && m\.group !== true\n\s*\}/.test(
    ad
  )
  yes(
    'A17 原版 visible() 口径（#154 起）：成员会话与群会话都不进原版手机列表，且「群会话暂不下发」的理由注释仍在',
    visNewLiteral && visReasonKept,
    JSON.stringify({ literal: visNewLiteral, reasonKept: visReasonKept })
  )
  const adBreak = stripComments(applyAdapterBreak(adSrc))
  const visBody = (() => {
    const at = adBreak.indexOf('private visible(m: ChatSessionMeta): boolean')
    if (at < 0) return null
    const brace = adBreak.indexOf('{', at)
    return brace < 0 ? null : sliceBraced(adBreak, brace)
  })()
  const visRun = (() => {
    if (!visBody) return null
    let fn
    try {
      fn = new Function('m', visBody) // eslint-disable-line no-new-func -- 跑被测方法体本身，不执行外部输入
    } catch {
      return null
    }
    const fixtures = [
      { name: '普通会话', m: { id: 's1', title: '普通' }, want: true },
      { name: '成员会话', m: { id: 's2', title: '成员', parentId: 'p1' }, want: false },
      { name: '群会话', m: { id: 'g1', title: '群', group: true }, want: false },
      { name: '群里的团队会话', m: { id: 'g2', title: '团队', parentId: 'g1', group: false }, want: false },
      { name: '群的成员会话', m: { id: 'g3', title: '群成员', parentId: 'g1', group: true }, want: false }
    ]
    const rows = fixtures.map((f) => ({ name: f.name, got: fn(f.m) === true, want: f.want }))
    return { rows, ok: rows.every((r) => r.got === r.want) }
  })()
  yes(
    'A17b 行为：按 visible() 判定路径，手机端列表只留普通会话（群会话 / 成员会话都不出现）',
    !!visRun && visRun.ok,
    visRun ? JSON.stringify(visRun.rows) : '取不到 visible() 方法体'
  )
  yes(
    'A18 原版 history 帧仍按页下发（分页上限 200 / HISTORY_PAGE 未改），#203 起再经 fitToBudget 裁页',
    /conn\.send\(\{ t: 'history', sid, messages: page\.messages, start: page\.start, end, total: all\.length \}\)/.test(ad) &&
      /const page = fitToBudget\(messages, start, \{ t: 'history', sid, start, end, total: all\.length \}\)/.test(ad) &&
      /const n = typeof limit === 'number' && limit > 0 \? Math\.min\(limit, 200\) : HISTORY_PAGE/.test(ad)
  )
  yes(
    'A19 成员会话消息复用主对话的归约（loadDisplay + toWebRange），不另造消息结构',
    /loadDisplay\(id\)/.test(mb) && /toWebRange\(all, start, end, busySessions\.has\(id\), id\)/.test(mb) && /messages:\s*WebMessage\[\]/.test(mb)
  )
  /* 原版 mobile/ 不引用 plus 成员帧（经通用扩展点接入）；旧手机靠 onFrame 的 default 忽略不认识的帧。 */
  const mobileDir = path.join(SRC, 'mobile')
  const hits = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(ent.name)) {
        const src = stripComments(fs.readFileSync(full, 'utf8'))
        if (/plus_member|plus_members/.test(src)) hits.push(path.relative(SRC, full))
      }
    }
  }
  walk(mobileDir)
  yes('A20 原版 mobile/ 不引用 plus 成员帧（经通用扩展点接入）', hits.length === 0, hits.join(','))
  const appTsx = stripComments(fs.readFileSync(path.join(mobileDir, 'App.tsx'), 'utf8'))
  yes('A21 旧手机的 onFrame 有 default 分支（不认识的帧直接忽略）', /const onFrame[\s\S]*?switch \(f\.t\) \{[\s\S]*?default:/.test(appTsx))
}

/* ── 主流程 ─────────────────────────────────────────────────────────────────── */

async function main() {
  console.log(`# plus 成员与成员会话后端判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  statics()

  const B = await build()
  const M = B.M
  const S = B.state
  const store = B.store

  /* ── 1. 空态（还没建任何会话） ───────────────────────────────────────────── */
  eq('E1 没有会话时成员为空数组', M.readMembersState(), { members: [] })
  eq('E2 空态快照帧', M.snapshotFrame(M.readMembersState(), 3), { t: 'plus_members', rev: 3, members: [] })
  eq('E3 空对空没有增量', M.diffMembers(M.baselineOf({ members: [] }), { members: [] }), { changed: [], gone: [] })
  const emptyFrames = []
  const emptyFeed = new M.MembersFeed(() => (f) => emptyFrames.push(f))
  emptyFeed.snapshotTo((f) => emptyFrames.push(f))
  yes('E4 空态快照发一帧（members=[]）', emptyFrames.length === 1 && emptyFrames[0].t === 'plus_members' && emptyFrames[0].members.length === 0, JSON.stringify(emptyFrames))
  emptyFeed.schedule()
  await sleep(380)
  yes('E5 空态无变化不发增量', emptyFrames.length === 1, `frames=${emptyFrames.length}`)
  emptyFeed.stop()

  /* 无基线（没收到过快照）时 schedule 不发 */
  const noBaseFrames = []
  const noBaseFeed = new M.MembersFeed(() => (f) => noBaseFrames.push(f))
  noBaseFeed.schedule()
  await sleep(380)
  yes('E6 没收到过快照（无基线）时不发增量', noBaseFrames.length === 0, `frames=${noBaseFrames.length}`)
  noBaseFeed.stop()

  /* ── 2. 夹具：主对话名单 + 成员会话（真 chat-store） ─────────────────────── */
  const T = 1700000000000
  const MAIN1 = 'sess_main1'
  const MAIN2 = 'sess_main2'
  const A1 = 'mem_a1'
  const A2 = 'mem_a2'
  const A3 = 'mem_a3'
  const B1 = 'mem_b1'
  const LONG = 'mem_long'

  const mk = (id, o = {}) => {
    const s = store.ensureSession(id, { personaId: o.personaId || 'general' })
    s.title = o.title ?? ''
    s.createdAt = T
    s.updatedAt = o.updatedAt ?? T
    s.messages = o.messages ?? []
    if (o.parentId) s.parentId = o.parentId
    if (o.members) s.members = o.members
    store.save(id)
    return s
  }

  /* 成员会话（parentId 指向主对话）；A1 带一段对话（供历史判据用） */
  mk(A1, {
    title: '前端',
    parentId: MAIN1,
    updatedAt: T + 5,
    messages: [
      { role: 'user', content: '改按钮样式' },
      { role: 'assistant', content: [{ type: 'text', text: '结论正文' }] }
    ]
  })
  mk(A2, { title: '后端', parentId: MAIN1, updatedAt: T + 4 })
  mk(A3, { title: '验收', parentId: MAIN1, updatedAt: T + 3 })
  mk(B1, { title: '审查', parentId: MAIN2, updatedAt: T + 2 })
  mk(LONG, {
    title: '长对话',
    parentId: MAIN1,
    updatedAt: T + 1,
    messages: Array.from({ length: 45 }, (_, i) =>
      i % 2 === 0 ? { role: 'user', content: 'u' + i } : { role: 'assistant', content: [{ type: 'text', text: 'a' + i }] }
    )
  })

  /* 主对话一：3 位成员（1 位正常带任务与最近交差、1 位 @ 加入且已移除、1 位既没职责也没任务） */
  mk(MAIN1, {
    title: '主对话一',
    updatedAt: T + 10,
    members: [
      {
        sessionId: A1,
        name: '前端',
        origin: 'created',
        personaId: 'general',
        root: null,
        duty: '负责前端',
        shape: 'blob',
        addedAt: T,
        task: '改按钮样式',
        last: { text: '很长的结论原文不该进列表', at: T + 9, status: 'done', task: '改按钮样式' }
      },
      {
        sessionId: A2,
        name: '后端',
        origin: 'mention',
        personaId: 'backend',
        root: '/x/backend',
        duty: '负责后端',
        addedAt: T,
        removed: true
      },
      { sessionId: A3, name: '验收', origin: 'created', personaId: 'general', root: null, duty: '', addedAt: T }
    ]
  })
  /* 主对话二：没标题（回退「新对话」），1 位成员 */
  mk(MAIN2, {
    title: '',
    updatedAt: T + 8,
    members: [{ sessionId: B1, name: '审查', origin: 'created', personaId: 'general', root: null, duty: '审查代码', addedAt: T }]
  })

  /* ── 3. 快照字段齐全 ────────────────────────────────────────────────────── */
  const st0 = M.readMembersState()
  const byId = (st) => Object.fromEntries(st.members.map((m) => [m.id, m]))
  const m0 = byId(st0)
  eq('S1 成员数（4 位，含已移除的；成员会话自身不算）', st0.members.length, 4)
  eq('S2 成员 id 集合', Object.keys(m0).sort(), [A1, A2, A3, B1].sort())
  eq('S3 成员 id 不重复', new Set(st0.members.map((m) => m.id)).size, 4)
  eq(
    'S4 A1 全字段（id / parent / name / duty / origin / personaId / shape / task / last / runtime）',
    m0[A1],
    {
      id: A1,
      parentSid: MAIN1,
      parentName: '主对话一',
      name: '前端',
      duty: '负责前端',
      origin: 'created',
      personaId: 'general',
      shape: 'blob',
      task: '改按钮样式',
      last: { status: 'done', at: T + 9, task: '改按钮样式' },
      runtime: { state: 'idle' }
    }
  )
  yes('S5 last 不带结论原文（只留 status / at / task）', !('text' in m0[A1].last), JSON.stringify(m0[A1].last))
  eq(
    'S6 A2 已移除的成员仍在（removed:true，mention 来源，无 task / last / shape）',
    m0[A2],
    {
      id: A2,
      parentSid: MAIN1,
      parentName: '主对话一',
      name: '后端',
      duty: '负责后端',
      origin: 'mention',
      personaId: 'backend',
      removed: true,
      runtime: { state: 'idle' }
    }
  )
  eq(
    'S7 A3 没职责没任务：duty / task / last / shape 都不出现，runtime 只有 state',
    m0[A3],
    { id: A3, parentSid: MAIN1, parentName: '主对话一', name: '验收', origin: 'created', personaId: 'general', runtime: { state: 'idle' } }
  )
  eq('S8 主对话没标题时 parentName 回退「新对话」', { parentSid: m0[B1].parentSid, parentName: m0[B1].parentName }, { parentSid: MAIN2, parentName: '新对话' })
  const snap = M.snapshotFrame(st0, 7)
  yes('S9 快照帧形状（plus_members / rev / members）', snap.t === 'plus_members' && snap.rev === 7 && snap.members.length === 4 && snap.members === st0.members)
  yes('S10 指纹：同一状态两次算出来一样', M.memberSig(m0[A1]) === M.memberSig(byId(M.readMembersState())[A1]))

  /* ── 4. 运行态 ───────────────────────────────────────────────────────────── */
  const rt = (id) => byId(M.readMembersState())[id].runtime
  eq('R1 空闲：只有 state=idle', rt(A1), { state: 'idle' })
  S.busySessions.set(A1, 'turn-1')
  S.busySince.set(A1, 12345)
  eq('R2 工作中：state=working + since + task', rt(A1), { state: 'working', since: 12345, task: '改按钮样式' })
  S.busySince.delete(A1)
  eq('R3 工作中没有 since 时不带 since 字段', rt(A1), { state: 'working', task: '改按钮样式' })
  S.busySince.set(A1, 12345)
  /* 等用户处理优先于工作中（同电脑端 MemberBar：停下等你的卡时不再显示工作中） */
  S.pendingAsk.set('k-ask', { resolve() {}, turnId: 'turn-1', sessionId: A1 })
  eq('R4 等用户回答：waiting-user + wait=ask（优先于工作中），仍带任务标题', rt(A1), { state: 'waiting-user', wait: 'ask', task: '改按钮样式' })
  S.pendingAsk.delete('k-ask')
  S.pendingPlan.set('k-plan', { resolve() {}, turnId: 'turn-1', sessionId: A1 })
  eq('R5 等用户批准计划：wait=plan', rt(A1).state + ':' + rt(A1).wait, 'waiting-user:plan')
  S.pendingPlan.delete('k-plan')
  S.pendingMount.set('k-mount', { resolve() {}, turnId: 'turn-1', sessionId: A1 })
  eq('R6 等用户选文件夹：wait=mount', rt(A1).state + ':' + rt(A1).wait, 'waiting-user:mount')
  S.pendingMount.delete('k-mount')
  S.pendingDispatch.set('k-disp', { resolve() {}, turnId: 'turn-1', sessionId: A1, askedAt: T })
  eq('R7 等用户确认提议派发：wait=dispatch', rt(A1).state + ':' + rt(A1).wait, 'waiting-user:dispatch')
  S.pendingDispatch.delete('k-disp')
  /* 别的会话的等待不影响这位成员 */
  S.pendingAsk.set('k-other', { resolve() {}, turnId: 't2', sessionId: B1 })
  eq('R8 别的成员的等待不串到 A1', rt(A1), { state: 'working', since: 12345, task: '改按钮样式' })
  eq('R9 B1 自己在等回答', rt(B1), { state: 'waiting-user', wait: 'ask' })
  S.pendingAsk.delete('k-other')
  /* 等主智能体答复（ask_main）不算等用户 */
  S.busySessions.delete(A1)
  S.busySince.delete(A1)
  S.pendingAskMain.set('k-main', { resolve() {}, turnId: 't3', sessionId: A1 })
  eq('R10 等主智能体答复（pendingAskMain）不算等用户', rt(A1), { state: 'idle' })
  S.pendingAskMain.delete('k-main')
  eq('R11 清理后回到空闲', rt(A1), { state: 'idle' })

  /* ── 5. 成员会话历史 ─────────────────────────────────────────────────────── */
  const p1 = M.memberHistoryPage(A1, undefined, undefined)
  yes('H1 成员会话最新一页：subscribe=true', !!p1 && p1.subscribe === true)
  eq(
    'H2 帧形状（plus_member_history / memberId / start / end / total）',
    { t: p1.frame.t, memberId: p1.frame.memberId, start: p1.frame.start, end: p1.frame.end, total: p1.frame.total, live: p1.frame.live },
    { t: 'plus_member_history', memberId: A1, start: 0, end: 2, total: 2, live: undefined }
  )
  eq(
    'H3 消息与主对话同形（WebMessage：user text / assistant parts）',
    p1.frame.messages,
    [{ id: '0', role: 'user', text: '改按钮样式' }, { id: '1', role: 'assistant', parts: [{ k: 'text', text: '结论正文' }] }]
  )
  yes('H4 成员会话不认主对话：memberHistoryPage(主对话) → null', M.memberHistoryPage(MAIN1, undefined, undefined) === null)
  yes('H5 不存在的成员 / 非法入参 → null', M.memberHistoryPage('nope', undefined, undefined) === null && M.memberHistoryPage(123, undefined, undefined) === null && M.memberHistoryPage('', undefined, undefined) === null)
  const pRemoved = M.memberHistoryPage(A2, undefined, undefined)
  yes('H6 已移除的成员会话仍可看（只读历史，subscribe=true）', !!pRemoved && pRemoved.subscribe === true && pRemoved.frame.memberId === A2 && pRemoved.frame.total === 0)
  const pLong = M.memberHistoryPage(LONG, undefined, undefined)
  eq('H7 默认每页 40 条（45 条 → 最新一页 5..45）', { s: pLong.frame.start, e: pLong.frame.end, t: pLong.frame.total, n: pLong.frame.messages.length, sub: pLong.subscribe }, { s: 5, e: 45, t: 45, n: 40, sub: true })
  eq('H8 第一条是第 5 条消息（id=5，assistant）', { id: pLong.frame.messages[0].id, role: pLong.frame.messages[0].role, text: pLong.frame.messages[0].parts[0].text }, { id: '5', role: 'assistant', text: 'a5' })
  const pOlder = M.memberHistoryPage(LONG, 5, undefined)
  eq('H9 before 往前翻页：0..5，subscribe=false', { s: pOlder.frame.start, e: pOlder.frame.end, n: pOlder.frame.messages.length, sub: pOlder.subscribe }, { s: 0, e: 5, n: 5, sub: false })
  eq('H10 limit=2 的最新一页：43..45', { s: M.memberHistoryPage(LONG, undefined, 2).frame.start, e: M.memberHistoryPage(LONG, undefined, 2).frame.end }, { s: 43, e: 45 })
  eq('H11 before 超过 total 夹到 total', { s: M.memberHistoryPage(LONG, 999, 3).frame.start, e: M.memberHistoryPage(LONG, 999, 3).frame.end }, { s: 42, e: 45 })
  const pZero = M.memberHistoryPage(LONG, 0, 5)
  eq('H12 before=0：空页、subscribe=false', { s: pZero.frame.start, e: pZero.frame.end, n: pZero.frame.messages.length, sub: pZero.subscribe }, { s: 0, e: 0, n: 0, sub: false })
  eq('H13 limit 非正数回落到默认 40', M.memberHistoryPage(LONG, undefined, 0).frame.messages.length, 40)
  eq('H14 limit 过大夹到 200（45 条全给）', M.memberHistoryPage(LONG, undefined, 99999).frame.messages.length, 45)

  /* handleMemberSession：订阅记在连接上、老页不记、非成员回 err/gone */
  const connA = { viewing: undefined, sent: [], send(f) { this.sent.push(f) } }
  M.handleMemberSession(connA, A1, undefined, undefined)
  yes('H15 handleMemberSession 最新一页：回帧 + conn.viewing=memberId', connA.sent.length === 1 && connA.sent[0].t === 'plus_member_history' && connA.viewing === A1, JSON.stringify(connA.viewing))
  const connB = { viewing: undefined, sent: [], send(f) { this.sent.push(f) } }
  M.handleMemberSession(connB, A1, 1, undefined)
  yes('H16 handleMemberSession 翻老页：回帧但不动 conn.viewing', connB.sent.length === 1 && connB.sent[0].t === 'plus_member_history' && connB.viewing === undefined)
  const connC = { viewing: MAIN1, sent: [], send(f) { this.sent.push(f) } }
  M.handleMemberSession(connC, MAIN1, undefined, undefined)
  yes(
    'H17 不是成员会话 → err/gone，conn.viewing 不变',
    connC.sent.length === 1 && connC.sent[0].t === 'err' && connC.sent[0].code === 'gone' && connC.viewing === MAIN1,
    JSON.stringify(connC.sent[0])
  )
  /* 进行中推送帧（live） */
  const lf = M.memberLiveFrame(A1, [{ id: '1', role: 'user', text: 'x' }], 1, 2)
  eq('H18 进行中推送帧：plus_member_history + live:true + total=end', lf, {
    t: 'plus_member_history',
    memberId: A1,
    messages: [{ id: '1', role: 'user', text: 'x' }],
    start: 1,
    end: 2,
    total: 2,
    live: true
  })
  /* 事件过滤：只有会改运行态的会话事件才触发成员帧 */
  const on = ['turn_start', 'done', 'error', 'ask_user', 'plan_review', 'mount_request', 'dispatch_request', 'interaction_resolved']
  const off = ['text_delta', 'thinking_delta', 'tool_call', 'tool_result', 'auto_retry', 'reconnecting', 'member_report', 'todos', 'insert']
  yes('H19 memberStateChanged：回合与交互卡事件触发', on.every((t) => M.memberStateChanged(t) === true), on.filter((t) => !M.memberStateChanged(t)).join(','))
  yes('H20 memberStateChanged：正文流等不触发', off.every((t) => M.memberStateChanged(t) === false), off.filter((t) => M.memberStateChanged(t)).join(','))

  /* ── 5b. 任务消息投影：主智能体派来的任务要带上任务说明（note） ──────────────
   * 用户报的现象：电脑端看得到整段任务说明，手机端只剩一行标题。根因在 `views.ts` 的 user 分支只拼了
   * `title` + `quote`（旧记录的「用户原话」），漏了 `note`（主智能体写的任务说明，即 `member_send` 的 message）。
   * 这里走真 `chat-display` 解析 + 真 `views` 投影（与手机端同一条路），断言 text 里 title / note 都在、顺序与 PC 一致。
   */
  const TASK_MEMBER = 'mem_task'
  const TASK_NOTE = '先把 #193 之外的独立验收边界过一遍：谁改的哪一块、回滚点在哪，然后按条给结论。'
  mk(TASK_MEMBER, {
    title: '验收',
    parentId: MAIN1,
    updatedAt: T + 6,
    messages: [
      {
        role: 'user',
        content: `⟦deva:member-task⟧【主智能体派来的任务】实现中卡独立验收（除 #193）\n\n【任务说明】\n${TASK_NOTE}`
      }
    ]
  })
  const pTask = M.memberHistoryPage(TASK_MEMBER, undefined, undefined)
  eq(
    'H21 任务消息投影：标题 + 任务说明（note）都在 text 里，顺序 title → note',
    pTask && pTask.frame.messages[0] && pTask.frame.messages[0].text,
    `实现中卡独立验收（除 #193）\n\n${TASK_NOTE}`
  )
  /* 旧记录还带「用户原话」段：顺序 title → quote → note（同 PC 的 quote 分支，缺一不可） */
  mk('mem_task_old', {
    title: '前端',
    parentId: MAIN1,
    updatedAt: T + 7,
    messages: [
      {
        role: 'user',
        content: '⟦deva:member-task⟧【主智能体派来的任务】改按钮样式\n\n【用户原话】\n把提交按钮改成蓝色\n\n【任务说明】\n顺手把圆角统一到 6px'
      }
    ]
  })
  const pOld = M.memberHistoryPage('mem_task_old', undefined, undefined)
  eq(
    'H22 旧记录（带用户原话）：标题 → 原话 → 说明 三段都在且顺序不变',
    pOld && pOld.frame.messages[0] && pOld.frame.messages[0].text,
    '改按钮样式\n\n把提交按钮改成蓝色\n\n顺手把圆角统一到 6px'
  )

  /* ── 6. 增量只带变化成员（MembersFeed 状态机） ───────────────────────────── */
  const frames = []
  let live = true
  const feed = new M.MembersFeed(() => (live ? (f) => frames.push(f) : null))
  feed.snapshotTo((f) => frames.push(f))
  yes('D1 快照一帧 plus_members（rev=1，4 位成员）', frames.length === 1 && frames[0].t === 'plus_members' && frames[0].rev === 1 && frames[0].members.length === 4, `frames=${frames.length}`)
  feed.schedule()
  await sleep(380)
  yes('D2 无变化不发帧', frames.length === 1, `frames=${frames.length}`)

  /* 改一位成员的任务 → 增量只带它 */
  const main1 = store.getSession(MAIN1)
  main1.members[0].task = '新任务'
  store.save(MAIN1)
  feed.schedule()
  await sleep(380)
  const dAt = (arr, i) => arr[i] || { rev: undefined, changed: [], gone: [] }
  yes('D3 改一位成员：发一帧 plus_members_delta（rev=2）', frames.length === 2 && frames[1].t === 'plus_members_delta' && frames[1].rev === 2, `frames=${frames.length}`)
  eq('D4 增量只带变了的 A1（changed 1 位、gone 空）', { ids: dAt(frames, 1).changed.map((m) => m.id), gone: dAt(frames, 1).gone }, { ids: [A1], gone: [] })
  eq('D5 增量里的 A1 是新任务', dAt(frames, 1).changed[0] && dAt(frames, 1).changed[0].task, '新任务')
  feed.schedule()
  await sleep(380)
  yes('D6 增量后基线跟上：再调度不发帧', frames.length === 2, `frames=${frames.length}`)

  /* 只改运行态也进增量 */
  S.busySessions.set(A3, 'turn-x')
  S.busySince.set(A3, 777)
  feed.schedule()
  await sleep(380)
  yes('D7 只改运行态：发增量（rev=3）', frames.length === 3 && frames[2].rev === 3, `frames=${frames.length}`)
  eq('D8 增量的 A3 是 working + since', { ids: dAt(frames, 2).changed.map((m) => m.id), rt: dAt(frames, 2).changed[0] && dAt(frames, 2).changed[0].runtime }, { ids: [A3], rt: { state: 'working', since: 777 } })
  S.busySessions.delete(A3)
  S.busySince.delete(A3)
  feed.schedule()
  await sleep(380)
  eq('D9 运行态结束：再发一帧（A3 回到 idle，rev=4）', { rev: dAt(frames, 3).rev, ids: dAt(frames, 3).changed.map((m) => m.id), rt: dAt(frames, 3).changed[0] && dAt(frames, 3).changed[0].runtime }, { rev: 4, ids: [A3], rt: { state: 'idle' } })

  /* 去抖：连打多次 schedule 只发一帧 */
  const before = frames.length
  main1.members[0].task = '去抖任务1'
  store.save(MAIN1)
  feed.schedule()
  feed.schedule()
  main1.members[0].task = '去抖任务2'
  store.save(MAIN1)
  feed.schedule()
  await sleep(380)
  yes('D10 去抖：连打多次只发一帧（rev=5）', frames.length === before + 1 && frames[before].rev === 5, `frames=${frames.length}`)
  eq('D11 去抖后带的是最后一次的值', dAt(frames, before).changed[0] && dAt(frames, before).changed[0].task, '去抖任务2')

  /* 成员整项没了 → gone（主对话二名单清空） */
  const main2 = store.getSession(MAIN2)
  main2.members = []
  store.save(MAIN2)
  feed.schedule()
  await sleep(380)
  eq('D12 成员整项消失 → gone（changed 空）', { rev: dAt(frames, 5).rev, changed: dAt(frames, 5).changed.length, gone: dAt(frames, 5).gone }, { rev: 6, changed: 0, gone: [B1] })

  /* 主对话被删：它的成员整项进 gone */
  store.deleteSession(MAIN1)
  feed.schedule()
  await sleep(380)
  eq('D13 主对话被删 → 它的成员全进 gone（A1 / A2 / A3）', { rev: dAt(frames, 6).rev, gone: dAt(frames, 6).gone.slice().sort(), changed: dAt(frames, 6).changed.length }, { rev: 7, gone: [A1, A2, A3].sort(), changed: 0 })
  yes('D14 rev 单调递增（1..7）', frames.map((f) => f.rev).join(',') === '1,2,3,4,5,6,7', frames.map((f) => f.rev).join(','))
  feed.schedule()
  await sleep(380)
  yes('D15 全空了也不发多余帧', frames.length === 7, `frames=${frames.length}`)

  /* 没连接时不发、也不动基线：恢复连接后补发 */
  store.deleteSession(MAIN2)
  const mk2 = (id, o = {}) => {
    const s = store.ensureSession(id, { personaId: 'general' })
    s.title = o.title ?? ''
    s.createdAt = T
    s.updatedAt = T
    s.messages = []
    if (o.members) s.members = o.members
    store.save(id)
    return s
  }
  mk2('sess_main3', {
    title: '第三对话',
    members: [{ sessionId: 'mem_c1', name: 'A', origin: 'created', personaId: 'general', root: null, duty: 'd', addedAt: T }]
  })
  mk2('mem_c1', { title: 'A', parentId: 'sess_main3' })

  const f2 = []
  let online = true
  const feed2 = new M.MembersFeed(() => (online ? (f) => f2.push(f) : null))
  feed2.snapshotTo((f) => f2.push(f))
  eq('D16 新成员快照（1 位）', { t: f2[0].t, rev: f2[0].rev, n: f2[0].members.length }, { t: 'plus_members', rev: 1, n: 1 })
  online = false
  const m3 = store.getSession('sess_main3')
  m3.members[0].task = '离线期间改的任务'
  store.save('sess_main3')
  feed2.schedule()
  await sleep(380)
  yes('D17 没连接时不发帧', f2.length === 1, `frames=${f2.length}`)
  online = true
  feed2.schedule()
  await sleep(380)
  eq('D18 连接恢复后补发增量（基线没被离线那次挪走）', { rev: dAt(f2, 1).rev, ids: dAt(f2, 1).changed.map((m) => m.id), task: dAt(f2, 1).changed[0] && dAt(f2, 1).changed[0].task }, { rev: 2, ids: ['mem_c1'], task: '离线期间改的任务' })

  /* stop 之后不再发 */
  feed2.schedule()
  feed2.stop()
  await sleep(380)
  yes('D19 stop 后不再发帧', f2.length === 2, `frames=${f2.length}`)

  /* ── 7. 协议常量（不升版 = 旧手机 / 旧电脑都能握上手） ───────────────────── */
  yes('P1 PLUS_PROTOCOL_VERSION === 1', B.rwp.PLUS_PROTOCOL_VERSION === 1, String(B.rwp.PLUS_PROTOCOL_VERSION))
  yes('P2 WEB_PROTOCOL_VERSION === 1', B.rw.WEB_PROTOCOL_VERSION === 1, String(B.rw.WEB_PROTOCOL_VERSION))
  yes('P3 新增帧全是 plus_ 前缀（不占用原版帧名）', ['plus_members', 'plus_members_delta', 'plus_member_session', 'plus_member_history'].every((t) => t.startsWith('plus_')))

  console.log(`\n${pass} 通过 / ${fail} 失败`)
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

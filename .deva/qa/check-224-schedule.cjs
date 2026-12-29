#!/usr/bin/env node
/**
 * #224 任务调度优化：默认唤醒档位（普通会话 now / 群会话 group）+ 只读调度表 scheduleOf。
 *
 * 卡面 9 条验收逐条落在下面的 `MATRIX`（唯一事实源：`--list` 打印它，每个 id 都必须有 `check()`）。
 *
 * ## 这份判据是「先写、先红」的（测试前置）
 *
 * 写的时候主进程还没改：`effectiveWake` 的缺省档还是老的（普通会话跟着「成员交差回流」开关走、
 * 群会话 `wake: undefined` 落成 `undefined`），`scheduleOf` 根本还没导出。所以**现在跑必然是红的**：
 * 跑一次把红的结果交回给 Deva，主进程照着这份契约实现，再回来跑绿。
 *
 * ## 契约（主进程按这个签名 / 字段名实现，判据按它断）
 *
 * ### 1. `effectiveWake(main, d)` 的缺省档（`chat-members.ts`）
 *
 *   `d.wake === undefined` 表示「派单时没传 wake」（`parseWake` 对没传的返回 `undefined`，不是 `'never'`）：
 *     · 普通会话（`main?.group !== true`）→ `'now'`（逐项交差即唤醒）
 *     · 群会话（`main.group === true`）→ `'group'`（攒批）
 *   显式档位原样保留：`'now'` → `'now'`；`'group'` → `'group'`；
 *   `'never'` → 开关开（`memberWakeReportOn(main)`）时 `'group'`，开关关时 `'never'`；
 *   群会话 `'never'` 且 `codeChange !== true` → `'never'`（发言档，不经过开关）。
 *
 *   缺省分支的**那一行**必须是：
 *
 *       return main?.group === true ? 'group' : 'now'
 *
 *   `--break=default-group` 的锚点就落在这行（把它改成 `return 'group'`），写法不同会让注入报
 *   「锚点命中 0 次」——不是通过，改实现时把这一行照写。
 *
 * ### 2. `scheduleOf(mainId: string): ScheduleRow[]`（`chat-members.ts` 导出，只读投影、不落盘）
 *
 *     type ScheduleRow = {
 *       sid: string                                   // 成员会话 id；主智能体那一行 = mainId
 *       name: string                                  // 成员名 / 主智能体名（personaName）
 *       role: 'main' | 'member'
 *       state: 'running' | 'waiting' | 'queued' | 'idle'
 *       task: string                                  // 当前项标题（没有则 ''）
 *       wake: MemberWake | null                       // 当前项的唤醒档（经 openTaskWake 归一；没有则 null）
 *       group: string | null                          // 当前项的组（主轮 id）
 *       at: number | null                             // 当前项的派出时间（OpenTask.at，旧记录没有则 null）
 *       since: number | null                          // 已用时起点（busySince）
 *       last: MemberRef['last'] | null                // 最近一次交差
 *       queue: { task: string; wake: MemberWake; group: string; at: number | null }[]  // 排队项（不含当前项）
 *     }
 *
 *   · 会话不存在 / 没有成员且没有名下任务 → 返回 `[]`，不抛；
 *   · 否则第 0 行是主智能体（`role:'main'`，`state` 由 `busySessions.has(mainId)` 派生 running / idle，`queue: []`）；
 *   · 之后每个**未移除**的成员一行（`removed === true` / 不在名单的不出现）；
 *   · 成员 `state`：`busySessions.has(sid)` → `'running'`（在等用户 / 等主智能体答复 → `'waiting'`）；
 *     否则有没做完的 `openTasks` → `'queued'`，再否则 `'idle'`；
 *   · 当前项 = `openTasks[0]`，`queue` = `openTasks.slice(1)`；
 *   · `OpenTask` 新增 `at?: number`（派出时间，`Date.now()`），新派的任务必须写上。
 *
 * ### 3. `member_status` 忙时也要列出排队项（`chat-members.ts` memberStatus）
 *
 *   成员在忙、手上还有排队项时，`content` 里除「正在做」那项外要把排队项全部列出（≥3 项也全列）。
 *
 * ### 4. `member_progress` items 加必有字段 `task: string` / `since: number | null`
 *
 *   `shared/chat-protocol.ts` 的 `MemberProgressGroup.items` 写成必有字段（不加 `?`），拼装处（`memberProgress`）给值。
 *
 * ### 5. `member_send` 描述更新（`members.ts`）
 *
 *   写明：不传 wake 时普通会话默认 `now`（逐项交差即唤醒）、群会话仍是 `group`；显式 `never` / `group` 照旧。
 *
 * ## 反向注入（`--break=<名>`，逐条必须真红；预期外的红报 EXTRA 判失败）
 *
 * 用法：
 *   node .deva/qa/check-224-schedule.cjs                 # 正常跑
 *   node .deva/qa/check-224-schedule.cjs --list          # 只打印用例矩阵
 *   node .deva/qa/check-224-schedule.cjs --break=default-group
 * 退出码：0 全通过（反向 = 预期红的都红了、其余保持绿）；1 有失败 / 注入未就绪 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stub-electron.cjs')
const DIST = path.join(QA, 'dist', 'schedule-224')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const LIST = process.argv.includes('--list')

const MATRIX = {
  E1: { acc: 1, layer: '纯函数', label: 'effectiveWake 缺省档：普通会话 wake 缺省 → now；群会话 wake 缺省 → group；显式 now/group 原样' },
  E2: { acc: 1, layer: '服务', label: '普通会话不传 wake 派两单同组：第一单交差立刻唤醒主智能体（不等第二单）' },
  E3: { acc: 2, layer: '服务', label: '群会话不传 wake 仍按 group 攒批：第一单交差不唤醒，两单都交差才唤醒一次' },
  E4: { acc: 3, layer: '服务', label: "显式 wake:'group' 在普通会话仍按组：第一单不唤醒，两单齐了才唤醒" },
  E5: { acc: 1, layer: '纯函数', label: "显式 wake:'never' 语义保留：开关开 → group，开关关 → never，群发言档（never + 不涉代码）→ never" },

  S1: { acc: 4, layer: '服务', label: '空：没有成员 / 没有 openTasks 时 scheduleOf 返回 []、不抛；未知会话 id 也返回 []' },
  S2: { acc: 1, layer: '服务', label: 'scheduleOf 行结构：主智能体占第 0 行（state 由 busySessions 派生）、成员行含 wake/group/at/since/last，无 openTasks 时 queue 空' },
  S3: { acc: 5, layer: '服务', label: '长：成员忙且排队 3 项 → member_status 列出全部 4 个任务标题，scheduleOf 的 queue 长度 3 且 at 为派出时间' },
  S4: { acc: 6, layer: '服务', label: '错：已 removed / 不在名单的成员不出现在调度表' },
  S5: { acc: 7, layer: '服务', label: '重复：同一状态连调 scheduleOf 两次，结果逐字节一致' },
  S6: { acc: 8, layer: '服务', label: '并发：两个会话的 scheduleOf 互不串（各自只含自己的成员）' },

  P1: { acc: 1, layer: '协议', label: 'MemberProgressGroup.items 含必有字段 task: string 与 since: number | null（不加 ?），拼装处给值' },
  P2: { acc: 1, layer: '文本', label: 'member_send 描述写明缺省档：普通会话不传 wake 默认 now、群会话仍 group' }
}

const BREAKS = ['default-group']
/** 每条反向注入必须变红的断言 id；预期外的红报 EXTRA、预期内没红报 MISSED，都判失败。 */
const BREAK_WANT = {
  /*
   * 缺省档改回 group：普通会话「缺省 → now」的纯函数断言与「立刻唤醒」的行为断言都红。
   * E5 也被打红：它最后一条「开关关的普通会话 wake 缺省应为 now」本身就依赖缺省档（实测注入后红 E1/E2/E5）。
   */
  'default-group': ['E1', 'E2', 'E5']
}
/** 注入锚点：原文必须**命中恰好 1 次**（多一处少一处都直接报错退出）。 */
const BREAK_ANCHOR = {
  'default-group': {
    filter: 'chat-members.ts',
    edits: [["  return main?.group === true ? 'group' : 'now'", "  return 'group'"]]
  }
}

if (LIST) {
  console.log('#224 调度优化用例矩阵（id / 验收条目 / 层 / 断言）')
  for (const [id, e] of Object.entries(MATRIX)) {
    console.log(`  ${id.padEnd(4)} 验收${String(e.acc).padStart(2)} · ${e.layer.padEnd(3)} :: ${e.label}`)
  }
  console.log(`\n共 ${Object.keys(MATRIX).length} 条；反向注入：${BREAKS.join(' / ')}`)
  process.exit(0)
}

if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

const ACTIVE = BREAK ? BREAK_ANCHOR[BREAK] : null
const anchorHits = []

/* 注入锚点先验一遍（命中必须恰好 1 次）：不通过就直接报「未就绪」，不拖到 esbuild 里炸栈。 */
if (ACTIVE) {
  const raw = fs.readFileSync(path.join(SRC, 'main/services', ACTIVE.filter), 'utf8').replace(/\r\n/g, '\n')
  for (const [from] of ACTIVE.edits) {
    const hits = raw.split(from).length - 1
    if (hits !== 1) {
      console.error(
        `反向注入未就绪：--break=${BREAK} 的锚点在 ${ACTIVE.filter} 里命中 ${hits} 次（必须恰好 1 次）。这不是通过。` +
          ' 期望原文：' + JSON.stringify(from) +
          ' 按契约把实现写成这一行（见文件头「契约」），再跑一次确认 ' + BREAK_WANT[BREAK].join(' / ') + ' 变红。'
      )
      process.exit(1)
    }
  }
}

function applyAnchors(text, filterName) {
  if (!ACTIVE || ACTIVE.filter !== filterName) return text
  let out = text
  for (const [from, to] of ACTIVE.edits) {
    const hits = out.split(from).length - 1
    anchorHits.push({ filter: filterName, hits })
    if (hits !== 1)
      throw new Error(
        `--break=${BREAK} 的锚点在 ${filterName} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(from.slice(0, 80))}`
      )
    out = out.replace(from, () => to)
  }
  return out
}

/* ── 临时 DEVA_HOME：绝不碰真实 ~/.deva-plus ── */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-224-schedule-'))
const HOME = path.join(ROOT, 'home')
process.env.DEVA_HOME = HOME
process.env.TEST_HOME = HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
process.env.TEST_APP_PATH = REPO
process.env.ELECTRON_DISABLE_SANDBOX = '1'
fs.mkdirSync(path.join(HOME, 'data', 'chats'), { recursive: true })
fs.writeFileSync(
  path.join(HOME, 'config.json'),
  JSON.stringify(
    {
      models: {
        providers: [{ id: 'p1', adapter: 'openai', apiHost: 'http://127.0.0.1:1', models: [{ id: 'm1' }] }],
        activeModelId: 'p1:m1'
      }
    },
    null,
    2
  )
)

let pass = 0
const fails = []
const seen = new Set()

function ok(id) {
  pass++
  const e = MATRIX[id]
  console.log(`  PASS ${id} [验收${e.acc}·${e.layer}] ${e.label}`)
}
function bad(id, detail) {
  fails.push(id)
  const e = MATRIX[id]
  console.log(`  FAIL ${id} [验收${e.acc}·${e.layer}] ${e.label}  → ${detail === undefined ? '' : JSON.stringify(detail)}`)
}
/** 单条断言：fn 返回 true 通过；返回其它值失败（带细节）；抛错也算失败。 */
function check(id, fn) {
  if (!MATRIX[id]) throw new Error(`断言 id 不在矩阵里：${id}`)
  seen.add(id)
  let r
  try {
    r = fn()
  } catch (err) {
    bad(id, `EXC ${err && err.message}`)
    return
  }
  if (r === true) ok(id)
  else bad(id, r)
}

/** 去掉注释（源码扫描只看真实字段 / 真实文本，别被注释里写的字骗过）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}
/** 读一份源码（注入时先改锚点，静态断言与打包看同一份）。 */
function readRaw(rel) {
  const abs = path.join(SRC, rel)
  const text = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')
  return applyAnchors(text, path.basename(abs))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms, step = 50) {
  const t0 = Date.now()
  for (;;) {
    if (fn()) return true
    if (Date.now() - t0 > ms) return false
    await sleep(step)
  }
}
/** 一条消息的正文（content 可能是字符串或 block 数组）。 */
function textOfMessageContent(content) {
  if (typeof content === 'string') return content
  return (content || []).map((b) => (b && b.kind === 'text' ? b.text : '')).join('')
}

/** 打包主进程模块（不写源码、只在 dist 里出 bundle），用于真调函数。 */
async function buildProbe() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const mods = {
    cm: 'main/services/chat-members.ts',
    members: 'main/services/members.ts',
    store: 'main/services/chat-store.ts',
    turns: 'main/services/chat-turns.ts',
    locks: 'main/services/chat-locks.ts',
    state: 'main/services/chat-state.ts',
    bg: 'main/services/background-tasks.ts',
    wakeReport: 'main/services/member-wake-report.ts'
  }
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  fs.writeFileSync(
    entry,
    Object.entries(mods)
      .map(([k, rel]) => `export * as ${k} from ${JSON.stringify(path.join(SRC, rel))}`)
      .join('\n') + '\n'
  )
  const out = path.join(DIST, 'bundle.cjs')
  const anchorPlugin = {
    name: 'anchors',
    setup(b) {
      if (!ACTIVE) return
      b.onLoad({ filter: new RegExp(ACTIVE.filter.replace(/\./g, '\\.') + '$') }, (args) => {
        const rel = path.relative(SRC, args.path).split(path.sep).join('/')
        return { contents: readRaw(rel), loader: 'ts' }
      })
    }
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error',
    plugins: [anchorPlugin]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return require(out)
}

async function main() {
  const M = await buildProbe()
  const S = M.store
  const cm = M.cm
  const model = { adapter: 'openai', providerId: '', baseURL: '', model: '' }

  const protocolSrc = stripComments(fs.readFileSync(path.join(SRC, 'shared/chat-protocol.ts'), 'utf8'))
  const membersSrc = stripComments(readRaw('main/services/members.ts'))
  const cmSrc = stripComments(readRaw('main/services/chat-members.ts'))

  console.log('#224 任务调度优化：默认唤醒档位 + scheduleOf')
  console.log(`（反向注入：${BREAK || '未开'}；临时 DEVA_HOME：${HOME}）`)

  /* ── 夹具：会话与成员（直接写会话 JSON，不建 worktree / 不跑真回合） ── */

  /**
   * 建一条主会话并落盘；group=true 时带 baseRepo。
   *
   * `deadModel: true`：把本会话的 model 指到不存在的 `p1:nope`，让被唤醒的那一轮在轮前体检
   * （runTurn 的 `resolveAvailability`）就被拦下（`blockedBeforeStart`）立刻收尾。
   * 不这么做的话「交差唤醒」起的那一轮会真发到夹具的 `127.0.0.1:1`，agent-loop 重试 6 次退避
   * 合计约 61 秒，乙的第二次唤醒要等这一轮结束才轮到——E2 的 4 秒等待窗口就假红了（实测 61.1 秒才出现）。
   */
  function newMain(id, opts = {}) {
    S.ensureSession(id, { personaId: 'p1', focusRoot: null, ...(opts.deadModel ? { model: 'p1:nope' } : {}) })
    const m = S.getSession(id)
    if (opts.group === true) {
      m.group = true
      m.baseRepo = path.join(ROOT, 'base-' + id)
      fs.mkdirSync(m.baseRepo, { recursive: true })
    }
    if (opts.wakeReport === false) m.memberWakeReport = false
    S.save(id)
    return S.getSession(id)
  }
  /** 往主会话名单里加一个成员（并建它的成员会话，parentId 指回主会话）。 */
  function addMember(mainId, sid, name, extra = {}) {
    const main = S.getSession(mainId)
    main.members = [
      ...(main.members || []),
      {
        sessionId: sid,
        name,
        origin: 'created',
        personaId: 'p1',
        root: null,
        duty: name + '的活',
        addedAt: Date.now(),
        ...extra
      }
    ]
    S.save(mainId)
    S.ensureSession(sid, { personaId: 'p1', focusRoot: null })
    const sub = S.getSession(sid)
    sub.parentId = mainId
    S.save(sid)
    return sub
  }
  /** 派一单（不传 wake 表示「没传」，由 effectiveWake 的缺省档决定）。 */
  async function send(mainId, toolId, name, task, turnId, extra = {}) {
    return cm.mainMemberTool(
      mainId,
      { id: toolId, name: 'member_send', args: { member: name, task, message: task + ' 的说明', ...extra } },
      model,
      turnId
    )
  }
  /** 主会话里有没有落下来的通知（deva:notify），可选按关键词过滤。 */
  function noticeOf(mainId, word) {
    const s = S.getSession(mainId)
    if (!s) return []
    return s.messages
      .filter((m) => m.role === 'user')
      .map((m) => textOfMessageContent(m.content))
      .filter((t) => t.includes('deva:notify'))
      .filter((t) => !word || t.includes(word))
  }

  /* ───────── 1. effectiveWake 的档位矩阵（纯函数） ───────── */

  console.log('\n[effectiveWake 档位]')
  const wMainPlain = newMain('w-plain')
  const wMainGroup = newMain('w-group', { group: true })
  const wMainOff = newMain('w-off', { wakeReport: false })
  const wakeOf = (main, d) => {
    if (typeof cm.effectiveWake !== 'function') throw new Error('chat-members 没导出 effectiveWake')
    return cm.effectiveWake(main, d)
  }

  check('E1', () => {
    const p = []
    /* 缺省（没传 wake）：普通会话 now、群会话 group —— #224 的两条新行为 */
    const plainDefault = wakeOf(wMainPlain, { wake: undefined, codeChange: false })
    if (plainDefault !== 'now') p.push(`普通会话 wake 缺省应为 now，实际 ${JSON.stringify(plainDefault)}`)
    const groupDefault = wakeOf(wMainGroup, { wake: undefined, codeChange: false })
    if (groupDefault !== 'group') p.push(`群会话 wake 缺省应为 group，实际 ${JSON.stringify(groupDefault)}`)
    /* 显式档位原样保留 */
    if (wakeOf(wMainPlain, { wake: 'now', codeChange: false }) !== 'now') p.push('显式 now 没保留')
    if (wakeOf(wMainPlain, { wake: 'group', codeChange: false }) !== 'group') p.push('显式 group 没保留')
    if (wakeOf(wMainGroup, { wake: 'now', codeChange: false }) !== 'now') p.push('群会话显式 now 没保留')
    if (wakeOf(wMainGroup, { wake: 'group', codeChange: false }) !== 'group') p.push('群会话显式 group 没保留')
    return p.length === 0 ? true : { p }
  })

  check('E5', () => {
    const p = []
    /* 显式 never：开关开（默认）→ group；开关关 → never（原语义保留） */
    const onNever = wakeOf(wMainPlain, { wake: 'never', codeChange: false })
    if (onNever !== 'group') p.push(`普通会话开关开时 never 应为 group，实际 ${JSON.stringify(onNever)}`)
    const offNever = wakeOf(wMainOff, { wake: 'never', codeChange: false })
    if (offNever !== 'never') p.push(`开关关时 never 应为 never，实际 ${JSON.stringify(offNever)}`)
    /* 群会话发言档：never 且不涉代码 → never；涉代码 → 交差档 group */
    const speak = wakeOf(wMainGroup, { wake: 'never', codeChange: false })
    if (speak !== 'never') p.push(`群会话发言档（never + 不涉代码）应为 never，实际 ${JSON.stringify(speak)}`)
    const code = wakeOf(wMainGroup, { wake: 'never', codeChange: true })
    if (code !== 'group') p.push(`群会话 never + codeChange 应为 group，实际 ${JSON.stringify(code)}`)
    /* 开关关的会话上，缺省档也还是 now（缺省档不归开关管） */
    const offDefault = wakeOf(wMainOff, { wake: undefined, codeChange: false })
    if (offDefault !== 'now') p.push(`开关关的普通会话 wake 缺省应为 now，实际 ${JSON.stringify(offDefault)}`)
    return p.length === 0 ? true : { p }
  })

  /* ───────── 2. 行为：普通会话缺省 now（立刻唤醒） ───────── */

  console.log('\n[普通会话缺省档：立刻唤醒]')
  newMain('m-now', { deadModel: true })
  addMember('m-now', 'm-now-a', '甲')
  addMember('m-now', 'm-now-b', '乙')
  /*
   * 两位成员都先摆成「正忙」：member_send 走插入队列、不起真回合。否则成员那一轮会真发到夹具的
   * 127.0.0.1:1（重试 6 次约 61 秒），期间它会自己交差、多打一条「未完成」通知，把 E2/E3/E4 的
   * 通知计数搅乱（夹具观察的是「主智能体何时被唤醒」，不是成员真跑完）。
   */
  M.turns.markInsertableForTest('m-now-a', 'turn-now-busy-a')
  M.turns.markInsertableForTest('m-now-b', 'turn-now-busy-b')
  const n1 = await send('m-now', 't-now-1', '甲', '任务甲一', 'turn-now')
  const n2 = await send('m-now', 't-now-2', '乙', '任务乙一', 'turn-now')
  cm.reportMemberTurn(S.getSession('m-now-a'), 'done', '甲做完了', undefined, model)
  const nowWake1 = await waitFor(() => noticeOf('m-now').length > 0, 4000)
  const nowNotices1 = noticeOf('m-now')
  const nowPendingB = (cm.memberDispatches.get('m-now-b') || []).length
  cm.reportMemberTurn(S.getSession('m-now-b'), 'done', '乙做完了', undefined, model)
  await waitFor(() => noticeOf('m-now').length >= 2, 4000)
  const nowNotices2 = noticeOf('m-now')
  M.turns.clearInsertableForTest('m-now-a', 'turn-now-busy-a')
  M.turns.clearInsertableForTest('m-now-b', 'turn-now-busy-b')

  check('E2', () => {
    const p = []
    if (n1.isError === true || n2.isError === true)
      p.push('派单被拒：' + JSON.stringify([n1.summary, n2.summary]))
    if (!nowWake1) p.push('甲交差后主智能体没被唤醒（缺省档不是 now，或仍在攒批）：通知条数 0')
    if (nowPendingB !== 1) p.push(`乙的派发在甲交差后应仍挂着（1 条），实际 ${nowPendingB}`)
    if (nowNotices1.length && !nowNotices1[0].includes('甲'))
      p.push('第一条通知里没提甲：' + nowNotices1[0].slice(0, 120))
    if (nowNotices2.length < 2) p.push(`乙交差后通知条数 ${nowNotices2.length}（应 ≥2：两项各唤醒一次）`)
    return p.length === 0 ? true : { p }
  })

  /* ───────── 3. 行为：群会话缺省仍按 group 攒批 ───────── */

  console.log('\n[群会话缺省档：仍攒批]')
  newMain('m-grp', { group: true, deadModel: true })
  addMember('m-grp', 'm-grp-a', '团队甲', { team: true })
  addMember('m-grp', 'm-grp-b', '团队乙', { team: true })
  M.turns.markInsertableForTest('m-grp-a', 'turn-grp-busy-a')
  M.turns.markInsertableForTest('m-grp-b', 'turn-grp-busy-b')
  const g1 = await send('m-grp', 't-grp-1', '团队甲', '群任务甲', 'turn-grp')
  const g2 = await send('m-grp', 't-grp-2', '团队乙', '群任务乙', 'turn-grp')
  cm.reportMemberTurn(S.getSession('m-grp-a'), 'done', '团队甲做完了', undefined, model)
  await sleep(1200)
  const grpNotices1 = noticeOf('m-grp')
  cm.reportMemberTurn(S.getSession('m-grp-b'), 'done', '团队乙做完了', undefined, model)
  const grpWoke = await waitFor(() => noticeOf('m-grp').length > 0, 4000)
  const grpNotices2 = noticeOf('m-grp')
  M.turns.clearInsertableForTest('m-grp-a', 'turn-grp-busy-a')
  M.turns.clearInsertableForTest('m-grp-b', 'turn-grp-busy-b')

  check('E3', () => {
    const p = []
    if (g1.isError === true || g2.isError === true)
      p.push('群会话派单被拒：' + JSON.stringify([g1.summary, g2.summary]))
    if (grpNotices1.length !== 0)
      p.push(`第一单交差就唤醒了（缺省档没按 group 攒批）：通知 ${grpNotices1.length} 条`)
    if (!grpWoke) p.push('两单都交差后仍没唤醒')
    if (grpNotices2.length !== 1) p.push(`两单齐了通知条数 ${grpNotices2.length}（应为 1：攒成一条）`)
    if (grpNotices2.length === 1 && !(grpNotices2[0].includes('团队甲') && grpNotices2[0].includes('团队乙')))
      p.push('那一条通知里没同时提到两个团队：' + grpNotices2[0].slice(0, 160))
    return p.length === 0 ? true : { p }
  })

  /* ───────── 4. 行为：显式 wake:'group' 在普通会话仍按组 ───────── */

  console.log('\n[普通会话显式 group：仍按组]')
  newMain('m-exp', { deadModel: true })
  addMember('m-exp', 'm-exp-a', '丙')
  addMember('m-exp', 'm-exp-b', '丁')
  M.turns.markInsertableForTest('m-exp-a', 'turn-exp-busy-a')
  M.turns.markInsertableForTest('m-exp-b', 'turn-exp-busy-b')
  const x1 = await send('m-exp', 't-exp-1', '丙', '显式组任务一', 'turn-exp', { wake: 'group' })
  const x2 = await send('m-exp', 't-exp-2', '丁', '显式组任务二', 'turn-exp', { wake: 'group' })
  cm.reportMemberTurn(S.getSession('m-exp-a'), 'done', '丙做完了', undefined, model)
  await sleep(1200)
  const expNotices1 = noticeOf('m-exp')
  cm.reportMemberTurn(S.getSession('m-exp-b'), 'done', '丁做完了', undefined, model)
  const expWoke = await waitFor(() => noticeOf('m-exp').length > 0, 4000)
  const expNotices2 = noticeOf('m-exp')
  M.turns.clearInsertableForTest('m-exp-a', 'turn-exp-busy-a')
  M.turns.clearInsertableForTest('m-exp-b', 'turn-exp-busy-b')

  check('E4', () => {
    const p = []
    if (x1.isError === true || x2.isError === true)
      p.push('派单被拒：' + JSON.stringify([x1.summary, x2.summary]))
    if (expNotices1.length !== 0) p.push(`显式 group 却在第一单交差就唤醒了：通知 ${expNotices1.length} 条`)
    if (!expWoke) p.push('两单齐了仍没唤醒')
    if (expNotices2.length !== 1) p.push(`两单齐了通知条数 ${expNotices2.length}（应为 1）`)
    return p.length === 0 ? true : { p }
  })

  /* ───────── 5. scheduleOf：空 / 行结构 / 排队 / removed / 重复 / 并发 ───────── */

  console.log('\n[scheduleOf 调度表]')
  const hasSchedule = typeof cm.scheduleOf === 'function'
  const callSchedule = (id) => {
    if (!hasSchedule) throw new Error('chat-members 没导出 scheduleOf（#224 还没实现）')
    return cm.scheduleOf(id)
  }

  newMain('s-empty')
  const sEmpty = (() => {
    try {
      return { rows: callSchedule('s-empty') }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()
  const sUnknown = (() => {
    try {
      return { rows: callSchedule('no-such-session') }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()

  check('S1', () => {
    const p = []
    if (sEmpty.err) return ['s-empty 调用抛错：' + sEmpty.err]
    if (!Array.isArray(sEmpty.rows)) p.push('没有成员 / 没有 openTasks 时应返回数组，实际 ' + JSON.stringify(sEmpty.rows))
    else if (sEmpty.rows.length !== 0) p.push('没有成员也没有任务时应返回空数组，实际 ' + JSON.stringify(sEmpty.rows).slice(0, 200))
    if (sUnknown.err) p.push('未知会话 id 抛错了：' + sUnknown.err)
    else if (!Array.isArray(sUnknown.rows) || sUnknown.rows.length !== 0)
      p.push('未知会话 id 应返回空数组，实际 ' + JSON.stringify(sUnknown.rows))
    return p.length === 0 ? true : { p }
  })

  /* 行结构：一个空闲成员（没有 openTasks）+ 主智能体在忙 */
  newMain('s-rows')
  addMember('s-rows', 's-rows-a', '戊')
  const sRowsIdle = (() => {
    try {
      return { rows: callSchedule('s-rows') }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()
  /* 主智能体忙：摆 busySessions */
  M.locks.busySessions.set('s-rows', 'turn-main-busy')
  const sRowsMainBusy = (() => {
    try {
      return { rows: callSchedule('s-rows') }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()
  M.locks.busySessions.delete('s-rows')

  check('S2', () => {
    if (sRowsIdle.err) return ['s-rows 调用抛错：' + sRowsIdle.err]
    const p = []
    const rows = sRowsIdle.rows
    if (!Array.isArray(rows) || rows.length !== 2)
      return ['有 1 个成员时应返回 2 行（主智能体 + 成员），实际 ' + JSON.stringify(rows).slice(0, 240)]
    const mainRow = rows[0]
    const memRow = rows[1]
    if (mainRow.role !== 'main') p.push('第 0 行不是主智能体（role 应为 main）：' + JSON.stringify(mainRow).slice(0, 200))
    if (mainRow.sid !== 's-rows') p.push('主智能体行的 sid 不是 mainId：' + JSON.stringify(mainRow.sid))
    if (mainRow.state !== 'idle') p.push('主智能体空闲时 state 应为 idle，实际 ' + JSON.stringify(mainRow.state))
    if (memRow.role !== 'member' || memRow.sid !== 's-rows-a') p.push('第 1 行不是成员戊：' + JSON.stringify(memRow).slice(0, 200))
    if (memRow.state !== 'idle') p.push('没有 openTasks 的成员 state 应为 idle，实际 ' + JSON.stringify(memRow.state))
    if (!Array.isArray(memRow.queue) || memRow.queue.length !== 0)
      p.push('没有 openTasks 的成员 queue 应为空数组，实际 ' + JSON.stringify(memRow.queue))
    for (const k of ['task', 'wake', 'group', 'at', 'since', 'last'])
      if (!(k in memRow)) p.push(`成员行缺字段 ${k}：` + JSON.stringify(memRow).slice(0, 240))
    if (memRow.wake !== null) p.push('没有 openTasks 时 wake 应为 null，实际 ' + JSON.stringify(memRow.wake))
    if (memRow.at !== null) p.push('没有 openTasks 时 at 应为 null，实际 ' + JSON.stringify(memRow.at))
    const mainBusy = sRowsMainBusy.err ? null : (sRowsMainBusy.rows || [])[0]
    if (!mainBusy) p.push('主智能体忙时 scheduleOf 抛错：' + sRowsMainBusy.err)
    else if (mainBusy.state !== 'running')
      p.push('主智能体在忙时 state 应为 running（由 busySessions.has(mainId) 派生），实际 ' + JSON.stringify(mainBusy.state))
    return p.length === 0 ? true : { p }
  })

  /* 长：忙 + 排队 3 项（共 4 个 openTask） */
  newMain('s-queue')
  addMember('s-queue', 's-queue-a', '己')
  M.turns.markInsertableForTest('s-queue-a', 'turn-queue-busy')
  const qTitles = ['长任务一', '长任务二', '长任务三', '长任务四']
  for (let i = 0; i < qTitles.length; i++) await send('s-queue', 't-q-' + i, '己', qTitles[i], 'turn-queue')
  const statusRes = await cm.mainMemberTool('s-queue', { id: 't-status', name: 'member_status', args: {} }, model, 'turn-queue')
  const sQueue = (() => {
    try {
      return { rows: callSchedule('s-queue') }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()
  const queueRef = (S.getSession('s-queue').members || []).find((m) => m.sessionId === 's-queue-a')
  M.turns.clearInsertableForTest('s-queue-a', 'turn-queue-busy')

  check('S3', () => {
    const p = []
    const content = String(statusRes && statusRes.content ? statusRes.content : '')
    const missing = qTitles.filter((t) => !content.includes(t))
    if (missing.length) p.push('member_status 没列出全部任务（缺：' + missing.join('、') + '）：' + content.slice(0, 300))
    if (sQueue.err) return [...p, 'scheduleOf 抛错：' + sQueue.err]
    const row = (sQueue.rows || []).find((r) => r.sid === 's-queue-a')
    if (!row) return [...p, '调度表里找不到成员己']
    if (!Array.isArray(row.queue) || row.queue.length !== 3)
      p.push('排队项应为 3 条（4 个 openTask，当前 1 个 + 排队 3 个），实际 ' + JSON.stringify(row.queue && row.queue.length))
    if (row.state !== 'running') p.push('在跑的成员 state 应为 running，实际 ' + JSON.stringify(row.state))
    if (row.task !== qTitles[0]) p.push('当前项 task 应为「长任务一」，实际 ' + JSON.stringify(row.task))
    if (typeof row.at !== 'number' || !(row.at > 0)) p.push('OpenTask.at（派出时间）应为数值，实际 ' + JSON.stringify(row.at))
    const openFirst = ((queueRef && queueRef.openTasks) || [])[0] || {}
    if (typeof openFirst.at !== 'number') p.push('落盘的 openTasks[0].at 不是数值（新派任务必须写 at）：' + JSON.stringify(openFirst).slice(0, 200))
    else if (row.at !== openFirst.at) p.push('调度表 at 与落盘 openTasks[0].at 不一致')
    if (typeof row.since !== 'number') p.push('在跑的成员 since 应为 busySince 的数值，实际 ' + JSON.stringify(row.since))
    const q0 = (row.queue || [])[0]
    if (q0 && (q0.task !== qTitles[1] || typeof q0.at !== 'number' || !q0.group))
      p.push('排队项结构不对（应含 task / wake / group / at）：' + JSON.stringify(q0))
    return p.length === 0 ? true : { p }
  })

  /* 错：已 removed / 不在名单的成员不出现在调度表 */
  newMain('s-removed')
  addMember('s-removed', 's-removed-a', '庚')
  addMember('s-removed', 's-removed-b', '辛', { removed: true })
  const sRemoved = (() => {
    try {
      return { rows: callSchedule('s-removed') }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()

  check('S4', () => {
    if (sRemoved.err) return ['scheduleOf 抛错：' + sRemoved.err]
    const p = []
    const sids = (sRemoved.rows || []).map((r) => r.sid)
    if (sids.includes('s-removed-b')) p.push('已 removed 的成员辛出现在调度表里：' + JSON.stringify(sids))
    if (!sids.includes('s-removed-a')) p.push('未移除的成员庚不在调度表里：' + JSON.stringify(sids))
    if (sids.includes('ghost-member')) p.push('不在名单的成员出现在调度表里')
    return p.length === 0 ? true : { p }
  })

  /* 重复：连调两次结果一致 */
  const sDup1 = (() => {
    try {
      return JSON.stringify(callSchedule('s-queue'))
    } catch (e) {
      return 'ERR ' + (e && e.message)
    }
  })()
  const sDup2 = (() => {
    try {
      return JSON.stringify(callSchedule('s-queue'))
    } catch (e) {
      return 'ERR ' + (e && e.message)
    }
  })()

  check('S5', () => {
    if (sDup1.startsWith('ERR ')) return ['scheduleOf 抛错：' + sDup1.slice(4)]
    const p = []
    if (sDup1 !== sDup2) p.push('同一状态连调两次结果不同：' + sDup1.slice(0, 200) + ' ≠ ' + sDup2.slice(0, 200))
    if (sDup1 === '[]' || sDup1 === '{}') p.push('两次都返回空（断不出东西）：' + sDup1)
    return p.length === 0 ? true : { p }
  })

  /* 并发：两个会话的 scheduleOf 互不串 */
  newMain('s-c1')
  addMember('s-c1', 's-c1-a', '壬')
  newMain('s-c2')
  addMember('s-c2', 's-c2-a', '癸')
  addMember('s-c2', 's-c2-b', '子')
  const conc = (() => {
    try {
      const a = callSchedule('s-c1')
      const b = callSchedule('s-c2')
      const a2 = callSchedule('s-c1')
      return { a, b, a2 }
    } catch (e) {
      return { err: String(e && e.message) }
    }
  })()

  check('S6', () => {
    if (conc.err) return ['scheduleOf 抛错：' + conc.err]
    const p = []
    const sidsA = (conc.a || []).map((r) => r.sid)
    const sidsB = (conc.b || []).map((r) => r.sid)
    if (sidsA.some((s) => s.startsWith('s-c2'))) p.push('会话一的调度表里混进了会话二的成员：' + JSON.stringify(sidsA))
    if (sidsB.some((s) => s.startsWith('s-c1'))) p.push('会话二的调度表里混进了会话一的成员：' + JSON.stringify(sidsB))
    if (sidsA.length !== 2) p.push(`会话一应有 2 行（主智能体 + 壬），实际 ${sidsA.length}：` + JSON.stringify(sidsA))
    if (sidsB.length !== 3) p.push(`会话二应有 3 行（主智能体 + 癸 + 子），实际 ${sidsB.length}：` + JSON.stringify(sidsB))
    if (JSON.stringify(conc.a) !== JSON.stringify(conc.a2)) p.push('交错调用后会话一的结果变了（被会话二串了）')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 6. 协议与文案（读源码，剥注释） ───────── */

  console.log('\n[协议·文案]')
  check('P1', () => {
    const p = []
    const at = protocolSrc.indexOf('export type MemberProgressGroup')
    if (at < 0) return ['chat-protocol.ts 里找不到 MemberProgressGroup']
    const end = protocolSrc.indexOf('}', at)
    const block = protocolSrc.slice(at, end + 1)
    if (!/task\s*:\s*string/.test(block)) p.push('items 里没有必有字段 task: string：' + block.slice(0, 200))
    if (/task\s*\?:/.test(block)) p.push('task 写成了可选字段（?），协议要求必有 + 显式默认')
    if (!/since\s*:\s*number\s*\|\s*null/.test(block)) p.push('items 里没有必有字段 since: number | null：' + block.slice(0, 200))
    if (/since\s*\?:/.test(block)) p.push('since 写成了可选字段（?），协议要求必有 + 显式默认')
    const mp = cmSrc.indexOf('function memberProgress(')
    if (mp < 0) p.push('chat-members.ts 里找不到 memberProgress 拼装处')
    else {
      const body = cmSrc.slice(mp, cmSrc.indexOf('function emitMemberProgress', mp))
      if (!/\btask\s*:/.test(body)) p.push('memberProgress 拼 items 时没给 task')
      if (!/\bsince\s*:/.test(body)) p.push('memberProgress 拼 items 时没给 since')
    }
    return p.length === 0 ? true : { p }
  })

  check('P2', () => {
    const at = membersSrc.indexOf("name: 'member_send'")
    if (at < 0) return { why: '找不到 member_send 的工具定义' }
    const desc = membersSrc.slice(at, at + 5200)
    const p = []
    const i = desc.indexOf('不传 wake')
    if (i < 0) return { why: 'member_send 描述里找不到「不传 wake」那句' }
    const window = desc.slice(i, i + 220)
    if (!/now/.test(window)) p.push('「不传 wake」那句没写普通会话默认 now：' + window.slice(0, 200))
    if (!/群/.test(window)) p.push('「不传 wake」那句没写群会话仍是 group：' + window.slice(0, 200))
    if (/不传 wake（或传 never）\s*=\s*按本对话的设置/.test(desc))
      p.push('描述里还留着旧口径「不传 wake（或传 never）= 按本对话的设置」')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 汇总与退出码 ───────── */

  const missingIds = Object.keys(MATRIX).filter((id) => !seen.has(id))
  const resultLine = `\nPASS ${pass} / FAIL ${fails.length}`

  if (BREAK) {
    const want = [...BREAK_WANT[BREAK]].sort()
    const got = [...new Set(fails)].sort()
    const extra = got.filter((id) => !want.includes(id))
    const missed = want.filter((id) => !got.includes(id))
    const badAnchor = anchorHits.filter((h) => h.hits !== 1)
    console.log(resultLine)
    console.log(`反向注入 ${BREAK}：预期红 ${want.join(', ') || '（无）'}｜实际红 ${got.join(', ') || '（无）'}`)
    if (badAnchor.length) console.log(`锚点命中数不是 1：${JSON.stringify(badAnchor)}`)
    if (extra.length) console.log(`EXTRA（预期外的红）：${extra.join(', ')}`)
    if (missed.length) console.log(`MISSED（预期内却没红）：${missed.join(', ')}`)
    if (missingIds.length) console.log(`矩阵里没断到的用例：${missingIds.join(', ')}`)
    const okBreak = badAnchor.length === 0 && extra.length === 0 && missed.length === 0 && missingIds.length === 0
    console.log(okBreak ? `反向注入成立：${BREAK} 只打红了它该打红的那几条` : `反向注入不成立：${BREAK}`)
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响结论 */
    }
    process.exit(okBreak ? 0 : 1)
  }

  console.log(resultLine)
  if (missingIds.length) console.log(`矩阵里没断到的用例（判据缺口）：${missingIds.join(', ')}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响结论 */
  }
  process.exit(fails.length === 0 && missingIds.length === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('判据自身出错：', e && e.stack ? e.stack : e)
  process.exit(1)
})

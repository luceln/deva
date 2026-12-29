/*
 * W4 · AC9 分流的行为级验证：**真跑** `wakeForNotices`，断言「纯汇报不唤醒、要拍板才唤醒」。
 *
 * ## 为什么这么验
 *
 * AC9 的判据是「起没起一轮」，不是源码里有没有 `if (wake)`。只读代码核对无法证伪：
 * 把 `if (!queue?.some((n) => n.wake)) return` 改成 `if (!queue?.length) return`，
 * 源码里那行「wake 判断」仍在，代码评审看不出差别，但纯汇报从此也会唤醒根会话。
 *
 * ## 做法（照 .deva/qa/check-dispatch-hub.cjs 的路子）
 *
 *  1. 读 `background-tasks.ts` 源码，改写成插桩副本写到 `dist/w4-ac9/`（**产品文件一个字节不动**，
 *     前后比对 md5）。改的只有 import 行：把需要观察的依赖指向 `stubs.ts`。
 *  2. esbuild 把副本 + stubs 打成一个 bundle，于是 `runTurn` 就是**我们自己的假函数**，
 *     可以精确数出「被调用了几次、带的什么参数」。
 *  3. 真调 `enqueueNotice`（即产品里交差时唯一的入队入口），再用 `wakeForNotices` 跑一遍。
 *  4. 断言：`runTurn` 的调用次数与参数。
 *
 * ## 守什么
 *
 *  - 纯汇报（wake=false）入队 → 唤醒后 **runTurn 一次都不调**；通知留在队列里等下一轮带上
 *  - 要拍板（wake=true，成员交差那种）→ **runTurn 恰调一次**，且起点消息正文里带着回传块
 *  - 队列里虽有一条 wake=false，但同时有 wake=true → 照样起轮（不被不唤醒那条挡住）
 *  - 混合多条 → 一次唤醒合并成一轮（不按条数起轮）
 *  - `historyLocked()` 为真 → 不起轮（历史正在改写）
 *  - #201 开关：本对话开着「成员交差回流主智能体」时，`never` 派发的交差也走通知支、
 *    `enqueueNotice` 恰好 1 次、`pendingMemberReports` 空、`commitMemberReports` 一次都不调（S7f / S10）；
 *    关掉时行为与改动前一致（S7g / S11）；成员报错路径不受影响（S12）
 *  - 反证（--reverse）同时注入**五处**错误实现，**实测红 17 条**、exit 1：
 *      尾部 3 条（S1/S1/S3）：wake 判断换成「有队列就起轮」→ 纯汇报也起了轮
 *      中段 4 条（S7a×2 / S7d / S7f）：needsVerdict 恒 false → 走不了判断支
 *      交付 4 条（S10a / S10b / S10c / S11a）：开关归一被忽略、纯汇报支也发通知
 *      幂等 6 条（S8b×4 / S8c×2）：删掉「已拍板就拒绝」→ 拍板后判断被无声覆盖
 *    数字写在这里是为了别把它当成「只红一条」——红了才叫反向验证成立，红几条要跟实际对上。
 *
 * ## 用法
 *   node check-w4-ac9.cjs                   正向验证（63 PASS）
 *   node check-w4-ac9.cjs --reverse         注入五处错误实现，实测 17 条变红、exit 1
 */
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const here = __dirname
const repo = path.join(here, '..', '..')
const SERVICES = path.join(repo, 'apps/desktop/src/main/services')
const SRC = path.join(SERVICES, 'background-tasks.ts')
const OUT_DIR = path.join(here, 'dist', 'w4-ac9')

const reverse = process.argv.includes('--reverse')
const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex')
const SRC_MD5_BEFORE = md5(SRC)

let pass = 0
const fails = []
const ok = (label, detail) => {
  pass++
  console.log(`  PASS ${label}${detail ? ` :: ${detail}` : ''}`)
}
const bad = (label, detail) => {
  fails.push(label)
  console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ''}`)
}
// 判据写成「条件 → PASS/FAIL」，不把条件当详情传给 ok()（见项目记忆 p_5be9c707）
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail))

/* --------------------------------------------------------------------------
 * 1. 造插桩副本
 * ------------------------------------------------------------------------ */

/**
 * 桩模块：替掉副本里那几个 import。
 *
 * 为什么替 `runTurn` / `emitTurnStart`：AC9 的判据就是「起没起一轮」，起轮的实现（真调模型、真写盘）
 * 与本判据无关，替掉之后「起轮」变成一个可数的计数。
 * 为什么替 `saveProject` / `getSession` / `repairDanglingToolUses`：它们要真的项目目录与磁盘，
 * 判据只关心内存里的消息与调用次数。
 */
const STUBS = `
export const state = {
  runTurnCalls: [],
  emitTurnStartCalls: [],
  saveProjectCalls: 0,
  commitMemberReportsCalls: 0,
  commitHandoffsCalls: 0,
  sessions: new Map(),
  locked: false,
}

export const shuttingDown = false
export const pendingUndo = { delete: () => {} }
export const backgroundSubagents = new Map()
export const NOTIFY_MARKER = '[通知]'
export const isEn = () => false
export const genId = (p) => p + '_' + (++state.__seq || (state.__seq = 1))
export const historyLocked = () => state.locked
export const getSession = (id) => state.sessions.get(id)
export const saveProject = () => { state.saveProjectCalls++ }
export const repairDanglingToolUses = () => {}
export const commitMemberReports = () => { state.commitMemberReportsCalls++ }
export const landReportNotices = () => {}
export const parseReportBlock = () => null
export const commitHandoffs = () => { state.commitHandoffsCalls++ }
export const emitTurnStart = (...a) => { state.emitTurnStartCalls.push(a) }
export const runTurn = (...a) => { state.runTurnCalls.push(a); return Promise.resolve({}) }
/*
 * 看板评论那一路。产品的 flushBoardComments 在**没有待处理评论**时返回 false
 * （见 board-comments-queue.ts 的「if (!byCard?.size) return false」）；本判据从不往评论队列
 * 里排东西，所以这里照同一语义返回 false —— 不是随手写的兜底值。
 * （漏掉它时副本会在运行时崩成 ReferenceError: flushBoardComments is not defined，
 *  这是 2026-12-06 踩过的一次；现在由 buildBundle 的自检提前拦住。）
 */
export const flushBoardComments = () => false
`

/**
 * 重注入的桩 import 清单：被测文件里每个**值** import 都要在这里。
 *
 * 为什么单独列成一个数组：这个判据的做法是「把相对 import 整块删掉、再重注入一份固定清单」。
 * 上游在 `background-tasks.ts` 里新 import 一个模块时，两处都得补——`STUBS` 里声明值、
 * 这个数组里列名。漏了哪一处，`assertStubsCover()` 会指出名字并 exit 2，
 * 而不是等运行时崩成 `ReferenceError`（那时 CI 只看到「脚本报错」，与「断言失败」分不出来）。
 */
const STUB_IMPORT_LIST = [
  'state', 'shuttingDown', 'pendingUndo', 'backgroundSubagents', 'NOTIFY_MARKER', 'isEn',
  'genId', 'historyLocked', 'getSession', 'saveProject', 'repairDanglingToolUses',
  'commitMemberReports', 'landReportNotices', 'parseReportBlock', 'commitHandoffs', 'emitTurnStart', 'runTurn', 'flushBoardComments'
]

/**
 * 取被测文件里的**值** import 名：`import type …` 跳过（esbuild 直接抹掉，不需要桩）；
 * `{ a as b }` 取本地名 `b`（重注入的清单要用本地名才接得上）。
 */
function valueImportsOf(src) {
  const names = new Set()
  const unsupported = []
  const clauseRe = /^import\s+(type\s+)?([\s\S]*?)\s+from\s+'(?:\.\/[^']+|\.\.\/[^']+)'$/gm
  let m
  while ((m = clauseRe.exec(src))) {
    if (m[1]) continue
    const clause = m[2].trim()
    if (!clause.startsWith('{')) {
      unsupported.push(clause) // default / namespace import：本判据不支持
      continue
    }
    for (const item of clause.slice(1, -1).split(',')) {
      const s = item.trim()
      if (!s || s.startsWith('type ')) continue
      const as = /^(\S+)\s+as\s+(\S+)$/.exec(s)
      names.add(as ? as[2] : s)
    }
  }
  return { names, unsupported }
}

/**
 * 自检：桩清单是否覆盖被测文件真正 import 的东西。
 *
 * 两向比对，缺哪边说哪边：桩里没声明（`STUBS`）→ 值没了；清单里没列（`STUB_IMPORT_LIST`）
 * → 副本里那个标识符不会被 import，照样 undefined。任一缺失 → 报名字、exit 2。
 */
function assertStubsCover(src) {
  const { names, unsupported } = valueImportsOf(src)
  const stubExports = new Set()
  const expRe = /^export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm
  let e
  while ((e = expRe.exec(STUBS))) stubExports.add(e[1])
  const listed = new Set(STUB_IMPORT_LIST)
  const missingStub = [...names].filter((n) => !stubExports.has(n))
  const missingList = [...names].filter((n) => !listed.has(n))
  const problems = []
  if (unsupported.length) {
    problems.push(`不支持的 import 形态（default / namespace）：${unsupported.join('、')}——请改成具名 import`)
  }
  if (missingStub.length) problems.push(`桩清单缺 ${missingStub.join('、')}，请补：在 STUBS 里声明（值要与产品语义一致）`)
  if (missingList.length) problems.push(`重注入清单缺 ${missingList.join('、')}，请补：加进 STUB_IMPORT_LIST`)
  if (problems.length) {
    console.error(`判据自检失败（不是被测代码的问题）：被测文件 ${SRC}`)
    for (const p of problems) console.error('  · ' + p)
    process.exit(2)
  }
}

function buildBundle() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  let src = fs.readFileSync(SRC, 'utf8')
  assertStubsCover(src)

  /*
   * 只改 import：把每个来自 './xxx' 或 '../locale' 的 import 整块换成对 stubs 的 import。
   * 副本里其余代码（含 wakeForNotices 本体）一个字不动——否则验的就不是产品代码了。
   */
  const importRe = /^import[\s\S]*?from\s+'(?:\.\/[^']+|\.\.\/[^']+)'$/gm
  src = src.replace(importRe, '')
  // `state` 要在副本里再导出一遍：它由 stubs 提供、被副本 import，不 re-export 的话 bundle 外部看不到。
  // 清单由 `STUB_IMPORT_LIST` 生成，不再手写——手写的那份漂了就是运行时 undefined。
  src =
    `import {\n  ${STUB_IMPORT_LIST.join(', ')}\n} from './stubs'\nexport { state }\n` +
    src

  if (reverse) {
    // 反证：把「没有要唤醒的就不起轮」这一句换成一个「只要有队列就起轮」的错误实现——
    // 这比直接删掉那一句更贴近真实缺陷形态（删掉会在空队列时崩在 notifyHeadline，红得不明不白）。
    const before = src
    src = src.replace('if (!queue?.some((n) => n.wake)) return', 'if (!queue?.length) return')
    if (src === before) {
      console.error('反证注入失败：找不到 wake 判断那一句，判据已失效')
      process.exit(2)
    }
  }

  fs.writeFileSync(path.join(OUT_DIR, 'background-tasks.stub.ts'), src)
  fs.writeFileSync(path.join(OUT_DIR, 'stubs.ts'), STUBS)

  esbuild.buildSync({
    entryPoints: [path.join(OUT_DIR, 'background-tasks.stub.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: path.join(OUT_DIR, 'bundle.cjs'),
    external: ['electron'],
    logLevel: 'error'
  })
  return require(path.join(OUT_DIR, 'bundle.cjs'))
}

/* --------------------------------------------------------------------------
 * 2. 场景
 * ------------------------------------------------------------------------ */

const SID = 's_main'
const block =
  '<成员回传>\n交差：rp_test1\n成员：前端\n任务：导入面板失败原因\n摘要：补文案\n拍板：告知\n' +
  '步骤：做了什么：换成按错误码查表\n</成员回传>'

const notice = (over) => ({
  toolUseId: 'tu_' + Math.random().toString(36).slice(2, 8),
  headline: '前端已完成：导入面板失败原因',
  body: '成员：前端\n状态：已完成\n结论：补了 6 个码的文案。\n</成员通知>',
  wake: false,
  model: 'test:model',
  ...over
})

function fresh(mod, { locked = false } = {}) {
  const { state, pendingNotices } = mod
  state.runTurnCalls.length = 0
  state.emitTurnStartCalls.length = 0
  state.saveProjectCalls = 0
  // 这两个也要清零：否则 S6 打印的是跨场景累计值（14），看起来像「这一次调了 14 次」（审查 LOW）。
  state.commitMemberReportsCalls = 0
  state.commitHandoffsCalls = 0
  state.sessions.clear()
  state.locked = locked
  state.sessions.set(SID, {
    id: SID,
    messages: [],
    updatedAt: 0
  })
  pendingNotices.clear()
  return mod
}

async function main() {
  const mod = buildBundle()
  const { state, pendingNotices, enqueueNotice, wakeForNotices } = mod

  console.log(reverse ? '\n=== 反向验证（注入了「不看 wake 就起轮」）===' : '\n=== 正向验证 ===')

  /* ---- 场景 1：纯汇报（AC9 的不唤醒支）---- */
  fresh(mod)
  enqueueNotice(SID, notice({ wake: false }))
  wakeForNotices(SID)
  check(
    state.runTurnCalls.length === 0,
    'S1 纯汇报不唤醒：runTurn 一次都没调',
    `runTurn=${state.runTurnCalls.length}`
  )
  check(
    (pendingNotices.get(SID) ?? []).length === 1,
    'S1 通知仍在队列里等下一轮带上',
    `queue=${(pendingNotices.get(SID) ?? []).length}`
  )

  /* ---- 场景 2：要拍板（AC9 的唤醒支）---- */
  fresh(mod)
  enqueueNotice(SID, notice({ wake: true, reportBlock: block }))
  wakeForNotices(SID)
  check(state.runTurnCalls.length === 1, 'S2 要拍板：runTurn 恰好调一次', `runTurn=${state.runTurnCalls.length}`)
  const started = state.sessions.get(SID)?.messages?.[0]?.content ?? ''
  check(started.includes('<成员回传>'), 'S2 起轮起点消息里带着回传块', `${started.slice(0, 40)}…`)
  check(started.includes('交差：rp_test1'), 'S2 回传块正文完整（含交差编号）')
  check((pendingNotices.get(SID) ?? []).length === 0, 'S2 队列已清空（并入这一轮）')

  /* ---- 场景 3：队列里一条不唤醒 + 一条要唤醒 → 照样起轮 ---- */
  fresh(mod)
  enqueueNotice(SID, notice({ wake: false }))
  enqueueNotice(SID, notice({ wake: true, reportBlock: block }))
  wakeForNotices(SID)
  check(state.runTurnCalls.length === 1, 'S3 混有要唤醒的：仍然起轮（不被不唤醒那条挡住）', `runTurn=${state.runTurnCalls.length}`)

  /* ---- 场景 4：主对话忙时排两条，忙完一次唤醒合并成一轮 ---- */
  // 真实形态：成员交差时主对话正有一轮在跑 → enqueueNotice 三次都起不了轮（historyLocked / 调用方判忙）
  // → 那一轮结束后 wakeForNotices 一次把全部排队的通知合成一条消息、只起一轮。
  // 这里用 historyLocked 模拟「忙」：它正是 wakeForNotices 里那道判断。
  fresh(mod, { locked: true })
  enqueueNotice(SID, notice({ wake: true, reportBlock: block }))
  enqueueNotice(SID, notice({ wake: true }))
  check((pendingNotices.get(SID) ?? []).length === 2, 'S4a 忙时两条都留在队列', `queue=${(pendingNotices.get(SID) ?? []).length}`)
  state.locked = false
  wakeForNotices(SID)
  check(state.runTurnCalls.length === 1, 'S4b 忙完合并成一轮（不按条数起轮）', `runTurn=${state.runTurnCalls.length}`)
  const merged = state.sessions.get(SID)?.messages?.[0]?.content ?? ''
  check(merged.includes('交差：rp_test1'), 'S4c 合并后的那条消息仍带着回传块')

  /* ---- 场景 5：历史锁着 → 不起轮、通知留着 ---- */
  fresh(mod, { locked: true })
  enqueueNotice(SID, notice({ wake: true, reportBlock: block }))
  wakeForNotices(SID)
  check(state.runTurnCalls.length === 0, 'S5 历史被锁：不起轮', `runTurn=${state.runTurnCalls.length}`)
  check((pendingNotices.get(SID) ?? []).length === 1, 'S5 通知留着（锁解除后的下一次会带上）')

  /* ---- 场景 6：起轮前先提交排队的成员交差与定时任务告知 ---- */
  fresh(mod)
  const rBefore = state.commitMemberReportsCalls
  const hBefore = state.commitHandoffsCalls
  enqueueNotice(SID, notice({ wake: true }))
  wakeForNotices(SID)
  check(
    state.commitMemberReportsCalls > rBefore,
    'S6 起轮前先 commitMemberReports（本场景确有调用）',
    `${rBefore} → ${state.commitMemberReportsCalls}`
  )
  check(
    state.commitHandoffsCalls > hBefore,
    'S6 起轮前先 commitHandoffs（本场景确有调用）',
    `${hBefore} → ${state.commitHandoffsCalls}`
  )

  /* ---- 产品文件未被改动 ---- */
  check(md5(SRC) === SRC_MD5_BEFORE, '产品文件 background-tasks.ts 一个字节没动', md5(SRC).slice(0, 8))

  /* ---- 场景 7~8：链路中段——deliverConclusion 是否真把 wake 交出去（审查 MEDIUM）---- */
  runMidChain()
  /* ---- 场景 10~12：#201 开关开着时交差真的回流主智能体（enqueueNotice 而非 member report）---- */
  await runDeliveryChain()
  /* ---- 场景 9：幂等保护——已拍板的不能再改判断（审查 R2 HIGH）---- */
  runVerdictGuard()

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    fails.forEach((f) => console.log(`  红：${f}`))
    process.exit(1)
  }
}

/* --------------------------------------------------------------------------
 * 3. 链路中段（MEDIUM）
 *
 * 上一节验的是链路尾：给了 wake:true 的通知会不会起轮。缺的是中段——
 * planConclusion 算出 wake 之后，deliverPlan 有没有把它原样交给 enqueueNotice。
 * 若有人把 needsVerdict 算错、或把 notice.wake 写成 false，尾部判据照样全绿。
 * 这里插桩 chat-members.ts，桩掉 enqueueNotice 与 readMemberDiff（唯一的两处对外副作用），
 * 真调 deliverConclusion，断言交出去的那条通知 wake === true。
 * ------------------------------------------------------------------------ */

const CM_SRC = path.join(SERVICES, 'chat-members.ts')

const CM_STUBS = `
export const state = {
  notices: [],
  adds: [],
  diffResult: null,
  locked: false,
}

/* 被调走的出口：替掉真实 enqueueNotice，只记下交过来的对象。 */
export function enqueueNotice(id, n) { state.notices.push({ id, n }) }

/* 改动预取：真实实现要跑 git，这里直接给一个可控结果。 */
export const readMemberDiff = async () => state.diffResult
export const diffPaths = () => []
export const formatDiffForModel = () => '[改动摘要]'

/* chat-state：只放这条链路会用到的，未导出的用空实现占位。 */
export const pendingAsk = new Map()
export const pendingPlan = new Map()
export const pendingMount = new Map()
export const pendingDispatch = new Map()
export const busySessions = new Map()
export const busySince = new Map()
export const shuttingDown = false
export const pendingUndo = new Map()
export const genId = (p) => p + '_' + (++state.__seq || (state.__seq = 1))
export const personaName = () => 'Deva'
export const getWindow = () => null
export const emit = () => {}
export const historyLocked = () => state.locked

/* 其余外部依赖：与本判据关注的 wake 无关，给最小占位。 */
export const pendingNotices = new Map()
export const repairDanglingToolUses = () => {}
export const seededShape = () => 'circle'
export const ownedTasks = () => []
export const findOwnedTask = () => undefined
export const taskItem = () => ({})
export const taskStatusBlock = () => ''
export const askTask = async () => ({})
export const stopTask = async () => ({})
export const requestMount = async () => ({})
export const emitTurnStart = () => {}
export const insertMessage = () => {}
export const runTurn = async () => ({})
export const abortTurn = async () => {}
export const publishSessionsChanged = () => {}
export const memberAddedRecord = () => undefined
export const getSession = (id) => state.sessions?.get(id)
export const save = () => {}
export const saveProject = () => {}
export const notifyReplyDone = () => {}
export const checkWorkspaceFree = () => ({ free: true })
export const ensureSession = () => ({})
export const isEn = () => false
export const getPersona = () => ({})
export const listPersonas = () => []
export const resolvePersonaId = () => 'general'
export const DEFAULT_PERSONA_ID = 'general'
export const roleHome = () => null
export const withoutQuotes = (s) => s
export const NEW_MEMBER_TOKENS = 0
export const headOf = (s) => s
export const browserHasHandoff = () => false
export const NOTIFY_MARKER = '[通知]'

`

/**
 * 从产品源码抽出 planConclusion / noticeHead / noticeBodyHead 三个函数体。
 *
 * 为什么抽而不打包整个 chat-members.ts：它依赖 20+ 个模块，全桩掉等于用假逻辑测产品，
 * 不桩又要把整棵依赖树拉进来（实测越拉越多）。而这一环要验的东西很窄——
 * `planConclusion` 算出的 `needsVerdict` 与 `notice.wake`。它只用到四个外部符号
 * （personaName / allDispatches / memberGroupsWaiting / isEn）与同文件的 noticeHead / noticeBodyHead，
 * 抽出来配上这四个桩就能精确验，且**函数体的每个字节都来自产品源码**。
 */
function extractFn(src, name) {
  /*
   * 用正则找行首的 `function <name>(`：函数名也会作为标识符出现在别的语句里
   * （`const t = targetReport(main, ...)`、注释里也会提到），不加行首锚会命中调用处，
   * 抽出来的是一小段无关代码。产品源码的顶层函数都在行首。
   */
  const re = new RegExp(`^(?:export )?function ${name}\\(`, 'm')
  const m = re.exec(src)
  if (!m) return null
  const i = m.index
  /*
   * 找函数体的开括号：
   *  ① 先按圆括号配平找到参数表的闭合 `)` —— 签名可以跨多行（planConclusion 有 8 个参数各占一行）；
   *  ② 函数体的 `{` 是**闭合 `)` 所在行**的最后一个 `{`。返回类型注解也在那一行
   *     （`): { id: string } | null {`、`): ConclusionPlan {`），取最后一个就跳过注解里的花括号。
   *     不能从函数名后第一个 `{` 开始配平：注解里的 `{}` 先归零，会只抽到七十来个字符。
   */
  let paren = 0
  let sigClose = -1
  for (let k = i; k < src.length; k++) {
    const c = src[k]
    if (c === '(') paren++
    else if (c === ')') {
      paren--
      if (paren === 0) {
        sigClose = k
        break
      }
    }
  }
  if (sigClose === -1) return null
  const lineEnd = src.indexOf('\n', sigClose)
  const tail = src.slice(sigClose, lineEnd === -1 ? undefined : lineEnd)
  const braceAt = sigClose + tail.lastIndexOf('{')
  if (tail.lastIndexOf('{') === -1) return null
  let depth = 0
  for (let k = braceAt; k < src.length; k++) {
    const c = src[k]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      // 抽出来要给 new Function 用，`export ` 前缀必须去掉（函数体本身一字不改）。
      if (depth === 0) return src.slice(i, k + 1).replace(/^export /, '')
    }
  }
  return null
}

function buildMidChain() {
  const { stripComments } = require(path.join(here, 'lib/strip-comments.cjs'))
  const before = crypto.createHash('md5').update(fs.readFileSync(CM_SRC, 'utf8')).digest('hex')
  // 剥注释：只影响可读性，不改逻辑。函数体本身逐字节保留。
  const src = stripComments(fs.readFileSync(CM_SRC, 'utf8'))

  const parts = ['planConclusion', 'noticeHead', 'noticeBodyHead', 'effectiveWake'].map((n) => [n, extractFn(src, n)])
  const missing = parts.filter(([, code]) => !code).map(([n]) => n)
  if (missing.length) throw new Error(`抽不到函数：${missing.join(', ')}（改名了？判据需要跟着改）`)

  /*
   * 编译成一个返回 planConclusion 的工厂。外部符号由参数注入：
   *  · personaName  → 主角色的名字（桩成 'Deva'）
   *  · allDispatches → 还没交差的派发（判据控制「同组还有没有人在做」）
   *  · memberGroupsWaiting → 跨次交差的组等待集（判据自己建）
   *  · isEn → 语言（桩成中文）
   *  · memberWakeReportOn → #201 的会话开关（`effectiveWake` 用它；判据按场景给 true / false）
   * MEMBER_NOTICE_TAG 来自 members.ts 的常量，原样给值。
   */
  const tsCode = `
${parts.find(([n]) => n === 'noticeHead')[1]}
${parts.find(([n]) => n === 'noticeBodyHead')[1]}
${parts.find(([n]) => n === 'effectiveWake')[1]}
${parts.find(([n]) => n === 'planConclusion')[1]}
return planConclusion
`
  // 抽出来的是 TS（带类型注解），要先剥掉类型才能交给 new Function。
  let finalTs = tsCode
  if (reverse) {
    // 反证：把「唤醒且不用等」换成「永远不判断」——正是 HIGH/AC9 分流的真实缺陷形态
    // （needsVerdict 算错 → 走了纯汇报支 → 从不预取改动、模型永远拿不到判断请求）。
    const snapshot = finalTs
    finalTs = finalTs.replace('const needsVerdict = wake && !deferred', 'const needsVerdict = false')
    if (finalTs === snapshot) {
      console.error('反证注入失败：planConclusion 里找不到 needsVerdict 那一句，判据已失效')
      process.exit(2)
    }
  }
  const code = esbuild.transformSync(finalTs, { loader: 'ts', format: 'cjs' }).code
  /* eslint-disable no-new-func */
  const plan = new Function(
    'personaName',
    'allDispatches',
    'memberGroupsWaiting',
    'isEn',
    'MEMBER_NOTICE_TAG',
    'memberWakeReportOn',
    code
  )
  const after = crypto.createHash('md5').update(fs.readFileSync(CM_SRC, 'utf8')).digest('hex')
  if (after !== before) {
    throw new Error('chat-members.ts 在抽取过程中被改动了？')
  }
  return plan
}

function runMidChain() {
  let makePlan
  try {
    makePlan = buildMidChain()
  } catch (e) {
    bad('S7 链路中段：抽取 planConclusion 失败', String(e.message).slice(0, 200))
    return
  }

  const MEMBER_NOTICE_TAG = '</成员通知>'
  const ref = { sessionId: 'mem_1', name: '前端', origin: 'created', personaId: 'general', root: null, duty: '', addedAt: 0 }
  const main = { id: SID, messages: [], members: [ref] }
  const mkDispatch = (over) => ({
    toolUseId: 'tu_1',
    model: 'test:model',
    wake: 'group',
    group: 'g1',
    task: '导入面板',
    delivered: true,
    ...over
  })

  /**
   * 真调 planConclusion（产品源码原样），只把外部符号按场景喂进去。
   * `wakeReport` = #201「成员交差回流主智能体」在本对话是否开启（缺省关，即现行为）。
   */
  const planWith = ({ dispatches = [], waiting = new Set(), closing, toMain, wakeReport = false }) => {
    const plan = makePlan(
      () => 'Deva',
      () => dispatches,
      waiting,
      () => false,
      MEMBER_NOTICE_TAG,
      () => wakeReport
    )
    return plan(main, ref, closing ?? [mkDispatch()], '导入面板', 'done', '补了 6 个码的文案。', undefined, toMain)
  }

  /* ---- S7a：report_to_me 且同组已无人在做 → 唤醒 + 要判断（AC8 的要拍板支）---- */
  const p1 = planWith({ dispatches: [], closing: [mkDispatch()] })
  check(p1.kind === 'notice', 'S7a 要拍板：走通知支（不是纯汇报）', `kind=${p1.kind}`)
  check(p1.notice ? p1.notice.wake === true : false, 'S7a 算出的 wake 是 true（浮到根会话）', `wake=${p1.notice && p1.notice.wake}`)
  check(
    p1.report ? p1.report.needsVerdict === true : false,
    'S7a needsVerdict 是 true —— 这才是 deliverPlan 会走「预取改动 + 叫模型判断」那一支的前提',
    `needsVerdict=${p1.report && p1.report.needsVerdict}`
  )
  check(
    String(p1.report && p1.report.headline).includes('前端'),
    'S7a 回传块带成员名与标题（界面卡片据此显示）',
    p1.report && p1.report.headline
  )

  /* ---- S7b：没要 report_to_me → 纯汇报（AC9 不预取改动、不唤醒）---- */
  const off = { wake: 'never' }
  const p2 = planWith({ dispatches: [mkDispatch(off)], closing: [mkDispatch(off)] })
  check(p2.kind === 'report', 'S7b 纯汇报：走 report 支', `kind=${p2.kind}`)
  check(p2.report ? p2.report.needsVerdict === false : false, 'S7b 纯汇报的 needsVerdict 是 false', `needsVerdict=${p2.report && p2.report.needsVerdict}`)
  check(!p2.notice, 'S7b 纯汇报不发通知（不唤醒根会话）', `notice=${!!p2.notice}`)

  /* ---- S7c：同组还有人在做 → deferred，这次不要判断也不唤醒 ---- */
  const waiting = new Set()
  const p3 = planWith({
    dispatches: [mkDispatch({ group: 'g1', toolUseId: 'tu_other' })],
    waiting,
    closing: [mkDispatch({ group: 'g1' })]
  })
  check(
    p3.report ? p3.report.needsVerdict !== true : true,
    'S7c 同组还有人在做：这次不判定（交给最后一项一并唤醒）',
    `needsVerdict=${p3.report && p3.report.needsVerdict}`
  )
  check(waiting.has('g1'), 'S7c 记下该组在等其余几项', [...waiting].join(','))

  /* ---- S7d：组里最后一项交差 → 唤醒且要判断 ---- */
  const p4 = planWith({ dispatches: [], closing: [mkDispatch({ group: 'g1' })] })
  check(p4.notice ? p4.notice.wake === true : false, 'S7d 组里最后一项交差：唤醒根会话', `wake=${p4.notice && p4.notice.wake}`)
  check(p4.report ? p4.report.needsVerdict === true : false, 'S7d 且要它给判断', `needsVerdict=${p4.report && p4.report.needsVerdict}`)

  /* ---- S7e：toMain（成员 report_to_main 要求主智能体处理）→ 唤醒，但不预取改动 ---- */
  const p5 = planWith({ dispatches: [], closing: [mkDispatch(off)], toMain: '把文案补全' })
  check(p5.notice ? p5.notice.wake === true : false, 'S7e toMain：唤醒根会话', `wake=${p5.notice && p5.notice.wake}`)
  /*
   * 如实记：实现里 needsVerdict = wake && !deferred，与 toMain 无关——toMain 同样会唤醒、同样要判断。
   * 这里断言的是「toMain 确实唤醒了」，不去规定它要不要判断（那是 AC9 分流的口径，别在判据里凭空定规格）。
   */
  check(
    String(p5.notice && p5.notice.headline).includes('把文案补全'),
    'S7e toMain 的标题带上「要你做什么」',
    p5.notice && p5.notice.headline
  )

  /* ---- S7f / S7g：#201 开关对同一份派发的影响（同一场景，只切开关）---- */
  const offDispatch = mkDispatch(off)
  const pOn = planWith({ dispatches: [], closing: [offDispatch], wakeReport: true })
  check(pOn.kind === 'notice', 'S7f 开关开 + never 派发：走通知支（回流主智能体）', `kind=${pOn.kind}`)
  check(pOn.notice ? pOn.notice.wake === true : false, 'S7f 开关开 + never 派发：唤醒根会话', `wake=${pOn.notice && pOn.notice.wake}`)
  check(
    pOn.report ? pOn.report.needsVerdict === true : false,
    "S7f 开关开 + never 派发：带 report（等价 'group'，走预取改动 / 判断那一支）",
    `needsVerdict=${pOn.report && pOn.report.needsVerdict}`
  )
  const pOff = planWith({ dispatches: [], closing: [offDispatch], wakeReport: false })
  check(pOff.kind === 'report', 'S7g 开关关 + 同一份 never 派发：仍是纯汇报（现行为不变）', `kind=${pOff.kind}`)
}

/* --------------------------------------------------------------------------
 * 4. 交付层：#201 开关开着时「交差真的回流主智能体」
 *
 * 上一节验的是分流（plan.kind）。但「回流」的落地结果是**交付做了什么**：
 * 走通知支 = `enqueueNotice` 一次（随后 `wakeForNotices` 起轮唤醒主智能体），
 * 走纯汇报支 = 写进 `pendingMemberReports`（由 `commitMemberReports` 以成员身份落进主对话）。
 *
 * 只验 plan.kind 挡不住一种真实缺陷：把开关的归一写对了、却仍调 `addMemberReport`（比如两支都调、
 * 或把 notice 也交给 commitMemberReports 藏起来）——那正是卡片里明确否掉的做法
 * （「不要复用 commitMemberReports 再藏消息」：那条 assistant 消息会以主智能体自己的话进它上下文）。
 * 所以这里真调 `deliverPlan`，只桩掉它的对外副作用（enqueueNotice / worktreeMergeGate / readMemberDiff）
 * 与写盘侧（commitMemberReports / getSession），断言**调用次数**与队列状态。
 * ------------------------------------------------------------------------ */

function buildDeliveryChain() {
  const { stripComments } = require(path.join(here, 'lib/strip-comments.cjs'))
  const before = crypto.createHash('md5').update(fs.readFileSync(CM_SRC, 'utf8')).digest('hex')
  const src = stripComments(fs.readFileSync(CM_SRC, 'utf8'))
  const names = [
    'noticeHead',
    'noticeBodyHead',
    'effectiveWake',
    'planConclusion',
    'addMemberReport',
    'deliverPlan',
    'memberFolderOf',
    'reportBlockOf'
  ]
  const parts = names.map((n) => [n, extractFn(src, n)])
  const missing = parts.filter(([, code]) => !code).map(([n]) => n)
  if (missing.length) throw new Error(`抽不到函数：${missing.join(', ')}（改名了？判据需要跟着改）`)
  let tsCode = `${parts.map(([, code]) => code).join('\n')}\nreturn { planConclusion, deliverPlan }\n`
  if (reverse) {
    /*
     * 反证（#201，两条都是真实会写出来的错误实现）：
     *  ① 开关归一被忽略（effectiveWake 永远回 never）→ 开了回流也不回流，结论仍以成员身份写进主对话；
     *  ② 纯汇报支也顺手发一条通知（「复用 commitMemberReports 又唤醒」）→ 关掉开关也会多起一轮。
     */
    const snap1 = tsCode
    tsCode = tsCode.replace("return main && memberWakeReportOn(main) ? 'group' : 'never'", "return 'never'")
    if (tsCode === snap1) {
      console.error('反证注入失败：effectiveWake 里找不到开关归一那一句，判据已失效')
      process.exit(2)
    }
    const snap2 = tsCode
    tsCode = tsCode.replace(
      'addMemberReport(main.id, { ...plan.report, diff: null })',
      "addMemberReport(main.id, { ...plan.report, diff: null }); enqueueNotice(main.id, { headline: 'x', body: 'y', wake: true })"
    )
    if (tsCode === snap2) {
      console.error('反证注入失败：deliverPlan 里找不到纯汇报那一支，判据已失效')
      process.exit(2)
    }
  }
  const code = esbuild.transformSync(tsCode, { loader: 'ts', format: 'cjs' }).code
  const after = crypto.createHash('md5').update(fs.readFileSync(CM_SRC, 'utf8')).digest('hex')
  if (after !== before) throw new Error('chat-members.ts 在抽取过程中被改动了？')
  /* eslint-disable no-new-func */
  return new Function(
    'personaName',
    'allDispatches',
    'memberGroupsWaiting',
    'isEn',
    'MEMBER_NOTICE_TAG',
    'memberWakeReportOn',
    'pendingMemberReports',
    'commitMemberReports',
    'enqueueNotice',
    'worktreeMergeGate',
    'readMemberDiff',
    'buildReportBlock',
    'formatDiffForModel',
    'getSession',
    'genId',
    'headOf',
    'parseReplySteps',
    'diffPaths',
    code
  )
}

async function runDeliveryChain() {
  const MEMBER_NOTICE_TAG = '</成员通知>'
  const mk = () => {
    const state = { notices: [], commits: 0, reports: new Map() }
    const build = buildDeliveryChain()
    return {
      state,
      mod: build(
        () => 'Deva',
        () => [],
        new Set(),
        () => false,
        MEMBER_NOTICE_TAG,
        // 开关模块（member-wake-report.ts）的替身：按场景喂进来的会话属性判定（真实现由 check-member-wake 验）。
        (session) => !!session && session.memberWakeReport === true,
        state.reports,
        () => {
          state.commits += 1
        },
        (id, n) => state.notices.push({ id, n }),
        () => Promise.resolve({ show: false }),
        () => Promise.resolve(null),
        () => '<成员回传>',
        () => '[改动摘要]',
        () => undefined,
        (p) => `${p}_1`,
        (s) => s,
        () => [],
        () => []
      )
    }
  }

  /** 一轮「成员交差」：真调 planConclusion 算计划，再真调 deliverPlan 执行它。 */
  const deliver = async (mod, { wake, wakeReport }) => {
    const dispatch = {
      toolUseId: 'tu_d1',
      model: 'test:model',
      wake,
      group: 'g10',
      task: '导入面板',
      delivered: true
    }
    const main = { id: SID, messages: [], members: [], memberWakeReport: wakeReport }
    const plan = mod.planConclusion(main, { sessionId: 'mem_1', name: '前端' }, [dispatch], '导入面板', 'done', '补了 6 个码的文案。', undefined, undefined)
    mod.deliverPlan(main, plan, 'mem_1')
    // deliverPlan 要拍板那一支经 worktreeMergeGate 的 promise 链才 enqueueNotice：等一个宏任务。
    await new Promise((r) => setTimeout(r, 20))
    return { plan, main }
  }

  /* ---- S10：开关开 + never 派发 → 交差回流（enqueueNotice 一次、不写 member report）---- */
  {
    const { state, mod } = mk()
    const { plan } = await deliver(mod, { wake: 'never', wakeReport: true })
    check(plan.kind === 'notice', 'S10a 开关开：交差走通知支', `kind=${plan.kind}`)
    check(state.notices.length === 1, 'S10a enqueueNotice 恰好 1 次（回流主智能体的入口只有一个）', `次数=${state.notices.length}`)
    check(
      state.notices[0] ? state.notices[0].n.wake === true : false,
      'S10b 交出去的通知带 wake=true（随后 wakeForNotices 会起轮唤醒主智能体）',
      `wake=${state.notices[0] && state.notices[0].n.wake}`
    )
    check(state.reports.size === 0, 'S10b pendingMemberReports 空（没有排队等写的成员汇报）', `size=${state.reports.size}`)
    check(state.commits === 0, 'S10c commitMemberReports 一次都没调（不把结论写进主对话冒充成员身份）', `调用=${state.commits}`)
  }

  /* ---- S11：开关关 + 同一场景 → 现行为（成员以自己的身份回复，不唤醒）---- */
  {
    const { state, mod } = mk()
    const { plan } = await deliver(mod, { wake: 'never', wakeReport: false })
    check(plan.kind === 'report', 'S11a 开关关：交差仍走纯汇报支', `kind=${plan.kind}`)
    check(state.notices.length === 0, 'S11a 开关关：不发通知（不唤醒根会话）', `次数=${state.notices.length}`)
    check(state.reports.size === 1, 'S11b 开关关：结论进 pendingMemberReports（以成员身份落进主对话）', `size=${state.reports.size}`)
    check(state.commits === 1, 'S11b commitMemberReports 恰好 1 次', `调用=${state.commits}`)
  }

  /* ---- S12：开关开 + 成员报错 → 错误处理路径不受影响（仍唤醒，不是被开关带出来的）---- */
  {
    const { state, mod } = mk()
    const dispatch = { toolUseId: 'tu_d3', model: 'test:model', wake: 'never', group: 'g12', task: '导入面板', delivered: true }
    const main = { id: SID, messages: [], members: [], memberWakeReport: true }
    const plan = mod.planConclusion(main, { sessionId: 'mem_1', name: '前端' }, [dispatch], '导入面板', 'failed', '只做到一半。', '命令超时', undefined)
    mod.deliverPlan(main, plan, 'mem_1')
    await new Promise((r) => setTimeout(r, 20))
    check(plan.kind === 'notice', 'S12a 开关开 + 成员报错：走通知支', `kind=${plan.kind}`)
    check(plan.notice ? plan.notice.wake === true : false, 'S12a 报错仍然唤醒主智能体（补救机会不因回流而变）', `wake=${plan.notice && plan.notice.wake}`)
    check(state.notices.length === 1, 'S12b 报错也恰好一条通知', `次数=${state.notices.length}`)
    check(state.reports.size === 0 && state.commits === 0, 'S12b 报错不写 member report', `reports=${state.reports.size} commits=${state.commits}`)
  }
}

/**
 * 幂等保护（审查 R2 HIGH）：`recordVerdict` 对「已拍板」的交差必须拒绝，对「未拍板重复提交」按设计覆盖。
 *
 * 抽 `recordVerdict` + `targetReport` 两个函数体（依赖很窄：saveProject / publishSessionsChanged / emit /
 * parseReportBlock 四个符号，全部可桩），真跑产品源码。为什么必须真跑：R1 把 targetReport 的提前 return
 * 换成 continue 时，顺带的幂等保护丢了——那正是「定位函数兼职做保护」的典型，只有把提交那段真跑一遍才看得见。
 */
const CM_TEXT = () => fs.readFileSync(CM_SRC, 'utf8')

function buildVerdictFn() {
  const { stripComments } = require(path.join(here, 'lib/strip-comments.cjs'))
  const src = stripComments(CM_TEXT())
  const parts = ['targetReport', 'recordVerdict'].map((n) => [n, extractFn(src, n)])
  const missing = parts.filter(([, code]) => !code).map(([n]) => n)
  if (missing.length) throw new Error(`抽不到函数：${missing.join(', ')}`)
  let tsCode = `
${parts.find(([n]) => n === 'targetReport')[1]}
${parts.find(([n]) => n === 'recordVerdict')[1]}
return recordVerdict
`
  if (reverse) {
    // 反证：去掉「已拍板就拒绝」那一段，回到 R2 实测的缺陷形态（后一份判断无声覆盖前一份）。
    const before = tsCode
    tsCode = tsCode.replace(/if \(prev\.decision\)[\s\S]*?}\s*\n/, '')
    if (tsCode === before) {
      console.error('反证注入失败：recordVerdict 里找不到 prev.decision 判断，判据已失效')
      process.exit(2)
    }
  }
  const code = esbuild.transformSync(tsCode, { loader: 'ts', format: 'cjs' }).code
  /* eslint-disable no-new-func */
  return new Function(
    'parseReportBlock',
    'saveProject',
    'publishSessionsChanged',
    'emit',
    code
  )
}

function runVerdictGuard() {
  let make
  try {
    make = buildVerdictFn()
  } catch (e) {
    bad('S8 幂等保护：抽取 recordVerdict 失败', String(e.message).slice(0, 200))
    return
  }

  const parseReportBlock = (c) => {
    const m = /交差：(rp_[\w-]+)/.exec(c)
    if (!m) return null
    // needsVerdict：回传块里带「拍板：」那行才是要判断的（与产品一致）。
    return { id: m[1], needsVerdict: /拍板：/.test(c) }
  }
  const block = (id) => `<成员回传>\n交差：${id}\n成员：前端\n任务：导入面板\n拍板：告知\n</成员回传>`
  const mkMain = (ids) => ({
    id: SID,
    messages: ids.map((id) => ({ role: 'user', content: block(id) })),
    reports: undefined
  })
  const args = (over) => ({
    conclusion: 'merge',
    why: '读到 src/a.ts 把错误码查表换成了 map，与任务一致。',
    files: [{ path: 'src/a.ts', note: '换成按错误码查表' }],
    ...over
  })
  /** 每次构建一份新的 recordVerdict（桩各场景独立记数）。 */
  const mk = () => make(parseReportBlock, () => {}, () => {}, () => {})

  /* ---- S8a：先 merge 再 hold，未拍板 → 按设计覆盖，后一份是终值 ---- */
  {
    const record = mk()
    const main = mkMain(['rp_1'])
    const r1 = record(main, args({ conclusion: 'merge', report: 'rp_1' }))
    const r2 = record(main, args({ conclusion: 'hold', report: 'rp_1' }))
    check(r1.isError === false, 'S8a 第一次提交成功', `err=${r1.isError}`)
    check(
      r1.summary.includes('判断：'),
      'S8a 首次回执说「已提交判断」而不是「已更新」',
      r1.summary
    )
    check(r2.isError === false, 'S8a 未拍板时第二次提交也受理（允许改口）', `err=${r2.isError}`)
    check(
      r2.content.includes('更新判断'),
      'S8a 第二次回执明说是「更新判断」（不是静默覆盖）',
      r2.content.slice(0, 40)
    )
    check(
      main.reports.rp_1.verdict.conclusion === 'hold',
      'S8a 边车存的是后一份（hold），前一份不残留',
      main.reports.rp_1.verdict.conclusion
    )
    check(
      !main.reports.rp_1.verdict.why.includes('merge'),
      'S8a 后一份的依据整份替换（不是两份混在一起）',
      main.reports.rp_1.verdict.why.slice(0, 30)
    )
  }

  /* ---- S8b：拍板后再提交 → 必须拒绝，且边车一字不改（审查 R2 的缺陷本体）---- */
  {
    const record = mk()
    const main = mkMain(['rp_1'])
    record(main, args({ conclusion: 'merge', report: 'rp_1' }))
    // 用户拍板（等价于 resolveReport 写进 decision）
    main.reports.rp_1 = { ...main.reports.rp_1, decision: { kind: 'merge', at: Date.now() } }
    const before = JSON.stringify(main.reports.rp_1)
    const r3 = record(main, args({ conclusion: 'hold', report: 'rp_1' }))
    check(r3.isError === true, 'S8b 拍板后再提交被拒（isError）', `err=${r3.isError}`)
    check(
      r3.summary.includes('拍过板') || r3.content.includes('拍过板'),
      'S8b 回执说清「用户已拍过板，判断不能再改」',
      r3.summary
    )
    check(
      JSON.stringify(main.reports.rp_1) === before,
      'S8b 被拒时边车一字不改（依据不会被悄悄换掉）',
      JSON.stringify(main.reports.rp_1).slice(0, 60)
    )
    check(main.reports.rp_1.verdict.conclusion === 'merge', 'S8b 边车里仍是最初那份 merge')
  }

  /* ---- S8c：三条待判断并存 + 其中一条已拍板 → 按编号各自独立 ---- */
  {
    const record = mk()
    const main = mkMain(['rp_1', 'rp_2', 'rp_3'])
    record(main, args({ conclusion: 'merge', report: 'rp_3' }))
    main.reports.rp_3 = { ...main.reports.rp_3, decision: { kind: 'merge', at: 1 } }
    // rp_3 已拍板 → 拒；rp_1 / rp_2 未拍板 → 照常各自受理
    check(record(main, args({ conclusion: 'hold', report: 'rp_3' })).isError === true, 'S8c 已拍板的 rp_3 被拒')
    check(record(main, args({ conclusion: 'hold', report: 'rp_1' })).isError === false, 'S8c rp_1 照常受理')
    check(record(main, args({ conclusion: 'merge', report: 'rp_2' })).isError === false, 'S8c rp_2 照常受理')
    check(main.reports.rp_1.verdict.conclusion === 'hold', 'S8c rp_1 存的是 hold')
    check(main.reports.rp_2.verdict.conclusion === 'merge', 'S8c rp_2 存的是 merge')
    check(main.reports.rp_3.verdict.conclusion === 'merge', 'S8c rp_3 保持原判断（未被覆盖）')
  }

  /* ---- S8d：编号找不到（不在对话里）→ 拒，提示里不再说「已经判断过了」---- */
  {
    const record = mk()
    const main = mkMain(['rp_1'])
    const r = record(main, args({ report: 'rp_9' }))
    check(r.isError === true, 'S8d 编号不存在时被拒', `err=${r.isError}`)
    check(
      !r.content.includes('已经判断过了'),
      'S8d 提示文案不再谎称「已经判断过了」（targetReport 不查 reports，它判不出这个）',
      r.content.slice(0, 40)
    )
  }
}

main().catch((e) => {
  console.error('判据自身失败：', e)
  process.exit(2)
})
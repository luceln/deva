#!/usr/bin/env node
/**
 * 判据：#112 第 3 步——手机端 plus 看板写操作（`plus_act` / `plus_act_result`）的后端侧。
 *
 * ## 守什么
 *
 *  1. **协议与接线**：`shared/remote-web-plus.ts` 有 `plus_act` 请求帧与 `plus_act_result` 结果帧；
 *     adapter 的 `plus_act` 分派在「已认证连接」检查之后，回执带 rid 与 result，caps 声明 `board-write`。
 *  2. **每个动作的正例**：23 个 act 各走一次真实服务层（真实 `board-store` + 临时 DEVA_HOME），
 *     断言返回卡 / 结果字段（如 `forced`、`removed`、`gates`）与落盘。
 *  3. **与 IPC 同源**：每个动作在两张同状态的卡上各走一次——一张走 `applyBoardAct`、一张走
 *     `board-ipc.ts` 的真实 handler——比对 `ok`、通知条数、通知文案（卡号标题归一后逐字同）与 wake 档。
 *  4. **门禁服务端复判**：缺 `acceptance` 推 building 被拒、只有 proposed 决策推 planned 被拒、
 *     结项条件不齐 / 不在 building 被拒、测试门字段经通道改被拒、系统留痕评论不能 resolve；
 *     拒绝时盘上零变化，强推带 `forced` 且落 `advance-force` 系统留痕。
 *  5. **写后增量**：写成功后 `onBoardChanged → BoardFeed` 下发 `plus_board_delta`（rev 递增、
 *     changed 带新值）；被门禁拒绝时无变化、不发帧。
 *  6. **协议层错误不吞**：不认识的 act / 缺参数 → `invalid` 回执（不抛异常）。
 *
 * ## 反向（`--break=`）
 *  - `skip-gate`：掐掉 `advanceCard` 里「门没过就拒」那一支 → 缺验收 / 只有 proposed 的
 *    SC3/SC4/SC5/SC6/SC7（以及依赖门禁拒绝的 I2）会成功推进而变红，证「门禁由 advanceCard 执行」；
 *    #51 审查后不再是「改走 setColumn」——那条路会先撞 `applySetColumn` 的向前守卫，
 *    失败原因变成「向前请经 advanceCard」，原来的绕过语义就验不到了；
 *  - `force-no-flag`：advance-force 不传 force → `forced` 与系统留痕断言红；
 *  - `wake-drift`：set-column 通知 wake 改成 true → 与 IPC 通知的 parity 断言红；
 *  - `test-gate-field`：update 不查 `testGateFieldError` → 测试门字段拒绝断言红；
 *  - `unknown-ok`：不认识的 act 回 ok → 协议层错误断言红；
 *  - `creator-from-wire`：create 用请求里的 creator → 身份断言红。
 *
 * 用法：`node .deva/qa/check-plus-board-act.cjs [--break=<name>]`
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
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plus-board-act')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-board-act-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'config.json'),
  JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] }, antiHandroll: { level: 'standard' } }, null, 2)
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

/* ── 夹具 ───────────────────────────────────────────────────────────────────── */

const SID = 'sess-plus-act'
const NOW = 1700000000000
const conf = (id) => ({
  id,
  conclusion: '方案已确认',
  reason: '判据夹具',
  scope: 'qa',
  stage: 'scope',
  status: 'confirmed',
  decidedBy: 'user',
  createdAt: NOW
})
const mkCard = (id, seq, o = {}) => ({
  id,
  seq,
  title: o.title ?? `卡${seq}`,
  kind: o.kind ?? 'req',
  column: o.column ?? 'clarify',
  projectId: 'p1',
  draft: o.draft ?? false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: o.comments ?? [],
  decisions: o.decisions ?? [],
  claims: o.claims ?? [],
  creator: { id: 'user', name: '本机用户' },
  sessionId: o.sessionId ?? SID,
  ...(o.cardType ? { cardType: o.cardType } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {}),
  ...(o.childState ? { childState: o.childState } : {}),
  ...(o.discardedAt ? { discardedAt: o.discardedAt } : {}),
  ...(o.closedAt ? { closedAt: o.closedAt } : {}),
  ...(o.acceptance !== undefined ? { acceptance: o.acceptance } : {}),
  ...(o.priority ? { priority: o.priority } : {}),
  ...(o.tags ? { tags: o.tags } : {}),
  ...(o.description ? { description: o.description } : {}),
  ...(o.features ? { features: o.features } : {})
})

/* #235：一条带验证绑定的验收项（building 门要求每条未退役条目至少 1 条 verify 绑定）。 */
const ACC_OK = { id: 'AC-1', text: '验收', verify: [{ kind: 'manual', note: '人工确认' }] }

const CARDS = [
  /* update / save-detail 的一对 */
  mkCard('u1', 11, { title: '更新卡', acceptance: ['旧验收'], description: '旧描述', priority: 'P1', tags: ['a'] }),
  mkCard('u2', 12, { title: '更新卡', acceptance: ['旧验收'], description: '旧描述', priority: 'medium', tags: ['a'] }),
  mkCard('d1', 13, { title: '详情卡' }),
  mkCard('d2', 14, { title: '详情卡' }),
  /* confirm-draft 的一对 */
  mkCard('cd1', 15, { title: '草稿卡', draft: true }),
  mkCard('cd2', 16, { title: '草稿卡', draft: true }),
  /* set-column：通过门禁（clarified → building）的一对 */
  /* #235：building 门另要求每条未退役验收项至少 1 条 verify 绑定，所以判据串从 ['验收'] 换成带 verify 的对象。 */
  mkCard('g1', 17, { title: '推进卡', column: 'clarified', acceptance: [ACC_OK], decisions: [conf('g1-d')] }),
  mkCard('g2', 18, { title: '推进卡', column: 'clarified', acceptance: [ACC_OK], decisions: [conf('g2-d')] }),
  /* 缺 acceptance 的 planned 卡（推 building 被拒） */
  mkCard('g3', 19, { title: '缺验收卡', column: 'planned', decisions: [conf('g3-d')] }),
  /* 只有 proposed 决策的 clarified 卡（推 planned 被拒） */
  mkCard('g5', 21, { title: '缺决策卡', column: 'clarified', decisions: [{ id: 'g5-d', conclusion: '还在讨论', reason: 'r', scope: 's', stage: 'scope', status: 'proposed', decidedBy: 'ai', createdAt: NOW }] }),
  /* 回退 / 取消列的一对 */
  mkCard('g6', 22, { title: '回退卡', column: 'planned', acceptance: [ACC_OK], decisions: [conf('g6-d')] }),
  mkCard('g7', 23, { title: '回退卡', column: 'planned', acceptance: [ACC_OK], decisions: [conf('g7-d')] }),
  /* advance-force 的一对（无决策、缺口明显） */
  mkCard('f1', 24, { title: '强推卡' }),
  mkCard('f2', 25, { title: '强推卡' }),
  /* 评论的一对 */
  mkCard('m1', 26, { title: '评论卡' }),
  mkCard('m2', 27, { title: '评论卡' }),
  /* 系统留痕评论（不可 resolve / 不可删） */
  mkCard('m3', 28, {
    title: '留痕卡',
    comments: [{ id: 'sys1', authorId: 'ai', authorName: 'AI', body: '强推留痕', systemNote: 'advance-force', createdAt: NOW }]
  }),
  /* 决策的一对 */
  mkCard('q1', 29, {
    title: '决策卡',
    decisions: [
      { id: 'qd1', conclusion: '采用 A 方案', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: NOW },
      { id: 'qd2', conclusion: '备选 B 方案', reason: 'r', scope: 's', stage: 'detail', status: 'rejected', decidedBy: 'ai', createdAt: NOW }
    ]
  }),
  mkCard('q2', 30, {
    title: '决策卡',
    decisions: [
      { id: 'qd1', conclusion: '采用 A 方案', reason: 'r', scope: 's', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: NOW },
      { id: 'qd2', conclusion: '备选 B 方案', reason: 'r', scope: 's', stage: 'detail', status: 'rejected', decidedBy: 'ai', createdAt: NOW }
    ]
  }),
  /* 归类 + 工作项：child-state / assign-child 的一对 */
  mkCard('k1', 31, { title: '归类卡', cardType: 'category' }),
  mkCard('k2', 32, { title: '归类卡', cardType: 'category' }),
  mkCard('k3', 33, { title: '工作项卡', parentId: 'k1', childState: 'pending' }),
  mkCard('k4', 34, { title: '工作项卡', parentId: 'k2', childState: 'pending' }),
  mkCard('k5', 35, { title: '独立卡' }),
  mkCard('k6', 36, { title: '独立卡' }),
  /* claim / unclaim 的一对（已有别的会话认领） */
  mkCard('k7', 37, { title: '认领卡', claims: [{ sessionId: 'sess-old', lastActiveAt: NOW, name: '老会话' }] }),
  mkCard('k8', 38, { title: '认领卡', claims: [{ sessionId: 'sess-old', lastActiveAt: NOW, name: '老会话' }] }),
  /* remove / restore 的一对 */
  mkCard('l1', 39, { title: '回收卡' }),
  mkCard('l2', 40, { title: '回收卡' }),
  /* reopen 的一对（已结项） */
  mkCard('l3', 41, { title: '结项卡', column: 'building', closedAt: NOW }),
  mkCard('l4', 42, { title: '结项卡', column: 'building', closedAt: NOW }),
  /* closeout：归类卡（豁免结项条件）成功的一对 */
  mkCard('l5', 43, { title: '待结归类', cardType: 'category' }),
  mkCard('l6', 44, { title: '待结归类', cardType: 'category' }),
  /* closeout 拒绝：building 但无留痕的工作项、不在 building 的工作项 */
  mkCard('l7', 45, { title: '缺留痕卡', column: 'building' }),
  mkCard('l8', 46, { title: '未开工卡', column: 'clarify' }),
  /* 功能点的一对 */
  mkCard('fe1', 48, { title: '功能点卡', features: [{ id: 'fp1', text: '功能一', status: 'todo' }] }),
  mkCard('fe2', 49, { title: '功能点卡', features: [{ id: 'fp1', text: '功能一', status: 'todo' }] }),
  /* 写后增量用的卡 */
  mkCard('z1', 47, { title: '增量卡' }),
  /* #122 新增 9 个 act 的夹具 */
  mkCard('da1', 50, { title: '决策新增卡' }),
  mkCard('da2', 51, { title: '决策新增卡' }),
  mkCard('vf1', 52, { title: '验收卡' }),
  mkCard('ms1', 53, { title: '里程碑卡' }),
  mkCard('cm1', 54, { title: '提交卡' })
]

const boardFile = path.join(process.env.DEVA_HOME, 'board.json')
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
fs.writeFileSync(
  boardFile,
  JSON.stringify(
    { version: 1, lastSeq: 54, projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards: CARDS },
    null,
    2
  )
)
const diskCard = (id) => JSON.parse(fs.readFileSync(boardFile, 'utf8')).cards.find((c) => c.id === id)
const diskProjects = () => JSON.parse(fs.readFileSync(boardFile, 'utf8')).projects

/* ── 构建 bundle（真实 board-store / board-ipc / board-notice，不桩业务模块） ──── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as act from ${JSON.stringify(path.join(WEB, 'board-act.ts'))}`,
      `export * as feed from ${JSON.stringify(path.join(WEB, 'board.ts'))}`,
      `export * as notice from ${JSON.stringify(path.join(SVC, 'board-notice.ts'))}`,
      `export * as bg from ${JSON.stringify(path.join(SVC, 'background-tasks.ts'))}`,
      `export * as locks from ${JSON.stringify(path.join(SVC, 'chat-locks.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as boardStore from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as ipc from ${JSON.stringify(path.join(SVC, 'board-ipc.ts'))}`,
      `export * as stub from ${JSON.stringify(STUB)}`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    /*
     * 注入分两类：改 `remote/web/board-act.ts` 的，与改 `board-advance.ts` 的。早先只有一个
     * board-act 的 onLoad，锚点全在它里面；#51 审查后 `skip-gate` 要掐 `advanceCard` 自带的门禁
     * （向前改走 setColumn 会先被 `applySetColumn` 的向前守卫拒掉，验不到绕过门禁），
     * 于是按目标文件拆成两个 onLoad。`must` 锚点不存在时抛错——注入不上的「红」不算验过。
     */
    const patchFile = (patch) => (a) => {
      let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
      const must = (from, to) => {
        if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（${path.basename(a.path)}）：${from}`)
        src = src.replace(from, to)
      }
      patch(must)
      return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
    }
    const advanceBreak = new Set(['skip-gate'])
    plugins.push({
      name: 'break',
      setup(b) {
        /* 1) board-act.ts：除 skip-gate 之外的注入都在这里。 */
        if (!advanceBreak.has(BREAK)) {
          b.onLoad(
            { filter: /remote[\\/]web[\\/]board-act\.ts$/ },
            patchFile((must) => {
              if (BREAK === 'force-no-flag') {
                must('advanceCard(id, column, BOARD_HUMAN_CALLER, { dragged, force: true })', 'advanceCard(id, column, BOARD_HUMAN_CALLER, { dragged })')
              } else if (BREAK === 'wake-drift') {
                must(
                  'text: from ? textMove(card, from, column) : textMoveTo(card, column),\n    wake: false\n  }))\n}\n\n/** 带缺口强推',
                  'text: from ? textMove(card, from, column) : textMoveTo(card, column),\n    wake: true\n  }))\n}\n\n/** 带缺口强推'
                )
              } else if (BREAK === 'test-gate-field') {
                must(
                  'const denied = testGateFieldError(patch)\n  if (denied) return denied\n  return noticeAfter(updateCard',
                  'const denied = testGateFieldError(patch)\n  if (denied) {\n    /* QA_BREAK：不拦 */\n  }\n  return noticeAfter(updateCard'
                )
              } else if (BREAK === 'unknown-ok') {
                must(
                  "return invalid(`不认识的看板操作：${act || '（缺少 act）'}`)",
                  'return { ok: true, card: null }'
                )
              } else if (BREAK === 'creator-from-wire') {
                must(
                  'return createCard({ ...input, creator: { id: BOARD_HUMAN_CALLER.id, name: BOARD_HUMAN_CALLER.name } })',
                  'return createCard({ ...input, creator: (input as { creator?: BoardCardCreate["creator"] }).creator ?? { id: BOARD_HUMAN_CALLER.id, name: BOARD_HUMAN_CALLER.name } })'
                )
              } else {
                throw new Error(`未知的 --break=${BREAK}`)
              }
            })
          )
        }
        /* 2) board-advance.ts：skip-gate 掐 `advanceCard` 自带的门禁（证门禁由它执行）。 */
        if (advanceBreak.has(BREAK)) {
          b.onLoad(
            { filter: /services[\\/]board-advance\.ts$/ },
            patchFile((must) => {
              /*
               * #51 审查后不能再靠「向前改走 setColumn」来注入：`applySetColumn` 的向前守卫会先拒成
               * invalid（指向 advanceCard），SC1/SC2 被它打死，SC3/SC5/SC6/SC7 的「绕过门禁」语义
               * 就没被验到（它们只是换了个理由失败）。
               * 现在把注入点挪进 `advanceCard` 自身：掐掉「门没过就拒」那一支，让门禁结果算了但不拦。
               * 于是缺验收的 SC3/SC4/SC5、只有 proposed 的 SC6/SC7 会成功推进而变红——失败原因正是
               * 「门禁由 advanceCard 执行」；`check` 本身照常算，强推分支（AF2–AF5）不受影响。
               */
              must(
                '  if (!check.ok && !forced) {',
                '  if (false && !check.ok && !forced) {'
              )
            })
          )
        }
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

/* ── 静态：协议帧与 adapter 接线 ────────────────────────────────────────────── */

function statics() {
  const rw = stripComments(fs.readFileSync(path.join(SRC, 'shared', 'remote-web-plus.ts'), 'utf8'))
  const ad = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const ba = stripComments(fs.readFileSync(path.join(WEB, 'board-act.ts'), 'utf8'))
  yes('A1 remote-web-plus 有 plus_act 请求帧', /\|\s*\{\s*t:\s*'plus_act';\s*rid:\s*string;\s*act:\s*PlusActRequest\s*\}/.test(rw))
  yes('A2 remote-web-plus 有 plus_act_result 结果帧', /\|\s*\{\s*t:\s*'plus_act_result';\s*rid:\s*string;\s*result:\s*PlusActResult\s*\}/.test(rw))
  yes('A3 remote-web-plus 导出 PlusActRequest 与 PlusActResult', /export type PlusActRequest =/.test(rw) && /export type PlusActResult =/.test(rw))
  yes(
    'A3b remote-web.ts 只把两条 plus 帧联合类型接进 WebClientFrame / WebServerFrame',
    /\|\s*PlusClientFrame/.test(fs.readFileSync(path.join(SRC, 'shared', 'remote-web.ts'), 'utf8')) &&
      /\|\s*PlusServerFrame/.test(fs.readFileSync(path.join(SRC, 'shared', 'remote-web.ts'), 'utf8'))
  )
  yes('A4 caps 声明 board-write 能力', /features:\s*\[[^\]]*'board-write'[^\]]*\]/.test(ad))
  yes('A5 adapter 分派 plus_act 到 handlePlusAct', /case 'plus_act':\s*\n\s*return handlePlusAct\(\(f\) => conn\.send\(f\), f\.rid, f\.act\)/.test(ad))
  yes('A6 adapter 引入 handlePlusAct、通道处理回 plus_act_result', /from '\.\/board-act'/.test(ad) && /t: 'plus_act_result',\s*rid,\s*result: await applyBoardAct\(act\)/.test(ba))
  const authAt = ad.indexOf('if (!did) return conn.close()')
  const caseAt = ad.indexOf("case 'plus_act':")
  yes('A7 plus_act 分派在已认证连接检查之后', authAt > 0 && caseAt > authAt, `auth=${authAt} case=${caseAt}`)
  yes('A8 异常也回 plus_act_result（reason:error，rid 不悬空）', /reason: 'error'/.test(ba))
  yes('A10 缺 rid 回现有错误帧 err/bad_request', /t: 'err', code: 'bad_request'/.test(ba))
  yes('A9 board-act 不读请求里的 caller（身份恒 BOARD_HUMAN_CALLER）', !/a\.caller|raw\.caller|\.caller\b/.test(ba.replace(/\/\*[\s\S]*?\*\//g, '')))
  /* #122 新增 9 个 act 复用现有服务层函数，不另造写路径（静态：从对应服务模块 import）。 */
  yes(
    'A11 #122 新增 act 复用现有服务层函数（decision-add/verify/milestone/commit-add/project-*）',
    /from '\.\.\/\.\.\/board-decision'/.test(ba) &&
      /\baddDecision\b/.test(ba) &&
      /from '\.\.\/\.\.\/board-verify'/.test(ba) &&
      /\brunVerification\b/.test(ba) &&
      /from '\.\.\/\.\.\/board-milestone'/.test(ba) &&
      /\baddMilestone\b/.test(ba) &&
      /from '\.\.\/\.\.\/board-commits'/.test(ba) &&
      /\bresolveCommitChecked\b/.test(ba) &&
      /from '\.\.\/\.\.\/board-project'/.test(ba) &&
      /\bcreateProject\b/.test(ba) &&
      /\bupdateProject\b/.test(ba) &&
      /\barchiveProject\b/.test(ba) &&
      /\bdeleteProject\b/.test(ba)
  )
}

/* ── 主流程 ─────────────────────────────────────────────────────────────────── */

async function main() {
  console.log(`# plus_act 后端判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  statics()

  const M = await build()
  const applyBoardAct = M.act.applyBoardAct
  const card = (id) => M.boardStore.getCard(id)

  /* 会话 + 上锁：通知只入队列不被消费，判据要观察投递出去的那一条。 */
  const s = M.store.ensureSession(SID, { personaId: 'general' })
  s.title = '判据会话'
  s.createdAt = 1
  s.updatedAt = 1
  s.messages = [{ role: 'user', content: 'go' }]
  M.locks.busySessions.set(SID, 'turn-test')

  M.ipc.registerBoardIpc(() => M.stub.__test.makeWindow('main'))
  const h = M.stub.__test.ipcHandlers
  const ipc = (ch) => {
    const fn = h.get(ch)
    if (typeof fn !== 'function') throw new Error(`IPC 未注册：${ch}`)
    return fn
  }
  const norm = (t) => String(t ?? '').replace(/#\d+「[^」]*」/g, '#N「T」')
  const flush = () => {
    M.notice.flushBoardNotices(SID)
    const q = M.bg.pendingNotices.get(SID) ?? []
    M.bg.pendingNotices.delete(SID)
    return q
  }

  /**
   * 同一动作走 act（卡 A）与走 IPC handler（卡 B）各一次，比对 ok 与通知（文案归一后逐字同、wake 同）。
   * 返回两边结果，调用方再各自断言卡上的字段。
   */
  const both = async (label, actFn, ipcFn, opt = {}) => {
    flush() /* 清掉上一条直接调 applyBoardAct 留下的通知，免得混进这条的对比 */
    const r1 = await actFn()
    const q1 = flush()
    const r2 = await ipcFn()
    const q2 = flush()
    yes(`${label}·a act 与 IPC 的 ok 一致`, r1.ok === r2.ok, `act=${JSON.stringify(r1).slice(0, 140)} ipc=${JSON.stringify(r2).slice(0, 140)}`)
    yes(`${label}·b 通知条数与 IPC 一致`, q1.length === q2.length, `act=${q1.length} ipc=${q2.length}`)
    if (q1.length && q2.length) {
      /* IPC 的 update 入参是整份 `BoardCardUpdate`（带 id），`fieldLabels` 会多列一个 id；act 的 patch
       * 按协议是 `Omit<..., 'id'>`。对比前把 IPC 文案里多出来的那个 `id / ` 去掉。 */
      const b2 = opt.normIpc ? opt.normIpc(norm(q2[0].body)) : norm(q2[0].body)
      yes(
        `${label}·c 文案与 IPC 逐字同（卡号标题归一）`,
        norm(q1[0].body) === b2,
        `act=${norm(q1[0].body).replace(/\n/g, '⏎')} ipc=${b2.replace(/\n/g, '⏎')}`
      )
      yes(`${label}·d wake 与 IPC 同`, q1[0].wake === q2[0].wake, `act=${q1[0].wake} ipc=${q2[0].wake}`)
    }
    if (opt.wake !== undefined) {
      yes(`${label}·e act 通知 wake=${opt.wake}`, q1.length === 1 && q1[0].wake === opt.wake, `q=${q1.length} wake=${q1[0]?.wake}`)
    }
    return { r1, q1, r2, q2 }
  }

  /* ── create ──────────────────────────────────────────────────────────────── */

  const cInput = { title: '手机新建卡', kind: 'req', cardType: 'item', draft: true, owner: { id: 'user', name: '本机用户' }, projectId: 'p1' }
  const c1 = await applyBoardAct({ act: 'create', input: { ...cInput, creator: { id: 'evil', name: '冒充者' } } })
  yes('C1 create 成功且返回卡', c1.ok === true && c1.card && c1.card.title === '手机新建卡', JSON.stringify(c1).slice(0, 160))
  eq('C2 creator 由电脑端填本机用户（请求里的 creator 被覆盖）', { id: c1.card?.creator?.id, name: c1.card?.creator?.name }, { id: 'user', name: '本机用户' })
  yes('C3 create 建出的是草稿工作项', c1.card?.draft === true && c1.card?.cardType === 'item')
  const c2 = await applyBoardAct({ act: 'create', input: { ...cInput, testCommand: 'npm test' } })
  yes('C4 create 带 testCommand 被拒（测试门字段只在 AI 工具面改）', c2.ok === false && c2.reason === 'invalid' && /测试命令/.test(c2.message ?? ''), c2.message)
  const c3 = await ipc('taskboard:create')(null, { ...cInput, creator: { id: 'user', name: '本机用户' } })
  yes('C5 IPC create 与 act create 结果一致', c3.ok === true && c3.card.title === c1.card.title && c3.card.draft === c1.card.draft && c3.card.kind === c1.card.kind)
  const c4 = await applyBoardAct({ act: 'create' })
  yes('C6 create 缺 input → invalid', c4.ok === false && c4.reason === 'invalid')

  /* ── update ──────────────────────────────────────────────────────────────── */

  const patchU = { title: '更新后的标题', priority: 'P0', tags: ['x', 'y'], acceptance: ['验收1', '验收2'] }
  const u1 = await both(
    'U1 update',
    () => applyBoardAct({ act: 'update', id: 'u1', patch: patchU }),
    () => ipc('taskboard:update')(null, { id: 'u2', ...patchU }),
    { wake: false, normIpc: (t) => t.replace(' 的id / ', ' 的') }
  )
  /*
   * #235：`acceptance` 从 `string[]` 变成 `{ id, text }[]`，断言期望随之换形状——
   * u1 原来那条老字符串『旧验收』读盘归一成 AC-1（占着 1 号），新传的两条字符串没带 id 是新增，
   * 编号从高水位 + 1 起分配 → AC-2 / AC-3（不复用号、不按文字去重）。
   * 复核轮起新建条目还带服务端写的 `reviewedTextHash`（新建即已复核）；当前文字哈希不落盘，所以这里只比 id / text。
   */
  eq(
    'U2 update 落盘新值',
    {
      title: card('u1').title,
      priority: card('u1').priority,
      tags: card('u1').tags,
      acceptance: (card('u1').acceptance || []).map((x) => ({ id: x.id, text: x.text }))
    },
    {
      title: '更新后的标题',
      priority: 'P0',
      tags: ['x', 'y'],
      acceptance: [
        { id: 'AC-2', text: '验收1' },
        { id: 'AC-3', text: '验收2' }
      ]
    }
  )
  yes(
    'U2b 新建条目带服务端写的 reviewedTextHash（新建即已复核）',
    (card('u1').acceptance || []).every((x) => typeof x.reviewedTextHash === 'string' && /^[0-9a-f]{8}$/.test(x.reviewedTextHash)),
    JSON.stringify(card('u1').acceptance)
  )
  eq('U3 update 磁盘上也是新值', diskCard('u1').title, '更新后的标题')
  const u4 = await applyBoardAct({ act: 'update', id: 'u1', patch: { acceptance: [] } })
  yes('U4 acceptance 传空数组清键', u4.ok === true && card('u1').acceptance === undefined, JSON.stringify(card('u1').acceptance))
  const u5 = await applyBoardAct({ act: 'update', id: 'u1', patch: { title: '不该生效', testTimeoutMs: 5 } })
  yes('U5 update 带 testTimeoutMs 整次被拒', u5.ok === false && u5.reason === 'invalid' && card('u1').title === '更新后的标题', u5.message)
  const u6 = await applyBoardAct({ act: 'update', id: 'nope', patch: { title: 'x' } })
  yes('U6 update 缺卡 → not-found', u6.ok === false && u6.reason === 'not-found', JSON.stringify(u6))

  /* ── save-detail ─────────────────────────────────────────────────────────── */

  const patchD = { description: '新描述', priority: 'P0', tags: ['t1'] }
  const d1 = await both(
    'D1 save-detail',
    () => applyBoardAct({ act: 'save-detail', id: 'd1', patch: patchD }),
    () => ipc('taskboard:save-detail')(null, 'd2', patchD),
    { wake: false }
  )
  eq('D2 save-detail 落盘新值', { description: card('d1').description, priority: card('d1').priority, tags: card('d1').tags }, { description: '新描述', priority: 'P0', tags: ['t1'] })
  const d3 = await applyBoardAct({ act: 'save-detail', id: 'd1', patch: { priority: null } })
  yes('D3 save-detail priority:null 取消优先级', d3.ok === true && card('d1').priority === undefined, String(card('d1').priority))
  const d4 = await applyBoardAct({ act: 'save-detail', id: 'd1', patch: { testCommand: 'rm -rf' } })
  yes('D4 save-detail 不能改测试命令（saveDetail 只挑三字段，卡上不出现 testCommand）', card('d1').testCommand === undefined, String(card('d1').testCommand) + ' ' + JSON.stringify(d4).slice(0, 80))

  /* ── confirm-draft ───────────────────────────────────────────────────────── */

  const cd1 = await both(
    'CD1 confirm-draft',
    () => applyBoardAct({ act: 'confirm-draft', id: 'cd1' }),
    () => ipc('taskboard:confirm-draft')(null, 'cd2'),
    { wake: true }
  )
  yes('CD2 草稿转正：draft 清掉、列不动', card('cd1').draft === false && card('cd1').column === 'clarify', `draft=${card('cd1').draft} col=${card('cd1').column}`)

  /* ── set-column：向前推进（复判门禁） ───────────────────────────────────────── */

  const sc1 = await both(
    'SC1 set-column 向前（过门）',
    () => applyBoardAct({ act: 'set-column', id: 'g1', column: 'building', dragged: true }),
    () => ipc('taskboard:set-column')(null, 'g2', 'building', true),
    { wake: false }
  )
  yes('SC2 过门推进：列到 building、dragged 落 true', sc1.r1.ok === true && card('g1').column === 'building' && card('g1').dragged === true, `ok=${sc1.r1.ok} col=${card('g1').column} dragged=${card('g1').dragged}`)

  const sc3 = await applyBoardAct({ act: 'set-column', id: 'g3', column: 'building' })
  yes('SC3 缺 acceptance 推 building 被拒（服务端复判，不是只看界面）', sc3.ok === false && sc3.reason === 'invalid' && /验收标准/.test(sc3.message ?? ''), sc3.message)
  yes('SC4 被拒后盘上仍是 planned（零写入）', card('g3').column === 'planned' && diskCard('g3').column === 'planned')
  yes('SC5 拒绝回执带 gates（building 门 ok:false）与 maxReachable', Array.isArray(sc3.gates) && sc3.gates.some((g) => g.column === 'building' && g.ok === false) && sc3.maxReachable === 'planned', `gates=${JSON.stringify(sc3.gates)?.slice(0, 120)} max=${sc3.maxReachable}`)

  const sc6 = await applyBoardAct({ act: 'set-column', id: 'g5', column: 'planned' })
  yes('SC6 只有 proposed 决策推 planned 被拒（planned 门未过）', sc6.ok === false && sc6.reason === 'invalid' && /confirmed/.test(sc6.message ?? ''), sc6.message)
  yes('SC7 拒绝回执的 maxReachable 是当前列 clarified、盘上零变化', sc6.maxReachable === 'clarified' && card('g5').column === 'clarified', `max=${sc6.maxReachable} col=${card('g5').column}`)

  const sc8 = await both(
    'SC8 set-column 回退（走 setColumn）',
    () => applyBoardAct({ act: 'set-column', id: 'g6', column: 'clarified', dragged: true }),
    () => ipc('taskboard:set-column')(null, 'g7', 'clarified', true),
    { wake: false }
  )
  yes('SC9 回退成功、列回到 clarified', sc8.r1.ok === true && card('g6').column === 'clarified', `ok=${sc8.r1.ok} col=${card('g6').column}`)
  const sc10 = await applyBoardAct({ act: 'set-column', id: 'g6', column: 'cancel', dragged: false })
  yes('SC10 取消列（拖拽标志按入参落 false）', sc10.ok === true && card('g6').column === 'cancel' && card('g6').dragged === false, `ok=${sc10.ok} col=${card('g6').column} dragged=${card('g6').dragged}`)
  const sc11 = await applyBoardAct({ act: 'set-column', id: 'g5', column: '不存在的列' })
  yes('SC11 非法列 → invalid', sc11.ok === false && sc11.reason === 'invalid', JSON.stringify(sc11).slice(0, 120))
  const sc12 = await applyBoardAct({ act: 'set-column', id: 'nope', column: 'planned' })
  yes('SC12 缺卡 → not-found', sc12.ok === false && sc12.reason === 'not-found', JSON.stringify(sc12))

  /* ── advance-force ───────────────────────────────────────────────────────── */

  const af1 = await both(
    'AF1 advance-force',
    () => applyBoardAct({ act: 'advance-force', id: 'f1', column: 'planned' }),
    () => ipc('taskboard:advance-force')(null, 'f2', 'planned', false),
    { wake: false }
  )
  yes('AF2 强推成功：列到 planned、回执 forced:true', af1.r1.ok === true && card('f1').column === 'planned' && af1.r1.forced === true, `ok=${af1.r1.ok} col=${card('f1').column} forced=${af1.r1.forced}`)
  yes('AF3 强推回执带缺口 gates', Array.isArray(af1.r1.gates) && af1.r1.gates.some((g) => g.ok === false), JSON.stringify(af1.r1.gates)?.slice(0, 120))
  const sysC = (card('f1').comments ?? []).find((c) => c.systemNote === 'advance-force')
  yes('AF4 强推留痕由服务端落成 systemNote=advance-force 的评论', Boolean(sysC) && /缺口|强推|plan/.test(sysC?.body ?? ''), sysC?.body?.slice(0, 60))
  yes('AF5 IPC 强推也落了同形留痕（对照）', Boolean((card('f2').comments ?? []).find((c) => c.systemNote === 'advance-force')))
  const af6 = await applyBoardAct({ act: 'advance-force', id: 'f1', column: 'planned' })
  yes('AF6 强推到同列/回退列被拒', af6.ok === false, JSON.stringify(af6).slice(0, 120))
  const af7 = await applyBoardAct({ act: 'advance-force', id: 'nope', column: 'planned' })
  yes('AF7 强推缺卡 → not-found', af7.ok === false && af7.reason === 'not-found', JSON.stringify(af7))

  /* ── remove / restore / reopen ───────────────────────────────────────────── */

  const rm1 = await both(
    'R1 remove',
    () => applyBoardAct({ act: 'remove', id: 'l1' }),
    () => ipc('taskboard:remove')(null, 'l2'),
    { wake: true }
  )
  yes('R2 remove 回执 card:null、盘上卡进回收站', rm1.r1.ok === true && rm1.r1.card === null && typeof diskCard('l1').discardedAt === 'number', JSON.stringify(rm1.r1).slice(0, 120))
  const rs1 = await both(
    'R3 restore',
    () => applyBoardAct({ act: 'restore', id: 'l1' }),
    () => ipc('taskboard:restore-discarded')(null, 'l2'),
    { wake: true }
  )
  yes('R4 restore 成功、discardedAt 清掉', rs1.r1.ok === true && card('l1').discardedAt === undefined, String(card('l1').discardedAt))

  const ro1 = await both(
    'RO1 reopen',
    () => applyBoardAct({ act: 'reopen', id: 'l3' }),
    () => ipc('taskboard:reopen')(null, 'l4'),
    { wake: true }
  )
  yes('RO2 reopen 成功、closedAt 清掉', ro1.r1.ok === true && card('l3').closedAt === undefined, String(card('l3').closedAt))

  /* ── feature-write ───────────────────────────────────────────────────────── */

  const fw1 = await both(
    'FW1 feature-write add',
    () => applyBoardAct({ act: 'feature-write', id: 'fe1', action: { action: 'add', text: '功能二' } }),
    () => ipc('taskboard:feature-write')(null, 'fe2', { action: 'add', text: '功能二' }),
    { wake: true }
  )
  eq('FW2 add 后功能点 2 条', card('fe1').features.length, 2)
  const newId = card('fe1').features.find((f) => f.text === '功能二')?.id
  const fw3 = await applyBoardAct({ act: 'feature-write', id: 'fe1', action: { action: 'set-text', id: 'fp1', text: '功能一改' } })
  yes('FW3 set-text 改到指定条目', fw3.ok === true && card('fe1').features.find((f) => f.id === 'fp1').text === '功能一改')
  const fw4 = await applyBoardAct({ act: 'feature-write', id: 'fe1', action: { action: 'set-status', id: 'fp1', status: 'done' } })
  yes('FW4 set-status 改状态', fw4.ok === true && card('fe1').features.find((f) => f.id === 'fp1').status === 'done')
  const fw5 = await applyBoardAct({ act: 'feature-write', id: 'fe1', action: { action: 'toggle', id: newId } })
  yes('FW5 toggle 按 id 勾选', fw5.ok === true && card('fe1').features.find((f) => f.id === newId).status !== 'todo', JSON.stringify(card('fe1').features))
  const fw6 = await applyBoardAct({ act: 'feature-write', id: 'fe1', action: { action: 'remove', id: newId } })
  yes('FW6 remove 删掉指定条目', fw6.ok === true && card('fe1').features.length === 1)
  const fw7 = await applyBoardAct({ act: 'feature-write', id: 'fe1', action: { action: 'add' } })
  yes('FW7 feature-write 缺参数 → invalid', fw7.ok === false && fw7.reason === 'invalid', JSON.stringify(fw7).slice(0, 120))

  /* ── child-state / assign-child ──────────────────────────────────────────── */

  const cs1 = await both(
    'CS1 child-state 改状态',
    () => applyBoardAct({ act: 'child-state', id: 'k3', state: 'doing' }),
    () => ipc('taskboard:child-state')(null, { cardId: 'k4', state: 'doing' }),
    { wake: true }
  )
  eq('CS2 状态落到 doing', card('k3').childState, 'doing')
  const cs3 = await both(
    'CS3 child-state 同值空操作',
    () => applyBoardAct({ act: 'child-state', id: 'k3', state: 'doing' }),
    () => ipc('taskboard:child-state')(null, { cardId: 'k4', state: 'doing' })
  )
  yes('CS4 空操作 ok 且两边都不发通知', cs3.r1.ok === true && cs3.q1.length === 0 && cs3.q2.length === 0, `ok=${cs3.r1.ok} q1=${cs3.q1.length} q2=${cs3.q2.length}`)
  const cs5 = await both(
    'CS5 child-state 搁置',
    () => applyBoardAct({ act: 'child-state', id: 'k3', shelved: true }),
    () => ipc('taskboard:child-state')(null, { cardId: 'k4', shelved: true }),
    { wake: false }
  )
  yes('CS6 搁置落盘（shelvedAt 时间戳）', cs5.r1.ok === true && typeof card('k3').shelvedAt === 'number', String(card('k3').shelvedAt))
  const cs7 = await applyBoardAct({ act: 'child-state', id: 'k3', state: 'done', shelved: false })
  yes('CS7 state 与 shelved 同时给 → invalid', cs7.ok === false && cs7.reason === 'invalid', JSON.stringify(cs7).slice(0, 120))
  const cs8 = await applyBoardAct({ act: 'child-state', id: 'k3' })
  yes('CS8 都不给 → invalid', cs8.ok === false && cs8.reason === 'invalid', JSON.stringify(cs8).slice(0, 120))
  const cs9 = await applyBoardAct({ act: 'child-state', id: 'k3', state: 'done' })
  yes('CS9 搁置中的工作项不能改状态（服务层拒）', cs9.ok === false && cs9.reason === 'invalid' && /先解冻/.test(cs9.message ?? ''), cs9.message)
  const cs10 = await both(
    'CS10 child-state 解冻',
    () => applyBoardAct({ act: 'child-state', id: 'k3', shelved: false }),
    () => ipc('taskboard:child-state')(null, { cardId: 'k4', shelved: false }),
    { wake: false }
  )
  yes('CS11 解冻后 shelvedAt 清掉', cs10.r1.ok === true && card('k3').shelvedAt === undefined, String(card('k3').shelvedAt))

  const ac1 = await both(
    'AC1 assign-child 挂到归类',
    () => applyBoardAct({ act: 'assign-child', id: 'k5', parentId: 'k1' }),
    () => ipc('taskboard:assign-child')(null, { cardId: 'k6', parentId: 'k2' }),
    { wake: false }
  )
  eq('AC2 parentId 落到归类', card('k5').parentId, 'k1')
  const ac3 = await both(
    'AC3 assign-child 重复挂同父（空操作）',
    () => applyBoardAct({ act: 'assign-child', id: 'k5', parentId: 'k1' }),
    () => ipc('taskboard:assign-child')(null, { cardId: 'k6', parentId: 'k2' })
  )
  yes('AC4 空操作 ok 且两边都不发通知', ac3.r1.ok === true && ac3.q1.length === 0 && ac3.q2.length === 0, `q1=${ac3.q1.length} q2=${ac3.q2.length}`)
  const ac5 = await both(
    'AC5 assign-child 移出归类',
    () => applyBoardAct({ act: 'assign-child', id: 'k5', parentId: null }),
    () => ipc('taskboard:assign-child')(null, { cardId: 'k6', parentId: null }),
    { wake: false }
  )
  yes('AC6 移出后 parentId 清掉', ac5.r1.ok === true && card('k5').parentId === undefined, String(card('k5').parentId))

  /* ── claim / unclaim ─────────────────────────────────────────────────────── */

  const cl1 = await applyBoardAct({ act: 'claim', id: 'k7', sessionId: SID, sessionName: '判据会话' })
  flush() /* 认领自带的「看板指派」通知不计入下面的 parity */
  yes('CL1 claim 成功、claims 记上会话', cl1.ok === true && (card('k7').claims ?? []).some((c) => c.sessionId === SID), JSON.stringify(card('k7').claims))
  const cl2 = await ipc('taskboard:claim')(null, 'k8', SID, '判据会话')
  flush()
  yes('CL2 IPC claim 同样成功', cl2.ok === true && (card('k8').claims ?? []).some((c) => c.sessionId === SID))
  const cl3 = await both(
    'CL3 unclaim',
    () => applyBoardAct({ act: 'unclaim', id: 'k7', sessionId: SID }),
    () => ipc('taskboard:unclaim')(null, 'k8', SID),
    { wake: false }
  )
  yes('CL4 unclaim 后 claims 清掉', cl3.r1.ok === true && (card('k7').claims ?? []).length === 0, JSON.stringify(card('k7').claims))
  const cl5 = await applyBoardAct({ act: 'claim', id: 'k7' })
  yes('CL5 claim 缺 sessionId → invalid', cl5.ok === false && cl5.reason === 'invalid')

  /* ── 评论 ────────────────────────────────────────────────────────────────── */

  const cm1 = await both(
    'CM1 comment-add（待处理）',
    () => applyBoardAct({ act: 'comment-add', id: 'm1', body: '请补充验收标准', input: { blocking: true } }),
    () => ipc('taskboard:add-comment')(null, 'm2', { authorId: 'user', authorName: '本机用户', body: '请补充验收标准', blocking: true }),
    { wake: true }
  )
  const cm1c = card('m1').comments[0]
  yes('CM2 评论由电脑端定身份：kind=note、authorId=user、blocking=true', cm1c?.kind === 'note' && cm1c?.authorId === 'user' && cm1c?.blocking === true, JSON.stringify(cm1c)?.slice(0, 160))
  const cm3 = await both(
    'CM3 comment-add 回复',
    () => applyBoardAct({ act: 'comment-add', id: 'm1', body: '回复一条', input: { parentId: cm1c.id } }),
    () => ipc('taskboard:add-comment')(null, 'm2', { authorId: 'user', authorName: '本机用户', body: '回复一条', parentId: card('m2').comments[0].id }),
    { wake: true }
  )
  const reply1 = card('m1').comments.find((c) => c.parentId === cm1c.id)
  yes('CM4 回复挂到一级评论下', Boolean(reply1) && reply1.parentId === cm1c.id, JSON.stringify(card('m1').comments.map((c) => [c.id, c.parentId])))
  const cm4b = await applyBoardAct({ act: 'comment-resolve', id: 'm1', commentId: reply1.id, resolved: true })
  yes('CM4b 二级回复不承载解决状态 → invalid（服务层拒）', cm4b.ok === false && cm4b.reason === 'invalid', cm4b.message)

  const cm5 = await both(
    'CM5 comment-resolve',
    () => applyBoardAct({ act: 'comment-resolve', id: 'm1', commentId: cm1c.id, resolved: true }),
    () => ipc('taskboard:set-comment-resolved')(null, 'm2', card('m2').comments[0].id, true),
    { wake: false }
  )
  yes('CM6 resolved 落到 true', card('m1').comments.find((c) => c.id === cm1c.id).resolved === true)
  const cm7 = await both(
    'CM7 comment-blocking 改记录型',
    () => applyBoardAct({ act: 'comment-blocking', id: 'm1', commentId: cm1c.id, blocking: false }),
    () => ipc('taskboard:set-comment-blocking')(null, 'm2', card('m2').comments[0].id, false),
    { wake: false }
  )
  yes('CM8 blocking 落到 false', cm7.r1.ok === true && card('m1').comments.find((c) => c.id === cm1c.id).blocking === false)
  const cm9 = await both(
    'CM9 comment-remove（一级连回复一起删）',
    () => applyBoardAct({ act: 'comment-remove', id: 'm1', commentId: cm1c.id }),
    () => ipc('taskboard:remove-comment')(null, 'm2', card('m2').comments[0].id),
    { wake: true }
  )
  yes('CM10 回执带 removed=2 且评论删空', cm9.r1.ok === true && cm9.r1.removed === 2 && (card('m1').comments ?? []).length === 0, `removed=${cm9.r1.removed} left=${card('m1').comments.length}`)
  const cm11 = await applyBoardAct({ act: 'comment-blocking', id: 'm3', commentId: 'sys1', blocking: true })
  yes('CM11 系统留痕评论不能标待处理（服务层拒）', cm11.ok === false && cm11.reason === 'invalid' && /系统留痕/.test(cm11.message ?? ''), cm11.message)
  const cm12 = await applyBoardAct({ act: 'comment-resolve', id: 'm1', commentId: 'nope', resolved: true })
  yes('CM12 评论不存在 → not-found', cm12.ok === false && cm12.reason === 'not-found', JSON.stringify(cm12).slice(0, 140))

  /* ── 决策 ────────────────────────────────────────────────────────────────── */

  const dc1 = await both(
    'DC1 decision-status 确认',
    () => applyBoardAct({ act: 'decision-status', id: 'q1', decisionId: 'qd1', input: { status: 'confirmed' } }),
    () => ipc('taskboard:set-decision-status')(null, 'q2', 'qd1', { status: 'confirmed' }),
    { wake: true }
  )
  eq('DC2 决策状态落到 confirmed', card('q1').decisions.find((d) => d.id === 'qd1').status, 'confirmed')
  const dc3 = await applyBoardAct({ act: 'decision-status', id: 'q1', decisionId: 'qd1', input: { status: 'superseded' } })
  yes('DC3 superseded 缺 supersedes → invalid（服务层校验）', dc3.ok === false && dc3.reason === 'invalid', dc3.message)
  const dc4 = await both(
    'DC4 decision-stage',
    () => applyBoardAct({ act: 'decision-stage', id: 'q1', decisionId: 'qd1', stage: 'detail' }),
    () => ipc('taskboard:set-decision-stage')(null, 'q2', 'qd1', 'detail'),
    { wake: true }
  )
  eq('DC5 决策层级落到 detail', card('q1').decisions.find((d) => d.id === 'qd1').stage, 'detail')
  const dc6 = await both(
    'DC6 decision-reject-reason',
    () => applyBoardAct({ act: 'decision-reject-reason', id: 'q1', decisionId: 'qd2', reason: '成本太高' }),
    () => ipc('taskboard:set-decision-reject-reason')(null, 'q2', 'qd2', '成本太高'),
    { wake: false }
  )
  eq('DC7 驳回理由落盘', card('q1').decisions.find((d) => d.id === 'qd2').rejectReason, '成本太高')
  const dc8 = await both(
    'DC8 decision-remove',
    () => applyBoardAct({ act: 'decision-remove', id: 'q1', decisionId: 'qd2' }),
    () => ipc('taskboard:remove-decision')(null, 'q2', 'qd2'),
    { wake: true }
  )
  eq('DC9 决策删掉后只剩 1 条', card('q1').decisions.length, 1)

  /* ── closeout ────────────────────────────────────────────────────────────── */

  const cv = { stable1: '没坏', stable2: '稳定', improve1: '', improve2: '' }
  const cl6 = await both(
    'CT1 closeout（归类卡免结项条件）',
    () => applyBoardAct({ act: 'closeout', id: 'l5', values: cv }),
    () => ipc('taskboard:closeout')(null, 'l6', cv),
    {}
  )
  yes('CT2 结项成功：closeout.stable1 与 closedAt 落盘', cl6.r1.ok === true && card('l5').closeout?.stable1 === '没坏' && typeof card('l5').closedAt === 'number', JSON.stringify(card('l5').closeout))
  const cl7 = await applyBoardAct({ act: 'closeout', id: 'l7', values: cv })
  yes('CT3 结项条件不齐被拒（服务端复判 closeoutGate）', cl7.ok === false && cl7.reason === 'invalid' && /结项条件/.test(cl7.message ?? ''), cl7.message)
  yes('CT4 被拒后卡未结项', card('l7').closedAt === undefined && card('l7').closeout === undefined)
  const cl8 = await applyBoardAct({ act: 'closeout', id: 'l8', values: cv })
  yes('CT5 不在 building 的工作项结项被拒', cl8.ok === false && cl8.reason === 'invalid' && /只能在/.test(cl8.message ?? ''), cl8.message)
  const cl9 = await applyBoardAct({ act: 'closeout', id: 'l5' })
  yes('CT6 closeout 缺 values → invalid', cl9.ok === false && cl9.reason === 'invalid')

  /* ── #122 新增 9 个 act（decision-add / verify / milestone / commit-add / project-*） ──
   *
   * verify / milestone 在 PC 端没有 IPC 通道（由 AI 工具 board_verify / board_milestone 写入），
   * 这里只验 act 走真实服务层；决策 / 提交 / 项目与 PC IPC 同源，做 act↔IPC 对比。
   */

  /* decision-add */
  const dInput = { conclusion: '手机新增决策', reason: '判据', scope: 'qa', status: 'proposed' }
  await both(
    'DA1 decision-add',
    () => applyBoardAct({ act: 'decision-add', id: 'da1', input: dInput }),
    () => ipc('taskboard:add-decision')(null, 'da2', dInput),
    { wake: true }
  )
  yes('DA2 新决策落盘（act 卡）', (card('da1').decisions ?? []).some((d) => d.conclusion === '手机新增决策'), JSON.stringify((card('da1').decisions ?? []).map((d) => d.conclusion)))
  eq('DA3 decidedBy 由电脑端填 user（人写的决策归人）', card('da1').decisions.find((d) => d.conclusion === '手机新增决策')?.decidedBy, 'user')
  const da4 = await applyBoardAct({ act: 'decision-add', id: 'da1', input: { conclusion: '', reason: 'x', scope: 'y' } })
  yes('DA4 空结论被服务层拒', da4.ok === false && da4.reason === 'invalid', JSON.stringify(da4).slice(0, 120))

  /* verify（无 IPC 通道） */
  const vf1 = await applyBoardAct({ act: 'verify', id: 'vf1', input: { title: '用例一', category: 'positive', result: 'pass' } })
  yes('VF1 verify 成功且验收用例落盘', vf1.ok === true && (card('vf1').verifications ?? []).some((v) => v.title === '用例一' && v.result === 'pass'), JSON.stringify((card('vf1').verifications ?? []).map((v) => [v.title, v.result])))
  const vf2 = await applyBoardAct({ act: 'verify', id: 'vf1', input: { title: '用例二', category: '乱写', result: 'pass' } })
  yes('VF2 非法 category 被服务层拒', vf2.ok === false && vf2.reason === 'invalid', JSON.stringify(vf2).slice(0, 120))
  const vf3 = await applyBoardAct({ act: 'verify', id: 'vf1', input: { title: '', category: 'positive', result: 'pass' } })
  yes('VF3 空标题被服务层拒', vf3.ok === false && vf3.reason === 'invalid', JSON.stringify(vf3).slice(0, 120))

  /* milestone（无 IPC 通道） */
  const ms1 = await applyBoardAct({ act: 'milestone', id: 'ms1', input: { stage: 'build', title: '实现完成' } })
  yes('MS1 milestone 成功且里程碑落盘', ms1.ok === true && (card('ms1').milestones ?? []).some((m) => m.title === '实现完成' && m.stage === 'build'), JSON.stringify((card('ms1').milestones ?? []).map((m) => [m.stage, m.title])))
  const ms2 = await applyBoardAct({ act: 'milestone', id: 'ms1', input: { stage: '乱写', title: 'x' } })
  yes('MS2 非法 stage 被服务层拒', ms2.ok === false && ms2.reason === 'invalid', JSON.stringify(ms2).slice(0, 120))

  /* commit-add（无工作区时放行但标未校验） */
  const cmt1 = await applyBoardAct({ act: 'commit-add', id: 'cm1', sha: 'abcd1234' })
  yes('CM1 commit-add 成功且提交落盘', cmt1.ok === true && (card('cm1').commits ?? []).some((c) => c.sha === 'abcd1234'), JSON.stringify((card('cm1').commits ?? []).map((c) => c.sha)))
  eq('CM2 手机挂的提交 source 记 manual', card('cm1').commits.find((c) => c.sha === 'abcd1234')?.source, 'manual')
  const cmt3 = await applyBoardAct({ act: 'commit-add', id: 'cm1' })
  yes('CM3 缺 sha → invalid', cmt3.ok === false && cmt3.reason === 'invalid', JSON.stringify(cmt3).slice(0, 120))

  /* 项目管理（项目不是卡：act 只回 {ok, card:null}，状态看盘） */
  const pjCreate = await applyBoardAct({ act: 'project-create', input: { name: '判据项目', root: 'E:/tmp' } })
  const newProj = diskProjects().find((p) => p.name === '判据项目')
  yes('PJ1 project-create 成功且建出项目', pjCreate.ok === true && Boolean(newProj), JSON.stringify(pjCreate).slice(0, 100))
  const pjId = newProj?.id
  const pjUpd = await applyBoardAct({ act: 'project-update', id: pjId, patch: { name: '改名项目', root: null } })
  yes('PJ2 project-update 改名 / 置空根目录', pjUpd.ok === true && diskProjects().find((p) => p.id === pjId)?.name === '改名项目', JSON.stringify(diskProjects().find((p) => p.id === pjId)))
  const pjArc = await applyBoardAct({ act: 'project-archive', id: pjId })
  yes('PJ3 project-archive 归档（项目保留）', pjArc.ok === true && diskProjects().find((p) => p.id === pjId)?.archivedAt !== undefined)
  const pjUnarc = await applyBoardAct({ act: 'project-unarchive', id: pjId })
  yes('PJ4 project-unarchive 恢复', pjUnarc.ok === true && diskProjects().find((p) => p.id === pjId)?.archivedAt === undefined)
  const pjDel = await applyBoardAct({ act: 'project-delete', id: pjId, mode: { mode: 'move' } })
  yes('PJ5 project-delete 空项目直接删除', pjDel.ok === true && !diskProjects().some((p) => p.id === pjId), JSON.stringify(pjDel).slice(0, 100))
  const pjBad = await applyBoardAct({ act: 'project-create' })
  yes('PJ6 project-create 缺 input → invalid', pjBad.ok === false && pjBad.reason === 'invalid', JSON.stringify(pjBad).slice(0, 120))

  /* ── 协议层：不认识的 act / 坏入参 ─────────────────────────────────────────── */

  const p1 = await applyBoardAct({ act: 'rm-rf' })
  yes('P1 不认识的 act → invalid 且 message 说明', p1.ok === false && p1.reason === 'invalid' && /不认识/.test(p1.message ?? ''), p1.message)
  const p2 = await applyBoardAct(null)
  yes('P2 非对象入参 → invalid（不抛异常）', p2.ok === false && p2.reason === 'invalid', JSON.stringify(p2))
  const p3 = await applyBoardAct({ act: 'update' })
  yes('P3 缺 id → invalid', p3.ok === false && p3.reason === 'invalid', JSON.stringify(p3))
  const p4 = await applyBoardAct({ act: 'restore', id: 'g5' })
  yes('P4 不在回收站的卡 restore → 服务层拒（不是 ok）', p4.ok === false, JSON.stringify(p4).slice(0, 140))

  /* ── 写后增量下发（真实 onBoardChanged → BoardFeed） ───────────────────────── */

  await sleep(500) /* 排干前面所有写留下的 300ms 去抖定时器 */
  const sent = []
  const feed = new M.feed.BoardFeed(() => (f) => sent.push(f))
  M.boardStore.onBoardChanged(() => feed.schedule())
  feed.snapshotTo((f) => sent.push(f))
  const head = sent.find((f) => f.t === 'plus_board')
  yes('I1 快照头帧已发（基线建立）', Boolean(head) && typeof head.rev === 'number', head && `rev=${head.rev}`)
  const rev0 = head.rev
  sent.length = 0

  const rej = await applyBoardAct({ act: 'set-column', id: 'g5', column: 'planned' })
  await sleep(450)
  yes('I2 被门禁拒绝的写不产生增量帧（无变化不发）', rej.ok === false && sent.filter((f) => f.t === 'plus_board_delta').length === 0, `ok=${rej.ok} frames=${sent.map((f) => f.t).join(',')}`)

  const wr = await applyBoardAct({ act: 'update', id: 'z1', patch: { title: '增量后的标题' } })
  await sleep(450)
  const deltas = sent.filter((f) => f.t === 'plus_board_delta')
  yes('I3 写成功后收到 1 条 plus_board_delta', wr.ok === true && deltas.length === 1, `ok=${wr.ok} deltas=${deltas.length}`)
  const dl = deltas[0]
  const ch = dl ? dl.changed.find((c) => c.id === 'z1') : null
  yes('I4 增量 rev 大于快照 rev', Boolean(dl) && dl.rev > rev0, `rev0=${rev0} delta=${dl?.rev}`)
  yes('I5 增量里 changed 带被改的卡与新标题', Boolean(ch) && ch.title === '增量后的标题', JSON.stringify(ch && { id: ch.id, title: ch.title }))
  yes('I6 增量帧带 projects / removed / testGate', Boolean(dl) && Array.isArray(dl.projects) && Array.isArray(dl.removed) && typeof dl.testGate === 'object', dl && `projects=${dl.projects.length} removed=${dl.removed.length}`)
  feed.stop()

  /* ── 收尾 ────────────────────────────────────────────────────────────────── */

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n${pass} 通过 / ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('判据运行异常：', e)
  process.exit(1)
})

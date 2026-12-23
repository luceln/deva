#!/usr/bin/env node
/**
 * #92 第一层判据：写工具成功回执带「完整可粘贴 target」+ stale 错误带可粘贴完整快照。
 *
 * ## 要回答什么（每条都能被改坏后变红）
 *
 *  1. 成功回执里给出的是**完整五项 target**（cardId / projectId / cardType / parentId / revision），
 *     与当前卡一致；它不只是「revision 等于 N」，而是能直接解析出五项、原样贴回下次调用就成功。
 *  2. 覆盖全部看板写工具（含 board_create / board_move_card / board_propose_decision 等）与
 *     「未改动」分支（set_card_type 已是 X / set_test_command 清空 / assign_child 已在该归类）。
 *  3. stale 错误里能解析出完整五项 target，把这段 JSON 贴回下一次调用就成功（免去一次 board_get）。
 *  4. board_link_commit 并发：两个同 revision 的并发写，后到者必须被 stale 拒（落盘前复检 target）。
 *  5. 带真能跑的 `testCommand` 时，单次挂提交不被二次 guard 误拒 stale（testCheck 不进内容指纹、
 *     `recordTestCheck` 不刷 `updatedAt`），revision 只涨 1。
 *  6. 没放宽别的门：项目 / 类型 / 归类不符仍是 invalid-target。
 *
 * ## 反向注入（--break）
 *
 * 仓内惯例：`--break=hint` 把 board_milestone 回执里的 revisionHint 去掉；`--break=stale` 把 stale
 * 文案换回旧字符串「重新 board_get 拿到最新内容后再写」；`--break=recheck` 删掉 `board_link_commit`
 * 落盘前的二次 guard。此时相应用例必须变红（exit 0 表示「注入被抓住」，全绿反而 exit 1 说明判据没兜住）。
 *
 * ## 每个场景独立子进程
 *
 * `board-store.ts` 是模块级懒加载，同进程不重读盘；一场景一 DEVA_HOME。
 *
 * 用法：node .deva/qa/check-board-revision-hint.cjs [--break=hint|stale|recheck]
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
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)

/** 从回执 / 错误正文里把 `target: {...}` 的 JSON 抠出来（非贪婪，JSON 顶层只有一个 `}`）。 */
const parseTarget = (content) => {
  const m = String(content || '').match(/target:\s*(\{.*?\})/s)
  if (!m) return null
  try { return JSON.parse(m[1]) } catch { return null }
}
/** revisionHint 正文里的「这张卡现在 revision 是 N」。 */
const parseRevText = (content) => {
  const m = String(content || '').match(/这张卡现在 revision 是 (\d+)/)
  return m ? Number(m[1]) : null
}
const revisionFromGet = (res) => {
  const m = String(res && res.content).match(/修订：(\d+)/)
  return m ? Number(m[1]) : null
}

async function buildTools() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'boardrevhint')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `tools-${process.pid}.cjs`)
  const entry = path.join(outDir, `tools-entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-target'))}\n`
  )
  const swap = (src, anchor, repl, tag) => {
    if (!src.includes(anchor)) throw new Error(`break ${tag} 锚点没命中：${anchor}`)
    return src.replace(anchor, repl)
  }
  const breakPlugin = {
    name: 'break-revision-hint',
    setup(build) {
      build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        /* 注入①：某工具（board_milestone）回执去掉 revisionHint → success-hint 的 H4 应红。 */
        if (BREAK === 'hint') src = swap(src, '${revisionHint(r.card)}${verifyNote}', '${verifyNote}', 'hint')
        /* 注入③：删掉 board_link_commit 落盘前的二次 guard → concurrency 的 N1/N2 应红。 */
        if (BREAK === 'recheck') {
          src = swap(
            src,
            '  const staleGuard = guardBoardTarget(a, cardId)\n  if (staleGuard) return staleGuard\n',
            '',
            'recheck'
          )
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
      build.onLoad({ filter: /services[\\/]board-target\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        /* 注入②：stale 文案换回旧字符串（不再带 target）→ stale-snapshot 的 S3（可解析 target）应红。 */
        if (BREAK === 'stale') {
          src = swap(
            src,
            '请直接用 ${targetRetryHint(c)} 重试（若还要据最新内容判断，先 board_get）',
            '重新 board_get 拿到最新内容后再写',
            'stale'
          )
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB },
    plugins: BREAK ? [breakPlugin] : []
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA-rev 卡', kind: o.kind ?? 'req',
  column: o.column ?? 'clarify', projectId: o.projectId ?? 'p1', draft: o.draft ?? false,
  createdAt: 1700000000000, updatedAt: 1700000000000, enteredColumnAt: 1700000000000,
  comments: o.comments ?? [], decisions: o.decisions ?? [], claims: [], creator: { id: 'user', name: '本机用户' },
  ...(o.cardType ? { cardType: o.cardType } : {}),
  ...(o.revision !== undefined ? { revision: o.revision } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {}),
  ...(o.testCommand !== undefined ? { testCommand: o.testCommand } : {})
})

function writeHome(cards, projectRoot) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [
      { id: 'p1', name: '默认项目', root: projectRoot === undefined ? null : projectRoot, createdAt: 1, updatedAt: 1 },
      { id: 'p2', name: '另一个项目', root: null, createdAt: 1, updatedAt: 1 }
    ], cards
  }, null, 2))
}

const ctx = { sessionId: 'sess-QA', personaId: 'qa', signal: undefined }
/** 自增式快照：写前现取当前 revision（测试脚本用，勿当正经调用示例）。 */
const snapOf = (T, id) => T.snapshotOf(cardOf(id))
const TG = (id, revision, extra) => ({ cardId: id, projectId: 'p1', cardType: 'item', parentId: null, revision, ...(extra || {}) })

/** 建一个真 git 仓库（带一次提交）并返回 HEAD sha：给带 `testCommand` 的场景用。 */
function setupRepo() {
  const repo = path.join(process.env.QA_ROOT, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(path.join(repo, 'README.md'), 'qa init\n')
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr || r.stdout}`)
    return r.stdout
  }
  git(['init', '-q'])
  git(['add', 'README.md'])
  git(['-c', 'user.email=qa@test', '-c', 'user.name=QA', 'commit', '-q', '-m', 'init'])
  return { repo, head: git(['rev-parse', 'HEAD']).trim() }
}

async function runScenario(scen) {
  const T = await buildTools()
  const executeTool = T.executeTool

  /**
   * 成功回执校验：正文里能解析出完整五项 target，五项与当前卡一致；「revision 是 N」的 N 也等于当前 revision。
   * 这正回应验收：「给出的是完整可粘贴 target，不只是 revision 等于 N」。
   */
  const checkReceipt = (label, res, cardId) => {
    if (res && res.isError) return bad(label, `写失败：${String(res.content).slice(0, 160)}`)
    const t = parseTarget(res.content)
    const revText = parseRevText(res.content)
    const cur = T.snapshotOf(cardOf(cardId))
    eq(label, { t, revText }, { t: cur, revText: cur.revision })
  }

  if (scen === 'success-hint') {
    writeHome([
      mkCard({ id: 'cat', seq: 1, title: '归类卡', cardType: 'category', draft: false }),
      mkCard({ id: 'c', seq: 2, title: '工作项', parentId: 'cat', cardType: 'item', draft: false }),
      mkCard({ id: 'v', seq: 3, title: '验收卡', cardType: 'item', draft: false }),
      mkCard({ id: 'mv', seq: 4, title: '移动卡', cardType: 'item', column: 'clarified', draft: false }),
      mkCard({ id: 'fc', seq: 5, title: '功能点卡', cardType: 'item', draft: false }),
      mkCard({ id: 'as1', seq: 6, title: '待改类型', cardType: 'item', draft: false }),
      mkCard({ id: 'as2', seq: 7, title: '待挂归类', cardType: 'item', draft: false }),
      mkCard({ id: 'vt', seq: 8, title: '挂提交卡', cardType: 'item', draft: false })
    ])
    checkReceipt('H1 board_comment 回执带完整 target',
      await executeTool('board_comment', { cardId: 'v', body: '一条评论', target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H2 board_verify 回执带完整 target',
      await executeTool('board_verify', { cardId: 'v', title: '正常用例', category: 'positive', result: 'pass', target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H3 board_verify（items 批量）回执带完整 target',
      await executeTool('board_verify', { cardId: 'v', items: [{ title: '批量用例', category: 'negative', result: 'pass' }], target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H4 board_milestone 回执带完整 target',
      await executeTool('board_milestone', { cardId: 'v', stage: 'build', title: '做到一半', target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H5 board_update 回执带完整 target',
      await executeTool('board_update', { cardId: 'v', description: '新描述', target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H6 board_feature 回执带完整 target',
      await executeTool('board_feature', { cardId: 'fc', action: 'add', text: '功能点 A', target: snapOf(T, 'fc') }, ctx), 'fc')
    checkReceipt('H7 board_propose_decision 回执带完整 target',
      await executeTool('board_propose_decision', { cardId: 'v', conclusion: '选 A', reason: '因为 B 更差', scope: '本模块', target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H8 board_move 回执带完整 target',
      await executeTool('board_move', { cardId: 'mv', column: 'clarify', reason: '先退回去补证据', target: snapOf(T, 'mv') }, ctx), 'mv')
    checkReceipt('H9 board_child_state（state）回执带完整 target',
      await executeTool('board_child_state', { cardId: 'c', state: 'doing', target: snapOf(T, 'c') }, ctx), 'c')
    checkReceipt('H10 board_child_state（shelved）回执带完整 target',
      await executeTool('board_child_state', { cardId: 'c', shelved: true, target: snapOf(T, 'c') }, ctx), 'c')
    checkReceipt('H11 board_set_card_type 回执带完整 target',
      await executeTool('board_set_card_type', { cardId: 'as1', cardType: 'category', target: snapOf(T, 'as1') }, ctx), 'as1')
    checkReceipt('H12 board_assign_child 回执带完整 target',
      await executeTool('board_assign_child', { cardId: 'as2', parentId: 'cat', target: snapOf(T, 'as2') }, ctx), 'as2')
    checkReceipt('H13 board_set_test_command 回执带完整 target',
      await executeTool('board_set_test_command', { cardId: 'v', command: 'echo hi', target: snapOf(T, 'v') }, ctx), 'v')
    checkReceipt('H14 board_link_commit 回执带完整 target',
      await executeTool('board_link_commit', { cardId: 'vt', sha: 'abc1234', message: 'm', target: snapOf(T, 'vt') }, ctx), 'vt')
    const cmId = (cardOf('v').comments ?? [])[0] && cardOf('v').comments[0].id
    checkReceipt('H15 board_resolve 回执带完整 target',
      await executeTool('board_resolve', { cardId: 'v', commentId: cmId, target: snapOf(T, 'v') }, ctx), 'v')
    /* B 漏掉的两个工具：board_create（顶层 / 工作项）与 board_move_card。 */
    const crTop = await executeTool('board_create', { title: '新建顶层卡', project: 'p1', cardType: 'item' }, ctx)
    const crTopId = (String(crTop.content).match(/id `([^`]+)`/) || [])[1]
    checkReceipt('H16 board_create（顶层）回执带完整 target', crTop, crTopId)
    const crKid = await executeTool('board_create', { title: '新建工作项', parentId: 'cat' }, ctx)
    const crKidId = (String(crKid.content).match(/id `([^`]+)`/) || [])[1]
    checkReceipt('H17 board_create（工作项）回执带完整 target', crKid, crKidId)
    checkReceipt('H18 board_move_card 回执带完整 target',
      await executeTool('board_move_card', { cardId: 'mv', toProjectId: 'p2', target: snapOf(T, 'mv') }, ctx), 'mv')
    /*
     * 文案：回执给的是「可粘贴 target」，**不再**附带「不必重读 / 字段没变」——revision 变了恰恰说明
     * 别人刚写过这张卡，内容可能已变（例如刚补了一条「方案改了」的评论），不能怂恿模型跳过重读。
     */
    const w = await executeTool('board_milestone', { cardId: 'v', stage: 'build', title: '文案检查', target: snapOf(T, 'v') }, ctx)
    eq('H19 回执不声称「不必重读 / 字段没变」',
      { a: w.content.includes('不必重读'), b: w.content.includes('字段没变') }, { a: false, b: false })
    eq('H20 回执仍给可粘贴 target', Boolean(parseTarget(w.content)), true)
    return
  }

  if (scen === 'unchanged-branch') {
    writeHome([
      mkCard({ id: 'cat2', seq: 1, title: '归类卡', cardType: 'category' }),
      mkCard({ id: 'uc', seq: 2, title: '类型已对', cardType: 'item', draft: false }),
      mkCard({ id: 'tc', seq: 3, title: '有测试命令', cardType: 'item', draft: false, testCommand: 'echo x' }),
      mkCard({ id: 'ac', seq: 4, title: '已在归类下', cardType: 'item', parentId: 'cat2', draft: false })
    ])
    /* set_card_type：本来已经是 item，再设 item → 「已经是 item，未改动」分支也要带 target。 */
    const a = await executeTool('board_set_card_type', { cardId: 'uc', cardType: 'item', target: snapOf(T, 'uc') }, ctx)
    eq('U1 set_card_type「已是 X 未改动」文案', Boolean(!a.isError && a.content.includes('未改动')), true)
    const at = parseTarget(a.content)
    eq('U2 set_card_type 未改动分支 target == 卡当前快照', at, T.snapshotOf(cardOf('uc')))
    eq('U3 set_card_type 未改动分支 revision == 随后 board_get 修订', at && at.revision, revisionFromGet(await executeTool('board_get', { cardId: 'uc' }, ctx)))
    /* set_test_command：清空 → 「已清空」分支也要带 target。 */
    const b = await executeTool('board_set_test_command', { cardId: 'tc', command: null, target: snapOf(T, 'tc') }, ctx)
    eq('U4 set_test_command「清空」文案', Boolean(!b.isError && b.content.includes('已清空')), true)
    const bt = parseTarget(b.content)
    eq('U5 set_test_command 清空分支 target == 卡当前快照', bt, T.snapshotOf(cardOf('tc')))
    eq('U6 set_test_command 清空分支 revision == 随后 board_get 修订', bt && bt.revision, revisionFromGet(await executeTool('board_get', { cardId: 'tc' }, ctx)))
    /* assign_child：已经挂在该归类下 → 「已经在归类...未改动」分支也要带 target。 */
    const d = await executeTool('board_assign_child', { cardId: 'ac', parentId: 'cat2', target: snapOf(T, 'ac') }, ctx)
    eq('U7 assign_child「已在该归类」文案', Boolean(!d.isError && d.content.includes('未改动')), true)
    const dt = parseTarget(d.content)
    eq('U8 assign_child 未改动分支 target == 卡当前快照', dt, T.snapshotOf(cardOf('ac')))
    eq('U9 assign_child 未改动分支 revision == 随后 board_get 修订', dt && dt.revision, revisionFromGet(await executeTool('board_get', { cardId: 'ac' }, ctx)))
    return
  }

  if (scen === 'stale-snapshot') {
    writeHome([
      mkCard({ id: 'cat', seq: 1, title: '归类卡', cardType: 'category', revision: 2 }),
      mkCard({ id: 'b', seq: 2, title: '快照卡', parentId: 'cat', cardType: 'item', revision: 5 })
    ])
    const staleTarget = { ...T.snapshotOf(cardOf('b')) }
    const bump = await executeTool('board_update', { cardId: 'b', title: '被别人改过', target: staleTarget }, ctx)
    eq('S0 前置：用旧快照先成功改了一次', Boolean(bump.isError), false)

    const stale = await executeTool('board_comment', { cardId: 'b', body: '用旧快照', target: staleTarget }, ctx)
    eq('S1 旧快照 → 拒（isError）', Boolean(stale.isError), true)
    eq('S2 summary 仍是「目标卡已变化，重新读取」', stale.summary, '目标卡已变化，重新读取')
    const parsed = parseTarget(stale.content)
    eq('S3 错误里能解析出 target JSON', Boolean(parsed), true)
    const now = T.snapshotOf(cardOf('b'))
    eq('S4 解析出的五项与当前卡一致', parsed, now)
    eq('S5 五项键齐全且 revision 是新的', Object.keys(parsed || {}).sort(), ['cardId', 'cardType', 'parentId', 'projectId', 'revision'])
    eq('S6 解析出的 revision 等于 board_get 当前修订号', parsed && parsed.revision, revisionFromGet(await executeTool('board_get', { cardId: 'b' }, ctx)))
    eq('S7 stale 时没写入', (cardOf('b').comments ?? []).length, 0)
    /*
     * 文案（审查第 1 条）：stale 只给「可粘贴的 target」，**不能**说「内容不必重读，字段没变」——
     * revision 变了说明别人刚写过这张卡，内容可能已变；要据最新内容判断时应提示先 board_get。
     */
    eq('S10 stale 文案不再说「内容不必重读 / 字段没变」',
      { a: stale.content.includes('内容不必重读'), b: stale.content.includes('字段没变') }, { a: false, b: false })
    eq('S11 stale 文案提示「要据最新内容判断先 board_get」', stale.content.includes('先 board_get'), true)

    const retry = await executeTool('board_comment', { cardId: 'b', body: '照抄快照重试', target: parsed }, ctx)
    eq('S8 照抄 stale 错误里的 target 重试 → 成功', Boolean(retry.isError), false)
    eq('S9 重试后回执里的 target revision 跟着涨', parseTarget(retry.content) && parseTarget(retry.content).revision, now.revision + 1)
    return
  }

  if (scen === 'chained-writes') {
    writeHome([mkCard({ id: 'b', seq: 2, title: '连锁写卡' })])
    /* 每条都**直接解析上一条回执里的完整 target** 喂给下一条，证明「可粘贴」。 */
    const r0 = await executeTool('board_comment', { cardId: 'b', body: '第一条', target: TG('b', 0) }, ctx)
    const t0 = parseTarget(r0.content)
    eq('C1 第一条回执 target 可直接解析且五项', t0 && Object.keys(t0).sort().join(','), 'cardId,cardType,parentId,projectId,revision')
    eq('C2 第一条回执 target revision 1', t0 && t0.revision, 1)
    const r1 = await executeTool('board_milestone', { cardId: 'b', stage: 'build', title: '第二条', target: t0 }, ctx)
    eq('C3 粘贴第一条 target 写第二条 → 成功', Boolean(r1.isError), false)
    const t1 = parseTarget(r1.content)
    eq('C4 第二条回执 target revision 2', t1 && t1.revision, 2)
    const r2 = await executeTool('board_verify', { cardId: 'b', title: '第三条', category: 'positive', result: 'pass', target: t1 }, ctx)
    eq('C5 粘贴第二条 target 写第三条 → 成功', Boolean(r2.isError), false)
    eq('C6 第三条回执 target revision 3', parseTarget(r2.content) && parseTarget(r2.content).revision, 3)
    /* 反面：拿旧 revision（1）再写 → 必须还是 stale（门没被放宽）。 */
    const old = await executeTool('board_comment', { cardId: 'b', body: '旧 revision', target: TG('b', 1) }, ctx)
    eq('C7 拿旧 revision 再写仍被拒（门没放宽）', { e: Boolean(old.isError), s: old.summary }, { e: true, s: '目标卡已变化，重新读取' })
    return
  }

  if (scen === 'concurrency') {
    writeHome([mkCard({ id: 'b', seq: 2, title: '并发卡', revision: 4 })])
    /* 两个会话拿同一 revision 4 并发挂不同提交：后到者必须在落盘前复检时被 stale 拒。 */
    const target = TG('b', 4)
    const [x, y] = await Promise.all([
      executeTool('board_link_commit', { cardId: 'b', sha: 'aaaa1111', message: 'A', target }, ctx),
      executeTool('board_link_commit', { cardId: 'b', sha: 'bbbb2222', message: 'B', target }, ctx)
    ])
    const okCount = [x, y].filter((r) => !r.isError).length
    const staleCount = [x, y].filter((r) => r.isError && r.summary === '目标卡已变化，重新读取').length
    eq('N1 并发两个同 revision：恰好一个成功、一个 stale', { ok: okCount, stale: staleCount }, { ok: 1, stale: 1 })
    const after = cardOf('b')
    eq('N2 并发后 commits 只落 1 条（没被覆盖成 2）', (after.commits ?? []).length, 1)
    eq('N3 并发后 revision 只涨 1（4 → 5）', after.revision, 5)
    return
  }

  if (scen === 'test-gate-single') {
    /*
     * #92 二次 guard 的安全性（审查第 2 条）：卡上配了**真能跑**的 `testCommand` 时，`ensureTestCheck`
     * 会跑测试 → `recordTestCheck` 写 `testCheck` → `persist()`。若这一步会把 revision 顶一格
     * （`testCheck` 进了内容指纹，或 `recordTestCheck` 刷了 `updatedAt`），落盘前那次二次 guard 就会把
     * 「刚跑完测试的合法单次挂提交」误拒成 stale。这里用真仓库 + 真测试断言：单次挂提交通过，revision 只涨 1。
     */
    const { repo, head } = setupRepo()
    fs.writeFileSync(
      path.join(repo, 'qa-pass.cjs'),
      "const fs=require('fs');fs.appendFileSync('qa-runs.txt','run\\n');console.log('PASS_MARK');process.exit(0)\n"
    )
    writeHome([mkCard({ id: 'b', seq: 2, title: '带测试命令的卡', testCommand: 'node qa-pass.cjs' })], repo)
    const before = T.snapshotOf(cardOf('b'))
    eq('T0 前置：卡 revision 0、还没有 testCheck', {
      rev: before.revision,
      hasCheck: Object.prototype.hasOwnProperty.call(cardOf('b'), 'testCheck')
    }, { rev: 0, hasCheck: false })
    const link = await executeTool('board_link_commit', { cardId: 'b', sha: head, message: 'init', target: before }, ctx)
    eq('T1 单次挂提交（testCommand 真跑）→ 通过，不被二次 guard 误拒 stale',
      { e: Boolean(link.isError), s: link.summary }, { e: false, s: '已关联提交' })
    eq('T2 测试命令真跑了一次', fs.readFileSync(path.join(repo, 'qa-runs.txt'), 'utf8').split('\n').filter(Boolean).length, 1)
    const after = cardOf('b')
    eq('T3 卡上记了通过的 testCheck', after.testCheck && { ok: after.testCheck.ok, exitCode: after.testCheck.exitCode }, { ok: true, exitCode: 0 })
    eq('T4 revision 只涨 1（0 → 1，testCheck 没被算成内容改动）', after.revision, 1)
    eq('T5 提交已挂上', (after.commits ?? []).some((c) => c.sha === head), true)
    eq('T6 回执里 target 的 revision 就是 1', parseTarget(link.content) && parseTarget(link.content).revision, 1)
    return
  }

  if (scen === 'other-gates') {
    writeHome([
      mkCard({ id: 'cat', seq: 1, title: '归类卡', cardType: 'category' }),
      mkCard({ id: 'kid', seq: 2, title: '工作项', parentId: 'cat', cardType: 'item' }),
      mkCard({ id: 'solo', seq: 3, title: '独立卡', cardType: 'item' })
    ])
    const badProj = await executeTool('board_comment', { cardId: 'solo', body: 'x', target: TG('solo', 0, { projectId: 'other' }) }, ctx)
    eq('G1 项目不符仍是 invalid-target（summary 目标卡不符）', { e: Boolean(badProj.isError), s: badProj.summary }, { e: true, s: '目标卡不符' })
    eq('G2 项目不符文案没被 stale 新文案污染', badProj.content.includes('目标项目不符'), true)
    const badType = await executeTool('board_comment', { cardId: 'cat', body: 'x', target: TG('cat', 0, { cardType: 'item' }) }, ctx)
    eq('G3 类型不符仍是 invalid-target', { e: Boolean(badType.isError), s: badType.summary }, { e: true, s: '目标卡不符' })
    const badParent = await executeTool('board_comment', { cardId: 'kid', body: 'x', target: TG('kid', 0, { parentId: null }) }, ctx)
    eq('G4 归类不符仍是 invalid-target', { e: Boolean(badParent.isError), s: badParent.summary }, { e: true, s: '目标卡不符' })
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['success-hint', 'unchanged-branch', 'stale-snapshot', 'chained-writes', 'concurrency', 'test-gate-single', 'other-gates']
/* 反向注入的期望：哪个场景必须因注入而变红。 */
const BREAK_EXPECT = { hint: 'success-hint', stale: 'stale-snapshot', recheck: 'concurrency' }

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-revhint-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = { ...process.env, DEVA_HOME: home, QA_ROOT: root, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app') }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const args = [__filename, `--scenario=${scen}`]
    if (BREAK) args.push(`--break=${BREAK}`)
    const child = spawnSync(process.execPath, args, { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(20)} fail=${r.fails} exit=${r.code}`)

  if (BREAK) {
    const want = BREAK_EXPECT[BREAK]
    if (!want) {
      console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAK_EXPECT).join(' / ')}）`)
      process.exit(1)
    }
    const targetRow = rows.find((r) => r.scen === want)
    const caught = !!targetRow && (targetRow.fails > 0 || targetRow.code !== 0)
    console.log(`\n  反向注入 --break=${BREAK}：期望「${want}」变红 → ${caught ? '已变红（判据兜住了）' : '没变红（判据没兜住！）'}`)
    process.exit(caught ? 0 : 1)
  }

  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length)).catch((e) => { console.error('场景崩了：', e && e.stack ? e.stack : e); process.exit(1) })
} else {
  runAll()
}

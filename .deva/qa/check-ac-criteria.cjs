#!/usr/bin/env node
/**
 * 看板验收项（AC）改造 —— 判据：验收项对象（人读文字 + 稳定编号 AC-n）→ 验证绑定 → 证据（带指纹）→ 失效与复用。
 *
 * ## 为什么要有
 *
 * 改造前 `acceptance` 是纯文字（`string[]`，无编号），「验证：判据文件名 或 命令」只是写在提示里的措辞：
 * 没有解析、没有校验，`board_verify` 只按 `title` 认用例、不关联验收项、不带指纹。
 * 于是三条链全断：
 *  - 文字改了没人知道证据还是旧的（没有 suspect / stale）；
 *  - 验收项删了再加，编号重排、旧证据认不出来；
 *  - 进 building 只看 acceptance 非空，「怎么验」根本没绑在验收项上。
 *
 * 本判据把「验收项 → 绑定 → 证据 → 失效」整条链钉住：
 *
 * ## 断言
 *
 *  A1 正常：写含 verify 的验收项 → 读回逐字段一致；board_get 带 `[AC-1]` 与验证绑定行；
 *           board_verify 带 criterionId 记 pass 后 criterionEvidenceState = fresh-pass
 *  A2 空：verify 缺失时 building 门被拦，文案含 `AC-1` 与「验证」；off 档放行；补绑定后通过
 *  A3 长：≥200 字文字 + 长命令仍能写入并读回（board_get 含完整文字）
 *  A4 错：重复 id、非法 kind、空 command、不存在的 id、空 text 被拒并指明第几条；盘字节零变化
 *  A5 重复：同一 (criterionId, command) 再记 pass → 进 history、不新增条目
 *  A6 并发：同卡两条 board_verify 并发写（同 revision 快照）→ 一条成功一条 stale
 *  A7 改文字：改 text 后 reviewedTextHash 仍是旧值 → 该条 suspect；复核写新哈希后恢复 fresh-pass
 *  A8 改行为：删号留空不复用；退役旧编号并发新编号取 max+1；落盘清单 id 唯一不撞号；
 *           retired 不算数、不再接受新证据
 *  A9 老数据：acceptance: string[] 读成 {id:'AC-1'.., text}，条数与文字不变
 *  A10 规范：ACCEPTANCE_RULE 剥注释后不含「验证：」后缀要求，改成 verify 绑定 + 复核
 *  A11 状态机：criterionEvidenceState 的 stale-command（绑定命令与最新证据不符）/ stale-source
 *           （给了 digest 且 fingerprint 对不上才判；无 digest 不判过期）/ fresh-fail（最新 fail）/
 *           pending（最新 pending）
 *  A12 高水位：删末号后新增接 AC-5、清空后再新增接 AC-6（不复用旧号）；孤儿 criterionId（条目已删）不被新条目继承、
 *           状态判 retired
 *  A13 复核哈希：新建条目 reviewedTextHash = 当前文字哈希（新建即已复核）；改 text 后仍是旧值 → suspect；
 *           board_get 标「待复核」；board_update `reviewed: true` 复核后恢复；调用方传哈希被忽略；
 *           criterionGapFix('suspect') 文案不写哈希、教模型照做
 *  A14 证据门正向：新卡 command 绑定未验 → 结项缺口报 acceptance-evidence 且 detail 带 AC-1；manual 绑定
 *           不报（fresh-pass）；老卡（早于 AC_GATE_SINCE）豁免；requireEvidence:false（off 档）放行
 *  A15 指纹：board_verify 由服务端算 fingerprint（evidenceFingerprint(command, treeDigest)）；digest 对不上
 *           → stale-source；不给 digest 不判过期；调用方传 fingerprint 被忽略；读盘归一保留 fingerprint
 *
 * ## 反向注入（--break 必须精确打红 BREAK_WANT 里列的那几条，失败集合严格相等）
 *
 *  - `--break=no-suspect`        criterionEvidenceState 的 suspect 判定恒假 → 只红 A7.4 / A13.4
 *  - `--break=no-binding-gate`   building 门的 verify 绑定检查恒空 → 只红 A2.1 / A2.2
 *  - `--break=reuse-id`          新编号改成「取最小未用编号」（复用空号，rDrop 后拿到 AC-2）→
 *                                只红 A8.1 / A8.4（验「不复用空号」），另红 A12.2 / A12.3 / A12.4（同一个不变量的高水位那面）
 *  - `--break=dup-id`            新编号取现存最大编号（与已有编号撞号：盘上两条 AC-3）→
 *                                只红 A8.1 / A8.4 / A8.7（验「不撞号」；A8.7 是直判 id 唯一的那条），另红 A12.2 / A12.3 / A12.4
 *  - `--break=no-stale-command`  stale-command 判定恒假 → 只红 A11.1
 *  - `--break=no-stale-source`   stale-source 判定恒假 → 只红 A11.2 / A15.3
 *  - `--break=stale-without-digest` 没给 digest 也拿 fingerprint 判过期 → 只红 A11.3 / A15.4
 *  - `--break=no-fresh-fail`     fail 结果的分支去掉（掉进 pending）→ 只红 A11.4
 *  - `--break=no-pending`        最后的 pending 兜底改成 fresh-pass → 只红 A11.5
 *  - `--break=no-legacy-migrate` 读侧不迁老 string[] → 只红 A9.1..A9.4
 *  - `--break=low-water`         新编号改成「取现存最大编号 + 1」（丢掉 acceptanceSeq 高水位）→
 *                                只红 A12.2 / A12.3 / A12.4（删末号 / 清空后复用旧号）
 *  - `--break=no-review`         `reviewed: true` 不生效（复核后 reviewedTextHash 不更新）→ 只红 A7.5 / A13.7
 *  - `--break=no-evidence-gate`  criterionGateGaps 恒 [] → 只红 A14.1 / A14.2
 *  - `--break=exempt-all`        acceptanceGateExempt 恒 true → 只红 A14.1 / A14.2 / A14.4
 *  - `--break=no-fingerprint`    board_verify 不写服务端指纹 → 只红 A15.1 / A15.3 / A15.5 / A15.6
 *  - `--break=no-cmd-guard`      不拦「带 criterionId 却不带 command」→ 只红 A14.6
 *
 * 用法：`node .deva/qa/check-ac-criteria.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SHARED = path.join(REPO, 'apps', 'desktop', 'src', 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const H = require('./lib/updater-harness.cjs')
const { stripComments } = require('./lib/strip-comments.cjs')

const MODE = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : ''
const BREAK = H.breakArg()

const DIST = path.join(QA, 'dist', 'ac-criteria')

const SCENARIOS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12', 'A13', 'A14', 'A15']

/** 反向注入表（改的是 esbuild 内存里的源码，锚点不在就抛错）。 */
const BREAKS = {
  'no-suspect': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [
      [
        "  if (criterionNeedsReview(item)) return 'suspect'",
        "  if (false) return 'suspect'"
      ]
    ]
  },
  'no-binding-gate': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [['const unbound = liveAcc.filter((x) => !(x.verify && x.verify.length > 0))', 'const unbound = [] as typeof liveAcc']]
  },
  /*
   * 「复用空号」：新编号改成「取最小未用编号」。A8 的夹具里 rDrop 之后现存 [AC-1, AC-3]，
   * 最小未用号 = AC-2 → 新条目拿到 AC-2（而不是 AC-4）。旧注入是 existing.length + 1，
   * 那个在 rDrop 后算出 3 → 与已有的 AC-3 撞号，测的是撞号、不是「复用空号」。
   */
  'reuse-id': {
    file: /[\\/]main[\\/]services[\\/]board-acceptance\.ts$/,
    edits: [
      [
        '      id = `${ACCEPTANCE_ID_PREFIX}${nextNum}`\n      nextNum += 1',
        '      {\n' +
          '        const used = new Set([...existing.map((x) => x.id), ...seen])\n' +
          '        let n = 1\n' +
          '        while (used.has(`${ACCEPTANCE_ID_PREFIX}${n}`)) n += 1\n' +
          '        id = `${ACCEPTANCE_ID_PREFIX}${n}`\n' +
          '        nextNum = n + 1\n' +
          '      }'
      ]
    ]
  },
  /* 「撞号」：新编号取现存最大编号（不 +1）→ 与已有的最大编号那条同 id，盘上出现两条同号条目。 */
  'dup-id': {
    file: /[\\/]main[\\/]services[\\/]board-acceptance\.ts$/,
    edits: [['let nextNum = seq + 1', 'let nextNum = Math.max(1, maxAcceptanceNumber(existing))']]
  },
  /*
   * 「低水位」：新编号只按现存最大编号发（丢掉 acceptanceSeq 高水位）→ 删末号 / 清空后再新增会复用旧号。
   * 复核要求的注入：高水位那组断言（A12）必须能被它打红。
   */
  'low-water': {
    file: /[\\/]main[\\/]services[\\/]board-acceptance\.ts$/,
    edits: [
      [
        'let seq = Math.max(Number.isFinite(seqBase) && seqBase > 0 ? Math.floor(seqBase) : 0, maxAcceptanceNumber(existing))',
        'let seq = maxAcceptanceNumber(existing)'
      ]
    ]
  },
  /* 复核不生效：`reviewed: true` 不再把 reviewedTextHash 更新成当前文字哈希。 */
  'no-review': {
    file: /[\\/]main[\\/]services[\\/]board-acceptance\.ts$/,
    edits: [['if (obj.reviewed === true) reviewedTextHash = textHash', 'if (false) reviewedTextHash = textHash']]
  },
  /* 证据门恒空：criterionGateGaps 直接回 []。 */
  'no-evidence-gate': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [['  if (!requireEvidence(opts)) return []', '  if (true) return []']]
  },
  /* 豁免恒真：acceptanceGateExempt 对所有卡返回 true。 */
  'exempt-all': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [["  return typeof at === 'number' && at > 0 && at < AC_GATE_SINCE", '  return true']]
  },
  /* 不写服务端指纹：board_verify 落盘的 fingerprint 恒为空。 */
  'no-fingerprint': {
    file: /[\\/]main[\\/]services[\\/]board-verify\.ts$/,
    edits: [
      [
        '    if (digest) fingerprint = evidenceFingerprint(command, digest)',
        '    if (digest) fingerprint = undefined as string | undefined'
      ]
    ]
  },
  /* 不拦「带 criterionId 却不带 command」：目标条目绑定了命令也放行。 */
  'no-cmd-guard': {
    file: /[\\/]main[\\/]services[\\/]board-verify\.ts$/,
    edits: [['    if (boundCmds.length > 0 && !command) {', '    if (false) {']]
  },
  'no-stale-command': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [["  if (!commands.includes(cmd)) return 'stale-command'", "  if (false) return 'stale-command'"]]
  },
  'no-stale-source': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [
      [
        "  if (latest.fingerprint && digest && latest.fingerprint !== evidenceFingerprint(cmd, digest)) return 'stale-source'",
        "  if (false) return 'stale-source'"
      ]
    ]
  },
  /* 没给 digest 也拿 fingerprint 判过期：把 `digest &&` 改成 `(!digest || …)` 的「拿不到也算过期」口径。 */
  'stale-without-digest': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [
      [
        "  if (latest.fingerprint && digest && latest.fingerprint !== evidenceFingerprint(cmd, digest)) return 'stale-source'",
        "  if (latest.fingerprint && (!digest || latest.fingerprint !== evidenceFingerprint(cmd, digest))) return 'stale-source'"
      ]
    ]
  },
  'no-fresh-fail': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [["  if (latest.result === 'fail') return 'fresh-fail'\n", '']]
  },
  'no-pending': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [["  if (latest.result === 'fail') return 'fresh-fail'\n  return 'pending'", "  if (latest.result === 'fail') return 'fresh-fail'\n  return 'fresh-pass'"]]
  },
  'no-legacy-migrate': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [['    if (typeof x === \'string\') {', '    if (false) {']]
  }
}

/** 该红的断言 id：严格等于实际 FAIL 的 id 集合（多红少红都算注入没验到）。 */
const BREAK_WANT = {
  'no-suspect': ['A7.4', 'A13.4'],
  'no-binding-gate': ['A2.1', 'A2.2'],
  /* 复用空号 → 新条目拿到空号：A8.1（新号不是 AC-4）与 A8.4（未退役清单变成 AC-3、AC-2）变红；
     A8.7（id 唯一）仍是绿的——复用空号不撞号，两件事由两条注入分开证。
     A8.2 / A8.3 / A8.5 / A8.6 验的是「retired 留痕、状态、不算数、拒收证据」，与编号怎么分配无关，不该跟着红。
     本轮新增 A12（高水位）：删末号 / 清空后再新增，「最小未用号」同样会把旧号发回去 → A12.2 / A12.3 / A12.4 跟着红
     （高水位与「复用空号」是同一个不变量的两面，所以 reuse-id 与 low-water 的红集合在 A12 上重叠）。 */
  'reuse-id': ['A8.1', 'A8.4', 'A12.2', 'A12.3', 'A12.4'],
  /* 撞号 → 新条目拿到 AC-3（与已有条目同号）：A8.7（id 唯一）直红；A8.1（拿不到 AC-4）与
     A8.4（未退役清单只剩一个 AC-3，重复那条归一后丢掉）跟着红；A12 的编号断言同样被撞号打红。 */
  'dup-id': ['A8.1', 'A8.4', 'A8.7', 'A12.2', 'A12.3', 'A12.4'],
  /* 低水位（只按现存最大编号发号）：删末号后新增拿到 AC-4（应为 AC-5）→ A12.2 / A12.4 红；
     清空后新增拿到 AC-1（应为 AC-6）→ A12.3 红。 */
  'low-water': ['A12.2', 'A12.3', 'A12.4'],
  /* 复核不生效（reviewed:true 不更新 reviewedTextHash）：A7.5 与 A13.7 复核后仍是 suspect。 */
  'no-review': ['A7.5', 'A13.7'],
  'no-stale-command': ['A11.1'],
  'no-stale-source': ['A11.2', 'A15.3'],
  'stale-without-digest': ['A11.3', 'A15.4'],
  'no-fresh-fail': ['A11.4'],
  'no-pending': ['A11.5'],
  'no-legacy-migrate': ['A9.1', 'A9.2', 'A9.3', 'A9.4'],
  /* 证据门恒空：A14.1（结项缺口）、A14.2（criterionGateGaps）红；豁免判定不受影响（A14.4 仍绿）。 */
  'no-evidence-gate': ['A14.1', 'A14.2'],
  /* 豁免恒真：除 A14.1 / A14.2 外，A14.4 里「新卡不豁免」那句也红。 */
  'exempt-all': ['A14.1', 'A14.2', 'A14.4'],
  /* 不写服务端指纹：A15.1（落盘指纹）、A15.3（stale-source 判不出来）、A15.5（传参被忽略那条也靠它）、
     A15.6（读盘归一保留指纹）红；无 digest 不判过期（A15.4）与 fresh-pass（A15.2）仍绿。 */
  'no-fingerprint': ['A15.1', 'A15.3', 'A15.5', 'A15.6'],
  /* 不拦「带 criterionId 却不带 command」：A14.6 红；manual 绑定那条（A14.7）本来就不该拦，仍绿。 */
  'no-cmd-guard': ['A14.6']
}

async function buildBundle() {
  const entryCode =
    `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}\n` +
    `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n` +
    `export * as gates from ${JSON.stringify(path.join(SHARED, 'board-gates.ts'))}\n` +
    `export * as normalize from ${JSON.stringify(path.join(SVC, 'board-normalize.ts'))}\n` +
    `export * as protocol from ${JSON.stringify(path.join(SHARED, 'board-protocol.ts'))}\n` +
    `export * as digest from ${JSON.stringify(path.join(SVC, 'tree-digest.ts'))}\n`
  return H.buildBundle({
    outDir: DIST,
    entryCode,
    stubs: { electron: fs.readFileSync(STUB, 'utf8') },
    BREAK,
    BREAKS
  })
}

// ══ 子进程：单场景 ═══════════════════════════════════════════════════════════
async function runScenario(scen) {
  const bundle = process.env.QA_BUNDLE
  if (!bundle) throw new Error('缺 QA_BUNDLE')
  const M = require(bundle)
  const gates = M.gates || {}
  const tools = M.tools
  const store = M.store
  const home = process.env.DEVA_HOME
  const boardPath = path.join(home, 'board.json')
  fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })

  let pass = 0
  let fail = 0
  const check = (id, label, cond, detail) => {
    if (cond) {
      pass++
      console.log(`  PASS ${id} ${label}${detail !== undefined ? ' :: ' + detail : ''}`)
    } else {
      fail++
      console.log(`  FAIL ${id} ${label}${detail !== undefined ? ' :: ' + detail : ''}`)
    }
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const gcall = (name, ...args) => (typeof gates[name] === 'function' ? gates[name](...args) : undefined)

  const writeBoard = (cards, projectRoot) =>
    fs.writeFileSync(
      boardPath,
      JSON.stringify(
        {
          version: 1,
          lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
          projects: [{ id: 'p1', name: '默认项目', root: projectRoot ?? null, createdAt: 1, updatedAt: 1 }],
          cards
        },
        null,
        2
      )
    )
  const boardBytes = () => fs.readFileSync(boardPath, 'utf8')
  const diskCard = (id) => JSON.parse(boardBytes()).cards.find((c) => c.id === id)
  const target = () => {
    const c = diskCard('c1')
    return { cardId: 'c1', projectId: 'p1', cardType: 'item', parentId: null, revision: c.revision ?? 0 }
  }

  const ctx = { sessionId: 'sess-ac', personaId: 'qa', signal: undefined }
  const NOW = 1700000000000
  const mkCard = (o = {}) => ({
    id: o.id ?? 'c1',
    seq: o.seq ?? 1,
    title: o.title ?? 'QA AC 卡',
    kind: 'req',
    cardType: 'item',
    column: o.column ?? 'planned',
    projectId: 'p1',
    draft: false,
    dragged: false,
    createdAt: o.createdAt ?? NOW,
    updatedAt: o.updatedAt ?? NOW,
    enteredColumnAt: o.enteredColumnAt ?? NOW,
    comments: [],
    claims: [],
    decisions: [
      {
        id: 'd-qa',
        conclusion: '方案已确认',
        reason: '判据夹具',
        scope: 'qa',
        stage: 'scope',
        status: 'confirmed',
        decidedBy: 'user',
        createdAt: NOW
      }
    ],
    creator: { id: 'user', name: '本机用户' },
    ...(o.acceptance !== undefined ? { acceptance: o.acceptance } : {}),
    ...(o.verifications !== undefined ? { verifications: o.verifications } : {})
  })

  const upd = (acceptance, extra = {}) =>
    tools.executeTool('board_update', { cardId: 'c1', target: target(), acceptance, ...extra }, ctx)
  const ver = (args) => tools.executeTool('board_verify', { cardId: 'c1', target: target(), ...args }, ctx)

  if (scen === 'A1') {
    writeBoard([mkCard({})])
    store.getCard('c1')
    const TEXT = '按下回车能把消息发出去'
    const CMD = 'node qa/a1.cjs'
    const r = await upd([{ text: TEXT, verify: [{ kind: 'command', command: CMD }] }])
    check('A1.1', 'board_update 写入含 verify 的验收项成功', r.isError !== true, String(r.content).slice(0, 200))
    const c1 = diskCard('c1')
    const a1 = (c1.acceptance || [])[0] || {}
    check(
      'A1.2',
      '读回逐字段一致（id=AC-1 / text / verify 原样；reviewedTextHash 由服务端写 = 当前文字哈希）',
      a1.id === 'AC-1' &&
        a1.text === TEXT &&
        same(a1.verify, [{ kind: 'command', command: CMD }]) &&
        a1.reviewedTextHash === gates.criterionTextHash(TEXT) &&
        !('textHash' in a1),
      JSON.stringify(c1.acceptance)
    )
    const g = await tools.executeTool('board_get', { cardId: 'c1', fields: ['acceptance'] }, ctx)
    check(
      'A1.3',
      'board_get 渲染 - [AC-1] 文字',
      String(g.content).includes(`- [AC-1] ${TEXT}`),
      String(g.content).slice(0, 300)
    )
    check(
      'A1.4',
      'board_get 渲染验证绑定行 验证：命令 `...`',
      String(g.content).includes(`验证：命令 \`${CMD}\``),
      String(g.content).slice(0, 400)
    )
    const v = await ver({
      criterionId: 'AC-1',
      title: TEXT,
      category: 'positive',
      result: 'pass',
      command: CMD,
      evidence: '已跑通'
    })
    check('A1.5', 'board_verify 带 criterionId 记 pass 成功', v.isError !== true, String(v.content).slice(0, 200))
    const c2 = diskCard('c1')
    const stored = (c2.verifications || [])[0] || {}
    /*
     * A1 的卡没有绑项目根（`resolveTestRoot` 失败）→ 算不出 `treeDigest` → 不写 fingerprint。
     * 「不把算不出指纹当成源码变了」：没指纹就不判 stale-source（A1.8 仍 fresh-pass）。
     * 有项目根时服务端写指纹的那条在 A15。
     */
    check(
      'A1.6',
      '证据落盘带 criterionId；算不出 digest 时不写 fingerprint（不把算不出当源码变了）',
      stored.criterionId === 'AC-1' && stored.fingerprint === undefined,
      JSON.stringify(stored)
    )
    const raw = JSON.parse(boardBytes()).cards[0]
    const norm = M.normalize.normalizeCard(raw)
    const nv = (norm && norm.verifications && norm.verifications[0]) || {}
    check(
      'A1.7',
      '读盘归一保留 criterionId（无 fingerprint 时不补键）',
      nv.criterionId === 'AC-1' && nv.fingerprint === undefined,
      JSON.stringify(nv)
    )
    const st = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd1' })
    check('A1.8', 'criterionEvidenceState = fresh-pass', st === 'fresh-pass', String(st))
  }

  if (scen === 'A2') {
    writeBoard([mkCard({ column: 'planned', acceptance: [{ id: 'AC-1', text: '按下回车能把消息发出去' }] })])
    const card = store.getCard('c1')
    const g = gates.evaluateGate(card, 'building', { requireAcceptance: true })
    const miss = (g.missing || []).join('；')
    check('A2.1', 'verify 缺失时 building 门被拦', g.ok === false, JSON.stringify(g).slice(0, 240))
    check('A2.2', '缺口文案指明 AC-1 且含「验证」', miss.includes('AC-1') && miss.includes('验证'), miss.slice(0, 240))
    const gOff = gates.evaluateGate(card, 'building', { requireAcceptance: false })
    check('A2.3', 'requireAcceptance:false（off 档）放行', gOff.ok === true, JSON.stringify(gOff.missing))
    const bound = {
      ...card,
      acceptance: [
        { id: 'AC-1', text: '按下回车能把消息发出去', verify: [{ kind: 'command', command: 'node qa/a2.cjs' }] }
      ]
    }
    const gOk = gates.evaluateGate(bound, 'building', { requireAcceptance: true })
    check('A2.4', '补上 verify 绑定后 building 门通过', gOk.ok === true, JSON.stringify(gOk.missing))
  }

  if (scen === 'A3') {
    const longText = '验收项超长文字'.repeat(30)
    const longCmd = 'node .deva/qa/run-something.cjs --flag ' + 'x'.repeat(240)
    writeBoard([mkCard({})])
    store.getCard('c1')
    const r = await upd([{ text: longText, verify: [{ kind: 'command', command: longCmd }] }])
    check('A3.1', '超长文字 + 长命令写入成功', r.isError !== true, String(r.content).slice(0, 160))
    const c = diskCard('c1')
    const item = (c.acceptance || [])[0] || {}
    check(
      'A3.2',
      '文字原样读回（≥200 字，长度不变）',
      item.text === longText && item.text.length >= 200 && item.text.length === longText.length,
      item.text ? item.text.length : 'undefined'
    )
    check(
      'A3.3',
      '长命令原样读回',
      ((item.verify || [])[0] || {}).command === longCmd,
      JSON.stringify((item.verify || [])[0] || {}).length
    )
    const g = await tools.executeTool('board_get', { cardId: 'c1', fields: ['acceptance'] }, ctx)
    check('A3.4', 'board_get 含完整长文字', String(g.content).includes(longText), String(g.content).length)
  }

  if (scen === 'A4') {
    writeBoard([
      mkCard({
        acceptance: [{ id: 'AC-1', text: '已有验收项', verify: [{ kind: 'manual', note: '人工看一眼' }] }]
      })
    ])
    store.getCard('c1')
    const before = boardBytes()
    const r1 = await upd([
      { id: 'AC-1', text: '一' },
      { id: 'AC-1', text: '二' }
    ])
    check(
      'A4.1',
      '重复 id 被拒并指明第 2 条',
      r1.isError === true && String(r1.content).includes('第 2 条'),
      String(r1.content).slice(0, 200)
    )
    const r2 = await upd([{ text: 'x', verify: [{ kind: 'bogus', command: 'x' }] }])
    check(
      'A4.2',
      '非法 kind 被拒并指明第 1 条',
      r2.isError === true && String(r2.content).includes('第 1 条') && /verify/i.test(String(r2.content)),
      String(r2.content).slice(0, 200)
    )
    const r3 = await upd([{ text: 'x', verify: [{ kind: 'command', command: '   ' }] }])
    check(
      'A4.3',
      '空 command 被拒并指明第 1 条',
      r3.isError === true && String(r3.content).includes('第 1 条'),
      String(r3.content).slice(0, 200)
    )
    const r4 = await upd([{ id: 'AC-9', text: '不存在的编号' }])
    check(
      'A4.4',
      '不存在的 id 被拒并指明第 1 条',
      r4.isError === true && String(r4.content).includes('第 1 条') && String(r4.content).includes('AC-9'),
      String(r4.content).slice(0, 220)
    )
    const r5 = await upd([{ text: '   ' }])
    check(
      'A4.5',
      '空 text 被拒并指明第 1 条',
      r5.isError === true && String(r5.content).includes('第 1 条'),
      String(r5.content).slice(0, 200)
    )
    check('A4.6', '全部被拒后盘上字节零变化', boardBytes() === before, '')
  }

  if (scen === 'A5') {
    const CMD = 'node qa/a5.cjs'
    writeBoard([
      mkCard({
        acceptance: [{ id: 'AC-1', text: '按下回车能把消息发出去', verify: [{ kind: 'command', command: CMD }] }]
      })
    ])
    store.getCard('c1')
    const base = { criterionId: 'AC-1', title: 'AC-1 的行为验证', category: 'positive', command: CMD }
    const r1 = await ver({ ...base, result: 'fail', evidence: '红' })
    const r2 = await ver({ ...base, result: 'pass', evidence: '绿' })
    check(
      'A5.1',
      '同一 (criterionId, command) 两次写入都成功',
      r1.isError !== true && r2.isError !== true,
      `${r1.isError}/${r2.isError}`
    )
    const c = diskCard('c1')
    const vs = c.verifications || []
    check(
      'A5.2',
      '仍只有 1 条证据（没新增条目）',
      vs.length === 1,
      JSON.stringify(vs.map((v) => ({ id: v.id, criterionId: v.criterionId, title: v.title, result: v.result })))
    )
    const v0 = vs[0] || {}
    check(
      'A5.3',
      '最新 result=pass、history 里有那次 fail',
      v0.result === 'pass' &&
        (v0.history || []).length === 1 &&
        v0.history[0].result === 'fail' &&
        v0.history[0].evidence === '红',
      JSON.stringify(v0).slice(0, 300)
    )
    check('A5.4', '证据带 criterionId', v0.criterionId === 'AC-1', String(v0.criterionId))
    check(
      'A5.5',
      '第二次回执说明是重跑（第 2 次运行）',
      r2.isError !== true && /第 2 次运行/.test(String(r2.content)),
      String(r2.content).slice(0, 200)
    )
    const st = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check('A5.6', 'criterionEvidenceState = fresh-pass', st === 'fresh-pass', String(st))
  }

  if (scen === 'A6') {
    const CMD = 'node qa/a6.cjs'
    writeBoard([
      mkCard({
        acceptance: [{ id: 'AC-1', text: '并发写入的验收项', verify: [{ kind: 'command', command: CMD }] }]
      })
    ])
    store.getCard('c1')
    const snap = { ...target() }
    const args = (ev) => ({
      target: snap,
      criterionId: 'AC-1',
      title: 'AC-1 并发',
      category: 'positive',
      result: 'pass',
      command: CMD,
      evidence: ev
    })
    const [a, b] = await Promise.all([
      tools.executeTool('board_verify', { cardId: 'c1', ...args('甲') }, ctx),
      tools.executeTool('board_verify', { cardId: 'c1', ...args('乙') }, ctx)
    ])
    const oks = [a, b].filter((r) => r.isError !== true)
    const bads = [a, b].filter((r) => r.isError === true)
    check('A6.1', '两笔并发写恰好一笔成功', oks.length === 1, `${a.summary} / ${b.summary}`)
    check(
      'A6.2',
      '另一笔被拒且回执说 stale + 重试',
      bads.length === 1 &&
        String(bads[0].summary) === '目标卡已变化，重新读取' &&
        /重试/.test(String(bads[0].content)),
      String(bads[0] && bads[0].summary)
    )
    const c = diskCard('c1')
    check('A6.3', '只写入 1 条证据、没有重复', (c.verifications || []).length === 1, (c.verifications || []).length)
    check('A6.4', 'revision 只 +1', (c.revision ?? 0) === (snap.revision ?? 0) + 1, `${snap.revision} -> ${c.revision}`)
  }

  if (scen === 'A7') {
    const T1 = '按下回车能把消息发出去'
    const CMD = 'node qa/a7.cjs'
    const h1 = gates.criterionTextHash ? gates.criterionTextHash(T1) : undefined
    writeBoard([mkCard({})])
    store.getCard('c1')
    await upd([{ text: T1, verify: [{ kind: 'command', command: CMD }] }])
    const c1 = diskCard('c1')
    const it1 = (c1.acceptance || [])[0] || {}
    check(
      'A7.1',
      '新建条目 reviewedTextHash 落盘（= criterionTextHash(text)，新建即已复核）',
      typeof h1 === 'string' && h1.length > 0 && it1.reviewedTextHash === h1,
      JSON.stringify({ h1, stored: it1.reviewedTextHash })
    )
    await ver({ criterionId: 'AC-1', title: T1, category: 'positive', result: 'pass', command: CMD })
    const s1 = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check('A7.2', '未改文字时状态 fresh-pass', s1 === 'fresh-pass', String(s1))
    const T2 = '按下回车能把消息发出去（改了文字）'
    const r = await upd([{ id: 'AC-1', text: T2 }])
    const c2 = diskCard('c1')
    const it2 = (c2.acceptance || [])[0] || {}
    check(
      'A7.3',
      '改文字后 reviewedTextHash 仍是旧值（保留）且 text 已更新',
      r.isError !== true && it2.text === T2 && it2.reviewedTextHash === h1,
      JSON.stringify(it2)
    )
    const s2 = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check('A7.4', '改文字后该条 suspect', s2 === 'suspect', String(s2))
    await upd([{ id: 'AC-1', reviewed: true }])
    const s3 = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check('A7.5', '复核（board_update reviewed: true）后恢复 fresh-pass', s3 === 'fresh-pass', String(s3))
  }

  if (scen === 'A8') {
    const FUTURE = (gates.AC_GATE_SINCE || Date.UTC(2027, 0, 2, 0, 0, 0)) + 24 * 60 * 60 * 1000
    writeBoard([mkCard({ createdAt: FUTURE, updatedAt: FUTURE, enteredColumnAt: FUTURE })])
    store.getCard('c1')
    const r0 = await upd([
      { text: '行为一', verify: [{ kind: 'manual', note: '人工看 A' }] },
      { text: '行为二' },
      { text: '行为三', verify: [{ kind: 'manual', note: '人工看 C' }] }
    ])
    /* 删掉 AC-2 → 留空号 AC-2（不复用）。 */
    const rDrop = await upd([
      { id: 'AC-1', text: '行为一' },
      { id: 'AC-3', text: '行为三' }
    ])
    const r3 = await upd([{ id: 'AC-1', retired: true }, { id: 'AC-3', text: '行为三' }, { text: '新行为' }])
    const c3 = diskCard('c1')
    const list = c3.acceptance || []
    const byId = Object.fromEntries(list.map((x) => [x.id, x]))
    check(
      'A8.1',
      '退役旧编号并发新编号：新号取 max+1 = AC-4（不复用空号 AC-2）',
      r0.isError !== true &&
        rDrop.isError !== true &&
        r3.isError !== true &&
        !!byId['AC-4'] &&
        byId['AC-4'].text === '新行为' &&
        !byId['AC-2'],
      JSON.stringify(list.map((x) => ({ id: x.id, text: x.text, retired: x.retired })))
    )
    check(
      'A8.2',
      'retired 条目保留在数组里（留痕）',
      !!byId['AC-1'] && byId['AC-1'].retired === true && byId['AC-1'].text === '行为一',
      JSON.stringify(byId['AC-1'])
    )
    const c3live = store.getCard('c1')
    const st1 = gcall('criterionEvidenceState', c3live, 'AC-1', { digest: 'd' })
    check('A8.3', 'retired 条目状态 = retired', st1 === 'retired', String(st1))
    const liveIds = (gates.acceptanceItems ? gates.acceptanceItems(c3live) : []).filter((x) => !x.retired).map((x) => x.id)
    check(
      'A8.4',
      'retired 条目不再算数（未退役 = AC-3、AC-4）',
      same(liveIds, ['AC-3', 'AC-4']),
      JSON.stringify(liveIds)
    )
    /*
     * A8.7 直判「不撞号」：盘上清单的 id 必须两两不同。A8.1 / A8.4 只看 byId / liveIds（按 id 去重后
     * 的形状），撞号时它们也会红（因为拿不到 AC-4），但没有哪条直接断「清单里没有重复 id」——
     * `--break=dup-id`（新号取现存最大编号）专门证这条：它红 A8.7，A8.1 / A8.4 跟着红。
     */
    check(
      'A8.7',
      '落盘清单 id 唯一（新编号不与任何已有编号撞号）',
      list.length === 3 && new Set(list.map((x) => x.id)).size === list.length,
      JSON.stringify(list.map((x) => x.id))
    )
    const gapIds = (gcall('criterionGateGaps', c3live, { requireEvidence: true }) || []).map((g) => g.criterionId)
    check('A8.5', '证据门跳过 retired 条目', !gapIds.includes('AC-1'), JSON.stringify(gapIds))
    const rv = await ver({
      criterionId: 'AC-1',
      title: '给退役项写证据',
      category: 'positive',
      result: 'pass',
      command: 'node qa/a8.cjs'
    })
    check(
      'A8.6',
      'retired 条目不再接受新证据（invalid 并说明）',
      rv.isError === true && /AC-1/.test(String(rv.content)) && /退役/.test(String(rv.content)),
      String(rv.content).slice(0, 220)
    )
  }

  if (scen === 'A9') {
    writeBoard([mkCard({ acceptance: ['第一条老验收文字', '第二条老验收文字', '第三条老验收文字'] })])
    const raw = JSON.parse(boardBytes()).cards[0]
    const norm = M.normalize.normalizeCard(raw)
    check(
      'A9.1',
      '老 string[] 读成 {id:AC-1..3, text}，文字不变',
      same(norm && norm.acceptance, [
        { id: 'AC-1', text: '第一条老验收文字' },
        { id: 'AC-2', text: '第二条老验收文字' },
        { id: 'AC-3', text: '第三条老验收文字' }
      ]),
      JSON.stringify(norm && norm.acceptance)
    )
    const c = store.getCard('c1')
    check(
      'A9.2',
      'store.getCard 读到的也是新形态且条数不变',
      Array.isArray(c.acceptance) &&
        c.acceptance.length === 3 &&
        c.acceptance.every((x) => x && typeof x === 'object' && typeof x.id === 'string'),
      JSON.stringify(c.acceptance)
    )
    const items = gates.acceptanceItems ? gates.acceptanceItems(c) : []
    check(
      'A9.3',
      'acceptanceItems 返回对象数组（AC-1/AC-2/AC-3，文字一致）',
      items.length === 3 &&
        items.map((x) => x.id).join(',') === 'AC-1,AC-2,AC-3' &&
        items.map((x) => x.text).join('|') === '第一条老验收文字|第二条老验收文字|第三条老验收文字',
      JSON.stringify(items)
    )
    /*
     * 混写（老字符串 + 新形态对象）：两种都保留——对象先占自己的号，老字符串按「最小未用号」补号，
     * 不再按位置硬发号（那样后到的对象项会撞号被静默丢掉）。顺序仍是原数组顺序。
     */
    const mixed = gates.normalizeAcceptance ? gates.normalizeAcceptance(['老文字', { id: 'AC-1', text: '新形态' }]) : []
    check(
      'A9.4',
      '混写（老字符串 + 对象）两种都保留：对象占 AC-1、老字符串补 AC-2（不静默丢对象项）',
      mixed.length === 2 &&
        mixed[0].id === 'AC-2' &&
        mixed[0].text === '老文字' &&
        mixed[1].id === 'AC-1' &&
        mixed[1].text === '新形态',
      JSON.stringify(mixed)
    )
  }

  if (scen === 'A10') {
    const gatesPath = path.join(SHARED, 'board-gates.ts')
    const src = fs.readFileSync(gatesPath, 'utf8').replace(/\r\n/g, '\n')
    const stripped = stripComments(src)
    const m = /export const ACCEPTANCE_RULE\s*=\s*([\s\S]*?)\n\n/.exec(stripped)
    const rule = m ? m[1] : ''
    check(
      'A10.1',
      'ACCEPTANCE_RULE 剥注释后不再要求「验证：」后缀 / 「判据文件名 或 命令」',
      rule.length > 0 && !rule.includes('验证：') && !/判据文件名\s*或\s*命令/.test(rule),
      rule.slice(0, 220)
    )
    check(
      'A10.2',
      'ACCEPTANCE_RULE 改成：验证方式写 verify 绑定 + 文字改了要复核',
      /verify/.test(rule) && /(reviewedTextHash|复核)/.test(rule) && /三自检/.test(rule),
      rule.slice(0, 300)
    )
  }

  if (scen === 'A11') {
    /*
     * 状态机四个返回值的自动判据（#235 复核补：测试成员手工调过状态机、行为正确，但之前没有判据守着）。
     * 夹具直接把 verifications 写进 board.json，每条对应一种状态；AC-2 同时用来锁「给了 digest 才判过期」。
     */
    const CMD1 = 'node qa/a11-stale-cmd.cjs'
    const OLD1 = 'node qa/a11-old-cmd.cjs'
    const CMD2 = 'node qa/a11-stale-src.cjs'
    const CMD3 = 'node qa/a11-fail.cjs'
    const CMD4 = 'node qa/a11-pending.cjs'
    const FP2 = gates.evidenceFingerprint(CMD2, 'old-digest')
    const vbase = { category: 'positive', createdAt: NOW }
    writeBoard([
      mkCard({
        acceptance: [
          { id: 'AC-1', text: 'stale-command 用', verify: [{ kind: 'command', command: CMD1 }] },
          { id: 'AC-2', text: 'stale-source 用', verify: [{ kind: 'command', command: CMD2 }] },
          { id: 'AC-3', text: 'fresh-fail 用', verify: [{ kind: 'command', command: CMD3 }] },
          { id: 'AC-4', text: 'pending 用', verify: [{ kind: 'command', command: CMD4 }] }
        ],
        verifications: [
          { ...vbase, id: 'v-1', title: 'AC-1 证据', criterionId: 'AC-1', result: 'pass', command: OLD1 },
          { ...vbase, id: 'v-2', title: 'AC-2 证据', criterionId: 'AC-2', result: 'pass', command: CMD2, fingerprint: FP2 },
          { ...vbase, id: 'v-3', title: 'AC-3 证据', criterionId: 'AC-3', result: 'fail', command: CMD3 },
          { ...vbase, id: 'v-4', title: 'AC-4 证据', criterionId: 'AC-4', result: 'pending', command: CMD4 }
        ]
      })
    ])
    const card = store.getCard('c1')
    const stateOf = (id, ctx2) => gcall('criterionEvidenceState', card, id, ctx2)
    const s1 = stateOf('AC-1')
    check('A11.1', 'verify.command 与最新证据命令不一致 → stale-command', s1 === 'stale-command', String(s1))
    const s2 = stateOf('AC-2', { digest: 'new-digest' })
    check('A11.2', 'digest 与证据 fingerprint 对不上 → stale-source', s2 === 'stale-source', String(s2))
    const s2b = stateOf('AC-2')
    const s2c = stateOf('AC-2', {})
    check(
      'A11.3',
      '没给 digest 时不判 stale-source（指纹对不上也算 fresh-pass）',
      s2b === 'fresh-pass' && s2c === 'fresh-pass',
      `no-ctx=${String(s2b)} empty-ctx=${String(s2c)}`
    )
    const s3 = stateOf('AC-3')
    check('A11.4', '最新结果 fail 且不过期 → fresh-fail', s3 === 'fresh-fail', String(s3))
    const s4 = stateOf('AC-4')
    check('A11.5', '最新结果 pending → pending', s4 === 'pending', String(s4))
  }

  if (scen === 'A12') {
    /*
     * 编号高水位（#235 复核）：删号留空、新条目从 `acceptanceSeq` 高水位 + 1 起发号。
     * 「只取现存最大编号 + 1」在删末号 / 清空后会把旧号再发一次——旧证据（criterionId 还挂着那个号）
     * 就认到新条目上了。`--break=low-water` 专门证这组断言会红。
     */
    const FUTURE = (gates.AC_GATE_SINCE || Date.UTC(2027, 0, 2, 0, 0, 0)) + 24 * 60 * 60 * 1000
    writeBoard([mkCard({ createdAt: FUTURE, updatedAt: FUTURE, enteredColumnAt: FUTURE })])
    store.getCard('c1')
    const r0 = await upd([{ text: '一' }, { text: '二' }, { text: '三' }])
    const c0 = diskCard('c1')
    check(
      'A12.1',
      '新建 3 条 → AC-1..AC-3，acceptanceSeq = 3',
      r0.isError !== true &&
        (c0.acceptance || []).map((x) => x.id).join(',') === 'AC-1,AC-2,AC-3' &&
        c0.acceptanceSeq === 3,
      JSON.stringify({ ids: (c0.acceptance || []).map((x) => x.id), seq: c0.acceptanceSeq })
    )
    await upd([{ id: 'AC-1' }, { id: 'AC-2' }, { id: 'AC-3' }, { text: '四' }])
    /* 给 AC-4 记一条证据（无 verify 绑定 → 允许只带 criterionId），随后把它删掉，留成孤儿。 */
    await ver({ criterionId: 'AC-4', title: '四的验证', category: 'positive', result: 'pass' })
    await upd([{ id: 'AC-1' }, { id: 'AC-2' }, { id: 'AC-3' }])
    const r2 = await upd([{ id: 'AC-1' }, { id: 'AC-2' }, { id: 'AC-3' }, { text: '五' }])
    const c2 = diskCard('c1')
    const ids2 = (c2.acceptance || []).map((x) => x.id)
    check(
      'A12.2',
      '删末号 AC-4 后新增 → AC-5（不复用 AC-4），acceptanceSeq = 5',
      r2.isError !== true &&
        ids2.join(',') === 'AC-1,AC-2,AC-3,AC-5' &&
        !ids2.includes('AC-4') &&
        c2.acceptanceSeq === 5,
      JSON.stringify({ ids: ids2, seq: c2.acceptanceSeq })
    )
    const card2 = store.getCard('c1')
    check(
      'A12.4',
      '孤儿 criterionId（条目已删）不被新条目继承：AC-4 仍 retired、证据还挂 AC-4、新条目是 AC-5',
      gates.criterionEvidenceState(card2, 'AC-4', { digest: 'd' }) === 'retired' &&
        (card2.verifications || []).some((v) => v.criterionId === 'AC-4') &&
        !(card2.acceptance || []).some((x) => x.id === 'AC-4'),
      JSON.stringify({
        st: gates.criterionEvidenceState(card2, 'AC-4', { digest: 'd' }),
        ev: (card2.verifications || []).map((v) => v.criterionId),
        ids: (card2.acceptance || []).map((x) => x.id)
      })
    )
    await upd([])
    const c3 = diskCard('c1')
    check(
      'A12.3a',
      '清空后 acceptance 键删掉、acceptanceSeq 保留（不随清空归零）',
      !('acceptance' in c3) && c3.acceptanceSeq === c2.acceptanceSeq,
      JSON.stringify({ before: c2.acceptanceSeq, after: c3.acceptanceSeq, hasKey: 'acceptance' in c3 })
    )
    const r4 = await upd([{ text: '六' }])
    const c4 = diskCard('c1')
    const ids4 = (c4.acceptance || []).map((x) => x.id)
    check(
      'A12.3',
      '清空后再新增 → AC-6（高水位继续走），acceptanceSeq = 6',
      r4.isError !== true && ids4.join(',') === 'AC-6' && c4.acceptanceSeq === 6,
      JSON.stringify({ ids: ids4, seq: c4.acceptanceSeq })
    )
  }

  if (scen === 'A13') {
    /*
     * 复核哈希（#235 复核）：两个哈希都由服务端写，不接受调用方传；改文字只动「当前文字哈希」
     * （现算、不落盘），reviewedTextHash 不动 → 自然 suspect，直到 board_update 传 reviewed: true。
     */
    const FUTURE = (gates.AC_GATE_SINCE || Date.UTC(2027, 0, 2, 0, 0, 0)) + 24 * 60 * 60 * 1000
    const T1 = '行为一：按下回车能把消息发出去'
    const T2 = '行为一：按下回车能把消息发出去（改了文字）'
    const T3 = '行为一：按下回车能把消息发出去（再改一次）'
    const CMD = 'node qa/a13.cjs'
    writeBoard([mkCard({ createdAt: FUTURE, updatedAt: FUTURE, enteredColumnAt: FUTURE })])
    store.getCard('c1')
    const h1 = gates.criterionTextHash(T1)
    await upd([{ text: T1, verify: [{ kind: 'command', command: CMD }] }])
    const it1 = (diskCard('c1').acceptance || [])[0] || {}
    check(
      'A13.1',
      '新建条目 reviewedTextHash = criterionTextHash(text)（新建即已复核；当前文字哈希不落盘）',
      it1.reviewedTextHash === h1 && !('textHash' in it1),
      JSON.stringify(it1)
    )
    await ver({ criterionId: 'AC-1', title: T1, category: 'positive', result: 'pass', command: CMD })
    const st1 = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check('A13.2', '未改文字时状态 fresh-pass', st1 === 'fresh-pass', String(st1))
    await upd([{ id: 'AC-1', text: T2 }])
    const it2 = (diskCard('c1').acceptance || [])[0] || {}
    check(
      'A13.3',
      '改 text 后：text 新值、reviewedTextHash 仍是旧值（当前文字哈希跟着 text 变了）',
      it2.text === T2 && it2.reviewedTextHash === h1,
      JSON.stringify(it2)
    )
    const st2 = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check('A13.4', '改文字后状态 suspect', st2 === 'suspect', String(st2))
    const g = await tools.executeTool('board_get', { cardId: 'c1', fields: ['acceptance'] }, ctx)
    check('A13.5', 'board_get 标出「待复核」', /待复核/.test(String(g.content)), String(g.content).slice(0, 300))
    const fix = typeof gates.criterionGapFix === 'function' ? gates.criterionGapFix('AC-1', 'suspect') : ''
    check(
      'A13.6',
      "criterionGapFix('suspect') 文案教模型照做（reviewed: true）且不写哈希字段名",
      /reviewed: true/.test(fix) && !/reviewedTextHash/.test(fix) && !/哈希/.test(fix),
      fix.slice(0, 240)
    )
    await upd([{ id: 'AC-1', reviewed: true }])
    const it3 = (diskCard('c1').acceptance || [])[0] || {}
    const st3 = gcall('criterionEvidenceState', store.getCard('c1'), 'AC-1', { digest: 'd' })
    check(
      'A13.7',
      'board_update reviewed: true → reviewedTextHash = 新文字哈希、状态恢复 fresh-pass',
      it3.reviewedTextHash === gates.criterionTextHash(T2) && st3 === 'fresh-pass',
      JSON.stringify({ stored: it3.reviewedTextHash, st: st3 })
    )
    await upd([{ id: 'AC-1', text: T3, reviewedTextHash: 'deadbeef' }])
    const it4 = (diskCard('c1').acceptance || [])[0] || {}
    check(
      'A13.8',
      '调用方传的 reviewedTextHash 被忽略（哈希只由服务端写）',
      it4.reviewedTextHash !== 'deadbeef' && it4.reviewedTextHash === it3.reviewedTextHash,
      JSON.stringify(it4)
    )
  }

  if (scen === 'A14') {
    /*
     * 验收项证据门（#235）正向断言：新卡 command 绑定没验 → 结项缺口必报 acceptance-evidence；
     * manual 绑定不算缺口；老卡（早于 AC_GATE_SINCE）豁免；off 档（requireEvidence:false）放行。
     */
    const FUTURE = (gates.AC_GATE_SINCE || Date.UTC(2027, 0, 2, 0, 0, 0)) + 24 * 60 * 60 * 1000
    const OLD = (gates.AC_GATE_SINCE || Date.UTC(2027, 0, 2, 0, 0, 0)) - 24 * 60 * 60 * 1000
    const CMD = 'node qa/a14.cjs'
    const acc = [
      { id: 'AC-1', text: '行为一', verify: [{ kind: 'command', command: CMD }] },
      { id: 'AC-2', text: '行为二', verify: [{ kind: 'manual', note: '人工看一眼' }] }
    ]
    writeBoard([
      mkCard({ createdAt: FUTURE, updatedAt: FUTURE, enteredColumnAt: FUTURE, acceptance: acc }),
      mkCard({ id: 'c-old', seq: 2, createdAt: OLD, updatedAt: OLD, enteredColumnAt: OLD, acceptance: acc })
    ])
    const fresh = store.getCard('c1')
    const old = store.getCard('c-old')
    const eg = (gates.closeoutItemGaps(fresh, {}) || []).find((x) => x.key === 'acceptance-evidence')
    check(
      'A14.1',
      '新卡 command 绑定未验 → 结项缺口报 acceptance-evidence，detail 带 AC-1、不带 AC-2',
      !!eg && String(eg.detail).includes('AC-1') && !String(eg.detail).includes('AC-2'),
      JSON.stringify(eg)
    )
    const cg = gates.criterionGateGaps(fresh, {}) || []
    check(
      'A14.2',
      'criterionGateGaps 只报 AC-1（missing），manual 的 AC-2 不算缺口',
      cg.length === 1 && cg[0].criterionId === 'AC-1' && cg[0].state === 'missing' && /AC-1/.test(cg[0].fix),
      JSON.stringify(cg)
    )
    check(
      'A14.3',
      'manual 绑定状态 = fresh-pass（不产生缺口）',
      gates.criterionEvidenceState(fresh, 'AC-2') === 'fresh-pass',
      String(gates.criterionEvidenceState(fresh, 'AC-2'))
    )
    const oldGaps = gates.closeoutItemGaps(old, {}) || []
    check(
      'A14.4',
      '老卡（早于 AC_GATE_SINCE）豁免：不报 acceptance-evidence、criterionGateGaps 为空；新卡不豁免',
      !oldGaps.some((x) => x.key === 'acceptance-evidence') &&
        (gates.criterionGateGaps(old, {}) || []).length === 0 &&
        gates.acceptanceGateExempt(old) === true &&
        gates.acceptanceGateExempt(fresh) === false,
      JSON.stringify({
        oldKeys: oldGaps.map((x) => x.key),
        exemptOld: gates.acceptanceGateExempt(old),
        exemptNew: gates.acceptanceGateExempt(fresh)
      })
    )
    const offGaps = gates.closeoutItemGaps(fresh, { requireEvidence: false }) || []
    check(
      'A14.5',
      'requireEvidence:false（off 档）放行：不报 acceptance-evidence',
      !offGaps.some((x) => x.key === 'acceptance-evidence'),
      JSON.stringify(offGaps.map((x) => x.key))
    )
    /*
     * 按验收项记证据要能对上是哪条命令跑的：目标条目绑定了 command 时，只给 criterionId 不给 command → 拒收
     * （不然那条证据永远对不上绑定命令、还会被当成一条合法 pass）；只有 manual 绑定的条目才允许只给 criterionId。
     */
    const noCmd = await ver({ criterionId: 'AC-1', title: '缺命令的证据', category: 'positive', result: 'pass' })
    check(
      'A14.6',
      'command 绑定的条目：只给 criterionId 不带 command → invalid 并说明',
      noCmd.isError === true && /command/.test(String(noCmd.content)) && /AC-1/.test(String(noCmd.content)),
      String(noCmd.content).slice(0, 220)
    )
    const manualOk = await ver({ criterionId: 'AC-2', title: '人工验收', category: 'positive', result: 'pass' })
    check(
      'A14.7',
      '纯 manual 绑定的条目：只给 criterionId 可以记证据',
      manualOk.isError !== true,
      String(manualOk.content).slice(0, 160)
    )
  }

  if (scen === 'A15') {
    /*
     * 源码指纹（#235 复核）：`board_verify` 由服务端算 `evidenceFingerprint(command, treeDigest(root))`
     * 写进 `fingerprint`；调用方传的 fingerprint 不收（回执点明忽略）。
     */
    const FUTURE = (gates.AC_GATE_SINCE || Date.UTC(2027, 0, 2, 0, 0, 0)) + 24 * 60 * 60 * 1000
    const CMD = 'node qa/a15.cjs'
    const repo = path.join(process.env.TEST_TMP || os.tmpdir(), 'repo')
    fs.mkdirSync(repo, { recursive: true })
    const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    git(['init'])
    git(['-c', 'user.name=qa', '-c', 'user.email=qa@example.com', 'commit', '--allow-empty', '-m', 'init'])
    writeBoard(
      [
        mkCard({
          createdAt: FUTURE,
          updatedAt: FUTURE,
          enteredColumnAt: FUTURE,
          acceptance: [{ id: 'AC-1', text: '行为一', verify: [{ kind: 'command', command: CMD }] }]
        })
      ],
      repo
    )
    store.getCard('c1')
    const digest = M.digest && M.digest.treeDigest ? M.digest.treeDigest(repo) : null
    const v = await ver({
      criterionId: 'AC-1',
      title: 'AC-1 的行为验证',
      category: 'positive',
      result: 'pass',
      command: CMD
    })
    const stored = (diskCard('c1').verifications || [])[0] || {}
    const FP = digest ? gates.evidenceFingerprint(CMD, digest) : 'no-digest'
    check(
      'A15.1',
      'board_verify 由服务端写 fingerprint = evidenceFingerprint(command, treeDigest(root))',
      v.isError !== true && typeof digest === 'string' && digest.length > 0 && stored.fingerprint === FP,
      JSON.stringify({ digest, fp: stored.fingerprint, want: FP })
    )
    const card = store.getCard('c1')
    check(
      'A15.2',
      '给同一个 digest → fresh-pass',
      gates.criterionEvidenceState(card, 'AC-1', { digest }) === 'fresh-pass',
      String(gates.criterionEvidenceState(card, 'AC-1', { digest }))
    )
    check(
      'A15.3',
      '给另一个 digest → stale-source',
      gates.criterionEvidenceState(card, 'AC-1', { digest: 'other-digest' }) === 'stale-source',
      String(gates.criterionEvidenceState(card, 'AC-1', { digest: 'other-digest' }))
    )
    check(
      'A15.4',
      '不给 digest 不判过期 → fresh-pass',
      gates.criterionEvidenceState(card, 'AC-1') === 'fresh-pass' &&
        gates.criterionEvidenceState(card, 'AC-1', {}) === 'fresh-pass',
      `${gates.criterionEvidenceState(card, 'AC-1')} / ${gates.criterionEvidenceState(card, 'AC-1', {})}`
    )
    const v2 = await ver({
      criterionId: 'AC-1',
      title: 'AC-1 的行为验证',
      category: 'positive',
      result: 'pass',
      command: CMD,
      fingerprint: 'deadbeef'
    })
    const stored2 = (diskCard('c1').verifications || [])[0] || {}
    check(
      'A15.5',
      '调用方传的 fingerprint 被忽略（回执点明、落盘仍是服务端算的）',
      stored2.fingerprint === FP && stored2.fingerprint !== 'deadbeef' && /fingerprint/.test(String(v2.content)),
      String(v2.content).slice(0, 240)
    )
    const norm = M.normalize.normalizeCard(JSON.parse(boardBytes()).cards[0])
    const nv = (norm && norm.verifications && norm.verifications[0]) || {}
    check('A15.6', '读盘归一保留 fingerprint', nv.fingerprint === FP, JSON.stringify(nv).slice(0, 200))
  }

  process.exit(fail > 0 ? 1 : 0)
}

// ══ 父进程：逐场景子进程 + 汇总 / 反向注入核对 ═════════════════════════════════
async function main() {
  let bundle
  try {
    bundle = await buildBundle()
  } catch (e) {
    if (BREAK) {
      console.log(`反向注入（--break=${BREAK}）构建失败（锚点不在了？）：${e && e.message}`)
      process.exit(1)
    }
    throw e
  }
  /*
   * 本次构建产物挂退出清理（成功 / 失败 / 中途 throw 都走 exit 钩子）——之前没挂，每次运行都在
   * `.deva/qa/dist/ac-criteria` 留一个 `bundle-*.cjs`。与 `check-board-fail-first.cjs` 等同一个写法。
   */
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })
  const rows = []
  const failIds = []
  for (const scen of SCENARIOS) {
    const root = path.join(
      os.tmpdir(),
      `deva-ac-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    )
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: home,
      TEST_APPDATA: path.join(root, 'app'),
      TEST_TMP: root,
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: bundle
    }
    for (const k of ['TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, scen], { env, encoding: 'utf8', timeout: 180000 })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    for (const l of out.split('\n')) {
      if (l.startsWith('  FAIL ')) {
        const id = l.slice('  FAIL '.length).split(' ')[0]
        if (id) failIds.push(id)
      }
    }
    const crashed = child.status !== 0 && fails === 0
    rows.push({ scen, code: child.status, passes, fails, crashed })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  console.log('\n-- 汇总 --')
  let totalP = 0
  let totalF = 0
  for (const r of rows) {
    totalP += r.passes
    totalF += r.fails + (r.crashed ? 1 : 0)
    console.log(
      `  ${r.code === 0 && r.fails === 0 && !r.crashed ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(4)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了' : ''}`
    )
  }
  console.log(`\n结果：PASS ${totalP} / FAIL ${totalF}`)
  if (BREAK) {
    const want = BREAK_WANT[BREAK]
    if (!want) {
      console.log(`--break=${BREAK} 没有登记 BREAK_WANT`)
      process.exit(1)
    }
    const got = [...new Set(failIds)].sort()
    const exp = [...new Set(want)].sort()
    const exact = got.length === exp.length && got.every((x, i) => x === exp[i])
    console.log(`反向验证（--break=${BREAK}）：实际变红 [${got.join(', ')}]，期望 [${exp.join(', ')}] → ${exact ? '严格相等，注入有效' : '不一致 —— 假绿或打偏！'}`)
    process.exit(exact ? 0 : 1)
  }
  process.exit(totalF > 0 ? 1 : 0)
}

if (MODE) {
  runScenario(MODE).catch((e) => {
    console.error(e && e.stack ? e.stack : String(e))
    process.exit(1)
  })
} else {
  main().catch((e) => {
    console.error(e && e.stack ? e.stack : String(e))
    process.exit(1)
  })
}

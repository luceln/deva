#!/usr/bin/env node
/**
 * 判据：#93 写盘类工具的「没有这张卡」回执统一带下一步。
 *
 * 背景：`board_get` 与 7 处入口在 #91 已接上 `noCardContent`（回执带 `board_search` / `board_list`
 * 与「id 不是 #序号」）。但写盘类工具里「卡不存在」的文案还散在 `board-store` 的 `writableCard`、
 * `board-card` 的删卡 / 结项、`board-archive` 的恢复 / 重开、`board-claim` 的确认草稿、
 * `board-checks` 的测试门、`board-advance` 的推进预检、`board-closeout-launch`、`board-target`、
 * `board-correction`、`board-commit-capture`、`board-child` 等十几个入口，文案不统一、有的只回
 * 一句「没有这张卡」，模型会拿同一个 uuid 反复重试或改用 `node -e` 直读 board.json。
 *
 * 本判据锁两件事：
 *   1. **每一处「卡真不存在」的回执都含下一步**（board_search / board_list / 「不是 `#序号`」；
 *      按 `#序号` 查的路径给序号口径的下一步）；
 *   2. **target 快照语义没被顺手改掉**：`invalid-target`（项目 / 类型 / 归类不符）与 `stale`
 *      （revision 变了）两类仍是原来的 reason 和原来的话，不带「找不到卡」的下一步。
 *
 * 反向注入（`--break=`，esbuild onLoad 改源码）：
 *   - `store-short`：把 `writableCard` 的缺卡回执退回一句「没有这张卡」→ writableCard 断言红；
 *   - `target-short`：把 target 校验的缺卡回执退回旧句 → target 断言红；
 *   - `archive-short`：把回收站恢复 / 重开的缺卡回执退回旧句 → archive 两处红；
 *   - `empty-hint`：让 `noCardHint` 返回空串 → 所有带 uuid 下一步的断言红。
 *
 * 用法：`node .deva/qa/check-board-nocard-hint.cjs`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'board-nocard-hint')
const BUNDLE = path.join(BUNDLE_DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + String(d).slice(0, 120) : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + String(d).slice(0, 300) : ''}`)
}
const yes = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

/** uuid 口径的下一步：board_search / board_list / 「不是 `#序号`」三样都得有。 */
function hasCardHint(msg) {
  const s = String(msg ?? '')
  const saidMissing = s.includes('没有') || s.includes('不存在')
  return saidMissing && s.includes('board_search') && s.includes('board_list') && s.includes('不是 `#序号`') && s.includes('下一步')
}
/** 序号口径的下一步：至少给 board_list（按 #序号 查的路径没有 uuid）。 */
function hasSeqHint(msg) {
  const s = String(msg ?? '')
  return s.includes('序号') && s.includes('board_list') && s.includes('下一步')
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  const mod = (f) => JSON.stringify(path.join(SVC, f))
  fs.writeFileSync(
    entry,
    [
      `export * as store from ${mod('board-store.ts')}`,
      `export * as card from ${mod('board-card.ts')}`,
      `export * as archive from ${mod('board-archive.ts')}`,
      `export * as claim from ${mod('board-claim.ts')}`,
      `export * as checks from ${mod('board-checks.ts')}`,
      `export * as advance from ${mod('board-advance.ts')}`,
      `export * as launch from ${mod('board-closeout-launch.ts')}`,
      `export * as target from ${mod('board-target.ts')}`,
      `export * as correction from ${mod('board-correction.ts')}`,
      `export * as capture from ${mod('board-commit-capture.ts')}`,
      `export * as child from ${mod('board-child.ts')}`,
      `export { BOARD_HUMAN_CALLER } from ${JSON.stringify(path.join(REPO, 'apps', 'desktop', 'src', 'shared', 'board-protocol.ts'))}`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]services[\\/]board-.*\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const base = path.basename(a.path)
          const must = (from, to, all = false) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（${base}）：${from.slice(0, 80)}`)
            src = all ? src.split(from).join(to) : src.replace(from, to)
          }
          if (BREAK === 'store-short') {
            if (base === 'board-store.ts')
              must("message: noCardContent(cardId) } }", "message: `没有这张卡：${cardId}` } }")
          } else if (BREAK === 'target-short') {
            if (base === 'board-target.ts')
              must(
                "if (!c) return { ok: false, reason: 'invalid-target', message: noCardContent(target.cardId) }",
                "if (!c) return { ok: false, reason: 'invalid-target', message: `没有这张卡：${target.cardId}` }"
              )
          } else if (BREAK === 'archive-short') {
            if (base === 'board-archive.ts') must('message: noCardContent(id) }', 'message: `没有这张卡：${id}` }', true)
          } else if (BREAK === 'empty-hint') {
            if (base === 'board-nocard.ts') {
              must('export function noCardHint(): string {\n', "export function noCardHint(): string {\n  if (true) return ''\n")
              must('export function noCardSeqHint(): string {\n', "export function noCardSeqHint(): string {\n  if (true) return ''\n")
            }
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
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    alias: { electron: STUB },
    external: ['esbuild'],
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  }).then((r) => fs.writeFileSync(BUNDLE, r.outputFiles[0].text))
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

const NOW = 1700000000000
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')

function writeHome() {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  const card = {
    id: 'c1',
    seq: 1,
    title: '存在的卡',
    kind: 'req',
    column: 'building',
    projectId: 'p1',
    draft: false,
    createdAt: NOW,
    updatedAt: NOW,
    enteredColumnAt: NOW,
    description: 'x',
    decisions: [{ id: 'd1', scope: 's', conclusion: '结论', reason: '理由', status: 'confirmed', createdAt: NOW, decidedAt: NOW }],
    comments: [],
    claims: [],
    creator: { id: 'user', name: '本机用户' }
  }
  fs.writeFileSync(
    boardPath(),
    JSON.stringify({ version: 1, lastSeq: 1, projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards: [card] }, null, 2)
  )
}

async function runScenario() {
  writeHome()
  const B = require(BUNDLE)
  const HUMAN = B.BOARD_HUMAN_CALLER
  const NU = 'no-such-card'

  /* ── 0. 存在性对照：真的卡能取到（证明失败分支不是「所有调用都失败」） ── */
  const good = B.store.writableCard('c1')
  yes('S0 存在的卡能取到（对照组）', !!good.card && good.card.id === 'c1', '')

  /* ── A. writableCard：所有写入口共用的守卫 ── */
  const w = B.store.writableCard(NU)
  yes('A1 writableCard 缺卡 → not-found 且带下一步', w.reject && w.reject.reason === 'not-found' && hasCardHint(w.reject.message), w.reject && w.reject.message)

  /* ── B. 卡 CRUD：删卡 / 结项 ── */
  const del = B.card.deleteCard(NU, HUMAN)
  yes('B1 deleteCard 缺卡 → 带下一步', del.ok === false && del.reason === 'not-found' && hasCardHint(del.message), del.message)
  const co = B.card.closeoutCard(NU, { result: '', summary: '', verification: '', followup: '' })
  yes('B2 closeoutCard 缺卡 → 带下一步', co.ok === false && co.reason === 'not-found' && hasCardHint(co.message), co.message)

  /* ── C. 归档：恢复 / 重开 ── */
  const rs = B.archive.restoreDiscarded(NU)
  yes('C1 restoreDiscarded 缺卡 → 带下一步', rs.ok === false && rs.reason === 'not-found' && hasCardHint(rs.message), rs.message)
  const ro = B.archive.reopenCard(NU)
  yes('C2 reopenCard 缺卡 → 带下一步', ro.ok === false && ro.reason === 'not-found' && hasCardHint(ro.message), ro.message)

  /* ── D. 认领：确认草稿 ── */
  const cd = B.claim.confirmDraftAndClaim(NU, 'sess-x', HUMAN)
  yes('D1 confirmDraftAndClaim 缺卡 → 带下一步', cd.ok === false && cd.reason === 'not-found' && hasCardHint(cd.message), cd.message)

  /* ── E. 测试门 ── */
  const tc = await B.checks.ensureTestCheck(NU)
  yes('E1 ensureTestCheck 缺卡 → 带下一步', tc.skipped === false && tc.ok === false && hasCardHint(tc.message), tc.message)

  /* ── F. 推进预检 ── */
  const ap = B.advance.advancePreview(NU)
  yes('F1 advancePreview 缺卡 → 带下一步', ap.ok === false && hasCardHint(ap.message), ap.message)

  /* ── G. 结项对话 ── */
  const lc = B.launch.launchCloseoutConversation(NU)
  yes('G1 launchCloseoutConversation 缺卡 → 带下一步', lc.ok === false && lc.reason === 'not-found' && hasCardHint(lc.message), lc.message)

  /* ── H. target 快照校验：缺卡要带下一步，但 reason 仍是 invalid-target ── */
  const t1 = B.target.assertBoardTarget({ cardId: NU })
  yes('H1 assertBoardTarget 缺卡 → 带下一步且 reason 仍为 invalid-target', t1.ok === false && t1.reason === 'invalid-target' && hasCardHint(t1.message), t1.message)

  /* ── I. target 快照语义未被改：项目不符 / stale 保持原样、不带「找不到卡」的下一步 ── */
  const t2 = B.target.assertBoardTarget({ cardId: 'c1', projectId: 'other-project' })
  yes(
    'I1 项目不符仍是 invalid-target 且是「目标项目不符」原话，不掺缺卡下一步',
    t2.ok === false && t2.reason === 'invalid-target' && String(t2.message).includes('目标项目不符') && !String(t2.message).includes('board_search'),
    t2.message
  )
  const t3 = B.target.assertBoardTarget({ cardId: 'c1', revision: 99 })
  yes(
    'I2 revision 变了仍是 stale 且是「已被改动」原话，不掺缺卡下一步',
    t3.ok === false && t3.reason === 'stale' && String(t3.message).includes('已被改动') && !String(t3.message).includes('board_search'),
    t3.message
  )

  /* ── J. 纠正：提议 / 确认两处缺卡 ── */
  const p1 = B.correction.createCorrectionProposal({
    sourceId: NU,
    targetId: 'c1',
    records: [{ kind: 'decision', recordId: 'd1' }]
  })
  yes('J1 createCorrectionProposal 源卡缺卡 → 带下一步', p1.ok === false && hasCardHint(p1.message), p1.message)
  B.correction.proposeBoardCorrection({
    proposalId: 'prop-x',
    sessionId: 'sess-x',
    createdAt: NOW,
    source: { cardId: NU, projectId: 'p1', cardType: 'item', parentId: null, revision: 0 },
    target: { cardId: 'c1', projectId: 'p1', cardType: 'item', parentId: null, revision: 0 },
    records: [{ kind: 'decision', recordId: 'd1' }]
  })
  const cc = B.correction.confirmBoardCorrection('prop-x')
  yes('J2 confirmBoardCorrection 源卡已不存在 → 带下一步', cc.ok === false && cc.reason === 'not-found' && hasCardHint(cc.message), cc.message)

  /* ── K. 建卡归类 / 改归属：归类缺卡 ── */
  const mk = B.card.createCard({ title: '新卡', kind: 'req', parentId: NU, creator: { id: 'user', name: '本机用户' } })
  yes('K1 createCard 归类缺卡 → 带下一步', mk.ok === false && String(mk.message).includes('归类不存在') && hasCardHint(mk.message), mk.message)
  const as = B.child.assignChild('c1', NU)
  yes('K2 assignChild 归类缺卡 → 带下一步', as.ok === false && String(as.message).includes('归类不存在') && hasCardHint(as.message), as.message)

  /* ── L. 提交自动留痕：按 #序号 缺卡 → 序号口径的下一步 ── */
  const cap = B.capture.captureCommit({ message: 'feat: 不存在 Deva-999 / x', sha: 'a'.repeat(40) })
  yes('L1 captureCommit 按序号缺卡 → 带序号口径下一步', cap[0] && cap[0].ok === false && cap[0].skipped === 'not-found' && hasSeqHint(cap[0].message), cap[0] && cap[0].message)
}

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      await runScenario()
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }

  await buildBundle()
  const root = path.join(os.tmpdir(), `deva-nch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(root, 'app'), { recursive: true })
  fs.mkdirSync(path.join(root, 'up'), { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    TEST_HOME: home,
    TEST_APPDATA: path.join(root, 'app'),
    TEST_TMP: root,
    USERPROFILE: path.join(root, 'up'),
    HOME: path.join(root, 'up'),
    APPDATA: path.join(root, 'app'),
    ...(BREAK ? { QA_BREAK: BREAK } : {})
  }
  const child = spawnSync(process.execPath, [__filename, '--scenario=main'], { env, encoding: 'utf8', timeout: 60000 })
  const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
  console.log(out.trimEnd() || '(无输出)')
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
  const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
  console.log(`\n  共 ${passes + fails} 条断言（${passes} PASS / ${fails} FAIL）${BREAK ? `，QA_BREAK=${BREAK}` : ''}`)
  process.exit(child.status !== 0 || fails > 0 ? 1 : 0)
}

main()

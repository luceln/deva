#!/usr/bin/env node
/**
 * 判据：#100 看板卡 `acceptance` 字段（协议 + 归一 + 写入 + 读回 + 连续重启两次仍在）。
 *
 * 锁这些事：
 *   1. `normalizeCard` 保留 `acceptance`（白名单 + 输出）：**连续两次重启**读盘仍在（同
 *      `check-feature-points-fields.cjs` 的判法：模块级懒加载，一个场景一个子进程）；
 *   2. 空数组不落盘、老卡没有该键不被补键（`acceptance` 可选、不补默认）；
 *   3. `board_update` 写 `acceptance`：老写法的字符串数组仍接受、逐条 trim 并按序编号 `AC-1..n`；
 *      空 `text` → `invalid` 并指明第几条（#235 起不静默丢——会改变条数）；同文字两条是两条独立条目
 *      （#235 起不再按文字去重——编号是身份）；`null` / 空数组 → 清空（删键）；
 *   4. `board_get` 回执带「## 验收标准」一段，每条以 `- [AC-n] 文字` 列出（有才显示）。
 *
 * 反向注入（`--break=`）：
 *   - `no-clear`：`updateCard` 的 `null` 清空分支失效（传 null 删不掉键）→ 判据 3 必红；
 *   - `no-output`：`normalizeCard` 不输出 `acceptance` → 判据 1 必红（重启后字段丢了）。
 *
 * #235 改了形状（`acceptance` 从 `string[]` 变成 `{ id, text, verify? }[]`，写侧合并搬到
 * `board-acceptance.ts`），本判据随之换了两处：写入断言改成「对象数组 + `AC-n` 编号」；
 * `no-clear` 的注入锚点从 `board-card.ts` 的 `if (input.acceptance === null) delete c.acceptance`
 * 换到现存的 `if (input.acceptance === null) acceptanceChange = { clear: true }`（清空判定已提前算）。
 *
 * 用法：`node .deva/qa/check-guard-card-field.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-card-field')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CHILD = (() => {
  const i = process.argv.indexOf('--child')
  return i >= 0 ? process.argv[i + 1] : ''
})()

const NOW = 1700000000000
const card = (id, seq, over) => ({
  id,
  seq,
  title: '卡 ' + seq,
  kind: 'req',
  column: 'planned',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [
    { id: 'd-qa', conclusion: '方案已确认', reason: '判据夹具', scope: 'qa', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }
  ],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...over
})
const boardFile = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardFile(), 'utf8'))
const cardOnDisk = (id) => readBoard().cards.find((c) => c.id === id)

async function bundleAsync(entrySrc, tag) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${tag}-${process.pid}.ts`)
  fs.writeFileSync(entry, entrySrc)
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /(board-normalize|board-card)\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-clear') {
            if (!a.path.endsWith('board-card.ts')) return null
            must('if (input.acceptance === null) acceptanceChange = { clear: true }', 'if (false) acceptanceChange = { clear: true }')
          } else if (BREAK === 'no-output') {
            if (!a.path.endsWith('board-normalize.ts')) return null
            must('...(acceptance && acceptance.length ? { acceptance } : {}),', '')
          } else throw new Error('未知 QA_BREAK=' + BREAK)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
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
    alias: { electron: STUB },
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
  m._compile(r.outputFiles[0].text, path.join(OUT, `bundle-${tag}.cjs`))
  return m.exports
}

async function runChild(name) {
  let pass = 0
  let fail = 0
  const assert = (n, cond, d) => {
    if (cond) {
      pass++
      console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
    } else {
      fail++
      console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
    }
  }

  if (name === 'restart-1') {
    const T = await bundleAsync(
      `export * from ${JSON.stringify(path.join(SVC, 'tools.ts'))}\n` +
        `export * from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n`,
      'tools'
    )
    T.ensureLoaded()
    const old = T.getCard('c-old')
    assert('② 老卡没有 acceptance 键（不补默认）', old && !('acceptance' in old), JSON.stringify(old && old.acceptance))
    const empty = T.getCard('c-empty')
    assert('② 空数组归一后无该键', empty && !('acceptance' in empty), JSON.stringify(empty && empty.acceptance))
    const tg = (id) => {
      const c = T.getCard(id)
      return { cardId: id, projectId: c.projectId || 'p1', cardType: c.cardType || 'item', parentId: c.parentId || null, revision: typeof c.revision === 'number' ? c.revision : 0 }
    }
    const ctx = { sessionId: 'sess-acc', personaId: 'qa', signal: undefined }
    /*
     * #235：验收项换成带编号的对象（`{ id, text, verify? }`）。这里接的是老写法（字符串数组）兼容路径：
     * 按序迁成 `AC-1..n`、文字 trim。
     * 两条旧断言不再成立，换成新行为应有的断言：
     *  - 旧「空串静默丢弃」→ 现在空 text 是 `invalid`（静默少一条会让模型以为写了 3 条、编号也对不上）；
     *  - 旧「按文字去重」→ 现在同文字两条是两条独立验收项（编号才是身份）。
     */
    const bad = await T.executeTool('board_update', { cardId: 'c-upd', target: tg('c-upd'), acceptance: [{ text: '   ' }] }, ctx)
    assert(
      '③ 空 text → invalid 并指明第 1 条（不静默丢），盘上未写入',
      bad.isError === true && String(bad.content).includes('第 1 条') && !('acceptance' in cardOnDisk('c-upd')),
      String(bad.content).slice(0, 120)
    )
    const r = await T.executeTool(
      'board_update',
      { cardId: 'c-upd', target: tg('c-upd'), acceptance: [' 正常：空输入不崩 ', '重复', '重复', ' 空：无数据不崩 '] },
      ctx
    )
    assert('③ board_update 写 acceptance 成功', !r.isError, r.content.slice(0, 80))
    const disk = cardOnDisk('c-upd')
    /*
     * #235 复核轮：新建条目服务端同时写 `reviewedTextHash`（新建即已复核），
     * 当前文字哈希不落盘（派生值）。所以这里比 id / text，另断 reviewedTextHash 是 8 位十六进制串。
     */
    assert(
      '③ 逐条 trim、按序编号 AC-1..4（同文字两条是两条独立条目，不去重）',
      JSON.stringify((disk.acceptance || []).map((x) => ({ id: x.id, text: x.text }))) ===
        JSON.stringify([
          { id: 'AC-1', text: '正常：空输入不崩' },
          { id: 'AC-2', text: '重复' },
          { id: 'AC-3', text: '重复' },
          { id: 'AC-4', text: '空：无数据不崩' }
        ]) &&
        (disk.acceptance || []).every((x) => typeof x.reviewedTextHash === 'string' && /^[0-9a-f]{8}$/.test(x.reviewedTextHash)),
      JSON.stringify(disk.acceptance)
    )
    assert('② 写盘后老卡仍没有 acceptance 键', !('acceptance' in cardOnDisk('c-old')), JSON.stringify(cardOnDisk('c-old').acceptance))
    assert('② 空数组不落盘（c-empty 盘上仍无该键）', !('acceptance' in cardOnDisk('c-empty')), JSON.stringify(cardOnDisk('c-empty').acceptance))
    const g = await T.executeTool('board_get', { cardId: 'c-upd' }, ctx)
    assert('④ board_get 回执带「## 验收标准」', String(g.content).includes('## 验收标准'), String(g.content).split('\n').find((l) => l.startsWith('## ')) || '')
    assert(
      '④ 回执列出每一条（带 `[AC-n]` 编号）',
      String(g.content).includes('- [AC-1] 正常：空输入不崩') &&
        String(g.content).includes('- [AC-4] 空：无数据不崩') &&
        String(g.content).includes('- [AC-2] 重复') &&
        String(g.content).includes('- [AC-3] 重复')
    )
  }

  if (name === 'restart-2') {
    const S = await bundleAsync(`export * from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n`, 'store')
    S.ensureLoaded()
    const c = S.getCard('c-upd')
    assert('① 第一次重启后 acceptance 仍在（4 条）', c && Array.isArray(c.acceptance) && c.acceptance.length === 4, JSON.stringify(c && c.acceptance))
    assert('② 第一次重启后老卡仍没有该键', !('acceptance' in S.getCard('c-old')))
    S.persist()
    assert('① persist 后盘上仍有 acceptance（4 条）', Array.isArray(cardOnDisk('c-upd').acceptance) && cardOnDisk('c-upd').acceptance.length === 4, JSON.stringify(cardOnDisk('c-upd').acceptance))
  }

  if (name === 'restart-3') {
    const S = await bundleAsync(`export * from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n`, 'store')
    S.ensureLoaded()
    const c = S.getCard('c-upd')
    assert('① 第二次重启后 acceptance 仍在（白名单没漏加，4 条）', c && Array.isArray(c.acceptance) && c.acceptance.length === 4, JSON.stringify(c && c.acceptance))
    assert('② 第二次重启后老卡仍没有该键', !('acceptance' in S.getCard('c-old')))
  }

  if (name === 'clear') {
    const T = await bundleAsync(
      `export * from ${JSON.stringify(path.join(SVC, 'tools.ts'))}\n` + `export * from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n`,
      'tools'
    )
    T.ensureLoaded()
    const tg = (id) => {
      const c = T.getCard(id)
      return { cardId: id, projectId: c.projectId || 'p1', cardType: c.cardType || 'item', parentId: c.parentId || null, revision: typeof c.revision === 'number' ? c.revision : 0 }
    }
    const ctx = { sessionId: 'sess-acc', personaId: 'qa', signal: undefined }
    const r = await T.executeTool('board_update', { cardId: 'c-upd', target: tg('c-upd'), acceptance: null }, ctx)
    assert('③ 传 null → 清空（删键）', !r.isError && !('acceptance' in cardOnDisk('c-upd')), JSON.stringify(cardOnDisk('c-upd').acceptance))
    const g = await T.executeTool('board_get', { cardId: 'c-upd' }, ctx)
    assert('④ 清空后 board_get 不再出「## 验收标准」段', !String(g.content).includes('## 验收标准'))
    const r2 = await T.executeTool('board_update', { cardId: 'c-upd', target: tg('c-upd'), acceptance: ['只留一条'] }, ctx)
    const r3 = await T.executeTool('board_update', { cardId: 'c-upd', target: tg('c-upd'), acceptance: [] }, ctx)
    assert('③ 传空数组也清空', !r2.isError && !r3.isError && !('acceptance' in cardOnDisk('c-upd')), JSON.stringify(cardOnDisk('c-upd').acceptance))
  }

  console.log(`  〔${name}〕PASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}

function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-acc-'))
  const home = path.join(ROOT, 'home')
  fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
        cards: [
          card('c-old', 1),
          card('c-empty', 2, { acceptance: [] }),
          card('c-upd', 3)
        ]
      },
      null,
      2
    )
  )
  const plan = ['restart-1', 'restart-2', 'restart-3', 'clear']
  let bad = 0
  for (const name of plan) {
    try {
      const out = execFileSync(process.execPath, [__filename, '--child', name, ...(BREAK ? [`--break=${BREAK}`] : [])], {
        env: { ...process.env, DEVA_HOME: home, TEST_HOME: home, TEST_APPDATA: path.join(ROOT, 'app'), TEST_TMP: ROOT },
        encoding: 'utf8',
        stdio: 'pipe'
      })
      process.stdout.write(out)
    } catch (e) {
      bad++
      process.stdout.write(String(e.stdout ?? ''))
      process.stdout.write(String(e.stderr ?? '').split('\n').slice(0, 8).join('\n') + '\n')
    }
  }
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：${bad ? 'FAIL' : 'PASS'}（${bad} 个场景失败）`)
  process.exit(bad ? 1 : 0)
}

if (CHILD) runChild(CHILD)
else main()

#!/usr/bin/env node
/**
 * 判据：#132 调研门「任务批次」粒度 · 生产接线（taskId 取自会话认领的看板卡）。
 *
 * 锁这些事（都不靠改 quality-guard 的内部，而是走**生产形状**：board-store 的认领 → 取 taskId → checkWriteGate）：
 *   ① 会话认领卡 A → 首次写被拦（出确认卡）；同卡换 turnId 跨轮放行；
 *   ② 认领/切换到卡 B（`claimedCardIdForSession` 变 B）→ 再写又被拦（换任务重新过门）；
 *   ③ 认领卡（`claimCardByHuman` → `startNewTask`）会清掉本任务放行状态：同一张卡重认领后再写又被拦
 *      （这条专门盯 `startNewTask` 的接线，不是 taskId 变化——同卡 taskId 不变仍要重置）；
 *   ④ 无认领卡：`claimedCardIdForSession` 为 undefined → taskId 回落 `sess:<sessionId>`，同会话跨轮放行；
 *      新建会话（新 sessionId）又拦。
 *
 * 反向注入（`--break=no-task-reset`）：把 quality-guard 的 `st.taskId !== tid` 判断掐掉（永不按任务重置）
 *   → 判据 ② 与 ③ 必红（换卡/重认领都不再拦），证明「重新拦」确实由 taskId/startNewTask 驱动、非假绿。
 *
 * 用法：`node .deva/qa/check-guard-task-batch.cjs [--break=no-task-reset]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'guard-task-batch')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`  PASS ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`)
  } else {
    fails.push(name)
    console.log(`  FAIL ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`)
  }
}

const PROJECT = 'p-qa'
const CREATOR = { id: 'user', name: '用户' }
const HUMAN = { kind: 'human', id: 'user', name: '用户' }

function card(id, seq, title) {
  return {
    id,
    seq,
    title,
    kind: 'req',
    cardType: 'item',
    column: 'clarify',
    draft: false,
    dragged: false,
    createdAt: 1,
    updatedAt: 1,
    projectId: PROJECT,
    creator: CREATOR,
    claims: []
  }
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, `entry-${process.pid}.ts`)
  const J = (p) => JSON.stringify(path.join(SVC, p))
  fs.writeFileSync(
    entry,
    [
      `export { claimedCardIdForSession, touchClaim, getCard, listCards } from ${J('board-store.ts')}`,
      `export { claimCardByHuman } from ${J('board-claim.ts')}`,
      `export { checkWriteGate } from ${J('quality-guard.ts')}`,
      ''
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /quality-guard\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK !== 'no-task-reset') throw new Error('未知 QA_BREAK=' + BREAK)
          const from = '  if (st.taskId !== tid) {\n'
          if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
          src = src.replace(from, '  if (false && st.taskId !== tid) {\n')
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
  m._compile(r.outputFiles[0].text, path.join(DIST, 'bundle.cjs'))
  return m.exports
}

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-task-batch-'))
  const cards = [card('cardA', 1, '卡 A'), card('cardB', 2, '卡 B'), card('cardC', 3, '卡 C')]
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({ version: 1, lastSeq: 3, projects: [{ id: PROJECT, name: 'QA', root: null }], cards }, null, 2)
  )
  process.env.DEVA_HOME = home
  process.env.TEST_HOME = home
  process.env.TEST_APPDATA = path.join(home, 'app')
  process.env.TEST_TMP = home
  /* #130：本判据锁的是写门「manual 档」的任务批次粒度语义；默认 approval 现在是 assisted（信任分放行，
     小改会直接过），这里显式钉成 manual，才能继续验证「首写被拦 / 换任务再拦」。**在 buildBundle 之前**
     写盘，确保 config 首次载入就读到它（bundle 里的 config 是进程内惰性单例缓存）。 */
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ antiHandroll: { level: 'standard', approval: 'manual' } })
  )

  const api = await buildBundle()
  const ws = path.join(home, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  let asked = []
  let reply = ['本次豁免']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  /* 与生产一致：taskId 由 claimedCardIdForSession(sessionId) 现取，写的是非界面路径（不触发基线对照）。 */
  const gate = (sessionId, turnId, extra = {}) =>
    api.checkWriteGate({
      sessionId,
      turnId,
      taskId: api.claimedCardIdForSession(sessionId),
      toolName: 'write_file',
      args: { path: 'apps/desktop/src/main/services/x.ts', content: 'x' },
      workspaceRoot: ws,
      baseDir: ws,
      ask,
      ...extra
    })

  /* ── ① 有卡：首次拦、同卡跨轮放行 ── */
  api.touchClaim(api.getCard('cardA'), 's1', 'general', 'qa')
  ok(api.claimedCardIdForSession('s1') === 'cardA', '① 认领卡 A 后 claimedCardIdForSession=cardA', api.claimedCardIdForSession('s1'))

  asked = []
  let r = await gate('s1', 't1')
  ok(asked.length === 1 && r && r.isError === true, '① 卡 A 首次写被拦（出确认卡）', { asked: asked.length, summary: r && r.summary })

  asked = []
  r = await gate('s1', 't2')
  ok(r === null && asked.length === 0, '① 同卡换 turnId（t1→t2）跨轮放行', { r, asked: asked.length })

  /* ── ② 换卡 → 重新拦 ── */
  api.touchClaim(api.getCard('cardB'), 's1', 'general', 'qa')
  ok(api.claimedCardIdForSession('s1') === 'cardB', '② 切换到卡 B 后 claimedCardIdForSession=cardB', api.claimedCardIdForSession('s1'))

  asked = []
  r = await gate('s1', 't3')
  ok(asked.length === 1 && r && r.isError === true, '② 换卡 B 后再写又被拦（换任务重新过门）', { asked: asked.length, summary: r && r.summary })

  /* ── ③ 重认领同一张卡（startNewTask）→ 又被拦（同 taskId 也要复位） ── */
  api.touchClaim(api.getCard('cardC'), 's2', 'general', 'qa')
  asked = []
  r = await gate('s2', 'u1')
  ok(asked.length === 1 && r && r.isError === true, '③ 卡 C 首次写被拦', { asked: asked.length })
  asked = []
  r = await gate('s2', 'u2')
  ok(r === null && asked.length === 0, '③ 卡 C 同任务跨轮放行', { r, asked: asked.length })
  const claimed = api.claimCardByHuman('cardC', 's2', 'QA 会话', HUMAN)
  ok(claimed && claimed.ok === true, '③ claimCardByHuman 成功（内部调 startNewTask）', claimed && claimed.ok)
  asked = []
  r = await gate('s2', 'u3')
  ok(asked.length === 1 && r && r.isError === true, '③ 重认领同一张卡后再写又被拦（startNewTask 生效，同 taskId 也复位）', { asked: asked.length, summary: r && r.summary })

  /* ── ④ 无认领卡：同会话跨轮放行；新会话重置 ── */
  ok(api.claimedCardIdForSession('s3') === undefined, '④ 未认领任何卡的会话 claimedCardIdForSession=undefined')

  asked = []
  r = await gate('s3', 'x1')
  ok(asked.length === 1 && r && r.isError === true, '④ 无卡会话首次写被拦（taskId 回落 sess:<id>）', { asked: asked.length })

  asked = []
  r = await gate('s3', 'x2')
  ok(r === null && asked.length === 0, '④ 无卡同会话跨轮放行', { r, asked: asked.length })

  asked = []
  r = await gate('s4', 'y1')
  ok(asked.length === 1 && r && r.isError === true, '④ 新建会话（新 sessionId）又拦（无卡时新会话=新任务）', { asked: asked.length })

  try {
    fs.rmSync(home, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：${fails.length ? 'FAIL' : 'PASS'}（PASS ${pass} / FAIL ${fails.length}）`)
  process.exit(fails.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * 判据：#100 护栏档位读取（`main/services/quality-guard.ts` 的 `readGuardLevel` / `gateOpts`）与遥测空实现。
 *
 * 锁这些事：
 *   1. `config.json` 没有 `antiHandroll` → 默认 `off`（2026-12-27 用户拍板：缺省不拦，要开自己在设置页选）；
 *   2. 三档合法值原样返回：`off` / `standard` / `strict`；显式存过的 `standard` / `strict` 照旧生效；
 *   3. 非法值（拼错 / 非字符串 / 段不是对象 / 大写）→ 回落 `off`（与缺省同一条规则：没明确选过就不拦）；
 *   4. `config.json` 不是合法 JSON（读配置失败）→ 回落 `off`；
 *   5. `gateOpts()`：缺省与 `off` 档 `requireAcceptance: false`、`requireFailFirst: false`，`standard` / `strict` 全为 `true`；
 *   7. #130 `readApprovalMode()`：缺失 / 非法 / 读失败一律回落 `assisted`（**不得回落 off**）；四档合法值原样；
 *   8. §9 遥测：`recordGuardEvent()` 是空实现，任意入参不抛错、不落盘；
 *   9. 缺省 `off` 真不拦（实测两个门，不只断默认值）：无 config.json 时 `checkWriteGate` 不问简报、
 *      改界面路径的写也不问基线、`checkApprovalGate` 不弹确认卡，都直接放行；
 *  10. 缺省 `off` 下结项门也不拦「先失败后通过」：`closeoutItemGaps(card, gateOpts())` 不出 `fail-first` 缺口，
 *      显式 `standard` 下同一张卡出这条缺口（且两个调用方 board-card / tools 真的把 `gateOpts()` 传进去了）。
 *
 * 反向注入（`--break=`）：
 *   - `default-to-standard`：`readGuardLevel` 的缺省回落改回 `standard` → 判据 1 必红；
 *   - `off-still-gates`：`gateOpts()` 恒 `requireAcceptance: true` → 判据 5 必红；
 *   - `approval-to-off`：`readApprovalMode()` 回落值改成 `off` → 判据 7 必红；
 *   - `off-still-blocking`：`gatePreamble` 不再看 level → 判据 9 必红（缺省 off 也会拦写）；
 *   - `gateopts-always-on`：`gateOpts()` 的 `requireFailFirst` 恒 true → 判据 10 必红。
 *
 * 用法：`node .deva/qa/check-guard-level.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-level')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-level-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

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

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export { readGuardLevel, gateOpts, recordGuardEvent, readApprovalMode, readModelTrust, checkWriteGate, checkApprovalGate } from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n` +
      `export { closeoutItemGaps } from ${JSON.stringify(path.join(REPO, 'apps', 'desktop', 'src', 'shared', 'board-gates'))}\n` +
      `export { reloadConfigFromDisk } from ${JSON.stringify(path.join(SVC, 'config'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /quality-guard\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'default-to-standard') {
            const i = src.indexOf('export function readGuardLevel')
            const j = src.indexOf('\n}', i)
            const fn = src.slice(i, j)
            if (!fn.includes("return 'off'")) throw new Error('QA_BREAK 锚点变了：readGuardLevel 里找不到 return off')
            src = src.slice(0, i) + fn.replace("return 'off'", "return 'standard'") + src.slice(j)
          } else if (BREAK === 'off-still-gates') {
            must('  return { requireAcceptance: on, requireFailFirst: on }', '  return { requireAcceptance: true, requireFailFirst: on }')
          } else if (BREAK === 'approval-to-off') {
            const i = src.indexOf('export function readApprovalMode')
            const j = src.indexOf('\n}', i)
            const fn = src.slice(i, j)
            if (!fn.includes("return 'assisted'")) throw new Error('QA_BREAK 锚点变了：readApprovalMode 里找不到 return assisted')
            src = src.slice(0, i) + fn.replace(/return 'assisted'/g, "return 'off'") + src.slice(j)
          } else if (BREAK === 'off-still-blocking') {
            must("  if (readGuardLevel() === 'off') return null\n", '')
          } else if (BREAK === 'gateopts-always-on') {
            must('  return { requireAcceptance: on, requireFailFirst: on }', '  return { requireAcceptance: on, requireFailFirst: true }')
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
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

const cfgPath = () => path.join(process.env.DEVA_HOME, 'config.json')
const writeCfg = (text) => fs.writeFileSync(cfgPath(), text)

async function main() {
  const M = await load()

  /* 1. 没有配置文件（缺省）→ off */
  yes('① 无 config.json → off（缺省不拦）', M.readGuardLevel() === 'off', M.readGuardLevel())

  /* 2. 三档合法值（含显式存过的老配置照旧生效） */
  for (const lv of ['off', 'standard', 'strict']) {
    writeCfg(JSON.stringify({ antiHandroll: { level: lv } }))
    M.reloadConfigFromDisk()
    yes(`② level=${lv} 原样返回`, M.readGuardLevel() === lv, M.readGuardLevel())
  }

  /* 3. 非法值：与缺省同一条规则，回落 off（用户没明确选过就不拦） */
  writeCfg(JSON.stringify({ antiHandroll: { level: 'offf' } }))
  M.reloadConfigFromDisk()
  yes('③ 拼错的 level → 回落 off', M.readGuardLevel() === 'off', M.readGuardLevel())
  writeCfg(JSON.stringify({ antiHandroll: { level: 3 } }))
  M.reloadConfigFromDisk()
  yes('③ 非字符串 level → 回落 off', M.readGuardLevel() === 'off', M.readGuardLevel())
  writeCfg(JSON.stringify({ antiHandroll: 'strict' }))
  M.reloadConfigFromDisk()
  yes('③ antiHandroll 不是对象 → 回落 off', M.readGuardLevel() === 'off', M.readGuardLevel())
  writeCfg(JSON.stringify({ antiHandroll: { level: 'OFF' } }))
  M.reloadConfigFromDisk()
  yes('③ 大写 OFF → 回落 off（只认小写枚举）', M.readGuardLevel() === 'off', M.readGuardLevel())

  /* 4. 读配置失败 */
  writeCfg('{ this is not json')
  try {
    M.reloadConfigFromDisk()
  } catch {
    /* 读失败允许抛错，只要 readGuardLevel 不抛、回落 off */
  }
  let lvAfterBad = null
  try {
    lvAfterBad = M.readGuardLevel()
  } catch (e) {
    lvAfterBad = 'THREW:' + e.message
  }
  yes('④ config.json 不是合法 JSON → 回落 off 且不抛', lvAfterBad === 'off', lvAfterBad)

  /* 5. gateOpts：缺省（= off）与 off 不要求验收；显式 standard / strict 要 */
  fs.rmSync(cfgPath(), { force: true })
  M.reloadConfigFromDisk()
  yes('⑤ 缺省（无 config.json）→ requireAcceptance: false', M.gateOpts().requireAcceptance === false, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'standard' } }))
  M.reloadConfigFromDisk()
  yes('⑤ standard → requireAcceptance: true', M.gateOpts().requireAcceptance === true, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'strict' } }))
  M.reloadConfigFromDisk()
  yes('⑤ strict → requireAcceptance: true', M.gateOpts().requireAcceptance === true, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'off' } }))
  M.reloadConfigFromDisk()
  yes('⑤ off → requireAcceptance: false', M.gateOpts().requireAcceptance === false, JSON.stringify(M.gateOpts()))
  /* 结项「先失败后通过」那条也跟着档位走：缺省（= off）不要求，显式 standard / strict 才要求 */
  fs.rmSync(cfgPath(), { force: true })
  M.reloadConfigFromDisk()
  yes('⑤ 缺省（无 config.json）→ requireFailFirst: false', M.gateOpts().requireFailFirst === false, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'standard' } }))
  M.reloadConfigFromDisk()
  yes('⑤ standard → requireFailFirst: true', M.gateOpts().requireFailFirst === true, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'strict' } }))
  M.reloadConfigFromDisk()
  yes('⑤ strict → requireFailFirst: true', M.gateOpts().requireFailFirst === true, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'off' } }))
  M.reloadConfigFromDisk()
  yes('⑤ off → requireFailFirst: false', M.gateOpts().requireFailFirst === false, JSON.stringify(M.gateOpts()))

  /* 7. #130 readApprovalMode：缺失 / 非法 / 读失败一律回落 assisted，不得回落 off */
  fs.rmSync(cfgPath())
  M.reloadConfigFromDisk()
  yes('⑦ 无 config.json → approval 回落 assisted', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  for (const ap of ['manual', 'assisted', 'auto', 'off']) {
    writeCfg(JSON.stringify({ antiHandroll: { approval: ap } }))
    M.reloadConfigFromDisk()
    yes(`⑦ approval=${ap} 原样返回`, M.readApprovalMode() === ap, M.readApprovalMode())
  }
  writeCfg(JSON.stringify({ antiHandroll: { approval: 'offf' } }))
  M.reloadConfigFromDisk()
  yes('⑦ 拼错的 approval → 回落 assisted（不降成 off）', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  writeCfg(JSON.stringify({ antiHandroll: { approval: 3 } }))
  M.reloadConfigFromDisk()
  yes('⑦ 非字符串 approval → 回落 assisted', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  writeCfg(JSON.stringify({ antiHandroll: 'assisted' }))
  M.reloadConfigFromDisk()
  yes('⑦ antiHandroll 不是对象 → approval 回落 assisted', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  writeCfg('{ this is not json')
  try {
    M.reloadConfigFromDisk()
  } catch {
    /* 读失败允许抛错，只要 readApprovalMode 不抛、回落 assisted */
  }
  let apAfterBad = null
  try {
    apAfterBad = M.readApprovalMode()
  } catch (e) {
    apAfterBad = 'THREW:' + e.message
  }
  yes('⑦ config.json 不是合法 JSON → approval 回落 assisted 且不抛', apAfterBad === 'assisted', apAfterBad)

  /* 6. 遥测空实现 */
  let threw = ''
  try {
    const out = M.recordGuardEvent({ at: Date.now(), sessionId: 's', turnId: 't', kind: 'plan-reject', detail: 'x' })
    if (out !== undefined) threw = 'returned ' + String(out)
  } catch (e) {
    threw = e.message
  }
  yes('⑥ recordGuardEvent() 空实现：不抛错、返回 undefined', threw === '', threw)
  const files = fs.readdirSync(path.join(process.env.DEVA_HOME, 'data'))
  yes('⑥ 遥测不落盘（data/ 下只有 chats）', JSON.stringify(files) === JSON.stringify(['chats']), JSON.stringify(files))

  /* 9. 缺省 off 真不拦（实测两个门）——同时给同调用的 standard 对照，证明上面不是「门根本不工作」的空断言 */
  fs.rmSync(cfgPath(), { force: true })
  M.reloadConfigFromDisk()
  const ws = path.join(ROOT, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  let askedW = 0
  const callWrite = (sessionId) =>
    M.checkWriteGate({
      sessionId,
      turnId: 't1',
      toolName: 'write_file',
      args: { path: 'src/a.ts', content: 'x' },
      workspaceRoot: ws,
      baseDir: ws,
      ask: async () => {
        askedW++
        return ['本次豁免']
      }
    })
  let askedC = 0
  const callCommit = (sessionId) =>
    M.checkApprovalGate({
      sessionId,
      turnId: 't1',
      toolName: 'run_command',
      args: { command: 'git commit -m x' },
      history: [],
      interactive: true,
      depth: 0,
      ask: async () => {
        askedC++
        return 'approve'
      }
    })
  const wOff = await callWrite('s-off')
  yes('⑨ 缺省 off：写文件前不问简报、直接放行（checkWriteGate → null）', wOff === null && askedW === 0, JSON.stringify({ wOff, askedW }))
  const cOff = await callCommit('s-off')
  yes('⑨ 缺省 off：git commit 前不弹确认卡（checkApprovalGate → null）', cOff === null && askedC === 0, JSON.stringify({ cOff, askedC }))

  /* 9b 只配了 approval=manual、没写 level（老用户手写配置 / 默认值缺失）→ level 仍回落 off，两个门还是不拦。
     这条更硬：approval=manual 本来是「每道门都要手动确认」，门拦不拦只能归因于 level=off。 */
  writeCfg(JSON.stringify({ antiHandroll: { approval: 'manual' } }))
  M.reloadConfigFromDisk()
  yes('⑨ 只写 approval=manual 不写 level → level 仍回落 off', M.readGuardLevel() === 'off', M.readGuardLevel())
  askedW = 0
  askedC = 0
  const wNoLevel = await callWrite('s-nolevel')
  yes('⑨ 没写 level（approval=manual）→ 写门不拦（不问）', wNoLevel === null && askedW === 0, JSON.stringify({ wNoLevel, askedW }))
  const cNoLevel = await callCommit('s-nolevel')
  yes('⑨ 没写 level（approval=manual）→ 提交门不拦（不问）', cNoLevel === null && askedC === 0, JSON.stringify({ cNoLevel, askedC }))

  /* 9c 对照：同一调用在显式 standard 下确实会拦（缺了这份对照，⑨ 的「放行」可能是空断言） */
  writeCfg(JSON.stringify({ antiHandroll: { level: 'standard', approval: 'manual' } }))
  M.reloadConfigFromDisk()
  askedW = 0
  const wStd = await callWrite('s-std')
  yes('⑨ 对照：standard 下同一写调用会拦（出确认卡 1 次、回执非 null）', askedW === 1 && wStd !== null, JSON.stringify({ askedW, wStd: !!wStd }))
  askedC = 0
  const cStd = await callCommit('s-std')
  yes('⑨ 对照：standard 下同一提交调用会拦（出确认卡 1 次、回执非 null）', askedC === 1 && cStd !== null, JSON.stringify({ askedC, cStd: !!cStd }))

  /* 9d 缺省 off 下「改界面必须带基线对照」也不拦：同一写门，目标换到界面目录（`renderer/...tsx`）。
     standard 下这道（基线对照）由 check-guard-baseline.cjs 覆盖，这里只证明 off 档它不出现。 */
  fs.rmSync(cfgPath(), { force: true })
  M.reloadConfigFromDisk()
  askedW = 0
  const wUi = await M.checkWriteGate({
    sessionId: 's-ui',
    turnId: 't1',
    toolName: 'edit_file',
    args: { path: 'apps/desktop/src/renderer/src/redesign/Foo.tsx', old_string: 'a', new_string: 'b' },
    workspaceRoot: ws,
    baseDir: ws,
    ask: async () => {
      askedW++
      return ['本次豁免']
    }
  })
  yes('⑨ 缺省 off：改界面路径的写也不问基线对照、直接放行', wUi === null && askedW === 0, JSON.stringify({ wUi, askedW }))

  /* 10. 结项门「先失败后通过」跟着档位走（不是只断 gateOpts 的字段，是拿真卡跑一遍判定） */
  const FRESH = Date.parse('2026-12-27T00:00:00+08:00') + 24 * 60 * 60 * 1000
  const closeoutCard = {
    id: 'c1',
    seq: 1,
    kind: 'req',
    cardType: 'item',
    column: 'building',
    draft: false,
    dragged: false,
    title: '一张卡',
    createdAt: FRESH,
    updatedAt: FRESH,
    enteredColumnAt: FRESH,
    projectId: 'p-ff',
    creator: { id: 'user', name: '用户' },
    decisions: [{ id: 'd1', conclusion: '取舍', status: 'confirmed', at: FRESH }],
    // 一次就 pass、从没红过 = 96% 的那种形态，#209 门会报 fail-first 缺口
    verifications: [{ id: 'v1', title: '验的东西', category: 'positive', result: 'pass', createdAt: FRESH }],
    commits: [{ id: 'k1', sha: 'abc1234', message: 'm', at: FRESH }],
    features: [{ id: 'f1', text: '做的事', status: 'done' }],
    milestones: [
      { id: 'm1', stage: 'build', title: '实现', at: FRESH },
      { id: 'm2', stage: 'cr', title: '代码审查', at: FRESH },
      { id: 'm3', stage: 'verify', title: '验收', detail: '通过', at: FRESH }
    ]
  }
  fs.rmSync(cfgPath(), { force: true })
  M.reloadConfigFromDisk()
  const gapsOff = M.closeoutItemGaps(closeoutCard, M.gateOpts()).map((g) => g.key)
  yes('⑩ 缺省 off：结项不出「先失败后通过」缺口', !gapsOff.includes('fail-first'), JSON.stringify(gapsOff))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'standard' } }))
  M.reloadConfigFromDisk()
  const gapsStd = M.closeoutItemGaps(closeoutCard, M.gateOpts()).map((g) => g.key)
  yes('⑩ 对照：standard 下同一张卡出「先失败后通过」缺口（证明确实是档位在起作用）', gapsStd.includes('fail-first'), JSON.stringify(gapsStd))
  /* 接线：两个结项入口（人拖结项 board-card / 会话提议结项 tools）必须把 gateOpts() 传进 closeoutGate，
     不传的话开关只在 shared 里摆着、开关根本没接上。 */
  const { stripComments } = require('./lib/strip-comments.cjs')
  const cardSrc = stripComments(fs.readFileSync(path.join(SVC, 'board-card.ts'), 'utf8'))
  const toolsSrc = stripComments(fs.readFileSync(path.join(SVC, 'tools.ts'), 'utf8'))
  yes(
    '⑩ 接线：board-card.ts 的 closeoutGate 收到 gateOpts()',
    cardSrc.includes('closeoutGate(c, cards, closeoutTestGap, gateOpts())')
  )
  yes(
    '⑩ 接线：tools.ts 的 closeoutGate 与 gapTail 的 closeoutItemGaps 都收到 gateOpts()',
    toolsSrc.includes('closeoutGate(fresh, cardsNow, closeoutTestGap, gateOpts())') &&
      toolsSrc.includes('closeoutItemGaps(card, gateOpts())')
  )

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：${fail ? 'FAIL' : 'PASS'}（PASS ${pass} / FAIL ${fail}）`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

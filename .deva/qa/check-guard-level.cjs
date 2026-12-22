#!/usr/bin/env node
/**
 * 判据：#100 护栏档位读取（`main/services/quality-guard.ts` 的 `readGuardLevel` / `gateOpts`）与遥测空实现。
 *
 * 锁这些事：
 *   1. `config.json` 没有 `antiHandroll` → 默认 `standard`；
 *   2. 三档合法值原样返回：`off` / `standard` / `strict`；
 *   3. 非法值（拼错 / 非字符串）→ 回落 `standard`（不能因为写错就悄悄降成 off）；
 *   4. `config.json` 不是合法 JSON（读配置失败）→ 回落 `standard`；
 *   5. `gateOpts()`：`off` 档 `requireAcceptance: false`，`standard` / `strict` 为 `true`；
 *   7. #130 `readApprovalMode()`：缺失 / 非法 / 读失败一律回落 `assisted`（**不得回落 off**）；四档合法值原样；
 *   8. §9 遥测：`recordGuardEvent()` 是空实现，任意入参不抛错、不落盘。
 *
 * 反向注入（`--break=`）：
 *   - `illegal-to-off`：非法值回落成 `off` → 判据 3 必红；
 *   - `off-still-gates`：`gateOpts()` 恒 `requireAcceptance: true` → 判据 5 必红；
 *   - `approval-to-off`：`readApprovalMode()` 回落值改成 `off` → 判据 7 必红。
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
    `export { readGuardLevel, gateOpts, recordGuardEvent, readApprovalMode, readModelTrust } from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n` +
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
          if (BREAK === 'illegal-to-off') {
            const i = src.indexOf('export function readGuardLevel')
            const j = src.indexOf('\n}', i)
            const fn = src.slice(i, j)
            if (!fn.includes("'standard'")) throw new Error('QA_BREAK 锚点变了：readGuardLevel 里找不到 standard')
            src = src.slice(0, i) + fn.replace(/'standard'/g, "'off'") + src.slice(j)
          } else if (BREAK === 'off-still-gates') {
            must("  return { requireAcceptance: readGuardLevel() !== 'off' }", '  return { requireAcceptance: true }')
          } else if (BREAK === 'approval-to-off') {
            const i = src.indexOf('export function readApprovalMode')
            const j = src.indexOf('\n}', i)
            const fn = src.slice(i, j)
            if (!fn.includes("return 'assisted'")) throw new Error('QA_BREAK 锚点变了：readApprovalMode 里找不到 return assisted')
            src = src.slice(0, i) + fn.replace(/return 'assisted'/g, "return 'off'") + src.slice(j)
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

  /* 1. 没有配置文件 */
  yes('① 无 config.json → standard', M.readGuardLevel() === 'standard', M.readGuardLevel())

  /* 2. 三档合法值 */
  for (const lv of ['off', 'standard', 'strict']) {
    writeCfg(JSON.stringify({ antiHandroll: { level: lv } }))
    M.reloadConfigFromDisk()
    yes(`② level=${lv} 原样返回`, M.readGuardLevel() === lv, M.readGuardLevel())
  }

  /* 3. 非法值 */
  writeCfg(JSON.stringify({ antiHandroll: { level: 'offf' } }))
  M.reloadConfigFromDisk()
  yes('③ 拼错的 level → 回落 standard（不降成 off）', M.readGuardLevel() === 'standard', M.readGuardLevel())
  writeCfg(JSON.stringify({ antiHandroll: { level: 3 } }))
  M.reloadConfigFromDisk()
  yes('③ 非字符串 level → 回落 standard', M.readGuardLevel() === 'standard', M.readGuardLevel())
  writeCfg(JSON.stringify({ antiHandroll: 'strict' }))
  M.reloadConfigFromDisk()
  yes('③ antiHandroll 不是对象 → 回落 standard', M.readGuardLevel() === 'standard', M.readGuardLevel())
  writeCfg(JSON.stringify({ antiHandroll: { level: 'OFF' } }))
  M.reloadConfigFromDisk()
  yes('③ 大写 OFF → 回落 standard（只认小写枚举）', M.readGuardLevel() === 'standard', M.readGuardLevel())

  /* 4. 读配置失败 */
  writeCfg('{ this is not json')
  try {
    M.reloadConfigFromDisk()
  } catch {
    /* 读失败允许抛错，只要 readGuardLevel 不抛、回落 standard */
  }
  let lvAfterBad = null
  try {
    lvAfterBad = M.readGuardLevel()
  } catch (e) {
    lvAfterBad = 'THREW:' + e.message
  }
  yes('④ config.json 不是合法 JSON → 回落 standard 且不抛', lvAfterBad === 'standard', lvAfterBad)

  /* 5. gateOpts */
  writeCfg(JSON.stringify({ antiHandroll: { level: 'standard' } }))
  M.reloadConfigFromDisk()
  yes('⑤ standard → requireAcceptance: true', M.gateOpts().requireAcceptance === true, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'strict' } }))
  M.reloadConfigFromDisk()
  yes('⑤ strict → requireAcceptance: true', M.gateOpts().requireAcceptance === true, JSON.stringify(M.gateOpts()))
  writeCfg(JSON.stringify({ antiHandroll: { level: 'off' } }))
  M.reloadConfigFromDisk()
  yes('⑤ off → requireAcceptance: false', M.gateOpts().requireAcceptance === false, JSON.stringify(M.gateOpts()))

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

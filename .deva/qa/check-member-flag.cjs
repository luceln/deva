#!/usr/bin/env node
/**
 * `member: false` 判据：四个成员管理工具「成员会话不给、主对话给」双向断言。
 *
 * ## 断言什么
 *
 * 1. `MEMBER_EXCLUDED`（由 `member === false` 派生）**含** create_member / member_send /
 *    member_stop / member_status —— 成员会话的工具表按它过滤，所以成员表**不含**这四个。
 * 2. `mainTurnMemberTools()`（主对话的成员工具）**仍含**这四个 —— 别标过头把主对话也干掉。
 *
 * ## 为什么双向
 *
 * 只断言「成员表不含」会被「这四个根本没注册过」假绿（两边都不含也 PASS）。必须同时断言
 * 「主对话仍含」，才能证明是**定向剔除**而不是**整个工具都没了**。
 *
 * 用 esbuild 打包 tool-catalog / chat-prompts（electron 用桩），直接读导出的集合与工具表，
 * 不需要起 Electron。
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SRC_MAIN = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

function bundle(entryRel, outName) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'memberflag')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `${outName}-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${outName}-${process.pid}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, entryRel))}\n`)
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB }
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const FOUR = ['create_member', 'member_send', 'member_stop', 'member_status']

function run() {
  const cat = bundle('tool-catalog', 'tool-catalog')
  const prompts = bundle('chat-prompts', 'chat-prompts')

  const MEMBER_EXCLUDED = cat.MEMBER_EXCLUDED
  eq('1 MEMBER_EXCLUDED 是集合', MEMBER_EXCLUDED instanceof Set, true)

  /* ── 方向 A：成员表不含（MEMBER_EXCLUDED 含这四个）── */
  for (const name of FOUR) {
    eq(`A MEMBER_EXCLUDED 含 ${name}（→ 成员表剔除它）`, MEMBER_EXCLUDED.has(name), true)
  }

  /* ── 方向 B：主对话表仍含（mainTurnMemberTools 含这四个）── */
  const mainNames = new Set(prompts.mainTurnMemberTools().map((t) => t.name))
  for (const name of FOUR) {
    eq(`B 主对话工具表含 ${name}`, mainNames.has(name), true)
  }

  /* ── 补充：成员表（模拟过滤后的结果）确实不含这四个，且里面还有别的有用工具（非空）── */
  // 主对话完整工具表可用 prompts 里的主工具；这里只演示「成员过滤」的推理：
  // 成员表 = 全表去掉 MEMBER_EXCLUDED。用 tool-catalog 的过滤语义直接断言这四个都被剔除。
  const stillMemberSafe = ['read_file', 'write_file', 'run_command']
  for (const name of stillMemberSafe) {
    eq(`C ${name} 不在 MEMBER_EXCLUDED（成员仍可用）`, MEMBER_EXCLUDED.has(name), false)
  }
}

run()
console.log(`\n  PASS=${pass} FAIL=${fail}`)
process.exit(fail > 0 ? 1 : 0)

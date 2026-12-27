#!/usr/bin/env node
/**
 * 测试前置的工具描述（#209）—— 判据。
 *
 * ## 为什么要有
 *
 * 门只管「结项时有没有先失败的记录」，**怎么写出这条记录**只能靠工具描述教：
 * 实测 712 条验收记录里只有 31 条（4.4%）曾经失败过，说明描述里没有一条告诉模型
 * 「先记 fail 再记 pass」。同理 `acceptance` 三处描述若不写三自检 + 指认验证方式，
 * 验收标准就还是「能写完就算」；`testCommand` 现状 210 张卡 0 张配过 = 死功能。
 *
 * 本判据读的是**打包后的真实工具表**（`toolSpecs`），不是源码文本：
 * 描述是在 `tools.ts` 里拼出来的，断源码字符串会被注释与常量绕过去。
 *
 * ## 断言
 *
 *  D1  board_verify 描述写明「先记 fail（可用 --break 反向注入）→ 实现后同 title 记 pass」
 *  D2  board_verify 描述写明「同一用例重跑，旧结论自动进 history」
 *  D3  board_update 描述正文含三自检 + 指认验证方式
 *  D4  board_update 的 acceptance 参数描述含三自检 + 指认验证方式
 *  D5  knowledge_brief 的 acceptance 回填描述含三自检 + 指认验证方式
 *  D6  三处口径一致（同一句三自检原文，一字不差）
 *  D7  board_set_test_command 描述写明「有行为类验收标准的卡配 testCommand 指向本次判据或 npm 脚本」
 *  D8  board_set_test_command 原有要点没被挤掉（仍是「退出码 0 / 超时 / 命令或 HEAD 变了过期」那一套）
 *
 * ## 反向注入
 *
 *   `--break=no-selftest`       把三自检那句从 tools.ts 删掉 → D3 / D4 / D5 / D6 变红
 *   `--break=no-fail-first-rule` 把 board_verify 的「测试前置」那段删掉 → D1 变红
 *
 * 用法：`node .deva/qa/check-board-testfirst-desc.cjs`（退出码 0 = 全过）
 */
'use strict'
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'board-testfirst-desc')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fails.push(name)
    console.log(`FAIL  ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail).slice(0, 300) : ''}`)
  }
}

function mustReplace(src, from, to, label) {
  const lf = (s) => s.replace(/\r\n/g, '\n')
  if (!lf(src).includes(lf(from))) throw new Error(`--break=${BREAK} 的锚点已不在源码里（${label}）`)
  return lf(src).replace(lf(from), lf(to))
}

function breakPatch(src) {
  if (BREAK === 'no-selftest') {
    return mustReplace(src, '**每条验收都要过三自检**', '', '三自检那句')
  }
  if (BREAK === 'no-fail-first-rule') {
    return mustReplace(src, '**测试前置（#209）：先记 fail，再记 pass**', '', 'board_verify 的测试前置那段')
  }
  throw new Error(`未知的 --break：${BREAK}`)
}

async function buildBundle() {
  const esbuildMod = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(entry, `export { toolSpecs } from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n`)
  const stubPath = path.join(DIST, 'chat-store-stub.ts')
  if (!fs.existsSync(stubPath)) fs.writeFileSync(stubPath, 'export function getSession(): any { return null }\n')
  const plugins = [
    {
      name: 'stub-chat-store',
      setup(b) {
        b.onResolve({ filter: /^\.\/chat-store$/ }, (args) => {
          if (/board-(store|merge)\.ts$/.test(args.importer)) return { path: stubPath }
          return null
        })
      }
    }
  ]
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]services[\\/]tools\.ts$/ }, (a) => {
          const src = breakPatch(fs.readFileSync(a.path, 'utf8'))
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const out = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  await esbuildMod.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  return out
}

/** 一条描述的「三自检 + 指认验证方式」原文（判据自己拼，不从源码抄）。 */
function hasSelfCheck(text) {
  return (
    /三自检/.test(text) &&
    /能写成一条断言/.test(text) &&
    /两个人读结论一致/.test(text) &&
    /能自动或规则判定/.test(text) &&
    /验证：判据文件名 或 命令/.test(text)
  )
}

async function main() {
  const { toolSpecs } = require(await buildBundle())
  const spec = (name) => toolSpecs.find((t) => t.name === name)
  const propDesc = (name, prop) => {
    const s = spec(name)
    const p = s && s.inputSchema && s.inputSchema.properties && s.inputSchema.properties[prop]
    return (p && typeof p.description === 'string' && p.description) || ''
  }

  const verify = spec('board_verify')
  const verifyDesc = (verify && verify.description) || ''
  ok(
    /测试前置/.test(verifyDesc) && /fail/.test(verifyDesc) && /pass/.test(verifyDesc) && /--break/.test(verifyDesc),
    'D1 board_verify 描述写明先记 fail（可用 --break 反向注入）→ 实现后记 pass',
    verifyDesc.slice(0, 200)
  )
  ok(
    /重跑/.test(verifyDesc) && /history/.test(verifyDesc),
    'D2 board_verify 描述写明同一用例重跑时旧结论自动进 history',
    ''
  )

  const updateDesc = (spec('board_update') && spec('board_update').description) || ''
  const updateAcc = propDesc('board_update', 'acceptance')
  const briefAcc = propDesc('knowledge_brief', 'acceptance')

  ok(hasSelfCheck(updateDesc), 'D3 board_update 描述正文含三自检 + 指认验证方式', updateDesc.slice(0, 200))
  ok(hasSelfCheck(updateAcc), 'D4 board_update 的 acceptance 参数描述含三自检 + 指认验证方式', updateAcc.slice(0, 200))
  ok(hasSelfCheck(briefAcc), 'D5 knowledge_brief 的 acceptance 回填描述含三自检 + 指认验证方式', briefAcc.slice(0, 200))

  /* D6 同口径：三处都得含**同一句**三自检原文（从 board_update 正文里切出这句，看另两处有没有原样一段）。 */
  const m = updateDesc.match(/[^\n。]*三自检[^\n]*?验证：判据文件名 或 命令[^\n]*/)
  const rule = m ? m[0].trim() : ''
  ok(
    !!rule && updateAcc.includes(rule) && briefAcc.includes(rule),
    'D6 三处口径一致（同一句三自检原文，一字不差）',
    rule
  )

  const testCmd = (spec('board_set_test_command') && spec('board_set_test_command').description) || ''
  ok(
    /有行为类验收标准的卡/.test(testCmd) && /本次判据/.test(testCmd) && /npm 脚本/.test(testCmd),
    'D7 board_set_test_command 描述写明「有行为类验收标准的卡配 testCommand 指向本次判据或 npm 脚本」',
    testCmd.slice(0, 200)
  )
  ok(
    /退出码 0/.test(testCmd) && /超时/.test(testCmd) && /HEAD 变了/.test(testCmd),
    'D8 board_set_test_command 原有要点没被挤掉（退出码 0 / 超时 / 命令或 HEAD 变了过期）',
    ''
  )

  console.log('')
  console.log(`${pass} PASS / ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    console.log('失败项：' + fails.join('；'))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

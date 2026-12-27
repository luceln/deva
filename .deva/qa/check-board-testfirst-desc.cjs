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
 *  D1  board_verify 描述写明「先记 fail（写测试跑出红，或先把实现改坏跑到红）→ 实现后同 title 记 pass」
 *  D2  board_verify 描述写明「同一用例重跑，旧结论自动进 history」
 *  D3  board_update 描述正文含三自检 + 指认验证方式
 *  D4  board_update 的 acceptance 参数描述含三自检 + 指认验证方式
 *  D5  knowledge_brief 的 acceptance 回填描述含三自检 + 指认验证方式
 *  D6  三处口径一致（同一句三自检原文，一字不差）
 *  D7  board_set_test_command 描述写明「有行为类验收标准的卡配 testCommand 指向本次判据或 npm 脚本」
 *  D8  board_set_test_command 原有要点没被挤掉（仍是「退出码 0 / 超时 / 命令或 HEAD 变了过期」那一套）
 *  D9  这几段描述里不带本仓专有串（`.deva/qa`、`--break`、`check-x.cjs`）——文案要对所有用户的项目成立
 *
 * ## 反向注入（`--break` 必须精确打红 BREAK_WANT 里列的那几条）
 *
 *   `--break=no-selftest`        删掉三自检那句 → D3 / D4 / D5 / D6 变红
 *   `--break=no-fail-first-rule` 删掉 board_verify 的「测试前置」那段 → D1 变红
 *   `--break=leak-deva-qa`       把验收示例换回本仓路径 → D9 变红
 *
 * 注入锚点的**位置会跟着重构挪**：`ACCEPTANCE_RULE`（三自检那句）已从 `tools.ts` 挪到
 * `shared/board-gates.ts` 并导出，`tools.ts` 改为引用它。所以 `no-selftest` 的过滤器必须同时
 * 覆盖两个文件——只写 `tools.ts` 的话锚点找不到，注入会抛错；而抛错与「断言变色」都是非 0 退出，
 * 只看退出码分不清这两件事（`finish()` 会逐条报「该红的红了没有」）。
 *
 * 用法：`node .deva/qa/check-board-testfirst-desc.cjs`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const SRC_MAIN = path.join(H.SRC, 'main', 'services')
const DIST = path.join(H.QA, 'dist', 'board-testfirst-desc')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

/** 三自检那句现在住在 `shared/board-gates.ts`（`ACCEPTANCE_RULE` 常量），board_verify 的测试前置段在 `tools.ts`。 */
const TOOLS = /[\\/]services[\\/]tools\.ts$/
const GATES = /[\\/]shared[\\/]board-gates\.ts$/

/* 反向注入：改的是 esbuild 内存里的源码，锚点不在就抛错（防「锚点失效被读成注入成功」）。
   过滤器**只能指一个文件**：写成同时匹配 tools.ts 与 board-gates.ts 的话，注入插件会拿着同一个锚点
   去工具 ts 上也查一遍，锚点不在那儿 → 直接抛「锚点不在了」。那是注入没打上，不是断言变色。 */
const BREAKS = {
  'no-selftest': {
    file: GATES,
    edits: [['**每条验收都要过三自检**', '']]
  },
  'no-fail-first-rule': {
    file: TOOLS,
    edits: [['**测试前置（#209）：先记 fail，再记 pass**', '']]
  },
  'leak-deva-qa': {
    file: GATES,
    edits: [['验证：npm test -- order.test.ts', '验证：.deva/qa/check-x.cjs']]
  }
}

/** 该红的断言 id：`finish()` 逐条核对是否真变红（只看退出码分不清「锚点过期」与「断言验到了」）。 */
const BREAK_WANT = {
  'no-selftest': ['D3', 'D4', 'D5', 'D6'],
  'no-fail-first-rule': ['D1'],
  'leak-deva-qa': ['D9']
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
  /* `board-store` / `board-merge` 里的 `./chat-store` 换成桩：这两个模块的其余依赖太重，
     与本判据要断的东西（工具描述文本）无关。插件交给 lib 的 buildBundle 统一装配。 */
  const stubPath = path.join(DIST, 'chat-store-stub.ts')
  const extraPlugins = [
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
  fs.mkdirSync(DIST, { recursive: true })
  if (!fs.existsSync(stubPath)) fs.writeFileSync(stubPath, 'export function getSession(): any { return null }\n')

  const bundle = await H.buildBundle({
    outDir: DIST,
    entryCode: `export { toolSpecs } from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n`,
    stubs: { electron: fs.readFileSync(H.STUB, 'utf8') },
    BREAK,
    BREAKS,
    extraPlugins
  })
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })

  const { toolSpecs } = require(bundle)
  const spec = (name) => toolSpecs.find((t) => t.name === name)
  const propDesc = (name, prop) => {
    const s = spec(name)
    const p = s && s.inputSchema && s.inputSchema.properties && s.inputSchema.properties[prop]
    return (p && typeof p.description === 'string' && p.description) || ''
  }

  const verify = spec('board_verify')
  const verifyDesc = (verify && verify.description) || ''
  check(
    'D1',
    'board_verify 描述写明先记 fail（写测试跑出红，或先把实现改坏跑到红）→ 实现后记 pass',
    /测试前置/.test(verifyDesc) &&
      /fail/.test(verifyDesc) &&
      /pass/.test(verifyDesc) &&
      /先把实现改坏/.test(verifyDesc),

    verifyDesc.slice(0, 200)
  )
  check('D2', 'board_verify 描述写明同一用例重跑时旧结论自动进 history', /重跑/.test(verifyDesc) && /history/.test(verifyDesc), '')

  const updateDesc = (spec('board_update') && spec('board_update').description) || ''
  const updateAcc = propDesc('board_update', 'acceptance')
  const briefAcc = propDesc('knowledge_brief', 'acceptance')

  check('D3', 'board_update 描述正文含三自检 + 指认验证方式', hasSelfCheck(updateDesc), updateDesc.slice(0, 200))
  check('D4', 'board_update 的 acceptance 参数描述含三自检 + 指认验证方式', hasSelfCheck(updateAcc), updateAcc.slice(0, 200))
  check('D5', 'knowledge_brief 的 acceptance 回填描述含三自检 + 指认验证方式', hasSelfCheck(briefAcc), briefAcc.slice(0, 200))

  /* D6 同口径：三处都得含**同一句**三自检原文（从 board_update 正文里切出这句，看另两处有没有原样一段）。 */
  const m = updateDesc.match(/[^\n。]*三自检[^\n]*?验证：判据文件名 或 命令[^\n]*/)
  const rule = m ? m[0].trim() : ''
  check('D6', '三处口径一致（同一句三自检原文，一字不差）', !!rule && updateAcc.includes(rule) && briefAcc.includes(rule), rule)

  const testCmd = (spec('board_set_test_command') && spec('board_set_test_command').description) || ''
  check(
    'D7',
    'board_set_test_command 描述写明「有行为类验收标准的卡配 testCommand 指向本次判据或 npm 脚本」',
    /有行为类验收标准的卡/.test(testCmd) && /本次判据/.test(testCmd) && /npm 脚本/.test(testCmd),
    testCmd.slice(0, 200)
  )
  check(
    'D8',
    'board_set_test_command 原有要点没被挤掉（退出码 0 / 超时 / 命令或 HEAD 变了过期）',
    /退出码 0/.test(testCmd) && /超时/.test(testCmd) && /HEAD 变了/.test(testCmd),
    ''
  )

  /* D9 文案要对所有用户的项目成立：不出现只在本仓成立的路径 / 私有开关名。 */
  const allDescs = [verifyDesc, updateDesc, updateAcc, briefAcc, testCmd].join('\n')
  const leaks = ['.deva/qa', '--break', 'check-x.cjs'].filter((k) => allDescs.includes(k))
  check('D9', '这几段描述里不带本仓专有串（.deva/qa / --break / check-x.cjs）', leaks.length === 0, leaks.join(','))

  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

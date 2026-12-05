#!/usr/bin/env node
/**
 * 反向验证：往真实现里注入缺陷，确认 check-crash-log.cjs 会变红。
 *
 * 只改副本、跑完即还原（finally 保证）。目的：证明那 19 条断言**真的在看实现**，
 * 而不是无论代码怎么写都绿。
 *
 * 用法：node .deva/qa/break-crash-log.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const LOG = 'apps/desktop/src/main/services/crash-log.ts'
const INDEX = 'apps/desktop/src/main/index.ts'

const INJECTIONS = [
  {
    name: '① uncaughtException 记完不退出（吞掉异常，进程带着坏状态继续跑）',
    file: LOG,
    from: '    process.exit(1)\n',
    to: '    /* 注入：不退出 */\n'
  },
  {
    name: '② 改成异步写（崩溃路径上来不及落盘，等于没记）',
    file: LOG,
    from: '    appendFileSync(logPath, line, \'utf8\')\n',
    to: '    void require(\'fs/promises\').appendFile(logPath, line, \'utf8\')\n'
  },
  {
    name: '③ 换掉 unhandledRejection 事件名（一条都收不到）',
    file: LOG,
    from: "process.on('unhandledRejection', (reason) => {",
    to: "process.on('unhandledRejectionX', (reason) => {"
  },
  {
    name: '④ ready 前的记录不补写（最早那几条恰是最关键的）',
    file: LOG,
    from: '    if (pending.length) {\n',
    to: '    if (false) {\n'
  },
  {
    name: '⑤ 正常写入改成覆盖而不是追加（崩溃前记过的别的记录被抹掉）',
    file: LOG,
    // 锚在「稳态写入」那一行（`logCrash` 里，缩进四格）；补写那条缩进不同，别锚错。
    from: "    appendFileSync(logPath, line, 'utf8')\n",
    to: "    require('fs').writeFileSync(logPath, line, 'utf8')\n"
  },
  {
    name: '⑥ 兜底挪到 whenReady 之后装（初始化阶段的闪退全漏）',
    file: INDEX,
    from: 'installCrashHandlers()\n/*\n',
    to: '/*\n'
  },
  {
    name: '⑦ render-process-gone 退回只 console.error（正式版看不见）',
    file: INDEX,
    // 真的把落文件那一段删掉（不是让它语法坏掉）：留下的只是 console.error 那一行。
    from: `    // 闪退最常见的形态就是渲染进程被 OOM 杀掉：reason=oom / crashed / killed，必须留痕。
    logCrash('render-process-gone', details.reason, {
      exitCode: details.exitCode,
      reason: details.reason
    })
`,
    to: ''
  }
]

function runJudge() {
  try {
    return { code: 0, out: execSync('node .deva/qa/check-crash-log.cjs', { cwd: ROOT, encoding: 'utf8' }) }
  } catch (e) {
    return { code: e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const baseline = runJudge()
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => l.includes('FAIL')).join('\n'))
  process.exit(1)
}

let valid = 0
let weak = 0
for (const inj of INJECTIONS) {
  const abs = path.join(ROOT, inj.file)
  const orig = fs.readFileSync(abs, 'utf8')
  if (!orig.includes(inj.from)) {
    console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，跳过。找的是: ${JSON.stringify(inj.from.slice(0, 70))}`)
    weak++
    continue
  }
  try {
    fs.writeFileSync(abs, orig.replace(inj.from, inj.to), 'utf8')
    const r = runJudge()
    const failed = (r.out.match(/FAIL /g) || []).length
    const red = r.code !== 0
    if (red) valid++
    else weak++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${failed} 条 | ${red ? '✅ 变红（判据有效）' : '❌ 仍全绿（判据无效！）'}`)
    if (failed) r.out.split('\n').filter((l) => l.includes('FAIL')).forEach((l) => console.log('   ', l.trim()))
  } finally {
    fs.writeFileSync(abs, orig, 'utf8')
  }
}

const final = runJudge()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条变红${weak ? `（${weak} 条未生效）` : ''}`)
try {
  const d = execSync(`git diff --stat -- ${LOG} ${INDEX}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：')
  console.log(d.trim())
} catch {
  /* ignore */
}
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)
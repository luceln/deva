#!/usr/bin/env node
/**
 * 反向验证 `check-board-action-notice.cjs` 的 `text-split` 场景（收尾提示的作用域）。
 *
 * 背景：看板通知的 body 有两条投递路径——专为通知起一轮（`noticeTurnContent`），以及会话忙时随工具结果
 * 注入**正在进行的**那一轮（`takeNotices` → `noticeText`）。收尾句「请用一句话确认收到后结束本轮」原本长在
 * body 里，于是两条路径都带，正在干活的那一轮读到它就收尾（实测：点一下看板，主任务停）。
 *
 * 两次注入都只把**新行为**改回去，看 `text-split` 会不会变红：
 *  ① 把收尾句塞回 board-notice 的 body（= 改前形态）→ `T1` / `T4` 必须红；
 *  ② 去掉 `noticeTurnContent` 里的 `ackEnd`（= 起轮也不带收尾）→ `T7` 必须红。
 *
 * 只改仓库源码副本、跑完由 finally 还原。跑法：node .deva/qa/break-board-ack-scope.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const NOTICE = 'apps/desktop/src/main/services/board-notice.ts'
const BG = 'apps/desktop/src/main/services/background-tasks.ts'

const INJECTIONS = [
  {
    name: '① 收尾句塞回共用 body（回到改前形态）',
    file: NOTICE,
    from:
      "    const body =\n" +
      "      '【看板动作】用户刚刚在界面上做了这些事：\\n' +\n" +
      '      batch.items.map((w) => `· ${w.text}`).join(\'\\n\')',
    to:
      "    const body =\n" +
      "      '【看板动作】用户刚刚在界面上做了这些事：\\n' +\n" +
      '      batch.items.map((w) => `· ${w.text}`).join(\'\\n\') +\n' +
      "      (wake ? '\\n\\n请用一句话确认收到后结束本轮，等待用户下一步指示。' : '')",
    mustRed: ['T1 唤醒通知的 body 不含收尾指令', 'T4 忙时注入的正文不含收尾指令'],
    keepGreen: ['T7 专为通知起的那一轮带收尾提示']
  },
  {
    name: '② 去掉起轮路径的 ackEnd（收尾语义整体消失）',
    file: BG,
    from: '    noticeText(queue, true)',
    to: '    noticeText(queue)',
    mustRed: ['T7 专为通知起的那一轮带收尾提示'],
    keepGreen: ['T1 唤醒通知的 body 不含收尾指令', 'T4 忙时注入的正文不含收尾指令']
  }
]

function runTextSplit() {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/check-board-action-notice.cjs --child text-split', {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
      })
    }
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const baseline = runTextSplit()
const baseFails = (baseline.out.match(/^\s+FAIL .*/gm) || []).map((l) => l.trim())
console.log('基线：', baseline.code === 0 && baseFails.length === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0 || baseFails.length) {
  console.log(baseFails.join('\n'))
  process.exit(1)
}

let valid = 0
for (const inj of INJECTIONS) {
  const ABS = path.join(ROOT, inj.file)
  const orig = fs.readFileSync(ABS, 'utf8')
  try {
    if (!orig.includes(inj.from)) {
      console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，无法注入`)
      continue
    }
    fs.writeFileSync(ABS, orig.replace(inj.from, inj.to), 'utf8')
    const r = runTextSplit()
    const fails = (r.out.match(/^\s+FAIL .*/gm) || []).map((l) => l.trim())
    const hit = inj.mustRed.filter((id) => fails.some((f) => f.includes(id)))
    const wronglyRed = inj.keepGreen.filter((id) => fails.some((f) => f.includes(id)))
    const ok = hit.length === inj.mustRed.length && wronglyRed.length === 0
    if (ok) valid++
    console.log(`\n${inj.name}`)
    console.log(
      `  退出码 ${r.code} | FAIL ${fails.length} 条 | 期望变红命中 ${hit.length}/${inj.mustRed.length} | 误红 ${wronglyRed.length}`
    )
    console.log(`  ${ok ? '✅ 变红且只红在预期处' : '❌ 反向验证不成立'}`)
    fails.forEach((l) => console.log('   ', l))
    if (wronglyRed.length) console.log('   误红了：', wronglyRed.join(' / '))
  } finally {
    fs.writeFileSync(ABS, orig, 'utf8')
  }
}

const final = runTextSplit()
const finalFails = (final.out.match(/^\s+FAIL .*/gm) || []).map((l) => l.trim())
console.log('\n还原后：', final.code === 0 && finalFails.length === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条`)
try {
  const d = execSync(`git diff --stat -- ${NOTICE} ${BG}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含真实改动，无注入残留）：\n' + d.trim())
} catch {
  /* ignore */
}
process.exit(valid === INJECTIONS.length && final.code === 0 && !finalFails.length ? 0 : 1)

#!/usr/bin/env node
/**
 * 反向验证：往真实现里注入缺陷，确认 check-board-queue.cjs 会变红。
 * 只改副本、跑完即还原（finally 保证）。
 */
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const QUEUE = 'apps/desktop/src/main/services/board-comments-queue.ts'
const BOARD = 'apps/desktop/src/main/services/board.ts'
const TOOLS = 'apps/desktop/src/main/services/tools.ts'

const INJECTIONS = [
  {
    name: '① 模型检查挪到 ready 之后（评论会永久丢失）',
    file: QUEUE,
    // 把原来那次调用删掉，改在 ready 之后调一次 —— 真的改变顺序
    edits: [
      { from: '  const fallbackModel = resolveDefaultModel()\n', to: '  const fallbackModel = null as ReturnType<typeof resolveDefaultModel>\n' },
      { from: '  const ready: PendingBoardComments[] = []\n', to: '  resolveDefaultModel()\n  const ready: PendingBoardComments[] = []\n' }
    ]
  },
  {
    name: '② 指派改回追加（不再替换）',
    file: BOARD,
    edits: [
      {
        from: 'c.claims = [{ sessionId: sid, lastActiveAt: now, ...(name ? { name } : {}) }]',
        to: 'c.claims = [...(c.claims ?? []), { sessionId: sid, lastActiveAt: now, ...(name ? { name } : {}) }]'
      }
    ]
  },
  {
    name: '③ board_get 不输出评论 id',
    file: TOOLS,
    edits: [
      { from: '`- id：\\`${cm.id}\\`${level ? `　${level}` : \'\'}`', to: '`- 无 id`' }
    ]
  },
  {
    name: '④ 白名单漏一个字段（静默丢字段）',
    file: BOARD,
    edits: [{ from: "'comments',\r\n", to: '' }, { from: "'comments',\n", to: '' }]
  },
  {
    name: '⑤ 队列收 AI 写的评论',
    file: QUEUE,
    edits: [{ from: "if (comment.authorId !== 'user') return", to: "if (false) return" }]
  }
]

function runJudge() {
  try {
    return { code: 0, out: execSync('node .deva/qa/check-board-queue.cjs', { cwd: ROOT, encoding: 'utf8' }) }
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

for (const inj of INJECTIONS) {
  const abs = path.join(ROOT, inj.file)
  const orig = fs.readFileSync(abs, 'utf8')
  let patched = orig
  let applied = 0
  let skipped = null
  for (const e of inj.edits) {
    if (!patched.includes(e.from)) { skipped = e.from; continue }
    patched = patched.replace(e.from, e.to)
    applied++
    break // 只用第一个命中的编辑
  }
  if (!applied) {
    console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，跳过。找的是: ${JSON.stringify(String(skipped).slice(0, 70))}`)
    continue
  }
  try {
    fs.writeFileSync(abs, patched, 'utf8')
    const r = runJudge()
    const failed = (r.out.match(/FAIL /g) || []).length
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${failed} 条 | ${r.code !== 0 ? '✅ 变红（判据有效）' : '❌ 仍全绿（判据无效！）'}`)
    if (failed) r.out.split('\n').filter((l) => l.includes('FAIL')).forEach((l) => console.log('   ', l.trim()))
  } finally {
    fs.writeFileSync(abs, orig, 'utf8')
  }
}

const final = runJudge()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
try {
  const d = execSync(`git diff --stat -- ${QUEUE} ${BOARD} ${TOOLS}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：')
  console.log(d.trim())
} catch { /* ignore */ }
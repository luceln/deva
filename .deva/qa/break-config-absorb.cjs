#!/usr/bin/env node
/**
 * 反向验证 `config-watch-tests.ts` 的 `absorbed` 步骤（外部改动撞上本进程写盘时的两条修复）。
 *
 * 背景：外部（magpie 插件）写盘后，只要 300ms 防抖窗口内本进程也写一次 config，`rereadForWrite()`
 * 就会把磁盘内容静默接管进内存；接管之后文件事件到达时 `changedKeys` 为空，广播再也发不出去。
 * 用户看到的是「magpie 里勾完模型，当前会话没动静，切个会话回来才刷新」。
 *
 * 两次注入都只把修复**改回去**，看 `absorbed` 会不会变红：
 *  ① 不补广播（`externalKeys` 恒空）→ `absorbed(a)` 必须红；
 *  ② 接管时不同步 `lastWritten` → `absorbed(b)`（回写 models 别被判外部改动）必须红。
 *
 * 只改仓库源码副本、跑完由 finally 还原。跑法：node .deva/qa/break-config-absorb.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FILE = 'apps/desktop/src/main/services/config.ts'

const INJECTIONS = [
  {
    name: '① 不补广播（externalKeys 恒空，等于回到改之前）',
    from: '  const externalKeys = fresh.changedKeys.filter((k) => !Object.prototype.hasOwnProperty.call(patch, k))',
    to: '  const externalKeys: string[] = []',
    expect: ['absorbed(a): 被接管的外部改动仍然广播了 models']
  },
  {
    name: '② 接管磁盘内容时不同步 lastWritten 基线',
    from: "  alignLastWritten(changedKeys)\n  return { kind: 'ok', changedKeys }",
    to: "  return { kind: 'ok', changedKeys }",
    expect: ['absorbed(b): 接管后回写 models 不被判外部改动']
  }
]

function runAbsorbed() {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/driver.cjs cfgwatch:absorbed', {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
      })
    }
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const ABS = path.join(ROOT, FILE)
const baseline = runAbsorbed()
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => /\bFAIL\b/.test(l)).join('\n'))
  process.exit(1)
}

let valid = 0
for (const inj of INJECTIONS) {
  const orig = fs.readFileSync(ABS, 'utf8')
  if (!orig.includes(inj.from)) {
    console.log(`\n${inj.name}\n  ⚠️ 锚点没找到，跳过`)
    continue
  }
  try {
    fs.writeFileSync(ABS, orig.replace(inj.from, inj.to), 'utf8')
    const r = runAbsorbed()
    const fails = (r.out.match(/^FAIL .*/gm) || []).map((l) => l.trim())
    const hit = inj.expect.filter((id) => fails.some((f) => f.startsWith(`FAIL ${id}`)))
    const red = r.code !== 0 || fails.length > 0
    if (red && hit.length === inj.expect.length) valid++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${fails.length} 条 | 期望变红命中 ${hit.length}/${inj.expect.length}`)
    console.log(`  ${red && hit.length === inj.expect.length ? '✅ 变红' : '❌ 没变红（判据没咬住！）'}`)
    fails.slice(0, 6).forEach((l) => console.log('   ', l))
  } finally {
    fs.writeFileSync(ABS, orig, 'utf8')
  }
}

const final = runAbsorbed()
console.log('\n还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条`)
try {
  const d = execSync(`git diff --stat -- ${FILE}`, { cwd: ROOT, encoding: 'utf8' })
  console.log('工作区 diff（应只含本轮真实改动，无注入残留）：\n' + d.trim())
} catch {
  /* ignore */
}
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)

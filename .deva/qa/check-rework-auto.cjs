#!/usr/bin/env node
/**
 * 判据：返工信号自动统计 → `knowledge_brief` 自动升档（`main/services/rework-signal.ts` + `classifyBriefTier`）。
 *
 * 背景：#76 那条缝被用户连续反馈「还是没消除 / 还是能隐隐看到 / 还是没有消除」，但 `repeatCount` 原来是
 * 模型自己填的入参，没填就永远是 undefined，档位一直按本地命中算档 1，联网调研没被触发。
 * 现在 `countSessionRework()` 从本会话消息自动数返工次数，阈值 `REWORK_RESEARCH_AT`（= 2，共享常量
 * `shared/limits.ts`）一到就升档 2。**不动的**：`REPEAT_WARN`（= 3，agent-loop 原地打转用）。
 *
 * 锁这些事：
 *   - 纯计数：只数 user 文本消息里、且上一轮 AI 动过手（assistant 该回合有 tool_use）之后的否定式反馈；
 *   - 普通提问 / 寒暄 / 选择问句（「用 A 还是 B」）/ 上一轮 AI 没调工具 → 不计；
 *   - 阈值：1 次返工仍档 1，第 2 次（REWORK_RESEARCH_AT）→ 档 2；
 *   - `resolveRepeatCount`：显式传入与自动值取较大者；两者皆 0 → undefined（与旧行为一致）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改源码）：
 *   - `no-auto`：`countSessionRework` 恒返回 0 → 计数 / 自动升档断言红；
 *   - `no-merge`：`resolveRepeatCount` 忽略显式值 → 取较大者断言红。
 *
 * 用法：`node .deva/qa/check-rework-auto.cjs [--break=<name>]`（退出码 0 = 全过；--break 时应红、退出码非 0）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SRC_SHARED = path.join(REPO, 'apps', 'desktop', 'src', 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'rework-auto')
const BUNDLE = path.join(BUNDLE_DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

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
const eq = (l, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`)
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'rework-signal'))}\n` +
      `export { classifyBriefTier } from ${JSON.stringify(path.join(SRC_MAIN, 'research-brief'))}\n` +
      `export { REWORK_RESEARCH_AT, REPEAT_WARN } from ${JSON.stringify(path.join(SRC_SHARED, 'limits'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /rework-signal\.ts$/ }, (a) => {
          // 保持原 resolveDir，loader 按 ts；只改源码字符串
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（rework-signal.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-auto') {
            must('export function countSessionRework(messages: ReadonlyArray<Message>): number {\n  let count = 0', 'export function countSessionRework(messages: ReadonlyArray<Message>): number {\n  return 0\n  let count = 0')
          } else if (BREAK === 'no-merge') {
            must('  const explicit = parseRepeatCount(raw)\n  if (explicit !== undefined) return Math.max(explicit, auto)', '  const explicit = parseRepeatCount(raw)\n  if (explicit !== undefined) return auto')
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'silent'
  }).then((r) => fs.writeFileSync(BUNDLE, r.outputFiles[0].text))
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

/* 造会话消息：Message = { role, content: string | ContentPart[] }（见 main/providers/types.ts） */
const U = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const Ustr = (text) => ({ role: 'user', content: text })
const ATool = (id) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'edit_file', input: {} }] })
const AText = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const TR = (id) => ({ role: 'user', content: [{ type: 'tool_result', toolUseId: id, content: 'ok' }] })

/* 一轮「用户说 → 助手动手 → 工具结果 → 助手收尾」 */
const round = (userText, toolId, done = '改好了') => [U(userText), ATool(toolId), TR(toolId), AText(done)]

async function runScenario(scen) {
  const B = require(BUNDLE)
  const base = { localHits: 3, touchesProtocolOrMain: false, newDepOrAlgo: false }

  if (scen === 'consts') {
    eq('C1 返工升档阈值 REWORK_RESEARCH_AT = 2', B.REWORK_RESEARCH_AT, 2)
    eq('C2 原地打转提醒阈值 REPEAT_WARN 保持 3（未被连带改掉）', B.REPEAT_WARN, 3)
    return
  }

  if (scen === 'count') {
    /* ①② 连续 3 次否定反馈（每次上一轮 AI 都调了工具）→ 3 */
    const three = [
      ...round('把段头那条缝消除一下', 't1'),
      ...round('还是没消除', 't2'),
      ...round('还是能隐隐看到', 't3'),
      ...round('还是没有消除', 't4')
    ]
    eq('R1 连续 3 次否定反馈 → 返工 3 次', B.countSessionRework(three), 3)
    /* ② 普通提问 / 寒暄不计 */
    const normal = [...round('这个文件在哪', 't1', '在 main 下'), U('那它是干什么的？'), AText('它负责…'), U('好的谢谢')]
    eq('R2 普通提问 / 寒暄 → 0', B.countSessionRework(normal), 0)
    /* ② 上一轮 AI 没动过手（纯聊天）后的否定 → 不计 */
    const chatOnly = [U('这是什么'), AText('这是一个…'), U('还是不对')]
    eq('R3 上一轮 AI 没调工具 → 0', B.countSessionRework(chatOnly), 0)
    /* 选择问句里的「还是」不是否定反馈 */
    const choice = [...round('改一下入口', 't1'), U('我是用 A 还是 B？')]
    eq('R4 选择问句（用 A 还是 B）→ 0', B.countSessionRework(choice), 0)
    /* 工具结果那种 user 消息不算用户说的话 */
    eq('R5 只有工具结果 / 无用户文本 → 0', B.countSessionRework([U('改一下'), ATool('t1'), TR('t1'), AText('好了')]), 0)
    /* 纯字符串 content 的用户消息也能识别（老格式 / 合成消息） */
    const strForm = [...round('改一下', 't1'), Ustr('没修好'), ATool('t2'), TR('t2'), AText('又改了一遍'), Ustr('还是老样子')]
    eq('R6 字符串形式的用户消息也能数（没修好 + 还是老样子）→ 2', B.countSessionRework(strForm), 2)
    /* 空消息 / 只有一张图 / 只有工具调用 → 0（不炸） */
    eq('R7 空数组 → 0', B.countSessionRework([]), 0)
    eq('R8 只有图片附件没有文字 → 0', B.countSessionRework([...round('改一下', 't1'), { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'x' }] }]), 0)
    /* 一次否定 + 一次正常推进 → 只有 1 */
    const one = [...round('改一下', 't1'), U('还是不对'), ...round('好的我看下别的地方', 't2'), U('这样可以了')]
    eq('R9 只否定 1 次 → 1', B.countSessionRework(one), 1)
    return
  }

  if (scen === 'tier') {
    /* 阈值 2：显式 repeatCount */
    eq('T1 返工 1 次 → 仍档 1', B.classifyBriefTier({ ...base, repeatCount: 1 }), 1)
    eq('T2 返工 2 次（REWORK_RESEARCH_AT）→ 档 2', B.classifyBriefTier({ ...base, repeatCount: 2 }), 2)
    eq('T3 不传 repeatCount → 档 1（默认）', B.classifyBriefTier(base), 1)
    /* 自动计数接进分档：1 次否定 → 档 1；第 2 次 → 档 2 */
    const once = [...round('先改一下', 't1'), U('还是没消除')]
    const twice = [...once, ATool('t2'), TR('t2'), AText('再改'), U('还是能隐隐看到')]
    const n1 = B.countSessionRework(once)
    const n2 = B.countSessionRework(twice)
    eq('T4 单次否定反馈 → 自动计数 1', n1, 1)
    eq('T5 单次否定 → 自动计数进分档仍是档 1', B.classifyBriefTier({ ...base, repeatCount: n1 }), 1)
    eq('T6 第二次否定 → 自动计数 2', n2, 2)
    eq('T7 第二次否定 → 自动升档 2', B.classifyBriefTier({ ...base, repeatCount: n2 }), 2)
    return
  }

  if (scen === 'merge') {
    /* ③ 显式传入与自动值取较大者 */
    eq('M1 显式 5 > 自动 2 → 5', B.resolveRepeatCount(5, 2), 5)
    eq('M2 显式 1 < 自动 3 → 3', B.resolveRepeatCount(1, 3), 3)
    eq('M3 显式未传、自动 2 → 2', B.resolveRepeatCount(undefined, 2), 2)
    eq('M4 显式未传、自动 0 → undefined（旧行为）', B.resolveRepeatCount(undefined, 0), undefined)
    eq('M5 显式 0、自动 0 → 0', B.resolveRepeatCount(0, 0), 0)
    eq('M6 显式 3、自动 0 → 3', B.resolveRepeatCount(3, 0), 3)
    eq('M7 非数字（字符串 / NaN / null）按未传处理', [B.resolveRepeatCount('3', 2), B.resolveRepeatCount(NaN, 0), B.resolveRepeatCount(null, 0)], [2, undefined, undefined])
    eq('M8 小数向下取整、负数归 0', [B.parseRepeatCount(2.9), B.parseRepeatCount(-4)], [2, 0])
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['consts', 'count', 'tier', 'merge']

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      await runScenario(MODE.slice('--scenario='.length))
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-rw-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: BUNDLE
    }
    if (BREAK) env.QA_BREAK = BREAK
    for (const k of ['TEST_HOME', 'TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(16)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})

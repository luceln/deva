#!/usr/bin/env node
/**
 * `board_comment` 工具描述的判据（#35，2026-12-08）。
 *
 * ## 为什么盯工具描述
 *
 * 界面那三段校验（「这份评论缺一段：…」）删掉之后，如果**描述还在教**「报告型：结论 / 依据 /
 * 风险 / 下一步」，AI 每次调用都读这句、照样按四段模板写——校验没了，模板还在。
 * 用户原话：「你要保证 AI 写评论知道这个要求，或者说有办法自动加，比如查的时候就得知道，
 * 不然以后还是全部警告。」
 *
 * 所以判据看的是**模型真正读到的那份文本**（`toolUsage('board_comment')`：完整描述 + 参数
 * 骨架 + `BOARD_GUIDE`；board_* 全部按需加载，这句话就是 AI 调工具前看到的东西），不是源码 grep。
 *
 * ## 判据
 *   D1 写了「什么该写」：承载不了
 *   D2a/D2b 点了两类**不该写**的：纯进度 / 复述提交
 *   D3 建议带证据：提交 sha
 *   D4 明确「不要求固定段落标题」
 *   D5 旧口径「报告型：结论 / 依据 / 风险 / 下一步」已不在描述里
 *
 * ## 反向（`--break=phrases`）
 *
 * esbuild `onLoad` 在内存里把三个关键短语换成同义词（磁盘一字不动），D1–D3 应全红——
 * 证明这些断言真的在读那段文本，而不是恒绿。（`buildSync` 不支持插件，所以整个判据是 async。）
 *
 * 用法：node .deva/qa/check-board-comment-desc.cjs [--break=phrases]
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').split('=')[1] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const has = (n, h, needle) => (h.includes(needle) ? ok(n, `含「${needle}」`) : bad(n, `缺「${needle}」`))

async function buildTools() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'comment-desc')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const outFile = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    /* 必须把 `tools.ts` 一起打进来：`deferTool` 是在它模块初始化时登记的，
       只 import `tool-search` 的话 `deferred` 是空的、`toolUsage` 返回 null。 */
    `import ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export { toolUsage } from ${JSON.stringify(path.join(SRC_MAIN, 'tool-search'))}\n`
  )
  /* `--break=phrases`：只在内存里改 `tools.ts`，磁盘一字不动。 */
  const breakPlugin = {
    name: 'break-phrases',
    setup(build) {
      build.onLoad({ filter: /tools\.ts$/ }, (args) => {
        const src = fs
          .readFileSync(args.path, 'utf8')
          .replaceAll('承载不了', '放得下')
          .replaceAll('纯进度', '普通进度')
          .replaceAll('提交 sha', '提交号')
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB },
    plugins: BREAK === 'phrases' ? [breakPlugin] : []
  })
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(outFile)
  try { fs.unlinkSync(outFile) } catch { /* ignore */ }
  return mod
}

async function main() {
  const M = await buildTools()
  const usage = M.toolUsage('board_comment') || ''
  if (!usage) {
    console.log('  FAIL 拿不到 board_comment 的用法文本（toolUsage 返回空）')
    process.exit(1)
  }

  console.log('-- board_comment 的工具描述（模型真正读到的那份）--')
  has('D1 写了「什么该写」：别处承载不了的东西', usage, '承载不了')
  has('D2a 点了「不该写」之一：纯进度播报', usage, '纯进度')
  has('D2b 点了「不该写」之二：复述提交内容', usage, '复述提交')
  has('D3 建议带上证据：提交 sha', usage, '提交 sha')
  has('D4 明确不要求固定段落标题', usage, '不要求固定段落标题')
  if (usage.includes('报告型')) bad('D5 旧口径「报告型：结论 / 依据 / 风险 / 下一步」已不在描述里', '仍然出现「报告型」')
  else ok('D5 旧口径「报告型：结论 / 依据 / 风险 / 下一步」已不在描述里')

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})

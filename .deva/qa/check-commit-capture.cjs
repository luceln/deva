#!/usr/bin/env node
/**
 * 判据：#23 提交自动留痕（`board-commit-capture.ts` / `board-commit-parse.ts`）的常驻覆盖。
 *
 * 之前只有一次性手测，脚本没进仓库，所以这张卡上「capture 端到端」只能算 pending；
 * 这里把那些断言落成常驻判据。
 *
 * ## 守什么
 *
 * 1. **同 sha 幂等**：同一次提交挂两遍只留一条（`addCommit` 已按 sha 覆盖，这里钉住整条链路）。
 * 2. **amend / rebase 同 message 换 sha → 替换**：修提交后 sha 变、message 不变时用新 sha
 *    替换旧条目，不留死链。
 * 3. **改 message 换 sha → 不替换（已知边界，有意如此）**：`captureCommit` 只认「同 message、
 *    不同 sha」的旧条目；message 一起改了就与旧条目对不上，会**并存两条**。
 *    为什么不扩到「同 sha 前缀」或「同 author + 同时间窗口」：扩了会误并**真实的不同提交**
 *    （连续两次提交在同一分钟内、同一作者，是很常见的情况）。宁可偶尔留一条死链让人手动删，
 *    不可自动合并真实提交。替换规则防不住「手动 amend 时顺便改了 message」——这是已知边界。
 * 4. **带 `[skip-board]` → 解析为空 → 根本不挂**：显式豁免就该整体不走 capture。
 * 5. **卡不存在 / 已结项 → 返回原因，不静默吞**。
 *
 * ## 反向验证（`--break`）
 *
 * 把 `board-commit-capture.ts` 的源文本做两处破坏后重新打包跑到同一批断言上：
 *  - 删掉「换 sha 时删旧条目」那行 → 第 2 条必须变红；
 *  - 把 `parseCardSeqs` 换成不认识豁免的朴素正则 → 第 4 条必须变红。
 * 若破坏后仍全绿，说明这套判据量不到缺陷（假绿），判据自己会报错。
 *
 * 用法：
 *   node .deva/qa/check-commit-capture.cjs           # 正常（须全绿）
 *   node .deva/qa/check-commit-capture.cjs --break   # 反向（须变红）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'commit-capture')
const BREAK = process.argv.includes('--break')

const NOW = 1700000000000
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

const card = (id, seq, over) => ({
  id,
  seq,
  title: '卡 ' + seq,
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...over
})

/** 准备一个隔离的 DEVA_HOME 与 board.json。 */
function setupHome(tag) {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `deva-cap-${tag}-`))
  process.env.DEVA_HOME = path.join(ROOT, 'home')
  process.env.TEST_HOME = process.env.DEVA_HOME
  process.env.TEST_APPDATA = path.join(ROOT, 'app')
  process.env.TEST_TMP = ROOT
  for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  writeBoard([card('c1', 1), card('c2', 2, { closedAt: NOW })])
  return ROOT
}

function writeBoard(cards) {
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify({ version: 1, cards, projects: [{ id: 'p1', name: 'P' }] }, null, 2)
  )
}

const cardOf = (id) => JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8')).cards.find((c) => c.id === id)

/**
 * 打包 `board-commit-capture.ts`；`breakMode` 时把源文本做两处破坏再打包。
 * 临时文件落在 `SVC` 目录里，这样相对的 `./board-commits` 等导入仍能解析（用完即删）。
 */
function bundleCapture(breakMode) {
  let src = fs.readFileSync(path.join(SVC, 'board-commit-capture.ts'), 'utf8')
  if (breakMode) {
    src = src.replace(
      'if (stale) removeCommit(card.id, stale.sha)',
      '/* BREAK: 不再删旧条目，amend 会并存两条 */'
    )
    src = src.replace(
      'const seqs = parseCardSeqs(input.message)',
      'const seqs = Array.from(new Set((String(input.message).match(/#\\d+/g) || []).map((s: string) => Number(s.slice(1)))))'
    )
  }
  const tmp = path.join(SVC, `.__cap_${breakMode ? 'break' : 'real'}_${process.pid}.ts`)
  fs.writeFileSync(tmp, src)
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  try {
    const b = esbuild.buildSync({
      entryPoints: [tmp],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'silent',
      alias: { electron: STUB },
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
    })
    const Module = require('module')
    const m = new Module()
    m._compile(b.outputFiles[0].text, path.join(OUT, 'cap.js'))
    return m.exports
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/** 同一批断言，返回 { pass, fail, log }。`cap` 是 captureCommit。 */
function runScenarios(cap) {
  let pass = 0
  let fail = 0
  const lines = []
  const assert = (n, cond, d) => {
    if (cond) {
      pass++
      lines.push(`  PASS ${n}${d ? ' :: ' + d : ''}`)
    } else {
      fail++
      lines.push(`  FAIL ${n}${d ? ' :: ' + d : ''}`)
    }
  }

  /* 1. 同 sha 幂等。 */
  const r1 = cap({ message: 'feat: 做完了 #1 / done', sha: SHA_A })
  assert('同 sha 挂一次成功', r1.length === 1 && r1[0].ok === true, JSON.stringify(r1))
  cap({ message: 'feat: 做完了 #1 / done', sha: SHA_A })
  assert('同 sha 再挂幂等（仍一条）', (cardOf('c1').commits || []).length === 1, JSON.stringify((cardOf('c1').commits || []).map((x) => x.sha.slice(0, 1))))

  /* 2. amend：同 message、新 sha → 替换旧条目。 */
  cap({ message: 'feat: 做完了 #1 / done', sha: SHA_B })
  const cm = cardOf('c1').commits || []
  assert('amend 同 message 换 sha → 用新 sha 替换旧条目', cm.length === 1 && cm[0].sha === SHA_B, JSON.stringify(cm.map((x) => x.sha.slice(0, 1))))

  /* 3. 改 message 换 sha → 不替换，并存两条（已知边界，见文件头）。 */
  cap({ message: 'feat: 做完了并追加一句 #1 / done v2', sha: 'c'.repeat(40) })
  assert('改 message 换 sha → 不替换（并存两条，已知边界）', (cardOf('c1').commits || []).length === 2, String((cardOf('c1').commits || []).length))

  /* 4. [skip-board] + 有 #N → 解析为空，根本不挂。 */
  const r4 = cap({ message: 'feat: 加了东西 #1 [skip-board]', sha: 'd'.repeat(40) })
  assert('[skip-board] 提交 → 解析为空、不挂', r4.length === 0, JSON.stringify(r4))

  /* 5. 卡不存在 → not-found（不静默）。 */
  const r5 = cap({ message: 'feat: 不存在 #99 / x', sha: 'e'.repeat(40) })
  assert('卡不存在 → 返回 not-found（不静默吞）', r5[0] && r5[0].ok === false && r5[0].skipped === 'not-found', JSON.stringify(r5))

  /* 6. 已结项 → closed（不静默）。 */
  const r6 = cap({ message: 'feat: 已结项 #2 / x', sha: 'f'.repeat(40) })
  assert('已结项卡 → 返回 closed（不静默吞）', r6[0] && r6[0].ok === false && r6[0].skipped === 'closed', JSON.stringify(r6))

  /* 7. 豁免提交（无 #N）→ 空结果。 */
  const r7 = cap({ message: 'chore: 没有卡号 / x', sha: '1'.repeat(40) })
  assert('豁免提交 → 空结果（不挂）', r7.length === 0, JSON.stringify(r7))

  /* 8. #0 / 超号不算卡号（范围校验）。 */
  const r8 = cap({ message: 'feat: 号不对 #0 #1234567', sha: '2'.repeat(40) })
  assert('#0 与超号 → 解析为空、不挂', r8.length === 0, JSON.stringify(r8))

  return { pass, fail, lines }
}

function main() {
  const ROOT = setupHome(BREAK ? 'break' : 'real')
  const cap = bundleCapture(BREAK)
  const r = runScenarios(cap.captureCommit)

  console.log(BREAK ? '反向验证（破坏源文本后，断言应变红）' : '提交自动留痕')
  for (const l of r.lines) console.log(l)

  if (BREAK) {
    /*
     * 反向模式：破坏后**必须有断言变红**，否则说明判据量不到缺陷（假绿）——这时要报错，
     * 而不是把「红」当成通过。
     */
    const ok = r.fail > 0
    console.log(`\n反向验证${ok ? '成立' : '失效（破坏后仍全绿 = 假绿）'}：PASS ${r.pass} / FAIL ${r.fail}`)
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    process.exit(ok ? 0 : 1)
  }

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：PASS ${r.pass} / FAIL ${r.fail}`)
  process.exit(r.fail ? 1 : 0)
}

main()
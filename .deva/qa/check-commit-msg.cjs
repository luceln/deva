#!/usr/bin/env node
/**
 * 提交信息卡号校验（#23）——commit-msg hook 与 CI 共用。
 *
 * 规则与 `apps/desktop/src/main/services/board-commit-parse.ts` 的
 * `parseCardSeqs` / `isExemptCommit` **同源**：那边是 TS（主进程运行期用），这边是 JS
 * （hook 不能直接 require TS）。**改规则两处同步**，别只改一边。改完跑 `--self-test`
 * 与 `break-commit-msg.cjs` 双向确认。
 *
 * ## 规则（一句话）
 *
 * 非豁免提交，**中文侧**（首个 ` / ` 之前那段）必须至少有一个 `#N`。
 *
 * 豁免（不需要卡号）：type ∈ `chore|docs|style|ci|build|refactor`；含 `[skip-board]`；
 * `merge` / `revert`；`fixup!` / `squash!`。
 *
 * ## 用法
 *
 *   node .deva/qa/check-commit-msg.cjs <msgfile>          # hook：git 传进来的 .git/COMMIT_EDITMSG
 *   node .deva/qa/check-commit-msg.cjs --range <before> <after>   # CI：逐条校验区间内提交
 *   node .deva/qa/check-commit-msg.cjs --self-test        # 内置样例自检
 */
'use strict'
const fs = require('fs')
const { execFileSync } = require('child_process')

const EXEMPT_TYPES = new Set(['chore', 'docs', 'style', 'ci', 'build', 'refactor'])

const firstLineOf = (msg) =>
  (String(msg ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0)) ?? ''

function isExemptType(msg) {
  const m = /^([a-zA-Z]+)(\([^)]*\))?!?:/.exec(firstLineOf(msg))
  if (!m) return false
  return EXEMPT_TYPES.has(m[1].toLowerCase())
}

function isExemptCommit(msg) {
  const s = String(msg ?? '')
  if (s.includes('[skip-board]')) return true
  if (isExemptType(s)) return true
  const first = firstLineOf(s)
  if (/^(merge|revert)\b/i.test(first)) return true
  if (/^(fixup!|squash!)/i.test(first)) return true
  return false
}

function parseCardSeqs(msg) {
  const s = String(msg ?? '')
  if (isExemptCommit(s)) return []
  const first = firstLineOf(s)
  const sep = first.indexOf(' / ')
  const cn = sep >= 0 ? first.slice(0, sep) : first
  const out = []
  const re = /#(\d+)/g
  let m
  while ((m = re.exec(cn)) !== null) {
    const n = Number(m[1])
    if (Number.isFinite(n) && !out.includes(n)) out.push(n)
  }
  return out
}

/** 一条消息是否合规：豁免或中文侧带卡号。 */
function checkMessage(msg) {
  const seqs = parseCardSeqs(msg)
  if (isExemptCommit(msg)) return { ok: true, reason: 'exempt', seqs }
  if (seqs.length > 0) return { ok: true, reason: 'has-card', seqs }
  return { ok: false, reason: 'missing-card', seqs }
}

const HINT =
  '提交信息缺少卡号：中文说明末尾要带 `#N`（多卡 `#22 #23`），格式如 ' +
  '`fix(board): 列滚动条不再挤压卡片 #21 / overlay the column scrollbar`。' +
  '豁免：chore/docs/style/ci/build/refactor，或加 `[skip-board]`，或 merge/revert/fixup!/squash!。'

/**
 * `--range <before> <after>`：逐条校验区间内的提交信息。
 * `before` 全 0（首次 push / 新分支）时退化为只查最新一条，不许崩。
 */
function runRange(before, after) {
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  let shas = []
  const allZero = /^0+$/.test(String(before || '')) || !before
  if (allZero) {
    shas = [git(['rev-list', '-1', after])].filter(Boolean)
  } else {
    const out = git(['rev-list', `${before}..${after}`])
    shas = out ? out.split('\n') : []
  }
  let fails = 0
  for (const sha of shas) {
    let msg = ''
    try {
      msg = git(['log', '-1', '--format=%B', sha])
    } catch {
      /* 对象不存在（浅克隆）——打印出来，别静默 */
      console.log(`SKIP ${sha.slice(0, 8)} 取不到提交信息（浅克隆？请在 checkout 用 fetch-depth: 0）`)
      continue
    }
    const r = checkMessage(msg)
    if (!r.ok) fails++
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${sha.slice(0, 8)} ${firstLineOf(msg)}${r.ok ? '' : ' —— ' + HINT}`)
  }
  if (shas.length === 0) console.log('PASS 区间内没有提交需要校验')
  return fails
}

function runSelfTest() {
  const cases = [
    ['feat: 修 #21 / fix x', [21], true],
    ['feat: 修 #22 #23 / fix', [22, 23], true],
    ['chore: 清理', [], true],
    ['feat: x [skip-board]', [], true],
    ['fix: 修 #9 / ref #999', [9], true], // 英文侧 #999 不能当卡号
    ['feat(board): 列滚动条不再挤压卡片 #21 / overlay the column scrollbar', [21], true],
    ['feat: 没有卡号 / no card', [], false],
    ['Merge branch dev into main', [], true],
    ['revert: 回退某提交', [], true],
    ['fixup! feat: x #1', [], true],
    ['docs(readme): 更新说明 #7 / update readme', [], true], // docs 属豁免 type：整体豁免，不抽卡号
    ['build: 升级依赖', [], true]
  ]
  let fails = 0
  for (const [msg, wantSeqs, wantOk] of cases) {
    const r = checkMessage(msg)
    const seqOk = JSON.stringify(r.seqs) === JSON.stringify(wantSeqs)
    const okOk = r.ok === wantOk
    const pass = seqOk && okOk
    if (!pass) fails++
    console.log(
      `${pass ? 'PASS' : 'FAIL'} ${JSON.stringify(msg)} → seqs=${JSON.stringify(r.seqs)} ok=${r.ok}` +
        (pass ? '' : `（期望 seqs=${JSON.stringify(wantSeqs)} ok=${wantOk}）`)
    )
  }
  return fails
}

function main() {
  const argv = process.argv.slice(2)
  let fails = 0
  if (argv[0] === '--self-test') {
    fails = runSelfTest()
  } else if (argv[0] === '--range') {
    fails = runRange(argv[1], argv[2])
  } else {
    const file = argv[0]
    if (!file) {
      console.log('FAIL 用法：check-commit-msg.cjs <msgfile> | --range <before> <after> | --self-test')
      process.exit(1)
    }
    let msg = ''
    try {
      msg = fs.readFileSync(file, 'utf8')
    } catch (err) {
      console.log(`FAIL 读不到提交信息文件：${file}（${err.message}）`)
      process.exit(1)
    }
    const r = checkMessage(msg)
    if (r.ok) {
      console.log(`PASS 提交信息合规（${r.reason}${r.seqs.length ? ' #' + r.seqs.join(' #') : ''}）`)
    } else {
      fails++
      console.log(`FAIL ${HINT}`)
    }
  }
  process.exit(fails > 0 ? 1 : 0)
}

main()
#!/usr/bin/env node
/**
 * 提交信息卡号校验（#23）——commit-msg hook 与 CI 共用。
 *
 * 规则与 `apps/desktop/src/main/services/board-commit-parse.ts` 的
 * `parseCardSeqs` / `isExemptCommit` **同源**：那边是 TS（主进程运行期用），这边是 JS
 * （hook 阶段跑的是 node，不能 import TS，双写无法消除）。**改规则两处同步**，别只改一边；
 * 一致性由 `check-commit-parse-parity.cjs` 用同一批样例逐字比对，改歪一边就红。
 *
 * ## 规则（一句话）
 *
 * 非豁免提交，**中文侧**（首个 ` / ` 之前那段）必须至少有一个**合规** `Deva-N`
 * （大小写不敏感：`Deva-21` / `deva-21` 都算；`Deva-0` 与超过上限的号不算）。
 *
 * 卡号格式是 `Deva-N` 而不是 `#N`：GitHub 会把 `#N` 当 Issue 引用自动渲染成链接，
 * 而本仓库 fork 自上游、编号对不上，页面上会显示成「上游#N」。**旧的 `#N` 已废弃、这里不认**；
 * 读历史提交（扫 `git log` 反查补挂）才同时认两种，见 `parseLegacyCardSeqs`。
 *
 * 豁免（不需要卡号）：type ∈ `chore|docs|style|ci|build|refactor`；含 `[skip-board]`；
 * `merge` / `revert`；`fixup!` / `squash!`。
 *
 * ## 用法
 *
 *   node .deva/qa/check-commit-msg.cjs <msgfile>          # hook：git 传进来的 .git/COMMIT_EDITMSG
 *   node .deva/qa/check-commit-msg.cjs --range <before> <after>   # CI：逐条校验区间内提交
 *   node .deva/qa/check-commit-msg.cjs --self-test        # 内置样例自检
 *
 * 作为模块被 `require` 时导出 `{ parseCardSeqs, parseLegacyCardSeqs, isExemptCommit, checkMessage }`
 * （一致性判据用）。
 */
'use strict'
const fs = require('fs')
const { execFileSync } = require('child_process')

const EXEMPT_TYPES = new Set(['chore', 'docs', 'style', 'ci', 'build', 'refactor'])

/* 本仓作者：只有这些邮箱写的提交才要求卡号。上游作者（sqfcyily / sqfcy 等）历史提交
 * 本来就没有 `Deva-N`，回灌上游后 `--range` 会把它们逐条重审，与本地 hook 的判定分叉。
 * 跳过它们不是放过，而是不替上游的提交补我们的规则。 */
const OWN_AUTHORS = new Set(['luceln@qq.com'])

/* 与 board-commit-parse.ts 的 CARD_SEQ_MAX 同值；理由见那边的注释（hook 读不到 board.json，
 * 只做范围校验，不做存在性校验）。 */
const CARD_SEQ_MAX = 99999

function normalizeCardHash(text) {
  return String(text ?? '').replace(/\uFF03/g, '#')
}

/* 与 board-commit-parse.ts 的两个正则逐字一致；理由（为什么容错大小写、为什么历史那个放宽）见那边的注释。 */
const CARD_REF_RE = /\bDeva-(\d+)\b/gi
const LEGACY_CARD_REF_RE = /#(\d+)/g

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

/** 取中文侧：首个 ` / ` 之前那段（英文侧的引用号不是卡号）。 */
function chineseSide(msg) {
  const first = normalizeCardHash(firstLineOf(msg))
  const sep = first.indexOf(' / ')
  return sep >= 0 ? first.slice(0, sep) : first
}

/** 按给定正则抽号：去重、保序，只收 1..CARD_SEQ_MAX。 */
function collectSeqs(text, re) {
  const out = []
  re.lastIndex = 0
  let m
  while ((m = re.exec(text)) !== null) {
    const n = Number(m[1])
    if (Number.isFinite(n) && n >= 1 && n <= CARD_SEQ_MAX && !out.includes(n)) out.push(n)
  }
  return out
}

/** 新提交只认 `Deva-N`（`#N` 已废弃，这里故意不认）。 */
function parseCardSeqs(msg) {
  const s = String(msg ?? '')
  if (isExemptCommit(s)) return []
  return collectSeqs(chineseSide(s), CARD_REF_RE)
}

/** 读历史提交时用：`Deva-N` 与遗留的 `#N` 都认。新提交别用这个。 */
function parseLegacyCardSeqs(msg) {
  const s = String(msg ?? '')
  if (isExemptCommit(s)) return []
  const cn = chineseSide(s)
  const out = collectSeqs(cn, CARD_REF_RE)
  for (const n of collectSeqs(cn, LEGACY_CARD_REF_RE)) if (!out.includes(n)) out.push(n)
  return out
}

/** 一条消息是否合规：豁免或中文侧带合规卡号。 */
function checkMessage(msg) {
  const seqs = parseCardSeqs(msg)
  if (isExemptCommit(msg)) return { ok: true, reason: 'exempt', seqs }
  if (seqs.length > 0) return { ok: true, reason: 'has-card', seqs }
  return { ok: false, reason: 'missing-card', seqs }
}

const HINT =
  '提交信息缺少卡号：中文说明末尾要带 `Deva-N`（多卡 `Deva-22 Deva-23`），格式如 ' +
  '`fix(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar`。' +
  '豁免：chore/docs/style/ci/build/refactor，或加 `[skip-board]`，或 merge/revert/fixup!/squash!。'

/**
 * `--range <before> <after>`：逐条校验区间内的提交信息。
 *
 * 两种情况退化为只查最新一条，不许崩：
 * 1. `before` 全 0（首次 push / 新分支）；
 * 2. `before` **不在** `after` 的历史里——force push / 历史重写之后，
 *    `github.event.before` 指向的提交已被新历史抛弃，`before..after` 就不再是
 *    「这次新增了什么」，而退化成「after 能到达的全部提交」。那会把改造之前
 *    就存在的上千条老提交重新审判一遍（它们本来就没卡号，也不该被追溯），
 *    报出来的错与这次推送无关。
 *    判据用 `merge-base --is-ancestor`，它同时覆盖「对象不存在」与「不在链上」。
 */
function runRange(before, after) {
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  let shas = []
  const allZero = /^0+$/.test(String(before || '')) || !before
  let beforeUsable = !allZero
  if (beforeUsable) {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', before, after], { stdio: 'ignore' })
    } catch {
      beforeUsable = false
      console.log(
        `note: ${before.slice(0, 9)} 不在 ${after.slice(0, 9)} 的历史里（force push / 历史重写），` +
          '退化为只校验最新一条提交'
      )
    }
  }
  if (!beforeUsable) {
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
    /* 上游作者的提交不按本仓卡号规则校验：它们不是本仓写的，回灌上游时会被整段拉进
     * `before..after`。不跳过的话，合并上游的推送必红（本地 hook 却从没查过它们）。 */
    let author = ''
    try {
      author = git(['log', '-1', '--format=%ae', sha])
    } catch {
      /* 取不到作者就当本仓提交处理，宁可多查一条也别静默放过 */
    }
    if (author && !OWN_AUTHORS.has(author.toLowerCase())) {
      console.log(`PASS ${sha.slice(0, 8)} 上游作者的提交，不按本仓卡号规则校验（${author}）`)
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
    ['feat: 修 Deva-21 / fix x', [21], true],
    ['feat: 修 Deva-22 Deva-23 / fix', [22, 23], true],
    ['chore: 清理', [], true],
    ['feat: x [skip-board]', [], true],
    ['fix: 修 Deva-9 / ref Deva-999', [9], true], // 英文侧号不能当卡号
    ['feat(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar', [21], true],
    ['feat: 没有卡号 / no card', [], false],
    ['Merge branch dev into main', [], true],
    ['revert: 回退某提交', [], true],
    ['fixup! feat: x Deva-1', [], true],
    ['docs(readme): 更新说明 Deva-7 / update readme', [], true], // docs 属豁免 type：整体豁免
    ['build: 升级依赖', [], true],
    /* 小写容错：手打小写不该被拒。 */
    ['feat: 修 deva-23 / lowercase', [23], true],
    /* 范围：Deva-0 与超号不算合规；混写时只收合规的那个。 */
    ['feat: 修 Deva-0 / zero', [], false],
    ['feat: 修 Deva-1234567 / huge', [], false],
    ['feat: 修 Deva-21 Deva-1234567 / huge mixed', [21], true],
    /* 旧格式已废弃：`#N` 在中文侧不再算卡号（这两条钉住「不接受旧写法」）。 */
    ['feat: 修 #21 / old format', [], false],
    ['feat: 修 ＃23 / old full-width', [], false],
    /* 近似但不是卡号：缺连字符、前缀粘连。 */
    ['feat: 修 Deva21 / no dash', [], false],
    ['feat: 修 Devax-12 / glued', [], false],
    /* 数字后紧跟中文是正常写法，不能因为 `\b` 收尾把它判丢。 */
    ['feat: 修 Deva-21，顺带补注释 / cjk after', [21], true],
    ['feat: 多个 Deva-5 Deva-5 Deva-6', [5, 6], true],
    ['', [], false]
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
  /* 历史宽松版单独验：两种格式都认，且结果与顺序有关（新格式在前）。 */
  const legacyCases = [
    ['feat: 修 Deva-21 / new', [21]],
    ['feat: 修 #21 / old', [21]],
    ['feat: 修 #21 Deva-22 / mixed', [22, 21]],
    ['chore: 清理 #21', []]
  ]
  for (const [msg, want] of legacyCases) {
    const got = parseLegacyCardSeqs(msg)
    const pass = JSON.stringify(got) === JSON.stringify(want)
    if (!pass) fails++
    console.log(
      `${pass ? 'PASS' : 'FAIL'} [legacy] ${JSON.stringify(msg)} → ${JSON.stringify(got)}` +
        (pass ? '' : `（期望 ${JSON.stringify(want)}）`)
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
      console.log(`PASS 提交信息合规（${r.reason}${r.seqs.length ? ' ' + r.seqs.map((n) => 'Deva-' + n).join(' ') : ''}）`)
    } else {
      fails++
      console.log(`FAIL ${HINT}`)
    }
  }
  process.exit(fails > 0 ? 1 : 0)
}

/* 作为模块被 require（一致性判据）时只导出函数，不跑 CLI。 */
module.exports = {
  parseCardSeqs,
  parseLegacyCardSeqs,
  isExemptCommit,
  isExemptType,
  checkMessage,
  CARD_SEQ_MAX
}

if (require.main === module) main()
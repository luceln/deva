#!/usr/bin/env node
/**
 * 提交分支校验（#30）——`pre-commit` 与 `prepare-commit-msg` 共用的唯一实现。
 *
 * ## 守什么
 *
 * **main 与 dev 只接受合并，不接受直接提交。** 在 main / dev 上直接 `git commit` 一律拒绝；
 * merge 进行中放行。dev 是集成线：任何需求（包括小修复）都先开 `feat/<name>` / `fix/<name>`
 * 主题分支，验证后再合入 dev；main 是发布线，只在发版时从 dev 合入。
 *
 * ## 为什么需要它（真实事故）
 *
 * 一次发版后切回 main 忘了切走，`#26/#27/#28` 的 5 个功能提交全落在**本地 main** 上、
 * dev 落后；事后靠 cherry-pick + reset 才修回。
 *
 * 这类事故在提交那一刻没有任何征兆：文件能改、类型能过、提交能成，
 * 只有「分支名」这一个维度错了——而它原来不在任何检查里。
 * 所以这个判据不看代码，主要看分支名与几个 git 状态位；唯一的例外是 prepare 模式读
 * 消息文件首行，补判「无冲突 revert」（它不写 REVERT_HEAD，见 readState 注释）。
 *
 * ## 两个 hook，各拦一类
 *
 *   pre-commit           —— 拦「main / dev 上直接 commit」。
 *   prepare-commit-msg   —— 拦「main / dev 上 cherry-pick / revert」。
 *                           为什么不能只靠 pre-commit：实测 git 2.55 里
 *                           `git cherry-pick` **不触发** pre-commit，只触发 prepare-commit-msg。
 *                           而 `--no-verify` 只跳过 pre-commit / commit-msg，不跳过 prepare，
 *                           所以 prepare 这一侧必须**只在真有 sequencer 痕迹时才拦**
 *                           （CHERRY_PICK_HEAD / REVERT_HEAD，或消息首行 `Revert "`），
 *                           否则 `--no-verify` 的普通提交会被误伤。
 *
 * ## 放行的四种
 *
 *   1. 非保护分支（feat/<name> / fix/<name> / chore/… 等主题分支）。
 *   2. merge 进行中（存在 `MERGE_HEAD`）——合入 dev、发版 dev→main、回流 main→dev 都是 merge，
 *      拦掉它等于拦掉集成与发版。
 *   3. detached HEAD（CI 里 checkout 到具体 sha 的常态）。
 *   4. `--no-verify`——已知且接受的绕过，不假装能绝育。
 *
 * ## 用法
 *
 *   node .deva/qa/check-branch-commit.cjs             # pre-commit 模式
 *   node .deva/qa/check-branch-commit.cjs --prepare [消息文件]   # prepare-commit-msg 模式
 *   node .deva/qa/check-branch-commit.cjs --self-test
 *   node .deva/qa/check-branch-commit.cjs --explain
 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const PROTECTED = Object.freeze(['main', 'dev'])

const isProtected = (branch) => PROTECTED.includes(branch)

/**
 * 纯函数：该不该拒绝这次提交。
 * @param {string} branch     当前分支（detached 时为 'HEAD'）
 * @param {boolean} inMerge   是否存在 MERGE_HEAD
 * @param {boolean} mode      是否为 prepare-commit-msg 模式
 * @param {boolean} inSequencer  是否存在 CHERRY_PICK_HEAD / REVERT_HEAD
 * @returns {{reject: boolean, reason: string}}
 */
function decide(branch, inMerge, mode, inSequencer) {
  if (!isProtected(branch)) return { reject: false, reason: 'not-protected' }
  if (inMerge) return { reject: false, reason: 'merge-in-progress' }
  if (mode && !inSequencer) return { reject: false, reason: 'prepare-not-sequencer' }
  return {
    reject: true,
    reason: mode ? `cherry-pick-on-${branch}` : `direct-commit-on-${branch}`,
  }
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

function readState(cwd, msgFile) {
  let branch
  try {
    branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
  } catch {
    return null // 新仓库，尚无提交
  }
  if (!branch) return null
  let inMerge = false
  try {
    runGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd)
    inMerge = true
  } catch {}
  let inSequencer = false
  for (const marker of ['CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    try {
      runGit(['rev-parse', '-q', '--verify', marker], cwd)
      inSequencer = true
    } catch {}
  }
  /*
   * git 2.55 实测：**无冲突的 revert 不写 REVERT_HEAD**，只在 COMMIT_EDITMSG 首行写 `Revert "…"`；
   * 有冲突的 revert 才留 REVERT_HEAD（`git revert --continue` 时 prepare 能看到它）。
   * prepare 模式收到消息文件路径时，靠首行补判，「无冲突 revert 也不放过去」。
   * 只在 prepare 模式读（pre-commit 模式不传 msgFile），普通提交不受影响。
   */
  if (!inSequencer && msgFile) {
    try {
      const first = fs.readFileSync(path.resolve(cwd, msgFile), 'utf8').split(/\r?\n/, 1)[0]
      if (/^Revert "/.test(first)) inSequencer = true
    } catch {}
  }
  return { branch, inMerge, inSequencer }
}

function messageFor(branch, mode) {
  return [
    `拒绝提交：当前在 ${branch} 分支上${mode ? ' cherry-pick / revert' : '直接提交'}，而 ${branch} 只接受合并。`,
    '',
    '  · 日常开发：先开主题分支再提交——git switch -c feat/<name>（小修复用 fix/<name>）',
    '  · 改动已经在 main / dev 的工作区里：git switch -c feat/<name>，改动会跟着过去',
    '  · 合入 dev：在 dev 上做 git merge（合并进行中会自动放行）',
    '  · 发版：dev → main 同样走 git merge（合并进行中会自动放行）',
    '',
    'main 与 dev 都只接受合并：dev 是集成线、main 是发布线，都不在上面直接开发或提交。',
    '规则与理由见 docs/development-branches.md「四个方向，别弄反」。',
    '绕过（已知，不代表允许）：git commit --no-verify',
  ].join('\n')
}

function runSelfTest() {
  const cases = [
    // [branch, inMerge, mode, inSequencer, 期待 reject, 说明]
    ['main', false, false, false, true, 'main 上直接 commit 必须拒'],
    ['main', true, false, false, false, 'main 上 merge 中必须放行'],
    ['main', false, true, true, true, 'main 上 cherry-pick / revert 必须拒'],
    ['main', false, true, false, false, 'main 上 prepare 模式无 sequencer 时放行（--no-verify 不被误伤）'],
    ['main', true, true, true, false, 'main 上 merge 中的 prepare 仍放行'],
    ['dev', false, false, false, true, 'dev 上直接 commit 必须拒'],
    ['dev', true, false, false, false, 'dev 上 merge 中必须放行'],
    ['dev', false, true, true, true, 'dev 上 cherry-pick / revert 必须拒'],
    ['dev', false, true, false, false, 'dev 上 prepare 模式无 sequencer 时放行（--no-verify 不被误伤）'],
    ['dev', true, true, true, false, 'dev 上 merge 中的 prepare 仍放行'],
    ['feat/x', false, false, false, false, 'feat 分支不受影响'],
    ['fix/x', false, false, false, false, 'fix 分支不受影响'],
    ['chore/x', false, false, false, false, 'chore 分支不受影响'],
    ['HEAD', false, false, false, false, 'detached HEAD（CI）放行'],
    ['mainx', false, false, false, false, '前缀相似的分支不能误伤（mainx）'],
    ['develop', false, false, false, false, '前缀相似的分支不能误伤（develop）'],
  ]
  let fails = 0
  for (const [branch, inMerge, mode, inSequencer, want, why] of cases) {
    const r = decide(branch, inMerge, mode, inSequencer)
    const pass = r.reject === want
    if (!pass) fails++
    console.log(
      `${pass ? 'PASS' : 'FAIL'} ${why} :: branch=${branch} merge=${inMerge} prepare=${mode} seq=${inSequencer} → reject=${r.reject}(${r.reason})`
    )
  }
  // 文案检查：拦住时必须说清 main / dev 只接受合并，日常开发给 feat/<name> / fix/<name> 而不是 dev。
  const msgChecks = [
    ['main 文案点明 main 只接受合并', messageFor('main', false).includes('main 只接受合并')],
    ['dev 文案点明 dev 只接受合并', messageFor('dev', false).includes('dev 只接受合并')],
    ['文案点明 main 与 dev 都只接受合并', messageFor('dev', false).includes('main 与 dev 都只接受合并')],
    [
      '文案给出 feat/<name> 与 fix/<name>',
      messageFor('dev', false).includes('feat/<name>') && messageFor('dev', false).includes('fix/<name>'),
    ],
    ['不把 dev 写成日常开发示例', !/git (switch|checkout)[^\n]*\bdev\b/.test(messageFor('dev', false))],
    ['prepare 文案说明 cherry-pick / revert', messageFor('dev', true).includes('cherry-pick / revert')],
  ]
  for (const [why, pass] of msgChecks) {
    if (!pass) fails++
    console.log(`${pass ? 'PASS' : 'FAIL'} ${why}`)
  }
  return fails
}

function main() {
  const argv = process.argv.slice(2)
  const mode = argv.includes('--prepare')
  // prepare 模式下 hook 透传 git 的 $1（消息文件路径），用于补判无冲突 revert（见 readState）。
  const prepareIdx = argv.indexOf('--prepare')
  const rawMsgFile = prepareIdx >= 0 ? argv[prepareIdx + 1] : undefined
  const msgFile = rawMsgFile && !rawMsgFile.startsWith('--') ? rawMsgFile : undefined

  if (argv.includes('--self-test')) {
    process.exit(runSelfTest() > 0 ? 1 : 0)
  }

  const state = readState(process.cwd(), mode ? msgFile : undefined)
  if (!state) {
    console.log('PASS 读不到当前分支（新仓库？），不拦')
    process.exit(0)
  }

  const r = decide(state.branch, state.inMerge, mode, state.inSequencer)

  if (argv.includes('--explain')) {
    console.log(
      `branch=${state.branch} merge=${state.inMerge} prepare=${mode} seq=${state.inSequencer} → reject=${r.reject}(${r.reason})`
    )
    process.exit(0)
  }

  if (!r.reject) process.exit(0)

  process.stderr.write(messageFor(state.branch, mode) + '\n')
  process.exit(1)
}

module.exports = { decide, PROTECTED, readState }

if (require.main === module) main()
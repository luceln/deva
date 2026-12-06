#!/usr/bin/env node
/**
 * 提交分支校验（#30）——`pre-commit` 与 `prepare-commit-msg` 共用的唯一实现。
 *
 * ## 守什么
 *
 * **main 只接受合并。** 在 main 上直接 `git commit` 一律拒绝；merge 进行中放行。
 *
 * ## 为什么需要它（真实事故）
 *
 * 一次发版后切回 main 忘了切走，`#26/#27/#28` 的 5 个功能提交全落在**本地 main** 上、
 * dev 落后；事后靠 cherry-pick + reset 才修回。
 *
 * 这类事故在提交那一刻没有任何征兆：文件能改、类型能过、提交能成，
 * 只有「分支名」这一个维度错了——而它原来不在任何检查里。
 * 所以这个判据不看代码、不看提交信息，只看几个 git 状态位。
 *
 * ## 两个 hook，各拦一类
 *
 *   pre-commit           —— 拦「main 上直接 commit」。
 *   prepare-commit-msg   —— 拦「main 上 cherry-pick / revert」。
 *                           为什么不能只靠 pre-commit：实测 git 2.55 里
 *                           `git cherry-pick` **不触发** pre-commit，只触发 prepare-commit-msg。
 *                           而 `--no-verify` 只跳过 pre-commit / commit-msg，不跳过 prepare，
 *                           所以 prepare 这一侧必须**只在真有 CHERRY_PICK_HEAD / REVERT_HEAD 时才拦**，
 *                           否则 `--no-verify` 会被误伤。
 *
 * ## 放行的四种
 *
 *   1. 非 main（dev / feat/<name> / chore/…）。
 *   2. merge 进行中（存在 `MERGE_HEAD`）——发版 dev→main 就是 merge，拦掉它等于拦掉发版。
 *   3. detached HEAD（CI 里 checkout 到具体 sha 的常态）。
 *   4. `--no-verify`——已知且接受的绕过，不假装能绝育。
 *
 * ## 用法
 *
 *   node .deva/qa/check-branch-commit.cjs             # pre-commit 模式
 *   node .deva/qa/check-branch-commit.cjs --prepare   # prepare-commit-msg 模式
 *   node .deva/qa/check-branch-commit.cjs --self-test
 *   node .deva/qa/check-branch-commit.cjs --explain
 */
'use strict'
const { execFileSync } = require('node:child_process')

const PROTECTED = 'main'

/**
 * 纯函数：该不该拒绝这次提交。
 * @param {string} branch     当前分支（detached 时为 'HEAD'）
 * @param {boolean} inMerge   是否存在 MERGE_HEAD
 * @param {boolean} mode      是否为 prepare-commit-msg 模式
 * @param {boolean} inSequencer  是否存在 CHERRY_PICK_HEAD / REVERT_HEAD
 * @returns {{reject: boolean, reason: string}}
 */
function decide(branch, inMerge, mode, inSequencer) {
  if (branch !== PROTECTED) return { reject: false, reason: 'not-protected' }
  if (inMerge) return { reject: false, reason: 'merge-in-progress' }
  if (mode && !inSequencer) return { reject: false, reason: 'prepare-not-sequencer' }
  return {
    reject: true,
    reason: mode ? 'cherry-pick-on-main' : 'direct-commit-on-main',
  }
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

function readState(cwd) {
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
  return { branch, inMerge, inSequencer }
}

const MESSAGE = [
  '拒绝提交：当前在 main 分支上直接提交，而 main 只接受合并。',
  '',
  '  · 日常开发在 dev 或 feat/<name> 上提交：git switch dev',
  '  · 已有改动要带走：git switch -c feat/<name>（改动会跟着过去）',
  '  · 发版：dev → main 走 git merge（合并进行中会自动放行）',
  '',
  '规则与理由见 docs/development-branches.md「三个方向，别弄反」。',
  '绕过（已知，不代表允许）：git commit --no-verify',
].join('\n')

function runSelfTest() {
  const cases = [
    // [branch, inMerge, mode, inSequencer, 期待 reject, 说明]
    ['main', false, false, false, true, 'main 上直接 commit 必须拒'],
    ['main', true, false, false, false, 'main 上 merge 中必须放行'],
    ['dev', false, false, false, false, 'dev 上 commit 不受影响'],
    ['feat/x', false, false, false, false, 'feat 分支不受影响'],
    ['HEAD', false, false, false, false, 'detached HEAD（CI）放行'],
    ['mainx', false, false, false, false, '前缀相似的分支不能误伤'],
    ['main', false, true, true, true, 'main 上 cherry-pick 必须拒'],
    ['main', false, true, false, false, 'prepare 模式无 sequencer 时放行（--no-verify 不被误伤）'],
    ['main', true, true, true, false, 'merge 中的 prepare 仍放行'],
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
  return fails
}

function main() {
  const argv = process.argv.slice(2)
  const mode = argv.includes('--prepare')

  if (argv.includes('--self-test')) {
    process.exit(runSelfTest() > 0 ? 1 : 0)
  }

  const state = readState(process.cwd())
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

  process.stderr.write(MESSAGE + '\n')
  process.exit(1)
}

module.exports = { decide, PROTECTED, readState }

if (require.main === module) main()
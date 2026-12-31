#!/usr/bin/env node
/**
 * `check-branch-commit.cjs` 的**端到端判据**（#30）：在临时仓库里真跑 git commit，验 hook 行为。
 *
 * ## 为什么必须在临时仓库里跑
 *
 * 要验的是「真提交被拦」，就必须真的 `git commit`。在本仓库的 dev/main 上试会制造垃圾提交，
 * 在 main 上试更是把本来要防的事故手动复现一遍。所以每个场景都**新建一个临时仓库**，
 * 把 `.githooks/pre-commit` 与规则脚本按真实相对路径拷进去、设 `core.hooksPath`，
 * 跑完即删——验的是「装了这套 hook 之后 git 真的这么反应」，不是「函数返回值对不对」。
 *
 * ## 覆盖的场景（每条都要真提交一次）
 *
 *   T1 main 上直接 commit        → 拒绝（非零 + 提示文案）
 *   T2 main 上 merge 后 commit   → 放行（MERGE_HEAD 存在）
 *   T3 dev 上直接 commit         → 拒绝（非零 + 提示文案）
 *   T4 dev 上 merge 后 commit    → 放行（MERGE_HEAD 存在）
 *   T5 main 上 cherry-pick       → 拒绝（不产生 MERGE_HEAD，只产生 CHERRY_PICK_HEAD）
 *   T6 dev 上 cherry-pick        → 拒绝
 *   T7 dev 上 revert             → 拒绝（无冲突 revert 不写 REVERT_HEAD，靠消息首行 `Revert "` 补判）
 *   T8 main 上 --no-verify       → 放行（**已知绕过，如实验证，不谎称拦住**）
 *   T9 detached HEAD 上 commit   → 放行（CI 场景）
 *   T10 同一状态连跑两次         → 两次结论一致，且第一次没留下提交
 *   T11 全新仓库首次 commit      → 放行（unborn HEAD）
 *
 * ## 反向验证（改 hook 之后必须跑）
 *
 * `--rule <path>` 指定另一份规则实现，用来验证这套判据**会红**：
 *
 *   node .deva/qa/accept-branch-commit.cjs --rule /tmp/mut-a/check-branch-commit.cjs
 *     mut-a：分支判断改成永不拒绝 → T1 必须 FAIL
 *   node .deva/qa/accept-branch-commit.cjs --rule /tmp/mut-b/check-branch-commit.cjs
 *     mut-b：删掉 MERGE_HEAD 放行 → T2 必须 FAIL
 *   mut-c：PROTECTED 只留 main → T3、T6、T7 必须 FAIL
 *   mut-d：去掉 prepare 模式的消息首行 revert 补判 → T7 必须 FAIL
 *
 * 参数：
 *   --rule <path>  规则脚本路径（默认 .deva/qa/check-branch-commit.cjs）
 *   --hook <path>  hook 脚本路径（默认 .githooks/pre-commit）
 *   --keep         保留临时仓库（排查用，会打印路径）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const REPO = path.resolve(__dirname, '..', '..')
const argv = process.argv.slice(2)
const argOf = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : null
}
const RULE_SRC = argOf('--rule') || path.join(REPO, '.deva', 'qa', 'check-branch-commit.cjs')
const HOOK_MAIN = argOf('--hook') || path.join(REPO, '.githooks', 'pre-commit')
const HOOK_PREPARE = path.join(REPO, '.githooks', 'prepare-commit-msg')
const KEEP = argv.includes('--keep')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`)
}

const TEMPS = []
const cleanup = () => {
  if (KEEP) return
  for (const d of TEMPS) {
    try {
      fs.rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/** 跑一条 git 命令，返回 {code, out, err}；不抛。 */
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' }
}

/** 建一个装好 hook 的临时仓库：main 上有初始提交，另有 side 分支一条待合/待摘的提交。 */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-hook-'))
  TEMPS.push(dir)

  // 初始化（--initial-branch 太新的 git 才支持，先 init 再 symbolic-ref 更稳）
  git(dir, ['init', '-q'])
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  // 关掉签名，免得全局 gpgsign 让临时提交失败
  git(dir, ['config', 'commit.gpgsign', 'false'])
  git(dir, ['config', 'user.email', 'qa@example.invalid'])
  git(dir, ['config', 'user.name', 'qa'])

  // 按真实相对路径装 hook（此时还没设 hooksPath，下面的 setup 提交不会触发它）
  fs.mkdirSync(path.join(dir, '.githooks'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.deva', 'qa'), { recursive: true })
  fs.copyFileSync(HOOK_MAIN, path.join(dir, '.githooks', 'pre-commit'))
  fs.copyFileSync(HOOK_PREPARE, path.join(dir, '.githooks', 'prepare-commit-msg'))
  fs.copyFileSync(RULE_SRC, path.join(dir, '.deva', 'qa', 'check-branch-commit.cjs'))
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(dir, '.githooks', 'pre-commit'), 0o755)
    fs.chmodSync(path.join(dir, '.githooks', 'prepare-commit-msg'), 0o755)
  }

  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n')
  git(dir, ['add', 'a.txt'])
  git(dir, ['commit', '-q', '-m', 'init'])

  // side 分支：自带一条提交，供 merge / cherry-pick 使用
  git(dir, ['switch', '-q', '-c', 'side'])
  fs.writeFileSync(path.join(dir, 'b.txt'), 'side\n')
  git(dir, ['add', 'b.txt'])
  git(dir, ['commit', '-q', '-m', 'side work'])
  git(dir, ['switch', '-q', 'main'])

  // 装 hook（此后所有提交都过它）
  git(dir, ['config', 'core.hooksPath', '.githooks'])
  return dir
}

/** 在 dir 里写一个文件并暂存 */
function stage(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content)
  git(dir, ['add', name])
}

const headOf = (dir) => git(dir, ['rev-parse', 'HEAD']).out.trim()

/* ── T1：main 上直接提交必须被拒 ─────────────────────────── */
{
  const dir = makeRepo()
  const before = headOf(dir)
  stage(dir, 'c.txt', 'x\n')
  const r = git(dir, ['commit', '-m', 'feat: 直接提交 #30 / direct commit'])
  const text = r.out + r.err
  const rejected = r.code !== 0
  const saidIt = text.includes('拒绝提交') && text.includes('main 只接受合并')
  const noCommit = headOf(dir) === before
  if (rejected && saidIt && noCommit) {
    ok('T1 main 上直接 commit 被拒', `exit=${r.code}，提示命中，HEAD 未移动`)
  } else {
    bad(
      'T1 main 上直接 commit 被拒',
      `exit=${r.code} 拒绝=${rejected} 提示=${saidIt} HEAD未动=${noCommit}`
    )
    console.log(text.trim())
  }
}

/* ── T2：main 上 merge 后 commit 必须放行 ───────────────── */
{
  const dir = makeRepo()
  const m = git(dir, ['merge', '--no-ff', '--no-commit', 'side'])
  if (m.code !== 0) {
    bad('T2 main 上 merge 后 commit 放行', `前置 merge 失败：${(m.out + m.err).trim()}`)
  } else {
    const r = git(dir, ['commit', '-m', 'Merge branch side into main'])
    if (r.code === 0) ok('T2 main 上 merge 后 commit 放行', 'MERGE_HEAD 存在 → exit=0')
    else bad('T2 main 上 merge 后 commit 放行', `应放行却拒：${(r.out + r.err).trim()}`)
  }
}

/* ── T3：dev 上直接提交必须被拒 ─────────────────────────── */
{
  const dir = makeRepo()
  git(dir, ['switch', '-q', '-c', 'dev'])
  const before = headOf(dir)
  stage(dir, 'd.txt', 'y\n')
  const r = git(dir, ['commit', '-m', 'feat: dev 上直接提交 #30 / direct commit on dev'])
  const text = r.out + r.err
  const rejected = r.code !== 0
  const saidIt =
    text.includes('拒绝提交') &&
    text.includes('dev 只接受合并') &&
    text.includes('feat/<name>') &&
    text.includes('fix/<name>') &&
    !text.includes('git switch dev')
  const noCommit = headOf(dir) === before
  if (rejected && saidIt && noCommit) {
    ok('T3 dev 上直接 commit 被拒', `exit=${r.code}，提示命中，HEAD 未移动`)
  } else {
    bad(
      'T3 dev 上直接 commit 被拒',
      `exit=${r.code} 拒绝=${rejected} 提示=${saidIt} HEAD未动=${noCommit}`
    )
    console.log(text.trim())
  }
}

/* ── T4：dev 上 merge 后 commit 必须放行 ───────────────── */
{
  const dir = makeRepo()
  git(dir, ['switch', '-q', '-c', 'dev'])
  const m = git(dir, ['merge', '--no-ff', '--no-commit', 'side'])
  if (m.code !== 0) {
    bad('T4 dev 上 merge 后 commit 放行', `前置 merge 失败：${(m.out + m.err).trim()}`)
  } else {
    const r = git(dir, ['commit', '-m', 'Merge branch side into dev'])
    if (r.code === 0) ok('T4 dev 上 merge 后 commit 放行', 'MERGE_HEAD 存在 → exit=0')
    else bad('T4 dev 上 merge 后 commit 放行', `应放行却拒：${(r.out + r.err).trim()}`)
  }
}

/* ── T5：main 上 cherry-pick 必须被拒 ───────────────────── */
{
  const dir = makeRepo()
  const sideSha = git(dir, ['rev-parse', 'side']).out.trim()
  const before = headOf(dir)
  const r = git(dir, ['cherry-pick', sideSha])
  const text = r.out + r.err
  const rejected = r.code !== 0
  const noCommit = headOf(dir) === before
  if (rejected && noCommit) {
    ok('T5 main 上 cherry-pick 被拒', `exit=${r.code}，HEAD 未移动`)
  } else {
    bad('T5 main 上 cherry-pick 被拒', `exit=${r.code} 拒绝=${rejected} HEAD未动=${noCommit}`)
    console.log(text.trim())
  }
}

/* ── T6：dev 上 cherry-pick 必须被拒 ────────────────────── */
{
  const dir = makeRepo()
  git(dir, ['switch', '-q', '-c', 'dev'])
  const sideSha = git(dir, ['rev-parse', 'side']).out.trim()
  const before = headOf(dir)
  const r = git(dir, ['cherry-pick', sideSha])
  const text = r.out + r.err
  const rejected = r.code !== 0
  const saidIt = text.includes('拒绝提交') && text.includes('dev 只接受合并')
  const noCommit = headOf(dir) === before
  if (rejected && saidIt && noCommit) {
    ok('T6 dev 上 cherry-pick 被拒', `exit=${r.code}，提示命中，HEAD 未移动`)
  } else {
    bad(
      'T6 dev 上 cherry-pick 被拒',
      `exit=${r.code} 拒绝=${rejected} 提示=${saidIt} HEAD未动=${noCommit}`
    )
    console.log(text.trim())
  }
}

/* ── T7：dev 上 revert 必须被拒（REVERT_HEAD）────────────── */
{
  const dir = makeRepo()
  git(dir, ['switch', '-q', '-c', 'dev'])
  // 先绕过高门在 dev 上造一条提交，作为 revert 的对象
  stage(dir, 'r.txt', 'r\n')
  const seeded = git(dir, ['commit', '--no-verify', '-q', '-m', 'chore: 准备 revert 的提交 / seed for revert'])
  if (seeded.code !== 0) {
    bad('T7 dev 上 revert 被拒', `前置 seed 提交失败：${(seeded.out + seeded.err).trim()}`)
  } else {
    const before = headOf(dir)
    const r = git(dir, ['revert', '--no-edit', 'HEAD'])
    const text = r.out + r.err
    const rejected = r.code !== 0
    const saidIt = text.includes('拒绝提交') && text.includes('dev 只接受合并')
    const noCommit = headOf(dir) === before
    if (rejected && saidIt && noCommit) {
      ok('T7 dev 上 revert 被拒', `exit=${r.code}，提示命中，HEAD 未移动`)
    } else {
      bad(
        'T7 dev 上 revert 被拒',
        `exit=${r.code} 拒绝=${rejected} 提示=${saidIt} HEAD未动=${noCommit}`
      )
      console.log(text.trim())
    }
  }
}

/* ── T8：--no-verify 能绕过（已知且接受，如实记录）─────── */
{
  const dir = makeRepo()
  stage(dir, 'e.txt', 'z\n')
  const r = git(dir, ['commit', '--no-verify', '-q', '-m', 'feat: 绕过 #30 / bypass'])
  if (r.code === 0) ok('T8 --no-verify 能绕过', 'exit=0（已知绕过，如实验证）')
  else bad('T8 --no-verify 能绕过', `应能绕过却仍被拒：${(r.out + r.err).trim()}`)
}

/* ── T9：detached HEAD 不受影响（CI 场景）───────────────── */
{
  const dir = makeRepo()
  const det = git(dir, ['checkout', '-q', '--detach'])
  if (det.code !== 0) {
    bad('T9 detached HEAD commit 放行', `前置 detach 失败：${(det.out + det.err).trim()}`)
  } else {
    stage(dir, 'f.txt', 'w\n')
    const r = git(dir, ['commit', '-q', '-m', 'feat: detached #30 / detached commit'])
    if (r.code === 0) ok('T9 detached HEAD commit 放行', 'abbrev-ref=HEAD → exit=0')
    else bad('T9 detached HEAD commit 放行', `应放行却拒：${(r.out + r.err).trim()}`)
  }
}

/* ── T10：同一状态连跑两次，结论一致且第一次没留提交 ─────── */
{
  const dir = makeRepo()
  const before = headOf(dir)
  stage(dir, 'g.txt', 'v\n')
  const a = git(dir, ['commit', '-m', 'feat: 第一次 #30 / first'])
  const b = git(dir, ['commit', '-m', 'feat: 第二次 #30 / second'])
  const same = a.code !== 0 && b.code !== 0
  const noCommit = headOf(dir) === before
  if (same && noCommit) ok('T10 连跑两次结论一致', `两次 exit=${a.code}/${b.code}，HEAD 未动`)
  else bad('T10 连跑两次结论一致', `exit=${a.code}/${b.code} HEAD未动=${noCommit}`)
}

/* ── T11：全新仓库（尚无提交）首次 commit 不能崩 ─────────── */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-hook-new-'))
  TEMPS.push(dir)
  git(dir, ['init', '-q'])
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  git(dir, ['config', 'user.email', 'qa@example.invalid'])
  git(dir, ['config', 'user.name', 'qa'])
  fs.mkdirSync(path.join(dir, '.githooks'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.deva', 'qa'), { recursive: true })
  fs.copyFileSync(HOOK_MAIN, path.join(dir, '.githooks', 'pre-commit'))
  fs.copyFileSync(HOOK_PREPARE, path.join(dir, '.githooks', 'prepare-commit-msg'))
  fs.copyFileSync(RULE_SRC, path.join(dir, '.deva', 'qa', 'check-branch-commit.cjs'))
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(dir, '.githooks', 'pre-commit'), 0o755)
    fs.chmodSync(path.join(dir, '.githooks', 'prepare-commit-msg'), 0o755)
  }
  git(dir, ['config', 'core.hooksPath', '.githooks'])
  stage(dir, 'a.txt', 'first\n')
  const r = git(dir, ['commit', '-q', '-m', 'init'])
  if (r.code === 0) ok('T11 全新仓库首次 commit 不被卡', 'unborn HEAD → exit=0')
  else bad('T11 全新仓库首次 commit 不被卡', `首个提交被拦：${(r.out + r.err).trim()}`)
}

cleanup()
console.log(`\n结果：PASS ${pass} / FAIL ${fail}（rule=${path.relative(REPO, RULE_SRC) || RULE_SRC}）`)
process.exit(fail > 0 ? 1 : 0)
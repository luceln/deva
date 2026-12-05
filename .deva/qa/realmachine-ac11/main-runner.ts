/**
 * 真机验证 AC11：删掉工作区之后，**目录没了、分支还在、那次提交仍能找到**（W6）。
 *
 * ## 验什么
 *
 * ① 建一个工作区、在里面提交一次 → 记下 sha
 * ② 像用户那样**不传 `deleteBranch`** 删掉它（这才是默认语义）
 * ③ 目录真的没了
 * ④ 分支还在（`git branch --list` 有它）
 * ⑤ 那次提交仍能找到（`git rev-parse refs/heads/<branch>` 是同一个 sha、`git log` 能看到那条 message）
 * ⑥ 反面：显式传 `deleteBranch: true` 时分支才真的没了
 *
 * ## 为什么必须真机
 *
 * 默认值在 `remove.ts` 里、副作用是真实 `git branch -D` 子进程。node 里 mock 一遍等于测 mock 自己。
 * 而且 AC11 的判据就是「用户删完之后 git 里剩下什么」，那只能问真 git。
 *
 * ## 隔离（沿用 `.deva/qa/realmachine-worktree-root` 已验证的做法）
 *
 *   1. electron.exe 用**真实** USERPROFILE/APPDATA 启动 —— 启动前改会让 Electron 33
 *      静默退出 0x80000003（项目已实测）。
 *   2. `app.whenReady()` 之后改写 `process.env.USERPROFILE` / `HOME`，
 *      并 `app.setPath('appData')` **与** `setPath('userData')` 同时指到临时目录。
 *   3. `DEVA_HOME` 由 run-real.cjs 在 spawn 时指到临时目录（`getDevaHome()` 第一次读就缓存）。
 */
import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { execFileSync } from 'child_process'

import { createWorktree } from '../../../apps/desktop/src/main/services/worktree/create'
import { removeWorktree } from '../../../apps/desktop/src/main/services/worktree/remove'
import { listRecords } from '../../../apps/desktop/src/main/services/worktree/store'
import { listWorktrees } from '../../../apps/desktop/src/main/services/worktree/list'

const RESULT = process.env.QA_RESULT as string
const ROOT = process.env.QA_ROOT as string
const DEVA_HOME = process.env.DEVA_HOME as string
const FAKE_HOME = path.join(ROOT, 'home')
const FAKE_APPDATA = path.join(ROOT, 'appdata')

let fails = 0
const log = (s: string): void => {
  console.log(s)
  try {
    fs.appendFileSync(RESULT, `${s}\n`)
  } catch {}
}
const pass = (n: string, d = ''): void => log(`PASS ${n}${d ? ` :: ${d}` : ''}`)
const info = (n: string, d = ''): void => log(`INFO ${n}${d ? ` :: ${d}` : ''}`)
const fail = (n: string, d = ''): void => {
  fails++
  log(`FAIL ${n}${d ? ` :: ${d}` : ''}`)
}
const check = (n: string, c: boolean, d = ''): boolean => (c ? pass(n, d) : fail(n, d), c)

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
}

/** 独立夹具仓库：不复用 E:\deva 本身（它有 W9 的未提交 CSS，会让 precheck 判 needsConfirm）。 */
function makeRepo(): string {
  const repo = path.join(ROOT, 'fixture-repo')
  fs.mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'dev'])
  git(repo, ['config', 'user.email', 'qa@example.com'])
  git(repo, ['config', 'user.name', 'QA'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'base'])
  return repo
}

async function main(): Promise<void> {
  const repo = makeRepo()
  info('夹具仓库', repo)

  /* ---------- ① 建工作区 + 提交一次 ---------- */
  const created = await createWorktree({
    repoRoot: repo,
    baseRef: 'dev',
    branch: 'qa-ac11',
    skipDeps: true
  })
  if (!created.ok) {
    fail('① 创建工作区', JSON.stringify(created))
    return
  }
  const wtPath = created.record.path
  const branch = created.record.branch
  info('工作区路径', wtPath)
  info('分支名', branch)

  fs.writeFileSync(path.join(wtPath, 'the-work.txt'), 'precious commit\n')
  git(wtPath, ['add', '-A'])
  git(wtPath, ['commit', '-m', 'feat: the commit that must survive'])
  const shaBefore = git(wtPath, ['rev-parse', 'HEAD']).trim()
  info('提交 sha（删之前）', shaBefore)
  check('①a 提交真的产生了', shaBefore.length === 40, shaBefore)

  /* ---------- ② 不传 deleteBranch 删掉它（默认语义） ---------- */
  const removed = await removeWorktree({ path: wtPath } as { path: string })
  info('remove 结果', JSON.stringify({ ok: removed.ok, dirRemoved: removed.dirRemoved, branchRemoved: removed.branchRemoved, recordRemoved: removed.recordRemoved }))
  info('remove warnings', removed.warnings.join(' | '))
  check('②a 删除返回 ok', removed.ok === true, JSON.stringify(removed.reason ?? ''))

  /* ---------- ③ 目录没了 ---------- */
  check('③a **目录没了**', !fs.existsSync(wtPath), `exists=${fs.existsSync(wtPath)}`)
  check('③b dirRemoved 如实为 true', removed.dirRemoved === true, String(removed.dirRemoved))
  check(
    '③c 记录也清了（列表里不该再有它）',
    !listRecords().some((r) => r.path.toLowerCase() === wtPath.toLowerCase()),
    `records=${listRecords().length}`
  )

  /* ---------- ④ 分支还在 ---------- */
  const branchList = git(repo, ['branch', '--format=%(refname:short)'])
  info('git branch 输出原文', JSON.stringify(branchList))
  check(
    '④a **分支还在**（git branch --list 有它）',
    git(repo, ['branch', '--list', branch]).trim() !== '',
    JSON.stringify(branchList.split('\n').filter(Boolean))
  )
  check('④b branchRemoved 如实为 false', removed.branchRemoved === false, String(removed.branchRemoved))
  check(
    '④c warnings 明说了分支保留（用户才知道东西还在）',
    removed.warnings.some((w) => w.includes('保留')),
    removed.warnings.join(' | ')
  )

  /* ---------- ⑤ 那次提交仍能找到 ---------- */
  const shaAfter = git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]).trim()
  info(`refs/heads/${branch} 现在的 sha`, shaAfter)
  check('⑤a **那次提交仍能找到**（分支指向的 sha 没变）', shaAfter === shaBefore, `${shaAfter} vs ${shaBefore}`)
  const logOut = git(repo, ['log', '--oneline', branch])
  info('git log 输出原文', JSON.stringify(logOut))
  check(
    '⑤b 提交信息还能从 git log 里读到',
    logOut.includes('the commit that must survive'),
    logOut.split('\n')[0]
  )
  check(
    '⑤c 提交里的文件内容也还在（git show）',
    git(repo, ['show', `${shaBefore}:the-work.txt`]).includes('precious commit'),
    ''
  )
  /*
   * ⑤d：这个分支**没有**被那个工作区「藏」起来 —— 它在 git 眼里是普通的本地分支，
   * 用户可以直接 `git switch qa-ac11` 接着干，或 `git merge qa-ac11` 合回 dev。
   */
  check(
    '⑤d 分支能直接检出（用户还能接着用）',
    (() => {
      try {
        git(repo, ['rev-parse', '--verify', `${branch}^{commit}`])
        return true
      } catch {
        return false
      }
    })(),
    ''
  )

  /* ---------- ⑥ 反面：显式 true 时才删分支 ---------- */
  const second = await createWorktree({
    repoRoot: repo,
    baseRef: 'dev',
    branch: 'qa-ac11-b',
    skipDeps: true
  })
  if (!second.ok) {
    fail('⑥ 第二个工作区创建失败', JSON.stringify(second))
  } else {
    const wtB = second.record.path
    fs.writeFileSync(path.join(wtB, 'b.txt'), 'b\n')
    git(wtB, ['add', '-A'])
    git(wtB, ['commit', '-m', 'b commit'])
    const rmB = await removeWorktree({ path: wtB, deleteBranch: true } as { path: string; deleteBranch: boolean })
    check('⑥a 显式 deleteBranch:true 时 ok', rmB.ok === true, JSON.stringify(rmB.reason ?? ''))
    check('⑥b 显式 deleteBranch:true 时分支真的没了', rmB.branchRemoved === true, String(rmB.branchRemoved))
    check(
      '⑥c 显式删分支时 git 里也没有了',
      git(repo, ['branch', '--list', 'qa-ac11-b']).trim() === '',
      JSON.stringify(git(repo, ['branch', '--format=%(refname:short)']).split('\n').filter(Boolean))
    )
    check(
      '⑥d 显式删分支时把 sha 记进 warnings（事后可 git branch <name> <sha> 找回）',
      rmB.warnings.some((w) => w.includes('已删除分支')),
      rmB.warnings.join(' | ')
    )
  }

  /* ---------- ⑦ 列表侧：删完之后列表不再有它，但分支还在 ---------- */
  const snap = await listWorktrees()
  check(
    '⑦a 工作区列表里已经没有它',
    !snap.items.some((v) => v.path.toLowerCase() === wtPath.toLowerCase()),
    `items=${snap.items.length}`
  )

  log(`=== 结束：FAIL ${fails} ===`)
}

app
  .whenReady()
  .then(() => {
    process.env.USERPROFILE = FAKE_HOME
    process.env.HOME = FAKE_HOME
    for (const key of ['appData', 'userData'] as const) {
      try {
        app.setPath(key, FAKE_APPDATA)
      } catch (e) {
        log(`INFO app.setPath('${key}') 失败：${(e as Error).message}`)
      }
    }
    fs.mkdirSync(FAKE_HOME, { recursive: true })
    fs.mkdirSync(FAKE_APPDATA, { recursive: true })
    fs.mkdirSync(DEVA_HOME, { recursive: true })
    return main()
  })
  .then(() => app.exit(fails === 0 ? 0 : 1))
  .catch((e) => {
    fail('真机场景抛异常', (e as Error)?.stack?.split('\n').slice(0, 10).join(' / ') ?? String(e))
    log(`=== 结束：FAIL ${fails} ===`)
    app.exit(1)
  })
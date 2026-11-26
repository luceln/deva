/**
 * 真机验证 AC10：把子会话的活合回主分支后，工作区还在（记录还在、目录还在、能继续用）。
 *
 * ## 验什么
 *
 * AC10 · 合并后工作区仍在：合并成功之后
 *   ① `worktrees.json` 里那条记录还在（没被 `removeRecord` 摘掉）
 *   ② 工作区目录还在磁盘上（没被删）
 *   ③ `git worktree list` 里还列着它（不是「记录还在但 worktree 已摘」）
 *   ④ `listWorktrees()` 的列表里它还在，且 state 是可用态（不是 dir-missing）
 *   ⑤ 合并本身确实做成了（主分支上有那个提交）——否则「工作区还在」是废话
 *   ⑥ 工作区还能继续用：在它里面提交一个新文件，再合一次，仍成功
 *   ⑦ 期间没有任何 `removeWorktree` 被调用（用 `remove.ts` 的副产物判：记录与目录都在）
 *
 * ## 为什么必须真机
 *
 * `worktrees.json` 走 `store.ts` 的模块级内存缓存，`merge.ts` 的路径全是真实 `git` 子进程。
 * 在 node 里 mock 一遍等于测自己写的 mock，证不出「合并之后磁盘上是什么样」。
 *
 * ## 隔离（沿用 `.deva/qa/realmachine-worktree-root` 已验证的做法）
 *
 *   1. electron.exe 用**真实** USERPROFILE/APPDATA 启动 —— 启动前改会让 Electron 33
 *      静默退出 0x80000003（项目已实测）。
 *   2. `app.whenReady()` 之后改写 `process.env.USERPROFILE` / `HOME`，
 *      并 `app.setPath('appData')` **与** `setPath('userData')` 同时指到临时目录。
 *   3. `DEVA_HOME` 由 run-real.cjs 在 spawn 时指到临时目录（`getDevaHome()` 第一次读就缓存）。
 *
 * 结果：真实 `C:\Users\lucel\.deva`、`~/.deva-plus`、`%APPDATA%\@deva` 一个字节不碰。
 */
import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { execFileSync } from 'child_process'

import { createWorktree } from '../../../apps/desktop/src/main/services/worktree/create'
import { mergeWorktree, setMergeTarget } from '../../../apps/desktop/src/main/services/worktree/merge'
import { listWorktrees } from '../../../apps/desktop/src/main/services/worktree/list'
import { listRecords, removeRecord } from '../../../apps/desktop/src/main/services/worktree/store'
import { removeWorktree } from '../../../apps/desktop/src/main/services/worktree/remove'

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

/** 归一化比较：Windows 大小写不敏感、尾斜杠不敏感。 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** 跑一次 git（失败直接抛，因为夹具搭不起来就不该继续）。 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
}

/**
 * 搭夹具：一个真 git 仓库（`dev` 为基线，`feature` 是工作区分支）。
 *
 * ## 为什么另建而不直接在本仓库跑
 *
 * **不是**因为主目录脏会挡住创建——`createWorktree` 支持 `confirmedDirty: true`（`create.ts:27`），
 * 界面 `NewWorktreePicker.tsx:412` 就是这么用的，脏并不构成阻断。早期版本这里写的是这个理由，
 * 错了：R1 审查实测 `confirmedDirty` 能绕开，并改用 `git clone --shared E:/deva` 跑完整链路
 * 21 条全 PASS（还多验了 target 带 node_modules、工作区造 node_modules 后 status 仍干净等三项）。
 *
 * 真实理由只有一条：**本脚本要反复删建工作区、提交、合并**，跑在 `E:/deva` 本体上会不断
 * 改写本仓库的 `dev` 分支与 `worktrees.json`，和正在进行的开发互相干扰。独立夹具把这份
 * 副作用隔离出去，产品代码路径完全同一套实现。
 *
 * 代价要知道：夹具比真实项目干净，**「点进去能继续用」这类界面行为本脚本验不到**
 * （断言全是主进程 API 层，无任何 DOM 动作）。那部分靠 R1 审查的代码路径核对兜住
 * （`focusRoot` 持久化 + `chat.ts:896-902` 重新 trustRoot + merge 只 trustRoot(targetPath)）。
 */
function makeRepo(): { repo: string; base: string } {
  const repo = path.join(ROOT, 'fixture-repo')
  fs.mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-b', 'dev'])
  git(repo, ['config', 'user.email', 'qa@example.com'])
  git(repo, ['config', 'user.name', 'QA'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'base'])
  return { repo, base: git(repo, ['rev-parse', 'HEAD']).trim() }
}

/** 直接读磁盘上的 worktrees.json（绕过内存缓存，这是「真持久化」的证据）。 */
function readStoreFile(): { records: Array<Record<string, unknown>> } {
  const p = path.join(DEVA_HOME, 'worktrees.json')
  if (!fs.existsSync(p)) return { records: [] }
  return JSON.parse(fs.readFileSync(p, 'utf8')) as { records: Array<Record<string, unknown>> }
}

async function main(): Promise<void> {
  const { repo, base } = makeRepo()
  info('夹具仓库', repo)
  info('基线提交', base)

  /* ---------- 1. 建一个工作区 ---------- */
  const created = await createWorktree({
    repoRoot: repo,
    baseRef: 'dev',
    branch: 'qa-ac10',
    skipDeps: true
  })
  if (!created.ok) {
    fail('创建工作区', JSON.stringify(created))
    return
  }
  const wtPath = created.record.path
  info('工作区路径', wtPath)
  check('1a. 工作区目录建出来了', fs.existsSync(wtPath), wtPath)
  {
    const st = readStoreFile()
    const rec = st.records.find((r) => samePath(String(r.path), wtPath))
    check('1b. worktrees.json 里有这条记录（磁盘上）', !!rec, `records=${st.records.length}`)
    info('1c. 记录内容（合并前）', JSON.stringify(rec))
  }

  /* ---------- 2. 在工作区里提交一点活 ---------- */
  fs.writeFileSync(path.join(wtPath, 'work.txt'), 'work from the child session\n')
  git(wtPath, ['add', '-A'])
  git(wtPath, ['commit', '-m', 'feat: child work'])
  const childSha = git(wtPath, ['rev-parse', 'HEAD']).trim()
  info('子分支提交', childSha)

  /* ---------- 3. 设合并目标并合并 ---------- */
  const setRes = setMergeTarget(wtPath, 'dev')
  check('3a. setMergeTarget(dev) 成功', setRes.ok === true, JSON.stringify(setRes))

  const recBefore = readStoreFile()
  info('合并前 records 数', String(recBefore.records.length))

  const merged = await mergeWorktree(wtPath)
  info('merge 结果', JSON.stringify({ ok: merged.ok, upToDate: (merged as { upToDate?: boolean }).upToDate, targetBranch: merged.targetBranch, mergeCommit: (merged as { mergeCommit?: string | null }).mergeCommit }))
  check('3b. 合并成功', merged.ok === true, JSON.stringify((merged as { message?: string }).message ?? ''))

  /* ---------- 4. AC10 的核心断言 ---------- */
  // 合并确实做成了：dev 上有那个提交
  const devLog = git(repo, ['log', '--oneline', 'dev'])
  check('4a. 主分支 dev 上出现了子分支的活', devLog.includes('child work'), devLog.split('\n')[0])
  const devHasFile = (() => {
    try {
      return git(repo, ['show', 'dev:work.txt']).includes('work from the child session')
    } catch {
      return false
    }
  })()
  check('4b. dev 上能读到工作区提交的那个文件', devHasFile)

  // ① 记录还在
  const recAfter = readStoreFile()
  const rec = recAfter.records.find((r) => samePath(String(r.path), wtPath))
  check(
    '4c. **合并后 worktrees.json 里记录还在**（AC10 主体）',
    !!rec,
    `合并前 ${recBefore.records.length} 条 → 合并后 ${recAfter.records.length} 条`
  )
  info('4d. 记录内容（合并后）', JSON.stringify(rec))

  // ② 目录还在
  check('4e. 工作区目录还在磁盘上', fs.existsSync(wtPath), wtPath)

  // ③ git worktree list 里还列着
  const wtList = git(repo, ['worktree', 'list', '--porcelain'])
  const listed = wtList
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .some((l) => samePath(l.slice('worktree '.length).trim(), wtPath))
  check('4f. git worktree list 里还列着它（没被 git 摘掉）', listed, wtList.split('\n').filter((l) => l.startsWith('worktree ')).join(' | '))

  // ④ 列表里它还在，且是可用态
  const snap = await listWorktrees()
  const view = snap.items.find((v) => samePath(v.path, wtPath))
  check('4g. listWorktrees() 的列表里它还在', !!view, `items=${snap.items.length}`)
  if (view) {
    info('4h. 列表项', JSON.stringify({ state: view.state, branch: view.branch, deps: view.deps, mergeGate: view.mergeGate?.mayMerge }))
    check('4i. 它不是 dir-missing（目录确实可用）', view.state !== 'dir-missing', `state=${view.state}`)
  }

  /* ---------- 5. 还能继续用：再提交一次、再合一次 ---------- */
  fs.writeFileSync(path.join(wtPath, 'work2.txt'), 'second round\n')
  git(wtPath, ['add', '-A'])
  git(wtPath, ['commit', '-m', 'feat: child work round 2'])
  const merged2 = await mergeWorktree(wtPath)
  check('5a. 合并后还能继续提交并再合一次', merged2.ok === true, JSON.stringify((merged2 as { message?: string }).message ?? ''))
  check(
    '5b. 第二轮的活也进了 dev',
    git(repo, ['log', '--oneline', 'dev']).includes('round 2'),
    git(repo, ['log', '--oneline', 'dev']).split('\n')[0]
  )
  check('5c. 合并两次之后记录仍然在', !!readStoreFile().records.find((r) => samePath(String(r.path), wtPath)))
  check('5d. 合并两次之后目录仍然在', fs.existsSync(wtPath))

  /* ---------- 6. 对照组：什么时候记录**会**消失（证明上面那几条不是恒真） ---------- */
  /*
   * 这一组是反向验证：如果「记录还在」是恒真的（比如 store 根本不写盘、或这个断言永远成立），
   * 那么显式删除之后它应该**仍然**为真 —— 那样上面的断言就白写了。
   * 这里真的调一次 removeWorktree，确认记录与目录都会消失。
   */
  const removed = await removeWorktree({ path: wtPath, force: true } as { path: string; force: boolean })
  info('对照组 remove 结果', JSON.stringify({ ok: removed.ok, reason: removed.reason, recordRemoved: removed.recordRemoved }))
  check('6a. 显式删除后目录消失（对照，证明上面不是恒真）', !fs.existsSync(wtPath), `exists=${fs.existsSync(wtPath)}`)
  const afterRemove = readStoreFile()
  check(
    '6b. 显式删除后记录消失（对照）',
    !afterRemove.records.some((r) => samePath(String(r.path), wtPath)),
    `records=${afterRemove.records.length}`
  )
  void removeRecord

  log(`=== 结束：FAIL ${fails} ===`)
}

app
  .whenReady()
  .then(() => {
    /*
     * 关键：Electron 已初始化完毕。此时改 USERPROFILE/HOME 与 appData/userData 才有隔离效果，
     * 且不会破坏启动（启动前改会让 Electron 33 静默退出 0x80000003）。
     */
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
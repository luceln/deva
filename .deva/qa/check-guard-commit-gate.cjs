#!/usr/bin/env node
/**
 * 判据：#100 人工审批门（`main/services/quality-guard.ts` 的 `isCommitCommand` / `checkApprovalGate`）
 * + #135 接入 `approval` 档（四档 + commit/push 拆分 + 放行落盘 + 成员继承 + 并发去重）。
 *
 * 锁这些事：
 *   1. `isCommitCommand` 按命令段判：`git commit` / `git push` 认，`echo git commit` 不认，
 *      `cd x && git commit`、`FOO=1 git commit`、`git -C repo commit` 认；复合命令同时含 commit 与 push
 *      （`git commit -m x && git push`）按 `push` 收口（不可逆的那个决定档位）；
 *   2. `run_command` 的 `git commit` 未确认 → 出确认卡；选「确认提交」→ 放行，且**本会话**后续
 *      `git commit` / `board_link_commit`（换轮）不再问；但 `git push` 仍要问（会话级放行按桶记：
 *      `commit` 桶 = `git commit` / `board_link_commit`，`push` 桶单独记）；选「暂不提交」/ 取消 → 不放行；
 *   3. `board_link_commit` 同样要确认；
 *   4. `strict` 档：`board_link_commit` 前本会话没跑过 `Review` → 直接拒并指路 `run_subagent`；
 *      跑过 ≥ 1 轮 → 走确认卡；`standard` 档不要求 Review；
 *   5. 无人值守（`interactive: false`）与子轮（`depth > 0`）不弹卡、直接拒——任何非 off 档都不放行
 *      （排在「已放行」与 auto 自动放行之前：无人值守不吃已放行、也不吃 auto）；
 *   6. `level=off` 档不拦；非提交类命令（`npm test`）不拦；
 *   7. 登记点核对：`loopTools` 的审批门表是 `run_command` + `board_link_commit` 两项，并带
 *      `repoRoot: ctx.memoryScopeRoot`（按仓库记，worktree 会话记到主仓库）；
 *   8. assisted（默认）档：会话内一次（按桶）；确认后 `commit` 桶按仓库落盘（新会话、换大小写 / 斜杠写法
 *      仍记得，别的仓库不串，先后批准两个仓库互不覆盖，坏文件被下一次批准覆盖修复）；`git push` **不吃落盘**
 *      （不可逆，新会话要再问），`commit` 桶的放行也不带给 `push`；已落盘仓库 + 无人值守 / 子轮仍直接拒；
 *      落盘文件坏 / 缺 / 结构不对 / 记录不是带数字 `approvedAt` 的对象 / version 不是 1 → 回落未放行（照问）；
 *      拒绝后重试能再问；
 *   9. auto 档：`git commit` / `board_link_commit` 自动放行不弹卡；`git push` 仍人工问一次（会话内一次）；
 *      复合命令 commit && push 仍弹卡（按 push 收口）；strict 的 Review 轮次要求保留；
 *      无人值守 / 子轮下 commit 与 push 都直接拒；
 *  10. manual 档：每次提交都问（同会话连问、不落盘、有落盘记录也不读）；
 *  11. 成员会话继承主会话的提交放行（不弹卡）；成员放行不向上发牌、不落盘（主会话仍要问）；别的会话不继承；
 *  12. `approval=off`：提交门整道不拦（含无人值守 / 子轮），level 对方案校验 / acceptance 门 / strict
 *      评审的要求照旧；
 *  13. 并发去重：真正会并发的只有「主会话 + 成员会话各跑各的轮」——两者并行提交（`git commit` /
 *      `board_link_commit`）只弹一张确认卡、共享同一次答复（确认全部放行 / 拒绝全部不放行）；卡面写全桶里
 *      出现的动作（混有 `git commit` 与 `board_link_commit` 时两者都写）；`git push` 单独一把（并行
 *      commit + push 出两张卡，不被 commit 的答复顺带放行）；串行形态（生产 loop 里同一步的两次提交是
 *      `for…await` 串行的）靠会话级放行短路，只出一次卡；答复回来即摘牌，manual 下串行仍每次问；
 *  15. 「空」边界：`repoRoot` 为空串 / 纯空白 / 不传（没挂载仓库）→ assisted 首次仍出卡、确认后只记本会话
 *      放行；`commit-approval.json` 不被创建 / 不查；换新会话（等价新进程）仍要重问；
 *  14. approval 配置缺失 / 非法 → 回落 assisted（行为上：首次问、之后会话内放行，不是 off 也不是 auto）。
 *
 * 反向注入（`--break=`）：
 *   - `approved-shortcut-off`：去掉「已放行」短路（已放行也照问）→ 判据 ② / ⑧ / ⑨ / ⑪ 必红；
 *   - `no-strict-review`：去掉 strict 的 Review 轮次要求 → 判据 ④ 必红；
 *   - `no-persist`：不查仓库落盘放行 → 判据 ⑧ / ⑬ 必红；
 *   - `no-inherit`：成员不继承主会话放行 → 判据 ⑪ 必红；
 *   - `no-dedupe`：并发不共享进行中的确认 → 判据 ⑬ 必红；
 *   - `push-shares-key`：去重键丢掉桶（push 与 commit 共用一把）→ 判据 ⑬（push 单独一把）必红；
 *   - `push-same-bucket`：会话级放行不分桶（push 用 commit 桶）→ 判据 ② / ⑧（commit 放行不带给 push）必红；
 *   - `single-what`：并发桶里只记第一个动作 → 判据 ⑬（卡面写全两种动作）必红；
 *   - `first-hit-wins`：`isCommitCommand` 回到「先命中谁算谁」→ 判据 ① / ⑧ / ⑨（复合命令按 push 收口）必红；
 *   - `auto-asks`：auto 档 commit 不自动放行 → 判据 ⑨ 必红；
 *   - `push-auto`：auto 档把 push 也自动放行 → 判据 ⑨（push 仍问）必红；
 *   - `blank-key-writes`：落盘侧去掉空键短路（空 / 纯空白 repoRoot 也写盘）→ 判据 ⑮（不落盘）必红。
 *   - `manual-persist`：manual 也记放行落盘 → 判据 ⑩（不落盘）必红；
 *   - `off-asks`：approval=off 仍拦 → 判据 ⑫ 必红。
 *
 * 用法：`node .deva/qa/check-guard-commit-gate.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-commit-gate')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-commit-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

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
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export { isCommitCommand, checkApprovalGate, GIT_COMMIT_RE, GIT_PUSH_RE, setGuardParentResolver, validatePlanSections, gateOpts } from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n` +
      `export { commitApprovalFile, isRepoCommitApproved, rememberRepoCommitApproval } from ${JSON.stringify(path.join(SVC, 'commit-approval-store'))}\n` +
      `export { reloadConfigFromDisk } from ${JSON.stringify(path.join(SVC, 'config'))}\n`
  )
  const plugins = []
  if (BREAK) {
    /* 每个反向注入 = 在 quality-guard.ts 里换掉一处锚点（锚点不在就抛，防止注入静默失效）。 */
    const BREAKS = {
      'approved-shortcut-off': [
        "  if (approval !== 'manual' && commitAlreadyApproved(sessionId, repoRoot, bucket)) return null\n",
        '  if (false) return null\n'
      ],
      'no-strict-review': [
        "  if (level === 'strict' && toolName === 'board_link_commit' && countSessionReviewRounds(input.history) < 1) {",
        '  if (false) {'
      ],
      'no-persist': [
        "  if (bucket === 'commit' && repoRoot && isRepoCommitApproved(repoRoot)) return true\n",
        '  if (false) return true\n'
      ],
      'no-inherit': [
        '  if (root !== sessionId && states.get(root)?.commitApproved.has(bucket)) return true\n',
        '  if (false) return true\n'
      ],
      'no-dedupe': [
        '  const inflight = pendingCommitAsks.get(key)\n  if (inflight) {\n    inflight.whats.add(what)\n    return inflight.promise\n  }\n',
        '  const inflight = undefined\n  if (inflight) {\n    return inflight.promise\n  }\n'
      ],
      'push-shares-key': [
        'askCommitOnce(`${groupRootOf(sessionId)}:${bucket}`',
        'askCommitOnce(`${groupRootOf(sessionId)}`'
      ],
      'push-same-bucket': ["  return kind === 'push' ? 'push' : 'commit'\n", "  return 'commit'\n"],
      'single-what': ['    inflight.whats.add(what)\n', '    void what\n'],
      'first-hit-wins': [
        "    if (sub === 'push') return 'push'\n    if (sub === 'commit') sawCommit = true\n",
        "    if (sub === 'commit') return 'commit'\n    if (sub === 'push') return 'push'\n"
      ],
      'auto-asks': ["  if (approval === 'auto' && commitKind !== 'push') {", '  if (false) {'],
      'push-auto': ["  if (approval === 'auto' && commitKind !== 'push') {", "  if (approval === 'auto') {"],
      'manual-persist': [
        "  if (approval !== 'manual') {\n    st.commitApproved.add(bucket)",
        '  if (true) {\n    st.commitApproved.add(bucket)'
      ],
      'off-asks': [
        '  /* approval=off：提交门不拦（写门 / 方案校验按 level 另判，不在本函数里）。 */\n  if (approval === \'off\') return null\n',
        '  /* approval=off：提交门不拦（写门 / 方案校验按 level 另判，不在本函数里）。 */\n  if (false) return null\n'
      ],
      'blank-key-writes': {
        file: 'store',
        from: '  const key = repoApprovalKeyOf(repoRoot)\n  if (!key) return\n  try {',
        to: '  const key = repoApprovalKeyOf(repoRoot)\n  try {'
      }
    }
    const patch = BREAKS[BREAK]
    if (!patch) throw new Error('未知 QA_BREAK=' + BREAK)
    /* 注入对象可带 `file: 'store'` 表示改 `commit-approval-store.ts`，默认改 `quality-guard.ts`。 */
    const from = patch[0] ?? patch.from
    const to = patch[1] ?? patch.to
    const filter = patch.file === 'store' ? /commit-approval-store\.ts$/ : /quality-guard\.ts$/
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
          src = src.replace(from, to)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const Module = require('module')
  const m = new Module()
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

function setCfg(cfg) {
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ antiHandroll: cfg }))
}

function setLevel(level) {
  setCfg({ level })
}

const reviewHistory = [
  { role: 'user', content: '本轮任务' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'run_subagent', input: { agent: 'Review', prompt: '评审' } }] },
  { role: 'user', content: [{ type: 'tool_result', toolUseId: 'r1', content: '通过' }] }
]

async function main() {
  const M = await load()
  setLevel('standard')
  M.reloadConfigFromDisk()

  /* 1. isCommitCommand */
  yes('① git commit 认', M.isCommitCommand('git commit -m "x"') === 'commit')
  yes('① git push 认', M.isCommitCommand('git push origin dev') === 'push')
  yes('① cd x && git commit 认（第二段）', M.isCommitCommand('cd x && git commit -m y') === 'commit')
  yes('① FOO=1 git commit 认（跳过环境变量）', M.isCommitCommand('FOO=1 git commit -m x') === 'commit')
  yes('① git -C repo commit 认（跳过带值全局选项）', M.isCommitCommand('git -C repo commit -m x') === 'commit')
  yes('① echo git commit 不认（不在命令位）', M.isCommitCommand('echo git commit') === null)
  yes('① npm test 不认', M.isCommitCommand('npm test') === null)
  yes('① 复合命令含 push（commit && push）→ 按 push 收口', M.isCommitCommand('git commit -m x && git push origin dev') === 'push')
  yes('① 复合命令 push 在前 → 仍是 push', M.isCommitCommand('git push origin dev; git commit -m x') === 'push')
  yes('① 只含 commit 的复合命令仍是 commit', M.isCommitCommand('git add -A && git commit -m x') === 'commit')
  yes('① GIT_COMMIT_RE 仍导出（与 tools.ts 共用）', String(M.GIT_COMMIT_RE) === String(/\bgit\b[^\n]*?\bcommit\b/))

  let asked = []
  let reply = ['确认提交']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const call = (over) =>
    M.checkApprovalGate({
      sessionId: 's-gate',
      turnId: 't1',
      toolName: 'run_command',
      args: { command: 'git commit -m "x"' },
      history: [],
      interactive: true,
      depth: 0,
      ask,
      ...over
    })

  /* 6. 非提交类命令不拦 */
  asked = []
  let r = await call({ args: { command: 'npm test' } })
  yes('⑥ 非提交类命令不拦（不问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 2. git commit 未确认 → 确认卡 */
  asked = []
  reply = ['确认提交']
  r = await call({})
  yes('② git commit 未确认 → 出确认卡', asked.length === 1 && String(asked[0]?.[0]?.question).includes('git commit'), JSON.stringify(asked[0]?.[0]?.question))
  yes('② 选「确认提交」→ 放行', r === null, JSON.stringify(r && r.content))

  /* 会话级放行按桶记：commit 桶（git commit / board_link_commit）不带给 push 桶 */
  asked = []
  r = await call({ sessionId: 's-gate', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  yes('② commit 放行后同会话 board_link_commit 不再问（commit 桶共用）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  asked = []
  reply = ['确认提交']
  r = await call({ turnId: 't2', args: { command: 'git push origin dev' } })
  yes(
    '② 确认过 git commit 后同会话 git push 仍要问（push 单独一桶，不沾 commit 的放行）',
    asked.length === 1 && String(asked[0]?.[0]?.question).includes('git push') && r === null,
    JSON.stringify({ asked: asked.length, r })
  )
  asked = []
  r = await call({ turnId: 't3', args: { command: 'git push origin dev' } })
  yes('② 确认过 git push 后同会话再 push 不再问', r === null && asked.length === 0, JSON.stringify({ asked: asked.length }))

  /* 另一个会话：重新要确认；选「暂不提交」→ 不放行 */
  asked = []
  reply = ['暂不提交']
  r = await call({ sessionId: 's-gate2' })
  yes('② 选「暂不提交」→ 不放行、isError 说清未确认', r && r.isError === true && r.content.includes('没有确认'), r && r.content)

  /* 取消 */
  asked = []
  reply = null
  r = await call({ sessionId: 's-gate3' })
  yes('② 取消（null）→ 不放行、说清取消', r && r.isError === true && r.content.includes('取消'), r && r.content)

  /* 5. 无人值守 / 子轮 */
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-gate4', interactive: false })
  yes('⑤ 无人值守（interactive: false）直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)
  r = await call({ sessionId: 's-gate5', depth: 1 })
  yes('⑤ 子轮（depth > 0）直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)

  /* 3. board_link_commit 要确认 */
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-gate6', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  yes('③ board_link_commit 未确认 → 出确认卡', asked.length === 1 && String(asked[0]?.[0]?.question).includes('board_link_commit'), JSON.stringify(asked[0]?.[0]?.question))
  yes('③ 选「确认提交」→ 放行', r === null)

  /* 4. strict 要求 ≥ 1 轮 Review */
  setLevel('strict')
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-strict', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: [] })
  yes('④ strict 无 Review 轮次 → 直接拒、指路 run_subagent', r && r.isError === true && r.content.includes('Review') && r.content.includes('run_subagent') && asked.length === 0, r && r.content)
  asked = []
  r = await call({ sessionId: 's-strict', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: reviewHistory })
  yes('④ strict 已跑 1 轮 Review → 走确认卡并放行', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length, r: r && r.content }))

  /* standard 不要求 Review */
  setLevel('standard')
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-std', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: [] })
  yes('④ standard 不要求 Review（直接走确认卡）', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length }))

  /* 6. off 档不拦 */
  setLevel('off')
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-off', args: { command: 'git commit -m x' } })
  yes('⑥ off 档不拦（不问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))
  setLevel('standard')
  M.reloadConfigFromDisk()

  /* 7. 登记点核对 */
  const loopSrc = stripComments(fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8'))
  const i0 = loopSrc.indexOf('function approvalGateLoopTools')
  const i1 = loopSrc.indexOf('function buildLoopTools', i0)
  const block = i0 >= 0 && i1 > i0 ? loopSrc.slice(i0, i1) : ''
  yes('⑦ 审批门表含 run_command 与 board_link_commit', /return \{ run_command: make\('run_command'\), board_link_commit: make\('board_link_commit'\) \}/.test(block), block.slice(-160).replace(/\n/g, ' '))
  yes('⑦ 审批门调用 checkApprovalGate 并带 history', block.includes('checkApprovalGate({') && block.includes('history,'))
  yes('⑦ 审批门带仓库根 repoRoot: ctx.memoryScopeRoot（#135 落盘按仓库记，worktree 会话记到主仓库）', block.includes('repoRoot: ctx.memoryScopeRoot'))

  /* 以下 #135：approval 四档 + commit/push 拆分 + 放行落盘 + 成员继承 + 并发去重 */
  const ws = (name) => {
    const p = path.join(ROOT, 'ws', name)
    fs.mkdirSync(p, { recursive: true })
    return p
  }
  const resetApprovalFile = () => {
    try {
      fs.rmSync(M.commitApprovalFile(), { force: true })
    } catch {
      /* ignore */
    }
  }

  /* ⑧ assisted（默认）档：会话内一次 + 放行落盘（按仓库） */
  resetApprovalFile()
  setCfg({ level: 'standard' })
  M.reloadConfigFromDisk()
  const wsA = ws('a')
  const wsB = ws('b')

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-as1', repoRoot: wsA })
  yes('⑧ assisted 首次提交 → 出确认卡并放行', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length, r }))
  yes('⑧ 确认后按仓库落盘', M.isRepoCommitApproved(wsA) === true, JSON.stringify({ file: M.commitApprovalFile(), wsA }))

  asked = []
  r = await call({ sessionId: 's-as2', repoRoot: wsA })
  yes('⑧ 新会话同仓库 → git commit 不再问（落盘生效）', r === null && asked.length === 0, JSON.stringify({ asked: asked.length, r }))

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-as1', repoRoot: wsA, args: { command: 'git push origin dev' } })
  yes(
    '⑧ 本会话只确认过 git commit → 同会话 git push 仍要问（push 单独一桶，不吃 commit 放行 / 不吃落盘）',
    asked.length === 1 && String(asked[0]?.[0]?.question).includes('git push') && r === null,
    JSON.stringify({ asked: asked.length, r })
  )

  asked = []
  r = await call({ sessionId: 's-as2push', repoRoot: wsA, args: { command: 'git push origin dev' } })
  yes(
    '⑧ git push 不吃仓库落盘：新会话同仓库仍要问',
    asked.length === 1 && r === null && String(asked[0]?.[0]?.question).includes('git push'),
    JSON.stringify({ asked: asked.length })
  )

  /* push 的放行不落盘：新会话 / 重启后再 push 仍要问 */
  const wsPush = ws('push')
  asked = []
  r = await call({ sessionId: 's-push1', repoRoot: wsPush, args: { command: 'git push origin dev' } })
  const pushApproved = r === null && asked.length === 1
  asked = []
  r = await call({ sessionId: 's-push2', repoRoot: wsPush, args: { command: 'git push origin dev' } })
  yes('⑧ push 放行不落盘：新会话同仓库再 push 仍要问', pushApproved && asked.length === 1 && r === null, JSON.stringify({ pushApproved, asked: asked.length }))

  const wsAAlt = process.platform === 'win32' ? wsA.toUpperCase().replace(/\\/g, '/') : wsA + '/'
  asked = []
  r = await call({ sessionId: 's-as2b', repoRoot: wsAAlt })
  yes('⑧ 仓库键归一（大小写 / 斜杠 / 尾斜杠）→ 同一仓库仍记得', r === null && asked.length === 0, JSON.stringify({ wsAAlt, asked: asked.length }))

  asked = []
  reply = ['暂不提交']
  r = await call({ sessionId: 's-as3', repoRoot: wsB })
  yes('⑧ 别的仓库不串（仍要问）', asked.length === 1 && r && r.isError === true, JSON.stringify({ asked: asked.length, r: r && r.content }))

  /* 已落盘仓库里的复合命令 commit && push：按 push 收口，仍要问 */
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-as-compound', repoRoot: wsA, args: { command: 'git commit -m x && git push origin dev' } })
  yes(
    '⑧ 已落盘仓库 + 复合命令 commit && push → 仍要问，卡面写 git push',
    asked.length === 1 && String(asked[0]?.[0]?.question).includes('git push') && r === null,
    JSON.stringify({ asked: asked.length, q: asked[0]?.[0]?.question })
  )

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-as3', repoRoot: wsB })
  yes('⑧ 拒绝后重试能再问 → 确认放行', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length, r }))

  /* 已落盘仓库里的无人值守 / 子轮：仍直接拒、不弹卡（不吃已放行） */
  asked = []
  r = await call({ sessionId: 's-as-bg', repoRoot: wsA, interactive: false })
  const bgDenied = r && r.isError === true && r.content.includes('无人值守')
  r = await call({ sessionId: 's-as-sub', repoRoot: wsA, depth: 1 })
  yes('⑧ 已落盘仓库 + 无人值守 / 子轮 → 仍直接拒、不弹卡', bgDenied && r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, JSON.stringify({ bgDenied, asked: asked.length, r: r && r.content }))

  /* 落盘读失败 / 缺文件 / 结构不对 → 回落未放行 */
  fs.writeFileSync(M.commitApprovalFile(), '{ not json')
  yes('⑧ 落盘文件坏 → isRepoCommitApproved 回落 false', M.isRepoCommitApproved(wsA) === false)
  asked = []
  reply = ['暂不提交']
  r = await call({ sessionId: 's-bad1', repoRoot: wsA })
  yes('⑧ 落盘文件坏 → 新会话照样问（不因读不出来就放行）', asked.length === 1 && r && r.isError === true, JSON.stringify({ asked: asked.length }))

  fs.writeFileSync(M.commitApprovalFile(), JSON.stringify({ version: 1, repos: 'oops' }))
  yes('⑧ 落盘结构不对 → 回落 false', M.isRepoCommitApproved(wsA) === false)

  resetApprovalFile()
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-bad2', repoRoot: wsA })
  yes(
    '⑧ 落盘文件缺失 → 回落未放行（照问），确认后重新落盘',
    asked.length === 1 && r === null && M.isRepoCommitApproved(wsA) === true,
    JSON.stringify({ asked: asked.length, ok: M.isRepoCommitApproved(wsA) })
  )

  /* 落盘是合并写：先后批准两个仓库，先批的那个不被后批的覆盖 */
  resetApprovalFile()
  const wsM1 = ws('merge1')
  const wsM2 = ws('merge2')
  asked = []
  reply = ['确认提交']
  await call({ sessionId: 's-m1', repoRoot: wsM1 })
  await call({ sessionId: 's-m2', repoRoot: wsM2 })
  yes(
    '⑧ 落盘合并写：批准 wsM1 后再批准 wsM2，wsM1 仍记得',
    M.isRepoCommitApproved(wsM1) === true && M.isRepoCommitApproved(wsM2) === true,
    JSON.stringify({ wsM1: M.isRepoCommitApproved(wsM1), wsM2: M.isRepoCommitApproved(wsM2) })
  )

  /* 坏落盘文件被下一次批准覆盖修复 */
  fs.writeFileSync(M.commitApprovalFile(), '{ not json')
  const wsRepair = ws('repair')
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-repair', repoRoot: wsRepair })
  let repairedOk = false
  try {
    repairedOk = JSON.parse(fs.readFileSync(M.commitApprovalFile(), 'utf8')).version === 1
  } catch {
    repairedOk = false
  }
  yes(
    '⑧ 坏落盘文件被下一次批准覆盖修复（新批准可读回）',
    asked.length === 1 && r === null && M.isRepoCommitApproved(wsRepair) === true && repairedOk,
    JSON.stringify({ asked: asked.length, ok: M.isRepoCommitApproved(wsRepair), repairedOk })
  )

  /* 记录形状校验：null / approvedAt 非数字 / version 不是 1 都不算放行 */
  const wsShape = ws('shape')
  resetApprovalFile()
  M.rememberRepoCommitApproval(wsShape)
  const shapeFile = JSON.parse(fs.readFileSync(M.commitApprovalFile(), 'utf8'))
  const shapeKey = Object.keys(shapeFile.repos)[0]
  fs.writeFileSync(M.commitApprovalFile(), JSON.stringify({ version: 1, repos: { [shapeKey]: null } }))
  yes('⑧ 记录值为 null → 回落未放行', M.isRepoCommitApproved(wsShape) === false)
  fs.writeFileSync(M.commitApprovalFile(), JSON.stringify({ version: 1, repos: { [shapeKey]: { approvedAt: 'x' } } }))
  yes('⑧ 记录 approvedAt 非数字 → 回落未放行', M.isRepoCommitApproved(wsShape) === false)
  fs.writeFileSync(M.commitApprovalFile(), JSON.stringify({ version: 2, repos: { [shapeKey]: { approvedAt: 1 } } }))
  yes('⑧ version 不是 1 → 回落未放行', M.isRepoCommitApproved(wsShape) === false)
  fs.writeFileSync(M.commitApprovalFile(), JSON.stringify({ repos: { [shapeKey]: { approvedAt: 1 } } }))
  yes('⑧ 缺 version → 回落未放行', M.isRepoCommitApproved(wsShape) === false)

  /* ⑮ 「空」边界：repoRoot 为空串 / 纯空白 / 不传（没挂载仓库）→ 只记会话级、不落盘、不查盘 */
  resetApprovalFile()
  const blankFileAbsent = () => fs.existsSync(M.commitApprovalFile()) === false
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-empty1', repoRoot: '' })
  yes(
    '⑮ repoRoot=空串：assisted 首次仍出卡、确认后本会话放行',
    asked.length === 1 && r === null && blankFileAbsent(),
    JSON.stringify({ asked: asked.length, r, file: fs.existsSync(M.commitApprovalFile()) })
  )
  r = await call({ sessionId: 's-empty1', repoRoot: '' })
  yes('⑮ repoRoot=空串：本会话第二次不再问', r === null && asked.length === 1, JSON.stringify({ asked: asked.length }))

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-empty2', repoRoot: '   ' })
  yes(
    '⑮ repoRoot=纯空白：仍出卡、确认后放行且不落盘',
    asked.length === 1 && r === null && blankFileAbsent(),
    JSON.stringify({ asked: asked.length, file: fs.existsSync(M.commitApprovalFile()) })
  )

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-empty3', repoRoot: undefined })
  yes(
    '⑮ 不传 repoRoot：仍出卡、确认后放行且不落盘',
    asked.length === 1 && r === null && blankFileAbsent(),
    JSON.stringify({ asked: asked.length, file: fs.existsSync(M.commitApprovalFile()) })
  )

  yes(
    '⑮ isRepoCommitApproved 空 / 纯空白 / null / undefined → false',
    M.isRepoCommitApproved('') === false &&
      M.isRepoCommitApproved('   ') === false &&
      M.isRepoCommitApproved(null) === false &&
      M.isRepoCommitApproved(undefined) === false
  )

  /* 空 repoRoot 没落盘 → 换会话（等价新进程，states 里没有这个会话）仍要重问 */
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-empty4', repoRoot: '' })
  yes('⑮ 空 repoRoot（无落盘）+ 新会话 → 仍要重问', asked.length === 1 && r === null && blankFileAbsent(), JSON.stringify({ asked: asked.length }))

  /* ⑨ auto 档：commit / board_link_commit 自动放行，push 仍人工问一次 */
  resetApprovalFile()
  setCfg({ level: 'standard', approval: 'auto' })
  M.reloadConfigFromDisk()
  const wsAuto = ws('auto')

  asked = []
  r = await call({ sessionId: 's-auto1', repoRoot: wsAuto })
  yes('⑨ auto：git commit 自动放行、不弹卡', r === null && asked.length === 0, JSON.stringify({ asked: asked.length, r }))
  r = await call({ sessionId: 's-auto1', repoRoot: wsAuto, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  yes('⑨ auto：board_link_commit 自动放行、不弹卡', r === null && asked.length === 0, JSON.stringify({ asked: asked.length, r }))
  yes('⑨ auto 放行不落盘（没问过用户就不算「用户放行」）', M.isRepoCommitApproved(wsAuto) === false)

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-auto1', repoRoot: wsAuto, args: { command: 'git push origin dev' } })
  yes('⑨ auto：git push 仍弹确认卡', asked.length === 1 && String(asked[0]?.[0]?.question).includes('git push') && r === null, JSON.stringify({ asked: asked.length }))
  r = await call({ sessionId: 's-auto1', repoRoot: wsAuto, args: { command: 'git push origin dev' } })
  yes('⑨ auto：push 确认后本会话再 push 不再问', r === null && asked.length === 1, JSON.stringify({ asked: asked.length }))

  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-auto6', repoRoot: wsAuto, args: { command: 'git commit -m x && git push origin dev' } })
  yes(
    '⑨ auto：复合命令 commit && push 不自动放行，仍弹卡且写 git push',
    asked.length === 1 && String(asked[0]?.[0]?.question).includes('git push') && r === null,
    JSON.stringify({ asked: asked.length, q: asked[0]?.[0]?.question })
  )

  /* auto + strict：Review 轮次要求保留 */
  resetApprovalFile()
  setCfg({ level: 'strict', approval: 'auto' })
  M.reloadConfigFromDisk()
  const wsAutoStrict = ws('auto-strict')
  asked = []
  r = await call({ sessionId: 's-auto2', repoRoot: wsAutoStrict, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: [] })
  yes('⑨ auto + strict：无 Review 轮次仍直接拒（不因 auto 放行）', r && r.isError === true && r.content.includes('Review') && asked.length === 0, r && r.content)
  r = await call({ sessionId: 's-auto2', repoRoot: wsAutoStrict, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: reviewHistory })
  yes('⑨ auto + strict：有 Review 轮次 → 自动放行不弹卡', r === null && asked.length === 0, JSON.stringify({ asked: asked.length, r }))

  /* auto + 无人值守 / 子轮：不弹卡直接拒（auto 也不放行） */
  setCfg({ level: 'standard', approval: 'auto' })
  M.reloadConfigFromDisk()
  const wsAutoBg = ws('auto-bg')
  asked = []
  r = await call({ sessionId: 's-auto3', repoRoot: wsAutoBg, interactive: false })
  yes('⑨ auto + 无人值守：git commit 仍直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)
  r = await call({ sessionId: 's-auto4', repoRoot: wsAutoBg, depth: 1 })
  yes('⑨ auto + 子轮：git commit 仍直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)
  r = await call({ sessionId: 's-auto5', repoRoot: wsAutoBg, depth: 1, args: { command: 'git push origin dev' } })
  yes('⑨ auto + 子轮：git push 直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)

  /* ⑩ manual 档：每次提交都问、不落盘、不读落盘 */
  resetApprovalFile()
  setCfg({ level: 'standard', approval: 'manual' })
  M.reloadConfigFromDisk()
  const wsMan = ws('manual')
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-man1', repoRoot: wsMan })
  const manFirst = asked.length === 1 && r === null
  r = await call({ sessionId: 's-man1', repoRoot: wsMan })
  yes('⑩ manual：同会话第二次 git commit 仍要问', manFirst && asked.length === 2 && r === null, JSON.stringify({ asked: asked.length }))
  r = await call({ sessionId: 's-man1', repoRoot: wsMan, args: { command: 'git push origin dev' } })
  r = await call({ sessionId: 's-man1', repoRoot: wsMan, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  yes('⑩ manual：push 与 board_link_commit 每次也问', asked.length === 4 && r === null, JSON.stringify({ asked: asked.length }))
  yes('⑩ manual：不落盘（没记成「用户放行」）', M.isRepoCommitApproved(wsMan) === false)

  asked = []
  r = await call({ sessionId: 's-man2', repoRoot: wsMan })
  yes('⑩ manual：新会话同仓库照样问', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length }))

  const wsMan2 = ws('manual2')
  M.rememberRepoCommitApproval(wsMan2)
  yes('⑩ 造一份落盘放行（前置）', M.isRepoCommitApproved(wsMan2) === true)
  asked = []
  r = await call({ sessionId: 's-man3', repoRoot: wsMan2 })
  yes('⑩ manual：有落盘放行仍要问（manual 不读放行记录）', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length, r }))

  asked = []
  reply = ['暂不提交']
  r = await call({ sessionId: 's-man4', repoRoot: ws('manual3') })
  const manDenied = r && r.isError === true
  reply = ['确认提交']
  r = await call({ sessionId: 's-man4', repoRoot: ws('manual3') })
  yes('⑩ manual：拒绝后重试能再问并放行', manDenied && asked.length === 2 && r === null, JSON.stringify({ manDenied, asked: asked.length }))

  /* ⑪ 成员会话继承主会话的提交放行（不向上发牌、不落盘） */
  resetApprovalFile()
  setCfg({ level: 'standard' })
  M.reloadConfigFromDisk()
  M.setGuardParentResolver((sid) => (sid === 'm-inh' ? 'r-inh' : sid === 'm-rev' ? 'r-rev' : undefined))
  const wsInh = ws('inherit')
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 'r-inh', repoRoot: wsInh })
  yes('⑪ 主会话确认放行并按仓库落盘', asked.length === 1 && r === null && M.isRepoCommitApproved(wsInh) === true, JSON.stringify({ asked: asked.length, ok: M.isRepoCommitApproved(wsInh) }))
  /* 删掉落盘，只留主会话的内存放行：成员能过就只能是「继承」而不是落盘 */
  resetApprovalFile()
  asked = []
  r = await call({ sessionId: 'm-inh', repoRoot: wsInh })
  yes('⑪ 成员会话继承主会话放行 → 不再弹卡（落盘已删，只认继承）', r === null && asked.length === 0 && M.isRepoCommitApproved(wsInh) === false, JSON.stringify({ asked: asked.length, r }))

  /* 成员放行不向上发牌、不落盘：换一份新仓库，主会话仍要问 */
  const wsRev = ws('inherit-rev')
  asked = []
  r = await call({ sessionId: 'm-rev', repoRoot: wsRev })
  const memAsked = asked.length
  yes('⑪ 成员自己确认放行，但不落盘（不是会话组根）', memAsked === 1 && r === null && M.isRepoCommitApproved(wsRev) === false, JSON.stringify({ memAsked, ok: M.isRepoCommitApproved(wsRev) }))
  r = await call({ sessionId: 'r-rev', repoRoot: wsRev })
  yes('⑪ 成员放行不向上发牌：主会话仍要问', asked.length === 2 && r === null, JSON.stringify({ asked: asked.length }))

  asked = []
  r = await call({ sessionId: 's-plain', repoRoot: ws('inherit-plain') })
  yes('⑪ 无父会话的其它会话不继承', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length }))

  /* ⑫ approval=off：提交门不拦（level 的事照旧） */
  resetApprovalFile()
  setCfg({ level: 'standard', approval: 'off' })
  M.reloadConfigFromDisk()
  const wsOff = ws('off')
  asked = []
  r = await call({ sessionId: 's-apoff', repoRoot: wsOff })
  const offCommit = r === null && asked.length === 0
  r = await call({ sessionId: 's-apoff', repoRoot: wsOff, args: { command: 'git push origin dev' } })
  const offPush = r === null && asked.length === 0
  r = await call({ sessionId: 's-apoff', repoRoot: wsOff, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  yes('⑫ approval=off：commit / push / board_link_commit 都不拦、不弹卡', offCommit && offPush && r === null && asked.length === 0, JSON.stringify({ offCommit, offPush, asked: asked.length }))
  asked = []
  r = await call({ sessionId: 's-apoff-bg', repoRoot: wsOff, interactive: false })
  const offBg = r === null
  r = await call({ sessionId: 's-apoff-sub', repoRoot: wsOff, depth: 1, args: { command: 'git push origin dev' } })
  yes('⑫ approval=off：整道门不拦，含无人值守 / 子轮（与 level=off 同口径）', offBg && r === null && asked.length === 0, JSON.stringify({ offBg, r, asked: asked.length }))
  const planGaps = M.validatePlanSections('')
  yes('⑫ approval=off 不影响 level：方案四段校验照旧（空方案仍缺 4 段）', planGaps.missing.length === 4, JSON.stringify(planGaps.missing))
  yes('⑫ approval=off 不影响 level：acceptance 推进门照旧要求验收', M.gateOpts().requireAcceptance === true)

  setCfg({ level: 'strict', approval: 'off' })
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-apoff2', repoRoot: wsOff, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: [] })
  yes('⑫ approval=off + strict：缺 Review 轮次仍直接拒', r && r.isError === true && r.content.includes('Review') && asked.length === 0, r && r.content)

  /* ⑬ 并发去重：主会话与成员会话并行提交时同桶只一张确认卡、共享同一次答复。
     首段【仅测去重原语、非生产形态】：用 Promise.all 直接打纯函数、同一会话并发三次，用来验证去重原语本身；
     生产里 agent 循环对同一步工具调用是 for…await 串行，真实并发形态是「主会话 + 成员会话各跑各的轮」（见后文），
     串行形态见本段末尾。 */
  resetApprovalFile()
  setCfg({ level: 'standard' })
  M.reloadConfigFromDisk()
  const wsConc = ws('conc')
  asked = []
  reply = ['确认提交']
  const slowAsk = async (qs) => {
    asked.push(qs)
    await new Promise((res) => setTimeout(res, 25))
    return reply
  }
  const concCall = (over) =>
    M.checkApprovalGate({
      sessionId: 's-conc',
      turnId: 't1',
      toolName: 'run_command',
      args: { command: 'git commit -m "x"' },
      history: [],
      interactive: true,
      depth: 0,
      repoRoot: wsConc,
      ask: slowAsk,
      ...over
    })
  const par = await Promise.all([
    concCall({}),
    concCall({ toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } }),
    concCall({ toolName: 'board_link_commit', args: { cardId: 'c2', sha: 'def5678' } })
  ])
  yes('⑬【仅测去重原语、非生产形态】纯函数并行三次提交只弹一张确认卡', asked.length === 1, JSON.stringify({ asked: asked.length }))
  yes('⑬【仅测去重原语、非生产形态】确认后并行三次全部放行', par.every((x) => x === null), JSON.stringify(par.map((x) => x && x.content)))

  asked = []
  r = await concCall({ sessionId: 's-conc-new' })
  yes('⑬ 确认后落盘生效：新会话同仓库再提交不再问', r === null && asked.length === 0, JSON.stringify({ asked: asked.length, r }))

  asked = []
  r = await concCall({})
  yes('⑬ 答复摘牌后串行再提交：assisted 已放行不再问', r === null && asked.length === 0, JSON.stringify({ asked: asked.length }))

  resetApprovalFile()
  asked = []
  reply = ['暂不提交']
  const parDeny = await Promise.all([
    concCall({ sessionId: 's-conc2' }),
    concCall({ sessionId: 's-conc2' }),
    concCall({ sessionId: 's-conc2', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  ])
  yes('⑬ 并行三次拒绝 → 全部不放行（isError）', asked.length === 1 && parDeny.every((x) => x && x.isError === true), JSON.stringify({ asked: asked.length, err: parDeny.map((x) => x && x.isError) }))
  asked = []
  reply = ['确认提交']
  r = await concCall({ sessionId: 's-conc2' })
  yes('⑬ 拒绝后串行重试能再出卡并放行', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length, r }))

  /* 真实并发形态：同一会话组（主会话 + 成员）并行提交只弹一张卡 */
  resetApprovalFile()
  M.setGuardParentResolver((sid) => (sid === 'm-conc1' || sid === 'm-conc2' ? 'r-conc' : undefined))
  const wsGroup = ws('conc-group')
  asked = []
  reply = ['确认提交']
  const parGroup = await Promise.all([
    concCall({ sessionId: 'r-conc', repoRoot: wsGroup }),
    concCall({ sessionId: 'm-conc1', repoRoot: wsGroup, toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } }),
    concCall({ sessionId: 'm-conc2', repoRoot: wsGroup })
  ])
  yes(
    '⑬ 会话组内并行（主会话 + 两个成员）只弹一张确认卡、全部放行',
    asked.length === 1 && parGroup.every((x) => x === null),
    JSON.stringify({ asked: asked.length, r: parGroup.map((x) => x && x.content) })
  )
  yes(
    '⑬ 同桶混有 git commit 与 board_link_commit → 卡面写全两种动作',
    String(asked[0]?.[0]?.question).includes('git commit') && String(asked[0]?.[0]?.question).includes('board_link_commit'),
    JSON.stringify(asked[0]?.[0]?.question)
  )

  /* 并行 commit + push：push 单独一把，出两张卡 */
  resetApprovalFile()
  const wsMixed = ws('conc-mixed')
  asked = []
  reply = ['确认提交']
  const parMixed = await Promise.all([
    concCall({ sessionId: 's-conc4', repoRoot: wsMixed }),
    concCall({ sessionId: 's-conc4', repoRoot: wsMixed, args: { command: 'git push origin dev' } })
  ])
  const mixQs = asked.map((q) => String(q?.[0]?.question))
  yes(
    '⑬ 并行 commit + push → 两张卡（push 单独一把，不被 commit 的答复顺带放行）',
    asked.length === 2 && mixQs.some((q) => q.includes('git commit')) && mixQs.some((q) => q.includes('git push')) && parMixed.every((x) => x === null),
    JSON.stringify(mixQs)
  )

  /* 串行形态（生产真实路径）：agent 循环对同一步的工具调用是 `for…await` 串行，同会话两次 git commit
     不会同时进审批门；第二次靠会话级放行短路，只出一次卡（靠的是放行，不是并发去重）。 */
  resetApprovalFile()
  const wsSerial = ws('serial')
  asked = []
  reply = ['确认提交']
  const ser1 = await concCall({ sessionId: 's-serial', repoRoot: wsSerial })
  const ser2 = await concCall({ sessionId: 's-serial', repoRoot: wsSerial })
  yes(
    '⑬ 串行两次 git commit（同一步的两条调用）只出一次卡、第二次直接放行',
    asked.length === 1 && ser1 === null && ser2 === null,
    JSON.stringify({ asked: asked.length, ser1, ser2 })
  )

  setCfg({ level: 'standard', approval: 'manual' })
  M.reloadConfigFromDisk()
  resetApprovalFile()
  const wsConcMan = ws('conc-man')
  asked = []
  reply = ['确认提交']
  const parMan = await Promise.all([concCall({ sessionId: 's-conc3', repoRoot: wsConcMan }), concCall({ sessionId: 's-conc3', repoRoot: wsConcMan })])
  yes('⑬ manual 并行两次只弹一张卡、全部放行', asked.length === 1 && parMan.every((x) => x === null), JSON.stringify({ asked: asked.length }))
  r = await concCall({ sessionId: 's-conc3', repoRoot: wsConcMan })
  yes('⑬ manual 之后串行再提交仍要问（并发去重不改变「每次问」）', asked.length === 2 && r === null, JSON.stringify({ asked: asked.length }))

  asked = []
  reply = ['确认提交']
  const parManMix = await Promise.all([
    concCall({ sessionId: 's-conc3', repoRoot: wsConcMan }),
    concCall({ sessionId: 's-conc3', repoRoot: wsConcMan, args: { command: 'git push origin dev' } })
  ])
  yes('⑬ manual 并行 commit + push 各问一次（两张卡）', asked.length === 2 && parManMix.every((x) => x === null), JSON.stringify({ asked: asked.length }))

  /* ⑭ approval 配置缺失 / 非法 → 回落 assisted（行为：首次问、之后会话内放行） */
  resetApprovalFile()
  setCfg({ level: 'standard', approval: 'bogus' })
  M.reloadConfigFromDisk()
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-fb1', repoRoot: ws('fallback') })
  const fbFirst = asked.length === 1 && r === null
  r = await call({ sessionId: 's-fb1', repoRoot: ws('fallback') })
  yes('⑭ approval 拼错 → 回落 assisted：首次问、之后会话内放行', fbFirst && asked.length === 1 && r === null, JSON.stringify({ fbFirst, asked: asked.length }))

  setCfg({ level: 'standard', approval: 7 })
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-fb2', repoRoot: ws('fallback2') })
  yes('⑭ approval 非字符串 → 回落 assisted：首次问', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length }))

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：${fail ? 'FAIL' : 'PASS'}（PASS ${pass} / FAIL ${fail}）`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

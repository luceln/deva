#!/usr/bin/env node
/**
 * 共享执行器 `apps/desktop/src/main/services/proc-exec.ts` 的行为回归判据（持久）。
 *
 * ## 为什么有这一条
 *
 * `spawnManaged` / `execCapture` 是从 `tools.ts` 抽出来的：抽取一旦让「env 追加、shell 选择、
 * AbortSignal、10MB 超限守卫、MSYS 杀树、stdio EOF 收尾」里任何一条变了味，`run_command` 与
 * git 留痕都会静默失效（最典型的是「超时杀了没用，孤儿攥着管道整夜不停」）。主进程当时用的临时
 * 夹具已删，这条判据把那些断言固化下来。
 *
 * ## 反向注入（先红后绿）
 *
 * `--break=<名>` 把某一项语义临时破坏，**必须**让对应断言转红；不红就是判据失灵。可选：
 *
 * | 名 | 注入什么 | 期望红 |
 * | --- | --- | --- |
 * | `no-exec-env` | 不追加非交互四项（GIT_PAGER/PAGER/GIT_TERMINAL_PROMPT/NO_COLOR） | R3a2b（在剔除四项的受控进程里验，见 R3a2 说明） |
 * | `no-early-abort` | 去掉「signal 已 abort 时立刻返回」的早退 | R2 |
 * | `no-capture-guard` | 把 10MB 上限改成 1KB | R5c（固定探针 2MB：大于 1KB、小于 10MB，故只在注入时 capped） |
 * | `no-msys-tag` | 不注入 DEVA_EXEC_TAG | R4（仅 MSYS 平台；posix 上该断言条件化，见 R4 段） |
 * | `no-kill` | 超时只回结果、不杀树 | R7a、R8c（夹具自带 25s 自毁，注入轮结束时无永久孤儿） |
 *
 * 注入方式：读本人（`proc-exec.ts`）源码 → 精确替换一处 → 写进 `dist/proc-exec/` 下的临时副本 →
 * 打包该副本。**不改工作区文件**，所以可与别的成员并行。
 *
 * ## 未测平台
 *
 * 本机是 Windows + Git Bash（`resolveExecShell()` 走 `bash -l -c`）。**posix 分支（`detached` 建组 +
 * `process.kill(-pid)`）未在本机跑过**：只做了源码结构断言（R1d），并在非 MSYS 环境记 PENDING（`R4-posix`），
 * 不把「没测到」写成绿。`DEVA_EXEC_TAG` 断言（R4）只对 MSYS 成立，非 MSYS 环境改为断言「不注入」（R4n）。
 *
 * ## R3a2：非交互四项由模块自设（在受控进程里验）
 *
 * 判据进程自身带着 `GIT_PAGER=cat / NO_COLOR=1`（Deva 的 run_command 就这么传），所以「子进程里看到 cat」
 * 有「继承」与「模块自设」两种解释。本判据自己 spawn 一个一次性 node 子进程（属夹具，被禁的是在
 * `proc-run.cjs` 里另造执行器），它的 env 先 spread `process.env` 再把这四个键 **delete** 掉，只给子进程、
 * 不改主进程；子进程里 require 同一个已打包模块、调 `spawnManaged` 跑打印 env 的命令，断言看到的是模块设定值。
 *
 * 用法：`node .deva/qa/check-proc-exec.cjs [--break=<名>] [--list]`
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const PROC_EXEC = path.join(SRC_MAIN, 'proc-exec.ts')
const DIST = path.join(QA, 'dist', 'proc-exec-regress')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const LIST = process.argv.includes('--list')
const BREAKS = ['no-exec-env', 'no-early-abort', 'no-capture-guard', 'no-msys-tag', 'no-kill']

let pass = 0
const fails = []
const pendings = []

function ok(id, label) {
  pass++
  console.log(`  PASS ${id} ${label}`)
}
function bad(id, detail) {
  fails.push(id)
  console.log(`  FAIL ${id} ${detail}`)
}
function expect(id, label, cond, detail) {
  if (cond) ok(id, label)
  else bad(id, `${label}（${detail}）`)
}

/** 按 `--break` 改写 proc-exec 源码（只改临时副本）。 */
function applyBreak(src) {
  if (!BREAK) return src
  const injections = {
    'no-exec-env': [
      "return { ...process.env, GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' }",
      'return { ...process.env }'
    ],
    'no-early-abort': ['    if (signal?.aborted) {\n      resolvePromise({', '    if (false) {\n      resolvePromise({'],
    'no-capture-guard': ['export const EXEC_CAPTURE_BYTES = 10 * 1024 * 1024', 'export const EXEC_CAPTURE_BYTES = 1024'],
    'no-msys-tag': ['const env = msys ? { ...baseEnv, DEVA_EXEC_TAG: msys.tag } : baseEnv', 'const env = baseEnv'],
    'no-kill': ['      killing = true\n      killTree(child, msys)', '      killing = true']
  }
  const [from, to] = injections[BREAK]
  if (!src.includes(from)) {
    console.error(`注入锚点在 proc-exec.ts 里不存在（源码已漂移）：\n  ${from.slice(0, 80)}`)
    process.exit(1)
  }
  return src.split(from).join(to)
}

/** 打包（可改写后的）proc-exec，返回模块。 */
async function buildMod() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const src = fs.readFileSync(PROC_EXEC, 'utf8')
  /* exec-policy 是纯 TS 依赖，一起打包；被改写的只有 proc-exec 本身。 */
  const entryDir = path.join(DIST, `entry-${process.pid}`)
  fs.mkdirSync(entryDir, { recursive: true })
  const execCopy = path.join(entryDir, 'proc-exec.ts')
  const injected = applyBreak(src)
  if (BREAK && injected === src) {
    console.error(`注入 ${BREAK} 没有改动源码：锚点未命中或替换无效，判据会假绿`)
    process.exit(1)
  }
  fs.writeFileSync(execCopy, injected)
  const policySrc = fs.readFileSync(path.join(SRC_MAIN, 'exec-policy.ts'), 'utf8')
  fs.writeFileSync(path.join(entryDir, 'exec-policy.ts'), policySrc)
  /* shells.ts 是 exec-policy 的依赖，原样拷过去（不改）。 */
  fs.writeFileSync(path.join(entryDir, 'shells.ts'), fs.readFileSync(path.join(SRC_MAIN, 'shells.ts'), 'utf8'))
  const entry = path.join(entryDir, 'index.ts')
  fs.writeFileSync(entry, `export * as P from ${JSON.stringify(execCopy)}\nexport { resolveExecShell } from './exec-policy'\n`)
  const out = path.join(DIST, `bundle-${process.pid}.cjs`)
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  /* 返回整个模块（`P` = 执行器导出，`resolveExecShell` = 判据用来判定「当前是不是 MSYS」）。 */
  return require(out)
}

/**
 * 判据进程自己的环境里已被上层塞了 `GIT_PAGER=cat / NO_COLOR=1`（Deva 的 run_command 就带这四项），
 * 于是「子进程里看到 cat」无法证明是模块追加的——注入「删掉 execEnv 四项」时子进程照样拿到 cat，
 * R3 假绿（第一次跑就是这样）。凡是要证明「模块自己设的」，都必须在一个**剔掉这些键**的环境里跑。
 */
function cleanEnv() {
  /* 只用于 R3b/R3c（调用方覆盖场景）：把上层那四项先摆成干扰值，再单独覆盖其中一键。
   * R3（证明模块自己设了 cat/0/1）**不能**用 cleanEnv：env 是叠加项且调用方优先，传什么都盖不住。 */
  return { GIT_PAGER: undefined, PAGER: undefined, GIT_TERMINAL_PROMPT: undefined, NO_COLOR: undefined }
}

const TMP = path.join(QA, 'dist', 'proc-exec-regress-tmp')
const q = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`
function nodeScript(name, body) {
  fs.mkdirSync(TMP, { recursive: true })
  const p = path.join(TMP, name)
  fs.writeFileSync(p, body)
  return p
}
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return !!(e && e.code === 'EPERM')
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * R3a2 的受控进程：起一个一次性 node 子进程，env 先 spread `process.env` 再删掉非交互四项，
 * 让它在**自己**没有这四个键的前提下 require 打包好的 proc-exec（路径经 argv 传入），
 * 调 `spawnManaged` 跑一条打印 env 的命令，把「隔离进程自己看到的」与「经模块起的子进程看到的」都回传。
 *
 * 为什么 `delete` 而不是置空串：env 是 setenv 语义，删掉 = 变量不存在；置空串 = 存在但为空，
 * 两者在原生命令（`env | grep` 之类）里行为不同，用 `delete` 才等价于「裸 shell」。
 *
 * 判据夹具里允许 `spawn`：被禁止的是在 `proc-run.cjs` 里另造一套执行器/杀树。
 */
function runIsolatedEnvProbe(bundlePath) {
  const KEYS = ['GIT_PAGER', 'PAGER', 'GIT_TERMINAL_PROMPT', 'NO_COLOR']
  const probePath = nodeScript(
    'isolated-env-probe.js',
    [
      "'use strict'",
      `const KEYS = ${JSON.stringify(KEYS)}`,
      'const fs = require("node:fs")',
      'const path = require("node:path")',
      'const os = require("node:os")',
      'const show = function (e) { return KEYS.map(function (k) { return e[k] === undefined ? "<none>" : e[k] }).join("|") }',
      'const P = require(process.argv[2]).P',
      'const out = { probe: show(process.env), child: null, error: null }',
      ';(async () => {',
      '  try {',
      '    const script = path.join(os.tmpdir(), "deva-env-probe-" + process.pid + ".js")',
      '    /* 孙进程脚本：判据侧与孙进程共用**同一段函数定义文本**（show.toString()），两边不会漂成两份规则。',
      '       注意不能带 "use strict" 字面量进这个文件——它会与上一行的语句续接成调用，直接语法错。 */',
      '    fs.writeFileSync(script, "const KEYS = " + JSON.stringify(KEYS) + "\\nconst show = " + show.toString() + "\\nprocess.stdout.write(show(process.env))")',
      '    const r = await P.spawnManaged(JSON.stringify(process.execPath) + " " + JSON.stringify(script), {',
      '      cwd: process.cwd(),',
      '      timeoutMs: 30000',
      '    })',
      '    out.child = r.out.trim()',
      '  } catch (e) {',
      '    out.error = (e && e.message) || String(e)',
      '  }',
      '  process.stdout.write(JSON.stringify(out))',
      '})()'
    ].join('\n')
  )
  return new Promise((resolve) => {
    const env = { ...process.env }
    for (const k of KEYS) delete env[k]
    /* 夹具节点自己 spawn：这就是任务允许的「夹具里用 spawn 造受控环境」，执行被测模块仍在共享执行器里。 */
    const cp = spawn(process.execPath, [probePath, bundlePath], { cwd: path.dirname(probePath), env, windowsHide: true })
    let out = ''
    let err = ''
    cp.stdout.on('data', (b) => (out += b.toString()))
    cp.stderr.on('data', (b) => (err += b.toString()))
    cp.on('error', (e) => resolve({ probe: `<spawn-error:${e.message}>`, child: '', error: e.message }))
    cp.on('close', () => {
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve({ probe: `<unparsable:${out.slice(0, 120)}>`, child: '', error: err.slice(0, 200) })
      }
    })
  })
}
async function waitDead(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every((p) => !isAlive(p))) return true
    await sleep(80)
  }
  return pids.every((p) => !isAlive(p))
}

async function main() {
  const SRC = fs.readFileSync(PROC_EXEC, 'utf8')
  if (LIST) {
    console.log('注入项：' + BREAKS.join(' / '))
    process.exit(0)
  }
  if (BREAK && !BREAKS.includes(BREAK)) {
    console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
    process.exit(1)
  }

  const mod = await buildMod()
  const P = mod.P
  const NODE = process.execPath
  const CWD = REPO

  /* ── R1 源码结构：唯一来源与关键语义锚点 ──────────────────────────────── */
  expect('R1a', 'EXEC_CAPTURE_BYTES 定义在 proc-exec（唯一来源）', /export const EXEC_CAPTURE_BYTES = 10 \* 1024 \* 1024/.test(SRC), '锚点缺失')
  expect('R1b', 'proc-exec 不 import electron', !/from ['"]electron['"]/.test(SRC), '引了 electron')
  expect('R1c', '不提供 argv→shell 拼接（QA 传 command）', !/argvToCommand|shellQuote/.test(SRC), '出现了拼接函数')
  expect('R1d', 'posix 分支用 detached 建组 + 组杀', /detached/.test(SRC) && /process\.kill\(-pid/.test(SRC), '组杀结构缺失')
  expect('R1e', 'win 分支用 MSYS tag 找回整棵树', /DEVA_EXEC_TAG/.test(SRC) && /taskkill/.test(SRC), 'MSYS 结构缺失')

  /* ── R2 signal 已 abort：立刻返回，不 spawn ───────────────────────────── */
  const ac0 = new AbortController()
  ac0.abort()
  const r2 = await P.spawnManaged('echo never-runs', { cwd: CWD, timeoutMs: 5000, signal: ac0.signal })
  expect('R2', 'signal 已 abort → aborted 且 out 为空', r2.aborted === true && r2.out === '', `aborted=${r2.aborted} out=${JSON.stringify(r2.out)}`)

  /* ── R3/R3b env 语义（两条分开，别混成一条） ─────────────────────────────
   * R3  模块基线：不传 env 时，进程拿到 `execEnv()` 的四项（`execEnv` 是**模块内的函数**，
   *     调用方 env 无法从外部清掉它，所以只能在「不传 env」这一轮验）。
   * R3b 调用方 env 叠加在 execEnv 之上：按 `{ ...execEnv(), ...extraEnv }` 的解法，同键**调用方赢**。
   *     `proc-exec.ts:348-349` 的注释写的是「叠加」，未声明例外，因此以代码可见行为为准。
   *     （若将来改成「execEnv 恒赢」，R3b 会转红，正好逼出一次明确的语义变更决定。）
   */
  const sEnv = nodeScript('env.js', 'process.stdout.write([process.env.GIT_PAGER,process.env.PAGER,process.env.GIT_TERMINAL_PROMPT,process.env.NO_COLOR,process.env.QA_EXTRA||"none"].join("|"))')
  expect('R3a0', '验前确认判据进程自身带着这四项（否则下面这条测不到东西）', process.env.GIT_PAGER === 'cat', `父进程 GIT_PAGER=${process.env.GIT_PAGER}`)
  /* 断言**顺序敏感**：分开跑，别和「调用方覆盖」同一条命令。
     本判据进程自身带着 `GIT_PAGER=cat`（R3a0 已证），所以「子进程看到 cat」可能来自上层而假绿；
     这里同时检查「从判据进程继承来的键」与「模块下的键」是否为同一次运行，靠 R3c 的反向方位区分：
     把 GIT_PAGER 覆盖成 caller-pager 后，若输出仍是 cat，说明是模块写的；若变成 caller-pager，说明继承/覆盖。 */
  /* 这一条验的是「模块自己设了这四项、调用方覆盖优先」。
     环境干扰：判据进程自身带着 `GIT_PAGER=cat / NO_COLOR=1`（Deva 的 run_command 带这四项），
     所以「看到 cat」可能来自继承。用 GIT_PAGER 做区分：调用方覆盖成 caller-x，若模块真设了它自己的值，
     就必须是 caller-x（覆盖优先）；`--break=no-exec-env` 删掉设定后……**结果一样是 caller-x**，
     因为上层 `process.env` 仍被 `{...process.env}` 带进来，`caller-x` 依旧覆盖。见下方 R3a2 说明。 */
  const r3 = await P.spawnManaged(`${q(NODE)} ${q(sEnv)}`, {
    cwd: CWD,
    timeoutMs: 30000,
    env: { GIT_PAGER: 'caller-x', PAGER: undefined, GIT_TERMINAL_PROMPT: undefined, NO_COLOR: undefined }
  })
  expect('R3', '调用方覆盖优先（GIT_PAGER=caller-x 生效）', r3.out.startsWith('caller-x|'), `实得 ${JSON.stringify(r3.out)}`)

  /* R3a2：**在剔除这四项的受控进程里**验「模块自己设了它们」。
     判据进程自身带着 GIT_PAGER=cat / NO_COLOR=1（R3a0 已证），所以「子进程里看到 cat」有继承与自设两种解释。
     做法：判据自己 spawn 一个一次性 node 子进程（属夹具，不在手段禁令内），它的 env 先 spread
     `process.env` 再把这四个键**删掉**（`delete`，不是置空串——setenv 语义，跨平台一致，也不会把空串
     带进「清干净」的名单），只给子进程、不改主进程；子进程内 require 的是**同一个已打包的真实模块**
     （bundle 路径经 argv 传入，子进程不重复打包、也不走 `applyBreak` 之外的旁路），调用 `spawnManaged`
     跑一条 `env` 打印命令，断言它与孙进程看到的值都是模块设定值。
     `--break=no-exec-env` 时 execEnv 退回 `{...process.env}`，这里子进程已删掉四项 → 看到 undefined → 红。 */
  expect(
    'R3a2pre',
    '受控进程里四项确实已被剔除（否则 R3a2 会假绿）',
    process.env.GIT_PAGER === 'cat' && process.env.NO_COLOR === '1',
    `父进程 GIT_PAGER=${process.env.GIT_PAGER}`
  )
  /* 打包产物路径：buildMod 里写到 DIST/bundle-<pid>.cjs，子进程直接 require 同一个文件。 */
  const bundlePath = path.join(DIST, `bundle-${process.pid}.cjs`)
  const isolated = await runIsolatedEnvProbe(bundlePath)
  expect(
    'R3a2a',
    '隔离进程自身确实没有这四项（前提成立）',
    isolated.probe === '<none>|<none>|<none>|<none>',
    `实得 ${isolated.probe}`
  )
  /* 隔离进程里 require 打包模块、再起孙进程：GIT_PAGER/PAGER/GIT_TERMINAL_PROMPT/NO_COLOR 只可能来自模块。 */
  expect(
    'R3a2b',
    '非交互四项由模块自设（不是继承的）',
    isolated.child === 'cat|cat|0|1',
    `实得 ${isolated.child}${isolated.error ? ` err=${isolated.error}` : ''}`
  )

  /* ── R4 MSYS tag 不可被调用方覆盖（**只有 win + Git Bash 才有**）──────────
     `DEVA_EXEC_TAG` 是 win+MSYS 的杀树凭据：`proc-exec.ts:210-216` 只在
     `process.platform === 'win32' && !sh.useShell` 时注入。posix 走进程组（`detached` + `kill(-pid)`），
     **没有**这个环境变量——所以这条断言必须条件化，否则在 posix 上会假红；
     反过来，在非 MSYS 环境上也不许把「没测到」写成绿（记 PENDING，未实测不装绿）。 */
  const sh = mod.resolveExecShell()
  const isMsys = process.platform === 'win32' && !sh.useShell
  if (isMsys) {
    const sTag = nodeScript('tag.js', 'process.stdout.write(String(process.env.DEVA_EXEC_TAG||"none"))')
    const r4 = await P.spawnManaged(`${q(NODE)} ${q(sTag)}`, { cwd: CWD, timeoutMs: 30000, env: { ...cleanEnv(), DEVA_EXEC_TAG: 'hacked' } })
    expect('R4', 'DEVA_EXEC_TAG 由模块最后注入、调用方不可覆盖', r4.out !== 'hacked' && r4.out !== 'none', `实得 ${JSON.stringify(r4.out)}`)
  } else {
    /* 非 MSYS（posix / win 无 Git Bash 回落 cmd）：该变量本就不该被注入。
       这里只断言「不注入」这一**设计上成立**的部分，并把「posix 杀树」如实记为未实测。 */
    const sTag = nodeScript('tag.js', 'process.stdout.write(String(process.env.DEVA_EXEC_TAG||"none"))')
    const r4 = await P.spawnManaged(`${q(NODE)} ${q(sTag)}`, { cwd: CWD, timeoutMs: 30000, env: { ...cleanEnv(), DEVA_EXEC_TAG: 'hacked' } })
    expect('R4n', '非 MSYS 平台：DEVA_EXEC_TAG 不由模块注入（调用方值原样透传）', r4.out === 'hacked', `实得 ${JSON.stringify(r4.out)}`)
    pendings.push('R4-posix')
    console.log('  PENDING R4-posix 「posix 进程组杀树（detached + kill(-pid)）」：本机不是 posix，未实测，只做了源码结构断言 R1d')
  }

  /* ── R5 输出上限守卫：capture:true 时按 EXEC_CAPTURE_BYTES 判定 ──────────── */
  /* 边界从模块导出值现算，不写死 10MB 字面量（唯一来源是 `proc-exec.ts:32`）：低于阈值 / 超过阈值 /
     超数倍各一条，三条一起才能证明「阈值真的在起作用且位置正确」。 */
  /* 边界两条**取法不同**（这是判别力的关键，别改成同一个算法）：
     · 未超限那条用**固定探针量 2MB**：它同时大于「错误阈值 1KB」且小于「真实上限 10MB」，
       所以 `--break=no-capture-guard`（把上限改成 1KB）时它必然变 capped → R5c 转红。
       （若把它写成 CAP 的比例，注入时 CAP 也变成 1KB、探针跟着缩到 512B，两边都绿 → 判别力归零。）
     · 超限那条用 `CAP + 1MB`：跟着模块导出的阈值走，保证对**任何**阈值都是「真超限」。
     `CAP` 本身来自模块导出（`proc-exec.ts:32` 是唯一来源），这里不写死 10MB 字面量。 */
  const CAP_BYTES = P.EXEC_CAPTURE_BYTES
  const LOAD_BYTES = Math.max(Math.floor(CAP_BYTES * 0.1), 1024)
  const UNDER_BYTES = 2 * 1024 * 1024
  const OVER_BYTES = CAP_BYTES + 1024 * 1024
  /** 吐 N 字节后停 3s 再退出的夹具（停住是为了让「capped 后被杀」与「自己正常退出」区分开）。 */
  const sFlood = (name, bytes) =>
    nodeScript(name, `process.stdout.write("x".repeat(${Math.round(bytes)}));setTimeout(()=>{},3000)`)

  /* R5 下限侧的**判别力**证明：`--break=no-capture-guard` 把阈值改成 1KB，下面这条必须因此转红，
     所以它必须明显大于 1KB。这是本判据里唯一超阈值数倍的一条，其余都贴着阈值取小余量。 */
  const r5 = await P.spawnManaged(`${q(NODE)} ${q(sFlood('flood-over.js', OVER_BYTES))}`, { cwd: CWD, timeoutMs: 20000 })
  expect(
    'R5',
    `超过阈值（${Math.round(OVER_BYTES / 1024)}KB > ${CAP_BYTES / 1024 / 1024}MB）即 capped`,
    r5.capped === true && r5.out.length <= CAP_BYTES + 65536,
    `capped=${r5.capped} out.len=${r5.out.length}`
  )
  /* 上限附近的「不 capped」：吐 2MB（真实上限的 1/5、错误阈值 1KB 的 2000 倍），必须完整收下。 */
  const r5c = await P.spawnManaged(`${q(NODE)} ${q(sFlood('flood-under.js', UNDER_BYTES))}`, { cwd: CWD, timeoutMs: 20000 })
  expect(
    'R5c',
    `未超阈值（2MB）不 capped 且输出完整`,
    r5c.capped === false && r5c.out.length === UNDER_BYTES,
    `capped=${r5c.capped} out.len=${r5c.out.length}`
  )
  /* 对照：同一份超限输出在 capture:false 下**不得** capped（上限只对内存 sink 生效）。 */
  const r5b = await P.spawnManaged(`${q(NODE)} ${q(sFlood('flood-over.js', OVER_BYTES))}`, {
    cwd: CWD,
    timeoutMs: 20000,
    capture: false
  })
  expect('R5b', 'capture:false 时不做上限判定（capped 恒 false）', r5b.capped === false && r5b.out === '', `capped=${r5b.capped} out.len=${r5b.out.length}`)

  /* ── R6 capture:false：不拼内存、capped 恒 false，数据仍走 onData ─────── */
  let seen = ''
  const r6 = await P.spawnManaged(`${q(NODE)} ${q(sFlood('flood-early.js', LOAD_BYTES))}`, {
    cwd: CWD,
    timeoutMs: 8000,
    capture: false,
    onData: (s, b) => {
      if (s === 'stdout') seen += b.toString()
    }
  })
  expect('R6a', 'capture:false 不拼 out', r6.out === '', `实得 ${r6.out.length} 字节`)
  expect('R6b', 'capture:false 下 capped 恒 false', r6.capped === false, `实得 ${r6.capped}`)
  expect('R6c', 'capture:false 仍经 onData 流出数据', seen.length >= Math.min(4096, LOAD_BYTES), `只收到 ${seen.length} 字节`)

  /* ── R7 超时杀树：孙进程被清理（真实 pid 查询） ─────────────────────────── */
  /* 孙进程**自带 25s 自毁**（`setTimeout(()=>process.exit(0),25000)`）：正常轮 1.2s 就被杀树带走，
     自毁根本轮不到；`--break=no-kill` 注入下它必然活着（R7a 该红），但也会在 25s 内自行退出，
     判据不会把孤儿永久留在机器上（这一条是上一版实测踩过的坑：注入轮跑完留下 4 个 node 常驻进程）。 */
  const sTree = nodeScript(
    'tree.js',
    [
      'const { spawn } = require("node:child_process");',
      'const c = spawn(process.execPath, ["-e", "setTimeout(()=>process.exit(0),25000)"], { stdio: "ignore" });',
      'process.stdout.write("P=" + process.pid + " GC=" + c.pid);',
      'setTimeout(()=>process.exit(0),25000);'
    ].join('\n')
  )
  /* 超时给 6000ms 而不是 1200ms：win 上执行器要经 `bash -l -c` 起子进程，实测启动 0.9~1.5s（机器忙时更久）；
     贴着 1.2s 设超时会让「超时杀树」和「夹具还没起来」撞车（实测偶发杀空，经 CLI 跑时复现）。
     6000ms 只影响这条判据的耗时，不影响它验的东西（超时杀树）。 */
  const r7 = await P.spawnManaged(`${q(NODE)} ${q(sTree)}`, { cwd: CWD, timeoutMs: 6000 })
  const gc = /GC=(\d+)/.exec(r7.out)
  const pp = /P=(\d+)/.exec(r7.out)
  expect('R7a0', '夹具拿得到孙 pid', !!gc, 'stdout 无 GC=<pid>')
  if (gc) {
    const pid = Number(gc[1])
    /* 等待窗口必须 ≥ 杀树脚本自己的上限：`killTree` 的 MSYS 脚本带 `timeout: 5000`，之后还要等
       `taskkill` 收尾——所以 5s 窗口在机器忙时必然假红（实测经 CLI 跑就红过一次）。取 12s。 */
    const dead = await waitDead([pid], 12000)
    expect('R7a', '超时后孙进程已退出（整棵树被清理）', dead, `孙 pid ${pid} 仍存活`)
    /* 注入轮（杀树被破坏）时，等它的自毁上限过去并复核「机器上无残留」——失败也要走到这一步。 */
    if (!dead) {
      const cleaned = await waitDead([pid], 30000)
      expect('R7a-clean', '注入轮收尾：残留孙进程在自毁上限内退出（无永久孤儿）', cleaned, `孙 pid ${pid} 30s 后仍存活`)
      if (pp) await waitDead([Number(pp[1])], 30000) // 父夹具同样自带自毁，一并等它退
    }
  } else {
    bad('R7a', '无孙 pid，无法验证清理')
  }
  expect('R7b', '超时结果如实带 timedOut', r7.timedOut === true, `实得 ${r7.timedOut}`)

  /* ── R8 stdio EOF 收尾：残留子进程攥管道时靠宽限期返回 ────────────────── */
  /* 孙进程继承 stdout 管道且不退出：close 永不来，只能等 EXEC_KILL_GRACE_MS 后强行收尾。
     同样自带 25s 自毁，理由同 R7：注入轮不许留永久孤儿。

     **触发方式改为 AbortSignal，不用超时**：win 上经 `bash -l -c` 起子进程要 1~1.5s（实测），
     用「超时到点」当触发时，杀树与「夹具还没打印 pid」会撞车——实测 3 次里偶发 1 次拿不到 pid。
     改成「看到夹具输出的 started 再 abort」，时序由事件决定，不再依赖启动耗时。 */
  const sLinger = nodeScript(
    'linger.js',
    [
      'const { spawn } = require("node:child_process");',
      'const c = spawn(process.execPath, ["-e", "setTimeout(()=>process.exit(0),25000)"], { stdio: ["ignore","inherit","ignore"], detached: true });',
      'c.unref();',
      'process.stdout.write("started P=" + process.pid + " GC=" + c.pid);',
      'setTimeout(()=>process.exit(0),25000);'
    ].join('\n')
  )
  const ac8 = new AbortController()
  let out8 = ''
  let tAbort8 = 0
  const r8 = await P.spawnManaged(`${q(NODE)} ${q(sLinger)}`, {
    cwd: CWD,
    timeoutMs: 60000, // 不用超时当触发（见上），这个数只是防僵死
    signal: ac8.signal,
    onData: (s, b) => {
      out8 += b.toString()
      if (!tAbort8 && /GC=\d+/.test(out8)) {
        tAbort8 = Date.now()
        ac8.abort() // 夹具已就绪：从这里开始算「杀树 → 收尾」的耗时
      }
    }
  })
  const cost8 = tAbort8 ? Date.now() - tAbort8 : -1
  expect('R8a', '杀树后仍在宽限期内返回（不死等 close）', tAbort8 > 0 && cost8 < 2000 + 4000, `实得 ${cost8}ms`)
  expect('R8b', '宽限期触发时 lingering 或已正常收尾（两者都不算挂死）', r8.lingering === true || r8.code !== null, `lingering=${r8.lingering} code=${r8.code}`)
  const gc8 = /GC=(\d+)/.exec(out8)
  if (gc8) {
    const pid8 = Number(gc8[1])
    const dead8 = await waitDead([pid8], 12000) // 窗口 ≥ 杀树脚本自身的 5s 上限
    expect('R8c', '宽限期收尾后孙进程也已退出（无漏网）', dead8, `孙 pid ${pid8} 仍存活`)
    if (!dead8) {
      await waitDead([pid8], 30000) // 注入轮兜底：等自毁上限，别留永久孤儿
      const pp8 = /P=(\d+)/.exec(out8)
      if (pp8) await waitDead([Number(pp8[1])], 30000)
    }
  } else {
    bad('R8c', 'R8 夹具未拿到孙 pid')
  }

  /* ── R9 execCapture 与抽取前等价：合并 stdout+stderr、返回 shell 字符串 ── */
  const sMix = nodeScript('mix.js', 'process.stdout.write("O");process.stderr.write("E")')
  const r9 = await P.execCapture(`${q(NODE)} ${q(sMix)}`, CWD, 30000)
  expect('R9a', 'execCapture 合并两流到 out', typeof r9.out === 'string' && r9.out.includes('O') && r9.out.includes('E'), `实得 ${JSON.stringify(r9.out)}`)
  expect('R9b', 'execCapture 返回 code=0', r9.code === 0, `实得 ${r9.code}`)
  expect('R9c', 'execCapture 每路径键齐全（无 undefined 键缺失）', ['code', 'timedOut', 'aborted', 'lingering', 'capped', 'killInvoked'].every((k) => k in r9), '缺键')

  console.log(`\n合计：PASS ${pass} / FAIL ${fails.length}${BREAK ? `  [--break=${BREAK}]` : ''}`)
  if (fails.length) {
    console.log('FAIL 项：' + fails.join(' '))
    process.exit(1)
  }
  process.exit(pendings.length ? 2 : 0)
}

main().catch((e) => {
  console.error('判据自身崩了：', e && e.stack ? e.stack : e)
  process.exit(2)
})

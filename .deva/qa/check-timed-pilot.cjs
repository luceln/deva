#!/usr/bin/env node
/**
 * #235 / #244 计时与证据试点判据（真实执行器版）。
 *
 * ## 验什么
 *
 * 验 `.deva/qa/lib/proc-run.cjs` 的「计时 / 证据 / 结束分类 / 脱敏」外壳，执行由**共享执行器**
 * `apps/desktop/src/main/services/proc-exec.ts` 的 `spawnManaged` 承担（经 esbuild 打包）。
 * 全部断言都走真实进程，不用假 runner 冒充执行。
 *
 * 首期夹具输出有限（单次 < 1MB）：`capture:false` 时执行器不做 10MB 守卫、日志空间由本侧承担，
 * 这一条与 `execCapture` 的内存 sink **不等价**（见 `proc-run.cjs` 文件头空间政策）。
 *
 * ## P1 / P2 / P3
 *
 * - P1 超时后父子孙全部退出 → 用真实「父 spawn 孙、孙打印自己的 pid」的夹具，超时后按 pid 查存活；
 * - P2 把杀树降级后 P1 必须转红 → 用 `--break=kill-not-invoked` 注入（改成不调 killTree）跑同一夹具；
 * - P3 真实进程首字节 → 夹具先睡再输出，首字节应 ≈ 睡够的时间，早于总耗时。
 *
 * ## treeCleanup 不给 'killed'
 *
 * `killInvoked` 只表示发起过杀树。本判据把 `treeCleanup` 断言为 `unknown`/`n/a` 两种之一，
 * 「树真的清了」由 P1 的 pid 存活查询独立证明，两件事分开验。
 *
 * 用法：`node .deva/qa/check-timed-pilot.cjs [--break=kill-not-invoked]`（首批约 10 秒）
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const { runProc, EVIDENCE_ROOT, redactValue, classify, resolveStatus } = require(path.join(QA, 'lib', 'proc-run.cjs'))
const { loadProcExec } = require(path.join(QA, 'lib', 'proc-exec-loader.cjs'))
const SRC = fs.readFileSync(path.join(QA, 'lib', 'proc-run.cjs'), 'utf8')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAKS = ['kill-not-invoked']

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
function pending(id, why) {
  pendings.push(id)
  console.log(`  PENDING ${id} ${why}`)
}
function expect(id, label, cond, detail) {
  if (cond) ok(id, label)
  else bad(id, `${label}（${detail}）`)
}

/** 造一段在「当前 shell」里合法的命令：用 node 执行临时脚本文件，避免跨 shell 引号差异。 */
function nodeScript(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true })
  const p = path.join(dir, name)
  fs.writeFileSync(p, body)
  return p
}

/**
 * 打一份 proc-exec 副本，把 `resolveExecShell` 的返回替换成给定的假 shell（只改临时副本，不动仓库文件）。
 * 用于注入「执行器起不来」这类只有真实 spawn 失败才出现的路径。
 */
async function buildModWithShell(fakeShell) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
  const dir = path.join(QA, 'dist', 'timed-pilot-tmp', 'shell-inject')
  fs.mkdirSync(dir, { recursive: true })
  const src = fs.readFileSync(path.join(SRC_MAIN, 'proc-exec.ts'), 'utf8')
  const anchor = "import { resolveExecShell } from './exec-policy'"
  if (!src.includes(anchor)) throw new Error('shell 注入锚点不在 proc-exec.ts 里（源码已漂移）')
  const patched = src.replace(anchor, `const resolveExecShell = () => (${JSON.stringify(fakeShell)}) as never`)
  fs.writeFileSync(path.join(dir, 'proc-exec.ts'), patched)
  for (const dep of ['exec-policy.ts', 'shells.ts']) {
    fs.writeFileSync(path.join(dir, dep), fs.readFileSync(path.join(SRC_MAIN, dep), 'utf8'))
  }
  const out = path.join(dir, `bundle-${process.pid}.cjs`)
  const b = await esbuild.build({
    entryPoints: [path.join(dir, 'proc-exec.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  return require(out)
}
/** 用 POSIX 单引号包裹路径（Git Bash 是 win 上的既定 shell，见 exec-policy）。 */
const q = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`

/** pid 是否还活着（win 下 process.kill(pid,0) 对已退出进程抛 ESRCH）。 */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitDead(pids, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every((p) => !isAlive(p))) return true
    await sleep(80)
  }
  return pids.every((p) => !isAlive(p))
}

function countEvidenceDirs() {
  try {
    return fs.readdirSync(EVIDENCE_ROOT).length
  } catch {
    return 0
  }
}

function readMeta(meta, file) {
  try {
    return fs.readFileSync(path.join(REPO, meta.evidenceDir, file), 'utf8')
  } catch {
    return ''
  }
}

/**
 * 清理反向注入留下的活进程：**只用共享执行器自己的 abort 通道**（与用户取消同一条杀树路径），
 * 不 `child.kill()`、不另写 taskkill。
 *
 * 关键约束：杀树（`killTree`）只认**那次 spawn 自己**的 `DEVA_EXEC_TAG`（win+MSYS 靠它扫 /proc 找回整棵树；
 * posix 靠它自己建的进程组）。所以清理必须abort **同一次调用**——再起一条新命令只会得到新 tag，
 * 杀不到旧树（实测：重起法让同一棵旧树活下来）。
 */
async function cleanupOrphans({ ac, inner, pid }) {
  const r = await runCleanupPass(ac, inner)
  const dead = pid === null || (await waitDead([pid], 8000))
  return { dead, lingering: r.lingering === true, killInvoked: r.killInvoked === true, status: r.status }
}

/** 对注入轮那次真实执行器调用 `abort()`，并 await 它的结局（收干 promise，别留未处理拒绝）。 */
async function runCleanupPass(ac, inner) {
  if (!inner) return { lingering: false, killInvoked: false, status: 'skipped' }
  if (ac) ac.abort()
  const res = await Promise.race([
    inner.then(
      (r) => r,
      (e) => ({ lingering: true, killInvoked: false, status: 'error:' + ((e && e.message) || e) })
    ),
    sleep(15000).then(() => ({ lingering: true, killInvoked: false, status: 'not-settled' }))
  ])
  return { lingering: !!res.lingering, killInvoked: !!res.killInvoked, status: res.aborted ? 'aborted' : res.timedOut ? 'timeout' : 'other' }
}

async function main() {
  if (BREAK && !BREAKS.includes(BREAK)) {
    console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
    process.exit(1)
  }

  const P = await loadProcExec()
  const tmp = path.join(QA, 'dist', 'timed-pilot-tmp')

  /* ── U0 无执行器：明确不可用且零副作用 ──────────────────────────────────── */
  const before = countEvidenceDirs()
  const u0 = await runProc({
    label: 'pilot-unavailable',
    command: 'echo hi',
    timeoutMs: 20000,
    timeoutRationale: '本项只走 DI 的 unavailable 分支（不发真实进程），超时值不参与判定；不能拿来证明真实超时依据'
  })
  expect('U0a', '无 runner → unavailable', u0.status === 'unavailable', `实得 ${u0.status}`)
  expect('U0b', '无 runner → 不建证据目录', countEvidenceDirs() === before, '证据目录数变了')

  /* ── U1 源码守卫：proc-run 自己不 spawn / 不杀 ──────────────────────────── */
  expect('U1a', 'proc-run 不 import child_process', !/child_process/.test(SRC), '仍引用 child_process')
  expect('U1b', 'proc-run 不含 spawn(/kill( 调用', !/\bspawn\s*\(|\.kill\(/.test(SRC), '仍有 spawn/kill')

  /* ── U2 参数：command 必传、timeout 必传、依据必填 ───────────────────────── */
  /* runProc 是 async：同步 throw 会变成 rejected promise，必须 await 才判得准。 */
  const rejects = async (fn) => {
    try {
      await fn()
      return false
    } catch {
      return true
    }
  }
  expect('U2a', '缺 command 拒绝', await rejects(() => runProc({ label: 'x', timeoutMs: 1000, timeoutRationale: '本项只验参数校验：缺 command 直接拒绝，不发进程', runner: P })), '未拒绝')
  expect(
    'U2b',
    '缺 timeoutMs 拒绝（无默认超时）',
    await rejects(() => runProc({ label: 'x', command: 'echo', timeoutRationale: '本项只验参数校验：缺 timeoutMs 直接拒绝，不发进程', runner: P })),
    '未拒绝'
  )
  expect(
    'U2c',
    '缺 timeoutRationale 拒绝',
    await rejects(() => runProc({ label: 'x', command: 'echo', timeoutMs: 1000, runner: P })),
    '未拒绝'
  )

  /* ── U3 正常：ok / stdout 落盘 / 首字节事件 ─────────────────────────────── */
  const sHello = nodeScript(tmp, 'hello.js', 'process.stdout.write("hello-pilot")')
  const u3 = await runProc({
    label: 'pilot-ok',
    command: `${q(process.execPath)} ${q(sHello)}`,
    timeoutMs: 30000,
    timeoutRationale: '真实 node 起停实测 < 0.5s；30s 只防僵死',
    runner: P
  })
  expect('U3a', '正常命令分类 ok', u3.status === 'ok', `实得 ${u3.status}`)
  expect('U3b', 'exitCode=0', u3.exitCode === 0, `实得 ${u3.exitCode}`)
  expect('U3c', 'stdout 落盘正确', readMeta(u3, 'stdout.log') === 'hello-pilot', 'stdout 不符')

  /* ── U4 首字节来自真实数据事件（先睡再输出） ────────────────────────────── */
  const sSlow = nodeScript(tmp, 'slow.js', 'setTimeout(()=>{process.stdout.write("later")},300)')
  const u4 = await runProc({
    label: 'pilot-firstbyte',
    command: `${q(process.execPath)} ${q(sSlow)}`,
    timeoutMs: 30000,
    timeoutRationale: '脚本自带 300ms 延迟，实测 < 1s；30s 防僵死',
    runner: P
  })
  expect(
    'U4',
    '首字节 ≥250ms 且早于总耗时',
    typeof u4.firstByteMs === 'number' && u4.firstByteMs >= 250 && u4.firstByteMs < u4.elapsedMs,
    `firstByte=${u4.firstByteMs} elapsed=${u4.elapsedMs}`
  )

  /* ── U5 非零：分类与退出码 ──────────────────────────────────────────────── */
  const sFail = nodeScript(tmp, 'fail.js', 'process.stderr.write("boom");process.exit(3)')
  const u5 = await runProc({
    label: 'pilot-nonzero',
    command: `${q(process.execPath)} ${q(sFail)}`,
    timeoutMs: 30000,
    timeoutRationale: '真实 node 立即写一行 stderr 并 exit 3，实测 < 1s；30s 只防僵死',
    runner: P
  })
  expect('U5a', '非零分类 nonzero', u5.status === 'nonzero', `实得 ${u5.status}`)
  expect('U5b', '退出码 3 原样带回', u5.exitCode === 3, `实得 ${u5.exitCode}`)
  expect('U5c', 'stderr 落盘正确', readMeta(u5, 'stderr.log').includes('boom'), 'stderr 不符')

  /* ── U6 命令不存在：shell 报 127/1，是 nonzero，**不是** spawnError ─────────
     shell 起来了、命令没找到，属于子进程正常跑完并给出退出码，所以分类必须是 `nonzero`。
     真正的 spawnError 要看「执行器本身起不来」——例如解析出的 shell 路径不存在（U6c）。 */
  const u6 = await runProc({
    label: 'pilot-nonzero-notfound',
    command: 'this-command-does-not-exist-9f3a2b',
    timeoutMs: 30000,
    timeoutRationale: 'shell 立即报未找到，实测 < 1s',
    runner: P
  })
  expect('U6a', '未知命令 → nonzero（不是 spawn-error）', u6.status === 'nonzero', `实得 ${u6.status}`)
  expect('U6b', 'stderr 有「未找到」痕迹', /not found|command not found|不是内部或外部命令|系统找不到/i.test(readMeta(u6, 'stderr.log')), 'stderr 无痕迹')

  /* ── U6c 真正的 spawnError：受控缺失 shell ────────────────────────────────
     打一份临时 proc-exec 副本，把 `resolveExecShell()` 换成「指向不存在的 bash 且 useShell:false」，
     于是 `spawn()` 直接抛 ENOENT → 执行器必须返回 `spawnError` 且 `status=spawn-error`。
     不依赖平台、不真删文件，是最小的可控注入。 */
  const missingShell = path.join(REPO, '.deva', 'qa', 'dist', 'proc-exec-regress-tmp', 'no-such-bash-9f3a2b.exe')
  const Pmiss = await buildModWithShell({
    file: missingShell,
    args: ['-l', '-c'],
    useShell: false
  })
  const u6c = await runProc({
    label: 'pilot-spawn-error',
    command: 'echo never',
    timeoutMs: 20000,
    timeoutRationale: '执行器起 shell 就失败，实测 < 1s',
    runner: Pmiss
  })
  expect('U6c1', 'shell 不存在 → status=spawn-error', u6c.status === 'spawn-error', `实得 ${u6c.status}`)
  expect('U6c2', 'spawnError 有 ENOENT 痕迹', /ENOENT|no such file/i.test(String(u6c.spawnError || '')), `实得 ${u6c.spawnError}`)

  /* ── U7 信号：子进程被外部信号终止 ──────────────────────────────────────── */
  /* 夹具自带 30s 自毁：U8/U9 正常轮 0.4s / 1.2s 就被杀树带走，自毁轮不到；万一杀树坏了也不留永久孤儿。 */
  const sHang = nodeScript(tmp, 'hang.js', 'setTimeout(()=>process.exit(0),30000)')
  /* U7 用**独立短命夹具**：这一项的外部 SIGKILL 只打得到 bash 启动器（win 上子进程不随之退出），
     所以夹具自己必须很快退出——3s 自毁，并在 U7 后按 pid 复核无残留（见 U7b）。 */
  const sSignal = nodeScript(tmp, 'signal-hang.js', 'process.stdout.write("PID=" + process.pid);setTimeout(()=>process.exit(0),3000)')
  const u7 = await runProc({
    label: 'pilot-signal',
    command: `${q(process.execPath)} ${q(sSignal)}`,
    timeoutMs: 30000,
    timeoutRationale: '本项在外部发信号结束，不靠超时',
    runner: {
      /* maxLogBytes 透传执行器导出的上限（阈值唯一来源），否则 runProc 会拒绝缺上限的 runner。 */
      maxLogBytes: P.EXEC_CAPTURE_BYTES,
      spawnManaged: (cmd, opts) =>
        P.spawnManaged(cmd, {
          ...opts,
          onSpawn: (child) => setTimeout(() => child.kill('SIGKILL'), 400)
        })
    }
  })
  /* win + Git Bash：命令在 bash 里跑，外部 SIGKILL 打的是 bash 启动器，超出时限后 MSYS 侧
     才看到子进程没了，于是 `timedOut` 与 `signal='SIGKILL'` 同时为真，`classify` 按设计让 timeout 优先。
     本项因此**只断言信号如实上报**，不对分类名断言（分类优先级已由 U12b 覆盖）。
     posix 下 detached 起组、外部信号直达子进程，应归 signal——**该分支本机未实测**（任务要求 posix 保持未实测），
     所以只做条件化：posix 上按设计断言，win 上不在本项断言 posix 语义。 */
  expect(
    'U7a',
    '外部信号被如实上报（signal=SIGKILL）',
    u7.signal === 'SIGKILL' && (u7.status === 'timeout' || u7.status === 'signal'),
    `实得 ${u7.status} signal=${u7.signal}`
  )
  /* U7b：这一项只杀得到启动器，夹具子进程按 3s 自毁退出；按 pid 复核，确认没留下残留。 */
  {
    const m = /PID=(\d+)/.exec(readMeta(u7, 'stdout.log'))
    const dead7 = m ? await waitDead([Number(m[1])], 8000) : false
    expect('U7b', '信号夹具按自毁上限退出，无残留', !!m && dead7, m ? `pid ${m[1]} 仍存活` : '未拿到夹具 pid')
  }

  /* ── U8 主动中止：AbortSignal 触发 → aborted（与 signal 不混） ────────────── */
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 400)
  const u8 = await runProc({
    label: 'pilot-abort',
    command: `${q(process.execPath)} ${q(sHang)}`,
    timeoutMs: 30000,
    timeoutRationale: '本项由 AbortSignal 结束',
    signal: ac.signal,
    runner: P
  })
  expect('U8a', 'AbortSignal → aborted', u8.status === 'aborted', `实得 ${u8.status}`)

  /* ── U9 超时分类 + treeCleanup 只两种合法值 ─────────────────────────────── */
  const u9 = await runProc({
    label: 'pilot-timeout',
    command: `${q(process.execPath)} ${q(sHang)}`,
    timeoutMs: 1200,
    timeoutRationale: '夹具是无限定时器；1.2s 只验证「按时返回并杀树」',
    runner: P
  })
  expect('U9a', '超时分类 timeout', u9.status === 'timeout', `实得 ${u9.status}`)
  expect('U9b', '超时后 8 秒内返回', u9.elapsedMs < 8000, `实得 ${u9.elapsedMs}ms`)
  expect('U9c', 'killInvoked=true', u9.killInvoked === true, `实得 ${u9.killInvoked}`)
  expect('U9d', 'treeCleanup 只有 unknown / n/a', ['unknown', 'n/a'].includes(u9.treeCleanup), `实得 ${u9.treeCleanup}`)
  expect('U9e', 'treeCleanup 不为 killed（不得谎称树已清）', u9.treeCleanup !== 'killed', '写成了 killed')

  /* ── P1 超时后父子孙全部退出（真实 pid 存活查询） ────────────────────────── */
  /* 父脚本自己再 spawn 一个孙（打印孙 pid），父子都不退出；超时杀树后按 pid 查孙是否还在。
     `--break=kill-not-invoked` 时故意用一个不杀树的执行器跑同一夹具，P1 必须转红。 */
  /* 夹具自带 30s 自毁（`setTimeout(()=>process.exit(0),30000)`）：正常轮 1.5s 就被杀树带走，自毁轮不到；
     注入轮靠 `finally` 里的 abort 清理，自毁是**兜底**——万一清理路径也坏了，机器上不留永久孤儿。 */
  const sTree = nodeScript(
    tmp,
    'tree.js',
    [
      'const { spawn } = require("node:child_process");',
      'const c = spawn(process.execPath, ["-e", "process.stdout.write(\\"grandchild-ready\\");setTimeout(()=>process.exit(0),30000)"], { stdio: ["ignore", "pipe", "ignore"] });',
      'c.stdout.on("data", (b) => process.stdout.write("GC=" + c.pid + " " + b.toString()));',
      'setTimeout(()=>process.exit(0),30000);'
    ].join('\n')
  )
  /* 「杀树失效」必须用**假装成功**的执行器：真起命令、拿孙 pid，但在超时时限到点后只回一条
     「超时且未杀」的结果，**不碰任何进程**。不能用「自己 child.kill()」——那会在共享执行器的
     超时到点前就把启动器杀掉，使 killTree 拿不到 pid，反而把「杀树失效」测成了「另一种杀树」。
     它留下的活进程用**共享执行器自己的 abort 通道**清理（见 cleanupOrphans），清理后按 pid 复核。 */
  let inner = null
  let innerCmd = null
  let innerAc = null
  const noKillRunner = {
    maxLogBytes: P.EXEC_CAPTURE_BYTES,
    spawnManaged: (cmd, opts) => {
      innerCmd = cmd
      /* 给真实执行器一条**自己的** abort 通道：注入轮判据不 abort 它，收尾时再 abort 并 await 结局。 */
      innerAc = new AbortController()
      return new Promise((resolve) => {
        inner = P.spawnManaged(cmd, {
          ...opts,
          signal: innerAc.signal,
          timeoutMs: 120000, // 由 cleanupOrphans 的 abort 结束，不靠它自己超时
          capture: false,
          /* 必须把 runProc 的 onData 转发下去：不转发 stdout.log 就是空的，
             P1a 会拿不到孙 pid（上一版重写时漏了转发，实测在注入轮直接红成 P1a）。 */
          onData: (st, b) => {
            if (opts.onData) opts.onData(st, b)
          }
        })
        inner.catch(() => {})
        setTimeout(
          () => resolve({ out: '', code: null, signal: null, timedOut: true, aborted: false, lingering: false, capped: false, killInvoked: true }),
          opts.timeoutMs
        )
      })
    }
  }
  let gcPid = null
  try {
    const p1 = await runProc({
      label: 'pilot-tree',
      command: `${q(process.execPath)} ${q(sTree)}`,
      timeoutMs: 6000,
      timeoutRationale: '父脚本要经 bash -l -c 起（实测 0.9~1.5s，机器忙时更久），给 6s 确保孙已拉起并打印 pid，再等超时杀树',
      runner: BREAK === 'kill-not-invoked' ? noKillRunner : P
    })
    const gcMatch = /GC=(\d+)/.exec(readMeta(p1, 'stdout.log'))
    gcPid = gcMatch ? Number(gcMatch[1]) : null
    expect('P1a', '夹具确实拉起了孙进程（拿到孙 pid）', gcPid !== null, 'stdout 里没有 GC=<pid>')
    if (gcPid !== null) {
      const dead = await waitDead([gcPid], 5000)
      expect('P1b', '超时后孙进程已退出（整棵树被清理）', dead, `孙 pid ${gcPid} 仍存活`)
    } else {
      bad('P1b', '无孙 pid，无法验证清理')
    }
  } finally {
    /* 注入轮必须撤销故障：走共享执行器自己的 abort 杀树、**await 它的结局**，再按 pid 复核无残留。
       放在 finally 里是为了「断言已红也照样清理」，不许把孤儿留给 process.exit。 */
    if (BREAK === 'kill-not-invoked') {
      const clean = await cleanupOrphans({ ac: innerAc, inner, pid: gcPid })
      expect('P1c', '注入轮收尾：遗留树已清、按 pid 复核无残留', clean.dead && clean.lingering === false, JSON.stringify(clean))
    }
  }

  /* ── U10 证据不覆盖 + 脱敏 ──────────────────────────────────────────────── */
  const dupA = await runProc({ label: 'pilot-dup', command: 'echo a', timeoutMs: 30000, timeoutRationale: 'echo 立即返回，实测 < 1s；30s 只防僵死', runner: P })
  const dupB = await runProc({ label: 'pilot-dup', command: 'echo b', timeoutMs: 30000, timeoutRationale: 'echo 立即返回，实测 < 1s；30s 只防僵死', runner: P })
  expect('U10a', '同名两次不同目录', dupA.evidenceDir !== dupB.evidenceDir, '目录相同')
  expect(
    'U10b',
    '目录各有 meta.json / stdout.log / stderr.log',
    [dupA, dupB].every((m) => ['meta.json', 'stdout.log', 'stderr.log'].every((f) => fs.existsSync(path.join(REPO, m.evidenceDir, f)))),
    '缺文件'
  )

  const SECRET = 'ghp_' + 'A'.repeat(20)
  const u11 = await runProc({
    label: 'pilot-redact',
    command: `echo --token=${SECRET}`,
    env: { ...process.env, API_KEY: 'super-secret-value' },
    timeoutMs: 30000,
    timeoutRationale: 'echo 立即返回（只写一行），实测 < 1s；30s 只防僵死',
    runner: P
  })
  const metaText = fs.readFileSync(path.join(REPO, u11.evidenceDir, 'meta.json'), 'utf8')
  expect('U11a', 'meta 无明文命令 secret', metaText.length > 0 && !metaText.includes(SECRET), '明文仍在')
  expect('U11b', 'meta 有脱敏占位', metaText.includes('<redacted>'), '未见占位')
  expect('U11c', '敏感 env 值不落明文', !metaText.includes('super-secret-value'), 'API_KEY 泄露')
  expect('U11d', 'redactValue 敏感键打码', redactValue('API_KEY', 'x') === '<redacted>', '未打码')

  /* ── U12 classify 纯函数优先级 ──────────────────────────────────────────── */
  expect('U12a', 'spawnError 优先', classify({ spawnError: 'x', timedOut: true }) === 'spawn-error', '错')
  expect('U12b', 'timedOut 优先于 aborted', classify({ timedOut: true, aborted: true }) === 'timeout', '错')

  /* ── U13 日志字节上限：与执行器共用 EXEC_CAPTURE_BYTES，超限停命令并如实分类 ── */
  /* 量取依据：超限轮吐「上限 + 1MB」，正常轮吐「上限的一半」；两条都在同一阈值上判定，
     上限值本身由执行器导出（不在这里写死 10MB 字面量）。 */
  const CAP = P.EXEC_CAPTURE_BYTES
  /* 夹具按**行**吐（100 字节一行、行内带空格）：证据日志走整行脱敏，单行无换行的 10MB 会被整行截断
     （规则见 check-proc-log-redact 的 L5），那样量不到字节上限。行内无秘密，脱敏对它是恒等变换。 */
  const spillBody = [
    'const LINE = "x".repeat(49) + " " + "y".repeat(49) + "\\n"',
    'let left = NB',
    'let buf = ""',
    'while (left >= 100) { buf += LINE; left -= 100; if (buf.length >= 65536) { process.stdout.write(buf); buf = "" } }',
    'if (left > 0) buf += "x".repeat(left)',
    'process.stdout.write(buf)',
    'setTimeout(()=>{},3000)'
  ].join(';')
  const sSpill = nodeScript(tmp, 'spill.js', spillBody)
  const mkSpill = (bytes) => fs.readFileSync(sSpill, 'utf8').replace('NB', String(bytes))
  const spill = (name, bytes) => nodeScript(tmp, name, mkSpill(bytes))

  const overflow = CAP + 1024 * 1024
  const u13 = await runProc({
    label: 'pilot-log-capped',
    command: `${q(process.execPath)} ${q(spill('spill-over.js', overflow))}`,
    timeoutMs: 40000,
    timeoutRationale: `夹具吐 ${Math.round(overflow / 1024 / 1024)}MB，超上限即被杀，实测 1~3s`,
    runner: P
  })
  expect('U13a', '超限分类 log-capped（不是 ok / aborted）', u13.status === 'log-capped', `实得 ${u13.status}`)
  expect('U13b', 'logCapped=true 且 killInvoked（超限确实停了命令）', u13.logCapped === true && u13.killInvoked === true, JSON.stringify({ logCapped: u13.logCapped, killInvoked: u13.killInvoked }))
  expect('U13c', '超限日志不过上限（磁盘不无限增长）', fs.statSync(path.join(REPO, u13.evidenceDir, 'stdout.log')).size <= CAP, `实得 ${fs.statSync(path.join(REPO, u13.evidenceDir, 'stdout.log')).size}`)
  expect('U13d', '超限仍保留已产出证据', fs.statSync(path.join(REPO, u13.evidenceDir, 'stdout.log')).size > CAP * 0.5, '日志近乎为空，证据丢了')
  expect('U13e', 'abortCause 写明是日志超限，不是用户取消', u13.abortCause === 'log-cap', `实得 ${u13.abortCause}`)

  const half = Math.floor(CAP * 0.5)
  const u13f = await runProc({
    label: 'pilot-log-half',
    command: `${q(process.execPath)} ${q(spill('spill-half.js', half))}`,
    timeoutMs: 40000,
    timeoutRationale: `夹具吐 ${Math.round(half / 1024 / 1024)}MB（上限一半），远小于超时`,
    runner: P
  })
  expect('U13f', '未超限不误判 log-capped', u13f.status === 'ok' && u13f.logCapped === false, `实得 ${u13f.status}`)
  expect('U13g', '未超限且无秘密时日志字节数与原始输出一致（脱敏为恒等）', fs.statSync(path.join(REPO, u13f.evidenceDir, 'stdout.log')).size === half, `实得 ${fs.statSync(path.join(REPO, u13f.evidenceDir, 'stdout.log')).size}`)

  /* 用户取消归 aborted，不能与日志超限混成一类。 */
  const ac13 = new AbortController()
  setTimeout(() => ac13.abort(), 400)
  const u13h = await runProc({
    label: 'pilot-log-abort',
    command: `${q(process.execPath)} ${q(spill('spill-slow.js', half))}`,
    timeoutMs: 30000,
    timeoutRationale: '本项由 AbortSignal 结束，不靠超时',
    signal: ac13.signal,
    runner: P
  })
  expect('U13h', '用户取消归 aborted 且 abortCause=signal', u13h.status === 'aborted' && u13h.abortCause === 'signal', `实得 ${u13h.status}/${u13h.abortCause}`)
  expect('U13i', 'resolveStatus：logCapped 优先于底层 aborted', resolveStatus({ aborted: true, code: null }, true) === 'log-capped', '错')
  expect('U13j', 'runProc 拒绝缺上限的 runner（阈值不复制）', await (async () => {
    try {
      await runProc({ label: 'x', command: 'echo', timeoutMs: 1000, timeoutRationale: '本项只验 runner 缺日志上限被拒绝，不发进程', runner: { spawnManaged: P.spawnManaged } })
      return false
    } catch {
      return true
    }
  })(), '未拒绝')

  /* ── U14 命令行入口：可被用户 / Agent 直接调用 ─────────────────────────────
     用真实 CLI 跑一条轻判据（`--help` 分支不行，这里跑 `check-154*.cjs --list` 太重，
     改跑 `check-proc-exec.cjs --list`：它只打印注入项、退出 0，1 秒内完成），并核证据目录生成。
     入口本身不许自己 spawn：源码断言 `spawn(`/`kill(` 不出现。 */
  const CLI = path.join(QA, 'run-qa.cjs')
  const CLI_SRC = fs.readFileSync(CLI, 'utf8')
  expect('U14a', 'CLI 源码不含 spawn( / kill( / taskkill', !/\bspawn\s*\(|\.kill\s*\(|taskkill/.test(CLI_SRC), 'CLI 里出现了自建执行')
  /* 依据文本由调用方给，CLI 只把它原样带进 meta（#244 验收 fail：原先是硬编码模板句）。 */
  const CLI_RATIONALE = '--list 只打印注入项；打包 + 启动实测 < 20s，60s 留 3 倍余量'
  const u14 = await runProc({
    label: 'pilot-cli',
    command: `${q(process.execPath)} ${q(CLI)} check-proc-exec.cjs --timeout=60000 --timeout-rationale=${q(CLI_RATIONALE)} -- --list`,
    timeoutMs: 90000,
    timeoutRationale: '`--list` 只打印注入项；60s 是打包余量，实测 < 20s',
    runner: P
  })
  expect('U14b', 'CLI 跑通一条判据（ok）', u14.status === 'ok', `实得 ${u14.status}`)
  expect('U14c', 'CLI 输出里带 --break 名清单', /no-exec-env/.test(readMeta(u14, 'stdout.log')), '未看到注入项清单')
  expect('U14d', 'CLI 传参按单个参数传递（--break 原样到达判据）', /no-early-abort/.test(readMeta(u14, 'stdout.log')), '参数没传到')

  /* U14f：CLI 自己那次运行落盘的 meta.json 里，timeoutRationale 必须是**调用方给的那句原文**
     （从 CLI 打印的「证据目录=」定位，读它的 meta.json）。 */
  {
    const cliOut = readMeta(u14, 'stdout.log')
    const m = /证据目录=([^\r\n]+)/.exec(cliOut)
    const cliDir = m ? path.resolve(REPO, m[1].trim()) : null
    let cliMeta = null
    try {
      cliMeta = JSON.parse(fs.readFileSync(path.join(cliDir, 'meta.json'), 'utf8'))
    } catch {
      cliMeta = null
    }
    expect(
      'U14f',
      'CLI 落盘的 timeoutRationale 是调用方给的理由原文（不是模板句）',
      !!cliMeta && cliMeta.timeoutRationale === CLI_RATIONALE,
      cliMeta ? `实得 ${JSON.stringify(cliMeta.timeoutRationale)}` : '没找到 CLI 的证据 meta.json'
    )
  }
  const u14e = await runProc({
    label: 'pilot-cli-usage',
    command: `${q(process.execPath)} ${q(CLI)} check-proc-exec.cjs`,
    timeoutMs: 60000,
    timeoutRationale: '缺 --timeout 时入口应立即拒绝，实测 < 2s',
    runner: P
  })
  expect('U14e', 'CLI 缺 --timeout 时以非零退出（不设默认超时）', u14e.status === 'nonzero' && u14e.exitCode === 3, `实得 ${u14e.status}/${u14e.exitCode}`)

  /* U14g / U14h：缺依据、空依据都是用法错（退出 3），不许静默用模板顶替。 */
  const u14g = await runProc({
    label: 'pilot-cli-no-rationale',
    command: `${q(process.execPath)} ${q(CLI)} check-proc-exec.cjs --timeout=60000 -- --list`,
    timeoutMs: 60000,
    timeoutRationale: '缺 --timeout-rationale 时入口应立即拒绝（不等判据），实测 < 2s',
    runner: P
  })
  expect(
    'U14g',
    'CLI 缺 --timeout-rationale 时用法错退出 3',
    u14g.status === 'nonzero' && u14g.exitCode === 3 && /timeout-rationale/.test(readMeta(u14g, 'stderr.log')),
    `实得 ${u14g.status}/${u14g.exitCode} stderr=${JSON.stringify(readMeta(u14g, 'stderr.log').slice(0, 160))}`
  )
  const u14h = await runProc({
    label: 'pilot-cli-empty-rationale',
    command: `${q(process.execPath)} ${q(CLI)} check-proc-exec.cjs --timeout=60000 --timeout-rationale=   -- --list`,
    timeoutMs: 60000,
    timeoutRationale: '空 --timeout-rationale 时入口应立即拒绝（不等判据），实测 < 2s',
    runner: P
  })
  expect(
    'U14h',
    'CLI 空 --timeout-rationale（全空白）同样用法错退出 3',
    u14h.status === 'nonzero' && u14h.exitCode === 3,
    `实得 ${u14h.status}/${u14h.exitCode}`
  )

  /* U14i：依据原文里带秘密时，落盘 meta 走脱敏（不得把秘密原文写进证据）。 */
  const RAT_SECRET = 'ghp_' + 'R'.repeat(24)
  const u14i = await runProc({
    label: 'pilot-cli-rationale-secret',
    command: `${q(process.execPath)} ${q(CLI)} check-proc-exec.cjs --timeout=60000 --timeout-rationale=${q(`沿用上次耗时，带 token ${RAT_SECRET} 的那次`)} -- --list`,
    timeoutMs: 90000,
    timeoutRationale: 'CLI 跑 `--list` 并落一份 meta；实测 < 20s',
    runner: P
  })
  {
    const cliOutI = readMeta(u14i, 'stdout.log')
    const mI = /证据目录=([^\r\n]+)/.exec(cliOutI)
    const cliDirI = mI ? path.resolve(REPO, mI[1].trim()) : null
    let textI = ''
    try {
      textI = fs.readFileSync(path.join(cliDirI, 'meta.json'), 'utf8')
    } catch {
      textI = ''
    }
    expect(
      'U14i',
      'timeoutRationale 落盘走脱敏（秘密原文不进 meta）',
      textI.length > 0 && !textI.includes(RAT_SECRET) && /沿用上次耗时/.test(textI),
      textI ? `meta 里仍有明文或没写入` : '没找到 CLI 的证据 meta.json'
    )
  }

  /* ── 汇总 ──────────────────────────────────────────────────────────────── */
  console.log(
    `\n合计：PASS ${pass} / FAIL ${fails.length} / PENDING ${pendings.length}` +
      (pendings.length ? `（${pendings.join(' ')} 未判）` : '') +
      (BREAK ? `  [--break=${BREAK}：期望 P1b 红、P1c 绿（收尾已清理）]` : '')
  )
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

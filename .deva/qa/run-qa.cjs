#!/usr/bin/env node
/**
 * QA 判据的统一运行入口（命令行）。
 *
 * ## 它是什么，不是什么
 *
 * 是**薄入口**：解析参数 → 调 `.deva/qa/lib/proc-run.cjs` 的 `runProc` → 打印结论与证据路径。
 * 执行与杀树一律交给共享执行器 `apps/desktop/src/main/services/proc-exec.ts`（经
 * `lib/proc-exec-loader.cjs` 打包），**本文件不 spawn、不 kill、不拼 shell**。
 *
 * ## 为什么要它
 *
 * 判据与耗时的「证据链」以前只在各脚本里，要证明「这条判据跑过、跑了几秒、卡在哪」只能翻录屏。
 * 有了入口，用户或 Agent 都能直接跑任意要用的判据并拿到 `dist/timing/<label>-…/` 下的
 * meta.json / stdout.log / stderr.log。
 *
 * ## 用法
 *
 * ```
 * node .deva/qa/run-qa.cjs <判据脚本相对路径> --timeout=<ms> --timeout-rationale=<理由> [-- <脚本自己的参数…>]
 *
 * node .deva/qa/run-qa.cjs check-proc-exec.cjs --timeout=180000 --timeout-rationale="本机实测 30s（27 断言），180s 留 6 倍余量"
 * ```
 *
 * - 判据路径可写相对 `.deva/qa` 的 `check-x.cjs`，也可写相对仓库根的 `.deva/qa/check-x.cjs`；
 *   越界路径直接拒。只接受 `.deva/qa/` 下的 `*.cjs`。
 * - `--timeout=` **不设默认值**：不传就报错退出，逼调用方写下依据（`timeoutMs` 在本模块里必传）。
 * - `--timeout-rationale=<理由>` **必传且不能为空**：写清这个超时值的依据（判据实测耗时 + 余量）。
 *   入口**不代写模板句**——模板会冒充调用方依据（#244 验收 fail 的一条就是这个）；原文进 `meta.json`
 *   的 `timeoutRationale`（落盘前走脱敏）。缺失 / 空串 / 全空白一律用法错误退出 3。
 * - 命令按**单个参数**构造：`<node> '<脚本绝对路径>' '<参数1>' '<参数2>'…`，每个参数各自用 POSIX
 *   单引号包裹，**不做 shell 拼接之外的任何加工**（没有 `sh -c` 二次解释，也没有把参数拼进一个字符串）。
 *
 * ## 退出码
 *
 * 0 = 判据自己退出码为 0；1 = 判据非零；2 = 超时 / 中止 / 日志超限 / 启动失败；
 * 3 = 入口自身用法错误（参数不对、缺 --timeout / --timeout-rationale、脚本不存在）。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const { runProc } = require(path.join(QA, 'lib', 'proc-run.cjs'))
const { loadProcExec } = require(path.join(QA, 'lib', 'proc-exec-loader.cjs'))

/** POSIX 单引号包裹：内部单引号写成 `'\''`（Git Bash 是 win 上的既定执行 shell，见 exec-policy）。 */
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

function usage(msg) {
  if (msg) console.error(`用法错误：${msg}`)
  console.error(
    [
      '',
      'node .deva/qa/run-qa.cjs <判据脚本> --timeout=<ms> --timeout-rationale=<理由> [-- <脚本参数…>]',
      '',
      '  <判据脚本>                 相对仓库根的 .deva/qa/*.cjs，例如 check-proc-exec.cjs',
      '  --timeout=<ms>             必传，不设默认值',
      '  --timeout-rationale=<理由> 必传且不能为空：写清这个超时值的依据（判据实测耗时 + 余量）；原文进 meta（脱敏后）',
      '  --                         其后的参数原样传给判据',
      ''
    ].join('\n')
  )
  process.exit(3)
}

function parseArgs(argv) {
  const sep = argv.indexOf('--')
  const head = sep === -1 ? argv : argv.slice(0, sep)
  const rest = sep === -1 ? [] : argv.slice(sep + 1)
  let script = null
  let timeoutMs = null
  let rationale = null
  for (let i = 0; i < head.length; i++) {
    const a = head[i]
    if (a.startsWith('--timeout-rationale=')) rationale = a.slice('--timeout-rationale='.length)
    else if (a.startsWith('--timeout=')) timeoutMs = Number(a.slice('--timeout='.length))
    else if (a.startsWith('--')) usage(`不认识的选项 ${a}`)
    else if (script === null) script = a
    else usage(`多余的参数 ${a}（要传给判据请放到 -- 之后）`)
  }
  if (!script) usage('缺少判据脚本')
  if (timeoutMs === null) usage('缺少 --timeout=<ms>（本入口不设默认超时）')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) usage(`--timeout=${timeoutMs} 不是正数`)
  /* 依据由调用方给，入口不代写模板（模板句会冒充调用方依据）。空串 / 全空白同样拒。 */
  if (rationale === null) usage('缺少 --timeout-rationale=<理由>（写清这个超时值怎么来的）')
  if (!rationale.trim()) usage('--timeout-rationale 不能为空：写清这个超时值的依据')
  return { script, timeoutMs, rationale: rationale.trim(), rest }
}

async function main() {
  const { script, timeoutMs, rationale, rest } = parseArgs(process.argv.slice(2))

  /* 只跑 .deva/qa 下的 *.cjs：入口不是通用命令包装（那是 run_command 的事）。
     接受两种写法：`check-x.cjs`（相对 .deva/qa）与 `.deva/qa/check-x.cjs`（相对仓库根）。 */
  const asIs = path.resolve(REPO, script)
  const abs = fs.existsSync(asIs) ? asIs : path.resolve(QA, script)
  const rel = path.relative(QA, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) usage(`${script} 不在 .deva/qa/ 下`)
  if (!abs.endsWith('.cjs')) usage(`${script} 不是 .cjs 脚本`)
  if (!fs.existsSync(abs)) usage(`${script} 不存在`)

  const exec = await loadProcExec()
  const meta = await runProc({
    label: path.basename(script, '.cjs'),
    command: [process.execPath, abs, ...rest].map(q).join(' '),
    timeoutMs,
    /* 调用方给的依据原文进 meta（落盘前走脱敏）；入口不代写模板句。 */
    timeoutRationale: rationale,
    runner: { spawnManaged: exec.spawnManaged, maxLogBytes: exec.EXEC_CAPTURE_BYTES },
    echo: true
  })

  console.log(
    [
      '',
      '── 结论 ──',
      `status=${meta.status} exitCode=${meta.exitCode} 耗时=${meta.elapsedMs}ms 首字节=${meta.firstByteMs}ms`,
      `日志=${meta.logBytes}B（已脱敏，落盘即打码）/ 原始输出=${meta.rawBytes}B / 上限${meta.maxLogBytes}B${meta.logCapped ? '（已超限，命令被停；日志只保留到上限之前的部分）' : ''}`,
      `证据目录=${meta.evidenceDir}`,
      ''
    ].join('\n')
  )

  if (meta.status === 'ok') process.exit(0)
  if (meta.status === 'nonzero') process.exit(1)
  process.exit(2)
}

main().catch((e) => {
  console.error('run-qa 自身崩了：', e && e.stack ? e.stack : e)
  process.exit(3)
})

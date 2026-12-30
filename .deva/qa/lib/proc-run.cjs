/**
 * QA 侧统一「运行一条命令并记录证据」的入口（#235 / #244 试点）。
 *
 * ## 它解决什么
 *
 * 判据脚本现在各自 spawn、各自 printf 耗时，于是：
 * ① 拿不到首字节延迟（命令卡在启动还是卡在逻辑，看不出来）；② 超时 / 信号 / 非零 / 启动失败
 * 四种结束方式混在一个 `status` 里，`status === 0` 之外的都当「没 FAIL 行 = 通过」；
 * ③ 日志只留在终端里，事后想知道「上次那 5 分钟花在哪」得翻录屏。
 *
 * 本模块**不自己 spawn、不自己杀树**：执行交给共享执行器
 * `apps/desktop/src/main/services/proc-exec.ts` 的 `spawnManaged`（经 esbuild 打包进来），
 * 它同时负责启动、超时、abort、杀整棵树与 stdio EOF 收尾（语义见该文件注释）。这里只做
 * 「计时 + 证据 + 结束分类 + 脱敏」。
 *
 * ## 入参是 shell 字符串 `command`，不是 argv
 *
 * `spawnManaged` 沿用 `resolveExecShell()`（win 优先 Git Bash `-l -c`，否则 `shell:true`），
 * **不为迁就 argv 改 shell**，也不提供 argv→shell 的拼接/转义（引号规则随 shell 变，拼错就是注入）。
 * 调用方写好自己的 shell 命令传进来即可；需要 argv 语义时自行按当前 shell 正确引用。
 *
 * ## 环境
 *
 * 执行环境 = `execEnv()`（非交互四项 + `process.env`）+ 调用方 `env` 叠加；msys 场景下
 * `DEVA_EXEC_TAG` 由共享模块最后写入、不可覆盖。本模块**只对记录做白名单与脱敏**，不动执行环境。
 *
 * ## 日志空间：与执行器共用同一个上限（`execHook.MAX_LOG_BYTES`）
 *
 * QA 用 `capture:false`（不让执行器把输出拼进内存），于是执行器的 10MB 守卫不生效、磁盘由本模块负责。
 * 本模块**不复制阈值**：上限由调用方传入的 `runner.maxLogBytes`（= 共享执行器的 `EXEC_CAPTURE_BYTES`）
 * 决定，等于「同一份字节预算，只是落点从内存改成文件」。到达上限即：
 * ① 停止往文件里写（超出部分丢弃，已落盘的内容保留为证据）；② 主动 `abort` 共享执行器杀掉整棵树；
 * ③ 结论如实写成 `status:'log-capped'`（**不是** `ok`，也不是 `aborted`/`timeout` —— 那会把它误读成
 * 「用户取消」或「跑完了」）。用户自己取消（`signal` 已 abort）时归 `aborted`，两者不混。
 *
 * ## treeCleanup 只可能是 unknown / n/a
 *
 * `spawnManaged` 的 `killInvoked` 只表示「发起过杀树」，不表示整棵树已死（`killTree` 尽力而为，
 * 无同步确认）。所以这里如实映射：`killInvoked === true` → `'unknown'`，否则 `'n/a'`，
 * **绝不在本层写 `'killed'`**；真实树清理由判据用夹具独立验证。
 *
 * ## 证据
 *
 * 每次运行写独立目录 `dist/timing/<label>-<ts>-<pid>/`：`meta.json`（脱敏后的命令、环境白名单、
 * 结构化结论）、`stdout.log`、`stderr.log`。目录从不覆盖，通过的运行也保留。
 *
 * ## 日志脱敏：磁盘上的 stdout.log / stderr.log **已脱敏**
 *
 * 秘密规则**不在这里另写**：`stdout.log` / `stderr.log` 落盘前走产品同一个实现
 * `apps/desktop/src/main/services/log-redact.ts` 的 `redact`（经 `lib/log-redact-loader.cjs` 打包，
 * 与 `check-app-log.cjs` 验的是同一份代码）。`meta.json` 的 command / env / cwd / timeoutRationale
 * 先走本模块原有的 `redactValue`（键名白名单 + 值形态，U11 已验收），**再过一遍产品 `redact`**
 * （邮箱、用户目录等只有产品规则认得；长值有界截断，见 `redactMetaText`）。
 *
 * 输出按 Buffer 块到达，逐块跑正则会把跨块的秘密切成两半各漏一半；所以经
 * `lib/log-stream-redact.cjs` 的**整行有界缓冲**：只有拿到完整行才把整行交给 `redact`，一次判定。
 * 行内容超过 `REDACT_LINE_CAP`（1024 字符，取值依据见该文件头）时**整行丢弃、一个前缀都不落盘**，
 * 只写一条截断标记，丢弃字符数与行数记在 `meta.redaction.suppressedChars` / `truncatedLines`，
 * 同时 `meta.logsTruncated=true`。**超长单行的诊断内容会丢**，不假称无损。原始字节**从不落盘**，
 * 没有旁路原始文件。
 *
 * 因此 **不再承诺「磁盘日志逐字节等于子进程原始输出」**（脱敏会把秘密换短、超长行会截断）：
 * - `rawBytes`：子进程吐出的原始字节数（未脱敏；含被上限截掉的）；
 * - `logBytes`：实际写进两个 `.log` 的字节数（脱敏后、受 `maxLogBytes` 约束），恒等于两文件大小之和；
 * - `logsRedacted`：恒 `true`；`logsTruncated`：是否有超长行被整行丢弃；`redaction` 记录 `via`（哪个实现）、
 *   `lineCapChars`、`peakPendingChars`（缓存峰值，证明有界）、`suppressedChars`、`truncatedLines`。
 *
 * ## 脱敏 / 写盘出错不吞
 *
 * `onData` 里的 `push`（会调 `redact`）与写盘流都可能出错（同步抛错或 `'error'` 事件）。本模块
 * **自己捕获**：记 `meta.logError`、`abort` 共享执行器停掉整棵树、`status` 写成 `'log-error'`
 * （**不是** `ok`，也不是超时/取消），不指望共享执行器替我们吞掉或分类。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const { createRedactStream, REDACT_LINE_CAP } = require(path.join(__dirname, 'log-stream-redact.cjs'))

const QA = path.resolve(__dirname, '..')
const REPO = path.resolve(QA, '..', '..')
/** 证据根目录：唯一入口，判据里别再另建目录。 */
const EVIDENCE_ROOT = path.join(QA, 'dist', 'timing')

/**
 * 写进 `meta.json` 的 env 键白名单。
 *
 * **只限制记录，不限制执行**：子进程拿到的是 `execEnv()` + 调用方 env（完整）。
 * 这里挑「排障时真的要看」的那几项（PATH 决定用哪个 node / git，TEMP 决定临时目录，
 * 代理与 locale 影响输出形态）；其余键一律不记录，避免把 token 写进磁盘。
 */
const ENV_RECORD_KEYS = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'SystemRoot',
  'COMSPEC',
  'SHELL',
  'LANG',
  'LC_ALL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'DEVA_HOME'
]

/** 一律不记录明文值的键（键名保留，值写 `<redacted>`）。 */
const SECRET_KEY_RE = /(token|secret|passw|passwd|api[-_]?key|apikey|credential|cookie|auth)/i

/**
 * 命令 / 参数里出现这些形态时，**只把秘密值换掉、保留键名与分隔符**
 * （`--token=xxx` → `--token=<redacted>`）：保留键名才能看出「是哪一类参数被打了码」。
 */
const SECRET_VALUE_RES = [
  /((?:token|secret|passw(?:or)?d|api[-_]?key|apikey|credential|cookie)[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\b(?:gh[pousr]_|sk-|xox[abprs]-))[A-Za-z0-9._-]{10,}\b/g,
  /(https?:\/\/[^\s:@/]+:)[^\s@/]+(@)/g
]

/** 值脱敏：先按键名判断，再按值形态兜底。 */
function redactValue(key, value) {
  const s = String(value)
  if (SECRET_KEY_RE.test(key)) return '<redacted>'
  return s
    .replace(SECRET_VALUE_RES[0], (_m, prefix, secret) => `${prefix}<redacted>${secret.startsWith('"') ? '"' : secret.startsWith("'") ? "'" : ''}`)
    .replace(SECRET_VALUE_RES[1], (_m, prefix) => `${prefix}<redacted>`)
    .replace(SECRET_VALUE_RES[2], (_m, prefix) => `${prefix}<redacted>`)
    .replace(SECRET_VALUE_RES[3], (_m, prefix, suffix) => `${prefix}<redacted>${suffix}`)
}

/** 记一条命令（shell 字符串，整串脱敏）。 */
function redactCommand(command) {
  return redactValue('', command)
}

/**
 * meta 文本字段的长度上限（字符）。超过就先在分隔符处截断、再交给产品 `redact`：
 * `redact` 在最坏输入上耗时随入参平方增长（实测 4096 字符 ~24ms、再长会拖成分钟级），
 * 所以 meta 里的长字符串也必须**有界**地过它。
 *
 * 为什么在分隔符处截断：截在半个 token 上时，`redact` 可能认不出被截断的秘密（只留前半截），
 * 回退到最后一个分隔符就能保证留下的每个 token 都是完整的；找不到分隔符就整段不留。
 */
const META_TEXT_CAP = 2048
function redactMetaText(redactFn, raw, cap = META_TEXT_CAP) {
  const s = String(raw)
  if (s.length <= cap) return redactFn(s)
  const head = s.slice(0, cap)
  const cut = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\t'), head.lastIndexOf('\n'), head.lastIndexOf('"'), head.lastIndexOf("'"))
  const safe = cut > 0 ? head.slice(0, cut + 1) : ''
  return `${redactFn(safe)}…[已截断：未记录 ${s.length - safe.length} 字符]`
}

/** 摘出要记录的环境（白名单 + 值脱敏；给了 redactFn 时再过一遍产品 redact）。 */
function recordEnv(env, redactFn) {
  const picked = {}
  for (const k of ENV_RECORD_KEYS) {
    if (env && env[k] !== undefined) {
      const v = redactValue(k, env[k])
      picked[k] = typeof redactFn === 'function' ? redactMetaText(redactFn, v) : v
    }
  }
  return picked
}

let seq = 0

/** `2026-12-30T11-51-02` 形态，避免冒号在 Windows 路径里非法。 */
function stampNow() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/**
 * 运行一条命令并记录证据。执行由注入的共享执行器完成（`runner` = 打包后的 `proc-exec`）。
 *
 * @param {object} o
 * @param {string} o.label 证据目录标签（规范成 `[A-Za-z0-9._-]`）
 * @param {string} o.command **shell 命令字符串**（不是 argv）
 * @param {string} [o.cwd] 工作目录
 * @param {NodeJS.ProcessEnv} [o.env] 叠加在 execEnv 之上（记录走白名单）
 * @param {number} o.timeoutMs **必传**，无默认值；依据写进 `timeoutRationale`
 * @param {string} o.timeoutRationale 为什么给这个数，缺失直接抛错
 * @param {AbortSignal} [o.signal] 外部中止（用户取消）
 * @param {{spawnManaged:Function, maxLogBytes?:number}} o.runner **必传**：共享执行器模块。缺省 → `status:'unavailable'`；
 *   `maxLogBytes` 取不到时退回执行器的 `EXEC_CAPTURE_BYTES`，都没有 → 直接抛错（不猜默认值）
 * @param {boolean} [o.echo] 同时把输出打到终端
 * @param {(text:string)=>string} [o.redact] **只给反向注入用**（--break 把脱敏换成恒等函数）。
 *   缺省走 `log-redact.ts` 的 `redact`（经 `log-redact-loader.cjs` 打包）。业务调用不要传。
 * @param {(filePath:string)=>NodeJS.WritableStream} [o.openLogStream] **只给判据注入写盘错误用**
 *   （证明写盘异步报错不会被吞）。业务调用不要传。
 * @returns {Promise<object>} `meta`；`status` ∈ ok / nonzero / spawn-error / signal / aborted /
 *   timeout / log-capped / log-error / unavailable
 */
async function runProc(o) {
  const {
    label,
    command,
    cwd = REPO,
    env = process.env,
    timeoutMs,
    timeoutRationale,
    signal,
    runner,
    echo = false,
    redact: redactOverride,
    openLogStream
  } = o || {}

  if (typeof command !== 'string' || !command.trim())
    throw new Error('runProc: command 必填（shell 命令字符串，不是 argv）')
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error('runProc: timeoutMs 必传且为正数（本模块无默认超时）')
  if (typeof timeoutRationale !== 'string' || !timeoutRationale.trim())
    throw new Error('runProc: timeoutRationale 必填（写清这个超时值的依据）')

  const safeLabel = String(label || 'run').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)

  /* 脱敏实现：默认走产品 `log-redact.ts` 的 `redact`（唯一秘密规则来源，经 loader 打包）。
     `redactOverride` 只给反向注入（--break）用，业务调用不传。 */
  let redactFn = redactOverride
  if (typeof redactFn !== 'function') {
    const mod = await require(path.join(__dirname, 'log-redact-loader.cjs')).loadLogRedact()
    redactFn = mod.redact
  }
  /** meta 文本统一出口：先过本模块的键名/形态打码，再过产品 `redact`（长值有界）。 */
  const metaText = (raw) => redactMetaText(redactFn, redactCommand(raw))
  const metaValue = (key, raw) => redactMetaText(redactFn, redactValue(key, raw))

  /* 生产路径没有共享执行器：明确不可用，绝不自己 spawn / 只杀父进程充数。 */
  if (!runner || typeof runner.spawnManaged !== 'function') {
    return {
      label: safeLabel,
      status: 'unavailable',
      reason:
        '未注入共享执行器（proc-exec.spawnManaged）。QA 侧不自建 spawn/杀树实现。',
      command: metaText(command),
      timeoutMs,
      timeoutRationale: metaText(timeoutRationale)
    }
  }

  /* 日志字节上限：**阈值只有一份**，来自共享执行器的 `EXEC_CAPTURE_BYTES`。
     取不到就抛错——凭空给个数字等于把阈值复制出第二份。 */
  const maxLogBytes = Number(runner.maxLogBytes ?? runner.EXEC_CAPTURE_BYTES)
  if (!Number.isFinite(maxLogBytes) || maxLogBytes <= 0)
    throw new Error('runProc: runner 未给出日志字节上限（maxLogBytes / EXEC_CAPTURE_BYTES），不猜默认值')

  const dir = path.join(EVIDENCE_ROOT, `${safeLabel}-${stampNow()}-${process.pid}-${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  const stdoutPath = path.join(dir, 'stdout.log')
  const stderrPath = path.join(dir, 'stderr.log')
  const openStream = typeof openLogStream === 'function' ? openLogStream : (p) => fs.createWriteStream(p)
  const stdoutStream = openStream(stdoutPath)
  const stderrStream = openStream(stderrPath)

  const startedAt = new Date().toISOString()
  const t0 = process.hrtime.bigint()
  const ms = () => Number(process.hrtime.bigint() - t0) / 1e6
  let firstByteMs = null

  /* 日志超限时用它杀树：复用执行器的 abort 通道（与用户取消同一条杀树路径），不自建杀法。 */
  const logCap = new AbortController()
  const onOuterAbort = () => logCap.abort()
  if (signal) {
    if (signal.aborted) logCap.abort()
    else signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  let logBytes = 0
  let rawBytes = 0
  let logCapped = false
  /** 脱敏 / 写盘出错的原因（首个错误）；非 null 即 status='log-error'。 */
  let logError = null

  /**
   * 脱敏或写盘出错：**本模块自己捕获**，记下原因并 abort 共享执行器停掉整棵树（与超限/取消同一条
   * 杀树路径）。不指望执行器替我们吞掉错误，也不让 status 落回 ok。
   */
  const failLog = (e) => {
    if (logError) return
    logError = (e && e.message) || String(e)
    logCap.abort()
  }
  for (const s of [stdoutStream, stderrStream]) {
    if (s && typeof s.on === 'function') s.on('error', failLog)
  }

  /**
   * 写一段**已脱敏**的文本到对应 `.log`。`logBytes` 只算真正写进文件的字节（跨限的那一块整块丢弃，
   * 所以它恒 ≤ maxLogBytes）；脱敏后的文本通常比原始输出短，所以它与 `rawBytes` 是两套口径。
   */
  const writeRedacted = (stream, text) => {
    if (logError || logCapped) return // 已出错或已到上限：丢弃后续数据，已落盘的保留
    const b = Buffer.from(text, 'utf8')
    if (!b.length) return
    if (logBytes + b.length > maxLogBytes) {
      logCapped = true
      logCap.abort() // 停命令并清理整棵树（与用户取消走的同一条路）
      return
    }
    logBytes += b.length
    const target = stream === 'stdout' ? stdoutStream : stderrStream
    try {
      target.write(b)
    } catch (e) {
      failLog(e)
    }
  }
  /* 整行有界缓冲 + 脱敏（`log-stream-redact.cjs`）：块边界不会把秘密切成两半漏出去，
     超长行整行丢弃、一个前缀都不落盘。原始字节只进这个流，**从不落盘**。 */
  const outRedactor = createRedactStream({ redact: redactFn, onText: (t) => writeRedacted('stdout', t) })
  const errRedactor = createRedactStream({ redact: redactFn, onText: (t) => writeRedacted('stderr', t) })

  let outcome
  try {
    outcome = await runner.spawnManaged(command, {
      cwd,
      timeoutMs,
      signal: logCap.signal,
      env,
      /* QA 用文件 sink：不让执行器把输出拼进内存（它此时也不做 10MB 守卫，由上面的 maxLogBytes 接管）。 */
      capture: false,
      onData: (stream, buf) => {
        if (firstByteMs === null) firstByteMs = ms()
        rawBytes += buf.length
        if (logError || logCapped) return
        try {
          ;(stream === 'stdout' ? outRedactor : errRedactor).push(buf)
        } catch (e) {
          failLog(e) // 脱敏抛错：记下并停进程，不让异常逃进执行器的 onData
        }
      }
    })
  } catch (e) {
    outcome = { spawnError: (e && e.message) || String(e), code: null, signal: null }
  }
  const elapsedMs = ms()
  if (signal) signal.removeEventListener('abort', onOuterAbort)

  /* 先把两路按行缓存里的尾巴（末尾无换行的那一行 / 处于丢弃态的超长行）冲出来再关文件流，否则最后一行会丢。 */
  try {
    outRedactor.end()
  } catch (e) {
    failLog(e)
  }
  try {
    errRedactor.end()
  } catch (e) {
    failLog(e)
  }
  await Promise.all([closeStream(stdoutStream), closeStream(stderrStream)])

  const status = logError ? 'log-error' : resolveStatus(outcome, logCapped)
  const outStats = outRedactor.stats()
  const errStats = errRedactor.stats()
  const truncatedLines = outStats.truncatedLines + errStats.truncatedLines
  const meta = {
    label: safeLabel,
    startedAt,
    endedAt: new Date().toISOString(),
    status,
    exitCode: typeof outcome.code === 'number' ? outcome.code : null,
    signal: outcome.signal || null,
    spawnError: outcome.spawnError || null,
    capped: !!outcome.capped,
    lingering: !!outcome.lingering,
    killInvoked: !!outcome.killInvoked,
    /* 只可能是 unknown / n/a：killInvoked 不等于「树已清」，真实清理由夹具独立验证。 */
    treeCleanup: outcome.killInvoked ? 'unknown' : 'n/a',
    firstByteMs: firstByteMs === null ? null : Math.round(firstByteMs),
    elapsedMs: Math.round(elapsedMs),
    timeoutMs,
    timeoutRationale: metaText(timeoutRationale),
    /* 磁盘上的日志**已脱敏**：不再承诺「逐字节等于子进程原始输出」。两套计数分开：
       - rawBytes：子进程原始输出字节（未脱敏，含被上限截掉的）；
       - logBytes：实际写进两个 .log 的字节（脱敏后、受上限约束），== 两个文件大小之和。 */
    logsRedacted: true,
    logsTruncated: truncatedLines > 0,
    logError,
    rawBytes,
    logBytes,
    maxLogBytes,
    logCapped,
    redaction: {
      via: 'apps/desktop/src/main/services/log-redact.ts#redact',
      mode: 'line-bounded-whole-line',
      lineCapChars: REDACT_LINE_CAP,
      peakPendingChars: Math.max(outStats.peakPendingChars, errStats.peakPendingChars),
      suppressedChars: outStats.suppressedChars + errStats.suppressedChars,
      truncatedLines
    },
    abortCause: logError ? 'log-error' : logCapped ? 'log-cap' : outcome.aborted ? 'signal' : null,
    command: metaText(command),
    cwd: metaValue('', cwd),
    env: recordEnv(env, redactFn),
    stdoutPath: path.relative(REPO, stdoutPath),
    stderrPath: path.relative(REPO, stderrPath),
    evidenceDir: path.dirname(path.relative(REPO, stdoutPath))
  }
  try {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
  } catch {
    /* 证据落盘失败不影响结论返回 */
  }

  if (echo) {
    try {
      process.stdout.write(fs.readFileSync(stdoutPath, 'utf8'))
      process.stderr.write(fs.readFileSync(stderrPath, 'utf8'))
    } catch {
      /* ignore */
    }
  }
  return meta
}

/**
 * 结束分类。顺序不能反：先看「是不是我们主动结束的」（超时 / 中止），再看子进程自身的信号，
 * 最后按退出码。主动结束与子进程被信号杀在 win 上同形，靠执行器如实给出的 timedOut/aborted 区分。
 * 日志超限走的是同一条 abort 通道，所以**调用方**要先按 `logCapped` 拦成 `log-capped`，
 * 不能落到这里的 `aborted`（那会被读成「用户取消」）。最终 `status` 由 `resolveStatus` 定。
 */
function classify(r) {
  if (r.spawnError) return 'spawn-error'
  if (r.timedOut) return 'timeout'
  if (r.aborted) return 'aborted'
  if (r.signal) return 'signal'
  if (r.code === 0) return 'ok'
  return 'nonzero'
}

/**
 * 最终 status。`log-capped` 优先：日志到上限是我们主动停的，用户取消归 `aborted`，
 * 二者都不得写成 `ok`（没跑完就叫成功会掩盖「输出被砍」）。
 */
function resolveStatus(outcome, logCapped) {
  if (logCapped) return 'log-capped'
  return classify(outcome)
}

/**
 * 关掉写盘流并等它收尾。写盘出错时流可能不触发 `finish`（只发 `'error'` 然后销毁），
 * 所以 `close` / `finish` / `error` 三个事件都算结束——否则一次写盘失败会把整轮判据挂住。
 */
function closeStream(s) {
  return new Promise((resolve) => {
    if (!s || typeof s.end !== 'function' || s.destroyed || s.writableFinished) return resolve()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    if (typeof s.once === 'function') {
      s.once('close', finish)
      s.once('finish', finish)
      s.once('error', finish)
    }
    try {
      s.end(finish)
    } catch {
      finish()
    }
  })
}

module.exports = {
  runProc,
  EVIDENCE_ROOT,
  ENV_RECORD_KEYS,
  META_TEXT_CAP,
  redactValue,
  redactCommand,
  redactMetaText,
  classify,
  resolveStatus
}

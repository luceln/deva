/**
 * 主进程外部命令执行：起一条命令、捕获输出、超时 / 中止时杀**整棵进程树**。
 *
 * 纯 Node（只 `node:child_process` + `./exec-policy`），不 import `electron`、不 import 任何业务模块，
 * 因此可被 QA 的 esbuild bundle 直接 require（判据 / 计时入口沿现有 esbuild 模式调用）。
 *
 * ## 为什么要单独成模块（而不是留在 tools.ts）
 *
 * `run_command` 这条路径的杀树实现（见 `MSYS_KILL_SCRIPT` 的注释）之前埋在 tools.ts 里、不可复用，
 * 导致 QA 侧要么自己再写一份（必然漂移，代价是「孤儿进程攥着管道，超时杀了没用」），要么只能
 * `child.kill()` 杀启动器并标 `tree-cleanup: not-implemented`。这里把**共享能力**抽出来：
 * 一次 spawn 同时负责启动、超时、abort、杀树与 stdio EOF 收尾，输出落点交给调用方。
 *
 * **范围说明（已知漂移点）**：本次只抽 `run_command` 路径。`board-checks.ts` 的 `killProcessTree`
 * 与 `worktree/deps.ts` 的 `killTree` 仍各自保留一份更简的副本（不含 MSYS `DEVA_EXEC_TAG` 找回），
 * 未纳入本次改动，后续可另行统一。
 *
 * ## 两种 sink
 *
 * - `execCapture`（内存 sink）：`tools.ts` 的 `run_command` / git 留痕用，与抽取前行为逐字节一致。
 * - `spawnManaged`（底层）：`execCapture` 以及 QA 的文件 sink 都建在它之上。QA 传 `onData` 收到
 *   **带流标识的原始 Buffer**（`'stdout' | 'stderr'`），据此各自写文件并准确记首字节，不必复制杀树。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { resolveExecShell } from './exec-policy'

/**
 * 捕获字节上限（防暴产出：超过即停止命令）。
 *
 * **唯一来源**：`tools.ts` 反向 import 它用于「输出超过 N MB」的状态提示，避免同一阈值复制两份。
 */
export const EXEC_CAPTURE_BYTES = 10 * 1024 * 1024

/** 杀树后等 stdio 关闭的宽限期；须短于退出时 settleActiveTurns 的 3s 收尾窗口。 */
export const EXEC_KILL_GRACE_MS = 2000

export interface ExecOutcome {
  out: string
  code: number | null
  /** 子进程被信号终止时的信号名（`close` 事件第二个参数）；正常退出为 null。 */
  signal?: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  spawnError?: string
  /** 已杀树但宽限期内 stdio 仍未关闭（多半有漏网子进程攥着管道），已强行收尾。 */
  lingering?: boolean
  /** 输出超过捕获上限，已停止命令。 */
  capped?: boolean
  /**
   * 是否**发起过**杀树（超时 / 中止 / 暴产出触发）。
   * 只表示「调过 kill」，**不表示整棵树确实已死**（`killTree` 尽力而为、无法同步确认）；
   * 调用方要 `treeCleanup` 时只能据此填 `'unknown'`，不得因它写 `'killed'`。
   */
  killInvoked?: boolean
}

/** 非交互环境：禁分页器、禁 git 凭据提示、禁颜色码，避免命令挂起或污染输出。 */
function execEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' }
}

/** win + Git Bash 下一次执行的杀树凭据：MSYS bash 路径 + 注入子进程环境的唯一 DEVA_EXEC_TAG。 */
interface MsysKillTarget {
  bash: string
  tag: string
}

let execSeq = 0

/**
 * win + Git Bash 杀树脚本（另起一个 MSYS bash 执行，$1 = 目标 tag）。
 * MSYS 模拟 fork，管道成员之间的 Windows 父进程链是断的（中间层 bash 早已退出），taskkill /T 从启动器
 * 出发只杀得到启动器本身；npm / tail 等成了孤儿，继续攥着 stdout 管道——超时、中止都「杀了没用」。
 * 故 spawn 时注入唯一 DEVA_EXEC_TAG（子孙自然继承），此处扫 /proc/<pid>/environ **精确匹配**找回整棵树：
 * ① 按各进程 winpid 执行 taskkill /T /F，带走 node 等原生进程再 spawn 的原生子孙（那段 Windows 父链完整）；
 * ② 按 MSYS 进程组（管道成员同组）kill -9 并逐个补刀，兜住扫描之后才 fork 出来的。
 * pgid ≤ 1 不杀组（kill -- -1 等于杀全部）；taskkill 参数禁用 MSYS 路径转换（否则 /T 会被改写成路径）。
 */
const MSYS_KILL_SCRIPT = `tag="DEVA_EXEC_TAG=$1"
pids= pgs= wins=
for d in /proc/[0-9]*; do
  hit=
  while IFS= read -r -d '' e; do [ "$e" = "$tag" ] && { hit=1; break; }; done < "$d/environ"
  [ -n "$hit" ] || continue
  p=\${d#/proc/} pg= w=
  read -r pg < "$d/pgid"
  read -r w < "$d/winpid"
  pids="$pids $p" pgs="$pgs $pg" wins="$wins $w"
done 2>/dev/null
set --
for w in $wins; do case $w in *[!0-9]*) ;; *) set -- "$@" /PID "$w" ;; esac; done
[ $# -gt 0 ] && MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' taskkill /T /F "$@" >/dev/null 2>&1
for pg in $pgs; do case $pg in *[!0-9]*) ;; *) [ "$pg" -gt 1 ] && kill -9 -- "-$pg" ;; esac; done 2>/dev/null
for p in $pids; do kill -9 "$p"; done 2>/dev/null
exit 0`

/**
 * 杀掉子进程「整棵树」。posix 杀进程组（spawn 时 detached 建了组）；win 依次：
 * 有 msys 时先跑 MSYS_KILL_SCRIPT → taskkill /T /F 启动器 → 最后才 child.kill()。
 * 顺序不能反：先杀启动器会让其子进程的父链断掉，/T 就再也找不到它们（还会报「没有找到进程」）。
 */
function killTree(child: ChildProcess, msys?: MsysKillTarget): void {
  const pid = child.pid
  if (!pid) return
  if (process.platform === 'win32') {
    const finalKill = (): void => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
    let tkStarted = false
    const taskkill = (): void => {
      if (tkStarted) return // spawn 失败时 error 与 exit 可能先后都来
      tkStarted = true
      try {
        const tk = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        tk.once('exit', finalKill)
        tk.once('error', finalKill)
      } catch {
        finalKill()
      }
    }
    if (!msys) {
      taskkill()
      return
    }
    try {
      const env = { ...process.env }
      delete env.DEVA_EXEC_TAG // 杀手自己绝不能带目标 tag
      const k = spawn(
        msys.bash,
        ['--noprofile', '--norc', '-c', MSYS_KILL_SCRIPT, 'deva-kill', msys.tag],
        { env, windowsHide: true, stdio: 'ignore', timeout: 5000 }
      )
      k.once('exit', taskkill)
      k.once('error', taskkill)
    } catch {
      taskkill()
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
  }
}

/** `onData` 的流标识：调用方据此把两块数据分到 stdout / stderr，各自记首字节。 */
export type ExecStream = 'stdout' | 'stderr'

export interface SpawnManagedOptions {
  /** 工作目录。 */
  cwd: string
  /** 超时：到点即杀树，`timedOut=true`。 */
  timeoutMs: number
  /** 外部中止：触发即杀树，`aborted=true`。 */
  signal?: AbortSignal
  /**
   * 额外环境变量，叠加在 `execEnv()`（非交互四项 + 当前 `process.env`）之上。
   * msys 场景下 `DEVA_EXEC_TAG` 始终最后写入、调用方不可覆盖或删除（否则杀树失效）。
   */
  env?: NodeJS.ProcessEnv
  /**
   * 是否在内存里按**到达序**拼接输出到 `out`（默认 true）。
   * QA 的文件 sink 传 false 省内存（数据仍经 `onData` 流出，由它自己写文件）。
   * `capture:false` 时不做 10MB 上限判定，`capped` 恒为 false（文件大小由调用方自管）。
   */
  capture?: boolean
  /**
   * 每块数据到达时回调（按到达序），带流标识与原始 Buffer。
   * 纯旁路：不影响内部 `out` 的拼接顺序与上限判定。
   */
  onData?: (stream: ExecStream, buf: Buffer) => void
  /** 子进程创建后立即回调（个别调用方要模拟「父进程发信号」这类场景）。 */
  onSpawn?: (child: ChildProcess) => void
}

/**
 * 共享底层：**`run_command` 路径唯一**的 spawn + 超时 + abort + 杀树 + stdio EOF 收尾。
 *
 * 与原 `execCapture` 逐项等价，新增的是可选钩子 `onData` / `onSpawn` / `capture` / `env`
 * （`onData`/`onSpawn` 是旁路；`env` 在未传时行为与抽取前完全一致）。
 */
export function spawnManaged(command: string, opts: SpawnManagedOptions): Promise<ExecOutcome> {
  const { cwd, timeoutMs, signal, env: extraEnv, capture = true, onData, onSpawn } = opts
  return new Promise<ExecOutcome>((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({
        out: '',
        code: null,
        signal: null,
        timedOut: false,
        aborted: true,
        lingering: false,
        capped: false,
        killInvoked: false
      })
      return
    }
    const sh = resolveExecShell()
    const detached = process.platform !== 'win32'
    // win + Git Bash：注入唯一 tag，供 killTree 在 MSYS 侧精确找回整棵进程树（见 MSYS_KILL_SCRIPT）。
    const msys: MsysKillTarget | undefined =
      process.platform === 'win32' && !sh.useShell
        ? { bash: sh.file, tag: `${process.pid}-${++execSeq}-${Date.now().toString(36)}` }
        : undefined
    // 调用方 env 叠加在 execEnv 之上；msys 的 DEVA_EXEC_TAG 必须最后写、不可被调用方覆盖或删除。
    const baseEnv = extraEnv ? { ...execEnv(), ...extraEnv } : execEnv()
    const env = msys ? { ...baseEnv, DEVA_EXEC_TAG: msys.tag } : baseEnv
    let child: ChildProcess
    try {
      child = sh.useShell
        ? spawn(command, { cwd, env, shell: true, windowsHide: true, detached })
        : spawn(sh.file, [...sh.args, command], { cwd, env, windowsHide: true, detached })
    } catch (e) {
      resolvePromise({
        out: '',
        code: null,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnError: (e as Error)?.message ?? String(e),
        lingering: false,
        capped: false,
        killInvoked: false
      })
      return
    }

    if (typeof onSpawn === 'function') {
      try {
        onSpawn(child)
      } catch {
        /* 调用方回调出错不该影响这次运行 */
      }
    }

    const chunks: Buffer[] = []
    let bytes = 0
    let capped = false
    let timedOut = false
    let aborted = false
    let lingering = false
    let done = false
    let killing = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    // 杀树只发起一次（暴产出 / 超时 / 中止可能先后触发）。兜底：仍有漏网进程攥着 stdout/stderr 管道
    // 写端时 close 永不来——宽限期满就主动断开管道、按已知退出码收尾，让工具先返回（状态行注明残留）。
    const kill = (): void => {
      if (killing || done) return
      killing = true
      killTree(child, msys)
      graceTimer = setTimeout(() => {
        lingering = true
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish(child.exitCode)
      }, EXEC_KILL_GRACE_MS)
    }

    const onStreamData = (stream: ExecStream, buf: Buffer): void => {
      // 与抽取前一致：capped 后不再追加（`out` 不越过 10MB）。capture:false 时不做上限判定。
      if (capture && !capped) {
        chunks.push(buf)
        bytes += buf.length
        if (bytes >= EXEC_CAPTURE_BYTES) {
          capped = true
          kill() // 暴产出：停止追加并杀树
        }
      }
      if (onData) {
        try {
          onData(stream, buf)
        } catch {
          /* 调用方回调出错不该影响这次运行 */
        }
      }
    }
    child.stdout?.on('data', (buf: Buffer) => onStreamData('stdout', buf))
    child.stderr?.on('data', (buf: Buffer) => onStreamData('stderr', buf))

    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)

    const onAbort = (): void => {
      aborted = true
      kill()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const finish = (code: number | null, spawnError?: string, sig?: NodeJS.Signals | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({
        out: capture ? Buffer.concat(chunks).toString('utf8') : '', // 先拼再解码，避免多字节被切断
        code,
        signal: sig ?? null,
        timedOut,
        aborted,
        spawnError,
        lingering,
        capped,
        killInvoked: killing
      })
    }

    child.on('error', (e) => finish(null, (e as Error)?.message ?? String(e)))
    child.on('close', (code, sig) => finish(code, undefined, sig)) // close 等 stdio EOF，比 exit 更完整
  })
}

/**
 * 在 cwd 下执行一条命令，合并捕获 stdout+stderr（按到达序），带超时与中止。
 * shell 由 `exec-policy.resolveExecShell` 决定（优先 Git Bash）；detached（posix）建进程组以便杀树，
 * win + Git Bash 则注入 DEVA_EXEC_TAG 供 MSYS 侧杀树。杀树后最多再等 `EXEC_KILL_GRACE_MS` 即返回。
 *
 * 与抽取前**行为逐字节一致**：签名的 `command` 仍是「一条 shell 字符串」，返回值仍是合并后的 `out`。
 */
export function execCapture(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ExecOutcome> {
  return spawnManaged(command, { cwd, timeoutMs, signal })
}

/**
 * ## 对 QA（`proc-run.cjs` / `runner.run`）的适配边界
 *
 * - **入参是 shell 字符串 `command`，不是 `argv`**。`execCapture` / `spawnManaged` 沿用抽取前的
 *   `resolveExecShell()`（win 优先 Git Bash `-l -c`、否则 `shell:true`），**不为迁就 `argv` 接口改 shell**。
 *   本模块**不提供** argv→shell 的拼接/转义（引号规则随 shell 而变，拼错就是注入）：QA 侧把 runner
 *   接口改成接收 `command`（调用方已写好的 shell 命令），不要传 `argv` 再让本模块猜引号。
 * - **环境变量**：`env` 可选，叠加在 `execEnv()`（非交互四项 + 当前 `process.env`）之上；不传时行为与
 *   抽取前完全一致。msys 场景下 `DEVA_EXEC_TAG` 由模块最后写入、调用方不可覆盖或删除。
 * - **分流回调**：传 `onData: (stream, buf) => stream === 'stdout' ? onStdout(buf) : onStderr(buf)`；
 *   `buf` 是原始 `Buffer`，首字节取首次回调即准确。`capture:false` 可省掉内存 `out`
 *   （此时不做 10MB 上限判定、`capped` 恒为 false）。
 * - **返回字段**：`code` / `signal` / `timedOut` / `aborted` / `spawnError` / `capped` / `lingering` /
 *   `killInvoked` / `out`。每条路径都带齐这些键（未触发时为 `null`/`false`）。
 *   `lingering=true` 只表示「杀树后宽限期内 stdio 仍未关闭，**可能**有漏网进程」。
 * - **`treeCleanup` 不能由本模块确认为 `true`**：`killTree` 是尽力而为（win：MSYS 脚本扫 `/proc` +
 *   异步 `taskkill`；posix：杀进程组），模块没有、也无法同步确认「整棵树确实已死」。
 *   诚实映射：`killInvoked === true` → `treeCleanup: 'unknown'`；`killInvoked === false` → `'n/a'`。
 *   **不得因为调用过 kill 就写 `'killed'`**。
 */


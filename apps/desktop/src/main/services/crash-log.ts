/**
 * 崩溃取证：把主进程 / 渲染进程的死因**同步**落进一个纯文本文件。
 *
 * ## 为什么需要它
 *
 * 正式版（安装版）没有控制台，`console.error` 写出去没人看得见。而 Electron 主进程一旦遇到
 * 未捕获异常（`uncaughtException`）或未处理的 promise 拒绝（`unhandledRejection`），默认行为是
 * **进程直接死掉、什么也不留**——用户侧看到的就是「闪退、查不到痕迹」。`crashReporter` 只写
 * minidump 二进制（需要额外用符号表解析），`render-process-gone` 也只是 `console.error` 一行。
 *
 * 于是这里补一条最朴素、最不依赖任何东西的取证路径：**纯文本、追加写、当场 sync 落盘**。
 *
 * ## 为什么必须是同步写
 *
 * 记录完 `uncaughtException` 之后进程马上就要退，任何异步写（`fs.promises` / 流）都来不及落盘。
 * 所以这里一律 `appendFileSync` / `writeFileSync`。宁可这一下有几十毫秒的同步开销——它只在
 * 「进程已经要死了」这条路径上发生。
 *
 * ## 为什么不吞异常
 *
 * 记完必须让进程按原样退出（`process.exit(1)`）：加了 `process.on('uncaughtException')` 就等于
 * 把 Node 的默认终止行为**关掉**了，不显式退出的话进程会带着坏状态继续跑，反而掩盖 bug。
 * 本模块只做取证，不改变崩溃语义。
 *
 * ## 路径与时机
 *
 * 日志落在 `app.getPath('userData')/logs/main-crash.log`。`app.getPath('userData')` 在 ready 前
 * 取不准（`main/index.ts` 的 `isolateDevData()` 也在改它），所以：
 *  · `installCrashHandlers()` 可以在 ready 前调用——早到的错误先攒在内存里；
 *  · ready 后调 `bindCrashLogPath()` 定下真路径，攒下的那几条在那一刻补写。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'

/** 单个日志文件的上限；超过就把现有内容轮转成 `.1`（只留一份旧档，够事后看最近一次崩溃）。 */
const MAX_BYTES = 2 * 1024 * 1024

const LOG_DIRNAME = 'logs'
const LOG_FILENAME = 'main-crash.log'

let logPath: string | null = null
/** ready 之前发生的崩溃先攒着，路径定下后补写（不丢早到的那些）。 */
const pending: string[] = []

/** 统一格式：`[ISO时间] [类型] 正文`，正文里的换行原样保留（栈本来就是多行）。 */
function format(kind: string, body: string, extra?: Record<string, unknown>): string {
  const head = `[${new Date().toISOString()}] [${kind}]`
  const tail = extra && Object.keys(extra).length ? ` ${safeJson(extra)}` : ''
  return `${head} ${body}${tail}\n`
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v)
  } catch {
    return '[unserializable]'
  }
}

/**
 * 把错误（或任意值）转成带完整栈的文本。`unhandledRejection` 的 reason 可能是**任何东西**
 * （字符串、`undefined`、被拒绝的空对象），不能假定是 Error——那样正好丢掉最需要的那条。
 */
function describe(e: unknown): string {
  if (e instanceof Error) return e.stack || `${e.name}: ${e.message}`
  if (typeof e === 'string') return e
  return safeJson(e)
}

/** 超过上限就轮转：现有内容挪到 `.1`（覆盖旧档），随后重新开始。 */
function rotateIfNeeded(path: string): void {
  try {
    if (!existsSync(path)) return
    if (statSync(path).size < MAX_BYTES) return
    renameSync(path, `${path}.1`)
  } catch {
    // 轮转失败不该反过来把这次取证也搞丢：继续往原文件追加。
  }
}

/**
 * 追加一条记录。**同步**，调用方不需要 await。路径还没定下时先攒在内存里。
 *
 * 导出它是给「不是崩溃、但值得留痕」的路径用（渲染进程退出 / 无响应 / 加载失败）；
 * 那些位置不能只 `console.error`，正式版没人看得见。
 */
export function logCrash(kind: string, body: string, extra?: Record<string, unknown>): void {
  const line = format(kind, body, extra)
  if (!logPath) {
    pending.push(line)
    // 正式版控制台不可见，但开发时落到 stderr 仍然有用。
    console.error(line.trimEnd())
    return
  }
  try {
    const dir = join(logPath, '..')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    rotateIfNeeded(logPath)
    appendFileSync(logPath, line, 'utf8')
  } catch (err) {
    // 写不进去也不能让取证本身把进程再弄死一次（这个函数会在崩溃路径上被调用）。
    console.error('[crash-log] 写日志失败：', err)
  }
  console.error(line.trimEnd())
}

/**
 * ready 后调用：定下真实路径，把 ready 前攒下的记录补写进去。
 * 返回路径，供启动时打印一行「崩溃日志在哪儿」（正式版查问题时第一句话就是问这个）。
 */
export function bindCrashLogPath(): string {
  try {
    logPath = join(app.getPath('userData'), LOG_DIRNAME, LOG_FILENAME)
    const dir = join(logPath, '..')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    if (pending.length) {
      rotateIfNeeded(logPath)
      appendFileSync(logPath, pending.join(''), 'utf8')
      pending.length = 0
    }
  } catch (err) {
    console.error('[crash-log] 初始化失败：', err)
  }
  return logPath ?? '(unknown)'
}

/**
 * 装好全局兜底。**尽早调用**（模块顶部、ready 之前）——闪退可能发生在初始化任何一步。
 *
 * `uncaughtException`：记完一律 `process.exit(1)`，保持「未捕获异常 = 进程死」的原语义。
 * `unhandledRejection`：Node 默认只警告不退出，这里同样只记录、**不退出**（改语义会让本来
 * 能继续跑的进程死掉，那不是取证该做的事）。
 */
export function installCrashHandlers(): void {
  process.on('uncaughtException', (err) => {
    logCrash('uncaughtException', describe(err), {
      pid: process.pid,
      uptimeSec: Math.round(process.uptime())
    })
    // 保留原崩溃语义：未捕获异常本就该终止进程（不显式退出就等于把它吞了）。
    process.exit(1)
  })
  process.on('unhandledRejection', (reason) => {
    logCrash('unhandledRejection', describe(reason), { pid: process.pid })
  })
}


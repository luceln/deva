/**
 * 主进程运行日志：按天落盘、同步追加、14 天清理、限流。
 *
 * ## 为什么不是 crash-log 的延伸
 *
 * `crash-log.ts` 写的是「死因」：只在崩溃 / 渲染进程退出 / 无响应时留一条，文件固定
 * `main-crash.log`、按 2MB 轮转。这里写的是「流水」：主进程 `console.warn` / `console.error`
 * 这些原本只在控制台上、正式版没人看得见的留痕（176 处 console.* 绝大多数是静默降级的证据）。
 * 两者语义不同，文件分开（`app-YYYY-MM-DD.log` 与 `main-crash.log` 并列），共用的只有行格式
 * 与轮转（见 `log-format.ts`）。
 *
 * ## 为什么同步写
 *
 * 与 crash-log 同一理由：写不进去的那一下不能反过来把调用方搞死，也不能拖到下一次事件循环
 * 还没落盘就退出（正式版被用户强关，最后几条正好是现场）。日志行很小，同步 append 的开销
 * 可忽略；真正的成本在「重复刷屏」上，所以有限流（见 `logRateLimited`）。
 *
 * ## 限流
 *
 * 同一 `(来源, 消息)` 在 1 秒内重复只写第一条，计数累计，窗口结束时补一条「重复 N 次」。
 * 实测来源：`page-sync` / `remote/hub` / `remote/web/phone` 的重连路径每秒能打几十条相同的 warn。
 *
 * ## 路径与时机
 *
 * 日志落在 `app.getPath('userData')/logs/app-YYYY-MM-DD.log`。`userData` 在 ready 前取不准
 * （`main/index.ts` 的 `isolateDevData()` 在改它），所以：
 *  · `bindAppLogPath()` 在 ready 后调用（`main/index.ts` 的 `whenReady` 里，紧随 `bindCrashLogPath()`）；
 *  · ready 前的行按「发生当时的日期」算成文件名，先攒在内存，bind 时补写。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { formatLine, rotateIfNeeded } from './log-format'
import { redact, redactValue } from './log-redact'

const LOG_DIRNAME = 'logs'
const FILE_PREFIX = 'app-'
const FILE_SUFFIX = '.log'
/** 单个文件上限：10MB（一天的行量远小于它，超了多半是刷屏；轮转只留一份旧档）。 */
const MAX_BYTES = 10 * 1024 * 1024
/** 保留天数：只清理 14 天前的 `app-*.log*`，不动 `main-crash.log`。 */
const RETAIN_DAYS = 14
/** 限流窗口：同一 (来源, 消息) 1 秒内合并。 */
const RATE_WINDOW_MS = 1000

let logDir: string | null = null
/** ready 前（或 bind 失败时）攒下的行：`{ file, line }`，bind 时按文件名补写。 */
const pending: Array<{ file: string; line: string }> = []

/** 限流状态：key → { windowEnd, count, level, source, message }。 */
const rate = new Map<
  string,
  { windowEnd: number; count: number; level: string; source: string; message: string }
>()
let rateTimer: ReturnType<typeof setTimeout> | null = null

/** 文件名里的日期用本地日期（行头是 ISO UTC，文件名贴近「今天」）。 */
export function dayStamp(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function fileNameFor(day: string): string {
  return `${FILE_PREFIX}${day}${FILE_SUFFIX}`
}

/** 目录里属于运行日志的文件（`app-*.log` 与轮转后的 `app-*.log.1`）。 */
function listAppLogs(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.startsWith(FILE_PREFIX) && n.includes(FILE_SUFFIX))
  } catch {
    return []
  }
}

/**
 * 清理 14 天前的 `app-*.log*`。只认匹配 `app-*.log(?:.1)?` 的文件名，**不动** `main-crash.log`。
 * 删不掉的（被占用）跳过，不补记错误（清理失败不该影响写日志本身）。
 */
export function cleanupOldLogs(now = Date.now()): number {
  if (!logDir) return 0
  const cutoff = now - RETAIN_DAYS * 24 * 60 * 60 * 1000
  let removed = 0
  for (const name of listAppLogs(logDir)) {
    const m = /^app-(\d{4}-\d{2}-\d{2})\.log(?:\.1)?$/.exec(name)
    if (!m) continue
    const t = Date.parse(`${m[1]}T00:00:00`)
    if (!Number.isFinite(t) || t >= cutoff) continue
    try {
      rmSync(join(logDir, name), { force: true })
      removed += 1
    } catch {
      /* 删不掉就留到下次 */
    }
  }
  return removed
}

/** 写一行到某天的文件（同步）。目录不在时先建。 */
function appendLine(file: string, line: string): void {
  if (!logDir) {
    pending.push({ file, line })
    return
  }
  try {
    if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true })
    const path = join(logDir, file)
    rotateIfNeeded(path, MAX_BYTES)
    appendFileSync(path, line, 'utf8')
  } catch (err) {
    // 写不进去也不能把调用方弄死（与 crash-log 同一原则）。
    console.error('[app-log] 写日志失败：', err)
  }
}

/** 上一次写过的日期文件名；跨日首次写入触发一次清理。 */
let lastFile: string | null = null
function isNewDay(file: string): boolean {
  if (lastFile === file) return false
  const had = lastFile !== null
  lastFile = file
  return had
}

/**
 * 落一条运行日志。**同步**，调用方不需要 await。
 *
 * @param level 'INFO' | 'WARN' | 'ERROR'
 * @param source 来源标签（`console` / `renderer` / `mobile` / 模块前缀…）
 * @param message 正文；写盘前过 `redact`（落盘即干净）
 * @param extra 附加结构化字段（递归过 `redactValue`）
 */
export function log(level: string, source: string, message: string, extra?: Record<string, unknown>): void {
  const body = redact(String(message ?? ''))
  const safeExtra = extra ? (redactValue(extra) as Record<string, unknown>) : undefined
  const line = formatLine([level, source], body, safeExtra)
  const file = fileNameFor(dayStamp())
  if (isNewDay(file)) cleanupOldLogs()
  appendLine(file, line)
}

/**
 * 限流：同一 (来源, 消息) 在 1 秒窗口内只写第一条，窗口结束时若被合并过则补一条计数。
 * 级别取窗口里第一条的（后续只有消息与来源都相同才会被合并）。
 */
export function logRateLimited(
  level: string,
  source: string,
  message: string,
  extra?: Record<string, unknown>
): void {
  const key = `${source}\u0000${redact(String(message ?? ''))}`
  const now = Date.now()
  const hit = rate.get(key)
  if (hit && now < hit.windowEnd) {
    hit.count += 1
    return
  }
  rate.set(key, { windowEnd: now + RATE_WINDOW_MS, count: 1, level, source, message: String(message ?? '') })
  log(level, source, message, extra)
  if (!rateTimer) {
    rateTimer = setTimeout(() => {
      rateTimer = null
      const now2 = Date.now()
      for (const [k, v] of [...rate.entries()]) {
        if (now2 < v.windowEnd) continue
        rate.delete(k)
        if (v.count > 1) {
          log(v.level, v.source, `（同类日志 ${v.count - 1} 次合并未记）：${v.message}`)
        }
      }
    }, RATE_WINDOW_MS)
    // 不阻止进程退出：限流尾巴丢了无所谓，别把退出拖住。
    rateTimer.unref?.()
  }
}

export function logInfo(source: string, message: string, extra?: Record<string, unknown>): void {
  logRateLimited('INFO', source, message, extra)
}

export function logWarn(source: string, message: string, extra?: Record<string, unknown>): void {
  logRateLimited('WARN', source, message, extra)
}

export function logError(source: string, message: string, extra?: Record<string, unknown>): void {
  logRateLimited('ERROR', source, message, extra)
}

/**
 * ready 后调用：定下真实目录，把 ready 前攒下的行按文件名补写，并清理 14 天前的旧文件。
 * 返回目录路径，供启动时打印一行「运行日志在哪儿」。
 */
export function bindAppLogPath(): string {
  try {
    logDir = join(app.getPath('userData'), LOG_DIRNAME)
    if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true })
    for (const p of pending) appendLine(p.file, p.line)
    pending.length = 0
    cleanupOldLogs()
  } catch (err) {
    console.error('[app-log] 初始化失败：', err)
  }
  return logDir ?? '(unknown)'
}

/** 当前日志目录（未 bind 时为 null）：导出时用。 */
export function appLogDir(): string | null {
  return logDir
}

/** 某天的日志文件名（`app-YYYY-MM-DD.log`）：导出与判据用。 */
export function dayFileFor(d = new Date()): string {
  return fileNameFor(dayStamp(d))
}

let consoleInstalled = false
let inBridge = false

/** 把 console 参数转成一行文本：字符串原样，Error 取 message（栈另由 crash-log 负责），其余 safeJson。 */
function consoleArgsToText(args: unknown[]): string {
  const parts: string[] = []
  for (const a of args) {
    if (typeof a === 'string') parts.push(a)
    else if (a instanceof Error) parts.push(a.stack || `${a.name}: ${a.message}`)
    else {
      try {
        parts.push(typeof a === 'object' ? JSON.stringify(a) : String(a))
      } catch {
        parts.push('[unserializable]')
      }
    }
  }
  return parts.join(' ')
}

/**
 * 接管主进程的 `console.warn` / `console.error`（正式版没有控制台，这些原本没人看得见）：
 * 仍原样输出到 stdout（dev 用），同时把同一行写进运行日志（来源记为 `console`，级别 WARN / ERROR）。
 *
 * 必须在 `installCrashHandlers()` 之后装：崩溃兜底里也会 `console.error`，装上后那条同样会进运行日志
 * （重复但有界：同一消息 1 秒内限流）。桥自身的写入失败用 `inBridge` 防重入，不递归刷屏。
 */
export function installConsoleLogBridge(): void {
  if (consoleInstalled) return
  consoleInstalled = true
  const warn = console.warn.bind(console)
  const error = console.error.bind(console)
  const bridge = (level: string, original: (...a: unknown[]) => void, args: unknown[]): void => {
    original(...args)
    if (inBridge) return
    inBridge = true
    try {
      logRateLimited(level, 'console', consoleArgsToText(args))
    } finally {
      inBridge = false
    }
  }
  console.warn = (...args: unknown[]): void => bridge('WARN', warn, args)
  console.error = (...args: unknown[]): void => bridge('ERROR', error, args)
}

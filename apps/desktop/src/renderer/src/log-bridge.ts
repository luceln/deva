/**
 * 渲染层运行日志桥（#196 第②步）：把渲染层的 warn / error 与未捕获异常回传主进程，
 * 写进同一份按天落盘的 `app-YYYY-MM-DD.log`（见 `main/services/app-log.ts` / `logs-ipc.ts`）。
 *
 * ## 为什么要经 preload 走 IPC，而不是自己写文件
 *
 * 渲染层没有 `fs`、也没有 `userData` 路径（`sandbox: true` + `contextIsolation: true`）。
 * 主进程已经把落盘、脱敏（`log-redact.ts`）、10MB 轮转、1 秒限流都做在 `app-log.ts` 里；
 * 渲染层只负责把事件送过去，**不另造一套格式化 / 限流**——与主进程 `console` 桥接同一口径。
 *
 * ## 为什么还要在渲染层自己限流
 *
 * 主进程的限流发生在「已经过了一次 IPC」之后。一个在 render 循环里抛的错一秒能刷几百次，
 * 每次都发 IPC 会把主进程的 `ipcMain` 队列灌满（开发模式下 React 还会重复抛）。
 * 所以这里先按「同一条 message 1 秒内只发一次」压一道；主进程自己的限流照旧（两道各自有理由）。
 *
 * ## 为什么保留原 console 输出不变
 *
 * 开发模式（`pnpm dev`）里开发者还看 DevTools 控制台；正式版没有控制台，才靠文件。
 * 所以 `reportWarn` / `reportError` 先调原 `console.warn` / `console.error`，再发 IPC——
 * 两边都要有，不能因为回传了就静音控制台。
 *
 * ## 全局钩子只装一次
 *
 * `installLogBridge()` 在 `main.tsx` 入口调一次（`dev-mock/install` 之后、渲染之前），
 * `browser-main.tsx` 也调一次（独立窗口的渲染层同样需要）。`window` 上的 `error` /
 * `unhandledrejection` 监听是全局的，重复装会重复回传，所以用模块级 `installed` 守卫
 * （同 `app-log.ts` 的 `installConsoleLogBridge`）。
 *
 * ## 形状
 *
 * 不引 React，纯 TS：QA 判据能直接 esbuild 打包在 Node 里跑（`check-renderer-log.cjs`），
 * 只需给出 `globalThis.window` 的桩。不清任何产品模块状态、不留只供测试用的导出。
 */
import type { DevaApi } from '../../preload'

/** 写日志级别：跟着 preload 的 `logs.write` 签名走，改契约时类型会红。 */
type RendererLogLevel = Parameters<DevaApi['logs']['write']>[0]

/** 渲染层回传日志的来源标签（主进程行格式 `[ERROR] [renderer] …`）。 */
export const RENDERER_LOG_SOURCE = 'renderer'

/** 同一 message 的限流窗口：与主进程 `app-log.ts` 的 `RATE_WINDOW_MS` 同值（1 秒）。 */
export const LOG_RATE_WINDOW_MS = 1000

/** 摘要上限：主进程 `logs:write` 截到 8000 字符，这里先截到 1000 更耐看。 */
const SUMMARY_MAX = 1000

/**
 * 把任意抛出物变成一行摘要：Error 取 `message` + 栈首行（一条帧），字符串原样，其余 `String()`。
 * 不把整个 error 对象塞进去——IPC 结构化克隆会把整棵对象树都带过去。
 */
export function errorSummary(err: unknown): string {
  if (typeof err === 'string') return err.slice(0, SUMMARY_MAX)
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; stack?: unknown }
    const msg = typeof e.message === 'string' ? e.message : ''
    const frame =
      typeof e.stack === 'string'
        ? (e.stack
            .split('\n')
            .map((s) => s.trim())
            .find((s) => s.startsWith('at ')) ?? '')
        : ''
    if (msg || frame) return [msg, frame].filter(Boolean).join(' | ').slice(0, SUMMARY_MAX)
    try {
      return JSON.stringify(err).slice(0, SUMMARY_MAX)
    } catch {
      return String(err).slice(0, SUMMARY_MAX)
    }
  }
  return String(err).slice(0, SUMMARY_MAX)
}

/** 参数拼成一条文本（同主进程 `consoleArgsToText` 的意图）：字符串原样，其余走 `errorSummary`。 */
export function joinArgs(args: unknown[]): string {
  return args
    .map((a) => (typeof a === 'string' ? a : errorSummary(a)))
    .join(' ')
    .slice(0, SUMMARY_MAX)
}

let installed = false
/** 同一条 message 的上次发送时刻：key 是「级别 + 文本」。 */
const lastSent = new Map<string, number>()

/**
 * 发一条日志给主进程。缺 `window.deva.logs.write`（纯浏览器、dev-mock、老 preload）时静默跳过：
 * 渲染层绝不该因为日志通道不在而抛错（那会变成「日志把产品弄崩」）。
 *
 * 限流：同一（级别, 文本）在 `LOG_RATE_WINDOW_MS` 内只发第一条；被压掉的条数不补发——
 * 渲染层是出事点，不想在窗口末尾再发一条把现场时序搅乱。
 * 返回是否真的发出（供判据断言限流行为，产品路径不看返回值）。
 */
export function sendLog(level: RendererLogLevel, message: string): boolean {
  const text = message.trim()
  if (!text) return false
  const key = `${level}\u0000${text}`
  const now = Date.now()
  const prev = lastSent.get(key)
  if (prev !== undefined && now - prev < LOG_RATE_WINDOW_MS) return false
  lastSent.set(key, now)
  // 表无界增长：只在超过阈值时清掉过期项，常态零成本。
  if (lastSent.size > 200) {
    for (const [k, t] of lastSent) if (now - t >= LOG_RATE_WINDOW_MS) lastSent.delete(k)
  }
  try {
    void window.deva?.logs?.write?.(level, text, RENDERER_LOG_SOURCE)?.catch?.(() => undefined)
  } catch {
    /* 日志通道自身失败不能冒泡到调用方 */
  }
  return true
}

/** 等价原 `console.error`：原输出保留，同时回传主进程日志（`[renderer]` 来源）。 */
export function reportError(...args: unknown[]): void {
  console.error(...args)
  sendLog('error', joinArgs(args))
}

/** 等价原 `console.warn`：原输出保留，同时回传主进程日志。 */
export function reportWarn(...args: unknown[]): void {
  console.warn(...args)
  sendLog('warn', joinArgs(args))
}

/**
 * 装全局错误钩子（`error` + `unhandledrejection`），只装一次。
 *
 * - `error` 事件：取 `ErrorEvent.error` 的摘要；没有 `error` 对象（如跨源脚本的 `Script error.`）
 *   就退回 `event.message`。
 * - `unhandledrejection`：`event.reason` 可能是 Error，也可能是字符串 / 对象 / undefined；
 *   统一走 `errorSummary`。**不调 `preventDefault()`**：让 DevTools 照旧把未处理拒绝标红。
 *
 * 返回值是卸载函数（热重载用）；重复调用直接返回空卸载函数。
 */
export function installLogBridge(): () => void {
  if (typeof window === 'undefined' || installed) return () => undefined
  installed = true
  const onError = (ev: Event): void => {
    const e = ev as ErrorEvent
    const fromErr = e.error !== undefined && e.error !== null ? errorSummary(e.error) : ''
    const text = fromErr || (e.message ? String(e.message) : '未知错误')
    sendLog('error', `[window.error] ${text}`)
  }
  const onRejection = (ev: Event): void => {
    sendLog('error', `[unhandledrejection] ${errorSummary((ev as PromiseRejectionEvent).reason)}`)
  }
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  return () => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
    installed = false
  }
}

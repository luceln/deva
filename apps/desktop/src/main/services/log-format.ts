/**
 * 日志行格式与轮转的共用原语：`crash-log.ts`（崩溃取证）与 `app-log.ts`（运行日志）各写各的文件，
 * 但行的形状与「超上限转 `.1`」只有一份，免得两处漂移。
 */
import { existsSync, renameSync, statSync } from 'fs'

/** 当前时刻的 ISO 字符串（日志行头）。 */
function isoNow(): string {
  return new Date().toISOString()
}

/** JSON 序列化，不可序列化的值用占位，绝不抛出（写日志失败不能把调用方一起弄死）。 */
export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v)
  } catch {
    return '[unserializable]'
  }
}

/**
 * 一行日志：`[ISO时间] [标签…] 正文 {附加字段}`，正文里的换行原样保留（栈本来就是多行）。
 * 崩溃记录传一个标签（`[uncaughtException]`），运行日志传两个（`[WARN] [console]`）。
 */
export function formatLine(tags: readonly string[], body: string, extra?: Record<string, unknown>): string {
  const head = `[${isoNow()}] ${tags.map((t) => `[${t}]`).join(' ')}`
  const tail = extra && Object.keys(extra).length ? ` ${safeJson(extra)}` : ''
  return `${head} ${body}${tail}\n`
}

/** 超过上限就轮转：现有内容挪到 `.1`（覆盖旧档，只留一份），随后重新开始。 */
export function rotateIfNeeded(path: string, maxBytes: number): void {
  try {
    if (!existsSync(path)) return
    if (statSync(path).size < maxBytes) return
    renameSync(path, `${path}.1`)
  } catch {
    // 轮转失败不该反过来把这次写入也搞丢：继续往原文件追加。
  }
}

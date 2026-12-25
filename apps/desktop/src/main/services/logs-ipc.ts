/**
 * 运行日志的 IPC 通道（#196）：
 *
 *   · `logs:write`  渲染层 / 手机端把 warn / error 回传主进程，写入同一天文件（`app-log.ts`，含脱敏与限流）；
 *   · `logs:export` 导出近 3 天的 `app-*.log*` + `main-crash.log*` 为 zip（导出前再过一遍 `redact`）。
 *
 * 导出不碰备份包（`backup-ipc.ts`）：那个是整机复原用的 `.dbk`，这个只是排查用的日志 zip。
 * 打包复用 `bundle-zip-writer.ts` 的流式 `ZipWriter`（条目小、数量少，走 deflate 即可）。
 * 先写 `.part` 全部成功才 rename 成正式名——与 `bundle-export.ts:109-123` 同一约定，失败清理残留。
 */
import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { mkdir, readdir, readFile, rename, rm } from 'fs/promises'
import { join } from 'path'
import { ZipWriter } from './bundle-zip-writer'
import { appLogDir, dayStamp, logError, logInfo, logWarn } from './app-log'
import { redact } from './log-redact'

/** `logs:write` 的入参：渲染层 / 手机端回传的一条告警。 */
export interface LogWriteInput {
  level?: unknown
  message?: unknown
  source?: unknown
}

export interface LogExportResult {
  ok: boolean
  /** 成功时写入的文件路径（用户取消时没有）。 */
  path?: string
  /**
   * 机器可判的失败码，与 `backup-ipc.ts` 同口径：`cancel-discard` 用户取消、`write-failed` 打包 / 落盘失败。
   * 界面优先认它（`ExportLogRow` 的 `isCancel`），不必去比对文案。
   */
  code?: 'cancel-discard' | 'write-failed'
  /** 失败时给用户看的一句话（取消时是固定文案「已取消导出」，有 `code` 在，界面不再靠它判取消）。 */
  message?: string
}

const EXPORT_DAYS = 3

/** 近 N 天（含今天）的本地日期字符串集合。 */
function recentDays(n: number, now = new Date()): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i < n; i++) {
    out.add(dayStamp(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)))
  }
  return out
}

/** 目录里要导出的文件：近 N 天的 `app-*.log*` + `main-crash.log*`。 */
async function collectLogFiles(dir: string, now = new Date()): Promise<string[]> {
  const days = recentDays(EXPORT_DAYS, now)
  let names: string[] = []
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  return names.filter((n) => {
    if (n === 'main-crash.log' || n === 'main-crash.log.1') return true
    const m = /^app-(\d{4}-\d{2}-\d{2})\.log(?:\.1)?$/.exec(n)
    return !!m && days.has(m[1])
  })
}

/** 把选中的日志文件打成 zip：每个条目先 `redact`（导出时再跑一遍，防旧文件漏网）。 */
async function writeLogZip(zipPath: string, dir: string, files: string[]): Promise<void> {
  const zip = await ZipWriter.create(zipPath)
  try {
    for (const name of files) {
      const raw = await readFile(join(dir, name))
      const text = redact(raw.toString('utf8'))
      await zip.addEntry(name, Buffer.from(text, 'utf8'), true)
    }
    await zip.end()
  } catch (e) {
    await zip.abort()
    throw e
  }
}

/** `logs:write` 的处理：过校验 → 按级别落 app-log（沿用限流与脱敏）。 */
export function handleLogWrite(input: LogWriteInput): { ok: boolean } {
  const level = input && typeof input === 'object' ? String(input.level ?? '') : ''
  const message = input && typeof input === 'object' ? input.message : ''
  const source = input && typeof input === 'object' && typeof input.source === 'string' ? input.source : 'client'
  if (typeof message !== 'string' || !message.trim()) return { ok: false }
  const text = message.slice(0, 8000)
  if (level === 'error') logError(source, text)
  else if (level === 'warn') logWarn(source, text)
  else if (level === 'info') logInfo(source, text)
  else return { ok: false }
  return { ok: true }
}

/**
 * 导出日志：先弹保存对话框拿路径，再打包。返回结构不抛出（失败给一句话，界面据此提示）。
 */
export async function exportLogs(getWin: () => BrowserWindow | null): Promise<LogExportResult> {
  const win = getWin()
  const dir = appLogDir()
  if (!dir) return { ok: false, message: '日志目录还没准备好，请重启应用后再试' }
  const stamp = dayStamp()
  const picked = win
    ? await dialog.showSaveDialog(win, {
        title: '导出日志',
        defaultPath: `devaplus-logs-${stamp}.zip`,
        filters: [{ name: 'DevaPlus 日志包', extensions: ['zip'] }]
      })
    : { canceled: true, filePath: undefined }
  if (picked.canceled || !picked.filePath) {
    // 取消也是「失败」回执，但给机器可判的码（同 `backup-ipc.ts:83`），界面据此静默不提示
    return { ok: false, code: 'cancel-discard', message: '已取消导出' }
  }
  const target = picked.filePath
  try {
    await mkdir(dir, { recursive: true })
    const files = await collectLogFiles(dir)
    if (!files.length) {
      // 没有可导出的日志也留一个空包不友好：直接告诉用户。
      return { ok: false, message: '近 3 天没有日志文件' }
    }
    const part = `${target}.part`
    try {
      await writeLogZip(part, dir, files)
      await rename(part, target)
    } catch (e) {
      await rm(part, { force: true }).catch(() => undefined)
      throw e
    }
    return { ok: true, path: target }
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    // 导出失败本身也要留痕（正式版没人看得见控制台）。
    logError('logs', `导出日志失败：${message}`)
    return { ok: false, code: 'write-failed', message: `导出失败：${message}` }
  }
}

/** 注册日志通道（`main/index.ts` 的 whenReady 里调用）。 */
export function registerLogsIpc(getWin: () => BrowserWindow | null): void {
  ipcMain.handle('logs:write', (_e, input: LogWriteInput) => handleLogWrite(input ?? {}))
  ipcMain.handle('logs:export', () => exportLogs(getWin))
}

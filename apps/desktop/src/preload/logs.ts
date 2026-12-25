/**
 * preload：运行日志通道（#196）。
 *
 * 单独成模块的理由与 `import.ts` / `backup.ts` 一致：主功能不该为了加一组通道去改动
 * `preload/index.ts` 里已经稳定的那部分。
 */
import { ipcRenderer } from 'electron'

export interface LogExportResult {
  ok: boolean
  /** 成功时写入的文件路径（用户取消时没有）。 */
  path?: string
  /** 机器可判的失败码，与主进程 `logs-ipc.ts` 同口径：`cancel-discard` 取消、`write-failed` 打包落盘失败。 */
  code?: 'cancel-discard' | 'write-failed'
  /** 失败 / 取消时给用户看的一句话。 */
  message?: string
}

export const logsApi = {
  /** 回传一条 warn / error / info（主进程按天落盘，含脱敏与限流）。 */
  write: (level: 'warn' | 'error' | 'info', message: string, source?: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('logs:write', { level, message, source }),

  /** 导出近 3 天的日志 zip：主进程弹保存对话框，返回写入路径或失败原因。 */
  exportLogs: (): Promise<LogExportResult> => ipcRenderer.invoke('logs:export')
}

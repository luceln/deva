/**
 * 设置 › 关于 › 「导出日志」（#196 第②步）。
 *
 * ## 为什么单独一个文件而不是写进 AboutPane
 *
 * `SettingsPane.tsx` 已 925 行（AGENTS.md 约定源文件超约 800 行新功能另建模块）。
 * 这一行自带状态机（导出中 / 成功 / 失败 / 取消），自洽，抽出来 AboutPane 只加一行引用。
 *
 * ## 交互口径
 *
 * - 按钮走 `.btn` 体系（不用 `.cf-btn`），行结构用 `.cf-set` / `.cf-set__row`，与 UpdateSection
 *   里那两行设置同宽（`.cf-about` 是居中列，这里拉满 380 并改回左对齐）。
 * - 成功：在行下原样显示保存路径（`exportDone: '已导出：{path}'`）。
 * - 取消：**不提示**（同备份页的 `cancel-discard` 口径，用户自己按的取消没必要报错）。
 * - 失败：原样显示主进程给的 `message`（它已写成一句人话），不吞。
 * - 缺 `window.deva.logs.exportLogs`（纯浏览器 / dev-mock 旧桩）：按钮禁用，不假装能导。
 *
 * ## 取消怎么识别
 *
 * 主进程 `logs-ipc.ts` 取消时返回 `{ ok: false, code: 'cancel-discard', message: '已取消导出' }`
 * （与 `backup-ipc.ts` 同口径）。这里**优先认 `code`**，没有 `code` 时退回认那句固定文案——
 * 兼容旧主进程 / 旧桩。两条都写在 `isCancel()` 一处。
 */
import { useState } from 'react'
import { Download, Loader2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import type { DevaApi } from '../../../preload'

/** 导出结果形状：跟 preload 的 `logs.exportLogs` 走，改契约时这里会红。 */
type LogExportResult = Awaited<ReturnType<DevaApi['logs']['exportLogs']>>

/** 主进程取消导出时的固定文案（`main/services/logs-ipc.ts`）：`code` 缺失时作退回识别用。 */
const CANCEL_MESSAGE = '已取消导出'

/** 取消判定：优先 `code === 'cancel-discard'`，退回认固定文案。 */
function isCancel(r: LogExportResult | null | undefined): boolean {
  if (!r || r.ok) return false
  if (r.code === 'cancel-discard') return true
  return r.message === CANCEL_MESSAGE
}

export function ExportLogRow(): React.JSX.Element {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const canExport = typeof window.deva?.logs?.exportLogs === 'function'

  const run = async (): Promise<void> => {
    if (busy || !canExport) return
    setBusy(true)
    setMsg(null)
    try {
      const r = await window.deva.logs.exportLogs()
      if (r?.ok) {
        setMsg({ kind: 'ok', text: fill(t('cf.logExport.done'), { path: r.path ?? '' }) })
      } else if (isCancel(r)) {
        /* 用户取消：不提示（同备份页口径）。 */
      } else {
        setMsg({ kind: 'err', text: r?.message ?? t('cf.logExport.failed') })
      }
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error)?.message ?? t('cf.logExport.failed') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="cf-set" style={{ alignSelf: 'stretch', textAlign: 'left', width: '100%' }}>
      <div className="cf-set__row" style={{ flexWrap: 'wrap' }}>
        <span
          className="cf-set__label"
          style={{ flex: '1 1 0%', minWidth: 'min(100%, 160px)', overflowWrap: 'anywhere' }}
        >
          {t('cf.logExport.title')}
          <span className="cf-set__hint">{t('cf.logExport.hint')}</span>
        </span>
        <span style={{ marginLeft: 'auto', display: 'inline-flex', flex: 'none' }}>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => void run()}
            disabled={busy || !canExport}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
            {busy ? t('cf.logExport.exporting') : t('cf.logExport.btn')}
          </button>
        </span>
      </div>
      {msg && (
        <div className="cf-set__row">
          <span className={msg.kind === 'ok' ? 'cf-backup__ok' : 'cf-backup__err'}>{msg.text}</span>
        </div>
      )}
    </section>
  )
}

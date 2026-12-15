/**
 * 推进门预检与「带缺口强推」的确认流程（#51）。
 *
 * 从 `BoardPane` 抽出来单独一个模块：看板主屏已经很长，强推的确认框正文与
 * 「预检 → 弹缺口 → 强推」三步只该有一份实现，拖拽、卡面推进、详情改列共用它。
 *
 * 返回 `'proceed'` 表示证据齐、调用方继续走普通 `setColumn`；`'forced'` 表示
 * 已强推并写过板（调用方别再写一次）；`'stop'` 表示用户取消或调用失败，板上零变化。
 */
import type { ReactNode } from 'react'
import type { BoardColumn } from '../../../shared/board-protocol'
import { COLUMN_LABEL_KEY, type RendererColumn } from './board-shared'
import { boardApi } from './board-api'
import { fill } from './shell-common'

export type AdvanceGateOutcome = 'proceed' | 'stop' | 'forced'

interface GateDeps {
  t: (key: string) => string
  dialog: { confirm: (opts: {
    title?: string
    message?: ReactNode
    confirmText?: string
    cancelText?: string
    variant?: 'default' | 'danger'
  }) => Promise<boolean> }
  toast: { show: (opts: { variant?: 'success' | 'warning' | 'error'; message: string }) => void }
  applyWrite: (
    r: { ok: boolean; card?: unknown; reason?: string; message?: string },
    failKey: string
  ) => boolean
}

function colLabel(t: (key: string) => string, col: BoardColumn): string {
  return t(COLUMN_LABEL_KEY[col as RendererColumn] ?? `cf.board.col_${col}`)
}

function gateConfirmBody(
  t: (key: string) => string,
  to: BoardColumn,
  gates: Array<{ column: BoardColumn; ok: boolean; evidence: string[]; missing: string[] }>,
  maxReachable: BoardColumn | null
): ReactNode {
  return (
    <div className="bd__gateconfirm">
      <p>{fill(t('cf.board.advanceBlockedIntro'), { to: colLabel(t, to) })}</p>
      <div className="bd__gateconfirmlist">
        {gates.map((g) => (
          <div key={g.column} className={`bd__gateconfirmrow${g.ok ? ' is-ok' : ' is-missing'}`}>
            <div className="bd__gateconfirmhd">
              <span className="bd__gateconfirmmark" aria-hidden="true">{g.ok ? '✓' : '✗'}</span>
              <span>{colLabel(t, g.column)}</span>
              <span className="bd__gateconfirmstatus">
                {g.ok ? t('cf.board.advanceGateMet') : t('cf.board.advanceGateMissing')}
              </span>
            </div>
            {!g.ok &&
              g.missing.map((line, i) => (
                <div key={`m-${i}`} className="bd__gateconfirmfact">
                  {line}
                </div>
              ))}
            {g.ok &&
              g.evidence.map((line, i) => (
                <div key={`e-${i}`} className="bd__gateconfirmfact">
                  {line}
                </div>
              ))}
          </div>
        ))}
      </div>
      <p className="bd__gateconfirmmax">
        {maxReachable
          ? fill(t('cf.board.advanceMaxReachable'), { col: colLabel(t, maxReachable) })
          : t('cf.board.advanceMaxReachableNone')}
      </p>
    </div>
  )
}

export async function reviewAdvanceGate(opts: {
  deps: GateDeps
  cardId: string
  to: BoardColumn
  dragged: boolean
}): Promise<AdvanceGateOutcome> {
  const { deps, cardId, to, dragged } = opts
  const { t, dialog, toast, applyWrite } = deps
  let preview
  try {
    preview = await boardApi().advanceCheck(cardId, to)
  } catch {
    toast.show({ variant: 'error', message: t('cf.board.advanceCheckFailed') })
    return 'stop'
  }
  if (!preview.ok) {
    toast.show({ variant: 'error', message: preview.message?.trim() || t('cf.board.advanceCheckFailed') })
    return 'stop'
  }
  if (preview.gatesOk) return 'proceed'
  const gates = preview.gates.length > 0
    ? preview.gates
    : (preview.targets.find((x) => x.to === to)?.gates ?? [])
  const confirmed = await dialog.confirm({
    title: t('cf.board.advanceBlockedTitle'),
    message: gateConfirmBody(t, to, gates, preview.maxReachable),
    confirmText: t('cf.board.advanceForceConfirm'),
    cancelText: t('cf.board.advanceForceCancel')
  })
  if (!confirmed) return 'stop'
  let r
  try {
    r = await boardApi().advanceForce(cardId, to, dragged)
  } catch {
    toast.show({ variant: 'error', message: t('cf.board.advanceForceFailed') })
    return 'stop'
  }
  const ok = applyWrite(r, 'cf.board.advanceForceFailed')
  if (ok) {
    toast.show({
      variant: 'success',
      message: fill(t('cf.board.advanceForceDone'), { col: colLabel(t, to) })
    })
    return 'forced'
  }
  return 'stop'
}

import type { MessageLevel, PlusDisplayActResult, PlusDisplayError } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { DEFAULT_MESSAGE_LEVEL, getConfig, isConfigHeld, isMessageLevel, publishConfigChanged, setConfigDetailed } from '../../config'
import { DeltaFeed } from './delta-feed'

/**
 * 手机端 plus 扩展的消息显示档位（#137）：快照 / 增量下发与写入（adapter.ts 只负责接线）。
 *
 * 唯一值就是 `config.json` 顶层 `display.messageLevel`（一个电脑一个值、所有连接手机共用，用户已拍板）。
 * 写入走与 PC 的 `config:set` 同一服务层函数（`setConfigDetailed`，顶层浅合并），不另起存储。
 *
 * ## 怎么知道变了 / 怎么广播
 *  - 手机 `plus_display_act` 写成功：本模块收尾时 `publishConfigChanged({ keys: ['display'] })`，adapter 的
 *    `onConfigChanged` 订阅据此 schedule（同时让 PC 渲染层收到 `config:changed` 刷新）；
 *  - PC 端 `config:set` 写盘：走 `onConfigWritten`（不带 keys，任何写盘都 schedule，去抖后档位没变则不发）；
 *  - 外部手改 config.json：`config-watch` → `onConfigChanged`（keys 含 `display`）。
 * 三条都只 schedule；`DeltaFeed` 按基线比，档位没变就返回 null、不发帧。
 *
 * ## 不做
 * 服务端按档位过滤投影（精简就不发思考/工具）依赖 #121 的思考/工具明细帧，本轮只做设置与同步。
 */

/** 档位变化去抖：与看板 / 成员 / 模型设置同一档。 */
const DISPLAY_DEBOUNCE_MS = 300

/** 当前档位（只读，不写盘）：配置里的 `display.messageLevel`；没配置 / 值不认识回落 `brief`。 */
export function readDisplayLevel(): MessageLevel {
  const d = getConfig().display
  const v = d && typeof d === 'object' && !Array.isArray(d) ? (d as { messageLevel?: unknown }).messageLevel : undefined
  return isMessageLevel(v) ? v : DEFAULT_MESSAGE_LEVEL
}

/** `config:changed` 的 keys 里哪些与档位有关。 */
export function displayChangedByKeys(keys: readonly string[]): boolean {
  return keys.includes('display')
}

/** 档位下发的只读状态（快照 / 增量共用的投影）。 */
export interface DisplayState {
  level: MessageLevel
}

/** 上一次发给手机的状态摘要：档位是单值，基线就是那个值本身。 */
export type DisplayBaseline = MessageLevel

export function snapshotFrame(st: DisplayState, rev: number, rid?: string): WebServerFrame {
  return { t: 'plus_display', ...(rid ? { rid } : {}), rev, level: st.level }
}

/**
 * 档位下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖（见 `DeltaFeed`）。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class DisplayFeed extends DeltaFeed<DisplayState, DisplayBaseline> {
  protected readonly debounceMs = DISPLAY_DEBOUNCE_MS

  protected readState(): DisplayState {
    return { level: readDisplayLevel() }
  }

  protected snapshotFramesFor(st: DisplayState, rev: number, rid?: string): WebServerFrame[] {
    return [snapshotFrame(st, rev, rid)]
  }

  protected baselineFor(st: DisplayState): DisplayBaseline {
    return st.level
  }

  /** 档位变了才发增量；没变（重复 set 同一档位）返回 null，不产生多余帧。 */
  protected deltaFrame(base: DisplayBaseline, st: DisplayState, nextRev: () => number): WebServerFrame | null {
    if (base === st.level) return null
    return { t: 'plus_display_delta', rev: nextRev(), level: st.level }
  }
}

/* ───────────── 写操作（plus_display_act） ───────────── */

/** 写 `display` 段：顶层浅合并（保留 display 下其它将来字段），写成功后让 PC 渲染层收到 config:changed。 */
function writeDisplayLevel(level: MessageLevel): PlusDisplayActResult {
  if (isConfigHeld()) return { ok: false, error: 'busy', message: '电脑端正在导入配置，稍后再试' }
  const d = getConfig().display
  const raw = d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {}
  const r = setConfigDetailed({ display: { ...raw, messageLevel: level } })
  if (!r.ok) {
    return { ok: false, error: 'write-failed', message: r.code ? `${r.code}${r.detail ? `：${r.detail}` : ''}` : undefined }
  }
  // 让 PC 渲染层收到 config:changed 刷新（config:set 回写不广播，见 config.ts 的说明）。
  publishConfigChanged({ keys: ['display'], source: 'external' })
  return { ok: true, level }
}

/**
 * `plus_display_act` 的通道处理：执行一次档位写入，回 `plus_display_act_result`（只回发起连接，rid 原样带回）。
 * 缺 rid 回现有错误帧 `err`（没法关联回执）。变更本身由 `plus_display_delta` 广播（写盘事件触发）。
 */
export function handlePlusDisplayAct(send: (f: WebServerFrame) => void, rid: unknown, act: unknown): void {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_display_act 缺少 rid，无法回执' })
    return
  }
  const reply = (result: PlusDisplayActResult): void => send({ t: 'plus_display_act_result', rid, result })
  const fail = (error: PlusDisplayError, message: string): void => reply({ ok: false, error, message })
  try {
    if (!act || typeof act !== 'object') return fail('bad-action', 'act 形状不对')
    const a = act as Record<string, unknown>
    if (a.op !== 'set') return fail('bad-action', `不认识的操作：${String(a.op)}`)
    if (!isMessageLevel(a.level)) return fail('invalid', 'level 只能是 brief / noTools / noThink / all')
    reply(writeDisplayLevel(a.level))
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    console.warn(`[remote-web] plus_display_act 执行异常（rid ${rid}）：${message}`)
    reply({ ok: false, error: 'error', message })
  }
}

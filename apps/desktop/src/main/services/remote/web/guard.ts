import type { GuardLevel } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { readGuardLevel } from '../../quality-guard'
import { DeltaFeed } from './delta-feed'

/**
 * 手机端 plus 扩展的质量护栏档位（#165 尾巴）：快照 / 增量下发（adapter.ts 只负责接线）。
 *
 * 唯一值就是 `config.json` 的 `antiHandroll.level`，读法与桌面端同一个函数 `readGuardLevel()`
 * （缺省 / 非法 / 读配置失败一律 `off`），这里不另读配置、也不写配置——手机端只消费，改档位仍在电脑端设置页。
 * 手机端拿它算看板推进门 / 结项门的 `GateOpts`（`gateOptsOf`：`on = level !== 'off'`），与桌面端同口径。
 *
 * ## 怎么知道变了 / 怎么广播
 *  - PC 端设置页改档位：`config:set` → `setConfigDetailed` 写盘 → `onConfigWritten`（不带 keys，任何写盘都
 *    schedule，去抖后档位没变则不发）；
 *  - 外部手改 config.json：`config-watch` → `onConfigChanged`（keys 含 `antiHandroll`）。
 * 两条都只 schedule；`DeltaFeed` 按基线比，档位没变就返回 null、不发帧。
 *
 * 没有 `plus_guard_act`：手机端不改档位（本任务不做，也不推别的配置项）。
 */

/** 档位变化去抖：与看板 / 成员 / 模型设置 / 显示档位同一档。 */
const GUARD_DEBOUNCE_MS = 300

/** `config:changed` 的 keys 里哪些与档位有关（`antiHandroll` 是 config.json 的顶层键）。 */
export function guardChangedByKeys(keys: readonly string[]): boolean {
  return keys.includes('antiHandroll')
}

/** 档位下发的只读状态（快照 / 增量共用的投影）。 */
export interface GuardState {
  level: GuardLevel
}

/** 上一次发给手机的状态摘要：档位是单值，基线就是那个值本身。 */
export type GuardBaseline = GuardLevel

export function snapshotFrame(st: GuardState, rev: number, rid?: string): WebServerFrame {
  return { t: 'plus_guard', ...(rid ? { rid } : {}), rev, level: st.level }
}

/**
 * 档位下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖（见 `DeltaFeed`）。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class GuardFeed extends DeltaFeed<GuardState, GuardBaseline> {
  protected readonly debounceMs = GUARD_DEBOUNCE_MS

  protected readState(): GuardState {
    return { level: readGuardLevel() }
  }

  protected snapshotFramesFor(st: GuardState, rev: number, rid?: string): WebServerFrame[] {
    return [snapshotFrame(st, rev, rid)]
  }

  protected baselineFor(st: GuardState): GuardBaseline {
    return st.level
  }

  /** 档位变了才发增量；没变（重复写同一档位）返回 null，不产生多余帧。 */
  protected deltaFrame(base: GuardBaseline, st: GuardState, nextRev: () => number): WebServerFrame | null {
    if (base === st.level) return null
    return { t: 'plus_guard_delta', rev: nextRev(), level: st.level }
  }
}

/**
 * 门控档位 → `shared/board-gates.ts` 的 `GateOpts`（#165 尾巴）。
 *
 * 桌面端由主进程 `main/services/quality-guard.ts` 的 `gateOpts()` 算这一组开关：
 * `on = readGuardLevel() !== 'off'` → `{ requireAcceptance: on, requireFailFirst: on }`，
 * 缺省 / 非法值 / 读配置失败一律 `off`。手机端读不到电脑端的 config，只拿电脑端下发来的档位，
 * 所以换算只写这一处，界面里不许就地判 `level`（写第二份就会两边漂）。
 *
 * 拿不到档位（老电脑端没下发 / mock 没给 / 非法值）按 `off`：与 `readGuardLevel()` 的回落同一条规则，
 * 不给「缺省 true」去拦人。判宽了不会放错卡——服务层 `advanceCard(..., gateOpts())` 还会复判并回缺口；
 * 判严了却会挡住本来能过的一列（就是这次口径不一致报的现象：手机端被拦、桌面不拦）。
 */
import type { GateOpts } from '../../../shared/board-gates'
import type { PlusGuardLevel } from '../../plus-types'

/** `level === 'off'`：两道开关都关（键名与形状照 `gateOpts()` 的返回，别自己起名）。 */
const GATE_OPTS_OFF: GateOpts = { requireAcceptance: false, requireFailFirst: false }
/** 非 `off`（`standard` / `strict`）：两道开关都开。 */
const GATE_OPTS_ON: GateOpts = { requireAcceptance: true, requireFailFirst: true }

/** 档位 → 门开关。只认 `standard` / `strict` 为开，其余（含 `off` / 缺省 / 非法）为关。 */
export function gateOptsOf(level: PlusGuardLevel | null | undefined): GateOpts {
  return level === 'standard' || level === 'strict' ? GATE_OPTS_ON : GATE_OPTS_OFF
}

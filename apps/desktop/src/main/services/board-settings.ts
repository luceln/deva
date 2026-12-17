import { readFileSync } from 'fs'
import { join } from 'path'
import { getDevaHome } from './config'
import { writeFileAtomic } from './atomic-write'
import { DEFAULT_BOARD_SETTINGS, type BoardSettings, type BoardWriteResult } from '../../shared/board-protocol'

/**
 * 看板 · 设置（主进程）：`board-settings.json` 的读写。
 *
 * ## 为什么单独一个文件
 *
 * 设置与看板数据是**两个文件、两套默认值、两种语义**：`board.json` 是卡与项目（全量
 * `persist()` 回写），`board-settings.json` 是界面偏好（部分更新、写失败不改内存）。
 * 它们唯一的共同点是「同一个目录下的 JSON」——为这一点相似把它们捆在一个文件里，
 * 只会让「哪个是真相、哪个是偏好」更难分清。
 *
 * 依赖方向：本文件只依赖 `config` / `atomic-write` / 协议，**不依赖 `board-store`**（无环）。
 */

function settingsFile(): string {
  return join(getDevaHome(), 'board-settings.json')
}

// ── 看板设置 ─────────────────────────────────────────────────────────────────

/**
 * 读看板设置。**缺文件 / 缺字段 / 损坏 → 一律补默认值，绝不抛、绝不返回半份**。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 首次运行没有文件 → `DEFAULT_BOARD_SETTINGS` 的**副本**（不是同一个对象：
 *    调用方改了它会污染「默认值」这份唯一事实来源）。
 *  - 旧版本文件缺新字段 → 逐键补：先铺一层默认，再盖磁盘值。**不整体丢弃**磁盘内容
 *    ——用户改过的其他设置要保住。
 *  - 字段类型不对（`columnWidth: 240` 是数字、`showDrafts: "yes"` 是字符串）→ 该字段回落默认。
 *    逐个校验，不整份作废：一个字段写坏不该把 4 项设置全清掉。
 *  - 文件是非法 JSON → 全默认。
 *  - `defaultKind` 缺字段 / 未知值 / 类型不对 → 回落 `'all'`；显式存的 `req` / `bug` 原样保留。
 *  - `columnWidth` 空串 → 回落 `'240'`（空列宽会让整列塌掉，看起来像卡都不见了）。
 */
export function readBoardSettings(): BoardSettings {
  const d: BoardSettings = { ...DEFAULT_BOARD_SETTINGS }
  let raw: unknown = null
  try {
    raw = JSON.parse(readFileSync(settingsFile(), 'utf8'))
  } catch {
    return d
  }
  if (!raw || typeof raw !== 'object') return d
  const r = raw as Record<string, unknown>
  const bool = (k: keyof BoardSettings): boolean =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : (d[k] as boolean)
  const str = (k: keyof BoardSettings): string =>
    typeof r[k] === 'string' && (r[k] as string).trim() ? (r[k] as string).trim() : (d[k] as string)
  return {
    showDrafts: bool('showDrafts'),
    autoConfirm: bool('autoConfirm'),
    columnWidth: str('columnWidth'),
    defaultKind:
      r.defaultKind === 'req' || r.defaultKind === 'bug' || r.defaultKind === 'all'
        ? r.defaultKind
        : 'all',
    /* 质量门：逐列读，字段缺失 / 类型不对逐键回落默认（true）。不整体丢弃其它列。 */
    qualityGates: readQualityGates(r.qualityGates)
  }
}

/**
 * 质量门三列开关的**逐键**读取。
 *
 * 边界（与整份设置同一个原则：一个字段写坏只该它自己回落，不连累其它）：
 *  - `raw` 不是对象 / 缺 → 三列全 `true`（默认全开）；
 *  - 某列值不是布尔（`"yes"` / `1`）→ 该列回落 `true`；
 *  - 某列缺（旧文件只有 `clarified`）→ 缺的列补 `true`，有的列用磁盘值。**不整体重置。**
 */
function readQualityGates(raw: unknown): BoardSettings['qualityGates'] {
  const d = DEFAULT_BOARD_SETTINGS.qualityGates
  if (!raw || typeof raw !== 'object') return { ...d }
  const r = raw as Record<string, unknown>
  const one = (k: keyof BoardSettings['qualityGates']): boolean =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : d[k]
  return { clarified: one('clarified'), planned: one('planned'), building: one('building') }
}

/**
 * 改看板设置（**部分更新**：只覆盖传进来的键）。
 *
 * 边界：
 *  - `patch` 里只有非法值（如 `columnWidth: 12` 是数字）→ 忽略该键，其余照改，返回成功。
 *    不整体拒绝：用户改了 3 项、其中 1 项类型错时，另 2 项不该白改。
 *  - `patch` 是 `null` / 非对象 → `invalid`。
 *  - 写盘失败 → `write-failed`，**内存里的设置不改**（设置没有「先让用户看到新值」的必要，
 *    回滚更诚实——否则下次读盘才发现的差异会让人困惑）。
 *  - 并发两次：IPC 串行；每次都是「读磁盘 → 合并 → 写」，后一次读到的是前一次的结果。
 */
export function writeBoardSettings(patch: Partial<BoardSettings>): BoardWriteResult<BoardSettings> {
  if (!patch || typeof patch !== 'object') {
    return { ok: false, reason: 'invalid', message: '设置补丁不是对象' }
  }
  const next = readBoardSettings()
  if (typeof patch.showDrafts === 'boolean') next.showDrafts = patch.showDrafts
  if (typeof patch.autoConfirm === 'boolean') next.autoConfirm = patch.autoConfirm
  if (typeof patch.columnWidth === 'string' && patch.columnWidth.trim()) next.columnWidth = patch.columnWidth.trim()
  /* 只接受三者之一；其它值忽略（与其它字段的非法值同一处理：不整体拒绝，也不写坏）。 */
  if (patch.defaultKind === 'req' || patch.defaultKind === 'bug' || patch.defaultKind === 'all') {
    next.defaultKind = patch.defaultKind
  }
  /*
   * 质量门：**逐列部分更新**（只覆盖 patch 里给了布尔的列）。这样用户可以只关 `planned`、
   * 其余两列保持原状，不必每次提交完整三列。非对象 / 某列非布尔一律忽略该列。
   */
  if (patch.qualityGates && typeof patch.qualityGates === 'object') {
    const g = patch.qualityGates as Record<string, unknown>
    for (const k of ['clarified', 'planned', 'building'] as const) {
      if (typeof g[k] === 'boolean') next.qualityGates[k] = g[k] as boolean
    }
  }

  try {
    writeFileAtomic(settingsFile(), JSON.stringify(next, null, 2))
  } catch (e) {
    return {
      ok: false,
      reason: 'write-failed',
      message: `写入看板设置失败：${(e as Error).message}`,
      card: readBoardSettings()
    }
  }
  return { ok: true, card: next }
}


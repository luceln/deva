import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { writeFileAtomic } from './atomic-write'
import { mediaReplacer } from './media-store'
import { backupBroken } from '../importer-target'
import type { StoredSession } from './chat-store'

/**
 * 会话文件的冷热分离（#272）：把冷字段拆到同目录的旁文件 `<id>.cold.json`。
 *
 * ## 为什么拆
 *
 * 本机最大的会话 21.4MB，其中 `messages` 只占 0.16MB，`checkpoints` 7.03M / `thinking` 7.29M /
 * `summaries` 2.02M / `durations` 0.13M 合计九成以上。这些字段只有「载入整条会话」时才用得到，
 * 而启动期的索引重建、列表预览、总览回填、导入比对都只读主文件——以前每读一次都要把整份 21MB 解析一遍。
 *
 * ## 三条硬约束
 *
 *  - **不删历史、不截断、不做有损压缩**：五个字段原样搬过去，一个字节都不丢；主文件 + 旁文件 = 原来那份。
 *  - **清单固定**（`COLD_FIELDS`），不按「哪个大拆哪个」——那样判据随数据漂移，读写两端会对不上。
 *  - **低耦合**：读写逻辑都在这里，`chat-store.ts`（上游原版文件）只留调用点；导入器只需认文件名。
 *
 * ## 数据安全的底线（三轮审查后定，勿删）
 *
 *  1. **读坏了就不许再写坏**：旁文件解析失败 / 字段形状不对 / 读不出来时，在会话对象上打一个
 *     **不可枚举**的降级标记；`writeColdFile` 见到它就**不覆盖**旁文件（只 warn）。否则「读一次坏文件、
 *     下一次自动保存把可抢救的旁文件改写成 `{}` 或残片」，损坏从可修复变成永久。
 *     ⚠️ 不可枚举属性**进不了 `Object.keys` / `Object.assign`**：凡是用「拷可枚举字段」的方式换掉会话对象
 *     内容的地方（`adoptSessionFile`），必须显式调 `carryColdMeta` 把标记搬过去（第二轮审查第 1 条）。
 *  1b. **降级分两态：拒写 vs 仅本次不合并**（第三轮审查 B-1，用户拍板「允许下一次保存自愈」）：
 *     - **拒写**（`read` / `parse` / `shape` / `field-shape:<k>`）：旁文件读不出、解析失败或形状不合格，
 *       那份字节读不懂、可能还能抢救 → 永远不覆盖；
 *     - **仅本次不合并**（`rev`）：旁文件能解析、只是 `coldRev` 与主文件对不上（先写旁文件、主文件没写成 /
 *       崩溃留下的「主旧旁新」中途态）。读的当次仍**不合并**（不把两个时刻的字段拼成假快照），
 *       但**下一次保存允许把主文件 + 旁文件整对重写成同一个新指纹**，从而自愈、恢复正常更新。
 *       新快照的取法（`mergeColdPayload`）：内存里**有**的字段以内存为准整块写（那是此刻的真值）；
 *       内存里没有的字段（崩溃重启后内存一个旧冷字段都没有）沿用磁盘那份对不上的旁文件——
 *       否则一次普通保存会把整条会话的冷字段抹掉，而不只是丢掉「那次没落盘的更新」。
 *       旁文件里某个字段形状不合格、内存里又没有这个字段时，这次仍不写（保留读不懂的字节，不拿缺字段的快照覆盖）。
 *       写成功后才清掉标记（`writeColdFile`）。
 *  2. **主文件与旁文件要对得上**（`coldRev`）：两边各写一份同值的指纹（旁文件冷字段的字节数 + 短哈希）。
 *     只有「两边都是字符串且相等」或「两边都没有指纹（旧格式 / 手写夹具）」才合并；其余一律 warn + 降级：
 *     - 指纹不等：挡住「新旁文件 + 旧主文件」这种先旁后主的中途态被当成完整快照读回来；
 *     - 任一侧指纹类型不对（数字 / 对象 / null）：不拿 `String(...)` 糊成一句 warn，同样降级；
 *     - **旁文件有指纹而主文件没有**：主文件要么还没拆（不该有带指纹的旁文件），要么是上一次
 *       `written === false` 的保存写出的「无指纹主文件」。两种都不能确认配对 → 降级、不合并。
 *     **主文件落盘口径**（`mainDocFor`）：本次真的写了旁文件（`written === true`）才写它给的 `coldRev`；
 *     `written === false`（degraded / backup-failed / empty / empty-no-file）**一律不写 `coldRev`**，
 *     主文件变成「无指纹态」。其中：
 *     - `empty`：磁盘上旧旁文件还在，旧指纹若照旧写进主文件，下一次读会「确认」这份对不上的配对、
 *       把旧冷字段合并进新主文件；不写指纹后，下一次读按第 2 条判成 `rev` 降级，不合并（下一次保存可自愈）；
 *     - `empty-no-file`：磁盘上根本没有旁文件，无指纹就是实际状态；下一次读只会走 ENOENT 的正常缺省，
 *       不会降级、也不再触发 [1] 的拒写。
 *  3. **不动来路不明的旁文件**：`writeColdFile` 若发现目标已有旁文件、而内存里没有它的指纹（说明这份
 *     不是本进程读到的那个版本：旧格式遗留、别的进程写的、或读的时候还没拆出去），先按 `backupBroken`
 *     的命名约定改名备份，再写新文件。**备份失败就不写**（`skipped: 'backup-failed'`）——不能 warn 一句
 *     再把旧字节覆盖掉（第二轮审查第 4 条）。`rev` 降级时读端已经把磁盘那份旁文件的指纹记在内存上
 *     （它能解析、形状合格、下一次保存会以它为底重写），所以自愈走整份覆盖，不再多留一份 `.bad-*`。
 *  4. **空不覆盖实**：本次冷字段全空（五个字段都是 `undefined`）但磁盘上已有旁文件 → 不写并 warn，
 *     也不拿空表盖掉磁盘上可能还有救的内容（`skipped: 'empty'`）。磁盘上也没有旁文件时直接跳过
 *     （`skipped: 'empty-no-file'`），不给空会话凭空造 `{}` 旁文件。
 */

/**
 * 冷字段清单（与 `StoredSession` 上的声明一一对应）。`as const` 派生类型，别手写两遍——
 * 读写两端、形状校验、导入合成都以这一张表为准，多一处手写就多一处漂移。
 */
export const COLD_FIELDS = ['checkpoints', 'summaries', 'thinking', 'thinkingTail', 'durations'] as const
export type ColdField = (typeof COLD_FIELDS)[number]

/**
 * 旁文件后缀：文件名固定为 `<safeId>.cold.json`，**不带时间戳 / 序号**。
 *
 * 为什么不像拆分历史（`<id>.compacted-<ts>.jsonl`）那样每次换新文件：冷字段是会变的整张表（键是 toolUseId），
 * 追加只会攒出多份互相矛盾的历史；整份原子覆盖才是「这一份就是当前的冷字段」。
 *
 * 它虽然以 `.json` 结尾，却**不是一份会话文件**——凡按 `.json` 扫 `data/chats` 的地方
 * （索引重建、导入概览、导入器的会话枚举）都要用 `isColdFileName` 排掉，否则会把十几 MB 的旁文件
 * 当会话解析一遍（且解析出来的对象没有 `id`，要么被静默跳过、要么被数进「有多少个会话」）。
 */
export const COLD_FILE_SUFFIX = '.cold.json'

/** 主文件 / 旁文件里那份指纹字段名（见文件头第 2 条）。 */
export const COLD_REV_FIELD = 'coldRev'

/** 降级标记：不可枚举属性，不会进 JSON、`Object.keys`、`JSON.stringify`，也不污染会话的对外形状。 */
const COLD_DEGRADED = '__coldDegraded'
/** 内存里记录的「磁盘上那份旁文件的指纹」。没记录 = 内存与磁盘那份没建立起对应关系（见文件头第 3 条）。 */
const COLD_DISK_REV = '__coldDiskRev'

/**
 * `rev` 降级的标记值：只表示「本次不合并」，**不禁止**下一次保存整对重写（文件头第 1b 条）。
 * 其余降级原因（read / parse / shape / field-shape:<k>）都是拒写态。
 */
const DEGRADED_REV = 'rev'

export function coldFileName(safeId: string): string {
  return `${safeId}${COLD_FILE_SUFFIX}`
}

export function isColdFileName(name: string): boolean {
  return name.endsWith(COLD_FILE_SUFFIX)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isEmptyTable(v: unknown): boolean {
  return isPlainObject(v) && Object.keys(v).length === 0
}

/**
 * 冷字段的形状校验（与 `StoredSession` 上的声明一致）。
 *
 * 为什么解析成功之后还要校验：旁文件被别的东西覆写 / 手改坏时，JSON 可能仍然合法而形状不对
 * （`thinking` 成了字符串、`durations` 的值成了字符串）。收进来之后消费方会当数据用：例如
 * `Object.values(s.checkpoints)` 会按字符遍历一个字符串，或者 `durations` 的显示变成 `NaN`。
 */
export function coldFieldShapeOk(field: ColdField, v: unknown): boolean {
  if (!isPlainObject(v)) return false
  const values = Object.values(v)
  if (field === 'durations') return values.every((x) => typeof x === 'number')
  if (field === 'checkpoints') return values.every((x) => Array.isArray(x))
  // summaries / thinking / thinkingTail：Record<string, string>
  return values.every((x) => typeof x === 'string')
}

/**
 * 主文件里**可以直接采用**的冷字段（按字段判定，不是「有一个就算整体内嵌」）。
 *
 * 条件两条：形状合格，且不是空表。空表（`{}`）在一个旧格式主文件里只表示「这条会话本来就没有条目」，
 * 它不该挡住旁文件里同名那批真实条目——把 `{}` 当「内嵌」会让另外四个完好字段一起不读（审查第 5 条）。
 */
export function inlineColdFields(doc: unknown): ColdField[] {
  if (!isPlainObject(doc)) return []
  return COLD_FIELDS.filter((k) => coldFieldShapeOk(k, doc[k]) && !isEmptyTable(doc[k]))
}

function setHidden(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: false, configurable: true, writable: true })
}

/** 会话当前是否处于「冷字段降级」状态；返回原因（没有降级返回 null）。 */
export function coldDegradedReason(s: StoredSession): string | null {
  const v = (s as unknown as Record<string, unknown>)[COLD_DEGRADED]
  return typeof v === 'string' ? v : null
}

function markDegraded(s: StoredSession, reason: string): void {
  setHidden(s, COLD_DEGRADED, reason)
}

/**
 * 把 `from` 上两个**不可枚举**的冷字段状态（降级标记、磁盘旁文件指纹）搬到 `to` 上。
 *
 * 为什么需要单独的搬运：`adoptSessionFile` 用 `Object.keys` + `Object.assign` 换内容，只认可枚举属性，
 * 不显式搬一遍的话 `live` 上的降级标记会丢 → `coldDegradedReason(live)` 变回 null → 下一次
 * `writeColdFile` 不再拒写，坏旁文件被空 / 残缺冷字段覆盖（第二轮审查第 1 条）。
 */
export function carryColdMeta(from: StoredSession, to: StoredSession): void {
  const src = from as unknown as Record<string, unknown>
  setHidden(to, COLD_DEGRADED, typeof src[COLD_DEGRADED] === 'string' ? src[COLD_DEGRADED] : null)
  setHidden(to, COLD_DISK_REV, typeof src[COLD_DISK_REV] === 'string' ? src[COLD_DISK_REV] : undefined)
}

function diskRevOf(s: StoredSession): string | undefined {
  const v = (s as unknown as Record<string, unknown>)[COLD_DISK_REV]
  return typeof v === 'string' ? v : undefined
}

/** 冷字段载荷的指纹：字节数 + 短哈希。同内容同指纹，因此重复保存不会让指纹乱跳。 */
function coldRevOf(payloadJson: string): string {
  return `${Buffer.byteLength(payloadJson)}:${createHash('sha256').update(payloadJson).digest('hex').slice(0, 16)}`
}

/**
 * 把旁文件里的冷字段合并进主文件对象（就地写）。
 *
 * ## 读盘策略：逐字段「主文件内嵌优先」，缺的从旁文件补
 *
 * 上游原版 / 旧版 deva 的会话把冷字段内嵌在主文件里，新版把五个都放旁文件。所以不能整体二选一：
 * 主文件里某个字段「存在且形状合格且非空」就用它，其余逐个从旁文件取。这样：
 *  - 上游旧格式（五个都内嵌）→ 旁文件连读都不读；
 *  - 旧版 deva（只有三个内嵌）→ 缺的两个从旁文件补；
 *  - 新格式（一个都不内嵌）→ 五个都从旁文件取。
 *
 * ## 降级（旁文件缺失 / 读不出来 / 截断 / 形状不对 / 指纹不符）
 *
 * 不抛错、不阻断：`messages`、`todos`、`reqproposals` 等热字段都在主文件里，一条不丢；少的只是这几个字段。
 * **但会打降级标记**（不可枚举）：读不出 / 解析失败 / 形状不对 → `writeColdFile` 拒绝覆盖旁文件（数据安全底线，
 * 别为了「让保存继续」去掉）；只有指纹对不上（`rev`）是「本次不合并、下一次保存整对重写自愈」，
 * 见文件头第 1b 条。
 */
export function attachColdFields(s: StoredSession, coldFile: string): { loaded: ColdField[]; degraded: string | null } {
  const doc = s as unknown as Record<string, unknown>
  const inline = inlineColdFields(s)
  const need = COLD_FIELDS.filter((k) => !inline.includes(k))
  setHidden(s, COLD_DEGRADED, null)
  if (need.length === 0) {
    // 五个字段在主文件里都齐，旁文件不读（省掉整份十几 MB 的读取）；磁盘指纹未知 = 保存时若真有旁文件会先备份。
    setHidden(s, COLD_DISK_REV, undefined)
    return { loaded: [], degraded: null }
  }
  let raw: string
  try {
    raw = readFileSync(coldFile, 'utf8')
  } catch (e) {
    // ENOENT 是正常情形（老数据 / 夹具没有旁文件），不吵；其余（被占用、无权限）说明本该读到的没读到
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { loaded: [], degraded: null }
    console.warn('[chat-store] 冷字段旁文件读不出来，按降级处理（本次不覆盖旁文件）：', (e as Error)?.message ?? e)
    markDegraded(s, 'read')
    return { loaded: [], degraded: 'read' }
  }
  let cold: unknown
  try {
    cold = JSON.parse(raw)
  } catch {
    console.warn(`[chat-store] 冷字段旁文件解析失败，按降级处理（本次不覆盖旁文件）：${coldFile}`)
    markDegraded(s, 'parse')
    return { loaded: [], degraded: 'parse' }
  }
  if (!isPlainObject(cold)) {
    console.warn(`[chat-store] 冷字段旁文件不是对象，按降级处理（本次不覆盖旁文件）：${coldFile}`)
    markDegraded(s, 'shape')
    return { loaded: [], degraded: 'shape' }
  }
  /*
   * 指纹核对（四条，缺一不可；见文件头第 2 条）：
   *  - 任一侧指纹存在但类型不对（数字 / 对象 / null）→ 不能断言配对，降级（不把对象 String 成 "[object Object]"）；
   *  - 旁文件带指纹、主文件没有 → 主文件是「无指纹态」（上次没写旁文件 / 旧格式），不能确认配对，降级不合并；
   *  - 主文件带指纹、与旁文件不同（含旁文件没有指纹）→ 中途态或不是同一份，降级；
   *  - 两边都没有指纹（旧格式 / 手写夹具）→ 兼容，按字段合并。
   */
  const mainRev = doc[COLD_REV_FIELD]
  const sideRev = cold[COLD_REV_FIELD]
  const revDiff = (detail: string): { loaded: ColdField[]; degraded: string | null } => {
    console.warn(`[chat-store] 冷字段${detail}，本次不合并（下一次保存会整对重写自愈）：${coldFile}`)
    markDegraded(s, DEGRADED_REV)
    // 磁盘那份旁文件能解析、形状合格，只是配不上主文件：记下它的指纹，下一次保存以它为底整份覆盖，不再改名备份。
    setHidden(s, COLD_DISK_REV, typeof sideRev === 'string' ? sideRev : undefined)
    return { loaded: [], degraded: DEGRADED_REV }
  }
  if (mainRev !== undefined && typeof mainRev !== 'string') {
    return revDiff(`主文件指纹类型不对（${typeof mainRev}）`)
  }
  if (sideRev !== undefined && typeof sideRev !== 'string') {
    return revDiff(`旁文件指纹类型不对（${typeof sideRev}）`)
  }
  if (sideRev !== undefined && mainRev === undefined) {
    return revDiff(`旁文件带指纹（${sideRev}）而主文件没有指纹`)
  }
  if (typeof mainRev === 'string' && sideRev !== mainRev) {
    return revDiff(`指纹对不上（主文件 ${mainRev} / 旁文件 ${sideRev === undefined ? '无' : sideRev}）`)
  }
  const loaded: ColdField[] = []
  let badShape: ColdField | null = null
  for (const k of need) {
    if (cold[k] === undefined) continue
    if (!coldFieldShapeOk(k, cold[k])) {
      // 字段在、但类型不对：不收这块，同时打降级标记（那块原始字节不能被下一次保存覆盖掉）。
      badShape = k
      continue
    }
    doc[k] = cold[k]
    loaded.push(k)
  }
  if (badShape) {
    console.warn(`[chat-store] 冷字段旁文件里 ${badShape} 形状不对，按降级处理（本次不覆盖旁文件）：${coldFile}`)
    markDegraded(s, `field-shape:${badShape}`)
  } else {
    setHidden(s, COLD_DISK_REV, typeof sideRev === 'string' ? sideRev : undefined)
  }
  return { loaded, degraded: badShape ? `field-shape:${badShape}` : null }
}

/** 主文件对象 → 冷字段载荷（只收有值的字段；`undefined` 不写进 JSON）。 */
export function coldPayloadOf(s: StoredSession): Record<string, unknown> {
  const src = s as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of COLD_FIELDS) if (src[k] !== undefined) out[k] = src[k]
  return out
}

/** 旁文件没写的原因。 */
export type ColdSkipReason = 'degraded' | 'empty' | 'empty-no-file' | 'backup-failed'

export interface ColdWriteResult {
  /** 是否真的写了旁文件。 */
  written: boolean
  /** 写成功时的指纹（写进主文件的 `coldRev`）；没写时 undefined。 */
  rev?: string
  /** 没写的原因（`written === true` 时没有）。 */
  skipped?: ColdSkipReason
  /** 进一步说明：`skipped === 'degraded'` 时是具体原因（read / parse / shape / field-shape:<k> / rev-unreadable）。 */
  reason?: string
}

/**
 * 把「旧旁文件」改名备份（复用 `importer-target.backupBroken`：命名约定 `<name>.bad-<时间戳>`，
 * 不以 `.json` 结尾，索引重建 / 导入枚举都不会把它当会话）。
 *
 * 为什么不直接删：那份字节我们读不懂（可能是别的版本写的、也可能是可抢救的旧数据），删了就没了；
 * 改名是原子的，成本只是一点盘。
 *
 * 返回 `{ ok, path }` 而不是 `string | null`：调用方必须能区分「备份成功」与「备份失败」——
 * 失败时**不能**接着覆盖（第二轮审查第 4 条）。备份命名 / 重名避让 / 改名都在 `backupBroken` 里，
 * 这里只把它的抛错收成 `ok: false`。
 */
function backupSidecar(coldFile: string): { ok: boolean; path?: string } {
  try {
    return { ok: true, path: backupBroken(coldFile) }
  } catch (e) {
    console.warn(`[chat-store] 旧冷字段旁文件备份失败：`, (e as Error)?.message ?? e)
    return { ok: false }
  }
}

/**
 * 读磁盘上那份「指纹对不上」的旁文件，当作自愈重写的底（只收形状合格的字段）。
 *
 * 返回 null = 读不出 / 解析失败 / 不是对象 → 这次不写（拒写口径与其它降级一致）。
 * `badFields` 是旁文件里有、但形状不合格的字段：它们没进 `fields`，调用方据此判断这次能不能覆盖。
 */
function readSidecarBase(coldFile: string): { fields: Record<string, unknown>; badFields: ColdField[] } | null {
  let raw: string
  try {
    raw = readFileSync(coldFile, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { fields: {}, badFields: [] }
    return null
  }
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isPlainObject(doc)) return null
  const fields: Record<string, unknown> = {}
  const badFields: ColdField[] = []
  for (const k of COLD_FIELDS) {
    if (doc[k] === undefined) continue
    if (coldFieldShapeOk(k, doc[k])) fields[k] = doc[k]
    else badFields.push(k)
  }
  return { fields, badFields }
}

/**
 * 自愈重写时的冷字段载荷：内存里有的字段整块用内存的（此刻的真值），内存里没有的沿用旁文件那份。
 * 不按 key 合并：内存里 `thinking` 已是这一刻的全部思考记录，把旁文件里的旧键混进来就成了两个时刻的拼盘。
 */
function mergeColdPayload(base: Record<string, unknown>, mem: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of COLD_FIELDS) {
    const v = mem[k] !== undefined ? mem[k] : base[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * 写冷字段旁文件（整份原子覆盖），并把指纹记到内存对象上（`saveOutcome` 据此写进主文件）。
 *
 * 不写旁文件的四种情形（都只 warn / 静默，返回 `written: false`；`mainDocFor` 对它们一律不写 `coldRev`）：
 *  - **degraded**：读的时候已经降级到拒写态（读不出 / 解析失败 / 形状不对），覆盖会把可抢救的字节变成永久损坏；
 *  - **backup-failed**：目标已有旁文件、内存里没有它的指纹（来路不明），备份改名失败 → 保留原字节不写；
 *  - **empty**：本次冷字段全空、磁盘上却有旁文件——空表不覆盖实表；
 *  - **empty-no-file**：冷字段全空、也没有旁文件——不为空会话凭空造一个 `{}` 旁文件。
 *
 * `rev` 降级（只本次不合并）**不在这里拒写**：按文件头第 1b 条以磁盘那份旁文件为底、内存优先，
 * 整份重写成新指纹，写成功后清掉降级标记——下一次读主/旁就配得上了。
 */
export function writeColdFile(s: StoredSession, coldFile: string): ColdWriteResult {
  const degraded = coldDegradedReason(s)
  if (degraded && degraded !== DEGRADED_REV) {
    console.warn(
      `[chat-store] 会话冷字段处于降级状态（${degraded}），本次不覆盖旁文件，保留磁盘上可能可抢救的内容：${coldFile}`
    )
    return { written: false, skipped: 'degraded', reason: degraded }
  }
  let payload = coldPayloadOf(s)
  if (degraded === DEGRADED_REV) {
    const base = readSidecarBase(coldFile)
    if (!base) {
      console.warn(`[chat-store] 冷字段指纹对不上、磁盘那份旁文件也读不出来，本次不写旁文件：${coldFile}`)
      return { written: false, skipped: 'degraded', reason: 'rev-unreadable' }
    }
    const missing = base.badFields.find((k) => payload[k] === undefined)
    if (missing) {
      // 旁文件里这块字节读不懂、内存里也没有这个字段：不拿缺字段的新快照把它盖掉（与 field-shape 拒写同一条底线）。
      console.warn(`[chat-store] 冷字段指纹对不上，且旁文件里 ${missing} 形状不对、内存里也没有它，本次不写旁文件：${coldFile}`)
      return { written: false, skipped: 'degraded', reason: `field-shape:${missing}` }
    }
    payload = mergeColdPayload(base.fields, payload)
  }
  if (Object.keys(payload).length === 0) {
    const exists = existsSync(coldFile)
    if (exists) {
      console.warn(`[chat-store] 本次冷字段为空但磁盘上已有旁文件，不覆盖（避免空表盖掉有救的内容）：${coldFile}`)
      return { written: false, skipped: 'empty' }
    }
    setHidden(s, COLD_DISK_REV, undefined)
    return { written: false, skipped: 'empty-no-file' }
  }
  const payloadJson = JSON.stringify(payload, mediaReplacer)
  const rev = coldRevOf(payloadJson)
  if (existsSync(coldFile) && diskRevOf(s) === undefined) {
    // 内存里不知道磁盘那份是什么（旧格式遗留 / 别的进程写的）：先备份再覆盖，别把来路不明的字节直接抹掉。
    const bak = backupSidecar(coldFile)
    if (!bak.ok) {
      console.warn(`[chat-store] 旧冷字段旁文件备份失败，本次不写新旁文件（保留原字节不动）：${coldFile}`)
      return { written: false, skipped: 'backup-failed' }
    }
    console.warn(`[chat-store] 覆盖前已备份旧冷字段旁文件：${bak.path}`)
  }
  writeFileAtomic(coldFile, JSON.stringify({ ...payload, [COLD_REV_FIELD]: rev }, mediaReplacer, 2))
  setHidden(s, COLD_DISK_REV, rev)
  if (degraded === DEGRADED_REV) {
    /*
     * 自愈完成：内存里缺的冷字段（崩溃重启后旧冷字段一个都没载入）按刚写出的快照补回来，清掉降级标记——
     * 内存与磁盘此刻是同一份，下一次读也不会再降级。放在写成功之后：写失败就保持降级，下次再试。
     */
    const doc = s as unknown as Record<string, unknown>
    for (const k of COLD_FIELDS) if (doc[k] === undefined && payload[k] !== undefined) doc[k] = payload[k]
    setHidden(s, COLD_DEGRADED, null)
  }
  return { written: true, rev }
}

/**
 * 主文件载荷：浅拷一份并去掉冷字段与指纹（不改原对象——冷字段仍留在内存里的 `s` 上）。
 *
 * 指纹也去掉：要不要写、写什么值由 `mainDocFor` 按本次 `writeColdFile` 的结果决定。
 */
function stripColdFields(s: StoredSession): Record<string, unknown> {
  const out: Record<string, unknown> = { ...s }
  for (const k of COLD_FIELDS) delete out[k]
  delete out[COLD_REV_FIELD]
  return out
}

/**
 * 主文件最终落盘的对象：去冷字段 + `messages` 换成未压缩的那段 + 按本次旁文件写入结果带指纹。
 *
 * 口径（见文件头第 2 条，第二轮审查后改）：
 *  - `cold.written === true` → 写它给的 `cold.rev`（主/旁两边同一份指纹，下一次读才能确认配对；
 *    `rev` 降级自愈写成功后也走这一支，主文件从此带上新指纹，自愈才算落定）；
 *  - `cold.written === false` → **不写 `coldRev`**（主文件变无指纹态），不再沿用内存里的旧指纹：
 *    · `degraded` / `backup-failed`：旁文件保持原样（或已被挪去备份），旧指纹若照写，等于替一份对不上的
 *      配对背书；不写之后下一次读会判「旁文件有指纹 / 主文件没有」而降级（`rev`），下一次保存可自愈。
 *    · `empty`：磁盘上旧旁文件还在、主文件已是新消息——旧指纹若照写，下一次读会配对成功、把旧冷字段
 *      合并进新主文件；不写之后下一次读降级，不合并（下一次保存可自愈）。
 *    · `empty-no-file`：磁盘上没有旁文件，无指纹就是实际状态，下一次读走 ENOENT 正常缺省，不降级。
 */
export function mainDocFor(s: StoredSession, live: unknown[], cold: ColdWriteResult): Record<string, unknown> {
  const out = stripColdFields(s)
  out.messages = live
  if (cold.written && cold.rev !== undefined) out[COLD_REV_FIELD] = cold.rev
  return out
}

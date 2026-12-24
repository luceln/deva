/**
 * 看板落盘的多写方同步（#85）：写前指纹比对、卡级三方合并、写前备份轮转。
 *
 * 从 `board-store.ts` 拆出来（那个文件已过 800 行，AGENTS.md 约定新能力放新模块）：这里只放
 * **不依赖 board-store 状态**的纯逻辑与基线容器；`cache` / `projectCache` / `cardContentHashes`
 * 仍由 `board-store.ts` 持有，通过 `MemBoard` 传进来原地改，`lastSeq` 用返回值带回。
 */
import { createHash } from 'crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { BoardCard, BoardFile, BoardProject } from '../../shared/board-protocol'
import { writeFileAtomic } from './atomic-write'
import { normalizeCard, normalizeProject } from './board-normalize'

/** 基线快照（事务回滚用，见 `board-tx.ts` 的 `BoardSnapshot`）。 */
export interface DiskBaselineSnapshot {
  syncedCards: Map<string, string>
  syncedProjects: Map<string, string>
  fingerprint: string | null
}

/** 内存态里参与合并 / 需要原地改的三样（`lastSeq` 用返回值带回，见 `SyncOutcome`）。 */
export interface MemBoard {
  cards: Map<string, BoardCard>
  projects: Map<string, BoardProject>
  hashes: Map<string, string>
  lastSeq: number
}

/** 拒写的原因种类：`conflict` = 外部写入 / 删除导致合不了；`io` = 读写 / 解析 board.json 本身失败。 */
export type SyncFailureKind = 'conflict' | 'io'

/** `DiskBaseline.sync` 的结果：放行给出盘上原文（供备份）与合并后的 `lastSeq`；拒写给原因与种类。 */
export type SyncOutcome =
  | { ok: true; diskText: string | null; lastSeq: number }
  | { ok: false; kind: SyncFailureKind; message: string }

/** 合并结果：成功给出合并后的表；失败给出「两边都改且改得不一样」的 id 列表。 */
export type MergeResult<T> = { ok: true; out: Map<string, T> } | { ok: false; conflicts: string[] }

/** 文件内容指纹（sha256 hex）。 */
export function fingerprintOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 键序稳定的 JSON 序列化：对象键按字典序排，`undefined` 的键略过（同 `JSON.stringify`）。
 *
 * 三方合并要比「同一张卡」在内存对象与盘上解析出来的对象是否同一个版本。`JSON.stringify` 按插入
 * 顺序出键，内存改过的对象与 JSON 往返后的对象键序可能不同（新增字段追加在末尾），直接比会误判成
 * 「两边都改了」。排序后同一份内容跨进程、跨读写往返得到同一个字符串。
 */
export function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map((x) => stableJson(x === undefined ? null : x)).join(',') + ']'
  const o = v as Record<string, unknown>
  const parts: string[] = []
  for (const k of Object.keys(o).sort()) {
    if (o[k] === undefined) continue
    parts.push(JSON.stringify(k) + ':' + stableJson(o[k]))
  }
  return '{' + parts.join(',') + '}'
}

/**
 * 卡级 / 项目级三方合并（base = 上次与盘上同步时的指纹，disk = 盘上现状，mem = 内存现状）。
 *
 * 逐条规则（与 `.deva/qa/check-board-store-conflict.cjs` 的断言一一对应）：
 *  - 盘上没动（`disk === base`）→ 用内存版本（含我们改过 / 新增 / 删除）；
 *  - 我们没动（`mem === base`）→ 用盘上版本（含外部改过 / 新增 / 删除）；
 *  - 两边都动且结果相同 → 收敛，取内存版本；
 *  - 两边都动且不同（含一边删一边改）→ **冲突**，整次拒写、盘上那份原样保留。
 *
 * 不用「盘上为准重新加载」或「内存为准覆盖」：前者会抹掉用户刚点的改动，后者就是这次要修的
 * 静默丢数据；只有合并能同时保住两边的写入（用户与 Deva 2026-12-17 拍板选它）。
 */
export function mergeThreeWay<T>(base: Map<string, string>, disk: Map<string, T>, mem: Map<string, T>): MergeResult<T> {
  const out = new Map<string, T>()
  const conflicts: string[] = []
  const ids = new Set<string>([...base.keys(), ...disk.keys(), ...mem.keys()])
  for (const id of ids) {
    const b = base.get(id)
    const dCard = disk.get(id)
    const mCard = mem.get(id)
    const d = dCard === undefined ? undefined : stableJson(dCard)
    const m = mCard === undefined ? undefined : stableJson(mCard)
    const diskChanged = d !== b
    const memChanged = m !== b
    if (!diskChanged) {
      if (mCard !== undefined) out.set(id, mCard)
    } else if (!memChanged) {
      if (dCard !== undefined) out.set(id, dCard)
    } else if (m === d) {
      if (mCard !== undefined) out.set(id, mCard)
    } else {
      conflicts.push(id)
    }
  }
  return conflicts.length ? { ok: false, conflicts } : { ok: true, out }
}

/** 冲突卡在提示里的可读名字：优先内存里那份（我们改过的那份），否则盘上那份，都没有就退回 id。 */
function cardConflictLabel(id: string, mem: Map<string, BoardCard>, disk: Map<string, BoardCard>): string {
  const c = mem.get(id) ?? disk.get(id)
  return c ? `#${c.seq}「${c.title}」` : id
}

/** 冲突项目的可读名字（同 `cardConflictLabel`）。 */
function projectConflictLabel(id: string, mem: Map<string, BoardProject>, disk: Map<string, BoardProject>): string {
  const p = mem.get(id) ?? disk.get(id)
  return p ? `「${p.name}」` : id
}

/** 盘上原文解析成归一后的卡 / 项目表；读不出来给出原因（调用方据此拒写）。 */
function parseDiskBoard(
  text: string
): { ok: true; cards: Map<string, BoardCard>; projects: Map<string, BoardProject>; lastSeq: number } | { ok: false; message: string } {
  let parsed: BoardFile
  try {
    parsed = JSON.parse(text) as BoardFile
    if (!parsed || !Array.isArray(parsed.cards)) throw new Error('cards 不是数组')
  } catch (e) {
    return {
      ok: false,
      message: `盘上 board.json 已被外部改动且读不出来（${(e as Error)?.message ?? String(e)}），本次不写盘，盘上那份原样保留`
    }
  }
  const cards = new Map<string, BoardCard>()
  for (const raw of parsed.cards) {
    const c = normalizeCard(raw)
    if (c) cards.set(c.id, c)
  }
  const projects = new Map<string, BoardProject>()
  if (Array.isArray(parsed.projects)) {
    for (const raw of parsed.projects) {
      const p = normalizeProject(raw)
      if (p) projects.set(p.id, p)
    }
  }
  const lastSeq = typeof parsed.lastSeq === 'number' && parsed.lastSeq > 0 ? parsed.lastSeq : 0
  return { ok: true, cards, projects, lastSeq }
}

/**
 * 盘上 `board.json` 的同步基线：最近一次「读进来 / 写出去」的内容指纹 + 每卡 / 每项目指纹。
 *
 * ## 为什么要有它
 *
 * 实例只在启动时读一次盘（`loaded`），之后每次 `persist()` 都用内存整份覆盖。运行期间别的进程
 * （另一个实例、成员脚本、外部 node 进程）写进 board.json 的内容，会在本进程下一次写盘时被静默抹掉
 * ——2026-12-17 真的丢过 9 条验收与 2 张迁移卡。
 *
 * 写盘前重新读盘算指纹：与这里记的一致 = 盘上没被外部动过，照旧整份写；不一致 = 有人写过，
 * 走 `sync()` 的卡级三方合并，合不了就拒写并保留盘上那份（fail-closed）。
 *
 * ⚠️ 没有跨进程锁：读完到写出之间仍有毫秒级窗口（锁文件 / 外部写入口收进 IPC 另开一张卡）。
 */
export class DiskBaseline {
  /** 最近一次读 / 写的盘上内容指纹；`null` = 当时文件不存在。 */
  private fingerprint: string | null = null
  /**
   * 「与盘上同步时」每张卡 / 每个项目的规范化指纹——三方合并的基线。
   *
   * 基线跟着**盘上**走：载入后是读到的内容，每次成功写盘后是我们写出去的内容，合并后是盘上那份
   * （合并进来的卡此时与基线一致，只有我们改过的卡算「我们这侧改了」）。
   */
  private syncedCards = new Map<string, string>()
  private syncedProjects = new Map<string, string>()

  /** 把内存态记成「与盘上已同步」，并把指纹设成 `text`（刚读出或刚写出的整份文本）。 */
  markSynced(cards: Iterable<BoardCard>, projects: Iterable<BoardProject>, text: string | null): void {
    this.syncedCards.clear()
    for (const c of cards) this.syncedCards.set(c.id, stableJson(c))
    this.syncedProjects.clear()
    for (const p of projects) this.syncedProjects.set(p.id, stableJson(p))
    this.fingerprint = text === null ? null : fingerprintOf(text)
  }

  snapshot(): DiskBaselineSnapshot {
    return {
      syncedCards: new Map(this.syncedCards),
      syncedProjects: new Map(this.syncedProjects),
      fingerprint: this.fingerprint
    }
  }

  restore(s: DiskBaselineSnapshot): void {
    this.syncedCards.clear()
    for (const [id, h] of s.syncedCards) this.syncedCards.set(id, h)
    this.syncedProjects.clear()
    for (const [id, h] of s.syncedProjects) this.syncedProjects.set(id, h)
    this.fingerprint = s.fingerprint
  }

  /**
   * 丢弃整份基线（`reloadBoardFromDisk` 清内存时一起调）：重载后的基线要按重新读到的盘上内容重建，
   * 不能沿用旧基线。盘上文件已被删除时 `ensureLoaded` 会提前返回、不会重设基线——这时必须靠这里
   * 把指纹清成 `null`，否则下次写盘会被「盘上被外部删除」拦住、永远建不回文件。
   */
  reset(): void {
    this.syncedCards.clear()
    this.syncedProjects.clear()
    this.fingerprint = null
  }

  /**
   * 写盘前与盘上对一次基线：盘上没被外部动过直接放行；动过就读盘做三方合并（合不了拒写）。
   *
   * 返回的 `diskText` 供写盘前的备份用（备份的是**即将被覆盖的盘上原文**）。
   */
  sync(file: string, mem: MemBoard, hashOf: (c: BoardCard) => string): SyncOutcome {
    let diskText: string | null = null
    try {
      diskText = readFileSync(file, 'utf8')
    } catch (e) {
      const err = e as NodeJS.ErrnoException
      if (err?.code !== 'ENOENT') {
        return { ok: false, kind: 'io', message: `读取盘上 board.json 失败（${err?.message ?? String(e)}），本次不写盘，盘上那份原样保留` }
      }
      /* 文件不存在：本进程也从没见过它 = 正常首次写入；上次见过、这次没了 = 被外部删掉，拒写。 */
      if (this.fingerprint !== null) {
        return { ok: false, kind: 'conflict', message: '盘上 board.json 已被外部删除（本进程上次读到过它），本次不写盘以免凭空重建' }
      }
      return { ok: true, diskText: null, lastSeq: mem.lastSeq }
    }
    const fp = fingerprintOf(diskText)
    if (fp === this.fingerprint) return { ok: true, diskText, lastSeq: mem.lastSeq }

    /* 盘上被外部改过：解析 + 归一，再与内存做卡级 / 项目级三方合并。 */
    const disk = parseDiskBoard(diskText)
    if (!disk.ok) return { ok: false, kind: 'io', message: disk.message }

    const mergedCards = mergeThreeWay(this.syncedCards, disk.cards, mem.cards)
    if (!mergedCards.ok) {
      return {
        ok: false,
        kind: 'conflict',
        message:
          '检测到外部写入与本次改动冲突（同一张卡两边都改了：' +
          mergedCards.conflicts.map((id) => cardConflictLabel(id, mem.cards, disk.cards)).join('、') +
          '），本次不写盘，盘上那份原样保留'
      }
    }
    const mergedProjects = mergeThreeWay(this.syncedProjects, disk.projects, mem.projects)
    if (!mergedProjects.ok) {
      return {
        ok: false,
        kind: 'conflict',
        message:
          '检测到外部写入与本次改动冲突（项目两边都改了：' +
          mergedProjects.conflicts.map((id) => projectConflictLabel(id, mem.projects, disk.projects)).join('、') +
          '），本次不写盘，盘上那份原样保留'
      }
    }
    /* 序号取两边较大者：外部新建的卡可能已经用掉更大的号，不能让我们再发一遍撞号。 */
    const mergedLastSeq = Math.max(mem.lastSeq, disk.lastSeq)
    this.applyMerged(mem, mergedCards.out, mergedProjects.out, disk.cards, disk.projects, fp, hashOf)
    console.log(
      `[board] 检测到外部写入，已按卡级三方合并：${mergedCards.out.size} 张卡、${mergedProjects.out.size} 个项目` +
        `（盘上 lastSeq=${disk.lastSeq}，合并后 lastSeq=${mergedLastSeq}）`
    )
    return { ok: true, diskText, lastSeq: mergedLastSeq }
  }

  /**
   * 把合并结果写回内存（原地换内容，`cache` 引用不变，理由同 `restore`），并把合并基线挪到
   * **盘上那份**（`fingerprint` / `syncedCards` / `syncedProjects`）。
   *
   * 基线挪到盘上而不是挪到合并结果：合并后内存里既有「盘上来的卡」（与基线一致，下次不算我们改的）
   * 也有「我们改过的卡」（与基线不同，下次照常写出去）。若本次写盘失败（含事务回滚还原内存），
   * 基线仍是盘上那份：非事务下一次直接写合并后的内存；事务回滚会把基线一起还原（见 `board-tx.ts`
   * 的 `BoardSnapshot`），下次重新走一遍合并，不会拿回滚后的旧内存覆盖盘上。
   */
  private applyMerged(
    mem: MemBoard,
    cards: Map<string, BoardCard>,
    projects: Map<string, BoardProject>,
    diskCards: Map<string, BoardCard>,
    diskProjects: Map<string, BoardProject>,
    diskFp: string,
    hashOf: (c: BoardCard) => string
  ): void {
    mem.cards.clear()
    for (const [id, c] of cards) mem.cards.set(id, c)
    mem.projects.clear()
    for (const [id, p] of projects) mem.projects.set(id, p)

    this.syncedCards.clear()
    for (const [id, c] of diskCards) this.syncedCards.set(id, stableJson(c))
    this.syncedProjects.clear()
    for (const [id, p] of diskProjects) this.syncedProjects.set(id, stableJson(p))
    this.fingerprint = diskFp

    /*
     * `cardContentHashes` 是「这次落盘要不要给 revision +1」的基线：删掉的清掉；从盘上拿来的卡以盘上
     * 内容为基线（别人已经给过它的 revision，不该因为被我们重写一遍再 +1）；内存原有对象保持原基线
     * （我们改过的照常 +1）。
     */
    for (const id of [...mem.hashes.keys()]) if (!mem.cards.has(id)) mem.hashes.delete(id)
    for (const [id, c] of diskCards) if (mem.cards.get(id) === c) mem.hashes.set(id, hashOf(c))
  }
}

/** 写盘前备份保留的份数（最近 N 份，超出按 mtime 从旧到新裁掉）。 */
export const BOARD_BACKUP_KEEP = 10

/**
 * 写盘前把**盘上即将被覆盖的那份原文**备份成 `board.json.bak-<时间戳>`（与功能点迁移的备份同名前缀）。
 *
 * 备份只是「出错可回退」的保险，不是写盘的前置条件：备份失败只 warn、照常写（备份写不进时写盘
 * 自己也会失败，由 `writeFileAtomic` 抛出走既有的写失败路径）。轮转只留最近 `keep` 份，
 * 按 mtime 排（同名毫秒碰撞用 `-1` `-2` 后缀避让，名字序不可靠）。
 */
export function backupBoardBeforeWrite(file: string, diskText: string | null, keep: number): void {
  if (diskText === null) return
  try {
    const dir = dirname(file)
    const prefix = `${basename(file)}.bak-`
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    let backup = `${file}.bak-${stamp}`
    for (let n = 1; existsSync(backup); n++) backup = `${file}.bak-${stamp}-${n}`
    writeFileAtomic(backup, diskText)
    const all = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && !f.endsWith('.tmp'))
      .map((f) => {
        let m = 0
        try {
          m = statSync(join(dir, f)).mtimeMs
        } catch {
          /* 刚被别的进程裁掉：按最旧处理 */
        }
        return { f, m }
      })
      .sort((a, b) => a.m - b.m || a.f.localeCompare(b.f))
    for (const { f } of all.slice(0, Math.max(0, all.length - keep))) {
      try {
        rmSync(join(dir, f), { force: true })
      } catch {
        /* 裁剪失败无害：下次写盘还会再裁 */
      }
    }
  } catch (e) {
    console.warn('[board] 写盘前备份 board.json 失败（本次仍继续写入，只是没有可回退的备份）：', (e as Error)?.message ?? e)
  }
}

import type { BoardCard, BoardProject } from '../../../../shared/board-protocol'
import type { PlusBoardTestGate } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { cardTestCommand, currentHeadShaSync, resolveTestRoot } from '../../board-checks'
import { listProjects } from '../../board-project'
import { allCards } from '../../board-store'

/**
 * 手机端 plus 扩展的看板只读下发：取数、分批、增量比较与下发状态机（adapter.ts 只负责接线）。
 *
 * 为什么整份快照要分批：看板整份明文就有 600 KB 上下（111 张卡时），加密 + base64 之后逼近中转 1 MiB 的
 * 单帧上限，而且卡只会越积越多。所以头帧带 projects / total / chunks，卡按 ≤ BOARD_CHUNK_CHARS 一批走
 * `plus_board_chunk`；之后的变更只推变了的那几张卡（`plus_board_delta`），不再整份重发。
 *
 * 卡用全量 `BoardCard`（不做列表投影）：手机端看板复用 `shared/board-shared-logic` / `board-gates` 的
 * 判法（缺口、测试门、归类进度都要整张卡），投影成摘要会让两边口径漂移。
 */

/** 一批卡的明文 JSON 上限（字符数）：加密 + base64 约 1.34 倍，仍远低于中转 1 MiB 的帧上限。 */
export const BOARD_CHUNK_CHARS = 150_000

/** 看板变化去抖：与对话列表推送同一档（一次写盘常连着好几步，别一步一推）。 */
const BOARD_DEBOUNCE_MS = 300

/** 看板的只读状态：卡（含结项 / 回收站）、项目（含已归档）、测试门上下文。 */
export interface BoardState {
  projects: BoardProject[]
  cards: BoardCard[]
  testGate: Record<string, PlusBoardTestGate>
}

/** 上一次发给手机的状态摘要，用来算增量。 */
export interface BoardBaseline {
  /** 卡 id → 变更指纹。 */
  sigs: Map<string, string>
  projects: string
  testGate: string
}

/** 与上次发出的状态比出来的增量。 */
export interface BoardDiff {
  /** 内容变了的卡与新增的卡（整张卡带上）。 */
  changed: BoardCard[]
  /** 已不在看板文件里的卡 id（`taskboard:remove` 硬删）。 */
  removed: string[]
  /** 项目列表或测试门上下文变了（增量帧里这两样是全量字段，变了就要发一帧）。 */
  metaChanged: boolean
}

/**
 * 卡的变更指纹。
 *
 * `revision` 覆盖一切内容改动（`persist()` 按内容指纹统一 +1，见 board-store.ts 的 `bumpRevisions`）；
 * `testCheck` 被刻意排除在内容指纹之外（挂提交前自动跑测试不该顶掉 AI 手里的快照），所以单独比它。
 */
export function cardSig(c: BoardCard): string {
  const tc = c.testCheck
  const check = tc ? `${tc.at}|${tc.ok}|${tc.exitCode}|${tc.timedOut}|${tc.headSha ?? ''}|${tc.command}` : ''
  return `${c.revision ?? 0}|${check}`
}

/** 取当前看板状态（只读，不写盘、不跑测试）。 */
export function readBoardState(): BoardState {
  const cards = allCards()
  return { projects: listProjects(true), cards, testGate: testGateOf(cards) }
}

/**
 * 测试门上下文：只给配了测试命令的卡（没配的卡不产生条目，也不碰 git）。
 * 同一个项目根只读一次 HEAD（按根缓存）；没配命令的看板（如刚装的）这里零开销。
 */
function testGateOf(cards: BoardCard[]): Record<string, PlusBoardTestGate> {
  const out: Record<string, PlusBoardTestGate> = {}
  const heads = new Map<string, string | null>()
  for (const c of cards) {
    if (!cardTestCommand(c)) continue
    const root = resolveTestRoot(c)
    if (!root.ok) {
      out[c.id] = { headSha: null, rootFound: false }
      continue
    }
    if (!heads.has(root.root)) heads.set(root.root, currentHeadShaSync(root.root))
    out[c.id] = { headSha: heads.get(root.root) ?? null, rootFound: true }
  }
  return out
}

/**
 * 把卡切成若干批：每批 JSON 长度尽量不超过 maxChars。
 * 单张卡自己就超限时仍单独一批（不拆卡——一张卡拆开就没法当整张卡用了），卡本身最大几十 KB，仍远小于帧上限。
 */
export function chunkCards(cards: BoardCard[], maxChars = BOARD_CHUNK_CHARS): BoardCard[][] {
  const out: BoardCard[][] = []
  let cur: BoardCard[] = []
  let size = 2 // "[]"
  for (const c of cards) {
    const n = JSON.stringify(c).length + 1 // 末尾逗号
    if (cur.length && size + n > maxChars) {
      out.push(cur)
      cur = []
      size = 2
    }
    cur.push(c)
    size += n
  }
  if (cur.length) out.push(cur)
  return out
}

export function baselineOf(st: BoardState): BoardBaseline {
  const sigs = new Map<string, string>()
  for (const c of st.cards) sigs.set(c.id, cardSig(c))
  return { sigs, projects: JSON.stringify(st.projects), testGate: JSON.stringify(st.testGate) }
}

/** 与基线比：哪些卡变了 / 新增了、哪些卡没了、项目或测试门上下文变没变。 */
export function diffBoard(base: BoardBaseline, st: BoardState): BoardDiff {
  const changed: BoardCard[] = []
  const ids = new Set<string>()
  for (const c of st.cards) {
    ids.add(c.id)
    if (base.sigs.get(c.id) !== cardSig(c)) changed.push(c)
  }
  const removed: string[] = []
  for (const id of base.sigs.keys()) if (!ids.has(id)) removed.push(id)
  const metaChanged =
    base.projects !== JSON.stringify(st.projects) || base.testGate !== JSON.stringify(st.testGate)
  return { changed, removed, metaChanged }
}

/** 整份快照的帧序列：头帧 + 按 chunks 分批发卡（同一 rev，同步生成，不会与增量帧交错）。 */
export function snapshotFrames(st: BoardState, rev: number, rid?: string): WebServerFrame[] {
  const chunks = chunkCards(st.cards)
  const frames: WebServerFrame[] = [
    {
      t: 'plus_board',
      ...(rid ? { rid } : {}),
      rev,
      projects: st.projects,
      total: st.cards.length,
      chunks: chunks.length,
      testGate: st.testGate
    }
  ]
  for (let i = 0; i < chunks.length; i++) frames.push({ t: 'plus_board_chunk', rev, i, cards: chunks[i] })
  return frames
}

/**
 * 看板下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class BoardFeed {
  private rev = 0
  private base: BoardBaseline | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(private readonly broadcast: () => ((f: WebServerFrame) => void) | null) {}

  /** 给一条连接发整份看板快照（hello / refresh / 客户端 plus_board 请求），并把基线挪到这一份。 */
  snapshotTo(send: (f: WebServerFrame) => void, rid?: string): void {
    const st = readBoardState()
    const rev = ++this.rev
    for (const f of snapshotFrames(st, rev, rid)) send(f)
    this.base = baselineOf(st)
  }

  /** 看板变了（任何写入口落盘都会走 emitChanged）：去抖后只推变化的卡。 */
  schedule(): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, BOARD_DEBOUNCE_MS)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private flush(): void {
    if (this.stopped) return
    const send = this.broadcast()
    // 没连接不发；没基线说明还没有任何连接收到过快照（hello 里已发过，正常走不到）——两种情况都等下次连接再说。
    if (!send || !this.base) return
    const st = readBoardState()
    const d = diffBoard(this.base, st)
    if (!d.changed.length && !d.removed.length && !d.metaChanged) return
    const frame: WebServerFrame = {
      t: 'plus_board_delta',
      rev: ++this.rev,
      projects: st.projects,
      changed: d.changed,
      removed: d.removed,
      testGate: st.testGate
    }
    send(frame)
    this.base = baselineOf(st)
  }
}

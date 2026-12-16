/**
 * #57 误挂纠正：读提议、解析成卡片视图、按 proposalId 去重/去驳回。
 *
 * ## 数据从哪来
 *
 * 提议活在主进程内存里（`main/services/board-correction.ts`），**不在 board.json、也不在消息流里**，
 * 所以只能走 IPC `correctionList(sessionId)` 拿。提议里的 `source` / `target` 只是
 * `BoardTargetSnapshot`（身份字段，**没有 seq / 标题**）、`records` 也只有 `{kind, recordId}`，
 * 因此卡片要显示的「#序号 标题」和记录摘要，都得按 cardId / recordId 回到卡上查。
 *
 * ## 为什么要轮询
 *
 * 提议是 AI 在回合中途调 `board_propose_correction` 现造的，主进程**没有「新提议」广播**
 * （写板才有 `taskboard:changed`）。停靠区又没有「本回合新增了哪条工具调用」的精确信号，
 * 所以这里按固定间隔轻量重读：主进程侧只是一次内存过滤，开销可忽略；有提议时才额外 `get()` 两张卡。
 *
 * ## 「驳回」为什么是本地态
 *
 * 主进程只有 `confirm` 一条通道，没有 reject——提议又只活在内存里（重启即丢）。
 * 所以驳回 = 在界面侧把这条 proposalId 记进 `dismissed` 集合、不再显示；
 * 它不会写板、也不会让提议在重启后复活（重启提议本就不存在了）。
 */
import { useCallback, useEffect, useState } from 'react'
import {
  boardApi,
  listBoardCorrections,
  type BoardCardFull,
  type BoardCorrectionKind,
  type BoardCorrectionProposal
} from './board-api'

/** 轮询间隔（见文件头「为什么要轮询」）。 */
const POLL_MS = 5000

/** 用户驳回过的提议 id。模块级、不持久化：与主进程「提议只活在内存」同一寿命。 */
const dismissed = new Set<string>()

/** 一条要迁的记录解析后的展示信息（`text` 为 `null` = 卡上已找不到这条记录）。 */
export interface CorrectionRecordView {
  kind: BoardCorrectionKind
  text: string | null
}

/** 卡片需要的全部数据：提议 + 已按 cardId 查回来的两张卡 + 解析好的记录摘要。 */
export interface CorrectionItem {
  proposal: BoardCorrectionProposal
  source: BoardCardFull | null
  target: BoardCardFull | null
  /** 提议里声明的记录条数（不含评论连带回复，服务层迁移时才会连线程一起搬）。 */
  total: number
  /** 按记录种类汇总的条数，用于「评论 ×2 · 决策 ×1」。 */
  counts: Array<{ kind: BoardCorrectionKind; count: number }>
  records: CorrectionRecordView[]
}

function truncate(s: string, max = 24): string {
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 把一条 `{kind, recordId}` 解析成给人读的短摘要；找不到返回 `null`。 */
function resolveRecord(card: BoardCardFull | null, kind: BoardCorrectionKind, recordId: string): string | null {
  if (!card) return null
  switch (kind) {
    case 'comment': {
      const c = card.comments?.find((x) => x.id === recordId)
      return c ? truncate(c.body) : null
    }
    case 'decision': {
      const d = card.decisions?.find((x) => x.id === recordId)
      return d ? truncate(d.conclusion) : null
    }
    case 'verification': {
      const v = card.verifications?.find((x) => x.id === recordId)
      return v ? truncate(v.title) : null
    }
    case 'milestone': {
      const m = card.milestones?.find((x) => x.id === recordId)
      return m ? truncate(m.title) : null
    }
    case 'commit': {
      const c = card.commits?.find((x) => x.sha === recordId)
      return c ? c.sha.slice(0, 8) : null
    }
    default:
      return null
  }
}

function resolveItem(
  proposal: BoardCorrectionProposal,
  source: BoardCardFull | null,
  target: BoardCardFull | null
): CorrectionItem {
  const counts = new Map<BoardCorrectionKind, number>()
  for (const r of proposal.records) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1)
  return {
    proposal,
    source,
    target,
    total: proposal.records.length,
    counts: [...counts.entries()].map(([kind, count]) => ({ kind, count })),
    records: proposal.records.map((r) => ({
      kind: r.kind,
      text: resolveRecord(source, r.kind, r.recordId)
    }))
  }
}

export interface BoardCorrectionsState {
  items: CorrectionItem[]
  /** 确认成功后本地摘掉（服务层下次 `list` 也会因为 `appliedAt` 不再返回它）。 */
  remove: (proposalId: string) => void
  /** 用户驳回：本地隐藏，不写板。 */
  dismiss: (proposalId: string) => void
}

/** 当前会话的待确认纠正提议（含按 cardId 解析出的来源 / 目标卡与记录摘要）。 */
export function useBoardCorrections(sessionId: string): BoardCorrectionsState {
  const [items, setItems] = useState<CorrectionItem[]>([])

  useEffect(() => {
    if (!sessionId) {
      setItems([])
      return
    }
    let alive = true

    const load = async (): Promise<void> => {
      try {
        const proposals = await listBoardCorrections(sessionId)
        const fresh = proposals.filter((p) => !dismissed.has(p.proposalId))
        /* 每轮只按需取卡（同一张卡多條提议只取一次），结果限定在本轮，不跨轮缓存。 */
        const cache = new Map<string, BoardCardFull | null>()
        const getCard = async (id: string): Promise<BoardCardFull | null> => {
          if (!cache.has(id)) cache.set(id, await boardApi().get(id))
          return cache.get(id) ?? null
        }
        const resolved = await Promise.all(
          fresh.map(async (p) => {
            const [source, target] = await Promise.all([getCard(p.source.cardId), getCard(p.target.cardId)])
            return resolveItem(p, source, target)
          })
        )
        if (alive) setItems(resolved)
      } catch {
        /* 读不到就当作「没有提议」：这一块是可选的待确认入口，读失败不该把停靠区整块打挂。 */
        if (alive) setItems([])
      }
    }

    void load()
    const timer = window.setInterval(() => void load(), POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [sessionId])

  const remove = useCallback((proposalId: string): void => {
    setItems((prev) => prev.filter((i) => i.proposal.proposalId !== proposalId))
  }, [])

  const dismiss = useCallback((proposalId: string): void => {
    dismissed.add(proposalId)
    setItems((prev) => prev.filter((i) => i.proposal.proposalId !== proposalId))
  }, [])

  return { items, remove, dismiss }
}

import type { BoardCard, BoardColumn, BoardFeatureWriteAction } from '../../shared/board-protocol'
import type { PlusActOutcome, PlusBoardAct, PlusBoardData, PlusChildState } from '../plus-types'

/**
 * mock 里的看板写操作：只改内存状态，不落盘、不模拟质量门（真实门禁在电脑端）。
 * 语义按真实写入口收窄：任何写都刷新 `updatedAt`，换列同时刷新 `enteredColumnAt`。
 */
export function createMockBoardAct({
  getBoard,
  setBoard
}: {
  getBoard(): PlusBoardData
  setBoard(fn: (cur: PlusBoardData) => PlusBoardData): void
}): PlusBoardAct {
  const now = (): number => Date.now()
  const mutate = (id: string, fn: (c: BoardCard) => BoardCard): void =>
    setBoard((b) => {
      const i = b.cards.findIndex((c) => c.id === id)
      if (i < 0) return b
      const cards = b.cards.slice()
      cards[i] = { ...fn(cards[i]), updatedAt: now() }
      return { ...b, cards }
    })
  const without = <K extends keyof BoardCard>(c: BoardCard, key: K): BoardCard => {
    const next = { ...c }
    delete next[key]
    return next
  }

  const act = {} as PlusBoardAct
  const impl: { [K in keyof PlusBoardAct]: (...args: Parameters<PlusBoardAct[K]>) => unknown } = {
    create(input) {
      const board = getBoard()
      const seq = Math.max(0, ...board.cards.map((c) => c.seq)) + 1
      const id = `card_mock_${now()}_${seq}`
      const card: BoardCard = {
        id,
        seq,
        title: input.title,
        kind: input.kind,
        cardType: input.cardType,
        column: 'clarify',
        draft: input.draft,
        dragged: false,
        createdAt: now(),
        updatedAt: now(),
        enteredColumnAt: now(),
        projectId: board.projects[0]?.id ?? 'proj_deva',
        creator: { id: 'user', name: '我' },
        ...(input.owner.trim() ? { owner: { id: `owner_${seq}`, name: input.owner.trim() } } : {}),
        ...(input.parentId ? { parentId: input.parentId } : {}),
        tags: [],
        description: '',
        comments: [],
        decisions: []
      }
      setBoard((b) => ({ ...b, cards: [...b.cards, card] }))
      return id
    },
    confirmDraft(id) {
      mutate(id, (c) => ({ ...c, draft: false }))
    },
    discardDraft(id) {
      mutate(id, (c) => ({ ...c, discardedAt: now() }))
    },
    advance(id) {
      const card = getBoard().cards.find((c) => c.id === id)
      if (!card) return
      // 四档链（与协议 BOARD_COLUMN_ORDER 一致）：待澄清 → 澄清确认 → 方案确认 → 实现中
      const next: Partial<Record<BoardColumn, BoardColumn>> = {
        clarify: 'clarified',
        clarified: 'planned',
        planned: 'building'
      }
      const to = next[card.column]
      if (to) act.setColumn(id, to)
    },
    advanceForce(id, to, dragged = false) {
      // mock 不模拟证据门与系统留痕，强推就是普通换列（dragged 仍按电脑端入参落）
      act.setColumn(id, to, dragged)
    },
    confirmColumn(id) {
      mutate(id, (c) => ({ ...c, dragged: false }))
    },
    setColumn(id, column, dragged = false) {
      // 语义对齐主进程 `board-card.ts` 的 applySetColumn：同列不刷新 enteredColumnAt；
      // `dragged` 只在非 cancel 目标按入参落；cancel 恒不带「手工改列未确认」。
      mutate(id, (c) => {
        const next: BoardCard = {
          ...c,
          dragged: column === 'cancel' ? false : dragged === true
        }
        if (c.column !== column) {
          next.column = column
          next.enteredColumnAt = now()
        }
        return next
      })
    },
    setPriority(id, priority) {
      mutate(id, (c) => (priority ? { ...c, priority } : without(c, 'priority')))
    },
    setTags(id, tags) {
      mutate(id, (c) => ({ ...c, tags }))
    },
    setDescription(id, text) {
      mutate(id, (c) => ({ ...c, description: text, descriptionUpdatedAt: new Date().toISOString(), descriptionUpdatedBy: '我' }))
    },
    featureWrite(id, action: BoardFeatureWriteAction) {
      mutate(id, (c) => {
        const list = (c.features ?? []).map((f) => ({ ...f }))
        if (action.action === 'add') {
          const text = action.text.trim()
          if (text) list.push({ id: `f_${now()}_${list.length}`, text, status: 'todo' })
        } else if (action.action === 'remove') {
          const i = list.findIndex((f) => f.id === action.id)
          if (i >= 0) list.splice(i, 1)
        } else if (action.action === 'toggle') {
          const f = list.find((x) => x.id === action.id)
          if (f && f.status !== 'dropped') f.status = f.status === 'done' ? 'todo' : 'done'
        } else if (action.action === 'set-status') {
          const f = list.find((x) => x.id === action.id)
          if (f) {
            f.status = action.status
            if (action.status === 'dropped') f.dropReason = action.dropReason?.trim() || undefined
            else delete f.dropReason
          }
        } else {
          const f = list.find((x) => x.id === action.id)
          if (f) f.text = action.text
        }
        return { ...c, features: list }
      })
    },
    trash(id) {
      mutate(id, (c) => ({ ...c, discardedAt: now() }))
    },
    restore(id) {
      // 只清「已丢弃」标记（对齐主进程 board-archive.ts 的 restore）；不碰 closedAt——那是一张已结项卡，
      // 从回收站恢复不该顺手把它变回未结项。
      mutate(id, (c) => without(c, 'discardedAt'))
    },
    reopenCancelled(id) {
      // 电脑端 reopenCancelled 走 setColumn('clarify', false)：回待澄清并清掉手工改列标记
      mutate(id, (c) => ({ ...c, column: 'clarify', enteredColumnAt: now(), dragged: false }))
    },
    reopenClosed(id) {
      mutate(id, (c) => {
        const next = without(without(c, 'closedAt'), 'closeout')
        next.enteredColumnAt = now()
        return next
      })
    },
    moveToCancel(id) {
      // 电脑端 moveCardToCancel 走 setColumn('cancel', false)：旁路终点不带未确认徽标
      mutate(id, (c) => ({ ...c, column: 'cancel', enteredColumnAt: now(), dragged: false }))
    },
    detach(id) {
      mutate(id, (c) => without(without(c, 'parentId'), 'childOrder'))
    },
    assignParent(id, parentId) {
      mutate(id, (c) => {
        if (!parentId) return without(without(c, 'parentId'), 'childOrder')
        const sibs = getBoard().cards.filter((x) => x.parentId === parentId && x.id !== id)
        return { ...c, parentId, childOrder: Math.max(0, ...sibs.map((x) => x.childOrder ?? 0)) + 1 }
      })
    },
    setChildState(id, state: PlusChildState) {
      mutate(id, (c) => (c.shelvedAt ? c : { ...c, childState: state }))
    },
    setShelved(id, shelved) {
      mutate(id, (c) => (shelved ? { ...c, shelvedAt: now() } : without(c, 'shelvedAt')))
    },
    claim(id, sessionId, sessionName) {
      mutate(id, (c) => {
        const claims = c.claims ?? []
        if (claims.some((x) => x.sessionId === sessionId)) return c
        return { ...c, claims: [...claims, { sessionId, ...(sessionName ? { name: sessionName } : {}), lastActiveAt: now() }] }
      })
    },
    unclaim(id, sessionId) {
      mutate(id, (c) => ({ ...c, claims: (c.claims ?? []).filter((x) => x.sessionId !== sessionId) }))
    },
    decisionConfirm(id, decisionId) {
      mutate(id, (c) => ({
        ...c,
        decisions: (c.decisions ?? []).map((d) => (d.id === decisionId ? { ...d, status: 'confirmed' as const, decidedBy: 'user', decidedAt: now() } : d))
      }))
    },
    decisionReject(id, decisionId, reason) {
      mutate(id, (c) => ({
        ...c,
        decisions: (c.decisions ?? []).map((d) =>
          d.id === decisionId ? { ...d, status: 'rejected' as const, decidedBy: 'user', decidedAt: now(), ...(reason ? { rejectReason: reason } : {}) } : d
        )
      }))
    },
    decisionReconsider(id, decisionId) {
      mutate(id, (c) => ({
        ...c,
        decisions: (c.decisions ?? []).map((d) => {
          if (d.id !== decisionId) return d
          const next = { ...d, status: 'proposed' as const }
          delete next.decidedAt
          delete next.rejectReason
          return next
        })
      }))
    },
    decisionSetStatus(id, decisionId, status, supersedes, replace) {
      // 语义对齐主进程 `board-decision.ts` 的 `setDecisionStatus`（mock 无事务，只保证同样的状态机）。
      // 非法输入直接不落任何写（不刷新 updatedAt，对齐主进程的拒绝分支）。
      const cur = getBoard().cards.find((c) => c.id === id)
      const before = cur?.decisions?.find((d) => d.id === decisionId)
      if (!before) return
      if (status !== 'proposed' && status !== 'confirmed' && status !== 'rejected' && status !== 'superseded') return
      // 守卫（必须在改 status 之前判）：① superseded 必须带 supersedes；② 只有 proposed / confirmed 可被取代。
      if (status === 'superseded') {
        if (!supersedes || !supersedes.trim()) return
        if (before.status !== 'proposed' && before.status !== 'confirmed') return
      }
      mutate(id, (c) => {
        const list = (c.decisions ?? []).map((d) => ({ ...d }))
        const target = list.find((d) => d.id === decisionId)
        if (!target) return c
        const changed = target.status !== status
        target.status = status
        if (status === 'superseded') target.supersedes = supersedes
        else delete target.supersedes
        // 裁决时刻只在状态真的变了才写；转回 proposed（重新考虑）= 撤回裁决，删掉。
        if (changed) {
          if (status === 'proposed') delete target.decidedAt
          else target.decidedAt = now()
        }
        /*
         * 对齐主进程：驳回理由只在 rejected 时由 `input.rejectReason` 写入（本入口不带理由，随后的
         * `decisionSetRejectReason` 补写），切到其它状态一律清掉；`decidedBy='user'` 也只在驳回时写，
         * 取代旧条不写裁决人。
         */
        delete target.rejectReason
        if (status === 'rejected') target.decidedBy = 'user'
        // 取代意图只在 confirmed 时落地：让旧条失效并指向本条，随后清掉 target.replaces。
        // 「仅采纳新的」（replace === false）只确认本条，旧条原样留着，但仍清掉意图。
        if (status === 'confirmed' && changed && target.replaces) {
          if (replace !== false) {
            const old = list.find((d) => d.id === target.replaces)
            if (old && old.id !== decisionId && (old.status === 'proposed' || old.status === 'confirmed')) {
              old.status = 'superseded'
              old.supersedes = decisionId
              delete old.rejectReason
              old.decidedAt = now()
            }
          }
          delete target.replaces
        }
        return { ...c, decisions: list }
      })
    },
    decisionSetStage(id, decisionId, stage) {
      mutate(id, (c) => ({
        ...c,
        decisions: (c.decisions ?? []).map((d) => (d.id === decisionId ? { ...d, stage } : d))
      }))
    },
    decisionSetRejectReason(id, decisionId, reason) {
      mutate(id, (c) => ({
        ...c,
        decisions: (c.decisions ?? []).map((d) => {
          if (d.id !== decisionId) return d
          const next = { ...d }
          if (reason && reason.trim()) next.rejectReason = reason.trim()
          else delete next.rejectReason
          return next
        })
      }))
    },
    decisionRemove(id, decisionId) {
      mutate(id, (c) => ({ ...c, decisions: (c.decisions ?? []).filter((d) => d.id !== decisionId) }))
    },
    commentAdd(id, body, input) {
      mutate(id, (c) => {
        const at = now()
        const list = [...c.comments]
        const parent = input?.parentId ? list.find((x) => x.id === input.parentId) : undefined
        if (parent) {
          // 最多两级：回复一条二级时挂到它的一级父上；回复已解决的一级评论会把它重开（主进程同口径）
          const rootId = parent.parentId ?? parent.id
          const i = list.findIndex((x) => x.id === rootId)
          if (i >= 0 && list[i].resolved) list[i] = { ...list[i], resolved: false }
          list.push({ id: `c_${at}_${list.length}`, authorId: 'user', authorName: '我', createdAt: at, body, parentId: rootId, blocking: false })
        } else {
          list.push({
            id: `c_${at}_${list.length}`,
            authorId: 'user',
            authorName: '我',
            createdAt: at,
            body,
            blocking: input?.blocking ?? true
          })
        }
        return { ...c, comments: list }
      })
    },
    commentResolve(id, commentId, resolved) {
      mutate(id, (c) => ({
        ...c,
        comments: c.comments.map((x) => (x.id === commentId && !x.parentId ? { ...x, resolved } : x))
      }))
    },
    commentSetBlocking(id, commentId, blocking) {
      mutate(id, (c) => ({
        ...c,
        comments: c.comments.map((x) => (x.id === commentId && !x.parentId ? { ...x, blocking } : x))
      }))
    },
    commentDelete(id, commentId) {
      mutate(id, (c) => ({ ...c, comments: c.comments.filter((x) => x.id !== commentId && x.parentId !== commentId) }))
    },
    closeout(id, values) {
      const at = now()
      mutate(id, (c) => ({
        ...c,
        closedAt: at,
        closeout: {
          stable1: values.stable1.join('\n'),
          stable2: values.stable2.join('\n'),
          improve1: values.improve1.join('\n'),
          improve2: values.improve2.join('\n'),
          closedAt: at
        }
      }))
    }
  }
  for (const key of Object.keys(impl) as (keyof typeof impl)[]) {
    const fn = impl[key] as (...args: unknown[]) => unknown
    ;(act as unknown as Record<string, (...args: unknown[]) => Promise<PlusActOutcome>>)[key] = (...args: unknown[]) => {
      const result = fn.apply(impl, args)
      if (typeof result === 'string') return Promise.resolve({ ok: true, cardId: result })
      const extra = result && typeof result === 'object' ? (result as Partial<PlusActOutcome>) : {}
      return Promise.resolve({ ok: true, ...extra })
    }
  }
  return act
}

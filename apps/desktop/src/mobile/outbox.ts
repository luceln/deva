import { useCallback, useRef, useState } from 'react'
import type { WebMessage } from '../shared/remote-web'
import type { CachedHistory } from './cache'
import { adoptThumb } from './files'
import type { Link } from './link'
import { t } from './strings'

/**
 * 发件箱：点发送后消息立刻显示在对话末尾（同 IM），不等电脑回执与对话记录同步。
 * 电脑收下并记进对话后，换成对话记录里的那条：回执带着它的 id 就按 id 对上；插入进行中这一轮的（回执时还没落进记录）
 * 与回执之前就先到的历史按内容对上。照片的本机预览交给那条消息当缩略图，不再向电脑要一遍。
 * 发送失败的留在原处，可重发或删除。
 */

/** 已上传好的附件（照片带本机预览）。 */
export interface OutFile {
  uid: string
  name: string
  preview?: string
}

export interface Outgoing {
  id: string
  sid: string
  text: string
  files: OutFile[]
  state: 'sending' | 'sent' | 'failed'
  error?: string
  /** 发的时候这一轮还在进行：作为插入送达，要等它被交给模型才出现在对话记录里。 */
  insert: boolean
  /** 发的时候对话里已有的用户消息（对上新出现的那条时排除它们，免得和之前一模一样的话对上）。 */
  known: Set<string>
  ackAt?: number
  /** 电脑回执给出的、这条消息在对话记录里的 id。 */
  at?: string
}

export interface Outbox {
  outbox: Map<string, Outgoing[]>
  send(sid: string, text: string, files: OutFile[], insert: boolean): void
  retry(sid: string, id: string): void
  discard(sid: string, id: string): void
  /**
   * #286 撤回排队消息：把这些插入条目（已发、未失败的）从发件箱摘掉并返回它们的附件；
   * `keep(f)` 为 true 的附件不释放本机预览（交回输入框继续用），其余照旧释放。
   */
  reclaimInserts(sid: string, keep: (f: OutFile) => boolean): OutFile[]
  /** 收到某对话的历史后调用：对上的移走；这一轮已结束仍没对上的插入改为未送达。 */
  reconcile(sid: string, h: CachedHistory, busy: boolean): void
}

type UserMessage = Extract<WebMessage, { role: 'user' }>

/** 回执之后多久还没在对话记录里出现、且这一轮已结束，就不再等（见 reconcile）。 */
const SETTLE_MS = 1500

function release(o: Outgoing): void {
  for (const f of o.files) if (f.preview) URL.revokeObjectURL(f.preview)
}

/** 归一化文本：折叠空白（换行 / 连续空格），用于容忍服务端回显与原文的排版差异。 */
function normText(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** 没有 id 可对时按内容对：只发了附件的（电脑会代填一句提问）只比附件个数。 */
function same(m: UserMessage, o: Outgoing): boolean {
  if (o.text.trim()) return normText(m.text) === normText(o.text)
  return (m.attachments?.length ?? 0) === o.files.length
}

/**
 * 对上以后：照片的本机预览交给那条消息的图片附件当缩略图（先按文件名，电脑存盘时可能改了名就按先后），
 * 没交出去的释放。
 */
function handOver(o: Outgoing, m: UserMessage, deskId: string | undefined): void {
  const left = o.files.filter((f) => f.preview)
  if (deskId)
    for (const a of m.attachments ?? []) {
      if (a.kind !== 'image' || !a.ref || !left.length) continue
      const i = left.findIndex((f) => f.name === a.name)
      const f = left.splice(i >= 0 ? i : 0, 1)[0]
      adoptThumb(deskId, o.sid, a.ref, f.preview!)
    }
  for (const f of left) URL.revokeObjectURL(f.preview!)
}

export function useOutbox(
  linkRef: { current: Link | null },
  histRef: { current: Map<string, CachedHistory> },
  toast: (text: string, ok?: boolean) => void
): Outbox {
  const [outbox, setOutbox] = useState<Map<string, Outgoing[]>>(new Map())
  const ref = useRef(outbox)
  ref.current = outbox
  const seq = useRef(0)

  const update = useCallback((sid: string, fn: (list: Outgoing[]) => Outgoing[]) => {
    setOutbox((m) => {
      const cur = m.get(sid) ?? []
      const next = fn(cur)
      if (next === cur) return m
      const out = new Map(m)
      if (next.length) out.set(sid, next)
      else out.delete(sid)
      return out
    })
  }, [])

  const patch = useCallback(
    (sid: string, id: string, p: Partial<Outgoing>) => update(sid, (l) => l.map((o) => (o.id === id ? { ...o, ...p } : o))),
    [update]
  )

  /** settle = 这一轮已结束：回执后迟迟没对上的不再等。 */
  const match = useCallback(
    (sid: string, h: CachedHistory, settle: boolean) =>
      update(sid, (list) => {
        if (!list.length) return list
        const users = h.messages.filter((m): m is UserMessage => m.role === 'user')
        const used = new Set<string>()
        let changed = false

        /*
         * 插入消息（回执没给对话记录 id）：服务端回显时可能是「逐条」或把几条按发送顺序拼成一条用户消息
         * （见 chat-display 的 insert 块、takeInserts）。把待对齐的插入按发送顺序拼起来，与回显的归一化文本
         * 比对，命中的一条或连续几条一起移走——不靠原文逐字相等，多条合并成一块时也能对上。
         */
        const pending = list.filter((o) => o.insert && o.state !== 'failed' && o.at === undefined)
        const matchedInsert = new Set<string>()
        if (pending.length) {
          for (const m of users) {
            if (used.has(m.id)) continue
            const nm = normText(m.text)
            if (!nm) {
              // 只发了附件的插入消息：电脑代填一句提问（投影成空正文 + 附件），按附件个数对一条待对齐的插入。
              const hit = pending.find(
                (o) =>
                  !matchedInsert.has(o.id) &&
                  !o.known.has(m.id) &&
                  !o.text.trim() &&
                  o.files.length > 0 &&
                  (m.attachments?.length ?? 0) === o.files.length
              )
              if (!hit) continue
              used.add(m.id)
              changed = true
              matchedInsert.add(hit.id)
              handOver(hit, m, linkRef.current?.deskId)
              continue
            }
            let run: Outgoing[] | null = null
            for (let k = pending.length; k >= 1 && !run; k--) {
              for (let i = 0; i + k <= pending.length; i++) {
                const seg = pending.slice(i, i + k)
                if (seg.some((o) => matchedInsert.has(o.id) || o.known.has(m.id) || !o.text.trim())) continue
                if (seg.map((o) => normText(o.text)).join(' ') === nm) {
                  run = seg
                  break
                }
              }
            }
            if (!run) continue
            used.add(m.id)
            changed = true
            for (const o of run) {
              matchedInsert.add(o.id)
              handOver(o, m, linkRef.current?.deskId)
            }
          }
        }

        const keep: Outgoing[] = []
        for (const o of list) {
          if (o.state === 'failed') {
            keep.push(o)
            continue
          }
          if (matchedInsert.has(o.id)) continue
          // 发的时候就在的不算（手上的历史可能是旧的：电脑上删过轮，同一个 id 还是之前那条）。
          // 没有 id 的插入已在上面按回显文本对过，这里不再按内容找（免得误配别的用户消息）。
          const hit =
            o.insert && o.at === undefined
              ? undefined
              : users.find(
                  (m) => !used.has(m.id) && !o.known.has(m.id) && (o.at !== undefined ? m.id === o.at : same(m, o))
                )
          if (hit) {
            used.add(hit.id)
            handOver(o, hit, linkRef.current?.deskId)
            changed = true
            continue
          }
          // 这一轮已结束仍没对上：插入的没赶上这一轮（电脑端没把它交给模型）；普通消息多半是显示文字有出入，不再挂着。
          if (settle && o.state === 'sent' && o.ackAt && Date.now() - o.ackAt > SETTLE_MS) {
            changed = true
            if (o.insert) keep.push({ ...o, state: 'failed', error: t('insertMissed') })
            else release(o)
            continue
          }
          keep.push(o)
        }
        return changed ? keep : list
      }),
    [update, linkRef]
  )

  const deliver = useCallback(
    async (o: Outgoing) => {
      const l = linkRef.current
      const r = l ? await l.sendText(o.sid, o.text, o.files.map((f) => f.uid)) : { ok: false, message: t('notConnected') }
      if (r.ok) {
        patch(o.sid, o.id, { state: 'sent', ackAt: Date.now(), error: undefined, at: r.at })
        // 带这条消息的历史可能比回执先到：拿手上已有的再对一次（只对 id，不判超时）。
        const h = histRef.current.get(o.sid)
        if (h && r.at !== undefined) match(o.sid, h, false)
      } else {
        patch(o.sid, o.id, { state: 'failed', error: r.message || t('sendFailed') })
        toast(r.message || t('sendFailed'), false)
      }
    },
    [linkRef, histRef, patch, match, toast]
  )

  const send = useCallback(
    (sid: string, text: string, files: OutFile[], insert: boolean) => {
      const known = new Set((histRef.current.get(sid)?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.id))
      const o: Outgoing = { id: `o${Date.now().toString(36)}${++seq.current}`, sid, text, files, state: 'sending', insert, known }
      update(sid, (l) => [...l, o])
      void deliver(o)
    },
    [histRef, update, deliver]
  )

  const retry = useCallback(
    (sid: string, id: string) => {
      const o = ref.current.get(sid)?.find((x) => x.id === id)
      if (!o || o.state !== 'failed') return
      const next: Outgoing = { ...o, state: 'sending', error: undefined, at: undefined }
      patch(sid, id, { state: 'sending', error: undefined, at: undefined })
      void deliver(next)
    },
    [patch, deliver]
  )

  const discard = useCallback(
    (sid: string, id: string) =>
      update(sid, (l) => {
        const o = l.find((x) => x.id === id)
        if (o) release(o)
        return l.filter((x) => x.id !== id)
      }),
    [update]
  )

  /**
   * #286 撤回排队消息：摘掉这些插入条目，返回可再用的附件。
   * 本机预览在 updater 之外释放（updater 可能被 React 重放），要交回输入框的附件由 `keep` 留下预览。
   */
  const reclaimInserts = useCallback(
    (sid: string, keep: (f: OutFile) => boolean): OutFile[] => {
      const targets = (ref.current.get(sid) ?? []).filter((o) => o.insert && o.state !== 'failed')
      if (!targets.length) return []
      const taken: OutFile[] = []
      for (const o of targets) {
        for (const f of o.files) {
          if (keep(f)) taken.push(f)
          else if (f.preview) URL.revokeObjectURL(f.preview)
        }
      }
      const ids = new Set(targets.map((o) => o.id))
      update(sid, (l) => {
        const next = l.filter((o) => !ids.has(o.id))
        return next.length === l.length ? l : next
      })
      return taken
    },
    [update]
  )

  const reconcile = useCallback((sid: string, h: CachedHistory, busy: boolean) => match(sid, h, !busy), [match])

  return { outbox, send, retry, discard, reclaimInserts, reconcile }
}

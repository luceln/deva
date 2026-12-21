import type { WebMessage } from '../shared/remote-web'

/** 已拉到的一段消息：展示投影里 [start, total) 归约出的消息（total = 拉取时投影的总条数）。 */
export interface HistoryRange {
  messages: WebMessage[]
  start: number
  total: number
}

/** 归并需要的帧形状：`messages` / `start` / `end` / `total`。 */
export interface HistoryFrame {
  messages: WebMessage[]
  start: number
  end: number
  total: number
}

/** 内容没变的消息沿用手上原来的对象：对话页的气泡据此跳过重新渲染（见 chat.tsx）。 */
export function reuse(cur: { messages: WebMessage[] } | undefined, list: WebMessage[]): WebMessage[] {
  if (!cur) return list
  const old = new Map(cur.messages.map((m) => [m.id, m]))
  return list.map((m) => {
    const o = old.get(m.id)
    return o && JSON.stringify(o) === JSON.stringify(m) ? o : m
  })
}

/**
 * 收到的一段历史并进已有的：[start, end) 在已有部分之前 = 往前翻页，拼到前面；与已有部分相接或重叠 = 最新一页 /
 * 补拉，替换 start 之后的部分；接不上（离开太久，中间缺了一段）就整段换掉。
 */
export function mergeHistory<R extends HistoryRange>(cur: R | undefined, f: HistoryFrame): R {
  const incoming = reuse(cur, f.messages)
  if (cur && f.end <= cur.start && f.start < cur.start)
    return { messages: [...incoming, ...cur.messages], start: f.start, total: cur.total } as R
  if (cur && f.start > cur.start && f.start <= cur.total) {
    const keep = cur.messages.filter((x) => Number(x.id) < f.start)
    return { messages: [...keep, ...incoming], start: cur.start, total: f.end } as R
  }
  return { messages: incoming, start: f.start, total: f.end } as R
}

/**
 * 预览态「会话 mock」的持久化：把可变的会话清单与消息落进 localStorage，**刷新后仍在**。
 *
 * ## 为什么要它
 *
 * 预览里用户能真改的东西越来越多了：新建团队群、加入团队（新建 / 拉已有会话）、转为团队群、
 * 改名 / 归档 / 删除会话、在会话里发一句话。这些改动都在内存里生效；不落盘的话，一刷新就
 * 回到种子，用户看到的「加了团队 → 刷新没了」跟坏掉一样。
 *
 * ## 版本机制（同 board-mock 的做法）
 *
 * key 里带版本号（`deva:chat-mock:v1`）+ 快照里带 `v`：**种子（data.ts 的 SESSIONS / MESSAGES）改了**
 * 就把 `CHAT_MOCK_STORAGE_VERSION` +1，旧快照自然失效、回落新种子——不必让用户清缓存，
 * 也不必写迁移（这两份是 mock 数据，没有需要保留的用户资产）。
 *
 * ## 坏数据一律回落种子
 *
 * 坏 JSON、缺版本号、版本不符、结构不对（sessions 不是数组 / messages 不是对象）都返回 null，
 * 由调用方回落种子。一个坏 localStorage 不能让预览白屏。
 */
import { isStorageBlocked, NO_STORAGE_NOTE } from './storage'

/**
 * 1：首版（群聊 mock 真交互：新建团队群 / 加入团队 / 转为团队群 / 发消息 / 改名归档删除）。
 * 2：种子改了——团队群补全三类发言（群管理派活 / 两位团队发言 / 群管理汇总），群标题改为「团队群：侧栏层级与加入团队」。
 * 3：种子的 quiet 成员通知补上 `notify: true`（真机上 quiet 通知是 notify + quiet 两条都带，缺 notify 会画成用户气泡）。
 * 4：种子补 6 条可拉会话（多选极限：一次选 10 个以上）与两位团队的分支名（`branch`，供分支撞名判重）。
 * 之后**改了 data.ts 的会话或消息种子**就 +1（key 与 `CHAT_MOCK_STORAGE_VERSION` 一起改）。
 */
export const CHAT_MOCK_STORAGE_VERSION = 4
export const CHAT_MOCK_STORAGE_KEY = 'deva:chat-mock:v4'

export interface ChatMockSnapshot {
  v: number
  /** 会话清单（含成员会话，形状同 `SessionMeta`）。 */
  sessions: Array<Record<string, unknown>>
  /** 各会话的消息（键 = sessionId，形状同 `DisplayMessage[]`）。 */
  messages: Record<string, unknown[]>
}

export function readChatSnapshot(): ChatMockSnapshot | null {
  try {
    const raw = localStorage.getItem(CHAT_MOCK_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as ChatMockSnapshot | null
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.sessions) ||
      !parsed.messages ||
      typeof parsed.messages !== 'object'
    ) {
      console.warn('[chat-mock] localStorage 数据结构不对，回落到种子数据')
      return null
    }
    if (typeof parsed.v !== 'number') {
      console.warn('[chat-mock] localStorage 缺版本号，回落种子数据')
      return null
    }
    if (parsed.v !== CHAT_MOCK_STORAGE_VERSION) {
      console.warn(
        `[chat-mock] localStorage 版本 ${parsed.v} 与当前 ${CHAT_MOCK_STORAGE_VERSION} 不符，回落种子数据`
      )
      return null
    }
    return parsed
  } catch (e) {
    if (isStorageBlocked(e)) {
      console.warn(NO_STORAGE_NOTE)
      return null
    }
    console.warn('[chat-mock] 读取 localStorage 失败（坏 JSON？），回落到种子数据', e)
    return null
  }
}

export function writeChatSnapshot(snapshot: ChatMockSnapshot): void {
  try {
    localStorage.setItem(CHAT_MOCK_STORAGE_KEY, JSON.stringify(snapshot))
  } catch (e) {
    if (isStorageBlocked(e)) {
      console.warn(NO_STORAGE_NOTE)
      return
    }
    if (e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22)) {
      console.warn('[chat-mock] localStorage 容量超限，本次会话改动未持久化（刷新后会丢）')
    } else {
      console.warn('[chat-mock] 写 localStorage 失败，本次改动未持久化', e)
    }
  }
}

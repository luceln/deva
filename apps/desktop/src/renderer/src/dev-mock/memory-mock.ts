/**
 * 预览态（纯浏览器 + mock）的**记忆**：全局 / 角色 / 项目三层，形状严格照 `preload/index.ts` 的
 * `MemorySnapshot` / `MemoryEntry` / `MemoryIpcResult`。
 *
 * ## 为什么必须补这一份
 *
 * 原来桥里的 `memory.list` 回的是老形状 `{ global: [], role: [], project: [] }`。角色资料页
 * （`ProfileView.tsx:99`）读的是 `mem.entries.length`，`entries` 为 undefined 直接抛
 * `TypeError: Cannot read properties of undefined (reading 'length')` —— React 整棵树崩掉，
 * 表现为「点角色就白屏」。这正是用户反馈「一点就空白」的根因。
 *
 * ## 校验口径与主进程一致
 *
 * 标题 ≤ 60 字、正文 ≤ 1500 字、条数上限 100（项目 60）、索引字数上限 4000（项目 3000）、
 * 同层同标题去重。错误码就是 `MemoryErrorCode`（`empty` / `tooLong` / `full` / `budget` /
 * `notFound` / `duplicate`）——界面按码走 i18n 文案（`cf.profile.err.*`）。
 * 索引字数按主进程 `formatMemoryLine` 同一算法：`- [<id>] <类型中文名> · <标题>` 的长度。
 */
import type { MemoryEntry, MemoryErrorCode, MemoryScopeArg, MemorySnapshot, MemoryType } from '../../../preload'

const TITLE_MAX = 60
const BODY_MAX = 1500
const MAX_ENTRIES = 100
const MAX_ENTRIES_PROJECT = 60
const BUDGET = 4000
const BUDGET_PROJECT = 3000

const TYPE_LABEL: Record<MemoryType, string> = {
  user: '用户',
  feedback: '做事方式',
  project: '进展',
  reference: '资料'
}

const lineOf = (e: Pick<MemoryEntry, 'id' | 'type' | 'title'>): string =>
  `- [${e.id}] ${TYPE_LABEL[e.type]} · ${e.title}`

const usedOf = (entries: MemoryEntry[]): number => entries.reduce((n, e) => n + lineOf(e).length, 0)

type Scope = { kind: 'global' } | { kind: 'role'; personaId: string } | { kind: 'project'; root: string }

/** 作用域归一：省略 = 全局；字符串 = 项目（工作区路径）；`{ personaId }` = 角色。 */
function scopeOf(arg: MemoryScopeArg | undefined): Scope {
  if (arg === undefined || arg === null) return { kind: 'global' }
  if (typeof arg === 'string') return { kind: 'project', root: arg }
  return { kind: 'role', personaId: arg.personaId }
}

const keyOf = (s: Scope): string =>
  s.kind === 'global' ? 'global' : s.kind === 'role' ? `role:${s.personaId}` : `project:${s.root}`

const limitsOf = (s: Scope): { maxEntries: number; budget: number } =>
  s.kind === 'project' ? { maxEntries: MAX_ENTRIES_PROJECT, budget: BUDGET_PROJECT } : { maxEntries: MAX_ENTRIES, budget: BUDGET }

/** 一条种子记忆（时间戳在调用时补齐，保持递增，列表按 updatedAt 倒序时有先后）。 */
function seedEntry(id: string, type: MemoryType, title: string, body: string, at: number): MemoryEntry {
  return { id, type, title, body, createdAt: at - 86400000, updatedAt: at }
}

const BASE = 1794000000000

/**
 * 种子：全局一层（用户 / 做事方式 / 资料），角色层给「界面」「后端」「Deva」各留几条
 * （别的角色为空 —— 空态也是要能看到的正常状态）。项目层给 E:\deva 留两条。
 */
function seedAll(): Record<string, MemoryEntry[]> {
  return {
    global: [
      seedEntry(
        'm_1a2b3c4d',
        'user',
        '用户身兼 Deva 二开者与产品维护者',
        'Deva 会分发给其他用户开发别的项目；判断一条改动算不算产品能力，看其他用户能不能用到。',
        BASE - 3600000
      ),
      seedEntry(
        'm_5e6f7a8b',
        'feedback',
        '界面改动先出前端加 mock 给用户确认，后端等界面定稿再做',
        '原因：界面没定稿就接后端，改一次界面后端要跟着返工。\n何时适用：所有带界面的新功能。',
        BASE - 7200000
      ),
      seedEntry(
        'm_9c0d1e2f',
        'reference',
        '界面判据脚本都在 .deva/qa/ 下，按 check-<主题>.cjs 命名',
        '运行：node .deva/qa/check-<主题>.cjs。反向注入用 --break=<项>，证明判据真能失败。',
        BASE - 10800000
      )
    ],
    'role:persona-front': [
      seedEntry(
        'r_1f2e3d4c',
        'feedback',
        '只改渲染层；文案中英必须同键同义',
        '改动只落在 apps/desktop/src/renderer 下；界面文案中英必须同键同义，组件优先复用仓内已有实现与类名。',
        BASE - 4000000
      ),
      seedEntry(
        'r_2a3b4c5d',
        'reference',
        '新界面字号用 13 / 12 / 11 三档，只用 tokens.css 的变量',
        'redesign.css 不定义新色值；文案不用中点作分隔符（设计系统第 12 条）。',
        BASE - 8000000
      )
    ],
    'role:persona-back': [
      seedEntry(
        'r_3b4c5d6e',
        'project',
        '群聊主进程落点在 team-worktree.ts，IPC 在 worktree/ipc.ts 旁边',
        '入群即开工作副本；一团队一 worktree，同一个 worktree 不归两个会话。',
        BASE - 5000000
      )
    ],
    'role:general': [
      seedEntry(
        'r_4c5d6e7f',
        'user',
        '用户偏好先看结论再看理由',
        '答复先给结果，再给用户需要知道的：改了哪里、还有什么没解决。',
        BASE - 6000000
      )
    ],
    'project:E:\\deva': [
      seedEntry(
        'p_1b2c3d4e',
        'project',
        '群聊视觉重做：侧栏群会话是父行，团队会话缩进挂在下面',
        '群行用 GroupFace 叠头像 + 标题后「群」标；团队会话不单独平铺。',
        BASE - 2000000
      )
    ]
  }
}

export interface MemoryMockApi {
  list: (scope?: MemoryScopeArg) => Promise<MemorySnapshot>
  write: (
    input: { type?: MemoryType; title?: string; body?: string },
    id?: string,
    scope?: MemoryScopeArg
  ) => Promise<{ ok: true; snapshot: MemorySnapshot } | { ok: false; code: MemoryErrorCode }>
  remove: (id: string, scope?: MemoryScopeArg) => Promise<{ ok: true; snapshot: MemorySnapshot } | { ok: false; code: MemoryErrorCode }>
  clear: (scope?: MemoryScopeArg) => Promise<{ ok: true; snapshot: MemorySnapshot } | { ok: false; code: MemoryErrorCode }>
  condense: (scope?: MemoryScopeArg) => Promise<
    | { ok: false; code: 'model-unavailable' | 'empty'; reason: string; detail?: string }
  >
  onChanged: (cb: () => void) => () => void
}

export function createMemoryMock(): MemoryMockApi {
  const store: Record<string, MemoryEntry[]> = seedAll()
  const subs = new Set<() => void>()
  let seq = 0
  const nextId = (s: Scope): string => {
    seq += 1
    return s.kind === 'role' ? `r_mock${seq}` : s.kind === 'project' ? `p_mock${seq}` : `m_mock${seq}`
  }
  const snap = (s: Scope): MemorySnapshot => {
    const entries = store[keyOf(s)] ?? []
    const lim = limitsOf(s)
    return {
      entries: entries.map((e) => ({ ...e })),
      used: usedOf(entries),
      budget: lim.budget,
      maxEntries: lim.maxEntries,
      maxTitle: TITLE_MAX,
      maxBody: BODY_MAX
    }
  }
  const notify = (): void => subs.forEach((f) => f())

  return {
    list: (scope) => Promise.resolve(snap(scopeOf(scope))),
    write: (input, id, scopeArg) => {
      const s = scopeOf(scopeArg)
      const k = keyOf(s)
      const list = (store[k] ??= [])
      const lim = limitsOf(s)
      const title = (input?.title ?? '').replace(/\s+/g, ' ').trim()
      const body = input?.body ?? ''
      const at = Date.now()
      if (id) {
        const hit = list.find((e) => e.id === id)
        if (!hit) return Promise.resolve({ ok: false, code: 'notFound' as const })
        const nextTitle = title || hit.title
        const nextBody = input?.body ?? hit.body
        if (nextTitle.length > TITLE_MAX || nextBody.length > BODY_MAX)
          return Promise.resolve({ ok: false, code: 'tooLong' as const })
        if (list.some((e) => e.id !== id && e.title.toLowerCase() === nextTitle.toLowerCase()))
          return Promise.resolve({ ok: false, code: 'duplicate' as const })
        const used = usedOf(list) - lineOf(hit).length + lineOf({ ...hit, title: nextTitle }).length
        if (used > lim.budget) return Promise.resolve({ ok: false, code: 'budget' as const })
        hit.title = nextTitle
        hit.body = nextBody
        hit.updatedAt = at
        notify()
        return Promise.resolve({ ok: true as const, snapshot: snap(s) })
      }
      if (!title) return Promise.resolve({ ok: false, code: 'empty' as const })
      if (title.length > TITLE_MAX || body.length > BODY_MAX)
        return Promise.resolve({ ok: false, code: 'tooLong' as const })
      if (list.some((e) => e.title.toLowerCase() === title.toLowerCase()))
        return Promise.resolve({ ok: false, code: 'duplicate' as const })
      if (list.length >= lim.maxEntries) return Promise.resolve({ ok: false, code: 'full' as const })
      const type: MemoryType = input?.type ?? 'reference'
      const entry: MemoryEntry = {
        id: nextId(s),
        type,
        title,
        body,
        createdAt: at,
        updatedAt: at
      }
      if (usedOf(list) + lineOf(entry).length > lim.budget)
        return Promise.resolve({ ok: false, code: 'budget' as const })
      list.push(entry)
      notify()
      return Promise.resolve({ ok: true as const, snapshot: snap(s) })
    },
    remove: (id, scopeArg) => {
      const s = scopeOf(scopeArg)
      const k = keyOf(s)
      const list = store[k] ?? []
      const at = list.findIndex((e) => e.id === id)
      if (at < 0) return Promise.resolve({ ok: false, code: 'notFound' as const })
      list.splice(at, 1)
      notify()
      return Promise.resolve({ ok: true as const, snapshot: snap(s) })
    },
    clear: (scopeArg) => {
      const s = scopeOf(scopeArg)
      store[keyOf(s)] = []
      notify()
      return Promise.resolve({ ok: true as const, snapshot: snap(s) })
    },
    /* 「一键整理记忆」要调模型：预览里没有模型，照主进程「没有可用模型」那一支回
       `model-unavailable`，并且**一条都不改**（与主进程同一语义）。 */
    condense: (scopeArg) => {
      const s = scopeOf(scopeArg)
      const list = store[keyOf(s)] ?? []
      if (!list.length)
        return Promise.resolve({
          ok: false as const,
          code: 'empty' as const,
          reason: '这一层还没有记忆条目，没什么可整理的。'
        })
      return Promise.resolve({
        ok: false as const,
        code: 'model-unavailable' as const,
        reason: '预览模式没有可用模型，无法整理记忆。',
        detail: 'mock: no model in preview'
      })
    },
    onChanged: (cb) => {
      subs.add(cb)
      return () => subs.delete(cb)
    }
  }
}

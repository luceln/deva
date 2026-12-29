/**
 * 预览态（纯浏览器 + mock）里**会话与团队群**的写操作：新建会话 / 新建团队群 / 转为团队群 /
 * 加入团队 / 发消息，以及改名、归档、删除。
 *
 * ## 为什么真改、不只回 `ok`
 *
 * 预览里这些按钮点完，界面会走 `chat.onSessionsChanged` → `listSessions` 重新拉清单。
 * 只回 `{ ok: true }` 而不改数据，界面立刻弹回原样（改的名字消失、转出的群没标记、加的团队不在），
 * 用户看到的就是「点了没反应 / 点了报错」。所以这里**真的改** `sessions` / `messages`，
 * 再由桥（`bridge.ts`）落盘并广播。
 *
 * ## 与主进程的口径
 *
 * 文案与判定照 `main/services/team-worktree.ts`（`setSessionGroup` / `joinTeam`）与
 * `chat-members.ts`（`addTeamMember`）写：这些文案会原样显示在界面上（弹层里的红字 / toast），
 * 预览里看到的就是真机上会看到的那句。差异只有一处：这里**不建真目录、不跑 git**
 * （没有主进程、没有磁盘），工作副本路径后缀名照真机约定拼出来给界面显示。
 *
 * ## 消息形状
 *
 * 往 `messages` 里写的是 `DisplayMessage`（`shared/chat-protocol.ts`）：user 必带 `attachments`，
 * assistant 必带 `blocks`。用户发的一句 + 一条助手回复（预览不调模型，回复是假数据）。
 * 发送后按流事件通道演一遍（`turn_start` → `text_delta` → `done`），否则界面会一直停在「思考中」
 * （store 等 `done` 才收尾）。群里的团队发言 / 群管理汇总按主进程的落法：一条**不显示的成员通知**
 * （`notify + quiet`）作轮起点 + 一条以「<团队名>已完成：<任务>」开头的回复——渲染层 `reportOf`
 * 据此把它画成团队自己的身份（与真机同一判法，界面不另写一套）。
 */
import type {
  ChatAddTeamResult,
  ChatGroupDispatchResult,
  ChatRenameTeamResult,
  ChatSetGroupPersonaResult,
  ChatSetGroupTeamLimitResult,
  ChatStopMemberResult
} from '../../../shared/chat-protocol'
import { slugifyBranch } from '../../../shared/worktree-slug'
import { MAX_TEAM_MEMBERS } from '../redesign/group-state'

/** 桥交给本模块的可变状态与回调。 */
export interface ChatMockState {
  /** 会话清单（可变，含成员会话）。 */
  sessions: Array<Record<string, unknown>>
  /** 各会话消息（可变，键 = sessionId）。 */
  messages: Record<string, unknown[]>
  /** 生成新 id（桥里的自增计数器）。 */
  nextId: (prefix: string) => string
  /** 落盘（localStorage 快照）。 */
  persist: () => void
  /** 广播 `chat:onSessionsChanged`（渲染层据此重拉清单）。 */
  publish: () => void
  /** 推一条流事件（`chat:event`）。 */
  emit: (payload: { sessionId: string; event: unknown }) => void
  /** 取当前时刻（便于测试注入；默认 `Date.now`）。 */
  now: () => number
  /** 各团队的后台任务回读状态（键 = 团队会话 id；预览用 `__previewTeamTasks` 摆）。 */
  teamTasks?: Record<string, { total: number; stopped: number; remaining: number }>
}

/** 团队名上限：与主进程 `team-worktree.ts` 的 `TEAM_NAME_MAX` 同值（成员名就是团队名）。 */
const TEAM_NAME_MAX = 16
/** 一个群最多几位成员：与主进程 `members.ts` 的 `MAX_MEMBERS` 同值（取 `group-state` 的那份）。 */
const MAX_MEMBERS = MAX_TEAM_MEMBERS

const findRow = (s: ChatMockState, id: string): Record<string, unknown> | undefined =>
  s.sessions.find((x) => x.id === id)

const isTeamMember = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && (x as Record<string, unknown>).removed !== true

/**
 * 团队名的分支 slug：直接用主进程同一份实现（`shared/worktree-slug.ts` 的 `slugifyBranch`，
 * `main/services/worktree/paths.ts` 转导出同名函数）；纯中文名会退化成 `worktree`，撞名由 {@link uniqueBranch}
 * 加 `-2` / `-3` 让开。
 */
const slugOfTeam = slugifyBranch

/**
 * 给团队名挑一条没被占的 `team/<slug>` 分支：撞名就加 `-2` / `-3`…
 * （主进程由 `precheck` 的 `suggestion` 给同样的后缀，见 `team-worktree.ts` 的 `createTeamWorktree`）。
 * 已占用的分支从 `sessions[].branch` 收集（新建团队 / 拉已有会话都写在这个字段上）。
 */
function uniqueBranch(s: ChatMockState, name: string): string {
  const used = new Set(
    s.sessions.map((x) => (typeof x.branch === 'string' ? x.branch.toLowerCase() : '')).filter(Boolean)
  )
  const slug = slugOfTeam(name)
  let branch = `team/${slug}`
  for (let i = 2; used.has(branch.toLowerCase()); i++) branch = `team/${slug}-${i}`
  return branch
}

/** 幂等回执：这个团队本来就在群里，返回原来那条（不新建第二份工作副本）。 */
function alreadyResult(s: ChatMockState, m: Record<string, unknown>): ChatAddTeamResult {
  const sub = findRow(s, String(m.sessionId ?? ''))
  const branch =
    typeof sub?.branch === 'string' && sub.branch ? sub.branch : `team/${slugOfTeam(String(m.name ?? ''))}`
  return {
    ok: true,
    memberId: String(m.sessionId ?? ''),
    name: String(m.name ?? ''),
    branch,
    path: String(m.root ?? sub?.focusRoot ?? ''),
    already: true
  }
}

/** 工作副本根目录：与真机约定同形（`<仓库父目录>\<仓库名>-worktrees`）。 */
function worktreeBaseOf(baseRepo: string): string {
  const trimmed = baseRepo.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  const sep = trimmed.includes('\\') ? '\\' : '/'
  if (cut < 0) return `${trimmed}-worktrees`
  return `${trimmed.slice(0, cut)}${sep}${trimmed.slice(cut + 1)}-worktrees`
}

/** 新建会话 / 团队群（`chat:create-session`）。`group: true` 时 `baseRepo` 必填。 */
export function createSessionMock(
  s: ChatMockState,
  req: Record<string, unknown>
): { ok: true } | { ok: false; error: string } {
  const id = String(req?.sessionId ?? '')
  if (!id) return { ok: false, error: '缺少会话 id。' }
  const group = req?.group === true
  const baseRepo = typeof req?.baseRepo === 'string' ? req.baseRepo.trim() : ''
  if (group && !baseRepo)
    return { ok: false, error: '请为团队群选一个项目仓库：团队分支从它的 dev 分支切出。' }
  // 已经在了（主进程的 ensureSession 可以重复调用）：只补字段，不重复建。
  const exist = findRow(s, id)
  const now = s.now()
  if (exist) {
    if (group) {
      exist.group = true
      exist.baseRepo = baseRepo
    }
    s.persist()
    s.publish()
    return { ok: true }
  }
  const row: Record<string, unknown> = {
    id,
    title: '',
    createdAt: now,
    updatedAt: now,
    personaId: req?.personaId ?? undefined,
    focusRoot: req?.focusRoot ?? null,
    archived: false,
    ...(req?.modelRef ? { model: req.modelRef } : {}),
    ...(req?.effort ? { effort: req.effort } : {}),
    ...(group ? { group: true, baseRepo } : {})
  }
  s.sessions.push(row)
  if (!s.messages[id]) s.messages[id] = []
  s.persist()
  s.publish()
  return { ok: true }
}

/** 改名（`chat:rename-session`）。空串 = 不改（真机是恢复自动标题，预览没有自动标题可言）。 */
export function renameSessionMock(
  s: ChatMockState,
  req: Record<string, unknown>
): { ok: true; title: string } {
  const row = findRow(s, String(req?.sessionId ?? ''))
  const typed = String(req?.title ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!row) return { ok: true, title: typed }
  if (typed) {
    row.title = typed
    row.updatedAt = s.now()
  }
  s.persist()
  s.publish()
  return { ok: true, title: String(row.title ?? '') }
}

/** 归档 / 取消归档（`chat:set-archived`）。 */
export function setArchivedMock(s: ChatMockState, req: Record<string, unknown>): { ok: true } {
  const row = findRow(s, String(req?.sessionId ?? ''))
  if (row) {
    if (req?.archived === true) row.archived = true
    else delete row.archived
    s.persist()
    s.publish()
  }
  return { ok: true }
}

/**
 * 删除会话。
 *
 * · 普通对话：连同名下成员会话与它们的消息一并删（与主进程「删主对话一并删成员」一致）。
 * · 群会话（**解散群**，决策 68a95c3c）：只删群本身；名下团队会话**不删**，只清 `parentId` 让它回到
 *   顶层列表——各自的历史 / 成员班子 / 标题 / 工作副本（`focusRoot`、`branch`）都保留。
 */
export function deleteSessionMock(s: ChatMockState, id: string): { ok: true } {
  const row = findRow(s, id)
  const dissolve = row?.group === true
  const ids = new Set<string>([id])
  /** 解散群时只摘掉 parentId 的团队会话（留在列表里）。 */
  const detached: Array<Record<string, unknown>> = []
  for (const x of s.sessions) {
    if (x.parentId !== id) continue
    if (dissolve) detached.push(x)
    else ids.add(String(x.id))
  }
  for (const x of detached) delete x.parentId
  // 原地删除（splice）：桥那边还引用着同一个数组（`mockSessions`），换新数组会让那边的读点拿到旧清单。
  for (let i = s.sessions.length - 1; i >= 0; i--) {
    if (ids.has(String(s.sessions[i].id))) s.sessions.splice(i, 1)
  }
  for (const sid of ids) delete s.messages[sid]
  s.persist()
  s.publish()
  return { ok: true }
}

/**
 * 移除成员（`chat:remove-member`）：主对话台账里的一位成员 / 群里的一个团队。
 *
 * · 团队（`team: true`，**移除团队**）：从群的台账摘掉这一条 + 清团队会话的 `parentId`——它回到顶层
 *   对话列表，自己的历史 / 成员班子 / 标题 / 工作副本都保留。**群保留，不自动解散**（0 团队的群照常
 *   打开，消息区显示空群提示）。
 * · 会话内成员（非团队）：与主进程同一套——台账标 `removed`（名单里可恢复），成员会话本身保留。
 *
 * 找不到这条（或已经移除过）回 `{ ok: false }`，与主进程一致。
 */
export function removeMemberMock(
  s: ChatMockState,
  sessionId: string,
  memberSessionId: string
): { ok: boolean } {
  const main = findRow(s, sessionId)
  if (!main) return { ok: false }
  const list = (main.members as Array<Record<string, unknown>> | undefined) ?? []
  const idx = list.findIndex((m) => m.sessionId === memberSessionId && m.removed !== true)
  if (idx < 0) return { ok: false }
  const ref = list[idx]
  if (ref.team === true) {
    list.splice(idx, 1)
    const sub = findRow(s, memberSessionId)
    if (sub && sub.parentId === main.id) delete sub.parentId
  } else {
    ref.removed = true
  }
  main.members = list
  main.updatedAt = s.now()
  s.persist()
  s.publish()
  return { ok: true }
}

/**
 * 团队群默认标题：`<原会话标题> 的团队群`（不用中点，之后可在群里改名）。
 * 原会话没有标题时用一句中性默认。
 */
function teamGroupTitleOf(origTitle: string): string {
  const t = origTitle.replace(/\s+/g, ' ').trim()
  return t ? `${t} 的团队群` : '新团队群'
}

/** 原会话变成团队时的团队名：团队名规则同 `addTeam`（不含空白与 @、最多 16 个字）。 */
function teamNameOf(origTitle: string): string {
  const n = origTitle.replace(/[\s@]+/g, '').slice(0, TEAM_NAME_MAX)
  return n || '团队'
}

/**
 * 设为 / 取消团队群（`chat:set-group`）。
 *
 * **转为团队群（新模型，2026-12-27 拍板）**：不再把原会话自己打上 `group` 标记（那样等于废掉它——
 * 一般会话都有一套成员班子 / 历史 / 目录）。改成：
 *   · 新建一条群会话（`group: true`、`baseRepo`、不绑工作目录 `focusRoot: null`），标题
 *     「<原会话标题> 的团队群」，主智能体角色沿用原会话的 `personaId`；
 *   · 原会话整体挂成它的第一个团队：`parentId` = 新群 id、成员台账里记一条 `team: true`，
 *     历史、成员班子原样留着，另给它一条 `team/<slug>` 分支与对应的工作副本目录；
 *   · 不再给原会话打 `group`、也不清它的目录以外的任何东西。
 * 取消（`group !== true`）仍是把这一条会话自己的群标记去掉（不动它名下的团队）。
 */
export function setGroupMock(
  s: ChatMockState,
  req: Record<string, unknown>
): { ok: true } | { ok: false; message: string } {
  const row = findRow(s, String(req?.sessionId ?? ''))
  if (!row) return { ok: false, message: '会话不存在。' }
  if (row.parentId) return { ok: false, message: '成员会话不能转为团队群：它自己就是被派单的一方。' }
  if (req?.group !== true) {
    delete row.group
    delete row.baseRepo
    s.persist()
    s.publish()
    return { ok: true }
  }
  const repo = String(req?.baseRepo ?? '').trim()
  if (!repo) return { ok: false, message: '请为团队群选一个项目仓库：团队分支从它的 dev 分支切出。' }
  if (row.group === true) {
    // 已是团队群（重复点 / 从别处再设一次）：只更新仓库，不重复建群
    row.baseRepo = repo
    s.persist()
    s.publish()
    return { ok: true }
  }

  const now = s.now()
  const origId = String(row.id)
  const origTitle = String(row.title ?? '')
  const teamName = teamNameOf(origTitle)
  const branch = uniqueBranch(s, teamName)
  const dir = branch.slice('team/'.length)
  const path = `${worktreeBaseOf(repo)}\\${dir}`
  const groupId = s.nextId('grp_mock')
  const personaId = typeof row.personaId === 'string' && row.personaId ? row.personaId : 'general'

  // 新群会话（群管理）：不挂工作目录，主智能体角色沿用原会话的
  s.sessions.push({
    id: groupId,
    title: teamGroupTitleOf(origTitle),
    createdAt: now,
    updatedAt: now,
    personaId,
    focusRoot: null,
    group: true,
    baseRepo: repo,
    archived: false,
    members: [
      {
        sessionId: origId,
        name: teamName,
        origin: 'created',
        personaId,
        root: path,
        duty: '',
        addedAt: now,
        team: true
      }
    ]
  })
  s.messages[groupId] = []

  // 原会话整体挂成第一个团队：历史 / 成员班子 / 原目录都留着；只加 parentId 与分支 / 工作副本
  row.parentId = groupId
  row.branch = branch
  row.focusRoot = path

  s.persist()
  s.publish()
  return { ok: true }
}

/**
 * 加入团队（`chat:add-team`）：新建团队会话，或把一条已有会话拉进来。
 * 判定顺序照 `team-worktree.ts` 的 `joinTeam`：群存在 → 拉已有会话幂等 → 名字合法 → 重名 → 拉入校验 → 上限 → 建成。
 *
 * 重名的两种情形**分开**（与主进程一致）：
 *  · 新建团队撞上群里已有的同名团队 → 幂等，回原来那条（`already: true`，不建第二份工作副本）；
 *  · 拉已有会话撞上群里另一条团队名 → 失败，原样回「群里已有叫「X」的团队了，换个名字。」。
 * 失败时**不留半成品**（真机是回滚，这里先校验完再改，效果相同）。
 */
export function addTeamMock(s: ChatMockState, req: Record<string, unknown>): ChatAddTeamResult {
  const main = findRow(s, String(req?.sessionId ?? ''))
  if (!main) return { ok: false, message: '会话不存在。' }
  if (main.group !== true) return { ok: false, message: '只有团队群才能加入团队。' }
  const pullId = typeof req?.memberSessionId === 'string' ? req.memberSessionId : ''
  const members = ((main.members as Array<Record<string, unknown>> | undefined) ?? []).filter(isTeamMember)

  // 拉已有会话：同一条会话已经在群里 → 幂等，回原来那条（不再建第二份工作副本）。
  if (pullId) {
    const same = members.find((m) => m.sessionId === pullId)
    if (same) return alreadyResult(s, same)
  }

  const name =
    String(req?.name ?? '')
      .trim() || (pullId ? String(findRow(s, pullId)?.title ?? '').trim() : '')
  if (!name) return { ok: false, message: '缺少团队名（最多 16 个字，如「前端」）。' }
  if (name.length > TEAM_NAME_MAX || /[\s@]/.test(name))
    return { ok: false, message: '团队名最多 16 个字，不含空格和 @，如「前端」。' }

  // 同名（不区分大小写）已在群里：新建 → 幂等复用；拉已有会话 → 是另一个团队，不能顶它的名字。
  const dup = members.find((m) => String(m.name ?? '').toLowerCase() === name.toLowerCase())
  if (dup) {
    if (pullId) return { ok: false, message: `群里已有叫「${name}」的团队了，换个名字。` }
    return alreadyResult(s, dup)
  }

  const baseRepo = String(main.baseRepo ?? '').trim()
  let prior: Record<string, unknown> | undefined
  if (pullId) {
    prior = findRow(s, pullId)
    if (!prior) return { ok: false, message: '要拉进来的会话不存在。' }
    if (prior.group === true) return { ok: false, message: '团队群不能再作为团队拉进另一个群。' }
    if (prior.parentId && prior.parentId !== main.id)
      return { ok: false, message: '那条会话已经是另一个对话的成员了，不能再拉进群。' }
  }

  // 成员上限（与主进程 `addTeamMember` 同一判）：满了就停，不建半成品。
  // #223 群自己的「团队数上限」（默认 3）是渲染层判满用的，主进程口径仍是 MAX_MEMBERS 兜底——这里照主进程。
  if (members.length >= MAX_MEMBERS)
    return { ok: false, message: `成员已满 ${MAX_MEMBERS} 个，请先请用户在成员卡片里移除一个。` }

  const branch = uniqueBranch(s, name)
  const dir = branch.slice('team/'.length)
  const path = `${worktreeBaseOf(baseRepo || 'E:\\deva')}\\${dir}`
  const now = s.now()
  const sessionId = prior ? String(prior.id) : s.nextId('mem_mock')
  if (prior) {
    prior.parentId = main.id
    prior.focusRoot = path
    prior.branch = branch
    prior.updatedAt = now
  } else {
    s.sessions.push({
      id: sessionId,
      title: name,
      createdAt: now,
      updatedAt: now,
      personaId: req?.personaId ?? 'general',
      focusRoot: path,
      branch,
      model: '',
      effort: 'default',
      archived: false,
      parentId: main.id
    })
    s.messages[sessionId] = []
  }
  const ref: Record<string, unknown> = {
    sessionId,
    name,
    origin: 'created',
    personaId: prior?.personaId ?? 'general',
    root: path,
    duty: String(req?.duty ?? '').trim(),
    addedAt: now,
    team: true
  }
  main.members = [...((main.members as Array<Record<string, unknown>> | undefined) ?? []), ref]
  main.updatedAt = now
  s.persist()
  s.publish()
  return { ok: true, memberId: sessionId, name, branch, path }
}

/**
 * 改团队名（`chat:rename-team` 的预览实现）。
 *
 * 只改成员台账上的 `name` 与那条团队会话的 `title`；**分支名与工作副本目录不跟着改**
 * （分支 `team/<slug>` 已经建出来了，改团队名不该动 git 里已有的分支）。
 * 重名（大小写不敏感，排除自己）拒绝，原样回主进程那句「群里已有叫「X」的团队了，换个名字。」。
 */
export function renameTeamMock(s: ChatMockState, req: Record<string, unknown>): ChatRenameTeamResult {
  const main = findRow(s, String(req?.sessionId ?? ''))
  if (!main) return { ok: false, message: '会话不存在。' }
  if (main.group !== true) return { ok: false, message: '只有团队群才能改团队名。' }
  const members = ((main.members as Array<Record<string, unknown>> | undefined) ?? []).filter(isTeamMember)
  const mid = String(req?.memberSessionId ?? '')
  const target = members.find((m) => m.sessionId === mid)
  if (!target) return { ok: false, message: '这个团队不在群里。' }

  const name = String(req?.name ?? '').trim()
  if (!name) return { ok: false, message: '缺少团队名（最多 16 个字，如「前端」）。' }
  if (name.length > TEAM_NAME_MAX || /[\s@]/.test(name))
    return { ok: false, message: '团队名最多 16 个字，不含空格和 @，如「前端」。' }
  const dup = members.find(
    (m) => m.sessionId !== mid && String(m.name ?? '').toLowerCase() === name.toLowerCase()
  )
  if (dup) return { ok: false, message: `群里已有叫「${name}」的团队了，换个名字。` }

  target.name = name
  const sub = findRow(s, mid)
  if (sub) {
    sub.title = name
    sub.updatedAt = s.now()
  }
  main.updatedAt = s.now()
  s.persist()
  s.publish()
  return { ok: true, name }
}

/**
 * 群分发（`chat:group-dispatch`）的预览兜底：渲染层目前不调用它（判定在主进程的对话循环里）。
 * 显式给一份「不建卡、只回一句」的结果，免得不小心调到时兜底 Proxy 返回 `null` 被读字段炸掉。
 */
export function groupDispatchMock(s: ChatMockState, req: Record<string, unknown>): ChatGroupDispatchResult {
  const main = findRow(s, String(req?.sessionId ?? ''))
  const members = ((main?.members as Array<Record<string, unknown>> | undefined) ?? []).filter(isTeamMember)
  if (!members.length)
    return { route: 'chat', card: null, note: '这个团队群还没有团队：先点「加入团队」加入一个团队，再说话。' }
  return { route: 'chat', card: null, note: '' }
}

/**
 * 停掉一个团队（`chat:stop-member` 的预览实现）。
 *
 * 契约（与主进程对齐）：`(sessionId, memberSessionId)` → `{ ok, turnAborted, tasks }`，
 * `tasks` 是停完后**回读**的后台任务状态 `{ total, stopped, remaining }`。
 * 停止 ≠ 移除：不改 `removed`，团队留在群里。
 *
 * 预览里没有真实回合 / 后台任务：用 `teamTasks`（`__previewTeamTasks` 摆好的数）当回读结果，
 * 并发一条 `done` 把该会话的流式态清掉（界面随之从「工作中」回到「空闲」）。
 */
export function stopMemberMock(
  s: ChatMockState,
  sessionId: string,
  memberSessionId: string
): ChatStopMemberResult {
  const main = findRow(s, sessionId)
  const members = ((main?.members as Array<Record<string, unknown>> | undefined) ?? []).filter(isTeamMember)
  const hit = members.find((m) => m.sessionId === memberSessionId)
  if (!main || !hit) return { ok: false, turnAborted: false, tasks: { total: 0, stopped: 0, remaining: 0 } }
  const before = s.teamTasks?.[memberSessionId] ?? { total: 0, stopped: 0, remaining: 0 }
  const stopped = before.remaining
  if (s.teamTasks) s.teamTasks[memberSessionId] = { total: before.total, stopped: before.stopped + stopped, remaining: 0 }
  s.emit({ sessionId: memberSessionId, event: { type: 'done', stopReason: 'aborted', durationMs: 0 } })
  s.persist()
  s.publish()
  return { ok: true, turnAborted: true, tasks: { total: before.total, stopped, remaining: 0 } }
}

/**
 * 改群管理角色（`chat:set-group-persona` 的预览实现）。
 * 只改群会话的 `personaId`（主智能体的设定来源）。
 */
export function setGroupPersonaMock(s: ChatMockState, req: Record<string, unknown>): ChatSetGroupPersonaResult {
  const row = findRow(s, String(req?.sessionId ?? ''))
  if (!row || row.group !== true) return { ok: false, message: '只有团队群才能换群管理角色。' }
  const personaId = String(req?.personaId ?? '').trim()
  if (!personaId) return { ok: false, message: '请选择一个群管理角色。' }
  row.personaId = personaId
  row.updatedAt = s.now()
  s.persist()
  s.publish()
  return { ok: true, personaId }
}

/**
 * #223 改「团队数上限」（`chat:set-group-team-limit` 的预览实现）。
 * 只改群会话自己的 `teamLimit`（1..MAX_MEMBERS）；存回 mock 后广播，群设置里再打开看到的就是新值。
 */
export function setGroupTeamLimitMock(
  s: ChatMockState,
  req: Record<string, unknown>
): ChatSetGroupTeamLimitResult {
  const row = findRow(s, String(req?.sessionId ?? ''))
  if (!row || row.group !== true) return { ok: false, message: '只有团队群才能设置团队数上限。' }
  const n = Number(req?.teamLimit)
  if (!Number.isFinite(n) || Math.floor(n) !== n || n < 1 || n > MAX_MEMBERS)
    return { ok: false, message: `团队数上限要填 1 到 ${MAX_MEMBERS} 之间的整数。` }
  row.teamLimit = n
  row.updatedAt = s.now()
  s.persist()
  s.publish()
  return { ok: true }
}

/**
 * 发一句（`chat:send`）：把用户消息与回复写进 mock 消息，按流事件演一遍。
 *
 * 返回 `turnId` 时流事件还没开始推（延迟 40ms 返回 + 200ms 后推首帧），避免「`done` 先于 send 返回」
 * 导致界面把刚发出的消息又按主进程重载冲掉。
 */
export function sendMock(
  s: ChatMockState,
  req: Record<string, unknown>
): { turnId: string; at: number } {
  const sid = String(req?.sessionId ?? '')
  const text = String(req?.text ?? '')
  const row = findRow(s, sid)
  const now = s.now()
  const isGroup = row?.group === true
  const members = ((row?.members as Array<Record<string, unknown>> | undefined) ?? []).filter(isTeamMember)
  const reply = !text.trim()
    ? '（预览）收到一条空消息。'
    : isGroup && members.length === 0
      ? '这个团队群还没有团队：先点「加入团队」加入一个团队，再说话。'
      : isGroup
        ? `收到。预览模式不调用模型，这条回复是假数据；「${members[0]?.name ?? ''}」等 ${members.length} 位团队会在真机上接到这件事。`
        : '收到。预览模式不调用模型，这条回复是假数据。'
  const list = (s.messages[sid] ??= [])
  list.push({ role: 'user', text, attachments: [] })
  list.push({ role: 'assistant', blocks: [{ kind: 'text', text: reply }], durationMs: 1200 })
  if (row) {
    if (!String(row.title ?? '').trim()) row.title = text.trim().slice(0, 24) || '新对话'
    row.updatedAt = now
  }
  s.persist()
  s.publish()
  const turnId = s.nextId('turn_mock')
  const cut = Math.max(1, Math.floor(reply.length / 2))
  window.setTimeout(() => {
    s.emit({ sessionId: sid, event: { type: 'turn_start', user: { text, attachments: [] } } })
    s.emit({ sessionId: sid, event: { type: 'text_delta', text: reply.slice(0, cut) } })
    window.setTimeout(() => {
      s.emit({ sessionId: sid, event: { type: 'text_delta', text: reply.slice(cut) } })
      window.setTimeout(() => {
        s.emit({ sessionId: sid, event: { type: 'done', stopReason: 'end_turn', durationMs: 1200 } })
      }, 120)
    }, 120)
  }, 200)
  return { turnId, at: now }
}

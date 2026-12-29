/**
 * 团队群（`#154`）主进程落点：加入团队即开工作副本（worktree）、转为团队群、群分发建草稿卡。
 *
 * 方案全文：`notes/proposed/2026-12-24-group-chat-team-worktree.md`（用户 2026-12-24 / 25 / 27 拍板）。
 *
 * ## 为什么单独一个文件
 *
 * `chat-members.ts` 已经 1800+ 行进文件大小门；群聊这层又只被 `chat.ts` 与 IPC 用，
 * 不进 `chat-members` 就不会让那个文件再长。依赖方向单向：本文件 → `chat-members` / `chat-store` /
 * `worktree/*` / `board-*`，它们都不反向 import 本文件（否则成环）。
 *
 * ## 三个不变量（改之前先看）
 *
 * 1. **入群 = 开工作副本**：`joinTeam` 建完成员立刻建 worktree（从 `baseRepo` 的 `dev` HEAD 切
 *    `team/<slug>`），**失败回滚成员创建**——绝不留下「没有目录的团队」。
 * 2. **一团队一 worktree，同一个 worktree 不归两个会话**：建之前按 worktree 路径精确比对
 *    `listSessions()` 的 `focusRoot`（不用 `checkWorkspaceFree`，它对同树会话免穿透会放行）。
 * 3. **删团队 / 删群都保留 worktree**（用户 2026-12-24 拍板）：这里只负责摘成员记录，
 *    清目录与分支是 `worktree:remove` 的事，且它默认也保留分支。
 */
import { runGitRawSync } from './git'
import { publishSessionsChanged } from './chat-bus'
import { genId, personaName } from './chat-state'
import {
  deleteSession as deleteStoredSession,
  ensureSession,
  getSession,
  listSessions,
  save as saveProject
} from './chat-store'
import { addTeamMember } from './chat-members'
import { isEn } from '../locale'
import { activeMembers, type MemberRef } from './members'
import { TEAM_NAME_MAX, teamGroupTitleOf, teamNameOf, teamNameProblem } from '../../shared/team-name'
import { CHAT_GROUP_ROUTES } from '../../shared/chat-protocol'
import type { ChatGroupRoute, ChatSetGroupResult } from '../../shared/chat-protocol'
import type { ToolSpec } from '../providers/types'
import { compareKeyOfPath, slugifyBranch } from './worktree/paths'
import { createWorktree, precheck } from './worktree/create'
import { getRecord } from './worktree/store'
import { findDuplicateCard } from './board-dup'
import { createCard } from './board-card'
import { projectOfFocusRoot } from './board-project'

/** 团队名长度上限 / 最小长度：唯一来源是 `shared/team-name.ts`（主进程、渲染层、dev-mock 共用一份）。 */
export { TEAM_NAME_MAX, TEAM_NAME_MIN } from '../../shared/team-name'

// ── 文案（主进程按界面语言出；界面自己的 i18n 词条见渲染层） ────────────────

/** 空群（一个团队都没有）时给用户 / 模型的那句话。E2 断的就是它。 */
export function emptyGroupNotice(): string {
  return isEn()
    ? 'This team group has no team yet: click “Join team” to add one, then speak again.'
    : '这个团队群还没有团队：先点「加入团队」加入一个团队，再说话。'
}

/**
 * 把 `precheck` / `createWorktree` 的失败原因翻译成**不含 worktree 术语**的普通文案
 * （方案「失效模式」：给「为团队准备工作副本失败」这类普通文案，不甩 worktree 术语）。
 *
 * 不能直接用 `precheck` 的 `message`：那里面有「工作区」「worktree 根目录」这类内部词。
 */
function plainCreateFail(reason: string): string {
  const en = isEn()
  switch (reason) {
    case 'not-a-repo':
      return en
        ? 'This project is not a git repository, so no branch can be opened for the team.'
        : '这个项目不是 git 仓库，无法为团队开独立分支。'
    case 'no-git':
      return en ? 'git was not found, so no branch can be opened for the team.' : '找不到 git，无法为团队开独立分支。'
    case 'bad-base':
      return en
        ? 'The project has no `dev` branch: prepare one before adding a team.'
        : '项目里没有 dev 分支：先在项目里准备好 dev 分支，再加入团队。'
    case 'bad-branch':
      return en ? 'The team branch name is invalid: rename the team and retry.' : '团队分支名不合法：换个团队名再试。'
    case 'path-outside-root':
      return en
        ? 'Failed to prepare the working copy for the team: the target location is outside the allowed directory.'
        : '为团队准备工作副本失败：目标位置不在允许的目录内（可在「设置 › 工作区」里调整）。'
    default:
      return en
        ? `Failed to prepare the working copy for the team (${reason}). Please retry.`
        : `为团队准备工作副本失败（${reason}），请稍后重试。`
  }
}

// ── 兼容判断（#154 的字段口径） ────────────────────────────────────────────

/** 这条会话是团队群（群管理）。 */
function isGroup(s: { group?: boolean } | undefined): boolean {
  return s?.group === true
}

/** 群里的「团队」（带自己工作副本的那些成员）；会话内成员不算。 */
export function teamsOf(main: { members?: MemberRef[] } | undefined): MemberRef[] {
  return activeMembers(main?.members).filter((m) => m.team === true)
}

// ── 回灌相关的仓库校验 ─────────────────────────────────────────────────────

/**
 * 校验 `baseRepo` 能作为团队分支的起点（git 仓库 + 有 `dev` 分支）。
 *
 * 为什么两样都先查：团队分支从 `dev` HEAD 切（方案「分支模型」），`dev` 不存在时**必须报错、
 * 不静默退回 HEAD**（F5）——退回 HEAD 会让团队在一条与 `dev` 无关的分支上干活，回灌与合并全乱。
 */
export function checkBaseRepo(baseRepo: string): { ok: true } | { ok: false; message: string } {
  const top = runGitRawSync(baseRepo, ['rev-parse', '--show-toplevel'], 5000)
  if (top.code !== 0 || !top.stdout.trim())
    return {
      ok: false,
      message: isEn()
        ? 'This directory is not a git repository: a team group needs a git project (team branches start from `dev`).'
        : '这个目录不是 git 仓库：团队群需要一个 git 项目（团队分支从 dev 切出）。'
    }
  const dev = runGitRawSync(baseRepo, ['rev-parse', '--verify', '--quiet', 'refs/heads/dev'], 5000)
  if (dev.code !== 0)
    return {
      ok: false,
      message: isEn()
        ? 'The project has no `dev` branch: prepare one before adding a team.'
        : '项目里没有 dev 分支：先在项目里准备好 dev 分支，再加入团队。'
    }
  return { ok: true }
}

// ── 转为团队群（含取消） ───────────────────────────────────────────────────

/**
 * 「转为团队群」（`chat:set-group`）—— 新模型（2026-12-27 拍板，界面 `store/chat.tsx` 的 `convertToGroup`
 * 与 dev-mock 已是同一套）：
 *
 *   · **新建一条群会话**（`group: true`、`baseRepo`、不绑工作目录 `focusRoot: null`），标题
 *     `<原会话标题> 的团队群`，主智能体角色沿用原会话的 `personaId`；
 *   · **原会话整体**成为它的第一个团队：`parentId` 指到新群、台账里记一条 `team: true`，历史、
 *     原有成员班子、它们各自的目录原样保留；另按不变量给它开 `team/<slug>` 工作副本
 *     （`focusRoot` 指到新 worktree，原目录就此让出）；
 *   · 不给原会话打 `group` 标记——一般会话都有一套成员班子 / 历史 / 目录，打成群等于把它废掉。
 *
 * 校验一律在改任何字段之前做完（X4：不留半成品）：非 git 项目 / 没有 dev 分支直接拒，一条会话都不新建。
 * 建工作副本失败同样回滚（X1 同类）：新建的群会话删掉、原会话回到转之前的样子，可重试。
 *
 * 返回新群会话的 id（`groupId`），渲染层据此切过去；已是团队群时只更新仓库、不重复建群（幂等）。
 */
export async function setSessionGroup(
  sessionId: string,
  group: boolean,
  baseRepo?: string
): Promise<ChatSetGroupResult> {
  const en = isEn()
  const s = getSession(sessionId)
  if (!s) return { ok: false, message: en ? 'Conversation not found.' : '会话不存在。' }
  if (s.parentId)
    return {
      ok: false,
      message: en
        ? 'A member conversation cannot become a team group.'
        : '成员会话不能转为团队群：它自己就是被派单的一方。'
    }
  if (!group) {
    // 取消群标记：回到普通会话。已建的团队 worktree 与团队会话都保留（同「删群保留」口径）。
    s.group = undefined
    s.baseRepo = undefined
    saveProject(sessionId)
    publishSessionsChanged()
    return { ok: true, groupId: sessionId }
  }
  const repo = (baseRepo ?? '').trim()
  if (!repo)
    return {
      ok: false,
      message: en
        ? 'Pick a project repository for the team group (team branches start from its `dev`).'
        : '请为团队群选一个项目仓库：团队分支从它的 dev 分支切出。'
    }
  const chk = checkBaseRepo(repo)
  if (!chk.ok) return chk
  // 已经是团队群（重复点 / 从别处再设一次）：只更新仓库，不重复建群
  if (s.group === true) {
    s.baseRepo = repo
    saveProject(sessionId)
    publishSessionsChanged()
    return { ok: true, groupId: sessionId }
  }

  const origTitle = (s.title ?? '').trim()
  const teamName = teamNameOf(origTitle)
  const groupId = genId('sess')

  /*
   * 1. 新建群会话（群管理）：不挂工作目录（群自己不干活，团队各有自己的 worktree），
   *    主智能体角色 / 模型沿用原会话的。
   */
  const g = ensureSession(groupId, {
    personaId: s.personaId,
    focusRoot: null,
    model: s.model,
    effort: s.effort
  })
  g.title = teamGroupTitleOf(origTitle)
  g.group = true
  g.baseRepo = repo
  saveProject(groupId)

  /** 失败回滚：新建的群会话删掉、原会话的 parentId 清掉——回到转之前，可重试。 */
  const undo = (message: string): ChatSetGroupResult => {
    s.parentId = undefined
    saveProject(sessionId)
    deleteStoredSession(groupId)
    publishSessionsChanged()
    return { ok: false, message }
  }

  // 2. 原会话整体挂成新群的第一个团队（台账 + parentId，走 joinTeam 同一条 `addTeamMember`）
  const added = addTeamMember(g, { name: teamName, duty: '', sessionId })
  if (typeof added === 'string') return undo(added)

  // 3. 按不变量给它开 team/<slug> 工作副本（从 baseRepo 的 dev HEAD 切）
  const made = await createTeamWorktree(repo, teamName, `team/${slugOfTeam(teamName)}`)
  if (!made.ok) return undo(made.message)

  // 4. 团队会话绑到自己的工作副本上（此后它的工具都跑在这个目录里）
  s.focusRoot = made.path
  saveProject(sessionId)
  added.ref.root = made.path
  saveProject(groupId)
  publishSessionsChanged()
  return { ok: true, groupId }
}

/**
 * 团队名的校验：不合规回一句给用户看的原因，合规回 null。
 *
 * 判定规则只有一份（`shared/team-name.ts` 的 `teamNameProblem`：缺名 / 超 `TEAM_NAME_MAX` /
 * 含空白或 `@`），界面 `renderer/src/redesign/group-name.ts` 用的也是它；这里是权威判定：
 * `chat:add-team` / `chat:rename-team` 都过它。最小长度 `TEAM_NAME_MIN` 只在缺名时拒（1 个字也放行）。
 */
export function teamNameError(raw: string): string | null {
  const problem = teamNameProblem(raw)
  if (!problem) return null
  const en = isEn()
  if (problem === 'empty')
    return en ? `Missing team name (up to ${TEAM_NAME_MAX} characters, e.g. "Frontend").` : `缺少团队名（最多 ${TEAM_NAME_MAX} 个字，如「前端」）。`
  return en
    ? `Team names can be up to ${TEAM_NAME_MAX} characters, without spaces or @ (e.g. "Frontend").`
    : `团队名最多 ${TEAM_NAME_MAX} 个字，不含空格和 @，如「前端」。`
}

// ── 加入团队（入群即开工作副本） ────────────────────────────────────────────

export type JoinTeamResult =
  | { ok: true; member: MemberRef; branch: string; path: string; already?: boolean }
  | { ok: false; message: string }

/**
 * 这个目录已经被别的会话占着吗（精确比对 `focusRoot`，排除给定会话）。
 *
 * **不复用 `checkWorkspaceFree`**：它对「同一棵协作树」的会话免穿透（成员与主对话同树是正常用法），
 * 于是同群第二个团队指向同一个 worktree 时会被放行（C3）。这里要的就是「一个 worktree 只归一个会话」。
 */
function occupiedByOther(path: string, exceptIds: string[]): string | null {
  const key = compareKeyOfPath(path)
  for (const s of listSessions()) {
    if (exceptIds.includes(s.id)) continue
    if (!s.focusRoot) continue
    try {
      if (compareKeyOfPath(s.focusRoot) === key) return s.title || s.id
    } catch {
      /* 路径归一化失败（坏数据）：不算占用，交给后续步骤 */
    }
  }
  return null
}

/** 给一个团队名找一条没被占的 `team/<slug>` 分支并建出工作副本。 */
async function createTeamWorktree(
  baseRepo: string,
  teamName: string,
  branchHint: string
): Promise<{ ok: true; path: string; branch: string } | { ok: false; message: string }> {
  let branch = branchHint
  /*
   * 分支撞名重试：`slugifyBranch` 对纯中文团队名会退化成 `worktree`（`shared/worktree-slug.ts` 第 6 步），
   * 于是第二个中文团队会撞上同一分支。用 `precheck` 给的后缀建议（`-2` / `-3`…）自动让开，
   * 不让两个团队共用一条分支（方案「实施细节拍板」）。
   */
  for (let i = 0; i < 5; i++) {
    const pre = await precheck({ repoRoot: baseRepo, baseRef: 'dev', branch, confirmedDirty: true })
    if (!pre.ok) {
      if (pre.reason === 'branch-exists' && pre.suggestion) {
        branch = pre.suggestion
        continue
      }
      return { ok: false, message: plainCreateFail(pre.reason) }
    }
    const made = await createWorktree({
      repoRoot: baseRepo,
      baseRef: 'dev',
      branch,
      path: pre.path,
      /*
       * 主检出脏改动不拦：团队分支是从 `dev` 这个**提交**切的，与主检出的工作区无关，
       * 这里没有用户可点确认（全程零感知）。不传它，`createWorktree` 会回 `needs-confirm` 直接失败。
       */
      confirmedDirty: true
    })
    if (!made.ok) return { ok: false, message: plainCreateFail(made.reason) }
    return { ok: true, path: made.record.path, branch: made.record.branch }
  }
  return {
    ok: false,
    message: isEn()
      ? `Branch names kept colliding for team "team ${teamName}": rename the team and retry.`
      : `团队「${teamName}」的分支名反复撞名，无法开工：换个团队名再试。`
  }
}

/**
 * 「＋加入团队」（`chat:add-team`）：把一个新团队加进群，**入群即开工作副本**。
 *
 * 两条路：
 *  - 新建团队（不给 `memberSessionId`）：建一个成员会话当团队；
 *  - 拉已有会话（给 `memberSessionId`）：那条会话 `parentId` 改为群 id、挂上工作副本，历史保留、id 不变。
 *    （它原来的工作目录会被换成新的 worktree —— 界面负责在调用前提示用户。）
 *
 * 幂等（D2）：同名团队 / 同一条会话已在群里 → 直接返回它，**不再建第二份 worktree**。
 * 失败回滚（X1）：建工作副本失败 → 把这一步建的成员记录与会话撤掉，群回到操作前的样子，可重试。
 */
export async function joinTeam(
  mainId: string,
  opts: { name?: string; duty?: string; memberSessionId?: string }
): Promise<JoinTeamResult> {
  const en = isEn()
  const main = getSession(mainId)
  if (!main) return { ok: false, message: en ? 'Conversation not found.' : '会话不存在。' }
  if (!isGroup(main))
    return {
      ok: false,
      message: en
        ? 'This conversation is not a team group: convert it to a team group first.'
        : '这条会话不是团队群：先把会话转为团队群，再加入团队。'
    }
  const baseRepo = (main.baseRepo ?? '').trim()
  if (!baseRepo)
    return {
      ok: false,
      message: en
        ? 'This team group has no project repository: pick one before adding a team.'
        : '这个团队群还没有选项目仓库：先给团队群选一个项目，再加入团队。'
    }

  const pullId = (opts.memberSessionId ?? '').trim()
  // 拉已有会话时团队名按会话标题取（用户可在成员卡片里改）
  const name = (opts.name ?? '').trim() || (pullId ? (getSession(pullId)?.title ?? '').trim() : '')
  const nameErr = teamNameError(name)
  if (nameErr) return { ok: false, message: nameErr }

  // ── 幂等（D2）：同一个团队已经在群里 → 直接返回它，不再建第二份工作副本 ──
  const exist = main.members?.find(
    (m) => !m.removed && (pullId ? m.sessionId === pullId : m.name.toLowerCase() === name.toLowerCase())
  )
  if (exist) {
    const sub = getSession(exist.sessionId)
    const rec = sub?.focusRoot ? getRecord(sub.focusRoot) : null
    return {
      ok: true,
      member: exist,
      branch: rec?.branch ?? '',
      path: rec?.path ?? sub?.focusRoot ?? '',
      already: true
    }
  }

  const chk = checkBaseRepo(baseRepo)
  if (!chk.ok) return { ok: false, message: chk.message }

  // 拉已有会话时先看它原来挂着什么：已经是别处的工作副本，就不能再占一份（C3）。
  if (pullId) {
    const prior = getSession(pullId)
    if (!prior) return { ok: false, message: en ? 'The conversation to pull in does not exist.' : '要拉进来的会话不存在。' }
    if (prior.group === true)
      return {
        ok: false,
        message: en ? 'A team group cannot be pulled into another group as a team.' : '团队群不能再作为团队拉进另一个群。'
      }
    if (prior.parentId && prior.parentId !== mainId)
      return {
        ok: false,
        message: en
          ? 'That conversation is already a member of another conversation and cannot join this group.'
          : '那条会话已经是另一个对话的成员了，不能再拉进群。'
      }
    if (prior.focusRoot) {
      const holder = occupiedByOther(prior.focusRoot, [pullId, mainId])
      if (holder)
        return {
          ok: false,
          message: en
            ? `That conversation's working directory is already used by another conversation (${holder}).`
            : `那条会话的工作目录已被另一个会话（${holder}）占用，不能重复拉进群。`
        }
    }
  }

  // 1. 成员台账 + 团队会话（建不出来就直接返回，还没有副作用要回滚）
  const added = addTeamMember(main, {
    name,
    duty: (opts.duty ?? '').trim(),
    ...(pullId ? { sessionId: pullId } : {})
  })
  if (typeof added === 'string') return { ok: false, message: added }
  const ref = added.ref

  // 2. 建工作副本：从 baseRepo 的 dev HEAD 切 team/<slug>
  const hint = `team/${slugOfTeam(name)}`
  const made = await createTeamWorktree(baseRepo, name, hint)
  if (!made.ok) {
    // 失败回滚（X1）：成员记录与这一步新建的会话都不留痕，群回到操作前，可重试（X3）
    rollbackTeamJoin(main, ref, added.created)
    return { ok: false, message: made.message }
  }

  // 3. 把团队会话绑到它自己的工作副本上（此后它的工具都跑在这个目录里）
  const sub = getSession(ref.sessionId)
  if (!sub) {
    // 用 added.created 而非硬编码 true：拉已有会话进群时这里不该删任何文件（那条会话本就不是这一步建的）
    rollbackTeamJoin(main, ref, added.created)
    return { ok: false, message: en ? 'The team conversation is missing after join.' : '加入团队时团队会话丢失，请重试。' }
  }
  sub.focusRoot = made.path
  saveProject(sub.id)
  ref.root = made.path
  saveProject(main.id)
  publishSessionsChanged()
  return { ok: true, member: ref, branch: made.branch, path: made.path }
}

/**
 * 团队名的分支 slug。**必须走 `slugifyBranch`**（唯一实现在 `shared/worktree-slug.ts`，
 * `worktree/paths.ts` 转导出同一个函数），
 * 这里只加 `team/` 前缀；纯中文名会退化成 `worktree`，由 `precheck` 的后缀建议兜（见 `createTeamWorktree`）。
 */
function slugOfTeam(teamName: string): string {
  return slugifyBranch(teamName)
}

/** 失败回滚：摘掉成员记录，撤掉这一步新建的会话（拉进来的已有会话只摘记录、清 parentId）。 */
function rollbackTeamJoin(
  main: { id: string; members?: MemberRef[] },
  ref: MemberRef,
  createdSession: boolean
): void {
  main.members = (main.members ?? []).filter((m) => m.sessionId !== ref.sessionId)
  saveProject(main.id)
  const sub = getSession(ref.sessionId)
  if (!sub) {
    publishSessionsChanged()
    return
  }
  if (createdSession) {
    // 真的删掉这条刚建的会话文件（与 deleteSessionAll 同一个删除口径：会话文件从 chats/ 里去掉）
    deleteStoredSession(sub.id)
  } else if (sub.parentId === main.id) {
    sub.parentId = undefined
    saveProject(sub.id)
  }
  publishSessionsChanged()
}

// ── 群分发（五选一 + 会动代码即建草稿卡 + 同句重发判追加） ──────────────────

/** 群分发的五个去向（方案「主流程」第 2 条）：唯一来源是 `shared/chat-protocol.ts` 的 `CHAT_GROUP_ROUTES`。 */
export type GroupRoute = ChatGroupRoute

export interface GroupDispatchResult {
  /** 判定成立（false = 被拒或出错：`note` 写原因，`group_dispatch` 工具据此回 `isError`）。 */
  ok: boolean
  route: GroupRoute
  /** 新建或判重命中的那张卡；纯聊天 / 讨论 / 判不准时是 null。 */
  card: { id: string; seq: number; draft: boolean; duplicated: boolean } | null
  /** 给模型 / 界面的一句话说明（中文，面向上层逻辑，不进用户界面文案表）。 */
  note: string
}

/**
 * 群分发的一句判定落点（`group:dispatch` 的可测入口）：
 * 拿到群管理这一轮的判定（五选一）后，**该不该建卡、建哪张、还是追加**全在这里定。
 *
 * 判定线（用户 2026-12-24 拍板）：**只要会动代码 / 产出交付物就必须在看板有记录**，所以
 *   · `new-task` → 建**草稿卡**（D4：先问用户 → 草稿 → 用户确认；绝不静默建正式卡，F3）；
 *   · 同一句话重发 → `findDuplicateCard` 命中 → **按「追加」处理、卡数不变**（D1）；
 *   · `chat` / `discuss` / `ask` → **不建卡**（W4：纯讨论不建卡）；
 *   · 空群（没有团队）→ 回 `emptyGroupNotice()`，不派单、不建卡（E2）。
 */
export function planGroupDispatch(input: {
  sessionId: string
  route: GroupRoute
  /**
   * 要派的团队名（可选；`group_dispatch` 工具传的就是它）。给了就必须是群里的**团队**：
   * 群里没有它、或者它只是会话内成员（没有 `team` 标记）→ 不派、不建卡，回一句原因（M2）。
   */
  team?: string
  /** 用户这句话（建卡标题 / 判重用）。 */
  text?: string
  /** 显式卡标题；省略用 `text`。 */
  title?: string
}): GroupDispatchResult {
  const main = getSession(input.sessionId)
  const route = input.route
  if (!main) return { ok: false, route, card: null, note: isEn() ? 'Conversation not found.' : '会话不存在。' }
  if (!isGroup(main))
    return {
      ok: false,
      route,
      card: null,
      note: isEn() ? 'Not a team group.' : '这条会话不是团队群，不按群分发处理。'
    }

  // 空群：先有团队才谈得上分发（E2）
  if (teamsOf(main).length === 0) return { ok: false, route: 'chat', card: null, note: emptyGroupNotice() }

  /*
   * 指定了团队：**只认群里的团队**（带 `team: true` 的那些）。
   * 原会话带进来的会话内成员不是团队（它们没有自己的工作副本、不接群分发的单），
   * 派到它们头上会被界面当成「群里有这个团队」而实际派不动 —— 所以在这里就拒（M2）。
   */
  const teamName = (input.team ?? '').trim()
  if (teamName) {
    const teams = teamsOf(main)
    if (!teams.some((t) => t.name === teamName)) {
      const inner = activeMembers(main.members).find((m) => m.name === teamName)
      return {
        ok: false,
        route,
        card: null,
        note: inner
          ? isEn()
            ? `"${teamName}" is a member of this conversation, not a team of the group: group dispatch only goes to teams.`
            : `「${teamName}」是会话内成员，不是群里的团队：群分发只派给团队（带自己工作副本的那些），不派给会话内成员。`
          : isEn()
            ? `No team called "${teamName}" in this group: the teams are ${teams.map((t) => `"${t.name}"`).join(', ')}.`
            : `群里没有叫「${teamName}」的团队：现有团队是 ${teams.map((t) => `「${t.name}」`).join('、')}。要加团队请让用户点「加入团队」。`
      }
    }
  }

  if (route !== 'new-task' && route !== 'append') return { ok: true, route, card: null, note: '' }

  const title = (input.title ?? input.text ?? '').trim()
  if (!title)
    return {
      ok: false,
      route,
      card: null,
      note: isEn() ? 'Missing task description.' : '缺少任务描述：建卡要有一个能读懂任务的一句话标题。'
    }

  const projectId = projectOfFocusRoot(main.baseRepo)?.id ?? ''
  // `projectId` 传空串 = 跨项目判重（`findDuplicateCard` 只在两侧都有值时才比项目）
  const dup = findDuplicateCard({ title, kind: 'req', projectId })
  if (dup)
    return {
      ok: true,
      route: 'append',
      card: { id: dup.cardId, seq: dup.seq, draft: dup.draft, duplicated: true },
      note: `已有 #${dup.seq}「${dup.title}」是同一件事：按「追加」处理，不新建卡。`
    }
  if (route === 'append')
    return { ok: true, route, card: null, note: '这次是追加到已有任务：按团队手上的任务继续派，不新建卡。' }

  const created = createCard({
    title,
    kind: 'req',
    cardType: 'item',
    draft: true,
    creator: { id: main.personaId ?? 'agent', name: personaName(main) },
    ...(projectId ? { projectId } : {}),
    ...(input.text && input.text.trim() !== title ? { description: input.text.trim() } : {})
  })
  if (!created.ok) return { ok: false, route, card: null, note: `建卡失败：${created.message}` }
  return {
    ok: true,
    route,
    card: { id: created.card.id, seq: created.card.seq, draft: true, duplicated: false },
    note: `已建草稿卡 #${created.card.seq}「${created.card.title}」，等用户确认后才是正式卡。`
  }
}

// ── 群分发工具（`group_dispatch`，只在团队群会话提供） ─────────────────────

/** 群分发工具名（`chat-turns.ts` 按 `session.group === true` 加进工具表，`tools.ts` 的 `toolHandlers` 处理）。 */
export const GROUP_DISPATCH_TOOL = 'group_dispatch'

/**
 * 群管理（主智能体）的 `group_dispatch` 工具规格。
 *
 * 只给群管理一句话的判定入口：**该不该建卡、建哪张、派给谁**的判定全在 `planGroupDispatch` 里，
 * 这里只是把参数摆给模型。只在团队群会话（`group === true`）的交互轮提供（见 `chat-turns.ts`）。
 */
export function buildGroupDispatchTool(): ToolSpec {
  return {
    name: GROUP_DISPATCH_TOOL,
    description:
      '团队群里，对用户这句话的处置判定（五选一）：直接回答 / 叫团队发言讨论 / 新建任务（建草稿卡）/ 追加到已有任务 / 判不准要问用户。' +
      '**判定线：只要这件事会动代码、产出交付物，就必须在看板有记录**——`new-task` 会建一张**草稿卡**（用户确认后才成立，不静默建正式卡）；纯讨论、只读咨询不建卡。' +
      '同一件事已有卡（同一句重发）按「追加」处理、不新建。' +
      '`team` 填群里的团队名（会话内成员不算团队，会被拒）；`new-task` / `append` 时 `task` 必填，一句话说清要做什么（也用作草稿卡标题）。' +
      '判完自己接着做：派任务用 `member_send`（`wake` 给 `group` 或 `now`，别用 `never`）；叫团队发言讨论用 `member_send` 的发言档（`wake: never`、不传 `code_change`）。' +
      '空群（还没有团队）会回提示：请用户先点「加入团队」。',
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          enum: [...CHAT_GROUP_ROUTES],
          description:
            '这句话怎么处理：`chat` 直接回答；`discuss` 叫相关团队发言讨论；`new-task` 新建任务（建草稿卡）；`append` 追加到已有任务；`ask` 判不准、先问用户。'
        },
        team: {
          type: 'string',
          description: '要派的团队名（写群里的团队名，如「前端」）。纯聊天 / 判不准可不填。'
        },
        task: {
          type: 'string',
          description: '任务描述，一句话说清要做什么（也用作草稿卡标题）。`new-task` / `append` 必填。'
        }
      },
      required: ['route']
    }
  }
}

// ── 删群：保留团队会话与 worktree ──────────────────────────────────────────

/**
 * 删群时把团队会话「从群里摘掉」：只清 `parentId`，**会话文件与 worktree 都保留**
 * （用户 2026-12-27 拍板；原来的 `deleteSessionAll` 会把成员会话一并 purge，那会连团队会话
 * 的历史与它正在用的 worktree 关联一起销毁）。
 *
 * 返回被摘下来的会话 id（调用方负责 `saveProject` 与 `publishSessionsChanged`）。
 */
export function detachTeamSessions(main: { id: string; members?: MemberRef[] }): string[] {
  const out: string[] = []
  for (const m of main.members ?? []) {
    const sub = getSession(m.sessionId)
    if (!sub) continue
    if (sub.parentId !== main.id) continue
    sub.parentId = undefined
    saveProject(sub.id)
    out.push(sub.id)
  }
  return out
}

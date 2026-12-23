/**
 * 变更汇总（`release:summary`）的数据层（#113）：只读聚合「上次发版以来做了哪些功能、
 * 哪些是半成品、新建了哪些卡、有哪些未提交改动」。IPC `release:summary` 与 AI 工具
 * `release_summary` 共用本文件同一个 `computeReleaseSummary`，不另写一份计算。
 *
 * ## 口径（看板卡 #113 定案）
 *
 * - **仓库认定**：按看板项目的 `root` 认仓库（`worktree/paths.ts` 的归一化比较，同目录多会话并入同一份）。
 *   `root` 缺省时退到「第一个绑了目录的项目」（渲染层目前传 `undefined`）；连一个绑定项目都没有时
 *   `cardSource='none'`，只出功能线与未提交两段。
 * - **基线**：按版本序取最新 `v*` tag（`for-each-ref --sort=-v:refname`，不能按日期序），区间 `基线..HEAD`；
 *   无 tag / tag 不是 HEAD 祖先 → 退回 `main` 并 note 标注；无 tag 且无 main → 「没有发版基线」空态。
 * - **分类**：按 Conventional `type(scope)` 分组；带 `Deva-N` 的提交归到对应卡（`cardRef` 指向真实卡 id），
 *   无卡号按 `type(scope)` 归并、`cardRef=null`。
 * - **新建卡**：`card.createdAt >= baseTime`（基线 tag 提交的提交时间，毫秒），含需求 / Bug / 归类，
 *   排除回收站、`createdAt` 降序；与功能线段允许重复出现。
 * - **半成品**：6 项机械判据（卡未结项、列实现中/待澄清、验收 pending/fail、测试门未过或过期、
 *   缺留痕、有无关联提交）；判不出的 3 项不写理由。
 * - **已删卡**：提交里提到 `Deva-N` 但看板上找不到 → `cardRef` 非空、`title=''`、`cardId=''`
 *   （界面显示「#N 已不存在」且不可点，见 `ReleaseSummaryPane.tsx` 的 `cardHead`）。
 */
import { mkdirSync } from 'fs'
import { join } from 'path'
import { ipcMain } from 'electron'
import { effectiveCardType, type BoardCard, type BoardProject } from '../../shared/board-protocol'
import type {
  ReleaseCardKind,
  ReleaseCardRef,
  ReleaseCardStat,
  ReleaseCommit,
  ReleaseGroup,
  ReleaseNewCard,
  ReleaseSummary
} from '../../shared/release-summary'
import { parseCommitSubject } from '../../shared/release-summary'
import { runGitRaw, collectGitStatus } from './git'
import { allCards, DEFAULT_PROJECT_ID } from './board-store'
import { listProjects, projectOfFocusRoot } from './board-project'
import { parseCardSeqs } from './board-commit-parse'
import { missingCoreRecords } from './board-record-gaps'
import { testGateVerdict } from './board-checks'
import { writeFileAtomic } from './atomic-write'
import { getDevaHome } from './config'
import { compareKeyOfPath } from './worktree/paths'

/** 空汇总（不是 git 仓库 / 没有可用目录时给的最小壳）。 */
function emptySummary(note: string): ReleaseSummary {
  return {
    base: { kind: 'none', name: '', sha: '', at: 0 },
    head: { branch: '', sha: '' },
    ahead: 0,
    cardSource: 'none',
    note,
    groups: [],
    newCards: [],
    cards: [],
    halfDone: [],
    uncommitted: { files: 0, additions: 0, deletions: 0 }
  }
}

/** 从 git 输出取一个十进制的秒级时间戳 → 毫秒；取不到 0。 */
async function commitTimeMs(root: string, sha: string): Promise<number> {
  const r = await runGitRaw(root, ['show', '-s', '--format=%ct', sha])
  const n = Number(r.stdout.trim())
  return Number.isFinite(n) && n > 0 ? n * 1000 : 0
}

/**
 * 解析基线：按版本序取最新 `v*` tag；不是 HEAD 祖先就退回 main。返回 note 由调用方汇总。
 * `head` 为空（空仓库 / 非 git）时直接给「没有发版基线」。
 */
async function resolveBase(
  root: string,
  head: { branch: string; sha: string }
): Promise<{ base: ReleaseSummary['base']; note: string }> {
  if (!head.sha) {
    return { base: { kind: 'none', name: '', sha: '', at: 0 }, note: '没有发版基线' }
  }
  const tags = await runGitRaw(root, [
    'for-each-ref',
    '--sort=-v:refname',
    '--format=%(refname:short)',
    'refs/tags'
  ])
  const tag = tags.code === 0
    ? tags.stdout
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.startsWith('v'))
    : undefined
  if (tag) {
    const shaRes = await runGitRaw(root, ['rev-list', '-n', '1', tag])
    const tagSha = shaRes.code === 0 ? shaRes.stdout.trim() : ''
    if (tagSha) {
      const anc = await runGitRaw(root, ['merge-base', '--is-ancestor', tagSha, 'HEAD'])
      if (anc.code === 0) {
        return { base: { kind: 'tag', name: tag, sha: tagSha, at: await commitTimeMs(root, tagSha) }, note: '' }
      }
    }
  }
  /* 无 tag 或 tag 不是 HEAD 祖先 → 退回 main。 */
  const main = await runGitRaw(root, ['rev-parse', '--verify', '--quiet', 'refs/heads/main'])
  const mainSha = main.code === 0 ? main.stdout.trim() : ''
  if (mainSha) {
    return {
      base: { kind: 'main', name: 'main', sha: mainSha, at: await commitTimeMs(root, mainSha) },
      note: '没有发版 tag，基线回退到 main'
    }
  }
  return { base: { kind: 'none', name: '', sha: '', at: 0 }, note: '没有发版基线' }
}

/** 区间 HEAD 信息（空仓库 / 非 git 时为空串）。 */
async function readHead(root: string): Promise<{ branch: string; sha: string }> {
  const shaRes = await runGitRaw(root, ['rev-parse', '--verify', 'HEAD'])
  if (shaRes.code !== 0) return { branch: '', sha: '' }
  const sha = shaRes.stdout.trim()
  const brRes = await runGitRaw(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  let branch = brRes.code === 0 ? brRes.stdout.trim() : ''
  if (!branch || branch === 'HEAD') branch = sha.slice(0, 7)
  return { branch, sha }
}

/** 把一组提交按「带卡号归卡 / 无卡号按 type(scope)」分成功能线分组（保持 git log 新→旧顺序）。 */
function buildGroups(
  commits: ReleaseCommit[],
  cardBySeq: Map<number, BoardCard>,
  cardSource: 'board' | 'none',
  children: Set<string>
): { groups: ReleaseGroup[]; commitCountByCard: Map<string, number> } {
  const cardCommits = new Map<string, ReleaseCommit[]>()
  const cardOrder: string[] = []
  const scopeCommits = new Map<string, ReleaseCommit[]>()
  const scopeOrder: string[] = []

  for (const c of commits) {
    const seqs = cardSource === 'board' ? parseCardSeqs(c.message) : []
    if (seqs.length > 0) {
      for (const seq of seqs) {
        const card = cardBySeq.get(seq)
        const key = card ? `card:${card.seq}` : `card:missing:${seq}`
        if (!cardCommits.has(key)) {
          cardCommits.set(key, [])
          cardOrder.push(key)
        }
        cardCommits.get(key)!.push(c)
      }
      continue
    }
    const { type, scope } = parseCommitSubject(c.message)
    const scopeKey = `${type ?? 'other'}${scope ? `(${scope})` : ''}`
    if (!scopeCommits.has(scopeKey)) {
      scopeCommits.set(scopeKey, [])
      scopeOrder.push(scopeKey)
    }
    scopeCommits.get(scopeKey)!.push(c)
  }

  const groups: ReleaseGroup[] = []
  const commitCountByCard = new Map<string, number>()
  for (const key of cardOrder) {
    const list = cardCommits.get(key)!
    const m = /^card:(?:missing:)?(.+)$/.exec(key)!
    const idOrSeq = Number(m[1])
    const card = cardBySeq.get(idOrSeq) ?? null
    const ref: ReleaseCardRef = card
      ? cardRefOf(card, children.has(card.id))
      : { cardId: '', seq: idOrSeq, title: '', kind: 'req', column: '', closedAt: null }
    groups.push({ key, kind: 'card', title: card ? card.title : '', cardRef: ref, commits: list })
    if (card) commitCountByCard.set(card.id, list.length)
  }
  for (const scopeKey of scopeOrder) {
    const list = scopeCommits.get(scopeKey)!
    groups.push({
      key: `scope:${scopeKey}`,
      kind: 'scope',
      title: scopeKey === 'other' ? '未关联卡' : scopeKey,
      cardRef: null,
      commits: list
    })
  }
  return { groups, commitCountByCard }
}

/** 一张卡 → `ReleaseCardRef`。`hasChildren` 用于老数据（无 `cardType`）判定归类。 */
function cardRefOf(card: BoardCard, hasChildren: boolean): ReleaseCardRef {
  const kind: ReleaseCardKind = effectiveCardType(card, hasChildren) === 'category' ? 'category' : card.kind
  return {
    cardId: card.id,
    seq: card.seq,
    title: card.title,
    kind,
    column: card.column,
    closedAt: typeof card.closedAt === 'number' ? card.closedAt : null
  }
}

/**
 * 半成品的 6 项机械判据（已结项 / 回收站的卡不算半成品）。返回中文理由串；不是半成品返回空串。
 * 判不出的 3 项（有没有判据文件、真机还是 mock、已知尾巴）不写理由。
 */
function halfDoneReasonOf(card: BoardCard, commitCount: number): string {
  if (card.closedAt || card.discardedAt) return ''
  const parts: string[] = []
  parts.push('卡未结项')
  if (card.column === 'building' || card.column === 'clarify') {
    parts.push(card.column === 'building' ? '在实现中' : '待澄清')
  }
  const vs = card.verifications ?? []
  const pending = vs.filter((v) => v.result === 'pending').length
  const failed = vs.filter((v) => v.result === 'fail').length
  if (pending > 0) parts.push(`${pending} 条验收待验`)
  if (failed > 0) parts.push(`${failed} 条验收未过`)
  if (!testGateVerdict(card).ok) parts.push('测试门未过或过期')
  const missing = missingCoreRecords(card)
  if (missing.length > 0) {
    const label: Record<string, string> = { decision: '决策', verification: '验收', commit: '提交' }
    parts.push('缺留痕：' + missing.map((k) => label[k] ?? k).join('、'))
  }
  if (commitCount === 0) parts.push('没有关联提交')
  return parts.join('；')
}

/** 未提交段：文件数（staged/unstaged/conflict 去重）+ 增删行数（`git diff --numstat HEAD`）。 */
async function readUncommitted(root: string): Promise<ReleaseSummary['uncommitted']> {
  const st = await collectGitStatus(root, { filterToTrustedRoots: false })
  if (!st.isRepo) return { files: 0, additions: 0, deletions: 0 }
  const rels = new Set<string>()
  for (const f of [...st.staged, ...st.unstaged, ...st.conflicts]) rels.add(f.rel)
  let numstat = await runGitRaw(root, ['diff', '--numstat', 'HEAD'])
  if (numstat.code !== 0) numstat = await runGitRaw(root, ['diff', '--numstat', '--cached'])
  let additions = 0
  let deletions = 0
  if (numstat.code === 0) {
    for (const line of numstat.stdout.split('\n')) {
      const f = line.split('\t')
      if (f.length < 3) continue
      const a = Number(f[0])
      const d = Number(f[1])
      if (Number.isFinite(a)) additions += a
      if (Number.isFinite(d)) deletions += d
    }
  }
  return { files: rels.size, additions, deletions }
}

/** 按 root 找看板项目；root 为空时退到第一个绑了目录的项目。 */
function resolveProject(root: string | null | undefined): { project: BoardProject | null; repoRoot: string | null } {
  const trimmed = typeof root === 'string' ? root.trim() : ''
  if (trimmed) {
    const key = compareKeyOfPath(trimmed)
    const exact = listProjects(true).find((p) => p.root && compareKeyOfPath(p.root) === key)
    if (exact) return { project: exact, repoRoot: exact.root! }
    const contained = projectOfFocusRoot(trimmed)
    if (contained) return { project: contained, repoRoot: contained.root! }
    return { project: null, repoRoot: trimmed }
  }
  const first = listProjects(true).find((p) => typeof p.root === 'string' && p.root)
  return { project: first ?? null, repoRoot: first?.root ?? null }
}

/** 项目下的卡按 seq 建索引（只收本项目的卡；老卡没有 projectId 归默认项目）。 */
function cardsOfProject(project: BoardProject): Map<number, BoardCard> {
  const map = new Map<number, BoardCard>()
  for (const c of allCards()) {
    if ((c.projectId || DEFAULT_PROJECT_ID) !== project.id) continue
    map.set(c.seq, c)
  }
  return map
}

/** 新建卡：createdAt >= baseTime，排除回收站，createdAt 降序。 */
function collectNewCards(project: BoardProject, baseTime: number, children: Set<string>): ReleaseNewCard[] {
  if (baseTime <= 0) return []
  return allCards()
    .filter(
      (c) =>
        (c.projectId || DEFAULT_PROJECT_ID) === project.id && !c.discardedAt && c.createdAt >= baseTime
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((c) => ({ cardRef: cardRefOf(c, children.has(c.id)), createdAt: c.createdAt }))
}

/** 写一份快照到 `~/.deva-plus/releases/<sha>.json`（失败不影响返回）。 */
function writeSnapshot(summary: ReleaseSummary): void {
  const sha = summary.head.sha
  if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha)) return
  try {
    const dir = join(getDevaHome(), 'releases')
    mkdirSync(dir, { recursive: true })
    writeFileAtomic(join(dir, `${sha}.json`), JSON.stringify(summary, null, 2))
  } catch {
    /* 快照是附属物，写不出不影响面板数据 */
  }
}

/**
 * 核心：算一份变更汇总。入参 `root` 是仓库目录（可省略）。
 * 返回值的字段与 IPC `release:summary` 的口径一致；AI 工具直接把这个对象回给模型。
 */
export async function computeReleaseSummary(root?: string | null): Promise<ReleaseSummary> {
  const { project, repoRoot } = resolveProject(root)
  if (!repoRoot) return emptySummary('没有可用的仓库目录，也没有绑定目录的看板项目')

  const head = await readHead(repoRoot)
  if (!head.sha) {
    const note = project ? '这个目录不是 git 仓库或还没有提交' : '没有可用的仓库目录'
    const s = emptySummary(note)
    s.cardSource = project ? 'board' : 'none'
    return s
  }

  const { base, note: baseNote } = await resolveBase(repoRoot, head)
  const log = await runGitRaw(repoRoot, ['log', `${base.sha || 'HEAD'}..HEAD`, '--format=%H%x1f%s'])
  const commits: ReleaseCommit[] = []
  let ahead = 0
  if (base.kind !== 'none' && log.code === 0) {
    for (const line of log.stdout.split('\n')) {
      if (!line) continue
      const i = line.indexOf('\x1f')
      const sha = i >= 0 ? line.slice(0, i) : line
      const message = i >= 0 ? line.slice(i + 1) : ''
      commits.push({ sha, message })
    }
    ahead = commits.length
  }

  const cardSource: 'board' | 'none' = project ? 'board' : 'none'
  const cardBySeq = project ? cardsOfProject(project) : new Map<number, BoardCard>()
  const children = new Set<string>()
  for (const c of allCards()) if (c.parentId) children.add(c.parentId)
  const { groups, commitCountByCard } = buildGroups(commits, cardBySeq, cardSource, children)

  const newCards = project && base.kind !== 'none' ? collectNewCards(project, base.at, children) : []

  /* 卡片视图：功能线卡 ∪ 半成品卡 ∪ 新建卡，按 cardId 去重。 */
  const statById = new Map<string, ReleaseCardStat>()
  const addStat = (card: BoardCard): void => {
    if (statById.has(card.id)) return
    const commitCount = commitCountByCard.get(card.id) ?? 0
    statById.set(card.id, {
      cardRef: cardRefOf(card, children.has(card.id)),
      draft: card.draft === true,
      commitCount,
      halfDoneReason: halfDoneReasonOf(card, commitCount)
    })
  }
  for (const g of groups) {
    if (g.kind !== 'card' || !g.cardRef || !g.cardRef.cardId) continue
    const card = cardBySeq.get(g.cardRef.seq)
    if (card) addStat(card)
  }
  for (const n of newCards) {
    const card = cardBySeq.get(n.cardRef.seq)
    if (card) addStat(card)
  }
  const cards = [...statById.values()]
  const halfDone = cards.filter((c) => c.halfDoneReason !== '').map((c) => c.cardRef)

  const uncommitted = await readUncommitted(repoRoot)
  const noteParts = [baseNote]
  if (cardSource === 'none') noteParts.push('没接入看板，只能按提交归并；半成品与新建卡无法列出。')

  const summary: ReleaseSummary = {
    base,
    head,
    ahead,
    cardSource,
    note: noteParts.filter(Boolean).join('；'),
    groups,
    newCards,
    cards,
    halfDone,
    uncommitted
  }
  writeSnapshot(summary)
  return summary
}

/** IPC `release:summary`：入参 `{ root? }`。 */
export function registerReleaseSummaryIpc(): void {
  ipcMain.handle('release:summary', async (_e, opts?: { root?: string }): Promise<ReleaseSummary> => {
    const root = opts && typeof opts.root === 'string' ? opts.root : undefined
    return computeReleaseSummary(root)
  })
}

import { BrowserWindow, ipcMain } from 'electron'
import { readFileSync, renameSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { getDevaHome } from './config'
import { writeFileAtomic } from './atomic-write'
import { enqueueBoardComment, notifyBoardClaim, boardCommentQueueState } from './board-comments-queue'
import { getSession } from './chat-store'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import { readCommitFiles, resolveCommitRef } from './board-commits'
import { listClosed, listTrash, purgeCard, reopenCard, restoreDiscarded } from './board-archive'
import {
  BOARD_ALL_COLUMNS,
  BOARD_CLAIMS_MAX,
  BOARD_COLUMN_LABEL,
  BOARD_COLUMN_ORDER,
  BOARD_COMMENT_KINDS,
  BOARD_HUMAN_CALLER,
  BOARD_KINDS,
  BOARD_PRIORITIES,
  DEFAULT_BOARD_SETTINGS,
  type BoardActor,
  type BoardArtifact,
  type BoardCaller,
  type BoardCard,
  type BoardCardCreate,
  type BoardCardDetailPatch,
  type BoardCardUpdate,
  type BoardClaim,
  type BoardCloseout,
  type BoardCloseoutValues,
  type BoardColumn,
  type BoardComment,
  type BoardCommentInput,
  type BoardCommitFile,
  type BoardCommitComment,
  type BoardCommitRef,
  type BoardDecision,
  type BoardDecisionHit,
  type BoardDecisionInput,
  type BoardDecisionStatusInput,
  type BoardFile,
  type BoardKind,
  type BoardListQuery,
  type BoardListResult,
  type BoardMilestone,
  type BoardPriority,
  type BoardProject,
  type BoardProjectCreate,
  type BoardProjectDeleteMode,
  type BoardProjectUpdate,
  type BoardQueueState,
  type BoardRollbackSuggestion,
  type BoardSettings,
  type BoardVerification,
  type BoardVerificationRun,
  type BoardWriteResult
} from '../../shared/board-protocol'

/**
 * 看板 store（主进程）· 对标 `tasks.ts`：模块级内存 Map + 懒加载 + 原子回写 + 广播。
 *
 * 持久化：`~/.deva-plus/board.json` = `{ version:1, lastSeq, cards:BoardCard[] }`，走 `getDevaHome()`
 * （尊重 `DEVA_HOME`，与 config.json / tasks.json 同目录）。看板设置另存 `board-settings.json`。
 *
 * ## 与 `tasks.ts` 的两处刻意差别
 *
 * 1. **落盘调 `writeFileAtomic()`**，不手写 tmp+rename。`main/services/AGENTS.md` 登记了三处例外
 *    （memory / tasks / media-store），**本文件不是第四处**。
 * 2. `persist()` **返回是否真的落盘**，调用方据此决定要不要提示「未保存」。
 *
 * ## 这张板是什么
 *
 * 它是 **AI 的需求中台**（AI 的禅道 / Jira），不是给人看的任务板。所以：
 *  - 数据形状优先服务「AI 干活前能查到已经定了什么」（`decisions` + `listDecisionsByScope`）；
 *  - 卡的产出物是**提交**（`commits`），不是产物文件；
 *  - 五条权限黑名单在**服务层硬拦**，不靠提示词（见下面「身份」一节）。
 *
 * ## 身份：五条黑名单怎么判定，能被绕过吗
 *
 * 黑名单靠 `BoardCaller.kind` 区分人与 AI。这个值**由主进程构造**：
 *  - 渲染层 IPC（`taskboard:*`）→ 恒为 `BOARD_HUMAN_CALLER`（用户本人在界面上点的）；
 *  - AI 工具（`board_*`）→ 恒为 `{ kind: 'ai', id: 角色 id }`，id 取自 `ToolContext.personaId`。
 *
 * ### 能防住什么（这是真的）
 *
 * 模型**无法**通过工具参数伪造身份：`board_*` 工具的 inputSchema 里没有、也不接受任何身份字段；
 * 身份在 `tools.ts` 的 handler 里从 `ctx` 构造。所以模型写 `actorId: 'user'` 只会变成一个
 * 被忽略的多余参数，不会让它变成人类。
 *
 * ### 防不住什么（诚实说明）
 *
 * 1. **模型可以直接调 `run_command` 改 `board.json`**。文件工具与命令执行从 2026-10-09 起
 *    不设路径限制（见 `fs-guard.ts` 头注释），模型能 `cat > ~/.deva-plus/board.json` 把
 *    任何卡改成任何样子，包括把自己的决策写成 `confirmed`。**五条黑名单拦不住这条路。**
 * 2. **模型可以 `run_command` 跑 `git commit`** 然后自己挂提交——这不是越权（挂提交本来就允许），
 *    但意味着「提交是 AI 自己报的」，不能当审计证据。
 * 3. 黑名单挡的是**误操作与顺手越权**，不是「模型决心绕过」。真要防住第 1 条，得给
 *    `~/.deva-plus` 加写保护或把 board.json 挪到模型不能写的地方——本轮没做，属已知边界。
 *
 * 换句话说：**这五条是「防手滑」的，不是「防恶意」的**。项目内所有权限机制都是这个定位
 * （权限闸门同理），这里只是把同一口径写清，不假装它比实际更强。
 */

// ── 给模型看的说明 ──────────────────────────────────────────────────────────

/**
 * 看板工具在**工具表**里的一句话（与 `BROWSER_BRIEF` 同一套：工具表只放这一句 + 参数骨架）。
 *
 * 写清「做什么 + 什么时候用」——这是模型每轮都能看到的那点内容，必须够它判断「这次该不该动看板」；
 * 细节（各工具参数、五条黑名单、工作流）放到按需加载的完整定义与 `BOARD_GUIDE`，不在这里堆。
 */
export const BOARD_BRIEF =
  '看板 = 需求 / Bug 中台。用户提的需求或 bug 落成草稿卡；动手前查决策避免推翻已定的；干完活留评论、挂提交。'

/**
 * 看板工具的「补充说明」。由 `tool_search` 在模型查用法时随完整定义一并给出
 * （见 `tool-search.ts` 的 `toolUsage`：完整描述 + 参数含义 + 这段 guide）。
 *
 * 工具表里只留每个工具一句话（`tools.ts` 的 `DEFERRED`），完整用法按需加载；
 * 这里放**跨工具的**工作流与操作要点，不重复各工具自身的参数说明、也不重复系统提示里
 * 已经常驻的「这是什么 / 五条硬约束」（那两样写进 `chat-prompts.ts` 的【看板】块，避免两处各写一份迟早漂移）。
 */
export const BOARD_GUIDE = [
  '- 多项目：几乎所有 board_* 工具都要先知道项目 id。不确定当前项目时先调 board_projects，别猜；项目 id 与看板侧栏的项目一一对应。',
  '- 典型闭环：board_list 看有什么 → board_get 读某张卡的全部内容（评论 / 决策 / 提交 / 验收 / 里程碑）→ 改代码 → board_comment 带 parentId 回复那条未解决评论，同时用 commits 挂这次提交，一次调用做完「写回复 + 挂提交 + 把被回复那条标已解决」。',
  '- 动手改代码前先用 board_decisions 查那个模块 / 文件上已经定了什么，别推翻已确认的决策。',
  '- board_propose_decision 记新决策时 reason 必填且要有实际理由：写「用方案 B，因为 A 会改公共接口、影响三个下游」，不写「我觉得 B 好」。scope 填模块名或文件路径，将来改那个文件前能查到。',
  '- board_create 只能建草稿（用户点确认后才成真卡），建前先 board_search 查重。project 省略时按当前挂载目录推导，推导不出会报错要求显式指定——不会静默落到默认项目。',
  '- seq 是全局唯一编号（#N），跨项目列卡时一定看项目名：#7 在不同项目里是不同的卡。',
  '- 卡的产出物是**提交**（commits），不是产物文件；board_link_commit 把提交挂到卡上。'
].join('\n')

// ── 内存态 ──────────────────────────────────────────────────────────────────

/**
 * 卡表：`id` → 卡。插入顺序不可依赖，展示一律按 `seq` 排。
 *
 * 导出给 `board-archive.ts`（回收站 / 归档两块要在这里查与改）。**只在本模块内部 export，
 * 不进 `shared/` 协议**——这是主进程内部设施，渲染层拿不到也不该拿到。
 */
export const cache = new Map<string, BoardCard>()

/** 已发放的最大序号（删卡不复用，见 `nextSeq()`）。 */
let lastSeq = 0

/**
 * 卡不属于任何项目时，落到哪个项目。
 *
 * 旧数据（多项目之前建的卡）没有 `projectId`，它们必须有个去处，
 * 否则界面上「不属于任何项目」的卡在新加的侧栏里根本看不到。
 */
export const DEFAULT_PROJECT_ID = 'default'

/**
 * 项目缓存：`id` → 项目。
 *
 * 写入口见下面的 `createProject` / `updateProject` / `archiveProject` /
 * `unarchiveProject` / `deleteProject`。所有写都走 `persist()`——
 * 它会把 `projectCache` 的全量写进 `board.json`（早先漏写，见那里的注释）。
 *
 * ⚠️ 它是**唯一**的项目真相：`projectId` 只是个字符串，项目名 / 归档态全在这里。
 * 所以删项目必须从这张表里删，否则那张卡会指向一个查不到名字的孤儿项目。
 */
const projectCache = new Map<string, BoardProject>()

/** 是否已从磁盘载入过（懒加载只做一次）。 */
let loaded = false

/**
 * 载入是否**真的失败**了（文件在但读不进来：JSON 语法错 / 权限 / 磁盘故障）。
 *
 * 与 `loaded` 分开是有理由的：`loaded` 表示「尝试过了」，`loadFailed` 表示「尝试的结果是坏的」。
 * 首次运行（`ENOENT`）是 `loaded = true` + `loadFailed = false`——那是正常空看板。
 *
 * 消费方只有 `persist()` 的写盘守卫（`loadFailed` 为 true 时拒绝全量覆盖，防止把坏文件
 * 覆盖成「只有新卡」）。文件损坏时原文件已由 `quarantineCorruptBoard` 改名保留成
 * `.corrupt-<时间戳>`，所以这个标记**不对外暴露**（没有 health / reload 通道）。
 */
let loadFailed = false

/**
 * `normalizeCard` 认识的全部键。
 *
 * **用途：`normalizeCard` 是白名单式重建，不在这个集合里的键读进来就没了，
 * 而 `persist()` 会把结果写回磁盘——丢字段是静默且不可逆的。**
 * 这个集合让那种情况至少留一行日志。
 *
 * ## 维护规则（加字段时必须同步）
 *
 * 在 `BoardCard`（`shared/board-protocol.ts`）上加字段时，**同一次改动里**把它加到这里，
 * 并在 `normalizeCard` 的 `return` 里真的输出它。两处不一致的后果：
 *  - 只加这里不加 return → 字段被静默丢弃，但这个集合认为它「认识」，**不会告警**；
 *  - 只加 return 不加这里 → 每次读盘都误报「未识别字段」。
 *
 * ## 为什么 `columnEnteredAt` 也在里面
 *
 * 它是渲染层早期的旧名，`normalizeCard` 会把它**迁移**到 `enteredColumnAt`（见那里的注释）。
 * 既然它会作为输入被读到，就不算「未识别」，否则老文件每次读盘都刷一条无意义告警。
 *
 * ## 为什么 `parentId` / `childOrder` / `childState` / `shelvedAt` 到这时才进来
 *
 * 子卡这套字段是 `shared/board-protocol.ts:558-604` 先落协议、渲染层对着 mock 画出来的
 * **前端骨架**，主进程一直没接线（建子卡 / 改状态 / 搁置 / 排序的写入口都还没有）。所以它们
 * 长期不在本白名单里——一份带子卡关系的文件读到主进程会被当「未识别字段」丢弃，再 `persist()`
 * 就永久没了。这一步只把**读盘/写盘接通**（「能存住」），写入口另开。四个字段全部可选，
 * 旧数据/父卡没有就是没有，**不补默认值**（同 `projectId`）。
 */
const BOARD_CARD_KNOWN_KEYS: readonly string[] = [
  'id',
  'seq',
  'title',
  'kind',
  'column',
  'projectId',
  'draft',
  'dragged',
  'createdAt',
  'updatedAt',
  'enteredColumnAt',
  'columnEnteredAt', // 旧名，仅作迁移输入
  'artifacts',
  'comments',
  'decisions',
  'description',
  'priority',
  'tags',
  'commits',
  'sessionId',
  'sessionTitle',
  'claims',
  'closeout',
  'closedAt',
  'owner',
  'creator',
  // 子卡（骨架期先落协议，主进程读写到这一步才接通；见上方注释）
  'parentId',
  'childOrder',
  'childState',
  'shelvedAt',
  // 留痕面「验收」/「动态」两个页签的数据（界面早已做好，主进程曾漏接；见 normalizeCard）
  'verifications',
  'milestones',
  // 回收站（软删）标记；不进白名单的话回收站重启即失效（见协议里 discardedAt 的说明）
  'discardedAt'
]

/** 子卡状态的合法取值（协议 `board-protocol.ts:592` 是内联联合，无导出常量，本地兜一份）。 */
const CHILD_STATES: readonly string[] = ['pending', 'doing', 'done', 'dropped']

/** 验收结果 / 类别 / 里程碑阶段的合法值（同上，协议里是内联联合）。 */
const VERIFICATION_RESULTS: readonly string[] = ['pass', 'fail', 'pending']
const VERIFICATION_CATEGORIES: readonly string[] = ['positive', 'negative', 'regression']
const MILESTONE_STAGES: readonly string[] = ['clarify', 'plan', 'build', 'cr', 'verify', 'close']

/** 广播用的窗口引用，`registerBoardIpc` 时注入。 */
let getWin: (() => BrowserWindow | null) | null = null

function boardFile(): string {
  return join(getDevaHome(), 'board.json')
}

function settingsFile(): string {
  return join(getDevaHome(), 'board-settings.json')
}

// ── 载入与归一 ───────────────────────────────────────────────────────────────

/**
 * 把磁盘上的一条项目归一成当前协议形状。
 *
 * 为什么也要归一（与 `normalizeCard` 同一个理由）：`board.json` 是用户数据，
 * 可能被手改过。没有 `id` 的项目无法被任何入口引用、也挂不住卡，直接丢弃；
 * 没有 `name` 的用 id 兜底，**列表里显示成 id 比显示成空白好**——空白会让人以为那条坏掉了。
 *
 * 边界：
 *  - **`id` 缺失 / 非字符串**：整条丢弃。
 *  - **`name` 缺失**：用 id。
 *  - **`root` 不是字符串且不是 null**：置 null（不是项目根目录的项目本来就合法）。
 *  - **`archivedAt` 不是数字**：视为未归档。
 *  - **`updatedAt` 不是数字**：用 `createdAt` 兜底（没有更准的信息，至少不是 0）。
 */
function normalizeProject(raw: unknown): BoardProject | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  if (!id) return null
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : id
  const root = typeof r.root === 'string' && r.root.trim() ? r.root : null
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt > 0 ? r.updatedAt : createdAt
  const archivedAt =
    typeof r.archivedAt === 'number' && Number.isFinite(r.archivedAt) && r.archivedAt > 0 ? r.archivedAt : undefined
  return archivedAt === undefined ? { id, name, root, createdAt, updatedAt } : { id, name, root, createdAt, updatedAt, archivedAt }
}

/**
 * 把磁盘上的一条卡归一成当前协议形状。
 *
 * 为什么要它（而不是 `parsed.cards as BoardCard[]`）：`board.json` 是**用户数据**，
 * 可能来自旧版本、可能被手改过。直接断言类型等于相信「磁盘上的东西一定合法」，
 * 而违法的表现是**静默**的：`comments` 不是数组 → 界面上加评论时 `.push` 抛在别处；
 * `column` 是个不存在的值 → 那张卡在任何列里都不显示（看起来像凭空消失）。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **旧结构有 `artifacts`、无 `decisions`**：`artifacts` 保留（协议里还有这个可选字段，
 *    界面已不读），`decisions` 补空数组。载入不报错。
 *  - **`comments` 不是数组**：置空数组。丢掉的评论找不回来，但比让整个看板载入失败好。
 *  - **`column` / `kind` 非法**：回落到 `clarify` / `req`。卡还在，位置可能不对——这是
 *    手改文件的后果，不做「猜原意」的修复。
 *  - **`seq` 不是正数**：保留原值（`Number.isFinite` 才认）。`seq` 为 0 或负数时排序会乱，
 *    但改写它等于伪造「它是第几号」，比排序乱更糟。
 *  - **`id` 缺失**：整条丢弃。没有 id 的卡无法被任何入口操作，留着只会出现在列表里点不开。
 *  - **`creator` 缺失**：补一个 `{id:'unknown',name:'未知'}`。卡不能因为作者丢了就消失
 *    （协议说 creator 必填，但磁盘上的旧数据可能没有）。
 */
function normalizeCard(raw: unknown): BoardCard | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : ''
  if (!id) return null
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
  const actor = (v: unknown): BoardActor | undefined => {
    if (!v || typeof v !== 'object') return undefined
    const a = v as Record<string, unknown>
    const aid = typeof a.id === 'string' ? a.id.trim() : ''
    if (!aid) return undefined
    return { id: aid, name: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : aid }
  }

  const kind: BoardKind = BOARD_KINDS.includes(r.kind as BoardKind) ? (r.kind as BoardKind) : 'req'
  /*
   * 列校验用**全部列**（四列链 + cancel），不是 `BOARD_COLUMN_ORDER`。
   *
   * 用错成 `BOARD_COLUMN_ORDER` 的后果：已取消的卡读盘时被回落成 `clarify`，
   * 再 `persist()` 写回 → **用户重启后已取消的卡变回「待澄清」**。这是静默数据错，
   * 界面上看不出任何异常（两张卡本来就长得一样，只是列不同）。
   */
  const column: BoardColumn = BOARD_ALL_COLUMNS.includes(r.column as BoardColumn)
    ? (r.column as BoardColumn)
    : 'clarify'
  const priority = BOARD_PRIORITIES.includes(r.priority as BoardPriority)
    ? (r.priority as BoardPriority)
    : undefined
  /*
   * 子卡状态：**枚举校验，非法值丢弃该字段（不丢整卡）**，仿 `kind` / `column` 的写法。
   * 只有子卡（`parentId` 非空）才有意义，但父卡带了也不报错——由读取方按 `parentId` 决定读不读。
   */
  const childState = CHILD_STATES.includes(r.childState as string)
    ? (r.childState as NonNullable<BoardCard['childState']>)
    : undefined
  const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : undefined
  const commits = Array.isArray(r.commits)
    ? r.commits.filter((c): c is BoardCommitRef => !!c && typeof c === 'object' && typeof (c as BoardCommitRef).sha === 'string')
    : undefined
  const decisions = Array.isArray(r.decisions)
    ? r.decisions.filter((d): d is BoardDecision => !!d && typeof d === 'object' && typeof (d as BoardDecision).id === 'string')
    : []
  const artifacts = Array.isArray(r.artifacts)
    ? r.artifacts.filter((a): a is BoardArtifact => !!a && typeof a === 'object' && typeof (a as BoardArtifact).path === 'string')
    : undefined
  /*
   * 验收用例与里程碑：**AI 写入、界面只读**（协议 :713 / :740 两处注释）。
   *
   * 为什么必须在这里归一而不是 `as BoardVerification[]`：这两个是界面「验收」「动态」两个页签
   * 的直接数据源，`BoardCloseout` 还从 `milestones` 抽结项候选。磁盘上的值被手改坏时
   * （`result: "ok"`、`stage: "done"`、元素是 `null`），硬断言会把坏值一路带进渲染层，
   * 表现为**那两个页签渲染出空白或整块不显示**——一个查不出原因的空面板。
   *
   * 归一口径：逐条校验必填键，坏的**丢单条不丢整卡**（同 `comments` / `decisions`）；
   * 多个都不合法时整个字段变成空数组，再按「空数组不写回」的原则不落盘（同 `tags`）。
   */
  const verifications = Array.isArray(r.verifications)
    ? (r.verifications as unknown[])
        .filter(
          (x): x is BoardVerification =>
            !!x &&
            typeof x === 'object' &&
            typeof (x as BoardVerification).id === 'string' &&
            typeof (x as BoardVerification).title === 'string' &&
            VERIFICATION_CATEGORIES.includes((x as BoardVerification).category as string) &&
            VERIFICATION_RESULTS.includes((x as BoardVerification).result as string) &&
            typeof (x as BoardVerification).createdAt === 'number' &&
            Number.isFinite((x as BoardVerification).createdAt)
        )
        .map((x): BoardVerification => {
          const history = Array.isArray(x.history)
            ? x.history.filter(
                (h): h is BoardVerificationRun =>
                  !!h &&
                  typeof h === 'object' &&
                  VERIFICATION_RESULTS.includes((h as BoardVerificationRun).result as string) &&
                  typeof (h as BoardVerificationRun).at === 'number' &&
                  Number.isFinite((h as BoardVerificationRun).at)
              )
            : []
          return {
            id: x.id,
            title: x.title,
            category: x.category,
            result: x.result,
            createdAt: x.createdAt,
            ...(typeof x.command === 'string' && x.command.trim() ? { command: x.command } : {}),
            ...(typeof x.evidence === 'string' && x.evidence.trim() ? { evidence: x.evidence } : {}),
            ...(history.length ? { history } : {})
          }
        })
    : undefined
  const milestones = Array.isArray(r.milestones)
    ? (r.milestones as unknown[])
        .filter(
          (x): x is BoardMilestone =>
            !!x &&
            typeof x === 'object' &&
            typeof (x as BoardMilestone).id === 'string' &&
            typeof (x as BoardMilestone).title === 'string' &&
            MILESTONE_STAGES.includes((x as BoardMilestone).stage as string) &&
            typeof (x as BoardMilestone).at === 'number' &&
            Number.isFinite((x as BoardMilestone).at)
        )
        .map((x): BoardMilestone => {
          const link = x.link
          const okLink = !!link && typeof link === 'object' && (link.kind === 'commit' || link.kind === 'cr') && typeof link.ref === 'string' && !!link.ref.trim()
          return {
            id: x.id,
            at: x.at,
            stage: x.stage,
            title: x.title,
            ...(typeof x.detail === 'string' && x.detail.trim() ? { detail: x.detail } : {}),
            ...(okLink ? { link: { kind: link.kind, ref: link.ref } } : {})
          }
        })
    : undefined
  /*
   * 认领：`sessionId` 非空、`lastActiveAt` 是数字才留；按时间降序并截到上限。
   * 读的时候就排序+截断，不是只在写的时候做——手改文件塞进 50 个认领时，
   * 界面与唤醒逻辑拿到的必须是「最近 5 个」，否则每次评论都要遍历 50 条。
   */
  const claims = Array.isArray(r.claims)
    ? (r.claims as unknown[])
        .filter(
          (x): x is BoardClaim =>
            !!x && typeof x === 'object' && typeof (x as BoardClaim).sessionId === 'string' && !!(x as BoardClaim).sessionId && typeof (x as BoardClaim).lastActiveAt === 'number' && Number.isFinite((x as BoardClaim).lastActiveAt)
        )
        /* `name` 只留非空字符串：手改文件写成 `name: 123` / `name: ""` 时不该带进内存，
           否则界面会渲染出「会话 123」。缺省才是正确形态（界面回落显示 id 前 8 位）。 */
        .map((x): BoardClaim => ({
          sessionId: x.sessionId,
          lastActiveAt: x.lastActiveAt,
          ...(typeof x.name === 'string' && x.name.trim() ? { name: x.name.trim() } : {})
        }))
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
        .slice(0, BOARD_CLAIMS_MAX)
    : []

  const now = Date.now()
  const createdAt = num(r.createdAt) ?? now
  /*
   * **丢掉未知字段前先说一声**（见 `normalizeCard` 头注释「白名单重建」）。
   *
   * `normalizeCard` 是白名单式重建：只挑下面 `return` 里列出的键，其余键读进来就没了，
   * 而 `persist()` 会把这个结果写回磁盘——**丢字段是静默且不可逆的**。将来加字段时
   * 如果忘了同步这条白名单，用户数据会无声消失，日志里一句话都没有。
   *
   * 只 warn 不拦：这里没有能力判断某键是「废弃字段」还是「手改文件塞的垃圾」，
   * 停下来反而会让一份脏数据卡住整个板。warn 一次的样子是
   *   `[board] 卡 c_xxx 有 2 个未识别的字段将被丢弃：foo, bar`
   * 排查时据此能立刻定位是哪个字段没进白名单。
   *
   * 为什么放在 `return` 之前而不是函数开头：`id` / `seq` 等基础字段在上面的
   * 早退分支里已经校验过，走到这里说明这张卡要真正进内存，warn 才有意义。
   */
  const known = new Set<string>(BOARD_CARD_KNOWN_KEYS)
  const unknown = Object.keys(r).filter((k) => !known.has(k))
  if (unknown.length) {
    console.warn(`[board] 卡 ${id} 有 ${unknown.length} 个未识别的字段将被丢弃：${unknown.join(', ')}`)
  }
  return {
    id,
    seq: num(r.seq) ?? 0,
    title: typeof r.title === 'string' && r.title.trim() ? r.title : '（未命名）',
    kind,
    column,
    /* 项目归属：只有非空字符串才写回。旧数据没有这个键时**不补默认值**——
       补了会让 `persist()` 把 `projectId: 'default'` 落到每一张旧卡上，
       那是凭空改写用户数据；缺省由读取方按 `DEFAULT_PROJECT_ID` 解释即可。 */
    ...(typeof r.projectId === 'string' && r.projectId.trim() ? { projectId: r.projectId.trim() } : {}),
    draft: r.draft === true,
    dragged: r.dragged === true,
    createdAt,
    updatedAt: num(r.updatedAt) ?? createdAt,
    /*
     * 「进列时刻」：**新名优先，旧名兜底一次，然后只写新名**。
     *
     * 这是**迁移**不是兼容层：`columnEnteredAt` 是渲染层早期的名字，协议现在只有
     * `enteredColumnAt`。旧数据首次被读进来时把旧名搬到新名（下面 `normalizeCard` 的返回里
     * 只有新名），下次 `persist()` 落盘后旧键就消失了，从此不再依赖这条兜底。
     *
     * 为什么用 `??` 不用 `||`：`enteredColumnAt` 可能是 `0`（epoch 0，测试数据 / 手改文件
     * 会出现）。`0 || x` 会退到旧名，`0 ?? x` 得到 `0` —— 而 `0` 是「进列时刻在纪元起点」，
     * 是有效值，不该被当成缺失。
     *
     * 边界：两个名字都有值时**以新名为准**（旧名不覆盖新数据）。
     */
    ...(num(r.enteredColumnAt) ?? num(r.columnEnteredAt)) !== undefined
      ? { enteredColumnAt: num(r.enteredColumnAt) ?? num(r.columnEnteredAt) }
      : {},
    ...(artifacts && artifacts.length ? { artifacts } : {}),
    comments: Array.isArray(r.comments)
      ? (r.comments.filter((c): c is BoardComment => !!c && typeof c === 'object' && typeof (c as BoardComment).id === 'string'))
          /*
           * 逐条归一两件事：`queuedAt` 与 `kind`。
           *
           * `queuedAt` 归一：**只有数字才算「已投递」**。
           * 手改文件写成 `"abc"` / `true` / `{}` 时，原样带着会让补发逻辑判定「这条已投过」
           * 从而永远不再投递——那是静默丢失，比丢弃这个坏值严重得多。
           *
           * `kind` 归一：**只放行合法枚举值**（`note`/`report`/`event`），非法 / 缺省一律丢弃，
           * 由读取方按「缺省 = `note`」解释（协议 `BoardComment.kind` 的口径）。手改文件塞进
           * `kind: 'xxx'` 时不带进内存，否则渲染层按未知类别分支可能什么都不画。
           */
          .map((c): BoardComment => {
            let out: BoardComment = c
            if (c.queuedAt !== undefined && !(typeof c.queuedAt === 'number' && Number.isFinite(c.queuedAt))) {
              out = (({ queuedAt: _drop, ...rest }) => rest as BoardComment)(out)
            }
            if (out.kind !== undefined && !BOARD_COMMENT_KINDS.includes(out.kind)) {
              out = (({ kind: _drop, ...rest }) => rest as BoardComment)(out)
            }
            return out
          })
      : [],
    decisions,
    ...(str(r.description) !== undefined ? { description: str(r.description) } : {}),
    ...(priority ? { priority } : {}),
    ...(tags && tags.length ? { tags } : {}),
    ...(commits && commits.length ? { commits } : {}),
    ...(str(r.sessionId) ? { sessionId: str(r.sessionId) } : {}),
    ...(str(r.sessionTitle) ? { sessionTitle: str(r.sessionTitle) } : {}),
    ...(claims.length ? { claims } : {}),
    ...(r.closeout && typeof r.closeout === 'object' ? { closeout: r.closeout as BoardCloseout } : {}),
    ...(num(r.closedAt) !== undefined ? { closedAt: num(r.closedAt) } : {}),
    /* 回收站标记。不补默认值：没丢弃就是没有这个键（同 `closedAt` / `projectId`）。
       漏掉这一行的后果：读盘时被白名单外的重建丢掉 → persist 写回 → 回收站重启即空。 */
    ...(num(r.discardedAt) !== undefined ? { discardedAt: num(r.discardedAt) } : {}),
    /* 子卡关系（骨架期字段，主进程读写到这一步才接通）。全部可选、不补默认值：
       父卡 / 旧数据没有就是没有，补默认会让 `persist()` 凭空往每张卡上写这些键。 */
    ...(typeof r.parentId === 'string' && r.parentId.trim() ? { parentId: r.parentId.trim() } : {}),
    ...(num(r.childOrder) !== undefined ? { childOrder: num(r.childOrder) } : {}),
    ...(childState !== undefined ? { childState } : {}),
    ...(num(r.shelvedAt) !== undefined ? { shelvedAt: num(r.shelvedAt) } : {}),
    /* 留痕面两个页签的数据源。空数组不写回（同 `tags` / `commits`）：没验过就是没验过，
       不该在用户文件里多出一行 `"verifications": []`。 */
    ...(verifications && verifications.length ? { verifications } : {}),
    ...(milestones && milestones.length ? { milestones } : {}),
    ...(actor(r.owner) ? { owner: actor(r.owner) } : {}),
    creator: actor(r.creator) ?? { id: 'unknown', name: '未知' }
  }
}

/**
 * 懒载入 `board.json`。
 *
 * 分两阶段，**只有「文件级」失败**（读不出 / 解析不了 / 结构异常）才当损坏处理。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **文件不存在**（从没跑过真后端）→ 空表，不报错。`listCards()` 返回 `[]`。正常空看板。
 *  - **文件是非法 JSON** → 备份成 `.corrupt-<时间戳>`（见 `quarantineCorruptBoard`）+ 空表 +
 *    `console.warn` + `loadFailed = true`（拦住 `persist` 全量覆盖）。
 *  - **`cards` 存在但不是数组** → 与解析失败同等待遇（曾经是静默当空看板，见下）。
 *  - **`lastSeq` 比现有卡的最大 seq 小**（旧文件没有这个字段）→ 取「文件里的值」与
 *    「现有卡最大 seq」的较大者。取 max 而不是二选一：旧文件某张卡被手改出更大的 seq 时，
 *    不能让它被一个更小的 lastSeq 压住，否则新卡会与它撞号。
 */
export function ensureLoaded(): void {
  if (loaded) return
  loaded = true

  /*
   * 阶段一：读 + 解析 + 结构校验。这三类失败属于「文件坏了」，交给 `quarantineCorruptBoard`
   * 做「备份 + 置 loadFailed」。分开写而不是一个大 try：**一张卡归一异常不该把整个文件判坏**
   * （否则 `normalizeCard` 万一抛错，就会连累整个文件被挪走）。
   */
  let parsed: BoardFile
  try {
    const text = readFileSync(boardFile(), 'utf8')
    parsed = JSON.parse(text) as BoardFile
    /*
     * 结构校验：`cards` 存在但不是数组 = 结构异常，与「解析失败」同等对待。
     *
     * 这里曾经是 `if (parsed && Array.isArray(parsed.cards))` —— 不是数组就静默当空看板：
     * **连一条 warn 都没有，`loadFailed` 也不置**，于是 `persist()` 守卫不拦，用户建一张卡
     * 就把原文件整个覆盖掉。这是比「加载失败横幅」严重得多的静默数据丢失漏洞。
     * 现在显式抛出，走与解析失败同一条「备份 + loadFailed」路径。
     */
    if (!parsed || !Array.isArray(parsed.cards)) {
      throw new Error('board.json 结构异常（cards 不是数组）')
    }
  } catch (e) {
    quarantineCorruptBoard(e)
    return
  }

  /* 阶段二：构建内存态。走到这里说明文件本身是好的（读 + 解析 + 结构都过了）。 */
  loadFailed = false
  try {
    for (const raw of parsed.cards) {
      const c = normalizeCard(raw)
      if (c) cache.set(c.id, c)
    }
    /* 项目：文件里有就用文件里的；**没有就按卡上出现的 projectId 反推**。
       为什么不造一个「默认项目」：用户会看到一块自己没建过的项目，分不清哪来的。
       反推出来的那条 name 直接用 id，界面上显示成 id 也符合「这就是文件里写的」这个事实。 */
    if (Array.isArray(parsed.projects)) {
      for (const raw of parsed.projects) {
        const p = normalizeProject(raw)
        if (p) projectCache.set(p.id, p)
      }
    }
    for (const c of cache.values()) {
      if (c.projectId && !projectCache.has(c.projectId)) {
        projectCache.set(c.projectId, { id: c.projectId, name: c.projectId, root: null, createdAt: c.createdAt ?? 0, updatedAt: c.updatedAt ?? c.createdAt ?? 0 })
      }
    }
    let maxFromCards = 0
    for (const c of cache.values()) if (typeof c.seq === 'number' && c.seq > maxFromCards) maxFromCards = c.seq
    const fromFile = typeof parsed.lastSeq === 'number' && parsed.lastSeq > 0 ? parsed.lastSeq : 0
    lastSeq = Math.max(fromFile, maxFromCards)
  } catch (e) {
    /*
     * 文件本身可读（阶段一已过），这里只是内容构建中某处异常。**不按文件损坏处理**：
     * 不备份、不置 loadFailed（否则一张坏卡会让整个文件被移走，冤枉了能救的数据）。
     * 已经读进 cache 的卡保留（能读多少是多少），只留痕。
     */
    console.warn('[board] board.json 内容构建异常（文件本身可读，不按损坏处理）：', (e as Error)?.message ?? e)
  }
}

/**
 * `board.json` 文件级载入失败的处理：**备份原文件 + 置 `loadFailed`**。
 *
 * 只在「读失败（非 ENOENT）/ 解析失败 / 结构异常」时调用（见 `ensureLoaded` 阶段一）。
 *
 * ## 为什么备份是**改名**而不是复制 / 而不是留着不动
 *
 * - **原文件是唯一的证据**：用户可能要从里面手工抢救卡（删掉坏掉那段、补个括号）。
 *   覆盖它就永久销毁了这些数据；原样留着又会在下次 `persist` 全量覆盖时被一起写掉。
 * - 改名把原文件挪到一个 **`persist` 不会碰的名字**上（`<board.json>.corrupt-<时间戳>`），
 *   之后看板是空的、用户新建卡会写**新** `board.json`，而坏文件安全留作证据。
 * - 用 `renameSync` 而不是 copy + delete：rename 是原子的，不会「复制到一半断电、两份都坏」；
 *   同目录 rename 也不跨设备。命名照 `memory.ts` 的 `memory-v1-<时间戳>.json`（`toISOString()`
 *   里的 `:` `.` 换成 `-`，Windows 文件名不允许冒号）。
 *
 * ## 改名失败怎么办
 *
 * 只 warn、**不动原文件**——不能因为「想做备份」反倒把原文件弄丢。这时仍置 `loadFailed`，
 * `persist` 守卫继续拦住覆盖（原文件原样留着，用户手工处理）。
 *
 * ## 备份成功为何**仍保持 `loadFailed = true`**
 *
 * 本次进程内不要再往新 `board.json` 写：此刻内存是空看板，任何一次写都会生成一个
 * 「只有新卡、没有历史」的新文件。拦到重启最稳——数据没丢（原文件在 `.corrupt-` 里），
 * 重启即恢复可用。**代价**：备份成功后的这次进程里看板写不进去（新建卡返回 `write-failed`，
 * 只在内存）。这是有意取舍，换取「绝不静默覆盖真文件」。
 */
function quarantineCorruptBoard(e: unknown): void {
  const err = e as NodeJS.ErrnoException
  /* `ENOENT` = 从没跑过真后端（首次运行），是正常空看板，不算失败、不做备份。 */
  if (err?.code === 'ENOENT') return
  const corruptBackup = `${boardFile()}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try {
    renameSync(boardFile(), corruptBackup)
    console.warn(`[board] board.json 载入失败（${(e as Error)?.message ?? e}），已保留原文件为 ${corruptBackup}，按空看板继续`)
  } catch (renameErr) {
    console.warn(
      `[board] board.json 载入失败（${(e as Error)?.message ?? e}），且备份改名也失败（${(renameErr as Error)?.message ?? renameErr}）——` +
        '原文件保持不动；本次进程会拒绝写盘（persist 守卫），请手工检查。'
    )
  }
  loadFailed = true
}

/**
 * 原子回写 `board.json` + 广播 `taskboard:changed`（所有变更的唯一落盘点）。
 *
 * **返回是否真的落盘**（与 `tasks.ts` 不同：那边除批量替换外都忽略返回值）。
 *
 * 边界：
 *  - 磁盘满 / 无权限 / 目录被删：`writeFileAtomic` 抛 → catch 到 `ok=false`，
 *    **内存态保持已改**（用户眼前这张卡不能因为写盘失败又跳回旧值），返回值告诉调用方没落盘。
 *    界面据此提示「改动未保存到磁盘」，重启后回到上一次成功写入的样子。
 *  - 任何情况下都广播：广播描述的是内存态，与磁盘是否写成无关；不广播会让界面显示旧值。
 */
export function persist(): boolean {
  /*
   * **载入失败时拒绝写盘**（数据丢失级守卫，别删）。
   *
   * `persist()` 是**全量覆盖**：把 `cache` 整体回写 board.json。而 `ensureLoaded` 在
   * 非 ENOENT 失败时置 `loadFailed = true`、**故意不覆盖文件**（覆盖等于销毁证据），
   * `cache` 因此是空的。两者一连起来就是不可逆的数据丢失：
   *   board.json 坏了 → 看板显示空 → 用户点「新建卡」→ persist() 全量回写 →
   *   原文件被覆盖成只剩这张新卡 → 原卡永久消失。
   *
   * 所以这里先拦：`loadFailed === true` 时不写盘、返回 false、打一条能定位的 warn。
   * 文件坏了必须由人处理（去 `.corrupt-<时间戳>` 备份里手工抢救、修好后重启）——自动覆盖
   * 等于把现场抹掉，正是 `quarantineCorruptBoard` 那条「保留原文件」要保的东西。
   *
   * **不要把它做成可配置项**：默认安全，不给「我知道我在干嘛」的口子。
   *
   * 广播照发（见函数末尾）：广播描述内存态，与磁盘是否写成无关，这条既有约定不变。
   */
  if (loadFailed) {
    console.warn(
      '[board] board.json 载入失败（loadFailed=true），拒绝覆盖写盘以免销毁原始文件；' +
        '本次改动只在内存里，重启后回到文件现状。原文件已保留为同目录 board.json.corrupt-<时间戳>，' +
        '可从那里手工抢救需要的卡，修好后重启即可。'
    )
    emitChanged()
    return false
  }
  let ok = true
  try {
    /*
     * **`projects` 必须写**。`BoardFile.projects` 是可选的，`ensureLoaded` 会读它（`ensureLoaded()`），
     * 但这里曾经漏写——后果是**用户改的项目名每次落盘都从文件里消失**，重启后 `ensureLoaded`
     * 只能按卡上的 `projectId` 反推，名字退化成 id，看起来像「改名没生效」。
     *
     * 为什么用 `projectCache.size ? … : {}` 而不是无条件写空数组：同 `normalizeCard` 里
     * `...(tags && tags.length ? { tags } : {})` 的理由——**不凭空往用户文件里塞键**。空数组与
     * 「没有这个键」在语义上都是「没有项目」，但后者不会让用户在 diff 里看到一行新东西。
     */
    const payload: BoardFile = {
      version: 1,
      lastSeq,
      cards: [...cache.values()],
      ...(projectCache.size ? { projects: [...projectCache.values()] } : {})
    }
    writeFileAtomic(boardFile(), JSON.stringify(payload, null, 2))
  } catch (e) {
    ok = false
    console.warn('[board] 写入 board.json 失败：', (e as Error)?.message ?? e)
  }
  emitChanged()
  return ok
}

/** 主进程内订阅看板变更（目前无消费方，留给手机端 / 后台任务）。 */
const changeListeners = new Set<() => void>()

export function onBoardChanged(l: () => void): () => void {
  changeListeners.add(l)
  return () => changeListeners.delete(l)
}

/**
 * 广播当前看板。
 *
 * **必须过滤已结项的卡**：结项 = 从看板移出。不过滤的后果是「关掉了又闪回来」——
 * 结项成功后界面刚把卡从局部状态里删掉，广播又把它送回来，用户看到卡闪一下又出现。
 *
 * **两个参数，不能只发一个**：`preload/index.ts` 的 `onChanged` 与 `onProjectsChanged`
 * 都从这一条 `taskboard:changed` 上读，两者的 listener 签名都是 `(_e, cards, projects)`。
 * 只发 `visible` 时第二个参数恒为 `undefined`——项目列表在真机上永远收不到更新
 * （改项目名 / 建项目 / 删项目后侧栏不动），而且**不报错**，属于静默失效。
 *
 * 为什么不改成一个对象参数：`BoardPane.tsx` / `BoardClaimBar.tsx` 把第一参数直接当数组用，
 * 换形状会当场炸 `list.filter is not a function`（理由同 preload 处注释）。
 *
 * 第二个参数是 `projectCache` 的**全量**（含已归档）：`use-board-projects.ts` 要能自己区分
 * 归档与在用，过滤掉归档等于替它做了决定。
 */
function emitChanged(): void {
  const visible = listCards()
  for (const l of changeListeners) {
    try {
      l()
    } catch {
      /* 监听方出错不影响落盘与广播 */
    }
  }
  try {
    getWin?.()?.webContents.send('taskboard:changed', visible, [...projectCache.values()])
  } catch {
    /* 窗口已销毁 / 正在关闭：广播失败不影响落盘 */
  }
}

// ── 序号 ────────────────────────────────────────────────────────────────────

/**
 * 取下一个序号：`lastSeq + 1`，并把它记进 `lastSeq`（**删卡后不复用**）。
 *
 * 为什么不复用：`seq` 是卡的唯一短标识，会出现在界面、日志、提交信息（`board #7`）里。
 * 复用会让两张不同的卡共用同一个短标识，翻日志时无法区分是哪一张。
 * 代价只是序号有空档（2,3,5,8 这样），唯一性比连续性重要得多。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **空看板**：`lastSeq` 为 0 → 第一张是 1。文件里没有 `lastSeq` 的旧看板同理。
 *  - **删光所有卡**：`lastSeq` 仍保留（不因「内存 Map 空了」而回零），下一张继续往后发号。
 *  - **手改文件塞进重复 `seq`**：本函数无从修正既有重复。载入时按「现存卡 max」兜底，
 *    只会让**新**号跳过重复区间；已有的两张同号卡仍在。那是手改文件的后果，不做自动修复。
 *  - **并发新建**：主进程 IPC handler 单线程串行、`createCard` 内无 await，两次调用不会交错。
 *    ⚠️ 若将来这里出现 await，必须改成「先占号（`lastSeq += 1` 并立即 persist）再 await」。
 */
function nextSeq(): number {
  lastSeq += 1
  return lastSeq
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** 清理来自渲染层的 actor（只留 id + name，trim；缺 id 视为无效）。 */
function sanitizeActor(a: BoardActor | undefined): BoardActor | undefined {
  if (!a || typeof a !== 'object') return undefined
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  if (!id) return undefined
  const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : id
  return { id, name }
}

/** 这张卡是否已结项。判据只用 `closedAt`（`closeout` 可能被手改坏）。 */
export function isClosed(c: BoardCard): boolean {
  return typeof c.closedAt === 'number' && c.closedAt > 0
}

/** 卡 / 决策已结项的写操作要拦住的统一返回值。 */
function closedRejection<T>(c: BoardCard): BoardWriteResult<T> {
  return {
    ok: false,
    reason: 'invalid',
    message: `这张卡已经结项（${new Date(c.closedAt as number).toLocaleString()}），不能再改`,
    card: c as unknown as T
  }
}

/**
 * 这张卡是否在回收站里（软删）。判据只看 `discardedAt` 是否有值。
 *
 * **与 `isClosed` 互斥且结项优先**（协议里 `discardedAt` 的注释写了理由）：
 * 两者同时存在（手改文件）时按已结项处理——所以 `writableCard` 先判 `isClosed`，
 * 再判这个，顺序不能换（换了会给出一句「在回收站里，先恢复」的误导消息，
 * 而用户真正需要的是「已结项不能再改」）。
 */
export function isDiscarded(c: BoardCard): boolean {
  return typeof c.discardedAt === 'number' && c.discardedAt > 0
}

/**
 * 取一张**可写的**卡：不存在 / 已结项 / 在回收站里时直接给出该返回的拒绝结果。
 *
 * 为什么抽出来：几乎每个写入口的头三行都是「取卡 → 没有就 not-found → 结项就拒绝」。
 * 十几处各写一遍的后果不是行数，而是**漏一处**：某个新入口忘了查 `isClosed`，
 * 用户就能改一张已经结项的卡——那种漏洞靠 review 看不出来，靠一个统一入口才守得住。
 *
 * ## 为什么回收站拦截也放在这里（`allowDiscarded`）
 *
 * 回收站的卡不该再被 `setColumn` / `closeout` / `addComment` 打开——它已经「不在看板上」，
 * 用户看不到它，任何来自看板的写都是对该状态的违背。
 * 两种做法：各入口单独判（散落十几处，新入口必漏）或集中一处（这里）。
 * 选后者，并给一个**显式放行**参数：`restoreDiscarded`（把它拿出来）与 M3 的 `purge`
 * （永久删）本身就要操作回收站里的卡，它们传 `true`。
 *
 * 默认 `false` = 拦——新加的写入口什么都不做就自动是安全的，这是刻意的默认方向。
 *
 * 返回 `{ card }` 表示可以写；返回 `{ reject }` 表示原样返回给调用方。
 */
export function writableCard(
  cardId: string,
  allowDiscarded = false
): { card: BoardCard; reject?: undefined } | { card?: undefined; reject: BoardWriteResult<BoardCard> } {
  ensureLoaded()
  const c = cache.get(cardId)
  if (!c) return { reject: { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}` } }
  /* 顺序不能换：结项优先（见 `isDiscarded` 的注释）。 */
  if (isClosed(c)) return { reject: closedRejection<BoardCard>(c) }
  if (!allowDiscarded && isDiscarded(c)) {
    return {
      reject: {
        ok: false,
        reason: 'invalid',
        message: `这张卡在回收站里（${new Date(c.discardedAt as number).toLocaleString()} 移入），先恢复再操作`,
        card: c
      }
    }
  }
  return { card: c }
}

/** 列在顺序里的下标；非法列名返回 -1。 */
function columnIndex(col: BoardColumn): number {
  return BOARD_COLUMN_ORDER.indexOf(col)
}

// ── 权限黑名单 ───────────────────────────────────────────────────────────────

/**
 * 这条调用是不是「人」。**五条黑名单的唯一判据**。
 *
 * 只认 `kind === 'human'` 且 `id === 'user'`：`kind` 由主进程构造（见文件头），
 * 所以模型无法通过工具参数伪造。反过来，任何新增的「人类入口」都必须显式传
 * `BOARD_HUMAN_CALLER`，不能靠「不传就默认是人」——那会让漏传变成提权。
 */
function isHuman(caller: BoardCaller | undefined): boolean {
  return !!caller && caller.kind === 'human' && caller.id === 'user'
}

/**
 * 拒绝非人类调用。返回 `null` 表示放行。
 *
 * `what` 进错误消息，让模型 / 用户看懂「哪件事要人来点」，而不是笼统的「无权限」。
 */
export function requireHuman<T>(caller: BoardCaller | undefined, what: string): BoardWriteResult<T> | null {
  if (isHuman(caller)) return null
  return {
    ok: false,
    reason: 'forbidden',
    message: `${what}需要用户本人操作，AI 不能代做（权限黑名单）`
  }
}

// ── 认领 ────────────────────────────────────────────────────────────────────

/**
 * 认领来源：哪次写入让哪个会话「接管」了这张卡。
 *
 * 为什么用独立小对象而不是加两个散参数：两者必须同时出现（有 sessionId 才有意义），
 * 而 personaId 只在**跳过认领的警告**里用得上（用来回答「谁在做这个写入」）。
 *
 * 为什么它是可选参数：`board.ts` 的 IPC 入口与工具入口都要传，但老调用点（如内部
 * 系统留痕）不必被迫传。缺省 = 不认领 + 不 warn——**内部写手不是会话，没有「谁的会话」可言**。
 */
export interface BoardClaimSource {
  /** 会话 id（`ToolContext.sessionId`）。缺失 → 跳过认领并 warn。 */
  sessionId?: string
  /** 角色 id，仅进警告文案，便于排查。 */
  personaId?: string
}

/** 记录「这个会话正在管这张卡」（方案第二步）。**只写才调，只读不调。**
 *
 * ## 什么时候调
 *
 * 四个写入口：`addDecision` / `addComment` / `setColumn` / `addCommit`。
 * `board_get` / `board_list` / `board_search` / `board_decisions` **不调**——
 * 查一下历史决策就认领，会让满看板的卡都被「认领」，评论乱跑。
 *
 * ## `sessionId` 缺失时不认领，但要 warn（不能静默）
 *
 * 子智能体那类上下文可能没有 `sessionId`。跳过是合理的（它不代表任何会话），
 * **但静默跳过是这类机制最典型的坏味道**：功能看起来在工作，实际因为上下文缺字段一直没生效，
 * 而症状是「AI 不回应」，从界面完全看不出来。所以这里打一条带 cardId + 工具名 + personaId 的警告。
 *
 * ## 上限
 *
 * 保留最近 `BOARD_CLAIMS_MAX`（5）个，按 `lastActiveAt` 降序截断。读的时侯（`normalizeCard`）
 * 也做一次同样的排序截断——手改文件塞进 50 条时同样收敛。
 */
function touchClaim(c: BoardCard, sessionId: string | undefined, personaId: string | undefined, what: string): void {
  if (!sessionId) {
    console.warn(
      `[board] 认领被跳过：caller 没有 sessionId（卡 ${c.id} · ${c.seq} 号 · ${what} · persona=${personaId ?? '（无）'}）。` +
        `这种上下文（如子智能体）不代表任何会话，无法认领；若这张卡本该被某个会话管，请在那个会话里重做一次该写操作`
    )
    return
  }
  const now = Date.now()
  const list = (c.claims ?? []).filter((x) => x.sessionId !== sessionId)
  /*
   * 名字在认领时写入快照（AI 也会写）：取自会话对象上的 `title`。
   * 会话改名后靠 `refreshClaimNames` 在**读卡时**刷新——所以这里存快照不是「过时」的来源，
   * 而是「会话已被删除、读不到当前标题时」的兜底。
   */
  const name = sessionTitleOf(sessionId)
  list.push({ sessionId, lastActiveAt: now, ...(name ? { name } : {}) })
  list.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  c.claims = list.slice(0, BOARD_CLAIMS_MAX)
}

/** 取会话当前标题；取不到（已删除 / 空标题）返回 `undefined`，**不伪造**。 */
function sessionTitleOf(sessionId: string): string | undefined {
  try {
    const t = getSession(sessionId)?.title
    return typeof t === 'string' && t.trim() ? t.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 用会话的当前标题**刷新** `claims` 上的名字（读卡时调，方案 3 的「B 实时覆盖」）。
 *
 * ## 为什么不用纯快照（A）
 *
 * 会话名会变——用户会重命名会话。纯快照的后果是「用户改了名，看板上永远显示旧名字」，
 * 而且没有入口能纠正它（除非重新认领一次）。
 *
 * ## 为什么不做成「渲染层实时查会话表」（纯 B）
 *
 * 那要给渲染层再加一条 IPC（按 sessionId 批量取标题），并且界面每次重绘都要等它。
 * 主进程这里 `getSession` 就在手边，刷新是顺手的事，不必跨进程。
 *
 * ## 混合：读时刷新 + 快照兜底
 *
 * 会话能读到 → 用当前标题（实时）；
 * 会话读不到（已删除）→ **保留快照里的名字**（那正是用户当初看到的那个，比一串 id 前缀好读）。
 *
 * ## 边界
 *
 *  - **原地改内存对象**：下次 `persist()` 会把刷新后的名字落盘。这不是问题——
 *    落盘的仍是「当时正确的名字」，而且会话再改名下次读又会刷新。
 *  - 名字变短/变长都不改变排序：排序只看 `lastActiveAt`。
 *  - 一次读卡最多 5 条 claim，每条一次 `getSession`（有会话缓存，不是每次读盘）。
 */
function refreshClaimNames(c: BoardCard): void {
  if (!c.claims?.length) return
  for (const claim of c.claims) {
    const t = sessionTitleOf(claim.sessionId)
    if (t) claim.name = t
    // 读不到就不动：保留快照（可能为空，此时界面回落显示 id 前缀）
  }
}

/**
 * **人工指派认领**（真实链路验证补的缺口）。
 *
 * ## 为什么需要它
 *
 * 认领原来只由 AI 侧写入触发（`ToolContext.sessionId`），于是**空看板会死锁**：
 *
 * ```
 * 人建卡 → 人在界面写东西（无 sessionId）→ claims 永远空 → 评论永不触发
 *                                            ↑
 *                        而 AI 要先被唤起才认领，唤起又靠认领
 * ```
 *
 * 空看板实际使用时**所有卡都是人建的**，所以必须给人一个显式的指派入口。
 * 空看板是正常初始状态，不是错误——所以这不是「补漏」，是必备能力。
 *
 * ## 与 `touchClaim` 的分工
 *
 * - `touchClaim`：AI 写入时自动认领（`sessionId` 来自 `ToolContext`）；
 * - `claimCardByHuman`：人显式指派。**身份恒为人类**（走 IPC，那里传 `BOARD_HUMAN_CALLER`），
 *   所以不存在「AI 自己指派自己」的路径。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - 卡不存在 → `not-found`；已结项 → `invalid`（结项后不该再指派管理人）。
 *  - `sessionId` 为空 → `invalid`。
 *  - **同一 sessionId 重复指派** → 只更新 `lastActiveAt`，不新增条目（幂等）。
 *  - 超过 `BOARD_CLAIMS_MAX` → 淘汰最旧的（与 `touchClaim` 同一套排序截断）。
 *  - 指派后**立即通知那个会话**（用户拍板「还是通知吧」）：走 `pendingNotices`，
 *    **不是**另起一套队列——两套队列在会话忙时行为一旦不一致，排查成本极高。
 *  - 通知里的说话方式：不写成「这条评论要你处理」，而是「这张卡指派给你，自己看全貌再判断」
 *    （指派是「你负责这张卡」，不是「你处理这一条」）。
 */
export function claimCardByHuman(
  cardId: string,
  sessionId: string,
  sessionName?: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const denied = requireHuman<BoardCard>(caller, '指派认领会话')
  if (denied) return denied
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { ok: false, reason: 'invalid', message: 'sessionId 不能为空' }

  const now = Date.now()
  /*
   * 名字来源优先级：调用方传的 `sessionName`（界面弹层里选的那条会话的标题）
   * → 会话记录的当前标题 → 都没有就**不写**（界面回落显示 id 前缀，绝不伪造）。
   *
   * 为什么优先用调用方传的：界面列表里显示的就是那个标题，用户「看到什么就指派了什么」；
   * 若此处改用会话记录，万一两边不一致，用户会觉得指错了人。
   */
  const name =
    (typeof sessionName === 'string' && sessionName.trim() ? sessionName.trim() : '') ||
    sessionTitleOf(sid) ||
    ''
  /*
   * **指派 = 替换**（用户 2026-11-29 拍板）：新会话接管这张卡，**清掉其余所有认领**。
   *
   * 为什么是替换而不是追加：追加语义下「先指派 A、再指派 B」会让两个会话同时管同一张卡，
   * 实测后果是两个会话**各回一次**（同一批评论被两套上下文各处理一遍），用户看到「两个都回应了」。
   * 卡是「一件事由一个人负责」的单位，同时两个负责人只能产生冲突，不产生效率。
   *
   * ⚠️ **这与 `touchClaim` 不矛盾**：`touchClaim` 是「谁写过谁就在管」，AI 之后若在这张卡上
   * 写决策 / 评论 / 换列 / 挂提交，它会**再追加**一条回来——那确实是 AI 自己在管，应当记。
   * 也就是说：指派把认领**收窄到一个人**，而认领集合仍可随后续写入自然增长。
   * `BOARD_CLAIMS_MAX` 的截断在这里恒等于 1 条、没有意义，但**留给 `touchClaim` 用**
   * （那里仍可能累积多条），所以不删那个常量。
   */
  c.claims = [{ sessionId: sid, lastActiveAt: now, ...(name ? { name } : {}) }]
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }

  /*
   * **补发**（P1，用户拍板 A 方案）：这张卡上「人写的、还没投递过的」评论重新入队。
   *
   * 为什么需要：人可能在一张还没有认领会话的卡上写评论。那时 `enqueueBoardComment` 会在
   * 「没有 claims」处直接返回（唤醒谁都是猜的），评论留在卡上但**从未进入队列**。
   * 用户随后指派时，那些评论必须补上——否则用户会看到「我明明写过，AI 只说没看到」。
   *
   * 判据用 `queuedAt`（不是 `resolved`）：见协议里 `queuedAt` 的说明，
   * `resolved` 表达「认可已解决」，与「投递过没有」是两件事；实测 AI 的一级回复不会自动 resolve。
   *
   * 跳过三类：AI 写的（`enqueueBoardComment` 内部也判，这里先跳省一次查找）、
   * 已投递过的（`queuedAt` 有值）、以及二级回复（对二级的回复不入队，同 `enqueueBoardComment`）。
   */
  let requeued = 0
  for (const cm of c.comments) {
    if (cm.authorId !== 'user' || cm.queuedAt) continue
    if (cm.parentId) {
      const root = c.comments.find((x) => x.id === cm.parentId)
      if (root?.parentId) continue
    }
    enqueueBoardComment(c, cm)
    if (cm.queuedAt) requeued++
  }
  /*
   * 补发会给评论打上 `queuedAt`，那次改动在上面 `persist()` **之后**，所以要再落一次。
   * 只在**确实补发了**时才落：没补发时多落一次只是白写盘 + 多一次广播。
   */
  if (requeued) persist()

  /*
   * 指派即通知（用户拍板）。
   *
   * 用 `enqueueNotice` 而不是自己起轮：它就是「有事要告诉某个会话，等它空闲时跑一轮」，
   * 且自带「会话忙时不丢、留着下次」的正确形态。**与看板评论队列共用同一个 flush 入口**
   * （`wakeForNotices`），所以两件事在一轮里会自然合并，不会互相顶掉。
   *
   * `wake: true`：这是点名要给某个会话的事，会话空闲时应当主动起一轮。
   *
   * `model`：`PendingNotice.model` 是必填的 `ChatModelConfig`，用**被指派会话自己记的模型**
   * （`session.model`）解析，取不到才回落全局默认。`runTurn` 内部还会再用一次会话模型
   * （优先于这里），所以这里只是「万一解析不出」时的保底值。
   *
   * 两边都取不到（用户没配任何模型）时**仍入队并 warn**：不能因为环境缺配置就静默吞掉指派
   * ——那样用户会看到「指派成功了但 AI 没反应」，而原因无从查起。`runTurn` 自己会报模型错误，
   * 用户配置好之后下一次回合结束会再被调起。
   */
  const target = getSession(sid)
  const model =
    resolveModelRefOrNull(target?.model) ??
    resolveDefaultModel() ?? {
      adapter: 'openai' as const,
      providerId: '',
      baseURL: '',
      model: ''
    }
  if (!model.providerId || !model.model) {
    console.warn(
      `[board] 指派通知的模型解析不出（会话 ${sid} · 卡 #${c.seq}）：` +
        `该会话未记模型、也没有全局默认模型。通知仍已入队，配置好模型后会在下次回合结束被调起`
    )
  }
  const noticeName = typeof sessionName === 'string' && sessionName.trim() ? sessionName.trim() : ''
  notifyBoardClaim(sid, {
    toolUseId: `board-claim-${c.id}`,
    headline: noticeName ? `看板指派：#${c.seq} ${c.title}` : `看板指派：#${c.seq}`,
    body:
      `【看板指派】#${c.seq} ${c.title}\n\n` +
      `这张卡被指派给你负责。用 board_get（卡 id \`${c.id}\`）看它的全貌，` +
      `然后按你的判断推进：该问的问、该做的做、该记的记。`,
    wake: true,
    model
  })

  return { ok: true, card: c }
}

/**
 * 撤回一条认领：把某个会话从这张卡的 `claims` 里移除。
 *
 * ## 为什么需要（不是「有指派就够了」）
 *
 * `claims` 是**快照**：会话被删掉之后，它在 `board.json` 里的那条认领仍然留着。
 * 界面照旧显示「3 个会话在管」，其中一个是已经不存在的幽灵——用户看到的是假的活跃度，
 * 而且没有任何入口能清掉它（指派是**替换**语义，指派 A 会把 B 一起清掉，
 * 但那是「换人」不是「这个不用管了」）。这条通道补的就是「只摘掉其中一个」。
 *
 * ## 权限：人和 AI 都能做（我的判断，理由在下面）
 *
 * 这里是**唯一**一处不套 `requireHuman` 的写操作。理由：
 *
 *  - 五条黑名单管的是「**不能改人的决定**」——删卡、删人写的内容、替人确认草稿、
 *    替人写 confirmed 决策。撤回认领不属于这一类：它不改任何内容、不删任何信息，
 *    只表达「这件事我不负责了」。
 *  - 反过来，**AI 自己退出是必要的诚实**：一张卡被判为「不该我做」时，AI 若只能沉默，
 *    那条认领就一直挂着，用户看到「AI 在管」而实际没人动。给它这条通道是让状态说真话。
 *  - 真实风险是「AI 拿它逃避责任」。但那不需要权限拦——它本来就可以什么都不做；
 *    而 `touchClaim` 会在它下次写这张卡时**自动再认领回来**，所以「退出」不是隐身衣。
 *
 * ## 边界
 *
 *  - 卡不存在 → `not-found`；已结项 → `invalid`（结项后不再改认领）。
 *  - `sessionId` 为空 → `invalid`。
 *  - 那个会话本来就不在 `claims` 里 → `not-found`（不静默成功：界面点「撤回」却没变化，
 *    用户会以为是按钮坏了）。
 *  - **删空是允许的**：`claims = []` 就是「没人管，等人指派」，是合法状态。
 *    `claims` 存不存在都行——空数组与 undefined 语义相同，这里直接写空数组，
 *    免得多一种「没有这个键」的形态让读方各写一遍兜底。
 */
export function unclaimCard(
  cardId: string,
  sessionId: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  /*
   * `caller` **不做拦截**（见上面权限说明），但保留在签名里并显式读一次：
   * 去掉它会让「以后要收窄权限」变成改所有调用点；而静默不读又会让读者以为
   * 「这里忘了鉴权」。这一行表明是有意放行，不是漏了。
   */
  void caller
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { ok: false, reason: 'invalid', message: 'sessionId 不能为空' }
  const before = c.claims?.length ?? 0
  const next = (c.claims ?? []).filter((x) => x.sessionId !== sid)
  if (next.length === before) {
    return { ok: false, reason: 'not-found', message: `这个会话没有管这张卡：${sid}` }
  }
  c.claims = next
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  /*
   * 这里**不**通知那个会话（与 `claimCardByHuman` 不对称）。
   *
   * 理由：「不再归你管」是一种削减，不是新任务。叫醒它跑一轮只会让它困惑
   * （它看到一张没人指派的卡，不知道该做什么），还可能顺手写点东西把认领又加回来
   * ——那正好抵消了这次撤回。它下次真有事可做时自然会被别的通道叫醒。
   */
  return { ok: true, card: c }
}

// ── 查询 ────────────────────────────────────────────────────────────────────

/**
 * 全部**未结项**的卡（按 `seq` 升序，稳定展示）。
 *
 * 已结项的卡不在里面（见 `BoardCard.closedAt`）。要取单张（含已结项）用 `getCard`。
 *
 * `q` 是**可选的过滤**（`taskboard:list` 的分页查询）。**不传 = 现有行为，全量返回**——
 * 广播 `emitChanged` 与工具层（prompt 拼装）都调这个无参形式，改坏了会波及一整片。
 *
 * 注意：`q.limit` 的截断只在 `listCardsPaged` 里做（它要连带返回被截数量 `truncated`）。
 * 本函数传了 `limit` **也不截断**——保持它是「拿全量做内存过滤」的语义，免得有心算截断的
 * 调用方在本函数里拿到一半还以为是全量。要分页请用 `listCardsPaged`。
 */
export function listCards(q?: BoardListQuery): BoardCard[] {
  ensureLoaded()
  return [...cache.values()]
    // 读时用会话当前标题刷新认领名字（会话改名后看板立刻跟上；读不到则保留快照兜底）。
    .map((c) => {
      refreshClaimNames(c)
      return c
    })
    /*
     * 两个过滤都不能少：
     *  - `!isClosed(c)`：结项 = 从看板移出（不过滤会「关掉了又闪回来」）。
     *  - `discardedAt` 为空：**回收站的卡也在看板上就白做了**——回收站会变成只读副本，
     *    用户点「移到回收站」看到卡还在原地，会以为没生效而反复点。
     */
    .filter((c) => !isClosed(c) && typeof c.discardedAt !== 'number')
    /* 可选过滤：这三个是 `taskboard:list` 分页的入参。无参调用时全部跳过，行为不变。 */
    .filter((c) => (q?.project ? (c.projectId ?? DEFAULT_PROJECT_ID) === q.project : true))
    .filter((c) => (q?.column ? c.column === q.column : true))
    .filter((c) => (q?.kind ? c.kind === q.kind : true))
    .sort((a, b) => a.seq - b.seq)
}

/** `listCards` 的服务端上限（`taskboard:list` 不传 `limit` 时用）。 */
export const BOARD_LIST_DEFAULT_LIMIT = 500

/**
 * 分页版的 `listCards`：同样的过滤，但按 `limit`（默认 {@link BOARD_LIST_DEFAULT_LIMIT}）
 * 截断，并回报被截掉的数量。
 *
 * **广播不走这里**：`emitChanged` 仍调无参 `listCards()` 发全量（§9.2 的硬约束——
 * 广播若跟着截断，界面只显示一页、翻页时其它页会「消失」）。截断只影响这一次拉取。
 *
 * `limit` 传 0 / 负数 / 非数字 → 按默认处理（不能因为一个坏参数把列表变成空）。
 */
export function listCardsPaged(q?: BoardListQuery): BoardListResult {
  const all = listCards(q)
  const wanted = typeof q?.limit === 'number' && Number.isFinite(q.limit) && q.limit > 0 ? q.limit : BOARD_LIST_DEFAULT_LIMIT
  return { cards: all.slice(0, wanted), truncated: Math.max(0, all.length - wanted) }
}

/**
 * 按决策失效情况给出**回退建议**（只读，不动卡、不写盘）。
 *
 * ## 规则（`decision-sources.md:129-137`）
 *
 * 决策被推翻时按变更性质分流回退：
 *  - 有 `stage === 'semantic'` 且 `status === 'superseded'` 的决策 → 建议退到 `clarify`（语义级）
 *  - 否则有 `stage === 'scope'` 且 `superseded` 的决策 → 建议退到 `planned`（范围级）
 *  - 否则 → `null`（细节级不回退，或没有失效决策）
 *
 * `because` 是触发建议的那些失效决策（语义级优先；语义级存在时只列语义级的，免得把
 * 「退澄清」的依据里混进一堆细节级）。这是**建议**不是动作：退不退由人 / AI 自己决定，
 * 这里只回答「依据失效了、该退到哪」。
 *
 * 边界：
 *  - 卡不存在 → 返回 `{ column: null, because: [] }`（只读查询，不抛 not-found：调用方
 *    通常已经在展示这张卡，拿不到就按「无建议」处理即可）。
 *  - 没有 `decisions`（老卡）→ `null`。
 */
export function rollbackSuggestion(cardId: string): BoardRollbackSuggestion {
  ensureLoaded()
  const c = cache.get(cardId)
  if (!c || !Array.isArray(c.decisions)) return { column: null, because: [] }
  const superseded = c.decisions.filter((d) => d.status === 'superseded')
  const semantic = superseded.filter((d) => d.stage === 'semantic')
  if (semantic.length) return { column: 'clarify', because: semantic }
  const scope = superseded.filter((d) => d.stage === 'scope')
  if (scope.length) return { column: 'planned', because: scope }
  return { column: null, because: [] }
}

/** 某张板上的卡（`kind`），按 `seq` 升序。已结项的同样过滤掉。 */
export function listCardsByKind(kind: BoardKind): BoardCard[] {
  return listCards().filter((c) => c.kind === kind)
}

/**
 * 取一张卡（**含已结项的**）。
 *
 * 与 `listCards()` 不同：列表过滤已结项（结项 = 从看板移出），而单张读要能取到，
 * 否则结项回执拿不到刚写进去的 4 项、界面也无法展示「这张卡已完成」的历史。
 */
export function getCard(id: string): BoardCard | null {
  ensureLoaded()
  const c = cache.get(id) ?? null
  if (c) refreshClaimNames(c)
  return c
}

/**
 * 全部卡（**含已结项的**，按 `seq` 升序）。
 *
 * 只给「按序号查」「按模块查决策」这类需要看到历史的入口用。列表与广播**必须**用
 * `listCards()`（过滤已结项），否则结项后界面会闪回。
 */
export function allCards(): BoardCard[] {
  ensureLoaded()
  return [...cache.values()].sort((a, b) => a.seq - b.seq)
}

// ── 项目 CRUD ────────────────────────────────────────────────────────────────

/**
 * 项目清单，按创建时间升序（新建的排后面，与卡按 seq 同一种「先后」直觉）。
 *
 * `includeArchived` 默认 **false**：归档 = 从列表里收起，与「结项 = 从看板移出」同一种语义。
 * 需要看到全部时（如「这个 id 还在不在」的校验）显式传 `true`。
 *
 * 边界：
 *  - **一条项目都没有**：返回空数组，**不**凭空造默认项目。造了会让用户看到一个自己没建过的东西。
 *  - **卡引用了不存在的 projectId**：`ensureLoaded` 已经按卡反推过一份，所以这里不会漏；
 *    运行中若真出现（手改文件后），那张卡在 `listCardsByProject` 里查不到归属，属已知后果。
 */
export function listProjects(includeArchived = false): BoardProject[] {
  ensureLoaded()
  return [...projectCache.values()]
    .filter((p) => includeArchived || p.archivedAt === undefined)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** 取一个项目（**含已归档的**）。 */
export function getProject(id: string): BoardProject | null {
  ensureLoaded()
  return projectCache.get(id) ?? null
}

/* ── 项目写的三个小工具 ───────────────────────────────────────────────────────
 *
 * 抽出来是因为七个入口里反复要用同一套口径。**口径只写一次**：
 * 名字规范化 / 重名判定 / 「这个项目下有哪些卡」，这三件事各写多遍必然有一处不一致，
 * 而项目是**互斥单值归属**（协议：一张卡只属于一个项目），不一致就意味着卡会变成孤儿。
 */

/**
 * 规范化项目名：trim 后非空才算数。
 *
 * 返回 `null` = 这个名字不能用（空 / 全空白 / 不是字符串）。调用方一律拒绝（`invalid`），
 * **不做兜底**——与 `createCard` 的 `'（未命名）'` 不同：项目名会出现在侧栏与产物路径里，
 * 一个叫「（未命名）」的项目用户根本分不清是哪个，改名比猜名字省事。
 */
function normProjectName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s : null
}

/**
 * 规范化项目根目录：空串 / 全空白 / 非字符串一律 `null`（= 还没指定工作目录）。
 *
 * `null` 与空串在协议里是同一个意思（`BoardProject.root: string | null`），
 * 但两者混用会让重名判定失效——同一个项目在不同时候可能存成 `''` 或 `null`，
 * 判重时就会被当成两个不同的 root。**统一压成 `null`**。
 */
function normProjectRoot(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s : null
}

/**
 * 找一个重名项目（同一 root 下同名）。`excludeId` 用于**改名排除自己**。
 *
 * 为什么判重要带 `root`：同名项目在不同工作目录下是合理的（`~/a/api` 与 `~/b/api`
 * 都是「api 项目」）。只按名字判重会把这种情况误拒。
 * 而没有 root 的项目（`root === null`）彼此之间才互相冲突——它们没有目录可以区分。
 *
 * 边界：**改名为自己原来的名字**必须放行（`excludeId` 就是干这个的）。
 * 否则用户在改名框里点了一下「保存」什么都没改，却收到「重名」——那是骗人。
 */
function findProjectByName(name: string, root: string | null, excludeId?: string): BoardProject | undefined {
  for (const p of projectCache.values()) {
    if (p.id === excludeId) continue
    if (p.name === name && p.root === root) return p
  }
  return undefined
}

/**
 * 这个项目下的卡（**含已结项的**）。
 *
 * 为什么用 `allCards()` 而不是 `listCards()`：结项的卡仍在文件里、仍带 `projectId`。
 * 删项目时若只数未结项的，就会「以为项目是空的」→ 删掉 → 那些已结项的卡指向一个
 * 不存在的项目（孤儿）。**判断「项目空不空」必须按全量算**。
 *
 * `projectId` 缺省（`undefined`）的卡算 `DEFAULT_PROJECT_ID`：协议里就是这么约定的
 * （多项目之前建的卡都属于 default），这里跟着同一口径，否则删 default 项目时
 * 会漏掉所有老卡。
 */
function cardsOfProject(id: string): BoardCard[] {
  return allCards().filter((c) => (c.projectId ?? DEFAULT_PROJECT_ID) === id)
}

/**
 * 新建项目。
 *
 * `id` / `createdAt` 由主进程铸，**不接受调用方指定**（与 `createCard` 的
 * `seq` / `id` 同一条规矩：这两样是身份，让调用方给就能伪造别人的项目）。
 *
 * 边界：
 *  - **名字 trim 后为空** → `invalid`。不兜底成「（未命名）」，理由见 `normProjectName`。
 *  - **同 root 下重名** → `invalid`，`message` 点名是哪个项目重名（用户要知道撞了谁）。
 *  - **`root` 没传 / 空串** → 存 `null`（= 还没指定工作目录）。这是合法的：
 *    用户常常先建个名字、之后再挑目录。
 *  - **`root` 指向不存在的目录** → **不校验**。`root` 只是个记录值，项目 CRUD 不探活
 *    文件系统；真要探活也该在「选目录」那一步拦，在这里拒会让用户没法先建后配。
 */
export function createProject(input: BoardProjectCreate): BoardWriteResult<BoardProject> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const name = normProjectName(input.name)
  if (!name) return { ok: false, reason: 'invalid', message: '项目名不能为空' }
  const root = normProjectRoot(input.root)
  const dup = findProjectByName(name, root)
  if (dup) {
    return {
      ok: false,
      reason: 'invalid',
      message: `已经有一个同名项目：${dup.name}${root ? `（目录 ${root}）` : ''}`
    }
  }

  const project: BoardProject = { id: randomUUID(), name, root, createdAt: Date.now(), updatedAt: Date.now() }
  projectCache.set(project.id, project)
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已创建，但写入 board.json 失败', card: project }
  }
  return { ok: true, card: project }
}

/**
 * 改项目（只改 `name` / `root`；`id` / `createdAt` 不可变）。
 *
 * **只改传了的字段**：`undefined` 的键不动（与 `updateCard` 同一条规矩）。
 * `root: null` 或 `root: ''` = 清掉工作目录，与「不改」（不传）区分开——
 * 这两种语义压成一种的话，用户清不掉选错的目录。
 *
 * 边界：
 *  - **项目不存在** → `not-found`（含已归档的也能改：归档只是收起，不是冻结）。
 *  - **改成空名字** → `invalid`。空名字会让侧栏出现一行空白。
 *  - **改成同一 root 下另一项目已有的名字** → `invalid` 并点名撞了谁。
 *  - **改回自己原来的名字** → **成功**（不是 `invalid`）。判重已排除自己，
 *    否则用户点一下「保存」没改任何东西却被告知重名。
 *  - **占位项目升格**：`ensureLoaded` 会按卡上的 `projectId` 反推出一条
 *    `{ id, name: id, root: null }` 的占位项目。用户给它改名时走的就是这条路径——
 *    **`root === null` 不构成任何拒绝理由**（没有目录的项目本来就合法，见 `createProject`），
 *    改完 `name !== id` 它就是真项目了。就地覆盖同一条（`projectCache` 按 id 存，
 *    不会新增第二条）。
 */
export function updateProject(id: string, patch: BoardProjectUpdate): BoardWriteResult<BoardProject> {
  ensureLoaded()
  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }
  if (!patch || typeof patch !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }

  /*
   * 先把要写的值算出来再一次性落到 `p` 上：中途某一条校验失败就直接返回，
   * 不能出现「名字已经改了、root 校验却没过」这种改了一半的状态。
   */
  let nextName = p.name
  if (patch.name !== undefined) {
    const n = normProjectName(patch.name)
    if (!n) return { ok: false, reason: 'invalid', message: '项目名不能为空' }
    nextName = n
  }
  let nextRoot = p.root
  if (patch.root !== undefined) nextRoot = normProjectRoot(patch.root)

  const dup = findProjectByName(nextName, nextRoot, id)
  if (dup) {
    return {
      ok: false,
      reason: 'invalid',
      message: `已经有一个同名项目：${dup.name}${nextRoot ? `（目录 ${nextRoot}）` : ''}`
    }
  }

  p.name = nextName
  p.root = nextRoot
  p.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: p }
  }
  return { ok: true, card: p }
}

/**
 * 归档项目：从项目列表里收起来（`listProjects()` 默认不返回它），**卡一张都不动**。
 *
 * 与「删除」的区别是这套设计的地基（界面文案也这么写）：归档**完全可逆**，
 * 卡 / 编号 / 评论 / 决策全留着；删除才需要安置卡的去向。
 *
 * 边界：
 *  - **项目不存在** → `not-found`。
 *  - **已经归档过** → `invalid`，**不静默成功**。静默成功的后果是用户以为状态变了，
 *    回头发现时间戳没动（`archivedAt` 描述「什么时候收起来的」，重复归档不该改写它）。
 *  - `archivedAt` **由主进程铸**（`Date.now()`），不信渲染层传来的时间戳——
 *    与 `closedAt` 同一条规矩：时间戳是事实记录，让调用方给就能伪造。
 */
export function archiveProject(id: string): BoardWriteResult<BoardProject> {
  ensureLoaded()
  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }
  if (p.archivedAt !== undefined) {
    return {
      ok: false,
      reason: 'invalid',
      message: `项目「${p.name}」已经归档过了（${new Date(p.archivedAt).toLocaleString()}）`,
      card: p
    }
  }
  p.archivedAt = Date.now()
  p.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已归档，但写入 board.json 失败', card: p }
  }
  return { ok: true, card: p }
}

/**
 * 反归档：把项目放回列表。
 *
 * 边界：
 *  - **项目不存在** → `not-found`。
 *  - **本来就没归档** → `invalid`，不静默成功（同 `archiveProject` 的对称理由：
 *    用户点「恢复」却发现它本来就在列表里，说明他点错了项目，应该说清而不是装作成功）。
 *  - 只清 `archivedAt`，**不动卡、不动 `createdAt`**：恢复后它还是原来那个项目，
 *    不该因为收起过就变成「最新建的」。
 */
export function unarchiveProject(id: string): BoardWriteResult<BoardProject> {
  ensureLoaded()
  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }
  if (p.archivedAt === undefined) {
    return { ok: false, reason: 'invalid', message: `项目「${p.name}」并没有归档，不需要恢复`, card: p }
  }
  delete p.archivedAt
  p.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已恢复，但写入 board.json 失败', card: p }
  }
  return { ok: true, card: p }
}

/**
 * 删项目。**项目下还有卡时必须显式声明那些卡的去向**，否则拒绝。
 *
 * 绝不允许「连卡一起删」（`preload` 明写没有这个选项）：删项目是收拾一个壳，
 * 而卡承载用户的需求与留痕（评论 / 决策 / 提交 / 验收），顺手抹掉是不可恢复的事故。
 *
 * ## `del.mode` 的两档语义（**注意 `'archive'` 不是「把卡归档」**）
 *
 * - `{ mode: 'archive' }` → **归档整个项目，项目不删**。界面文案就是这个意思
 *   （「归档整个项目（卡和项目都保留，之后可以恢复）」），`BoardProjectManage` 的
 *   `archive` 分支也据此期待「项目还在已归档区」。所以这一档直接走归档分支返回，
 *   不碰 `projectCache.delete`。**卡一张都不动。**
 *   **项目已归档时返回 `invalid`**（与 `archiveProject` 同一口径，见该分支内注释）。
 * - `{ mode: 'move', moveTo }` → 卡改挂到 `moveTo`，然后删掉这个项目。
 *
 * 无卡的项目可以完全不传 `del`（正确调用）；传了也照常处理。
 *
 * ## 边界（按检查顺序）
 *
 * 1. **项目不存在** → `not-found`。
 * 2. **`del` 传了但 `del.mode` 不是 `'archive'` / `'move'`** → `invalid`。
 * 2b. **`archive` 档但项目已归档** → `invalid`（与 `archiveProject` 同一口径，不静默成功）。
 * 3. **`move` 但没给 `moveTo`** → `invalid`。
 * 4. **`moveTo` 指向不存在的项目** → `invalid`。
 * 5. **`moveTo` 指向已归档的项目** → `invalid`。迁进归档项目 = 卡当场从看板上消失，
 *    用户以为迁成功了。界面的目标列表只列未归档项目，正常点不到，这里拦住是防「以后」。
 * 6. **`moveTo` 等于要删的这个项目自己** → `invalid`（自指）。
 * 7. **有卡却没传 `del`** → `invalid`，`message` 报清有几张卡、需要指定去向。
 *
 * **所有校验都在任何写操作之前完成**：拒绝必须是真的什么都没改（不能删了一半才发现
 * 卡没地方去）。顺序是「查 → 校验 → 改卡 → 删项目 → 落盘」。
 *
 * ## 关于返回值里的 `moved`（⚠️ 注释与实现的差距，别被骗）
 *
 * `preload/index.ts` 的注释写着「迁过去的卡会在目标项目里**重新编号**，因为 `seq`
 * 的作用域是项目」，界面据此弹「卡号变了」的对照清单。
 *
 * **但当前实现里 `seq` 不是按项目编号的**：`lastSeq` 是模块级单值（`let lastSeq = 0`），
 * `nextSeq()` 全局递增，卡号 `#N` 全局唯一。所以迁卡**不改 `seq`**，
 * `moved` 里 `from` 与 `to` **恒相等**。
 *
 * 为什么不「顺手把编号改成按项目」：那会连带改动 `lastSeq` 的语义、`docs/<projectId>/req/0007-`
 * 的产物路径约定、以及所有把 `seq` 当全局唯一短标识的地方（提交信息里的 `board #7`、
 * 日志、`board_get` 按号查），是一次独立需求，不属于删项目这一批。
 *
 * 那为什么还返回 `moved`：① 调用方（`BoardProjectManage`）已经在读它，返回一个空数组
 * 会变成「迁了卡但界面不提示」，而现在这种「旧号 = 新号」的提示是诚实的
 * （每条都显示 `#7 → #7`，用户看完知道号没变）；② 将来真做按项目编号时，
 * 这个返回形状不用再变，只需让 `to` 真的变。**编号语义要改，是另一张卡。**
 */
export function deleteProject(
  id: string,
  del?: BoardProjectDeleteMode,
  caller?: BoardCaller
): BoardWriteResult<null> & { moved?: Array<{ id: string; from: number; to: number }> } {
  ensureLoaded()
  /*
   * 人类专属（同 `deleteCard`）：项目 CRUD 没有对应的 `board_*` 工具，
   * 所以这条只被渲染层调用、恒为人类身份。仍然校验一遍——「反正只有人类能调」
   * 是会随重构失效的约定，检查不会。
   */
  const denied = requireHuman<null>(caller, '删项目')
  if (denied) return denied

  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }

  const affected = cardsOfProject(id)

  /* 参数形状校验放在「有没有卡」之前：参数本身就不合法时，先报参数错更准确。 */
  const mode = del?.mode
  if (del !== undefined && mode !== 'archive' && mode !== 'move') {
    return { ok: false, reason: 'invalid', message: `mode 只能是 'archive' 或 'move'，收到：${String(mode)}` }
  }

  /*
   * 档一：归档整个项目（项目保留）。**不是「把卡归档」**——卡一张都不动，
   * 项目也还在，只是从列表里收起来。这就是界面那个「归档整个项目」选项。
   */
  if (mode === 'archive') {
    /*
     * 已经归档过 → `invalid`，**不静默成功**。
     *
     * 与 `archiveProject` 同一条口径：同一个「归档」语义从两个入口进来必须给出同一个答案。
     * 静默成功的后果是用户在「删除项目」对话框里点了「归档整个项目」，收到成功提示，
     * 回头却发现状态早就那样了——中间那一步什么都没发生，他无从判断自己的点击到底有没有生效。
     */
    if (p.archivedAt !== undefined) {
      return {
        ok: false,
        reason: 'invalid',
        message: `项目「${p.name}」已经归档过了（${new Date(p.archivedAt).toLocaleString()}）`
      }
    }
    p.archivedAt = Date.now()
    p.updatedAt = Date.now()
    if (!persist()) {
      return { ok: false, reason: 'write-failed', message: '内存已归档，但写入 board.json 失败' }
    }
    return { ok: true, card: null }
  }

  /* 没有卡的正常情况：直接把项目删掉，不必问卡的去向。 */
  if (affected.length === 0) {
    projectCache.delete(id)
    if (!persist()) return { ok: false, reason: 'write-failed', message: '内存已删除，但写入 board.json 失败' }
    return { ok: true, card: null }
  }

  /*
   * 有卡但没声明去向：**拒绝，且什么都不改**。
   * 消息要报清张数——用户看到「还有 3 张卡」才知道自己漏了什么，
   * 只说「参数不合法」会让他去翻文档。
   */
  if (mode === undefined) {
    return {
      ok: false,
      reason: 'invalid',
      message: `项目「${p.name}」下还有 ${affected.length} 张卡，需要指定去向（mode: 'archive' 归档整个项目，或 mode: 'move' + moveTo 把卡迁走）`
    }
  }

  /* 到这里 mode 必定是 'move'。 */
  const moveTo = typeof del?.moveTo === 'string' ? del.moveTo.trim() : ''
  if (!moveTo) {
    return { ok: false, reason: 'invalid', message: "mode: 'move' 时必须给出 moveTo（迁往哪个项目）" }
  }
  if (moveTo === id) {
    return { ok: false, reason: 'invalid', message: '不能把卡迁到正在删除的这个项目自己身上' }
  }
  const target = projectCache.get(moveTo)
  if (!target) return { ok: false, reason: 'invalid', message: `要迁往的项目不存在：${moveTo}` }
  if (target.archivedAt !== undefined) {
    /* 迁进归档项目 = 卡当场从看板消失，用户会以为迁成功了。 */
    return {
      ok: false,
      reason: 'invalid',
      message: `要迁往的项目「${target.name}」已归档，卡迁过去会看不见；先恢复它再迁`
    }
  }

  /*
   * 校验全过，才开始改。顺序：先改卡（有归宿），再删项目。
   * 反过来的话，中途抛错会留下一批指向不存在项目的孤儿卡。
   *
   * `seq` 不动（见函数头 `moved` 那段说明），所以 `from` 就是 `to`。
   */
  const moved: Array<{ id: string; from: number; to: number }> = []
  for (const c of affected) {
    moved.push({ id: c.id, from: c.seq, to: c.seq })
    c.projectId = moveTo
    c.updatedAt = Date.now()
  }
  projectCache.delete(id)
  if (!persist()) {
    /* 内存已改（卡迁走、项目已删），只是没落盘。按 `BoardWriteResult` 的口径如实报 `write-failed`。 */
    return { ok: false, reason: 'write-failed', message: '内存已迁移并删除，但写入 board.json 失败', moved }
  }
  return { ok: true, card: null, moved }
}

// ── 卡 CRUD ─────────────────────────────────────────────────────────────────

/**
 * 新建一张卡。
 *
 * `seq` / `id` / 时间戳由主进程铸，**不接受调用方指定**。
 *
 * 边界：
 *  - 标题为空：用 `'（未命名）'` 兜住而不是拒绝——草稿卡常常先落下来再补标题。
 *  - `creator.id` 缺失 / 空串：拒绝（`invalid`）。每张卡都要能回答「谁提的」。
 *  - `kind` / `column` 非法值：回落到 `req` / `clarify`，不拒绝——这类字段错了不影响
 *    这张卡的存在意义，回落比让用户重填一遍好。
 *  - 并发新建两张：见 `nextSeq()` 的说明（当前不会发生）。
 */
export function createCard(input: BoardCardCreate): BoardWriteResult<BoardCard> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const creator = sanitizeActor(input.creator)
  if (!creator) return { ok: false, reason: 'invalid', message: 'creator.id 不能为空' }

  const now = Date.now()
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const kind: BoardKind = BOARD_KINDS.includes(input.kind) ? input.kind : 'req'
  const column: BoardColumn = BOARD_ALL_COLUMNS.includes(input.column ?? 'clarify')
    ? (input.column ?? 'clarify')
    : 'clarify'
  const priority = BOARD_PRIORITIES.includes(input.priority as BoardPriority)
    ? (input.priority as BoardPriority)
    : undefined
  const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()) : []
  /*
   * 归属项目：**传了才写，缺省绝不补 `'default'`**。
   *
   * 补了会让 `persist()` 把 `projectId: 'default'` 落到每一张旧卡上，那是凭空改写用户数据
   * （理由与 `normalizeCard` 里同一条）。缺省由读取方按 `DEFAULT_PROJECT_ID` 解释，
   * 见 `cardsOfProject` 的过滤口径。
   *
   * **传了但项目不存在 → `invalid`**：`ensureLoaded` 的占位项目反推只对**文件里已有的卡**
   * 生效。新建时传一个从未出现过的 id，反推不出来 → 落盘就是一张指向不存在项目的孤儿卡
   * （那张卡在按项目筛选的界面上永远不会出现，看起来像建丢了）。
   *
   * 与 `kind` / `column` 的回落策略**故意不同**：那两个错了不影响卡的存在意义，回落比拒绝好；
   * 项目归属错了卡会「消失」，必须当场拒绝并说清哪个项目不存在。
   */
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  if (projectId && !projectCache.has(projectId)) {
    return { ok: false, reason: 'invalid', message: `项目不存在：${projectId}` }
  }

  const card: BoardCard = {
    id: randomUUID(),
    seq: nextSeq(),
    title: title || '（未命名）',
    kind,
    column,
    // 缺省 = 草稿（协议约定）：手工新建的卡先落在第 1 列当草稿，点确认才成真卡。
    draft: input.draft !== false,
    dragged: false,
    createdAt: now,
    updatedAt: now,
    // 新建卡就落在当前列，此刻即「进列时刻」。停滞天数从此刻开始算。
    enteredColumnAt: now,
    comments: [],
    decisions: [],
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    ...(priority ? { priority } : {}),
    ...(tags.length ? { tags } : {}),
    ...(typeof input.sessionId === 'string' && input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(typeof input.sessionTitle === 'string' && input.sessionTitle ? { sessionTitle: input.sessionTitle } : {}),
    ...(sanitizeActor(input.owner) ? { owner: sanitizeActor(input.owner) } : {}),
    ...(projectId ? { projectId } : {}),
    creator
  }
  cache.set(card.id, card)
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card }
  }
  return { ok: true, card }
}

/**
 * 更新卡（部分字段）。找不到返回 `not-found`。
 *
 * **只改传了的字段**：`undefined` 的键不动。`priority: null` 表示「取消优先级」，
 * 与「不改」（不传）区分开——这两种语义压成一种的话，用户清不掉优先级。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **已结项的卡** → `invalid`，什么都不改。结项是终态。
 *  - `tags` 传空数组 → 清空标签（整体替换，不是合并）。
 *  - `title` 传空串 → 回落 `'（未命名）'`（与 `createCard` 同口径，不让卡变成无标题）。
 *  - `column` 传入非法值 → `invalid` 拒绝。**与 `createCard` 的回落不同**：新建时字段
 *    还没意义，改列是明确动作，静默改成别的列会让卡「跳」到用户没选的地方。
 */
export function updateCard(input: BoardCardUpdate): BoardWriteResult<BoardCard> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const g = writableCard(input.id)
  if (!g.card) return g.reject
  const c = g.card

  if (typeof input.title === 'string') c.title = input.title.trim() || '（未命名）'
  if (BOARD_KINDS.includes(input.kind as BoardKind)) c.kind = input.kind as BoardKind
  if (input.column !== undefined) {
    /* 用全部列：`updateCard` 也是「移到已取消」的一条可能路径（AI 不经过它，但脚本/界面可能）。 */
    if (!BOARD_ALL_COLUMNS.includes(input.column)) {
      return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(input.column)}` }
    }
    // 走 updateCard 改列也要维护「进列时刻」，否则停滞天数不会归零（见协议里 enteredColumnAt 的说明）。
    if (c.column !== input.column) {
      c.column = input.column
      c.enteredColumnAt = Date.now()
    }
  }
  if (typeof input.draft === 'boolean') c.draft = input.draft
  if (typeof input.dragged === 'boolean') c.dragged = input.dragged
  if (input.owner === null) delete c.owner
  else if (sanitizeActor(input.owner)) c.owner = sanitizeActor(input.owner)
  if (typeof input.description === 'string') c.description = input.description
  if (input.priority === null) delete c.priority
  else if (BOARD_PRIORITIES.includes(input.priority as BoardPriority)) c.priority = input.priority as BoardPriority
  if (Array.isArray(input.tags)) c.tags = input.tags.filter((t): t is string => typeof t === 'string' && !!t.trim())

  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 删卡。
 *
 * **AI 没有这个入口**（五条黑名单之一）：`board_*` 工具里没有删卡工具，
 * 所以这条函数只被渲染层 IPC 调用，那里恒为人类身份。参数 `caller` 仍然校验一遍，
 * 不靠「反正只有人类能调」的约定——约定会随重构失效，检查不会。
 *
 * 边界：
 *  - 卡不存在 → `not-found`。
 *  - 已结项的卡 → 允许删（结项后卡还在文件里，用户要能清掉）。
 *  - **删卡不删提交**：提交属于 git 仓库，与卡无关。
 */
/**
 * 移入回收站（**软删**）。卡仍在 `board.json` 里，只是带上 `discardedAt`。
 *
 * ## 为什么函数名还叫 `deleteCard`
 *
 * 渲染层 `boardApi().remove` 一路调到这里，而前端语义就是「移到回收站」——
 * `BoardPane` 的原话：「移到回收站（**软删除**）。入口在卡面右上角 ⋯ 菜单。… 成功后带一个撤销 toast」。
 * 改成 `trashCard` 会让 IPC 通道与 preload 都跟着改，而前端不动。**名字保守、行为改对。**
 *
 * 早先这里是硬删（`cache.delete(id)`），与前端语义冲突：用户点「移到回收站」，
 * 卡被真删了，连撤销都无从谈起。
 *
 * ## 边界
 *  - 卡不存在 → `not-found`。
 *  - **已结项的卡 → `invalid`**（互斥）。结项 =「做完了、留作历史」，回收站 =「这条我不做了」，
 *    语义互斥，一张卡不能同时是两者。早先允许删结项卡（「用户要能清掉」），
 *    那个出口现在改由 `reopen` 后再丢、或 M3 的 `purge` 永久删承担。
 *  - **已在回收站 → `invalid`**（幂等失败，与 `archiveProject` 同口径）。静默成功会让用户
 *    以为「又丢了一次」刷新了时间戳，而 `discardedAt` 描述的是「什么时候丢的」，不该被改写。
 *  - **不 `cache.delete`**，也**不动 `seq` / `column`**：恢复时要回原列、号不变。
 *  - **删卡不删提交**：提交属于 git 仓库，与卡无关。
 */
export function deleteCard(id: string, caller?: BoardCaller): BoardWriteResult<null> {
  ensureLoaded()
  const denied = requireHuman<null>(caller, '删卡')
  if (denied) return denied
  const c = cache.get(id)
  if (!c) return { ok: false, reason: 'not-found', message: `没有这张卡：${id}` }
  /*
   * 这里**不用** `writableCard`：它现在会把回收站里的卡也拦掉（默认 `allowDiscarded=false`），
   * 而「已经在回收站」要给出比「先恢复再操作」更准确的一句话。
   * 结项判断仍走 `isClosed`，顺序上先判结项（同 `isDiscarded` 的注释）。
   */
  if (isClosed(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: '已结项的卡不能移到回收站（结项即留作历史；要先退回看板请用「重新打开」）'
    }
  }
  if (isDiscarded(c)) {
    return { ok: false, reason: 'invalid', message: '这张卡已经在回收站里' }
  }
  const now = Date.now()
  c.discardedAt = now
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已移入回收站，但写入 board.json 失败' }
  }
  return { ok: true, card: null }
}

/**
 * 确认草稿卡：`draft` / `dragged` 清掉，并前进一列（末列不动）。
 *
 * **五条黑名单之一：只有人能确认草稿卡**（`draft → 真卡` 是人的动作）。
 *
 * 边界：
 *  - 卡不存在 → `not-found`。
 *  - 已结项 → `invalid`。
 *  - 已经在末列（`building`）→ 原地不动，只清标记。此时**不刷新 `enteredColumnAt`**：
 *    列没变就不该把停滞天数清零，否则点一次确认那张卡永远显示「刚进列」。
 *  - 非草稿卡也能调（幂等）：清标记 + 前进一列。界面上的「确认产物」走的就是这条。
 */
export function confirmDraft(id: string, caller?: BoardCaller): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const denied = requireHuman<BoardCard>(caller, '确认草稿卡')
  if (denied) return denied
  const g = writableCard(id)
  if (!g.card) return g.reject
  const c = g.card

  const now = Date.now()
  c.draft = false
  c.dragged = false
  const idx = columnIndex(c.column)
  if (idx >= 0 && idx < BOARD_COLUMN_ORDER.length - 1) {
    c.column = BOARD_COLUMN_ORDER[idx + 1]
    c.enteredColumnAt = now
  }
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * **换列的核心：校验 + 改内存，不写盘、不发广播。**
 *
 * 抽出来是为了让 `setColumn`（只换列）与 `setColumnWithNote`（换列 + 写一条退回依据评论）
 * 共用**同一份**校验。两份校验迟早漂，漂的方向是「有一条路径放行了不该放行的」
 * ——仓库明写的禁则，所以这里不是「为了少写几行」而拆。
 *
 * 调用方有两种，各自负责剩下的两件事（追加评论、`persist()`）：
 *  - `setColumn`：不改评论，直接 `persist()`；
 *  - `setColumnWithNote`：追加一条 `systemNote: 'rollback'` 的评论，再 `persist()`。
 *
 * 返回 `{ card }` 表示内存已改好、可以继续；`{ reject }` 表示原样返回给调用方。
 * **失败时签名为 `BoardWriteResult<BoardCard>`**（与各写入口一致）。
 *
 * 边界全在 `setColumn` 的文档里（非法列名 / 卡不存在 / 已结项 / AI 一格 / AI 禁 cancel）；
 * 这里只多一条：**内存改动前的所有校验都已完成**，返回 `{card}` 后调用方不必再检查什么。
 */
function applySetColumn(
  cardId: string,
  column: BoardColumn,
  dragged: boolean,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): { card: BoardCard; reject?: undefined } | { card?: undefined; reject: BoardWriteResult<BoardCard> } {
  const g = writableCard(cardId)
  if (!g.card) return g
  const c = g.card
  /*
   * 校验用**全部列**（四列链 + cancel）：前端点「移到已取消」传的就是 `'cancel'`
   * （`BoardPane` 的 `moveCardToCancel`），用 `BOARD_COLUMN_ORDER` 会把它拒成
   * 「不是合法的列名」——那正是真机上最明显的一处失效。
   */
  if (!BOARD_ALL_COLUMNS.includes(column)) {
    return { reject: { ok: false, reason: 'invalid', message: `不是合法的列名：${String(column)}` } }
  }
  const from = columnIndex(c.column)
  const to = columnIndex(column)
  if (!isHuman(caller)) {
    /*
     * AI 不能用「已取消」。`columnIndex('cancel') === -1`（它只查四列链），
     * 所以 `from < 0 || to < 0` 就已经把它排除了；但**必须显式拒绝并说明**——
     * 否则代码会落到下面的「跨了 N 格」分支（`from === -1` 时 `to - from > 1` 恒真），
     * 给 AI 一句「跨了 5 格」的误导消息，它会以为「少推几格就行」而反复尝试。
     *
     * 语义理由：「不做」是人的判断，不是模型推断的结果。AI 要标注不做，
     * 应该提一条决策或评论说明理由，由人来点那个按钮。
     */
    if (from < 0 || to < 0) {
      return {
        reject: {
          ok: false,
          reason: 'forbidden',
          message:
            '「已取消」是人的判断，AI 不能用它。要标注不做，请提一条决策或评论说明理由，由用户本人移到已取消。'
        }
      }
    }
    if (to - from > 1) {
      return {
        reject: {
          ok: false,
          reason: 'forbidden',
          message: `AI 往前只能推一格（${c.column} → ${column} 跨了 ${to - from} 格）；往回不限，跨格往前要用户本人拖`
        }
      }
    }
  }
  const now = Date.now()
  if (c.column !== column) {
    c.column = column
    c.enteredColumnAt = now
  }
  c.dragged = dragged === true
  c.updatedAt = now
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '换列')
  return { card: c }
}

/**
 * 换列（拖动 / AI 往前推一格 / AI 回退）。
 *
 * ## 五条黑名单之一：往前只能推一格
 *
 * `forward = target - current`：
 *  - `forward > 1` → 拒绝（`forbidden`）。往前跳格等于绕过确认门。
 *  - `forward <= 0`（往回 / 原地）→ **不限**，可以跨格（方案 D13）。
 *    理由：往回跨格只是把事交回给人，方向是安全的。
 *
 * 人类调用不受这条限制（人在界面上拖到哪都是他的决定）。
 *
 * 边界：
 *  - 非法列名 → `invalid`。
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - 列没变（原地拖）→ 允许，**不刷新 `enteredColumnAt`**（拖回原列不该重置停滞计时）。
 *
 * 校验与内存改动在 `applySetColumn`（与 `setColumnWithNote` 共用），本函数只负责落盘。
 */
export function setColumn(
  cardId: string,
  column: BoardColumn,
  dragged: boolean,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = applySetColumn(cardId, column, dragged, caller, claimFrom)
  if (!g.card) return g.reject
  const c = g.card
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * **换列 + 记一条退回依据**，只落盘一次、只广播一次。
 *
 * ## 为什么必须合成一次 `persist()`
 *
 * 若拆成「先 `setColumn` 再 `addComment`」：
 *  - 顺序正：中间落盘 + 广播一次 → 别的窗口先看到「列变了、没有依据」，再看到「依据补上了」。
 *  - 顺序反：换列被拒（跨格 `forbidden`）时评论已经写进去 → 留下一条「有依据但没退」的孤儿评论。
 * 两者都是用户能看见的半途状态。合成之后要么全成、要么全不成。
 *
 * ## 为什么不能复用 `addComment`
 *
 * `addComment` 自己会 `persist()` 一次，而且会 `enqueueBoardComment(c, comment)` 起唤醒队列。
 * 退回依据是**系统留痕**，不该唤醒会话去处理它（那会让 AI 对着自己的依据再回一轮）。
 * 所以这里直接构造一条 `systemNote: 'rollback'` 的评论塞进 `c.comments`——
 * 与 `addComment` 里那段构造评论的代码是同一形状，但**故意不带入队**。
 * 协议里 `BoardCommentInput.systemNote` 的注释写明「人写评论不传」，正是这个用途。
 *
 * ## 边界
 *
 * - 全部换列校验走 `applySetColumn`（**不在这里复制**）：非法列名 / 卡不存在 / 已结项 /
 *   AI 一格 / AI 禁 cancel，任何一条被拒时**评论一个字都不写**。
 * - `note.body` trim 后为空 → 直接走 `setColumn`（没依据可写，不该凭空塞一条空评论）。
 * - `note` 的 `authorId` / `authorName` 由调用方给（`runBoardMove` 用 `aiCaller(ctx)`）。
 */
export function setColumnWithNote(
  cardId: string,
  column: BoardColumn,
  note: { authorId: string; authorName: string; body: string },
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const body = typeof note?.body === 'string' ? note.body.trim() : ''
  const authorId = typeof note?.authorId === 'string' ? note.authorId.trim() : ''
  /* 没有依据可写 → 退回普通换列（不要让调用方各判一次「reason 空不空」）。 */
  if (!body || !authorId) return setColumn(cardId, column, false, caller, claimFrom)

  const g = applySetColumn(cardId, column, false, caller, claimFrom)
  if (!g.card) return g.reject
  const c = g.card

  /*
   * 追加系统留痕评论。写在 `applySetColumn` 之后：换列已被接受，评论不可能白写。
   *
   * `systemNote: 'rollback'` 是协议里已有的值域（`BoardComment.systemNote`），
   * 语义就是「系统写入的退回依据」，因此**不需要新增协议字段**。
   */
  c.comments.push({
    id: randomUUID(),
    authorId,
    authorName: typeof note.authorName === 'string' && note.authorName.trim() ? note.authorName.trim() : authorId,
    createdAt: Date.now(),
    body,
    systemNote: 'rollback',
    /* 退回依据是系统代笔的事件（与 `systemNote` 分工见协议 `BoardComment.kind`）：细类看
       `systemNote`（'rollback'），上位类别是 `event`。这里与 `addComment` 的推导口径一致。 */
    kind: 'event'
  })
  c.updatedAt = Date.now()

  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 撤销一次「推进到下一列」：把 `column` / `enteredColumnAt` / `dragged` 一并还原。
 *
 * ## 为什么不能复用 `setColumn` 或 `updateCard`
 *
 * 两者都会在「列变了」时把 `enteredColumnAt` 刷成 `Date.now()`
 * （`setColumn` 见上方 `if (c.column !== column)`；`updateCard` 里同一段），
 * 并且 `setColumn` 必然重写 `dragged`。撤销回原列，恰恰最不该动这两点：
 *  - `enteredColumnAt` 被刷新 → 停滞天数归零，「这张卡在列里待了 12 天」这个事实被抹掉；
 *  - `dragged` 被置 true → 卡面冒出「手工改列，未确认」徽标，还得多点一次「确认留在此列」。
 * 所以撤销是「还原一个快照」，不是「再做一次换列」。`BoardCardUpdate` 也没有
 * `enteredColumnAt` 这个字段，走 `update` 拼不出来。
 *
 * ## 为什么做成一个服务函数而不是渲染层连调两次 IPC
 *
 * 渲染层若先 `setColumn` 再 `update`，中间有一次落盘 + 一次 `emitChanged()` 广播：
 * 别的窗口会先看到「列变了、时间戳归零、待确认」，再看到「标记清了」。
 * 合成一个函数后只有一次内存改动、一次 `persist()`、一次广播。
 *
 * ## 竞态校验（**这条是安全阀，不能省**）
 *
 * 撤销入口挂在 8 秒的 toast 上，这期间用户可能已经对同一张卡做了别的操作
 * （又推一次、拖走、进详情改列）。撤销是**回写旧快照**，盲写会把用户后来的操作覆盖掉。
 * 所以调用方必须传 `expectColumn`（撤销时卡应该还在的那一列），
 * 当前列已经不是它就拒绝（`conflict`）——**放弃撤销比覆盖用户的新操作好**。
 *
 * ## 边界
 *  - 卡不存在 → `not-found`；已结项 → `invalid`（结项的卡不许被撤销动作改列）。
 *  - `expectColumn` 与当前列不符 → `conflict`，带 `card` 让界面显示现状。
 *  - `column` 非法 → `invalid`。
 *  - `enteredColumnAt` 传 `undefined` = **删掉该字段**（回到老数据的「缺省」口径，
 *    `daysInColumn` 会回退到别的判据）。传数字才写。这是有意的：撤销要还原「当时有没有」，
 *    而不是统一填一个时间。
 *  - **不动 `updatedAt` 的旧值**：见下面那段注释——它答「有人在管吗」，撤销本身也是一次活动。
 */
export function restoreColumn(
  cardId: string,
  snapshot: { column: BoardColumn; enteredColumnAt?: number; dragged?: boolean },
  expectColumn?: BoardColumn
): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (!snapshot || !BOARD_ALL_COLUMNS.includes(snapshot.column)) {
    return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(snapshot && snapshot.column)}` }
  }
  if (expectColumn !== undefined && c.column !== expectColumn) {
    return {
      ok: false,
      reason: 'conflict',
      message: `这张卡现在在「${c.column}」，不在撤销时的那一列，未还原（避免覆盖你后来的操作）`,
      card: c
    }
  }
  c.column = snapshot.column
  if (typeof snapshot.enteredColumnAt === 'number' && Number.isFinite(snapshot.enteredColumnAt)) {
    c.enteredColumnAt = snapshot.enteredColumnAt
  } else {
    delete c.enteredColumnAt
  }
  /* `dragged` 是必选布尔（`normalizeCard` 缺省为 false），直接赋值即可；
     快照没给（`undefined`）就落到 false，与读盘口径一致。 */
  c.dragged = snapshot.dragged === true
  /*
   * **`updatedAt` 不还原成旧值**。
   *
   * 它答的是「这张卡有人在管吗」（协议 `BoardCard.updatedAt` 的注释），
   * 而「用户点了推进又撤销」本身就是一次真实的人为动作 —— 把它退回旧值等于声称
   * 「从没人碰过这张卡」，那是伪造。停滞看的是 `enteredColumnAt`（这一列里待了多久），
   * 与 `updatedAt` 各答一件事，撤销只需要修前者。
   */
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已还原，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 加一条评论（支持 `parentId` 回复，规则见协议里 `BoardComment.parentId`）。
 *
 * ## 三层规则（本函数执行）
 *
 * 1. **`parentId` 必须指向同一张卡上存在的评论**，否则 `invalid`。
 *    为什么必须同卡：`parentId` 是这张卡内部的关系，跨卡引用会在界面上画出一条
 *    指向不存在的父节点（那张卡的评论列表里根本没有它）。
 * 2. **最多两级**：指向一条二级评论时，自动上挂到它的**一级父**，不报错。
 *    理由：用户点「回复」就是要说话，被拦会莫名其妙；而渲染三层嵌套没有意义。
 * 3. **回复已解决的一级评论 → 把那条 `resolved` 改回 `false`**。
 *    理由（用户原话）：「AI 标了可能标错，或者改得不对，这时要能在同一处继续说」。
 *    不重开的话 AI 以为已解决就不会再处理。
 *    **二级自身不参与 resolved**：它只是回复内容，写上的 `resolved` 一律不落。
 *
 * ## 边界
 *
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - `authorId` 为空 → `invalid`（每条评论都要能回答「谁写的」）。
 *  - `body` 为空 → **允许**（占位评论）。拦掉会让「先建一条再编辑」做不了。
 *  - `systemNote` 只有系统留痕传（如「按建议退回」）。它不受三段模板校验管（见协议注释）。
 *  - **`parentId` 指向自己是不可能的**（新评论 id 此刻才生成），不需要防自环。
 *  - **并发**：IPC 与工具都串行进入，不存在两条回复同时读到同一份 `comments` 的情况。
 *
 * ## ⚠️ 将来必做（第二步的约束，本轮**不实现**）
 *
 * **AI 自己写的评论不应触发「唤醒认领会话」。**
 *
 * 不堵这个，会出现死循环：AI 回复某条评论 → 那条评论的卡片/会话被唤醒 → AI 又读到
 * 新评论 → 再回复一次。判断依据是 `authorId`：`authorId` 属于 AI（非 `user`）的评论，
 * 投递到会话时不得触发唤醒。
 *
 * 现在没有唤醒机制，所以这条只是记录。**实现唤醒时若漏了它，症状是「AI 自问自答停不下来」**，
 * 而不是报错——所以写在这里，不在代码里留一个空的 if。
 */
export function addComment(
  cardId: string,
  input: BoardCommentInput,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const authorId = typeof input?.authorId === 'string' ? input.authorId.trim() : ''
  if (!authorId) return { ok: false, reason: 'invalid', message: 'authorId 不能为空' }

  /*
   * 评论类型（`kind`）**按 caller 推导，不由参数随便决定**（与 `authorId` 同源的安全考量：
   * 身份由主进程构造，类别也就跟着身份走，模型 / 渲染层无法自封）：
   *  - 人 → `note`
   *  - AI 且带 `systemNote` → `event`（系统代笔的留痕，如退回依据）
   *  - AI 其他 → `report`
   *
   * 入参 `kind` 只在**允许范围**内生效：人类恒 `note`（传别的忽略）；AI 传 `note`
   * 视为「把 AI 的东西伪装成人话」直接拒（`invalid`）；AI 传 `report`/`event` 才被采纳。
   * `systemNote` 优先于入参 `kind`：带了 `systemNote` 就一定是系统事件，不因入参写 `report` 而变。
   */
  const human = isHuman(caller)
  if (!human && input?.kind === 'note') {
    return { ok: false, reason: 'invalid', message: 'AI 不能把评论写成 kind=note（那是人话，AI 不能伪装）' }
  }
  const kind: NonNullable<BoardComment['kind']> = human
    ? 'note'
    : input.systemNote
      ? 'event'
      : input.kind === 'report' || input.kind === 'event'
        ? input.kind
        : 'report'

  /*
   * 解析 parentId（三层规则 1 + 2）。
   *
   * 先按「输入的 parentId」找到那条评论；若它自己还有 parentId，就把目标改成它的父。
   * 只上挂一层：二级的父一定是一级（规则 2 保证了这个不变量），所以不需要循环。
   */
  const rawParent = typeof input?.parentId === 'string' ? input.parentId.trim() : ''
  let parentId: string | undefined
  let parent: BoardComment | undefined
  if (rawParent) {
    const target = c.comments.find((x) => x.id === rawParent)
    if (!target) {
      return {
        ok: false,
        reason: 'invalid',
        message: `回复的目标评论不存在（id: ${rawParent}）；它必须在这张卡上`
      }
    }
    if (target.parentId) {
      // 目标是二级 → 挂到它的一级父上（规则 2，不报错）
      parentId = target.parentId
      parent = c.comments.find((x) => x.id === target.parentId)
      /*
       * 父找不到是数据损坏（目标有 parentId 但那条不存在，手改文件才会出现）。
       * 这时**不上挂、也不拒绝**：挂成一级会让回复脱离上下文，拒绝会让用户说不成话。
       * 选择挂到 target 自己（保持用户的意图），并留一个可查的痕迹。
       */
      if (!parent) {
        parentId = target.id
        parent = target
        /*
         * 损坏数据的痕迹。**必须带齐三个 id**，否则拿到这行警告也不知道是哪条：
         *  - 卡 id：`board.json` 里 cards 数组靠它找；
         *  - 评论 id：出错的那条（它身上挂着一个指向空处的 parentId）；
         *  - 缺失的父 id：能直接确认「是父被删了」还是「parentId 被写错了」。
         * 只打「某条评论的 parentId 不存在」等于把排查重新做一遍。
         */
        console.warn(
          `[board] 数据损坏：卡 ${c.id} 的评论 ${target.id} 的 parentId 指向不存在的评论 ${target.parentId}；` +
            `本次回复已挂到该评论自身（不拒绝、不降级为一级）`
        )
      }
    } else {
      parentId = target.id
      parent = target
    }
  }

  const now = Date.now()
  const isReply = !!parentId
  const comment: BoardComment = {
    id: randomUUID(),
    authorId,
    authorName:
      typeof input.authorName === 'string' && input.authorName.trim() ? input.authorName.trim() : authorId,
    createdAt: now,
    body: typeof input.body === 'string' ? input.body : '',
    ...(parentId ? { parentId } : {}),
    /*
     * `resolved` 只落在一级评论上。二级（回复）不承载解决状态——
     * 传了也不落，否则界面上会同时有「一级已解决」和「它的一条回复也已完成」两种状态，
     * 读的人不知道该看哪个。
     */
    ...(!isReply && input.resolved === true ? { resolved: true } : {}),
    ...(input.systemNote ? { systemNote: input.systemNote } : {}),
    /* 类别由上面的 caller 推导（见函数体开头），不由入参直传。总是写：新数据统一带上。 */
    kind
  }
  c.comments.push(comment)

  /*
   * 规则 3：回复已解决的一级评论 → 重开它。
   *
   * 注意 `parent` 一定是一级（把二级上挂之后拿到的是它的父），所以这里不用再判层。
   * 这一步在 push 之后做：即使重开失败（父不存在）也不影响评论本身落盘。
   *
   * ⚠️ **本函数不做任何 resolve（关闭评论）的动作，也不在这里判「AI 能不能关」。**
   * 「回复即关闭」由工具层 `runBoardComment` 调 `setCommentResolved` 完成，
   * 而那里的权限判定只有一处：`aiMayResolveComment`。
   * 谁将来想在这里顺手关掉评论，必须走同一个函数——**不要在本文件里另写一份条件**，
   * 两份条件迟早漂，漂的方向是「有一处放行了不该放行的」。
   */
  if (parent && parent.resolved === true) parent.resolved = false

  /*
   * 认领 + 入队（方案第二步）。
   *
   * 顺序：**先认领，后入队**。入队要看 `claims` 决定唤醒谁——先认领才能让
   * 「某个会话第一次在这张卡上写评论」这次就认领成功，而不是要写两条才生效。
   *
   * 入队只收人写的（`enqueueBoardComment` 内部判 `authorId === 'user'`），AI 写的不进队列。
   */
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写评论')

  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  /*
   * 入队放在 persist **之后**：队列是内存态、会立刻起定时器，而落盘失败时那张评论
   * 本该「不存在」。先入队再落盘的话，写盘失败也会唤醒会话去处理一条没存下来的评论。
   */
  enqueueBoardComment(c, comment)
  return { ok: true, card: c }
}

/**
 * AI 能不能关掉这条评论？**唯一的判定处**（`addComment` 的自动 resolve 与
 * `setCommentResolved` 都调它，不许各写一份）。
 *
 * ## 规则（W7 收窄后）
 *
 * 目标是**别人**写的 → 能。
 * 目标是**自己**写的 → 只有当「**这条评论下面有人的回复**」时才能。
 *
 * 为什么最初一律禁止、现在要收窄：两条规则撞了。
 *  - 「AI 不能 resolve 自己写的」防的是「AI 写完自己盖章，没经过人」；
 *  - 「回复即 resolve」要求 AI 回复后把被回复那条关掉。
 * 场景是：AI 写报告 → **人回复它**（那条报告被重开）→ AI 再回复并关闭。
 * 一律禁止的话，AI 的回复写进去了，而那条报告**永远显示未解决**——
 * 闭环断在最后一步，人得手动再点一次。
 *
 * 收窄后的判据正好守住原来的要点：**这次有人参与过**（有人回复了它）才允许 AI 关闭。
 *
 * ## 判据怎么算
 *
 * 「这条评论下面有没有 `authorId === 'user'` 的回复」——直接用评论列表扫一遍，
 * 不新增字段。为什么不加字段（如 `humanTouched`）：那是**派生状态**，两处写必然漂
 * （一处忘了置位就永久错），而扫列表的代价是几十条评论的一次遍历，可忽略。
 *
 * ## 边界
 *
 *  - 评论列表里被删掉的回复不算（`comments` 是唯一事实）。
 *  - 「人的回复」只认 `authorId === 'user'`：其他角色（成员）的回复算 AI 侧，
 *    因为本阶段只有「用户本人」代表人类裁决。
 *  - 返回值是布尔，不返回原因——错误消息由调用方按场景写（工具层与界面层措辞不同）。
 */
function aiMayResolveComment(card: BoardCard, target: BoardComment, caller?: BoardCaller): boolean {
  if (isHuman(caller)) return true
  // 别人写的：随便关（AI 只能关掉别人的东西，本来就是这条规则的方向）。
  if (target.authorId !== caller?.id) return true
  // 自己写的：受理过人的回复才能关。
  return card.comments.some((x) => x.parentId === target.id && x.authorId === 'user')
}

/**
 * 把某条**一级评论**标为已解决 / 未解决。
 *
 * ## 为什么单独一个函数而不是复用 addComment
 *
 * 「只改不回复」是真实路径（AI 改完代码、没什么可说）。让它必须写一条评论才能 resolve，
 * 会逼出一堆「已处理」的空评论。
 *
 * ## 规则
 *
 *  - **只对一级有效**：二级返回 `invalid`。二级不承载解决状态，给它标 resolved 会让
 *    界面出现一个读不懂的状态（协议里写明了）。
 *  - **能不能关由 `aiMayResolveComment` 判**（人一律能；AI 关自己的评论要求人的回复到过）。
 *    判定只写在那一个函数里——`addComment` 的自动 resolve 与这里共用它。
 *    判据见 `caller`：`isHuman` 时放行一切，AI 时检查 `authorId !== caller.id`。
 *  - 评论不存在 → `not-found`；卡已结项 → `invalid`（走 `writableCard`）。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - 已经是 `resolved: true` 再标一次 → 成功（幂等），`updatedAt` 刷新。
 *  - `note` 只是回执说明，**不写进评论正文**：改写别人写的内容会让留痕失真。
 *    要留说明请用 `systemNote` 另写一条（那是明确标注为系统留痕的）。
 */
export function setCommentResolved(
  cardId: string,
  commentId: string,
  resolved: boolean,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const target = c.comments.find((x) => x.id === commentId)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有这条评论：${commentId}` }
  if (target.parentId) {
    return {
      ok: false,
      reason: 'invalid',
      message: '这是一条回复（二级评论），不承载解决状态；要标记请针对它的一级评论'
    }
  }
  if (!aiMayResolveComment(c, target, caller)) {
    return {
      ok: false,
      reason: 'forbidden',
      message:
        '不能把你自己刚写的评论标为已解决；收到人的回复后再关闭它（人回复过之后，AI 就能关）'
    }
  }
  target.resolved = resolved === true
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 删一条评论。
 *
 * ## 权限：只有人能删（AI 不能）
 *
 * 这是五条黑名单里「不能改人写的内容」的直接延伸，而且是**最强的那种改**——
 * 删掉之后连「AI 说错了什么」都无从查起。留痕是这张看板存在的理由（`board.json` 是事实源），
 * AI 有权抹掉留痕的话，留痕就不可信了。同理也不给 AI 删自己的评论（那也算抹留痕）。
 *
 * ## 二级回复怎么处置：**一起删掉**
 *
 * 三个选择，我选了连带删：
 *
 *  1. **连带删掉**（选它）
 *  2. 把二级挂到一级父上（`parentId` 重指）—— 但「回复 A 的话」被挂到「问 A 的问题」下面，
 *     读起来是答非所问，等于把留下的那条也弄坏
 *  3. 把二级提成一级 —— 一条「同意」「已改」变成独立的意见，语义彻底走失
 *
 * 连带删的关键理由是**语义完整**：「回复」的存在意义就是「针对那条」。父不在，
 * 剩下的半截对话没有任何可读性，而重新挂接只是在制造一条看起来正常、实际答非所问的记录
 * ——比删掉更糟。删除是有损的，但它是**看得出来的**有损（评论数少了），
 * 挂接是**看不出来的**失真。
 *
 * 删之前把连带的条数回给调用方（`removed`），界面可以提示「连同 2 条回复一起删了」，
 * 用户至少知道自己删掉了多少。
 *
 * ## 状态字段
 *
 * 删掉的评论直接消失，`resolved` / `queuedAt` 随它一起没了——不影响其它评论。
 * 父评论被删导致的无主二级评论**不该存在**（上面已连带删），所以不需要清理悬空 `parentId`。
 * 队列那边也不动：`PendingBoardComments.comments` 里可能还有它，但 flush 时会按活卡取摘要，
 * 而 `buildCommentDigest` 用队列里的快照渲染——留一条已删评论到下一轮只会让 AI 去 `board_get`
 * 时找不到它，属于「多问一句」，不影响正确性；为它去回扫队列收益不成比例。
 *
 * 边界：卡不存在 → `not-found`；已结项 → `invalid`；评论不存在 → `not-found`。
 */
export function removeComment(
  cardId: string,
  commentId: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> & { removed?: number } {
  const denied = requireHuman<BoardCard>(caller, '删评论')
  if (denied) return denied
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const target = c.comments.find((x) => x.id === commentId)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有这条评论：${commentId}` }
  // 目标若是二级，它的「下级」不存在（层级只有两级），只需删它自己。
  const ids = new Set([commentId, ...c.comments.filter((x) => x.parentId === commentId).map((x) => x.id)])
  c.comments = c.comments.filter((x) => !ids.has(x.id))
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c, removed: ids.size }
}

// ── 决策 ────────────────────────────────────────────────────────────────────

/**
 * 加一条决策。
 *
 * ## 三条硬校验（都在写入侧，不能只靠界面）
 *
 * 1. **`reason` 不能空**（`C-reason`）。只有结论没有理由的决策一周后没有价值，
 *    还会被后来的 AI 当成依据。界面拦了不够——AI 也走这条路。
 * 2. **`conclusion` / `scope` 不能空**。没结论的决策无法执行；没范围的决策查不出来
 *    （`scope` 是反查的索引键）。
 * 3. **AI 只能写 `proposed`**（五条黑名单之三，见 `C-ai-no-confirm`）。
 *    人写 `confirmed` 放行——「你自己想到的决定，直接写进来就是已确认」。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `status` 传 `superseded` 但没 `supersedes` → `invalid`。一条「被取代」却不说是被谁取代的
 *    决策，读者无法顺着找到新的那条，等于把结论弄丢。
 *  - `stage` 非法 → 回落 `detail`（不回退）。回落方向选「最不激进」的那个：
 *    误判成 `semantic` 会让卡被建议退回澄清，误判成 `detail` 只是少一次建议。
 *  - 卡已结项 → `invalid`。结项后不能再改结论。
 */
export function addDecision(
  cardId: string,
  input: BoardDecisionInput,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card

  const conclusion = typeof input?.conclusion === 'string' ? input.conclusion.trim() : ''
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : ''
  const scope = typeof input?.scope === 'string' ? input.scope.trim() : ''
  if (!conclusion) return { ok: false, reason: 'invalid', message: '决策的结论不能为空' }
  if (!reason) return { ok: false, reason: 'invalid', message: '决策的理由不能为空（只有结论没法复用）' }
  if (!scope) return { ok: false, reason: 'invalid', message: '决策的生效范围（scope）不能为空' }

  const status: BoardDecision['status'] = input.status === 'confirmed' ? 'confirmed' : input.status === 'superseded' ? 'superseded' : 'proposed'
  if (status === 'confirmed') {
    const denied = requireHuman<BoardCard>(caller, '把决策写成「已确认」')
    if (denied) return denied
  }
  if (status === 'superseded' && !(typeof input.supersedes === 'string' && input.supersedes.trim())) {
    return { ok: false, reason: 'invalid', message: '标为「已失效」时必须给出被哪条决策取代（supersedes）' }
  }

  const stage: BoardDecision['stage'] =
    input.stage === 'semantic' || input.stage === 'scope' ? input.stage : 'detail'
  const now = Date.now()
  const decision: BoardDecision = {
    id: randomUUID(),
    conclusion,
    ...(typeof input.rejected === 'string' && input.rejected.trim() ? { rejected: input.rejected.trim() } : {}),
    reason,
    scope,
    stage,
    status,
    ...(status === 'superseded' ? { supersedes: input.supersedes!.trim() } : {}),
    // 谁定的：人类调用恒为 'user'；AI 调用记它自己的 id（角色 id），不冒名顶替。
    decidedBy: isHuman(caller) ? 'user' : (caller?.id ?? 'user'),
    createdAt: now
  }
  // 顺序约定「按 createdAt 升序」，新条目追加在末尾即可满足（createdAt 单调）。
  c.decisions = [...(c.decisions ?? []), decision]
  c.updatedAt = now
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写决策')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 改一条决策的状态（确认 / 否掉 / 标失效）。
 *
 * ## 五条黑名单之三：AI 不能把决策改成 `confirmed`
 *
 * 与 `addDecision` 同一个判据，但**这里更容易漏**：`addDecision` 时 AI 只写 `proposed`，
 * 而「把已有的一条升成已确认」是一个独立的越权路径。两条路都拦才算拦住了。
 *
 * ## 五条黑名单之五：AI 不能改人写的决策
 *
 * `decidedBy === 'user'` 的决策，AI 一律不能动（连改成 `superseded` 也不行）。
 * 判据用 `decidedBy` 而不是「谁在调」：人写的决策归人，AI 写的归 AI。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 决策不存在 → `not-found`。
 *  - `status` 非法 → `invalid`。
 *  - `superseded` 没给 `supersedes` → `invalid`（同 `addDecision`）。
 *  - 卡已结项 → `invalid`。
 */
export function setDecisionStatus(
  cardId: string,
  decisionId: string,
  input: BoardDecisionStatusInput,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const list = c.decisions ?? []
  const d = list.find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }

  const status = input?.status
  if (status !== 'proposed' && status !== 'confirmed' && status !== 'superseded') {
    return { ok: false, reason: 'invalid', message: `不是合法的决策状态：${String(status)}` }
  }
  const human = isHuman(caller)
  if (!human && status === 'confirmed') {
    return {
      ok: false,
      reason: 'forbidden',
      message: '把决策标成「已确认」需要用户本人点（AI 只能提候选）'
    }
  }
  if (!human && d.decidedBy === 'user') {
    return {
      ok: false,
      reason: 'forbidden',
      message: '这条决策是用户写的，AI 不能改（包括标失效）'
    }
  }
  const supersedes = typeof input.supersedes === 'string' ? input.supersedes.trim() : ''
  if (status === 'superseded' && !supersedes) {
    return { ok: false, reason: 'invalid', message: '标为「已失效」时必须给出被哪条决策取代（supersedes）' }
  }

  d.status = status
  if (status === 'superseded') d.supersedes = supersedes
  else delete d.supersedes
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 改一条决策的层级（语义 / 范围 / 细节）。
 *
 * 为什么需要它：退回建议按 `stage` 分流，人工新增的决策默认 `detail`（不回退），
 * 没有这个入口那条规则在界面上永远触发不了。人得能纠正 AI 的判断。
 *
 * 边界：决策不存在 → `not-found`；`stage` 非法 → `invalid`；卡已结项 → `invalid`。
 */
export function setDecisionStage(
  cardId: string,
  decisionId: string,
  stage: BoardDecision['stage']
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (stage !== 'semantic' && stage !== 'scope' && stage !== 'detail') {
    return { ok: false, reason: 'invalid', message: `不是合法的决策层级：${String(stage)}` }
  }
  const d = (c.decisions ?? []).find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }
  d.stage = stage
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 删一条决策（记错了要能撤）。
 *
 * ## 五条黑名单之五：AI 不能删人写的决策
 *
 * 与 `setDecisionStatus` 同一个判据：`decidedBy === 'user'` 的一律不给 AI 动。
 * 删比改更彻底，所以这条必须拦——不拦的话「不能改」可以靠「删掉重写」绕过。
 */
export function removeDecision(cardId: string, decisionId: string, caller?: BoardCaller): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const d = (c.decisions ?? []).find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }
  if (!isHuman(caller) && d.decidedBy === 'user') {
    return { ok: false, reason: 'forbidden', message: '这条决策是用户写的，AI 不能删' }
  }
  c.decisions = (c.decisions ?? []).filter((x) => x.id !== decisionId)
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * **按模块查决策（跨卡）**——AI 改代码前必查的那条路。
 *
 * ## 为什么它是最关键的一个查询
 *
 * 没有它，AI 改某个文件前不知道「这个文件以前被定过什么、有没有被推翻过」，
 * 于是会反复推翻旧决策。这正是这张板对 AI 的第一价值（见 `R-ai-read`）。
 *
 * ## 匹配规则
 *
 * `scope` 与查询串做**双向包含**匹配（忽略大小写、去首尾空白）：
 *  - 查 `BoardCardDetail.tsx` 能命中 `scope: 'renderer/src/redesign/BoardCardDetail.tsx'`
 *    （查询是完整路径的一部分）；
 *  - 查 `renderer/src/redesign/BoardCardDetail.tsx` 能命中 `scope: 'BoardCardDetail.tsx'`
 *    （用户填了短名）。
 *
 * 为什么不要求精确相等：协议明确「`scope` 不做文件存在性校验」，AI 写错一个字符这条决策
 * 就查不出来。双向包含把「写短了 / 写长了」两种偏差都兜住，代价是**可能多命中**几条
 * 只沾边的决策——对「改代码前先看看」这个用途，多看到一条远比漏掉一条安全。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `scope` 为空串 → 返回空数组（不返回全部，那等于没有过滤）。
 *  - **已结项的卡上的决策仍然返回**：那是历史结论，改代码前更需要知道。
 *  - 结果按 `createdAt` 升序（老的在前），调用方能看出结论的演变顺序。
 */
export function listDecisionsByScope(scope: string): BoardDecisionHit[] {
  ensureLoaded()
  const q = typeof scope === 'string' ? scope.trim().toLowerCase() : ''
  if (!q) return []
  const hits: BoardDecisionHit[] = []
  for (const c of cache.values()) {
    for (const d of c.decisions ?? []) {
      const s = typeof d.scope === 'string' ? d.scope.trim().toLowerCase() : ''
      if (!s) continue
      if (s.includes(q) || q.includes(s)) {
        hits.push({ cardId: c.id, cardSeq: c.seq, cardTitle: c.title, column: c.column, decision: d })
      }
    }
  }
  return hits.sort((a, b) => a.decision.createdAt - b.decision.createdAt)
}

/**
 * 保存卡详情那组字段（描述 / 优先级 / 标签）。
 *
 * ## 为什么不并进 `updateCard`
 *
 * 界面把「协议字段」与「详情字段」分成两个入口调用（`update` 改标题/列/owner，
 * `saveDetail` 改描述/优先级/标签）。语义上它们都是「改这张卡」，所以这里**直接转发**给
 * `updateCard`——不另写一套合并逻辑，那必然与 `updateCard` 漂移。
 *
 * 为什么还要这个函数：`saveDetail` 的入参是 `Partial<BoardCardDetailFields>`（含 `commits`
 * 等界面自造字段）。这里只挑出**协议认可**的三个，其余忽略——
 * 特别是 `enteredColumnAt` 必须忽略：停滞只由换列驱动，任何别的写入把它刷新一遍，
 * 「23 天没换列」这个信号就没了（见协议里 `enteredColumnAt` 的说明）。
 *
 * 边界：
 *  - `patch` 里有 `commits` → **忽略**。挂提交走 `addCommit`（那里有幂等去重），
 *    走这条路会把整个数组覆盖掉，两条机制各报一次时后写的把先写的冲掉。
 *  - `patch` 为空 / 全是被忽略的键 → 仍返回成功（`updatedAt` 会刷新一次）。
 *    不报错的理由：界面「点一下同优先级取消」会传 `priority: undefined`，那是正常操作。
 *  - 卡不存在 / 已结项 → 转发 `updateCard` 的结果。
 */
export function saveDetail(cardId: string, patch: BoardCardDetailPatch): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const input: BoardCardUpdate = { id: cardId }
  const p = (patch ?? {}) as Record<string, unknown>
  if (typeof p.description === 'string') input.description = p.description
  /*
   * 优先级要区分「键在、值为 undefined」与「键根本不在」：
   *  - 键在且为 `null` / `undefined` → 取消优先级（界面再点同一档 = 取消，传的就是 undefined）；
   *  - 键不在（只改 tags / description）→ **不碰**优先级。
   * 用 `'priority' in p` 判断，不能用 `p.priority === undefined`——后者对两种情形都为真，
   * 会把「只改标签」变成「顺手清掉优先级」。
   */
  if ('priority' in p) {
    if (p.priority === null || p.priority === undefined) input.priority = null
    else if (BOARD_PRIORITIES.includes(p.priority as BoardPriority)) input.priority = p.priority as BoardPriority
  }
  if (Array.isArray(p.tags)) input.tags = p.tags.filter((t): t is string => typeof t === 'string' && !!t.trim())
  return updateCard(input)
}

// ── 提交 ────────────────────────────────────────────────────────────────────

/**
 * 关联一个提交。**同一 sha 重复调用必须幂等**（不产生重复条目）。
 *
 * 为什么幂等是硬要求、不是防御性编程：两条机制同时存在——AI 写完 commit 主动写一遍、
 * 扫 `git log` 反查卡号再补一遍。同一次提交被两边各报一次是**常态**，
 * 不去重的话每张卡都会有一倍重复的提交。
 *
 * 幂等的语义是**覆盖而非跳过**：同 sha 再来一次时，用新内容替换旧条目（保留已有评论）。
 * 为什么覆盖：AI 第二次报同一次提交时可能带来更准的 `package` / 增删数；
 * 跳过会让第一次的粗糙数据永远留着。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `sha` 为空 → `invalid`。
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - 同 sha 连挂两次：`commits.length` 只 +1，且第二次的内容生效。
 *  - 已有评论不会被覆盖掉（评论挂在提交上，是用户/AI 的输入，不该被元数据刷新清掉）。
 */
export function addCommit(
  cardId: string,
  commit: BoardCommitRef,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sha = typeof commit?.sha === 'string' ? commit.sha.trim() : ''
  if (!sha) return { ok: false, reason: 'invalid', message: '提交的 sha 不能为空' }

  const list = c.commits ?? []
  const prev = list.find((x) => x.sha === sha)
  const merged: BoardCommitRef = {
    ...commit,
    sha,
    message: typeof commit.message === 'string' ? commit.message : (prev?.message ?? ''),
    // 评论是人的输入，不被元数据刷新清掉。
    ...(prev?.comments?.length ? { comments: prev.comments } : {})
  }
  c.commits = [...list.filter((x) => x.sha !== sha), merged]
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '挂提交')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 解除提交关联（手动补错了要能撤）。
 *
 * 边界：卡不存在 → `not-found`；sha 不在卡上 → `not-found`（不静默成功：
 * 「点了解除但没反应」比报错更让人困惑）；已结项 → `invalid`。
 */
export function removeCommit(cardId: string, sha: string): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const list = c.commits ?? []
  if (!list.some((x) => x.sha === sha)) {
    return { ok: false, reason: 'not-found', message: `这张卡上没有关联这个提交：${sha}` }
  }
  c.commits = list.filter((x) => x.sha !== sha)
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 给某次提交加一条评论（CR 式短评，不套卡评论那套三段校验）。
 *
 * ## `parentId`：二级回复（对齐卡评论 `addComment` 的三层规则）
 *
 * 1. `parentId` 必须指向**同一次提交下确实存在**的评论 → 否则 `invalid`（协议原话「否则会出现回复挂空」）。
 *    注意「同一提交」这个限定：卡上别的提交的评论 id 传进来也拒——回复挂到另一个提交的
 *    讨论串下，读的人永远找不到上下文。
 * 2. **最多两级**：指向一条二级评论时自动挂到它的一级父，**不报错**（同 `addComment` 规则 2）；
 *    二级回复不承载 `resolved`。
 * 3. 回复一条 `resolved` 的一级评论 → 把它 `resolved` 改回 `false`（同 `addComment` 规则 3）——
 *    「回复即重开」，否则回复落在一条已关闭的讨论串里，界面不展开就看不见。
 *
 * 边界：卡 / 提交不存在 → `not-found`；`body` 为空 → `invalid`（提交评论没有
 * 「占位」的用法，空评论只会让人以为界面坏了）；已结项 → `invalid`；在回收站 → `invalid`。
 */
export function addCommitComment(
  cardId: string,
  sha: string,
  body: string,
  author: string,
  parentId?: string
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, reason: 'invalid', message: '提交评论不能为空' }
  const list = c.commits ?? []
  const target = list.find((x) => x.sha === sha)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有关联这个提交：${sha}` }

  /*
   * 解析回复目标（规则 1 + 2）。只上挂一层：二级的父一定是一级（规则 2 保证了不变量），
   * 所以不需要循环。**搜索范围限定在 `target.comments` 里**，不是卡上的全部评论。
   */
  const rawParent = typeof parentId === 'string' ? parentId.trim() : ''
  let replyTo: string | undefined
  let parentComment: BoardCommitComment | undefined
  if (rawParent) {
    const siblings = target.comments ?? []
    const found = siblings.find((x) => x.id === rawParent)
    if (!found) {
      return {
        ok: false,
        reason: 'invalid',
        message: `回复的目标评论不存在（id: ${rawParent}）；它必须是这次提交下的评论`
      }
    }
    if (found.parentId) {
      /* 目标是二级 → 挂到它的一级父上（规则 2，不报错）。 */
      replyTo = found.parentId
      parentComment = siblings.find((x) => x.id === found.parentId)
      /*
       * 父找不到是数据损坏（目标有 parentId 但那条不存在，手改文件才会出现）。
       * 处理与 `addComment` 一致：不拒绝、不降级成一级，挂到 found 自身，并留痕。
       */
      if (!parentComment) {
        replyTo = found.id
        parentComment = found
        console.warn(
          `[board] 数据损坏：卡 ${c.id} 提交 ${sha} 的评论 ${found.id} 的 parentId 指向不存在的评论 ${found.parentId}；` +
            `本次回复已挂到该评论自身（不拒绝、不降级为一级）`
        )
      }
    } else {
      replyTo = found.id
      parentComment = found
    }
  }

  const now = Date.now()
  const comment: BoardCommitComment = {
    id: randomUUID(),
    author: author || '本机用户',
    body: text,
    createdAt: now,
    /* 二级回复不承载 `resolved`（协议「二级回复不承载 resolved」）。 */
    ...(replyTo ? { parentId: replyTo } : {})
  }
  target.comments = [...(target.comments ?? []), comment]

  /* 规则 3：回复已解决的一级评论 → 重开它。`parentComment` 一定是一级（上挂之后）。 */
  if (parentComment && parentComment.resolved === true) parentComment.resolved = false

  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

// ── 结项 ────────────────────────────────────────────────────────────────────

/**
 * 结项：写入 4 项 + `closedAt`，此后这张卡不再出现在 `listCards()` 与广播里。
 *
 * ## 为什么这里**不**查 `historyLocked()`
 *
 * `main/services/AGENTS.md` 要求「改写会话历史的入口在自己的入口上查锁」。逐条对照
 * `chat-locks.ts:28` 那三个集合（`busySessions` / `compacting` / `rewinding`）：
 *
 *  - 它们守的是 `StoredSession.messages` —— 回合进行中追加、压缩原地 splice、回滚换新数组，
 *    三者交错会丢内容。
 *  - **本函数只改 `~/.deva-plus/board.json` 里的一张卡**，不读也不写任何会话、不碰 `messages`、
 *    不起轮、不删轮。`BoardCard` 上的 `sessionId` 只是一个**来源标记**（这张卡从哪个对话提出来的），
 *    结项不写回那个会话。
 *  - 因此它与会话历史是**两个不相交的存储**，查锁不会带来任何保护，只会造成
 *    「会话正忙时不让结项」这种用户看不出理由的拒绝。
 *
 * 若将来结项要顺手归档进会话、或触发一轮总结，**那时必须回来补锁检查**。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - **卡不存在** → `not-found`。
 *  - **卡已经结项过** → `invalid`（不是 `forbidden`：这是状态冲突，不是权限问题）。
 *    **不覆盖原 `closeout`**：结项是终态，4 项是这张卡的结论。重复提交（双击、脚本重跑）
 *    若覆盖，第一次填的内容会无声消失。
 *  - **4 项里有空字符串** → 照存，**不拒**。界面提交前已拦，但 IPC 可能被脚本直调；
 *    主进程这侧的立场是「存下来、别丢用户填的东西」。
 *  - **并发：结项的同时界面又拖了这张卡** → IPC 串行。结项后 `setColumn` / `updateCard`
 *    会被 `isClosed` 拦下（`invalid`），不会出现「卡不显示但列变了」。
 *  - **写入 board.json 失败** → `write-failed` 且带 `card`（内存已标结项）。
 *    界面此时已把卡从列表拿掉，重开应用后它还会回来——提示「未保存」是对的。
 */
export function closeoutCard(cardId: string, values: BoardCloseoutValues): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const c = cache.get(cardId)
  if (!c) return { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}` }
  if (isClosed(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `这张卡已经结项过（${new Date(c.closedAt as number).toLocaleString()}），不覆盖原结论`,
      card: c
    }
  }
  /*
   * **只能在「实现中」结项**（§5.4）。
   *
   * 前端 `isLastColumn()` 只在 building 画结项入口，所以正常点不到别处；这里是后端把关：
   * 脚本 / 旧版本 / 并发（卡在用户打开结项页期间被人拖回前几列）都能绕过前端。
   * 允许从任意列结项会让「结项」脱离「这道门已经过了」这个前提，
   * 变成一张还没开工的卡也能被标记成做完。
   *
   * 为什么放在「已结项」判断**之后**：一张已结项的卡（哪怕它在 clarify）重复结项时，
   * 该说的是「已经结项过、不覆盖原结论」（说得清是哪次），而不是「只能在实现中结项」
   * （会让用户以为结项没成功、去把列拖到 building 再结一次）。
   */
  if (c.column !== 'building') {
    return {
      ok: false,
      reason: 'invalid',
      message: `只能在「${BOARD_COLUMN_LABEL.building}」结项（当前在「${BOARD_COLUMN_LABEL[c.column] ?? c.column}」）`,
      card: c
    }
  }
  const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  // `closedAt` 由主进程铸，不信调用方传的值（脚本可能传未来时间，让归档排序错乱）。
  const now = Date.now()
  c.closeout = {
    stable1: s(values?.stable1),
    stable2: s(values?.stable2),
    improve1: s(values?.improve1),
    improve2: s(values?.improve2),
    closedAt: now
  }
  c.closedAt = now
  c.updatedAt = now
  /*
   * ⚠️ **这里绝不能改 `c.column`**。
   *
   * `reopenCard`（`board-archive.ts`）靠「`column` 现值就是结项时那一列」让卡回到原列，
   * 协议里因此**故意没有** `closedFromColumn` 字段。一旦在结项时顺手挪列（哪怕是「结项后
   * 自动归到某列」这种看起来无害的规则），重开就会把卡送到一个它从没待过的列，
   * 而用户看不出原因。真要那么做，必须先在协议里加 `closedFromColumn`。
   */
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已结项，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

// ── 看板设置 ─────────────────────────────────────────────────────────────────

/**
 * 读看板设置。**缺文件 / 缺字段 / 损坏 → 一律补默认值，绝不抛、绝不返回半份**。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 首次运行没有文件 → `DEFAULT_BOARD_SETTINGS` 的**副本**（不是同一个对象：
 *    调用方改了它会污染「默认值」这份唯一事实来源）。
 *  - 旧版本文件缺新字段 → 逐键补：先铺一层默认，再盖磁盘值。**不整体丢弃**磁盘内容
 *    ——用户改过的其他设置要保住。
 *  - 字段类型不对（`columnWidth: 240` 是数字、`showDrafts: "yes"` 是字符串）→ 该字段回落默认。
 *    逐个校验，不整份作废：一个字段写坏不该把 4 项设置全清掉。
 *  - 文件是非法 JSON → 全默认。
 *  - `defaultKind` 不是 `req`/`bug` → 回落 `'req'`。
 *  - `columnWidth` 空串 → 回落 `'240'`（空列宽会让整列塌掉，看起来像卡都不见了）。
 */
export function readBoardSettings(): BoardSettings {
  const d: BoardSettings = { ...DEFAULT_BOARD_SETTINGS }
  let raw: unknown = null
  try {
    raw = JSON.parse(readFileSync(settingsFile(), 'utf8'))
  } catch {
    return d
  }
  if (!raw || typeof raw !== 'object') return d
  const r = raw as Record<string, unknown>
  const bool = (k: keyof BoardSettings): boolean =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : (d[k] as boolean)
  const str = (k: keyof BoardSettings): string =>
    typeof r[k] === 'string' && (r[k] as string).trim() ? (r[k] as string).trim() : (d[k] as string)
  return {
    showDrafts: bool('showDrafts'),
    autoConfirm: bool('autoConfirm'),
    columnWidth: str('columnWidth'),
    defaultKind: r.defaultKind === 'bug' ? 'bug' : 'req'
  }
}

/**
 * 改看板设置（**部分更新**：只覆盖传进来的键）。
 *
 * 边界：
 *  - `patch` 里只有非法值（如 `columnWidth: 12` 是数字）→ 忽略该键，其余照改，返回成功。
 *    不整体拒绝：用户改了 3 项、其中 1 项类型错时，另 2 项不该白改。
 *  - `patch` 是 `null` / 非对象 → `invalid`。
 *  - 写盘失败 → `write-failed`，**内存里的设置不改**（设置没有「先让用户看到新值」的必要，
 *    回滚更诚实——否则下次读盘才发现的差异会让人困惑）。
 *  - 并发两次：IPC 串行；每次都是「读磁盘 → 合并 → 写」，后一次读到的是前一次的结果。
 */
export function writeBoardSettings(patch: Partial<BoardSettings>): BoardWriteResult<BoardSettings> {
  if (!patch || typeof patch !== 'object') {
    return { ok: false, reason: 'invalid', message: '设置补丁不是对象' }
  }
  const next = readBoardSettings()
  if (typeof patch.showDrafts === 'boolean') next.showDrafts = patch.showDrafts
  if (typeof patch.autoConfirm === 'boolean') next.autoConfirm = patch.autoConfirm
  if (typeof patch.columnWidth === 'string' && patch.columnWidth.trim()) next.columnWidth = patch.columnWidth.trim()
  if (patch.defaultKind === 'req' || patch.defaultKind === 'bug') next.defaultKind = patch.defaultKind

  try {
    writeFileAtomic(settingsFile(), JSON.stringify(next, null, 2))
  } catch (e) {
    return {
      ok: false,
      reason: 'write-failed',
      message: `写入看板设置失败：${(e as Error).message}`,
      card: readBoardSettings()
    }
  }
  return { ok: true, card: next }
}

// ── IPC ─────────────────────────────────────────────────────────────────────

/**
 * 看板读写 IPC（全局；持久化于 `~/.deva-plus/board.json`）。
 *
 * 前缀一律 `taskboard:`：`tasks:` 已被定时任务占满，两者**不能**合并到一个命名空间
 * （`tasks-types.ts` 头注释明确警告过复用「任务 / Task」词面的危害）。
 *
 * 命名照 `<域>:<动词>-<名词>`；首参 `_e`，其余参数平铺，不包成一个大对象
 * （与 `tasks:` 一致，preload 里逐条对应）。
 *
 * ## 这里所有写操作的身份恒为「人」
 *
 * 渲染层 IPC 只由用户在界面上点击触发，所以每条写都传 `BOARD_HUMAN_CALLER`。
 * **不要**在这里接收渲染层传来的 caller——那等于让渲染层自封身份。
 * AI 走的是 `board_*` 工具，那边由 `tools.ts` 从 `ToolContext` 构造 `{kind:'ai'}`。
 */
export function registerBoardIpc(getWindow: () => BrowserWindow | null): void {
  getWin = getWindow

  ipcMain.handle('taskboard:list', (_e, q?: BoardListQuery): BoardCard[] | BoardListResult =>
    q ? listCardsPaged(q) : listCards()
  )
  ipcMain.handle('taskboard:get', (_e, id: string): BoardCard | null => getCard(id))

  /* ── 项目 CRUD 七个通道 ───────────────────────────────────────────────────────
   *
   * 通道名以 `preload/index.ts` 的声明为准（那边先落的、渲染层已经在调），
   * 参数形状逐条对应，不要自己发明。
   *
   * 为什么读也要走 IPC 而不让渲染层直接看广播：广播只在**写**之后发。
   * 应用启动时列表是空的，第一个 `listProjects` 必须能主动取到值。
   */
  ipcMain.handle('taskboard:projects', (_e, includeArchived: boolean): BoardProject[] =>
    listProjects(!!includeArchived)
  )
  ipcMain.handle('taskboard:project-get', (_e, id: string): BoardProject | null => getProject(id))
  ipcMain.handle('taskboard:project-create', (_e, input: BoardProjectCreate): BoardWriteResult<BoardProject> =>
    createProject(input)
  )
  ipcMain.handle(
    'taskboard:project-update',
    (_e, id: string, patch: BoardProjectUpdate): BoardWriteResult<BoardProject> => updateProject(id, patch)
  )
  ipcMain.handle('taskboard:project-archive', (_e, id: string): BoardWriteResult<BoardProject> =>
    archiveProject(id)
  )
  ipcMain.handle('taskboard:project-unarchive', (_e, id: string): BoardWriteResult<BoardProject> =>
    unarchiveProject(id)
  )
  /*
   * 删项目。第三个参数是「项目下那些卡怎么办」，**必须显式给**（有卡时）。
   * 返回里额外带 `moved`（迁卡明细），形状见 `deleteProject` 的注释——
   * 注意当前实现里 `seq` 全局唯一，`from === to`。
   */
  ipcMain.handle(
    'taskboard:project-delete',
    (
      _e,
      id: string,
      del?: BoardProjectDeleteMode
    ): BoardWriteResult<null> & { moved?: Array<{ id: string; from: number; to: number }> } =>
      deleteProject(id, del, BOARD_HUMAN_CALLER)
  )

  ipcMain.handle('taskboard:create', (_e, input: BoardCardCreate): BoardWriteResult<BoardCard> =>
    createCard(input)
  )
  ipcMain.handle('taskboard:update', (_e, input: BoardCardUpdate): BoardWriteResult<BoardCard> =>
    updateCard(input)
  )
  ipcMain.handle('taskboard:remove', (_e, id: string): BoardWriteResult<null> =>
    deleteCard(id, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle('taskboard:confirm-draft', (_e, id: string): BoardWriteResult<BoardCard> =>
    confirmDraft(id, BOARD_HUMAN_CALLER)
  )
  /*
   * 人工指派认领会话：`sessionId` 由界面从会话列表里选（**不是**主进程猜的）。
   * 身份恒为人类——认领只能由人指派或 AI 写入自动维护，没有第三条路。
   */
  ipcMain.handle(
    'taskboard:claim',
    (_e, cardId: string, sessionId: string, sessionName?: string): BoardWriteResult<BoardCard> =>
      claimCardByHuman(cardId, sessionId, sessionName, BOARD_HUMAN_CALLER)
  )
  /*
   * 撤回一条认领（界面「这个会话不用管了」）。走 IPC 时身份恒为人类。
   *
   * AI 侧也能撤回（见 `unclaimCard` 的权限说明），但那个入口**不在 `board.ts` 的 IPC 里**
   * ——它属于工具面，这轮没有对应工具（AI 真要退出目前只能靠改认领的其它写入）。
   */
  ipcMain.handle(
    'taskboard:unclaim',
    (_e, cardId: string, sessionId: string): BoardWriteResult<BoardCard> =>
      unclaimCard(cardId, sessionId, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-comment',
    (_e, cardId: string, input: BoardCommentInput): BoardWriteResult<BoardCard> =>
      addComment(cardId, input, BOARD_HUMAN_CALLER)
  )
  /*
   * 删一条评论（人专用；AI 那边没有对应工具，见 `removeComment` 的权限说明）。
   *
   * 返回里带 `removed`：连同二级回复一起删时，界面能说清「删了几条」，
   * 而不是让用户数一遍才发现少了两条。
   */
  ipcMain.handle(
    'taskboard:remove-comment',
    (_e, cardId: string, commentId: string): BoardWriteResult<BoardCard> & { removed?: number } =>
      removeComment(cardId, commentId, BOARD_HUMAN_CALLER)
  )
  /*
   * 标记 / 取消标记某条一级评论「已解决」。
   *
   * 走 IPC 时身份恒为人类（`BOARD_HUMAN_CALLER`）：人能解任意评论，包括 AI 写的
   * 和别的成员的——「AI 标错了我来纠正」正是这个入口的用途。
   */
  ipcMain.handle(
    'taskboard:set-comment-resolved',
    (_e, cardId: string, commentId: string, resolved: boolean): BoardWriteResult<BoardCard> =>
      setCommentResolved(cardId, commentId, resolved, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-column',
    (_e, cardId: string, column: BoardColumn, dragged: boolean): BoardWriteResult<BoardCard> =>
      setColumn(cardId, column, dragged, BOARD_HUMAN_CALLER)
  )
  /*
   * 换列 + 记一条退回依据，**一次落盘、一次广播**。
   *
   * 为什么需要这条通道：界面上的「按建议退回」原先自己连调 `addComment` + `setColumn`，
   * 中间会落盘 + 广播一次，别的窗口会先看到「列没变但有依据」；顺序反过来又会留下
   * 「有依据但没退」的孤儿评论。合成到服务层就没有这个窗口。
   *
   * **`caller` 必须显式传 `BOARD_HUMAN_CALLER`**，不能省略：
   * `isHuman(undefined) === false`（`board.ts:815`），省了就会被当成 AI——
   * 于是 `setColumnWithNote` 里那条「AI 往前只能推一格」的 `forbidden` 会误拦
   * **人的**退回操作，而且消息还说「AI 往前只能推一格」，用户会莫名其妙。
   * 同口径见上面 `taskboard:set-column`：人操作通道一律显式传身份。
   *
   * `note` 的 `authorId` 由渲染层给（人名 / 本机用户），这里不代填——
   * 它是「谁写的这条依据」，只有渲染层知道当时是谁点的。
   */
  ipcMain.handle(
    'taskboard:set-column-with-note',
    (
      _e,
      cardId: string,
      column: BoardColumn,
      note: { authorId: string; authorName: string; body: string }
    ): BoardWriteResult<BoardCard> => setColumnWithNote(cardId, column, note, BOARD_HUMAN_CALLER)
  )
  /*
   * 撤销一次「推进到下一列」：还原列 / 进列时刻 / 待确认标记。
   * `expectColumn` 是竞态安全阀 —— 期间用户若又动过这张卡，当前列就对不上，直接拒绝
   * （见 `restoreColumn` 的注释）。只在渲染层的「撤销」toast 上用。
   */
  ipcMain.handle(
    'taskboard:restore-column',
    (
      _e,
      cardId: string,
      snapshot: { column: BoardColumn; enteredColumnAt?: number; dragged?: boolean },
      expectColumn?: BoardColumn
    ): BoardWriteResult<BoardCard> => restoreColumn(cardId, snapshot, expectColumn)
  )
  ipcMain.handle(
    'taskboard:add-decision',
    (_e, cardId: string, input: BoardDecisionInput): BoardWriteResult<BoardCard> =>
      addDecision(cardId, input, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-decision-status',
    (_e, cardId: string, decisionId: string, input: BoardDecisionStatusInput): BoardWriteResult<BoardCard> =>
      setDecisionStatus(cardId, decisionId, input, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-decision-stage',
    (_e, cardId: string, decisionId: string, stage: BoardDecision['stage']): BoardWriteResult<BoardCard> =>
      setDecisionStage(cardId, decisionId, stage)
  )
  ipcMain.handle(
    'taskboard:remove-decision',
    (_e, cardId: string, decisionId: string): BoardWriteResult<BoardCard> =>
      removeDecision(cardId, decisionId, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-commit',
    (_e, cardId: string, commit: BoardCommitRef): BoardWriteResult<BoardCard> => addCommit(cardId, commit)
  )
  ipcMain.handle('taskboard:remove-commit', (_e, cardId: string, sha: string): BoardWriteResult<BoardCard> =>
    removeCommit(cardId, sha)
  )
  /*
   * 提交评论：**第 4 个参数是可选的 `parentId`**（二级回复）。
   * 三个参数的既有调用点不受影响（渲染层的一级评论就是这么调的）。
   *
   * 为什么不新增一条 `addCommitReply` 通道：前端 `commitReplyChannel()` 要的是
   * 「回复某人」这个能力，而回复与评论在本函数里是同一段逻辑（`parentId` 走不走区别而已）。
   * 两条通道会变成两个 handler、两处权限与校验，将来必然分叉。
   */
  ipcMain.handle(
    'taskboard:add-commit-comment',
    (_e, cardId: string, sha: string, body: string, parentId?: string): BoardWriteResult<BoardCard> =>
      addCommitComment(cardId, sha, body, BOARD_HUMAN_CALLER.name, parentId)
  )
  ipcMain.handle(
    'taskboard:closeout',
    (_e, cardId: string, values: BoardCloseoutValues): BoardWriteResult<BoardCard> => closeoutCard(cardId, values)
  )
  /*
   * 回收站与归档四条。实现都在 `board-archive.ts`（`board.ts` 已超 800 行硬线，
   * 这一整块搬了出去）；这里只做通道注册。
   *
   * 全部只读或走 `persist()`，没有绕过原子写的地方。
   */
  ipcMain.handle('taskboard:trash', (): BoardCard[] => listTrash())
  ipcMain.handle('taskboard:restore-discarded', (_e, id: string): BoardWriteResult<BoardCard> => restoreDiscarded(id))
  ipcMain.handle('taskboard:closed', (): BoardCard[] => listClosed())
  ipcMain.handle('taskboard:reopen', (_e, id: string): BoardWriteResult<BoardCard> => reopenCard(id))
  /*
   * 永久删除（§13-T11）。`remove` 只软删，这条才是真删。
   * 只有人能做（同 `deleteCard`）；只放行「回收站里」或「已结项」的卡，正常在看的卡拒绝——
   * 不能让 purge 成为绕过软删语义的删除路径。实现见 `board-archive.ts` 的 `purgeCard`。
   */
  ipcMain.handle('taskboard:purge-card', (_e, id: string): BoardWriteResult<null> =>
    purgeCard(id, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle('taskboard:get-settings', (): BoardSettings => readBoardSettings())
  /*
   * 回退建议（只读）：某张卡的决策失效后建议退回哪一列 + 依据是哪些决策。
   * 不改卡、不写盘、不广播。规则见 `rollbackSuggestion` 的注释。
   */
  ipcMain.handle('taskboard:rollback-suggestion', (_e, cardId: string): BoardRollbackSuggestion =>
    rollbackSuggestion(cardId)
  )
  ipcMain.handle('taskboard:set-settings', (_e, patch: Partial<BoardSettings>): BoardWriteResult<BoardSettings> =>
    writeBoardSettings(patch)
  )
  /*
   * 下面三条依赖 git（不碰 board.json）：
   *  - `save-detail` 转给 `saveDetail`（就是 updateCard 的子集）；
   *  - `resolve-commit` / `commit-files` 交给 board-commits.ts（只读查询，结果不落盘）。
   *
   * `resolve-commit` 与 `commit-files` 是**只读**的，但走 IPC 仍要 `assertInside` 那类校验——
   * 由 board-commits.ts 内部限制在 `fs-guard` 的受信根内，不接受渲染层传路径。
   */
  ipcMain.handle(
    'taskboard:save-detail',
    (_e, cardId: string, patch: BoardCardDetailPatch): BoardWriteResult<BoardCard> => saveDetail(cardId, patch)
  )
  ipcMain.handle(
    'taskboard:resolve-commit',
    (_e, shaPrefix: string): Promise<BoardCommitRef | null> => resolveCommitRef(shaPrefix)
  )
  ipcMain.handle(
    'taskboard:commit-files',
    (_e, sha: string): Promise<BoardCommitFile[]> => readCommitFiles(sha)
  )
  /*
   * 队列状态快照（界面据此在卡上显示「有评论在等 AI 处理」的橙/红点）。
   *
   * **为什么不复用 `taskboard:changed` 广播**：那个只在 `persist()` 时发（卡数据变更），
   * 队列进出不触发它。为它再补一条广播要绕一次 `board ↔ queue` 的循环依赖，而判「卡住」
   * 的粒度本来就是 30 秒窗口——**界面 5 秒轮询一次足够**（用户定的方案 A）。
   */
  ipcMain.handle('taskboard:queue-state', (): BoardQueueState => boardCommentQueueState())
}

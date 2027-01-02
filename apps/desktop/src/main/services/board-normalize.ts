import {
  BOARD_ALL_COLUMNS,
  BOARD_CLAIMS_MAX,
  BOARD_COMMENT_KINDS,
  BOARD_KINDS,
  BOARD_PRIORITIES,
  type BoardActor,
  type BoardArtifact,
  type BoardCard,
  type BoardCardCheck,
  type BoardClaim,
  type BoardCloseout,
  type BoardColumn,
  type BoardComment,
  type BoardCommitRef,
  type BoardDecision,
  type BoardDescriptionVersion,
  type BoardFeaturePoint,
  type BoardFeatureStatus,
  type BoardKind,
  type BoardMilestone,
  type BoardPriority,
  type BoardProject,
  type BoardVerification,
  type BoardVerificationRun
} from '../../shared/board-protocol'
import { acceptanceSeqOf, normalizeAcceptance } from '../../shared/board-gates'

/**
 * 看板 · 读盘归一（主进程）：把 `board.json` 里的原始 JSON 归一成当前协议形状。
 *
 * ## 为什么单独一个文件
 *
 * 这两个函数是**纯函数**（输入未知 JSON，输出 `BoardX | null`，只读 `console.warn`），
 * 不碰任何模块状态——所以从 `board-store.ts` 切出来不会产生循环依赖：本文件只 import 协议，
 * `board-store` import 本文件。它们占的分量也够独立成一个文件（白名单表 + 两张卡/项目的重建逻辑）。
 *
 * ## 为什么需要归一
 *
 * `board.json` 是**用户数据**，可能来自旧版本、可能被手改过。直接断言类型等于相信
 * 「磁盘上的东西一定合法」，而违法的表现是**静默**的：`comments` 不是数组 → 界面上加评论时
 * `.push` 抛在别处；`column` 是个不存在的值 → 那张卡在任何列里都不显示（看起来像凭空消失）。
 */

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
 * 工作项这套字段是 `shared/board-protocol.ts:558-604` 先落协议、渲染层对着 mock 画出来的
 * **前端骨架**，主进程一直没接线（建工作项 / 改状态 / 搁置 / 排序的写入口都还没有）。所以它们
 * 长期不在本白名单里——一份带工作项关系的文件读到主进程会被当「未识别字段」丢弃，再 `persist()`
 * 就永久没了。现在四个都进来了，读写两侧都通：建工作项在 `board-card.ts` 的 `createCard`
 * （`parentId` 入参），改状态 / 搁置在 `board-child.ts`。四个字段全部可选，
 * 旧数据/归类没有就是没有，**不补默认值**（同 `projectId`）。
 */
const BOARD_CARD_KNOWN_KEYS: readonly string[] = [
  'id',
  'seq',
  'revision',
  'title',
  'kind',
  'cardType',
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
  /* 描述时效与历史（#84）：两个时间戳分开，历史最多 5 版，可回滚可追溯。 */
  'descriptionUpdatedAt',
  'descriptionUpdatedBy',
  'descriptionHistory',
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
  // 工作项（骨架期先落协议，主进程读写到这一步才接通；见上方注释）
  'parentId',
  'childOrder',
  'childState',
  'shelvedAt',
  // 留痕面「验收」/「动态」两个页签的数据（界面早已做好，主进程曾漏接；见 normalizeCard）
  'verifications',
  'milestones',
  // 回收站（软删）标记；不进白名单的话回收站重启即失效（见协议里 discardedAt 的说明）
  'discardedAt',
  /* 功能点（#29 独立字段）。
     注意这个集合的**真实作用只是告警**：字段能不能活下来取决于 `normalizeCard` 的 return 里
     有没有真的输出它。两处漏法后果不同——漏了 return 才是静默丢字段（本文件丢过 `projectId`
     与 `verifications`），漏了这个集合只是每次读盘刷一条假的「未识别字段」。
     判据：`.deva/qa/check-feature-points-fields.cjs` 的「连续重启两次 features 仍在」。 */
  'features',
  /* #100 / #235 验收标准（就绪定义）：`BoardAcceptanceCriterion[]`（老数据 `string[]` 读盘归一迁成
     `AC-1..n`）；空数组不写回、老卡没有就不补键。 */
  'acceptance',
  /* #235 验收项编号高水位（只增不减）：删号 / 清空后新条目从它 + 1 起分配，不复用旧号。 */
  'acceptanceSeq',
  /* #58 测试门：卡的命令 / 超时 / 最近一次检查结果。 */
  'testCommand',
  'testTimeoutMs',
  'testCheck'
]

/** 工作项状态的合法取值（协议 `board-protocol.ts:592` 是内联联合，无导出常量，本地兜一份）。 */
const CHILD_STATES: readonly string[] = ['pending', 'doing', 'done', 'dropped']

/** 功能点三态的合法取值（同 CHILD_STATES：协议里是联合类型，运行时兜一份）。 */
const FEATURE_STATUSES: readonly string[] = ['todo', 'done', 'dropped']

/** 验收结果 / 类别 / 里程碑阶段的合法值（同上，协议里是内联联合）。 */
const VERIFICATION_RESULTS: readonly string[] = ['pass', 'fail', 'pending']
const VERIFICATION_CATEGORIES: readonly string[] = ['positive', 'negative', 'regression']
const MILESTONE_STAGES: readonly string[] = ['clarify', 'plan', 'build', 'cr', 'verify', 'close']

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
export function normalizeProject(raw: unknown): BoardProject | null {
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
export function normalizeCard(raw: unknown): BoardCard | null {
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
   * 工作项状态：**枚举校验，非法值丢弃该字段（不丢整卡）**，仿 `kind` / `column` 的写法。
   * 只有工作项（`parentId` 非空）才有意义，但归类带了也不报错——由读取方按 `parentId` 决定读不读。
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
            /* #235：证据挂在哪个验收项上 + 记证据时的源码指纹（两者都是可选，空串不留键）。 */
            ...(typeof x.criterionId === 'string' && x.criterionId.trim() ? { criterionId: x.criterionId.trim() } : {}),
            ...(typeof x.fingerprint === 'string' && x.fingerprint.trim() ? { fingerprint: x.fingerprint.trim() } : {}),
            /* #209：粘性标记「历史上出现过 fail」——只认 `true`，别的值当没有（结项门靠它判先失败后通过）。 */
            ...(x.everFailed === true ? { everFailed: true } : {}),
            ...(history.length ? { history } : {})
          }
        })
    : undefined
  /*
   * 功能点（#29 独立字段）。归一规则与 `verifications` 同一套：逐条校验、非法条目丢弃、
   * 只留合法字段。三条要点：
   *  - **`id` / 非空 `text` / 合法 `status` 缺一不可**：缺 id 就没法按 id 局部改（写入口按 id 定位），
   *    空文本在界面上是一行空白、用户点不到也删不掉；
   *  - **`dropReason` 只跟着 `dropped` 走**：`todo` / `done` 上带着它是历史残留，留着会让界面
   *    显示「已废弃：…」而状态是 `done`，自相矛盾；
   *  - **`status` 非法 → 整条丢弃**，不回落 `todo`：手改文件写成 `status:'x'` 时，回落会把一条
   *    可能已经做完的条目标成待做，用户会以为进度退回去了。
   */
  const features = Array.isArray(r.features)
    ? (r.features as unknown[])
        .filter(
          (x): x is BoardFeaturePoint =>
            !!x &&
            typeof x === 'object' &&
            typeof (x as BoardFeaturePoint).id === 'string' &&
            !!(x as BoardFeaturePoint).id &&
            typeof (x as BoardFeaturePoint).text === 'string' &&
            !!(x as BoardFeaturePoint).text.trim() &&
            FEATURE_STATUSES.includes((x as BoardFeaturePoint).status as string)
        )
        .map((x): BoardFeaturePoint => {
          /* 单行：文本里混进换行会让「一行一条」的渲染与迁移回来的描述分裂成两行。 */
          const text = x.text.replace(/\s*\n\s*/g, ' ').trim()
          const status = x.status as BoardFeatureStatus
          return {
            id: x.id,
            text,
            status,
            ...(status === 'dropped' && typeof x.dropReason === 'string' && x.dropReason.trim()
              ? { dropReason: x.dropReason.trim() }
              : {})
          }
        })
    : undefined
  /*
   * 验收标准（#100 / #235）：归一实现只有一份——`shared/board-gates.ts` 的 `normalizeAcceptance`
   * （读盘归一、`acceptanceItems`、界面、门判读同一处）。
   * 老数据 `string[]` 按序迁成 `{ id: 'AC-1', text }`（文字一字不改）；新形态逐项过滤非法项
   * （缺 id / 缺 text / 空 text，id 重复的后者丢弃）；`verify` 逐项校验，全非法就不留该键。
   * 混写（老字符串 + 对象）两种都保留，老字符串按「最小未用号」补号。
   * 一条都不剩就是没有这个键（不写回 `[]`）。
   */
  const acceptance = Array.isArray(r.acceptance) ? normalizeAcceptance(r.acceptance) : undefined
  /*
   * 验收项编号高水位（#235，仿 `seq`）：只增不减。读侧补齐——老卡没有这个键时取「现存验收项编号、
   * 证据 `criterionId` 编号」的最大值，保证删号 / 清空后新条目不会拿到发过的号。
   * 卡上一条验收项都没有、也没这个键时不写（不给每张老卡添键）。
   */
  const rawAccSeq = num(r.acceptanceSeq)
  const acceptanceSeq =
    rawAccSeq !== undefined && rawAccSeq > 0 ? Math.floor(rawAccSeq) : undefined
  const acceptanceSeqOut = acceptanceSeqOf({
    acceptanceSeq: acceptanceSeq,
    acceptance: acceptance,
    verifications: verifications
  })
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
   * 测试门（#58）：命令 / 超时 / 最近检查结果。
   *
   * 命令与超时只留合法值（空串与非法值丢弃，旧卡缺省即未配）；检查结果是白名单重建，
   * 字段不齐、类型不对就整条丢弃（不丢整卡）——半截记录带着会让判定把坏数据当真值。
   * 尾部字符串读盘时再截一次，防手改文件塞进巨大文本。
   */
  const testCommand = typeof r.testCommand === 'string' && r.testCommand.trim() ? r.testCommand.trim() : undefined
  const testTimeoutMs = num(r.testTimeoutMs) !== undefined && (num(r.testTimeoutMs) as number) > 0 ? Math.round(num(r.testTimeoutMs) as number) : undefined
  const rawCheck = r.testCheck
  let testCheck: BoardCardCheck | undefined
  if (rawCheck && typeof rawCheck === 'object') {
    const tc = rawCheck as Record<string, unknown>
    const tcCommand = typeof tc.command === 'string' ? tc.command.trim() : ''
    const tcExit =
      tc.exitCode === null
        ? null
        : typeof tc.exitCode === 'number' && Number.isFinite(tc.exitCode)
          ? tc.exitCode
          : undefined
    const tcHead =
      tc.headSha === null
        ? null
        : typeof tc.headSha === 'string'
          ? tc.headSha.trim()
          : undefined
    if (
      tcCommand &&
      tcExit !== undefined &&
      typeof tc.ok === 'boolean' &&
      typeof tc.at === 'number' &&
      Number.isFinite(tc.at) &&
      typeof tc.durationMs === 'number' &&
      Number.isFinite(tc.durationMs) &&
      typeof tc.timeoutMs === 'number' &&
      Number.isFinite(tc.timeoutMs) &&
      tcHead !== undefined &&
      typeof tc.stdoutTail === 'string' &&
      typeof tc.stderrTail === 'string'
    ) {
      testCheck = {
        command: tcCommand,
        exitCode: tcExit,
        ok: tc.ok,
        at: tc.at,
        durationMs: tc.durationMs,
        timeoutMs: tc.timeoutMs,
        headSha: tcHead || null,
        ...(tc.timedOut === true ? { timedOut: true } : {}),
        ...(typeof tc.error === 'string' && tc.error.trim() ? { error: tc.error.trim() } : {}),
        stdoutTail: tc.stdoutTail.length > 8192 ? tc.stdoutTail.slice(-8192) : tc.stdoutTail,
        stderrTail: tc.stderrTail.length > 8192 ? tc.stderrTail.slice(-8192) : tc.stderrTail
      }
    }
  }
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
    /* 修订号（#57 乐观并发基准）。缺省不写回：老卡没有这个键，第一次写入后才从 1 起。 */
    ...(num(r.revision) !== undefined ? { revision: num(r.revision) } : {}),
    title: typeof r.title === 'string' && r.title.trim() ? r.title : '（未命名）',
    kind,
    /*
     * 归类 / 工作项（协议 `BoardCard.cardType`）。#57 起**显式写了的 'category' / 'item' 都保留**，
     * 缺失（老数据）不写回（不凭空给每张老卡添字段），身份由 `effectiveCardType()` 判：
     * 名下挂着工作项的按归类（旧数据推断），否则按工作项。
     *
     * 早期只放行 `'category'`，是因为主进程还没接 cardType；现在新建卡必填 cardType，
     * `'item'` 必须能落盘，否则新建的工作项读一次就丢、被当成「未设置」。
     */
    ...(r.cardType === 'category' || r.cardType === 'item' ? { cardType: r.cardType as 'category' | 'item' } : {}),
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
    /* 描述时效 + 历史（#84）。只放行形状对的：ISO 串必须能被 Date.parse 认得，历史条目要
       有 text。形状坏的丢掉而不是硬塞——读进来写回去会污染用户文件。 */
    ...(typeof r.descriptionUpdatedAt === 'string' && !Number.isNaN(Date.parse(r.descriptionUpdatedAt))
      ? { descriptionUpdatedAt: r.descriptionUpdatedAt }
      : {}),
    ...(str(r.descriptionUpdatedBy) ? { descriptionUpdatedBy: str(r.descriptionUpdatedBy) } : {}),
    ...(Array.isArray(r.descriptionHistory)
      ? (() => {
          const hist = r.descriptionHistory
            .filter(
              (h): h is BoardDescriptionVersion =>
                !!h &&
                typeof h === 'object' &&
                typeof (h as BoardDescriptionVersion).text === 'string' &&
                typeof (h as BoardDescriptionVersion).at === 'string' &&
                !Number.isNaN(Date.parse((h as BoardDescriptionVersion).at))
            )
            .slice(-5)
          return hist.length ? { descriptionHistory: hist } : {}
        })()
      : {}),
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
    /* 工作项关系（骨架期字段，主进程读写到这一步才接通）。全部可选、不补默认值：
       归类 / 旧数据没有就是没有，补默认会让 `persist()` 凭空往每张卡上写这些键。 */
    ...(typeof r.parentId === 'string' && r.parentId.trim() ? { parentId: r.parentId.trim() } : {}),
    ...(num(r.childOrder) !== undefined ? { childOrder: num(r.childOrder) } : {}),
    ...(childState !== undefined ? { childState } : {}),
    ...(num(r.shelvedAt) !== undefined ? { shelvedAt: num(r.shelvedAt) } : {}),
    /* 留痕面两个页签的数据源。空数组不写回（同 `tags` / `commits`）：没验过就是没验过，
       不该在用户文件里多出一行 `"verifications": []`。 */
    ...(verifications && verifications.length ? { verifications } : {}),
    /* 功能点：**空数组不写回**（同 `tags` / `commits`）——没有功能点就是没有这个键。 */
    ...(features && features.length ? { features } : {}),
    /* 验收标准（#100）：**空数组不写回**（同 `features` / `tags`）——没有就是没有这个键。 */
    ...(acceptance && acceptance.length ? { acceptance } : {}),
    /* 验收项编号高水位（#235）：只有发过号（>0）才写；一条都没发过就不写这个键。 */
    ...(acceptanceSeqOut > 0 ? { acceptanceSeq: acceptanceSeqOut } : {}),
    ...(milestones && milestones.length ? { milestones } : {}),
    /* 测试门（#58）：可选、不补默认值；未配就是没有这个键（旧卡缺省放行）。 */
    ...(testCommand ? { testCommand } : {}),
    ...(testTimeoutMs !== undefined ? { testTimeoutMs } : {}),
    ...(testCheck ? { testCheck } : {}),
    ...(actor(r.owner) ? { owner: actor(r.owner) } : {}),
    creator: actor(r.creator) ?? { id: 'unknown', name: '未知' }
  }
}

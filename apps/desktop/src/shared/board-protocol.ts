/**
 * 看板（board）的 IPC 协议类型：主进程 `services/board.ts`、preload 与渲染层共用。
 *
 * 只放类型，不 import electron / fs —— 四个运行环境（main / preload / renderer / mobile）都要能读它。
 *
 * ## 命名：为什么不叫「任务 / Task」
 *
 * `tasks:` 这个 IPC 命名空间已经被**定时任务**占满（`services/tasks.ts` 的 8 条通道 + 广播），
 * `services/tasks-types.ts` 的头注释也明确警告过「绝不复用『任务 / Task』这一词面」。
 * 所以这里一律用 **board / 看板**，IPC 前缀 `taskboard:`，服务文件 `board.ts`。
 *
 * ## 两张板、四列车
 *
 * 需求（`req`）与 Bug（`bug`）各一张板，共用同一套四列状态（`BoardColumn`，顺序即看板列序）。
 * 一张卡属于哪张板由 `kind` 决定，与列无关——同一列在两板上语义相同（「待澄清」就是待澄清）。
 *
 * ## 正文不进协议
 *
 * 卡里只存**产物索引**（`BoardArtifact`，指向 `docs/req/<序号>-<短名>.md`）与**评论正文**，
 * 产物本身的 Markdown 跟代码走、不进 `board.json`。评论正文是自由 Markdown 字符串：
 * 「结构化报告固定分哪几段」由界面解析，协议只负责把正文存下来。
 * 若把段落结构写进协议，界面每改一次版式都要动协议与四方兼容，而那只是呈现。
 */

/**
 * 卡属于哪张板。
 *
 * - `req`：需求
 * - `bug`：Bug
 */
export type BoardKind = 'req' | 'bug'

/**
 * 看板面板当前在看哪块板：需求、Bug，或「全部」（两者一起看）。
 * `all` 只用于**界面视图与默认板设置**，卡自身的 `kind` 永远只能是 `BoardKind`。
 */
export type BoardViewKind = BoardKind | 'all'

/**
 * 卡所在的列。
 *
 * `clarify` 待澄清 → `clarified` 澄清确认 → `planned` 方案确认 → `building` 实现中
 * 是**线性工作流链**；`cancel`（已取消）是**旁路终点**，任何列都可能被判「不做」。
 *
 * ⚠️ **`'cancel'` 不在 `BOARD_COLUMN_ORDER` 里**。把 cancel 拼到链尾会让
 * `nextColumnOf('building')` 返回 `'cancel'`（实现中的卡长出「推进到已取消」按钮）、
 * `isLastColumn('building')` 变 false（结项入口从「实现中」跑到「已取消」列）。
 * 这是 `renderer/src/redesign/board-shared.ts:20-33` 已经写死的坑，后端必须同口径。
 *
 * 入参校验用 `BOARD_ALL_COLUMNS`（含 cancel）；推进链判断用 `BOARD_COLUMN_ORDER`（不含）。
 */
export type BoardColumn = 'clarify' | 'clarified' | 'planned' | 'building' | 'cancel'

/**
 * 四列工作流的顺序（唯一事实来源：界面列序 + 推进链计算）。
 *
 * **不含 `cancel`** —— 它是旁路终点，不参与推进链。要校验「是不是合法列名」用
 * `BOARD_ALL_COLUMNS`，别用这个（用错了会悄悄拒掉已取消列的合法操作）。
 */
export const BOARD_COLUMN_ORDER: readonly BoardColumn[] = [
  'clarify',
  'clarified',
  'planned',
  'building'
] as const

/**
 * 全部合法列：工作流四列 + 旁路终点 `cancel`。**入参校验 / 读盘归一用这个**。
 *
 * 为什么不叫 `BOARD_COLUMN_ORDER`：那个名字已经被四列链占着，改它的语义会让
 * 「下一列是数组下一个」这类消费点悄悄错位（多出「推进到已取消」）。
 */
export const BOARD_ALL_COLUMNS: readonly BoardColumn[] = [...BOARD_COLUMN_ORDER, 'cancel'] as const

/**
 * 列的中文名（给模型读 / 给错误消息用）。
 *
 * 放在 `shared/` 而不是各模块私有：`main/services/tools.ts` 里已有一份（`COLUMN_LABEL`），
 * `board.ts` 的 `closeoutCard` 又要用它拼「只能在『实现中』结项（当前在『待澄清』）」。
 * 各写一份必然漂（改一处文案另一处不变），而 `board.ts` 又不能反向 import `tools.ts`
 * （`tools.ts` 已经 import `board.ts`，构成循环）。
 *
 * `Record<BoardColumn, string>` 是**故意的穷尽映射**：加列不补 key 会编译报错（TS2741），
 * 「加列必须同步文案」由 tsc 强制。
 */
export const BOARD_COLUMN_LABEL: Record<BoardColumn, string> = {
  clarify: '待澄清',
  clarified: '澄清确认',
  planned: '方案确认',
  building: '实现中',
  cancel: '已取消'
}

/** 一张板上的卡属于哪个板（`kind` 的合法值，主进程校验用）。 */
export const BOARD_KINDS: readonly BoardKind[] = ['req', 'bug'] as const

/* ═══════════════════════ 项目（多项目） ═══════════════════════
 *
 * 项目是**互斥单值归属**（不是标签）：一张卡只属于一个项目。
 *
 * ⚠️ **`seq` 不按项目独立**：它是全局单值递增（`board.ts` 的 `lastSeq`），卡号 `#N`
 * 全局唯一。所以迁卡到别的项目**不重新编号**（`deleteProject` 的 `moved` 里 `from === to`）。
 * 早先这里写过「`seq` 也按项目独立」，那与实现不符，已改正。
 * 真要做按项目编号，会连带改 `lastSeq` 语义与 `docs/<projectId>/req/0007-` 的产物路径约定，
 * 是独立需求。
 */

/** 一个项目。`root` 是工作目录，`null` 表示还没指定。 */
export interface BoardProject {
  id: string
  name: string
  root: string | null
  createdAt: number
  /**
   * **最近一次修改**（改名 / 改绑定目录 / 归档 / 恢复）的时刻。
   *
   * 与卡的 `updatedAt` 同一口径：任何写操作都刷新它。`createdAt` 回答「什么时候建的」，
   * 它回答「什么时候动过」——项目列表想按活跃度排、或想知道某项目是否久未打理时要它。
   *
   * 必有字段：主进程在 `createProject` 铸初值、`updateProject` / `archiveProject` /
   * `unarchiveProject` 每次写都刷新。旧数据没有它时 `normalizeProject` 用 `createdAt` 兜底
   * （没有更准的信息，至少不是 0）。
   */
  updatedAt: number
  /** 归档时间。非空＝已归档（列表默认不显示，可显式要求包含）。 */
  archivedAt?: number
}

/** 新建项目。 */
export interface BoardProjectCreate {
  name: string
  root?: string | null
}

/** 改项目。只允许改这两项 —— `id` / `createdAt` 不可变。 */
export interface BoardProjectUpdate {
  name?: string
  root?: string | null
}

/**
 * 删项目时，项目下那些卡怎么办。**必须显式指定**，没有默认值：
 * 删项目不该顺手抹掉用户的需求与留痕（见 preload 的 deleteProject 注释）。
 *
 * ## 为什么叫 `mode` 而不是 `cards`
 *
 * 早先字段名叫 `cards: 'archive' | 'move'`，极易误读成「把卡归档 / 迁走」两种都在动卡。
 * 实际 `'archive'` 是**归档整个项目、卡一张都不动**，只有 `'move'` 才处理卡——
 * `cards` 这个名把「归档项目」和「安置卡」混成一件事。改成 `mode` 后语义对齐：
 * 它是「这次删除操作的处置方式」，两档含义见下。
 */
export interface BoardProjectDeleteMode {
  /**
   * - `'archive'` **归档整个项目，项目不删、卡一张不动**（之后可恢复）。
   * - `'move'` 把卡迁到 `moveTo` 指定的项目，然后**真的删掉**这个项目。
   */
  mode: 'archive' | 'move'
  /** 迁往哪个项目。`mode: 'move'` 时必填。 */
  moveTo?: string
}

/**
 * 优先级。三档，**不含 P3**：这张板只收「已经决定要做」的事，没有「有空再说」。
 *
 * 卡面上显示（用户定的「卡上放优先级和标签」），详情页可改。
 */
export type BoardPriority = 'P0' | 'P1' | 'P2'

/** 优先级的合法值（主进程校验用）。 */
export const BOARD_PRIORITIES: readonly BoardPriority[] = ['P0', 'P1', 'P2'] as const

/**
 * 标签归一：**去掉空白项、按原顺序去重**。三个写入口（创建卡 / `board_update` / 详情保存）
 * 共用这一份，不再各自在调用点写一遍 `filter(...)`。
 *
 * 为什么去重放在协议层：标签在卡面上是「最多 2 个 + N」，重复项会吃掉显示名额
 * （`['bug','bug','bug']` 显示成「bug bug +1」），而三处各写一遍时只有一处记得去重。
 * 大小写**不**合并：`AI工具` 与 `ai工具` 是用户眼里的两个标签，擅自合并等于改人家数据。
 */
export function cleanTags(tags: readonly string[] | undefined): string[] {
  if (!Array.isArray(tags)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const t of tags) {
    if (typeof t !== 'string') continue
    const v = t.trim()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

/* ══════════════════════ 提交（卡的产出物） ══════════════════════
 *
 * 这张板是 AI 的需求中台：**卡的产出物就是提交**，不再有「产物文件」那个对象。
 * 只存标识符与摘要，**不存 diff**（看板不是 code review 工具）；点进去才现算文件改动。
 */

/**
 * 逐行 diff 的一行。
 *
 * **照主进程 `main/services/git.ts` 的 `parseUnifiedDiff` 产出的形状**，不要另发明一套：
 * 渲染层用同一个形状画 diff，真实数据接上来时这一层不用改。
 */
export interface BoardDiffLine {
  type: 'hunk' | 'add' | 'del' | 'ctx'
  text: string
  /** 旧文件行号（`add` 没有）。 */
  oldNo?: number
  /** 新文件行号（`del` 没有）。 */
  newNo?: number
}

/** 一次提交里一个文件的改动（由 `git show <sha> --numstat` + 逐文件 diff 得到）。 */
export interface BoardCommitFile {
  path: string
  additions: number
  deletions: number
  /** 解析好的行。**只在「进提交详情页」时现算**，不落盘（diff 会过期，sha 不会）。 */
  lines?: BoardDiffLine[]
}

/**
 * 挂在**提交**上的评论：CR 式的普通评审意见，**不套卡评论那套三段校验**。
 *
 * 两级 CR 评审回复（仿 GitHub / Aone code review）：一级是评审意见，二级是「回复某条意见」。
 * 二级回复不承载 `resolved`（那条意见解不解决看一级）。见下两个可选字段。
 */
export interface BoardCommitComment {
  id: string
  /** 作者显示名。提交评论是短评，不需要 `BoardActor` 那套 id+name 成对结构。 */
  author: string
  body: string
  resolved?: boolean
  createdAt?: number
  /**
   * 回复的是哪条一级评论。语义对齐 `BoardComment.parentId`：**二级回复不承载 `resolved`**。
   *
   * 为两级 CR 评审回复预留。**写入侧校验已实现**（`board.ts` 的 `addCommitComment`）：
   * `parentId` 必须指向同一提交下确实存在的评论，否则拒绝（否则会出现回复挂空）；
   * 指向二级评论时自动挂到它的一级父（最多两级）；回复已解决的一级评论会把它重开。
   */
  parentId?: string
  /**
   * 作者 id（人类 / AI 的 id）。**可选**。
   *
   * 为什么要它：① 区分「AI 写的」与「人写的」，只有显示名的话同名或改名后会判错；
   * ② 二级 @ 被回复人时要有稳定 id，靠 `author` 名字猜会错。
   *
   * 旧数据没有这个字段，读取方必须允许它缺省（不要按「必有」写死）。
   */
  authorId?: string
}

/** 关联的提交。 */
export interface BoardCommitRef {
  /** 完整 sha（40 位）。界面上只显示前 8 位。 */
  sha: string
  /** 提交信息首行。 */
  message: string
  author?: string
  /** 提交时刻（epoch ms）。 */
  at?: number
  /**
   * 所属包 / 模块（如 `renderer` / `main` / `shared`）。
   * **可空**：不填就平铺显示——不为了分组强迫编造一个包名。
   */
  package?: string
  /**
   * 这条关联是怎么来的。三条路互为兜底：
   * - `agent`：AI 写完 commit 后主动写入（主路径）
   * - `gitlog`：扫 `git log` 反查卡号补上的（兜底，防漏报）
   * - `manual`：人粘贴 sha 手动补的
   */
  source?: 'agent' | 'gitlog' | 'manual'
  /** 该 commit 的增删行数汇总（`+209 -1`）。**只是汇总，不是 diff**。 */
  additions?: number
  deletions?: number
  /** 挂在这条提交上的评论。 */
  comments?: BoardCommitComment[]
}

/**
 * 结项时填的 4 项：这张卡做完之后沉淀下来的东西。
 *
 * 为什么存在卡上而不是另存文件：这 4 项与这张卡一一对应，界面以卡为单位读它。
 * 真要生成文档，由主进程在落盘时另做，不影响这里的形状。
 *
 * ⚠️ `closedAt` 在**存储形状**里是必有的，但**入参**用 `BoardCloseoutValues`（不含它）：
 * 时刻由主进程铸，调用方给什么值都不算数。分成两个类型是为了让「界面不需要知道时刻」
 * 这件事在类型上就成立——界面拿 `Omit` 过的入参调，编译期就不会漏传或传错。
 */
export interface BoardCloseout {
  /** 稳定知识 1：做完沉淀下来、以后不会变的事实。 */
  stable1: string
  /** 稳定知识 2：沉淀下来的做法。 */
  stable2: string
  /** 流程改进 1：下次该照做的。 */
  improve1: string
  /** 流程改进 2：下次该避免的。 */
  improve2: string
  /** 结项时刻（主进程铸，不信调用方传的值）。 */
  closedAt: number
}

/**
 * 结项的**入参**：4 项内容，不含 `closedAt`。
 *
 * 为什么单列一个类型而不是让调用方传 `BoardCloseout`：那个类型要求 `closedAt`，
 * 而界面根本不知道也不该决定结项时刻。让调用方随便填一个时刻，再由主进程覆盖，
 * 是「类型上撒谎」——调用方以为自己传的值生效了。
 */
export type BoardCloseoutValues = Omit<BoardCloseout, 'closedAt'>

/**
 * 把结项内容里的一个 `\n` 串拆成条目数组：逐行 trim、丢掉空行。
 * 结项表单用 `\n` 存「一组多条」，只读展示要按 bullet 逐条列 —— 这里统一口径，
 * 结项面板只读、以及将来别处要读 `card.closeout.*` 都走它，别各写一份 split。
 *
 * ## 为什么在 `shared/` 而不是 `renderer/src/redesign/board-shared.ts`
 *
 * 它原本在 `board-shared.ts`，那里注明了「将来别处要读都走它」。后来真有第二处：
 * 主进程的 `board_get` 要把结项四组拆成 bullet 输出给 AI。主进程**不能** import
 * `renderer/src/redesign/board-shared.ts`——那个文件还 import 着 `lucide-react`（图标组件），
 * 主进程不加载 React。所以按「四方共用就放 `shared/`」搬到这，渲染层再 re-export 一次，
 * 界面的现有调用点一个字都不用改。
 *
 * **判据：全仓 `split('\n')` 拆结项内容的实现只允许这一处。**
 */
export function closeoutItems(raw?: string): string[] {
  if (!raw) return []
  return raw
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

/* ══════════════════════ 结项（会话内结项卡） ══════════════════════
 *
 * 结项不再是「主进程出候选 → 渲染层逐条确认」那条只读通道了：改为会话内 AI 调
 * `board_propose_closeout` 出结项卡（`DisplayBlock.reqcloseout`），用户编辑后经
 * `chat:resolve-req` 写板。这里只留「结项按钮 → 打开结项对话」的回执类型。
 */

/**
 * `taskboard:launch-closeout` 的回执：把用户送到「这张卡的结项对话」。
 *
 * 本通道不产候选、不写板，只负责定位/新建会话并起一轮。界面据 `sessionId` 切到那个对话。
 */
export type BoardCloseoutLaunchResult =
  | { ok: true; sessionId: string; /** 新建了会话（false = 复用已有来源会话） */ created: boolean }
  | {
      ok: false
      reason: 'not-found' | 'closed' | 'not-building' | 'discarded' | 'no-model' | 'unknown'
      message?: string
    }

/** 一条认领：哪个会话在管这张卡、它最近一次对这张卡写入是什么时候。 */
export interface BoardClaim {
  sessionId: string
  /**
   * 会话显示名。
   *
   * **没传 / 取不到时界面回落显示 id 前 8 位，不要伪造一个名字。**
   * 缺失是常态：老数据没有、以及会话已被删除时。
   *
   * ## 这是快照还是实时值
   *
   * 落盘的是**认领那一刻的快照**（会话改名不会回写历史），但主进程读卡时会用
   * 会话索引里的当前标题**刷新一遍**（`refreshClaimNames`，见 `board.ts`）。
   * 效果就是「显示的名字总是当前的，而落盘的快照只在会话读不到时兜底」。
   *
   * 为什么两边都要：只靠实时值，会话被删后界面会显示一串 id 前缀（用户看不懂那是谁）；
   * 只靠快照，用户改名后看板上永远显示旧名字。
   */
  name?: string
  /** 最近一次对这张卡写入的时刻（epoch ms）。评论唤醒按它排序，取最近的那个。 */
  lastActiveAt: number
}

/**
 * 一张卡最多保留几个认领（按 `lastActiveAt` 淘汰最旧的）。
 *
 * 为什么是常量而不是设置项：这不是用户调优的参数，是**防数据损坏的护栏**。
 * 调大了没有对应收益（20 个会话同时管一张卡本来就是异常），只会让每次评论多遍历几轮。
 */
export const BOARD_CLAIMS_MAX = 5

/**
 * 看板评论队列的**结构化快照**（界面用来在卡上显示「有评论在等 AI 处理」）。
 *
 * ## 为什么带 `sessionId`
 *
 * `pending` 是 `Map<sessionId, Map<cardId, …>>`。一张卡的 `claims` 里可能有多个会话
 * （`touchClaim` 会让每个写过的人进 claims），而 `enqueueBoardComment` **只投给
 * `lastActiveAt` 最大的那个**。渲染层若只按 `cardId` 过滤，会把「B 会话的队列」当成
 * 「A 会话在等」，橙点/红点张冠李戴。所以必须带上是哪个会话的队列。
 *
 * ## 为什么是 `dueAt` 而不是 `since`
 *
 * 合并窗口在**每条新评论到达时重置**。用「最早那条评论的 createdAt」当起点的话，
 * 一张卡 10 秒内连写 3 条时，第 30 秒就会被判「卡住」，而实际窗口才刚开始 20 秒——
 * **会误报**。`dueAt` 直接是「定时器该响的时刻」，判 `Date.now() > dueAt + 宽容` 才准。
 */
export interface BoardQueueState {
  entries: Array<{
    /** 这条队列挂在哪个会话上（不是卡的 claims[0]，见上）。 */
    sessionId: string
    cardId: string
    /** 待处理评论条数。 */
    comments: number
    /** 合并窗口到期时刻（epoch ms）。 */
    dueAt: number
  }>
}

/**
 * 看板设置（全局一份，存 `~/.deva-plus/board-settings.json`，不进 `board.json`）。
 *
 * 为什么不进 `board.json`：那是**卡的数据**（用户资产），这是**界面偏好**。
 * 混在一起会让「改个列宽」和「改一张卡」走同一条落盘路径，一次失败牵连另一件。
 */
export interface BoardSettings {
  /** 草稿卡是否显示。关掉后草稿从列里消失（数据仍在，不会被删）。 */
  showDrafts: boolean
  /** 拖到最后一列时自动确认，不再留「手工改列，未确认」。 */
  autoConfirm: boolean
  /** 列宽（px 字符串）。**存字符串不存数字**：界面直接拼进 CSS，数字要再转一次容易漏。 */
  columnWidth: string
  /**
   * 看板默认打开哪块板（也决定单板下新建卡的默认归属）：
   * `all` 同时看需求与 Bug，`req` / `bug` 只停在那块板。
   * 旧配置显式存 `req` / `bug` 时原样保留；缺字段 / 未知值回落 `all`。
   */
  defaultKind: BoardViewKind
  /**
   * **质量门开关**（M2-F，用户「你给配置，可开可关质量门」）。
   *
   * 三列各自独立。**开着的列**：AI 调 `board_move` 把卡往前推、且**经过区间内任一列开着**时，
   * **不落盘**、只出一张 F 卡（`reqadvance`）等用户点「确认推进」；**经过区间全关**：AI 推过去
   * 直接经 `advanceCard` 落盘、不出 F 卡。
   *
   * ⚠️ **开关只决定要不要弹 F 卡确认，不决定要不要校验证据**（#51）。`board_move` / 确认 F 卡 /
   * 人类拖拽一律走 `advanceCard`，逐列硬证据不齐时整体拒绝目标列——关掉质量门只是不用人工多点一次
   * 确认，不是跳过澄清 / 决策门槛。
   *
   * 为什么做成配置而不是写死「三列全开门」：方案原意是「每一格往前都是质量门、都要人确认」，
   * 但这是**产品节奏**问题而非安全边界——有的项目想让 AI 一路推到底。开关让用户按项目调，
   * 后端只负责读配置办事（本轮不做界面开关 UI，改配置文件即生效）。
   *
   * 默认**三列全开**（保方案原意）。字段缺省按 `true` 补：旧文件没有它时行为与改造前一致
   * （改造前等价于「全开」，只是那时代码错成「已落盘」）。
   */
  qualityGates: { clarified: boolean; planned: boolean; building: boolean }
}

/**
 * 看板设置的**默认值**（唯一事实来源：主进程缺文件时返回它，界面首帧也用它）。
 *
 * 为什么不把默认值写进文件：写进去之后「恢复默认」就得另存一份「什么是默认」，
 * 两份一旦漂移，用户会看到两个不同的默认值。
 *
 * ⚠️ 新增字段时必须在这里给值。旧文件缺该字段时按这里的键补；这里也漏了的话读出来是
 * `undefined`，界面把假值当 `false`，表现为「开关自己关了」。
 */
export const DEFAULT_BOARD_SETTINGS: BoardSettings = {
  showDrafts: true,
  autoConfirm: false,
  columnWidth: '240',
  defaultKind: 'all',
  /* 质量门默认三列全开（保方案原意：往前每一格都要人确认）。 */
  qualityGates: { clarified: true, planned: true, building: true }
}

/**
 * 一个人（作者 / 创建者 / 负责人）。
 *
 * 为什么是对象而不是两个平铺字段：卡片上的 `creator` / `owner` 是**卡的属性**，成对使用，
 * 分散成 `creatorId` / `creatorName` 会让界面每处都写两遍。
 *
 * 与 `BoardComment` 的 `authorId` / `authorName` 平铺形状不同，是有意的：评论是结构化长报告，
 * 可能被单独复制 / 导出 / 转发到别处，作者信息必须跟正文自洽地待在同一层，不能指望外面那个卡片还在。
 */
export interface BoardActor {
  /** 稳定标识（角色 id / 成员 id；用户本人用 `'user'`）。 */
  id: string
  /** 显示名。**订阅方直接绘这个名字**，不自行查表——查不到时界面会画成空白，等于丢作者。 */
  name: string
}

/**
 * 一条评论：结构化长报告。
 *
 * 正文 `body` 是 Markdown 字符串。**协议不定义「固定几段」**——那是界面的呈现约定
 * （比如「结论 / 依据 / 风险 / 下一步」），改版式时界面自己解析，协议不动。
 *
 * `resolved` 可选：界面可以把「已处理」的评论折叠起来。**它的语义只作用于一级评论**
 * （见 `parentId`）——二级回复不承载解决状态，即便字段被写上也不参与判断。
 */
export interface BoardComment {
  id: string
  /** 作者标识（见 `BoardActor.id`）。字段必须留：现在只有主角色说话，将来会有成员 / 用户本人。 */
  authorId: string
  authorName: string
  /** 写入时刻 UTC epoch ms。由主进程铸，不信渲染层传的值。 */
  createdAt: number
  /** 报告正文（Markdown）。空字符串允许（占位评论），但界面应避免写空。 */
  body: string
  /**
   * 回复哪条评论。**为空 = 一级评论**（对整张卡说）；**有值 = 对那条的回复**（二级）。
   *
   * ## 为什么需要它
   *
   * 「留痕」要能回答「这句话是在回应什么」。没有它，一串评论只能按时间排，
   * 分不清哪句是对哪句的回答、哪句已经把前面那条处理掉了。
   *
   * ## 三层规则（主进程 `addComment` 执行，见那里的注释）
   *
   * 1. `parentId` 必须指向**同一张卡上存在的**评论，否则拒绝（`invalid`）。
   * 2. **最多两级**：指向一条二级评论时，自动挂到它的**一级父**上（不报错）。
   * 3. 回复一条**已解决的一级评论** → 把它 `resolved` 改回 `false`。
   *    理由：AI 可能标错、或改得不对，人要能在同一处继续说；不重开的话
   *    AI 会以为已处理而不再处理。
   *
   * ## 为什么是可选
   *
   * 老数据（W6 之前写的评论）没有这个字段。可选 = 缺失即一级评论，这是最自然的缺省：
   * 那时还没有回复这回事。**读的地方一律按「缺省 = 一级」处理**，不要区分 `undefined` 与 `null`。
   */
  parentId?: string
  /** 界面可折叠「已处理」的评论。**只对一级评论有意义**（二级回复不参与解决状态）。 */
  resolved?: boolean
  /**
   * 这条一级评论是否**待处理**：未解决的待处理评论会挡「待澄清 → 澄清确认」的推进门
   * （`shared/board-gates.ts` 的 `evaluateGate('clarified')`）。`false` = 记录型（只留痕、不挡门）。
   *
   * ## 谁写、缺省怎么算
   *
   * 由主进程 `addComment` 落：人写的一级评论缺省 `true`（显式传 `false` 即记录型）；
   * AI 写的一律 `false`；想升级成待处理由人在界面上切换（`setCommentBlocking`）。
   * **二级回复不承载**：范围只在一级，二级即便被写上也按 `isBlockingComment` 忽略。
   * **系统留痕恒 `false`**：带 `systemNote` 的评论永远不算待处理（`isBlockingComment` 直接排除）。
   * 老数据没有这个字段 → 按 `authorId === 'user'` 推（见 `isBlockingComment`）。
   */
  blocking?: boolean
  /**
   * 这条评论**被投递进唤醒队列**的时刻（epoch ms）。**内部字段，界面不读。**
   *
   * ## 为什么需要它
   *
   * 人可能在一张**还没有认领会话**的卡上写评论。那种评论不能立刻入队（唤醒谁都是猜的），
   * 但也不能丢——用户在界面上「指派」某个会话之后，那些评论应当被**补发**。
   * 补发时要能回答「哪些已经投递过」，否则每次指派都重发一遍，AI 会重复处理同一批评论。
   *
   * ## 为什么不用 `resolved` 兼作这个标记
   *
   * `resolved` 的语义是「人 / AI 认可这条已经解决」，与「有没有进过队列」是**两件不同的事**：
   *  - AI 回复带 `parentId` 时会自动 resolve，**但不带 parentId 的一级评论回复不会**
   *    （实测：`#1` 卡上 AI 两条一级回复后，两条 user 评论的 `resolved` 仍是 `undefined`）；
   *  - 人也可能手动把某条未处理的评论标成已解决（"这条不用管了"），那时它确实不该再入队，
   *    但这属于另一条独立规则，不该由它来承载"入过队"。
   * 拿 `resolved` 兼作入队标记，会让「已处理完但没 resolve」的评论每次指派都重复入队。
   *
   * ## 为什么是可选
   *
   * 老数据没有这个字段。缺失 = **从未投递过**，正好是要补发的那些。
   */
  queuedAt?: number
  /**
   * 这是**系统写入**的留痕，不是人写的结构化报告（如「按建议退回」的依据）。
   *
   * 为什么要这个标记：卡评论有三段模板校验（`## 事实源读取` / `## 关键发现` /
   * `## 待确认口径`），那是**人写报告**的约定。系统留痕（退回依据）天生不是报告，
   * 不该被同一套校验拦住显示「这份评论缺一段」——那条警告会让读者以为依据不合规。
   *
   * 取值即留痕类型；将来加别的系统留痕时照这个形状加枚举值，不要另开字段。
   */
  systemNote?: 'rollback' | 'advance-force'
  /**
   * 评论类型。**可选，缺省按 `'note'` 解释**（老数据没有这个键）。
   *
   * - `note`   人写的讨论（一句话也算）
   * - `report` AI 写的结构化报告（可套三段模板，但**校验不是必须的**）
   * - `event`  系统事件（换列、退回依据、关联提交）
   *
   * ## 与 `systemNote` 的关系（不合并）
   *
   * `systemNote` 是**细分的系统事件种类**（`rollback` 按建议退回依据 / `advance-force` 人类带缺口强推记录），`kind === 'event'` 是它的
   * 上位类别。二者语义不同：`systemNote` 回答「这条是不是系统代笔」，`kind` 回答「这条是什么
   * 种类的内容」。将来 `event` 会有多种 `systemNote` 之外的值，所以不能拿一个字段兼作两件事。
   *
   * ## 谁来写
   *
   * 由主进程 `addComment` 按 caller 推导（人 `note` / AI 带 `systemNote` 是 `event` /
   * AI 其他 `report`），**不由渲染层或模型随便传**——见 `BoardCommentInput.kind` 的写入约束。
   */
  kind?: 'note' | 'report' | 'event'
}

/** 评论类型的合法取值（`BoardComment.kind`；主进程归一 / 校验用）。 */
export const BOARD_COMMENT_KINDS: readonly NonNullable<BoardComment['kind']>[] = ['note', 'report', 'event'] as const

/**
 * 这条评论算不算**待处理**（挡「待澄清 → 澄清确认」的推进门）——门禁（`shared/board-gates.ts`）
 * 与渲染层（徽标 / 切换按钮）共用这一份，不各写一份。
 *
 * 口径：
 *  - **二级回复恒不算**（只认一级评论；`blocking` 不落在回复上）。
 *  - **系统留痕恒不算**（`systemNote`：系统代笔的事件永远不该挡门，即便数据里被写成 `blocking: true`）。
 *  - 显式 `blocking` 优先（`true` 待处理 / `false` 记录型）。
 *  - 老数据缺这个字段 → 按作者推：`authorId === 'user'` 算待处理，其余（AI / 成员）算记录型。
 *    那时还没有「待处理 / 记录」之分，人写的是要求、AI 写的是汇报，这个缺省正好对上。
 */
export function isBlockingComment(
  c: Pick<BoardComment, 'parentId' | 'blocking' | 'authorId' | 'systemNote'>
): boolean {
  if (c.parentId) return false
  if (c.systemNote) return false
  if (typeof c.blocking === 'boolean') return c.blocking
  return c.authorId === 'user'
}

/**
 * 一条决策留痕：**定了什么、否掉了什么、为什么**。
 *
 * ## 为什么它是卡上的一等对象，而不是评论的一种
 *
 * 评论是过程，决策是结论。把结论混在评论里，半年后翻记录的人要一条条读完才知道「现在到底按哪个做」；
 * 而这张板对 AI 的第一价值恰恰是「干这件活之前先把已经定了什么读到手」。
 *
 * ## 为什么 `reason` 必填
 *
 * 只存结论不存理由，等于逼下一个人（或下一次的 AI）重新想一遍，而且想不出当时为什么。
 * 更糟的是「理由」这条最容易被编——AI 会把「我觉得这样好看」包装成「这样符合阅读行长」。
 * 所以：**AI 只能写 `proposed`**，人点确认才升 `confirmed`（权限黑名单那道防线之外的第二道）。
 *
 * ## `stage` 现在不用，但必须现在建
 *
 * 决策被推翻时按变更性质分流回退（语义级退澄清、范围级退方案、细节不回退）。
 * 那个建议动作是 W3 的事，但字段形状现在定下来，W3 才不用改数据结构。
 */
export interface BoardDecision {
  id: string
  /** 结论：定了什么。一句话。 */
  conclusion: string
  /** 被否掉的方案。可空——有些决定没有替代方案。 */
  rejected?: string
  /** 采纳理由 / 否决理由。**不能为空，空了这条决策就没有价值**。 */
  reason: string
  /**
   * 生效范围：模块名或文件路径。**单一字符串**。
   *
   * 一条决策对应一个主要模块；真需要记两个模块，就记两条决策。
   * 之所以不做 `string[]`：它是反查的索引键，一条决策挂多个键会让「这个模块有哪些决策」
   * 的答案里混进只沾一点边的条目，反而查不准。
   *
   * ⚠️ 已知弱点：**不做文件存在性校验**。AI 写错一个文件名，这条决策就查不出来了。
   * 这是方案里明确接受的代价（靠约束 AI 填对，而不是靠系统保证）。
   */
  scope: string
  /** 这条决策属于哪一层。W3 的退回建议要用它分流。 */
  stage: 'semantic' | 'scope' | 'detail'
  /** 状态。**AI 只能写 `proposed`**；`confirmed` / `rejected` 必须是人的动作。 */
  status: 'proposed' | 'confirmed' | 'rejected' | 'superseded'
  /** `status === 'superseded'` 时必填：被哪条决策取代（另一条决策的 `id`）。 */
  supersedes?: string
  /**
   * **提议取代**：本条新决策打算取代哪条旧决策（同卡另一条决策的 `id`）。只在 `proposed` 阶段有意义。
   *
   * ⚠️ 与 `supersedes` **方向相反**，两个字段别混：
   *  - `supersedes` 在**被取代者**身上、指向取代它的那条（「我被 X 取代」），`status === 'superseded'` 时必填；
   *  - `replaces` 在**取代者**身上、指向它要取代的那条（「我要取代 X」）。
   *
   * 为什么分成两个字段：AI 只能写 `proposed`（`board-decision.ts` 的黑名单），改不动别人的状态；
   * 而「标别人为已失效」是人的动作。所以 AI 只能在**自己这条新决策**上记下意图，
   * 等人在确认时一并把旧条目标成 `superseded`（那时旧条目的 `supersedes` 才指向本条）。
   * 若把意图也塞进 `supersedes`，同一个字段会按状态有两种方向，读的人必须先看状态才敢解释——
   * 而且 `setDecisionStatus` 落任何非 `superseded` 状态都会 `delete d.supersedes`，意图会被静默抹掉。
   */
  replaces?: string
  /**
   * 用户**驳回该候选时**填的理由。仅 `status === 'rejected'` 时有意义。
   *
   * 缺失 = 用户没说明（绝不在主进程写「未说明」这类中文哨兵串）。
   *
   * ⚠️ 与上一个字段 `rejected` **不是一回事**：`rejected` 是「这条决策采纳的方案之外、
   * 被否掉的替代方案」；本字段是「这条决策候选本身被用户驳回时给的理由」。两句话都要留：
   * `reason` 保留 AI 当初的提议理由、本字段记用户否决理由，都进结项材料。
   */
  rejectReason?: string
  /** 谁定的：`'user'` 或角色 id。 */
  decidedBy: string
  /**
   * **裁决时刻**（这条决策被确认 / 驳回 / 标失效的 UTC epoch ms）。缺失 = 老数据，或还没裁决过。
   *
   * 与 `createdAt` 是两件事，**不要拿 `createdAt` 冒充裁决时间**：
   *
   * - `createdAt` = **提议时刻**（AI 提候选那一刻），`proposed` 的条目只有它；
   * - `decidedAt` = **人拍板那一刻**，与 `decidedBy` 同一时刻产生（见 `decidedBy` 的「谁定的」）。
   *
   * 为什么必须分开：界面上「确认于 2026-12-07」显示的是裁决时间（`BoardDecisionBlock.tsx`
   * 的 `decidedAt` 一行）。候选搁了三天才被确认时，两者差三天；用 `createdAt` 顶替会让
   * 「什么时候被否的」「什么时候改的主意」这类问题**系统性错序**——把提议顺序当成了决策顺序。
   *
   * 也不在每个「状态变了」之外刷新：状态没变（如 confirmed → confirmed 只改结论）不动它，
   * 那一次不是新的裁决。`superseded` 记的是**标失效那一刻**，不是被取代者确认的时刻。
   */
  decidedAt?: number
  /** 写入时刻 UTC epoch ms。由主进程铸，不信渲染层传的值。 */
  createdAt: number
}

/**
 * 产物索引：指向一份**跟代码走**的 Markdown。
 *
 * `path` 是**相对仓库根的路径**（如 `docs/req/0007-失败文案.md`），不是绝对路径：
 * 仓库可能被移动 / 换机器打开，绝对路径立刻失效，而相对路径跟着代码走。
 *
 * ⚠️ **不存正文**。产物正文在磁盘上，界面要用就去读文件（走 `fs:` 那套通道）。
 * 把正文塞进 `board.json` 会让它随每张卡膨胀，且与磁盘上的文件出现两份不一致的副本。
 */
export interface BoardArtifact {
  /** 相对仓库根的路径，如 `docs/req/0007-失败文案.md`。 */
  path: string
  /** 该产物最后一次被（重新）关联的时刻。 */
  updatedAt: number
  /** 一句话摘要，供列表里不打开文件也能认出来。 */
  summary?: string
}

/* ═══════════════════ 功能点（#29 独立字段） ═══════════════════
 *
 * 一张卡要做到的若干条目。**以前是描述正文里的 `- [ ]`**，2026-12 用户拍板改成独立字段：
 *
 *   「功能点现有，然后描述里面引用的功能点里的才对吧」
 *   「描述你又不一定只能有编辑区，不能多加个组件引用功能点里面的内容吗？你一定要显示在文本里面吗」
 *
 * 为什么不再复用正文解析（#27 的方向，已被本卡推翻）：
 *  - 正文是**叙述**，功能点是**结构化数据**，两者生命周期不同（正文按段落读，功能点按条勾）；
 *  - 存正文里就只有一份真值，界面要勾一条、AI 要读一条，都得「改文本 + 解析」，任一环出错就是静默丢改动；
 *  - 正文里的 `- [ ]` 与「只是举例说明」分不开（围栏代码块、行内代码里的 `- [ ]` 都要靠正则排除）。
 *
 * 所以：**真值在 `BoardCard.features`**，正文里不再写功能点。老数据由载入期一次性迁移
 * （`board-store.ts` 的 `migrateFeaturesIntoFields`）。
 */

/** 功能点三态。`dropped` = 决定不做（与工作项同口径，进度也算「已了结」）。 */
export type BoardFeatureStatus = 'todo' | 'done' | 'dropped'

/**
 * 描述的一个历史版本（`BoardCard.descriptionHistory` 的元素）。
 *
 * 记的是**被覆盖的旧正文**：`text` 是改之前那一版，`at`/`by` 是这次改写的时间与改动人。
 * 所以「最近一次由谁改」看 `descriptionUpdatedBy`，回滚到上一版取 `history` 最后一条的 `text`。
 */
export interface BoardDescriptionVersion {
  /** 这次改写的时刻（ISO 串，与 `descriptionUpdatedAt` 同源）。 */
  at: string
  /** 谁改的：`ai` = 模型/成员（写工具走的路径），`user` = 界面上的人。 */
  by: 'ai' | 'user'
  /** 显示名（如「Deva」/「用户」）。 */
  byName: string
  /** 这次改写的摘要一行（新描述首行截断），供历史列表显示。 */
  summary: string
  /** 被覆盖掉的旧正文（Markdown）。 */
  text: string
}

export interface BoardFeaturePoint {
  /** 主进程铸：`fp_<时间>_<随机>`。**按 id 局部改**，不用数组下标（下标在并发增删下会指错）。 */
  id: string
  /** 单行文本。真值在这里，不在描述正文里。 */
  text: string
  status: BoardFeatureStatus
  /** 只有 `status === 'dropped'` 有意义：为什么不做。其余状态带它会被归一清掉。 */
  dropReason?: string
}

/**
 * 功能点的局部写入口（`taskboard:feature-write`）。
 *
 * **按 `id` 改，不按下标、也不整段替换**：整段替换（`save-detail`）在两个人同时改不同条目时
 * 会互相覆盖；按下标则在并发增删后指错条目（删了中间一条，下标全前移）。
 */
export type BoardFeatureWriteAction =
  | { action: 'add'; text: string }
  | { action: 'toggle'; id: string }
  | { action: 'remove'; id: string }
  | { action: 'set-text'; id: string; text: string }
  | { action: 'set-status'; id: string; status: BoardFeatureStatus; dropReason?: string }

/**
 * 一条验收项的**验证绑定**（#235）：这条标准怎么验。
 *
 * - `command`：机器执行——跑这条命令，`board_verify` 带 `criterionId` 记证据；
 * - `manual`：人看一眼——没有机器证据可等，绑定了就算给出了验证方式。
 *
 * 为什么从文字里拆出来：改之前「验证：判据文件名 或 命令」只是写在标准文字后面的一句措辞，
 * 没有解析、没有校验，改文字也没人知道证据过期了。拆成结构字段后，「编号 → 绑定 → 证据 → 失效」
 * 才算一条链（状态判定在 `shared/board-gates.ts` 的 `criterionEvidenceState`）。
 */
export type BoardAcceptanceVerify =
  | { kind: 'command'; command: string; note?: string }
  | { kind: 'manual'; note: string }

/**
 * 一条验收项（#235）：**人读的文字**与**机器执行的验证方式**拆开写——`text` 只写行为，
 * `verify` 才放命令 / 手动手法。
 *
 * `id` 是卡内唯一、只增不复用的稳定编号（`AC-1`、`AC-2`…）：删掉的号留空，新条目从卡上的
 * **高水位** `BoardCard.acceptanceSeq` 继续发号（不是「现存最大编号 + 1」——删末号 / 清空后再新增
 * 也不会把旧号发出去）。编号是条目身份（`BoardVerification.criterionId` 指向它），复用空号会让
 * 旧证据认到新条目上。
 *
 * 复核哈希由**服务端**写（不接受调用方传哈希）：`reviewedTextHash` 是最近一次复核时的
 * `criterionTextHash(text)`（新建 / `reviewed: true` 时写）。文字改了，当前文字哈希跟着变、
 * `reviewedTextHash` 不动 → 证据判 `suspect`，直到复核。当前文字的哈希不落盘（它是 `text` 的派生值，
 * 比较时现算 `criterionTextHash(text)`）。
 */
export interface BoardAcceptanceCriterion {
  /** `AC-1`、`AC-2`…（卡内唯一、只增不复用；删号留空，从 `acceptanceSeq` 高水位 + 1 起分配）。 */
  id: string
  /** 纯人读文字：只写行为，不写命令 / 文件名。 */
  text: string
  /** 验证绑定（怎么验这条）。 */
  verify?: BoardAcceptanceVerify[]
  /** 最近一次复核时的文字哈希（`criterionTextHash(text)`，服务端写）：与当前文字对不上 → `suspect`。 */
  reviewedTextHash?: string
  /** 已退役：改行为后保留旧文字留痕，不再算数、不再接受新证据（但照样占编号）。 */
  retired?: boolean
}

/**
 * 写入侧（`board_update` 的 `acceptance`）的一条验收项入参。
 *
 * 与 `BoardAcceptanceCriterion` 的差别：`id` 与 `text` 都可省，且**不接受哈希**（`reviewedTextHash`
 * 由服务端算；当前文字哈希 = `criterionTextHash(text)`，比较时现算）——
 *  - 不带 `id` = 新增一条，主进程从高水位 + 1 起分配编号（**不复用空号**），此时 `text` 必填，
 *    `reviewedTextHash` 写成当前文字哈希（新建即已复核）；
 *  - 带 `id` = 改卡上已存在的那一条，**只改传了的字段**（不传的保持原值；退役只带 `id` 与 `retired: true` 就够）；
 *    改 `text` 会让现算的当前文字哈希跟着变、`reviewedTextHash` 不动 → 该条进入待复核。
 */
export interface BoardAcceptanceCriterionInput {
  id?: string
  text?: string
  /** `null` = 清掉绑定；不传 = 不改。 */
  verify?: BoardAcceptanceVerify[] | null
  /**
   * `true` = 确认当前文字已复核：服务端把 `reviewedTextHash` 设成当前文字哈希（`criterionTextHash(text)`）。
   * 不传 / `false` = 不改复核记录（改了文字仍待复核）。
   */
  reviewed?: boolean
  retired?: boolean
}

/** `BoardCardUpdate.acceptance` 的一个元素：新形态对象，或老调用方传的纯文字（新增一条，编号从高水位 + 1 起分配）。 */
export type BoardAcceptanceInput = BoardAcceptanceCriterionInput | string

/**
 * 一张卡。
 *
 * ## 草稿与「修正·未确认」
 *
 * - `draft: true` —— 草稿卡：直接出现在第 1 列、界面画成半透明，点「确认」才成为真卡
 *   （`confirmDraft` 把 `draft` 置 false，**原地不动**：不换列、不刷新 `enteredColumnAt`）。
 * - `dragged: true` —— 手工拖过列但**还没确认**：界面据此显示「修正·未确认」。
 *   点「确认产物」（`confirmDraft`）才算真确认：标记消失，**列保持不变（不前进）**。
 *
 * 转正/确认只是「这张卡成为真卡」或「认可当前这一列」，**不是过质量门**；要推进进度走 F 卡确认或手动拖动。
 *
 * 两个标记互相独立：草稿卡也能被拖动（先拖再确认是允许的），`dragged` 只在真卡上有界面意义。
 *
 * ## 序号 `seq`
 *
 * 单调递增、**删卡后不复用**（理由见 `services/board.ts` 的 `nextSeq()`）。它进入产物文件名，
 * 复用会让两张不同的卡指向同一个 `docs/req/0007-….md`。
 */
export interface BoardCard {
  id: string
  /** 序号（`7` → 产物 `docs/req/0007-….md`）。全局唯一，跨两张板共享一套序号。 */
  seq: number
  /**
   * 修订号（乐观并发的比较基准，#57）。
   *
   * **每写一次这张卡就 +1**（由 `board-store.ts` 的 `persist()` 按内容变化统一递增，见那里注释）。
   * AI 写工具拿 `board_get` 读到的 `revision` 作「目标快照」的一部分回传，服务层比对：
   * 磁盘上的卡已被别人改过（revision 不一致）→ `stale`，拒绝写入，避免用旧快照覆盖新改动。
   *
   * **可选、缺省按 0 读**：老数据没有这个字段，第一次写入后从 1 开始递增。不补默认值
   * （补 0 会让 `persist()` 给每张老卡凭空添一个键）。
   */
  revision?: number
  title: string
  kind: BoardKind
  /**
   * **这张卡是「归类」还是「工作项」**（`'category'` 归类 / `'item'` 工作项）。
   *
   * 与上面的 `kind`（板归属：需求板 / Bug 板）**是两个正交的概念**，别混：一张卡可以同时是
   * `kind: 'bug'`（在 Bug 板上）与 `cardType: 'item'`（一条具体工作项）。字面量刻意不复用 `'req'`：
   * `kind: 'req'` 读作「需求板」，`cardType: 'req'` 读作「工作项」，同一个字符串指两件事，
   * 编译器不会报、review 时会读错。
   *
   * ## 为什么要有它
   *
   * 归类的身份原来靠「有没有工作项」派生（`allCards.some(c => c.parentId === card.id)`），
   * 于是同一张卡今天没工作项就进列当普通卡、明天挂了工作项就出列变归类；最后一张工作项被移走时，
   * 它当场从左栏消失跳回列里。业界 8 个工具里 0 个用「有无工作项」判身份，都是显式字段。
   * 决策与调研见 `notes/implemented/2026-12-11-board-category-separation.md`。
   *
   * ## 字段可选，身份统一由 `effectiveCardType()` 判
   *
   * 老数据没有这个字段，所以协议里保持可选、**不做写盘回填**（回填会把「工作项后来被删光」
   * 的卡永久钉成归类，与「按工作项推断」自相矛盾）。判身份一律调 `effectiveCardType(card, hasChildren)`：
   * 显式写了以它为准；缺失时**有工作项按归类**（旧数据推断，显示上标「旧数据推断」），否则工作项。
   *
   * 主进程的 `closeoutGate` / `board_get` / `board_list` / `board-target` 与渲染层的 `isCategory`
   * 都走这一个函数。各写各的必然在「老卡」上打架——曾出现：`board_get` 把老卡显示成归类，
   * AI 按它回传 `cardType:'category'`，`board-target` 却按「缺失 = item」判成 `invalid-target`，
   * 这张卡从此写不进去。
   *
   * 归一在 `board-normalize.ts`：只认 `'category'` / `'item'`，其余（缺失、非法值）都不落盘——
   * 这样老数据与手改文件都不会凭空多出一个字段。
   */
  cardType?: 'category' | 'item'
  column: BoardColumn
  /**
   * 所属项目（**可选**，旧数据没有这个字段）。
   *
   * 为什么必须有它：这是协议字段，只有这样 `normalizeCard` 才认它、`persist` 才写回去。
   * 早先只在磁盘上写了 `projectId`、协议里没声明，后果是每次读取都被白名单丢掉并打一行
   * 「有 1 个未识别的字段将被丢弃：projectId」，**那张卡的项目归属每读一次就少一次**。
   *
   * 缺省（`undefined`）视为 `DEFAULT_PROJECT_ID`（见 `board.ts`）：多项目之前建的卡都属于它。
   */
  projectId?: string
  /** 草稿卡：半透明、还没被确认为真卡。 */
  draft: boolean
  /** 手工拖过列、尚未确认 —— 界面显示「修正·未确认」。 */
  dragged: boolean
  createdAt: number
  /**
   * **最近活动**：任何写入都刷新它（评论、挂提交、改描述、换列、改决策）。
   * 它回答「这张卡有人在管吗」，**不回答「需求在往前走吗」**——后者看 `enteredColumnAt`。
   *
   * 保留为必有字段：协议里它一直存在，界面各处都在用。
   */
  updatedAt: number
  /**
   * **进入当前列的时刻**（epoch ms）。停滞天数只按它算，**只在换列时归零**。
   *
   * ## 为什么必须单独存，不能拿 `updatedAt` 推
   *
   * AI 每写一条评论就刷新 `updatedAt`。用它算停滞，结果永远是 0——一张卡在「方案确认」
   * 卡了 30 天、AI 天天写报告，算出来也是「刚更新」。表面上这个功能能用，实际一条都筛不出来。
   * 这类「看起来实现了、其实是空的」错误比不做更麻烦，所以这个字段是这条设计的地基。
   *
   * ## 两个数怎么分工（方案 D9）
   *
   * - `enteredColumnAt` → 停滞：「这件事在往前走吗」。只有换列说明它过了一道门。
   * - `updatedAt` → 最近活动：「有人在管吗」。AI 在写报告、人在评论，都算。
   *
   * **可选**：老数据没有这个字段。缺省时的回退口径见 `board-shared.ts` 的 `daysInColumn`。
   */
  enteredColumnAt?: number
  /**
   * 产物。**已废弃**：这张板现在是 AI 的需求中台，卡的产出物就是提交（`commits`），
   * 不再有「产物文件」这个对象。字段保留成可选只为不破坏旧数据与 `BoardArtifact` 类型；
   * 界面已完全不读它（2026-11 的 W1 把产物区块、四段校验、产物计数全删了）。
   * 新代码不要写这个字段。
   */
  artifacts?: BoardArtifact[]
  comments: BoardComment[]
  /**
   * 决策留痕。**可选**：W1 及其之前建的老卡没有这个字段，缺省按空数组处理。
   * 顺序约定为「按 `createdAt` 升序」，写入口负责维持。
   */
  decisions?: BoardDecision[]
  /**
   * 描述正文（Markdown）。卡面上不显示（用户：卡面只放优先级和标签）。
   *
   * ⚠️ **功能点不在这里**（#29 拍板）：功能点是独立字段 `features`，本字段只放纯文本叙述。
   * 2026-12 之前它曾把 `- [ ]` 任务列表当功能点（#27 的方向），已被 #29 推翻——理由见
   * `BoardFeaturePoint` 的说明。不要再从正文里解析功能点，也不要往正文里写。
   */
  description?: string
  /**
   * 描述**最后一次真正被改写**的时刻（ISO 串）。与 `updatedAt` 分工：
   *  - `updatedAt` 是「任何活动」（挂提交、改标签、写评论都动），业界所谓 stale 判定用它；
   *  - 本字段**只在描述正文真的变了**时写（`updateCard` 里比对旧值，相同不写）。
   *
   * 为什么必须有独立字段：拿 `updatedAt` 近似会把「改标签」「挂提交」都算成描述更新，
   * 判「描述落后于最近留痕」时变成满屏假缺口（`board-record-gaps.ts` 文件头警告过这种形态）。
   *
   * **老卡没有这个字段**（`undefined` = 不知何时改过）：缺口提示里单独写「描述更新时间未知」，
   * **不要用 `updatedAt` 回填**——回填会让所有老卡看起来刚改过。
   */
  descriptionUpdatedAt?: string
  /** 描述最近一次由谁改（显示名，如「Deva」/「用户」）。与 `descriptionUpdatedAt` 同写。 */
  descriptionUpdatedBy?: string
  /**
   * 描述历史（最近 5 版，新的在后）。每次真实改写描述前，把**被覆盖的旧正文**推进来。
   *
   * 为什么要有：AI 可以直接改描述（不设「必须人点采纳」的闸门，那是多人协作产品的事），
   * 那它就必须可回滚、可追溯——这是 Jira / Linear / GitHub 的共同做法（描述历史可回滚）。
   * 体积控制：最多 5 版，超了丢最旧；空正文不入历史。
   */
  descriptionHistory?: BoardDescriptionVersion[]
  /**
   * 功能点：这张卡要做到的若干条目。**独立字段，真值在这里**（用户 #29 拍板）。
   *
   * 可选：老卡没有（历史数据在描述正文的 `- [ ]` 里，由载入期一次性迁移，见
   * `main/services/board-store.ts` 的 `migrateFeaturesIntoFields`）。
   *
   * 与工作项 `childStats` 同口径算进度：`(done + dropped) / total`；空数组不写回磁盘。
   */
  features?: BoardFeaturePoint[]
  /** 优先级。**卡面上显示**。 */
  priority?: BoardPriority
  /** 标签。**卡面上显示**（最多 2 个 + 「+N」）。 */
  tags?: string[]
  /**
   * 关联的提交。**卡的产出物就是它**（没有产物文件了）。
   *
   * 可选：老卡没有。缺省按空数组处理。
   */
  commits?: BoardCommitRef[]
  /**
   * 验收（留痕）。**可选**：老卡没有，缺省按空数组处理。
   *
   * AI 写入，界面只读展示（和决策、提交一致，不提供人工新建入口）。
   * 一条 = 一次「跑了个什么、结果 pass/fail/pending、证据在哪」。
   */
  verifications?: BoardVerification[]
  /**
   * 验收标准（#100 就绪定义；#235 起每条带稳定编号 `AC-n` 与验证绑定）：这张卡做完要满足什么。
   *
   * **与 `verifications` 不是一回事**：`verifications` 是「跑过什么、结果如何」的验收证据（`board_verify`
   * 写）；本字段是「什么算做完」的标准，由 `board_update` 写、界面只读。
   *
   * 每条 `{ id, text, verify?, reviewedTextHash?, retired? }`：`text` 是纯人读文字（不写命令），
   * `verify` 是验证绑定（怎么验），`retired` 是已退役留痕（当前文字哈希不落盘，比较时现算
   * `criterionTextHash(text)`）。老数据是 `string[]`，读盘归一
   * （`shared/board-gates.ts` 的 `normalizeAcceptance`）按序迁成 `AC-1..n`，文字一字不改。
   *
   * 可选：老卡没有（就是没有，不补默认值、不补空数组）。`shared/board-gates.ts` 的推进门在
   * 「进入实现中（`building`）」这道门上要求它非空、且每条未退役条目至少 1 条 `verify` 绑定
   * （`standard` / `strict` 档；`off` 档不拦）。
   */
  acceptance?: BoardAcceptanceCriterion[]
  /**
   * 验收项编号的**高水位**（#235，仿 `seq`）：卡上发过的最大 `AC-n`，**只增不减**。
   *
   * 删末号、`acceptance: []` / `null` 清空都不回收旧号：下一号 = 它 + 1。为什么不能只取「现存最大编号 + 1」：
   * 删掉 AC-4 后再新增会又拿到 AC-4，而指向旧 AC-4 的证据（`BoardVerification.criterionId`）还在卡上，
   * 等于让旧证据认到新条目上。读盘归一按「存的 `acceptanceSeq`、现存验收项编号、证据 `criterionId` 编号」
   * 三者取最大补齐（老卡没有这个字段也不把发过的号再发一次）。没有验收项的卡不写这个键。
   */
  acceptanceSeq?: number
  /**
   * 里程碑（动态时间线）。**可选**：老卡没有，缺省按空数组处理。
   *
   * AI 写入，界面只读展示。一条 = 需求推进到了哪个阶段（澄清 → 方案 → 实现 → CR → 验收 → 结项）。
   */
  milestones?: BoardMilestone[]
  /**
   * 卡上的测试命令（#58 测试门）。**可选**：老卡没有即未配，不迁移、不自动补。
   *
   * 只由 AI 工具 `board_set_test_command` 设置 / 清空（界面只读展示，不提供人工编辑入口，
   * 也没有人工写检查结果的 IPC）。配了命令后，`board_link_commit` 挂提交与结项前，服务层会在
   * 当前 HEAD 自动运行一次；只认退出码 0 为通过，失败 / 超时 / 未执行 / 结果过期都会拒绝。
   *
   * 执行**不经 shell**：不支持管道 / 重定向 / `&&` / `;` 等 shell 语法，复合逻辑请写进 npm 脚本。
   */
  testCommand?: string
  /** 测试命令超时（毫秒，可选；缺省 120000，范围 100–600000）。 */
  testTimeoutMs?: number
  /** 最近一次测试检查结果（服务层自动执行后记录；界面只读展示）。 */
  testCheck?: BoardCardCheck
  /** 来源会话 id：这张卡是从哪个对话里提出来的。 */
  sessionId?: string
  /** 来源会话标题。跳转前要显示名字，否则只有一个 id 用户读不懂。 */
  sessionTitle?: string

  /* ═══════════════════ 工作项（parentId 链） ═══════════════════
   *
   * 一张卡可以被拆成若干「工作项」。工作项是**完整卡**（有自己的描述/评论/决策/提交/状态），
   * 不是归类上的一个字段。归类与工作项的归属关系靠 `parentId` 表达，`cards[]` 仍然**扁平**（不许嵌套，
   * 见 `main/services/board.ts` 的 F2 约束）。
   *
   * ⚠️ 主进程 `normalizeCard` 是白名单式重建：**这里加字段，必须同一次改动里**把它加进
   * `BOARD_CARD_KNOWN_KEYS` 并在 `normalizeCard` 的 return 里真的输出，否则读进来就没了，
   * 而 `persist()` 会把结果写回磁盘 —— 静默且不可逆（A1 / A2）。
   *
   * 现在是全通的：建工作项走 `createCard({ parentId })`（继承归类的项目与列、初始 `pending`、
   * `childOrder` 追加末尾），改归属走 `assignChild`（`taskboard:assign-child`），改状态 / 搁置走
   * `board_child_state` / `taskboard:child-state`——AI 与人工共用 `board-child.ts` 的同一套校验。
   *
   * **草稿口径（用户 2026-12-17 拍板）**：工作项（`cardType: 'item'`，顶层的与归类下的都算）**一律是草稿**，
   * 建出来后要人确认才成立；只有归类（`category`）沿用「缺省草稿、可显式建正式」的旧规则。
   * 理由：归类是**容器**，它的「正式」只表示这个容器存在，不构成对「这件事要做」的确认。
   * 所以「工作项草稿跟随归类」这条规则已废止（层级重构前的旧规则，当时称「子卡草稿跟随父卡」），
   * `assignChild` 也不再顺手改 `draft`。
   */

  /**
   * 所属归类 id。空 / 缺省 ＝ 顶层卡（不属于任何归类）。
   *
   * ⚠️ **只有一层**：工作项自己不许再有工作项，且上一层必须是归类（`effectiveCardType`）。判据在
   * 写入侧拦（`createCard` 与 `assignChild`：`parentId` 指向的卡自己必须 `parentId` 为空、有效类型是
   * `category`），不只在界面上藏入口。
   */
  parentId?: string
  /**
   * 在所属归类内的排序序号（见上文「只有一层」那段）。顶层卡不用它。
   */
  childOrder?: number
  /**
   * 工作项自己的状态。**只有工作项（`parentId` 非空）有这个字段**，归类不读它。
   *
   * 四态：`pending` 未开始 / `doing` 进行中 / `done` 已完成 / `dropped` 已废弃（不做）。
   * `done` 与 `dropped` 都算「结算完成」；搁置中的不算（见 `BoardCardChildren.isChildSettled`）。
   *
   * 与 `column` 是**两件事**：`column` 是这张卡在看板上的阶段（归类下的工作项同样是独立卡、同样进列
   * 推进；不进列的是归类本身），`childState` 是它作为工作项的推进状态。所以归类内的工作进度用这个
   * 字段表达，不要拿 `column` 代替它。
   */
  childState?: 'pending' | 'doing' | 'done' | 'dropped'
  /**
   * 搁置时刻（epoch ms）。**非空＝已搁置，此时不可改状态**。
   *
   * ⚠️ **不覆盖 `state`**：搁置只是加这个时间戳，解冻只清它。
   * 理由（用户当场指出）：「工作项的上一个状态要记住，不然之前是已完成、变成搁置的话，
   * 后续还保留这张卡怎么还原状态」。
   * 所以界面显示「已搁置（原：已完成）」，那个「原」是**读 `state` 得到的**，不是另存快照。
   *
   * 代价：判断「能不能改」不能只看 `state`，必须同时看这个标记是否为空。
   * 这类联合判断集中在一处（写入侧一个闸门），不要散到各处。
   */
  shelvedAt?: number
  /**
   * 认领这张卡的会话。**多个会话可以认领**；按 `lastActiveAt` 降序，最近活跃的那个收评论。
   *
   * ## 与上面 `sessionId` 的区别（两者不可混用）
   *
   * - `sessionId` / `sessionTitle` 是**来源**：谁建的这张卡，写下一行就不会再变。
   * - `claims` 是**当前由谁在管**：会随写入变化，可以有多个，也可以一个都没有。
   *
   * 一条评论该唤醒谁，看 `claims`；「这张卡从哪来」，看 `sessionId`。
   *
   * ## 什么时候认领（只写才认）
   *
   * AI 对这张卡**写**（写决策 / 写评论 / 换列 / 挂提交）→ 认领或刷新 `lastActiveAt`。
   * **只读不认领**（`board_get` / `board_list` / `board_search` / `board_decisions`）。
   * 理由：查一下历史决策就认领，会让满看板的卡都被「认领」，评论乱跑。
   *
   * ## 为什么有上限
   *
   * 保留最近 5 个（`BOARD_CLAIMS_MAX`），超出的按 `lastActiveAt` 淘汰最旧的。
   * 实际不会真有 20 个会话管一张卡；真出现了那是数据损坏，保留最近 5 个比全留安全
   * ——每次评论都要遍历比较，而且「20 个会话都能被唤醒」是事故不是功能。
   *
   * ## 可选
   *
   * 老数据没有这个字段。缺省 = 没有会话在管这张卡，此时人写的评论**不唤醒任何人**（见
   * `board-comments-queue.ts` 的说明）——唤醒谁都是猜的。
   */
  claims?: BoardClaim[]
  /**
   * 结项的 4 项内容。只有结项过的卡有。
   */
  closeout?: BoardCloseout
  /**
   * 已结项标记（= `closeout.closedAt`，冗余存一份）。
   *
   * **`listCards()` 与 `taskboard:changed` 广播都必须过滤掉有它的卡**——结项就是「从看板移出」。
   * 不过滤的后果不是「多显示一张」：结项成功后界面会收到广播、把卡又画回列里
   * （局部状态刚删掉它，广播又送回来），表现为「关掉了又闪回来」。
   *
   * 冗余存一份的理由：过滤是热路径（每次广播对每张卡做一次），而且要能容忍 `closeout`
   * 被手改坏 / 缺失——`closedAt` 在就是结过项。
   */
  closedAt?: number
  /**
   * 软删标记。非空 = 在回收站里，不在看板上，但卡仍在 `board.json` 里。
   *
   * **必须进 `BOARD_CARD_KNOWN_KEYS` 并在 `normalizeCard` 的 return 里真的输出**，
   * 否则读盘时被白名单丢掉、`persist()` 再把结果写回 → 回收站里的卡重启后回到看板（静默数据错）。
   *
   * **与 `closedAt` 互斥，且结项优先**：已结项的卡不进回收站（`listTrash` 过滤 `!closedAt`）。
   * 理由：结项 =「这件事做完了、留作历史」，回收站 =「这条我不做了」，语义互斥。
   * 两者同时存在（手改文件）时按已结项处理。
   *
   * **`seq` / `column` 都不动**：恢复时卡回原列、号不变。
   * 恢复 = 删掉这个键（`restoreDiscarded`）。
   */
  discardedAt?: number
  /** 我负责（可空：没人认领的卡也允许存在）。 */
  owner?: BoardActor
  /** 创建者。必填：每张卡都要能回答「谁提的」。 */
  creator: BoardActor
}

/**
 * 一张卡的**有效类型**（`'category'` 归类 / `'item'` 工作项）。
 *
 * 显式 `cardType` 优先；缺失（老数据）时看有没有工作项：有工作项按 `'category'` 推断，否则 `'item'`。
 * 老卡若硬按 item 判，它们的留痕豁免会消失、结项当场被拦；反过来显式标了 `cardType` 的卡
 * 以字段为准，不会因为「工作项被移走」而身份漂移。
 *
 * `hasChildren` 由调用方给（主进程从 `allCards()` 数，渲染层从 `childrenOf` 数）：这里只放纯逻辑，
 * 不碰任何数据源。主进程与渲染层共用这一份，别在两边各写一套判法。
 */
export function effectiveCardType(
  card: Pick<BoardCard, 'cardType'>,
  hasChildren: boolean
): 'category' | 'item' {
  if (card.cardType === 'category' || card.cardType === 'item') return card.cardType
  return hasChildren ? 'category' : 'item'
}

/**
 * 验收结果。
 * - `pass` 通过、`fail` 失败、`pending` 待验。
 */
export type BoardVerificationResult = 'pass' | 'fail' | 'pending'

/**
 * 验收用例的类别（正例 / 反例 / 回归）。界面按这个固定分组排序。
 */
export type BoardVerificationCategory = 'positive' | 'negative' | 'regression'

/**
 * 一次验收运行（历史里的单条记录）。
 */
export interface BoardVerificationRun {
  result: BoardVerificationResult
  /** 跑的命令（可选，等宽展示）。 */
  command?: string
  /** 证据：一段文本或一个可点链接。文本原样显示，URL 自动成链。 */
  evidence?: string
  /** 这次运行的时刻（epoch ms）。 */
  at: number
}

/**
 * 一条验收用例（留痕面「验收」页签用）。**AI 写入，界面只读**。
 *
 * 仿文章 3.5 的留痕面：每条回答「验的是什么、最新结果如何、历史怎么变过」，
 * 不做「人工勾通过」那一步（结论由 AI 写，人看留痕）。
 *
 * 模型按**用例维度**组织：`result` / `command` / `evidence` / `createdAt` 是「最新一次运行」，
 * 历史上跑过的旧结果（含旧的 fail）放在 `history`，默认折叠、不冒头、不计入顶部汇总。
 */
export interface BoardVerification {
  id: string
  /** 这条用例在验什么（一句话）。 */
  title: string
  /** 用例类别：正例 / 反例 / 回归。界面按此固定分组。 */
  category: BoardVerificationCategory
  /** 最新结果（= `history` 最后一条的 result）。 */
  result: BoardVerificationResult
  /** 最新一次跑的命令（可选，等宽展示）。 */
  command?: string
  /** 最新一次的证据：一段文本或一个可点链接。文本原样显示，URL 自动成链。 */
  evidence?: string
  /**
   * 这条证据挂在哪个验收项上（#235，`AC-n`）。
   *
   * 带它时 `board_verify` 按 `(criterionId, command)` 认证据位——同一验收项同一命令再跑 = 重跑
   * （旧的进 `history`）；不带就还按 `title` 认用例（老调用方语义不变）。
   */
  criterionId?: string
  /**
   * 源码指纹（#235，**服务端算**）：记这条证据时项目根的 `treeDigest` 与 `command` 一起混出来的
   * `evidenceFingerprint(command, digest)`。之后当前 digest 变了、对不上 → `criterionEvidenceState`
   * 判 `stale-source`（源码变了没重跑）。算不出（非 git 目录 / 项目根没绑 / git 失败）就不写这个键，
   * 调用方传的指纹一律不收。
   */
  fingerprint?: string
  /** 最近一次运行的时间（epoch ms）。 */
  createdAt: number
  /**
   * 这条用例**历史上出现过 `fail`** 的黏性事实（#209 结项门「先失败后通过」照它判）。
   *
   * 为什么单列一个字段、不靠 `history` 里能不能翻到旧 fail：`history` 只留最近 20 条
   * （`board-verify.ts` 的 `MAX_HISTORY`），一条用例 fail 一次后连过 21 轮，那条 fail 就被滚出去了。
   * 那时「曾经先红过」是**发生过的事实**，不该因为翻不到记录就当作没发生——所以写入端一旦见过 fail
   * 就把它置 `true`，此后截断、重跑都不再改回去。
   *
   * 老数据没有这个字段：判定同时看 `history` 里有没有 fail，两边任一成立都算（向后兼容）。
   */
  everFailed?: boolean
  /**
   * 历史运行（不含最新那次）；默认不展开展示。
   *
   * 它是最新 N 次运行的账（会滚），**不是**「先失败后通过」的唯一依据——那条判定走 `everFailed`
   * （见上）并在老数据上回退查 `history`，由 `board-gates.ts` 的 `failFirstVerdict` 负责。
   */
  history?: BoardVerificationRun[]
}

/**
 * 一个里程碑（留痕面「动态」页签用）。**AI 写入，界面只读**。
 *
 * 纵向时间线的一条：需求推进到 `stage` 阶段时记一条，可带详情与关联链接。
 */
/**
 * 一张卡上最多保留多少条里程碑。
 *
 * 为什么是协议常量而不是两个模块各写一个 200：写入口（`board-milestone.ts` 的
 * `addMilestone`）与结项（`board-card.ts` 的 `closeoutCard` 顺手落 `close`）都要截断，
 * 两处各写一个数字迟早不同步——而不论哪处先写出「201 条」，`normalizeCard` 读回时
 * 都不会报错，只有界面时间线悄悄多出一条。
 */
export const MAX_MILESTONES = 200

export interface BoardMilestone {
  id: string
  /** 时刻（epoch ms）。 */
  at: number
  /** 阶段节点：澄清 / 方案 / 实现 / CR / 验收 / 结项。 */
  stage: 'clarify' | 'plan' | 'build' | 'cr' | 'verify' | 'close'
  title: string
  detail?: string
  /**
   * 关联链接：一次提交（`commit`，`ref` 是 sha），或一次 CR（`cr`，#214 启用：
   * `ref` 是 CR 的编号 / 链接 / 标识，如 `#123`、一条链接、`CR-7`；只有「非空」一条校验，
   * 不做 git 校验也不生成可点链接，界面按 `CR <ref>` 文本渲染）。
   * 没走独立 CR 的卡不带 link，把原因写进 `detail`——结项门认二者其一。
   */
  link?: { kind: 'commit' | 'cr'; ref: string }
}

/* ══════════════════════ 测试门（#58） ══════════════════════ */

/**
 * 一次测试命令检查的记录（服务层自动执行后写到 `BoardCard.testCheck`，界面只读展示）。
 *
 * 只认 `exitCode === 0` 且未超时 / 未发生启动错误为通过；`ok` 是同一口径的汇总位，
 * 判定时会同时核对 `exitCode` / `timedOut` / `error`，不单信 `ok`。
 */
export interface BoardCardCheck {
  /** 实际执行的命令（与卡的 `testCommand` 比对，命令改了旧结果即过期）。 */
  command: string
  /** 退出码；超时被终止或启动失败时为 null。 */
  exitCode: number | null
  /** 是否通过（仅退出码 0 且未超时、未启动失败）。 */
  ok: boolean
  /** 检查完成时刻（epoch ms）。 */
  at: number
  /** 耗时（毫秒）。 */
  durationMs: number
  /** 本次运行使用的超时上限（毫秒）。 */
  timeoutMs: number
  /** 执行时的 HEAD sha；项目根不是 git 仓库时为 null。 */
  headSha: string | null
  /** 是否因超时被终止进程树。 */
  timedOut?: boolean
  /** 启动 / 解析命令失败的原因（此时未真正执行）。 */
  error?: string
  /** stdout 尾部（最多约 8 KB 字符）。 */
  stdoutTail: string
  /** stderr 尾部（最多约 8 KB 字符）。 */
  stderrTail: string
}

/** 测试门判定结果的原因码（主进程判定与只读 IPC 共用）。 */
export type BoardTestGateReason =
  | 'not-configured'
  | 'passed'
  | 'missing'
  | 'stale-command'
  | 'stale-head'
  | 'failed'
  | 'timeout'
  | 'spawn-error'
  | 'no-root'

/**
 * 测试门的只读视图（`taskboard:test-gate-state` 返回，供详情页展示命令、最近结果与当前判定）。
 * 只读计算，不运行测试、不写盘。
 */
export interface BoardTestGateState {
  configured: boolean
  command: string
  timeoutMs: number
  lastCheck: BoardCardCheck | null
  gate: {
    ok: boolean
    reason: BoardTestGateReason
    /** 不通过时的完整说明（含输出尾部）；通过或未配置时为空串。 */
    message: string
  }
}

/** `board.json` 的磁盘形状。 */
export interface BoardFile {  version: 1
  cards: BoardCard[]
  /**
   * 项目清单（**可选**，向后兼容没有这个字段的旧文件）。
   *
   * 为什么也落盘：项目是卡的归属容器，用户的改名 / 换色 / 归档都要跨重启保留，
   * 它跟卡一样是用户数据，不是设置。
   *
   * **旧文件缺这个字段时**：`ensureLoaded` 会按「文件里那些卡用到的 projectId」推出
   * 一份最小项目清单（名字就用 id），而不是塞一个凭空造出来的「默认项目」——
   * 凭空造会让用户看到一块自己没建过的项目，分不清哪来的。
   */
  projects?: BoardProject[]
  /**
   * 已发放过的最大序号（**可选**，向后兼容没有这个字段的旧文件）。
   *
   * 为什么需要它：`seq` 会进入产物文件名（`docs/req/0007-失败文案.md`），所以「删卡后不复用序号」
   * 是硬要求。若只用「现有卡的最大 seq + 1」，删掉 7 号卡之后最大变成 6，新卡又拿到 7 ——
   * 而 `0007-….md` 还在磁盘上（产物跟代码走，删卡不删文件），新卡就会指向**上一张卡留下的那份报告**。
   *
   * 因此这个字段必须落盘：它记录「曾经发到过几号」，即使对应的卡已被删。
   * 旧文件缺这个字段时按「现有卡的最大 seq」推，不会出错（那时确实没发过更大的号）。
   */
  lastSeq?: number
}

/**
 * 新建卡的入参。
 *
 * `seq` / `id` / `createdAt` / `updatedAt` / `comments` 由主进程铸，**不接受调用方指定**：
 * 让渲染层给序号等于把唯一性交给一个可能有两个窗口同时在跑的地方。
 */
export interface BoardCardCreate {
  title: string
  kind: BoardKind
  /**
   * 这张卡是「归类」还是「工作项」（#57 起**新建必填**）。
   *
   * 归类卡（`'category'`）是顶层需求归类；工作项（`'item'`）是具体要做的一件事。
   * 工具层（`board_create`）把 `cardType` 列进 `required`，模型必须显式选一个；
   * 服务层 `createCard` 缺省按 `'item'` 兜底（内部调用 / 旧脚本），避免造不出卡。
   */
  cardType?: 'category' | 'item'
  /** 缺省 `clarify`（第 1 列）。 */
  column?: BoardColumn
  /** 缺省 `true`：手工新建的卡先当草稿，确认后才成真卡。 */
  draft?: boolean
  /**
   * 归属项目。缺省落到 `default`（由读取方按 `DEFAULT_PROJECT_ID` 解释，**写入侧不补**）。
   *
   * 主进程 `createCard` 已读它：传了就写在卡上；传一个不存在的 id 会被拒（`invalid`）
   * ——否则会造出一张指向不存在项目的孤儿卡，在按项目筛选的界面上永远不出现。
   */
  projectId?: string
  /**
   * 建一张**工作项**：归类的 id。
   *
   * 缺省 = 建一张普通卡（归类与工作项是同一张表里的卡，靠这个字段区分）。
   *
   * 与 `projectId` 同类，两条都在写入侧拦：
   *  - **归类必须存在**，否则 `invalid`。孤儿工作项在界面上永远不出现（工作项只在归类展开态里渲染），
   *    比落错项目更难发现——那张卡会「建了但看不见」。
   *  - **归类自己不能是工作项**（只准一层，协议 `parentId` 的硬约束）→ `invalid`。
   *    不把它做成 `forbidden`：这不是权限问题，是数据形状问题，AI 给自己改对的可能性存在。
   *
   * 其余牵扯都**继承归类**，不在入参里给（`createCard` 里处理）：
   *  - `projectId` 恒等于归类的项目——工作项跟归类分属两个项目没有语义（它只出现在归类展开态里）；
   *  - `column` 建卡时继承归类的列（工作项也是独立工作项，之后自己在列里推进）；
   *  - `childState` 缺省 `pending`（协议四态里「未开始」那一档）；
   *  - `childOrder` 追加在末尾（现有兄弟的最大值 +1）。
   */
  parentId?: string
  creator: BoardActor
  owner?: BoardActor
  /** 新建时即可带产物索引（少见：通常是先建卡后挂产物）。 */
  artifacts?: BoardArtifact[]
  /** 描述正文（Markdown）。 */
  description?: string
  /** 优先级。 */
  priority?: BoardPriority
  /** 标签。 */
  tags?: string[]
  /** 来源会话（群里分发建卡时带上，用户点标题能跳回那段对话）。 */
  sessionId?: string
  sessionTitle?: string
  /**
   * 测试命令（#58，可选）。**主进程内部路径用**（脚本 / 迁移 / `confirmCreateAndClaim` 这类不走 IPC 的
   * 创建入口）；经 `taskboard:create` 的请求会被 `board-ipc.ts` 的 `testGateFieldError()` 整次拒掉，
   * 界面只能通过 AI 工具 `board_set_test_command` 设。
   */
  testCommand?: string
  /** 测试命令超时（毫秒，可选）。同上：IPC 层不可写。 */
  testTimeoutMs?: number
}

/**
 * 更新卡的入参：**部分字段**。
 *
 * 只带要改的字段。注意 `seq` / `id` / `createdAt` / `comments` / `artifacts` 不在可改列表里：
 *  - `seq` 改了会让产物路径与卡对不上；
 *  - `comments` / `artifacts` 有各自的专用入口（`addComment` / 后续的产物挂载），
 *    直接整体覆盖等于允许一条「清空全部评论」的静默路径。
 *
 * `owner: null` 表示「取消认领」（与「不改」用缺省区分开）。
 */
export interface BoardCardUpdate {
  id: string
  title?: string
  kind?: BoardKind
  column?: BoardColumn
  draft?: boolean
  dragged?: boolean
  owner?: BoardActor | null
  /** 描述正文（Markdown）。传空串 = 清空。 */
  description?: string
  /** 优先级。传 `null` = 取消优先级（与「不改」用缺省区分）。 */
  priority?: BoardPriority | null
  /** 标签。**整体替换**（传什么就是什么），空数组 = 清空。 */
  tags?: string[]
  /**
   * 验收标准（#100；#235 起带编号与验证绑定）。传数组 = 换掉全部条目（数组就是新的完整清单，
   * 没列出的旧编号即被删掉、号留空不复用）；`null` 或空数组 = 清空（旧号也不回收，高水位仍在）；
   * 不传 = 不改。
   *
   * 数组元素：新形态对象 `{ id?, text?, verify?, reviewed?, retired? }`（见
   * `BoardAcceptanceCriterionInput`），或老调用方传的纯文字（新增一条，编号从高水位 + 1 起分配）。
   * 校验与编号分配在 `board-acceptance.ts` 的 `applyAcceptanceUpdate`（唯一实现）。
   */
  acceptance?: BoardAcceptanceInput[] | null
  /**
   * 测试命令（#58）。传 `null` 或空串 = 清空；不传 = 不改。
   *
   * **经 `taskboard:update` 传这两个字段会被整次拒掉**（`board-ipc.ts` 的 `testGateFieldError()`）：
   * 测试门字段只由 AI 工具 `board_set_test_command` 写，界面只读。字段留在这里是因为服务层
   * `updateCard` 还接脚本 / 迁移路径（主进程内部，不走 IPC）。
   */
  testCommand?: string | null
  /** 测试命令超时（毫秒）。传 `null` = 恢复默认；不传 = 不改。IPC 层不可写，理由同上。 */
  testTimeoutMs?: number | null
}

/** 新建决策的入参：`id` 与 `createdAt` 由主进程铸，调用方不传。 */
export type BoardDecisionInput = Omit<BoardDecision, 'id' | 'createdAt'>

/**
 * 卡详情那组字段的**入参**（`saveDetail` 用）。
 *
 * 为什么与 `BoardCardUpdate` 分开：界面把「协议字段」（标题 / 列 / owner，走 `update`）与
 * 「详情字段」（描述 / 优先级 / 标签，走 `saveDetail`）分成两个入口。语义上都是改卡，
 * 但调用方不同、可改字段不同，混成一个入口会让「哪些字段能从这里改」失去约束。
 *
 * 为什么字段都可选、且 `priority` 允许 `null`：界面是「改一个字段就发一次」，
 * 每次只带一个键；`priority: null` 表示取消优先级（再点一次同一档就是取消）。
 */
export interface BoardCardDetailPatch {
  description?: string
  /** `null` = 取消优先级；不传 = 不改。 */
  priority?: BoardPriority | null
  /** 整体替换（传什么就是什么），空数组 = 清空。 */
  tags?: string[]
  /**
   * 功能点。**整体替换**（传什么就是什么），空数组 = 清空。
   *
   * `save-detail` 是「详情表单一起存」的语义，所以这里跟着整体替换；**单条增删改勾不要走它**，
   * 走 `taskboard:feature-write`（按 id 局部改，见 `board-features.ts`）——整段替换在两个人
   * 同时改不同条目时会互相覆盖。
   */
  features?: BoardFeaturePoint[]
}

/**
 * 一次写入的结果。
 *
 * `write-failed` 是**最容易做错的一态**：内存已经改了（界面上那张卡已经是新样子），
 * 只是 `board.json` 没写成。所以它带 `card`——调用方**必须**同时做两件事：
 * 用 `card` 刷新界面（否则界面与内存不一致），并提示「改动未保存到磁盘」（否则用户以为存住了，
 * 重启后改动消失）。
 *
 * 若把 `write-failed` 当纯失败处理（回滚界面），界面会跳回旧值而内存是新值，下次广播又变回去，
 * 表现为「点一下闪一下」。
 *
 * ## 三个拒绝原因的分工
 *
 * - `not-found`：卡 / 决策不存在。什么都没改。
 * - `invalid`：入参不合法（空理由、非法列名、空 authorId…）。什么都没改。
 * - `forbidden`：**权限黑名单**拒绝（AI 试图做人的动作）。什么都没改，`message` 说清为什么。
 *   与 `invalid` 分开是因为界面要显示不同的话：`invalid` 是「你填错了」，`forbidden` 是
 *   「这件事得你本人来点」。压成一种的话，AI 越权会被显示成「参数有误」，误导用户去改参数。
 * - `conflict`：**状态已变，拒绝执行**。当前只有 `restoreColumn`（撤销推进）用：撤销 toast 挂 8 秒，
 *   期间用户可能又推了/拖走了这张卡，此时回写旧快照会覆盖后来的操作。与 `invalid`/`forbidden`
 *   分开的理由同上面两条——界面要能说「没撤销，因为你已经改过了」，而不是「参数有误」。
 *   语义上什么都没改。
 */
export type BoardWriteResult<T> =
  | { ok: true; card: T }
  /** `not-found` / `invalid-target` / `invalid` / `forbidden` / `conflict`：什么都没改。`write-failed`：**内存已改**，带新值。 */
  | {
      ok: false
      reason: 'not-found' | 'invalid-target' | 'write-failed' | 'invalid' | 'forbidden' | 'conflict'
      message?: string
      card?: T
    }

/**
 * 看板最近一次写盘失败的种类（#152）。`persist()` 每次失败都会记一条，写成功或重新载入成功后清空。
 *
 * - `conflict`：写盘前与盘上比对发现被外部改过，且卡级 / 项目级三方合并合不了（同一张卡两边都改 /
 *   项目两边都改）或盘上 `board.json` 被外部删除。本次不写盘、盘上那份原样保留。
 *   **不会再自愈**：冲突不推进基线与 revision，之后的每次写盘都撞同一冲突；要「重新载入看板」或重启应用。
 * - `io`：读写 `board.json` 本身失败（权限 / 磁盘满 / 文件被占 / 盘上内容读不出来）。
 * - `load-failed`：本次载入时 `board.json` 读不出来（已按损坏处理保留原文件），写盘守卫拒绝全量覆盖。
 */
export type BoardWriteFailureKind = 'conflict' | 'io' | 'load-failed'

/** 最近一次写盘失败的状态（`taskboard:write-failure` 的返回、`taskboard:write-failure-changed` 的载荷）。 */
export interface BoardWriteFailure {
  kind: BoardWriteFailureKind
  /** 给人看的一句话：是什么原因、盘上那份是否保留、怎么恢复（含「重新载入看板」的指引） */
  message: string
  /** 最近一次失败发生的时刻（epoch ms） */
  at: number
}

/** 「重新载入看板」（`taskboard:reload`）的结果：丢弃内存里未落盘的改动，以盘上 `board.json` 为准。 */
export interface BoardReloadResult {
  ok: boolean
  /** `ok:false` 时说明为什么没载入成功（文件读不出来 / 解析失败，已按损坏处理保留原文件） */
  message?: string
}

/**
 * 推进门的一道门（#51）：进某一列之前必须成立的硬证据。
 *
 * `evidence` 是「凭什么通过」/`missing` 是「还缺什么事实」——两条都给人看也回灌给 AI。
 * 判定是纯函数（`main/services/board-gates.ts`），服务层强制；工具层 / 界面只是预检展示。
 */
export interface BoardAdvanceGate {
  /** 这道门对应要进入的列（`clarified` / `planned` / `building`）。 */
  column: BoardColumn
  ok: boolean
  evidence: string[]
  missing: string[]
}

/** 一个合法目标列（`> 当前列`）的逐门结果（供 F 卡列选择与预检界面）。 */
export interface BoardAdvanceTarget {
  to: BoardColumn
  ok: boolean
  gates: BoardAdvanceGate[]
}

/**
 * 推进预检结果（`taskboard:advance-check`）：只读、不写板。
 *
 * `ok` 只表示预检本身成功（卡存在、不是归类卡、`to` 合法）；证据齐不齐看 `gatesOk` 与
 * `targets[].ok`。这样界面可以先拿 `advanceCheck(cardId)` 画出所有可选目标与 `maxReachable`。
 */
export interface BoardAdvancePreview {
  ok: boolean
  gatesOk: boolean
  from?: BoardColumn
  to?: BoardColumn
  gates: BoardAdvanceGate[]
  targets: BoardAdvanceTarget[]
  maxReachable: BoardColumn | null
  message?: string
}

/** `advanceCard` 的回执（成功带逐门证据，失败带缺口事实与 `maxReachable`）。 */
export type BoardAdvanceResult =
  | { ok: true; card: BoardCard; gates: BoardAdvanceGate[]; forced?: boolean }
  | {
      ok: false
      reason: 'not-found' | 'invalid-target' | 'write-failed' | 'invalid' | 'forbidden' | 'conflict'
      message?: string
      card?: BoardCard
      gates?: BoardAdvanceGate[]
      maxReachable?: BoardColumn | null
    }

/**
 * AI 写工具的**目标卡快照**（#57 防误挂硬门的入参）。
 *
 * 读卡（`board_get` / `board_list` / `board_search`）时连同这些身份字段一起给出；AI 写回时
 * 原样带回，服务层 `assertBoardTarget()` 逐项比对后才写入。任一不一致 → 拒绝（`invalid-target` 或 `stale`），
 * 从而挡住「拿着 A 卡的结论写到 B 卡」「卡已被别人改名/换项目/搬走后再拿旧快照覆盖」。
 *
 * 只放**比对身份**，不放要写的内容。所有字段都有出处：读卡输出里都能拿到。
 */
export interface BoardTargetSnapshot {
  /** 目标卡 id（必填：写操作本来就靠它定位）。 */
  cardId: string
  /** 读卡时看到它属于哪个项目（缺省 `default`）。 */
  projectId?: string
  /** 读卡时看到的有效 cardType（`effectiveCardType()`：显式优先，缺失时有工作项按归类推断）。 */
  cardType?: 'category' | 'item'
  /** 读卡时看到的归类 id（顶层卡为 `null` / 省略）。 */
  parentId?: string | null
  /** 读卡时看到的 `revision`（缺省按 0）。 */
  revision?: number
}

/**
 * 目标快照校验的两档失败（服务层 `assertBoardTarget` 的返回）。
 *
 * - `invalid-target`：身份对不上（卡不存在 / project / cardType / parentId 不符）——多半是**写错了卡**；
 * - `stale`：卡的 `revision` 已变——卡本身没错，但你读到的是旧快照，需要重新读一遍再写。
 *
 * 两档分开是为了给模型不同提示：前者让它核对是不是找错卡，后者让它重读再试，不要盲目重发。
 */
export type BoardTargetCheck =
  | { ok: true }
  | { ok: false; reason: 'invalid-target' | 'stale'; message: string }

/** `addComment` 的入参（`cardId` 单独一个参数传，与其它写操作一致）。 */
export interface BoardCommentInput {
  authorId: string
  authorName: string
  body: string
  resolved?: boolean
  /**
   * 回复哪条评论（见 `BoardComment.parentId` 的三层规则）。
   * 指向二级评论时主进程会自动上挂到一级父，调用方不用自己找。
   */
  parentId?: string
  /** 系统留痕标记（见 `BoardComment.systemNote`）。人写评论不传。 */
  systemNote?: BoardComment['systemNote']
  /**
   * 评论类型（见 `BoardComment.kind`）。**通常不传**，由主进程按 caller 推导：
   * 人 → `note`；AI 带 `systemNote` → `event`；AI 其他 → `report`。
   *
   * 传了也只在**允许的范围内**生效，防止 AI 伪装：
   *  - **人类调用方恒为 `note`**，传别的被忽略；
   *  - AI 只接受 `report` / `event`，传 `note`（伪装成人话）会被拒（`invalid`）。
   */
  kind?: BoardComment['kind']
  /**
   * 一级评论是否算待处理（`BoardComment.blocking`）。**只对一级评论有效**，回复传了不落。
   *
   * 人写缺省 `true`（`false` = 记录型，不挡澄清门）；AI 写恒 `false`，且传了会被拒
   * （`invalid`，「待处理只能由人升级」）。
   */
  blocking?: boolean
}

/**
 * 调用方身份：**由主进程构造，绝不由工具参数传入**。
 *
 * ## 为什么它是独立类型而不是散在参数里
 *
 * 五条权限黑名单全靠它判定（见 `services/board.ts` 的 `requireHuman`）。如果身份从工具入参来，
 * 模型只要在参数里写 `actorId: 'user'` 就能自封人类，五条黑名单等于没有。所以它必须
 * 由**主进程那一侧**（`chat-turns.ts` 构造 `ToolContext` 时）填，工具层只是转交。
 *
 * 详见 `board.ts` 文件头的「身份可被绕过吗」一节——那里诚实写了这条路能防什么、防不住什么。
 *
 * ## 为什么是三个分支的联合类型，而不是一个带 `kind` 字段的 interface
 *
 * `confirmed`（第三种身份）**必须**带 `sessionId` + `toolUseId`，而 `human` / `ai` **不许**带
 * （`human` 带了就是伪造可追溯性）。用一个 interface 装三种，那两个字段只能标成可选，
 * 于是「`confirmed` 缺 `toolUseId`」这种最该拦的错在类型上就拦不住。联合类型把它变成编译错误。
 *
 * ## 各分支都带 `id` / `name` 的理由
 *
 * 它们不是「身份标记」，是**留痕所需的作者字段**：`creator`（建卡人）、`decidedBy`（谁定的决策）、
 * 评论的 `authorId/authorName`、退回依据的作者。每个写入口都要写这几处的某几处，与身份种类无关。
 * 所以三个分支共有，`isHuman()` 之外的判据都可以直接读，不必先收窄。
 * （`isHuman` 只认 `human` 分支的 `id === 'user'`，见 `board-store.ts`。）
 */
export type BoardCaller = BoardHumanCaller | BoardAiCaller | BoardConfirmedCaller

/** 用户本人在界面上直接操作（渲染层 IPC 恒用这个）。 */
export interface BoardHumanCaller {
  /** 恒为 `'user'`：`isHuman()` 的两个条件之一（见 `board-store.ts`）。 */
  id: string
  name: string
  kind: 'human'
}

/** 模型经工具调用（`tools.ts` 的 `aiCaller(ctx)` 构造）。 */
export interface BoardAiCaller {
  /** 角色 / 成员 id，**不是** `'user'`。 */
  id: string
  name: string
  kind: 'ai'
}

/**
 * **人通过界面点了确认，主进程代其落盘**（新增的第三种身份，M2）。
 *
 * ## 这不是「主进程冒充人」
 *
 * 冒充人是指「AI 自己要建正式卡，代码替它填 `BOARD_HUMAN_CALLER`」——那样 `requireHuman`
 * 形同虚设（`board-store.ts` 明写「任何新增的人类入口都必须显式传 `BOARD_HUMAN_CALLER`」，
 * 反过来「AI 想变成人」必须无路可走）。
 *
 * 这里的事实链是：**用户先在会话里看到了那张卡，然后亲手点了卡上的按钮**，主进程只是替他
 * 执行「他刚才那一下点击所表达的动作」。所以 `isHuman()` 对它为 true —— 语义上那确实是一个人的决定。
 *
 * ## 为什么必须带 `toolUseId`
 *
 * 它是「这条写入是谁批的、批的是哪一条提议」的唯一凭据。落盘后能从 `toolUseId` 回到会话边车
 * （`StoredSession.reqproposals`），答出「哪张卡、AI 什么时候提的、谁在什么时候批的」。
 * **少了它就等于退化成 `BOARD_HUMAN_CALLER`**（一个匿名的人，无权可溯），所以它是必填。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - 只有 `chat:resolve-req` 的处理函数会构造它。别处（工具层、`board-ipc.ts`）出现
 *    `kind: 'confirmed'` 就是越界 —— 那意味着一条没有「用户点击」作前提的伪造人类写入。
 *  - `sessionId` 是**提交确认的那个会话**，用于边车定位与锁检查，不是「卡属于哪个会话」。
 */
export interface BoardConfirmedCaller {
  /**
   * 恒为 `'user'`：与 `human` 同一口径。**注意 `isHuman()` 不靠它判**——`kind === 'confirmed'`
   * 本身就是放行依据（见 `board-store.ts`）。保留这个字段是因为 `BoardCaller` 联合类型里
   * 其余两支都有它，写入侧（`authorId` / `creator`）也统一从这里取。
   */
  id: string
  name: string
  kind: 'confirmed'
  /** 提交这次确认的会话 id（边车 `reqproposals` 就在这个会话上）。 */
  sessionId: string
  /** 被批准的那条提议的 `tool_use` id —— 可追溯性的全部依据。 */
  toolUseId: string
}

/** 用户本人的调用方常量（渲染层 IPC 与主进程内部的人类入口用它）。 */
export const BOARD_HUMAN_CALLER: BoardCaller = { id: 'user', name: '本机用户', kind: 'human' }

/**
 * 构造「人确认过」的调用方（**只给 `chat:resolve-req` 用**，见 `BoardConfirmedCaller` 的说明）。
 *
 * 为什么做成函数而不是让调用点自己拼字面量：`id: 'user'` 是 `isHuman()` 放行的条件之一，
 * 散在调用点手写就有写错成别的 id 的可能，而写错的表现是「确认按钮点了没反应」——
 * 排查起来会跑到 `requireHuman` 那里，看不出真正原因。这里写一次，出错面收敛到一处。
 */
export function confirmedCaller(sessionId: string, toolUseId: string): BoardConfirmedCaller {
  return { id: 'user', name: '本机用户（确认）', kind: 'confirmed', sessionId, toolUseId }
}

/** 改决策状态的入参。`superseded` 时 `supersedes` 必填（被哪条决策取代）。 */
export interface BoardDecisionStatusInput {
  status: BoardDecision['status']
  /** `status === 'superseded'` 时必填：被哪条决策取代。 */
  supersedes?: string
  /** `status === 'rejected'` 时用户填的驳回理由（可空=未说明，绝不在主进程补中文哨兵）。 */
  rejectReason?: string
  /**
   * 确认时**要不要**连带把本条 `replaces` 指向的那条旧决策标为已失效。
   *
   * **省略 = 是**（默认照旧：确认即取代）。`false` = 「仅采纳新的」——旧结论原样留在板上。
   * 为什么不是三态字符串：这件事只有「连不连」两面，`undefined` 与 `false` 的差别正好表达
   * 「没表态（照旧）」与「明确不要」，多造一个枚举只会让调用点写成 `replace: 'yes'`。
   */
  replace?: boolean
  /**
   * 确认入库时**一并覆盖结论**（用户在看板 / D 卡改了结论再确认）。
   * 仅 `status === 'confirmed'` 且给了非空串时生效；不给或空串一律保持原结论不变。
   */
  conclusion?: string
}

/** `listDecisionsByScope` 的返回项：决策 + 它属于哪张卡（跨卡查时要能回到卡上）。 */
export interface BoardDecisionHit {
  cardId: string
  cardSeq: number
  cardTitle: string
  /** 卡当前在哪列（AI 判断「这件事推进到哪了」用）。 */
  column: BoardColumn
  decision: BoardDecision
}

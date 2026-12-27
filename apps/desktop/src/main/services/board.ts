/**
 * 看板（主进程）· **re-export 门面**。
 *
 * ## 这个文件现在只做一件事
 *
 * 把拆开的各模块再导出一次，让外部 import 路径 `./board` / `../services/board` **一字不改**
 * （全仓 69 处调用点不必动）。真正的实现按职责分散在下面这些文件里：
 *
 * | 文件 | 职责 |
 * | --- | --- |
 * | `board-store.ts` | 内存 Map / 懒加载 / 原子回写 / 广播 / 只读查询 / 写入口共用守卫 |
 * | `board-settings.ts` | 看板设置（`board-settings.json` 读写） |
 * | `board-normalize.ts` | 读盘归一（`normalizeCard` / `normalizeProject`，纯函数） |
 * | `board-project.ts` | 项目 CRUD |
 * | `board-card.ts` | 卡 CRUD / 草稿 / 换列 / 详情字段 / 结项 |
 * | `board-claim.ts` | 认领 / 撤回（人与 AI 的权限差异在这里） |
 * | `board-comment.ts` | 卡评论（加 / 标已解决 / 删） |
 * | `board-decision.ts` | 决策（加 / 改 / 删 / 按模块反查） |
 * | `board-commits.ts` | 提交（读 git + 挂 / 摘 / 评论） |
| `board-verify.ts` / `board-child.ts` | 验收留痕 / 工作项状态与归属（AI 与人工共用写入口） |
 * | `board-ipc.ts` | `taskboard:*` 41 条通道注册 |
 * | `board-archive.ts` / `board-comments-queue.ts` | （更早拆出的）回收站归档 / 评论唤醒队列 |
 *
 * 依赖方向单向，**不要制造回指**：
 *
 * ```
 * board-store  ←  board-normalize
 *              ←  board-project / board-card / board-claim / board-comment / board-decision / board-commits
 *              ←  board-ipc
 * ```
 *
 * `board-claim.ts` / `board-comment.ts` 另会 import `board-comments-queue.ts`（唤醒队列转发），
 * 那一层不回到本文件，所以不成环。
 *
 * 新增看板功能时**不要**往本文件里写实现（一行逻辑都不要）：找到对应职责的模块加进去。
 * 本文件超过 100 行就说明有人又往里堆东西了。
 *
 * ## 为什么 `BOARD_GUIDE` 还留在这里
 *
 * 它是一段纯静态字符串（给模型看的说明），没有任何依赖与逻辑，也不属于上面任何一个职责。
 * 为一条常量单开一个模块只会多一层没有边界的文件，所以留在门面里——这是本文件唯一的例外。
 * （`BOARD_BRIEF` 随 #91 看板工具常驻一并删掉：工具表里直接是完整定义，没有人再读那句一句话简介。）
 */

// ── 给模型看的说明 ──────────────────────────────────────────────────────────

/**
 * 看板工具的「补充说明」：**跨工具的**工作流与操作要点。不重复各工具自身的参数说明、也不重复
 * 系统提示里已经常驻的「这是什么 / 五条硬约束」（那两样写进 `chat-prompts.ts` 的【看板】块，
 * 避免两处各写一份迟早漂移）。
 *
 * 投放方式（#91）：看板工具常驻后不再经 `tool_search` 给用法，这段说明由
 * `tools.ts` 的 `registerResidentUsage(…, BOARD_GUIDE, 'board-guide')` 登记，`tool-search.ts` 的
 * `residentGuidePart` 随消息下发**一次**（压缩 / 删轮抹掉后自动补发）；20 个 board_* 共享同一份，
 * 不塞进每个工具的描述里。`toolUsage('board_get')` 等判据读到的也是这一份。
 */
export const BOARD_GUIDE = [
  '- **看板数据文件（`~/.deva-plus/board.json`）只能通过 board_* 工具读写**，不要用 shell / `node -e` 直读直写：直读跳过归一与工具层过滤（板属 / 列筛选 / 草稿可见性都会看错口径），直写会被写盘时的卡级三方合并当成外部修改拒掉并留备份。要看什么就用 board_list / board_search / board_get（卡太长用 `fields` 只取要看的段）。',
  '- 多项目：几乎所有 board_* 工具都要先知道项目 id。不确定当前项目时先调 board_projects，别猜；项目 id 与看板侧栏的项目一一对应。',
  '- **AI 可以建项目**：某个仓库 / 一组独立的活要单独的看板项目时，用 board_create_project 建（名称 + 可选工作目录 root），再往里建卡或把已有卡迁进去。项目名与 root 的校验同 createProject（空名 / 同目录重名会被拒并点名撞了谁）。',
  '- **AI 可以跨项目迁卡**：board_move_card 把一张卡迁到另一个项目。工作项（item）只迁这一张，跨项目后会从原归类移出（parentId / childOrder / childState / 搁置标记清空）；归类（category）连同其下工作项一起迁，parentId 关系保持。seq / 列 / 草稿 / 全部留痕都不变。目标须存在且未归档；同项目→明确回「无需迁移」。',
  '- 典型闭环：board_list 看有什么 → board_get 读某张卡的全部内容（评论 / 决策 / 提交 / 验收 / 里程碑）→ 改代码 → board_comment 带 parentId 回复那条**待处理**评论（blocking 且未解决），同时用 commits 挂这次提交，一次调用做完「写回复 + 挂提交 + 把被回复那条标已解决」；记录型评论（含 AI 自己写的）只留痕，不需要逐条回复。',
  '- 推列时机：**每一格在它真正发生的那一刻推**，不要攒到最后一起补——澄清对齐完就推 clarified、方案定了就推 planned，**动手写代码之前**先推 building。证据齐时 board_move 可以一次跨多列（经过区间只要有一列质量门开着就只出一张确认卡）；攒到事后补推，那些确认就都发生在事情已经做完之后，确认门就失去意义了（它的用处是动手之前拦一下）。',
  '- 动手改代码前先用 board_decisions 查那个模块 / 文件上已经定了什么，别推翻已确认的决策。',
  '- board_propose_decision 记新决策时 reason 必填且要有实际理由：写「用方案 B，因为 A 会改公共接口、影响三个下游」，不写「我觉得 B 好」。scope 填模块名或文件路径，将来改那个文件前能查到。',
  '- board_create 建的都是**草稿**（归类与工作项一律草稿，用户点确认后才成立）：归类是容器，它的「正式」不代表「这件事要做」；工作项是具体要干的事，所以挂在正式归类下的新工作项同样是草稿。确认入口是卡上的「转正」提议（会话里的确认卡）或详情页，AI 不能替用户确认。建前先 board_search 查重。project 省略时按当前挂载目录推导，推导不出会报错要求显式指定——不会静默落到默认项目。',
  '- 功能点：卡上的「要做到什么」是 `features` 字段（独立字段，不在描述正文里）。board_get 会把它按 `- [x]` / `- [ ]` / `- [~] 已废弃：原因` 打出来；进度是 `(done+dropped)/total`，与工作项同口径。**不要把功能点写回描述正文**——正文只放叙述。',
  '- 拆卡：board_create 传 parentId 建工作项（继承归类的项目与列，初始 pending，排在现有工作项末尾，只准一层）。归类下的工作项同样是独立卡、同样进列按 column 推进（建时先继承归类的列），进度用 board_child_state 推进；不进列的是归类本身。',
  '- seq 是全局唯一编号（#N），跨项目列卡时一定看项目名：#7 在不同项目里是不同的卡。',
  '- 卡的产出物是**提交**（commits），不是产物文件；board_link_commit 把提交挂到卡上。',
  '- 测试门（#58）：卡上可用 board_set_test_command 设置测试命令（清空传 null）。配了命令后，board_link_commit 挂提交与结项前由服务层在当前 HEAD 自动跑一次：只认退出码 0，失败 / 超时 / 命令或 HEAD 变了旧结果过期都会拒绝并回灌 stdout/stderr 尾部；修到测试通过再重试。命令不经 shell 执行（不支持管道 / 重定向 / && / ;，复合逻辑写进 npm 脚本）；未配命令的卡直接放行，旧卡不用补命令。',
  '- 验收用 board_verify 记（**结论由你写，界面只读**，用户发现问题会在评论里说）。按用例维度记：同一个 title 再写一次＝重跑，上一次的结论自动进 history。跑过就写 pass、没跑写 pending、跑失败写 fail 并在 evidence 里放真实输出——这条账是给用户看的，谎报只会让人以为验过了。',
  '- 结项还要求**先失败后通过**（#209）：至少一条验收留下过「先失败后通过」的运行记录——同一个 title 先记一条 fail（先写测试跑出一次红，或先把实现改坏、跑出一次红），实现后再记 pass。门上线前就进列的卡按进入当前列的时间豁免这一条；缺了 board_get 会列出 `fail-first` 缺口并写明怎么补。',
  '- 每次交付 / 推进后要补的留痕清单（**回合收尾会替你查一遍缺口、以及「哪一块多久没动」，但那要等用户下一次开口才带进来，别拿它当兜底**）：① 决策——方案定了就用 board_propose_decision 记一条，reason 写清为什么选它；② 里程碑——往前换列已自动回刷一条，需要「为什么 / 卡在哪 / 验证了什么」的细节时再补一次 board_milestone；③ 进展评论——做了什么、发现了什么、怎么解决的；④ 验收——跑过就写 pass，没跑写 pending，失败写 fail 并附真实输出。',
  '- 工作项进度用 board_child_state：「先不做」＝shelved: true（**不改变状态**，解冻后回到原状态），「不做了」＝state 取 dropped，两件事别混。已搁置时改状态会被拒，要先解冻。',
  '- 整理已有看板（迁移）：老卡（没有 cardType 字段、因有工作项被读成归类）用 board_set_card_type 显式改成 category；散卡挂上归类 / 从归类移出 / 换归类用 board_assign_child（parentId 传归类卡 id，移出传 null）。两者都按 target 快照校验；名下还有工作项的归类不能改成工作项，要先逐张移出或换归类。',
  '- 里程碑用 board_milestone 回刷（**你写，界面只读**）：推进到一个阶段就在时间线上记一条「发生了什么事」。同一个 stage 可以写多条（推进被退回又来一次 = 两件事），别为了「去重」把它合并成一条。link 可带 commit（`{ kind: "commit", ref }`）或 CR（`{ kind: "cr", ref }`，ref 是 CR 编号 / 链接 / 标识）；cr 那条没有 CR 引用就在 detail 写明为什么没走 CR。把「为什么/细节」写进 detail。',
  '- **概览（描述）必须随留痕更新**：描述是这张卡的「现在是什么状态、为什么」，不是流水账。写完决策 / 验收 / 里程碑、或推进到新阶段后，回头看一眼描述——它对不上现在的结论就用 board_update 重写（旧的并进新的，别只追加一句）。旧正文会自动进「描述历史」（最多 5 版，可回滚），所以放心改。board_get 会打出「描述最后更新」与历史摘要；出现「描述落后」缺口就是在提醒你这件事。技术上有兜底不等于可以偷懒：概览写的是当前真相。',
  '- 决策要落到功能点上：决策只装「定了什么、为什么」，可勾的条目在 features。已确认的决策 ≥1 而功能点还是空的，board_get 会报缺口——把「接下来真正要做的事」用 board_feature 落成条目（做完标 done，决定不做标 dropped 并写理由）。',
  '- 结项前功能点必须全部了结：还有 todo 的条目会被拦下，先标 done 或 dropped。',
  '- 结项不由你直接写：你判断这张卡可以结了，就调 board_propose_closeout 在会话里推一张结项卡——用户在卡上点「确认入库」才真正结项。**不要叫用户去板子上找卡手动点结项**：结项卡就在会话里，用户不需要去板子。'
].join('\n')

// ── 留痕缺口（board-record-gaps） ────────────────────────────────────────────

/*
 * 判定本身在 `board-record-gaps.ts`（纯函数，与结项准入共用 `missingCoreRecords`）。
 * 这里再导出一下，让工具层 / 会话层 / 判据只从看板门面取——别处不要直接 import 那个文件，
 * 否则「判定唯一源」会变成「有一个地方绕过门面」的猜想。
 */
export {
  recordGaps,
  missingCoreRecords,
  blockStates,
  BLOCK_ORDER,
  STALE_DAYS,
  type RecordGap,
  type RecordGapKind,
  type BlockState,
  type BlockName
} from './board-record-gaps'

// ── 存储底层（board-store） ─────────────────────────────────────────────────

export {
  allCards,
  cache,
  DEFAULT_PROJECT_ID,
  ensureLoaded,
  getCard,
  isClosed,
  isDiscarded,
  listCards,
  listCardsByKind,
  onBoardChanged,
  persist,
  requireHuman,
  writableCard,
  type BoardClaimSource
} from './board-store'

// ── 看板设置（board-settings） ──────────────────────────────────────────────

export { readBoardSettings, writeBoardSettings } from './board-settings'

// ── 项目（board-project） ───────────────────────────────────────────────────

export {
  archiveProject,
  createProject,
  deleteProject,
  getProject,
  listProjects,
  moveCardToProject,
  projectOfFocusRoot,
  unarchiveProject,
  updateProject
} from './board-project'

// ── 卡（board-card） ────────────────────────────────────────────────────────

export {
  closeoutCard,
  confirmDraft,
  createCard,
  deleteCard,
  draftMoveBlocked,
  draftMoveMessage,
  restoreColumn,
  saveDetail,
  setColumn,
  setColumnWithNote,
  setCardType,
  columnMilestoneStage,
  updateCard
} from './board-card'

// ── 推进门 / 完成门（#51，board-gates + board-advance） ─────────────────────

/*
 * 纯函数判定在 `board-gates.ts`，唯一的「向前推进」写入口在 `board-advance.ts`。
 * 这里只做转发，让外部调用方仍从看板门面取（同 `recordGaps` 的理由）。
 */
export {
  advanceCard,
  advancePreview,
  failedGates,
  isCategoryCard,
  type AdvanceCardOpts
} from './board-advance'
export {
  ADVANCE_GATE_COLUMNS,
  closeoutItemGaps,
  evaluateAdvance,
  evaluateAdvanceTargets,
  evaluateGate,
  formatAdvanceBlockReport,
  formatGateLines,
  gatesBetween,
  type AdvanceCheck,
  type CloseoutItemGap
} from './board-gates'

// ── 认领（board-claim） ─────────────────────────────────────────────────────

export {
  claimCardByHuman,
  /* 会话需求卡的确认写入（M2）：多步写收一次落盘，见 board-tx.ts。 */
  confirmCreateAndClaim,
  confirmDraftAndClaim,
  unclaimCard
} from './board-claim'

// ── 精确判重（board-dup，M2）────────────────────────────────────────────────

export { dupHintOf, findDuplicateCard, normalizeTitleForDup, type DupHit } from './board-dup'

// ── 评论（board-comment） ───────────────────────────────────────────────────

export { addComment, removeComment, setCommentBlocking, setCommentResolved } from './board-comment'

// ── 决策（board-decision） ──────────────────────────────────────────────────

export {
  addDecision,
  listDecisionsByScope,
  removeDecision,
  setDecisionRejectReason,
  setDecisionStage,
  setDecisionStatus
} from './board-decision'

// ── 提交（board-commits） ───────────────────────────────────────────────────

export { addCommit, addCommitComment, removeCommit } from './board-commits'

// ── 验收 / 工作项状态与归属（board-verify / board-child） ──────────────────────

export {
  removeVerification,
  runVerification,
  runVerifications,
  type BoardVerificationInput,
  type BoardVerifyBatchResult
} from './board-verify'
export {
  aggregateParentAction,
  assignChild,
  childrenSignature,
  closeoutGate,
  liveChildren,
  resetPromptMemo,
  setChildShelved,
  setChildState,
  shouldPromptParent,
  unsettledChildren,
  type BoardChildState,
  type ParentAggregate
} from './board-child'

// ── 里程碑回刷（board-milestone，AI 专属写入口） ────────────────────────────

export {
  addMilestone,
  canResolveCommit,
  milestoneReminders,
  type BoardMilestoneInput
} from './board-milestone'

// ── 测试门（board-checks，#58） ──────────────────────────────────────────────

export {
  cardTestCommand,
  closeoutTestGap,
  currentHeadShaSync,
  ensureTestCheck,
  formatTestCheckLine,
  getTestGateState,
  normalizeTestTimeoutMs,
  resolveTestRoot,
  runTestCommand,
  setTestCommand,
  testGateVerdict,
  validateTestCommand,
  TEST_DEFAULT_TIMEOUT_MS,
  TEST_MAX_TIMEOUT_MS,
  TEST_MIN_TIMEOUT_MS,
  TEST_OUTPUT_TAIL_CHARS,
  type EnsureTestCheckResult,
  type ParsedTestCommand,
  type RunTestInput
} from './board-checks'

// ── IPC（board-ipc） ────────────────────────────────────────────────────────

export { registerBoardIpc } from './board-ipc'
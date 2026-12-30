/**
 * 内置工具目录：每个内置工具的权限分类与适用范围集中在这一张表里。原先散在 chat.ts / tools.ts /
 * sealed.ts 的几份名单（子智能体 / 定时任务 / 成员会话不给哪些、哪些可并发、闸门怎么分类）
 * 都由它派生。
 *
 * 新增内置工具：规格写在 tools.ts（或对应模块）、执行写进 tools.ts 的 toolHandlers（循环内特判的除外），
 * 再在这里加一行，写清它属于哪类、哪些场景不给。没在这里登记的工具按 mcp 走闸、各场景都给。
 *
 * 只收窄可见工具：被保留的每个调用仍照常过同一道权限闸门（无提权）。
 */

/**
 * 权限闸门分类：read = 只读 / 无副作用，edit = 写入文件，exec = 执行类（命令、会提交表单的浏览器）。
 * 不填 = 落默认分支（按 mcp 走闸，见 tools.toolCategory）：如 create_skill、写 / 删记忆、成员工具。
 */
type BuiltinCategory = 'read' | 'edit' | 'exec'

interface ToolTraits {
  category?: BuiltinCategory
  /** 同一步里全部调用都是这类工具时并发执行：无副作用、彼此无先后依赖（见工具循环的 readRuns）。 */
  parallel?: true
  /** false = 子智能体不给：交互 / 创建 / 管理类，或只对主对话有意义（待办清单、交付物、项目成员）。 */
  subagent?: false
  /** false = 定时任务等无人值守的回合不给：要等用户回答或批准、要用户在名片上确认、或会改写用户记忆。 */
  unattended?: false
  /**
   * 成员会话：false = 不给（创建类归主对话；交付物由主智能体呈给用户，成员的产出经结论交回）；
   * 'with-folder' = 成员有文件夹时才给（没有文件夹只剩全局记忆，而全局记忆对成员只读）。
   */
  member?: false | 'with-folder'
}

const CATALOG: Record<string, ToolTraits> = {
  // ── 读 ──
  read_file: { category: 'read', parallel: true },
  list_dir: { category: 'read', parallel: true },
  glob: { category: 'read', parallel: true },
  grep: { category: 'read', parallel: true },
  web_fetch: { category: 'read', parallel: true },
  // 读记忆：主进程直读 ~/.deva-plus 下的全局 / 项目记忆，无路径入参。
  memory_read: { category: 'read', parallel: true },

  // ── 写 / 执行 ──
  write_file: { category: 'edit' },
  edit_file: { category: 'edit' },
  run_command: { category: 'exec' },
  // 内置浏览器会提交表单、改变网页状态，同归执行类（定时任务照常可用）。
  browser: { category: 'exec' },

  // ── 循环内特判（闸门前处理，category 只是兜底：万一落到闸门也按只读放行）──
  ask_user: { category: 'read', subagent: false, unattended: false },
  // 子智能体在工具循环里另有兜底（depth > 0 时回「无需 exit_plan」），不必从工具表剔除。
  exit_plan: { category: 'read', unattended: false },
  // 待办清单是主对话给用户看的进度，子智能体的步骤收在 Task 卡里。
  todo_write: { category: 'read', subagent: false },
  skill: { category: 'read', subagent: false },
  tool_search: { category: 'read' },
  run_subagent: { category: 'read', subagent: false },
  // 请用户挂载工作区（见 workspace-mount.ts）：要等用户选，子智能体与定时任务不给；成员会话给（卡片出现在主对话里）。
  mount_workspace: { category: 'read', subagent: false, unattended: false },
  // 提议派发（见 dispatch-offer.ts）：只是提议 + 等用户点按钮，同样子智能体与定时任务不给。
  // 成员会话也不给——派发是主对话「这活归谁干」的决定，成员没有「另开会话」这回事。
  offer_dispatch: { category: 'read', subagent: false, unattended: false, member: false },
  send_to_subagent: { category: 'read', subagent: false },

  // ── 创建 / 提议类：要用户在名片上确认，或直接造持久实体 ──
  create_skill: { subagent: false, unattended: false, member: false },
  // 惰性提议：不写盘、不弹权限框；真正的授权是用户在名片里点「接受」/「创建」。
  propose_agent: { category: 'read', subagent: false, unattended: false, member: false },
  create_task: { category: 'read', subagent: false, unattended: false, member: false },
  create_mcp: { subagent: false, unattended: false, member: false },

  // ── 写 / 删记忆：无人看管时不得改写（免得被任务抓取的外部内容悄悄污染）──
  memory_write: { subagent: false, unattended: false, member: 'with-folder' },
  memory_delete: { subagent: false, unattended: false, member: 'with-folder' },

  // ── 交付文件：只核对文件存在，不读内容、不写盘 ──
  present_files: { category: 'read', subagent: false, member: false },

  /* ══════════════════════ 看板（AI 的需求中台） ══════════════════════
   *
   * 二十二个工具：五个只读（可并发）+ 十七个写入。见 `board.ts` 文件头的「身份」一节。
   *
   * **`member: false`**：成员会话不该直接改主对话的看板——成员的产出经 `report_to_main`
   * 交回主智能体，由主智能体决定要不要落成卡 / 评论。给成员直写权限会让「谁改的」失去边界。
   *
   * **`unattended` 不设 false**：定时任务可以读写看板（它就是干活的），五条黑名单在服务层
   * 拦着，不需要在工具表这层再挡一遍。
   *
   * **`subagent` 不设 false**：子智能体读看板是有用的（干活前查决策）；写也走同一套黑名单。
   */
  board_list: { category: 'read', parallel: true, member: false },
  /**
   * 列项目。**必须是 read + parallel**：多项目下几乎所有 board_* 工具都要先知道项目 id，
   * 模型会连续调它来确认，不能因为「写工具串行」被拖慢。
   */
  board_projects: { category: 'read', parallel: true, member: false },
  board_get: { category: 'read', parallel: true, member: false },
  board_search: { category: 'read', parallel: true, member: false },
  // 改代码前查决策：这条最该并发（一次查多个模块）。
  board_decisions: { category: 'read', parallel: true, member: false },
  // 变更汇总（#113）：只读聚合「上次发版以来的功能线 / 半成品 / 新建卡 / 未提交」，与面板共用同一函数。
  release_summary: { category: 'read', parallel: true, member: false },
  // 写入类：归 edit（检查点 / 回滚据此识别改动，与 write_file 同一档）。
  board_comment: { category: 'edit', member: false },
  /*
   * 标记评论已解决（只标记、不回复）。与 `board_comment` 带 `parentId` 是两条路：
   * 「改了也说得出话」用回复（回复即 resolve），「改完了没什么可说」用这个。
   */
  board_resolve: { category: 'edit', member: false },
  board_link_commit: { category: 'edit', member: false },
  /*
   * 换列（方案 D8 给了 AI 这个动作）。
   * 往前跨多列由 `advanceCard` 逐门校验（#51 起不再按身份限一格），工具层只转交——
   * 两份规则迟早有一份先改。
   */
  board_move: { category: 'edit', member: false },
  board_propose_decision: { category: 'edit', member: false },
  /*
   * 只想提议、不写盘的建卡入口（M2，方案 §7-N8 的 (a)）。
   *
   * 为什么 category 记 `edit` 而不是 `read`：它**不写盘**，但它是「要建一张卡」的前半步，
   * 与 `board_create` 成对使用。归 read 会让「只读成员」也能提议建卡，而那条提议只有
   * 能写的一方接得住——分类跟着**意图**走，不跟着副作用走。
   */
  board_propose_create: { category: 'edit', member: false },
  /* #239 对已有草稿发起「只转正」提议：不写盘、出 C 卡，与 board_propose_create 同档（意图是写，只差人确认）。 */
  board_propose_confirm_draft: { category: 'edit', member: false },
  /* 结项提议：不写盘、会话内出 G 卡，与 board_propose_create 同档（意图是写，只差人确认）。 */
  board_propose_closeout: { category: 'edit', member: false },
  /*
   * 验收留痕 / 工作项状态：**AI 专属写入口**（界面只读）。归 edit 与其它写工具同档。
   *
   * 为什么 `member: false` 与其它 board 写工具一致：成员会话产出经 `report_to_main` 交回，
   * 由主智能体决定落不落卡。
   */
  board_verify: { category: 'edit', member: false },
  board_child_state: { category: 'edit', member: false },
  /* 里程碑回刷：同上，AI 专属写入口（界面只读）。 */
  board_milestone: { category: 'edit', member: false },
  /* #57 误挂纠正「提议」：只登记提议不写盘，与其它 board 写工具同档（AI 专属，界面只读）。 */
  board_propose_correction: { category: 'edit', member: false },
  board_create: { category: 'edit', member: false },
  /* 更新卡描述正文（可选标题）：AI 专属写入口（界面只读），与其它 board 写工具同档。 */
  board_update: { category: 'edit', member: false },
  /* 功能点增删改（#116）：AI 专属写入口（界面只读），按 id 局部改，与其它 board 写工具同档。 */
  board_feature: { category: 'edit', member: false },
  /* #40 已有看板迁移：改卡类型（归类 / 工作项）与设 / 清归属，AI 专属写入口。 */
  board_set_card_type: { category: 'edit', member: false },
  board_assign_child: { category: 'edit', member: false },
  /* #58 测试门：设置 / 清空卡上的测试命令（AI 专属写入口；实际跑测试是 exec，由挂提交 / 结项服务层触发）。 */
  board_set_test_command: { category: 'edit', member: false },
  /*
   * #4 建项目 + #94 单卡跨项目迁移：项目维度此前对 AI 缺失的两个入口（建项目只有 IPC、
   * 迁卡只有删项目时的一揽子迁），补成 AI 工具。与其它 board 写工具同档（edit，检查点据此识别改动）。
   */
  board_create_project: { category: 'edit', member: false },
  board_move_card: { category: 'edit', member: false },

  /* ══════════════════════ 知识模块（#106） ══════════════════════
   *
   * `knowledge_search` / `knowledge_get`：只读、可并发。
   * `knowledge_write`：意图是写（归 edit），但不写盘——返回 `reqknowledge` 确认种子，用户点了才写
   *   `items.json`。`unattended: false`（无人值守拿不到用户确认）；`member: false`（确认卡只在主对话里
   *   出现，成员的产出经 `report_to_main` 交回）；`subagent: false`（子轮的提议种子不写父会话边车）。
   * `knowledge_brief`：只读；档 2 会出 `reqresearch` 确认卡，所以 `unattended: false`、`subagent: false`。
   */
  knowledge_search: { category: 'read', parallel: true },
  knowledge_get: { category: 'read', parallel: true },
  knowledge_write: { category: 'edit', subagent: false, unattended: false, member: false },
  knowledge_brief: { category: 'read', subagent: false, unattended: false },

  // ── 项目成员（主对话）：由主智能体管理 ──
  // member: false —— 创建 / 管理成员是主对话的事，成员会话本身不该再创建或指挥别的成员
  // （那会让「谁管谁」失去边界）。与注释意图一致，落实成标记。
  create_member: { subagent: false, member: false },
  member_send: { subagent: false, member: false },
  member_stop: { subagent: false, member: false },
  member_status: { subagent: false, member: false },
  /*
   * #44：AI 按任务切换**成员**模型。只对主对话有意义（成员会话不该改自己或别的成员的模型，边界同上面几条）；
   * 无人值守回合不给——授权开关是用户在界面上的显式动作，定时任务里无法得到，且改模型属于会影响后续行为的写操作。
   */
  set_member_model: { subagent: false, unattended: false, member: false },
  /*
   * W4：根会话读过改动后提交「能不能合」的判断。只有主对话有 reports 边车（chat-store.ts）与
   * 「最新一条待判断的回传」上下文，别处调它只会写坏数据或报「没有待判断的交差」。
   *
   * 为什么必须登记：普通子智能体的工具表由 toolSpecs 基表过滤，本来就没有它；但 **fork 子智能体沿用主对话
   * 完整工具表**（为共享提示缓存），唯一的拦截是 agent-loop.ts 的 `depth > 0 && SUBAGENT_EXCLUDED.has(name)`。
   * 不登记 → 那个集合里没有它 → fork 来的子智能体能把判断提交进主对话的边车。
   *
   * `member: false` 同理（实际不可达：成员走 isMember 支只拿 read_main / report_to_main / reply_task，
   * 不含它；但技能 allowedTools 理论上能绕进来）。按 AGENTS.md「类型上放宽契约就是坑」的口径补齐。
   */
  report_merge_verdict: { subagent: false, member: false },

  /*
   * P2：成员与主智能体之间的求助/答复。为什么不登记会出事，理由同上面的 report_merge_verdict：
   * **fork 子智能体沿用主对话完整工具表**，拦它的只有 `SUBAGENT_EXCLUDED`。
   * - `ask_main`：只有成员会话该调（成员的工具表本来就显式含它），fork 子智能体不该向主对话求援。
   *   **不能写 `member: false`** —— 那会把成员自己的工具表过滤掉（MEMBER_EXCLUDED 对成员回合的工具表生效）。
   * - `ask_main_reply`：只有主对话该调；成员拿到它等于自己答复自己，定时任务同理。
   */
  ask_main: { subagent: false },
  ask_main_reply: { subagent: false, member: false, unattended: false },
  /*
   * #154 群分发（`group_dispatch`，见 team-worktree.ts）：群管理（主智能体）在团队群里对用户这句话的
   * 处置判定（五选一 + 建草稿卡）。只在团队群会话提供（`chat-turns.ts` 按 `session.group === true` 加进
   * 工具表），子智能体 / 定时任务 / 成员会话都不给。
   * `category: 'edit'`：`new-task` 会建一张草稿卡（写盘），与 board_create 同档（检查点据此识别改动）。
   */
  group_dispatch: { category: 'edit', subagent: false, unattended: false, member: false },
  /*
   * #154 群管理统一发起合并 / 回灌（`group_merge`，见 group-merge.ts）：同样只在团队群会话提供
   * （`chat-turns.ts` 按 `session.group === true` 加进工具表），子智能体 / 定时任务 / 成员会话都不给。
   * `category: 'edit'`：`backfill` 会真的跑 git 合并（写工作副本），`request` 会入队通知并写会话，按改动档。
   */
  group_merge: { category: 'edit', subagent: false, unattended: false, member: false }
}

const traitsOf = (name: string): ToolTraits | undefined =>
  Object.prototype.hasOwnProperty.call(CATALOG, name) ? CATALOG[name] : undefined

const namesWhere = (pred: (t: ToolTraits) => boolean): ReadonlySet<string> =>
  new Set(Object.keys(CATALOG).filter((n) => pred(CATALOG[n])))

/** 内置工具的闸门分类；未登记或未填 = undefined（由调用方按 mcp 处理）。 */
export function builtinCategory(name: string): BuiltinCategory | undefined {
  return traitsOf(name)?.category
}

/** 子智能体不给的工具（普通子智能体的工具表里没有；fork 沿用主对话工具表，靠工具循环里 depth > 0 拦下）。 */
export const SUBAGENT_EXCLUDED = namesWhere((t) => t.subagent === false)
/** 定时任务等无人值守的回合从工具表里剔除的工具。 */
export const UNATTENDED_EXCLUDED = namesWhere((t) => t.unattended === false)
/** 成员会话不给的工具。 */
export const MEMBER_EXCLUDED = namesWhere((t) => t.member === false)
/** 成员会话有文件夹时才给的工具。 */
export const MEMBER_FOLDER_ONLY = namesWhere((t) => t.member === 'with-folder')
/** 同一步里可并发执行的只读工具。 */
export const PARALLEL_READ_TOOLS = namesWhere((t) => t.parallel === true)
/** 写入文件的工具（检查点记录 / 回滚据此识别改动）。 */
export const EDIT_TOOLS = namesWhere((t) => t.category === 'edit')

/**
 * 浏览器预览用的假数据。
 *
 * ## 数据从哪来
 *
 * 字段一律按真实类型抄，**不凭空编**：
 *   · `SessionMeta`      → `store/chat.tsx:292`（id / title / createdAt / updatedAt / personaId /
 *                          focusRoot / model / effort / archived / members / parentId）
 *   · `DisplayMessage`   → `shared/chat-protocol.ts:573`（user 是 `{role, text, attachments}`；
 *                          assistant 是 `{role, blocks, durationMs?}`）
 *   · `DisplayBlock`     → `shared/chat-protocol.ts:513` 起（text / tool / notice / compaction /
 *                          error / agentcard / autotaskcard / ask / plan / todolist / insert）
 *   · `TaskRecord`       → `main/services/tasks-types.ts:64`
 *   · `WorktreeSnapshot` → `shared/worktree-protocol.ts:221`
 *
 * 时间戳用**递增的真实 epoch 毫秒**，不用 0 或 Date.now() 的同一值：
 * 顺序列表按 updatedAt 排序，全相同会让「最近」失去意义、也让排序 bug 看不见。
 */

/** 基准时刻：2026-11，作为假数据里的「最近」。 */
const T0 = 1794000000000

/**
 * 角色。字段严格按 `PersonaRecord`（main/services/personas.ts:49）：
 * id / name / description / avatar（**JSON 字符串**，不是对象，主进程只当不透明串搬运）/
 * avatarImage / model / workspace / prompt / enabled / writeFailed?
 */
const avatarJson = (seed: string): string =>
  JSON.stringify({ colors: { hair: 'B0B0B0', skin: 'FFE0BD', clothes: '2D2D2D' }, background: seed.endsWith('1') ? '0D8CE9' : '7B61FF' })

export const PERSONAS = [
  {
    id: 'general',
    name: 'Deva',
    description: '默认角色',
    avatar: avatarJson('seed1'),
    avatarImage: '',
    model: '',
    workspace: '',
    prompt: '你是 Deva。',
    enabled: true
  },
  {
    id: 'persona-front',
    name: '界面',
    /* #142 极限长文本样例：人格描述与提示词各留一条超长（其它两位人格仍保持短文案作正常样例）。 */
    description:
      '负责渲染层与界面文案：模型胶囊失效标红、替换对话框与 store action、各设置面板的加载与空态，以及界面文案的中英同键与语气统一，都归这个角色；改完先跑类型检查与走查脚本，通过后再交用户确认',
    avatar: avatarJson('seed2'),
    avatarImage: '',
    model: '',
    workspace: 'E:\\deva',
    prompt:
      '你负责渲染层与界面文案。改动只落在 apps/desktop/src/renderer 下；界面文案中英必须同键同义；组件优先复用仓内已有实现与类名，不自造同类样式；改完用 typecheck:web 与对应走查脚本验证，通过后再交用户确认',
    enabled: true
  },
  {
    id: 'persona-back',
    name: '后端',
    description: '负责主进程与工具实现',
    avatar: avatarJson('seed1'),
    avatarImage: '',
    model: '',
    workspace: 'E:\\deva',
    prompt: '你负责主进程。',
    enabled: true
  }
]

/** 会话清单。story 字段只给 data.ts 内部用，出 bridge 前会剥掉（见 bridge 的 toMeta）。 */
export const SESSIONS = [
  {
    /* 专供看「决策卡三形态」的预览会话：放 SESSIONS[0] + `updatedAt: T0`（列表最新）
       → 打开 5173 默认就落在这条（store 的 `openFirstSession` 取「未归档里 updatedAt 最大」）。 */
    id: 'sess_preview_5',
    title: '决策卡三形态预览',
    createdAt: T0 - 60000,
    updatedAt: T0,
    personaId: 'general',
    focusRoot: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  },
  {
    id: 'sess_preview_1',
    title: '把导入失败文案统一口径',
    createdAt: T0 - 3600000 * 5,
    updatedAt: T0 - 3600000 * 1,
    personaId: 'general',
    focusRoot: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  },
  {
    id: 'sess_preview_2',
    title: '新工作区选择器的起点',
    createdAt: T0 - 3600000 * 26,
    updatedAt: T0 - 3600000 * 3,
    personaId: 'persona-front',
    focusRoot: 'E:\\deva',
    /* 这个会话故意指向一个**已被删掉的模型**：打开它，输入框贴片就是红的，点一下直接进
       「模型总览」（预选失效行）。模型总览的两个入口要靠它才都能点出来。 */
    model: 'anthropic:claude-sonnet-3-7',
    effort: 'high',
    archived: false
  },
  {
    id: 'sess_preview_3',
    title: '定时任务的运行历史',
    createdAt: T0 - 86400000 * 3,
    updatedAt: T0 - 86400000 * 1,
    personaId: 'persona-back',
    focusRoot: null,
    model: '',
    effort: 'default',
    archived: false
  },
  {
    id: 'sess_preview_4',
    title: '（已归档）旧的备份讨论',
    createdAt: T0 - 86400000 * 9,
    updatedAt: T0 - 86400000 * 7,
    personaId: 'general',
    focusRoot: null,
    archived: true
  },
  {
    /* #142 极限长文本样例：会话标题留一条超长（其它会话仍是短标题作正常样例）。
       排到最后（updatedAt 最旧）——打开预览默认落 `updatedAt` 最大的那条，不会被它抢走首屏。 */
    id: 'sess_preview_longtitle',
    title:
      '把导入面板的失败原因按密钥文件、会话文件与看板快照分成三列显示，同时把重复写了两遍文件名的提示语收成一句，并统一「无法 + 动词」的正式句式',
    createdAt: T0 - 86400000 * 12,
    updatedAt: T0 - 86400000 * 11,
    personaId: 'persona-front',
    focusRoot: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  },
  {
    /* #170 交付卡「重新登记」演练场：见 `MESSAGES.sess_preview_deliver` 与 bridge 的 `previews` 桩。
       排到最后（updatedAt 最旧），不抢预览首屏。 */
    id: 'sess_preview_deliver',
    title: '原型交付卡与重新登记',
    createdAt: T0 - 86400000 * 14,
    updatedAt: T0 - 86400000 * 13,
    personaId: 'general',
    focusRoot: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  },
  /* ── #154 多选「拉已有会话」的极限样例（普通会话，可被拉进群当团队）───────────────────
     加上面几条普通会话一共 14 条可拉，够一次选 10 个以上（多选极限、群下挂 8+ 团队）。
     每条各带一个要撞上的边界：
       · pull_space 标题含空格 → 默认团队名（= 会话标题）含空格，校验拦下、要改名才能加入；
       · pull_16 标题正好 16 个字 → 刚好卡在 TEAM_NAME_MAX 边界上，通过；
       · pull_dup 标题「界面」→ 与团队群里已有的团队「界面」重名，红字提示「换个名字」；
       · 其余 9 条普通短标题，凑数到 14 条（一次选 10 个以上用）。
     排到最旧（updatedAt 最老），不抢预览首屏，也排在「拉已有会话」清单末尾。 */
  ...[
    ['sess_preview_pull_space', '导出 日志 打包', 20],
    ['sess_preview_pull_16', '十六个字刚好卡在边界上的名字样例', 21],
    ['sess_preview_pull_dup', '界面', 22],
    ['sess_preview_pull_4', '备份目录的清理策略', 23],
    ['sess_preview_pull_5', '模型切换的失败重试', 24],
    ['sess_preview_pull_6', '手机端原型预览入口', 25],
    ['sess_preview_pull_7', '日志轮转的保留天数', 26],
    ['sess_preview_pull_8', '工作区切换的状态丢失', 27],
    ['sess_preview_pull_9', '看板卡片的归档入口', 28],
    ['sess_preview_pull_10', '任务重跑的确认文案', 29]
  ].map(([id, title, days]) => ({
    id: id as string,
    title: title as string,
    createdAt: T0 - 86400000 * (days as number) - 3600000,
    updatedAt: T0 - 86400000 * (days as number),
    personaId: 'general',
    focusRoot: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  })),
  {
    /* #154 群聊骨架：团队群（群管理）演练场 —— 头部有「＋ 加入团队」、成员栏每行带目录 / 分支标签。
       群管理不绑工作目录（`focusRoot: null`），只引用 `baseRepo` 作团队分支起点；两位团队各绑一个
       worktree（见下面的 `members[].root` 与 `MEMBER_SESSIONS` 的 `mem_group_*`）。
       名单内联在这一条上（bridge 只给 SESSIONS[0] 挂 `MEMBERS`，其它会话用自己带的）。 */
    id: 'sess_preview_group',
    title: '团队群：侧栏层级与加入团队',
    createdAt: T0 - 86400000 * 16,
    updatedAt: T0 - 86400000 * 15,
    personaId: 'general',
    focusRoot: null,
    group: true,
    baseRepo: 'E:\\deva',
    members: [
      {
        sessionId: 'mem_group_front',
        name: '界面',
        origin: 'created' as const,
        personaId: 'persona-front',
        root: 'E:\\deva-worktrees\\deva-team-ui',
        duty: '渲染层：侧栏群会话层级、群聊三类发言',
        addedAt: T0 - 86400000 * 16 + 300000,
        team: true
      },
      {
        sessionId: 'mem_group_back',
        name: '后端',
        origin: 'created' as const,
        personaId: 'persona-back',
        root: 'E:\\deva-worktrees\\deva-team-api',
        duty: '主进程：建群、加入团队与工作副本',
        addedAt: T0 - 86400000 * 16 + 360000,
        team: true
      }
    ],
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  },
  {
    /* #154 群聊骨架：**空群**演练场 —— 还没有团队，空消息态出「先加入团队」提示，
       头部「＋ 加入团队」入口在 0 成员时仍然看得见（它不在 MemberBar 下拉里）。无消息。 */
    id: 'sess_preview_group_empty',
    title: '空群：还没把团队拉进来',
    createdAt: T0 - 86400000 * 18,
    updatedAt: T0 - 86400000 * 17,
    personaId: 'general',
    focusRoot: null,
    group: true,
    baseRepo: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default',
    archived: false
  }
]

/** 成员名单（挂在主会话上；成员会话本身不进 sessions，见 SessionMeta.members）。
 *  字段按 preload/index.ts:137 的 `MemberMeta`：sessionId / name / origin / personaId / root / duty。
 *
 *  预览里放 5 位：够演示「全部 / 仅失效」筛选、多选、逐行指定，也够撞上窄窗滚动。
 *  各自的模型不写在这里（MemberMeta 没有 model 字段），在 `MEMBER_SESSIONS` 里 —— 真机上
 *  成员会话的模型就在它自己的会话文件里，模型总览读的是那个，不是名单。 */
export const MEMBERS = [
  {
    sessionId: 'mem_preview_a',
    name: '界面',
    origin: 'created' as const,
    personaId: 'persona-front',
    root: 'E:\\deva',
    duty: '渲染层'
  },
  {
    sessionId: 'mem_preview_b',
    name: '后端',
    origin: 'mention' as const,
    personaId: 'persona-back',
    root: 'E:\\deva',
    duty: '主进程',
    /* 主进程下发的 `openTasks` 示例：第 0 项 = 当前在做的，其后是排队项（含一条超长任务标题）。
       成员下拉里的「排队：…」行已按用户决定撤掉（2026-12-31），这几条排队项现在只给主进程
       `member_status` 与 #257 调度总览用；`mem_preview_a` 种子里挂着待确认的联网调研需求卡，
       任何状态都会先显示成「等你处理」，所以示例挂在「后端」上。 */
    openTasks: [
      { task: '把群聊右侧的待确认停靠区改成按会话记已读', at: T0 - 600000 },
      {
        task: '把导入面板的失败原因按密钥缺失、网络超时、响应格式不对、模型不支持四类分别给出可执行的处理建议并补齐对应文案',
        at: T0 - 300000
      },
      { task: '核对设置页三个开关的悬浮说明', at: T0 - 120000 }
    ]
  },
  {
    sessionId: 'mem_preview_design',
    name: '设计',
    origin: 'created' as const,
    personaId: 'persona-front',
    root: 'E:\\deva',
    duty: '视觉与交互'
  },
  {
    sessionId: 'mem_preview_qa',
    name: '测试',
    origin: 'created' as const,
    personaId: 'persona-back',
    root: 'E:\\deva',
    duty: '用例与验收'
  },
  {
    sessionId: 'mem_preview_docs',
    name: '文档',
    origin: 'mention' as const,
    personaId: 'general',
    root: null,
    duty: '说明与变更记录'
  }
]

/**
 * 成员会话（`ChatSessionMeta` + `parentId`）。**不进左侧列表**（store 按 `parentId` 过滤），
 * 但 `allSessions` 里有它们 —— 模型总览的「当前模型」列读的就是这里。
 *
 * 故意做成四种状态，好让预览一眼看到表格要处理的情形：
 *  - `mem_preview_a`：正常可用模型（DeepSeek V4）。
 *  - `mem_preview_b`：`model` 空串 = **跟随主对话**（副行写「实际使用 X」）。
 *  - `mem_preview_design`：指向一个**已被删掉**的模型（`anthropic:claude-sonnet-3-7`）→ 失效。
 *  - `mem_preview_qa`：一个**很长的自建模型名**（省略号 + 悬停看全名）。
 *  - `mem_preview_docs`：服务商存在但**没填密钥**（`google`）→ 失效，原因与「模型被删」不同。
 */
export const MEMBER_SESSIONS = [
  {
    id: 'mem_preview_a',
    title: '界面',
    createdAt: T0 - 3600000 * 2,
    updatedAt: T0 - 600000,
    personaId: 'persona-front',
    focusRoot: 'E:\\deva',
    model: 'preview:deepseek-v4',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_5'
  },
  {
    id: 'mem_preview_b',
    title: '后端',
    createdAt: T0 - 3600000 * 2,
    updatedAt: T0 - 900000,
    personaId: 'persona-back',
    focusRoot: 'E:\\deva',
    model: '',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_5'
  },
  {
    id: 'mem_preview_design',
    title: '设计',
    createdAt: T0 - 3600000 * 2,
    updatedAt: T0 - 1200000,
    personaId: 'persona-front',
    focusRoot: 'E:\\deva',
    model: 'anthropic:claude-sonnet-3-7',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_5'
  },
  {
    id: 'mem_preview_qa',
    title: '测试',
    createdAt: T0 - 3600000 * 2,
    updatedAt: T0 - 1500000,
    personaId: 'persona-back',
    focusRoot: 'E:\\deva',
    model: 'qwen:qwen3-coder-480b-a35b-instruct-2025-09',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_5'
  },
  {
    id: 'mem_preview_docs',
    title: '文档',
    createdAt: T0 - 3600000 * 2,
    updatedAt: T0 - 1800000,
    personaId: 'general',
    focusRoot: null,
    model: 'google:gemini-2-5-pro',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_5'
  },
  /* #154 群聊骨架：团队群 `sess_preview_group` 的两位团队。各绑一个 worktree 目录（与群成员名单里的
     `root` 一致），成员栏据此显示目录 / 分支标签。 */
  {
    id: 'mem_group_front',
    title: '界面',
    createdAt: T0 - 86400000 * 16,
    updatedAt: T0 - 86400000 * 15 + 60000,
    personaId: 'persona-front',
    focusRoot: 'E:\\deva-worktrees\\deva-team-ui',
    branch: 'team/ui',
    model: 'preview:deepseek-v4',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_group'
  },
  {
    id: 'mem_group_back',
    title: '后端',
    createdAt: T0 - 86400000 * 16,
    updatedAt: T0 - 86400000 * 15 + 120000,
    personaId: 'persona-back',
    focusRoot: 'E:\\deva-worktrees\\deva-team-api',
    branch: 'team/api',
    model: '',
    effort: 'default' as const,
    archived: false,
    parentId: 'sess_preview_group'
  }
]

/**
 * 每个会话的消息。键是 sessionId。
 * 形状严格按 DisplayMessage：user 要有 attachments（即使空数组），assistant 要有 blocks。
 */
export const MESSAGES: Record<string, unknown[]> = {
  /* 专看「决策卡三形态」的预览会话（#93 单卡带取代 / #94 单卡不带 / #95 批量卡含取代）。
     卡号与 cardId 用 93/94/95，与 `sess_preview_1` 的 #7/#91/#92 错开——`batchDecisionsOf`
     按 `cardId` 归并，撞了会把两个会话的候选混成一张批量卡。顺序即用户要看的顺序：
     带取代的单卡在最前（眼睛先撞上），往下是对照单卡与批量卡（批量卡会浮到消息末尾，正好在最后）。 */
  sess_preview_5: [
    {
      role: 'user',
      text: '这屏专门看决策卡的三种形态：带取代的单卡（最上面）、不带取代的对照单卡、带取代的批量卡。',
      attachments: []
    },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '**带取代的单卡**：确认它会推翻一条已确认决策，所以结论下面是一整块取代预告（头行 + 旧结论删除线 + 原理由），底栏三颗按钮。'
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_5_single',
          conclusion: '决策区保持单一时间顺序，不按模块分组',
          reason: '复盘时最常问的是「那阵子定了什么」，分组会把同一段时间里的结论拆散到各处。',
          stage: 'detail',
          seq: 93,
          cardTitle: '决策留痕：定了什么、为什么、否掉了什么都要能查回来',
          cardId: 'card_req_93',
          replaces: {
            id: 'dc_93_1',
            /* 旧条是**已确认**的：#93 头行说「将取代一条已确认决策」。 */
            status: 'confirmed',
            conclusion: '决策区按模块分组，同一模块的结论排在一起',
            reason: '按模块分组便于定位某一类结论，复盘时能顺着模块往下看。'
          }
        }
      ]
    },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '**不带取代的对照单卡**：没有取代块，底栏只有「驳回 / 确认入库」两颗，视觉应和改版前一模一样。'
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_5_plain',
          conclusion: '「否掉了」的替代方案折叠在结论下方，不另起一行主信息',
          reason: '替代方案是参照系，不是结论本身；放到主行会把一条决策读成两条。',
          stage: 'scope',
          seq: 94,
          cardTitle: '导入面板的失败原因分三列显示',
          cardId: 'card_req_94'
        }
      ]
    },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '**带取代的批量卡**：同一张卡的三条候选并列，其中第 2 条带取代——展开后那一行会出块和「取代 / 只采纳新的」两选，另两条一行不变。'
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_5_b1',
          conclusion: '失败原因统一用「无法 + 动词」句式，不用「……不了」',
          reason: '同一个失败在三个页面有四种说法，用户以为是四件不同的事',
          stage: 'semantic',
          seq: 95,
          cardTitle: '失败文案统一改写为规范用语',
          cardId: 'card_req_95'
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_5_b2',
          conclusion: '导入面板的失败原因分三列：文件、行号、原因',
          reason: '一列挤在一起时，长原因会把行号挤到看不见',
          stage: 'detail',
          seq: 95,
          cardTitle: '失败文案统一改写为规范用语',
          cardId: 'card_req_95',
          replaces: {
            id: 'dc_95_1',
            status: 'confirmed',
            conclusion: '导入面板的失败原因仍挤在一列里显示',
            reason: '一个格子里塞文件名、行号和原因，长原因会把行号挤出可视区。'
          }
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_5_b3',
          conclusion: '「请稍后重试」这类无条件提示要给出下一步动作',
          reason: '',
          stage: 'scope',
          seq: 95,
          cardTitle: '失败文案统一改写为规范用语',
          cardId: 'card_req_95'
        }
      ]
    }
  ],
  sess_preview_1: [
    {
      role: 'user',
      text: '把导入失败的原因列改一遍，每条不要超过 40 字，谓语统一用「无法 + 动词」。',
      attachments: []
    },
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '先看现有的 48 条是什么样，再定改写口径。' },
        {
          kind: 'tool',
          id: 'tool_preview_1',
          name: 'read_file',
          args: { path: 'i18n/fork.ts' },
          status: 'ok',
          summary: '读了 1432 行'
        },
        /* 定时任务确认名片（`create_task` 的提议）。形状按 `shared/chat-protocol.ts:557`
           + `shared/drafts.ts:18` 的 `AutotaskDraft`：`schedule` 是**扁平**的恒有
           at/cron/tz 三串（不适用者空串），不是 `TaskSchedule` 那种带 kind 的联合体 ——
           名片里的 `ScheduleEditor` 由这三串回填。
           `status: 'pending'` 才是可编辑的待决态；'created'/'dismissed' 是只读终态。
           `id` 用 toolUseId 的形态，store 的 `patchCardBlocks` 按它对上名片。
           放 `pinned` 块（`blocks.tsx:1985`），不会被折进「工作过程」。 */
        {
          kind: 'autotaskcard',
          id: 'toolu_preview_task_1',
          draft: {
            title: '每天扫一遍失败文案超 40 字的条目',
            prompt: '扫 i18n 里的失败原因文案，列出超过 40 字或用「……不了」句式的条目，按「无法 + 动词」给出改法。',
            schedule: { kind: 'recurring', at: '', cron: '0 9 * * *', tz: 'Asia/Shanghai' }
          },
          status: 'pending'
        },
        {
          kind: 'text',
          text: '48 条里最长 38 字、中位 24 字。有 4 条「……不了」、2 条破折号当连接词、4 条无条件的「请稍后重试」，这些是成片出现的。'
        },
        {
          kind: 'todolist',
          id: 'todo_preview_1',
          title: '改写 48 条失败原因',
          items: [
            { content: '导入面板 32 条', status: 'completed' },
            { content: '工作区选择器 16 条', status: 'in_progress' },
            { content: '跑判据验收', status: 'pending' }
          ]
        },
        { kind: 'text', text: '改完这 48 条，界面上的失败提示就都说得清「哪里不对」和「该做什么」了。' }
      ],
      durationMs: 18400
    },
    { role: 'user', text: '好，继续。', attachments: [] },
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '已经改完了，判据从 9 PASS / 8 FAIL 变成 9 PASS / 0 FAIL。' },
        /* notice 的字段是 `code`（枚举值），不是 `text`：blocks.tsx 用 NOTICE_KEY[block.code]
           查词条，code 缺失时查表得 undefined 再传给 t() → 崩在 key.split。
           `refused` 是 store/chat.tsx:1036 真实会用的一档。 */
        { kind: 'notice', code: 'refused' }
      ],
      durationMs: 6200
    },
    /* ─────────────── 会话内「需求卡」五种内联形态 ───────────────
     *
     * 用户要求「在同一个会话里一次性看全全部 UI 形态，不要逐个弹窗」。
     * 五种卡全部照定时任务确认名片（`features/chat/TaskConfirmCard.tsx`）的骨架：
     * 内联在消息流、卡头可编辑、点确认才生效。类型定义在 `shared/chat-protocol.ts` 的
     * `DisplayBlock`（M1 起与主进程共用同一份；此前只在渲染层原型里），
     * 渲染在 `features/chat/RequirementCards.tsx`。这份 mock 保留作纯前端预览。
     *
     * **放在单独一条 assistant 消息里**（不是追加到上一条）：这条消息的 blocks 全是 pinned 卡
     * （`blocks.tsx` 的 `isPinned` 认这五种），所以不会被 `splitProcess` 收进「工作过程」折叠条，
     * 五张卡自上而下排开一眼看全。上一条消息末尾的 `notice` 也留原样，不混进来。
     */
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '顺手把这几件事整理成卡，你逐张过一下：' },
        /* B. 建卡确认卡：AI 提议建一张新需求卡，可改标题/类型/描述，确认才建。 */
        {
          kind: 'reqcard',
          id: 'reqcard_preview_1',
          title: '失败原因里「请稍后重试」这类无条件提示要能指路',
          desc: '原来只打算改导入面板，后来又定了设置页一起改。先把导入面板这一处落定，设置页下一轮再说。',
          cardKind: 'req',
          sessionTitle: '把导入失败文案统一口径'
        },
        /* C. 草稿转正确认卡（内联版，替代 `DraftConfirmDialog` 弹窗）：用 #26 那张草稿卡的数据。 */
        {
          kind: 'reqdraft',
          id: 'reqdraft_preview_1',
          seq: 26,
          title: 'AI 提案：会话内确认后把草稿转正',
          columnLabel: '待澄清',
          sessionTitle: '把导入失败文案统一口径'
        },
        /* C 卡「仅转正、不认领」（`claim: false`，#239）：不出现「认领 / 会话名」那一行，改「仅转正，未认领」。 */
        {
          kind: 'reqdraft',
          id: 'reqdraft_preview_2',
          seq: 31,
          title: 'AI 提案：把这批草稿只转正，不认领任何会话',
          columnLabel: '待澄清',
          sessionTitle: '把导入失败文案统一口径',
          claim: false
        },
        /* C 卡「仅转正、不认领」的**终态样例**（`status: accepted` + `claim: false`）：直接渲染 is-done 卡，
           用于校验 `doneLabel` 说的是「未认领」而不是「并关联到本会话」。 */
        {
          kind: 'reqdraft',
          id: 'reqdraft_preview_3',
          seq: 32,
          title: '已按仅转正完成（样例）',
          columnLabel: '待澄清',
          sessionTitle: '把导入失败文案统一口径',
          claim: false,
          status: 'accepted'
        },
        /* D. 决策候选确认卡：AI 提议把决策入库到 #7。
              **给三条**：一条时按设计不聚合（停靠区里渲染成单张 `ReqDecisionCard`），三条才走聚合卡，
              这样在真实会话流里能直接看到「批量确认」那张卡。 */
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_1',
          conclusion: '失败原因统一用「无法 + 动词」句式，不用「……不了」',
          reason: '同一个失败在三个页面有四种说法，用户以为是四件不同的事',
          stage: 'semantic',
          seq: 7,
          cardTitle: '失败文案统一改写为规范用语',
          cardId: 'card_req_7'
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_2',
          conclusion: '导入面板的失败原因分三列：文件、行号、原因',
          reason: '一列挤在一起时，长原因会把行号挤到看不见',
          stage: 'detail',
          seq: 7,
          cardTitle: '失败文案统一改写为规范用语',
          cardId: 'card_req_7',
          /* 批量卡样本：这张卡另两条候选不带 replaces，只这一条带 —— 验「批量卡里**只有一条**
             出现『将取代』+『仅采纳新的』勾选」，其余两行一字不变（不是每条都加控件）。 */
          replaces: {
            id: 'dc_7_old_reason_cols',
            /* 旧条 `dc_7_3` 在板里是**已确认**的（见 `board-data.ts`），所以这里也是 confirmed。 */
            status: 'confirmed',
            conclusion: '导入面板的失败原因仍挤在一列里显示',
            reason: '一个格子里塞文件名、行号和原因，长原因会把行号挤出可视区。'
          }
        },
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_3',
          conclusion: '「请稍后重试」这类无条件提示要给出下一步动作',
          reason: '',
          stage: 'scope',
          seq: 7,
          cardTitle: '失败文案统一改写为规范用语',
          cardId: 'card_req_7'
        },
        /* D 单卡（不聚合的那一档）：同一张卡只提一条时 `batchDecisionsOf` 不聚合（阈值 `ds.length > 1`），
           由停靠区用 `singleDecisionBlocks` 挑出来、渲染成一张普通 `ReqDecisionCard`（不在消息流原位）。
           专门用来验「驳回先展开一行理由框、展开后藏掉『确认入库』」这条路径——
           聚合卡走的是「全部否决」，批量场合刻意不弹理由框，两条路不能互相代替。
           挂 #91（决策留痕那张），与本会话里 #7 的聚合卡分开，互不影响。 */
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_single',
          conclusion: '决策区保持单一时间顺序，不按模块分组',
          reason: '复盘时最常问的是「那阵子定了什么」，分组会把同一段时间里的结论拆散到各处。',
          stage: 'detail',
          seq: 91,
          cardTitle: '决策留痕：定了什么、为什么、否掉了什么都要能查回来',
          cardId: 'card_req_comments',
          /* `replaces` 快照（提议时刻的旧条结论/理由/**状态**——`status` 必填，卡头按它说话）：专门验 D 卡的两条新路径——
             ① 结论下方一整块取代预告（头行「将取代一条已确认决策」+ 旧结论删除线 + 原理由）；② 底栏三颗按钮
             （驳回 / 仅采纳新的 / 确认取代）。没有这个键的卡（上面 #7 那三张、以及 reqbatch 聚合卡）仍是两颗。 */
          replaces: {
            id: 'dc_91_1',
            /* 旧条是**已确认**的：#91 头行说「将取代一条已确认决策」。 */
            status: 'confirmed',
            conclusion: '决策区按模块分组，同一模块的结论排在一起',
            reason: '按模块分组便于定位某一类结论，复盘时能顺着模块往下看。'
          }
        },
        /* D 单卡的**对照组**：同样「只有一条」但**不带 replaces** —— 底栏应保持两颗
           （驳回 / 确认入库）。没有这一张，加了 replaces 之后就分不清「两选项」还在不在。
           用另一张卡（#92）避开上面那张的聚合分组（`batchDecisionsOf` 按 cardId 归并）。 */
        {
          kind: 'reqdecision',
          id: 'reqdecision_preview_plain',
          conclusion: '「否掉了」的替代方案折叠在结论下方，不另起一行主信息',
          reason: '替代方案是参照系，不是结论本身；放到主行会把一条决策读成两条。',
          stage: 'scope',
          seq: 92,
          cardTitle: '导入面板的失败原因分三列显示',
          cardId: 'card_req_92'
        },
        /* E. 状态回刷通知卡：AI 已把 #7 从「方案确认」挪到「实现中」，事后告知 + 跳转。 */
        {
          kind: 'reqmove',
          id: 'reqmove_preview_1',
          cardId: 'card_req_7',
          seq: 7,
          title: '失败文案统一改写为规范用语',
          from: 'planned',
          to: 'building'
        },
        /* F. 列推进确认卡（#51）：默认目标 planned 缺 confirmed 决策（证据门不齐，确认会被拒），
           下拉改选 clarified 这一档就能通过——用来验 target 改选真的生效。 */
        {
          kind: 'reqadvance',
          id: 'reqadvance_preview_1',
          cardId: 'card_req_15',
          seq: 15,
          title: '记忆归纳期间被改动时不要覆盖用户的手改',
          from: 'clarify',
          to: 'planned',
          basis: '这条只差确认一条方案决策；目标列可改选为「澄清确认」先落一步。',
          gates: [
            {
              column: 'clarified',
              ok: true,
              evidence: ['没有未解决的待处理评论'],
              missing: []
            },
            {
              column: 'planned',
              ok: false,
              evidence: [],
              missing: ['还没有方案决策，至少需要 1 条 confirmed 决策']
            }
          ],
          targets: [
            {
              to: 'clarified',
              ok: true,
              gates: [
                { column: 'clarified', ok: true, evidence: ['没有未解决的待处理评论'], missing: [] }
              ]
            },
            {
              to: 'planned',
              ok: false,
              gates: [
                { column: 'clarified', ok: true, evidence: ['没有未解决的待处理评论'], missing: [] },
                {
                  column: 'planned',
                  ok: false,
                  evidence: [],
                  missing: ['还没有方案决策，至少需要 1 条 confirmed 决策']
                }
              ]
            },
            {
              to: 'building',
              ok: false,
              gates: [
                { column: 'clarified', ok: true, evidence: ['没有未解决的待处理评论'], missing: [] },
                {
                  column: 'planned',
                  ok: false,
                  evidence: [],
                  missing: ['还没有方案决策，至少需要 1 条 confirmed 决策']
                },
                {
                  column: 'building',
                  ok: false,
                  evidence: [],
                  missing: ['还没有方案决策，至少需要 1 条 confirmed 决策']
                }
              ]
            }
          ]
        },
        /* G 结项提议卡：结项在会话里完成（不再有独立结项屏），四组候选可逐条改、确认后走 IPC 入库。
           三态各一条，用 `groups` 是否为空 + 有无 `error` 区分（见 ReqCloseoutCard 注释）：
             · 分析中 = 四组皆空、无 error
             · 有候选 = 四组填好
             · 降级手填 = 四组皆空、有 error（AI 没分析成功） */
        /* 1. 分析中：四组皆空、无 error → 转圈 + 「正在分析这张卡的留痕…」 */
        {
          kind: 'reqcloseout',
          id: 'reqcloseout_analyzing',
          cardId: 'card_req_scope',
          seq: 92,
          title: '导入面板的失败原因分三列显示',
          groups: { stable1: [], stable2: [], improve1: [], improve2: [] }
        },
        /* 2. 有候选：四组填好，可直接编辑 / 删除 / 添加。 */
        {
          kind: 'reqcloseout',
          id: 'reqcloseout_ready',
          cardId: 'card_req_scope',
          seq: 92,
          title: '导入面板的失败原因分三列显示',
          groups: {
            stable1: [
              '导入失败原因统一按「无法 + 动词」句式显示，不再出现「……不了」',
              '失败原因分三列：文件、行号、原因'
            ],
            stable2: [
              '列宽用 minmax(0, 1fr) 让长原因自动换行，不撑破表格',
              '口径对照表放在 shared，前后端同一份，不各写一套'
            ],
            improve1: ['先用对照表跑一遍历史 48 条失败样本，确认无回归再改主流程'],
            improve2: [
              '别在渲染层按错误码硬编码中文，两处各写一份迟早对不上',
              '别用固定高度承载多行原因，中文换行后会被裁掉'
            ]
          }
        },
        /* 3. 降级手填：AI 没分析成功，四组全空 + 顶部橙字提示。 */
        {
          kind: 'reqcloseout',
          id: 'reqcloseout_degraded',
          cardId: 'card_req_scope',
          seq: 92,
          title: '导入面板的失败原因分三列显示',
          groups: { stable1: [], stable2: [], improve1: [], improve2: [] },
          error: 'degraded'
        },
        /* H. 知识入库提议卡（#106）：验证它的确认卡底栏也要有「有疑问」。 */
        {
          kind: 'reqknowledge',
          id: 'reqknowledge_preview_1',
          title: '导入失败原因统一用「无法 + 动词」句式',
          body: '同一个失败在三个页面有四种说法，用户以为是四件不同的事。以后失败原因一句说清「无法做什么」，不再出现「……不了」。',
          tags: ['文案', '导入'],
          source: { kind: 'notes-implemented', pointer: 'notes/implemented/2026-12-30-failure-copy.md:12' }
        },
        /* I. 联网调研确认卡（#106）：验证它的确认卡底栏也要有「有疑问」。 */
        {
          kind: 'reqresearch',
          id: 'reqresearch_preview_1',
          query: 'Electron 里外部链接点击用 shell.openExternal 还是 <a target=_blank>？',
          found: '本地代码里已有 openExternal 的封装，但没有拦截 target=_blank 的统一入口。',
          gaps: ['主进程 side 的安全打开方式在最新 Electron 里有没有变化'],
          queries: ['electron shell.openExternal setWindowOpenHandler 2025'],
          maxRounds: 2
        }
      ],
      durationMs: 3100
    }
  ],
  sess_preview_2: [
    {
      role: 'user',
      text: '新工作区选择器里，起点那个字段要能选分支也能填 SHA。',
      attachments: []
    },
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '起点用一个输入框承载，下面按「本地分支 / 游离 HEAD / 远程分支」分组列候选。' },
        {
          kind: 'tool',
          id: 'tool_preview_2',
          name: 'grep',
          args: { pattern: 'cf.wtpick' },
          status: 'ok',
          summary: '12 处'
        },
        {
          kind: 'error',
          message: '这个目录不是 git 仓库，换一个仓库目录。'
        }
      ],
      durationMs: 9300
    }
  ],
  sess_preview_3: [
    { role: 'user', text: '任务跑完之后，运行历史能留多少条？', attachments: [] },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '有界环形，保留最近约 50 条。每条记触发时刻、结束时刻、结局（ok / error / skipped / aborted）、摘要和失败原因。'
        },
        {
          kind: 'compaction',
          summary: '更早的讨论已压缩',
          steps: 6,
          first: true
        },
        { kind: 'text', text: '所以界面上「运行历史」那一栏最多显示 50 条，超出后最早的会被挤掉。' }
      ],
      durationMs: 4100
    }
  ],
  sess_preview_4: [
    { role: 'user', text: '备份页那几张竖排卡片为什么要改成行结构？', attachments: [] },
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '竖排卡片是本仓已移除的写法，设置区一律用 `.cf-set` 的行结构，所以备份页也改成了行。' }
      ],
      durationMs: 2800
    }
  ],
  /* #154 群聊：团队群 `sess_preview_group` 的一次完整对话，三类发言都在：
     · 用户提问（右侧气泡）；
     · 群管理派活（`Deva` 自己的回复，没有 quiet 轮起点）；
     · 团队以自己身份直连群（发言档）：轮起点是一条 `quiet` 的成员通知（标题「<团队名>已完成：<任务>」），
       其后的回复以该标题开头 —— 渲染层 `reportOf` 据此画成团队自己的头像 + 名字（与真机同一判法，
       `main/services/group-stream.ts` 的 `from: 'team'`）；
     · 群管理汇总（交差回流）：同样先有 quiet 的成员通知，但回复不以标题开头 → 画成群管理（`summary: true`）。 */
  sess_preview_group: [
    { role: 'user', text: '两个团队各做一块，做完把结论汇总回群里。', attachments: [] },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '好，我把这两摊事分给两位团队：界面负责侧栏的群会话层级，后端负责建群与加入团队。各自在 dev 切出来的工作副本里做，交差后我把结论汇总回群。'
        }
      ],
      durationMs: 5200
    },
    { role: 'user', text: '界面已完成：侧栏群会话层级', attachments: [], notify: true, quiet: true },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '界面已完成：侧栏群会话层级\n\n群会话现在是父行：团队会话缩进挂在它下面，折叠后父行仍显示「2 个团队」与进行中的小点。侧栏只改了渲染层，没有动主进程。'
        }
      ],
      durationMs: 41000
    },
    { role: 'user', text: '后端已完成：建群与加入团队', attachments: [], notify: true, quiet: true },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '后端已完成：建群与加入团队\n\n加入团队时先校验再建：同一个名字重复点回原来那条（`already: true`），不会建出第二个工作副本；拉已有会话进群时它的历史原样保留，只把父会话指向群。'
        }
      ],
      durationMs: 38000
    },
    { role: 'user', text: '后端已完成：建群与加入团队', attachments: [], notify: true, quiet: true },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '两位都交差了，汇总一下：\n1. 界面：侧栏的群会话改成父行，团队会话挂在下面；\n2. 后端：加入团队走「先校验、再建工作副本」，重复点幂等。\n两边都在各自的工作副本里，互不影响；接下来各开一张合并卡，合进 dev 就行。'
        }
      ],
      durationMs: 6400
    },
    /* #154 极限：无空格长串（URL + 48 字符的连续串，无空白可断）——验单条消息不撑破群聊布局、不出横向滚动条。 */
    {
      role: 'user',
      text: '顺便看下这个：https://deva.example.com/knowledge/briefs/session-2026-12-23T13-41-07Z/group-layout-extremes-fixture-abcdef0123456789 以及这段没有空格的串 DevaGroupLayoutExtremesFixture0123456789abcdefghijk',
      attachments: []
    }
  ],
  /* #142 极限长文本样例：一条超长用户消息（中文 ≥60 字 + 一个不换行的长 URL），
     验聊天气泡 / 正文列在窄窗口下的折行与横向滚动（URL 不许撑破气泡）。 */
  sess_preview_longtitle: [
    {
      role: 'user',
      text: [
        '把导入面板的失败原因按密钥文件、会话文件与看板快照分成三列显示，同时把 32 条重复写了两遍文件名的提示语收成一句：',
        '对象列有名字时不再重复，对象列是破折号时补上主语，统一之后每一条失败原因都要能脱离对象列单独读懂。',
        '参考文档：https://deva.example.com/knowledge/briefs/session-2026-12-23T13-41-07Z/import-panel-failure-copy-unification-and-extremes-fixture-abcdef0123456789'
      ].join('\n'),
      attachments: []
    },
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'text',
          text: '收到。先把现有提示语按「密钥文件 / 会话文件 / 看板快照」三类归并，再统一成「无法 + 动词」的正式句式，最后补一条能 grep 的判据。'
        }
      ],
      durationMs: 3600
    }
  ],
  /* #170 交付卡「重新登记」演练场。一次 present_files 交付 4 个文件：
     1. 手机原型入口、没登记成功（inspect 没带 preview）→ 该行显示「重新登记」；
     2. PC 原型入口、没登记成功 → 同样显示「重新登记」（验 kind 按路径判定为 pc）；
     3. PC 原型入口、已登记（mock 的 `previews` 桩预置了登记）→ 原型行（「查看原型」+ 原型徽标），不出按钮；
     4. 普通文件 → 不出「重新登记」。
     inspect / thumbnail / previews.ensure 的假实现见 bridge.ts 的 `deliverables` 与 `previews`。 */
  sess_preview_deliver: [
    { role: 'user', text: '把两个原型和说明文档一起交付，看看交付卡上的原型入口长什么样。', attachments: [] },
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '已生成手机原型、PC 原型和说明文档，一起交付。' },
        {
          kind: 'tool',
          id: 'tool_preview_deliver',
          name: 'present_files',
          args: {
            paths: [
              'E:\\deva\\demo\\mobile-demo\\out\\mobile-preview\\index.html',
              'E:\\deva\\demo\\pc-demo\\out\\pc-preview\\index.html',
              'E:\\deva\\demo\\pc-registered\\out\\pc-preview\\index.html',
              'E:\\deva\\demo\\reports\\release-summary.md'
            ]
          },
          status: 'ok',
          summary: '4 个文件'
        }
      ],
      durationMs: 5200
    }
  ]
}

/** 定时任务。字段见 main/services/tasks-types.ts:64。 */
export const TASKS = [
  {
    id: 'task_preview_1',
    title: '每天整理一次记忆',
    prompt: '把今天新增的记忆归纳一遍，合并重复条目。',
    schedule: { kind: 'recurring', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
    auth: { personaId: 'general', modelRef: null },
    sessionId: 'sess_preview_3',
    status: 'active',
    createdAt: T0 - 86400000 * 6,
    updatedAt: T0 - 3600000 * 4,
    lastRunAt: T0 - 3600000 * 4,
    nextRunAt: T0 + 3600000 * 20,
    consecutiveErrors: 0,
    runs: [
      {
        firedAt: T0 - 3600000 * 4,
        finishedAt: T0 - 3600000 * 4 + 52000,
        status: 'ok',
        summary: '合并了 3 组重复条目，新增 1 条'
      },
      {
        firedAt: T0 - 86400000 * 1 - 3600000 * 4,
        finishedAt: T0 - 86400000 * 1 - 3600000 * 4 + 38000,
        status: 'skipped',
        summary: '没有新记忆，跳过'
      }
    ]
  },
  {
    id: 'task_preview_2',
    /* #142 极限长文本样例：任务标题 + 提示词各留一条超长（另外两条任务仍保持短文案作正常样例）。 */
    title:
      '每周检查一次依赖更新：把 apps/desktop 与根 workspace 下所有 package.json 里过期的直接依赖列出来，标出可升级到的主版本并给出升级风险评估，最后按建议升级、暂缓、需要先补测试三档排好优先级',
    prompt:
      '检查 package.json 里过期的依赖，列出可升级项；对每一项给出当前版本、可升到的主版本、升级风险（破坏性变更 / 需要同步改的调用点）与是否建议本轮升级，最后按「建议升级 / 暂缓 / 需要先补测试」三档分类整理成一张表',
    schedule: { kind: 'once', at: '2026-12-01T10:00', tz: 'Asia/Shanghai' },
    auth: { personaId: 'persona-back', modelRef: 'preview:deepseek-v4' },
    sessionId: 'sess_preview_3',
    status: 'paused',
    createdAt: T0 - 86400000 * 2,
    updatedAt: T0 - 3600000 * 9,
    lastRunAt: null,
    nextRunAt: T0 + 86400000 * 3,
    consecutiveErrors: 0,
    runs: []
  },
  /*
   * 绑定在 `sess_preview_1` 上的任务（会话头部「定时任务胶囊」`TaskBar` 的演示数据）。
   *
   * **为什么 `sessionId` 要是一个不在 `SESSIONS` 里的新 id**：`ownerSessionId` 与 `sessionId`
   * 是两件事 —— 后者是「任务在哪个对话里跑」，前者是「从哪个主对话的标题栏进入」。
   * `ChatFirstShell.tsx:348` 的 `taskOf` 判据是 `boundTasks.find(x => x.sessionId === 当前会话)`，
   * 若直接给上面那两条挂 `ownerSessionId: 'sess_preview_1'`，它们的 `sessionId` 是
   * `sess_preview_3` → 打开 sess_preview_3 会被当成「任务对话」（标题栏换形态、从列表里隐身）。
   * 独立的任务对话不进 `SESSIONS`，`Rail` 的列表也不会列出它，正好符合真机行为。
   * `ownerSessionId` 的字段说明见 `preload/index.ts:472`。 */
  {
    id: 'task_preview_owner_1',
    title: '每天扫一遍失败文案超 40 字的条目',
    prompt: '扫 i18n 里的失败原因文案，列出超过 40 字或用「……不了」句式的条目，按「无法 + 动词」给出改法。',
    schedule: { kind: 'recurring', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
    auth: { personaId: 'general', modelRef: 'preview:deepseek-v4' },
    sessionId: 'sess_preview_task_1',
    /* 运行方式「在会话中运行」：从 sess_preview_1 的头部闹钟进入（见 `services/tasks-types.ts`）。 */
    ownerSessionId: 'sess_preview_1',
    originSessionId: 'sess_preview_1',
    status: 'active',
    createdAt: T0 - 86400000 * 3,
    updatedAt: T0 - 3600000 * 6,
    lastRunAt: T0 - 86400000 * 1,
    nextRunAt: T0 + 3600000 * 3,
    consecutiveErrors: 0,
    runs: [
      {
        firedAt: T0 - 86400000 * 1,
        finishedAt: T0 - 86400000 * 1 + 41000,
        status: 'ok',
        summary: '列出 12 条超 40 字，已给出改法'
      }
    ]
  }
]

/** 工作区快照。形状见 shared/worktree-protocol.ts:221。 */
export const WORKTREE_SNAPSHOT = {
  items: [],
  unmanaged: [],
  storeUnreadable: false
}

/** 配置（`config.getSync()` / `config.get()` 的返回）。 */
export const CONFIG = {
  theme: 'dark' as const,
  locale: 'zh-CN' as const,
  closeToTray: true,
  /* #213 提示词扩展开关（`promptExtras`）：默认全关，设置页里打开才注入对应规范。
     两个键都要给：预览里漏一个，开关就永远读不到「开」的状态，验不出切换。 */
  promptExtras: {
    methodGranularity: false,
    observabilityTracing: false
  },
  /* 质量护栏（`antiHandroll`）**故意不写进这里**：真机「没配过」就是 `off` 档、审批方式回落 `assisted`，
     预览要演同一件事（设置页显示「关闭」并给出开启引导）。写进 `CONFIG` 反而会让 check-mock-extremes
     的键归类多出 `level` / `approval` 两个未分类键；用户在预览里改过之后照旧经 config.set 落 localStorage。 */
  layout: {
    sidebarWidth: 300,
    sidebarCollapsed: false,
    composerHeight: 80
  },
  models: {
    /* 已配置可用模型（让 `hasUsableModel()` 为真、`needModelSetup` 为假）：
       预览里不再出现「接入一个 AI 模型」引导卡，但卡片本身与演示数据原样保留。
       借用种子里的 `deepseek` 服务商（同名会被已保存配置覆盖，不会重复）。

       **模型总览的预览需要几家不同的服务商**（`cf.modelRoster`）：候选里要有正常的、
       有长名的、以及一个「没填密钥」的（它的模型列出来但不可选）。
       `preview` 就是种子会话引用的那家（`preview:deepseek-v4`），加上它后演示会话不再是失效态。 */
    providers: [
      {
        id: 'preview',
        name: 'DeepSeek',
        kind: 'official',
        purpose: 'llm',
        accent: '#4d6bfe',
        adapter: 'openai',
        apiHost: 'https://api.deepseek.com',
        docUrl: 'https://platform.deepseek.com/api_keys',
        enabled: true,
        models: [
          { id: 'deepseek-v4', name: 'DeepSeek V4', enabled: true },
          { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', enabled: true }
        ]
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        kind: 'official',
        purpose: 'llm',
        accent: '#c96442',
        adapter: 'anthropic',
        apiHost: 'https://api.anthropic.com',
        enabled: true,
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', enabled: true },
          { id: 'claude-haiku-4', name: 'Claude Haiku 4', enabled: true }
        ]
      },
      {
        /* 自建服务：模型名很长，专门验「省略号 + 悬停看全名」在 240px 列里不塌。 */
        id: 'qwen',
        name: '自建服务',
        kind: 'custom',
        purpose: 'llm',
        accent: '#8e4ec6',
        adapter: 'openai',
        apiHost: 'http://127.0.0.1:8080/v1',
        enabled: true,
        models: [
          {
            id: 'qwen3-coder-480b-a35b-instruct-2025-09',
            name: 'Qwen3-Coder-480B-A35B-Instruct-2025-09-Optimized',
            enabled: true
          }
        ]
      },
      {
        id: 'deepseek',
        name: 'DeepSeek（旧）',
        kind: 'official',
        purpose: 'llm',
        accent: '#4d6bfe',
        adapter: 'openai',
        apiHost: 'https://api.deepseek.com',
        docUrl: 'https://platform.deepseek.com/api_keys',
        enabled: true,
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true }]
      },
      {
        /* 没填密钥的服务商：候选里列出来但不可选，写明原因（不静默删掉）。 */
        id: 'google',
        name: 'Google',
        kind: 'official',
        purpose: 'llm',
        accent: '#2f6fdb',
        adapter: 'openai',
        apiHost: 'https://generativelanguage.googleapis.com',
        enabled: true,
        models: [{ id: 'gemini-2-5-pro', name: 'Gemini 2.5 Pro', enabled: true }]
      }
    ],
    /* 「最近使用的模型」= 新对话没选模型时的默认。种子给一个真实值：
       模型总览里 `model` 为空串的行（跟随默认）要能写出「实际使用 X」，否则那一格只有「跟随默认」四个字，
       看不出到底会用哪个。 */
    activeModelId: 'preview:deepseek-v4',
    activeEffort: 'default'
  }
}

/** 当前用户。字段按 `UserProfile`（main/services/profile.ts:14）：只有 avatar（JSON 串）与 avatarImage。 */
export const PROFILE = {
  avatar:
    '{"selections":{"head":"hm1-p-000004","body":"hm1-p-000028","bottom":"hm1-p-000037","item":"hm1-p-000062","glasses":"hm1-p-000058"},"colors":{"stroke":"000000","hair":"B0B0B0","skin":"FFE0BD","clothes":"2D2D2D","bottom":"000000"},"background":"0D8CE9"}',
  avatarImage: ''
}

/** 模型供应商（`provider.listModels` 的结果形状：{ models: [...] }）。 */
export const MODELS = {
  models: [
    { id: 'deepseek-v4', name: 'DeepSeek V4', providerId: 'preview' },
    { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', providerId: 'preview' }
  ]
}
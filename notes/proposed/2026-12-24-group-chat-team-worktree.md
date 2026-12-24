# 群聊 + 并行开发：以「项目群聊」为入口，加入团队即开工作区（worktree）

> 状态：方案待实施（用户已拍板 5 项关键取舍，见「已定」）。
> 定位一句话：用户只在**群聊**里说话；群聊管理把话分给不同**团队会话**；每个会话＝一个团队，各自绑一个 worktree（分支 + 目录）并行开发。worktree 是内部实现，用户不选目录、也看不到这个词。

## 已定（用户 2026-12-24 拍板）

1. **群聊承载形态**：复用「主会话 + 成员会话」——群 = 一条主会话（打 `group` 标记、`focusRoot` 为空，只引用一个 `baseRepo` 作分支起点）；群成员 = 各团队会话（成员子会话）。
2. **任务落点**：群分发出来的任务**直接进看板卡**；沿用既有 D4 口径（群聊分发先问用户 → 建草稿卡 → 用户确认成立，不静默建正式卡）。**判定线：只要这次会动代码 / 产出交付物，就必须在看板有记录（建卡）；纯聊天、问答、只读咨询这类简单事不建卡。**
3. **worktree 创建时机**：**加入团队即自动建**（从 `baseRepo` 的 HEAD 建分支 + 目录），用户零感知。
4. **删团队 / 删群时 worktree**：**保留**，另给删除入口（`worktree:remove` 默认保留分支），避免丢未合并改动。
5. **分发判定**：主智能体 LLM 默认判定（聊天 / 新建任务 / 追加 / 忽略），用户可 `@团队` 显式覆盖，判不准时问用户。

### 实施细节拍板（2026-12-24，接方案确认稿）

- **团队分支命名**：`team/<团队名 slug>`（撞名取 `precheck` 给的 `-2` 后缀，系统自动，用户不可见）。
- **群 `baseRepo` 默认值**：取当前会话 `focusRoot` / 当前项目所在 git 仓库根；取不到再让用户选仓库目录。
- **「转为团队群」**：被转的那条会话成为群管理（主会话）；**它原有的成员仍然归它自己，是会话内成员（各负责单一方向），不升级为群里的「团队」**——不像主会话的团队（那是被派单、带 worktree 的对象）。群里的团队另外加入（新建或选已有会话），带 worktree。会话内成员与团队在成员名单里用字段区分（如 `MemberRef.team?: boolean` 或 `kind`），群分发只派给团队、不派给会话内成员。空群（没有团队）发言提示「先加入团队」。
- **群不设最少团队数**：可以 1 个团队起步（不强制「至少两个」，不挡「先建一个试试」）；「＋加入团队」支持一次多选拉几个已有会话。

## 为什么这样做

- **用户当前痛点是效率**：worktree 并行开发主链路已落地（`main/services/worktree/` 18 文件，见 `notes/implemented/2026-11-18-worktree-parallel-spec.md`），但入口是「新建工作区」弹窗，把内部实现暴露给了用户；用户要的是「加入一个团队」这种目标导向的入口，而不是先理解 worktree。
- **「会话绑目录」今天已经存在**：`StoredSession.focusRoot`（主会话）与成员 `root`（`chat-members.ts` 的 `addMember` / `memberListing`）；worktree 关联靠 `focusRoot === worktree.path`（`worktree/brief.ts`）。缺的只是「群聊入口 + 分发 + 把每个团队会话落到独立 worktree」这一层，不重造底层。
- **对齐 DeepSeek SuperAgent 原型**（`deepseek-ai/dsh-superagent-prototype` docs/001-domain.md）：Source→Trigger→Eval→Ticket→Assignment→Executor Session(+目录)→Report→Channel。本方案只取其「一个执行会话一个工作目录、主会话评估分发、结果回源」的思想，**不引入它的 Eval/Mandate/Subscription/Policy 等独立实体**，全部映射到本仓已有机制。
- **与已否掉的「成员独立工作区」不是同一件事**：`notes/rejected/2026-12-10-member-worktree-dropped.md` 否的是「给现有成员模型加一层成员 × worktree 的可选绑定、当独立功能做」；本方案是把群聊/团队当主入口、入群即建 worktree 是主链路内在一步，分发才是核心。

## 概念映射（不新增 SuperAgent 实体）

| SuperAgent | 本仓对应 |
| --- | --- |
| Source | 群聊（团队群），引用 `baseRepo` 主检出；外部源（飞书/GitHub）本阶段不做 |
| Trigger | 群内一条用户消息（可 `@某团队`） |
| Thread | 团队会话（一条 `StoredSession`）及其围绕某任务的连续上下文 |
| Eval | 分发判定（群主会话主智能体一轮内判：聊天 / 新建 / 追加 / 忽略），不新增对象 |
| Ticket | 看板卡（用户已定：任务直接进看板卡） |
| Assignment | `member_send` 派给团队会话（正忙则插入当前轮末） |
| Executor Session | 团队会话（成员子会话）+ 它的 worktree |
| Report | 成员交差回传块 + W4 合并判断卡（`wakeForMerge`） |
| Channel | 回到群聊（团队以自己身份在群里回复） |
| Attention | 现有 attention 红点 / 合并判断卡 / ask_user / 待处理需求 |
| Policy | 权限模式 + 合并门（四项检查） |
| Subscription | 群成员关系（谁在群里 = 哪些团队） |

**关系**：`worktree : 会话 = 1:1`、`worktree : 任务 = 1:N`（worktree 是团队级长期资源，不按任务建删）。群（主会话）本身不绑目录。

## 群的两件事：开会讨论 + 分派任务

- **团队负责人 = 团队会话的主智能体（主负责人）**。它在群里以自己（团队）的身份发言，不只是交差回传；用户 @ 它就会答。群成员就是各团队的负责人。
- 群是**讨论/开会**的地方：用户 + 各团队负责人一起讨论方案（不同方向各说各的），最终定下来再分派任务。
  - 讨论中要让某个方向发言：用户 `@团队` 点名，或群管理按职责判断该叫谁；都没定/判不准就 `ask_user` 问用户。
  - 讨论的产出可以是：一条方案决策（看板决策）、一张需求卡、或「先不改」的结论。会动代码 / 产出交付物时仍按判定线建卡。
  - 讨论阶段**不派单、不改代码**；定下来之后才走派单（建卡 → 草稿 → 确认 → `member_send`）。
- **分派判定的分支扩为五选一**：① 聊天/问答 → 直接答；② **开会讨论 → 叫相关团队负责人发言，出结论再决定**；③ 新任务（动代码/产出交付物）→ 建卡 → 派；④ 追加到已有任务 → `member_send` 追加；⑤ 判不准 → `ask_user`。
- **团队怎么分**：名字 + 职责由用户在「加入团队」时填、之后可改（复用成员 `duty`）；可以按方向（前端 / 后端 / 架构）、按模块、按职能（测试 / 开发）皆可——**系统不预设固定分类、不强制几种**。群管理分发时按职责匹配。

## 主流程

1. 用户在群里说一句 → 群主会话（分发者）拿到这句话 + 成员名单（职责、目录、分支、忙闲）。
2. **分发判定**五选一：① 聊天/问答 → 直接答不派；② 开会讨论 → 叫相关团队负责人发言，出结论再决定（不派单）；③ 新建任务 → 按职责/空闲/用户点名选团队 → **建看板卡（只要会动代码 / 产出交付物就建卡，纯问答不建；沿 D4：先问用户 → 草稿 → 用户确认）** → `member_send` 派给该团队；④ 追加到已有任务 → 找该任务所属团队 → `member_send` 追加；⑤ 判不准 → `ask_user`。
3. 团队会话在自己的 worktree 里干活（现有 `runTurn`，工具跑在 `focusRoot` = worktree）。
4. 回报：团队交差 → 以自己身份在群里回复结论 → 若 worktree → 目标分支确有待合并改动，出 W4 合并判断卡。
5. 合并：用户点「合并」→ `wakeForMerge` 唤醒群主会话，由主智能体用 git 工具执行合并（主进程不自己跑 `git merge`，该约束不变）。
6. 收尾：合并后 worktree 默认保留，用户可在设置›工作区（`WorktreePane`）或提示入口删除。

**状态机**（复用 `MemberRunStatus`，不新造）：`idle` → `working` → `review`（交差待合并/验收）→ `blocked`（等用户/出错）。

**并发规则**：同一团队会话同时只做一件事（`busySessions`）；同一 worktree 只归一个会话用（`checkWorkspaceFree`）；不同团队各自阻塞在自己 worktree 并行；团队内多任务串行排队。

## 入口与界面形态（文字骨架）

- 列表里一条带「群」标记的会话项，头像用现有 `GroupFace`（有成员时自动堆叠）。
- 打开群聊：中列群消息流（用户 + 各团队以自己身份回复的结论）；头部群成员区（`MemberBar`），每个团队负责人头像旁显示目录标签 + 分支名（复用 `useWorktreeLabel`）。
- 开新群（两条路）：①「新建会话」菜单里选「团队群」→ 选一个项目/仓库作 `baseRepo`；② **已有会话在会话菜单里「转为团队群」** → 给该会话打 `group` 标记 + 选 `baseRepo`，历史与已有成员保留。不单独放一个显眼大按钮。
- **加入团队（两条路）**：① 新建角色 → 建成员会话 + 自动建 worktree；② **把已有会话拉进来当团队** → 该会话 `parentId` 设为群会话 id、群里加成员记录（`sessionId` 指向它）、按「入群即开工作区」给它建 worktree 并改挂 `focusRoot`/`root`；历史保留、会话 id 不变。改挂目录前要提示（它原来的工作目录会被换成新 worktree）。成员会话 id 不依赖 `mem_` 前缀（已 grep 确认无强依赖）。
- **加入团队**：点「＋ 加入团队」→ 选/建一个角色 → 系统自动 `worktree:create` 并从 `baseRepo` HEAD 建分支、绑定，全程不弹选目录。这就是「入群 = 加入团队 = 开新工作区」。
- 原「新建工作区」按钮：**隐藏**，建 worktree 收进「加入团队」动作内部；`NewWorktreePicker` 的选起点降级为系统默认；`WorktreePane` 保留在设置里作高级查看/删除。
- **用户进入单个团队会话单独聊**：**可以**。点团队头像进入该团队会话（成员会话本就可见可进），在这里发消息等于直接派给这个团队、不经过群分发判定；与群分发共用同一 `busySessions` 串行，不会并行两轮。单独聊里若会动代码，**同样要建/挂看板卡**（同一条判定线）。群里能看到该团队的进展与交差结论，不会因为进单聊就与群脱节。

## 复用与改动面

**直接复用（不动）**：`worktree/` 的 create / precheck / merge / merge-dryrun / set-target / remove / list / brief / pending / occupancy / store；`members` 全套（`addMember` / `member_send` / `member_stop` / `MemberRef` / 交差回传 / `report_merge_verdict` / `wakeForMerge`）；渲染层 `GroupFace` / `MemberBar` / `useWorktreeLabel` / `MergePanel` / `WorktreePane`。

**主进程改动（尽量小）**：`StoredSession` 加 `group?: boolean` + `baseRepo?: string`（持久化不变，仍是一会话一文件）；新增「入群即建 worktree」服务函数（`addMember` 路径或独立服务里调 `createWorktree`，**失败回滚成员创建**，不建出「没有目录的团队」）；分发判定用群主会话主智能体现有的管理者 prompt 扩写群语境。

**渲染层新增**：群会话列表呈现 + 群标记；「＋ 加入团队」入口 + 建 worktree 进度（复用 `worktree:progress`）；成员卡片显示目录/分支；隐藏 Composer「新工作区」按钮。

**手机端**：本阶段不做（不建群、不建 worktree）。

## 失效模式与边界

- 崩溃恢复：`worktree/create` 的意图记录 + 清理机制；群/团队会话落盘后重启，成员与 worktree 记录都在（`store.ts`）。
- worktree 创建失败：回滚成员创建，给「为团队准备工作副本失败」这类普通文案（不甩 worktree 术语），可重试。
- 合并冲突：沿用 merge 四项检查，不自动 abort/reset/stash/删分支；冲突时合并卡阻断并给涉及路径。
- 目录占用：`checkWorkspaceFree` 拦「另一棵树占用」；一团队一 worktree 天然不撞。
- 删团队/删群：worktree 默认保留（用户已定），另给删除入口。
- 分发误判：不确定时 `ask_user` 或草稿卡待确认；允许 `member_send` 重派纠正。
- 重复发言：分发在同一轮只调一次 `member_send`；重发同一句应判「追加」而非新建；重复点「加入团队」不建两个 worktree。
- 用户直接进团队会话说话与群分发并存：`resumeMemberTask` / `noteMemberDirectTask` 已处理，同一 `busySessions` 串行。

## 考虑过哪些替代方案（及否掉原因）

- **A2 新建独立「群」会话容器**（新 `GroupSession` 类型 + `TeamSessionRef[]`，与主会话/成员模型平行）：语义最干净，但新协议、新持久化、新分发、新交差、新 UI，几乎重写一套，且与现有 members/worktree 大量重复，违背复用优先。否。
- **任务落团队会话内轻量任务（架构推荐）**：用户选了「直接进看板卡」——跨团队留痕和追溯更重要，故任务落看板卡。否。
- **一个工单一个 worktree（照搬 SuperAgent）**：建 worktree 要 `git worktree add` + 装依赖，按任务建删成本极高、分支管理复杂；本仓 worktree 的既定语义是长期并行的第二棵树。否，改为一团队一 worktree。
- **只靠用户显式 `@团队` 分发**：可预测但用户负担大；改为 LLM 默认判定 + `@团队` 覆盖 + 判不准问。
- **删团队连带删 worktree**：易丢未合并改动；改为默认保留、另给删除入口。

## 后果

- 换来：入口从「新建工作区」变成「加入团队」，用户不见 worktree 术语；群聊成为并行开发的调度台，一团队一分支互不干扰；任务进看板卡后跨团队留痕可追溯。
- 牺牲：群主会话要承担分发判定（多一层 LLM 判断的成本与误判风险）；「成员」语义从「部下」升级为「团队负责人」，需要在文案与权限上理顺；看板卡数量会增加（每个群任务一张卡）。
- 债：`StoredSession` 新增 `group` / `baseRepo` 字段（协议字段无产出方不得留，实现时同批消费）；旧「新建工作区」入口隐藏后，`NewWorktreePicker` 的选起点逻辑要降级为系统默认，别留孤儿入口。

## 怎么验证

- 判据（实施时补 `.deva/qa/`）：正常（群发言 → 正确团队接单 → 看板卡建立 → 在其 worktree 干活 → 结论回群 → 合并卡 → 合并成功）、空（空群提示先加入团队）、长（超长任务描述/交差结论）、错（建 worktree 失败回滚可重试、合并冲突阻断给路径、非 git 项目建群提示）、重复（同一句重发不被当两个任务、重复点加入团队不建两个 worktree）、并发（两团队互不影响、同一团队派单串行、同一 worktree 不被两会话占用）。
- 反向验证：`--break` 注入「不自动建 worktree」「不回滚失败成员」「分发重复派发」等，须逐条真红。
- 真机：主进程有单实例锁时渲染层走 dev-mock 预览 + 无头 Chromium；主进程层用真实 `worktree/create` 源码 + 独立临时 `DEVA_HOME` 复现建/删/合并。

## 业界对照（2026-12-24 联网调研）

一手来源（官方文档 / GitHub API）摘要，翻旧笔记的更新点：
- **AutoGen 已归档**（`archived: true`，2026-11-12 最后推送），继任 Microsoft Agent Framework（Workflow 图 + `MagenticBuilder` manager_agent；`request_info` 可挂起等外部输入、`FileCheckpointStorage` 断点续跑；Swarm/SelectorGroupChat 仍在 roadmap）。
- **LangGraph 的 supervisor / swarm 包都已归档**；LangChain 新多 agent 指南改推 Subagents / Handoffs / Skills / **Router** / Custom workflow。
- **Claude Code 有正式 Agent Teams**：lead 会话委派、teammate 可自领共享任务清单、`SendMessage` + 邮箱文件、idle 通知；**teammate 不在 worktree 隔离**，只有 `--worktree` / 子代理 `isolation: worktree` / 后台 agent view 会话才各自进 worktree，并 `git worktree lock` 防清扫误删。
- **OpenClaw**（形态离我们最近）：多 agent 靠 bindings 路由或 `Team preset`（coordinator + researcher/writer/reviewer）；**托管 worktree 一任务一 checkout + 分支**，移除前先存快照、有活跃 run 永不删；群聊多 bot 只回被 @ 的那个；steering queue 默认在「步与步之间」读入，不打断正在跑的工具。
- 云任务侧：Codex 云一任务一容器、Jules/Devin 一任务一 VM、Copilot coding agent 一任务一分支一 PR、Conductor 一任务一 workspace（含独立 worktree + 分支 + 端口）。
- container-use 已归档；MetaGPT 近 11 个月无提交。

对照结论（对我们的取舍）：
1. **一任务一 worktree 是业界主流**（Claude Code / Cursor / Conductor / OpenClaw；容器派 Codex / Jules / Devin 同构）。本方案坚持「一团队一 worktree、任务 1:N」是成本取舍（用户已批），不冲突，但**补齐 two 项**：worktree 建后 `git worktree lock`、清理前先快照（防清扫误删）。
2. **并行写要串行或按文件分区**（4 个独立来源）：一团队一 worktree 已绕开共享目录并行写；但**多团队可能改到同一批文件**，分发建卡时可做一次「与在跑的团队路径重叠提示」。
3. **忙时新消息不打断工具，在两次工具调用之间读入**（OpenClaw steering / Claude Code 跨会话消息）：与我们的「正忙插入」一致，但落地点是「下一次工具调用前」而非整轮结束，实现时核对。
4. **回报语义**：等上级空下来再接、每条只投递一次、上级可沉默（NO_REPLY）、能熬过重启；崩溃只补「中断」通知不重放（OpenClaw announce）。可直接写成验收用例。
5. **状态位 + 只在需要时叫醒上级**（Devin Needs you / Claude Code Needs input / Codex Active-Done，3 个独立来源）：群/成员列表用状态位，而不是刷消息。
6. **判不准宁问人别猜**（Claude Code 重名先问、OpenClaw 匹配不到就不送、Jules 先出计划待批、Devin 有派发前确认开关，4 个来源）：支持我们的「判不准问用户 + 合并卡拍板」。
7. **没找到**把「多个 agent 放同一群、由群内管理者统一分发」当默认模型的产品（检索非穷尽）：最接近的是 Claude Code Agent Teams（1:1 邮箱非共享群、teammate 消息人看不到）、OpenClaw Team preset（人只和 coordinator 对话）、OpenClaw 多 bot 同群（显式 @ 路由）、Claude Tag（单 agent 入 Slack 频道）。我们要做的「自己会话拉成群」在这几家里都没现成形态，需自研部分分发判定的产品层。

### 相关先例：2026-11-29 用户提过的「仿五年规划流程做决策模块」

旧记忆（原 `p_7c27033b`，已进遗忘区 `a_56238b43`）：用户当时的意思是**方案制定**这一侧——类比五年规划 / 行业指导怎么定：**实地调研 → 会议提议 → 讨论 → 投票否决**，「我也是会议中的一员，每个成员调研提议，然后投票否决」，目标是让不懂行业的人也能靠这个模块产出可靠、可落地的方案。当时的判断是：真正起作用的不是「开会」这个形式，而是**否决权**和**实地调研**（在 AI 场景下调研 = 查资料 + 主动向用户提问 + 明说「这个我答不了」）；三个必要机制：① 允许说「我不懂」② 专门唱反调的角色 ③ 分阶段（调研 → 争论 → 收敛 → 试点 → 定稿），每步可退。

跟群聊的关系：这是「开会讨论」这一支（② 开会讨论）的加强版——团队负责人发言之外，可以引入**调研—提议—反驳—表决**的环节；决议之后的**派发到执行**见下节。

## 现实组织协作对照（2026-12-24 调研）

一手资料摘要（正文已读，出处见括号）：
- **团队拓扑**（teamtopologies.com / Fowler bliki）：四类团队 stream-aligned / enabling / complicated-subsystem / platform；三种交互模式 collaboration / X-as-a-Service / facilitation，且「关系会随目标变化」；原则含「消除团队依赖」。
- **康威定律**（Fowler）：按层（前端/后端/数据库）分团队 → 分层架构，每个需求都要跨层协作；按工序（分析/设计/编码/测试）分 → 大量交接。
- **Spotify 模型复盘**（Jeremiah Lee）：矩阵式双汇报导致「无人对交付负责」；教训「Autonomy requires alignment」「跨团队协作流程必须定义」。
- **Amazon two-pizza team**（AWS 官方）：单一主线程所有权；团队太忙拆而不扩；领导给「护栏（guardrails）」不给「关卡（tollgates）」。**DACI / DRI**（Atlassian、GitLab）：一个决定只有一个 Approver，DRI 按任务级指派、按维度可不同人；Contributors 有发言权无投票权。
- **Tech Lead 与 EM 分工**（GitLab Handbook）：Tech Lead 不是管理岗、绑定具体主题；职责含拆任务、跟踪进度、清阻塞。
- **Scrum**（Scrum Guide 2020）：PO 是一个人不是一个委员会；Sprint Backlog 的「怎么做」由开发者自行决定；同一产品多团队必须共用同一套 Definition of Done。
- **RFC / design doc**（Google，Malte Ubl）：达成共识 + 组织记忆；含 Context/Goals/Non-goals/Alternatives/APIs；可轻量评审或开会评审。
- **Amazon 六页纸 + 静读**、**Disagree and Commit**、**70% 信息就决策 + 可逆决定走轻量流程、真分歧立刻升级**（Bezos 股东信）。
- **Scrum of Scrums**（Scrum.org）：各团队派能干活的技术负责人同步依赖并就地重规划，明确反对变成向上汇报；**PI Planning**（SAFe）：识别依赖。
- **看板**（Kanban University）：WIP 上限造就拉式系统（pull）；卡片分「选项」与「承诺点」；每列写清进入条件；「Stop starting, start finishing」。
- **代码所有权 / 并行**（GitHub CODEOWNERS、merge queue、Fowler feature toggles）：路径所有权 + 合并串行化 + feature flag 藏中间态。
- **Slack 频道规范**（Slack 官方）：频道按项目/团队组织；结论用「Also send to #channel」回主频道；@ 只用于具体请求；用 emoji 当状态协议（👀 在看 / ✅ 通过 / ✋ 认领）。
- **Claude Tag**（Anthropic 公告）：一个频道一个共享的 @Claude，多人协作接续同一段对话；上下文按频道隔离；有审计与花费上限；可 DM。

对我们的启示（可采信的标了来源强度）：
1. 按**模块/价值流**分常设团队（stream-aligned），「方向（前端/后端/架构）」更像跨团队的职能社区（Chapter/Guild），而不是会话单元；按「测试部」这种工序切会带来大量 hand-off。（Fowler + teamtopologies）
2. 群管理 = **single-threaded leader + Approver**：给意图、定边界、拿决定、清阻塞；不写实现细节、不绕过团队主负责人指挥其成员、不代团队做 DoD 判定。（AWS 官方 + DACI + GitLab DRI）
3. **决策分档**：可逆且影响小（卡片怎么拆、谁认领）群管理/团队当场拍；不可逆（合并、接口变更、拆团、改 DoD）走决定卡给用户拍板。（Amazon 股东信 + DACI）
4. **群里开会三段**：提案（问题/目标/非目标/备选/接口）→ 挑战（有发言权无投票权）→ 结论（Approver 拍板后回主频道留档）。（Google design doc + Amazon 六页纸 + Slack 结论回频道）
5. **允许反对、决定后 commit、真分歧立刻升级给用户**（不能靠耗谁更有耐心）。（Amazon LP + 2016 信）
6. **协调会 = Scrum of Scrums**：各团队发言模板是「我要做什么 / 我需要谁给什么 / 我会挡谁」，产出是**依赖**，不是进度汇报。（Scrum.org + SAFe）
7. **派单用拉式（pull）**：群管理握优先级 + 每团队 WIP 上限；看板卡分「选项」与「已承诺（开始干）」；每列写清进入条件；「怎么做」由团队自己定。（Kanban 官方 + Scrum Guide）
8. **多团队并行三件套**：路径所有权（CODEOWNERS 式）+ 先契约后编码（design doc 的 APIs 段）+ 合并串行化（merge queue）+ 共用一套 DoD；未完成中间态用 feature flag 藏。（≥3 来源）
9. **群聊信息卫生照 Slack**：结论回主频道、@ 只用于具体请求、状态用短反应不刷屏；**上下文按会话作用域隔离**（不要把全部团队共享同一份记忆）。（Slack 官方 + Anthropic Claude Tag）

对现有方案的修正建议（按上面 2/3/4/7 条）：群里开会不必新造「会议实体」，落成**群内的一轮讨论 + 结论消息（可顶置）+ 决策/看板卡**即可；分发判定里「不可逆事项」与「可逆事项」走不同确认档（可逆：群管理直接派，记一笔；不可逆：出决定卡给用户）；「用户拍板合并卡」正好对应 Approver=用户。

## 已检查

已检查，`notes/proposed/` 与 `notes/implemented/` 无同主题旧 note；`notes/implemented/2026-11-18-worktree-parallel-spec.md`、`2026-11-23-worktree-root-custom.md` 讲的是 **git worktree 并行开发本身**（已落地、本方案复用其底层），与本文的「群聊/团队入口」不是同一件事；`notes/rejected/2026-12-10-member-worktree-dropped.md` 否的是「成员独立工作区」，本文已说明区别。

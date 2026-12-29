# 团队群聊界面功能缺口盘点（#154）

> 结论先行：原型已把「建群 → 拉团队 → 三类发言 → 侧栏分组」的主干走通；但群作为一个「工作台」还缺三块：**收拾群与团队的能力**（移除团队、解散群、群设置）、**状态可见性**（谁在忙、谁在等你、谁失败了）、**任务与进度的归属**（本群的任务在哪看）。另有 4 处已经确认的缺陷或不一致。

## 怎么查的

- 一手资料为主：各产品官方帮助中心 / 官方文档 / 官方仓库，读到正文才引用；只有搜索摘要、没读到正文的会标「仅摘要」。
- 查到了的：Slack、Microsoft Teams、Discord、Claude Code Agent Teams、Multica、OpenClaw、LangGraph、AutoGen Studio、CrewAI、OpenAI Codex、Devin、Cursor。
- **没查到**「人 + 多 agent 同群」界面文档的：AutoGPT（只查到平台层概念）、Manus（未见公开的多人会话界面说明）。OpenAI Codex / Devin / Cursor 是「任务列表 + 单个会话」范式，没有群聊界面，只借它们的状态与任务视图。
- 也读了仓内方案记录 `../notes/proposed/2026-12-24-group-chat-team-worktree.md`（已定：任务进看板卡、交差回群管理、删群保留团队会话与 worktree、worktree 保留并另给删除入口）。本文只补「界面缺什么」，不重新论证已定的事。
- 多 agent 通信开源方案的专项调研（AutoGen、Magentic-One、Microsoft Agent Framework、LangGraph、Agents SDK、Agno、AgentScope、CAMEL、MetaGPT、Letta、A2A，以及 GitHub 高星开源实现）见 [multi-agent-comm-patterns.md](multi-agent-comm-patterns.md)。
- 代码位置：`../apps/desktop/src/renderer/src/redesign/`（`GroupThread.tsx`、`GroupDialogs.tsx`、`ChatFirstShell.tsx`、`Rail.tsx`、`Conversation.tsx`、`MemberBar.tsx`、`Composer.tsx`）、`../apps/desktop/src/renderer/src/dev-mock/group-mock.ts`、`../apps/desktop/src/main/services/team-worktree.ts`、`../apps/desktop/src/main/services/chat.ts`。

## 一、业界范式速览

| 来源 | 和我们相关的范式 | 出处 |
| --- | --- | --- |
| Slack | 频道是长期容器；单条消息下用 **threads** 延伸讨论不刷屏；**Pins** 页签长期置顶；有 **Channel Managers**、可移除成员、可归档或删除频道；**Huddles** 在频道里一键开实时语音；未读与 @ 有角标 | [threads](https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions)、[Pins](https://slack.com/help/articles/360002063088-Understand-your-actions-in-Slack)、[Channel Managers](https://slack.com/help/articles/8328303095443-Understand-Channel-Managers-in-Slack)、[移除成员](https://slack.com/help/articles/201898668-Remove-someone-from-a-channel)、[归档/删除频道](https://slack.com/help/articles/213185307-Archive-or-delete-a-channel)、[Huddles](https://slack.com/help/articles/4402059015315-Use-huddles-in-Slack)、[通知](https://slack.com/help/articles/201355156-Configure-your-Slack-notifications) |
| Microsoft Teams | 团队 → 频道两层；频道帖（posts）可开**审核（moderation）**：谁可发帖、谁可回复；有公告帖 | [团队与频道概览](https://learn.microsoft.com/en-us/microsoftteams/teams-channels-overview)、[频道审核](https://support.microsoft.com/en-us/teams/teams-channels/change-moderator-roles-and-settings-in-a-channel-in-microsoft-teams)、[公告](https://support.microsoft.com/en-us/teams/education/announcements-and-tabs-in-microsoft-teams) |
| Discord | 服务器 → 频道 → 线程三层；角色权限决定谁能看/发/管 | [Threads FAQ](https://support.discord.com/hc/en-us/articles/4403205878423-Threads-FAQ)、[Forum Channels FAQ](https://support.discord.com/hc/en-us/articles/6208479917079-Forum-Channels-FAQ) |
| Claude Code Agent Teams | 主会话是 team lead，teammate 各自独立上下文；**agent 面板**逐行显示每个 teammate：在忙的保留自己一行，空闲行超过 3 个折叠、全部空闲 30 秒后隐藏但可再次唤醒；**共享任务列表**（pending / in progress / completed，可带依赖显示 blocked）；可直接给某个 teammate 发消息、`x` 停掉它；关停要 teammate 同意；leader 不可转让 | [agent teams](https://code.claude.com/docs/en/agent-teams)、[subagents 对照](https://code.claude.com/docs/en/sub-agents) |
| OpenClaw（群聊通道） | 群聊默认 **mention gating**：不 @ 不回复，未 @ 的消息只存作上下文；`/activation mention｜always` 可切群激活模式；同一条规则按 群 → 频道 分层 | [groups](https://docs.openclaw.ai/channels/groups) |
| Multica（squad） | **squad = 1 个 leader + 若干成员**；issue 分配给 squad 时先唤醒 leader，leader @ 成员派活，成员回来再唤醒 leader；每轮在 **activity timeline** 记一条评估；**@ 提及有触发预览**（发送前显示谁会启动）；运行中发话有四种投递（加入当前轮 / 本轮后 / 停掉重来 / 本次不启动）并显示「Waiting for … to read it → Read by …」；归档 squad 不可撤销，名下 issue 转给原 leader | [squads](https://www.multica.ai/docs/squads)、[@mention](https://www.multica.ai/docs/mentioning-agents)、[仓库](https://github.com/multica-ai/multica) |
| LangGraph | human-in-the-loop 的通用形态：执行在需要人决定处中断为 pending，等人处置后继续 | [interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts) |
| AutoGen Studio | 低代码把 agent 组合成 group chat / sequential 工作流，在单个聊天界面里跑；没有频道、成员管理这一层 | [用法](https://microsoft.github.io/autogen/0.2/docs/autogen-studio/usage/)、[介绍](https://www.microsoft.com/en-us/research/blog/introducing-autogen-studio-a-low-code-interface-for-building-multi-agent-workflows/) |
| CrewAI | 框架层把 Crew 定义为「一组协作的 agent + 任务」；官方没有多 agent 群聊界面，社区在找 UI | [Crews](https://docs.crewai.com/v1.15.45/en/concepts/crews) |
| OpenAI Codex / Devin / Cursor | 「任务列表 + 某个任务一个会话」的范式；Cursor 的 background agents 界面说明只读到二手文章 | [Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)、[Devin session tools](https://docs.devin.ai/work-with-devin/devin-session-tools)、[Cursor 云代理（二手）](https://www.simular.ai/articles/cursor-background-agents) |

## 二、现有原型已有什么

| 范围 | 已实现 |
| --- | --- |
| 建群 / 转群 | ＋菜单「团队群」→ 选仓库 + 选群管理角色；会话右键「转为团队群」→ 新建群，原会话作第一个团队 |
| 加入团队 | 输入框左下角「＋ 加入团队」：新建团队（名 ≤16 字、职责）或拉已有会话（多选，默认取标题可改）；重名、已加入都有提示；入群自动建 worktree（分支 `team/<slug>`） |
| 群头部 | 「群管理」身份（点开角色资料）；团队胶囊（层叠头像 + 计数，下拉：头像 / 名字 / 分支 / 工作中或空闲 / 进单聊 / 改名） |
| 侧栏 | 群父行（叠头像、「群」标、「N 个团队，M 个在忙」）+ 团队缩进子行 + 折叠；折叠后摘要仍在 |
| 对话流 | 三类发言（用户气泡 / 团队发言带「团队」标 / 群管理汇总带「汇总」标）；对话末尾的等待区（`MemberAsks`）；空群提示；@ 联想里出现团队成员；群管理汇总与子智能体进度提示 |
| 其它 | 群标记、会话红点、搜索与筛选（沿用会话列表）、按轮选择、引用等通用能力 |

## 三、现有原型的缺陷与不一致

| # | 现象 | 定位 | 性质 |
| --- | --- | --- | --- |
| X1 | 把一个「自带成员」的会话拉进群后，这条会话本身变成成员会话视图：头部换成员日志头、它自己的成员看不到、群头部团队条也不出 | `ChatFirstShell.tsx` 的 `memberOf` 只按「当前会话 id 是否出现在某个上级的 members 里」判定；`currentMembers` 在 `memberOf` 非空时返回空数组；`Conversation.tsx` 的 `isGroup` 又带 `!memberOf` | 逻辑缺陷（用户已报） |
| X2 | 「移除团队」没有入口，预览的 mock 也没实现 | `GroupTeamBar` 只有改名与进单聊；`dev-mock/group-mock.ts` 没有移除团队的函数 | 功能缺失（用户已报）。主进程 `chat:remove-member` 已有（标 removed、中止任务、保留会话），可复用；但只标记不清关联会让这条会话仍被当成成员会话（与 X1 叠加） |
| X3 | 群解散没有入口 | 群行右键只有 重命名 / 多选 / 归档 / 删除对话；主进程 `chat.ts` 的 `deleteSessionAll` 已按拍板实现「删群只摘掉团队会话、保留会话与 worktree」，但界面既没有叫「解散」的入口，删除确认也没说明团队会保留 | 界面缺失（用户已报） |
| X4 | 团队胶囊没有「等你处理」提示，普通会话的成员胶囊有 | `MemberBar` 收 `waiting`，`GroupTeamBar` 不收；对话末尾等待区在群里照常出现 | 不一致 |
| X5 | 团队改名预览能改、真机不能 | 主进程还没有 `chat:rename-team`（代码注释与文案 `renameUnsupported` 已写明） | 接口未接 |
| X6 | `MemberRef.team` 未在 preload 类型里声明 | `GroupThread.tsx` 用结构断言读 | 类型债 |

## 四、缺口清单

说明：优先级 P0 = 本期就补（属半成品或坏掉）；P1 = 下一轮补（明显缺口、能落地）；P2 = 以后再说；「不做」另列在第五节。每条都写出处，没有外部出处的标「我的建议（无外部出处）」。

### P0（本期就补）

| 编号 | 功能 | 出处 | 现已有什么 | 缺什么 | 建议做不做 |
| --- | --- | --- | --- | --- | --- |
| P0-1 | 修好：被拉进群当团队的会话显示为团队会话而不是成员会话 | 我的建议（无外部出处，仓内一致性） | 见 X1 | 判定要看「成员 ref 的 team 标记」而不是只看「是否出现在某上级的 members 里」；它自己若是群，头部与团队条照样出 | **做**，本期修；同时把 `MemberRef.team` 补进 preload 类型（X6） |
| P0-2 | 移除团队（把某个团队移出群） | [Slack 移除成员](https://slack.com/help/articles/201898668-Remove-someone-from-a-channel)、[Claude Code 关停 teammate 要它同意](https://code.claude.com/docs/en/agent-teams) | 团队胶囊下拉只有改名与进单聊；`chat:remove-member` 已有 | 团队胶囊下拉每行加「移除」；确认框写明「正在工作时当前任务会中止；会话、分支与工作副本都保留」；移除后这条会话回侧栏列表当普通会话（清掉归属）；mock 补一份 | **做**，本期 P0 |
| P0-3 | 解散团队群 | [Slack 归档/删除频道](https://slack.com/help/articles/213185307-Archive-or-delete-a-channel)、[Multica 归档 squad 不可撤销、名下工作转给原 leader](https://www.multica.ai/docs/squads) | 主进程删群已按「只摘掉团队会话、保留会话与 worktree」实现；界面只有「删除对话」 | 群行右键加「解散团队群」（危险色）；确认框写清结果：N 个团队脱离群回到列表、各自的分支与工作副本保留；mock 补一份 | **做**，本期 P0（复用现有删除接口，不新开 IPC） |
| P0-4 | 「等你处理」提示上团队胶囊与侧栏团队行 | [Claude Code agent 面板的逐行状态](https://code.claude.com/docs/en/agent-teams)、[Multica 运行状态](https://www.multica.ai/docs/squads) | 对话末尾等待区已有；普通会话的成员胶囊有 `waiting` | 团队胶囊（`GroupTeamBar`）与侧栏团队行加「等你处理」标记，点开直达那条团队的待确认卡 | **做**，本期 P0（与普通会话对齐） |
| P0-5 | 群里能直接停掉 / 重试某个团队 | [Claude Code：选中 teammate 按 `x` 停掉](https://code.claude.com/docs/en/agent-teams)、[Multica：Stop and start over](https://www.multica.ai/docs/mentioning-agents) | 要进该团队单聊才能按停止；无重试入口 | 团队胶囊下拉里按状态给「停止」（在忙）或「重试」（失败）；顺带把改名真机接通（需主进程补 `chat:rename-team`） | **做**，本期 P0 先做停止，重试与改名接着做 |

### P1（下一轮补）

| 编号 | 功能 | 出处 | 现已有什么 | 缺什么 | 建议做不做 |
| --- | --- | --- | --- | --- | --- |
| P1-1 | 群设置 | [Slack Channel Managers](https://slack.com/help/articles/8328303095443-Understand-Channel-Managers-in-Slack)、[Teams 管理频道](https://support.microsoft.com/en-us/teams/teams-channels/change-moderator-roles-and-settings-in-a-channel-in-microsoft-teams)、[Multica squad 详情页](https://www.multica.ai/docs/squads) | 建群时选仓库与群管理角色，之后没地方改 | 群设置弹层：群名、群管理角色、仓库、团队清单（含移除）、解散；群行右键只留一个「群设置」 | **做**，P1；把 P0-3 的解散入口收进来 |
| P1-2 | 发送前的「谁会响应」提示 | [Multica @ 提及的触发预览](https://www.multica.ai/docs/mentioning-agents) | @ 联想里团队与角色混在一起，看不出 @ 谁会唤醒谁 | 输入框上方一行：将唤醒谁、各自由何而来（直接 @ / 群管理分发）、谁不可用（不在忙但无工作副本等） | **做**，P1 |
| P1-3 | 运行中发话的投递语义与回执 | [Multica 四种投递选项与已读回执](https://www.multica.ai/docs/mentioning-agents)、[OpenClaw mention gating 与 /activation](https://docs.openclaw.ai/channels/groups) | 运行中发话只能盲发，不知道是排队还是插话 | 先做「已收到 / 排队中 / 已读」回执标签；投递选项（加入当前轮 / 本轮后 / 停掉重来 / 本次不启动）看主进程能力再补 | **做**，P1 做回执，选项 P1 可选 |
| P1-4 | 本群任务进度入口 | [Claude Code 共享任务列表：pending / in progress / completed / blocked](https://code.claude.com/docs/en/agent-teams) | 看板里有卡，群里看不到本群在办几件事 | 群头部一行摘要或群行副标题里的「在办 n / 待验 n / 完成 n」，点开跳到按本群过滤的看板 | **做**，P1（数据源用看板卡现有字段，不另建任务实体） |
| P1-5 | 团队失败 / 卡住的显式状态 | [Claude Code teammate 状态行](https://code.claude.com/docs/en/agent-teams)、[Multica 自动恢复的停止与提示](https://www.multica.ai/docs/squads) | 只有「工作中 / 空闲」两态 | 状态补到四态：工作中 / 空闲 / 等你处理 / 失败或受阻，失败在团队胶囊与侧栏行上可见 | **做**，P1 |
| P1-6 | 清理工作副本 | 仓内已定（`../notes/proposed/2026-12-24-group-chat-team-worktree.md`：worktree 保留，另给删除入口） | 没有入口 | 移除团队、解散群之后，在这条会话或群设置里给「清理工作副本」入口（默认保留分支） | **做**，P1 |
| P1-7 | 团队列表排序：在忙与等你处理的排前 | [Claude Code：在忙的保留自己一行、只折叠空闲](https://code.claude.com/docs/en/agent-teams) | 团队胶囊与侧栏按加入先后 | 在忙 / 等你处理置顶，其余按加入顺序 | **做**，P1 |

### P2（以后再说）

| 编号 | 功能 | 出处 | 现已有什么 | 缺什么 | 建议做不做 |
| --- | --- | --- | --- | --- | --- |
| P2-1 | 置顶 / 公告 | [Slack Pins](https://slack.com/help/articles/360002063088-Understand-your-actions-in-Slack)、[Teams 公告](https://support.microsoft.com/en-us/teams/education/announcements-and-tabs-in-microsoft-teams) | 群管理汇总带「汇总」标 | 把一条结论钉在群头部常显 | 以后 P2 |
| P2-2 | 对某条发言开线程追问 | [Slack threads](https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions)、[Discord Threads FAQ](https://support.discord.com/hc/en-us/articles/4403205878423-Threads-FAQ)、[Teams 频道审核](https://learn.microsoft.com/en-us/microsoftteams/teams-channels-overview) | 只有整轮对话，无单条线程 | 对着某条团队汇报追问、回复收在下面 | 以后 P2 |
| P2-3 | 群级时间线 / 活动记录 | [Multica squad activity timeline](https://www.multica.ai/docs/squads) | 只有聊天记录 | 群管理每次派发、评估、结论的流水（可见它真的评估过） | 以后 P2 |
| P2-4 | 首次进群的引导与模板 | 我的建议（无外部出处） | 仅有空群一行提示 | 建群后引导：先拉谁、第一句话怎么说、示例任务 | 以后 P2 |
| P2-5 | 群内搜索与按群、按团队筛选 | 我的建议（无外部出处） | 侧栏搜索沿用会话列表 | 在群内搜发言人、搜团队 | 以后 P2 |

## 五、不做的边界

| 不做 | 为什么 |
| --- | --- |
| 频道内实时语音 / Huddle（Slack Huddles） | 我们的交互是「打字指挥团队」，音视频是另一套实时通道与设备权限问题，产品定位里没有它 |
| 多真人成员的权限体系（Slack Channel Managers、Discord 角色权限、OpenClaw allowlist） | Deva 是单用户桌面应用，群里只有用户与 AI；权限只到本机文件这一层，没有「他人可管」的对象 |
| 服务器 → 频道 → 线程的多级结构（Discord） | 我们只有「群 → 团队」两层，团队本身就是会话，再加一层会让「团队 = 会话 + 工作副本」的一一对应消失 |
| 群管理转让的完整审批流（Multica 改 leader 的流转） | 只在群设置里换群管理角色即可，不另造转让确认与交接单 |
| 独立的「会议」实体 | 仓内方案已定：群内讨论就落成「一轮对话 + 结论 + 卡」，不新造实体 |

## 六、给用户拍板的清单

**本期（P0）**
1. 修好团队会话被当成成员会话的问题（P0-1）
2. 移除团队（P0-2）
3. 解散团队群（P0-3）
4. 「等你处理」上团队胶囊与侧栏团队行（P0-4）
5. 群里直接停掉团队（P0-5）

**下一轮（P1）**
6. 群设置弹层（P1-1）
7. 发送前「谁会响应」提示（P1-2）
8. 运行中发话的回执（P1-3）
9. 本群任务进度入口（P1-4）
10. 失败 / 受阻状态（P1-5）
11. 清理工作副本入口（P1-6）
12. 团队列表按忙碌排序（P1-7）

**以后（P2）**：置顶 / 公告、单条线程追问、群级时间线、首次引导、群内搜索。

## 七、待确认（会影响做法，需拍板或他侧配合）

- 解散群是否就等同现在的「删除对话」（主进程已按解散语义实现），只需改入口名称与确认文案？建议是，不新开 IPC。
- 移除团队后，那条会话是回侧栏列表当普通会话（清掉归属），还是保留在群里但标已移除？建议前者（与「解散」一致，都是脱离群）。
- 团队改名要主进程补 `chat:rename-team`；移除团队复用 `chat:remove-member`，并要它同时清掉归属；这两项属主进程侧，需另派。
- `MemberRef.team` 补进 preload 类型声明（preload 侧）。

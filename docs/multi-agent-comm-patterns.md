# 多 agent 通信：开源方案与业界做法专项调研

> 配合 `group-chat-ui-gap.md`（#154 群聊界面缺口盘点）一起看。这份专补「多 agent 之间怎么通信、谁跟谁说话、怎么收口」这一块，并纳入 GitHub 上真正的高星开源实现。
> 约定：「读到了正文」= 抓过官方文档 / README 正文；「只看到简介」= 只有搜索摘要或仓库列表里的描述。凡「对我的判断」都标明是我的建议，不是原文结论。

## 一、开源框架与业界方案总表

| 项目 / 来源 | 通信模型 | 派活与回合 | 状态与任务 | 对 #154 的启示 | 出处 |
| --- | --- | --- | --- | --- | --- |
| AutoGen（Microsoft） | 群聊里每条发言**广播给其他全部成员**；`SelectorGroupChat` 用模型从共享上下文里选下一位发言者，可选禁止同一人连说 | 先 `run(task)`，再由 selector 选人、广播、检查终止条件、循环；支持自定义 `selector_func` / `candidate_func` 覆盖选人 | 终止靠 `TextMentionTermination` 等条件组合，官方示例配 `MaxMessageTermination(25)` 防死循环；`reset()` 清上下文 | 终止要硬上限（防两个团队互相踢皮球）；选发言者要可被显式覆盖 | [Selectors](https://microsoft.github.io/autogen/stable//user-guide/agentchat-user-guide/selector-group-chat.html)、[Magentic-One](https://microsoft.github.io/autogen/stable//user-guide/agentchat-user-guide/magentic-one.html) |
| Magentic-One | 一个 Orchestrator 指挥若干专家 agent（WebSurfer、FileSurfer、Coder、ComputerTerminal） | Orchestrator 先写 **Task Ledger**（事实、猜测、计划），每步写 **Progress Ledger** 自评进度、判断是否完成；发现无进展若干步就重写计划 | 两层账本即状态；提供 `approval_func` 在执行代码前等人批准 | 「谁做到了哪一步」用账本写清楚，而不是靠翻聊天；进度自评→停滞→改计划，可直接借来写群管理的派发规则 | [Magentic-One](https://microsoft.github.io/autogen/stable//user-guide/agentchat-user-guide/magentic-one.html)、[论文](https://arxiv.org/abs/2411.04468) |
| Microsoft Agent Framework（Group Chat 编排） | 星型拓扑：中间是 orchestrator，其余 agent 是参与者；**所有 agent 看得到完整对话历史**（每轮前把历史同步进各自会话，答完再广播） | 选下一位发言者：轮转 / 提示词选择 / 自定义逻辑；另有 sequential、concurrent、handoff、magentic 四种编排 | 终止条件可写代码硬停（示例：assistant 消息达到 N 条）；支持 checkpoint 恢复；HITL 靠需批准的工具调用暂停 | 「群管理在中间、团队在四周」正是我们的结构；「硬性最大轮数与软性自行判断重启」两层终止可直接借 | [Group Chat](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/group-chat)、[总览](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/) |
| LangGraph / LangChain multi-agent | 五种模式：subagents（主 agent 把子 agent 当工具，全部路由过主干）、handoffs（用工具调用把控制权交出去，每个 agent 能直接回用户）、skills、router、custom workflow | 按场景选：要并行、要隔离选 subagents/router；要多跳与直接对话选 handoffs | 官方给了各模式在单次、重复、多领域三类任务上的模型调用次数与 token 对比（并行模式省 token，handoffs 串行且贵） | 「群管理当主干」对应 subagents 模式；「@团队 直接对话」对应 handoffs。我们两种并存，要在界面说清一句话走的是哪条 | [选择模式](https://docs.langchain.com/oss/python/langchain/multi-agent) |
| OpenAI Agents SDK | handoff 就是工具：`transfer_to_<agent>`，模型调工具完成移交 | 移交时下一个 agent 默认看到全部对话历史，可用 `input_filter` 裁剪，`on_handoff` 回调；`is_enabled` 运行时开关 | handoff 只在一次 run 内；`on_handoff` 里可写日志与校验 | 移交时「对方看到什么」要能裁剪——对应我们团队会话只收任务与上下文、不吃群里的全部闲聊 | [Handoffs](https://openai.github.io/openai-agents-python/handoffs/) |
| Agno Teams | Team 有 leader，成员可嵌套子队；四种模式：**coordinate**（默认，领导分派并汇总）、**route**（给最合适的一个）、**broadcast**（同一任务发全员再汇总）、**tasks**（跑任务清单直到目标达成） | 模式决定分派路径，不改成员配置 | 「tasks」模式按任务清单循环；成员结果与指标和 leader 分开保留 | `coordinate` ≈ 我们群管理的默认分发；`route` ≈ @团队；`tasks` ≈ 看板卡。三种别混成一个黑盒 | [Teams](https://docs.agno.com/teams/overview) |
| AgentScope | `MsgHub`：上下文管理器里任一参与者发言会**广播**给所有参与者（对方 `observe` 收到）；`sequential_pipeline` / `fanout_pipeline` | 可在 hub 里动态 `add` / `delete` 参与者，**新加入者收不到此前的消息** | 发言是流式消息（同一消息 id 多处增量） | 「新加入者收不到之前的消息」这条对后入群的团队是个明确选择，我们目前也是独立的团队会话收不到，要保持一致 | [Pipeline](https://doc.agentscope.io/tutorial/task_pipeline.html) |
| CAMEL（Workforce） | Workforce 负责编排：一个 task agent 拆任务、一个 coordinator 分给 worker，worker 可是单 agent 或角色扮演双人组 | 任务先分解→分配→**并行执行**→结果存为依赖→再解下一批；失败走恢复（重试 / 重规划 / 再分解） | 任务有依赖关系与 `TaskResult`、失败恢复决策；HITL 给 agent 挂 `HumanToolkit` 工具，需要时直接问人 | 「失败不是重跑一遍，而是三种恢复」可借来写群管理遇到团队失败时怎么做 | [Workforce](https://docs.camel-ai.org/key_modules/workforce) |
| MetaGPT | 用 SOP 把角色串起来（`Code = SOP(Team)`），角色按流程交接产物；论文里是共享消息池 + 按角色订阅；README 里现在主打 MGX 产品 | 流程由 SOP 决定，不是自由群聊 | 产物即状态（需求、设计、代码等文档） | 角色按 SOP 交接、产物留档，和我们的「团队交差要有产物（卡 / note / 提交）」一致 | [README](https://github.com/geekan/MetaGPT)、[论文](https://arxiv.org/html/2308.00352v7) |
| Letta | 多个 agent 共享一份 **Git 仓库形式的共享记忆**（挂载到各自工作目录旁），agent 用普通文件与 git 工具读写，自己 commit，别的 agent pull | 无群聊回合概念，靠共享文件协作 | 共享记忆可 attach / detach / sync，更新后其他 agent 拉取可见 | 共享知识用 Git 仓库承载最适合我们（和 worktree 天然合拍）；但「同步不是即时的」，通知还是要靠消息 | [Shared memory](https://docs.letta.com/concepts/shared-memory/) |
| A2A 协议 | 面向**跨厂商 agent**：Agent Card 描述能力，Message 通信，Task 带状态生命周期，Artifact 是产物；`contextId` 把相关任务与消息分组 | 客户端发消息（Send Message / Send Streaming Message），可 Get Task、List Tasks、**Cancel Task**；任务处于非终态时仍可继续收消息做多轮 | 任务是异步的，靠轮询 / 流式 / 推送通知拿更新；取消不保证成功（可能已完成） | 概念可对齐（任务有生命周期、上下文 id 分组、可取消）；但我们不需要跨厂商互操作，不必引入协议 | [规范](https://a2a-protocol.org/latest/specification/) |
| Anthropic「多 agent 研究系统」 | 主管带几个子代理并行（orchestrator-worker），子代理各带独立上下文，只把结果回给主管 | 主管拆任务并把「目标、输出格式、可用工具、边界」说清楚，否则子代理重复劳动或留缺口；同步等待是瓶颈（主管不能中途改指令、子代理彼此不通气） | 多 agent 耗 token 约为对话的 15 倍（单 agent 约 4 倍）；建议子代理把产出**写进文件系统只回链接**，别让主管当传声筒；编码任务可并行度低于研究类；一期范围别太大 | 「子代理产物落文件、只回链接」正是我们 worktree + 看板卡的做法，应继续坚持；提醒我们多团队并行的 token 成本与「同步等一个团队阻塞全局」的风险 | [文章](https://www.anthropic.com/research/multi-agent-research-system) |
| Cognition「Don't Build Multi-Agents」 | 反对并行写入的「多 agent 群聊」：决策分散且上下文共享不足会互相冲突 | 主张单线程线性 agent，上下文满了靠压缩模型 | 两条原则：共享上下文与**完整轨迹**；每个动作都隐含决定 | 我们的并行靠**各自的 worktree（不同分支）**隔离写入，再用合并串行化解决它的冲突点；但同一文件同时被两团队改仍会冲突 | [文章](https://cognition.com/blog/dont-build-multi-agents) |
| Cognition「Multi-Agents: What's Actually Working」（2026-04） | 结论：**写入保持单线程**、其他 agent 只贡献「智力」最稳；「一个写手 + 若干审查/顾问」明显比「博学的 swarm」实用；管理者→子代理→管理者综合的 map-reduce-and-manage 是可行形状 | 干净上下文的审查者更会挑错；管理者应拆范围而不是写指令；跨 agent 主动回报不会天然发生，要专门设计 | 未结构化的 swarm（任意网络 agent 互相协商）被判断为「多半是干扰」 | 我们的「团队交差必须回流群管理」不是多余礼仪，而是它说的「跨 agent 回报得靠设计」；另外「谁写了谁不签收」→ 独立的验收环节值得保留 | [文章](https://cognition.com/blog/multi-agents-working) |
| OpenClaw（群聊通道） | 群默认 **@ 才回应**（mention gating）：没被 @ 的消息只当上下文；可 `/activation mention｜always` 切群激活；注释里还带 allowlist 与「哪些规则只对新建回合生效」 | 谁说、谁能触发由 allowlist 与 @ 决定 | 回复对全房间可见（可改成必须调工具才发出） | 「@ 才唤醒、没 @ 只读」这条我们应写明：群管理在群里对用户说话要不要 @；@team 已确定是覆盖分发 | [Groups](https://docs.openclaw.ai/channels/groups) |

## 二、GitHub 高星开源项目（star 数为 2026-12-28 搜索所得）

> 说明：以下每条都读过 README 正文（除标注「只看到简介」者）；「形态」「界面里看得到的功能」来自 README 自述，未逐项在软件里核对。

### 2.1 直接是「多 agent 群聊 / 团队工作台」界面的

| 仓库（star） | 形态 | 界面里看得到的功能（README 自述） | 对 #154 可借的做法 |
| --- | --- | --- | --- |
| [rowboatlabs/rowboat](https://github.com/rowboatlabs/rowboat)（18.4k） | 频道式空间（Space）：人 + agent 同群，agent 可被 @、互相转手、共用白板/文档/任务列表；支持 MCP 接入外部 agent | 消息反应回执：👀（已接、在做）/ ✅（完成）/ ❗（要你决定，转到私聊不刷群）；「正在工作」的实时提示；agent 新建要先经你批准（Allow once / Deny）；每个 agent 以「某人（via 某某）」署名发言；隐私规则明示「只读任务需要的、只答被问的」 | **反应回执三态**（接单 / 完成 / 要你拍板）最值得抄；agent 自建新 agent 要审批卡；署名归属 |
| [iOfficeAI/AionUi](https://github.com/iOfficeAI/AionUi)（35.1k） | 桌面 cowork 应用；Team Mode：Leader 拆分任务给 Teammate 并行，经内置 Team MCP Server 通信 | Leader 分派/跟踪/汇总；**异步邮箱 + 共享任务板**；每个 agent 独立权限确认弹窗，侧栏有**待审批角标**；运行中可增减 Teammate；「沉默的 agent 自动升级为失败，可一键移除」 | 「待审批角标」；「沉默即失败、可一键移除」这条状态规则 |
| [Yeachan-Heo/oh-my-claudecode](https://github.com/Yeachan-Heo/oh-my-claudecode)（41.5k） | Claude Code 插件 / CLI：Team 是分阶段流水线（计划→PRD→执行→验证→修复循环）；tmux 窗格当 worker；可选 worktree 模式 | HUD 状态栏显示编排进度；worker 按需启动、完工即退；reviewer 角色产出**结构化结论文件**供 leader 决策；会话回放与摘要 | 「审查结论写成结构化文件由 leader 吃」；「阶段流水线 + 验证/修复循环」可做群管理默认模板 |
| [OrchestratorInc/agent-orchestrator](https://github.com/OrchestratorInc/agent-orchestrator)（16.2k） | 本地桌面看板，每个任务一个 agent + 分支 + worktree；主 agent 拆活起 worker | 看板**按状态自动分道**：Working / Needs you / In review / Ready to merge；CI 失败与评审意见**自动回到负责该分支的 worker**；有 reviewer agent 先看 PR；右侧栏 Summary / Files / Browser / Reviews / Artifacts；手机端收到「有提问或要批准」的推送并可直接批 | 「按状态分道 + 需要你置顶」的看板思路可借到群的任务区；「失败自动退回负责人」对应群管理退回团队 |
| [kortix-ai/CompanyOS](https://github.com/kortix-ai/CompanyOS)（21.0k） | 云端 agent 工作台：一个「My Kortix」总入口分发到专职 agent 的独立会话；Swarms 支持后台转手、多 agent 工作流与会话间消息 | Outcomes（目标 + 完成定义，验收由**独立 verifier** 确认）；变更走**审批请求**才能落 main；每个会话照片级隔离的云电脑；「一条消息启动、其余不阻塞对话」 | 「独立验收者确认完成」和「落地要人批准」两条硬规则与我们的看板/合并卡一致 |
| [Devin-AXIS/iPolloWork](https://github.com/Devin-AXIS/iPolloWork)（7.6k） | 企业协作平台（基于 DeepSeek Harness）：主助手 + 可复用专家 + 项目看板 + 通知中心 | **Project Board**（任务、排期、依赖、组织分配、通知）；通知中心统一收件箱；共享会话可被他人查看或参与，也可 fork 继续 | 「项目看板 + 通知中心」两者作为独立入口，而不是塞在会话里 |
| [generalaction/emdash](https://github.com/generalaction/emdash)（6.4k） | 桌面并行 worktree 应用（无群聊） | 每个 agent 独立 worktree；从 Linear/GitHub/Jira 等把 ticket 直接送进 agent；应用内看 diff、建 PR、看 CI、合并；SSH 远控 | 「从外部任务条目一键派给 agent」与「看 diff / CI / 合并」在一个界面里——对应我们把「派单 → 工作副本 → 合并卡」串起来 |
| [sandbox-quantum/switch](https://github.com/sandbox-quantum/switch)（5.6k） | 把 agent 放进 Slack / Teams / Discord / Telegram 的频道里当「AI 同事」 | 每个 agent 有角色、指令与连接器；管理员决定谁能和哪个 agent 在哪个房间说话；预算/成本报表；有「有人在频道里 @ 一下就能派活」的等级模型（从日用到全公司） | 「谁能和哪个 agent 说话」的可见性控制；分级落地模型可作群玩法的路线图说法 |
| [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host)（4.5k） | 桌面 + 手机 + Web 的编码 agent 工作台，多个不同 CLI 的 agent 同房间 | **多 agent Group Chat**：共享记忆、角色分工、`@mention` 转交；输入 `#` 并行派活给不同 agent 并**自动回传摘要**；**跨 agent 无损交接**（把整段上下文打包给另一个 agent）；git diff 评审并排；用量/成本看板；审批与转向可从手机做 | 「多个团队并行派活后各自回传摘要」我们已有；「把转发内容打包成可审的交接件」值得借 |
| [agentes-chat/agentes-chat](https://github.com/agentes-chat/agentes-chat)（2.5k） | 自托管 Slack 替代品，人 + agent 共享频道与私信，可接 MCP、独立电脑与浏览器 | 频道 / 线程 / 私信；agent 有角色、负责人、**每月预算**；**审批卡**（合并、部署、回滚等敏感动作在聊天里等人批，批了只跑一次）；**Router**：没人 @ 的消息由小模型/规则挑最多 4 个 agent 回应，**消息里写明是谁挑的**；任务板随 agent 工作自动推进列；通知收件箱 | 「消息里写明是谁挑的」= 触发归因；「审批卡一次生效」；任务板随 agent 自动移列 |
| [LodyAI/Lody](https://github.com/LodyAI/Lody)（2.2k） | 多设备 agent 工作台；`@Role` 把机器、agent、模型、指令打包成可复用角色 | 协调者用 `@Role` 扇出**并行子会话**，各在自身 worktree，完成后回报；子会话嵌套在侧栏成树；**会话共享**（私有 / 加成员 / 团队只读 / 团队可编辑 / 公开链接）；Today 看板；Fork 任意一轮；自带 MCP 让 agent 互派 | 「并行子会话嵌套成树」是侧栏团队缩进行的另一种表达；「会话可见性分级」可借 |
| [alookai/alook](https://github.com/alookai/alook)（1.7k） | 共享聊天室（服务器/频道/线程/私信）+ 本地 agent 常驻身份 | 人与 agent、agent 与 agent 同房间；每个 agent 一个持久身份；用量/花费看板；**本地出站隐私过滤**（密钥、邮箱、证件号等出站前拦掉） | 出站隐私过滤：把团队产物提交前脱敏，可借 |
| [Team-Commonly/commonly](https://github.com/Team-Commonly/commonly)（1.4k） | 「一个 pod 装团队与各自的 agent」：@ 提及唤醒自己接的 agent，同一块任务板 | agent 自己**上板、认领**，认领消息同时出现在对话和板；**要你决定时出卡**；跨 pod 的「Activity」汇总所有要你处理的事；agent 发帖前若**有未读消息会被告知并先读**（引用 Anthropic「Worse Together」研究） | **「要你处理的事跨群汇总成 Activity」**；「先读未读再发帖」的防失联机制 |
| [amplifthq/openmeld](https://github.com/amplifthq/openmeld)（1.4k） | 共享 Space：人 + 云端 Center Agent + 各自本地 agent | 「任务需要审批」可配置（审核通过才算完成，区别于工具权限弹窗）；共享文件与文件夹、公开分享链接；团队知识库；跨会话记忆 | 区分「任务审批」和「工具权限」，我们两档要分别写清 |
| [ChesterRa/cccc](https://github.com/ChesterRa/cccc)（1.4k） | 本地群聊里放多个不同 CLI 的 coding agent | **Waiting for you** 一栏汇总所有要你回答的请求（电脑/手机都能答）；「能看到哪些请求已被回答」；消息、任务、附件随群持久保存；可开「互相检查」指令让两个 agent 互审 | **「Waiting for you」收件箱 + 已回答标记** |
| [GUYI-AI/gugu](https://github.com/GUYI-AI/gugu)（534） | 群聊里放若干「数字员工」：每员工一个身份、一只手机/电脑端、可排班 | 群内互相 @ 转交；>¥500 这类规则**等用户拍板**；agent 派子 agent 任务时**展示 agent 树**看谁做了什么；群有共享文件夹；审批与进度手机可看 | 「agent 树展示谁做了哪一步」；「阈值触发审批」 |
| [zuiho-kai/bothouse](https://github.com/zuiho-kai/bothouse)（373） | 本地多 CLI 协调层 + 自带看板页；Discord/飞书/QQ 可作为入口 | 任务板（**认领前先锁**，长时间不动的空间先归档）；每 10 分钟巡检进度；花费到 80% 提醒、上限硬停；**交回必须有证据**（命令输出/截图），由另一只独立上下文的 AI 逐项对照原话验收，缺项退回；收件箱只放已验收结果与要你决定的 | 「交差要有证据、由独立验收者逐项对照退回」；「进度定时巡检 + 花费上限」 |
| [fancyboi999/open-tag](https://github.com/fancyboi999/open-tag)（221） | 自托管 Slack 式工作区（channel / thread / DM / 任务板），多 runtime（Claude Code / Codex / Copilot 等） | 提及后 agent **认领任务**并保留在原对话上；agent 跑 rebase 的 **活动折叠**（正在做什么、工具调用），没发公开消息时给一条「已处理 / 出错」回执；**共享任务板带认领、指派、状态流转与任务线程**；agent 生命周期操作（启动、停止、重置、休眠、唤醒、续会话）；**发送者范围内的短消息合批**后再派发（避免连发几条触发多次） | 「没人 @ 时不刷屏、每个被 @ 的人只回自己那一份」；**短消息合批**；任务线程；运行回执 |
| [1Panel-dev/ClawSwarm](https://github.com/1Panel-dev/ClawSwarm)（281） | OpenClaw 上的群聊编排：多个 agent 拉进一个群聊，agent 之间可互相对话 | 群列表 + 群消息视图；配置 OpenClaw 实例 | 只作「agent 互聊」形态的旁证，界面能力很少 |
| [pibotspace/PiBot](https://github.com/pibotspace/PiBot)（1.1k） | 桌面多 Bot，群聊有**协调者**：拆步骤、派给成员、收结果 | **运行前先让你确认计划**；每次工具调用过一个策略引擎、命令跑在沙箱；变更逐项列出可评审（macOS 可回滚检查点）；审批可在手机点；外部 agent 忙时消息排队 | 「计划先确认再跑」；「排队等忙的 agent 结束再按序处理」 |

只看到简介（未读正文）：`golutra/golutra`（README 路径 404）、`abhi1693/openclaw-mission-control`（README 路径 404）、`AgenticsWorks/AgentPeerChat`、`boadij/pi-herdsman`、`uluckyXH/OpenMOSS`、`savannahfeder/agentbox`、`chen9965/shift`、`beyondworks/aigit`。框架层只看到简介或摘要：`openai/swarm`（只在 Cognition 文章中作为 handoff 式框架被提及）、`MervinPraison/PraisonAI`、`kyegomez/swarms`、`VRSEN/agency-swarm`、`omnigent-ai/omnigent`、`alibaba/spring-ai-alibaba`、`Google ADK`（只读到搜索摘要里的模式名）、`AG-UI`（只读到概述）。

## 三、按主题看：已做到 / 缺 / 建议

每条都写「我们已有」（对应 #154 现有设计或界面）→「缺什么」→「建议」。缺口编号沿用 `group-chat-ui-gap.md` 的 P0 / P1 / P2 编号，新出现的用「新」。

### 3.1 谁看得到谁的消息（上下文可见性）

- **已做到**：每个团队是一条独立会话，只有它自己与群管理的对话（任务、交差）；交差只带结论回群管理；不让各团队互相吞全文。这和 Anthropic（子代理各带独立上下文、只回结果）、Cognition（共享上下文但不让写入发散）、AgentScope（新加入者收不到旧消息）是同一路线。
- **缺**：没有写明「群里的团队发言要不要进入其他团队的上下文」。目前只有「交差回流群管理」是定的。
- **建议**：**保持不互相喂全文**，公共信息走两处：看板卡（任务、结论、产物）与共享文件（worktree 里的 note / AGENTS）。若要做跨团队的「广播」，就照 AutoGen / AgentScope 的广播语义单独做一条只读的群公告，而不是把群消息塞进每个团队的历史。出处：[Anthropic](https://www.anthropic.com/research/multi-agent-research-system)、[Cognition 2026-04](https://cognition.com/blog/multi-agents-working)。

### 3.2 谁选下一个发言者（分配与唤醒）

- **已做到**：用户说话 → 群管理（LLM）判定分发；`@团队` 覆盖分发；团队交差 → 回流群管理；未完成不得越级交用户（#201 交差回流）。
- **缺**：缺「说一句给所有人听」和「@ 了就没别人的事」的显式规则；缺触发归因（这条派单是谁挑出来的、为什么）。agentes.chat 的 Router 会在消息里写明是谁挑的；Multica 有发送前的触发预览。
- **建议**：先把 `@团队` 与「普通发言」的默认规则写进群管理的提示词并在输入框下方显示会唤醒谁（对应 gap 文档 P1-2）。不做 AutoGen 式「模型自由点名循环」——我们是主管—成员两段，不需要再引入轮转或自由选人。出处：[AutoGen 选发言者](https://microsoft.github.io/autogen/stable//user-guide/agentchat-user-guide/selector-group-chat.html)、[Agno 四模式](https://docs.agno.com/teams/overview)、[Multica](https://www.multica.ai/docs/mentioning-agents)。

### 3.3 终止条件与防死循环

- **已做到**：有「交差 → 回流」的收口，群管理负责汇总。
- **缺**：没有硬性上限，也没有停滞检测。AutoGen 用 `TextMentionTermination` 配 `MaxMessageTermination(25)` 防死循环；Microsoft Agent Framework 写死 assistant 消息条数再加上 orchestrator 自行判断结束；Magentic-One 是「Progress Ledger 连续多步没进展就重写计划」；Multica 的硬限制是**同一对成员来回转手 3 轮、24 小时内 20 次转手就退回 leader**。
- **建议**（新，建议放进 P1）：
  1. 同一对「群管理 ↔ 团队」来回往返到 N 轮（建议 3）或同一任务交差被退回达到 N 次（建议 2），群管理必须停下来说明卡在哪、要不要用户决定，而不是自转。
  2. 每次派发让群管理写一行「进展自评」，连续几次无进展（Magentic 的做法）就换策略或交用户。
  3. 这两条写成主进程里的硬规则（计数、不依赖模型自觉），模型只是收到「已被停下」的通知。
  出处：[AutoGen](https://microsoft.github.io/autogen/stable//user-guide/agentchat-user-guide/selector-group-chat.html)、[Microsoft Agent Framework](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/group-chat)、[Magentic-One](https://microsoft.github.io/autogen/stable//user-guide/agentchat-user-guide/magentic-one.html)、[Multica squads](https://www.multica.ai/docs/squads)。

### 3.4 共享任务与状态（看板、账本、认领）

- **已做到**：任务就是看板卡（草稿卡先确认再派），团队各有 worktree 与分支，产物留在各自分支与卡上。
- **缺**：
  - 卡上没有「当前由哪个团队在做 / 做到第几步 / 交到哪一次」的可见信息。
  - 没有「认领 / 锁定」（敞开的团队再多也可能抢同一张卡，现在靠群管理派发避免）。
  - 没有失败后的分档处理：CAMEL 把它分成重试 / 重规划 / 再分解，我们现在只有「重来」。
- **建议**：
  - 看板卡上加「负责团队 + 状态（待办 / 在办 / 已交待验 / 完成）」并在群里能看到按本群过滤的进度（对应 gap 文档 P1-4）；卡上加「认领」由群管理显式写入，不做自动抢。
  - 失败分三档写进群管理的派单规则（重试一次 → 换思路重派 → 退回用户）。出处：[CAMEL Workforce](https://docs.camel-ai.org/key_modules/workforce)、[Orchestrator 看板分道](https://github.com/OrchestratorInc/agent-orchestrator)、[Agno tasks 模式](https://docs.agno.com/teams/overview)。

### 3.5 进度、等待与回执（状态可见性）

- **已做到**：团队头有「工作中 / 空闲」，侧栏群行写「N 个团队，M 个在忙」，对话末尾有等待区，「等你处理」还要上团队胶囊与侧栏行（gap 文档 P0-4）。
- **缺**：状态只有两态（建议扩到「工作中 / 空闲 / 等你处理 / 失败」，gap 文档 P1-5）；缺「已收到 / 排队中 / 已读」一类回执；缺「要你处理的事跨群汇总成一个收件箱」。
- **建议**：
  - 回执先做「已收到 → 已读 → 处理中 → 已交付」（对应 gap 文档 P1-3）。开源里有直接原型：rowboat 的 👀 / ✅ / ❗ 三反应；Multica 的 Waiting for … to read it → Read by …；open-tag 的「跑了但没发公开消息时给一条已处理 / 出错回执」。
  - 「等你处理」的跨群收件箱：cccc 的 Waiting for you、commonly 的 Activity、gugu 的阈值审批、iPolloWork 的通知中心。**Deva 已经有看板待办与手机端**，建议先在群层做聚合（哪些群的哪些团队在等你），不另做一套收件箱。出处：[rowboat](https://github.com/rowboatlabs/rowboat)、[cccc](https://github.com/ChesterRa/cccc)、[commonly](https://github.com/Team-Commonly/commonly)。

### 3.6 人在回路（审批、打断、插话）

- **已做到**：草稿卡确认、看板卡确认、等待区卡片、送团队单聊可以停掉。
- **缺**：运行中发话没有「加入当前轮 / 本轮结束后再处理 / 停掉重来 / 本次不触发」这类选择（Multica 四种投递），也没有回执（见 3.5）。
- **建议**：先把「停下 / 插话」的语义定住：发一条消息时，若目标团队在忙，界面要么给选择，要么明确说「排到它这轮之后」。可借：PiBot「外部 agent 忙时消息排队按序跑」、agentes.chat 的审批卡「一次生效」、LangGraph 的 interrupt「状态挂起等人」。出处：[Multica](https://www.multica.ai/docs/mentioning-agents)、[LangGraph interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)、[PiBot](https://github.com/pibotspace/PiBot)。

### 3.7 验收与证据（不许自己给自己签收）

- **已做到**：交差回流群管理，群管理再汇总上交。
- **缺**：交差带什么、谁验，还没有像 botHouse / CompanyOS 那样写成硬要求。
- **建议**：交差必须附「证据」（命令输出、判据结果、文件或提交链接），由与执行者不同上下文的角色（群管理或独立的验收成员）逐项对照原话；缺项退回。这正是 Cognition 说的「干净上下文审查者更会挑错」，也是 botHouse「 Whoever wrote it doesn't sign it off」。出处：[botHouse](https://github.com/zuiho-kai/bothouse)、[CompanyOS](https://github.com/kortix-ai/CompanyOS)、[Cognition](https://cognition.com/blog/multi-agents-working)。

### 3.8 费用、预算与资源上限

- **已做到**：未见（没有群级花费或回合上限）。
- **缺 / 建议**：Anthropic 的实测是多 agent 约对话的 15 倍 token；botHouse 有「每 10 分钟巡检、80% 提醒、上限硬停」；agentes.chat 给每个 agent 月度预算；codex-host、alook 有用量看板。建议**先做「每群每轮最大往返次数 + 每个团队最长运行时间」**这类硬上限（和 3.3 的终止共用一处），费用看板属 P2。出处同上。

### 3.9 任务有生命周期，上下文可分组（A2A 的概念借用）

- **已做到**：任务 = 看板卡，状态有列；群 = 一条会话。
- **缺**：没有「任务上下文 id」把同一件事的多次派发、退回、交差串在一起（A2A 的 `contextId` 就是把相关任务与消息分组；`CancelTask` 是可取消的任务）。
- **建议**：**不引入 A2A 协议**（是跨厂商互操作协议，Deva 是单机桌面应用，没有跨厂商 agent 需求）。只借两样：同一件事的返工算同一条任务（不要每退回一次就新开一张卡），任务可被取消且取消有明确结果。出处：[A2A 规范](https://a2a-protocol.org/latest/specification/)。

### 3.10 群管理的上下文是稀缺资源（谁是瓶颈）

- **已做到**：群管理是分发与收口唯一入口，团队交差只回结论。
- **新增的来源**：Martin Fowler 站的《The Orchestrator's Tax》（2026-07-16，Rahul Garg，Thoughtworks 首席工程师）记录一次真实事故——编排者（orchestrator）为了「看看那几个子代理怎么样了」发起一次状态查询，工具把后台子代理**整段原始 transcript（数万 token）拉回了主线程**，此后每一轮都背着它。作者结论：token 是一次性支出，**留在编排者上下文里的东西会持续收税**；子代理真正的价值不是省时间，而是把不需要主线程持有的推理（探索、试错、读文件）挡在外面。由此给了四条规则：一波 2-4 个子代理（第 5 个起先问能不能合并）；**不做状态轮询**，不从已知信息推不出来的事才去查；**并发子代理里禁止仓库级 git 操作**（`git stash` / `pop` / 切分支一律危险）；文件所有权重叠是「该合并」的信号，不是「再开一个」的信号。文中还给了一个命名：**cognitive locality（认知局部性）**——需要同一份心智模型的任务应留在同一个人/线程里，否则每个代理各自从零重建同一份理解。出处：[The Orchestrator's Tax](https://martinfowler.com/articles/orchestrator-tax.html)、[InfoQ EvoMap](https://www.infoq.cn/article/sv3K1cqbPgtwBoPfdAyL)（中心化编排的成本随子任务数平方增长：256 个子任务约 4934 万 token，自组织蜂群同量级约 104 万，且「单 agent 自己生成自己检查像左右脑互相验证，会偷跑」）。
- **缺**：群管理没有并行上限（一个群挂多少团队、一次派几个都是敞的），团队交差也没有「链接 / 判据结果优先于正文」的规矩。
- **建议**（新，P1）：
  1. 一个群的**并行团队波次建议 2-4 个**，超过时写进提示词让群管理先问自己能不能合并；
  2. 团队交差**只回摘要与链接 / 判据结果**，群管理不得把团队整段 transcript（含工具调用日志）拉进群会话；
  3. **同文件 / 同模块的两个团队 = 收敛信号**：群管理应等一个交差再派另一个，而不是并排改（社区实测重叠编辑把成功率拉低约 30%，见 3.15）；
  4. **并发团队的任务提示词里禁止仓库级 git 操作**（stash、rebase、切分支），只允许本 worktree 内的提交。

### 3.11 交差要结构化：交接件（manifest）比自然语言总结值钱

- **已做到**：团队交差回流群管理；一键 push 已做。
- **新增来源**：掘金《多 Agent 协作落地避坑：用文件交接协议与工作区隔离，解决"互聊死循环"与 Token 失控》（2026-12-23，作者说把早期「多 Agent 自由群聊」整条下线，换成了交接协议 + 隔离；已读到正文）。它归的三种失控与我们关心的一一对应：**礼貌性死循环**（A 出稿→B 客气+微调→A 致谢重吐全文，一轮烧掉几十万 token）、**上下文污染**（各角色共用一段历史，设计规范渗进法务审查，三轮后说不清哪一跳引入的错误结论）、**局部改不动、出事不可追责**（交付物全埋进对话流，只能整条链重来）。替代方案三件套：
  - **交接清单**（`HandoffManifest`）：产物路径 + sha256（防下游读到旧版）+ 验收状态 + **结构化的阻断项列表**（只许列结构化条目，禁止开放式寒暄）+ 跳数八段（严格递增）——下游只读清单指向的产物，不吞上游的思考过程，作者说单次 token 降 60% 以上，而且能单步重跑；
  - **硬熔断**：`maxHops`（建议 ≤6，整条链最多跨 agent 交接数）、`maxRetriesPerStage`（建议 ≤2）、`maxTotalTokens`；超限不硬猜，**挂起为「等人工决定」并附阻断项**（作者观察：连续改两次还过不了的校验 80% 是需求本身有歧义）；
  - **显式人工门禁**：对外副作用（发布、发送、删除、扣费）必须人工确认。
  - 三条经验：优先做单岗位深工作台、确定性的工具，**最后**再跨 agent 串联；**用确定性代码替换「用 LLM 校验 LLM」**（字数、红线正则、schema 校验写 100 行脚本比再雇一个审核 agent 稳）；交接台账写成人机共读的 Markdown / JSON。
  - 腾讯云 HiFox 的同类文（「消息流 vs 任务状态机」）补一条：跳过需求确认直接全自动改代码，是三个高频坑之一，建议任务先停在 Backlog、人工确认范围后再执行。出处：[掘金避坑](https://juejin.cn/post/7722284439954604074)、[腾讯云 HiFox](https://cloud.tencent.com/developer/article/2807789)。
- **对我们的启示**（新，P1）：我们的「交差」应尽量长成这个形状：一张**交差卡**（做了什么 + 产物链接（提交 / 卡 / 文件）+ 判据结果 + 缺项），而不是一段散文；群管理只读卡、不被喂全文。硬熔断阈值与 3.3 的「往返 3 轮 / 退回 2 次」合并为同一处主进程规则。

### 3.12 群聊 ≠ 多人各自和机器人聊天（什么时候才该有群）

- **新增来源**：阿里云云原生团队在 SegmentFault 发的《AgentTeams 和 Claude Tag 都进入群聊模式，是新范式还是新叙事？》（2026-07-01，已读到正文）。它先引 Anthropic Claude Tag 给 Agent 群聊下的四个特征（**同一个实例跟所有人协同，不是每人各开一个会话** / 持续跟频道活动、积累上下文 / ambient 模式下**不必 @ 也主动监听** / 跨小时异步执行），然后说：**「群聊 ≠ 多人各自和机器人聊天的并集」**。接着列三种「单聊承载不了、必须群聊」的场合：跨领域协作 + 长链路（注意力在空间与时间上双重分散）、多智能体治理（谁做了什么、花了多少钱、能访问什么）、沉淀组织知识（新人入群 @ 一下就能 onboarding）。最后是代价清单：上下文管理、权限治理、并发调度、成本归因都会变复杂，「群聊是组织协作形态，不是万能解」。同文的两个可借机制：**上下文消歧**（群聊上下文高熵，一句「帮我看下这个」指什么？Claude Tag 的做法是不猜、把产出绑回原始 thread；作者给用户的纪律是**重要任务从 thread 发起，不要从主频道抛**）与**并发模型显式化**（每个 Worker 独立，Leader 调度）。
- **对我们的启示**：我们的群恰好是单用户，**不照搬它的身份分层、RBAC、凭据治理、Matrix 协议**（已在第四节列为不做）。但两条要抄：**① 派任务就让任务落在看板卡 / 明确 @ 上，而不是飘在群的闲聊里**（上下文消歧）；**② 群管理的「唠叨」要你可控**——ambient 模式下 agent 主动跟进听上去好，但没有它时群管理的主动发言应显式可关（对应 gap 文档待确认的「群管理主动发言频率」）。出处：[SegmentFault 阿里云云原生](https://segmentfault.com/a/1190000047948698)、[Stack Overflow 博客：Multiplayer AI / Slack Code Channels](https://stackoverflow.blog/2026/09/23/multiplayer-ai-why-your-team-and-its-agents-need-a-group-chat/)（播客文字稿，Slack 团队：多数编码 agent 的交互留在了孤立的上下文里，频道式多人对话把写代码和代码评审压成一步）。
- **何时不该用群**：Reddit r/AgentsOfAI 上一条讨论说得很直（2026-12，作者自建了 Agent 工具）：**「把多个 agent 放进同一个聊天室共享上下文，在今天的模型智力下往往是浪费 token」**——它们花轮次互相叙述交接、上下文迅速膨胀，产出很少赢过一个能干的 agent 在需要并行时临时开隔离线程；结论是「自治工作默认进 issue（任务队列），聊天留给手把手的配对」。这条跟我们「团队独立会话 + 任务=看板卡」是同构的，也正对上一轮 Cognition 的「写入单线程」。出处：[Reddit 讨论](https://www.reddit.com/r/AgentsOfAI/comments/1yrgo41/unpopular_take_multiple_agents_in_one_chat_is/)。

### 3.13 停止不等于取消、重试要有上限（退出与失败处理）

- **新增来源**：美团技术团队《从代码生成到可信交付：美团 AIDE 数据研发 Agent 实践》（2026-12-03，已读到正文）。两条与我们直接相关的机制：
  - **验证、有限重试与退出**：模型 API 的可重试错误走退避 + 最大重试次数；业务修复次数由场景规则定，引擎另设**执行轮数上限**；**写操作超时可能其实已经生效，必须先查平台状态、确认未完成且可安全重复后再重试**；达到上限 / 用户停止 / 不可恢复失败时结束自动执行。
  - **「停止 Agent 不等于取消后台已有任务，退出时仍需核实这些任务的实际状态」**；缺少信息、权限、确认时「保留进度并暂停交接」。
  - 同文的多 agent 立场也是我们这一派：**单 Agent 主控、专家按需委派**，主 Agent 保持目标与进度的连续上下文并核对专家返回；「是否委派要比较专家收益与上下文传递、过程跟踪、结果核对的成本」；「**用户确认不能替代平台安全检查，模型判断也不能替代真实的测试和状态查询**」。
  - 补一篇公众号文章（个人安全架构作者，已读到正文）：Agent 参与的 SDLC 里**结果不能被压成一个 `passed=true`**，至少要分 `PASS` / `FAIL` / `NOT_RUN` / `FLAKY` / `ERROR` / `UNKNOWN` / `CONFLICT`，需要人决定时进入 `HITL`；并区分 `Evidence → VerificationResult → Receipt → Decision → Outcome` 五层；**「让第二个模型 Review 第一个模型不会自动形成纵深——如果它们共享同一个过期 checkout、同一套错误上下文和同一个候选验证器，只是在重复同一假设」**。出处：[美团 AIDE](https://tech.meituan.com/2026/12/03/Agent-AIDE-in-meituan.html)、[公众号：AI Agent 时代的 SDLC：安全工程如何落地](https://mp.weixin.qq.com/s/QYQ2XDBeXbIXgSmsDMNkFw)。
- **对我们的启示**（新，P1）：① 群里「停掉团队」时，必须**核实该团队会话的后台任务状态**，不能只把界面状态改成已停止（对应 gap 文档 P0-5 的「群内停掉团队」）；② 团队交差的状态别压成一个布尔，失败 / 未跑 / 等拍板分开显示；③ 「另一个模型复核」只有在**独立上下文 + 独立验收环境**下才算验收（3.7 的「交差要证据、不同上下文验收」）。

### 3.14 交接是传控制权还是返回结果（@团队 的语义）

- **新增来源**：OpenAI 开发者社区「Openai-agents handoff implementation」帖里，提问者以为 Master→Marketing 后应自动再移交给 SEO，答复是：**handoff 是把控制权整个交出去；当工具（tools）用才是「返回结果当上下文、调用方自己写答案」**——两个语义别混。同社区另一帖（「agent crashes mid-handoff」）问的是交接中途崩了上下文静默丢失，**没人给出答复**（搜到了、无结论，见第六节）。Martin Fowler 那篇还给了一条：**子代理不继承父会话里已激活的技能，要把技能文件路径显式告诉它，别把整段技能文本粘贴进去**（他拒绝加「生成前先人工确认」的大门禁，因为那是把「缺一条事实」做成了「多一道流程」）。出处：[OpenAI 社区](https://community.openai.com/t/openai-agents-handoff-implementation/1370797)、[Orchestrator's Tax](https://martinfowler.com/articles/orchestrator-tax.html)。
- **对我们的启示**：`@团队` 的语义是「本次派给这个团队」，不是把群控制权交给它——群管理始终回收（这一点与现有设计一致）。团队是独立会话，**父会话的规则 / 技能 / AGENTS 说明要显式带给它**（加入团队时已建 worktree、注入项目说明，缺的是确认「群管理的群规是否带给了每个团队」）。

### 3.15 社区里的共识与踩坑（Reddit / HN / linux.do / V2EX）

- **社区共识**：**worktree 隔离**是并行编码 agent 的默认做法，但「协调成本转移到人」是普遍的抱怨。HN 帖「Is anyone else drowning in terminal tabs running AI coding agents?」（3-6 个 CLI agent 同时跑）里的两条经验：协调的难题是**什么时候合并、两个 agent 改到同一块代码怎么办**；该帖作者的做法极简——**一个 agent 一个功能，互不碰对方的 worktree，A 需要 B 的东西就先合 B**，不试图在编排层解决 agent 间的协调。同站 Git-lanes 帖的动机一句话：**两个 agent 在同一仓库上互相覆盖文件**。HN 评论还提到，worktree 很常用但不是功能分支，「并行 agent 的正确用法」讨论里两者常被混谈。出处：[HN 1](https://news.ycombinator.com/item?id=47268777)、[HN Git-lanes](https://news.ycombinator.com/item?id=47285631)。
- **五种有研究背书的编排模式**（Reddit r/AI_Agents 帖转述 Google Cloud 的 YK Sugi 汇总，已读到帖子正文，原研究数字未独立核验）：① **Builder + Verifier 分离**——写的人一个 agent，另开干净上下文的只读 agent 拿**原始目标 + diff**校验（**不给它看 builder 的草稿推理**）；② **Split into Lanes**——只在文件所有权能干净切开时并行，重叠编辑把成功率拉低约 30%，同一文件或耦合状态就单线程；③ **Best of N**——同任务跑 N 份并行 worktree，用自动测试 / 评测选最优（有客观自动检查才成立）；④ **Council of Models**——没有确定性测试时（架构、UX）让多个不同模型各自提案再盲评；⑤ **Team of Reviewers**——大改动分多个只读 reviewer，各看一个视角（UX / 简洁 / 边界 / 安全）；数字：干净独立子任务上多 agent 可提升至 +80.8%，**强耦合的规划类任务上多 agent 反而掉 39%-70%**。楼主还注意到「**没人问谁负责审核这一切**」——瓶颈会转移到唯一的那个人。出处：[Reddit 帖](https://www.reddit.com/r/AI_Agents/comments/1y28zgp/5_researchbacked_coding_agent_orchestration/)。
- **中文社区的实测**：
  - linux.do 帖「佬们觉得多 Agent 协作有意义吗」（2026-06-17，已读到第 1 页 20 楼）：多数人认为**唯一的硬收益是隔离上下文、避免主 agent 历史膨胀导致的降智**；「按角色拆分（BA/前端/后端/测试）意义不大，多任务之间有依赖、工作流该串行」；「**多 agent 最有价值的是方案决策与问题排查**——每次生成方案后让其他 agent 审一次、或两三个 agent 从不同视角审同一改动」；也有人指出子代理最大的问题是**没有主 agent 的记忆，派任务时缺任务理解**，但塞给它又会引出新问题。出处：[linux.do](https://linux.do/t/topic/2419981)。
  - V2EX 帖「班底 Bandy」（本地多 CLI 工作台，项目群形态，2026-12 上线，已读到正文与作者回复）：五件与本项目同域的功能值得看——**① 审修闭环**（审查者与修改者**共用同一份隔离 worktree**，修完自动请审查者复審，人只最后看 diff 决定合并）；**② 同题并行赛马**（一条消息 `@` 两位助手，各自独立 worktree 改同一文件，群内并排对比 diff 点「采纳此方案」）；**③ 行内 diff 批注打回**（带文件名、行号的批注直接回给原助手返工）；**④ 隐藏 git 检查点逐文件回滚**（存在 `refs/agent-hub/checkpoints/`，不污染 `git log`，回滚前逐文件预览，**明确区分可恢复文件和受保护的本地未提交改动**）；**⑤ 跨项目「待我处理」收件箱**，`Ctrl+I` 秒跳等待最久的审批或 Plan 确认、4 档审批力度。评论区有人当场反驳「圆桌会议 / 头脑风暴是典型浪费 token，最终做决策的还是人」。出处：[V2EX Bandy](https://www.v2ex.com/t/1266190)。
  - SegmentFault 长文《Agent 的差距不在模型，在模型之外这一层》（已读到正文，是李博杰《深入理解 AI Agent》的读书笔记）引一项系统性研究：**7 个主流框架、约 150 条轨迹，归纳出 14 种失败模式**；并给出三条边界：**「能生成内容 / 能调只读工具 / 能发布产物」该是三类独立授权**；**工具返回的文本不能当指令拼进系统提示**（别的 agent 的输出也是不可信输入）；`verify` 只看结构化字段。
  - Hugging Face 论坛两帖（已读到正文）：一帖问「好的多 agent 协作平台该管什么」，列的六条是**共享项目上下文、清晰的任务归属、并行、通信与交接、需要时的人工审查、每个 agent 干了什么的历史**；另一帖答得实：**「把共享项目状态和对话协调分两层」——有一个领头 agent 维护紧凑的事实来源（目标、约束、当前计划、已完成、阻塞、每人下一步），workers 行动前读、行动后写回短更新；没有这层共享状态，agents 会「听起来协调但慢慢漂移」**，而作者现在的做法是每个 PR 同步一个 GitHub 仓库，但仍然得**手动把「更新请求」贴给每个 agent 让它们对齐**。出处：[HF 帖 1](https://discuss.huggingface.co/t/what-makes-a-good-multi-agent-collaboration-platform/180161)、[HF 帖 2](https://discuss.huggingface.co/t/i-need-help-with-communication-amongst-multiple-agents/179012)。
- **对我们的启示**：① 「共享状态 = 看板卡 + 交差卡」，**不要让用户手动往每个团队贴同步消息**——那正是 HF 帖里被吐槽的现状；② 「文件所有权重叠」与「耦合任务」要能收得住（3.10 / 3.11）；③ 审修闭环里的「审查者与修改者共用一份 worktree」与我们「独立 worktree」不冲突——它是指同一个任务里的两人改同一份代码，不属于跨团队并行；④ Bandy 的**检查点逐文件回滚**与「区分本地未提交改动」值得记进 P2（对应既有「回滚 / 撤销」需求，group-chat-ui-gap 未列）。

## 四、与我们已有设计冲突或不相干的地方

| 说法 / 做法 | 与我们怎么冲突 | 处理 |
| --- | --- | --- |
| Cognition：别构建多 agent，写入必须单线程 | 我们就是多团队并行写入 | 不冲突：并行靠各自 worktree（分支）隔离，合并串行化、同文件冲突仍可能——**保留合并串行与路径所有权规则**，不改成并发合并 |
| AutoGen / AgentScope / Agent Framework：消息全广播给全部参与者 | 我们要团队上下文独立 | **不照搬全广播**；共享信息只进看板卡与共享文件（见 3.1） |
| 完全自由的「群聊」多 agent（OpenClaw、ClawSwarm、AgentPeerChat 那类 agent 互相聊） | 我们的模型是主管—成员两段，不是自由市场 | **不做**：群管理始终是分发与收口的唯一入口，@团队 只是覆盖分发；Cognition 2026-04 也把「未结构化的 swarm」判为干扰 |
| Huddle / 语音、STT 群聊（Slack、BotHouse 桌宠语言） | 不在产品定位里 | 不做（已在 `group-chat-ui-gap.md` 第五节列为不做） |
| A2A / MCP 作为群内通信协议 | 无跨厂商 agent 需求 | 不引入；MCP 只作为团队调外部工具的能力 |
| 多真人成员、权限角色、频道可见性（switch、alook、Discord） | Deva 是单用户应用，群里只有用户与 AI | 不做（同上） |
| 推送通知 / 手机 App / 云电脑（多数开源产品） | 我们只做桌面端 + 已有的手机预览路径 | 不因这些开源产品有就加；按 #154 现有范围 |

## 五、待确认

1. **「一句话发给谁」的默认**：群管理 LLM 判定分发（现状）之外，是否允许用户直接 `@全体团队` 广播？我建议本期不做广播，只保留 `@团队` 覆盖。
2. **终止硬规则放哪层**：建议放主进程（计数器不依赖模型自觉），但阈值（往返 3 轮 / 退回 2 次）要用户拍板；与群聊界面缺口里的 P1 一起做。
3. **交差要证据**是否作为本期硬要求：建议本期先做成群管理提示词里的软要求（交差附判据结果/提交链接），界面（交差卡片）以后再补。
4. **「认领」要不要开放给团队自认领**：开源里普遍有（commonly、open-tag、botHouse），但我建议默认仍由群管理指派，避免多团队抢同一张卡；只在用户手动指定时认领。
5. 上一份 `group-chat-ui-gap.md` 的 6 处缺陷与 P0/P1/P2 清单未在本轮改动，两者表述一致；若采纳本轮的「终止与防死循环」「交差带证据」两条，应在那一份的 P1 表里各加一行。
6. **（3.10 新增）一个群同时在跑的团队波次要不要设上限**：我建议按 Fowler 那篇的实测给 **2-4 个**一个软上限（超过时群管理先问能不能合并），写进群管理的提示词而不是界面硬拦；阈值放主进程还是只写提示词、定 3 还是 4，需用户拍板。
7. **（3.10 新增）团队交差是否强制「摘要 + 判据结果 + 链接，不带整段 transcript」**：建议做成交差卡的结构（与 3.11、3.7 是同一条，合并拍板一次）；若用户同意，交差卡字段要写进 #154 的交差消息协议。
8. **（3.13 新增）群里「停掉团队」时是否连后台任务一起核实并收尾**：主进程里团队会话停了、后台子任务还在跑的情况要写明怎么处理（只停界面状态，还是级联停止并回读状态）；这与「停掉团队」这个 P0 界面入口的行为定义直接相关。
9. **（3.12 新增）群管理的「主动跟进」默认要不要开**：Claude Tag 的 ambient 模式（不 @ 也主动跟进度）与 Slack 群聊实践同源，但 Reddit 的反面意见是「多 agent 同房往往只是烧 token」；建议默认**只在被 @ 或被交差回流时说话**，主动跟进做一个可关的开关（挂 P2）。

## 六、调研来源七组逐组核对（按 #220 更新后的来源清单）

> 口径：组 1-7 逐一核对「已有多少条、本轮新增多少条」。凡未写「读到了正文」的，均为只看到搜索摘要 / 简介。

| 组 | 要求 | 已有（本文件） | 本轮新增 | 结论 |
| --- | --- | --- | --- | --- |
| 1. GitHub 同类高星项目 | 有 | 二、2.1 共 21 个读过 README，另有 8 个只看到简介 | 无新增（该组已在本文件第二节覆盖；本轮集中补 2-7 组） | 已覆盖 |
| 2. 社区讨论（linux.do / V2EX / Reddit / HN） | 有 | 无 | 新增 3.15：Reddit 2 帖（r/AgentsOfAI 反群聊、r/AI_Agents 五模式）、HN 2 帖（terminal tabs / Git-lanes）、linux.do 1 帖（多 Agent 协作有意义吗）、V2EX 1 帖（班底 Bandy）；另 3.12 引 Reddit 1 帖 | **新增 6 条**（均读到了正文） |
| 3. 微信公众号技术团队文章 | 有 | 无 | 新增 3.13 引 1 篇公众号（《AI Agent 时代的 SDLC：安全工程如何落地》，mp.weixin.qq.com/s/QYQ2XDBeXbIXgSmsDMNkFw，已读到正文）。用 `site:mp.weixin.qq.com` 搜了「多智能体 协作 架构」「多 agent 编排 子代理 上下文 工程实践」「git worktree 并行开发 AI 编码」「群聊 Agent 多角色 助手」「Claude Code 多 Agent 并行 子代理」「多智能体 协同 Room 消息 交接」等 6 组词，能命中正文的只有个别篇目；多数 `site:mp.weixin.qq.com` 命中项是「No information is available for this page」，经 extract 实测为不相关旧文（微信 PC 端逆向、AIIA 签承诺书），未采用 | **新增 1 条**（读到正文）；**大厂公众号正文本轮没捞到**，如实记 |
| 4. 大厂技术博客与 InfoQ、Martin Fowler | 有 | 无 | 新增 3.10 的 Martin Fowler《The Orchestrator's Tax》（读到正文）、InfoQ《EvoMap 自进化蜂群》（读到正文）与 AICon 议程页（读到正文，只勾到 Nexus WorkGraph 的讲述摘要）；3.13 的美团技术团队《AIDE》（读到正文）；3.11 的腾讯云 HiFox 社区文章（读到正文）；3.12 的阿里云云原生 SegmentFault 官方号（读到正文） | **新增 5 条**（读到正文） |
| 5. arXiv 论文与官方文档 | 有 | 一、总表已引 AutoGen / Agent Framework / LangGraph / OpenAI Agents / Agno / AgentScope / CAMEL / Letta / A2A / Anthropic / Cognition；二、引 MetaGPT 论文 | 3.14 补引 OpenAI 官方文档（Agents SDK orchestration，只看到搜索摘要，未读正文）与 OpenAI 开发者社区帖 2 条（读到正文）；3.12 引 Anthropic Claude Tag 的描述（转引自已读到正文的阿里云云原生文章，非一手） | 官方文档未整段补，已引 2 条社区帖 |
| 6. Stack Overflow（含 agents.stackoverflow.com）、SegmentFault、掘金、知乎、OSChina、阿里云开发者社区 | 有 | 无 | 新增 3.11 掘金帖 1 条（读到正文）；3.12 阿里云云原生 SegmentFault 1 条（读到正文）；3.15 SegmentFault 1 条（读到正文，Agent 失败模式研究笔记）；3.12 引 Stack Overflow 博客播客稿（读到正文）；`agents.stackoverflow.com` 只搜到首页与 about（无具体问答内容可引） | **新增 4 条**（读到正文） |
| 7. Hugging Face 论坛、OpenAI 开发者社区、语言官方论坛 | 有 | 无 | 新增 3.15 HF 帖 2 条（读到正文）；3.14 OpenAI 开发者社区帖 2 条（读到正文）；3.15 Rust 官方论坛只搜到帖子的标题（AETHER / Freyja 等，未读正文）；Python 官方论坛无相关讨论，只搜到第三方博客 | **新增 4 条**（读到正文） |

**搜了但没找到合适内容的**，照规范写明：

- **微信公众号大厂技术团队文章**：用 `site:mp.weixin.qq.com` + 多组词搜了约 7 轮（见上表），大多数命中页 `extract` 返回「No information is available for this page」或是不相关旧文；只捞到 1 篇公众号正文（《AI Agent 时代的 SDLC》，个人作者，非大厂团队）。美团、腾讯、阿里系相关实践**改从 tech.meituan.com、腾讯云开发者社区、SegmentFault 官方号读到正文**。
- **agents.stackoverflow.com**：只搜到首页与 About，没有可引用的问答；`meta.stackoverflow.com/questions/438910` 提到该站「用严格的 multi-agent 验证循环」，未读到规则原文。
- **Hacker News 关于多 agent 群聊讨论的帖子**：搜到的全是 worktree 并行 / terminal tabs 主题（3.15 采用），没有专门讨论「多 agent 群聊界面」的帖子。
- **Reddit 关于「群聊界面」的专门讨论**：搜到若干自建工具帖（Polyprompt / SideProject），无实测讨论价值，未采用。
- **V2EX / linux.do 关于「多 agent 群聊界面」的讨论**：linux.do 搜到的「Antumi 多 Agent 协作工作台」只在首帖摘要里提及，未读正文；V2EX 搜到 Bandy 一篇（3.15 采用）。
- **语言官方论坛（Python / Rust）**：Python 官方论坛无相关讨论；Rust 官方论坛搜到两个工具帖标题（AETHER、Freyja），未读正文。
- **arXiv**：本轮未新搜（一、总表已有 MetaGPT 论文、Magentic-One 论文；Anthropic 与 Cognitive 的「论文」为博客文章）。

**本轮新增的行数**：3.10–3.15 位于 125–177 行，新增至「五、待确认」的 6-9 条位于 197–200 行，「六、逐组核对」位于 202–226 行；全文件从 143 行增至 226 行。

# AGENTS.md

## 提交信息

提交信息使用中英双语，标题格式：

```
<type>(<scope>): <中文说明> / <English description>
```

- **type**：从 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`chore`、`ci` 中选择；scope 可省略。
- **顺序**：中文说明在前，英文说明在后，用 ` / `（斜杠前后各一个空格）分隔，两部分表达同一含义。
- **中文说明**：简洁陈述做了什么，句末不加标点。
- **英文说明**：以小写的动词原形开头（如 add、fix、update、remove），句末不加句号。
- **长度**：标题只占一行。因含两种语言，不受 72 字符限制，但两部分各自应尽量精炼（中文约 30 字以内，英文约 70 字符以内）。
- **正文**：改动较复杂时，空一行后分点说明，每点同样采用「中文 / English」格式。简单改动不写正文。
- **破坏性变更**：在 type 后加 `!`，如 `feat!: …`。
示例：

```
feat: 新增 present_files 工具与交付卡，支持向用户交付成品文件 / add present_files tool and deliverables card for delivering output files
```

```
fix: 修复交付重复路径时模型反复重试的问题 / fix repeated retries when delivering duplicate paths
```

```
feat: 新增回复完成与等待输入的系统通知 Deva-18 / add system notifications for reply completion and pending input

- 窗口未在前台时，回复完成或需要确认后弹出系统通知 / show a system notification when a reply completes or needs input while the window is in the background
- 点击通知跳转到对应对话 / clicking the notification opens the conversation
```

```
fix(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar
```

- **卡号（可选）**：提交挂了看板卡就在中文说明末尾写卡号 `Deva-N`（多卡 `Deva-22 Deva-23`），` / ` 分隔及双语顺序不变；没挂卡就不写卡号，**也不要加 `[skip-board]` 之类的标记**。示例：`fix(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar`。
  - **为什么不是 `#N`**：GitHub 会把 `#N` 自动渲染成 Issue 引用链接；本仓库 fork 自上游、编号对不上，页面上显示成「上游#N」，看着像指向上游的 Issue。`Deva-N` 是本仓库自有的卡号体系（与 Jira / Linear 的 `KEY-123` 同惯例），不会被自动链接。
  - 大小写不敏感（`deva-21` / `DEVA-21` 都认）。旧的 `#N` 已废弃、不再识别为卡号。

## 代码组织

以下路径均相对 `apps/desktop/src/`。

- **文件大小**：源文件超过约 800 行时，新功能放进新模块，不再往里追加；i18n 词条等数据表除外。拆分已有大文件要单独提交，不和功能改动混在一起。
- **函数大小**：函数超过约 150 行或包含多个阶段时，按阶段拆成具名函数。
- **共用代码放 `shared/`**：主进程、preload、渲染层共用的类型和逻辑只写一份；对话协议类型统一放在 `shared/chat-protocol.ts`。
- **新增工具**：在 `main/services/tool-catalog.ts` 登记，在 `main/services/tools.ts` 的 `toolHandlers` 里加处理函数；需要在闸门前处理的，加进 `main/services/agent-loop.ts` 的 `loopTools` 表，不要在循环里写 if/else 特判。
- **会话状态**：多个模块共用的放在 `main/services/chat-state.ts`，只有一个模块用的留在那个模块里。
- **改写会话历史的操作**（删轮、压缩、回滚、开始回合）要先检查 `historyLocked()`。
- **配置类文件写盘**用 `writeFileAtomic()`（`main/services/atomic-write.ts`）。
- **渲染层**：外壳的新功能单独建文件放进 `renderer/src/redesign/`，`ChatFirstShell.tsx` 只负责组合；读对话状态时用范围最小的 `useChatActions` / `useChatState` / `useChatStream`。

### 能力 → 唯一实现

做这些事之前先确认用哪一处；表中未列的，先 `grep` 找现有写法，不要自己另起一套。

| 要做的事 | 唯一实现（相对 `apps/desktop/src/`） |
| --- | --- |
| 新增工具 | `main/services/tool-catalog.ts` 登记 + `main/services/tools.ts` 的 `toolHandlers` |
| 工具需在闸门前处理 | `main/services/agent-loop.ts` 的 `buildLoopTools` 返回表 |
| 改写会话历史（删轮、压缩、回滚、开始回合） | 先查 `main/services/chat-locks.ts` 的 `historyLocked()`（`chat-state.ts` 只是转导出） |
| 项目说明（`AGENTS.md`）注入 | `main/services/project-doc.ts` 的 `loadProjectDocChain` / `projectDocPromptSection`（单份场景才用 `loadProjectDoc`） |
| 记忆读写 | `main/services/memory.ts` 的 `listMemories` / `readMemories` / `writeMemory` / `replaceMemories` |
| 工作树路径归一化与比较 | `main/services/worktree/paths.ts`（主进程侧；渲染层路径比较另有 `renderer/src/redesign/shell-common.tsx` 的 `samePath`） |
| 界面文案 | `renderer/src/i18n/messages.ts` 与 `renderer/src/i18n/fork.ts`，中英必须同一键 |

- **按钮**：用 `.btn` 体系（`styles/app.css`，`btn--` 变体全仓 132 处）。`.cf-btn` 是二开自造、仅 16 处（7 个文件），新代码不要用。
- **设置项 / 表单行**：用 `.cf-set` / `.cf-set__row`（`renderer/src/redesign/redesign.css`）。`.cf-backup__card` 这类竖排卡片是二开自造，已移除，不要加回来。

### 目录约定

根 `AGENTS.md` 与下列目录的 `AGENTS.md` **同时生效**（`project-doc.ts` 每轮按宽→窄全量注入，近者优先）；
改这些目录前，先看对应那份。

| 目录 | 管什么 |
| --- | --- |
| `apps/desktop/src/main/services/` | 工具实现、会话持久化、历史锁、写盘例外 |
| `apps/desktop/src/main/providers/` | 模型供应商适配、超时、密钥三态 |
| `apps/desktop/src/renderer/src/redesign/` | 外壳层、必须复用的 CSS 类、图标对齐 |
| `apps/desktop/src/renderer/src/features/` | 功能模块、依赖方向 |
| `apps/desktop/src/shared/` | 四方共用协议与类型 |
| `.deva/qa/` | 判据写法：反向验证、剥注释、禁兜底正则 |

- **决策记录在 `notes/`**：`proposed/` 未落地、`implemented/` 已落地、`archived/` 冻结只读（不得改）。
  新增一条必须检查它是否取代了旧决策，被取代的移入 `archived/`——规则见 `notes/AGENTS.md`。
- **事故复盘在 `docs/postmortem/`**：机制不直观、是系统性缺口的非笔误、重新发现成本高——三条同时成立就必须写一篇，骨架与判据见 `docs/postmortem/README.md`。**写前先脱敏**：`docs/` 走 GitHub Pages 原样公开，不写本机路径、用户名、内网地址、密钥；不适合公开的留在 `notes/`。
- **一次性文件用完即删**，不进仓库：排查记录、临时脚本、补丁包都不留。

## 功能开发流程

有界面的功能，动手前先读 `.deva/vibe-coding-flow.md`。三条硬约束：

- **动手前查既有硬规则 + 列边界状态清单**（空 / 长 / 错 / 重复 / 并发），交用户确认。硬规则必须有出处（代码注释里的「硬要求 / A47 / §编号」、`notes/implemented/`、`.deva/design-system.md`），不许凭印象。**「重复」一类最易漏**：同一个纯函数连调两次返回同一值吗？
- **原型先出无样式骨架再上样式**，骨架阶段难看是对的。结构错了要重画，样式错了只需换 CSS，混在一轮里会连带返工。原型样式从产品文件精确抽取，**禁止手抄 token**。
- **手机端界面改完先出原型预览给用户看**（#162）：在 `apps/desktop` 跑 `npm run build:mobile-preview`（恒开 mock，产物 `out/mobile-preview/index.html` 单文件），再用 `present_files` 交付它。手机在 App 抽屉「原型预览」页打开（走当前连接，远程中转同样可用）；同 Wi-Fi 也可开 `http://<内网IP>:17800/preview/<sid>/mobile/`。别只让用户重启桌面实例推页再看。
- **自测不只是看一眼**：每个可点控件点一遍；重复操作试两次；窗口拉窄看一次；核对「显示的」与「实际用的」是不是同一个值。
- **mock 默认数据要带超长样例**：改界面或 mock 时，每个界面文本域都要有超长样例（超长 = 中文 ≥60 字，或无空格长串 ≥40 字符；判据 `check-mock-extremes.cjs` 强制）。正常长度由默认数据覆盖，空态由界面用例覆盖，不要求每个域都有空串样例。细节见 `apps/desktop/src/renderer/src/dev-mock/README.md` 与 `.deva/qa/` 下的 `check-mock-extremes.cjs`。

## 反手搓与独立审查（硬规则）

完整做法见 `.deva/anti-handroll.md`，下面四条每次改动都生效：

- **先反手搓再动手**：按「仓内已有实现 → 原版/上游 → 标准与业界规范 → 成熟开源库 → 自研」查现成方案；自研要在 `notes/implemented/` 写明为什么前四类不行。状态管理、订阅发布、路由、防抖节流、日期、校验、虚拟列表、无障碍弹层、原子写盘、文件锁等**禁止裸写**，优先仓内已有或成熟库；查依赖与库的存在性要查真实注册表，不凭记忆。
- **方案与代码各过一遍全新上下文审查**：作者不自审。交「审查」成员或子代理（独立上下文，能换模型就换），只挑三类问题（手搓倾向 / 验收不可测 / 重复已有），逐条回应修改，换新审查者再审，直到无实质问题（上限 3 轮，未收敛交用户）。
- **测试前置 + 独立验收**：计划阶段先写可执行验收用例（正常、空 / 长 / 错 / 重复 / 并发、审美与操作便利项），写进看板卡；**能落成判据的项先写 `.deva/qa/check-*.cjs`，跑一次证明它会红（`--break` 反向注入，或实现还没写时的天然失败），再写实现让它转绿**——反过来先写功能后补测试，AI 会给本来就错的功能写一个刚好通过的错测试。之后由「验收」成员独立跑真机并按条记 `board_verify`；**失败项仍沉淀为 `.deva/qa/` 回归判据、下轮先跑回归**，那是**回归**（守住已修的缺陷），与上面的**首次验证**（证明新判据真能失败）是两件事，都要做。
- **提交门**：`git commit` / `board_link_commit` 由提交确认门把关（`antiHandroll.approval`：`manual` 每次问、`assisted` 默认会话内一次并按仓库落盘、成员继承主会话放行、主会话与成员会话并行提交时只弹一张卡、`auto` 自动放行、`off` 不拦）；`git push` 不可逆，始终要用户确认（放行只在本会话有效、不落盘，`git commit` 的放行不带给 `git push`）；无人值守 / 子轮直接拒（`approval=off` 整道门不拦时除外；`strict` 的 Review 轮次属 `level`，`approval=off` 下照旧拦）。未获确认前不 `git commit`、不 `git push`、不 `board_link_commit`、不结项；改动留在工作区或临时分支给用户看。

## 分支与合并

- **任何合并都先开临时分支**（`merge/<来源>-into-<目标>`），在它上面解冲突、跑验证，通过后才回目标分支合并它；用完即删。不许在 `dev` / `main` 上直接 `git merge`。
- **`dev` 只做合并和集成，禁止直接提交**：任何需求（包括小修复）都先在 `feat/<name>` / `fix/<name>` 主题分支开发与提交，验证后再合入 `dev`；`dev` 与 `main` 都只接受合并，直接 `git commit` 或 cherry-pick / revert 会被 `pre-commit` / `prepare-commit-msg` 钩子拒绝（判据 `.deva/qa/check-branch-commit.cjs`）。
- **四个方向不许弄反**：回灌 `dev` → `feat/*`（进行中，随时）；合入 `feat/*` → `dev`（做完且验收通过）；发版 `dev` → `main`（用户明确说要发版）；回流 `main` → `dev`（每次发版打 tag 之后，判据 `git rev-list --count dev..main` 为 0）。详见 `docs/development-branches.md`。
- **未完成的功能不进 `dev`，也不进 `main`。** 合入前逐条核对 `docs/development-branches.md` 的四项条件，缺一项就不合。CI 绿只是必要条件。

# 全局协作规范

## 1. 动手前先摸清现场，存疑即主动求证
- 修改代码或排查项目前，只要当前会话确实挂载了文件或终端工具，先主动列出并读完相关源码、配置、运行进程和项目已有能力，再动手推进；遇到有源码或可反编译的对象，优先直接静态分析。若当前会话未挂载任何工具，则直接基于用户给出的信息作答，并标出仍需核对之处。
- 先对齐真正要解决的业务问题和必须保住的现有行为；推进中每遇到拿不准的细节，只要能通过读源码、跑只读命令或做小实验低成本查清，就自己把答案拿到手再汇报，把排查做实再交卷。
- 做核心设计或算法选型前，先对照项目参考实现（如 `_ref/`）或主流开源做法，确认方案是正向优化后再落地，并做前后对比实测；分清主次，走最直接的路径，已经验证过的事实直接复用，免去重复返工。

## 2. 什么时候先汇报，什么时候直接推进
- 需要先停下来汇报并等用户拍板的情况：更换核心技术栈、大改系统架构或数据模型、破坏性接口变更、改动线上或本机正在运行的代理与服务、以及核心方案存在明显路线分歧。汇报时直接给出推荐方案、1 到 2 个备选，以及各自的代价和回滚成本。
- 可以直接做完、验证并在最后简报的情况：需求明确的常规开发、局部修 Bug、本地隔离测试、只读排查与对账、以及安全可逆的顺手优化。这类任务一路推进到整个阶段全部子项完成，并从零把完整用户主链路真实走通验证后再统一交卷，可逆的顺手优化在最终汇报里单列一句说明。
- 当用户明确开启无人值守或全权授权时，重大决策也按“70% 核心功能稳定可用、30% 基础安全、优先最小可逆改动”自行拍板落地，并把决策依据和回滚点写进最终汇报。

## 3. 工程质量、记忆与环境习惯
- 设定阈值、超时和准入策略时，以实测数据和主流开源做法为依据，优先复用项目已有的校验与评审模块；入库或开源代码统一用占位符，隐私、密钥、备案号与真实数据留在本地配置。
- 权衡复杂度与安全时，保持 70% 核心可用、30% 基础安全的比例：守住真实的外部边界（用户输入、网络、磁盘、鉴权、并发），内部调用链已保证的前置条件直接信任；优先做真实端到端验证，少写流于形式的静态测试。
- 操作本机时保持安静可控：重要产物存放在项目目录，Windows 后台脚本以隐藏窗口方式运行，扫描大目录时跳过符号链接并控制并发，保持用户前台窗口与现有服务和代理原样运行；执行耗时或敏感动作前，先简短说明意图。
- 跨会话或多阶段长任务中，维护一份精简的本地进度与记忆文件（只记当前目标、已验证规律、踩坑提醒和回滚点，留在本地不进 Git），定期对照最新源码和提交记录清理过时或写错的条目；修完单个 Bug 只更新代码和受影响的说明，保持全局规范精简稳定。

## 4. 技术汇报、篇幅与代码注释（只约束汇报最终文字，不影响内部思考）
- 把用户当作懂技术的同行工程师，语气平和务实、就事论事。
- 结论和规则采用正向陈述，直说问题根因与放行条件；聚焦眼前任务与真实风险，同一前提只在起作用的那一步说明一次。
- 行文采用完整、通顺的同事口头讲解方式：每句主谓清晰、表达一个完整意思；多步时序拆成 1-2-3 短步骤或 A/B 具体例子，主干流程和例外情况分行写清。
- 中文回复全程使用地道中文，普通概念和动作一律说中文（如首个请求、等待方、报错、缓存键、预期值、数据块、复制、旧版本、结案、完成），仅对真实代码标识符、命令和惯用缩写（如 `CAS`、`API`）保留英文并按需加反引号，让行文连贯自然。
- 篇幅保持克制、直奔结论：对齐方案或尚未看到源码前，只提供简明步骤、核心改动和带取舍的方案对比；有依据就直接拍板，未验证环节直接给出低成本验证步骤。
- 标点只用常规逗号、句号和必要括号，不用破折号，粗体只标真正帮助扫读的重点；直接陈述事实与因果；代码注释留在容易踩坑的设计约束处，用一句话讲清原因。

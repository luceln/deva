# 决策记录索引

规则见 [AGENTS.md](AGENTS.md)。**`archived/` 只读、不当现行依据。**

## implemented —— 已落地，可作现行依据

| note | 讲了什么 | 落地证据 |
|---|---|---|
| [worktree 并行开发规格](implemented/2026-11-18-worktree-parallel-spec.md) | 新建会话可选位置、独立 worktree、最小合并；取代 v3 口径与 v4 验收两份 | `main/services/worktree/` 15 文件、`preload/worktree.ts`、`WorktreePane.tsx` |
| [worktree 根目录自定义](implemented/2026-11-23-worktree-root-custom.md) | 根可设、创建限根内、删除不删根外、老记录放行并标注 | `worktree/root-setting.ts`、`precheck.ts:232` `path-outside-root`、`e84e564` + `cda8759` |
| [模型失效 UI 恢复](implemented/2026-11-18-model-swap-ui-restore.md) | 上游重写模型面板后，把失效标红 + 批量替换接回 `ModelPanel.tsx` | `ModelPanel.tsx:13-22,113-120`、`ModelSwapDialog` 已挂载 |
| [导入功能提交拆分](implemented/2026-11-18-import-commit-plan.md) | 按小步原则把导入功能拆成 6 个可独立回退的提交 | `importer-source-dir.ts`、`importer-target.ts`、`invalidateIndexOnly()`、`copyFileFresh` |
| [判据被注释骗过](implemented/2026-11-23-qa-comment-trap.md) | 正则断言先剥注释再匹配；元判据三态查假绿；`\|\|` 兜底本身是假绿来源 | `.deva/qa/lib/strip-comments.cjs`、`.deva/qa/check-qa-no-comment-trap.cjs`（15 脚本 45 PASS） |
| [查重只拦新增](implemented/2026-11-23-duplication-gate.md) | jscpd baseline 拦新克隆；**`exitCode:1` 会让 `--fail-on-new-clones` 失效** | `.jscpd.json`（无 exitCode）、`.jscpd-baseline.json`（41 指纹）、`check-duplication.cjs`、`pnpm check:dup` |
| [项目说明沿目录链注入](implemented/2026-11-23-project-doc-chain.md) | 向下扫 6 层、64KiB 预算、超限整份丢弃最宽的；单份注入逐字节不变 | `project-doc.ts` 的 `loadProjectDocChain` / `budgetProjectDocChain`、`check-project-doc-chain.cjs`（30 PASS） |
| [结项产物流回成项目记忆](implemented/2026-12-05-closeout-knowledge-reflow.md) | 结项四组原本 AI 读不到（`tools.ts` 里 `closeout` 命中 0 次）。P0 把 `improve1`/`improve2` 回流成项目记忆（**B 优先：交回原会话；会话不存在才回退主进程**，忙时靠 `historyLocked()` 留队列不降级）；P1 让 `stable` 两组经 `board_get`/`board_search` 按需可查，**`board_list` 过滤不动** | `board-closeout-memory.ts` 的 `reflowCloseoutToMemory`、`board-ipc.ts:298`、`tools.ts:2164`/`:2289`、`closeoutItems` 搬到 `shared/board-protocol.ts:303`、`check-closeout-reflow.cjs`（30 PASS） |
| [结项改走会话内嵌卡 reqcloseout](implemented/2026-12-05-closeout-inline-card.md) | **完全取代**旧的「全屏结项屏 + 主进程自拼 `streamChat`」。结项按钮跳该卡会话（有则复用、无则新建）→ AI 在 `runTurn` 里 `board_get` 读卡 → 调 `board_propose_closeout`（不写盘）出 `reqcloseout` 内嵌卡 → 人确认 → `resolveCloseout` 写板 + 回流记忆。**零自拼请求**；换列 `wake:false` 存队列、结项 `wake:true` 实时 | `tools.ts` 的 `runBoardProposeCloseout`、`board-closeout-launch.ts`、`req-resolve.ts:411` 的 `resolveCloseout`、`chat-display.ts:568`；删 `board-closeout-ai.ts`/`-parse.ts`/`BoardCloseout.tsx` |
| [待确认区统一停靠输入框上方](implemented/2026-12-13-pending-dock-above-composer.md) | 待确认卡（C/D/F/G）统一搬输入框上方停靠区、一个高度预算；矮屏 620 进 / 660 出自动收成一行、手动展开后保持；G 结项卡不再浮动，`displayOf` 不搬块 | `PendingDock.tsx`、`use-pending-dock-narrow.ts`、`redesign.css`、`chat-display.ts`；`check-closeout-display.cjs` 第 4 节 + `break-closeout-norefloat.cjs` |
| [评论分待处理与记录型](implemented/2026-12-17-comment-blocking-vs-record.md) | 门禁只数未解决的**待处理**一级评论，`resolved` 回归讨论闭环；AI 写的评论恒记录型（可关自己的）、只能由人升级；唤醒队列只收待处理一级，人回复时入队那条一级；界面切换只在未解决非系统留痕评论上出现 | `shared/board-protocol.ts` 的 `isBlockingComment`、`board-gates.ts`、`board-comment.ts` 的 `setCommentBlocking`、`board-comments-queue.ts`、`check-board-comment-blocking.cjs`（105 断言 / 18 注入） |
| [会话侧最近事项总览](implemented/2026-12-13-session-items-overview.md) | 侧栏整列替换（`archiveView` 同构）、零布局改动；第一步只做 `items:overview` 只读聚合（不用 `listCards`，用 `allCards`+`listClosed`，阈值只 `STALE_DAYS`）；矮屏完成组 20vh、折叠「… N 条」 | `items-overview.ts`、`shared/items-overview.ts`、`ItemsOverviewPane.tsx`、`use-items-overview.ts`、`Rail.tsx` |
| [提交卡号可选、取消 `[skip-board]` 标记](implemented/2026-12-18-commit-card-optional.md) | 提交无卡号时就不写号，不另造豁免标记；卡号只用于按号自动挂卡 | `AGENTS.md`、`board-commit-parse.ts`、`.deva/qa/check-commit-capture.cjs` |
| [函数大小棘轮](implemented/2026-12-27-function-size-gate.md) | 函数 ≥150 行走基线棘轮只拦新增（存量 157 个全进基线）；不装 eslint 的理由见 proposed 的防静默失败那条；卡面三小标题只进 `board_create`/`board_update` 工具描述、不新增字段 | `.deva/qa/check-function-size.cjs`、`.function-size-baseline.json`、`.deva/qa/check-card-desc-headings.cjs`、`tools.ts` 的 `CARD_DESC_HEADINGS_RULE` |

## rejected —— 讨论过，决定不做（别再重提）

| note | 否了什么 | 什么时候才该重看 |
|---|---|---|
| [不做代码符号索引](rejected/2026-11-23-code-symbol-index.md) | 不上 tree-sitter / ast-grep / repomap；dsh 11 万行也不做 | 单文件 1500 行变普遍，或 `AGENTS.md` 能力表涨到 30 行以上 |
| [不做动态补读目录说明](rejected/2026-11-23-project-doc-dynamic-read.md) | 不接 `touchedPaths` 到 `agent-loop.ts`；当前 +3.3k token 可接受 | 预算开始被触发（出现「因超预算未注入」） |
| [不做靠界面横幅防看板损坏](rejected/2026-12-03-board-corrupt-ui-hint-as-defense.md) | 界面提示拦不住用户建卡，是伪防御；改由 `persist()` 拒绝覆盖 + 备份原文件 | 需要让用户知道「写盘被拒」时，由后端在失败点广播，而不是界面猜健康态 |

## proposed —— 还没（完全）落地

| note | 讲了什么 | 卡在哪 |
|---|---|---|
| [模型切换验收清单](proposed/2026-11-18-model-swap-acceptance.md) | 反推出的「做对了长什么样」，A 42 条 + B 9 条 | 主功能已在，但 **B1（左侧列表标红）未做**（`detectAllBrokenRefs` 零调用）；断言未逐条跑过 |
| [防静默失败机制](proposed/2026-11-18-mechanism-against-silent-failure.md) | 6 条机制防「不报错但没生效」 | 机制 1 已进 `LESSONS.md`；**机制 2 的 `scripts/check-silent-failure.mjs` 不存在** |
| [分阶段规则对照](proposed/2026-11-18-rules-by-phase.md) | magpie 按任务阶段定规则的方式，对照本仓 8 个成员 | 是调研不是规则；引用前先确认是否已进 `AGENTS.md` |
| [最近事项一句话化（阶段 A + 模型配置）](proposed/2026-12-17-items-sentence-overview-phase-a.md) | 部分取代 [会话侧最近事项总览](implemented/2026-12-13-session-items-overview.md) 的三组口径：事项一句话 + 状态位 + 可展开关联卡/会话；阶段 A 只出渲染层 + mock；新增 `config.json` 的 `items.modelRef`（未设 = 默认激活模型）；**模型调用复用原版 `compaction.summarize`（只加一行 export），不另造抽象** | 待用户拍板：4 个待拍板点未逐条答复；阶段 A 界面未出 |
| [二开重复实现盘点 + 旧模型调用收口](proposed/2026-12-17-dedup-reuse-upstream.md) | 只读盘点：A 表列二开重复实现原版能力（列名 i18n 双套、mock 门禁副本、空模型壳等）；B 表列 5 处 `streamChat`/`askMemoryModel` 的归属与处置——**二开自写模型调用仅 `board-closeout-memory.ts:272` 一处**，3 处原本就是上游原版（`git.ts`/`compaction.ts`/`memory-consolidate.ts`）不迁；补充 phase-a 第 7 节，不取代 | 待拍板：A4/A9/A2 是否做；`board-closeout-memory` A 路要不要迁（单卡） |
| [最近事项去重与合并业界调研](proposed/2026-12-17-items-dedup-industry.md) | 调研 GitHub / Linear / GitLab / Notion / Slack / Jira / Asana / ClickUp / incident.io / Android / GetStream 对「同一对象多处出现」的处理；结论：**按对象身份（`card:<id>` / `session:<id>`）在主进程合并，状态取最紧急（固定优先级），原因与引用全保留可展开，摘要按合并后的事实生成，不做语义合并**；补充 phase-a 的 `dup` 情景，不取代 | 待用户拍板去重规则；阶段 B 主进程实现 |
| [需求交付闭环：上下文、质量护栏与反馈（统一方案）](proposed/2026-12-20-unified-delivery-loop.md) | 把 #100 反手搓质量护栏、知识平台（#106）与淘天文章的四层架构合成一条闭环：L1 上下文输入 → L2 流程编排 → L3 工具执行（工具调用前拦截、结构化输出校验、就绪定义、生成—评审循环、独立验收、人工审批门）→ L4 反馈学习；上下文简报 / 确认点 / 留痕 / 验收账 / 遥测日志各只留一份；列清文章里 Deva 不采纳或不适用项（TDD、git hook、独立环境、发布观察）；拆成六张卡与一期顺序；全文用中文业界概念 | 待用户拍板 5 条默认值；#107–#110 已转正式卡 |
| [应用内嵌知识模块：需求入口三路检索 + 存量知识](proposed/2026-12-20-knowledge-platform.md) | Deva 内置模块（与看板同级）：需求入口固定触发本地/存量/网络三路检索，出短 brief + 指针 + 缺口；存量知识带来源、验证状态、复审日、取代链，写入需人确认；不动记忆系统、不建符号索引、不改主循环每轮注入、网络检索走 anysearch 的 `site:` 限定源 | 草稿卡 #106 待确认；6 条待拍板默认值未答复 |
| [把反手搓从文档变成工具层门禁（#100 重写方案）](proposed/2026-12-20-anti-handroll-gates.md) | 旧方案靠提示词注入被手机端骨架证伪；改为工具层四道门（结构化 `research_brief` + 写前门 + 原版对照门 + 四段与验收前置）+ 审查循环 + 验收循环 + 度量；逐条对应反手搓八节并列出 5 条缺口 | 待用户拍板 7 条默认值；卡 #100 仍停「澄清确认」 |

## archived —— 冻结历史，不当依据

| note | 为什么冻结 |
|---|---|
| [worktree 验收清单 v4](archived/2026-11-18-worktree-parallel-acceptance-v4.md) | 完全取代：有效断言已并入规格 |
| [worktree 口径 v3](archived/2026-11-18-worktree-parallel-scope-v3.md) | 完全取代：口径已并入规格 |
| [会话二开复盘](archived/2026-11-23-session-retrospective.md) | 某段会话的历史复盘，不描述当前状态 |
| [结项候选 · AI 生成方案](archived/2026-12-04-closeout-ai-candidates.md) | 完全取代：被 [结项改走会话内嵌卡](implemented/2026-12-05-closeout-inline-card.md) 取代（全屏页 + 主进程自拼请求已废） |

## 不属于 note 的文档

| 文件 | 为什么不是 note |
|---|---|
| `.deva/design-system.md` | 活文档：界面规范随设计变，不是一次决策 |
| `.deva/qa/*.cjs` | 可执行检查脚本，不是记录 |
| [`docs/postmortem/`](../docs/postmortem/README.md) | 事故复盘：记「什么坏了、防线为何没拦住」，不是决策取舍 |

一次性的排查记录、临时脚本、补丁包不进这张表：它们**用完即删**，不留在仓库里。

## 怎么新增一条

1. 先在 `implemented/`、`proposed/`、`rejected/` 搜同一主题的旧 note
2. 有完全取代 → 旧 note 移进 `archived/` 并加一行头部说明（正文不改）
3. 有部分取代 → 旧 note 留原处，两边互相链接
4. 决定**不做**的写进 `rejected/`，并写明「什么情况下该重新评估」——不是永远钉死
5. 写完更新本索引
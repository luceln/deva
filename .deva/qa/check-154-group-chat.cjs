#!/usr/bin/env node
/**
 * #154 判据：群聊 + 并行开发（以团队群为入口，加入团队即开工作区）。
 *
 * 方案全文：`notes/proposed/2026-12-24-group-chat-team-worktree.md`。
 * 卡面 12 条验收标准逐条落到下面的矩阵里（`MATRIX` 是唯一事实源：`--list` 打印它，
 * 每个 id 都必须有对应的 `check()`，声明了却没断言会判 FAIL）。
 *
 * ## 现在是什么状态
 *
 * #154 实现已落地（主进程 + 界面），**50 条真断言 + 1 条显式 SKIP**：
 *   · 协议 / 文本 / 纯函数：读源码（剥注释）或打包后真调；
 *   · 服务：真跑 `chat.ts` 的 `registerChatIpc`（electron 桩收 ipcMain.handle），真实临时
 *     DEVA_HOME + 临时 git 仓库，落盘后回读；
 *   · 界面：esbuild 打 `renderer/src/main.tsx`（dev-mock 假桥）→ headless Chrome 真渲染，
 *     量 DOM 与几何（不靠预览服务）。
 *
 * ## 唯一一条 SKIP：M2（待群分发工具解禁后补）
 *
 * M2「原会话内成员不升级为群里的团队、群分发不派给它们」只有前半条断得到（`teamsOf` 只认
 * `team: true`，已断）；后半条要等主进程的群分发工具（`group_dispatch`）解禁回来——它已按
 * 用户叫停回退，`planGroupDispatch` 不收 `team` 参数、没有「派给会话内成员被拒」这个落点。
 * SKIP 会打印原因并在汇总行单列，**不计 PASS**；解禁后把 `skip('M2', …)` 换回 `check('M2', …)`。
 *
 * ## 两档专属断言（方案「怎么验证」点名，必须成对）
 *
 *   交差档（`wake: group`，或 `wake: never` + `code_change: true`）：**不得**出现团队以自己身份
 *   直接贴的结论（G2），**必须**出现群管理汇总（G3）；
 *   发言档（`wake: never` 且不涉代码改动）：团队发言以团队身份直连群（W2）、不经群管理转述（W3）。
 *   只断言一边会把另一档改坏而不自知 —— 所以反向注入也成对：
 *   `--break=report-direct`（交差档当发言档直连）打红 G2/G3（连带 F6、T2），
 *   `--break=speak-via-manager`（发言档也被群管理吞掉）打红 W1/W2（W3 守形状，这种注入下群里
 *   没有群管理回复，它保持绿——原因写在 W3 上方）。
 *
 * ## 反向注入（`--break=<名>`，逐条必须真红；预期外的红报 EXTRA 判失败）
 *
 * 注入的做法：把 `BREAK_ANCHOR` 里那处源码改掉（命中必须恰好 1 次），静态断言与打包都看改后的
 * 源码。每条注入都先证明它能打红自己那几条，再要求其余断言保持绿。
 *
 * ## 第 13 组（S1–S7，审查必修 2 / 建议 3 补的判据）
 *
 *   · S1–S3 真跑 `chat:stop-member`（`registerChatIpc` 注册的那个 ipcMain handler）：摆忙态
 *     （busySessions + activeTurns 的 AbortController + openTasks + backgroundSubagents），
 *     断言回合真被 abort、openTasks 清空并落盘、tasks 回读、removed 不动、边界回 `{ok:false}`；
 *     `remaining` 只能静态断（行为上恒 0，分不出「回读」和「total - stopped」）。
 *   · S4–S5 打包后真调 `parseReplyChecks` / `parseReplyLinks` / `buildReportBlock` / `parseReportBlock`。
 *   · S6–S7 回传格式残留：S6 = parseReplyChecks 剥掉五类前缀（验证/判据/测试/实测/校验）只留正文，
 *     buildReportBlock 不再出「判据：验证：」「判据：判据：」叠字；S7 = report_to_main / reply_task
 *     描述交代「做了什么 / 遇到什么 / 怎么解决」行首词（与 parseReplySteps 白名单一致）。
 *   · 反向注入：`stop-no-abort`（不 abort 回合 → S1）、`stop-keep-tasks`（不清 openTasks → S1）、
 *     `stop-fake-remaining`（remaining 用 mine.length - stopped → S3 静态断言）、
 *     `checks-drop-fence`（不跳代码块 → S4）、`checks-drop-parse`（不认「判据：」行 → S5）、
 *     `checks-keep-prefix`（parseReplyChecks 不剥前缀 → S6 叠字回潮）。
 *
 * ## 按实现校准过的断言（与方案文字的偏差，逐条在回报里说明）
 *
 *   · X5 断的是 `backfillWorktree` 的冲突（团队分支回灌 dev 冲突），不是 `mergeWorktree`；
 *   · 删群走 `detachTeamSessions`（只清 parentId，不 purge 团队会话）——R2 就断这个；
 *   · G4（会动代码必建卡）断在**群提示词**上：主进程的群分发工具已按叫停回退，`planGroupDispatch`
 *     不收 `codeChange`，这条规则当前唯一落点是 `chat-prompts.ts` 的 `GROUP_NOTE_154`（断的是
 *     真拼出来的 `systemPrompt`，不是源码常量名）；
 *   · 界面这一轮已从骨架变成真弹层（`GroupDialogs.tsx`）：「加入团队」入口从头部挪到了输入框
 *     左下角（占原「新工作区」的位置），U3 不写死位置，只在会话视图的可点控件里找它；
 *     dev-mock 的会话 id / 标题都不写死，从假桥 `listSessions()` 现取（`group === true` 认群）；
 *   · `member_send` 对正忙成员是插入（`insertMessage`），C2 用 `markInsertableForTest` 摆出
 *     「有一轮在接受插入」的状态。
 *
 * 用法：
 *   node .deva/qa/check-154-group-chat.cjs            # 正常跑
 *   node .deva/qa/check-154-group-chat.cjs --list     # 只打印用例矩阵
 *   node .deva/qa/check-154-group-chat.cjs --break=report-direct
 * 退出码：0 全通过（反向 = 预期红的都红了、其余保持绿）；1 有失败 / 注入未就绪 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stub-electron.cjs')
const DIST = path.join(QA, 'dist', 'group-chat-154')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const LIST = process.argv.includes('--list')

/**
 * 用例矩阵（唯一事实源）：id → 验收条目 / 断哪层 / 断言什么。
 * 层：协议=字段与类型、文本=实拼出来的提示词或 i18n 词条、纯函数=打包后真调、服务=真实临时
 * DEVA_HOME 下落盘再读回、静态=样式/源码结构、界面=headless Chrome 真渲染 dev-mock 页面。
 */
const MATRIX = {
  F1: { acc: 1, layer: '协议', label: 'StoredSession 有 group?: boolean 与 baseRepo?: string' },
  F2: { acc: 1, layer: '文本', label: 'member_send 描述写明群聊两档（派任务/交差 wake: group、讨论发言 wake: never）' },
  F3: { acc: 1, layer: '服务', label: '会动代码的群任务 → 建草稿卡（draft），不静默建正式卡' },
  F4: { acc: 1, layer: '服务', label: '加入团队即自动建 worktree（从 dev HEAD 切 team/<slug>），团队会话 focusRoot 指向它' },
  F5: { acc: 1, layer: '服务', label: '建团队 worktree 的 baseRef 显式传 dev；dev 不存在报错，不静默退回 HEAD' },
  F6: { acc: 1, layer: '服务', label: '主链路走通：交差回流群管理 → 群管理汇总回群 → 出 W4 合并卡 → 合并成功' },

  W1: { acc: 2, layer: '纯函数', label: '群会话 + 发言档（wake: never、不涉及代码改动）→ 判定仍是 never（不被群规则/开关归一成 group）' },
  W2: { acc: 2, layer: '服务', label: '发言档交差后群里出现该团队身份的发言（成员头像/名字）' },
  W3: { acc: 2, layer: '服务', label: '发言档不经群管理转述：群里不新增群管理汇总条' },
  W4: { acc: 2, layer: '服务', label: '发言档（纯讨论）不建卡：看板卡数量不增' },

  G1: { acc: 3, layer: '纯函数', label: '群会话 + 交差档（wake: group）→ 判定是 group' },
  G2: { acc: 3, layer: '服务', label: '交差档下群消息流不得出现团队以自己身份直接贴的结论' },
  G3: { acc: 3, layer: '服务', label: '交差档下群消息流必须出现群管理汇总，且两团队只出一条（不逐条刷）' },
  G4: { acc: 3, layer: '文本', label: '交差档（会动代码）必建卡：群提示词写明「会动代码 / 产出交付物的事必须先有看板卡」' },

  E1: { acc: 4, layer: '文本', label: 'i18n 有空群提示「先加入团队」类文案，中英同键' },
  E2: { acc: 4, layer: '服务', label: '空群（无团队）发言 → 回该提示，不派单、不建卡' },

  L1: { acc: 5, layer: '静态', label: '群消息气泡防横向溢出样式（overflow-wrap / min-width: 0，消息流纵向滚动）' },
  L2: { acc: 5, layer: '界面', label: '真机超长样例：群消息流 scrollWidth ≤ clientWidth + 1，无横向溢出' },

  X1: { acc: 6, layer: '服务', label: 'worktree 创建失败 → 回滚成员创建（成员名单与成员会话都不留痕）' },
  X2: { acc: 6, layer: '服务', label: '失败文案不含 worktree 术语（「为团队准备工作副本失败」类）' },
  X3: { acc: 6, layer: '服务', label: '失败后可重试：第二次同一操作成功建出成员 + worktree' },
  X4: { acc: 6, layer: '服务', label: '非 git 项目建群 → 给提示（不崩、不留半成品）' },
  X5: { acc: 6, layer: '服务', label: '合并冲突 → 阻断并给涉及路径（不自动 abort/reset）' },

  D1: { acc: 7, layer: '服务', label: '同一句重发判「追加」：看板卡不新建（卡数不变）' },
  D2: { acc: 7, layer: '服务', label: '重复点「加入团队」→ 只有一个 worktree、一条 team 分支、成员名单不重复' },

  C1: { acc: 8, layer: '服务', label: '两团队的 worktree 路径与分支互不相同、互不影响' },
  C2: { acc: 8, layer: '服务', label: '同一团队派第二单 → busySessions 串行（插入当前轮，不并行两轮）' },
  C3: { acc: 8, layer: '服务', label: '同一 worktree 不被两个会话占用（同群第二团队指向同一 worktree 必须被拒，不能只靠 checkWorkspaceFree 的同树放行）' },

  T1a: { acc: 9, layer: '纯函数', label: '群会话显式关掉开关（memberWakeReport: false）→ memberWakeReportOn 仍 true' },
  T1b: { acc: 9, layer: '纯函数', label: '全局默认关 + 群会话未显式设 → memberWakeReportOn 仍 true' },
  T2: { acc: 9, layer: '服务', label: '群会话 + 开关关 + 交差档 → 仍回流群管理（群流无团队直连）' },

  U1: { acc: 10, layer: '界面', label: '新建会话菜单有「团队群」' },
  U2: { acc: 10, layer: '界面', label: '会话菜单有「转为团队群」' },
  U3: { acc: 10, layer: '界面+服务', label: '「加入团队」入口（群会话与空群都看得见、普通会话看不见）点了弹两路弹层（新建团队 / 拉已有会话），两路服务侧都通' },
  U4: { acc: 10, layer: '界面', label: 'Composer 原「新建工作区」按钮已隐藏（同位置挂载工作区胶囊还在）' },
  U5: { acc: 10, layer: '界面', label: '群会话行上有「群」标记，非群会话没有' },

  M1: { acc: 11, layer: '服务', label: '转为团队群保留历史（messages 不变）与原有成员' },
  M2: { acc: 11, layer: '服务', label: '原会话内成员不升级为群里的团队、群分发不派给它们（group_dispatch 工具登记并可调）' },
  M3: { acc: 11, layer: '服务', label: '转换后 group === true 与 baseRepo 落盘（读会话 JSON）' },

  R1: { acc: 12, layer: '服务', label: '删团队后 worktree 目录与分支保留' },
  R2: { acc: 12, layer: '服务', label: '删群后 worktree 目录与分支保留' },
  R3: { acc: 12, layer: '服务', label: '另给删除入口：worktree:remove 默认保留分支' },

  /* ── 审查必修 2（#154 独立审查「验收不可测」）：chat:stop-member 的主进程实现 ── */
  S1: { acc: 13, layer: '服务', label: 'chat:stop-member 停掉在忙的团队：turnAborted=true、openTasks 清空并落盘、tasks 回读 total/stopped/remaining 正确、removed 不动' },
  S2: { acc: 13, layer: '服务', label: 'chat:stop-member 边界：成员不在名单 / 已 removed 回 { ok:false, turnAborted:false, tasks 全 0 }；空闲成员回 ok:true、turnAborted:false' },
  S3: { acc: 13, layer: '服务', label: 'chat:stop-member 的 remaining 是真回读 backgroundSubagents（另一会话的任务不算进来、已叫停的不算 remaining）' },
  /* ── 审查建议 3：MemberReport.checks / links 零判据 ── */
  S4: { acc: 13, layer: '纯函数', label: 'parseReplyChecks / parseReplyLinks：代码块跳过、上限 5、截断 200、去重、句末标点与 markdown 链接' },
  S5: { acc: 13, layer: '纯函数', label: '回传块写→解析→再写幂等；老回传块（无 判据：/链接： 行）解析给空数组不炸；缺字段的老调用方不崩' },
  S6: { acc: 13, layer: '纯函数', label: 'parseReplyChecks 剥掉五类前缀（验证/判据/测试/实测/校验）只留正文，buildReportBlock 不再出现「判据：验证：」「判据：判据：」叠字' },
  S7: { acc: 13, layer: '文本', label: 'report_to_main / reply_task 描述含「做了什么 / 遇到什么 / 怎么解决」行首词提示，与 parseReplySteps 白名单一致' },

  /* ── 主进程补齐：群管理三通道 + preload 暴露（补齐前真按钮会「当前版本不支持」）── */
  H1: { acc: 14, layer: '静态', label: 'preload 暴露 stopMember / renameTeam / setGroupPersona / setGroupTeamLimit，MemberMeta 声明 team?: boolean' },
  H2: { acc: 14, layer: '服务', label: 'chat:rename-team 改团队名：成员台账名与团队会话标题一起改并落盘；团队不在群里 / 非群会话被拒' },
  H3: { acc: 14, layer: '服务', label: 'chat:set-group-team-limit 改团队数上限：1..MAX_MEMBERS 整数接受并落盘；0 / 超界 / 小数 / 非群被拒' },
  H4: { acc: 14, layer: '服务', label: 'chat:set-group-persona 覆盖群会话 personaId（已绑定的旧值也覆盖）并落盘；角色不存在 / 非群被拒' },

  /* ── 独立审查三项阻塞（#154 reviewer blockers）：已有会话入群失败不丢历史 / 移除后同名恢复 parentId / 转群后团队仍管得动自己班子 ── */
  RB1: { acc: 15, layer: '服务', label: '拉已有会话进群、建工作副本失败：原会话历史与落盘都保留（不误删），只摘掉台账与 parentId' },
  RB2: { acc: 15, layer: '服务', label: '移除成员再同名恢复：成员会话重新挂回主对话（parentId 落盘恢复），不再顶层孤立' },
  RB3: { acc: 15, layer: '纯函数+服务', label: '团队会话角色识别：团队保留自身班子工具（create_member 可用），普通成员 / fork 仍收窄' },

  /* ── 群管理统一发起合并 / 回灌（group_merge，唯一新增跨层工具契约）── */
  GM1: { acc: 16, layer: '服务', label: 'group_merge 工具登记 + 仅群会话注入 + 道具真调得动' },
  GM2: { acc: 16, layer: '服务', label: 'group_merge action=backfill：dev→团队回灌成功并清理落后通知；冲突明确报告且保留现场' },
  GM3: { acc: 16, layer: '服务', label: 'group_merge action=request：为团队出合并确认（W4 回传卡），不自己跑 git merge；非群 / 非团队被拒' },
  GM4: { acc: 16, layer: '服务', label: 'group_merge request 在「群管理自己的忙碌回合」里调：回传块落成正式消息（不被 takeNotices 吃掉）、同回合判断与拍板都可用、普通通知不丢、不重复块 / 不重复 wake' }
}

const BREAKS = ['report-direct', 'group-toggle', 'no-worktree', 'no-rollback', 'dup-dispatch', 'speak-via-manager', 'stop-no-abort', 'stop-keep-tasks', 'stop-fake-remaining', 'checks-drop-fence', 'checks-drop-parse', 'checks-keep-prefix', 'rb-created-true', 'rb-restore-parent', 'rb-member-role', 'gm-catalog', 'gm-no-forget', 'gm-skip-gate', 'gm-take-block']
/**
 * 每条反向注入必须变红的断言 id（按实际行为校准：只列真正依赖被改那处的断言）。
 * 预期外的红报 EXTRA 判失败；预期内却没红也判失败。
 */
const BREAK_WANT = {
  /* 交差档被当成发言档直连：回流没了，所以主链路（F6）、群流（G2/G3）、开关关那一档（T2）都红 */
  'report-direct': ['F6', 'G2', 'G3', 'T2'],
  /* 群会话不再恒回流：两条纯函数断言红。T2 走的是 wake:'group' 的派发，不依赖这处开关归一，保持绿 */
  'group-toggle': ['T1a', 'T1b'],
  /* 入群不建 worktree：地基塌了，所有「worktree 真建出来了 / 真用得起来」的断言一起红（U3 也带服务侧那一路）。
     RB1 / GM2 / GM3 也因这同一处故障红（已逐条核过失败原因，不是新缺陷）：
     RB1 = 建 worktree 被注入成「成功」→ joinTeam 不回失败，回滚那条路走不到；
     GM2 = 团队 focusRoot 落到主仓库本身（不是已登记 worktree）→ backfill 回 not-a-worktree；
     GM3 = 同上，worktreeMergeGate 认不出成员在 worktree 里 → 门控不出卡。 */
  'no-worktree': ['C1', 'F4', 'F5', 'F6', 'GM2', 'GM3', 'R1', 'R2', 'R3', 'RB1', 'U3', 'X1', 'X2', 'X3', 'X5'],
  /* 失败不回滚：X1（留痕）与 X3（重试卡在 already）红；RB1 也红（回滚没跑 → 失败后 parentId 没清、台账还在，正是「失败要回滚」那条） */
  'no-rollback': ['RB1', 'X1', 'X3'],
  /* 判重失效：同句重发会再建一张卡 → D1 红 */
  'dup-dispatch': ['D1'],
  /* 发言档被群管理吞掉：W1（纯函数）与 W2（团队身份发言没了）红；W3 守的是形状，这种注入下群里没有群管理回复，它保持绿 */
  'speak-via-manager': ['W1', 'W2'],
  /* chat:stop-member 不中止回合：S1（turnAborted）红 */
  'stop-no-abort': ['S1'],
  /* chat:stop-member 不清 openTasks：S1 红 */
  'stop-keep-tasks': ['S1'],
  /* remaining 拿 total - stopped 算（不是回读）：S3 的静态断言红 */
  'stop-fake-remaining': ['S3'],
  /* parseReplyChecks 不跳代码块：S4 红（代码块里的「验证：…」被收进来） */
  'checks-drop-fence': ['S4'],
  /* parseReportBlock 不认「判据：」行：S5 红（写→解析回读丢了 checks） */
  'checks-drop-parse': ['S5'],
  /* parseReplyChecks 不剥前缀词：回传块重回「判据：验证：」叠字 → S6 红 */
  'checks-keep-prefix': ['S6'],
  /* 审查阻塞1：拉已有会话进群仍错标 created:true → 回滚误删原会话，RB1 红 */
  'rb-created-true': ['RB1'],
  /* 审查阻塞2：同名恢复不补 parentId → 恢复的成员成孤儿，RB2 红 */
  'rb-restore-parent': ['RB2'],
  /* 审查阻塞3：团队按普通成员算 → 丢自身班子工具，RB3 红 */
  'rb-member-role': ['RB3'],
  /* GM1：目录登记成成员 / 子智能体可用 → 闸门集合里没有它，GM1 红 */
  'gm-catalog': ['GM1'],
  /* GM2：回灌成功后不清落后提示 → GM2 红 */
  'gm-no-forget': ['GM2'],
  /* GM3：request 不过门控 → 没改动也出合并确认，GM3 红 */
  'gm-skip-gate': ['GM3'],
  /* GM4：忙碌回合里把带回传块的通知仍折成纯文本（noticeText 丢 reportBlock），复现「被 takeNotices 吃掉」→ GM4 红 */
  'gm-take-block': ['GM4']
}
/**
 * 注入锚点：`{ filter: 文件名, edits: [[原文, 改后], ...] }`。
 * 每条原文必须**命中恰好 1 次**（多一处少一处都直接报错退出，绝不「改到第一处就算」）。
 */
const BREAK_ANCHOR = {
  'report-direct': {
    filter: 'chat-members.ts',
    edits: [
      [
        '  const eff = (d: MemberDispatch): MemberWake => effectiveWake(main, d)',
        "  const eff = (d: MemberDispatch): MemberWake => (main.group === true ? 'never' : effectiveWake(main, d))"
      ]
    ]
  },
  'group-toggle': {
    filter: 'member-wake-report.ts',
    edits: [['  if (session.group === true) return true', '  if (false && session.group === true) return true']]
  },
  'no-worktree': {
    filter: 'team-worktree.ts',
    edits: [
      [
        '  const made = await createTeamWorktree(baseRepo, name, hint)',
        "  const made = { ok: true as const, path: baseRepo, branch: 'team/' + slugOfTeam(name) }"
      ]
    ]
  },
  'no-rollback': {
    filter: 'team-worktree.ts',
    edits: [
      [
        '    // 失败回滚（X1）：成员记录与这一步新建的会话都不留痕，群回到操作前，可重试（X3）\n    rollbackTeamJoin(main, ref, added.created)',
        '    // 失败回滚（X1）：成员记录与这一步新建的会话都不留痕，群回到操作前，可重试（X3）\n    void ref'
      ]
    ]
  },
  'dup-dispatch': {
    filter: 'team-worktree.ts',
    edits: [
      [
        "  const dup = findDuplicateCard({ title, kind: 'req', projectId })\n  if (dup)",
        "  const dup = findDuplicateCard({ title, kind: 'req', projectId })\n  if (false && dup)"
      ]
    ]
  },
  'speak-via-manager': {
    filter: 'chat-members.ts',
    edits: [["  if (main?.group === true && d.codeChange !== true) return 'never'", '  if (false) return \'never\'']]
  },
  /* chat:stop-member 不中止回合（只清任务、不动 turnId） */
  'stop-no-abort': {
    filter: 'chat.ts',
    edits: [
      [
        '      const turnId = busySessions.get(memberSessionId)\n      if (turnId) abortTurn(turnId)\n      if (ref.openTasks?.length || ref.openTask) {',
        '      const turnId = busySessions.get(memberSessionId)\n      if (false && turnId) abortTurn(turnId)\n      if (ref.openTasks?.length || ref.openTask) {'
      ]
    ]
  },
  /* chat:stop-member 不清 openTasks（停完任务还挂着） */
  'stop-keep-tasks': {
    filter: 'chat.ts',
    edits: [
      [
        '      if (ref.openTasks?.length || ref.openTask) {\n        setOpenTasks(ref, [])\n        saveProject(sessionId)\n      }\n      const mine = [...backgroundSubagents.entries()]',
        '      if (false && (ref.openTasks?.length || ref.openTask)) {\n        setOpenTasks(ref, [])\n        saveProject(sessionId)\n      }\n      const mine = [...backgroundSubagents.entries()]'
      ]
    ]
  },
  /* chat:stop-member 的 remaining 拿 mine.length - stopped 算（不是回读 backgroundSubagents） */
  'stop-fake-remaining': {
    filter: 'chat.ts',
    edits: [
      [
        '      const remaining = [...backgroundSubagents.values()].filter(\n        (b) => b.sessionId === memberSessionId && !b.stoppedByUser\n      ).length',
        '      const remaining = mine.length - stopped'
      ]
    ]
  },
  /* parseReplyChecks 不跳代码块（代码块里的「验证：…」也被收进来） */
  'checks-drop-fence': {
    filter: 'members.ts',
    edits: [['    if (inFence) continue', '    if (false && inFence) continue']]
  },
  /* parseReportBlock 不认「判据：」行（写进去的 checks 解析回来丢了） */
  'checks-drop-parse': {
    filter: 'members.ts',
    edits: [['    else if (l.startsWith(R_CHECKS)) {', '    else if (false && l.startsWith(R_CHECKS)) {']]
  },
  /* parseReplyChecks 不剥五类前缀词（回到「判据：验证：」叠字的老形态）→ S6 红 */
  'checks-keep-prefix': {
    filter: 'members.ts',
    edits: [
      [
        "    const body = oneLine(line.replace(/`/g, '')).replace(CHECK_PREFIX_RE, '').trim()",
        "    const body = oneLine(line.replace(/`/g, '')).trim()"
      ]
    ]
  },
  /* 审查阻塞1 反向注入：拉已有会话进群仍错标 created:true → 失败回滚误删原会话，RB1 红 */
  'rb-created-true': {
    filter: 'chat-members.ts',
    edits: [['  return { ref, created: false }', '  return { ref, created: true }']]
  },
  /* 审查阻塞2 反向注入：同名恢复不补回 parentId → 恢复的成员成孤儿，RB2 红 */
  'rb-restore-parent': {
    filter: 'chat-members.ts',
    edits: [['      sub.parentId = main.id\n      if (p.root) sub.focusRoot = p.root', '      if (p.root) sub.focusRoot = p.root']]
  },
  /* 审查阻塞3 反向注入：团队也按普通成员算（旧的 !!parentId 一刀切）→ 团队丢自身班子工具，RB3 红 */
  'rb-member-role': {
    filter: 'member-role.ts',
    edits: [["  return parent?.group === true ? 'team' : 'member'", "  return 'member'"]]
  },
  /* GM1 反向注入：group_merge 在目录里登记成「成员可用 / 子智能体可用」→ 闸门集合里没有它，GM1 红 */
  'gm-catalog': {
    filter: 'tool-catalog.ts',
    edits: [
      [
        "  group_merge: { category: 'edit', subagent: false, unattended: false, member: false }",
        "  group_merge: { category: 'edit', subagent: true, unattended: false, member: true }"
      ]
    ]
  },
  /* GM2 反向注入：回灌成功后不清落后提示 → GM2 的静态断言红 */
  'gm-no-forget': {
    filter: 'group-merge.ts',
    edits: [['    forgetBackfillNotices()\n', '']]
  },
  /* GM3 反向注入：request 不先过合并门控（没改动也出合并确认）→ GM3 红 */
  'gm-skip-gate': {
    filter: 'group-merge.ts',
    edits: [
      [
        "  const gate = await worktreeMergeGate(main.focusRoot, folder).catch(() => ({ show: false as const }))",
        "  const gate = { show: true as const, against: 'dev' }"
      ]
    ]
  },
  /* GM4 反向注入：takeNotices 把带回传块的通知也折成纯文本（noticeText 丢 reportBlock），复现忙碌同回合丢块 */
  'gm-take-block': {
    filter: 'background-tasks.ts',
    edits: [
      [
        '  const held = queue.filter((n) => n.reportBlock)\n  if (held.length) {\n    const cur = heldReportNotices.get(sessionId)\n    if (cur) cur.push(...held)\n    else heldReportNotices.set(sessionId, held.slice())\n  }\n  const plain = queue.filter((n) => !n.reportBlock)\n  return plain.length ? noticeText(plain) : null',
        '  return noticeText(queue)'
      ]
    ]
  }
}

if (LIST) {
  console.log('#154 用例矩阵（id / 验收条目 / 层 / 断言）')
  for (const [id, e] of Object.entries(MATRIX)) {
    console.log(`  ${id.padEnd(4)} 验收${String(e.acc).padStart(2)} · ${e.layer.padEnd(3)} :: ${e.label}`)
  }
  console.log(`\n共 ${Object.keys(MATRIX).length} 条；反向注入：${BREAKS.join(' / ')}`)
  process.exit(0)
}

if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}
if (BREAK && !BREAK_ANCHOR[BREAK]) {
  console.error(
    `反向注入未就绪：--break=${BREAK} 的锚点还是 null。这不是通过。\n` +
      `按 BREAK_ANCHOR 填锚点（带上下文、命中恰好 1 次），再跑一次这条命令确认 ${BREAK_WANT[BREAK].join(' / ')} 变红。`
  )
  process.exit(1)
}

const ACTIVE = BREAK ? BREAK_ANCHOR[BREAK] : null

/** 注入锚点命中计数（必须先证明每处都只命中 1 次，再谈会不会红）。 */
const anchorHits = []

/** 把注入改动应用到一段源码上（命中数必须恰好 1，否则抛错）。 */
function applyAnchors(text, filterName) {
  if (!ACTIVE || ACTIVE.filter !== filterName) return text
  let out = text
  for (const [from, to] of ACTIVE.edits) {
    const hits = out.split(from).length - 1
    anchorHits.push({ filter: filterName, hits })
    if (hits !== 1) throw new Error(`--break=${BREAK} 的锚点在 ${filterName} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(from.slice(0, 60))}`)
    out = out.replace(from, () => to)
  }
  return out
}

/* ── 临时 DEVA_HOME：绝不碰真实 ~/.deva-plus ── */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-154-group-'))
const HOME = path.join(ROOT, 'home')
process.env.DEVA_HOME = HOME
process.env.TEST_HOME = HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
process.env.TEST_APP_PATH = REPO
process.env.ELECTRON_DISABLE_SANDBOX = '1'
fs.mkdirSync(path.join(HOME, 'data', 'chats'), { recursive: true })
fs.writeFileSync(
  path.join(HOME, 'config.json'),
  JSON.stringify(
    {
      models: {
        providers: [{ id: 'p1', adapter: 'openai', apiHost: 'http://127.0.0.1:1', models: [{ id: 'm1' }] }],
        activeModelId: 'p1:m1'
      }
    },
    null,
    2
  )
)

let pass = 0
const fails = []
const skipped = []
const seen = new Set()

function ok(id) {
  pass++
  const e = MATRIX[id]
  console.log(`  PASS ${id} [验收${e.acc}·${e.layer}] ${e.label}`)
}
function bad(id, detail) {
  fails.push(id)
  const e = MATRIX[id]
  console.log(`  FAIL ${id} [验收${e.acc}·${e.layer}] ${e.label}  → ${detail === undefined ? '' : JSON.stringify(detail)}`)
}
/** 单条断言：fn 返回 true 通过；返回其它值失败（带上细节）；抛错也算失败。 */
function check(id, fn) {
  if (!MATRIX[id]) throw new Error(`断言 id 不在矩阵里：${id}`)
  seen.add(id)
  let r
  try {
    r = fn()
  } catch (err) {
    bad(id, `EXC ${err && err.message}`)
    return
  }
  if (r === true) ok(id)
  else bad(id, r)
}

/**
 * 显式跳过一条断言（不是通过）：打印 `SKIP` 行，写明为什么现在断不到、解禁后要补什么。
 * 用在「实现按叫停回退了、落点暂时不存在」这种情形——不计 PASS，也不计 FAIL。
 */
function skip(id, reason, partial) {
  if (!MATRIX[id]) throw new Error(`断言 id 不在矩阵里：${id}`)
  seen.add(id)
  skipped.push(id)
  const e = MATRIX[id]
  console.log(`  SKIP ${id} [验收${e.acc}·${e.layer}] ${e.label}\n       → ${reason}${partial ? `（${partial}）` : ''}`)
}

/** 去掉注释（源码扫描只看真实字段 / 真实样式，别被注释里写的字骗过）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/** 读一份源码（注入时先改锚点，静态断言与打包看同一份）。 */
function readRaw(rel) {
  const abs = path.join(SRC, rel)
  const text = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')
  return applyAnchors(text, path.basename(abs))
}

/** 打包主进程模块（不写源码、只在 dist 里出 bundle），用于真调函数与读工具描述。 */
async function buildProbe() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const mods = {
    chat: 'main/services/chat.ts',
    team: 'main/services/team-worktree.ts',
    groupMerge: 'main/services/group-merge.ts',
    catalog: 'main/services/tool-catalog.ts',
    stream: 'main/services/group-stream.ts',
    backfill: 'main/services/worktree/backfill.ts',
    cm: 'main/services/chat-members.ts',
    memberRole: 'main/services/member-role.ts',
    memberTools: 'main/services/members.ts',
    wake: 'main/services/member-wake-report.ts',
    store: 'main/services/chat-store.ts',
    turns: 'main/services/chat-turns.ts',
    tools: 'main/services/tools.ts',
    locks: 'main/services/chat-locks.ts',
    bg: 'main/services/background-tasks.ts',
    state: 'main/services/chat-state.ts',
    board: 'main/services/board-store.ts',
    wtStore: 'main/services/worktree/store.ts',
    wtCreate: 'main/services/worktree/create.ts',
    wtRemove: 'main/services/worktree/remove.ts',
    wtMerge: 'main/services/worktree/merge.ts',
    pending: 'main/services/worktree/pending.ts',
    rootSet: 'main/services/worktree/root-setting.ts',
    locale: 'main/locale.ts',
    prompts: 'main/services/chat-prompts.ts',
    personas: 'main/services/personas.ts',
    fork: 'renderer/src/i18n/fork.ts'
  }
  fs.mkdirSync(DIST, { recursive: true })
  /* electron 桩：复用共享桩，并把 ipcMain.handle 收进全局表（真跑 chat.ts 的 registerChatIpc）。 */
  const ipcStub = path.join(DIST, 'electron-stub-154.cjs')
  fs.writeFileSync(
    ipcStub,
    [
      `const base = require(${JSON.stringify(STUB)})`,
      'const handlers = new Map()',
      'globalThis.__ipcHandlers = handlers',
      "const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: (ch) => handlers.delete(ch), on: () => {}, once: () => {}, removeAllListeners: () => {} }",
      'module.exports = { ...base, ipcMain }'
    ].join('\n') + '\n'
  )
  const entry = path.join(DIST, 'entry.ts')
  fs.writeFileSync(
    entry,
    Object.entries(mods)
      .map(([k, rel]) => `export * as ${k} from ${JSON.stringify(path.join(SRC, rel))}`)
      .join('\n') + '\n'
  )
  const out = path.join(DIST, 'bundle.cjs')
  const anchorPlugin = {
    name: 'anchors',
    setup(b) {
      if (!ACTIVE) return
      b.onLoad({ filter: new RegExp(ACTIVE.filter.replace(/\./g, '\\.') + '$') }, (args) => {
        const rel = path.relative(SRC, args.path).split(path.sep).join('/')
        return { contents: readRaw(rel), loader: 'ts' }
      })
    }
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: ipcStub },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error',
    plugins: [anchorPlugin]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return require(out)
}

/* ── 临时 git 仓库夹具 ── */

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
}
function makeRepo(dir, branch) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', branch])
  git(dir, ['config', 'user.email', 'a@b.c'])
  git(dir, ['config', 'user.name', 'probe'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a1\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}
/** 在目录里提交一次改动（团队分支上的工作）。 */
function commitFile(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), content)
  git(dir, ['config', 'user.email', 'a@b.c'])
  git(dir, ['config', 'user.name', 'probe'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', `add ${name}`])
}
/** 仓库里 team/* 分支名（排好序，便于比数量与内容）。 */
function teamBranches(repo) {
  return git(repo, ['branch', '--list', 'team/*'])
    .split('\n')
    .map((s) => s.replace(/^[*+\s]+/, '').trim())
    .filter(Boolean)
    .sort()
}
/** 读会话 JSON（落盘回读，断「显示的」与「落盘的」是不是同一个值）。 */
function sessionJson(id) {
  return JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'chats', `${id}.json`), 'utf8'))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 轮询等待（模型不可用导致回合失败时，状态变化不是即时可见的）。 */
async function waitFor(fn, ms, step = 120) {
  const t0 = Date.now()
  for (;;) {
    if (fn()) return true
    if (Date.now() - t0 > ms) return false
    await sleep(step)
  }
}
/** 取 CSS 里某个选择器的规则块（只认行首那个选择器，够用；找不到返回空串）。 */
function blockOf(css, selector) {
  const m = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{`).exec(css)
  if (!m) return ''
  const at = m.index
  const end = css.indexOf('}', at)
  return end < 0 ? '' : css.slice(at, end)
}
/** 一条展示消息的正文（判据里自己拼一段给 stream 用）。 */
function textOfMessageContent(content) {
  if (typeof content === 'string') return content
  return (content || []).map((b) => (b && b.kind === 'text' ? b.text : '')).join('')
}

async function main() {
  const M = await buildProbe()
  const H = globalThis.__ipcHandlers
  M.chat.registerChatIpc(() => null)
  const S = M.store
  const cm = M.cm
  const model = { adapter: 'openai', providerId: '', baseURL: '', model: '' }

  const ipc = {
    setGroup: (payload) => H.get('chat:set-group')(null, payload),
    addTeam: (payload) => H.get('chat:add-team')(null, payload),
    groupDispatch: (payload) => H.get('chat:group-dispatch')(null, payload),
    renameTeam: (payload) => H.get('chat:rename-team')(null, payload),
    setGroupPersona: (payload) => H.get('chat:set-group-persona')(null, payload),
    setGroupTeamLimit: (payload) => H.get('chat:set-group-team-limit')(null, payload),
    deleteSession: (id) => H.get('chat:delete-session')(null, id, null),
    removeMember: (id, memberId) => H.get('chat:remove-member')(null, id, memberId)
  }

  /** 建一条空的会话并落盘（普通会话的起点）。 */
  function newSession(id) {
    S.ensureSession(id, { personaId: 'p1', focusRoot: null })
    S.save(id)
    return S.getSession(id)
  }
  /**
   * 建一条**空的团队群会话**（id 就是传入的 id）：走 `chat:create-session` 的 group 分支——
   * 与界面「新建会话 › 团队群」同一入口（`group: true` + `baseRepo`，不绑工作目录）。
   */
  function newGroup(id, baseRepo) {
    const r = H.get('chat:create-session')(null, {
      sessionId: id,
      workspaceRoot: null,
      personaId: 'p1',
      focusRoot: null,
      modelRef: 'p1:m1',
      seed: { kind: 'none' },
      revision: 0,
      group: true,
      baseRepo
    })
    if (!r.ok) throw new Error(`newGroup(${id}) 失败：${r.error}`)
    return r
  }
  /**
   * 「转为团队群」（`chat:set-group` 这个真入口）：新模型下它**新建一条群会话**、原会话整体成为
   * 它的第一个团队，所以返回里的 `groupId` 才是群会话 id（原会话 id 仍是原会话）。
   */
  function groupOn(id, baseRepo) {
    return ipc.setGroup({ sessionId: id, group: true, baseRepo })
  }
  /** 交差回流的一条群消息（通知）是否到了。 */
  function notifyLanded(sid) {
    const s = S.getSession(sid)
    if (!s) return false
    return s.messages.some((m) => m.role === 'user' && textOfMessageContent(m.content).includes('deva:notify'))
  }

  console.log('#154 群聊 + 并行开发：真断言')
  console.log(`（反向注入：${BREAK || '未开'}；临时 DEVA_HOME：${HOME}）`)

  /* ───────── 1. 协议 / 文案 / 样式（读源码，剥注释） ───────── */

  console.log('\n[协议·文案·样式]')
  const protocol = stripComments(fs.readFileSync(path.join(SRC, 'shared/chat-protocol.ts'), 'utf8'))
  const storeSrc = stripComments(readRaw('main/services/chat-store.ts'))
  const membersSrc = stripComments(readRaw('main/services/members.ts'))
  const css = stripComments(readRaw('renderer/src/redesign/redesign.css'))

  check('F1', () => {
    const missing = []
    for (const [name, src] of [
      ['shared/chat-protocol.ts', protocol],
      ['main/services/chat-store.ts', storeSrc]
    ]) {
      for (const n of ['group?: boolean', 'baseRepo?: string']) if (!src.includes(n)) missing.push(`${name}:${n}`)
    }
    return missing.length === 0 ? true : { missing }
  })

  check('F2', () => {
    const at = membersSrc.indexOf("name: 'member_send'")
    if (at < 0) return { why: '找不到 member_send 的工具定义' }
    const desc = membersSrc.slice(at, at + 4200)
    const missing = ['发言档', '交差档', 'code_change'].filter((w) => !desc.includes(w))
    // 描述是写在单引号字符串里的，`wake: 'never'` 在源码里带转义（wake: \'never\'）
    if (!/wake:\s*\\?'never\\?/.test(desc)) missing.push("wake: 'never'")
    if (!/wake:\s*\\?'group\\?/.test(desc)) missing.push("wake: 'group'")
    return missing.length === 0 ? true : { missing }
  })

  check('E1', () => {
    const keys = [
      'cf.group.teamGroup',
      'cf.group.marker',
      'cf.group.convert',
      'cf.group.addTeam',
      'cf.group.emptyHint',
      'cf.group.addTitle',
      'cf.group.addSubmit'
    ]
    const val = (dict, k) => k.split('.').reduce((o, part) => (o && typeof o === 'object' ? o[part] : undefined), dict)
    const zh = keys.map((k) => val(M.fork.forkZhCN, k))
    const en = keys.map((k) => val(M.fork.forkEn, k))
    const badZh = keys.filter((_, i) => typeof zh[i] !== 'string' || !zh[i].trim())
    const badEn = keys.filter((_, i) => typeof en[i] !== 'string' || !en[i].trim())
    const zhHint = String(val(M.fork.forkZhCN, 'cf.group.emptyHint') ?? '')
    const enHint = String(val(M.fork.forkEn, 'cf.group.emptyHint') ?? '')
    const okAll = badZh.length === 0 && badEn.length === 0 && zhHint.includes('加入团队') && /join team/i.test(enHint)
    return okAll ? true : { badZh, badEn, zhHint, enHint }
  })

  check('L1', () => {
    const msg = blockOf(css, '.cf-msg__text')
    const body = blockOf(css, '.cf-msg__body')
    const msgBox = blockOf(css, '.cf-msg')
    const scroller = blockOf(css, '.cf-msgs')
    const p = []
    if (!/word-break:\s*break-word|overflow-wrap:\s*anywhere/.test(msg)) p.push('.cf-msg__text 缺 word-break/overflow-wrap')
    if (!/min-width:\s*0/.test(body)) p.push('.cf-msg__body 缺 min-width: 0')
    if (!/minmax\(\s*0\s*,/.test(msgBox)) p.push('.cf-msg 缺 minmax(0, 1fr) 列')
    if (!/overflow-y:\s*auto/.test(scroller)) p.push('.cf-msgs 缺 overflow-y: auto')
    return p.length === 0 ? true : { missing: p }
  })

  /* ───────── 2. 两档判定 · 恒回流（打包后真调纯函数） ───────── */

  console.log('\n[两档判定与恒回流]')
  const G = { group: true }
  check('W1', () => {
    const a = cm.effectiveWake(G, { wake: 'never', codeChange: false })
    const b = cm.effectiveWake(G, { wake: 'never' })
    const c = cm.effectiveWake({ group: true, memberWakeReport: true }, { wake: 'never', codeChange: false })
    return a === 'never' && b === 'never' && c === 'never' ? true : { a, b, c }
  })
  check('G1', () => {
    const a = cm.effectiveWake(G, { wake: 'group' })
    const b = cm.effectiveWake(G, { wake: 'never', codeChange: true })
    return a === 'group' && b === 'group' ? true : { a, b }
  })
  check('T1a', () => {
    const r = M.wake.memberWakeReportOn({ group: true, memberWakeReport: false })
    const r2 = M.wake.memberWakeReportOn({ group: true, memberWakeReport: true })
    return r === true && r2 === true ? true : { r, r2 }
  })
  check('T1b', () => {
    M.wake.setMemberWakeReportDefault(false)
    const r = M.wake.memberWakeReportOn({ group: true })
    const plain = M.wake.memberWakeReportOn({})
    M.wake.setMemberWakeReportDefault(true)
    return r === true && plain === false ? true : { r, plain }
  })

  /* ───────── 3. 群会话 · 加入团队 · 建卡 · 交差回流（repoA / g-main） ───────── */

  console.log('\n[群会话与加入团队]')
  const repoA = makeRepo(path.join(ROOT, 'repoA'), 'dev')
  commitFile(repoA, 'dev2.txt', 'd2\n')
  const devHead = git(repoA, ['rev-parse', 'dev']).trim()
  newGroup('g-main', repoA)
  const add1 = await ipc.addTeam({ sessionId: 'g-main', name: '前端', duty: '界面' })
  const add2 = await ipc.addTeam({ sessionId: 'g-main', name: '后端', duty: '服务' })

  check('F4', () => {
    if (!add1.ok) return { add1 }
    const rec = M.wtStore.getRecord(add1.path)
    const sub = S.getSession(add1.memberId)
    const main = S.getSession('g-main')
    const ref = (main.members || []).find((m) => m.sessionId === add1.memberId)
    const p = []
    if (!fs.existsSync(add1.path)) p.push('worktree 目录不存在')
    if (add1.path === repoA) p.push('path 就是主仓库本身')
    if (!rec || rec.branch !== add1.branch) p.push('worktree 记录缺失或分支不符')
    if (!add1.branch.startsWith('team/')) p.push('分支不是 team/ 前缀：' + add1.branch)
    if (!git(repoA, ['branch', '--list', add1.branch]).trim()) p.push('git 里没有这个分支')
    if (!sub || sub.focusRoot !== add1.path) p.push('团队会话 focusRoot 没指到 worktree')
    if (!sub || sub.parentId !== 'g-main') p.push('团队会话没挂到群会话下')
    if (!ref || ref.team !== true) p.push('成员记录没标 team')
    return p.length === 0 ? true : { p }
  })

  // 没有 dev 分支的项目：setSessionGroup 直接报错（不静默退回 HEAD），也不留 group 标记、不新建群会话
  const repoNoDev = makeRepo(path.join(ROOT, 'repoNoDev'), 'main')
  newSession('g-nodev')
  const f5SessionsBefore = S.listSessions().length
  const f5bad = await groupOn('g-nodev', repoNoDev)
  const f5sub = S.getSession('g-nodev')
  const f5Sessions = S.listSessions().length
  check('F5', () => {
    const tip = git(repoA, ['rev-parse', add1.branch]).trim()
    const hasDev2 = (() => {
      try {
        git(repoA, ['cat-file', '-e', `${add1.branch}:dev2.txt`])
        return true
      } catch {
        return false
      }
    })()
    const p = []
    if (tip !== devHead) p.push('团队分支不是从 dev HEAD 切出')
    if (!hasDev2) p.push('团队分支里没有 dev 最新的提交')
    if (f5bad.ok !== false) p.push('没有 dev 分支时居然放行')
    if (f5bad.ok === false && !(f5bad.message.includes('dev') && f5bad.message.includes('分支'))) p.push('报错没提 dev 分支：' + f5bad.message)
    if (f5sub.group === true) p.push('失败后会话仍被标成群')
    if (f5sub.parentId !== undefined) p.push('失败后原会话被挂到了群下：' + f5sub.parentId)
    if (f5Sessions !== f5SessionsBefore) p.push(`失败后多出了会话 ${f5SessionsBefore} → ${f5Sessions}`)
    if (git(repoNoDev, ['branch', '--list', 'team/*']).trim()) p.push('失败后仍建了 team 分支')
    return p.length === 0 ? true : { p }
  })

  // 重复点「加入团队」：幂等（同一成员、无第二个 worktree / 分支 / 成员）
  {
    const before = {
      branches: teamBranches(repoA).length,
      records: M.wtStore.listRecords().length,
      members: (S.getSession('g-main').members || []).length
    }
    const again = await ipc.addTeam({ sessionId: 'g-main', name: '前端', duty: '界面' })
    check('D2', () => {
      const after = {
        branches: teamBranches(repoA).length,
        records: M.wtStore.listRecords().length,
        members: (S.getSession('g-main').members || []).length
      }
      const p = []
      if (!again.ok) p.push('第二次加入失败：' + JSON.stringify(again))
      if (again.memberId !== add1.memberId) p.push('第二次建了另一个成员：' + again.memberId)
      if (again.already !== true) p.push('没回 already')
      if (after.branches !== before.branches) p.push(`分支数变了 ${before.branches} → ${after.branches}`)
      if (after.records !== before.records) p.push(`worktree 记录数变了 ${before.records} → ${after.records}`)
      if (after.members !== before.members) p.push(`成员数变了 ${before.members} → ${after.members}`)
      return p.length === 0 ? true : { p }
    })
  }

  check('C1', () => {
    if (!add1.ok || !add2.ok) return { add1, add2 }
    const p = []
    if (add1.path === add2.path) p.push('两个团队共用了同一个 worktree')
    if (add1.branch === add2.branch) p.push('两个团队共用了同一个分支')
    if (!fs.existsSync(add1.path) || !fs.existsSync(add2.path)) p.push('有一份 worktree 目录不存在')
    // 互不影响：在 前端 的工作副本里提交一个文件，后端 那份看不到
    commitFile(add1.path, 'team1.txt', 't1\n')
    if (fs.existsSync(path.join(add2.path, 'team1.txt'))) p.push('后端 的工作副本里出现了 前端 才提交的文件')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 4. 群分发判定：建草稿卡 / 不建卡 / 判重 / 空群 ───────── */

  console.log('\n[群分发判定]')
  const cards0 = M.board.allCards().length
  const f3 = M.team.planGroupDispatch({ sessionId: 'g-main', route: 'new-task', text: '做一个登录页', codeChange: true })

  check('F3', () => {
    const p = []
    if (f3.route !== 'new-task') p.push('route=' + f3.route)
    if (!f3.card) p.push('没有建卡')
    else {
      if (f3.card.draft !== true) p.push('返回的卡不是草稿卡')
      const c = M.board.getCard(f3.card.id)
      if (!c) p.push('看板里查不到这张卡')
      else if (c.draft !== true) p.push('落盘的卡不是草稿（draft 不为 true）')
    }
    if (M.board.allCards().length !== cards0 + 1) p.push(`看板卡数 ${cards0} → ${M.board.allCards().length}`)
    return p.length === 0 ? true : { p }
  })

  const cardsW4 = M.board.allCards().length
  const w4 = M.team.planGroupDispatch({ sessionId: 'g-main', route: 'discuss', text: '先讨论一下接口怎么定' })
  check('W4', () => {
    const p = []
    if (w4.route !== 'discuss') p.push('route=' + w4.route)
    if (w4.card !== null) p.push('纯讨论居然建了卡：' + JSON.stringify(w4.card))
    if (M.board.allCards().length !== cardsW4) p.push('看板卡数变了')
    return p.length === 0 ? true : { p }
  })

  // G4 的落点：主进程的群分发强制建卡已按叫停回退（`group_dispatch` 工具不在、`planGroupDispatch` 不收 codeChange），
  // 这条规则当前唯一的落点是群提示词。断真实拼出来的系统提示词，不断源码常量名。
  const groupPrompt = M.prompts.systemPrompt({ root: null, home: null }, [], [], [], null, { baseRepo: repoA })
  check('G4', () => {
    const p = []
    if (!groupPrompt.includes('会动代码 / 产出交付物的事必须先有看板卡')) p.push('群提示词里没有「会动代码必须先有看板卡」')
    if (!groupPrompt.includes('建草稿卡等用户确认')) p.push('群提示词里没说建草稿卡等用户确认')
    if (!groupPrompt.includes('纯讨论不建卡')) p.push('群提示词里没说不建卡那一半')
    if (!groupPrompt.includes('【团队群】')) p.push('group 语境没拼进系统提示词')
    return p.length === 0 ? true : { p }
  })

  const cardsD1 = M.board.allCards().length
  const d1a = M.team.planGroupDispatch({ sessionId: 'g-main', route: 'new-task', text: '做导出报表' })
  const d1b = M.team.planGroupDispatch({ sessionId: 'g-main', route: 'new-task', text: '做导出报表' })
  check('D1', () => {
    const p = []
    if (!d1a.card) p.push('第一次没建卡')
    if (d1b.route !== 'append') p.push('第二次没判追加：' + d1b.route)
    if (!d1b.card || d1b.card.duplicated !== true) p.push('第二次没标 duplicated')
    if (d1a.card && d1b.card && d1a.card.id !== d1b.card.id) p.push('第二次指向了另一张卡')
    if (M.board.allCards().length !== cardsD1 + 1) p.push(`卡数 ${cardsD1} → ${M.board.allCards().length}（应该只 +1）`)
    return p.length === 0 ? true : { p }
  })

  newGroup('g-empty', repoA)
  const cardsE2 = M.board.allCards().length
  const e2 = M.team.planGroupDispatch({ sessionId: 'g-empty', route: 'new-task', text: '给空群派活' })
  check('E2', () => {
    const notice = M.team.emptyGroupNotice()
    const p = []
    if (e2.card !== null) p.push('空群居然建了卡：' + JSON.stringify(e2.card))
    if (e2.note !== notice) p.push('回的不是空群提示：' + e2.note)
    if (!notice.includes('加入团队')) p.push('空群提示里没有「加入团队」：' + notice)
    if (M.board.allCards().length !== cardsE2) p.push('空群派活却建了卡')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 5. 交差档：回流群管理 → 汇总 → 合并卡 → 合并成功（F6） ───────── */

  console.log('\n[交差档：回流与合并]')
  await cm.mainMemberTool(
    'g-main',
    { id: 'tm1', name: 'member_send', args: { member: '前端', task: '做登录界面', message: '把登录界面做了', wake: 'group', code_change: true } },
    model,
    'turn-g'
  )
  await cm.mainMemberTool(
    'g-main',
    { id: 'tm2', name: 'member_send', args: { member: '后端', task: '做登录接口', message: '把登录接口做了', wake: 'group', code_change: true } },
    model,
    'turn-g'
  )
  cm.reportMemberTurn(S.getSession(add1.memberId), 'done', '界面做完了', undefined, model)
  cm.reportMemberTurn(S.getSession(add2.memberId), 'done', '接口做完了', undefined, model)
  const landed = await waitFor(() => notifyLanded('g-main'), 9000)

  const gm = S.getSession('g-main')
  const notifyOf = (s, tag) =>
    s.messages.filter((m) => m.role === 'user' && textOfMessageContent(m.content).includes(tag))
  const notifyMsg = notifyOf(gm, 'deva:notify')[0]
  const notifyText = notifyMsg ? textOfMessageContent(notifyMsg.content) : ''
  const directTeamMsgs = gm.messages.filter((m) => /^(前端|后端)已完成/.test(textOfMessageContent(m.content)))
  const streamAfterReport = M.stream.groupStreamOf('g-main')
  // 群管理汇总回群：模型不在场，由脚本落一条群管理回复来触发投影（断的是归类与条数）
  gm.messages.push({
    role: 'assistant',
    content: [{ type: 'text', text: '前端做了登录界面、后端做了登录接口，都交了。要不要我出合并卡？' }]
  })
  S.save('g-main')
  const streamAfterSummary = M.stream.groupStreamOf('g-main')

  check('G2', () => {
    const p = []
    if (!landed) p.push('交差通知没到（回流没发生）')
    if (streamAfterReport.some((e) => e.from === 'team')) p.push('群流里出现了团队身份直连的消息')
    if (directTeamMsgs.length) p.push('群里出现了团队直连的结论消息：' + directTeamMsgs.length + ' 条')
    return p.length === 0 ? true : { p }
  })

  check('G3', () => {
    const p = []
    const summaries = streamAfterSummary.filter((e) => e.from === 'manager' && e.summary === true)
    if (summaries.length !== 1) p.push(`群管理汇总条数 = ${summaries.length}（应为 1）`)
    if (!landed || notifyOf(gm, 'deva:notify').length !== 1) p.push(`通知条数 = ${notifyOf(gm, 'deva:notify').length}（应为 1，两团队合成一条）`)
    if (!(notifyText.includes('前端') && notifyText.includes('后端'))) p.push('那一条通知里没同时提到两个团队')
    return p.length === 0 ? true : { p }
  })

  const gate = await M.pending.worktreeMergeGate(null, add1.path)
  const merged = await M.wtMerge.mergeWorktree(add1.path)
  const devHasTeamFile = fs.existsSync(path.join(repoA, 'team1.txt'))
  const mergeCommit = git(repoA, ['rev-list', '--merges', '--max-count=1', 'dev']).trim()
  check('F6', () => {
    const p = []
    if (!gate.show || gate.against !== 'dev') p.push('合并卡条件没成立：' + JSON.stringify(gate))
    if (!merged.ok) p.push('合并失败：' + JSON.stringify(merged).slice(0, 200))
    if (merged.targetBranch !== 'dev') p.push('合到的不是 dev：' + merged.targetBranch)
    if (!devHasTeamFile) p.push('dev 里没有团队提交的文件')
    if (!mergeCommit) p.push('dev 上没有合并提交')
    if (!(notifyText.includes('前端') && notifyText.includes('后端'))) p.push('主链路起点（交差回流通知）没落下来')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 6. 发言档：团队直连群、不经群管理转述（repoB / g-speak） ───────── */

  console.log('\n[发言档]')
  const repoB = makeRepo(path.join(ROOT, 'repoB'), 'dev')
  newGroup('g-speak', repoB)
  const sp = await ipc.addTeam({ sessionId: 'g-speak', name: '前端', duty: '界面' })
  await cm.mainMemberTool(
    'g-speak',
    { id: 'ts1', name: 'member_send', args: { member: '前端', task: '讨论接口', message: '说下你想的接口怎么定', wake: 'never' } },
    model,
    'turn-s'
  )
  const spDispatch = (cm.memberDispatches.get(sp.memberId) || [])[0] || {}
  cm.reportMemberTurn(S.getSession(sp.memberId), 'done', '我觉得应该先定接口', undefined, model)
  await waitFor(() => M.stream.groupStreamOf('g-speak').some((e) => e.from === 'team'), 6000)
  await sleep(400)
  const spStream = M.stream.groupStreamOf('g-speak')

  check('W2', () => {
    const p = []
    if (spDispatch.wake !== 'never') p.push('派单的 wake 不是 never：' + spDispatch.wake)
    if (spDispatch.codeChange === true) p.push('发言档却带了 codeChange')
    const mine = spStream.filter((e) => e.from === 'team' && e.team === '前端')
    if (mine.length !== 1) p.push(`团队身份发言条数 = ${mine.length}（应为 1）`)
    if (mine[0] && !mine[0].text.includes('我觉得应该先定接口')) p.push('发言正文不对：' + mine[0].text)
    return p.length === 0 ? true : { p }
  })

  /*
   * W3「不经群管理转述」：发言档的结论直接以团队身份进了群，群里就不该留下**交给群管理处理**的东西——
   * 没有群管理那一类消息、没有排进群管理待处理队列的通知（`pendingNotices`，交差回流走 enqueueNotice
   * 才进它）、也没有 `reports` 边车（要群管理拍板才占位，见 chat-members.ts commitMemberReports）。
   *
   * 注意：这条在 `--break=speak-via-manager` 下**不会红**——那种注入把发言档的结论吞进了群管理的
   * 通知里，群里压根没出现群管理回复，「汇总条」也就无从谈起（红的是 W1/W2）。这条守的是形状：
   * 发言档的群里不许混进群管理的消息 / 待处理交差。
   */
  check('W3', () => {
    const p = []
    if (spStream.some((e) => e.from === 'manager')) p.push('发言档里混进了群管理消息')
    const rep = Object.keys(S.getSession('g-speak').reports || {})
    if (rep.length !== 0) p.push(`发言档的交差在群里落了给群管理处理的回传（reports ${rep.length} 条）`)
    const queued = (M.bg.pendingNotices.get('g-speak') || []).length
    if (queued !== 0) p.push(`发言档的交差排进了群管理的待处理队列（pendingNotices ${queued} 条）`)
    return p.length === 0 ? true : { p }
  })

  /* ───────── 7. 开关关不掉（repoH / g-t2） ───────── */

  console.log('\n[群会话恒回流]')
  const repoH = makeRepo(path.join(ROOT, 'repoH'), 'dev')
  newGroup('g-t2', repoH)
  const t2m = await ipc.addTeam({ sessionId: 'g-t2', name: '前端', duty: '界面' })
  M.wake.setMemberWakeReportDefault(false)
  const t2s = S.getSession('g-t2')
  t2s.memberWakeReport = false
  S.save('g-t2')
  const switchOff = t2s.memberWakeReport === false && M.wake.memberWakeReportOn({}) === false
  await cm.mainMemberTool(
    'g-t2',
    { id: 'tt1', name: 'member_send', args: { member: '前端', task: '改接口', message: '把接口改一下', wake: 'group', code_change: true } },
    model,
    'turn-t2'
  )
  cm.reportMemberTurn(S.getSession(t2m.memberId), 'done', '接口改好了', undefined, model)
  const t2Landed = await waitFor(() => notifyLanded('g-t2'), 8000)
  const t2Stream = M.stream.groupStreamOf('g-t2')
  M.wake.setMemberWakeReportDefault(true)

  check('T2', () => {
    const p = []
    if (!switchOff) p.push('开关没真关掉（前置条件不成立，断不出东西）')
    if (!t2Landed) p.push('开关关掉后回流没发生')
    if (t2Stream.some((e) => e.from === 'team')) p.push('开关关掉后团队直连了群')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 8. 同一团队串行 · 工作副本独占（repoC） ───────── */

  console.log('\n[串行与独占]')
  const repoC = makeRepo(path.join(ROOT, 'repoC'), 'dev')
  newGroup('g-c2', repoC)
  const c2m = await ipc.addTeam({ sessionId: 'g-c2', name: '后端', duty: '服务' })
  const sid2 = c2m.memberId
  M.turns.markInsertableForTest(sid2, 'turn-busy-c2')
  const msgsBeforeC2 = S.getSession(sid2).messages.length
  const ins1 = await cm.mainMemberTool(
    'g-c2',
    { id: 'tc1', name: 'member_send', args: { member: '后端', task: '第一单', message: '做第一件', wake: 'group', code_change: true } },
    model,
    'turn-c2'
  )
  const ins2 = await cm.mainMemberTool(
    'g-c2',
    { id: 'tc2', name: 'member_send', args: { member: '后端', task: '第二单', message: '做第二件', wake: 'group', code_change: true } },
    model,
    'turn-c2'
  )
  const c2disp = (cm.memberDispatches.get(sid2) || []).map((d) => ({ id: d.toolUseId, delivered: d.delivered, task: d.task }))
  const busyTurn = M.locks.busySessions.get(sid2)
  const msgsAfterC2 = S.getSession(sid2).messages.length
  M.turns.clearInsertableForTest(sid2, 'turn-busy-c2')
  M.locks.busySessions.delete(sid2)

  check('C2', () => {
    const p = []
    if (ins1.isError === true || ins2.isError === true) p.push('两次派单有一次被拒：' + JSON.stringify([ins1.summary, ins2.summary]))
    if (c2disp.length !== 2) p.push(`派发记录 ${c2disp.length} 条（应为 2：一单在当前工作、一单排后面）`)
    if (c2disp[0] && c2disp[0].id !== 'tc1') p.push('派发顺序不对：' + JSON.stringify(c2disp))
    if (c2disp.some((d) => d.delivered === true)) p.push('正忙时不该有派发送达：' + JSON.stringify(c2disp))
    if (!/插入/.test(String(ins1.content)) || !/插入/.test(String(ins2.content))) p.push('回执没说插进当前工作')
    if (busyTurn !== 'turn-busy-c2') p.push('同时开了第二个回合（busy 被换掉了）：' + busyTurn)
    if (msgsAfterC2 !== msgsBeforeC2) p.push(`插入被直接写进历史了：${msgsBeforeC2} → ${msgsAfterC2}`)
    return p.length === 0 ? true : { p }
  })

  const occ = S.ensureSession('occ', { personaId: 'p1', focusRoot: c2m.path })
  occ.title = '占用者'
  S.save('occ')
  const membersBeforeC3 = (S.getSession('g-c2').members || []).length
  const c3 = await M.team.joinTeam('g-c2', { memberSessionId: 'occ', name: '占用者', duty: '抢目录' })
  check('C3', () => {
    const p = []
    if (c3.ok !== false) p.push('同一 worktree 居然被第二个会话占了：' + JSON.stringify(c3).slice(0, 120))
    if (c3.ok === false && !/占用/.test(c3.message)) p.push('被拒的理由说的不是占用：' + c3.message)
    if ((S.getSession('g-c2').members || []).length !== membersBeforeC3) p.push('被拒后成员名单变了')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 9. 失效模式：回滚 / 文案 / 重试 / 非 git / 冲突（repoD、repoE） ───────── */

  console.log('\n[失效模式]')
  const repoD = makeRepo(path.join(ROOT, 'repoD'), 'dev')
  newGroup('g-x', repoD)
  const blockedFile = path.join(ROOT, 'blocked-file')
  fs.writeFileSync(blockedFile, 'x')
  const rootBefore = M.rootSet.readWorktreeRoot()
  M.rootSet.setWorktreeRoot(path.join(blockedFile, 'wt'))
  const beforeX = {
    members: (S.getSession('g-x').members || []).length,
    sessions: S.listSessions().length,
    records: M.wtStore.listRecords().length
  }
  const x1 = await M.team.joinTeam('g-x', { name: '前端', duty: '界面' })
  const afterX = {
    members: (S.getSession('g-x').members || []).length,
    sessions: S.listSessions().length,
    records: M.wtStore.listRecords().length,
    branches: teamBranches(repoD).length
  }
  M.rootSet.setWorktreeRoot(rootBefore.root)

  check('X1', () => {
    const p = []
    if (x1.ok !== false) p.push('worktree 建不出来却回了成功：' + JSON.stringify(x1).slice(0, 120))
    if (afterX.members !== beforeX.members) p.push(`成员名单留痕 ${beforeX.members} → ${afterX.members}`)
    if (afterX.sessions !== beforeX.sessions) p.push(`成员会话留痕 ${beforeX.sessions} → ${afterX.sessions}`)
    if (afterX.records !== beforeX.records) p.push(`worktree 记录留痕 ${beforeX.records} → ${afterX.records}`)
    if (afterX.branches !== 0) p.push('失败后还建了 team 分支')
    return p.length === 0 ? true : { p }
  })

  check('X2', () => {
    const msg = String(x1.message || '')
    const p = []
    if (!msg) p.push('失败没给说法')
    // 内部术语不许露出：逐个词查命中即红（不是「匹配不到就换下一个」的兜底）
    for (const term of ['worktree', 'git', 'branch']) {
      if (new RegExp(term, 'i').test(msg)) p.push(`失败文案里露出了内部术语 ${term}：` + msg)
    }
    if (!/失败/.test(msg)) p.push('失败文案没说失败：' + msg)
    return p.length === 0 ? true : { p }
  })

  const x3 = await M.team.joinTeam('g-x', { name: '前端', duty: '界面' })
  check('X3', () => {
    const p = []
    if (!x3.ok) p.push('恢复后重试仍失败：' + JSON.stringify(x3).slice(0, 160))
    else {
      if (!fs.existsSync(x3.path)) p.push('重试建出的 worktree 不存在')
      if (!git(repoD, ['branch', '--list', x3.branch]).trim()) p.push('重试建出的分支不存在')
      if ((S.getSession('g-x').members || []).length !== 1) p.push('重试后成员名单不是 1 个')
    }
    return p.length === 0 ? true : { p }
  })

  const notGit = path.join(ROOT, 'notgit')
  fs.mkdirSync(notGit, { recursive: true })
  newSession('g-x4')
  const x4SessionsBefore = S.listSessions().length
  const x4 = await groupOn('g-x4', notGit)
  const x4json = sessionJson('g-x4')
  const x4After = S.getSession('g-x4')
  const x4Sessions = S.listSessions().length
  check('X4', () => {
    const p = []
    if (x4.ok !== false) p.push('非 git 目录居然能建群：' + JSON.stringify(x4))
    if (x4.ok === false && !/git\s*仓库/.test(x4.message)) p.push('提示没说是 git 仓库问题：' + x4.message)
    if (x4json.group === true) p.push('失败后会话仍被标成群（留半成品）')
    if (x4After.parentId !== undefined) p.push('失败后原会话被挂到了群下：' + x4After.parentId)
    if (x4Sessions !== x4SessionsBefore) p.push(`失败后多出了会话 ${x4SessionsBefore} → ${x4Sessions}`)
    return p.length === 0 ? true : { p }
  })

  const repoE = makeRepo(path.join(ROOT, 'repoE'), 'dev')
  newGroup('g-bf', repoE)
  const bf = await M.team.joinTeam('g-bf', { name: '测试', duty: '验证' })
  commitFile(bf.path, 'a.txt', 'team version\n')
  commitFile(repoE, 'a.txt', 'dev version\n')
  const x5 = await M.backfill.backfillWorktree(bf.path)
  const mergeInProgress = (() => {
    try {
      return git(bf.path, ['rev-parse', '--verify', 'MERGE_HEAD']).trim().length > 0
    } catch {
      return false
    }
  })()
  const statusAfter = git(bf.path, ['status', '--porcelain']).trim()

  check('X5', () => {
    const p = []
    if (x5.ok !== false) p.push('有冲突却回了成功：' + JSON.stringify(x5).slice(0, 160))
    if (x5.reason !== 'conflict') p.push('失败分类不是 conflict：' + x5.reason)
    if (!/冲突/.test(String(x5.message))) p.push('没给冲突说明：' + x5.message)
    if (!String(x5.gitOutput || '').includes('CONFLICT')) p.push('没回 git 原文')
    if (!String(x5.gitOutput || '').includes('a.txt')) p.push('git 原文里没点出冲突文件')
    if (!/^UU\s+a\.txt/m.test(statusAfter)) p.push('工作副本没停在冲突态：' + statusAfter.replace(/\n/g, ' | '))
    if (!mergeInProgress) p.push('合并被自动撤销了（MERGE_HEAD 不在）')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 10. 已有会话转团队群（repoM / n-conv） ───────── */

  console.log('\n[转为团队群]')
  const repoM = makeRepo(path.join(ROOT, 'repoM'), 'dev')
  const nConv = S.ensureSession('n-conv', { personaId: 'p1', focusRoot: null })
  nConv.title = '已有会话'
  nConv.messages = [
    { role: 'user', content: '早先问的一个问题' },
    { role: 'assistant', content: [{ type: 'text', text: '早先给的一个回答' }] }
  ]
  nConv.members = [
    { sessionId: 'mem_old_1', name: '老成员', origin: 'created', personaId: 'general', root: null, duty: '会话内', addedAt: 1 }
  ]
  S.save('n-conv')
  const convMsgsBefore = JSON.stringify(nConv.messages)
  const sessionsBeforeConv = S.listSessions().length
  const convRes = await groupOn('n-conv', repoM)
  const groupId = convRes.ok === true ? convRes.groupId : ''
  const nAfter = S.getSession('n-conv')
  const nJson = sessionJson('n-conv')
  const gJson = groupId ? sessionJson(groupId) : null
  const convWt = nAfter.focusRoot ? M.wtStore.getRecord(nAfter.focusRoot) : null
  const convBranches = teamBranches(repoM)

  check('M1', () => {
    const p = []
    if (!convRes.ok) return { convRes }
    if (JSON.stringify(nAfter.messages) !== convMsgsBefore) p.push('历史被改了 / 丢了')
    if (nAfter.messages.length !== 2) p.push(`消息条数 ${nAfter.messages.length}（应为 2）`)
    if ((nAfter.members || []).length !== 1) p.push(`成员数 ${(nAfter.members || []).length}（应为 1）`)
    if (!(nAfter.members || []).some((m) => m.name === '老成员')) p.push('原有成员没了')
    return p.length === 0 ? true : { p }
  })

  check('M3', () => {
    const p = []
    if (!convRes.ok) return { convRes }
    /* 新模型（2026-12-27）：群是新建的一条会话（groupId ≠ 原会话 id），原会话整体成为它的第一个团队 */
    if (!groupId) p.push('返回里没有新群会话 id')
    if (groupId === 'n-conv') p.push('群会话就是原会话自己（还是旧模型）')
    if (!gJson) return { why: '找不到新群会话', groupId }
    if (gJson.group !== true) p.push('新群会话的 group 没落盘')
    if (gJson.baseRepo !== repoM) p.push('新群会话的 baseRepo 没落盘：' + gJson.baseRepo)
    if (gJson.personaId !== 'p1') p.push('新群会话没沿用原会话的 personaId：' + gJson.personaId)
    if (gJson.focusRoot != null) p.push('群会话不该绑工作目录：' + gJson.focusRoot)
    if (gJson.title !== '已有会话 的团队群') p.push('新群会话标题不对：' + gJson.title)
    const gMembers = gJson.members || []
    if (gMembers.length !== 1) p.push(`新群名单 ${gMembers.length} 条（应为 1：原会话整体作第一个团队）`)
    const firstTeam = gMembers[0] || {}
    if (firstTeam.sessionId !== 'n-conv') p.push('第一个团队不是原会话：' + firstTeam.sessionId)
    if (firstTeam.team !== true) p.push('第一个团队没标 team')
    if (firstTeam.name !== '已有会话') p.push('团队名没按原会话标题取：' + firstTeam.name)
    /* 原会话：不再自己打群标记，挂到新群下，并有了自己的 team/<slug> 工作副本 */
    if (nJson.group === true) p.push('原会话自己仍被标成群（还是旧模型）')
    if (nJson.parentId !== groupId) p.push('原会话没挂到新群下：' + nJson.parentId)
    if (!nAfter.focusRoot) p.push('原会话没绑到自己的工作副本')
    else if (nAfter.focusRoot === repoM) p.push('原会话的目录就是主仓库本身（没开工作副本）')
    if (!convWt || !String(convWt.branch || '').startsWith('team/')) p.push('没开 team/<slug> 工作副本：' + JSON.stringify(convWt))
    else if (!convBranches.includes(convWt.branch)) p.push('git 里没有这个 team 分支：' + JSON.stringify(convBranches))
    if (S.listSessions().length !== sessionsBeforeConv + 1)
      p.push(`会话数 ${sessionsBeforeConv} → ${S.listSessions().length}（应 +1：新建了一条群会话）`)
    return p.length === 0 ? true : { p }
  })

  /* M2「原会话内成员不升级为群里的团队、群分发不派给它们」——群分发工具（group_dispatch）已登记进工具表，
     前半条（teamsOf 只认 team:true）与后半条（派给会话内成员被拒）都断得到。 */
  const gNow = groupId ? S.getSession(groupId) : null
  const teamsBeforeJoin = gNow ? M.team.teamsOf(gNow).map((m) => m.name) : []
  const mJoin = groupId ? await ipc.addTeam({ sessionId: groupId, name: '前端', duty: '界面' }) : { ok: false }
  const teamsAfterJoin = groupId ? M.team.teamsOf(S.getSession(groupId)).map((m) => m.name) : []
  const dInner = groupId
    ? M.team.planGroupDispatch({ sessionId: groupId, route: 'new-task', team: '老成员', text: '给会话内成员派个活' })
    : null
  const dTeam = groupId
    ? M.team.planGroupDispatch({ sessionId: groupId, route: 'new-task', team: '前端', text: '给前端团队派个活' })
    : null
  const toolCtx = { workspaceRoot: null, memoryScopeRoot: null, sessionId: groupId || '' }
  const tInner = groupId
    ? await M.tools.executeTool('group_dispatch', { route: 'new-task', team: '老成员', task: '给会话内成员派个活' }, toolCtx)
    : null
  const tTeam = groupId
    ? await M.tools.executeTool('group_dispatch', { route: 'new-task', team: '前端', task: '做一个导出按钮' }, toolCtx)
    : null
  const dispatchToolSpec = typeof M.team.buildGroupDispatchTool === 'function' ? M.team.buildGroupDispatchTool() : null
  const catalogSrc = stripComments(readRaw('main/services/tool-catalog.ts'))
  const turnsSrc = stripComments(readRaw('main/services/chat-turns.ts'))

  check('M2', () => {
    const p = []
    if (!convRes.ok) return { convRes }
    /* 前半条：原会话整体是第一个团队；它自己的会话内成员（老成员）不是群里的团队 */
    if (teamsBeforeJoin.length !== 1 || teamsBeforeJoin[0] !== '已有会话')
      p.push('转换后的团队清单不对（应为原会话这一个团队）：' + JSON.stringify(teamsBeforeJoin))
    if (!mJoin.ok) p.push('转换后加真团队失败：' + JSON.stringify(mJoin))
    if (teamsAfterJoin.length !== 2 || teamsAfterJoin[0] !== '已有会话' || teamsAfterJoin[1] !== '前端')
      p.push('加团队后的团队清单不对：' + JSON.stringify(teamsAfterJoin))
    if (teamsAfterJoin.includes('老成员')) p.push('原会话的会话内成员被升级成了群里的团队')
    /* 后半条：群分发不派给会话内成员（只认群里的团队） */
    if (!dInner || dInner.ok !== false) p.push('群分发居然派给了会话内成员：' + JSON.stringify(dInner))
    else {
      if (dInner.card !== null) p.push('派给会话内成员却建了卡')
      if (!/没有叫|不是群里的团队|会话内成员/.test(dInner.note)) p.push('被拒的说明没点出「不是群里的团队」：' + dInner.note)
    }
    if (!dTeam || dTeam.ok !== true || !dTeam.card || dTeam.card.draft !== true)
      p.push('派给群里的团队却没建草稿卡：' + JSON.stringify(dTeam))
    /* 工具本体：规格 + 登记 + 加进工具表 + 真调得动 */
    if (!dispatchToolSpec || dispatchToolSpec.name !== 'group_dispatch') p.push('buildGroupDispatchTool 没给出 group_dispatch 规格')
    if (!catalogSrc.includes('group_dispatch:')) p.push('tool-catalog.ts 没登记 group_dispatch')
    if (!turnsSrc.includes('buildGroupDispatchTool()')) p.push('chat-turns.ts 没把群分发工具加进工具表')
    if (!tInner || tInner.isError !== true) p.push('group_dispatch 工具对会话内成员没回错误：' + JSON.stringify(tInner))
    if (!tTeam || tTeam.isError === true) p.push('group_dispatch 工具派给团队时失败了：' + JSON.stringify(tTeam))
    return p.length === 0 ? true : { p }
  })

  /* ───────── 11. 删团队 / 删群：工作副本与分支都保留（R1/R2/R3） ───────── */

  console.log('\n[删除保留工作副本]')
  const rm1 = ipc.removeMember('g-main', add1.memberId)
  const mAfterRm = S.getSession('g-main')
  const refAfterRm = (mAfterRm.members || []).find((m) => m.sessionId === add1.memberId)
  const subAfterRm = S.getSession(add1.memberId)
  const subAfterRmJson = (() => {
    try {
      return sessionJson(add1.memberId)
    } catch {
      return null
    }
  })()
  check('R1', () => {
    const p = []
    if (rm1.ok !== true) p.push('移除成员没成功')
    if (!refAfterRm || refAfterRm.removed !== true) p.push('成员没被标成已移除')
    if (!fs.existsSync(add1.path)) p.push('worktree 目录被删了')
    if (!git(repoA, ['branch', '--list', add1.branch]).trim()) p.push('团队分支被删了')
    if (!M.wtStore.getRecord(add1.path)) p.push('worktree 记录被删了')
    /* 移除团队后它回到顶层列表：parentId 清掉并落盘（不再挂在那条群会话下） */
    if (!subAfterRm) p.push('团队会话被删了（应保留，只是不再挂在群下）')
    else if (subAfterRm.parentId !== undefined) p.push('移除后 parentId 没清：' + subAfterRm.parentId)
    if (!subAfterRmJson || subAfterRmJson.parentId !== undefined) p.push('移除后 parentId 没从盘上清掉：' + JSON.stringify(subAfterRmJson?.parentId))
    const top = S.listSessions().filter((x) => !x.parentId).map((x) => x.id)
    if (!top.includes(add1.memberId)) p.push('移除后它没回到顶层列表')
    return p.length === 0 ? true : { p }
  })

  const del1 = ipc.deleteSession('g-main')
  const gGone = !fs.existsSync(path.join(HOME, 'data', 'chats', 'g-main.json'))
  const subAfterDel = S.getSession(add2.memberId)
  const branchesAfterDel = teamBranches(repoA)
  check('R2', () => {
    const p = []
    if (del1.ok !== true) p.push('删群没成功')
    if (!gGone) p.push('群会话文件还在')
    if (!subAfterDel) p.push('团队会话被一起 purge 了')
    else if (subAfterDel.parentId !== undefined) p.push('团队会话的 parentId 没清：' + subAfterDel.parentId)
    if (!fs.existsSync(add2.path)) p.push('后端的 worktree 目录被删了')
    if (!fs.existsSync(add1.path)) p.push('前端的 worktree 目录被删了')
    if (!branchesAfterDel.includes(add2.branch)) p.push('后端团队分支被删了：' + JSON.stringify(branchesAfterDel))
    return p.length === 0 ? true : { p }
  })

  const r3 = await M.wtRemove.removeWorktree({ path: t2m.path, force: true })
  check('R3', () => {
    const p = []
    if (r3.ok !== true) p.push('worktree:remove 没成功：' + JSON.stringify(r3).slice(0, 160))
    if (r3.branchRemoved === true) p.push('默认把分支也删了（branchRemoved=true）')
    if (!git(repoH, ['branch', '--list', t2m.branch]).trim()) p.push('分支不在：' + t2m.branch)
    if (!r3.warnings || !r3.warnings.some((w) => /保留/.test(w))) p.push('没说明分支被保留：' + JSON.stringify(r3.warnings))
    return p.length === 0 ? true : { p }
  })

  /* ───────── 12.5 chat:stop-member（主进程）· MemberReport.checks/links（审查必修 2 / 建议 3） ───────── */

  console.log('\n[停掉团队 · 回传块判据/链接]')
  const stopIpc = H.get('chat:stop-member')
  const stopFixtures = (() => {
    const gid = 'g-stop'
    S.ensureSession(gid, { personaId: 'p1', focusRoot: null })
    const main = S.getSession(gid)
    main.group = true
    main.baseRepo = path.join(ROOT, 'repoStop')
    fs.mkdirSync(path.join(ROOT, 'repoStop'), { recursive: true })
    /* 两个团队：一个停、一个作为「另一个会话」的对照 */
    main.members = [
      {
        sessionId: 'stop-team-a',
        name: '团队A',
        origin: 'created',
        personaId: 'p1',
        root: null,
        duty: '被停的那个',
        addedAt: 1,
        team: true,
        openTasks: [{ toolUseId: 'tc-a1', task: 'A 的任务', group: 'turn-main-a' }]
      },
      {
        sessionId: 'stop-team-b',
        name: '团队B',
        origin: 'created',
        personaId: 'p1',
        root: null,
        duty: '对照组',
        addedAt: 2,
        team: true
      }
    ]
    S.save(gid)
    /* 忙态：turn-busy-a 在跑（用生产测试钩子 markInsertableForTest 摆 busySessions + insertableTurns），
       并在 activeTurns 挂一个真 AbortController —— 只有它 signal.aborted 才能证明 abortTurn 真被调到了
       （turnAborted 只是 !!turnId，abort 没调也照样是 true） */
    M.turns.markInsertableForTest('stop-team-a', 'turn-busy-a')
    M.state.activeTurns.set('turn-busy-a', new AbortController())
    /* 后台子任务：团队A 两条（都没叫停过），团队B 一条（对照组，不该被算进 A 的 tasks、也不该被带停） */
    const mkBg = (sid, id, stoppedByUser) => ({
      sessionId: sid,
      subagentId: id,
      controller: new AbortController(),
      silent: false,
      stoppedByUser,
      group: 'turn-busy-a'
    })
    const bg = M.state && M.state.backgroundSubagents
    return { gid, main, bg, mkBg }
  })()

  /*
   * S1/S2/S3 的夹具在这里集中摆：
   *   · 先把「团队A 两条后台任务（都没叫停过）+ 团队B 一条对照」摆进 backgroundSubagents；
   *   · 调 chat:stop-member（真 ipcMain handler，走 registerChatIpc 注册的那个）；
   *   · 回读：返回值、openTasks 落盘（重新 readFileSync 会话 JSON）、backgroundSubagents 里 stoppedByUser。
   * backgroundSubagents 是 chat-state 的模块级 Map，只能经 M.state 拿；拿不到就直接让断言失败（不静默跳过）。
   */
  const bgMap = stopFixtures.bg
  const s1 = (() => {
    if (!stopIpc) return { err: 'chat:stop-member 没注册（registerChatIpc 里找不到）' }
    if (!bgMap) return { err: '探针拿不到 backgroundSubagents（chat-state 未导出）' }
    const { gid } = stopFixtures
    bgMap.set('bg-a-run', stopFixtures.mkBg('stop-team-a', 'sub-a1', false))
    bgMap.set('bg-a-run2', stopFixtures.mkBg('stop-team-a', 'sub-a2', false))
    bgMap.set('bg-b-run', stopFixtures.mkBg('stop-team-b', 'sub-b1', false))
    const r = stopIpc(null, gid, 'stop-team-a')
    /* 回读落盘：从磁盘读会话 JSON，不看内存对象 */
    const disk = JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'chats', gid + '.json'), 'utf8'))
    const refDisk = (disk.members || []).find((m) => m.sessionId === 'stop-team-a')
    const stillBusy = M.locks.busySessions.get('stop-team-a')
    const bgA = ['bg-a-run', 'bg-a-run2'].map((k) => bgMap.get(k))
    const bEntry = bgMap.get('bg-b-run')
    return {
      r,
      refDisk,
      stillBusy,
      aborted: (M.state.activeTurns.get('turn-busy-a') || { signal: { aborted: null } }).signal.aborted,
      bgAStopped: bgA.map((b) => (b ? b.stoppedByUser : null)),
      bStopped: bEntry ? bEntry.stoppedByUser : null
    }
  })()

  check('S1', () => {
    const p = []
    if (s1.err) return [s1.err]
    const r = s1.r || {}
    if (r.ok !== true) p.push('ok 不是 true：' + JSON.stringify(r).slice(0, 160))
    if (r.turnAborted !== true) p.push('turnAborted 不是 true（在跑的那一轮没被中止）：' + JSON.stringify(r))
    if (s1.aborted !== true) p.push('活动回合的 AbortController 没被 abort（abortTurn 没真调到）：' + JSON.stringify(s1.aborted))
    if (r.tasks && r.tasks.total !== 2) p.push(`tasks.total = ${r.tasks && r.tasks.total}（应为 2：团队A 名下两条）`)
    if (r.tasks && r.tasks.stopped !== 2) p.push(`tasks.stopped = ${r.tasks && r.tasks.stopped}（应为 2：两条都没停过、这次都叫停了）`)
    if (r.tasks && r.tasks.remaining !== 0) p.push(`tasks.remaining = ${r.tasks && r.tasks.remaining}（应为 0：两条都已 stoppedByUser）`)
    /* busySessions 什么时候清：abortTurn 只 abort 活动回合 + releasePending，清表在 runTurn 收尾（chat-turns.ts:982）。
       夹具没有跑真回合，所以这里不断 busySessions（断了是断 harness 不是断产品）。 */
    if (!s1.refDisk) p.push('落盘后名单里找不到团队A')
    else {
      if (s1.refDisk.removed === true) p.push('removed 被改成了 true（停止 ≠ 移除）')
      if ((s1.refDisk.openTasks || []).length !== 0) p.push('落盘的 openTasks 没清空：' + JSON.stringify(s1.refDisk.openTasks))
      if (s1.refDisk.openTask !== undefined) p.push('旧字段 openTask 还在：' + JSON.stringify(s1.refDisk.openTask))
    }
    if (s1.bgAStopped[0] !== true) p.push('bg-a-run 没被标 stoppedByUser')
    return p.length === 0 ? true : { p }
  })

  check('S2', () => {
    if (s1.err) return [s1.err]
    const p = []
    /* 成员不在名单 → ok:false + 三值归零 */
    const notFound = stopIpc(null, stopFixtures.gid, 'no-such-member')
    if (notFound.ok !== false) p.push('成员不在名单却回了 ok:' + JSON.stringify(notFound))
    if (notFound.turnAborted !== false) p.push('成员不在名单却回了 turnAborted:' + JSON.stringify(notFound))
    if (!notFound.tasks || notFound.tasks.total !== 0 || notFound.tasks.stopped !== 0 || notFound.tasks.remaining !== 0)
      p.push('成员不在名单时 tasks 不是全 0：' + JSON.stringify(notFound.tasks))
    /* 已 removed 的成员 → 同 ok:false */
    const main = S.getSession(stopFixtures.gid)
    const refB = (main.members || []).find((m) => m.sessionId === 'stop-team-b')
    refB.removed = true
    S.save(stopFixtures.gid)
    const removed = stopIpc(null, stopFixtures.gid, 'stop-team-b')
    if (removed.ok !== false) p.push('已 removed 的成员却回了 ok:' + JSON.stringify(removed))
    refB.removed = undefined
    S.save(stopFixtures.gid)
    /* 空闲成员（没有 busySessions、没有后台任务）→ ok:true, turnAborted:false */
    const idle = stopIpc(null, stopFixtures.gid, 'stop-team-b')
    if (idle.ok !== true) p.push('空闲成员回了 ok:' + JSON.stringify(idle))
    if (idle.turnAborted !== false) p.push('空闲成员的 turnAborted 应为 false：' + JSON.stringify(idle))
    if (idle.tasks && idle.tasks.total !== 1) p.push('空闲成员名下 1 条后台任务（bg-b-run），total 应为 1：' + JSON.stringify(idle.tasks))
    if (idle.tasks && idle.tasks.stopped !== 1) p.push('空闲成员的 1 条后台任务应被叫停：' + JSON.stringify(idle.tasks))
    return p.length === 0 ? true : { p }
  })

  check('S3', () => {
    if (s1.err) return [s1.err]
    const p = []
    /* 对照组：团队B 的后台任务不该被团队A 的停止带停（stoppedByUser 仍为 false） */
    if (s1.bStopped !== false) p.push('另一个会话的后台任务被连带停掉了（bg-b-run.stoppedByUser=' + s1.bStopped + '）')
    /* 停完后：团队A 名下每条都真被标了 stoppedByUser（回读的是 map 里的实际状态，不是返回值） */
    if (s1.bgAStopped.some((v) => v !== true)) p.push('团队A 的后台任务没全被标 stoppedByUser：' + JSON.stringify(s1.bgAStopped))
    /* 再摆一条没叫停的任务 + 把 busy 摆回去：第二次停的 total 要跟着 map 走（3 条），remaining 仍为 0 */
    bgMap.set('bg-a2-run', stopFixtures.mkBg('stop-team-a', 'sub-a3', false))
    M.turns.markInsertableForTest('stop-team-a', 'turn-busy-a2')
    const r2 = stopIpc(null, stopFixtures.gid, 'stop-team-a')
    if (r2.ok !== true) p.push('第二次停 ok 不是 true：' + JSON.stringify(r2))
    if (!r2.tasks || r2.tasks.total !== 3) p.push('第二次 tasks.total 应为 3（map 里该会话 3 条）：' + JSON.stringify(r2.tasks))
    if (!r2.tasks || r2.tasks.remaining !== 0) p.push('第二次 remaining 应为 0：' + JSON.stringify(r2.tasks))
    /* 已叫停过的不重复计数：3 条里前两条第一次停时已 stoppedByUser → 这次只算新摆的 bg-a2-run 一条 */
    if (!r2.tasks || r2.tasks.stopped !== 1) p.push('第二次 tasks.stopped 应为 1（已叫停过的不重复计）：' + JSON.stringify(r2.tasks))
    /* 停完之后该会话每条都 stoppedByUser=true（含新摆的那条） */
    const afterA = ['bg-a-run', 'bg-a-run2', 'bg-a2-run'].map((k) => (bgMap.get(k) || {}).stoppedByUser)
    if (afterA.some((v) => v !== true)) p.push('第二次停完后仍有未叫停的：' + JSON.stringify(afterA))
    M.turns.clearInsertableForTest('stop-team-a', 'turn-busy-a2')
    M.state.activeTurns.delete('turn-busy-a')
    for (const k of ['bg-a-run', 'bg-a-run2', 'bg-b-run', 'bg-a2-run']) bgMap.delete(k)
    /*
     * 「remaining 是真回读」只能静态断：`stopBackgroundSubagent` 对该会话的每条都返回 true（除非条目不在 map 里），
     * 所以停完后 remaining 恒为 0 —— 行为上与「拿 total - stopped 算」结果相同、分不出来。
     * 能分的是源码：remaining 必须是读 backgroundSubagents 里 `!b.stoppedByUser` 的条数。
     */
    /* 读经 applyAnchors 的源码（不是盘上原文），否则 --break 的注入在这里看不见 */
    const chatSrc = stripComments(readRaw('main/services/chat.ts'))
    const i0 = chatSrc.indexOf("'chat:stop-member'")
    if (i0 < 0) p.push('chat.ts 里找不到 chat:stop-member')
    else {
      const block = chatSrc.slice(i0, i0 + 2200)
      if (!/backgroundSubagents\.values\(\)/.test(block)) p.push('stop-member 里没读 backgroundSubagents（remaining 不是回读）')
      if (!/!b\.stoppedByUser/.test(block)) p.push('stop-member 里 remaining 没有按 !b.stoppedByUser 过滤')
      if (/remaining\s*=\s*[^\n]*(?:\btotal|mine\.length)\s*-/.test(block))
        p.push('remaining 是拿 total - stopped 算的（不是回读）：' + block.match(/remaining\s*=\s*[^\n]*/))
    }
    return p.length === 0 ? true : { p }
  })

  check('S4', () => {
    const p = []
    const reply = [
      '做了什么：改了 x。',
      '',
      '判据：check-154-group-chat 41 PASS / 0 FAIL',
      '- 验证：node .deva/qa/check-220-research-first.cjs → 13/0',
      '测试 全绿',
      '```',
      '验证：这行在代码块里，不该被收',
      '```',
      '实测：scrollTop 不跳',
      '链接：https://example.com/a',
      '见 https://example.com/a 与 https://example.com/b。',
      '又见 https://example.com/b'
    ].join('\n')
    const checks = M.memberTools.parseReplyChecks(reply)
    const links = M.memberTools.parseReplyLinks(reply)
    if (checks.length !== 4) p.push('代码块里的行被收了 / 条数不对：' + JSON.stringify(checks))
    if (checks.some((c) => c.includes('不该被收'))) p.push('代码块里的「验证：…」没跳过：' + JSON.stringify(checks))
    if (links.length !== 2 || links[0] !== 'https://example.com/a') p.push('链接去重不对：' + JSON.stringify(links))
    /* 上限 5 */
    const many = Array.from({ length: 8 }, (_, i) => `验证：第 ${i + 1} 条 PASS`).join('\n')
    if (M.memberTools.parseReplyChecks(many).length !== 5) p.push('判据没截到 5 条：' + M.memberTools.parseReplyChecks(many).length)
    const manyLinks = Array.from({ length: 8 }, (_, i) => `https://e.com/${i}`).join(' ')
    if (M.memberTools.parseReplyLinks(manyLinks).length !== 5) p.push('链接没截到 5 条')
    /* 截断 200 */
    const longOne = M.memberTools.parseReplyChecks('判据：' + 'x'.repeat(400))[0] || ''
    if (longOne.length !== 201 || !longOne.endsWith('…')) p.push('超长判据没截到 200+…：len=' + longOne.length)
    /* 句末标点 / markdown 链接 */
    if (M.memberTools.parseReplyLinks('见 https://e.com/a。')[0] !== 'https://e.com/a') p.push('句末标点进了链接')
    if (M.memberTools.parseReplyLinks('[文字](https://e.com/m)')[0] !== 'https://e.com/m') p.push('markdown 链接没只取 url')
    /* 「判据结果如下」这种不算一条 */
    if (M.memberTools.parseReplyChecks('判据结果如下').length !== 0) p.push('「判据结果如下」被当成了一条判据')
    return p.length === 0 ? true : { p }
  })

  check('S5', () => {
    const p = []
    const report = {
      id: 'rp_s5',
      member: '测试',
      title: '任务',
      summary: '摘要',
      steps: [{ label: 'did', text: '改了 x' }],
      needsVerdict: false,
      files: ['a.ts'],
      checks: ['判据：check-154-group-chat 41 PASS / 0 FAIL', '验证：13/0', '测试 全绿', '实测：scrollTop 不跳'],
      links: ['https://example.com/a', 'https://example.com/b']
    }
    const block1 = M.memberTools.buildReportBlock(report)
    const parsed1 = M.memberTools.parseReportBlock(block1)
    if (!parsed1) return ['buildReportBlock 写出的块 parseReportBlock 解不出来：' + block1.slice(0, 200)]
    if (JSON.stringify(parsed1.checks) !== JSON.stringify(report.checks)) p.push('回读的 checks 与写入不一致：' + JSON.stringify(parsed1.checks))
    if (JSON.stringify(parsed1.links) !== JSON.stringify(report.links)) p.push('回读的 links 与写入不一致：' + JSON.stringify(parsed1.links))
    const block2 = M.memberTools.buildReportBlock(parsed1)
    if (block2 !== block1) p.push('写→解析→再写不幂等（两轮块文本不同）')
    /* 老回传块（无 判据：/链接： 行）解析给空数组、不炸 */
    const oldBlock = ['<成员回传>', '交差：rp_old', '成员：测试', '任务：老任务', '摘要：老摘要', '拍板：告知', '改动：a.ts', '步骤：做了什么：老一步', '</成员回传>'].join('\n')
    const oldParsed = M.memberTools.parseReportBlock(oldBlock)
    if (!oldParsed) p.push('老回传块解析返回 null（应给对象、checks/links 空数组）')
    else {
      if (!Array.isArray(oldParsed.checks) || oldParsed.checks.length !== 0) p.push('老回传块的 checks 不是空数组：' + JSON.stringify(oldParsed.checks))
      if (!Array.isArray(oldParsed.links) || oldParsed.links.length !== 0) p.push('老回传块的 links 不是空数组：' + JSON.stringify(oldParsed.links))
    }
    /* 缺 checks/links 字段的老调用方传参不崩 */
    let oldCallOk = false
    try {
      const b2 = M.memberTools.buildReportBlock({ id: 'rp_y', member: 'm', title: 't', summary: '', steps: [], needsVerdict: false, files: [] })
      oldCallOk = typeof b2 === 'string' && b2.includes('</成员回传>')
    } catch (e) {
      p.push('缺 checks/links 字段的老调用方传参崩了：' + (e && e.message))
    }
    if (!oldCallOk) p.push('缺 checks/links 字段的老调用方没写出块')
    return p.length === 0 ? true : { p }
  })

  check('S6', () => {
    const p = []
    /* 回传格式残留①：回传块里「判据：验证：」「判据：判据：」叠字。
       修法：parseReplyChecks 剥掉五类前缀只留正文，展示层（buildReportBlock）再加唯一一个「判据：」。
       五类各来一行，全部应只留正文。 */
    const reply = [
      '判据：check-154 41 PASS / 0 FAIL',
      '验证：node .deva/qa/check-x.cjs → 13/0',
      '测试 全绿',
      '实测：scrollTop 不跳',
      '校验：与快照逐字节一致'
    ].join('\n')
    const checks = M.memberTools.parseReplyChecks(reply)
    if (checks.length !== 5) p.push('五类前缀的判据行没全收（应 5 条）：' + JSON.stringify(checks))
    const stillPrefixed = checks.filter((c) => /^(?:验证|判据|测试|实测|校验)(?:[：:\s]|$)/.test(c))
    if (stillPrefixed.length) p.push('parseReplyChecks 没剥掉前缀词（叠字来源）：' + JSON.stringify(stillPrefixed))
    /* 走产品那条路：交差正文 → parseReplyChecks → buildReportBlock（reportBlockOf 用的同一套） */
    const report = { id: 'rp_s6', member: 'm', title: 't', summary: '', steps: [], needsVerdict: false, files: [], checks, links: [] }
    const block = M.memberTools.buildReportBlock(report)
    const doubled = block.split('\n').filter((l) => /^判据：(?:验证|判据|测试|实测|校验)[：:\s]/.test(l))
    if (doubled.length) p.push('回传块出现叠字前缀行：' + doubled.join(' | '))
    if (!block.split('\n').includes('判据：check-154 41 PASS / 0 FAIL'))
      p.push('正文没带上唯一的「判据：」前缀：' + block.split('\n').filter((l) => l.startsWith('判据：')).join(' | '))
    /* 卡片按 parseReportBlock 回读：解析得出来的话，每条都该是正文（无五类前缀）。
       用「解析得出才查」的写法，不把 S6 绑死在 parseReportBlock 上（那处是 S5/checks-drop-parse 的范围）。 */
    const back = M.memberTools.parseReportBlock(block)
    if (back && back.checks.some((c) => /^(?:验证|判据|测试|实测|校验)(?:[：:\s]|$)/.test(c)))
      p.push('回读的卡片数据仍带前缀词：' + JSON.stringify(back.checks))
    return p.length === 0 ? true : { p }
  })

  check('S7', () => {
    const p = []
    /* 回传格式残留②：report_to_main / reply_task 描述没交代「做了什么 / 遇到什么 / 怎么解决」行首词，
       而 parseReplySteps（chat-members.ts reportBlockOf 侧）靠这些词抽回传卡步骤——成员不按此写则步骤为空。
       两条工具描述都必须出现这三个词，且 parseReplySteps 真能把它们解析成 did / hit / fix（防提示词与解析器分叉）。 */
    const need = ['做了什么', '遇到什么', '怎么解决']
    for (const [name, spec] of [
      ['report_to_main', M.memberTools.reportToMainTool()],
      ['reply_task', M.memberTools.replyTaskTool()]
    ]) {
      const d = (spec && spec.description) || ''
      const miss = need.filter((w) => !d.includes(w))
      if (miss.length) p.push(`${name} 描述缺行首词：${miss.join('、')}`)
    }
    const steps = M.memberTools.parseReplySteps('做了什么：改了 x\n遇到什么：撞到 y\n怎么解决：换成 z')
    const labels = steps.map((s) => s.label).sort().join(',')
    if (labels !== 'did,fix,hit') p.push('parseReplySteps 与三步词对不上（提示词会指向解析不出的写法）：' + labels)
    return p.length === 0 ? true : { p }
  })

  /* ───────── 13. 界面（esbuild 打 main.tsx + dev-mock 假桥 + headless Chrome） ───────── */

  console.log('\n[界面]')

  // U3 的服务侧：拉一条已有会话进群（新建角色那一路后面几节已经跑过多遍）
  const repoU = makeRepo(path.join(ROOT, 'repoU'), 'dev')
  newGroup('g-pull', repoU)
  const exConv = S.ensureSession('ex-conv', { personaId: 'p1', focusRoot: null })
  exConv.title = '已有会话'
  exConv.messages = [{ role: 'user', content: '旧历史' }]
  S.save('ex-conv')
  const pulled = await M.team.joinTeam('g-pull', { memberSessionId: 'ex-conv', duty: '拉进来的' })
  const exAfter = S.getSession('ex-conv')

  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-154-ui-'))
  await esbuild.build({
    entryPoints: [path.join(SRC, 'renderer/src/main.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  // 会话 id / 标题不写死：从假桥的 listSessions() 现取（dev-mock 的种子在改，写死会跟着漂）
  let GROUP_ID = ''
  let GROUP_TITLE = ''
  let EMPTY_GROUP_TITLE = ''
  let PLAIN_TITLE = ''
  const LONG_TEXT =
    '这一条是超长样例：' +
    '团队在这一轮里同时改了渲染层与主进程，两边都要各自开一份工作副本并把冲突解清楚，'.repeat(2) +
    ' https://example.com/' +
    'a'.repeat(120)

  const browser = await launchQaBrowser(puppeteer, { label: '154-group-ui', executablePath: chromePath, args: ['--no-sandbox'] })
  const uiFacts = { pageErrors: [] }
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => uiFacts.pageErrors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) uiFacts.pageErrors.push(m.text())
    })
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })
    // 给群会话注入超长样例（L2）：dev-mock 的种子消息都短，溢出量不出来。
    // 「是不是群」问假桥自己的 listSessions()（group === true），不写死会话 id。
    await page.evaluateOnNewDocument((long) => {
      const extra = [
        { role: 'user', text: long, attachments: [] },
        { role: 'assistant', blocks: [{ kind: 'text', text: '群管理汇总：' + long }], durationMs: 100 },
        { role: 'user', text: 'https://example.com/' + 'b'.repeat(200), attachments: [] }
      ]
      let real
      let groupIds = null
      const isGroupSession = async (id) => {
        if (!groupIds) {
          try {
            const list = await real.chat.listSessions()
            groupIds = new Set(
              (list || [])
                .filter((s) => s && s.group === true && (s.members || []).length > 0)
                .map((s) => s.id)
            )
          } catch {
            groupIds = new Set()
          }
        }
        return groupIds.has(id)
      }
      Object.defineProperty(window, 'deva', {
        configurable: true,
        get() {
          return real
        },
        set(v) {
          if (v && v.chat) {
            const origAttach = v.chat.attachSession
            const origLoad = v.chat.loadSession
            v.chat.attachSession = async (id) => {
              const r = await origAttach(id)
              return (await isGroupSession(id)) ? { ...r, messages: r.messages.concat(extra) } : r
            }
            v.chat.loadSession = async (id, p) => {
              const list = await origLoad(id, p)
              return (await isGroupSession(id)) ? list.concat(extra) : list
            }
          }
          real = v
        }
      })
    }, LONG_TEXT)
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(1500)

    // ── 会话清单（群会话两条：有成员的 + 空群；普通会话一条）
    const uiSessions = await page.evaluate(async () =>
      (await window.deva.chat.listSessions()).map((s) => ({
        id: s.id,
        title: s.title,
        group: s.group === true,
        members: (s.members || []).length
      }))
    )
    uiFacts.groupSessions = uiSessions.filter((s) => s.group).map((s) => s.title)
    const gWithMembers = uiSessions.find((s) => s.group && s.members > 0)
    const gEmpty = uiSessions.find((s) => s.group && s.members === 0)
    const plainConv = uiSessions.find((s) => !s.group && s.id !== 'sess_preview_5')
    GROUP_ID = gWithMembers ? gWithMembers.id : ''
    GROUP_TITLE = gWithMembers ? gWithMembers.title : ''
    EMPTY_GROUP_TITLE = gEmpty ? gEmpty.title : ''
    PLAIN_TITLE = plainConv ? plainConv.title : ''
    uiFacts.missingFixtures = [
      GROUP_TITLE ? '' : 'dev-mock 里没有带成员的团队群',
      EMPTY_GROUP_TITLE ? '' : 'dev-mock 里没有空群',
      PLAIN_TITLE ? '' : 'dev-mock 里没有普通会话'
    ].filter(Boolean)

    // ── 新建会话菜单（U1）：点「团队群」弹选仓库弹层
    // 等外壳真的挂上来（dev-mock 首屏有延迟；渲染没完成时点不到按钮）
    const addBtnReady = await waitFor(
      () => page.evaluate(() => !!document.querySelector('.cf-rail__addbtn')).catch(() => false),
      8000
    )
    if (!addBtnReady) {
      console.log('  外壳没挂上来：pageErrors=' + JSON.stringify(uiFacts.pageErrors.slice(0, 5)))
      throw new Error('外壳没挂上来（.cf-rail__addbtn 一直没出现），界面断言无法进行')
    }
    await page.click('.cf-rail__addbtn')
    await sleep(500)
    uiFacts.addMenu = await page.evaluate(() =>
      [...document.querySelectorAll('.cf-addmenu__pop .cf-addmenu__item')].map((e) =>
        (e.textContent || '').replace(/\s+/g, ' ').trim()
      )
    )
    uiFacts.addMenuTeamItem = uiFacts.addMenu.find((t) => t === '团队群') !== undefined
    const clickedNewGroup = await page.evaluate(() => {
      const it = [...document.querySelectorAll('.cf-addmenu__pop .cf-addmenu__item')].find(
        (e) => (e.textContent || '').trim() === '团队群'
      )
      if (!it) return false
      it.click()
      return true
    })
    await sleep(900)
    uiFacts.newGroupDialogTitle = clickedNewGroup
      ? await page.evaluate(() => {
          const m = document.querySelector('[role="dialog"], .modal__card, .modal')
          return m ? ((m.querySelector('.cf-modal__title, .modal__title') || m).textContent || '').trim() : null
        })
      : null
    await page.keyboard.press('Escape')
    await sleep(400)
    uiFacts.newGroupDialogClosed = await page.evaluate(() => !document.querySelector('.modal__card, [role="dialog"]'))
    if (uiFacts.addMenuTeamItem === false) {
      await page.keyboard.press('Escape')
      await sleep(200)
    }

    // ── 会话右键菜单（U2）+ 行上的群标记（U5）
    const ctxOf = async (titlePart) => {
      await page.evaluate((t) => {
        const el = [...document.querySelectorAll('.cf-thread')].find((x) => (x.textContent || '').includes(t))
        if (!el) return
        const r = el.getBoundingClientRect()
        el.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 12, clientY: r.top + 12 })
        )
      }, titlePart)
      await sleep(600)
      return page.evaluate(() =>
        [...document.querySelectorAll('.cf-ctx [role="menuitem"], .cf-ctx [role="menuitemradio"]')].map((e) => (e.textContent || '').trim())
      )
    }
    const ctxClick = async (label) => {
      const hit = await page.evaluate((lab) => {
        const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find((e) => (e.textContent || '').trim() === lab)
        if (!it) return false
        it.click()
        return true
      }, label)
      await sleep(900)
      return hit
    }
    uiFacts.ctxPlain = await ctxOf(PLAIN_TITLE)
    const clickedConvert = uiFacts.ctxPlain.includes('转为团队群') ? await ctxClick('转为团队群') : false
    uiFacts.convertDialogTitle = clickedConvert
      ? await page.evaluate(() => {
          const m = document.querySelector('[role="dialog"], .modal__card, .modal')
          return m ? ((m.querySelector('.cf-modal__title, .modal__title') || m).textContent || '').trim() : null
        })
      : null
    await page.keyboard.press('Escape')
    await sleep(400)
    uiFacts.ctxGroup = await ctxOf(GROUP_TITLE)
    await page.keyboard.press('Escape')
    await sleep(250)
    uiFacts.markerRows = await page.evaluate(() =>
      [...document.querySelectorAll('.cf-thread')].map((row) => ({
        title: ((row.querySelector('.cf-thread__title') || {}).textContent || '').trim(),
        badge: ((row.querySelector('.cf-thread__badge') || {}).textContent || '').trim()
      }))
    )

    // ── 「加入团队」入口（U3）：在会话视图里的可点控件里找（现在落在输入框左下角，不在头部）
    const openThread = async (titlePart) => {
      const found = await page.evaluate((t) => {
        const el = [...document.querySelectorAll('.cf-thread')].find((x) => (x.textContent || '').includes(t))
        if (!el) return false
        el.click()
        return true
      }, titlePart)
      await sleep(1000)
      return found
    }
    const convButtons = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.cf-conv button, .cf-conv [role="button"]')]
          .map((e) => (e.textContent || '').trim())
          .filter(Boolean)
      )
    await openThread(GROUP_TITLE)
    uiFacts.groupConvBtns = await convButtons()
    await openThread(EMPTY_GROUP_TITLE)
    uiFacts.emptyConvBtns = await convButtons()
    uiFacts.emptyHint = await page.evaluate(() => (document.querySelector('.cf-msgs') || {}).textContent || '')
    await openThread(PLAIN_TITLE)
    uiFacts.plainConvBtns = await convButtons()

    // 点群会话里的「加入团队」→ 弹层两路（新建团队 / 拉已有会话）
    await openThread(GROUP_TITLE)
    const clickedAddTeam = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.cf-conv button, .cf-conv [role="button"]')].find(
        (x) => (x.textContent || '').trim() === '加入团队'
      )
      if (!el) return false
      el.click()
      return true
    })
    await sleep(900)
    uiFacts.addDialog = clickedAddTeam
      ? await page.evaluate(() => {
          const m = document.querySelector('[role="dialog"], .modal__card, .modal')
          if (!m) return null
          return {
            title: ((m.querySelector('.cf-modal__title, .modal__title') || m).textContent || '').trim(),
            text: (m.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400),
            tabs: [...m.querySelectorAll('[role="tab"], button')].map((b) => (b.textContent || '').trim()),
            inputs: [...m.querySelectorAll('input, textarea')].map((e) => e.getAttribute('placeholder') || '')
          }
        })
      : null
    // 切到「拉已有会话」tab：应列出可拉进群的普通会话
    uiFacts.pullOptions = null
    if (uiFacts.addDialog) {
      const tabHit = await page.evaluate(() => {
        const m = document.querySelector('[role="dialog"], .modal__card, .modal')
        const b = [...m.querySelectorAll('button, [role="tab"]')].find((x) => (x.textContent || '').trim() === '拉已有会话')
        if (!b) return false
        b.click()
        return true
      })
      await sleep(600)
      if (tabHit) {
        uiFacts.pullOptions = await page.evaluate(() => {
          const m = document.querySelector('[role="dialog"], .modal__card, .modal')
          return [...m.querySelectorAll('[role="option"], .cf-grpdlg__row, li')].map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 12)
        })
      }
    }
    await page.keyboard.press('Escape')
    await sleep(400)
    uiFacts.addDialogClosed = await page.evaluate(() => !document.querySelector('.modal__card, [role="dialog"]'))

    // ── Composer 上原「新建工作区」按钮（U4）
    await openThread(GROUP_TITLE)
    uiFacts.composer = await page.evaluate(() => ({
      newWorkspaceButtons: [...document.querySelectorAll('.cf-conv button, .cf-conv [role="button"]')].filter(
        (b) => (b.textContent || '').trim() === '新工作区'
      ).length,
      chips: [...document.querySelectorAll('.cf-conv .cf-wschip')].map((e) => (e.textContent || '').trim())
    }))

    // ── L2：超长样例下的横向溢出（拉窄到 640 再看一次）
    await page.setViewport({ width: 640, height: 820, deviceScaleFactor: 1 })
    await sleep(800)
    uiFacts.overflow = await page.evaluate(() => {
      const el = document.querySelector('.cf-msgs')
      const bubbles = [...document.querySelectorAll('.cf-msg')].map((b) => b.scrollWidth - b.clientWidth)
      return {
        hasLong: document.body.textContent.includes('这一条是超长样例'),
        msgCount: document.querySelectorAll('.cf-msg').length,
        msgsScrollWidth: el ? el.scrollWidth : null,
        msgsClientWidth: el ? el.clientWidth : null,
        maxBubbleOverflow: Math.max(0, ...bubbles),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
      }
    })
  } finally {
    await browser.close()
  }

  check('U1', () => {
    const p = [...uiFacts.missingFixtures]
    if (!uiFacts.addMenuTeamItem) p.push('新建会话菜单里没有「团队群」：' + JSON.stringify(uiFacts.addMenu.map((t) => t.slice(0, 12))))
    if (!uiFacts.newGroupDialogTitle || !uiFacts.newGroupDialogTitle.includes('新建团队群'))
      p.push('点「团队群」没弹选仓库弹层：' + JSON.stringify(uiFacts.newGroupDialogTitle))
    if (uiFacts.newGroupDialogClosed !== true) p.push('Esc 关不掉这个弹层')
    return p.length === 0 ? true : { p }
  })

  check('U2', () => {
    const p = [...uiFacts.missingFixtures]
    if (!uiFacts.ctxPlain.includes('转为团队群')) p.push('普通会话的右键菜单里没有「转为团队群」：' + JSON.stringify(uiFacts.ctxPlain))
    if (!uiFacts.convertDialogTitle || !uiFacts.convertDialogTitle.includes('转为团队群'))
      p.push('点「转为团队群」没弹选仓库弹层：' + JSON.stringify(uiFacts.convertDialogTitle))
    if (uiFacts.ctxGroup.includes('转为团队群')) p.push('已经是团队群的会话还显示「转为团队群」')
    return p.length === 0 ? true : { p }
  })

  check('U3', () => {
    const p = [...uiFacts.missingFixtures]
    const hit = (list) => list.some((t) => t.includes('加入团队'))
    if (!hit(uiFacts.groupConvBtns)) p.push('群会话里没有「加入团队」入口')
    if (!hit(uiFacts.emptyConvBtns)) p.push('空群（0 成员）里没有「加入团队」入口（最需要它的时候反而看不见）')
    if (hit(uiFacts.plainConvBtns)) p.push('普通会话里不该出现「加入团队」入口')
    if (!/加入团队/.test(uiFacts.emptyHint)) p.push('空群空态没指向「加入团队」：' + String(uiFacts.emptyHint).slice(0, 80))
    const d = uiFacts.addDialog
    if (!d) p.push('点「加入团队」没弹层')
    else {
      if (!d.title.includes('加入团队')) p.push('弹层标题不对：' + d.title)
      if (!d.tabs.includes('新建团队') || !d.tabs.includes('拉已有会话')) p.push('弹层缺两路入口：' + JSON.stringify(d.tabs))
      if (!d.inputs.some((ph) => ph.includes('前端'))) p.push('新建团队那一路缺团队名输入：' + JSON.stringify(d.inputs))
      if (!/团队名/.test(d.text) || !/职责/.test(d.text)) p.push('新建团队那一路缺团队名 / 职责标签：' + d.text.slice(0, 120))
      if (!uiFacts.pullOptions || uiFacts.pullOptions.length === 0) p.push('「拉已有会话」里没有可拉的会话')
      else if (PLAIN_TITLE && !uiFacts.pullOptions.some((t) => t.includes(PLAIN_TITLE))) p.push('可拉清单里没有那条普通会话：' + JSON.stringify(uiFacts.pullOptions))
    }
    if (uiFacts.addDialogClosed !== true) p.push('Esc 关不掉加入团队弹层')
    // 两路都在服务侧真跑过：新建团队（前面几节 addTeam）+ 拉已有会话（这一节）
    if (!pulled.ok) p.push('拉已有会话进群失败：' + JSON.stringify(pulled).slice(0, 160))
    else {
      if (!fs.existsSync(pulled.path)) p.push('拉进群后没建出 worktree')
      if (exAfter.parentId !== 'g-pull') p.push('被拉进来的会话没挂到群下')
      if (exAfter.messages.length !== 1) p.push('被拉进来的会话历史被改了')
      if (pulled.path === repoU) p.push('worktree 就是主仓库本身')
    }
    return p.length === 0 ? true : { p }
  })

  check('U4', () => {
    const p = []
    if (uiFacts.composer.newWorkspaceButtons !== 0) p.push(`还留着「新工作区」按钮：${uiFacts.composer.newWorkspaceButtons} 个`)
    if (!uiFacts.composer.chips.some((t) => t.includes('挂载工作区'))) p.push('同位置的「挂载工作区」胶囊没了：' + JSON.stringify(uiFacts.composer.chips))
    if (uiFacts.composer.chips.some((t) => /新工作区/.test(t))) p.push('Composer 上还有新工作区入口：' + JSON.stringify(uiFacts.composer.chips))
    return p.length === 0 ? true : { p }
  })

  check('U5', () => {
    const p = [...uiFacts.missingFixtures]
    const withBadge = uiFacts.markerRows.filter((r) => r.badge === '群').map((r) => r.title)
    const withoutBadge = uiFacts.markerRows.filter((r) => r.badge !== '群').map((r) => r.title)
    if (withBadge.length !== uiFacts.groupSessions.length)
      p.push(`带「群」标记的会话 ${withBadge.length} 条，会话清单里的群会话 ${uiFacts.groupSessions.length} 条：` + JSON.stringify(withBadge))
    for (const t of [GROUP_TITLE, EMPTY_GROUP_TITLE]) {
      if (t && !withBadge.some((x) => x.includes(t))) p.push('群会话漏了标记：' + t)
      if (t && withoutBadge.some((x) => x.includes(t))) p.push('群会话没带标记：' + t)
    }
    return p.length === 0 ? true : { p }
  })

  check('L2', () => {
    const o = uiFacts.overflow
    const p = []
    if (!o.hasLong) p.push('超长样例没注入成功（量不出溢出）')
    if (o.msgCount <= 2) p.push(`消息条数 ${o.msgCount}（超长样例没渲染出来）`)
    if (o.msgsScrollWidth === null) p.push('找不到消息流容器 .cf-msgs')
    else if (o.msgsScrollWidth > o.msgsClientWidth + 1) p.push(`消息流横向溢出：${o.msgsScrollWidth} > ${o.msgsClientWidth}`)
    if (o.maxBubbleOverflow > 1) p.push(`消息气泡横向溢出 ${o.maxBubbleOverflow}px`)
    if (o.docOverflow > 1) p.push(`整页横向溢出 ${o.docOverflow}px`)
    return p.length === 0 ? true : { p }
  })

  if (uiFacts.pageErrors.length) console.log('  页面报错：' + JSON.stringify(uiFacts.pageErrors))

  /* ───────── 群管理三通道 · preload 暴露（H1–H4，主进程补齐后新增） ───────── */
  console.log('\n[群管理：改名 / 团队数上限 / 换群管理角色]')

  // H1：preload 真暴露这四个方法、MemberMeta 声明了 team（纯源码，轻量、零副作用）
  check('H1', () => {
    const pre = stripComments(readRaw('preload/index.ts'))
    const p = []
    for (const n of ['stopMember:', 'renameTeam:', 'setGroupPersona:', 'setGroupTeamLimit:'])
      if (!pre.includes(n)) p.push('preload 缺方法 ' + n)
    const at = pre.indexOf('interface MemberMeta')
    const meta = at < 0 ? '' : pre.slice(at, at + 1400)
    if (!/team\?:\s*boolean/.test(meta)) p.push('MemberMeta 没声明 team?: boolean')
    return p.length === 0 ? true : { p }
  })

  // 起一个独立的群做三条通道的服务侧断言（不碰 g-main，免得干扰别处对成员 / worktree 数量的比较）
  newSession('g-plain') // 非群会话，用来断「非群被拒」
  const adminOn = newGroup('g-admin', repoA)
  const adminAdd = await ipc.addTeam({ sessionId: 'g-admin', name: '前端', duty: '界面' })

  check('H2', () => {
    if (!adminOn.ok) return { adminOn }
    if (!adminAdd.ok) return { adminAdd }
    const p = []
    const teamId = adminAdd.memberId
    const r = ipc.renameTeam({ sessionId: 'g-admin', memberSessionId: teamId, name: '设计' })
    if (!r.ok) p.push('改名失败：' + JSON.stringify(r))
    else if (r.name !== '设计') p.push('回的不是新名：' + r.name)
    const ref = (S.getSession('g-admin').members || []).find((m) => m.sessionId === teamId)
    if (!ref || ref.name !== '设计') p.push('成员台账名没改：' + (ref && ref.name))
    const sub = S.getSession(teamId)
    if (!sub || sub.title !== '设计') p.push('团队会话标题没改：' + (sub && sub.title))
    const onDisk = (sessionJson('g-admin').members || []).find((m) => m.sessionId === teamId)
    if (!onDisk || onDisk.name !== '设计') p.push('改名没落盘')
    if (ipc.renameTeam({ sessionId: 'g-admin', memberSessionId: 'not-in-group', name: 'x' }).ok)
      p.push('不在群里的团队居然改名成功')
    if (ipc.renameTeam({ sessionId: 'g-plain', memberSessionId: teamId, name: 'y' }).ok) p.push('非群会话放行了')
    return p.length === 0 ? true : { p }
  })

  check('H3', () => {
    const p = []
    const okSet = ipc.setGroupTeamLimit({ sessionId: 'g-admin', teamLimit: 5 })
    if (!okSet.ok) p.push('设 5 失败：' + JSON.stringify(okSet))
    if (S.getSession('g-admin').teamLimit !== 5) p.push('内存没记住 5：' + S.getSession('g-admin').teamLimit)
    if (sessionJson('g-admin').teamLimit !== 5) p.push('teamLimit 没落盘')
    for (const bad of [0, 11, 1.5, -1]) {
      if (ipc.setGroupTeamLimit({ sessionId: 'g-admin', teamLimit: bad }).ok) p.push('非法值放行了：' + bad)
    }
    if (ipc.setGroupTeamLimit({ sessionId: 'g-plain', teamLimit: 5 }).ok) p.push('非群会话放行了')
    return p.length === 0 ? true : { p }
  })

  check('H4', () => {
    const p = []
    let pid = ''
    try {
      pid = M.personas.upsertPersona({ name: '群管理测试角色', prompt: 'test' }).id
    } catch (e) {
      return { upsertErr: String(e && e.message) }
    }
    if (!pid) return { why: 'upsertPersona 没返回 id' }
    const before = S.getSession('g-admin').personaId // 'g-admin' 由 newSession 绑了 'p1'，是「已绑定」的旧值
    const r = ipc.setGroupPersona({ sessionId: 'g-admin', personaId: pid })
    if (!r.ok) p.push('换角色失败：' + JSON.stringify(r))
    else if (r.personaId !== pid) p.push('回的不是新角色：' + r.personaId)
    const after = S.getSession('g-admin').personaId
    if (after !== pid) p.push(`已绑定的 personaId 没被覆盖（${before} → 仍是 ${after}）`)
    if (sessionJson('g-admin').personaId !== pid) p.push('personaId 没落盘')
    if (ipc.setGroupPersona({ sessionId: 'g-admin', personaId: 'no-such-persona' }).ok) p.push('不存在的角色放行了')
    if (ipc.setGroupPersona({ sessionId: 'g-plain', personaId: pid }).ok) p.push('非群会话放行了')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 独立审查三项阻塞（RB1/RB2/RB3） ───────── */

  console.log('\n[审查阻塞：已有会话入群失败不丢历史]')
  const repoRB = makeRepo(path.join(ROOT, 'repoRB'), 'dev')
  newGroup('g-rb1', repoRB)
  const exRB = S.ensureSession('ex-rb1', { personaId: 'p1', focusRoot: null })
  exRB.title = '已有会话RB'
  exRB.messages = [
    { role: 'user', content: '早先问的一个问题' },
    { role: 'assistant', content: [{ type: 'text', text: '早先给的一个回答' }] }
  ]
  S.save('ex-rb1')
  const exRBMsgs = JSON.stringify(exRB.messages)
  const blockedFileRB = path.join(ROOT, 'blocked-file-rb')
  fs.writeFileSync(blockedFileRB, 'x')
  const rootBeforeRB = M.rootSet.readWorktreeRoot()
  M.rootSet.setWorktreeRoot(path.join(blockedFileRB, 'wt'))
  const rb1 = await M.team.joinTeam('g-rb1', { memberSessionId: 'ex-rb1', duty: '拉进来的' })
  M.rootSet.setWorktreeRoot(rootBeforeRB.root)
  const exRBafter = S.getSession('ex-rb1')
  const exRBjson = (() => {
    try {
      return sessionJson('ex-rb1')
    } catch {
      return null
    }
  })()

  check('RB1', () => {
    const p = []
    if (rb1.ok !== false) p.push('建工作副本失败却回了成功：' + JSON.stringify(rb1).slice(0, 120))
    if (!exRBafter) p.push('原会话被整个删掉了（应保留）')
    else {
      if (JSON.stringify(exRBafter.messages) !== exRBMsgs) p.push('原会话历史被改了 / 丢了')
      if (exRBafter.parentId !== undefined) p.push('失败后原会话 parentId 没清：' + exRBafter.parentId)
    }
    if (!exRBjson) p.push('原会话落盘文件被删了（json 读不到）')
    else if (!Array.isArray(exRBjson.messages) || exRBjson.messages.length !== 2) p.push('落盘的历史条数不对：' + JSON.stringify(exRBjson.messages && exRBjson.messages.length))
    if ((S.getSession('g-rb1').members || []).some((m) => m.sessionId === 'ex-rb1')) p.push('失败后群里还留着这条团队的台账')
    return p.length === 0 ? true : { p }
  })

  console.log('\n[审查阻塞：移除后同名恢复恢复 parentId]')
  newSession('m-rb2')
  await cm.mainMemberTool(
    'm-rb2',
    { id: 'rb2-c1', name: 'create_member', args: { name: '甲', duty: '测试' } },
    model,
    'turn-rb2'
  )
  const rb2Member = (S.getSession('m-rb2').members || []).find((m) => m.name === '甲')
  const rb2Sid = rb2Member ? rb2Member.sessionId : ''
  const rb2ParentBefore = rb2Sid ? S.getSession(rb2Sid).parentId : null
  const rb2Rm = rb2Sid ? ipc.removeMember('m-rb2', rb2Sid) : { ok: false }
  const rb2ParentAfterRm = rb2Sid ? S.getSession(rb2Sid).parentId : 'NO_SID'
  const rb2Re = await cm.mainMemberTool(
    'm-rb2',
    { id: 'rb2-c2', name: 'create_member', args: { name: '甲', duty: '测试' } },
    model,
    'turn-rb2b'
  )
  const rb2Sub = rb2Sid ? S.getSession(rb2Sid) : null
  const rb2Json = (() => {
    try {
      return rb2Sid ? sessionJson(rb2Sid) : null
    } catch {
      return null
    }
  })()

  check('RB2', () => {
    const p = []
    if (!rb2Sid) return { why: '没建出成员「甲」' }
    if (rb2ParentBefore !== 'm-rb2') p.push('新建成员时 parentId 就不对：' + rb2ParentBefore)
    if (!rb2Rm.ok) p.push('移除成员失败')
    if (rb2ParentAfterRm !== undefined) p.push('移除后 parentId 没清：' + rb2ParentAfterRm)
    if (!rb2Re || rb2Re.isError) p.push('同名恢复失败：' + JSON.stringify(rb2Re && rb2Re.content))
    if (!rb2Sub) p.push('恢复后找不到成员会话')
    else if (rb2Sub.parentId !== 'm-rb2') p.push('恢复后 parentId 没补回（成孤儿）：' + rb2Sub.parentId)
    if (!rb2Json || rb2Json.parentId !== 'm-rb2') p.push('恢复后 parentId 没落盘：' + JSON.stringify(rb2Json && rb2Json.parentId))
    const top = S.listSessions().filter((x) => !x.parentId && x.id !== 'm-rb2').map((x) => x.id)
    if (top.includes(rb2Sid)) p.push('恢复的成员仍出现在顶层列表（没挂回主对话）')
    return p.length === 0 ? true : { p }
  })

  console.log('\n[审查阻塞：转群后团队仍管得动自己班子]')
  const repoRB3 = makeRepo(path.join(ROOT, 'repoRB3'), 'dev')
  newGroup('g-rb3', repoRB3)
  const exRB3 = S.ensureSession('ex-rb3', { personaId: 'p1', focusRoot: null })
  exRB3.title = '原会话RB3'
  exRB3.messages = [{ role: 'user', content: '早先的问题' }]
  S.save('ex-rb3')
  await M.team.joinTeam('g-rb3', { memberSessionId: 'ex-rb3', duty: '拉进来的团队' })
  // 普通成员（父不是群）：建一条普通主对话 + 一个成员
  newSession('m-rb3')
  await cm.mainMemberTool('m-rb3', { id: 'rb3-c1', name: 'create_member', args: { name: '乙', duty: '普通成员' } }, model, 'turn-rb3')
  const rb3PlainMember = (S.getSession('m-rb3').members || []).find((m) => m.name === '乙')
  const rb3PlainSid = rb3PlainMember ? rb3PlainMember.sessionId : ''

  const teamRole = M.memberRole.roleOfSession(S.getSession('ex-rb3'))
  const memberRole2 = rb3PlainSid ? M.memberRole.roleOfSession(S.getSession(rb3PlainSid)) : 'NO_SID'
  const mainRole = M.memberRole.roleOfSession(S.getSession('m-rb3'))
  const teamCaps = M.memberRole.roleCapabilities('team')
  const memberCaps = M.memberRole.roleCapabilities('member')
  // 团队会话现场真调一次 create_member：证明它确实管得动自己班子（执行端）
  const rb3Before = (S.getSession('ex-rb3').members || []).length
  const rb3Create = await cm.mainMemberTool(
    'ex-rb3',
    { id: 'rb3-c2', name: 'create_member', args: { name: '丙', duty: '团队的成员' } },
    model,
    'turn-rb3b'
  )
  const rb3After = (S.getSession('ex-rb3').members || []).length
  const turnsSrcRB = stripComments(readRaw('main/services/chat-turns.ts'))

  check('RB3', () => {
    const p = []
    if (teamRole !== 'team') p.push('拉进群的团队角色不是 team：' + teamRole)
    if (memberRole2 !== 'member') p.push('普通成员角色不是 member：' + memberRole2)
    if (mainRole !== 'main') p.push('普通主对话角色不是 main：' + mainRole)
    if (teamCaps.mainMember !== true) p.push('团队没拿到主成员工具能力（create_member / member_send）')
    if (teamCaps.memberSide !== true) p.push('团队丢了成员侧工具（report_to_main 等）')
    if (teamCaps.restrictMemberTools !== false) p.push('团队的工具表被按成员收窄了（create_* 会被剔掉）')
    if (teamCaps.listMembers !== true) p.push('团队拿不到自己的成员名单')
    if (memberCaps.mainMember !== false) p.push('普通成员被放行建成员工具（应仍收窄）')
    if (memberCaps.restrictMemberTools !== true) p.push('普通成员的工具表没收窄')
    if (!rb3Create || rb3Create.isError) p.push('团队现场 create_member 失败：' + JSON.stringify(rb3Create && rb3Create.content))
    if (rb3After !== rb3Before + 1) p.push(`团队建成员后名单没加一：${rb3Before} → ${rb3After}`)
    // 执行闸门：团队那支必须把 MAIN_MEMBER_TOOLS / set_member_model 路到 mainMemberTool，其余路到 memberSideTool
    if (!/roleOfSession\(session\)/.test(turnsSrcRB)) p.push('chat-turns 没用 roleOfSession 做角色识别')
    if (!/isTeam[\s\S]{0,200}mainMemberTool/.test(turnsSrcRB)) p.push('团队那支没把主成员工具路到 mainMemberTool')
    if (!/caps\.listMembers/.test(turnsSrcRB)) p.push('名单注入没按 caps.listMembers 判')
    if (!/caps\.restrictMemberTools/.test(turnsSrcRB)) p.push('工具表收窄没按 caps.restrictMemberTools 判')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 群管理统一发起合并 / 回灌（group_merge，逐团队发起） ───────── */

  console.log('\n[群管理统一发起合并 / 回灌 group_merge]')
  const repoGM = makeRepo(path.join(ROOT, 'repoGM'), 'dev')
  newGroup('g-gm', repoGM)
  const gmAdd = await ipc.addTeam({ sessionId: 'g-gm', name: '前端', duty: '界面' })
  const gmTeamRef = gmAdd.ok ? (S.getSession('g-gm').members || []).find((m) => m.name === '前端') : null
  const gmTeamSid = gmTeamRef ? gmTeamRef.sessionId : ''
  const gmWt = gmTeamSid ? S.getSession(gmTeamSid).focusRoot : null
  // 团队分支上先有一笔改动（ahead dev），dev 上再有一笔（团队分支落后 1）
  if (gmWt) commitFile(gmWt, 'team.txt', 't1\n')
  commitFile(repoGM, 'dev.txt', 'd1\n')
  const gmToolCtx = { workspaceRoot: null, memoryScopeRoot: null, sessionId: 'g-gm' }
  const gmSpec = M.groupMerge.buildGroupMergeTool()

  // 1) 非群会话 / 非团队 / 非法 action 被拒（工具本体真调，不是只调 plan 函数）
  const gmNonGroup = await M.tools.executeTool('group_merge', { action: 'request', team: '前端' }, {
    workspaceRoot: null,
    memoryScopeRoot: null,
    sessionId: 'g-plain'
  })
  const gmInner = await M.tools.executeTool('group_merge', { action: 'request', team: '不存在' }, gmToolCtx)
  const gmBadAction = await M.tools.executeTool('group_merge', { action: 'merge-all', team: '前端' }, gmToolCtx)

  check('GM1', () => {
    const p = []
    if (!gmSpec || gmSpec.name !== 'group_merge') p.push('buildGroupMergeTool 没给出 group_merge 规格')
    else {
      const req = (gmSpec.inputSchema && gmSpec.inputSchema.required) || []
      if (!req.includes('action') || !req.includes('team')) p.push('入参 required 缺 action / team：' + JSON.stringify(req))
      const props = (gmSpec.inputSchema && gmSpec.inputSchema.properties) || {}
      const en = (props.action && props.action.enum) || []
      if (en.join(',') !== 'request,backfill') p.push('action 枚举不对：' + JSON.stringify(en))
    }
    if (M.catalog.builtinCategory('group_merge') !== 'edit') p.push('tool-catalog 没登记 group_merge（category 应为 edit）')
    if (!M.catalog.MEMBER_EXCLUDED.has('group_merge')) p.push('成员会话没被排除 group_merge（member:false）')
    if (!M.catalog.SUBAGENT_EXCLUDED.has('group_merge')) p.push('子智能体没被排除 group_merge（subagent:false）')
    const turnsSrcGM = stripComments(readRaw('main/services/chat-turns.ts'))
    if (!turnsSrcGM.includes('buildGroupMergeTool()')) p.push('chat-turns.ts 没把 group_merge 加进工具表')
    else if (!/session\.group === true \? \[buildGroupDispatchTool\(\), buildGroupMergeTool\(\)\]/.test(turnsSrcGM))
      p.push('group_merge 没有只在团队群会话注入（应跟 group_dispatch 同一处按 session.group === true 判）')
    // 工具本体：真调得动（非群 / 非团队 / 非法 action 都回错误，且说清原因）
    if (!gmNonGroup || gmNonGroup.isError !== true) p.push('group_merge 对非群会话没回错误：' + JSON.stringify(gmNonGroup))
    else if (!/团队群/.test(String(gmNonGroup.content))) p.push('非群会话被拒的说明没说清原因：' + gmNonGroup.content)
    if (!gmInner || gmInner.isError !== true) p.push('group_merge 对群里不存在的团队没回错误：' + JSON.stringify(gmInner))
    else if (!/没有叫|现有团队/.test(String(gmInner.content))) p.push('不存在的团队被拒的说明不对：' + gmInner.content)
    if (!gmBadAction || gmBadAction.isError !== true) p.push('非法 action 没被拒：' + JSON.stringify(gmBadAction))
    return p.length === 0 ? true : { p }
  })

  // 2) backfill：dev → 团队分支回灌成功，然后冲突场景明确报告并保留现场
  const gmBehindBefore = gmWt ? git(gmWt, ['rev-list', '--count', 'HEAD..dev']).trim() : ''
  const gmBackfill = await M.tools.executeTool('group_merge', { action: 'backfill', team: '前端' }, gmToolCtx)
  const gmBehindAfter = gmWt ? git(gmWt, ['rev-list', '--count', 'HEAD..dev']).trim() : ''
  const gmDevInTeam = gmWt ? git(gmWt, ['merge-base', '--is-ancestor', 'dev', 'HEAD']).length >= 0 : false
  // 冲突：两边改同一个文件
  if (gmWt) commitFile(gmWt, 'a.txt', 'team-version\n')
  commitFile(repoGM, 'a.txt', 'dev-version\n')
  const gmConflict = await M.tools.executeTool('group_merge', { action: 'backfill', team: '前端' }, gmToolCtx)
  const gmStatusAfterConflict = gmWt ? git(gmWt, ['status', '--porcelain']) : ''
  let gmMergeHead = ''
  try {
    gmMergeHead = gmWt ? git(gmWt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).trim() : ''
  } catch {
    gmMergeHead = ''
  }
  const gmSrc = stripComments(readRaw('main/services/group-merge.ts'))

  check('GM2', () => {
    const p = []
    if (!gmWt) return { why: '没建出团队的 worktree' }
    if (gmBehindBefore !== '1') p.push('夹具不对：回灌前团队分支应落后 dev 1 个提交，实际 ' + gmBehindBefore)
    if (!gmBackfill || gmBackfill.isError === true) p.push('回灌失败：' + JSON.stringify(gmBackfill).slice(0, 200))
    if (gmBehindAfter !== '0') p.push('回灌后团队分支仍落后 dev：' + gmBehindAfter)
    if (!gmDevInTeam) p.push('回灌后 dev 不是团队分支的祖先')
    if (!/forgetBackfillNotices\(\)/.test(gmSrc)) p.push('回灌成功后没清落后提示（group-merge.ts 里找不到 forgetBackfillNotices()）')
    // 冲突：明确报告 + 保留现场
    if (!gmConflict || gmConflict.isError !== true) p.push('冲突时没回错误：' + JSON.stringify(gmConflict).slice(0, 200))
    else {
      if (!/冲突/.test(String(gmConflict.content))) p.push('冲突报告里没点出「冲突」：' + gmConflict.content)
      if (!/a\.txt/.test(String(gmConflict.content))) p.push('冲突报告里没给出涉及路径：' + gmConflict.content)
    }
    if (!/^UU a\.txt$/m.test(gmStatusAfterConflict)) p.push('冲突后工作副本没保留冲突现场（status 无 UU a.txt）：' + gmStatusAfterConflict)
    if (!gmMergeHead) p.push('冲突后合并被自动撤销了（MERGE_HEAD 不在）')
    return p.length === 0 ? true : { p }
  })

  // 3) request：为团队出合并确认（W4 回传卡），自己不跑 git merge
  const repoGM3 = makeRepo(path.join(ROOT, 'repoGM3'), 'dev')
  newGroup('g-gm3', repoGM3)
  const gm3Add = await ipc.addTeam({ sessionId: 'g-gm3', name: '后端', duty: '服务' })
  const gm3Ref = gm3Add.ok ? (S.getSession('g-gm3').members || []).find((m) => m.name === '后端') : null
  const gm3Sid = gm3Ref ? gm3Ref.sessionId : ''
  const gm3Wt = gm3Sid ? S.getSession(gm3Sid).focusRoot : null
  if (gm3Wt) commitFile(gm3Wt, 'api.txt', 'api1\n')
  const gm3Branch = gm3Wt ? git(gm3Wt, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() : ''
  const gm3AheadBefore = gm3Branch ? Number(git(repoGM3, ['rev-list', '--count', `dev..${gm3Branch}`]).trim()) : 0
  const gm3Req = await M.groupMerge.planGroupMerge({ sessionId: 'g-gm3', action: 'request', team: '后端' })
  const gm3AheadAfter = gm3Branch ? Number(git(repoGM3, ['rev-list', '--count', `dev..${gm3Branch}`]).trim()) : 0
  const gm3Msgs = S.getSession('g-gm3').messages || []
  const gm3BlockMsg = gm3Msgs
    .map((m) => (typeof m.content === 'string' ? M.memberTools.parseReportBlock(m.content) : null))
    .filter((r) => r && r.id === gm3Req.reportId)[0] || null
  const gm3Status = gm3Wt ? git(gm3Wt, ['status', '--porcelain']) : ''
  // 没东西可合：新群 + 新团队（没有改动）→ 被拒
  const repoGM4 = makeRepo(path.join(ROOT, 'repoGM4'), 'dev')
  newGroup('g-gm4', repoGM4)
  await ipc.addTeam({ sessionId: 'g-gm4', name: '空团队', duty: '无改动' })
  const gm4Req = await M.groupMerge.planGroupMerge({ sessionId: 'g-gm4', action: 'request', team: '空团队' })

  check('GM3', () => {
    const p = []
    if (!gm3Wt) return { why: '没建出「后端」的 worktree' }
    if (!gm3Req.ok) p.push('request 失败：' + gm3Req.note)
    if (!gm3Req.reportId) p.push('request 没回合并确认编号')
    if (gm3AheadBefore < 1) p.push('夹具不对：团队分支应领先 dev，实际 ' + gm3AheadBefore)
    if (gm3AheadAfter !== gm3AheadBefore) p.push(`request 自己动了分支（ahead ${gm3AheadBefore} → ${gm3AheadAfter}）：不该自己跑 git merge`)
    if (gm3Status.trim() !== '') p.push('request 后工作副本不干净（自己动了 git）：' + gm3Status)
    if (!gm3BlockMsg) p.push('会话里没落出合并确认的回传块（编号 ' + gm3Req.reportId + '）')
    else {
      if (gm3BlockMsg.needsVerdict !== true) p.push('回传块 needsVerdict 不是 true（界面不会出合并按钮）')
      if (!gm3BlockMsg.files || !gm3BlockMsg.files.includes('api.txt')) p.push('回传块 files 没带改动文件：' + JSON.stringify(gm3BlockMsg.files))
      if (gm3BlockMsg.member !== '后端') p.push('回传块 member 不是团队名：' + gm3BlockMsg.member)
    }
    if (!gm4Req || gm4Req.ok !== false) p.push('没有待合并改动却仍出合并确认：' + JSON.stringify(gm4Req))
    else if (!/没有待合并的改动/.test(gm4Req.note)) p.push('无改动被拒的说明不对：' + gm4Req.note)
    return p.length === 0 ? true : { p }
  })

  // 4) 忙碌回合下的 request（回归）：群管理在自己的回合里调 group_merge request，必然撞忙态——
  //    旧实现里 enqueueNotice(wake:true, reportBlock) 被同一步的 takeNotices 取走、noticeText 只拼正文丢块，
  //    回合结束队列空、noticeTurnContent 未投递，于是同回合 report_merge_verdict 报「没有等你判断的成员交差」、
  //    reports 边车为空、resolveReport 回 no-report。修好后：块落成正式消息、同回合判断与拍板都可用、普通通知不丢、
  //    不重复块 / 不重复 wake。
  const repoGM5 = makeRepo(path.join(ROOT, 'repoGM5'), 'dev')
  newGroup('g-gm5', repoGM5)
  const gm5Add = await ipc.addTeam({ sessionId: 'g-gm5', name: '前端5', duty: '界面' })
  const gm5Ref = gm5Add.ok ? (S.getSession('g-gm5').members || []).find((m) => m.name === '前端5') : null
  const gm5Sid = gm5Ref ? gm5Ref.sessionId : ''
  const gm5Wt = gm5Sid ? S.getSession(gm5Sid).focusRoot : null
  if (gm5Wt) commitFile(gm5Wt, 'ui.txt', 'ui1\n')
  const gm5Branch = gm5Wt ? git(gm5Wt, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() : ''
  const gm5AheadBefore = gm5Branch ? Number(git(repoGM5, ['rev-list', '--count', `dev..${gm5Branch}`]).trim()) : 0
  // 摆一个「主对话正忙」的回合（生产测试钩子，等价 runTurn 起轮时那两行）——request 一定在群管理自己的回合里被调
  M.turns.markInsertableForTest('g-gm5', 'turn-busy-gm5')
  // 先塞一条普通通知（wake:false 不唤醒）：验证忙碌消费时普通通知不被丢
  M.bg.enqueueNotice('g-gm5', {
    toolUseId: 'plain-gm5',
    headline: '普通通知',
    body: '这是普通通知正文-PLAIN-GM5',
    wake: false,
    model
  })
  // 真调 planGroupMerge（= 群管理在自己的回合里调 group_merge request；runGroupMerge 就是包了它这一层）
  const gm5Req = await M.groupMerge.planGroupMerge({ sessionId: 'g-gm5', action: 'request', team: '前端5' })
  // 复刻 agent-loop 的一步：① 取通知（普通通知折成文本；带回传块的被摘出来）② 工具结果推进 history
  // ③ 在 tool_use→tool_result 配对闭合之后把带回传块的通知落成正式消息（agent-loop 行 ~1286 之后）。
  const gm5Consumed = M.bg.takeNotices('g-gm5') || ''
  const gm5Sess0 = S.getSession('g-gm5')
  gm5Sess0.messages.push({
    role: 'user',
    content: [{ type: 'tool_result', toolUseId: 'tc-gm5', content: gm5Req.note, isError: gm5Req.isError === true }]
  })
  const flushReportNotices = M.bg.commitReportNotices ?? (() => {})
  flushReportNotices('g-gm5')
  M.turns.clearInsertableForTest('g-gm5', 'turn-busy-gm5')
  const gm5Sess = S.getSession('g-gm5')
  const gm5Msgs = gm5Sess.messages || []
  const gm5Blocks = gm5Msgs
    .map((m) => (typeof m.content === 'string' ? M.memberTools.parseReportBlock(m.content) : null))
    .filter((r) => r && r.id === gm5Req.reportId)
  const gm5AheadAfter = gm5Branch ? Number(git(repoGM5, ['rev-list', '--count', `dev..${gm5Branch}`]).trim()) : 0
  // 同回合判断：recordVerdict 应找得到块（旧实现报「没有等你判断的成员交差」）
  const gm5Verdict = gm5Req.reportId
    ? M.cm.recordVerdict(gm5Sess, {
        conclusion: 'merge',
        why: '读过 ui.txt 的改动',
        files: [{ path: 'ui.txt', note: '加了一行' }],
        report: gm5Req.reportId
      })
    : null
  // 用户拍板：resolveReport 应找得到块（旧实现回 no-report）。用 hold，不触发真实合并。
  const gm5Resolve = gm5Req.reportId ? M.cm.resolveReport('g-gm5', gm5Req.reportId, 'hold') : null
  // 重复消费不重复块 / 不重复 wake：同一份通知再取一次应为空，再落一次不应多出消息。
  const gm5MsgsAfterFlush = S.getSession('g-gm5').messages.length
  const gm5Again = M.bg.takeNotices('g-gm5')
  flushReportNotices('g-gm5')
  const gm5MsgsAfterSecondFlush = S.getSession('g-gm5').messages.length
  const gm5QueuedWake = (M.bg.pendingNotices.get('g-gm5') || []).filter((n) => n.wake).length
  // 静态：接线必须真在（否则直接调 commitReportNotices 会掩盖「agent-loop / chat-turns 忘了接」的回归）
  const srcAgentLoop = stripComments(readRaw('main/services/agent-loop.ts'))
  const srcTurnsWire = stripComments(readRaw('main/services/chat-turns.ts'))
  const srcBg = stripComments(readRaw('main/services/background-tasks.ts'))

  check('GM4', () => {
    const p = []
    if (!gm5Wt) return { why: '没建出「前端5」的 worktree' }
    if (!gm5Req || gm5Req.isError === true) p.push('忙碌回合下 request 失败：' + JSON.stringify(gm5Req).slice(0, 200))
    if (!gm5Req.reportId) p.push('request 没回合并确认编号')
    if (gm5AheadAfter !== gm5AheadBefore) p.push(`request 自己动了分支（ahead ${gm5AheadBefore} → ${gm5AheadAfter}）`)
    // 关键：块必须作为正式消息落盘，且只有一份（忙碌消费不能丢它，也不能写出两份）
    if (gm5Blocks.length !== 1)
      p.push(`忙碌回合下回传块没落成（应 1 条，实际 ${gm5Blocks.length} 条）——被 takeNotices 吃掉了`)
    else if (gm5Blocks[0].needsVerdict !== true) p.push('回传块 needsVerdict 不是 true（界面不会出合并按钮）')
    // 普通通知不能丢
    if (!/PLAIN-GM5/.test(gm5Consumed)) p.push('忙碌回合消费时普通通知被丢了：' + JSON.stringify(gm5Consumed).slice(0, 120))
    // 同回合判断可用
    if (!gm5Verdict || gm5Verdict.isError === true)
      p.push('同回合 report_merge_verdict 失败：' + JSON.stringify(gm5Verdict).slice(0, 200))
    // 拍板可用
    if (!gm5Resolve || gm5Resolve.ok !== true) p.push('resolveReport 找不到回传块（no-report）：' + JSON.stringify(gm5Resolve))
    // reports 边车已按 id 落地
    if (!Object.keys(S.getSession('g-gm5').reports || {}).includes(gm5Req.reportId))
      p.push('reports 边车没有这条交差：' + JSON.stringify(Object.keys(S.getSession('g-gm5').reports || {})))
    // 不重复块 / 不重复 wake
    if (gm5Again !== null) p.push('重复取通知还取到了东西（应已清空）：' + JSON.stringify(gm5Again).slice(0, 120))
    if (gm5MsgsAfterSecondFlush !== gm5MsgsAfterFlush)
      p.push(`重复落通知多写了消息：${gm5MsgsAfterFlush} → ${gm5MsgsAfterSecondFlush}`)
    if (gm5QueuedWake !== 0) p.push(`队列里还留着要唤醒的通知（会重复 wake）：${gm5QueuedWake} 条`)
    // 接线（静态）
    if (!srcTurnsWire.includes('commitReportNotices: () => commitReportNotices(sessionId)'))
      p.push('chat-turns 没把 commitReportNotices 传进 agent-loop')
    const atFlush = srcAgentLoop.indexOf('args.commitReportNotices?.()')
    const atPush = srcAgentLoop.indexOf("history.push({ role: 'user', content: resultParts })")
    if (atFlush < 0) p.push('agent-loop 没在每步末尾调 args.commitReportNotices?.()')
    else if (atPush < 0 || atFlush < atPush) p.push('agent-loop 的 commitReportNotices 不在工具结果 push 之后（会打断配对）')
    if (!srcBg.includes('!n.reportBlock') || !srcBg.includes('noticeText(plain)'))
      p.push('takeNotices 没把带回传块的通知摘出去（仍会折成纯文本丢块）')
    return p.length === 0 ? true : { p }
  })

  /* ───────── 汇总与退出码 ───────── */

  const missingIds = Object.keys(MATRIX).filter((id) => !seen.has(id))
  const resultLine = `\nPASS ${pass} / FAIL ${fails.length}${skipped.length ? ` / SKIP ${skipped.length}（${skipped.join(', ')}）` : ''}`

  if (BREAK) {
    const want = [...BREAK_WANT[BREAK]].sort()
    const got = [...new Set(fails)].sort()
    const extra = got.filter((id) => !want.includes(id))
    const missed = want.filter((id) => !got.includes(id))
    const badAnchor = anchorHits.filter((h) => h.hits !== 1)
    console.log(resultLine)
    console.log(`反向注入 ${BREAK}：预期红 ${want.join(', ') || '（无）'}｜实际红 ${got.join(', ') || '（无）'}`)
    if (badAnchor.length) console.log(`锚点命中数不是 1：${JSON.stringify(badAnchor)}`)
    if (extra.length) console.log(`EXTRA（预期外的红）：${extra.join(', ')}`)
    if (missed.length) console.log(`MISSED（预期内却没红）：${missed.join(', ')}`)
    if (missingIds.length) console.log(`矩阵里没断到的用例：${missingIds.join(', ')}`)
    const okBreak = badAnchor.length === 0 && extra.length === 0 && missed.length === 0 && missingIds.length === 0
    console.log(okBreak ? `反向注入成立：${BREAK} 只打红了它该打红的那几条` : `反向注入不成立：${BREAK}`)
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响结论 */
    }
    process.exit(okBreak ? 0 : 1)
  }

  console.log(resultLine)
  if (missingIds.length) console.log(`矩阵里没断到的用例（判据缺口）：${missingIds.join(', ')}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响结论 */
  }
  process.exit(fails.length === 0 && missingIds.length === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('判据自身出错：', e && e.stack ? e.stack : e)
  process.exit(1)
})

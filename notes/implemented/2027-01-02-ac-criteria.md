# 验收项编号（AC-n）：人读文字与机器验证分开，证据按编号挂

> 状态：已落地（决策：看板 #235，决策 id `bb724de9-59a5-4bc9-b6c3-8027f35b3887`，已确认）
> 日期：2027-01-02
> 取代检查：已搜 `proposed/`、`implemented/`、`rejected/`（「验收标准」「acceptance」「验收项」「AC-n」「criterionId」）——无同题旧 note；**部分取代** [反手搓质量护栏实施落点](../proposed/2026-12-20-anti-handroll-impl.md) 第 15 条（`acceptance` 字段形状 `string[]`），其余各条不变，旧 note 留在原地并回链本文。

## 为什么这样做

改造前 `acceptance` 是纯文字 `string[]`，「验证方式」只是写在文字后面的一句「验证：判据文件名 或 命令」——
只是给模型看的措辞，没有解析、没有校验；`board_verify` 只按 `title` 认用例、不关联验收项、不带指纹。三条链全断：

- 文字改了没人知道证据还是旧的（没有 suspect / stale）；
- 验收项删了再加，编号重排、旧证据认不出来；
- 进 building 只看 acceptance 非空，「怎么验」根本没绑在验收项上。

用户明确打回的一点：**人读的文字与机器命令不能混**——标准只写行为，命令写在 `verify` 绑定里。

现在的形状（`apps/desktop/src/shared/board-protocol.ts`）：

- `acceptance` 从 `string[]` 升为 `{ id, text, verify?, reviewedTextHash?, retired? }[]`；`id` 为 `AC-n`，卡内唯一、**只增不复用**（删号留空，新条目从卡上的**高水位** `BoardCard.acceptanceSeq` + 1 起分配；不是「现存最大编号 + 1」——删末号 / 清空后再新增会把旧号发出去，而旧证据还挂着那个号）。老卡没有 `acceptanceSeq` 时读侧按「现存验收项编号、证据 `criterionId` 编号」取最大补齐。
- `verify` 绑定：`{ kind: 'command', command, note? }` 或 `{ kind: 'manual', note }`。
- `board_verify` 带 `criterionId` 按编号记证据（目标条目绑定了命令时必须同时带 `command`）；同一 `(criterionId, command)` 重跑算重跑，旧结论进 `history`。**源码指纹由服务端算**：写入时取项目根 `treeDigest`，与 `command` 混成 `evidenceFingerprint` 写进 `fingerprint`（调用方传的 fingerprint 不收，回执点明忽略）；算不出（非 git / 没绑项目根 / git 失败）就不写指纹。
- 证据状态由**单一纯函数** `criterionEvidenceState` 判定（先到先返回，顺序写在注释里）：`fresh-pass` / `fresh-fail` / `pending` / `suspect` / `stale-command` / `stale-source` / `missing` / `retired`。
- 进 building：每条未退役验收项都要有 ≥1 条 `verify` 绑定（`evaluateGate`，不豁免）。
- 结项：按编号要求 `fresh-pass`（`criterionGateGaps`；`manual` 绑定也算过；开关走 `GateOpts` 的 `requireEvidence(opts)`，缺省开、`off` 档连同关）；老卡按 `enteredColumnAt`（缺则 `createdAt`，两者都缺 / 为 0 按新卡）早于 `AC_GATE_SINCE`（`Date.parse('2027-01-02T00:00:00+08:00')`，**本地零点（+08:00），不是 UTC 零点**——`Date.UTC(2027, 0, 2)` 会早 8 小时，别当笔误改；与 `FAIL_FIRST_SINCE` / `CR_GATE_SINCE` 同口径）豁免。**这道门只在结项门生效**（`closeoutGate` 与 `board_get` 的 `gapTail`）：`board_link_commit` 只跑 `ensureTestCheck`、不调 `closeoutItemGaps`，挂提交要不要接这道门另议。结项门把当前 digest 传进 `GateOpts.digest`（`cardDigestForGate`：卡上没有带指纹的证据就不去起 git）。
- 文字改了要复核：哈希**只由服务端写**（新建条目两个哈希相等 = 新建即已复核；改文字只动现算的当前文字哈希，`reviewedTextHash` 不动 → 自然 `suspect`）；复核走 `board_update` 传 `reviewed: true`（服务端把 `reviewedTextHash` 记成当前文字哈希）。`board_get` 对未复核条目显示「待复核」。当前文字哈希是 `text` 的派生值、**不落盘**（落一份等于复制事实源）。行为变了要退役旧号、发新号（`retired: true` 留痕、不再收新证据）。

调研出处：Intent Engineering「AC IDs and Coverage」（https://intent-engineering-for-coding-agents.github.io/book/quality/ac-ids-coverage.html）、IBM DOORS 的 suspect links、Azure DevOps 的 Test Impact Analysis、StrykerJS 的 Incremental 模式、arXiv 2607.05197。

## 考虑过哪些替代方案

- **沿用 `ACCEPTANCE_RULE` 的「验证：」后缀，从文字里解析命令** —— 否。用户明确打回：人读文字与机器命令不能混；从自然语言里解析命令也会被各种写法绕过去。
- **文字哈希直接当证据键** —— 否。改一个字就把证据全作废；且证据挂不到「条目」上，删了再加就对不上。
- **只靠 `title` 认证据**（改造前的做法）—— 否。标题可以重名、可以改，不是稳定身份。
- **把卡级 `testCommand` 扩成验收主载体** —— 否。它是整卡回归闸（一次跑一条命令），覆盖不了每条验收项各自的验证方式。
- **Meta 式机器学习选测** —— 否。太重，也不可判定。

## 后果

- 老调用方传纯 `string[]` **不再按文字去重**：两条一样的文字会变成两条验收项（各自一个编号）。老数据读侧归一成 `{ id: 'AC-1'.., text }`（文字只 trim、一字不改）；写侧按 `id` 合并（不带 `id` 是新增、带 `id` 只改传了的字段、没列出的旧编号即删）。
- `manual` 绑定且没有 `command` 的条目，`criterionEvidenceState` 直接返回 `fresh-pass`（注释写明 manual 语义：绑了手动手法就算「已按人工方式验收」，门只问这条算不算过），不需要另记 `board_verify`。
- 混写老数据（`['老文字', { id: 'AC-1', text: '新形态' }]`）两种都保留：对象先占自己的号、老字符串按「最小未用号」补号，不静默丢对象项。
- `board_verify` 重跑**不再继承**上一次的 `command`（上一次的随 `history` 留着）：继承会让「换命令重跑」看起来还是旧命令，`stale-command` 永远判不出来。
- `treeDigest`（`main/services/tree-digest.ts`：HEAD + status + diff + 未跟踪路径）已接进 `board_verify` 与结项门；每步超时封顶（1.5s / 1.5s / 2s），失败回 `null` 跳过 `stale-source`。算不出**不阻塞写入**，但它跑在同步链上，最坏会同步占用最多 5s：`board_verify` 只在带 `command` 时才去算；`board_get` 的 `gapTail` 对带指纹的卡每次也会算一次（`cardDigestForGate` 无指纹即不算）。
- 卡级 `testCommand` 未退役，定位仍是整卡回归闸。
- 实现位置（路径相对 `apps/desktop/src/`）：`shared/board-protocol.ts`、`shared/board-gates.ts`（`normalizeAcceptance` / `acceptanceItems` / `criterionTextHash` / `evidenceFingerprint` / `criterionEvidenceState` / `criterionGateGaps`）、`main/services/board-acceptance.ts`、`main/services/board-card.ts`、`main/services/board-normalize.ts`、`main/services/board-verify.ts`、`main/services/tools.ts`、`main/services/tree-digest.ts`、`renderer/src/redesign/BoardCardAcceptance.tsx`、`mobile-plus/features/board/CardOverview.tsx`；判据在 `.deva/qa/` 下的 `check-ac-criteria.cjs`。

## 怎么验证

- `node .deva/qa/check-ac-criteria.cjs` → `PASS 81 / FAIL 0`（A1–A15：正常 / 空 / 长 / 错 / 重复 / 并发 / 改文字 / 改行为 / 老数据 / 规范 / 状态机 / 高水位 / 复核哈希 / 证据门正向 / 服务端指纹）。
- 16 条 `--break` 反向注入，失败集合与 `BREAK_WANT` 严格相等（逐条见判据文件头注释）：`no-suspect`、`no-binding-gate`、`reuse-id`、`dup-id`、`low-water`、`no-review`、`no-stale-command`、`no-stale-source`、`stale-without-digest`、`no-fresh-fail`、`no-pending`、`no-legacy-migrate`、`no-evidence-gate`、`exempt-all`、`no-fingerprint`、`no-cmd-guard`。
- 回归：`check-board-fail-first` / `check-board-verify-batch` / `check-board-test-gate` / `check-board-move-gate` / `check-board-multi-advance` / `check-board-testfirst-desc` / `check-guard-acceptance-gate` / `check-guard-card-field` / `check-plus-board-act` 全绿；`npm run typecheck`（node + web）通过。

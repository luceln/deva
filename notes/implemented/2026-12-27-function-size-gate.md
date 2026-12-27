# 函数大小棘轮：基线只拦新增，卡面三个小标题只进工具描述

> 状态：已落地（`.deva/qa/check-function-size.cjs` + `.function-size-baseline.json` + `.deva/qa/check-card-desc-headings.cjs` + `tools.ts` 的 `CARD_DESC_HEADINGS_RULE`）
> 日期：2026-12-27
> 已检查，无相关旧 note：`implemented/`、`proposed/`、`rejected/` 搜「函数大小」「函数长度」「function-size」「max-lines-per-function」均无命中。

## 为什么这样做

`AGENTS.md:48` 写着「函数超过约 150 行或包含多个阶段时，按阶段拆成具名函数」，但没有任何检查。
实测 `apps/desktop/src` 全量有 **157 个 ≥150 行函数**（≥300 行 48 个，最大 `createMockApi` 3057 行在
`renderer/src/dev-mock/bridge.ts`）。规则只写在文档里对模型不算数，只有门能拦住。

价值不是「让人读得动」（本仓无人工 code review），而是**判据挂得上**：600 行的函数内部分支只能
整段测，没有可判定的独立边界。

机制照 `.deva/qa/check-duplication.cjs` 的 baseline 棘轮：现状 157 个全进
`.function-size-baseline.json`（键 `相对路径#函数名`、值行数），之后**只报基线里没有的**。
阈值设成「有超长就红」会第一次跑就全红，然后所有人把它关掉（jscpd 的实测教训）。

## 考虑过哪些替代方案

- **ESLint `max-lines-per-function`** —— 否。本仓不装 lint（`package.json` 与
  `apps/desktop/package.json` 都没有 eslint / prettier / biome，上游也没有）；
  `notes/proposed/2026-11-18-mechanism-against-silent-failure.md:145-150` 已记过「装 eslint 的代价
  不值得」，所以走零依赖自检脚本，与 `typecheck` 并列跑。
- **SonarQube / 现成 linter** —— 否。要装服务与依赖，判据脚本用仓内已有的 `typescript`
  （`check-git-focus.cjs` 已有同一套 `createSourceFile` + `forEachChild` 写法）约 40 行就能跑。
- **阈值一上线要求全仓修完** —— 否。157 个函数要全拆，等于把门关掉。
- **只写文档不加门** —— 否。`AGENTS.md:48` 已经写了约定但零检查，实测 157 个超长函数。
- **卡面三个小标题做成结构化字段** —— 否。描述正文是 Markdown 自由文本，三个小标题是写法约定；
  新增字段要动协议、归一化、界面与迁移，而 `knowledge_brief` 的 `outOfScope` / `terms.sourceRef`
  已经承载了同义的东西。
- **只写进 AGENTS.md、不写进工具描述** —— 否。模型未加载技能时唯一能看到的是工具描述。

## 后果

- 基线会积累失效条目：函数被拆掉后条目留在基线里（`--update-baseline` 重写）。
- 老函数**变大**只打一行提示、不判红（按「只拦新增」口径）；要拦增长得另说。
- 基线 157 条约 12KB，只存 `路径#函数名 → 行数`，不含代码。
- 扫描范围是 `apps/desktop/src` 全量（含 `mobile`、`mobile-plus`、`dev-mock`），所以是 157 个
  不是早期口径的 133 个。
- 并发与中断不在范围：只读扫描；`--update-baseline` 是人工动作，写临时文件 + rename，后写者胜。
- 两个判据各管一件事：`check-function-size.cjs` 管行数棘轮，`check-card-desc-headings.cjs`
  管卡面三小标题（读真实 `toolSpecs` 描述），分开挂 CI 与 driver，失败日志不会互相混。

## 怎么验证

- `node .deva/qa/check-function-size.cjs` → `PASS 13 / FAIL 0`（R1–R5、T1–T8），结论「新增 0 处（现状 ≥150 行函数
  157 个，全部在基线里）」。其中 T7 断守卫 `shouldRefuseBaselineWrite` 的三态、T8 在临时目录里真起子进程走
  `--update-baseline` 往返（先红 R5 → 写基线 → 再判 added=0）。
- `node .deva/qa/check-card-desc-headings.cjs` → `PASS 4 / FAIL 0`（H0–H3，读真实 `toolSpecs` 描述）。
- 四条 `--break` 反向通过：`always-green`（T1/T2/T3/T5/T6 红）、`silent-skip`（T3 红）、
  `no-headings`（H1/H2/H3 红）、`only-update`（H2/H3 红，证明两条描述各自独立断言）。
  注入改的是 bundle 之后从 `toolSpecs` 读出的 `description`，不再锚源码文案原文。
- 临时目录验收：`--root=<tmp> --baseline=<tmp>` 放一个 200 行函数 → R5 FAIL 并点名
  `a.ts:1:bigFn (200 行)`、exit 1；跑 `--update-baseline` 后重跑 exit 0。
  `--root=<tmp>` 但基线仍是仓库那份时，`--update-baseline` 直接拒绝（exit 1）。
- 桩与打包装配收在 `.deva/qa/lib/updater-harness.cjs` 的 `buildToolSpecsBundle` 一处，
  `check-card-desc-headings.cjs` 与 `check-board-testfirst-desc.cjs` 都调它（后者 9/0）。
- `node .deva/qa/driver.cjs functionsize cardheadings` 两个场景通过（13/0 与 4/0）。
- CI：`.github/workflows/ci.yml` 在「重复代码」步骤后有「函数大小」与「卡面三小标题」两步。

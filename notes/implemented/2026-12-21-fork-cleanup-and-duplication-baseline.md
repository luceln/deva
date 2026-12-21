# 二开代码去重与「跨 build 平行实现」接受为基线

> 状态：已落地（`refactor/fork-cleanup` 分支，B0-B3）
> 日期：2026-12-21

## 为什么这样做

dev CI 的 `pnpm check:dup` 红在「jscpd 发现 19 处不在基线里的新克隆」。逐一看过，
19 处全部出在**二开代码**（含上游文件 `remote/web/adapter.ts` 里由二开追加出来的那几行），
没有一处是上游原本的写法有问题。根因是 `.jscpd-baseline.json` 自 2026-11-23（`f35281f`）
起没再重写过，之后陆续落地的卡片功能（#106 知识、#112 remote-web 等）没回头更新基线。

处置原则（用户定）：趁这次把二开代码重过一遍——**原版已有的能力优先复用**（不要在二开里手搓第二份）、
**二开内部的重复抽干净**、原版文件尽量不动（动了要最小 diff），高内聚低耦合。

## 清理了什么（B0-B2）

- **B0 主进程**：`knowledge-local.ts` 抽 `readDirSorted`；`knowledge.ts` 抽
  `readKnowledgeOrReject` / `indexOfEntry` / `entryForWrite`；新建
  `main/services/remote/web/delta-feed.ts` 的 `DeltaFeed` 基类，`board/members/requests`
  三个 Feed 继承它（`snapshotTo` / `schedule` / `stop`）；`adapter.ts` 里 `refresh` 与 `hello`
  共用的「caps + 四个快照」抽成私有 `pushPlusSnapshot(conn)`（上游文件内最小 diff）。
- **B1 手机端**：`MobileTopBar` 组件收编 4 个页面的 8 处 `mx-top`；`ReqKnowledgeCard` 内
  `DecideButtons`；**删除整文件副本 `mobile-plus/primitives/Dialog.tsx`，改由原版
  `mobile/dialog.tsx` 追加一个 `NativeDialog` 导出承载原生 `<dialog>` 行为**（原版 `Dialog`
  一字未动）。
- **B2 渲染层**：`req-cards-shared.tsx` 新增 `useReqResolve(blockId)`、`reqTerminalStatus`、
  `PendingCardFoot`，三张请求卡（D/I/H）改用它；DOM、类名、文案一字未改。

## 接受为基线、不再硬抽的（B3）

**跨 build 平行实现**：手机端 `mobile-plus`（Vite 独立 bundle）与桌面 `renderer` 是两个构建目标。
`pnpm-workspace.yaml` 有 `packages/*` 但该目录不存在，`src/shared` 又限定不能引用 React/DOM，
所以这两端之间**没有任何可共享 JSX 的层**。以下 3 处接受为基线：

- `CardDecisions.tsx:94-100 ↔ renderer/redesign/BoardDecisionBlock.tsx:781-787`（筛选按钮）
- `CardOverview.tsx:345-351 ↔ redesign/BoardCardFeatures.tsx:63-72`（功能点编辑 useState）
- `Members.tsx:86-93 ↔ redesign/MemberBar.tsx:82-89`（秒级 tick effect）

依据：jscpd 上游仓库 `kucherenko/jscpd` 的 CI 说明文件（ci-and-hooks.md）明确支持「存量登记进 baseline、只拦新增」
（`"Existing clones are tolerated; the job fails only when the pull request introduces clones
that are absent from the base branch"`）；Sandi Metz「prefer duplication over the wrong abstraction」；
Nx 官方跨端共享的形态是共享 library，而不是两个 bundle 互相 import——这里要共享就得新建一层
`packages/ui` 并改两份构建配置，成本远大于三小段的收益。

**`mobile-plus/mock/link.ts` 的两段照抄**（对照 `mobile/link.ts` 的 `refresh`/`stopTurn`/`sendText`）：
mock 只在 `?mock=1` 的 dev 预览下加载、生产构建被 tree-shake 掉，抽公共反而给真 Link 引入 mock 专用接缝。
接受为基线。

## 后果

- `.jscpd-baseline.json` 以 `--update-baseline` 重写：38 → 42 个指纹（净增 4，加 5 去 1：其中 3 处是
  上述跨 build 平行实现、2 处是 mock 照抄，另 1 处随清理消掉）。此后新增的重复会重新判红。
- 3 处上游文件被碰：`mobile/dialog.tsx`（追加 `NativeDialog`）、`remote/web/adapter.ts`
  （抽 `pushPlusSnapshot`）、`main/services/remote/web/{board,members,requests}.ts` 是二开文件。
  前两个是上游文件，改动都限定在二开追加块内、原逻辑一字未改，合上游时要留意这两处。
- 未做（用户决定先跳过）：`plus-types.ts` 与 `shared/remote-web-plus.ts` 的协议类型收敛、
  `features/ → redesign/` 的两处反向 import。

## 怎么验证

- `node .deva/qa/check-duplication.cjs` → PASS（新增 0）
- `pnpm typecheck`、`pnpm build`、`pnpm --filter devaplus build:mobile` 通过
- `check-plus-board` 35/0、`check-plus-members` 90/0、`check-plus-requests` 88/0、
  `check-plus-models` 88/0、`check-plus-card-comments` 17/0
- `check-card-toast-direction`：正常 14 PASS，`--break=draft|decision|silence|shared` 各自如期变红
- `check-qa-no-comment-trap.cjs --base=HEAD^` 127 PASS / 0 FAIL
- 手机端 Playwright 97/97（含 dialog 相关 G5、A8）

## 何时重看

- 有人又想在 `mobile-plus` 与 `renderer` 之间共享组件时：先看上面「跨 build」那条，要么建共享库、要么再进基线
- 上游合并碰到 `mobile/dialog.tsx` / `remote/web/adapter.ts` 的这两处追加时

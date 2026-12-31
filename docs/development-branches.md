# 开发与发布分支

| 分支 | 用途 | 何时进入 |
| --- | --- | --- |
| `feat/<name>`、`fix/<name>` | 需求开发分支：中大型、跨模块或多人协作需求用 `feat/<name>`，小修复用 `fix/<name>` | 从最新的 `dev` 开出。**任何需求（包括小修复）都在主题分支上开发与提交**，验证后再合入 `dev`；未完成的实现、阶段性成果与验证留在需求分支。 |
| `dev` | 已完成需求的集成线 | 只做合并与集成：需求闭环并通过下列检查后才合入（merge）；**禁止在 `dev` 上直接开发或直接提交**，`pre-commit` 钩子会拒绝。 |
| `main` | 发布线 | 只有用户明确决定发版后，才接收本次选定、已验收的发布候选。验收通过不等于已获准发版。只接受合并，直接提交会被 `pre-commit` 钩子拒绝。 |

## 四个方向，别弄反

分支之间只有四种流动，方向、时机、前提各不相同。**看错任何一个方向都会把未完成的活推进稳定线**，所以并排列在这里：

| 动作 | 方向 | 时机 | 前提 | 绝不 |
| --- | --- | --- | --- | --- |
| **回灌** | `dev` → `feat/<name>` | 需求进行中，定期做 | 只为提前解冲突，随时可做 | 反向把 `feat/*` 合进 `dev` |
| **合入** | `feat/<name>` → `dev` | 需求**做完并验收通过**后 | 下面四条全部满足 | 未完成就合入 |
| **发版** | `dev` → `main` | **用户明确说要发版**时 | 已选定并验证的发布范围 | 日常集成顺手更新 `main` |
| **回流** | `main` → `dev` | **每次发版打 tag 之后** | 无 | 用它往 `main` 带东西 |

记住这四行的办法：**回灌与回流是往下流（把主线带进需求 / 把发布线带回开发线），合入和发版是往上流（把成果推向稳定线）**。往下流随时可做、无前提；往上流都必须先满足前提。

**为什么必须有回流这一步**：发版时「版本号 bump」和「main 上的合并提交」只落在 `main`，`dev` 不会自动接收。不回流的话，`main` 会长期领先 `dev`；更实际的风险是**为过 main 的 CI 而在发布线上改的真实改动只存在于发布线**——历史上 plus.9 的一条 CI 修复就这样在发布线上待了三天，`dev` 一直没有；plus.3 还因为版本号冲突在 `dev` 上返工过一次。回流的判据是 `git rev-list --count dev..main` 为 `0`（`main` 是 `dev` 的祖先）。

## 任何合并都在临时分支上做

**不要直接在任何目标分支上执行 `git merge`。** 先开一个临时分支，在它上面合并、解冲突、跑验证，确认无误后再回到目标分支合并这个临时分支。

```bash
# 例：把 feat/uninstall 合进 dev，不在 dev 上直接 merge
git switch -c merge/uninstall-into-dev dev
git merge feat/uninstall              # 冲突在这里解决
pnpm typecheck && pnpm build          # 验证在临时分支上跑
# 通过后才回到目标分支
git switch dev
git merge merge/uninstall-into-dev
git branch -d merge/uninstall-into-dev   # 用完即删
```

命名建议 `merge/<来源>-into-<目标>`，例如 `merge/uninstall-into-dev`、`merge/dev-into-member-worktree`——名字本身就是方向，写反了一眼能看出来。

**为什么必须这样**：

- **目标分支保持随时可用。** 直接在 `dev` 上解冲突，撞上一时解决不了的冲突就只能卡在半个合并态（`MERGE_HEAD` 挂着、工作区一堆 `UU`），这期间谁都别想在上面正常干活。
- **失败可以整个丢弃。** 临时分支上验证不过，`git branch -D` 就干净了，目标分支从没被碰过；直接在目标分支上做，撤回要 `git merge --abort`，一旦中间又提交了东西就很难干净退回去。
- **验证有落脚点。** 冲突解完必须重跑验证，在临时分支上跑出来的结果对应一个确定的 SHA，可以说清楚「验的是哪一版」。

**临时分支用完即删。** 它只是一次合并的工作台，不代表任何成果；留着会让分支列表看不出哪个是真正在推进的线。

## 何时可以合入 `dev`

任何需求（包括小修复）都先开主题分支：中大型、跨模块或多人协作的需求用 `feat/<name>`，小修复用 `fix/<name>`（从 `dev` 开出）。合入 `dev` 前，以下条件必须全部满足：

1. 实现已形成可用闭环，需求约定的入口、关键流程和失败处理均已完成。
2. 代码审查已通过，阻塞项已修复并复核。
3. 相关测试及回归已通过；独立验收按确认的清单逐项验证并通过。
4. 待合入版本的 CI 已通过。若回灌或修订改变了候选版本，重新确认受影响的验证结果。

未完成的功能不进入 `dev`，也不进入 `main`。CI 绿是必要条件，不代替审查、测试或独立验收；工作流触发配置本身不启用 GitHub 分支保护，也不自动阻止合并。

## 长分支回灌

延续现有回灌要求：需求分支持续超过一周就定期吸收 `dev` 的更新；遇到拆文件、抽类型、改目录结构等大重构，及时回灌，不攒到最后一次解决。在 `feat/<name>` 上执行 `git merge dev`，解决冲突后复验受影响的范围。回灌方向是 `dev` → `feat/<name>`，不把未完成需求反向合入 `dev`。

大范围回灌同样走临时分支（`merge/dev-into-<name>`），避免把需求分支也卡在半个合并态。

## 何时可以进入 `main`

用户明确要求发版后，先确认本次发布范围和对应的验收结果。如果 `dev` 仍含遗留半成品，或含本次不发的内容，不整支合入 `main`；从 `main` 准备发布候选，只纳入本次明确选定、已验收的改动，并验证组合后的候选及其依赖。候选确认后才进入 `main` 并走发布流程。日常集成、回灌和上游同步不以更新 `main` 为目的。

## 发版步骤

发版是一条串行链，**每一步通过后才走下一步**；任何一步红了就停下来修，修完从出错的那一步重新开始：

0. **发版完整性检查（#150，放行前的必做项）**：调 `release_summary`（独立面板同源，读 `incomplete`）。`incomplete` 非空就逐条列出「归类 #N 标题 还有 M 张工作项未完成：#a #b…」，**停下等用户明确确认或豁免**，确认后才往下走第 1 到 8 步；不硬阻止，但没确认不许继续。全 `pending` 且本次没有活动的 backlog 归类不算（不误报），搁置中的工作项只按「未完成 N 张」计数，不阻塞。
1. **推 `dev`**：`git push origin dev`（直连 `https://github.com/luceln/deva.git`，不走镜像）。
2. **等 `dev` 的 CI 绿**：`gh run list --branch dev -R luceln/deva`，直到 `check` 为 `success`。红了先修，修完重推再等。
3. **合入 `main`**：开临时分支 `merge/dev-into-main`，在它上面合并、跑验证，通过后回 `main` 合入这个临时分支（见「任何合并都在临时分支上做」）。
4. **推 `main`**：`git push origin main`。
5. **等 `main` 的 CI 绿**：同上，确认 `main` 上的 `check` 是 `success`。
6. **打 tag 发版**：`main` CI 绿了才打 `v*` tag 并推送，`release.yml` 由 tag 触发打包（Windows + Linux）。mac 安装包（dmg）由 `release-mac.yml` 单独打：只在 `<上游版本>-plus.1` 的 tag 上触发，与 `release.yml` 互不阻塞（macOS arm64 runner 排队被取消时不拖住另外两个平台的发布）；被取消时 `release-mac-retry.yml` 自动 `gh run rerun --failed` 重跑，最多 5 次。版本号提交本身也要先合进 `main`（`main` 拒收直接提交，走临时分支）。
7. **回流 `main` → `dev`**：开临时分支 `merge/main-into-dev`，在它上面 `git merge main`，通过后回 `dev` 合入，删临时分支并 `git push origin dev`。这一步把版本号提交与发布线上的合并提交带回开发线；不打 tag 前做也不迟，但必须做。
8. **构建并交付安装包**。

**发版完成的判据**：`git rev-list --count dev..main` 必须是 `0`（`main` 是 `dev` 的祖先，`git merge-base --is-ancestor main dev` 为真）。非 `0` 就说明回流漏了或没推上去，按未完成处理。下次发版前也顺手看一眼这两个命令：回流做过时第 3 步的合并就是快进，不会再多出一个只在 `main` 的合并提交。

**为什么不能反过来**：tag 一推上去就触发 `release.yml` 出安装包；tag 打在没过 CI 的提交上，等于把编不过的版本发出去。`main` / `dev` 直提交拦截与临时分支合并这两道门只在推 `main` 时起作用，所以顺序固定是「CI 先绿、tag 后打」，不是「先打 tag 再说」。

## CI 触发

`.github/workflows/ci.yml` 对推送到 `main`、`dev` 或匹配 `feat/**` 的分支运行 CI，例如 `feat/member-worktree` 和 `feat/worktree/member`。`pull_request` 触发保持原样，不增加目标分支过滤。以上是 CI 触发规则，不是发布授权；打包与发版由 `release.yml`（Windows / Linux）与 `release-mac.yml`（mac，只有 `-plus.1` 的 tag）负责。

## 预览版通道

给想尝新的人一个装在 Windows 上的预览包，**不替代正式发版**：

- **什么时候出**：`preview.yml` 在 push 到 `dev` 时触发（只改了 `**.md`、`docs/**`、`notes/**`、`.deva/**` 时不触发；也可在 Actions 页手动 `Run workflow`，手动触发不等 CI）。自动触发先过 `gate` job：等这个提交自己的 CI push run 跑完，只放行 `success`——CI 红 / 取消就不打包、不建 tag、不占号。只打 Windows 安装版（nsis），打包前用 `--config.win.publish.channel=plus` 让 electron-builder 产出 `plus.yml`（Windows runner 是 pwsh，短选项 `-c.win...` 会被拆成 `-c` 与 `.win...`，必须写长选项）。
- **版本号**：`<x.y.z>-plus.<N>.dev.<k>`，`N` 取 `apps/desktop/package.json` 当前的 plus 序号（**不加 1**），只在 runner 工作区改、不提交；`k` 是该版本自己的预览序号，按同版本已有 `.dev.*` tag 的最大序号 + 1（无则 `dev.1`），HEAD 这个提交已有同版本预览 tag 时复用它。这个写法的排序是 `plus.6 < plus.6.dev.* < plus.7 < plus.7.dev.* < plus.8`（同号的 dev 预览按 semver 高于同号正式版，所以下次正式版要 bump 到下一个 N 才能被在跑预览版的人认成更新）；换成 `-plus.7-dev.*` 会因为数字标识符低于非数字标识符，让装了预览版的人收不到后续正式版。
- **Release 形态**：tag `v<version>`，标 `prerelease: true`，**显式 `target_commitish: github.sha`**（不传的话 action-gh-release 会把 tag 建在默认分支 `main` 的头上，HEAD 已有同版本 tag 的复用判定就对不上，号会一路往上跳）。GitHub 的 `releases/latest` 看不到它，所以正式版用户的「检查更新」不受影响。只留最近 5 个预览 Release（旧的在 `release` job 里清理）。
- **用户侧怎么装**：设置 › 关于 › 打开「接收预览版更新」，再点「检查更新」。开关存在 `config.json` 的 `update.acceptPreview`（默认关）；关着时仍读 `releases/latest`，打开时读「非 draft、通道为 `plus` 里发布最晚的一个 Release」（API `releases?per_page=30` 按 `published_at`，失败回落 `releases.atom` 按 feed 顺序取第一条；不按 semver 取最大，否则正式版晚于同号 dev 预览发布时会与实际安装包错配）。下载**不交给 electron-updater 自己挑版本**：feed 用 generic 指到候选那个 Release 的下载目录（`releases/download/v<version>`），`updater.channel` 按候选版本形状设（预览包只有 `plus.yml` 设 `plus`，正式版只有 `latest.yml` 设 `latest`；generic 不做 404 回落），`allowPrerelease` 跟开关、`allowDowngrade` 紧跟复位——electron-updater 的 `GitHubProvider` 读 `releases.atom` 会把 Latest 置顶的同号正式版排在 dev 预览前面（2026-12-30 实测），交给它挑就会拿到同版本元数据报「update metadata not found」。关开关时即使预览包的 `app-update.yml` 烘焙了 `channel: plus`（`--config.win.publish.channel=plus` 带来）也读 `latest.yml`。手机端设置页的「电脑端更新」有同一个开关。
- **正式发版不受预览 tag 影响**：`v*-plus.*.dev.*` 也以 `v` 开头，`release.yml` 的 `plan` job 用 `if` 把带 `.dev.` 的 tag 挡掉，这类 tag 不会触发正式打包。

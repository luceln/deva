# 预览包只发 CI 绿的提交、tag 指向构建提交、下载 feed 指向候选 Release 目录

- 日期：2026-12-30
- 状态：已落地。涉及 `.github/workflows/preview.yml`、`apps/desktop/src/main/services/updater.ts`、`.deva/qa/check-preview-update.cjs`、`.deva/qa/check-update-mirror.cjs`
- 取代检查：**部分取代** [`2026-12-24-preview-update-channel.md`](./2026-12-24-preview-update-channel.md)，改了三处：①「什么时候出」（加了等 CI 绿的 gate，旧 note 里「否决 `workflow_run` 等 CI 绿」那条不再成立，改为工作流里的 gate job）；②「Release 形态」（tag 必须显式 `target_commitish: github.sha`）；③「用户侧怎么装」（下载 feed 改为指向候选 Release 的下载目录，不用 `provider: 'github'`）。旧 note 仍有效的是：通道名 `plus`、`plus.yml`、`allowPrerelease`、`updater.channel`、版本号形状 `<x.y.z>-plus.<N>.dev.<k>`、`releases/latest` 只露正式版。已检查 `proposed/`，无相关旧 note。

## 为什么这样做

2026-12-30 在 dev 上连发两次预览（`993a72a4`、`68651179`），用户手机上看到三件事不对：更新版本号是 `dev.2` 而不是 `dev.1`、点更新失败（「无法完成更新 / update metadata not found in this release」）、而且第一个 commit 的 CI 是红的却出了包。root cause 三条：

1. **Release 没传 `target_commitish`，tag 全落在 `main` 的旧提交上**。两次 dev 预览打出的 `v0.1.19-plus.1.dev.1` / `dev.2` 都指向 `520ea0d2`（`v0.1.19-plus.1` 那个提交）。后果之一是「HEAD 已有同版本预览 tag 就复用号」的算法（`git ls-remote --tags` 比对 `$GITHUB_SHA`）永远匹配不上——tag 的 sha 永远是 `main` 的头——于是每次推 dev 都跳号，第一次创建出来的 Release 号就被顶到 `dev.2`。
2. **下载阶段把选版本交给了 electron-updater 的 `GitHubProvider`**。`getUpdater()` 给 GitHub 来源设的是 `{ provider: 'github', owner: 'luceln', repo: 'deva' }`，它读 `releases.atom` 取第一条 channel 为 `plus` 的 tag。而 GitHub 的 atom 把标成 Latest 的正式版排第一条（实测 `v0.1.19-plus.1` 在 `dev.2` / `dev.1` 前面），同号正式版的 channel 预发布首段也是 `plus`，于是 eu 读到的是 `v0.1.19-plus.1` 的 `latest.yml`——版本号等于当前版本，`prepareDownload()` 抛 `update metadata not found in this release`。检查阶段选得对（按 `published_at` 取 `dev.2`），错在下载阶段又让 eu 自己挑了一遍。
3. **CI 红的提交也出了预览包**。`preview.yml` 与 `ci.yml` 互不等待，push dev 时两边同时跑，CI 失败也照样打包发 Release，号还被占了。

## 怎么修的

- `preview.yml` 加 `gate` job（`build` 的 `needs`）：按 `repos/<repo>/actions/workflows/ci.yml/runs?head_sha=$GITHUB_SHA&event=push` 等这个提交自己的 CI push run 跑到 completed，`conclusion === 'success'` 才放行；红 / 取消直接 `exit 1`。手动 `workflow_dispatch` 不等 CI（人工放行）。权限加 `actions: read`。不用 `workflow_run` 触发器，是因为它读默认分支上的 workflow 文件（旧 note 否决它的理由仍然成立），而这是工作流内部等一次 run。
- `Release` 步骤加 `target_commitish: ${{ github.sha }}`，tag 指向实际构建的提交，「同提交重跑复用同号」的 ls-remote 判定才对得上。
- `updater.ts` 的 `FeedSource` 从 `{ kind: 'github' }` 改为 `{ kind: 'release'; version: string }`；`getUpdater()` 里 `setFeedURL({ provider: 'generic', url: <RELEASES>/download/v<候选版本> })`，channel 按候选版本形状设（预览包只有 `plus.yml` → `'plus'`，正式版只有 `latest.yml` → `'latest'`，generic provider 不做 404 回落）；镜像候选仍按开关设通道。`GITHUB_FEED` 常量删除。镜像下载失败的回退 `getUpdater({ kind: 'release', version: release.version })`。
- 判据：`check-preview-update.cjs` 新增 `G6b`（真 `GenericProvider` 读候选目录的 `latest.yml`）、`G9b/G9c/G9d`（真 `GitHubProvider` 在「Latest 置顶」的 feed 上会选到同号正式版 → 所以不能用它；真 `GenericProvider` 在候选目录上只读 `plus.yml`、解析出版本与安装包 URL 都指向 `dev.2`）、`H8`（`target_commitish`）、`H9/H10`（gate job 存在、结论只放行 success、`build.needs: gate`）；新增反向注入 `release-feed-as-github-provider`（红在 G9b）。`check-update-mirror.cjs` 的 `D3/D4/D6` 与 `feed-always-github` 注入同步到新 feed 形态。

### 同日追加：「更新源已变化」那条错误里「重试」是死按钮

用户报「重试不包含检查更新吗？现在拒绝我」：手机端点「重试」回到 `当前更新状态不能执行这个操作`。原因：`prepareDownload` 发现 eu 读到的版本与候选不一致时清掉 `found`（候选），但 error 状态仍带着旧 `release`；两个界面（`mobile-plus/features/settings/UpdateSection.tsx:164`、`renderer/src/redesign/UpdateSection.tsx:155`）都按「error/download 且带 release」把按钮做成重发下载 → `handlePlusUpdateAct` 的 `canDownloadUpdate()`（要求 `found !== null`）直接拒掉，桌面端则是点了没反应。

改法：`downloadUpdate()` 的 catch 里候选已被清时不把 `release` 写进 error 状态（候选还在的下载失败照旧带），桌面端 `retryDownload = failedDownload && !!state.release` 决定按钮调 `download` 还是 `check`；手机端原有 `state.stage === 'download' && state.release ? 'download' : 'check'` 自然落到重新检查。判据 `G8e` 改为断言 `s.release === undefined`，补 `G8h`（该状态下 `canCheckUpdate=true`、`canDownloadUpdate=false`，重新检查能再拿到候选）与 `G3a2`（下载抛错但候选还在时 release 保留），反向注入 `error-keeps-cleared-candidate` 红在 G8e。

## 考虑过的替代方案

- **在 `checkUpdate` 里继续用 API 选候选，下载也自己解析 yml 而不走 electron-updater** —— 否掉。blockmap 增量、签名校验、静默安装都靠 eu，自造解析等于把整条下载链重写一遍。
- **下载前仍用 `provider: 'github'`，只在 `prepareDownload` 里校验版本不符就报错** —— 否掉。这只能把「装错版本」变成「永远报错」，选不对版本的问题还在。
- **只用 `semver` 比较，不用 published_at** —— 否掉，理由沿用旧 note：`plus.6.dev.k > plus.6`，同号正式版晚于预览版发布时会错配。

## 后果

- 推 dev 后如果 CI 红了，Preview 的 gate job 会红、不产出 Release、不占号；修好重推 CI 绿后才出 `dev.1`。代价是每次 push dev 多等一份 CI 时长（gate 在 ubuntu runner 上每 20 秒轮询一次，最多 45 分钟）。
- 同一个 commit 重推（CI 已绿、head 已有 dev tag）复用同号，不跳号。
- 下载的 feed 是候选自己的 Release 下载目录，`releases.atom` 的条目顺序不再影响下载；镜像仍优先后回落 GitHub 同一目录重试一次。
- 已知限制：`GenericProvider` 按 channel 读固定文件名，不做 404 回落，所以「候选是正式版但 Release 里只有 `plus.yml`」或反之会 404——正式版发 `latest.yml`、预览版发 `plus.yml` 由两个 workflow 各自保证，`isPreviewBuild` 按 `.dev.<k>` 尾缀判定。

## 怎么验证

```bash
cd /e/deva
node .deva/qa/check-preview-update.cjs     # 117 PASS / 0 FAIL
node .deva/qa/check-update-mirror.cjs      # 38 PASS / 0 FAIL
node .deva/qa/check-plus-update.cjs        # 89 PASS / 0 FAIL
node .deva/qa/check-preview-update.cjs --break=release-feed-as-github-provider   # G9b 变红
node .deva/qa/check-update-mirror.cjs --break=feed-always-github                 # D1 / D3 变红
pnpm typecheck
```

工作流只能真跑确认：推 dev 后看 Actions 的 Preview run 的 gate job，Release 的 `target_commitish` 等于该 commit，tag 号从 `dev.1` 起（删掉误发的 `dev.1`/`dev.2` 之后）。

# 发版预览通道：接收预览版更新开关 + push dev 自动出 Windows 预览包

- 日期：2026-12-24
- 状态：已落地（#155）。**部分被 [`2026-12-30-preview-tag-and-update-feed.md`](./2026-12-30-preview-tag-and-update-feed.md) 取代**：什么时候出（加等 CI 绿的 gate）、Release 形态（`target_commitish`）、下载 feed（指向候选 Release 目录，不再 `provider: 'github'`）三处以新 note 为准。涉及 `shared/update.ts`、`main/services/updater.ts`、`main/services/config.ts`、`main/services/remote/web/{update,adapter}.ts`、`preload/index.ts`、`renderer/src/redesign/UpdateSection.tsx`、`mobile-plus/`、`.github/workflows/preview.yml`、`.github/workflows/release.yml`
- 取代检查：已在 `proposed/` 与 `implemented/` 搜过 update / updater / latest.yml / release.yml / 预览，无相关旧 note（`docs/development-branches.md` 不是 note）

## 为什么这样做

二开版发版慢，装了 Windows 安装版的用户想尝新时只能等正式发版。要的是「合入 `dev` 就能装上一个能增量更新的预览包」，且**不能影响正式版用户**（`releases/latest` 只能看到正式版）。

两件已核实的事实决定了做法：

1. electron-updater 6.3.9 的 `GitHubProvider.getLatestVersion()` 在 `allowPrerelease=true` 时按 `channel || semver.prerelease(currentVersion)[0]`（二开版是 `'plus'`）挑 `releases.atom` 里第一条同通道的 tag，再读该 Release 里的 `<channel>.yml`（404 才回落 `latest.yml`）。所以预览包必须产出 `plus.yml`（electron-builder `publish.channel=plus`），靠覆盖 `latest.yml` 不行。
2. GitHub 的 `releases/latest` 只返回 non-draft + non-prerelease。预览 Release 标 `prerelease: true` 就不会被旧路径看到，正式版用户无感。

版本号规则在落地时更正过一次：原方案 `<x.y.z>-plus.<N+1>-dev.<run>` 的连字符让 semver 解析出 `['plus','7-dev',3]`，数字标识符低于非数字标识符，实测 `semver.gt('0.1.18-plus.8','0.1.18-plus.7-dev.3') === false`——装了预览版的人会收不到后续正式版。改为 `<x.y.z>-plus.<N>.dev.<run>`（N 取 `package.json` 当前 plus 序号，不加 1），实测 `plus.6 < plus.6.dev.3 < plus.7`，channel 仍是 `'plus'`。

## 考虑过的替代方案

- **`workflow_run` 等 CI 绿再出包** —— 否决。`workflow_run` 读的是默认分支上的 workflow，得先合进 `main` 才生效，还要过滤 PR 的 CI 触发；`push dev` 直接打包，红了也只是预览包失败。
- **dev 上自动 commit 版本号再打 tag** —— 否决。会再触发工作流成环；改为只在 runner 工作区改 `package.json`，不提交。
- **固定滚动 tag 只留一个预览 Release** —— 否决。electron-updater 按 semver 解析 tag 并在 `releases.atom` 里按通道匹配，滚动 tag 没有版本序；改成每次 `v<version>` 打一个 prerelease，旧的留最近 5 个。
- **预览包打全平台** —— 否决。macOS runner 排队久，用户装的是 Windows exe；只打 Windows nsis。
- **手机端另开通用设置帧 `plus_settings`** —— 否决。与现有每域一套 `plus_*_act` 的格局不一致；沿用 `plus_update_act` 加 `set-accept-preview` op。
- **自己 `setFeedURL` 指到某个预览 Release** —— 否决。等于自造 feed 解析，与 electron-updater 的通道回落逻辑打架。

## 后果

**换来了**：`push dev`（或手动 Run workflow）自动出一个 Windows 预览安装包；设置 › 关于有一个默认关的「接收预览版更新」开关（手机端设置页同一开关），打开后 `checkUpdate` 改选「非 draft、通道为 `plus` 里发布最晚的一个 Release」（API `releases?per_page=30` 按 `published_at`，失败回落 `releases.atom` 按 feed 顺序取第一条），下载走 `allowPrerelease` 的 `plus.yml` 通道与 blockmap 增量。开关写 `config.json` 的 `update.acceptPreview`，唯一写入口是 `updater.ts` 的 `setAcceptPreview`（桌面 IPC `update:set-accept-preview` 与手机 `plus_update_act` 都调它）。

**为什么 check 的候选按「发布先后」而不是「最高 semver」**：electron-updater 在 `allowPrerelease=true` 时取 `releases.atom` 里第一条同通道的 tag（按发布时间倒序，`GitHubProvider.js:51-82`），而 semver 下 `0.1.18-plus.7.dev.1 > 0.1.18-plus.7`（前缀相同时更长者更大）。正式 `v0.1.18-plus.7` 晚于同号 dev 预览发布后，取 max 会让 check 报 `plus.7.dev.k` 而下载拿到正式 `plus.7`，已在正式 plus.7 的用户会被反复提示有 dev.k 可更新、点下载报 `update metadata not found`。改为同一来源、同一条规则后两边选到的版本一致；`tagChannel(tag)` 校验版本号形状并只认 `plus` 通道（正式版 `0.1.18-plus.7` 的预发布首段也是 `plus`，所以「开着但只有正式版」自然选到正式版）。

**为什么 `getUpdater()` 显式设 `updater.channel`**：`--config.win.publish.channel=plus` 会把 `channel: plus` 烘进预览包的 `app-update.yml`，`GitHubProvider.channel` getter 取 `updater.channel || options.channel`，而 `allowPrerelease=false` 时不回落 `latest.yml`——装了预览包的用户关开关后下载正式版会 404。现在每次下载前设 `channel = 开 ? 'plus' : 'latest'`、`allowPrerelease = 开`，并紧跟 `allowDowngrade = false`（`channel` 的 setter 会把它置成 true；不能设 `null`，`_channel` 非 null 时赋 null 会抛 `ERR_UPDATER_INVALID_CHANNEL`）。

**下载前核对版本**：`downloadUpdate()` 里 electron-updater 的 `checkForUpdates()` 返回的版本与候选 `release.version` 不等（检查与点下载之间又发了新 Release）时，清 `found` 并报错走 `error` / `download`，不让 eu 装上一个 `state.release` 里没有记录的新版本；界面这次报错后点「检查更新」即可拿到新候选（「重试」不会再拿旧候选）。

**牺牲了 / 留下的债**：

- 没有「关掉开关就降级回同号正式版」的通路（`plus.6.dev.3` 高于正式 `plus.6`，不会提示降级）；升下一个正式版（`plus.7`）正常，预览版本身按 `plus.6 < plus.6.dev.* < plus.7` 递增。
- 每次 push `dev` 会消耗 GitHub Actions Windows 时长（文档类路径已 `paths-ignore`）；`release.yml` 的 `plan` job 靠 `if` 挡 `*.dev.*` tag，GitHub 的 tags 过滤不支持排除。
- `setConfigDetailed({ update: { acceptPreview } })` 是顶层 `update` 段整体替换：现在该段只有这一个字段，以后往 `update` 段加字段要改成合并式。`setAcceptPreview` 在值相同时短路（不写盘），但 `config.ts` 本身没有同值短路。
- 工作流只能在 GitHub 上真跑：静态核对做了（heredoc 在 Windows Git Bash 实测、`--config.win.publish.channel=plus` 与 `win.publish` 深合并保留 provider/owner/repo、`release.yml` 的 `if` 对 `workflow_dispatch` 放行 / 对 `*.dev.*` tag 拦下）。第一次真跑（2026-12-24，run 51600786124）在「打包」步挂了：Windows runner 的 shell 是 pwsh，它把短选项 `-c.win.publish.channel=plus` 拆成 `-c` 与 `.win.publish.channel=plus`，electron-builder 把后者当配置文件路径去读（`ENOENT ... apps\desktop\.win.publish.channel=plus`）；改用长选项 `--config.win.publish.channel=plus` 后重跑通过。
- 判据 `check-plus-update.cjs` 的旧桩（`allowPrerelease: true`、`httpFetch` 只回 `{tag_name, assets}`）已随新契约改掉，预览回落场景的完整桩在 `check-preview-update.cjs`。

## 怎么验证

```bash
cd /e/deva
node .deva/qa/check-preview-update.cjs    # 111 PASS / 0 FAIL：开关两条通道、按发布先后选候选（含正式版晚于同号预览）、draft / 通道 / 乱 tag 过滤、API→atom 回落与 feed 首条、metadataReady、getUpdater 三项、下载前核对 eu 版本与候选一致、同值零写盘、setAcceptPreview 状态迁移、adapter 接线、workflow 静态断言；含用真 electron-updater GitHubProvider 跑的「app-update.yml channel: plus + 开关关 → latest.yml」及其负对照、「开着 + 只有正式版 → plus.yml 404 回落 latest.yml」
node .deva/qa/check-plus-update.cjs       # 85 PASS / 0 FAIL：远程 update 协议（含 set-accept-preview 合法 / 非法 / 写失败）+ 手机端消费
```

两个脚本共用 `.deva/qa/lib/updater-harness.cjs` 的脚手架（虚拟桩、esbuild 打包、`--break` 内存注入）。反向验证（均已逐条跑过并红在预期断言）：`check-preview-update.cjs --break=off-hits-list|no-draft-filter|ignore-published-at|no-channel-filter|no-created-at-fallback|no-same-value-short-circuit|write-fail-still-state|allow-prerelease-false|open-asset-ready|no-atom-fallback|atom-any-tag|atom-decode-body|channel-not-set-when-off|downgrade-not-reset|drop-download-version-check`；`check-plus-update.cjs --break=accept-invalid|accept-ok-on-fail`（及其余既有 `--break`）。

工作流本身只有在 GitHub 上跑过才算真验：合入 `dev` 后看 Actions 的 Preview run 产出 prerelease Release（资产 `DevaPlus-<version>-setup.exe`、`.blockmap`、`plus.yml`），以及 `release.yml` 不在 `*.dev.*` tag 上被触发。

2026-12-24 真跑结果（push `dev` 到 `e2a40e89`）：Preview run `51602490236` 成功（build 2m46s、release 30s），产出 `v0.1.18-plus.7.dev.2`，`isPrerelease=true`，资产 `DevaPlus-0.1.18-plus.7.dev.2-setup.exe`、`.blockmap`、`plus.yml`；同批 run 列表里没有 Release 工作流因该 tag 触发。

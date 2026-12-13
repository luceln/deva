# config.json 热重载：监听目录、比内容、接管后对齐写入基线

- 日期：2026-12-12
- 状态：已落地（`apps/desktop/src/main/services/config-watch.ts`、`config.ts`、`main/index.ts`）
- 取代检查：已在 `proposed/` 与 `implemented/` 搜过 config / magpie / plugin / watch / reload，无相关旧 note

## 为什么这样做

`config.ts` 的 `ensureLoaded()` 在进程内只读一次盘（`loaded = true` 之后不再重读）。这带来两个后果，都不只是「界面显示旧」：

1. 渲染层的模型列表读的是那个内存副本，插件新写的模型不出现；
2. 主进程的可用性判定（`model-availability.ts`、`model-resolve.ts` 都走 `getConfig()`）也认为新 supplier 不存在，`chat-turns.ts` 会**直接拦下发送**。

magpie 对每个 Agent 的约定是「Agent 启动时读配置，下一个会话生效」。DevaPlus 把「读」固定在进程启动，等于那个约定要求用户重启。实测确认 magpie 插件生态**没有**任何「通知目标应用重载」的机制（`agentplug.Desc` 无 restart/notify 字段，插件 agent 模块跑在 moejs 里连 `fetch` 都没有），所以热更新只能在 DevaPlus 这一侧做。

## 考虑过的替代方案

- **给 DevaPlus 开本地 HTTP 端口让插件 PUT。** 否决：新起监听端口、鉴权、和现有 `remote/web` 的端口管理纠缠，收益只是省掉 300ms 防抖。
- **靠插件提高轮询频率，让「写回去」更快被发现。** 否决：轮询解决的是「谁覆盖谁」，不是「能不能读到」，反而加剧与 DevaPlus 写盘的竞争。
- **在 `setConfig` 里无条件广播 `config:changed`。** 否决：渲染层 `store/models.tsx` 在 providers 变化时整段回写 `models`，无条件广播会形成「广播 → 重载 → 回写 → 广播」的刷新循环。这也是 `config.ts` 早先刻意不广播的理由。
- **监听 `config.json` 文件本身。** 否决：`writeFileAtomic` 是 tmp + rename，magpie 自己也记录了同一个坑（`apprestart.go`：「a rewrite by rename leaves it watching the old one」）。改监听目录。**注意：在 Windows 上实测 `fs.watch(文件)` 对 rename 覆盖仍会收到事件**，所以单靠「rename 后收不到」这条理由说不通；真正的差别是「删掉再新建」（备份还原会整目录替换，inode 全新），那种情况下旧句柄彻底失效。判据里因此同时断言 rename 与删后重建两种形态。
- **让插件改成事件驱动、只在 DevaPlus 不运行时写。** 否决：与热更新的目的相反，运行时勾的模型要等退出。

## 后果

换来了：插件（以及任何外部工具）改 `config.json` 后，模型列表与发送链路都即时可用，不需要重启。

代价与留下的债：

- 多一条 `fs.watch` 常驻。`persistent: false`，不拖住退出；监听出错就整体停止并退回「重启才生效」，不反复重试。
- 广播只在「内容真的变了」时发（`reloadConfigFromDisk` 回报 `changedKeys`）。这是防自激的唯一一道闸，兼作「本进程写盘不惊动渲染层」。
- `secrets.json` **没有**跟着做热更新。它同样只读一次、整份从内存覆盖，但密钥按 provider 一条，热重载配置已经解决了选模型的问题；这条留着，插件仍等 DevaPlus 退出才写密钥。
- 接管外部改动后必须把 `lastWritten` 对齐到新内容，否则下一次渲染层回写会被判 `config-changed-externally` 整次取消，而渲染层只 `console.warn` —— 用户那次编辑静默丢失。这条是**必须**项，不是优化。
- 瞬时的 ENOENT（原子写的 rename 窗口）不能按「清空」处理：会让全库会话被判 missing、体检拒绝所有发送。故 `reloadConfigFromDisk` 增加 `keepOnMissing`。

## 怎么验证

`node .deva/qa/driver.cjs cfgwatch`（6 个分步场景，各自独立进程）：

- `external` 外部追加模型 → 内存与广播都到位
- `noloop` 本进程写盘不产生广播，外部改动仍会广播（反向验证）
- `baseline` 接管后用户回写仍成功，且插件写的模型没被抹掉
- `missing` 瞬态缺失不清空内存、载入态仍是 `ok`
- `corrupt` 坏文件保留旧配置，修好能接管
- `replace` tmp+rename 与删后重建都能收到

反向验证（已实测，每次改坏后对应断言确实变红）：不做内容比对 → `noloop` 报 `实际=1 期望=0`；不同步 `lastWritten` → `baseline` 报 `config-changed-externally`；不传 `keepOnMissing` → `missing` 报模型数 `-1`、载入态 `absent`。**「监听文件而非目录」改坏后没有变红**（Windows 行为差异），故该点以 `replace` 的删后重建那条断言为准。

真机（`node .deva/qa/hotverify-cdp.mjs`、`.deva/qa/plugin-dev-live.mjs`）连 `pnpm dev -- --remote-debugging-port=9500` 的实例，断言渲染层 `window.deva.config.get()` 拿到新 provider、本进程写盘后仍在，还原后消失。

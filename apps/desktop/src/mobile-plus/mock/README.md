# mobile-plus mock —— 手机端壳的演示数据

`?mock=1` 开发预览用的假数据，都在本目录：`data.ts`（看板 / 消息 / 成员）、`backend.ts`、`models.ts`、
`update.ts`、`link.ts`、`board-act.ts`。数据只读，写操作见 `board-act.ts`。

## mock 必须自带极限样例

手机端口径与 PC 完全一致，阈值与样例写法**统一以 `apps/desktop/src/renderer/src/dev-mock/README.md` 的「mock 必须自带极限样例」一节为准**，这里只记手机端的差异：

- **每个界面文本域必须有超长样例**（`.deva/qa/` 下的 `check-mock-extremes.cjs` 判据强制，超长定义同 dev-mock）。正常长度由默认数据覆盖；空态由界面用例覆盖，不要求每个域都有空串样例。
- 手机端屏幕窄，长文本的折行 / 截断 / 撑破比 PC 更容易出事；`?mock=1` 平时给正常长度数据，看不到这些状态，所以超长样例要固定进默认数据，别只在走查时临时塞。
- 新增手机端情景或文本域时，**同一个提交里**把对应的超长样例一起补上。

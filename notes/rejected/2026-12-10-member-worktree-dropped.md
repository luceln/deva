# 成员独立工作区不做，分支已删

**结论**：成员独立工作区（每个成员在自己的 git worktree 里干活、主智能体与成员绑定的那套）**不做**。
分支 `feat/member-worktree` 已于 2026-12-10 删除（当时 HEAD `39dd71e`）。

## 为什么这样做

1. **用户拍板不做。** 2026-12-10 用户原话：「成员工作区？那就是有点问题，之前我记得好像是决定不做，那这个分支的代码就没用了，删掉」。这不是"暂时搁置"，是"不做"。
2. **功能重叠。** 用户手上真正在用的是 **git worktree 并行开发**那一套（`main/services/worktree/` 18 文件 4592 行、12 条 IPC、4 个界面组件，见 #37），它已经能创建独立工作区、装依赖、合并回目标分支、删干净。成员独立工作区是在它之上再加一层"成员 × 工作区"的绑定关系，收益是让每个成员自动待在自己的目录里，代价是一整层绑定状态机。
3. **前端从未接通。** dev 上被 `bf30126` 整体撤回后，分支上的状态是「后端通、前端孤岛」：5 条 `chat:member-worktree-*` 通道 + `chat-store` 四个 `memberBinding*` 字段都在，但 `MemberWorktreePanel` 394 行**零引用**（`git grep MemberWorktree` 在整个 `renderer/src` 只命中 i18n 两处），创建确认框没重建，等待成员卡与 Composer 两个入口都没接。要做完等于重做整个前端。

## 考虑过的替代方案

- **补齐前端、把功能做完** —— 否掉。用户已判定不做；且这层绑定的实际收益（成员自动待在自己目录）可以用「派单时在 prompt 里指明目录」达到，不需要状态机。
- **留着分支等以后** —— 否掉。分支漂了会积累冲突（实测与 dev 已有 `1f570c2` / `39dd71e` 两条重复提交，其中 `39dd71e` 的根目录可配置已被 dev 的 `e84e564`+`082053e`+`e86541b` 重做且更全），留着只会让后来人以为这是"进行中的工作"。要找回可走 reflog（30 天）或远程备份。

## 后果

- **dev 上两条判据现在恒绿但没有意义**：`check-member-worktree-protocol.cjs` / `check-member-worktree-dialog.cjs` 依赖已被删除的文件，`0fcaf44` 把它们改成显式 SKIP 而不是崩。功能不做，这两条应当删除，不要再留着当"覆盖"。
- `chat-store` 上若还有 `memberBinding*` 一类只服务于这套的字段，属无产出方，应随之清掉（协议字段无产出方就删掉，不留"待接入"）。
- 分支里 `bcad9a3`（滚动锚定交还浏览器）**与成员工作区无关**，是独立的会话滚动修复。已确认 **dev 用了另一套方案**（`anchorRef` 带 `scrollTop` + 退化锚点补偿，注释里写着「按距底距离落位会让视野从第 17 个问题跳到第 13 个」），所以没收编——收编会顶掉 dev 后来的修正。这条留给 #25 自己判断。
- 分支里 `d9e2c7c` 的 `req-worktree-root-custom.md`（789 行 A1~A28）随分支删除。该需求的实现**已在 dev 上**（`implemented/2026-11-23-worktree-root-custom.md` 是它的决策记录），文档正文丢失不影响功能，但若以后要补需求原文需走 reflog。

## 怎么验证

```bash
cd /e/deva
git branch                                    # 不应出现 feat/member-worktree
git grep -n "MemberWorktree" -- apps/desktop/src/renderer   # 只剩 i18n 两处（中英各一）
ls .deva/qa | grep member-worktree            # 应无输出（判据已随本条删除）
```

## 已检查

已检查，`notes/rejected/` 无同主题旧 note；`proposed/` / `implemented/` 中仅
`implemented/2026-11-23-worktree-root-custom.md` 与 `archived/2026-11-23-session-retrospective.md`
提及 worktree，均讲的是 git worktree 并行开发本身（**那是做完了的**，见 #37），与本条的"成员独立工作区"不是同一件事。
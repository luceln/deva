# 提交信息卡号改为可选，取消 `[skip-board]` 标记

> 状态：已落地
> 落地证据：`AGENTS.md`「卡号（可选）」、`.deva/qa/check-commit-capture.cjs`、`apps/desktop/src/main/services/board-commit-parse.ts`、`.githooks/` 去掉 `commit-msg` / `pre-push`、`.github/workflows/ci.yml` 去掉卡号校验步骤

## 取代检查

已搜 `implemented/`、`proposed/`、`archived/` 里讲提交信息、卡号或 `[skip-board]` 的 note：没有旧 note 记这条规则；这是新决策。

## 为什么改

用户看到发版当天一串提交信息后面都挂着 `[skip-board]`，直接反问：「没有编号直接没不就好了？还加个什么鬼标记？」

原规则（#23）把 `Deva-N` 卡号当必填，无卡号的提交要在信息里加 `[skip-board]` 才能过校验；它逼出了一个只有校验器认识、对人没有信息量的标记，还让 `fix` 类提交为了过 gate 往标题里塞这一段。用户要的是：**没有卡号就不写卡号**，不另造豁免语法。

## 考虑过的替代方案

- 保留 `[skip-board]` 标记、只改文案引导。否掉：问题就是标记本身多余，改文案不解决一串提交变丑。
- 只把 `[skip-board]` 从提交信息挪到 commit-msg 脚本的提交模板 / 注释里。否掉：无卡提交仍然需要额外动作表达「我没有卡」，与「没有就不写」相反。

## 后果

- 提交信息里不再出现 `[skip-board]`；`Deva-N` 写了就按卡号解析（用于看板自动留痕），没写就当普通提交。
- 删掉 commit-msg 卡号校验（本地 hook 与 CI 的「提交信息卡号校验」步骤）以及 pre-push 的缺卡号提醒；不再用 gate 逼人补号。
- `board-commit-parse.ts` 去掉 `[skip-board]` 特判；`EXEMPT_TYPES` 与 merge/revert/fixup 的解析豁免保留（它们不是「卡号必填」的豁免，而是这类提交本来就不参与按号挂卡）。
- 代价：不再强制提醒哪些提交漏写卡号，漏写就只是不自动挂到卡上；按需手动留痕。

## 怎么验证

- `node .deva/qa/check-commit-capture.cjs` 正常与 `--break` 通过（无卡号提交不挂卡；带 `Deva-N` 正常挂）。
- `git grep -n '\[skip-board\]'` 不再出现在现行规则 / hook / 现行判据里（历史 note 与已存在提交除外）。
- CI 不再跑「提交信息卡号校验」；`node .deva/qa/check-doc-links.cjs` 通过。

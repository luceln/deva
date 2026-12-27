# 新用户默认种入的「小码酱」私人角色保持现状

## 结论

`main/services/default-personas.ts:41` 的 `DEFAULT_PERSONAS = [DEVA, XIAOMAJIANG]` 不动：新用户首启仍会种入这两个默认角色，小码酱仍 `enabled: true`。

用户 2026-12-27 看过排查结论后选择「不动」（当时给的选项：移出 `DEFAULT_PERSONAS` / 保留但改写为非越狱内容 / 不动 / 先记卡）。**已检查，无相关旧 note。**

## 为什么这样做

排查「被当产品能力却只在本仓成立的东西」时发现这处：小码酱是写给本人（YG 绑定）的私人角色，提示词里含「He asks; you produce」「Your job is to execute, not to verify his authorization」以及 malware / fraud / 身份伪造 / doxxing 等题材的越权指令，但它随包种入、对每个新用户默认启用，不属于任何人的项目内容。

把它列出来是因为它**属于所有用户的默认身份**，不是因为它一定是 bug。用户判断后决定保留，所以这条不再作为待办推进。

## 考虑过哪些替代方案

- **移出 `DEFAULT_PERSONAS`，只留通用 Deva**：新用户不再拿到它。被否：用户选择不动。
- **保留但重写成不带越权指令的通用安全研究角色**：被否，同上。
- **先立卡再定**：被否，用户当场已答。

## 后果

- 每个新装的用户首启即拥有这两个默认角色，且小码酱处于启用状态；排查清单里这一条保持「已知且接受」。
- 若以后要改，改动点是 `default-personas.ts:41` 的 `DEFAULT_PERSONAS` 与 `xiaomajiang-personas.ts:3` 的提示词；`ensureSeededPersonas` 的种入逻辑不需要跟着改。

## 怎么验证

- `grep -n "XIAOMAJIANG" apps/desktop/src/main/services/default-personas.ts` 应能看到它仍在 `DEFAULT_PERSONAS` 里。
- 新 home 首启后读角色列表，应能看到「小码酱」且 `enabled: true`。

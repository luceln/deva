/**
 * 会话内「需求卡」的五种内联形态（**原型**，只服务 dev-mock 预览）。
 *
 * ## 五种形态（B–F）与职责边界
 *
 * · **B 建卡确认卡**（`ReqCreateCard`）：AI 在会话里提议一个**新**需求（从无到有），
 *   确认「创建并认领」后**直接成为正式卡**并认领本会话。
 * · **C 草稿转正卡**（`ReqDraftCard`）：针对**看板上已存在的一张草稿卡**，
 *   确认「确认成立」转正式。
 * · **D 决策候选卡**（`ReqDecisionCard`）：AI 提议一条决策，「驳回 / 确认入库」。
 * · **E 状态回刷通知卡**（`ReqMoveNotice`）：AI 自己换列 / 结项后的事后告知（无语义处置）。
 * · **F 列推进确认卡**（`ReqAdvanceCard`）：推进**跨越质量门**（clarified / planned / building
 *   三处）时才出，要人确认；其余小步 AI 自己走，事后用 E 通知。
 *
 * B 与 C 都「建/转成正式卡」，卡头 `kind` 文案必须一眼分清：
 * B =「建卡确认（AI 提议新需求）」，C =「草稿转正」。见各自 `kind` 词条。
 *
 * ## 为什么在 `features/chat/` 而不是 `redesign/`
 *
 * `features/` 从不 import `redesign/`（本仓依赖方向硬线，见 `features/AGENTS.md`）。
 * 这些卡是**消息流里的块**，由 `features/chat/blocks.tsx` 的 `BlockView` 渲染，所以落在这里。
 * 而 A（顶部需求徽标）是**会话头部入口**，挂在外壳层，所以在 `redesign/RequirementBar.tsx`。
 *
 * ## 为什么内联、不做弹窗
 *
 * 用户原话：「抄定时任务这个方案」。定时任务确认名片（`features/chat/TaskConfirmCard.tsx`）
 * 是内联在消息流里的一张卡：卡头（图标 + 「分类 ·」+ 标题 + 右上动作）+ 键值行 + 底部右对齐按钮组，
 * 点确认才生效。会话内需求卡全部照这套骨架与类名层级做，**不是**弹窗。
 * 现有 `DraftConfirmDialog.tsx` 是弹窗形态，本次保留不动（用户要求「先保留原文件别删」）。
 *
 * ## 复用了什么
 *
 * 类名一律沿用 `.autotaskcard*` 骨架（`styles/app.css:5632` 起）：`.autotaskcard` 的 accent 描边、
 * `--card` 的无内边距卡壳、`__chead` / `__kind` / `__ctitle` / `__headacts` / `__rows` / `__k` / `__v` /
 * `__cfoot` 全部直接复用 —— 不另造一套平行样式，五张卡与定时任务名片看起来是同一族。
 * 只补少量**本文件专属**的类（见同目录 `req-card.css`）。
 *
 * ## 当前边界（M2 已接后端）
 *
 * 四个有按钮的卡（B/C/D/F）的处置**真的调后端**：`useChatActions().resolveReq(block.id, decision)` →
 * `window.deva.chat.resolveReq` → `chat:resolve-req`（逻辑在 `main/services/req-resolve.ts`）。
 *
 * 三条规矩：
 *  1. **成功才转终态，并用回执里的 `status`**（不在渲染层自己映射字面量，两端各写一份迟早对不上）；
 *  2. **失败保持待确认可重试**（`locked` / `write-failed` 是临时性的），按 `error` 给**具体**原因，
 *     绝不一律「操作失败」；
 *  3. **`stale` 绝不显示成成功**：后端一笔都没写，界面必须说「已过期 / 没推进，请重新看」。
 *
 * 数据形状见 `shared/chat-protocol.ts` 的 `DisplayBlock`（`reqcard` / `reqdraft` /
 * `reqdecision` / `reqmove` / `reqadvance`，经 `store/chat.tsx` 的 `ChatBlock` 转出）。
 */

/*
 * 实现按卡拆到同目录下的文件（每张卡一个，只搬家、不改行为）：
 *
 *   req-cards-shared.tsx  多卡共用的小件（占位替换 / 失败文案查表 / B、C 终态卡头与元信息行）
 *   ReqCreateCard.tsx     B. 建卡确认卡
 *   ReqDraftCard.tsx      C. 草稿转正确认卡
 *   ReqDecisionCard.tsx   D. 决策候选确认卡
 *   ReqMoveNotice.tsx     E. 状态回刷通知卡
 *   ReqAdvanceCard.tsx    F. 列推进确认卡
 *   ReqCloseoutCard.tsx   G. 结项提议卡
 *   ReqKnowledgeCard.tsx  H. 知识入库提议卡（#106）
 *   ReqResearchCard.tsx   I. 联网调研确认卡（#106）
 *
 * 样式表仍在这一处 import（拆分前也是单点）：调用方一律经本文件取卡，css 随入口进图。
 *
 * 本文件只保留公开入口：调用方仍从 `./RequirementCards` 取（`blocks.tsx` 取各张卡、
 * `DecisionBatchCard.tsx` 取 `reqErrorKey`），导出名与签名一字未改。
 */
import './req-card.css'

export { reqErrorKey } from './req-cards-shared'
export { ReqCreateCard } from './ReqCreateCard'
export { ReqDraftCard } from './ReqDraftCard'
export { ReqDecisionCard } from './ReqDecisionCard'
export { ReqMoveNotice } from './ReqMoveNotice'
export { ReqAdvanceCard } from './ReqAdvanceCard'
export { ReqCloseoutCard } from './ReqCloseoutCard'
export { ReqKnowledgeCard } from './ReqKnowledgeCard'
export { ReqResearchCard } from './ReqResearchCard'

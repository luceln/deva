/**
 * Agent 循环的刹车阈值（主进程判定，渲染层显示提示文案时引用同一数值）。
 */

/**
 * 定时任务单次运行的步数上限（一步 = 一次模型请求及其工具调用）。只管定时任务：它无人值守，上下文又会
 * 自动压缩、永远不会满，模型一旦兜圈子就会一直跑下去。普通对话与子智能体运行时用户在场，不设上限。
 * 到达上限后不再执行工具，另给模型一次收尾请求让它总结（见 agent-loop.ts runAgentLoop），本次运行记为失败。
 */
export const TASK_MAX_STEPS = 100

/**
 * 原地打转：同一工具、同样参数、同样结果连续出现的次数（普通对话、子智能体、定时任务都适用）。
 * 只看参数不够——截图等页面加载、轮询构建状态这类调用参数相同而结果在变，是正常的；三者都相同才是没有进展。
 * 到 REPEAT_WARN 次起在工具结果后附一句提醒；到 REPEAT_STOP 次停止调用工具，收尾方式同步数上限。
 */
export const REPEAT_WARN = 3
export const REPEAT_STOP = 5

/**
 * 返工升档阈值：同一问题被用户第二次反馈「还是有 / 还没消掉」这类否定式反馈 → `knowledge_brief` 自动升档 2
 * （跑联网调研）。**与上面的 `REPEAT_WARN` 无关**：那个管 Agent 循环的原地打转提醒（3 次），改这里不要动它。
 * 来源：用户 2026-12-31 拍板「我感觉第二次出现了，可以去让他调研方案」——阈值从 3 改成 2。
 * 消费方：`main/services/research-brief.ts` 的 `classifyBriefTier`（`repeatCount >= REWORK_RESEARCH_AT → 档 2`）、
 * `main/services/rework-signal.ts`（本会话自动计数的升档依据）。
 */
export const REWORK_RESEARCH_AT = 2

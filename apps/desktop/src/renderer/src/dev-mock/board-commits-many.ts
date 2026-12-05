/**
 * 挂 20 个提交的卡（W1 边界「多」）的提交数据。
 *
 * 为什么单独一组：提交区在卡详情页里，20 条是「长列表要不要滚动 / 分组窄不窄」的验证形态。
 * 与 `COMMIT_DEMO` 分开，是因为那是「四种 source 覆盖」的样板，语义不同。
 *
 * 造法：`sha` 用确定性的假值（`20c0de` 前缀 + 序号），提交信息写成一条真实需求的分解步骤——
 * 不写「提交 1 / 提交 2」，否则列表看起来像占位符，验不出真实分组的观感。
 * 分三个包（`renderer` / `main` / `shared`）+ 一条无包，照真实需求常被拆成多包的样子。
 * **不给 diff**：这一组只验列表长度与分组，点进去看 diff 用 `COMMIT_DEMO` 那四条。
 */
import type { BoardCommitRef } from '../redesign/board-api'

const D = 86400000
const NOW = Date.now()

/** 一条真需求的 20 次提交（「看板按需加载」那个草稿议题的落地过程）。 */
const STEPS: Array<{ msg: string; pkg?: string; add: number; del: number }> = [
  { msg: '加 board 分页协议字段', pkg: 'shared', add: 42, del: 1 },
  { msg: '主进程实现分页读取', pkg: 'main', add: 118, del: 6 },
  { msg: '分页游标的编解码', pkg: 'shared', add: 26, del: 0 },
  { msg: '修游标在空列表时越界', pkg: 'main', add: 12, del: 4 },
  { msg: 'preload 暴露分页通道', pkg: 'preload', add: 18, del: 2 },
  { msg: '看板列表接上按需加载', pkg: 'renderer', add: 96, del: 22 },
  { msg: '滚动到底再拉下一批', pkg: 'renderer', add: 58, del: 3 },
  { msg: '加载中的占位骨架', pkg: 'renderer', add: 34, del: 0 },
  { msg: '修重复请求', pkg: 'renderer', add: 9, del: 7 },
  { msg: '把每列的分页独立开', pkg: 'renderer', add: 71, del: 18 },
  { msg: '列计数改用总数而非已加载数', pkg: 'renderer', add: 15, del: 6 },
  { msg: '筛选变化时重置游标', pkg: 'renderer', add: 22, del: 4 },
  { msg: '兜底：接口不支持分页时全量拉', pkg: 'renderer', add: 27, del: 1 },
  { msg: '补日志', add: 6, del: 0 },
  { msg: '修窄窗口下骨架撑高', pkg: 'renderer', add: 11, del: 3 },
  { msg: '主进程补缓存', pkg: 'main', add: 47, del: 9 },
  { msg: '缓存失效条件写错', pkg: 'main', add: 8, del: 8 },
  { msg: '分页接口加限流', pkg: 'main', add: 19, del: 2 },
  { msg: '文档补分页口径', pkg: 'docs', add: 63, del: 0 },
  { msg: '收尾：删掉临时开关', pkg: 'renderer', add: 2, del: 31 }
]

export const COMMIT_MANY: BoardCommitRef[] = STEPS.map((s, i) => ({
  /* 40 位十六进制：`20c0de` 前缀 + 序号，后 34 位用序号循环填充，看着像真 sha、又不与真仓库冲突。
     **不能重复拼 `padStart(2)` 的结果**——上一版写成 `String(i+1).padStart(2,'0').repeat(1)` 再拼
     `padStart(34)`，前缀被吃进分组名里（实测分组显示成 `docs20c0de`），是拼串顺序错了。 */
  sha: `20c0de${String(i + 1).padStart(2, '0')}${'0123456789abcdef'.repeat(3).slice(0, 32)}`,
  message: s.msg,
  author: i % 5 === 0 ? '界面' : i % 7 === 0 ? '后端' : 'Deva',
  at: NOW - D * (20 - i),
  ...(s.pkg ? { package: s.pkg } : {}),
  source: (i % 4 === 0 ? 'gitlog' : i % 3 === 0 ? 'manual' : 'agent') as 'gitlog' | 'manual' | 'agent',
  additions: s.add,
  deletions: s.del
}))
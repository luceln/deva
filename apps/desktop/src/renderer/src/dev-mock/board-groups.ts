/* ══════════════ 关联需求弹层（按归类分组）的演示数据 ══════════════ */

/**
 * 会话头部「关联需求」弹层改成两层（归类 → 工作项）后，预览里要**有东西可分组**，
 * 于是单独造这一批：10 个归类、每个 2～12 张工作项、合计 59 张（另加 #107 下 8 张在办判定样本），
 * 外加 1 张不属于任何归类的卡。
 *
 * ## 为什么单开一个文件，不并进 `board-data.ts`
 *
 * 那份已经 2000 多行且每条都对应一个别的界面状态；这一批是「分组视图」专用，混进去会让人
 * 改一个抽屉的造数时要在别的功能的注释里翻。数据形状与那份完全同构（同一套字段、同一个 `T0`/`N`）。
 *
 * ## 造数要覆盖的形态（改数时别破坏这几条）
 *
 * - **10 个归类**：组头一屏放得下（弹层上限 480px，组头 38px 左右），「全部折叠」态才看得出密度。
 * - **当前组 12 张**：`#101` 给满 12 张，列铺满四个 + 2 张已结项（结项卡只给归类进度 / 看板用）——
 *   展开它才能同时验「分节小标题」「组内自身滚动」「组头吸顶」。
 * - **列要混**：只有「实现中」的组（#102）与只有「待澄清」的组（#107，原有子卡）各留一个，
 *   验「组头最紧急列」与「单分节也不该只剩一行灰条」——组头有在办时显「在办 k」，
 *   没在办的组（#108–#110）才回落显最紧急列。
 * - **已结项**：每个组都留 1～2 张 `closedAt` 的（归类进度、看板视图要用），但**会话弹层不再
 *   展示也不计数已结项卡**（结项后就不用会话管了）——`sess_preview_1` 的 `card_cat_101_i11`
 *   （#121）就是用来证明它被过滤掉的：弹层里没有这一行、没有「已结项」分节、总数也不算它。
 * - **不属于任何归类**：`card_free_1` 一张，`parentId` 空、由 `sess_preview_2` 认领 ——
 *   它是「单独置顶行」那支的演示数据，删了那一支就没法验。
 * - **认领收窄（2026-12-18 会话多卡并行）**：以前 59 张全挂 `sess_preview_1`，在办一算 20 多张、
 *   10 个组全展开，验不出「在办是集合、焦点仍单张」的目标形态。现在 `sess_preview_1` 只认
 *   **4 张**（3 张在办 `card_cat_101_i2` / `card_cat_102_i1` + `board-data.ts` 里的 `card_req_scope`，
 *   加 1 张非在办 `card_cat_101_i10` clarify、1 张结项 `card_cat_101_i11`；再加来源会话草稿 #26
 *   → 弹层「在办 3 / 共 5」，结项那张不计入；默认只展开含在办卡的 #101 与 #102）；其余 54 张改挂
 *   `sess_preview_2`（「新工作区选择器的起点」），打开那个会话仍能验 10 个归类的大组密度。
 *   `card_free_1` 也归 `sess_preview_2`，这样 `sess_preview_1` 里「不属于任何归类」组只剩 #26、
 *   没有在办卡 → **默认折叠**（正是要验的「最上但折叠」）。
 * - **#98 在办口径（看留痕）**：归类 `#107` 下另挂 8 张判定样本（`card_ipfx_1..8`，认领给
 *   `sess_preview_2`）：草稿 / 已取消列 / 已搁置 / childState done / childState dropped
 *   都不算在办；只有评论、决策、功能点留痕而不在实现中的三张算在办。
 */

import type { BoardAcceptanceCriterion } from '../../../shared/board-protocol'
import { criterionTextHash } from '../../../shared/board-gates'

/** 造数用的时间基准与 `board-data.ts` 同一套（那里是模块私有常量，这里不跨文件引）。 */
const T0 = 1794000000000
const H = 3600000
const D = 86400000
const NOW = Date.now()

const USER = { id: 'user', name: '本机用户' }
const DEVA = { id: 'general', name: 'Deva' }

/** 认领关系：弹层与认领胶囊都看这一份，名字要与 `data.ts` 里的会话标题一致。 */
const CLAIM_1 = [{ sessionId: 'sess_preview_1', name: '把导入失败文案统一口径', lastActiveAt: NOW - H * 2 }]
const CLAIM_2 = [{ sessionId: 'sess_preview_2', name: '新工作区选择器的起点', lastActiveAt: NOW - H * 2 }]

/**
 * 只由 `sess_preview_1` 认领的工作项（其余全归 `sess_preview_2`，理由见文件头「认领收窄」）。
 *
 * 4 张都在 `#101` / `#102` 两个组里：`#101` 有 2 张在办（`i2` + `board-data.ts` 的 #92）、
 * 1 张待澄清（`i10`）、1 张已结项（`i11`，弹层不展示也不计数，用来验「已结项被过滤」）；
 * `#102` 有 1 张在办（`i1`）。
 */
const SESS1_IDS = new Set(['card_cat_101_i2', 'card_cat_101_i10', 'card_cat_101_i11', 'card_cat_102_i1'])

type Col = 'building' | 'planned' | 'clarified' | 'clarify' | 'cancel'

/** 工作项状态跟着列走：只有结项才算 `done`，其余按「在推进 / 还没开始」两档。 */
function stateOf(col: Col): 'doing' | 'pending' {
  return col === 'building' || col === 'planned' ? 'doing' : 'pending'
}

interface ItemSeed {
  title: string
  col: Col
  /** 结项只写 `closedAt`、列不动（与主进程一致），所以结项的卡仍写它原来那一列。 */
  closed?: boolean
  /** 验收标准（#100；#235 起 `{ id, text, verify?, retired? }`）：有就带上；没写就是老卡形态（详情不渲染验收标准区块）。 */
  acc?: BoardAcceptanceCriterion[]
}

interface CatSeed {
  seq: number
  title: string
  items: ItemSeed[]
}

/** 归类的 `column` 取它下面最紧急的那张（组头「最紧急列」与它在看板上的位置要说得通）。 */
const CATS: CatSeed[] = [
  {
    seq: 101,
    title: '界面外壳与布局',
    items: [
      { title: '会话头部胶囊在窄窗下换行', col: 'building' },
      {
        title: '详情页页签吸顶后阴影过重',
        col: 'building',
        acc: [
          { id: 'AC-1', text: '页签吸顶后下沿只有一条 1px 边框，不出现投影' },
          {
            id: 'AC-2',
            text: '滚动时页签栏不随内容上下跳',
            verify: [{ kind: 'command', command: 'npm test -- board-tabs.test.ts' }],
            /* 待复核样例（#235 复核）：`reviewedTextHash` 是上一版文字的哈希（「不随内容上下跳动」），
               与当前文字对不上 → 界面标「待复核」，直到复核（`board_update` 传 `reviewed: true`）。 */
            reviewedTextHash: criterionTextHash('滚动时页签栏不随内容上下跳动')
          }
        ]
      },
      { title: '左栏归类计数与实际卡数对不上', col: 'building' },
      { title: '编辑态下回车会误触发保存', col: 'building' },
      {
        title: '空态插图与文案的垂直对齐',
        col: 'planned',
        acc: [
          /* 已复核样例（#235）：`reviewedTextHash` 就是当前文字的哈希 → 不标「待复核」。 */
          { id: 'AC-1', text: '插图与文案在同一列内居中', reviewedTextHash: criterionTextHash('插图与文案在同一列内居中') },
          {
            id: 'AC-2',
            text: '窄窗下插图不挤压文案',
            verify: [{ kind: 'manual', note: '把窗口拉到 600 宽看一眼插图与文案是否挤在一起' }]
          }
        ]
      },
      {
        title: '侧栏折叠动画最后两帧抖动',
        col: 'planned',
        /* 长条目：验验收标准的长文本在详情里换行、不把阅读轨道撑出横向滚动；AC-3 是 retired 样例；
           AC-2 带对不上的 `reviewedTextHash`，验「待复核」徽标跟在超长文字末尾也不撑出横向溢出。 */
        acc: [
          { id: 'AC-1', text: '折叠动画全程 180ms，最后一帧停在最终宽度上不抖动' },
          {
            id: 'AC-2',
            text: '把窗口拉到最窄（约 900px）时，这条很长的验收标准仍然完整折行显示，不出横向滚动条，也不截断成省略号，因为验收标准读不全等于没写',
            reviewedTextHash: criterionTextHash('把窗口拉到最窄时这条很长的验收标准仍然完整折行显示')
          },
          { id: 'AC-3', text: '折叠时的内存占用不随展开次数增长', retired: true }
        ]
      },
      { title: '设置面板的分组间距不统一', col: 'planned' },
      { title: '主题切换时的过渡时长', col: 'clarified' },
      { title: '图标尺寸统一到 15/16 两档', col: 'clarified' },
      { title: '长标题省略后的悬停浮层', col: 'clarify' },
      { title: '顶栏胶囊行尾按钮常驻', col: 'building', closed: true },
      { title: '模型总览下拉底边看不清', col: 'building', closed: true }
    ]
  },
  {
    seq: 102,
    title: '看板工作流与门禁',
    items: [
      { title: '草稿卡被推进列时要给出拒绝理由', col: 'building' },
      {
        title: '证据门拦下时提示缺哪一条',
        col: 'building',
        acc: [
          { id: 'AC-1', text: '缺哪条证据就报哪条，不出现「推进失败」这种没信息量的提示' },
          { id: 'AC-2', text: '提示里带上证据条数与样例 id' },
          { id: 'AC-3', text: '通过时也给出已有证据条数' }
        ]
      },
      { title: '结项后重新打开回到原列', col: 'building' },
      { title: '列宽拖动的吸附手感', col: 'building' },
      { title: '批量移动卡片的二次确认', col: 'building' },
      { title: '卡片认领冲突的提示', col: 'building' },
      { title: '归档视图两个页签的切换记忆', col: 'building', closed: true },
      { title: '评论分三列时的默认展开', col: 'building', closed: true },
      { title: '左栏归档入口贴底', col: 'building', closed: true }
    ]
  },
  {
    seq: 103,
    title: '模型与供应商',
    items: [
      { title: '模型胶囊失效标红与替换对话框', col: 'building' },
      { title: '供应商密钥读不出时要说明原因', col: 'building' },
      { title: '模型总览空态缺一句引导', col: 'planned' },
      { title: '自定义供应商的 baseURL 校验', col: 'planned' },
      { title: '超时上限在同一处配置', col: 'planned' },
      { title: '切换模型时保留会话上下文', col: 'clarified' },
      { title: '本地 Ollama 允许无密钥', col: 'clarify' },
      { title: '模型列表的搜索框', col: 'planned', closed: true }
    ]
  },
  {
    seq: 104,
    title: '会话与消息',
    items: [
      { title: '滚动跟随时不要抢用户的手动位置', col: 'building' },
      { title: '停止生成后思考块要收起来', col: 'building' },
      { title: '消息里的代码块横向滚动条', col: 'planned' },
      { title: '会话列表按需加载', col: 'planned', closed: true },
      { title: '重命名会话后标题不刷新', col: 'clarified' },
      { title: '粘贴长文时的截断提示', col: 'clarify' },
      { title: '会话头部的定时任务胶囊', col: 'building', closed: true }
    ]
  },
  {
    seq: 105,
    title: '工具与技能',
    items: [
      { title: '工具名未映射时原样露出', col: 'building' },
      { title: '工具调用失败要能重试一次', col: 'planned' },
      { title: '技能清单更新的提示', col: 'planned' },
      { title: '子智能体结论的转述格式', col: 'clarified' },
      { title: 'MCP 服务断线后的重连', col: 'clarify' },
      { title: '工具结果过长的折行', col: 'planned', closed: true }
    ]
  },
  {
    seq: 106,
    title: '任务与通知',
    items: [
      { title: '回复完成的通知在后台才弹', col: 'building' },
      { title: '点击通知跳到对应会话', col: 'building' },
      { title: '定时任务错过后补跑一次', col: 'planned' },
      { title: '任务列表的空态文案', col: 'clarified' },
      { title: '通知静音时长的设置', col: 'building', closed: true }
    ]
  },
  {
    seq: 107,
    title: '导入导出与备份',
    items: [
      { title: '导入失败时按原因分组', col: 'clarify' },
      { title: '备份包缺文件时要列清单', col: 'clarify' },
      { title: '导出对话为 Markdown', col: 'clarify', closed: true },
      { title: '密钥库损坏时改名重试', col: 'clarify', closed: true }
    ]
  },
  {
    seq: 108,
    title: '手机与远程',
    items: [
      { title: '换地址后二维码要重新取', col: 'planned' },
      { title: '手机端不回显思考过程', col: 'planned' },
      { title: '远程设备列表的在线态', col: 'planned', closed: true }
    ]
  },
  {
    seq: 109,
    title: '浏览器面板',
    items: [
      { title: '面板收起后页面仍在后台跑', col: 'planned' },
      { title: '地址栏的回退与刷新按钮', col: 'planned' },
      { title: '截图贴回会话的尺寸上限', col: 'clarified' }
    ]
  },
  {
    seq: 110,
    title: '内置终端',
    items: [
      { title: '终端里粘贴多行要二次确认', col: 'clarified' },
      { title: '窗口缩放后重新计算列数', col: 'clarified', closed: true }
    ]
  }
]

/** 工作项卡号：从 111 起顺排，一看就知道是这一批造的数（与既有 #7～#95 不撞）。 */
let nextSeq = 111

const GROUP_CARDS: BoardCardLike[] = []

interface BoardCardLike {
  id: string
  seq: number
  title: string
  kind: 'req'
  cardType: 'item' | 'category'
  column: Col
  draft: boolean
  dragged: boolean
  createdAt: number
  updatedAt: number
  enteredColumnAt: number
  comments: unknown[]
  creator: { id: string; name: string }
  claims?: { sessionId: string; name: string; lastActiveAt: number }[]
  parentId?: string
  childOrder?: number
  childState?: 'doing' | 'pending' | 'done' | 'dropped'
  closedAt?: number
  /** 搁置标记（`#98` 在办口径：搁置不算在办）。 */
  shelvedAt?: number
  /** 下面几项是「留痕」判定要看的数组（`#98`：任一非空即在办），样本卡直接构造字段。 */
  decisions?: unknown[]
  milestones?: unknown[]
  commits?: unknown[]
  verifications?: unknown[]
  features?: unknown[]
  /** 验收标准（#100；#235 起 `{ id, text, verify?, retired? }`）：只有部分卡带，用来对照「有验收标准」与「老卡没有」两种详情。 */
  acceptance?: BoardAcceptanceCriterion[]
}

for (const cat of CATS) {
  const catId = `card_cat_${cat.seq}`
  const urgent = cat.items.find((it) => !it.closed && it.col === 'building') ?? cat.items[0]
  GROUP_CARDS.push({
    id: catId,
    seq: cat.seq,
    title: cat.title,
    kind: 'req',
    cardType: 'category',
    column: urgent.col,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 40,
    updatedAt: NOW - H * 3,
    enteredColumnAt: NOW - D * 9,
    comments: [],
    creator: USER
  })
  cat.items.forEach((it, i) => {
    const closed = it.closed === true
    const id = `${catId}_i${i + 1}`
    GROUP_CARDS.push({
      id,
      seq: nextSeq++,
      title: it.title,
      kind: 'req',
      cardType: 'item',
      column: it.col,
      draft: false,
      dragged: false,
      createdAt: T0 - D * (30 - i),
      updatedAt: NOW - H * (i + 1),
      enteredColumnAt: NOW - D * (12 - i),
      comments: [],
      creator: DEVA,
      claims: SESS1_IDS.has(id) ? CLAIM_1 : CLAIM_2,
      parentId: catId,
      childOrder: i + 1,
      childState: closed ? 'done' : stateOf(it.col),
      ...(it.acc ? { acceptance: it.acc } : {}),
      ...(closed ? { closedAt: NOW - D * 2 } : {})
    })
  })
}

/* ── 不属于任何归类的一张 ──
   弹层要验「单独置顶行」那一支：没有任何归类的关联需求。认领给 sess_preview_2，
   否则根本进不了 `mine`；不给 sess_preview_1 是为了那一组**没有在办卡**、默认折叠。 */
GROUP_CARDS.push({
  id: 'card_free_1',
  seq: nextSeq++,
  title: '临时插进来的一个 bug：详情页返回后滚动位置丢失',
  kind: 'req',
  cardType: 'item',
  column: 'building',
  draft: false,
  dragged: false,
  createdAt: T0 - D * 3,
  updatedAt: NOW - H * 1,
  enteredColumnAt: NOW - D * 2,
  comments: [],
  creator: USER,
  claims: CLAIM_2,
  acceptance: [
    { id: 'AC-1', text: '返回详情后滚动位置恢复到离开前那一行' },
    { id: 'AC-2', text: '滚动位置对不上时退回顶部，不报错' }
  ]
})

/* ── #98 在办口径（看留痕）的判定样本：挂归类 #107，认领给 sess_preview_2 ──
   在办 = 正式卡 + 未结项 + 不在 cancel 列 + 未搁置 + childState 不是 done/dropped
         +（列在 building 或 任一留痕非空：decisions / milestones / commits / verifications / comments / features）。
   这里把边界摆齐：
   - 前 5 张都在 building（各自带着「已开始办理」的样子），但分别只被一个条件刷掉：
     草稿 / 已取消列（且带评论，验 cancel 优先于留痕）/ 已搁置 / childState done / childState dropped；
   - 后 3 张不在实现中列，只有一种留痕（评论 / 决策 / 功能点），按新口径都算在办。
   `features` 有工具面（`board_feature`，见 #116），样本里直接构造字段即可。 */
interface InProgressFixture {
  title: string
  column: Col
  draft?: boolean
  shelved?: boolean
  childState: 'doing' | 'pending' | 'done' | 'dropped'
  comments?: number
  decisions?: boolean
  features?: boolean
}

const IN_PROGRESS_FIXTURES: InProgressFixture[] = [
  { title: '草稿卡停在实现中：不算在办', column: 'building', draft: true, childState: 'pending' },
  { title: '已取消列（带评论）：不算在办', column: 'cancel', childState: 'pending', comments: 1 },
  { title: '已搁置：停在实现中也不算在办', column: 'building', shelved: true, childState: 'doing' },
  { title: '工作项已完成：停在实现中也不算在办', column: 'building', childState: 'done' },
  { title: '工作项已取消（dropped）：不算在办', column: 'building', childState: 'dropped' },
  { title: '只有评论留痕、停在方案确认：算在办', column: 'planned', childState: 'doing', comments: 2 },
  { title: '只有决策留痕、停在待澄清：算在办', column: 'clarify', childState: 'pending', decisions: true },
  { title: '只有功能点留痕、停在澄清确认：算在办', column: 'clarified', childState: 'pending', features: true }
]

IN_PROGRESS_FIXTURES.forEach((f, i) => {
  const n = i + 1
  GROUP_CARDS.push({
    id: `card_ipfx_${n}`,
    seq: nextSeq++,
    title: f.title,
    kind: 'req',
    cardType: 'item',
    column: f.column,
    draft: f.draft === true,
    dragged: false,
    createdAt: T0 - D * (20 - i),
    updatedAt: NOW - H * (i + 1),
    enteredColumnAt: NOW - D * (8 - i),
    comments: Array.from({ length: f.comments ?? 0 }, (_, j) => ({
      id: `cm_ipfx_${n}_${j + 1}`,
      authorId: 'user',
      authorName: '本机用户',
      createdAt: NOW - H * (i + 1),
      body: `在办口径的留痕样本：评论 ${j + 1}`,
      resolved: false
    })),
    ...(f.decisions
      ? {
          decisions: [
            {
              id: `dc_ipfx_${n}_1`,
              conclusion: '在办口径要看留痕，不必等列推到实现中',
              reason: 'AI 开始调研并写下决策，就已经在办了',
              scope: 'redesign/RequirementBar.tsx',
              stage: 'detail',
              status: 'confirmed',
              createdAt: NOW - H * (i + 1)
            }
          ]
        }
      : {}),
    ...(f.features
      ? { features: [{ id: `fp_ipfx_${n}_1`, text: '在办口径的功能点样本', status: 'todo' }] }
      : {}),
    creator: DEVA,
    claims: CLAIM_2,
    parentId: 'card_cat_107',
    childOrder: 100 + i,
    childState: f.childState,
    ...(f.shelved ? { shelvedAt: NOW - D * 1 } : {})
  })
})

/** 这一批的全部卡（归类 + 工作项 + 那张不属于任何归类的）。 */
export const BOARD_GROUP_CARDS = GROUP_CARDS

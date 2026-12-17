/*
 * 造真机数据：一张归类带 4 张工作项（编号不同、标题有长有短），用来验「归类详情工作项列表每行显示 #seq」。
 *
 * 用法：
 *   node .deva/qa/_seed-board-kids.cjs            造数据
 *   node .deva/qa/_seed-board-kids.cjs --cleanup  删掉造出来的卡
 *
 * 只碰 dev 数据目录的 `board.json`（`DEVA_HOME` 指哪写哪，缺省 `C:/Users/lucel/.deva-plus-dev`），
 * 绝不碰用户安装版的 `.deva-plus`。
 * **先停 dev 实例再跑**（主进程把 board.json 读进内存，活着时改盘会被覆盖）。
 */
const fs = require('fs')
const path = require('path')

const FILE = path.join(process.env.DEVA_HOME?.trim() || 'C:/Users/lucel/.deva-plus-dev', 'board.json')
const PREFIX = 'QA-KIDS'
const cleanup = process.argv.includes('--cleanup')

const j = JSON.parse(fs.readFileSync(FILE, 'utf8'))
/* 先清掉上一轮的，保证可重跑。 */
const before = j.cards.length
j.cards = j.cards.filter((c) => !(c.title || '').startsWith(PREFIX))
if (j.cards.length !== before) console.log(`清掉上一轮 ${before - j.cards.length} 张`)

if (cleanup) {
  fs.writeFileSync(FILE, JSON.stringify(j, null, 2))
  console.log('已清理', PREFIX)
  process.exit(0)
}

const now = Date.now()
const seq0 = j.lastSeq + 1
const parentId = `qa-kids-parent-${now}`
const parent = {
  id: parentId,
  seq: seq0,
  title: `${PREFIX} 归类: 决策聚合卡分组 + 溢出 + 收起 + 全部否决`,
  kind: 'req',
  column: 'building',
  projectId: 'default',
  draft: false,
  dragged: false,
  createdAt: now,
  updatedAt: now,
  enteredColumnAt: now,
  comments: [],
  decisions: [],
  commits: [],
  claims: []
}
const KIDS = [
  '允许换行，不做单行省略：用户要能看清是哪张卡（超长标题压力测试，验证窄窗下不换行错位）',
  '短标题',
  '组间按各组第一条出现顺序排',
  '全部否决作用于所有条目、不看勾选（中长标题，带括号与顿号，验证 #seq 与状态词不挤）'
]
const kids = KIDS.map((title, i) => ({
  id: `qa-kids-${now}-${i}`,
  seq: seq0 + 1 + i,
  title: `${PREFIX} ${title}`,
  kind: 'req',
  column: 'building',
  projectId: 'default',
  draft: false,
  dragged: false,
  createdAt: now,
  updatedAt: now,
  enteredColumnAt: now,
  parentId,
  childState: ['pending', 'doing', 'done', 'dropped'][i],
  comments: [],
  decisions: [],
  commits: [],
  claims: []
}))

j.cards.push(parent, ...kids)
j.lastSeq = seq0 + kids.length
fs.writeFileSync(FILE, JSON.stringify(j, null, 2))
console.log(`已写入归类 #${parent.seq}（id=${parentId}）+ ${kids.length} 张工作项：#${kids.map((k) => k.seq).join(' #')}`)

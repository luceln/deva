/*
 * 造真机数据：往 dev 数据目录的一个会话里写 17 条 pending 决策候选（5 张卡），
 * 外加一张只有 1 条的卡（不该聚合）。
 *
 * 写法照 `chat-display.ts` 的重建口径：`tool_use` 入参 + `reqproposals` 边车 seed，
 * 两处同源（种子优先、入参回落）。
 *
 * 用法：
 *   node .deva/qa/_seed-reqbatch.cjs            造数据并打印会话 id
 *   node .deva/qa/_seed-reqbatch.cjs --cleanup  删掉造出来的会话
 *
 * 只碰 `C:/Users/lucel/.deva-plus-dev`（dev 数据目录），绝不碰用户安装版的 `.deva-plus`。
 */
const fs = require('fs')
const path = require('path')

const DIR = 'C:/Users/lucel/.deva-plus-dev/data/chats'
const SID = 'qa-reqbatch-ovf'
const FILE = path.join(DIR, `${SID}.json`)
const INDEX = path.join(DIR, '_index.json')

const CARDS = [
  { seq: 18, title: '合并判断卡 W4: 只在 worktree→dev 触发 + UI 修（按钮/顺序/只读兜底/回滚路径/失败提示）', n: 5 },
  { seq: 21, title: '决策候选批量确认聚合卡（#28）: 一键勾选 + 逐条串行确认 + 失败逐条报 + 全部否决 + 默认收起', n: 4 },
  { seq: 17, title: '看板列滚动条改成浮层（不挤压卡宽 / 双击复位 / 拖拽同步 / 窄面板自动换行）', n: 3 },
  { seq: 15, title: '会话缩略条: 展开居中当前轮 + hover 派 mouseover 才触发（mouseenter 不生效）', n: 3 },
  { seq: 1, title: '工作区根目录设置: preload 叫 setRoot + 独立模块 + insideRoot 三态判断', n: 2 }
]
const CONCLUSIONS = [
  ['允许换行，不做单行省略：用户要能看清是哪张卡', 'scope', '省略号会把「只在 worktree→dev 触发」这类关键区别吃掉'],
  ['加 min-width: 0，flex 子项默认 min-width: auto 是溢出的经典成因', 'detail', ''],
  ['左右内边距对齐卡头卡尾的 12px，不另搞一套数值', 'semantic', '用户明确说过「对齐其他页面的卡片间距，不要另搞一套」'],
  ['短标题', 'scope', '短标题也要能过'],
  ['失败态那条的结论退成弱色，原因单独一行', 'detail', '逐条报结果，不合并成一句'],
  ['聚合单位从整个会话收到一张看板卡', 'scope', '不同看板混一起用户不知道是哪张卡的决策'],
  ['组内 2 条及以上才聚合，1 条由停靠区单卡显示', 'detail', '一条没有批量的必要'],
  ['组间按各组第一条出现顺序排', 'semantic', '按 seq 排会让往上翻对不上号'],
  ['全部否决作用于所有条目、不看勾选', 'scope', '想整批否决不该被迫先勾一遍']
]

function build() {
  const messages = []
  const reqproposals = {}
  let i = 0
  for (const c of CARDS) {
    const blocks = [{ type: 'text', text: `给 #${c.seq} 这张卡提了 ${c.n} 条决策候选。` }]
    for (let k = 0; k < c.n; k++) {
      const [conclusion, stage, reason] = CONCLUSIONS[i % CONCLUSIONS.length]
      const id = `call_seed_${i}`
      blocks.push({
        type: 'tool_use',
        id,
        name: 'board_propose_decision',
        input: { conclusion, stage, reason }
      })
      reqproposals[id] = {
        status: 'pending',
        seed: {
          kind: 'reqdecision',
          cardId: `seed-card-${c.seq}`,
          seq: c.seq,
          title: c.title,
          cardTitle: c.title,
          conclusion,
          reason,
          stage
        }
      }
      i++
    }
    messages.push({ role: 'assistant', content: blocks })
  }
  /* 一张只有 1 条的卡：不该聚合，由停靠区渲染成普通决策卡（原位隐藏）。 */
  const soloId = 'call_seed_solo'
  messages.push({
    role: 'assistant',
    content: [
      { type: 'text', text: '这张卡只提了 1 条。' },
      { type: 'tool_use', id: soloId, name: 'board_propose_decision', input: { conclusion: '这条只有一条，由停靠区单卡显示', stage: 'scope', reason: '一条没有批量的必要' } }
    ]
  })
  reqproposals[soloId] = {
    status: 'pending',
    seed: {
      kind: 'reqdecision',
      cardId: 'seed-card-33',
      seq: 33,
      title: '单条卡: 不该进聚合卡',
      cardTitle: '单条卡: 不该进聚合卡',
      conclusion: '这条只有一条，由停靠区单卡显示',
      reason: '一条没有批量的必要',
      stage: 'scope'
    }
  }
  /*
   * 卡改名：#16 这张卡先以「待定」提了 1 条，改名成具体标题后又提了 2 条。
   * 三条同 `cardId`（`seed-card-16`）→ 必须归成**一张**聚合卡、卡头显示新标题；
   * 若按 `seq + cardTitle` 认卡，旧标题那条会分裂出去（变成停靠区里另一张单条卡）。
   */
  const RENAMED_CARD = [
    ['待定', '改名前提的结论（旧标题快照）'],
    ['看板卡详情页的工作项列表每行显示卡号', '改名后提的第一条'],
    ['看板卡详情页的工作项列表每行显示卡号', '改名后提的第二条']
  ]
  messages.push({
    role: 'assistant',
    content: [
      { type: 'text', text: '#16 这张卡改名前后各提过决策。' },
      ...RENAMED_CARD.map(([cardTitle, conclusion], k) => {
        const id = `call_seed_renamed_${k}`
        reqproposals[id] = {
          status: 'pending',
          seed: {
            kind: 'reqdecision',
            cardId: 'seed-card-16',
            seq: 16,
            title: cardTitle,
            cardTitle,
            conclusion,
            reason: k === 0 ? '这条是改名之前提的' : '',
            stage: ['scope', 'detail', 'semantic'][k]
          }
        }
        return { type: 'tool_use', id, name: 'board_propose_decision', input: { conclusion, stage: 'scope', reason: '' } }
      })
    ]
  })
  messages.unshift({ role: 'user', content: [{ type: 'text', text: '（QA 造数据）把 21 条待确认决策显示出来' }] })
  return {
    id: SID,
    title: 'QA 聚合卡 21 条（溢出/分组/收起/否决/改名）',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages,
    focusRoot: null,
    model: 'custom-1795955215736:gpt-6-luna',
    effort: 'default',
    promptShape: 'blocks',
    lastRequestAt: 0,
    notices: [],
    lastInputTokens: 0,
    lastCacheRead: 0,
    lastCacheWrite: 0,
    reqproposals
  }
}

const cleanup = process.argv.includes('--cleanup')
if (cleanup) {
  if (fs.existsSync(FILE)) fs.unlinkSync(FILE)
  if (fs.existsSync(INDEX)) {
    const idx = JSON.parse(fs.readFileSync(INDEX, 'utf8')).filter((x) => x.id !== SID)
    fs.writeFileSync(INDEX, JSON.stringify(idx, null, 2))
  }
  console.log('已清理', SID)
  process.exit(0)
}

const data = build()
fs.mkdirSync(DIR, { recursive: true })
fs.writeFileSync(FILE, JSON.stringify(data, null, 2))
const idx = fs.existsSync(INDEX) ? JSON.parse(fs.readFileSync(INDEX, 'utf8')) : []
const rest = idx.filter((x) => x.id !== SID)
rest.unshift({ id: SID, title: data.title, createdAt: data.createdAt, updatedAt: data.updatedAt, focusRoot: null, model: data.model, effort: data.effort })
fs.writeFileSync(INDEX, JSON.stringify(rest, null, 2))
const total = Object.keys(data.reqproposals).length
console.log(`已写入会话 ${SID}：${total} 条 pending 决策（${CARDS.length} 张卡 + 1 张单条卡）`)

#!/usr/bin/env node
/*
 * #76 真机验证用的隔离 DEVA_HOME 夹具（真机脚本 `check-items-real.cjs seeded` 配套）。
 *
 * 用法：`node .deva/qa/items76-fixture.cjs <homeDir>`
 * 写两份文件：`board.json`（卡按「正在做 / 准备做 / 已完成」三组分类，时间相对「生成时刻」）与
 * `config.json`（一个指向本地 mock 上游 `http://127.0.0.1:18176/v1` 的 provider，供真实回合跑通）。
 *
 * 卡片清单（id → 组 / 预期天数）：
 *   正在做（15）：qa76-build-a(0, 实现中)、qa76-plan-a(0, 方案确认)、qa76-build-b(1)、qa76-build-c(2)、
 *                 qa76-build-d(3)、qa76-long-01..10(1 天，并列按 key 字典序)
 *   准备做（9）： qa76-prep-clarify(创建 0 天)、qa76-prep-clarified(1)、qa76-prep-x1(1)、qa76-prep-x2(2)、
 *                 qa76-prep-clarify-old(3)、qa76-prep-x3(3)、qa76-prep-x4(4)、qa76-prep-x5(5)、qa76-prep-x6(6)
 *   已完成（1）：qa76-done-1（closedAt = 5 小时前）
 */
'use strict'
const fs = require('fs')
const path = require('path')

const home = process.argv[2]
if (!home) {
  console.error('用法：node .deva/qa/items76-fixture.cjs <homeDir>')
  process.exit(2)
}
const now = Date.now()
const HOUR = 3600 * 1000
const DAY = 24 * HOUR

const card = (id, seq, over) => ({
  id,
  seq,
  title: `QA-76 ${id}`,
  kind: 'req',
  column: 'building',
  projectId: 'default',
  draft: false,
  dragged: false,
  createdAt: now - 10 * DAY,
  updatedAt: now - HOUR,
  enteredColumnAt: now - HOUR,
  comments: [],
  decisions: [],
  claims: [],
  milestones: [],
  commits: [],
  verifications: [],
  creator: { id: 'user', name: '本机用户' },
  ...over
})

const cards = []
let seq = 0
const add = (id, over) => cards.push(card(id, ++seq, over))

/* 正在做（15） */
add('qa76-build-a', { column: 'building', title: 'QA-76 正在做·实现中（今天）', updatedAt: now - HOUR, enteredColumnAt: now - HOUR })
add('qa76-plan-a', { column: 'planned', title: 'QA-76 正在做·方案确认（今天）', updatedAt: now - 2 * HOUR, enteredColumnAt: now - 2 * HOUR })
add('qa76-build-b', { column: 'building', title: 'QA-76 正在做·1 天前', updatedAt: now - 26 * HOUR, enteredColumnAt: now - 26 * HOUR })
add('qa76-build-c', { column: 'building', title: 'QA-76 正在做·2 天前', updatedAt: now - 50 * HOUR, enteredColumnAt: now - 50 * HOUR })
add('qa76-build-d', { column: 'building', title: 'QA-76 正在做·3 天前', updatedAt: now - 74 * HOUR, enteredColumnAt: now - 74 * HOUR })
for (let i = 1; i <= 10; i++) {
  add(`qa76-long-${String(i).padStart(2, '0')}`, {
    column: 'building',
    title: `QA-76 长列表第 ${i} 条`,
    updatedAt: now - 26 * HOUR,
    enteredColumnAt: now - 26 * HOUR
  })
}

/* 准备做（9）：createdAt 决定顺序（倒序 = createdDaysAgo 升序） */
add('qa76-prep-clarify', { column: 'clarify', title: 'QA-76 准备做·待澄清（今天创建）', createdAt: now - 2 * HOUR, updatedAt: now - 3 * HOUR, enteredColumnAt: now - 3 * HOUR })
add('qa76-prep-clarified', { column: 'clarified', title: 'QA-76 准备做·澄清确认（1 天前创建）', createdAt: now - 26 * HOUR, updatedAt: now - 26 * HOUR, enteredColumnAt: now - 26 * HOUR })
add('qa76-prep-x1', { column: 'clarify', title: 'QA-76 准备做·x1（1 天前创建）', createdAt: now - 30 * HOUR, updatedAt: now - 30 * HOUR, enteredColumnAt: now - 30 * HOUR })
add('qa76-prep-x2', { column: 'clarify', title: 'QA-76 准备做·x2（2 天前创建）', createdAt: now - 54 * HOUR, updatedAt: now - 54 * HOUR, enteredColumnAt: now - 54 * HOUR })
add('qa76-prep-clarify-old', { column: 'clarify', title: 'QA-76 准备做·待澄清（3 天前创建）', createdAt: now - 74 * HOUR, updatedAt: now - 74 * HOUR, enteredColumnAt: now - 74 * HOUR })
add('qa76-prep-x3', { column: 'clarify', title: 'QA-76 准备做·x3（3 天前创建）', createdAt: now - 78 * HOUR, updatedAt: now - 78 * HOUR, enteredColumnAt: now - 78 * HOUR })
add('qa76-prep-x4', { column: 'clarify', title: 'QA-76 准备做·x4（4 天前创建）', createdAt: now - 100 * HOUR, updatedAt: now - 100 * HOUR, enteredColumnAt: now - 100 * HOUR })
add('qa76-prep-x5', { column: 'clarify', title: 'QA-76 准备做·x5（5 天前创建）', createdAt: now - 124 * HOUR, updatedAt: now - 124 * HOUR, enteredColumnAt: now - 124 * HOUR })
add('qa76-prep-x6', { column: 'clarify', title: 'QA-76 准备做·x6（6 天前创建）', createdAt: now - 148 * HOUR, updatedAt: now - 148 * HOUR, enteredColumnAt: now - 148 * HOUR })

/* 已完成（1） */
add('qa76-done-1', { column: 'building', title: 'QA-76 已完成·已结项（5 小时前）', closedAt: now - 5 * HOUR, updatedAt: now - 5 * HOUR, enteredColumnAt: now - 5 * HOUR })

fs.mkdirSync(home, { recursive: true })
fs.writeFileSync(
  path.join(home, 'board.json'),
  JSON.stringify(
    {
      version: 1,
      lastSeq: seq,
      projects: [{ id: 'default', name: 'QA-76 事项真机', root: null, createdAt: now - 30 * DAY, updatedAt: now }],
      cards
    },
    null,
    2
  )
)
fs.writeFileSync(
  path.join(home, 'config.json'),
  JSON.stringify(
    {
      models: {
        activeModelId: 'qa76-mock:mock-model',
        providers: [
          {
            id: 'qa76-mock',
            name: 'QA76 Mock',
            kind: 'custom',
            purpose: 'llm',
            accent: '#8a8a94',
            adapter: 'openai',
            apiHost: 'http://127.0.0.1:18176/v1',
            enabled: true,
            models: [{ id: 'mock-model', name: 'mock-model', enabled: true }]
          }
        ]
      }
    },
    null,
    2
  )
)
console.log(`fixture 写好：${cards.length} 张卡 → ${home}`)

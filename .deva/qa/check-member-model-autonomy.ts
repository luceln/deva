/**
 * #44 成员模型自主切换 —— 服务层判据（直接驱动真实逻辑，不是形状判据）。
 *
 * 每个场景独立进程跑（`chat-store` / `config` 有模块级缓存），见 `check-member-model-autonomy.cjs`。
 * 核心盯的是 **switchMemberModel 的服务层判定**：
 *   S1 未授权 → denied（提示词挡不住，必须服务层拒）
 *   S2 已是该模型 → unchanged
 *   S3 正常切换 → ok，成员会话落盘、主对话模型不动、成员记 modelSet
 *   S4 目标不可用 → failed/target-unavailable，磁盘不改
 *   S5 没有这个成员 → failed/not-found
 *   S6 授权开关本身：set/get 往返并落盘
 *
 * 看不见的（无法在纯 Node 里可靠造出）：写盘失败（failed/write-failed）与绑定未落盘（unbound）——
 * 前者要造磁盘故障、后者要造「主文件写成、名单写败」的半成功；这里按跳过打印，不当通过。
 */
import * as fs from 'fs'
import * as path from 'path'

import { getConfig } from '../../apps/desktop/src/main/services/config'
import { getSession } from '../../apps/desktop/src/main/services/chat-store'
import { switchMemberModel } from '../../apps/desktop/src/main/services/chat-members'
import {
  getMemberModelAutonomy,
  setMemberModelAutonomy
} from '../../apps/desktop/src/main/services/member-model-autonomy'

const DST = process.env.DEVA_HOME as string
const SCENARIO = process.argv[2] || 'ok'

let fails = 0
const pass = (n: string, d = ''): void => console.log(`PASS ${n}${d ? ` :: ${d}` : ''}`)
const fail = (n: string, d = ''): void => {
  fails++
  console.log(`FAIL ${n}${d ? ` :: ${d}` : ''}`)
}
const check = (n: string, c: boolean, d = ''): void => (c ? pass(n, d) : fail(n, d))
const eq = (n: string, a: unknown, e: unknown): void => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  check(n, A === E, A === E ? A : `实际=${A} 期望=${E}`)
}
const skip = (n: string): void => console.log(`SKIP ${n}`)

function mkdirp(p: string): void {
  fs.mkdirSync(p, { recursive: true })
}
function writeJson(p: string, v: unknown): void {
  mkdirp(path.dirname(p))
  fs.writeFileSync(p, JSON.stringify(v, null, 2))
}
function readJson<T = any>(p: string): T {
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T
}
const chatFile = (id: string): string => path.join(DST, 'data', 'chats', `${id}.json`)

/** 造一份可用模型配置 + 主对话（含成员「前端」）+ 成员会话。apiHost 用本机地址，免密钥即可用。 */
function seed(opts: { autonomy: boolean; subModel: string; mainModel?: string }): void {
  writeJson(path.join(DST, 'config.json'), {
    models: {
      providers: [
        {
          id: 'p1',
          name: 'p1',
          apiHost: 'http://localhost:11434/v1',
          enabled: true,
          models: [
            { id: 'm1', name: 'm1', enabled: true },
            { id: 'm2', name: 'm2', enabled: true }
          ]
        }
      ],
      activeModelId: null
    }
  })
  writeJson(chatFile('sess-main'), {
    id: 'sess-main',
    title: '主对话',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    model: opts.mainModel ?? 'p1:m1',
    ...(opts.autonomy ? { memberModelAutonomy: true } : {}),
    members: [
      { sessionId: 'mem-1', name: '前端', origin: 'created', personaId: 'general', root: null, duty: '前端', addedAt: 1 }
    ]
  })
  writeJson(chatFile('mem-1'), {
    id: 'mem-1',
    title: '前端',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    model: opts.subModel,
    parentId: 'sess-main'
  })
  getConfig() // 触发 config 载入（写文件在首次读之前）
}

async function main(): Promise<void> {
  if (SCENARIO === 'denied') {
    seed({ autonomy: false, subModel: 'p1:m2', mainModel: 'p1:m1' })
    const main = getSession('sess-main')!
    const r = await switchMemberModel(main, '前端', 'p1:m1')
    eq('S1 未授权 → 拒（denied）', r.status, 'denied')
    eq('S1 拒绝时磁盘模型不变', readJson(chatFile('mem-1')).model, 'p1:m2')
  } else if (SCENARIO === 'unchanged') {
    seed({ autonomy: true, subModel: 'p1:m2', mainModel: 'p1:m1' })
    const main = getSession('sess-main')!
    const r = await switchMemberModel(main, '前端', 'p1:m2')
    eq('S2 已是该模型 → unchanged', r.status, 'unchanged')
  } else if (SCENARIO === 'ok') {
    seed({ autonomy: true, subModel: 'p1:m1', mainModel: 'p1:m1' })
    const main = getSession('sess-main')!
    const r = await switchMemberModel(main, '前端', 'p1:m2')
    eq('S3 正常切换 → ok', r.status, 'ok')
    eq('S3 成员会话落盘为新模型', readJson(chatFile('mem-1')).model, 'p1:m2')
    // 「只授权成员模型，不连带主对话」
    eq('S3 主对话模型不动', readJson(chatFile('sess-main')).model, 'p1:m1')
    // 记了 modelSet：此后派任务不再按主对话覆盖
    eq('S3 成员名单记下 modelSet', readJson(chatFile('sess-main')).members?.[0]?.modelSet, true)
    // 结果里带 from/to
    eq('S3 fromRef 是原模型', r.fromRef, 'p1:m1')
    eq('S3 toRef 是目标模型', r.toRef, 'p1:m2')
  } else if (SCENARIO === 'target-unavailable') {
    seed({ autonomy: true, subModel: 'p1:m1', mainModel: 'p1:m1' })
    const main = getSession('sess-main')!
    const r = await switchMemberModel(main, '前端', 'p9:mx')
    eq('S4 目标不可用 → failed', r.status, 'failed')
    eq('S4 原因 target-unavailable', r.reason, 'target-unavailable')
    eq('S4 磁盘模型不变', readJson(chatFile('mem-1')).model, 'p1:m1')
  } else if (SCENARIO === 'not-found') {
    seed({ autonomy: true, subModel: 'p1:m1', mainModel: 'p1:m1' })
    const main = getSession('sess-main')!
    const r = await switchMemberModel(main, '不存在的成员', 'p1:m2')
    eq('S5 没有这个成员 → failed', r.status, 'failed')
    eq('S5 原因 not-found', r.reason, 'not-found')
  } else if (SCENARIO === 'autonomy-toggle') {
    seed({ autonomy: false, subModel: 'p1:m1', mainModel: 'p1:m1' })
    getSession('sess-main') // 载入
    eq('S6 初始默认关闭', getMemberModelAutonomy('sess-main'), false)
    eq('S6 打开返回 true', setMemberModelAutonomy('sess-main', true), true)
    eq('S6 打开后 get 为 true', getMemberModelAutonomy('sess-main'), true)
    eq('S6 已落盘为 true', readJson(chatFile('sess-main')).memberModelAutonomy, true)
    eq('S6 关闭返回 true', setMemberModelAutonomy('sess-main', false), true)
    eq('S6 关闭后 get 为 false', getMemberModelAutonomy('sess-main'), false)
    eq('S6 关闭也不回滚已有模型（成员模型仍是 p1:m1）', readJson(chatFile('mem-1')).model, 'p1:m1')
  } else {
    fail(`未知场景 ${SCENARIO}`)
  }
  skip('写盘失败（failed/write-failed）：需造磁盘故障，本纯 Node 判据不造')
  skip('绑定未落盘（unbound）：需造「主文件写成、名单写败」半成功，本纯 Node 判据不造')
  process.exit(fails ? 1 : 0)
}

void main()

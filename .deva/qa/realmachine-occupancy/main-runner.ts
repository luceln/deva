/**
 * 真机验证：工作区占用（W2 / AC2 / AC3）在真实 Electron 运行时里成立。
 *
 * ## 为什么必须跑真机
 *
 * 静态判据（`check-occupancy-rollback.cjs`）只能证明**源码写法**对，证明不了运行时行为：
 *   · `getDevaHome()` / config / `sessionCache` 都是**模块级缓存**，node 里 mock 一遍等于测 mock；
 *   · 真实 fs 落盘与 `app.getPath` 解析只有真机才成立；
 *   · 占用判定要读真实 `listSessions()`，这依赖会话真的写进了磁盘。
 *
 * 审查 R1 明确点过：「判据是静态扫描，`mountFocus`/`startFresh` 的显示行为需真机才可见」。
 *
 * ## 验什么（对应 AC2 / AC3）
 *
 *   T1 两个会话指向同一目录：后到的被拒（AC2）
 *   T2 拒绝提示里**点名占用者**，不是只说「已被占用」（AC3）
 *   T3 自己重新挂自己已占的目录 → 放行（幂等，不能把自己挡住）
 *   T4 卸载（focusRoot: null）永远放行
 *   T5 空闲目录照常可挂
 *   T6 反查占用者确实返回先占的那个
 *   T7 前一个卸载后，后一个可以占用同一目录
 *   T8 兄弟成员共用同一目录 → **放行**（同一棵协作树的树内分工，不是两棵树相撞）
 *   T9 主对话与它的成员共享目录 → **放行**（设计如此，不能误伤）
 *   T10 反向对照：**另一棵不相干的树**来抢同一目录 → 被拒（真违规仍要拦）
 *
 * ## T8 的方向为什么必须是「放行」（别改回「互拦」）
 *
 * 用户拍板的产品语义是「多个会话不能绑定同一个 worktree」，纠正过的原话：
 * 「多个会话不能绑定同一个 worktree 而已，你他妈还给我推广到成员不能同时工作？？？」
 *
 * 也就是说要拦的是**两棵互不相干的协作树**抢同一个 worktree；
 * 同一主对话 + 它的全部成员共用一个 worktree 是**设计目的**（`resolveMemberFolder('.', mainRoot)`
 * 解析结果就等于 `mainRoot`），兄弟成员之间必须放行，否则主对话派第二个成员时会被第一个挡住，
 * 成员功能直接不可用。判据若断言「兄弟互拦」，通过就建立在错前提上。
 *
 * 真正的违规由 T10 保证仍被拦。
 *
 * ## 隔离（沿用 `realmachine-worktree-root/main-runner.ts` 已验证的做法）
 *
 *   1. electron.exe 用**真实** USERPROFILE/APPDATA 启动——启动前改会让 Electron 33 静默退出 0x80000003。
 *   2. `app.whenReady()` 之后改写 `process.env.USERPROFILE` / `HOME`，让 `upstreamHome()` 指向临时目录。
 *   3. `app.setPath('appData')` 与 `setPath('userData')` **同时**指到临时目录
 *      （只改 userData 会让导入闸门抛 `Failed to get 'appData' path`）。
 *   4. `DEVA_HOME` 在 spawn 时由 runner 指到临时目录（`getDevaHome()` 第一次读就缓存）。
 *
 * 结果：真实 `C:\Users\lucel\.deva`、`.deva-plus`、`%APPDATA%\@deva` 一个字节不碰。
 */
import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'

const RESULT = process.env.QA_RESULT as string
const ROOT = process.env.QA_ROOT as string

let fails = 0
const log = (s: string): void => {
  console.log(s)
  try {
    fs.appendFileSync(RESULT, `${s}\n`)
  } catch {}
}
const pass = (n: string, d = ''): void => log(`PASS ${n}${d ? ` :: ${d}` : ''}`)
const info = (n: string, d = ''): void => log(`INFO ${n}${d ? ` :: ${d}` : ''}`)
const fail = (n: string, d = ''): void => {
  fails++
  log(`FAIL ${n}${d ? ` :: ${d}` : ''}`)
}
const check = (n: string, c: boolean, d = ''): void => {
  if (c) pass(n, d)
  else fail(n, d)
}

/**
 * 起 Electron 前的环境隔离。必须在 `app.whenReady()` 之后调（见文件头第 2 条）。
 * 真实用户目录一个字节都不碰。
 */
function isolate(): void {
  const home = path.join(ROOT, 'home')
  fs.mkdirSync(home, { recursive: true })
  process.env.USERPROFILE = home
  process.env.HOME = home
  const appData = path.join(ROOT, 'appdata')
  fs.mkdirSync(appData, { recursive: true })
  app.setPath('appData', appData)
  app.setPath('userData', path.join(appData, 'userData'))
}

async function main(): Promise<void> {
  await app.whenReady()
  isolate()

  /*
   * 直接用**源码**（由 esbuild 打进本脚本），在真实 Electron 运行时里跑。
   * 不 require `apps/desktop/out/main/index.js`：那是单文件 bundle，
   * 没有独立的 `services/*.js` 可 require。
   */
  const chatStore = require('../../../apps/desktop/src/main/services/chat-store')
  const occupancy = require('../../../apps/desktop/src/main/services/worktree/occupancy')

  const dirA = path.join(ROOT, 'ws-a')
  const dirB = path.join(ROOT, 'ws-b')
  const dirFree = path.join(ROOT, 'ws-free')
  for (const d of [dirA, dirB, dirFree]) fs.mkdirSync(d, { recursive: true })

  /*
   * 建会话：`ensureSession(id, opts)` 第一个参数是 id 字符串，**只写缓存不落盘**。
   * 占用判定走 `listSessions()`，而它读的是**索引**（`ensureIndex()`），
   * 所以每个会话改完必须显式 `save(id)` —— 否则 `listSessions()` 返回空，
   * 占用判定查不到任何人，会假绿（本脚本第一版就踩了这个：报「共 0 条」）。
   *
   * 这与真实调用链一致：`chat.ts` 的 `chat:create-session` 与 `chat:set-focus` 都是
   * `ensureSession(...)` 之后立刻 `save(...)`。
   */
  const mk = (id: string, focusRoot: string | null): void => {
    chatStore.ensureSession(id, { focusRoot })
    chatStore.save(id)
  }
  mk('occ-a', null)
  mk('occ-b', null)
  const sessions = chatStore.listSessions()
  info('建档', `共 ${sessions.length} 条：${sessions.map((s: { id: string }) => s.id).join(', ')}`)

  // ── T1 · 甲先占 dirB，乙再抢 dirB → 必须被拒（AC2）──
  mk('occ-a', dirB)
  const occupied = occupancy.checkWorkspaceFree(dirB, 'occ-b')
  check('T1 乙抢甲已占的目录被拒绝（AC2）', occupied.ok === false, occupied.ok ? '放行了' : '被拒')

  // ── T2 · 拒绝提示点名占用者（AC3）──
  if (!occupied.ok) {
    const msg = occupied.message
    const namesOccupant = msg.includes('occ-a')
    check('T2 提示点名占用者，不是只说「已被占用」（AC3）', namesOccupant, msg)
    info('提示原文', msg)
  } else {
    fail('T2 提示点名占用者（AC3）', '上一项已放行，无提示可查')
  }

  // ── T3 · 甲自己重新挂 dirB → 放行（幂等）──
  const selfAgain = occupancy.checkWorkspaceFree(dirB, 'occ-a')
  check('T3 甲重新挂自己已占的目录被放行（幂等）', selfAgain.ok === true, selfAgain.ok ? '' : selfAgain.message)

  // ── T4 · 卸载永远放行 ──
  const unload = occupancy.checkWorkspaceFree(null, 'occ-b')
  check('T4 卸载（focusRoot: null）永远放行', unload.ok === true, unload.ok ? '' : unload.message)

  // ── T5 · 空闲目录照常可挂 ──
  const free = occupancy.checkWorkspaceFree(dirFree, 'occ-b')
  check('T5 空闲目录照常可挂', free.ok === true, free.ok ? '' : free.message)

  // ── T6 · 反查占用者返回甲 ──
  const occupant = occupancy.findOccupant(dirB, 'occ-b')
  check(
    'T6 反查占用者返回甲',
    occupant?.sessionId === 'occ-a',
    occupant ? `占用者=${occupant.sessionId}` : '没查到'
  )

  // ── T7 · 甲卸载后乙可占用同一目录 ──
  mk('occ-a', null)
  mk('occ-b', dirB)
  const afterUnload = occupancy.findOccupant(dirB, 'occ-a')
  check(
    'T7 甲卸载后乙可占用同一目录',
    afterUnload?.sessionId === 'occ-b',
    afterUnload ? `占用者=${afterUnload.sessionId}` : '没查到'
  )

  /*
   * ── T8 / T9 · 兄弟成员语义（本轮修复的核心）──
   *
   * 构造：主对话 M、它的两个成员 A / B。`parentId` 通过 `ensureSession` 的 opts 设不了
   * （它不在 opts 里），所以直接改内存对象的字段再 save —— 这与 `chat-members.ts` 建档时的做法一致
   * （那里也是 `sub.parentId = main.id` 之后 save）。
   */
  chatStore.ensureSession('occ-m', { focusRoot: dirFree })
  chatStore.save('occ-m')
  chatStore.ensureSession('occ-ma', { focusRoot: null })
  chatStore.save('occ-ma')
  chatStore.ensureSession('occ-mb', { focusRoot: null })
  chatStore.save('occ-mb')
  const setParent = (id: string, parentId: string): void => {
    const s = chatStore.getSession(id)
    if (s) {
      s.parentId = parentId
      chatStore.save(id)
    }
  }
  setParent('occ-ma', 'occ-m')
  setParent('occ-mb', 'occ-m')

  // 成员 A 占 dirFree（= 主对话所在，合法共享）
  mk('occ-ma', dirFree)
  const memberSharesMain = occupancy.checkWorkspaceFree(dirFree, 'occ-ma')
  check(
    'T9 成员与主对话共享目录被放行（设计如此，不能误伤）',
    memberSharesMain.ok === true,
    memberSharesMain.ok ? '' : memberSharesMain.message
  )

  // 成员 B 也想占 dirFree —— 与 A 是**兄弟**，同属一棵树，必须放行
  const siblingShare = occupancy.checkWorkspaceFree(dirFree, 'occ-mb')
  check(
    'T8 兄弟成员共用目录被放行（同树，成员是树内并行分工）',
    siblingShare.ok === true,
    siblingShare.ok ? '' : siblingShare.message
  )

  /*
   * T10 反向对照：**另一棵树**的会话想占同一目录 → 必须挡住。
   *
   * 没有这条，T8 的放宽就可能变成「怎么都放行」；这条保证真正的违规仍被拦。
   */
  chatStore.ensureSession('occ-x', { focusRoot: null })
  chatStore.save('occ-x')
  const crossTree = occupancy.checkWorkspaceFree(dirFree, 'occ-x')
  check(
    'T10 另一棵树来抢同一目录被挡住（真违规仍拦）',
    crossTree.ok === false,
    crossTree.ok ? '错放行 —— 两棵不相干的树共写了' : crossTree.message
  )

  info('汇总', fails === 0 ? 'ALL PASS' : `${fails} FAIL`)
  app.exit(fails === 0 ? 0 : 1)
}

main().catch((e) => {
  fail('runner 异常', String(e?.stack ?? e))
  app.exit(1)
})

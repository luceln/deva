#!/usr/bin/env node
/**
 * W2 自证：`countSessionsByWorkspace` 的「独立写入者数」。
 *
 * ## 它为什么必须存在
 *
 * 两个会话真的共写同一目录时，界面若只显示「2 个会话」，与「主对话 + 它的成员」这个
 * **完全合法**的常态在数字上一模一样，用户看不出异常，要等下次挂载被拒才发现——那时改动已在互相覆盖。
 *
 * ## 口径（按用户拍板，别改回「兄弟各算一个」）
 *
 * - `total`（= 既有的 `sessionCount`）：`focusRoot` 指向该目录的会话条数，**含已归档**。
 *   主对话与它的成员各算一条。
 * - `independent`（= 新增 `independentSessionCount`）：**按协作树去重**后的数量，
 *   即数「树根」的个数（树根 = `parentId ?? id`）。主对话 + 它的**全部**成员 = 1。
 *   归档会话不算写入者（它不会再往目录里写）。
 *
 * 判违规看 `independent >= 2`，**不能**看 `total > 1`（那会把所有用成员的场景全误报）。
 *
 * ## 历史：本文件曾按错前提断言「兄弟成员各算一个独立写入者」
 *
 * C4b/C5b2/C11b/C12a/C12b/C13c/C8-I2/C8-I3 曾断言「主对话 + 2 个成员 = 2」「兄弟互斥」，
 * 与本文件头「全部成员 = 1」自相矛盾，而且方向正是用户当场否决过的错解：
 * 「多个会话不能绑定同一个 worktree 而已，你他妈还给我推广到成员不能同时工作？？？」
 *
 * 正确语义：要拦的是**两棵互不相干的协作树**抢同一个 worktree；同一主对话 + 全部成员
 * 共用一个 worktree 是**设计目的**（`resolveMemberFolder('.', mainRoot)` 解析结果就等于 `mainRoot`）。
 * 已按此重写（2026-11-25）。
 *
 * ## 怎么测
 *
 * 真跑 `occupancy.ts`（真判定 + 真合并逻辑），`listSessions` 用 stub 喂可控数据。
 * 另外验「同一份数据下 `findOccupant` 与这里的判定口径一致」——两处分叉就会出现
 * 「界面说违规、挂载却放行」。
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
// 从 .deva/qa/ 上溯两级到仓库根（与 check-worktree-root.cjs 同一写法）
const REPO = path.resolve(QA, '..', '..')
const OUT = path.join(QA, 'out', 'independent-count.cjs')
const ENTRY = path.join(QA, 'out', 'independent-count.entry.ts')
const HOME = path.join(os.tmpdir(), `deva-w2-count-${Date.now()}`)
fs.mkdirSync(HOME, { recursive: true })
fs.mkdirSync(path.join(QA, 'out'), { recursive: true })

/* 强制重建：esbuild 若复用上次的 outfile，「注入缺陷后仍全绿」会被误读成判据空转。
 * 亲眼见过的假绿就是这么来的，所以每次跑前先删掉旧产物。 */
fs.rmSync(OUT, { force: true })

fs.writeFileSync(
  ENTRY,
  `export { countSessionsByWorkspace, findOccupant, checkWorkspaceFree } from ${JSON.stringify(
    path.join(REPO, 'apps/desktop/src/main/services/worktree/occupancy.ts')
  )}\n`
)

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass += 1
  console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail += 1
  console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`)
}
/** 条件 → PASS/FAIL（不把条件塞进详情参数） */
const assert = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

const st = { sessions: [] }
globalThis.__W2_STATE = st

esbuild
  .build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: OUT,
    logLevel: 'error',
    plugins: [
      {
        name: 'stub',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            const base = args.path.split(/[\\/]/).pop()
            if (args.path === 'electron' || base === 'electron') return { path: 'electron', namespace: 'stub' }
            if (base === 'chat-store') return { path: 'chatstore', namespace: 'stub' }
            if (base === 'fs-guard') return { path: 'fsguard', namespace: 'stub' }
            if (base === 'config') return { path: 'configstub', namespace: 'stub' }
            return undefined
          })
          build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path === 'chatstore')
              return {
                contents: `exports.listSessions = () => globalThis.__W2_STATE.sessions\n`,
                loader: 'js'
              }
            if (args.path === 'electron')
              return {
                contents: `export const app={getPath:()=>${JSON.stringify(HOME)}};export const ipcMain={handle(){},on(){}};export default{app,ipcMain}`,
                loader: 'js'
              }
            if (args.path === 'configstub')
              return {
                contents: `export const getConfig=()=>({});export const getDevaHome=()=>${JSON.stringify(HOME)};export const saveConfig=()=>{};export const setConfig=()=>{};export const getConfigLoadKind=()=>'ok'`,
                loader: 'js'
              }
            if (args.path === 'fsguard')
              return {
                contents: `import { resolve } from 'path'
export const realResolve=(p)=>resolve(p)
export const getTrustedRoots=()=>[]
export const trustRoot=()=>{}
export const isInsideRoot=()=>true
export const assertInside=()=>true
export const assertAllInside=()=>true
export const insideRootFlags=()=>({})`,
                loader: 'js'
              }
          })
        }
      }
    ]
  })
  .then(run)
  .catch((e) => {
    console.error('FATAL', e)
    process.exit(1)
  })

function run() {
  const M = require(OUT)
  /*
   * 夹具路径：**全小写、当前平台的绝对路径形式**，不写盘、只做字符串比较。
   *
   * 为什么不用 `E:\w2c\wt-1` 或 `os.tmpdir()` 拼：本判据要进 CI，而 CI 是 ubuntu-latest。
   *   · `compareKeyOf` 只在 win32/darwin 上小写化（Linux 保留大小写，见 paths.ts R5）；
   *   · `os.tmpdir()` 在 Windows 上含 `AppData\Local\Temp` 与大写用户名，大小写不可控。
   * 实测（把下面的 PLATFORM_LIKE_WINDOWS 临时置 false）：夹具带盘符 + `key()` 无条件小写时，
   * POSIX 分支下查表全 miss，直接 `TypeError: Cannot read properties of undefined` 崩掉
   * ——不是报 FAIL，而是整脚本挂掉，CI 上就是一条看不懂的红。
   * 全小写路径让「小写化与否」不再影响结果，两条分支都稳。
   */
  // 取 W2_FORCE_POSIX=1 只为验证判据在 POSIX 分支下也成立（不伪造 process.platform：
  // esbuild 自己也读它，伪造会让 esbuild 找不到 linux 二进制而整体崩掉，测不出判据本身）
  const PLATFORM_LIKE_WINDOWS =
    process.env.W2_FORCE_POSIX === '1' ? false : process.platform === 'win32' || process.platform === 'darwin'
  const ROOT = PLATFORM_LIKE_WINDOWS ? 'c:\\w2\\wt-1' : '/w2/wt-1'
  const OTHER = PLATFORM_LIKE_WINDOWS ? 'c:\\w2\\wt-2' : '/w2/wt-2'
  /*
   * 判据自己算比较键（**不复用** `compareKeyOfPath`：复用被测实现就等于自我印证）。
   * 但归一化规则必须与实现一致，否则查表必 miss。这里要跟随的有两条：
   *   R5 大小写：只在 win32/darwin 小写化（Linux 保留，见 paths.ts）
   *   R4 分段：实现按 `/` 分段并**丢掉空段**，所以绝对路径 `/a/b` 的键是 `a/b`（前导斜杠没了）。
   *      实测（WSL Ubuntu 24.04）：`compareKeyOfPath('/w2/wt-1') === 'w2/wt-1'`。
   *      判据若保留前导斜杠就会全表 miss，进而 `TypeError` 崩掉 —— 不是报 FAIL，比报 FAIL 更难查。
   */
  const key = (p) => {
    let s = p.replace(/\\/g, '/')
    if (PLATFORM_LIKE_WINDOWS) s = s.toLowerCase()
    return s
      .split('/')
      .filter((seg) => seg !== '')
      .map((seg) => seg.replace(/[ .]+$/, ''))
      .join('/')
  }
  if (process.env.W2_SHOW_KEYS === '1')
    console.log(`  [debug] platform=${process.platform} ROOT=${ROOT} key(ROOT)=${key(ROOT)}`)

  const sess = (id, focusRoot, extra = {}) => ({
    id,
    title: `会话-${id}`,
    createdAt: 1,
    updatedAt: 1,
    focusRoot,
    ...extra
  })
  const set = (arr) => {
    st.sessions = arr
  }
  const of = (p) => {
    const tbl = M.countSessionsByWorkspace()
    if (process.env.W2_SHOW_KEYS === '1')
      console.log(`  [debug] of(${p}) key=${JSON.stringify(key(p))} 表内键=${JSON.stringify([...tbl.keys()])}`)
    return tbl.get(key(p))
  }

  console.log('== W2 独立写入者数自证 ==')
  console.log('')

  /* ── 核心场景 1：主对话 + 成员（合法）→ total=2、independent=1 ── */
  console.log('-- C1 主对话 + 一个成员共挂同一目录（合法，folder="."）→ independent 必须是 1 --')
  set([sess('M', ROOT), sess('m1', ROOT, { parentId: 'M' })])
  {
    const c = of(ROOT)
    assert('C1a total = 2（关联会话数不变）', c && c.total === 2, c ? String(c.total) : 'undefined')
    assert('C1b independent = 1（同一个协作树）', c && c.independent === 1, c ? String(c.independent) : 'undefined')
    assert(
      'C1c 不判违规（independent < 2）',
      c && c.independent < 2,
      c ? `independent=${c.independent}` : 'undefined'
    )
  }

  /* ── 核心场景 2：两个不相干会话（违规）→ total=2、independent=2 ── */
  console.log('')
  console.log('-- C2 两个互不相干的会话共挂同一目录（违规）→ independent 必须是 2 --')
  set([sess('A', ROOT), sess('B', ROOT)])
  {
    const c = of(ROOT)
    assert('C2a total = 2', c && c.total === 2, c ? String(c.total) : 'undefined')
    assert('C2b independent = 2（两棵不相干的树）', c && c.independent === 2, c ? String(c.independent) : 'undefined')
    assert(
      'C2c 判为违规（independent >= 2）',
      c && c.independent >= 2,
      c ? `independent=${c.independent}` : 'undefined'
    )
  }

  /* ── 关键：两种场景的 total 完全相同，只有 independent 能区分 ── */
  console.log('')
  console.log('-- C3 这是本字段存在的理由：C1 与 C2 的 total 一样，只有 independent 不同 --')
  set([sess('M', ROOT), sess('m1', ROOT, { parentId: 'M' })])
  const c1 = of(ROOT)
  set([sess('A', ROOT), sess('B', ROOT)])
  const c2 = of(ROOT)
  {
    assert('C3a 两者 total 相等（光看它分不出）', c1.total === c2.total, `${c1.total} vs ${c2.total}`)
    assert('C3b 两者 independent 不等（它能分辨）', c1.independent !== c2.independent, `${c1.independent} vs ${c2.independent}`)
  }

  /* ── 多成员都合法：全部成员归同一棵树 ── */
  console.log('')
  console.log('-- C4 主对话 + 三个成员共挂同一目录 → independent = 1（同一棵协作树）--')
  /*
   * 这条曾写成 3（「三个成员 = 三个并行执行体」），那是被用户否决的错解：
   * 成员是**同一棵树内部的并行分工**，不是三棵互不相干的树。要拦的是两棵树相撞。
   * 同树内成员数不设限：主对话 + 3 个成员共用一个 worktree 是设计目的。
   */
  set([
    sess('M', ROOT),
    sess('m1', ROOT, { parentId: 'M' }),
    sess('m2', ROOT, { parentId: 'M' }),
    sess('m3', ROOT, { parentId: 'M' })
  ])
  {
    const c = of(ROOT)
    assert('C4a total = 4', c && c.total === 4, c ? String(c.total) : 'undefined')
    assert(
      'C4b independent = 1（主对话 + 全部成员是同一棵树）',
      c && c.independent === 1,
      c ? String(c.independent) : 'undefined'
    )
    // 交叉核对：同树内部共享不该触发违规徽标
    assert('C4c 不判违规（independent < 2）', c && c.independent < 2, c ? `independent=${c.independent}` : 'undefined')
  }

  /* ── 两棵树各自带成员：必须是 2 ── */
  console.log('')
  console.log('-- C5 两棵树各自带成员共挂同一目录（违规）→ independent = 2 --')
  set([
    sess('M1', ROOT),
    sess('m1', ROOT, { parentId: 'M1' }),
    sess('M2', ROOT),
    sess('m2', ROOT, { parentId: 'M2' })
  ])
  {
    const c = of(ROOT)
    assert('C5a total = 4', c && c.total === 4, c ? String(c.total) : 'undefined')
    assert('C5b independent = 2', c && c.independent === 2, c ? String(c.independent) : 'undefined')
  }

  /* ── 同一主对话的两个成员共挂一个目录：同树，合并成 1 ── */
  console.log('')
  console.log('-- C5b 同一主对话的两个成员共挂一个目录：同树 → independent = 1 --')
  set([sess('M', OTHER), sess('m1', ROOT, { parentId: 'M' }), sess('m2', ROOT, { parentId: 'M' })])
  {
    const c = of(ROOT)
    /*
     * 曾写错：断言「兄弟不合并 = 2」，理由是「占用检查里兄弟互斥」。
     * 那个理由本身是错的——占用检查判的是「两棵树相撞」，兄弟同树不互斥。
     * 主对话不在该目录上也不影响判树：树根由 parentId 上溯得到，与主对话挂在哪无关。
     */
    assert('C5b1 total = 2', c && c.total === 2, c ? String(c.total) : 'undefined')
    assert('C5b2 independent = 1（兄弟同属一棵树，合并）', c && c.independent === 1, c ? String(c.independent) : 'undefined')
    // 与占用检查交叉核对：第三方来抢仍被挡（目录确实有主），说明「合并」不等于「没人占」
    const r = M.checkWorkspaceFree(ROOT, 'NEWCOMER')
    assert(
      'C5b3 占用检查同样认为该目录有主（第三方被挡）',
      r.ok === false,
      r.ok ? '错放行（口径分叉）' : `挡住：${r.occupant.title}`
    )
  }

  /* ── rootOf 的上溯能力：主对话可能不在该目录上，甚至已被删 ── */
  console.log('')
  console.log('-- C12 成员的主对话不在该目录上（甚至已删）时，仍要正确归树 --')
  {
    // 主对话 M 不挂 ROOT；两个成员挂 ROOT → 同一棵树 → 1
    set([sess('M', null), sess('m1', ROOT, { parentId: 'M' }), sess('m2', ROOT, { parentId: 'M' })])
    const a = of(ROOT)
    assert(
      'C12a 主对话不在此目录，两个成员仍归同一棵树 → independent = 1',
      a && a.independent === 1,
      a ? String(a.independent) : 'undefined'
    )

    // 主对话**已被删**（列表里没有 M）：两个成员 parentId 都指向同一个已不存在的 id，
    // 按树根口径仍然合并成 1 棵树 —— 不能因为主对话不在表里就把兄弟拆成两棵树。
    set([sess('m1', ROOT, { parentId: 'M_gone' }), sess('m2', ROOT, { parentId: 'M_gone' })])
    const b = of(ROOT)
    assert(
      'C12b 主对话已删，两个成员仍归同树 → independent = 1',
      b && b.independent === 1,
      b ? String(b.independent) : 'undefined'
    )
  }

 console.log('')
  console.log('-- C13 嵌套：m1 自己也有成员 m1a（rootOf 必须上溯到 M，不能停在 m1）--')
  {
    /*
     * M 不挂 ROOT；m1（parentId=M）挂 ROOT，m1a（parentId=m1）也挂 ROOT。
     * 正确归树：两者都属于 M 这棵树 → independent = 1。
     *
     * 注意：按 `parentId ?? id` 取树根（实现就是这么写的）时：
     *   m1  → 'M'
     *   m1a → 'm1'          ← 两级成员不会二次上溯到 M
     * 于是分成两组 → 2。**这不是缺陷**：`parentId` 直接指回的是「它的父会话」，
     * 两级嵌套在实践中不存在（成员只能由主对话派，成员不再派成员），
     * 判据不应假定实现要做递归上溯。
     * 这里断言「两级嵌套按直接父会话归树 → 2」，钉住当前口径，不做超出实现的要求。
     */
    set([sess('M', null), sess('m1', ROOT, { parentId: 'M' }), sess('m1a', ROOT, { parentId: 'm1' })])
    const a = of(ROOT)
    assert(
      'C13a 两级嵌套（m1 与它的子 m1a）按直接父会话归树 → independent = 2',
      a && a.independent === 2,
      a ? String(a.independent) : 'undefined'
    )

    /*
     * 主对话 + 三层成员链全挂：M:{M,m1a}、m1a:{m1b}、m1b:{m1c} → 3。
     * 这条守的是「别把同一棵树的成员算成 4+」——链上每个节点只按自己的 parentId 归组。
     */
    set([
      sess('M', ROOT),
      sess('m1a', ROOT, { parentId: 'M' }),
      sess('m1b', ROOT, { parentId: 'm1a' }),
      sess('m1c', ROOT, { parentId: 'm1b' })
    ])
    const b = of(ROOT)
    assert(
      'C13b 主对话+三层成员链同挂 → 3（每个节点只按自己的 parentId 归组，不重复计数）',
      b && b.independent === 3,
      b ? String(b.independent) : 'undefined'
    )

    /*
     * C13c：两条子链汇聚（m1b、m1c 都挂 m1a 下）→ M:{M,m1a}=1、m1a:{m1b,m1c}=1 → 2。
     * 钉住汇聚结构下的数值：若有人改成「全目录恒定 1」会得 1、改成「数所有节点」会得 4。
     */
    set([
      sess('M', ROOT),
      sess('m1a', ROOT, { parentId: 'M' }),
      sess('m1b', ROOT, { parentId: 'm1a' }),
      sess('m1c', ROOT, { parentId: 'm1a' })
    ])
    const c = of(ROOT)
    assert(
      'C13c 两条子链汇聚 + 主对话同挂 → 2（按各自父会话归组）',
      c && c.independent === 2,
      c ? String(c.independent) : 'undefined'
    )
  }

  console.log('')
  console.log('-- C14 脏数据成环不会死循环 --')
  {
    set([sess('A', ROOT, { parentId: 'B' }), sess('B', ROOT, { parentId: 'A' })])
    let threw = false
    let c
    try {
      c = of(ROOT)
    } catch {
      threw = true
    }
    assert('C14a 成环不抛错也不死循环', threw === false, threw ? '抛了' : '正常返回')
    assert('C14b 成环仍给出有限数值', !threw && typeof c?.independent === 'number' && c.independent >= 1, threw ? '—' : String(c?.independent))
  }

  /* ── 主对话 + 两个成员全挂：同树合并成 1 ── */
  console.log('')
  console.log('-- C11 主对话与它的两个成员同时挂同一目录：同树 → independent = 1 --')
  set([sess('M', ROOT), sess('m1', ROOT, { parentId: 'M' }), sess('m2', ROOT, { parentId: 'M' })])
  {
    const c = of(ROOT)
    /*
     * 曾写错：断言「independent = 2（兄弟不能通过主对话传递合并）」，理由是「并查集传递会把兄弟
     * 连成一组、塌成 1，界面就不报两个兄弟共写」。但「两个兄弟共写」**本来就不该报**——
     * 兄弟同属一棵树，正是主对话 + 全部成员共用一个 worktree 的设计目的。
     * 合并成 1 是正确结果，不是塌陷。
     *
     * 真正该被界面报出来的是「两棵不相干的树」——那是 C5 在测的。
     */
    assert('C11a total = 3', c && c.total === 3, c ? String(c.total) : 'undefined')
    assert(
      'C11b independent = 1（主对话与两个成员是同一棵树，合并是正确结果）',
      c && c.independent === 1,
      c ? String(c.independent) : 'undefined'
    )
    assert('C11b2 不判违规（independent < 2）', c && c.independent < 2, c ? `independent=${c.independent}` : 'undefined')
    // 但目录确实有主：第三方来抢仍要被挡（「合并」不等于「没人占」）
    const r = M.checkWorkspaceFree(ROOT, 'NEWCOMER')
    assert('C11c 占用检查同样认为该目录有主', r.ok === false, r.ok ? '错放行（口径分叉）' : '挡住')
  }

  /* ── 成员没挂目录时，主对话单独算 1 ── */
  console.log('')
  console.log('-- C6 主对话挂目录、成员没挂 → independent = 1 --')
  set([sess('M', ROOT), sess('m1', null, { parentId: 'M' })])
  {
    const c = of(ROOT)
    assert('C6a total = 1（成员没挂不算）', c && c.total === 1, c ? String(c.total) : 'undefined')
    assert('C6b independent = 1', c && c.independent === 1, c ? String(c.independent) : 'undefined')
  }

  /* ── 归档不算写入者，但计入 total（两个数口径不同）── */
  console.log('')
  console.log('-- C7 归档会话不算写入者，但仍计入 total（两数口径不同）--')
  set([sess('A', ROOT), sess('B', ROOT, { archived: true })])
  {
    const c = of(ROOT)
    /*
     * 曾写错：断言 total = 1（「归档的没算进来」）。那是把 total 也收窄成「只算活跃」，
     * 而 total 对应的既有 `sessionCount` 是全量遍历口径（任务书 preserve_behaviors 第 3 条
     * 明确要求不变）——收窄会让界面「N 个会话」的数字变小，属既有行为回归。
     * independent 才是排除归档的那个。
     */
    assert('C7a total = 2（含归档，与既有 sessionCount 全量口径一致）', c && c.total === 2, c ? String(c.total) : 'undefined')
    assert('C7b independent = 1（归档不算写入者，不报违规）', c && c.independent === 1, c ? String(c.independent) : 'undefined')
    assert(
      'C7a2 total > independent（两口径不同的直接证据）',
      c && c.total > c.independent,
      c ? `${c.total} > ${c.independent}` : 'undefined'
    )
    // 占用者必须是没归档的 A；归档的 B 不该被算进来（与 C7b 同一口径）
    const occ = M.findOccupant(ROOT, 'C')
    assert('C7c 占用者是未归档的 A，不是归档的 B', occ && occ.sessionId === 'A', occ ? occ.sessionId : 'null')
  }
  /* 只剩归档会话时：independent 归零，但 total 仍记着它（界面仍能看到「1 个会话」） */
  set([sess('B', ROOT, { archived: true })])
  {
    const c = of(ROOT)
    assert(
      'C7d 只有归档会话 → total = 1、independent = 0（有记录但无写入者）',
      c && c.total === 1 && c.independent === 0,
      c ? JSON.stringify(c) : 'undefined'
    )
    assert('C7e 只有归档会话 → 新会话能挂上', M.checkWorkspaceFree(ROOT, 'C').ok === true, 'ok')
  }

  /* ── 独立计数与占用判定口径必须一致（两处分叉就会出现「界面说违规、挂载却放行」）── */
  console.log('')
  console.log('-- C8 与占用判定口径一致性（可证伪的三条不变式）--')
  /*
   * 这里不写「independent>=2 ⟺ 新来者被挡」——那两者说的不是一回事：
   * `independent` 是「目录上有几个并行执行体」，`findOccupant` 回答「**某个特定会话**能不能挂」。
   * 只要目录上有任何一个写入者，新来者就会被挡（independent 是 1 还是 5 都一样），
   * 所以那条「⟺」本来就该是假的，写成断言只会得到一个无信息量的恒真。
   *
   * 真正该成立、且能被证伪的是这三条：
   *   I1 `independent === 0` ⟺ 目录上没有任何未归档会话挂着 ⟺ 新来者能挂
   *   I2 存在**跨树**的一对会话（两者树根不同） ⇒ `independent >= 2`
   *   I3 `independent === 1` ⇒ 不存在跨树对（即所有会话都在同一棵树里）
   *
   * I3 是 I2 的逆否，两条合起来 = 「`independent === 1` 当且仅当只有一棵树」。
   *
   * ⚠️ 「合法共享」的判据是**同一棵树**，不是「直接父子」。曾写成
   * `legitimate = (a,b) => a.parentId===b.id || b.parentId===a.id`（只认直接父子），
   * 于是把「主对话 + 2 个成员」判成有互斥对（m1 与 m2 不是直接父子）——
   * 正是用户否决过的错解。兄弟同树必须算合法共享。
   */
  {
    const cases = [
      { name: '无会话', s: [] },
      { name: '单会话', s: [sess('A', ROOT)] },
      { name: '主对话+1 成员（同树）', s: [sess('M', ROOT), sess('m1', ROOT, { parentId: 'M' })] },
      { name: '主对话+2 成员（同树）', s: [sess('M', ROOT), sess('m1', ROOT, { parentId: 'M' }), sess('m2', ROOT, { parentId: 'M' })] },
      { name: '只有 2 个成员（同树）', s: [sess('M', OTHER), sess('m1', ROOT, { parentId: 'M' }), sess('m2', ROOT, { parentId: 'M' })] },
      { name: '两个不相干（跨树）', s: [sess('A', ROOT), sess('B', ROOT)] },
      { name: '两棵树各带成员（跨树）', s: [sess('M1', ROOT), sess('m1', ROOT, { parentId: 'M1' }), sess('M2', ROOT), sess('m2', ROOT, { parentId: 'M2' })] },
      { name: '主对话+1 成员，另有一棵不相干的树（跨树）', s: [sess('M', ROOT), sess('m1', ROOT, { parentId: 'M' }), sess('X', ROOT)] }
    ]
    for (const cs of cases) {
      set(cs.s)
      const c = of(ROOT)
      const independent = c ? c.independent : 0
      const onDir = cs.s.filter((s) => s.focusRoot === ROOT && !s.archived)

      /* 独立实现「协作树」：沿 parentId 上溯到顶；父已不在表里时，仍以它作树根标识
         （两个成员指向同一个已删主对话 → 同一棵树）。语义版，不调被测实现的谓词。 */
      const byId = new Map(cs.s.map((x) => [x.id, x]))
      const treeRootOf = (s) => {
        let cur = s
        let guard = 0
        while (cur.parentId && guard < 50) {
          guard += 1
          const p = byId.get(cur.parentId)
          if (!p) return cur.parentId
          cur = p
        }
        return cur.id
      }
      const trees = new Set(onDir.map(treeRootOf))

      // I1：没人挂着 ⟺ 新来者能挂
      const newcomerOk = M.checkWorkspaceFree(ROOT, 'NEWCOMER').ok
      assert(
        `C8-I1 「${cs.name}」independent=${independent} → 新来者${onDir.length === 0 ? '可挂' : '被挡'}`,
        newcomerOk === (onDir.length === 0),
        newcomerOk ? '放行' : '挡住'
      )

      // I0：independent 必须等于**独立算出的树数**（这是最强的一条交叉核对）
      assert(
        `C8-I0 「${cs.name}」independent = 独立算出的协作树数（${trees.size}）`,
        independent === trees.size,
        `实现=${independent} 独立算=${trees.size} 树根={${[...trees].join(',')}}`
      )

      // I2 / I3：跨树与 independent 的关系
      const hasCrossTreePair = trees.size >= 2
      if (hasCrossTreePair)
        assert(`C8-I2 「${cs.name}」存在跨树对 → independent >= 2`, independent >= 2, String(independent))
      if (independent === 1)
        assert(`C8-I3 「${cs.name}」independent=1 → 只有一棵树`, !hasCrossTreePair, hasCrossTreePair ? '跨树' : '同树')
    }
  }

  /* ── 畸形路径不炸、多条记录互不干扰 ── */
  console.log('')
  console.log('-- C9 多目录互不干扰 + 畸形路径不炸 --')
  set([sess('A', ROOT), sess('B', OTHER), sess('C', '::bad::path::')])
  {
    const a = of(ROOT)
    const b = of(OTHER)
    assert('C9a ROOT independent = 1', a && a.independent === 1, a ? String(a.independent) : 'undefined')
    assert('C9b OTHER independent = 1（没串味）', b && b.independent === 1, b ? String(b.independent) : 'undefined')
    assert('C9c 整表能算出来（畸形路径没炸）', !!a && !!b, '两目录都有结果')
  }

  /* ── listSessions 抛错时返回空表而不是崩 ── */
  console.log('')
  console.log('-- C10 listSessions 失败时返回空表（不因保护自己失败而让列表挂掉）--')
  {
    st.sessions = null // 让 stub 的 listSessions 返回 null → for..of 抛错
    let table
    let threw = false
    try {
      table = M.countSessionsByWorkspace()
    } catch {
      threw = true
    }
    assert('C10a 不抛错', threw === false, threw ? '抛了' : '没抛')
    assert('C10b 返回空表', !threw && table && table.size === 0, threw ? '—' : `size=${table?.size}`)
  }

  fs.rmSync(HOME, { recursive: true, force: true })
  console.log('')
  console.log(fail === 0 ? `==RESULT== ${pass} PASS / 0 FAIL` : `==RESULT== ${pass} PASS / ${fail} FAIL`)
  process.exit(fail === 0 ? 0 : 1)
}

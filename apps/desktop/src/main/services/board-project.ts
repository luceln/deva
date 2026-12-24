import { randomUUID } from 'crypto'
import {
  effectiveCardType,
  type BoardCaller,
  type BoardCard,
  type BoardProject,
  type BoardProjectCreate,
  type BoardProjectDeleteMode,
  type BoardProjectUpdate,
  type BoardWriteResult
} from '../../shared/board-protocol'
import {
  allCards,
  cache,
  DEFAULT_PROJECT_ID,
  ensureLoaded,
  persist,
  projectCache,
  requireHuman,
  writableCard,
  writeFailedText
} from './board-store'
import { isInsideRoot } from './worktree/paths'

/**
 * 看板 · 项目 CRUD（主进程）。
 *
 * ## 为什么单独一个文件
 *
 * 从原 3451 行 `board.ts` 里按职责切出来的「项目」这一块。依赖方向单向：
 * **本文件 → `board-store`**，反向不成立。
 *
 * 项目 CRUD 有一条贯穿全部七个入口的口径：**名字规范化 / 重名判定 / 「这个项目下有哪些卡」**
 * （下面三个小工具）。这三件事各写多遍必然有一处不一致，而项目是**互斥单值归属**
 * （协议：一张卡只属于一个项目），不一致就意味着卡会变成孤儿。
 */

// ── 项目 CRUD ────────────────────────────────────────────────────────────────

/**
 * 项目清单，按创建时间升序（新建的排后面，与卡按 seq 同一种「先后」直觉）。
 *
 * `includeArchived` 默认 **false**：归档 = 从列表里收起，与「结项 = 从看板移出」同一种语义。
 * 需要看到全部时（如「这个 id 还在不在」的校验）显式传 `true`。
 *
 * 边界：
 *  - **一条项目都没有**：返回空数组，**不**凭空造默认项目。造了会让用户看到一个自己没建过的东西。
 *  - **卡引用了不存在的 projectId**：`ensureLoaded` 已经按卡反推过一份，所以这里不会漏；
 *    运行中若真出现（手改文件后），那张卡在 `listCardsByProject` 里查不到归属，属已知后果。
 */
export function listProjects(includeArchived = false): BoardProject[] {
  ensureLoaded()
  return [...projectCache.values()]
    .filter((p) => includeArchived || p.archivedAt === undefined)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** 取一个项目（**含已归档的**）。 */
export function getProject(id: string): BoardProject | null {
  ensureLoaded()
  return projectCache.get(id) ?? null
}

/**
 * 按当前挂载目录推导项目：哪个项目的 `root` 包含它，就属于哪个项目。
 *
 * ## 为什么「子目录算命中」而不是要求完全相等
 *
 * 用户常常在 monorepo 的子包里干活（挂载 `E:\deva\apps\desktop`，项目根是 `E:\deva`）。
 * 要求完全相等的话，他每次都得手动指定项目——那等于把「自动推导」这件事废掉。
 * 反过来「父目录也算命中」是错的：挂载 `E:\` 时它包含所有项目，此时「我在哪个项目里」
 * 没有答案，应该退回「列全部」，而不是随便挑一个。
 *
 * ## 为什么用 `isInsideRoot` 而不是字符串前缀比较
 *
 * `startsWith` 会把 `E:\deva2` 当成 `E:\deva` 的子目录。`isInsideRoot` 归一化后
 * 逐段 `relative()`，大小写 / 尾斜杠 / `\\?\` 差异都被吃掉（见 `worktree/paths.ts` 的注释）。
 *
 * ## 多个项目命中时怎么办
 *
 * 取 `root` **最长**（最具体）的那个：项目根 `E:\deva` 与 `E:\deva\apps\desktop` 同时
 * 包含挂载目录时，后者更具体，是用户心里那个项目。长度相同（同一目录）时按创建时间取早的。
 *
 * 返回 `null` 表示推导不出（没挂载 / 没有项目绑了目录 / 命中的项目已归档）。
 *
 * **共用**：`tools.ts` 的 `board_*` 依目录推导项目与 `release-summary.ts` 的仓库匹配都调它，
 * 落在这里而不是 `tools.ts`，避免 `tools → release-summary → tools` 的反向 import 成环。
 */
export function projectOfFocusRoot(focusRoot: string | null | undefined): BoardProject | null {
  if (!focusRoot || typeof focusRoot !== 'string' || !focusRoot.trim()) return null
  let best: BoardProject | null = null
  for (const p of listProjects()) {
    if (!p.root) continue
    if (!isInsideRoot(p.root, focusRoot)) continue
    if (!best || p.root.length > (best.root?.length ?? 0)) best = p
  }
  return best
}

/* ── 项目写的三个小工具 ───────────────────────────────────────────────────────
 *
 * 抽出来是因为七个入口里反复要用同一套口径。**口径只写一次**：
 * 名字规范化 / 重名判定 / 「这个项目下有哪些卡」，这三件事各写多遍必然有一处不一致，
 * 而项目是**互斥单值归属**（协议：一张卡只属于一个项目），不一致就意味着卡会变成孤儿。
 */

/**
 * 规范化项目名：trim 后非空才算数。
 *
 * 返回 `null` = 这个名字不能用（空 / 全空白 / 不是字符串）。调用方一律拒绝（`invalid`），
 * **不做兜底**——与 `createCard` 的 `'（未命名）'` 不同：项目名会出现在侧栏与产物路径里，
 * 一个叫「（未命名）」的项目用户根本分不清是哪个，改名比猜名字省事。
 */
function normProjectName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s : null
}

/**
 * 规范化项目根目录：空串 / 全空白 / 非字符串一律 `null`（= 还没指定工作目录）。
 *
 * `null` 与空串在协议里是同一个意思（`BoardProject.root: string | null`），
 * 但两者混用会让重名判定失效——同一个项目在不同时候可能存成 `''` 或 `null`，
 * 判重时就会被当成两个不同的 root。**统一压成 `null`**。
 */
function normProjectRoot(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s : null
}

/**
 * 找一个重名项目（同一 root 下同名）。`excludeId` 用于**改名排除自己**。
 *
 * 为什么判重要带 `root`：同名项目在不同工作目录下是合理的（`~/a/api` 与 `~/b/api`
 * 都是「api 项目」）。只按名字判重会把这种情况误拒。
 * 而没有 root 的项目（`root === null`）彼此之间才互相冲突——它们没有目录可以区分。
 *
 * 边界：**改名为自己原来的名字**必须放行（`excludeId` 就是干这个的）。
 * 否则用户在改名框里点了一下「保存」什么都没改，却收到「重名」——那是骗人。
 */
function findProjectByName(name: string, root: string | null, excludeId?: string): BoardProject | undefined {
  for (const p of projectCache.values()) {
    if (p.id === excludeId) continue
    if (p.name === name && p.root === root) return p
  }
  return undefined
}

/**
 * 这个项目下的卡（**含已结项的**）。
 *
 * 为什么用 `allCards()` 而不是 `listCards()`：结项的卡仍在文件里、仍带 `projectId`。
 * 删项目时若只数未结项的，就会「以为项目是空的」→ 删掉 → 那些已结项的卡指向一个
 * 不存在的项目（孤儿）。**判断「项目空不空」必须按全量算**。
 *
 * `projectId` 缺省（`undefined`）的卡算 `DEFAULT_PROJECT_ID`：协议里就是这么约定的
 * （多项目之前建的卡都属于 default），这里跟着同一口径，否则删 default 项目时
 * 会漏掉所有老卡。
 */
function cardsOfProject(id: string): BoardCard[] {
  return allCards().filter((c) => (c.projectId ?? DEFAULT_PROJECT_ID) === id)
}

/**
 * 新建项目。
 *
 * `id` / `createdAt` 由主进程铸，**不接受调用方指定**（与 `createCard` 的
 * `seq` / `id` 同一条规矩：这两样是身份，让调用方给就能伪造别人的项目）。
 *
 * 边界：
 *  - **名字 trim 后为空** → `invalid`。不兜底成「（未命名）」，理由见 `normProjectName`。
 *  - **同 root 下重名** → `invalid`，`message` 点名是哪个项目重名（用户要知道撞了谁）。
 *  - **`root` 没传 / 空串** → 存 `null`（= 还没指定工作目录）。这是合法的：
 *    用户常常先建个名字、之后再挑目录。
 *  - **`root` 指向不存在的目录** → **不校验**。`root` 只是个记录值，项目 CRUD 不探活
 *    文件系统；真要探活也该在「选目录」那一步拦，在这里拒会让用户没法先建后配。
 */
export function createProject(input: BoardProjectCreate): BoardWriteResult<BoardProject> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const name = normProjectName(input.name)
  if (!name) return { ok: false, reason: 'invalid', message: '项目名不能为空' }
  const root = normProjectRoot(input.root)
  const dup = findProjectByName(name, root)
  if (dup) {
    return {
      ok: false,
      reason: 'invalid',
      message: `已经有一个同名项目：${dup.name}${root ? `（目录 ${root}）` : ''}`
    }
  }

  const project: BoardProject = { id: randomUUID(), name, root, createdAt: Date.now(), updatedAt: Date.now() }
  projectCache.set(project.id, project)
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已创建，但写入 board.json 失败'), card: project }
  }
  return { ok: true, card: project }
}

/**
 * 改项目（只改 `name` / `root`；`id` / `createdAt` 不可变）。
 *
 * **只改传了的字段**：`undefined` 的键不动（与 `updateCard` 同一条规矩）。
 * `root: null` 或 `root: ''` = 清掉工作目录，与「不改」（不传）区分开——
 * 这两种语义压成一种的话，用户清不掉选错的目录。
 *
 * 边界：
 *  - **项目不存在** → `not-found`（含已归档的也能改：归档只是收起，不是冻结）。
 *  - **改成空名字** → `invalid`。空名字会让侧栏出现一行空白。
 *  - **改成同一 root 下另一项目已有的名字** → `invalid` 并点名撞了谁。
 *  - **改回自己原来的名字** → **成功**（不是 `invalid`）。判重已排除自己，
 *    否则用户点一下「保存」没改任何东西却被告知重名。
 *  - **占位项目升格**：`ensureLoaded` 会按卡上的 `projectId` 反推出一条
 *    `{ id, name: id, root: null }` 的占位项目。用户给它改名时走的就是这条路径——
 *    **`root === null` 不构成任何拒绝理由**（没有目录的项目本来就合法，见 `createProject`），
 *    改完 `name !== id` 它就是真项目了。就地覆盖同一条（`projectCache` 按 id 存，
 *    不会新增第二条）。
 */
export function updateProject(id: string, patch: BoardProjectUpdate): BoardWriteResult<BoardProject> {
  ensureLoaded()
  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }
  if (!patch || typeof patch !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }

  /*
   * 先把要写的值算出来再一次性落到 `p` 上：中途某一条校验失败就直接返回，
   * 不能出现「名字已经改了、root 校验却没过」这种改了一半的状态。
   */
  let nextName = p.name
  if (patch.name !== undefined) {
    const n = normProjectName(patch.name)
    if (!n) return { ok: false, reason: 'invalid', message: '项目名不能为空' }
    nextName = n
  }
  let nextRoot = p.root
  if (patch.root !== undefined) nextRoot = normProjectRoot(patch.root)

  const dup = findProjectByName(nextName, nextRoot, id)
  if (dup) {
    return {
      ok: false,
      reason: 'invalid',
      message: `已经有一个同名项目：${dup.name}${nextRoot ? `（目录 ${nextRoot}）` : ''}`
    }
  }

  p.name = nextName
  p.root = nextRoot
  p.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: p }
  }
  return { ok: true, card: p }
}

/**
 * 归档项目：从项目列表里收起来（`listProjects()` 默认不返回它），**卡一张都不动**。
 *
 * 与「删除」的区别是这套设计的地基（界面文案也这么写）：归档**完全可逆**，
 * 卡 / 编号 / 评论 / 决策全留着；删除才需要安置卡的去向。
 *
 * 边界：
 *  - **项目不存在** → `not-found`。
 *  - **已经归档过** → `invalid`，**不静默成功**。静默成功的后果是用户以为状态变了，
 *    回头发现时间戳没动（`archivedAt` 描述「什么时候收起来的」，重复归档不该改写它）。
 *  - `archivedAt` **由主进程铸**（`Date.now()`），不信渲染层传来的时间戳——
 *    与 `closedAt` 同一条规矩：时间戳是事实记录，让调用方给就能伪造。
 */
export function archiveProject(id: string): BoardWriteResult<BoardProject> {
  ensureLoaded()
  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }
  if (p.archivedAt !== undefined) {
    return {
      ok: false,
      reason: 'invalid',
      message: `项目「${p.name}」已经归档过了（${new Date(p.archivedAt).toLocaleString()}）`,
      card: p
    }
  }
  p.archivedAt = Date.now()
  p.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已归档，但写入 board.json 失败'), card: p }
  }
  return { ok: true, card: p }
}

/**
 * 反归档：把项目放回列表。
 *
 * 边界：
 *  - **项目不存在** → `not-found`。
 *  - **本来就没归档** → `invalid`，不静默成功（同 `archiveProject` 的对称理由：
 *    用户点「恢复」却发现它本来就在列表里，说明他点错了项目，应该说清而不是装作成功）。
 *  - 只清 `archivedAt`，**不动卡、不动 `createdAt`**：恢复后它还是原来那个项目，
 *    不该因为收起过就变成「最新建的」。
 */
export function unarchiveProject(id: string): BoardWriteResult<BoardProject> {
  ensureLoaded()
  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }
  if (p.archivedAt === undefined) {
    return { ok: false, reason: 'invalid', message: `项目「${p.name}」并没有归档，不需要恢复`, card: p }
  }
  delete p.archivedAt
  p.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已恢复，但写入 board.json 失败'), card: p }
  }
  return { ok: true, card: p }
}

/**
 * 删项目。**项目下还有卡时必须显式声明那些卡的去向**，否则拒绝。
 *
 * 绝不允许「连卡一起删」（`preload` 明写没有这个选项）：删项目是收拾一个壳，
 * 而卡承载用户的需求与留痕（评论 / 决策 / 提交 / 验收），顺手抹掉是不可恢复的事故。
 *
 * ## `del.mode` 的两档语义（**注意 `'archive'` 不是「把卡归档」**）
 *
 * - `{ mode: 'archive' }` → **归档整个项目，项目不删**。界面文案就是这个意思
 *   （「归档整个项目（卡和项目都保留，之后可以恢复）」），`BoardProjectManage` 的
 *   `archive` 分支也据此期待「项目还在已归档区」。所以这一档直接走归档分支返回，
 *   不碰 `projectCache.delete`。**卡一张都不动。**
 *   **项目已归档时返回 `invalid`**（与 `archiveProject` 同一口径，见该分支内注释）。
 * - `{ mode: 'move', moveTo }` → 卡改挂到 `moveTo`，然后删掉这个项目。
 *
 * 无卡的项目可以完全不传 `del`（正确调用）；传了也照常处理。
 *
 * ## 边界（按检查顺序）
 *
 * 1. **项目不存在** → `not-found`。
 * 2. **`del` 传了但 `del.mode` 不是 `'archive'` / `'move'`** → `invalid`。
 * 2b. **`archive` 档但项目已归档** → `invalid`（与 `archiveProject` 同一口径，不静默成功）。
 * 3. **`move` 但没给 `moveTo`** → `invalid`。
 * 4. **`moveTo` 指向不存在的项目** → `invalid`。
 * 5. **`moveTo` 指向已归档的项目** → `invalid`。迁进归档项目 = 卡当场从看板上消失，
 *    用户以为迁成功了。界面的目标列表只列未归档项目，正常点不到，这里拦住是防「以后」。
 * 6. **`moveTo` 等于要删的这个项目自己** → `invalid`（自指）。
 * 7. **有卡却没传 `del`** → `invalid`，`message` 报清有几张卡、需要指定去向。
 *
 * **所有校验都在任何写操作之前完成**：拒绝必须是真的什么都没改（不能删了一半才发现
 * 卡没地方去）。顺序是「查 → 校验 → 改卡 → 删项目 → 落盘」。
 *
 * ## 关于返回值里的 `moved`（⚠️ 注释与实现的差距，别被骗）
 *
 * `preload/index.ts` 的注释写着「迁过去的卡会在目标项目里**重新编号**，因为 `seq`
 * 的作用域是项目」，界面据此弹「卡号变了」的对照清单。
 *
 * **但当前实现里 `seq` 不是按项目编号的**：`lastSeq` 是模块级单值（`let lastSeq = 0`），
 * `nextSeq()` 全局递增，卡号（提交信息里写作 `Deva-N`）全局唯一。所以迁卡**不改 `seq`**，
 * `moved` 里 `from` 与 `to` **恒相等**。
 *
 * 为什么不「顺手把编号改成按项目」：那会连带改动 `lastSeq` 的语义、`docs/<projectId>/req/0007-`
 * 的产物路径约定、以及所有把 `seq` 当全局唯一短标识的地方（提交信息里的 `board #7`、
 * 日志、`board_get` 按号查），是一次独立需求，不属于删项目这一批。
 *
 * 那为什么还返回 `moved`：① 调用方（`BoardProjectManage`）已经在读它，返回一个空数组
 * 会变成「迁了卡但界面不提示」，而现在这种「旧号 = 新号」的提示是诚实的
 * （每条都显示 `#7 → #7`，用户看完知道号没变）；② 将来真做按项目编号时，
 * 这个返回形状不用再变，只需让 `to` 真的变。**编号语义要改，是另一张卡。**
 */
export function deleteProject(
  id: string,
  del?: BoardProjectDeleteMode,
  caller?: BoardCaller
): BoardWriteResult<null> & { moved?: Array<{ id: string; from: number; to: number }> } {
  ensureLoaded()
  /*
   * 人类专属（同 `deleteCard`）：项目 CRUD 没有对应的 `board_*` 工具，
   * 所以这条只被渲染层调用、恒为人类身份。仍然校验一遍——「反正只有人类能调」
   * 是会随重构失效的约定，检查不会。
   */
  const denied = requireHuman<null>(caller, '删项目')
  if (denied) return denied

  const p = projectCache.get(id)
  if (!p) return { ok: false, reason: 'not-found', message: `项目不存在：${id}` }

  const affected = cardsOfProject(id)

  /* 参数形状校验放在「有没有卡」之前：参数本身就不合法时，先报参数错更准确。 */
  const mode = del?.mode
  if (del !== undefined && mode !== 'archive' && mode !== 'move') {
    return { ok: false, reason: 'invalid', message: `mode 只能是 'archive' 或 'move'，收到：${String(mode)}` }
  }

  /*
   * 档一：归档整个项目（项目保留）。**不是「把卡归档」**——卡一张都不动，
   * 项目也还在，只是从列表里收起来。这就是界面那个「归档整个项目」选项。
   */
  if (mode === 'archive') {
    /*
     * 已经归档过 → `invalid`，**不静默成功**。
     *
     * 与 `archiveProject` 同一条口径：同一个「归档」语义从两个入口进来必须给出同一个答案。
     * 静默成功的后果是用户在「删除项目」对话框里点了「归档整个项目」，收到成功提示，
     * 回头却发现状态早就那样了——中间那一步什么都没发生，他无从判断自己的点击到底有没有生效。
     */
    if (p.archivedAt !== undefined) {
      return {
        ok: false,
        reason: 'invalid',
        message: `项目「${p.name}」已经归档过了（${new Date(p.archivedAt).toLocaleString()}）`
      }
    }
    p.archivedAt = Date.now()
    p.updatedAt = Date.now()
    if (!persist()) {
      return { ok: false, reason: 'write-failed', message: writeFailedText('内存已归档，但写入 board.json 失败') }
    }
    return { ok: true, card: null }
  }

  /* 没有卡的正常情况：直接把项目删掉，不必问卡的去向。 */
  if (affected.length === 0) {
    projectCache.delete(id)
    if (!persist()) return { ok: false, reason: 'write-failed', message: writeFailedText('内存已删除，但写入 board.json 失败') }
    return { ok: true, card: null }
  }

  /*
   * 有卡但没声明去向：**拒绝，且什么都不改**。
   * 消息要报清张数——用户看到「还有 3 张卡」才知道自己漏了什么，
   * 只说「参数不合法」会让他去翻文档。
   */
  if (mode === undefined) {
    return {
      ok: false,
      reason: 'invalid',
      message: `项目「${p.name}」下还有 ${affected.length} 张卡，需要指定去向（mode: 'archive' 归档整个项目，或 mode: 'move' + moveTo 把卡迁走）`
    }
  }

  /* 到这里 mode 必定是 'move'。 */
  const moveTo = typeof del?.moveTo === 'string' ? del.moveTo.trim() : ''
  if (!moveTo) {
    return { ok: false, reason: 'invalid', message: "mode: 'move' 时必须给出 moveTo（迁往哪个项目）" }
  }
  if (moveTo === id) {
    return { ok: false, reason: 'invalid', message: '不能把卡迁到正在删除的这个项目自己身上' }
  }
  const target = projectCache.get(moveTo)
  if (!target) return { ok: false, reason: 'invalid', message: `要迁往的项目不存在：${moveTo}` }
  if (target.archivedAt !== undefined) {
    /* 迁进归档项目 = 卡当场从看板消失，用户会以为迁成功了。 */
    return {
      ok: false,
      reason: 'invalid',
      message: `要迁往的项目「${target.name}」已归档，卡迁过去会看不见；先恢复它再迁`
    }
  }

  /*
   * 校验全过，才开始改。顺序：先改卡（有归宿），再删项目。
   * 反过来的话，中途抛错会留下一批指向不存在项目的孤儿卡。
   *
   * `seq` 不动（见函数头 `moved` 那段说明），所以 `from` 就是 `to`。
   */
  const moved: Array<{ id: string; from: number; to: number }> = []
  for (const c of affected) {
    moved.push({ id: c.id, from: c.seq, to: c.seq })
    c.projectId = moveTo
    c.updatedAt = Date.now()
  }
  projectCache.delete(id)
  if (!persist()) {
    /* 内存已改（卡迁走、项目已删），只是没落盘。按 `BoardWriteResult` 的口径如实报 `write-failed`。 */
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已迁移并删除，但写入 board.json 失败'), moved }
  }
  return { ok: true, card: null, moved }
}

// ── 单卡跨项目迁移（#94）─────────────────────────────────────────────────────

/**
 * 单张卡跨项目迁移的结果附加信息（工具层据此拼回执；判定与写入本身仍走 `BoardWriteResult`）。
 *
 * 为什么不把这些塞进 `BoardCard`：它们是「这次迁移做了什么」的过程事实（从哪到哪、随迁了几张、
 * 从哪个归类移出），不是卡的持久状态——迁移完成后卡上只剩新的 `projectId`，其余全在回执里说清。
 */
export interface MoveCardOutcome {
  /** 迁移前卡所属项目（有效 projectId，缺省按 `DEFAULT_PROJECT_ID`）。 */
  fromProjectId: string
  /** 要迁往的项目 id。 */
  toProjectId: string
  /** true = 卡本来就在目标项目里，本次什么都没改（幂等 no-op，不是静默成功）。 */
  sameProject: boolean
  /** 被迁的这张卡的有效类型：归类（category）会连同其下工作项一起迁，工作项（item）只迁自己。 */
  cardType: 'category' | 'item'
  /** 归类迁移时随迁的工作项数；工作项迁移时为 0。 */
  childCount: number
  /** 工作项迁出原归类时的原归类信息（迁移后 `parentId` 已清空）；无归类或归类卡迁移时为 null。 */
  parentClearedFrom: { id: string; seq: number; title: string } | null
}

/**
 * 把一张卡的归属迁到另一个项目（#94，AI 单卡跨项目迁移的服务层实现）。
 *
 * ## 为什么不复用 `deleteProject(mode:'move')`
 *
 * 那条是「删整个项目时把该项目下所有卡一揽子迁走」，作用域是**项目**；本函数是**单卡**迁移
 * （或单张归类连同其下工作项），两者出发点相反。共用一处会让「删项目」与「挪一张卡」的边界
 * 糊在一起——删项目要连带删壳，本函数一个项目都不动。
 *
 * ## 依赖方向
 *
 * **本文件 → `board-store`**（`writableCard` / `cache` / `projectCache` / `persist`），反向不成立。
 * 与 `deleteProject` 同一层，不引 `board-card` / `board-child`，不成环。
 *
 * ## 规则（分类看「有效类型」）
 *
 * - **工作项（item）**：只迁这一张，改其 `projectId`。它原来挂的归类留在旧项目里，跨项目后
 *   `parentId` 必然指向旧项目的卡 → **一并清空 `parentId` / `childOrder` / `childState` / `shelvedAt`**
 *   （回执经 `parentClearedFrom` 说明「已从原归类移出」）。没有归类（顶层卡）时就只改 `projectId`。
 * - **归类（category）**：连同其名下所有工作项一起改 `projectId`——它们的 `parentId` 仍指向这个
 *   归类 id（归类 id 不变、归类与工作项一起走），迁完关系照旧成立。整批改完后**只落一次盘**。
 * - **一律不动**：`seq` / `column` / `draft` / 留痕（决策、提交、验收、里程碑、评论）。迁移只是
 *   换归属，卡还是同一张、号还是那个号。
 *
 * ## 边界（按检查顺序，任何拒绝都在写之前，拒绝即零改动）
 *
 * 1. **卡不存在 / 已结项 / 在回收站** → `writableCard` 统一拒（`not-found` / `invalid`）。
 * 2. **目标项目 id 为空** → `invalid`。
 * 3. **目标项目不存在** → `invalid`（点名 id，附 board_projects 的指引）。
 * 4. **目标项目已归档** → `invalid`：迁进归档项目 = 卡当场从看板上消失，用户会以为迁成功了
 *    （与 `deleteProject` 的 `moveTo` 同一条理由）。
 * 5. **同项目** → 幂等成功、**不写盘**（`sameProject: true`），不静默——回执会说「无需迁移」。
 *
 * 与快照校验的分工：入参 `target` 的 `assertBoardTarget` 在工具层 `boardEntryGuard` 里做
 * （挡住把卡迁错、拿旧快照覆盖）；本函数只负责「确实要迁时怎么迁」。
 */
export function moveCardToProject(
  cardId: string,
  toProjectId: string
): BoardWriteResult<BoardCard> & { outcome?: MoveCardOutcome } {
  ensureLoaded()
  /* 取可写的卡：不存在 / 已结项 / 在回收站一律在这里被挡下（同其它写入口）。 */
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card

  const targetId = typeof toProjectId === 'string' ? toProjectId.trim() : ''
  if (!targetId) {
    return { ok: false, reason: 'invalid', message: '缺少目标项目 id（toProjectId）' }
  }
  const target = projectCache.get(targetId)
  if (!target) {
    return {
      ok: false,
      reason: 'invalid',
      message: `要迁往的项目不存在：${targetId}（用 board_projects 查现有项目 id）`
    }
  }
  /* 迁进归档项目 = 卡当场从看板消失，用户会以为迁成功了（同 deleteProject 的 moveTo 口径）。 */
  const targetArchived = target.archivedAt !== undefined
  if (targetArchived) {
    return {
      ok: false,
      reason: 'invalid',
      message: `要迁往的项目「${target.name}」已归档，卡迁过去会看不见；先恢复它再迁`
    }
  }

  const projectOf = (x: BoardCard): string =>
    x.projectId && x.projectId.trim() ? x.projectId.trim() : DEFAULT_PROJECT_ID
  const fromProjectId = projectOf(c)

  /* 同项目 → 幂等成功、不写盘，但不静默（回执走 sameProject 分支说明「无需迁移」）。 */
  if (fromProjectId === targetId) {
    const hasChildren = [...cache.values()].some((x) => x.parentId === c.id)
    return {
      ok: true,
      card: c,
      outcome: {
        fromProjectId,
        toProjectId: targetId,
        sameProject: true,
        cardType: effectiveCardType(c, hasChildren),
        childCount: 0,
        parentClearedFrom: null
      }
    }
  }

  const hasChildren = [...cache.values()].some((x) => x.parentId === c.id)
  const cardType = effectiveCardType(c, hasChildren)
  const now = Date.now()
  let childCount = 0
  let parentClearedFrom: { id: string; seq: number; title: string } | null = null

  if (cardType === 'category') {
    /*
     * 归类整体迁移：它名下工作项的 `parentId` 仍指向这个归类 id（id 不变），迁完关系仍成立，
     * 所以连它们一起改 `projectId`，一次落盘。先改归类、再改工作项，顺序无关（同一批写）。
     */
    c.projectId = targetId
    c.updatedAt = now
    for (const child of cache.values()) {
      if (child.parentId !== c.id) continue
      child.projectId = targetId
      child.updatedAt = now
      childCount += 1
    }
  } else {
    /*
     * 工作项单独迁移：原归类留在旧项目，跨项目后 `parentId` 指向一张不在本项目里的卡 →
     * 必然清空（连同 childOrder / childState / shelvedAt，与 `assignChild` 移出时的清法一致）。
     */
    if (c.parentId) {
      const p = cache.get(c.parentId)
      parentClearedFrom = { id: c.parentId, seq: p?.seq ?? 0, title: p?.title ?? c.parentId }
      delete c.parentId
      delete c.childOrder
      delete c.childState
      delete c.shelvedAt
    }
    c.projectId = targetId
    c.updatedAt = now
  }

  if (!persist()) {
    /* 内存已迁移，只是没落盘。按 `BoardWriteResult` 口径如实报 `write-failed`（带新值）。 */
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已迁移，但写入 board.json 失败'), card: c }
  }
  return {
    ok: true,
    card: c,
    outcome: { fromProjectId, toProjectId: targetId, sameProject: false, cardType, childCount, parentClearedFrom }
  }
}

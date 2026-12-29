import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TriangleAlert, Check, GitBranch, Loader2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import type {
  WorktreeCreateFail,
  WorktreePrecheckFail,
  WorktreePrecheckOk
} from '../../../shared/worktree-protocol'
import './worktree-picker.css'
import { reportError } from '../log-bridge'

/**
 * 「＋ 新工作区」的起点选择器（W7b）。
 *
 * ## 为什么这么小
 *
 * 上一版是 `NewSessionDialog`（392 行、`min(560px, 82vh)` 的整屏模态、六个字段）。用户看到原型后
 * 否掉了两处：① 浮层不该一直占那么大的地方，它应该是**点了才出现**；② 「带结论新建」那颗常驻按钮
 * 该去掉（没讨论就点它、进去是空的，不如直接开新工作区在新会话里聊）。
 *
 * 于是这里只留**一个**字段。理由是每个字段的真实性质不同：
 *
 * - **起点**（`baseRef`）**不可省**。`git worktree add -b <branch> <path> <commit-ish>` 缺
 *   `<commit-ish>` 直接报 usage——建 worktree 的语义就是「从某个提交检出第二棵树」，
 *   不选起点这个动作本身不成立。原表单把它排在名称/路径之后（第二步），顺序也反了。
 * - **名称 / 路径**是**派生值**：`worktree:precheck` 已经算好 `branch` / `path` / `slug`，
 *   产品还有判据禁止渲染层自己拼路径（`.deva/qa/check-worktree-root-ui.cjs`）。
 *   让用户填等于让他把一个已知答案再抄一遍，所以降级成底部一行只读的「建在 …」。
 * - **角色 / 标题 / 工作区根目录**都不属于这次动作：角色来自当前会话上下文，
 *   标题进去能改，根目录是设置页的事。
 *
 * ## 两个可编辑字段：起点 与 分支名（用户 2026-11-27 两次拍板）
 *
 * 原表单让用户填名称与路径、并做「名称改→路径跟着改」的联动（`locationTouched`）。
 * 用户对那个表单的原话是「那个 ui 很垃圾」，形态被定成**一颗按钮 + 点了才浮出的极小浮层、
 * 路径全自动**。所以这里**没有**路径框，路径由 `precheck` 算出、只作底部只读摘要。
 *
 * 但**分支名要能改**，这是同一天稍后的第二次拍板。理由是名字得说明这份工作区在做什么：
 * 拿 `dev` 当起点、分支却还叫 `feat-worktree-redo`，名字与内容对不上，而且建完之后
 * 没有任何改名入口（`worktree:` 通道里没有改名 IPC，设置 › 工作区只显示分支名）——
 * 那就等于永远改不了。所以底部有一个分支名输入框，默认填 `proposeBranch()` 派生出来的提议值。
 *
 * **这个输入框真的决定建出来的分支名**：改名会（防抖 350ms 后）重新走 `precheck`，
 * `submit` 用的是 `precheck` 回显的 `branch`，`git worktree add -b` 用的就是它。
 * 判据 `check-w7-new-worktree.cjs` 有两条硬断言钉住这件事：改名后输入框保留用户写的值、
 * create 收到的 `branch` 就是用户改的那个（反向验证过：把 `submit` 的入参写死成旧名，断言立刻红）。
 *
 * 路径仍然不可编辑，理由在上一节：它由根目录 + slug 算出来，让用户填等于抄答案。
 *
 * ## 为什么「只有起点」也能建出有名字的分支

 * precheck 在 `branch` 为空时**不产出分支名**（它只在给了 `branch` 时校验合法性/重名），
 * 此时 `slug` 恒为 `slugifyBranch('worktree')` = `worktree`（规则见 `shared/worktree-slug.ts`）。而 `addWorktree` 用的是
 * `git worktree add -b <branch>`，**分支名不能为空**。所以这里必须自己派生一个初始分支名：
 * 取 precheck 默认路径的最后一段（那是主进程按 slug + 短 id 算的，已经过 slug 规则），
 * 再过一次与 `slugify()` 同一套字符规则。它不是「渲染层在拼路径」——路径仍一律用
 * precheck 返回的 `path`，这里只是给**分支**取个默认名字；用户可以在底部那个分支名输入框里
 * 改成任意合法名字（`precheck` 会替他校验）。
 *
 * ## 定位与尺寸
 *
 * 挂在 `.cf-composer`（`position: relative`）下、与 `.cf-box` **同级**：
 * 放进 `.cf-box` 里会让 `:focus-within` 把整块输入盒点亮，而焦点此时在浮层的输入框上——
 * 那是个假焦点反馈。浮层 `bottom: calc(100% + 8px)`、宽 340px、无遮罩、点外部收起。
 *
 * ## 校验一律走 `worktree:precheck`
 *
 * 不在渲染层写「路径太长 / 分支已存在 / 目录已存在」这类判断——那会和主进程各算一套（R13）。
 * precheck 无副作用，故在起点变化后防抖调用（350ms + `seqRef` 防竞态，取自被删的
 * `NewSessionDialog` 那一版，逻辑原样保留）。
 *
 * ## dirty 只警示不拦截
 *
 * 既有决定（§7.7 硬要求 ①）：主目录有未提交改动时给一条黄字警示，**主按钮照常可点**，
 * create 直接带 `confirmedDirty: true`。不弹二次确认、不设勾选框——用户点主按钮就是「知道了」。
 */

/** 一次成功探测的结果：precheck 的 ok 结果 + 我们派生出的初始分支名。 */
interface Ready {
  check: WorktreePrecheckOk
  /** 初始分支名（用户可改）。 */
  branch: string
}

/**
 * 提议一个分支名。**只提议，不拍板**：precheck 会校验合法性，撞名时给 `suggestion`。
 *
 * 从**起点分支名**派生而不是从 slug：不带 branch 探测时 `slug` 恒为 `'worktree'`
 * （`slugifyBranch('worktree')`，见 `shared/worktree-slug.ts`），拿它当分支名，每个新工作区都会叫 `worktree`，
 * 第二个就撞名。而起点分支名至少说明了「这份工作区是从哪切出来的」——
 * `feat/worktree-redo` → `feat-worktree-redo`。
 *
 * detached 时没有分支名可用，退化成一个能自证的短名 `detached-<sha7>`。
 */
function proposeBranch(seed: WorktreePrecheckOk): string {
  if (seed.primaryDetached) return branchFromSlug(`detached-${seed.baseSha.slice(0, 7)}`)
  return branchFromSlug(seed.defaultBase || seed.slug)
}

function splitBranches(list: { name: string; remote: string | null; current: boolean }[]): {
  local: string[]
  remote: string[]
  current: string | null
} {
  const local: string[] = []
  const remote: string[] = []
  let current: string | null = null
  for (const b of list) {
    if (b.remote) remote.push(b.name)
    else {
      local.push(b.name)
      if (b.current) current = b.name
    }
  }
  return { local, remote, current }
}

/**
 * 避开已知本地分支：`main` 已存在 → `main-2`、`main-2` 也占了 → `main-3`…
 *
 * 与主进程 `nextBranchName()` 同一套心智（数字后缀递增），但这里**只用来省一次往返**，
 * 最终合法性仍由 precheck 判——所以不需要和它逐字符对齐。
 */
function freeBranch(base: string, taken: string[]): string {
  const set = new Set(taken)
  if (!set.has(base)) return base
  for (let i = 2; i <= 50; i++) {
    const cand = `${base}-${i}`
    if (!set.has(cand)) return cand
  }
  return `${base}-51`
}

/** 名字 → 合法分支名的一段（只去掉明显非法字符，合法性最终由 precheck 的 git check-ref-format 判）。 */
function branchFromSlug(slug: string): string {
  const s = slug
    .trim()
    .replace(/[\s\\/:*?"<>|~^]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return s || 'worktree'
}

export interface NewWorktreePickerProps {
  /** 主目录（会话当前挂的目录）。precheck 以它为 repoRoot。 */
  repoRoot: string
  /** 收起浮层（点取消 / 点外面 / 建好之后）。 */
  onClose: () => void
  /** 建好了：把新目录交回去，由外壳开一条挂在它上面的空白会话。 */
  onCreated: (path: string) => void
}

export function NewWorktreePicker({ repoRoot, onClose, onCreated }: NewWorktreePickerProps): React.JSX.Element {
  const { t } = useI18n()

  /** 起点：既能从候选里选，也能手填。 */
  const [base, setBase] = useState('')
  /**
   * 分支名：**可编辑**，默认是派生的提议值。
   *
   * 用户 2026-11-27 拍板：派生之后要能改。理由是名字要说明这份工作区在做什么——
   * 拿 `dev` 当起点、分支却还叫 `feat-worktree-redo`，名字和内容对不上，事后也没处改
   * （设置 › 工作区只显示分支名，没有改名通道）。
   *
   * 谁说了算：**用户在输入框里敲的字符**永远优先。探测结果只在
   * 「探测时用的名字仍等于输入框里的名字」时才回写（见 `probe` 里的 `setBranch`）——
   * 也就是说探测期间用户又改了名，结果就作废，不会把用户刚敲的字换掉。
   * 反过来，用户没在这段时间动过（参数仍相同）时，主进程的规范化形态会覆盖上去
   * （如 `My Own Name` → `my-own-name`）；这不是「覆盖用户意见」，因为字面相同的就是
   * 用户那一下的输入，只是被规范化。
   */
  const [branch, setBranch] = useState('')
  /* 改名防抖的 timer。独立于防抖 effect 那个：两个触发源不同（起点 vs 名字），
     合用就会互相 clearTimeout，用户改起点和改名字时把对方取消掉。 */
  const nameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [ready, setReady] = useState<Ready | null>(null)
  /* ref 镜子：`submit` 里补探测之后要读**刚写进去**的结果，而 `ready` 的闭包值还是旧的。
     两个必须同时写（下面用 `applyReady` 收口）——只靠 `useEffect` 同步会晚一帧，
     正好落在 `submit` 读它的那一帧上。 */
  const readyRef = useRef<Ready | null>(null)
  const applyReady = useCallback((v: Ready | null): void => {
    readyRef.current = v
    setReady(v)
  }, [])
  /**
   * 失败态保留**结构化**的原因（不是一句拼好的字符串）。
   *
   * 为什么：失败态要按 reason 给可点替代（`path-exists` → 换路径、`branch-exists` → 用后缀）。
   * 早先版本用 `err.includes(t('...'))` 反查 reason，等于把文案当协议——文案一改判断就静默失效，
   * 而且中英切换后必然不匹配。结构化之后文案只用于显示。
   */
  const [fail, setFail] = useState<{ reason: string; message: string; suggestion?: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [listOpen, setListOpen] = useState(false)

  const [branches, setBranches] = useState<{ local: string[]; remote: string[]; current: string | null }>({
    local: [],
    remote: [],
    current: null
  })

  /**
   * 探一次并落状态。三处（防抖 / 「换一个自动路径」/「改用 xxx」）共用**同一个**请求形状：
   * 起点转成 ref、分支名取当前值、路径留空让主进程生成。
   *
   * 抽成一个函数而不是各写一遍：三份请求体一旦有一处漏改（比如某处忘了把起点转成空串），
   * 表现是「换个入口就失败」，而类型系统看不出来——三个字段都是可选 string。
   */
  const probe = useCallback(
    async (branchName: string): Promise<{ ok: boolean; reason?: string; suggestion?: string }> => {
      const res = await window.deva.worktree.precheck({
        repoRoot,
        baseRef: baseRefForIpc(baseRefLabelRef.current, checkRef.current),
        branch: branchName,
        path: ''
      })
      if (res.ok) {
        applyReady({ check: res, branch: res.branch })
        /* 只在**探测用的名字仍是当前输入**时才回写。
           否则会覆盖用户在这段时间里新敲的字符：R3 实测 t=1120ms 输入框被改回 `ab`，
           随后改名防抖又改回来，稳定状态看不出问题，但中间那一下是在跟用户抢输入
           （R3 finding、R3 自查第二项）。主进程可能把名字规范化（如大写转小写），
           所以值不同不等于用户改过——用探测参数比对，不用结果比对。 */
        setBranch((prev) => (prev === branchName ? res.branch : prev))
        setFail(null)
        return { ok: true }
      }
      /*
       * 失败必须**同时清掉 `ready`**，否则主按钮仍可点：
       * `canSubmit` 判的是 `!!ready`，而 `ready` 还是上一次成功的探测结果。
       * 用户敲了个不存在的起点 → 界面显示「起点不存在」→ 按钮亮着 → 点下去用**旧起点**建，
       * 建出来的工作区和他看到的起点不是同一个。这属于「显示的值与实际用的值不是同一个」。
       */
      applyReady(null)
      setFail(toFail(res, t))
      return { ok: false, reason: res.reason, suggestion: res.suggestion }
    },
    [repoRoot, t]
  )

  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  /* ── 打开即聚焦输入框：第一帧就能直接改（原型屏 2 的默认态）。 ── */
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  /* ── 卸载时清掉改名防抖 timer（否则浮层关了还可能对已卸载组件 setState）。 ── */
  useEffect(() => {
    return () => {
      if (nameTimerRef.current) clearTimeout(nameTimerRef.current)
    }
  }, [])

  /* ── 点外面收起。用 pointerdown 而不是 click：
        避免「点浮层内部拖动选文字」被当成点外面。 ── */
  useEffect(() => {
    const onDown = (e: PointerEvent): void => {
      const el = rootRef.current
      if (el && e.target instanceof Node && el.contains(e.target)) return
      onClose()
    }
    // 捕获阶段：外壳里其它浮层（如模型菜单）stopPropagation 时也能收到
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [onClose])

  /* ── Esc 收起。回合/对话框都这个习惯。 ── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (busy) return
      e.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, busy])

  /**
   * 首次探测。用 precheck 的默认值填起点与分支名，**同时解锁受信根**：
   * `git.branches` 首行 `assertInside(dir)`，dir 必须已在受信根内；precheck 末尾会
   * `trustRoot(repoRoot)` + `trustRoot(dirname(path))`，所以先跑一次 precheck
   * 后续的 `git.branches(repoRoot)` 才不会被拒。
   *
   * 只跑一次（`primedRef`）：之后用户改了起点不该被默认值覆盖。
   */
  const primedRef = useRef(false)
  useEffect(() => {
    if (primedRef.current) return
    primedRef.current = true
    void (async () => {
      /*
       * 第一步：不带 branch 探一次，拿「默认起点」与 slug。
       *
       * 为什么要这一次：`precheck` 只在给了 `branch` 时才校验重名，而我们需要知道
       * 主进程眼里「这个仓库的默认起点是哪条」——那是 `defaultBase` / `defaultBaseLabel`，
       * detached 时它还会给出 `HEAD (detached @ sha7)` 这个**不是 ref 的显示串**。
       * 这一次同时登记了受信根（`trustRoot`），后面的 `git.branches` 才不会被 `assertInside` 拒。
       */
      const seed = await window.deva.worktree.precheck({ repoRoot, baseRef: '', path: '' })
      if (!seed.ok) {
        // 连默认态都探测不出来（非 git 仓库 / 没装 git）：直接把原因显示出来。
        setFail(toFail(seed, t))
        setChecking(false)
        const list0 = await window.deva.git.branches(repoRoot).catch(() => [])
        setBranches(splitBranches(list0))
        return
      }

      /* 受信根已在上面那次 precheck 里登记，故这里可以安全取分支清单。 */
      const list = await window.deva.git.branches(repoRoot).catch(() => [])
      const split = splitBranches(list)
      setBranches(split)

      /*
       * 第二步：定一个**不撞名**的初始分支名，再带它探一次。
       *
       * 为什么不直接把 `feat/worktree-redo` 这类名字递进去让主进程撞一次再给建议：
       * 那条路要多一次往返，而且首次打开浮层就显示「这个分支名已存在」的红字——
       * 用户什么都没做错，看到的是个假错误。这里先在本地避开已知分支，
       * 真撞上（并发、或远程同名）再靠 `branch-exists` 那条兜底。
       */
      const proposed = freeBranch(proposeBranch(seed), split.local)
      const res = await window.deva.worktree.precheck({
        repoRoot,
        baseRef: '',
        branch: proposed,
        path: ''
      })
      if (res.ok) {
        applyReady({ check: res, branch: res.branch })
        setBranch(res.branch)
        setBase(res.defaultBaseLabel)
      } else if (res.reason === 'branch-exists' && res.suggestion) {
        // 兜底：主进程知道本地与远程的完整情况，用它给的后缀再试一次。
        setBranch(res.suggestion)
        const retry = await window.deva.worktree.precheck({
          repoRoot,
          baseRef: '',
          branch: res.suggestion,
          path: ''
        })
        if (retry.ok) {
          applyReady({ check: retry, branch: retry.branch })
          setBase(retry.defaultBaseLabel)
        } else setFail(toFail(retry, t))
      } else {
        setFail(toFail(res, t))
        setBranch(proposed)
      }
      setChecking(false)
    })()
  }, [repoRoot, t])

  /* ── 只读路径：来自 precheck，渲染层不拼。分支名已改成可编辑输入框（见底部块）。 ── */
  const summaryPath = ready?.check.path ?? ''

  /**
   * 防抖 precheck（350ms）。`seqRef` 防竞态：连打几个字只认最后一次的结果，
   * 否则慢的那次回来会把新的结果覆盖掉。
   *
   * 起点用 `baseRefLabelToRef` 转一次：界面上显示的是 `defaultBaseLabel`
   * （detached 时是 `HEAD (detached @ sha7)`、普通时是分支名），
   * 而主进程要的是能 `rev-parse` 的 ref。detached 那串不是 ref，必须传空串。
   */
  /**
   * 当前分支名的镜像。
   *
   * 防抖 effect 里读它而**不把 `branch` 放进依赖**：探测结果会 `setBranch(res.branch)`，
   * 若 `branch` 在依赖里，就会「探测 → 改名 → 再探测」自激（多数情况一次后收敛，
   * 但遇到主进程每轮都加后缀时不会收敛）。改起名走 `fixBranch` 那条显式路径。
   */
  const baseRefLabelRef = useRef('')
  const checkRef = useRef<WorktreePrecheckOk | undefined>(undefined)
  useEffect(() => {
    baseRefLabelRef.current = base
  }, [base])
  useEffect(() => {
    checkRef.current = ready?.check
  }, [ready])

  const branchRef = useRef('')
  useEffect(() => {
    branchRef.current = branch
  }, [branch])

  const seqRef = useRef(0)
  const primed = primedRef.current
  useEffect(() => {
    if (!primed) return
    /* 见 `nameMatchesProbe` 的注释：`seqRef` 只用于丢弃过期结果，**不承载门禁**。
       两条探测路径各自推进它、各自在 `finally` 里收 `checking`，谁被推进都不会
       让按钮提前变亮（门禁看名字比对）或永久变灰（`finally` 无条件执行）。 */
    const seq = ++seqRef.current
    const timer = setTimeout(() => {
      setChecking(true)
      void (async () => {
        try {
          await probe(branchRef.current.trim() || branchFromSlug(checkRef.current?.slug ?? 'worktree'))
        } catch (e) {
          /* 与名字路径同理：异常不能只留在控制台，界面要有话说。 */
          reportError('[NewWorktreePicker] 起点探测失败', e)
          if (seq === seqRef.current) setFail({ reason: 'error', message: t('cf.wtpick.reason.error') })
        } finally {
          if (seq === seqRef.current) setChecking(false)
        }
      })()
    }, 350)
    return () => clearTimeout(timer)
    /*
     * 依赖里**不能有** `ready?.check`。
     *
     * `probe()` 成功会 `setReady({ check: res })`——每次都是新对象，而这里又把 `ready?.check`
     * 放进了依赖，于是「effect → probe → setReady → effect」成环，350ms 防抖只限速、不收敛（R1 W7-R1-03）。
     * `ready` 的变化另有 `checkRef` 在跟（上面那个 effect），探测结果与分支名都从 ref 读，
     * 所以这里不需要它。`base` 才是真正的触发源（用户改起点）。
     */
  }, [base, repoRoot, primed, t])

  /* ── 确认：真建。 ── */
  /**
   * 按钮能不能点，只看**输入框里的名字**与**已探测的名字**是否同一个，不看 `checking`。
   *
   * 为什么不能把 `checking` 放进来（R4-01 的根因）：`checking` 有**两个写者**——
   * 名字路径（改名防抖）和起点路径（改起点防抖）各自置真、各自置假，而它们共用一把
   * `seqRef`。任一方向推进 seq，另一方向回来就会被自己的 `seq !== seqRef.current` 判成
   * 「我的结果过期了、不管了」，于是谁都不置假；反过来，某方向**刚**推进 seq 后另一方向
   * 拿到同一个 seq、判为未过期而置假，用户明明刚改了名，按钮却亮了。
   * 实测窗口约 400ms，**与探测耗时无关**（0ms 延迟也有）。
   *
   * 一旦门禁改为「比对名字」，这类问题整类消失：`checking` 降级成纯 UI spinner，
   * 它卡住（探测抛异常）最多让转圈一直转，不会再让按钮永久灰。
   *
   * `branch.trim()` 为空时与 `ready.check.branch` 必然不相等（后者必非空），空名字自然不可提交。
   */
  const nameMatchesProbe = !!ready && branch.trim() === ready.check.branch
  const canSubmit = nameMatchesProbe && !busy

  const submit = useCallback(async (): Promise<void> => {
    if (!ready || busy) return
    const { check } = ready
    /* 名字与探测结果不一致 → 这次探测是旧名字的，`path` 也是按旧名字算的，
       直接建会建出旧名字（R3 finding W7-R3-01 的根因）。
       正常路径下走不到这里（`canSubmit` 已经要求名字与探测结果相等），
       留住它是为了**任何一个**绕过门禁的入口都不会建错名字：键盘 Enter、
       失败态里的可点替代、以及将来新加的入口，都不必各自记得再比一次。
       这也是 P4 反向验证钉住的那一条（还原「改名即置真」后它会红）。 */
    const wanted = branch.trim()
    if (wanted !== check.branch) {
      /*
       * 补探测期间必须 `busy`，**不只是** `checking`。
       *
       * 为什么（R4-02）：只置 `checking` 时输入框仍可编辑，而补探测完成后代码不回查
       * 「名字有没有在这段时间又被改过」，直接拿补探测那次的结果去 create。
       * 实测：输入 `name-alpha` → `name-beta` →（点后 120ms）`name-gamma`，
       * 最终建出 `name-beta` —— 与用户眼前的名字不是同一个。
       *
       * 置 `busy` 让两个输入框与主按钮一起禁用（两个 `<input>` 都有 `disabled={busy}`），
       * 把这段时间的编辑口关上；下面那句回查是**第二重**保险（禁用有边界情况：
       * 组合输入、脚本注入、将来放宽禁用时）。
       *
       * 上一版注释写「置 busy 让输入框禁用」而输入框并没有 `disabled`——挡改名的
       * 其实**只有**回查那一句。R5 finding 指出这个错：后人删回查时会以为禁用还兜着。
       * 现在两个输入框真的禁用了，注释与实现一致；回查仍留着，但它的定位才是「第二重」。
       */
      setBusy(true)
      setChecking(true)
      /*
       * `try/finally` 而不是只挂 `.finally`：`probe` 内部是 IPC，主进程没兜住异常时
       * 渲染层会拿到 rejected promise。只挂 `.finally` 的话 `checking` 会回 false，
       * 但异常继续往上抛、`setBusy(false)` 那行不执行——`busy` 卡在 true，
       * 浮层里除「取消」外全灰。这正是 R4-03 在名字路径上的同一个形态，
       * 只是换到了这里：**任何**置真之后必须有一条无条件释放的路径。
       *
       * 异常本身不吞：`probe` 抛出来说明主进程链路断了，让它在控制台可见，
       * 界面侧同时用 `fail` 给一句「检查失败」，不让用户看到「转圈然后什么都不发生」。
       */
      let r: { ok: boolean; reason?: string; suggestion?: string }
      try {
        r = await probe(wanted)
      } catch (e) {
        reportError('[NewWorktreePicker] 补探测失败', e)
        setChecking(false)
        setBusy(false)
        setFail({ reason: 'error', message: t('cf.wtpick.reason.error') })
        return
      }
      setChecking(false)
      if (!r.ok || !readyRef.current) {
        setBusy(false)
        return
      }
      /* 补探测完成后回查：用户在等待期间可能又改了名（见上）。改名就放弃这次提交，
         让改名路径自己重新探测，用户再点一次按钮。 */
      if (branchRef.current.trim() !== wanted) {
        setBusy(false)
        return
      }
    }
    const fresh = readyRef.current
    if (!fresh) {
      setBusy(false)
      return
    }
    const target = fresh.check
    /*
     * 真建这一段自己也要 `busy`：上面补探测那一支已经置过，这里再置一次是幂等的
     * （同名布尔），不需要区分「谁置的」——两段都保证「一进到这里就禁用」，
     * 而不是让第二段依赖第一段有没有跑过。
     */
    setBusy(true)
    setFail(null)
    /*
     * `create` 也要 `try/finally`（R5 finding）。
     *
     * 这里置了 `busy` 就必须有一条无条件释放的路径——这正是我在上面补探测那段
     * 自己写下的规则，却漏在了这一段。`create` 抛异常时（主进程处理函数没兜住、
     * 进程重启、IPC 通道断开）`busy` 会卡在 true：主按钮永久「正在建…」、
     * 取消键 `disabled={busy}` 点不动、Esc 被 `if (busy) return` 挡住，
     * 用户只能点浮层外面才出得去。
     */
    try {
      const res = await window.deva.worktree.create({
        repoRoot: target.repoRoot,
        baseRef: baseRefForIpc(base, target),
        /* 用探测回显的分支名：它既是我们刚校验过的，也是主进程认可的最终形态。 */
        branch: target.branch,
        path: target.path,
        // 既有决定：dirty 只警示不拦截，用户点主按钮就是「知道了，继续」。
        confirmedDirty: true
      })
      if (res.ok) {
        onCreated(target.path)
        return
      }
      setFail({ reason: res.reason, message: createMessage(res, t) })
    } catch (e) {
      reportError('[NewWorktreePicker] create 失败', e)
      setFail({ reason: 'error', message: t('cf.wtpick.reason.error') })
    } finally {
      setBusy(false)
    }
  }, [ready, busy, base, branch, probe, onCreated, t])

  const dirty = ready?.check.dirtyCount ?? 0
  const tooMany = ready?.check.softWarn === 'many-worktrees'

  /* ── 候选：按用户输入过滤（能选也能手填——输入框本身也是输入源）。 ── */
  const q = base.trim().toLowerCase()
  const shownLocal = useMemo(
    () => (q ? branches.local.filter((b) => b.toLowerCase().includes(q)) : branches.local),
    [branches.local, q]
  )
  const shownRemote = useMemo(
    () => (q ? branches.remote.filter((b) => b.toLowerCase().includes(q)) : branches.remote),
    [branches.remote, q]
  )
  const detachedLabel = ready?.check.primaryDetached ? ready.check.defaultBaseLabel : null
  /** detached 那条候选只在没有输入过滤、或用户正好在搜 HEAD 时出现。 */
  const showDetached = !!detachedLabel && (!q || detachedLabel.toLowerCase().includes(q))

  const pick = (b: string): void => {
    setBase(b)
    setListOpen(false)
    // 选起点**不**改分支名：两者是独立字段，改起点不该悄悄把用户/主进程定的名字换掉。
    inputRef.current?.focus()
  }

  const fixPath = (): void => {
    /* 「换一个自动路径」：`path` 传空串让主进程重新按当前时刻生成一个。
       **绝不覆盖、绝不删除已有目录**（A22）——主进程在 0.7 遇到已存在只会拒绝，
       我们能做的只是换一个名字再试。 */
    seqRef.current++
    void probe(branchRef.current.trim() || branchFromSlug(checkRef.current?.slug ?? 'worktree'))
  }

  const fixBranch = (): void => {
    /*
     * A23：分支重名**不静默复用**，而是给一个可点的替代名（`precheck` 的 failure 带
     * `suggestion`，由 `nextBranchName()` 算：`xxx` → `xxx-2`，`xxx2` → `xxx3`）。
     * 点一下就用它重探——不改用户在起点框里选的东西，只换名字。
     */
    if (!fail?.suggestion) return
    const name = fail.suggestion
    setFail(null)
    void probe(name)
  }

  return (
    <div className="wtpick" ref={rootRef} role="dialog" aria-modal="false" aria-label={t('cf.wtpick.lead')}>
      <div className="wtpick__lead">
        <GitBranch size={12} />
        {t('cf.wtpick.lead')}
      </div>

      {/* 起点：能选（下面候选）也能手填（这个输入框） */}
      <div className="wtpick__field">
        <input
          ref={inputRef}
          className="cf-input"
          value={base}
          disabled={busy}
          placeholder={t('cf.wtpick.basePlaceholder')}
          spellCheck={false}
          autoComplete="off"
          role="combobox"
          aria-expanded={listOpen}
          aria-controls="wtpick-list"
          onChange={(e) => {
            setBase(e.target.value)
            setListOpen(true)
          }}
          onFocus={() => setListOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && canSubmit) void submit()
          }}
        />
      </div>

      {listOpen && (
        <div className="wtpick__list" id="wtpick-list" role="listbox">
          {showDetached && (
            <>
              <div className="select-menu__group">{t('cf.wtpick.groupDetached')}</div>
              <div
                className={`select-menu__opt${sameRef(base, detachedLabel!) ? ' is-active' : ''}`}
                role="option"
                aria-selected={sameRef(base, detachedLabel!)}
                onClick={() => pick(detachedLabel!)}
              >
                <span className="select-menu__main">
                  <span className="select-menu__name">{detachedLabel}</span>
                  <span className="select-menu__sub">{t('cf.wtpick.detached').replace('{sha}', ready!.check.baseSha.slice(0, 7))}</span>
                </span>
                {sameRef(base, detachedLabel!) && <Check size={13} className="wtpick__on" />}
              </div>
            </>
          )}
          {shownLocal.length > 0 && <div className="select-menu__group">{t('cf.wtpick.groupLocal')}</div>}
          {shownLocal.map((b) => (
            <div
              key={`l:${b}`}
              className={`select-menu__opt${base === b ? ' is-active' : ''}`}
              role="option"
              aria-selected={base === b}
              onClick={() => pick(b)}
            >
              <span className="select-menu__main">
                <span className="select-menu__name">{b}</span>
                {b === branches.current && (
                  <span className="select-menu__sub">
                    {t('cf.wtpick.currentBranch').replace('{sha}', ready?.check.baseSha.slice(0, 7) ?? '')}
                  </span>
                )}
              </span>
              {base === b && <Check size={13} className="wtpick__on" />}
            </div>
          ))}
          {shownRemote.length > 0 && <div className="select-menu__group">{t('cf.wtpick.groupRemote')}</div>}
          {shownRemote.map((b) => (
            <div
              key={`r:${b}`}
              className={`select-menu__opt${base === b ? ' is-active' : ''}`}
              role="option"
              aria-selected={base === b}
              onClick={() => pick(b)}
            >
              <span className="select-menu__main">
                <span className="select-menu__name">{b}</span>
              </span>
              {base === b && <Check size={13} className="wtpick__on" />}
            </div>
          ))}
          {shownLocal.length === 0 && shownRemote.length === 0 && !showDetached && (
            <div className="wtpick__empty">{t('cf.wtpick.basePlaceholder')}</div>
          )}
        </div>
      )}

      {/* 失败：按 reason 给可点替代（不看文案——文案不是协议） */}
      {fail && (
        <div className="wtpick__err" role="alert">
          <TriangleAlert size={14} />
          <div>
            <div>{fail.message}</div>
            {fail.reason === 'path-exists' && (
              <button type="button" className="wtpick__fix" onClick={fixPath}>
                {t('cf.wtpick.fixPath')}
              </button>
            )}
            {fail.reason === 'branch-exists' && fail.suggestion && (
              <button type="button" className="wtpick__fix" onClick={fixBranch}>
                {t('cf.wtpick.fixBranch').replace('{name}', fail.suggestion)}
              </button>
            )}
          </div>
        </div>
      )}
      {/* dirty 只警示不拦截：黄字说明，主按钮照样可点 */}
      {dirty > 0 && (
        <div className="wtpick__warn">
          <TriangleAlert size={14} />
          <div>
            <div>{t('cf.wtpick.dirty').replace('{n}', String(dirty))}</div>
            <div className="wtpick__warnsub">{t('cf.wtpick.dirtySub')}</div>
          </div>
        </div>
      )}
      {tooMany && (
        <div className="wtpick__warn">
          <TriangleAlert size={14} />
          <div>{t('cf.wtpick.many').replace('{n}', String(ready?.check.existingCount ?? 0))}</div>
        </div>
      )}
      {checking && (
        <div className="wtpick__checking">
          <Loader2 size={13} className="cf-spin" />
          {t('cf.wtpick.checking')}
        </div>
      )}

      {/* 底部块：分支名输入 + 只读路径 + 动作行 */}
      <div className="wtpick__foot">
        {/* 分支名可编辑（用户 2026-11-27 拍板）：默认是派生的提议值，想改就改。
            用 .cf-input 而不是手写 input——后者会露出橙色浏览器默认聚焦框。 */}
        <label className="wtpick__namefield">
          <span className="wtpick__namelabel">{t('cf.wtpick.nameLabel')}</span>
          <input
            className="cf-input wtpick__nameinput"
            value={branch}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              const v = e.target.value
              setBranch(v)
              /* 按钮在下一帧就会因 `nameMatchesProbe` 为 false 而变灰，**不靠 `checking`**。
                 `checking` 只负责转圈：名字一变就让它立刻为 true，这样用户能马上看到
                 「正在核对」，而不是先静默 350ms 再转。它不再参与门禁（见 `nameMatchesProbe`
                 的注释），所以这里置早置晚都不会让按钮提前亮或永久灰。 */
              const name = v.trim()
              if (!name) {
                /* 名字清空：不需要转圈，而且空名字本身就不满足 `nameMatchesProbe`
                   （空串必不等于 `ready.check.branch`），按钮自然灰。 */
                setChecking(false)
                return
              }
              setChecking(true)
              if (nameTimerRef.current) clearTimeout(nameTimerRef.current)
              nameTimerRef.current = setTimeout(() => {
                /* 只用来丢弃过期结果（避免旧探测把新状态覆盖回去）。
                   **不再靠它控制门禁**：`checking` 已不参与 `canSubmit`（见那里的注释），
                   所以两个方向各自推进 seq 都不会让按钮提前变亮或永久变灰。 */
                const seq = ++seqRef.current
                void (async () => {
                  try {
                    /* 传名字而不是让 `probe` 读 `branchRef`：`setBranch` 还没落地，ref 是旧值。 */
                    await probe(name)
                  } catch (e) {
                    /* R4-03：这一支原先没有 `catch`/`finally`。`probe` 内部是 IPC，
                       主进程没兜住时渲染层拿到 rejected promise，于是 `checking` 永久为 true
                       （旧实现里等于按钮永久灰、`fail` 还是 null，用户没有任何提示）。
                       现在 `checking` 不参与门禁，卡住也不会灰按钮；这里再把它放平、
                       并把「检查失败」显式说出来，免得用户只看到一次失败的转圈。 */
                    reportError('[NewWorktreePicker] 改名探测失败', e)
                    if (seq === seqRef.current) setFail({ reason: 'error', message: t('cf.wtpick.reason.error') })
                  } finally {
                    if (seq === seqRef.current) setChecking(false)
                  }
                })()
              }, 350)
            }}
            /* 名字清空后**不做任何回填**。
               上一版这里写「删光就恢复成 precheck 给的名字」，实际行为是：用户清空 →
               按钮变灰（对的）→ 鼠标点按钮 → `onBlur` 抢先回填旧名 → 按钮重新变亮 →
               同一次点击把**旧名**建了出来。用户看到「空、不能建」，发生的是「悄悄用旧名建了」
               （R3 finding W7-R3-03）。
               试过的修法不够：`relatedTarget` 判「焦点是不是移到主按钮」——点 `disabled`
               按钮时浏览器不迁移焦点，`relatedTarget` 是 null，判不出来（实测按钮照建）。
               所以这里直接不回填：名字空着就是空着，按钮灰着，用户想建就自己写。
               代价是「删光后没有一键恢复提议名」——但提议值本来就预填在框里，
               删掉它是用户的明确动作，不该被程序悄悄撤销。 */
          />
        </label>
        {/* 路径仍只读：它由 precheck 按根目录 + slug 算，渲染层不拼（A22 不许覆盖已有目录） */}
        <div className="wtpick__sum">
          <span title={summaryPath || undefined}>
            {t('cf.wtpick.pathLabel')} <b>{summaryPath || '…'}</b>
          </span>
        </div>
        <div className="wtpick__acts">
          <button type="button" className="btn btn--primary btn--sm" disabled={!canSubmit} onClick={() => void submit()}>
            {busy && <Loader2 size={13} className="cf-spin" />}
            {busy ? t('cf.wtpick.creating') : t('cf.wtpick.create')}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={onClose}>
            {t('cf.wtpick.cancel')}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 界面上显示的起点 → 传给 precheck/create 的 `baseRef`。
 *
 * `precheck.ts` 的 `defaultBase` 在 detached 时是**完整 SHA**，而界面显示的
 * `defaultBaseLabel` 是 `HEAD (detached @ sha7)`——那不是 ref，`rev-parse` 解析不了。
 * detached 且用户没改过起点时传**空串**（空串的语义就是「用主目录此刻的 HEAD」，
 * 见 `precheck.ts` 的 `const baseRef = (req.baseRef ?? '').trim() || 'HEAD'`）。
 */
function baseRefForIpc(label: string, check?: WorktreePrecheckOk): string {
  if (!check) return label.trim()
  if (check.primaryDetached && sameRef(label, check.defaultBaseLabel)) return ''
  return label.trim()
}

function sameRef(a: string, b: string): boolean {
  return a.trim() === b.trim()
}


/** precheck 失败原因 → 文案。未知码原样显示，不吞掉（主进程新增原因时界面仍能显示）。 */
function precheckMessage(res: WorktreePrecheckFail, t: (k: string) => string): string {
  /*
   * `path-outside-root` 优先用主进程的 `message`：那里带着**当前根的实际路径**。
   * 为什么这一条特殊：`path-inside-repo` 用户知道仓库在哪，而这个不告诉他根在哪就无从修改。
   * 若这里用 i18n 文案盖掉 message，根路径就丢了——需求 §7.3 / A6 专门守这一点。
   */
  if (res.reason === 'path-outside-root' && res.message) return res.message
  const key = `cf.wtpick.reason.${res.reason}`
  const mapped = t(key)
  /*
   * 不把 `suggestion` 拼进文案：`branch-exists` 时下面会有一颗「改用 xxx」的可点按钮，
   * 拼一句「（xxx-2）」既重复、又像是「已经这么做了」。替代必须是**可点**的，
   * 而不是一句读得懂却点不动的话。
   */
  return mapped === key ? res.reason : mapped
}

/**
 * precheck 的失败 → 界面用的结构化失败态。
 *
 * `reason` 原样留着，供渲染时决定「给不给可点替代」；`message` 只用于显示。
 * 两者分开是刻意的：早先我用「在拼好的文案里 includes 某句词条」反查 reason，
 * 那是把文案当协议——文案一改就静默失效，中英切换后必然不匹配。
 */
function toFail(
  res: WorktreePrecheckFail,
  t: (k: string) => string
): { reason: string; message: string; suggestion?: string } {
  return { reason: res.reason, message: precheckMessage(res, t), suggestion: res.suggestion }
}

/** create 失败原因 → 文案。主进程给了 `message`（含人话说明），优先用它；没有才回落原因码。 */
function createMessage(res: WorktreeCreateFail, t: (k: string) => string): string {
  if (res.message) return res.message
  const key = `cf.wtpick.reason.${res.reason}`
  const mapped = t(key)
  return mapped === key ? res.reason : mapped
}
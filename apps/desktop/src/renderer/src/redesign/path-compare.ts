/**
 * 路径比较与外层「该建在哪棵主检出上」的推导。
 *
 * ## 为什么单独一个文件（而不是放在 `shell-common.tsx` 里）
 *
 * 这里是**纯函数**，没有任何 React / i18n / store 依赖。放在 `shell-common.tsx` 里会被那串
 * 顶层 import（`useI18n`、`humation`、`store/profile`）绑在一起，后果有两个：
 *
 * 1. 判据想单独测 `resolveWorktreeRepoRoot` 时，不得不把整条依赖链拉进浏览器入口，
 *    而 `shell-common` 的顶层代码会跑在 `window.deva` 建好之前——实测把
 *    `window.__calls` 冲成 undefined，整套判据挂掉（`check-w7-new-worktree.cjs` P3）。
 * 2. 这段逻辑是「点错就悄悄长出一棵 n 层树」的地方，越该能单独喂输入验证。
 *
 * `shell-common.tsx` 保留转发导出，调用方的 import 不用改。
 */

/** 路径末段（跨平台）。 */
export function basename(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p
}

/** 是否同一路径：忽略末尾分隔符；Windows 下不分大小写、不分正反斜杠。 */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const s = p.replace(/[\\/]+$/, '')
    return window.deva.platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s
  }
  return norm(a) === norm(b)
}

/**
 * 「＋ 新工作区」该建在哪棵主检出上（A7：**永远从主检出取 HEAD**）。
 *
 * 推导顺序，每一步都在解一个具体的错：
 *
 * 1. **刚由浮层建出来的那个目录**：同步记下的 `fresh`，优先于快照。
 *    没有这条就有了 n 层树：建完 `refreshWorktrees()` 还是异步在途，
 *    用户立刻再点时 `viewOf` 返回 null → 落到第 3 步 → 把刚建出的 worktree 当主检出
 *    → `git worktree add` 在工作区里再 add 一层（**git 不报错**，只悄悄长树）。
 * 2. 当前目录若是**已记录的工作区**，取它记着的 `repoRoot`。
 * 3. 都没有 → 它就是那棵树。
 *
 * @param focus 当前会话挂着的目录（`focusRoot`）
 * @param fresh 刚建出来的 `{path, repoRoot}`，没有则 null
 * @param hit   `viewOf(focus)` 的结果，查不到则 null
 * @param activeProjectPath 当前打开的项目的目录（`focus` 为空时用）
 */
export function resolveWorktreeRepoRoot(args: {
  focus: string | null
  fresh: { path: string; repoRoot: string } | null
  hit: { repoRoot?: string | null } | null
  activeProjectPath: string | null
}): string | null {
  const { focus, fresh, hit, activeProjectPath } = args
  if (!focus) return activeProjectPath
  if (fresh && samePath(fresh.path, focus)) return fresh.repoRoot
  if (hit?.repoRoot) return hit.repoRoot
  return focus
}
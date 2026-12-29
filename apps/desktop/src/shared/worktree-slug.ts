/**
 * worktree 分支名 → 目录 slug 的规则（主进程 worktree 命名与 dev-mock 预览共用一份口径）。
 *
 * 为什么放 shared：这份规则主进程（`main/services/worktree/paths.ts` 的 `slugifyBranch`，供
 * create / precheck / team-worktree 用）和渲染层 dev-mock（`renderer/src/dev-mock/group-mock.ts` 的
 * `slugOfTeam`，预览里团队名生成 `team/<slug>` 分支）都要用——两边各抄一份，改一边另一份就静默漂。
 * 纯函数、无环境依赖（只用 `String.normalize` 与正则，不碰 fs / path / process），所以能进 `shared/`；
 * 主进程侧原来的 `paths.ts` 保留同名委托导出，调用点一行不改。
 */

/**
 * 分支名 → 目录 slug（worktree spec §6.3，严格按序）。
 *
 * 为什么必须扁平化（`feat/x` → `feat-x`）：目录名里的 `/` 会造成额外层级，破坏
 * `<repoKey>/<slug>-<shortid>` 的两层结构，也让「worktree 根下一层」的判断失效。
 * 分支名本身保留用户原样——只有目录 slug 被扁平化。
 */
export function slugifyBranch(name: string): string {
  let s = name
    // 1. Unicode 规范化：避免视觉相同、码点不同的名字生成不同 slug
    .normalize('NFC')
    // 2. 小写：Windows/macOS 路径大小写不敏感，只差大小写的两个 slug 会撞同一目录
    .toLowerCase()
    // 3. 非 [a-z0-9._-] 的连续片段 → '-'（含中文、空格、`~^:?*[\`、`@{` 等）
    .replace(/[^a-z0-9._-]+/g, '-')
    // 4. 连续 '-' 折叠；去首尾 '-' 与 '.'（git 分支名不得以 '.' 结尾、不得以 '-' 开头）
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    // 5. '..' → '.'；去掉 '\'（兜底 git 的其余 ref 规则）
    .replace(/\.{2,}/g, '.')
    .replace(/\\/g, '')
  // 6. 空（例如纯中文）→ 'worktree'
  if (!s) s = 'worktree'
  // 7. 截断到 40 个字符，再重新执行第 4 步（截断可能留下尾部 '-'）
  if (s.length > 40) s = s.slice(0, 40).replace(/[-.]+$/, '')
  if (!s) s = 'worktree'
  return s
}

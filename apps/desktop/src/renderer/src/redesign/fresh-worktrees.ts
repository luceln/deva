/**
 * 「＋ 新工作区」刚建出来的目录 → 它的主检出。组件级实现，从 `ChatFirstShell` 组件体里抽出来。
 *
 * ## 为什么需要这份记忆
 *
 * `worktreeRepoRoot` 靠 `useWorktree().viewOf(focus)` 判断「当前目录是不是工作区」，而 `viewOf` 读的是
 * store 快照、`refreshWorktrees()` 是异步 IPC。建完立刻再点一次，快照还没回来 → `viewOf` 返回 null →
 * 落到「直接用它」那一支，把刚建出的 worktree 当成主检出 → `git worktree add` 在工作区里再 add 一层
 * （**git 不报错**，只会悄悄长出一棵 n 层树）。刚建完时这份记忆是唯一能挡住它的东西。
 *
 * ## 为什么是 Map 而不是单个值（R2 finding W7-R2-02）
 *
 * 只留最近一个时，「建完 A → 又建 B → 回到 A 再点」这一串里，记忆里是 B、焦点是 A，匹配不上就退化成
 * A 自己，同样长出 n 层。记全部之后每个建过的目录都能认出来。条目数就是用户这一次建过的工作区数，
 * 几个而已，不需要淘汰。
 *
 * ## 为什么抽成独立文件
 *
 * 以前这段藏在 `ChatFirstShell` 组件体内，`import` 不出来，判据（`.deva/qa/check-w7-new-worktree.cjs`
 * 的 P7a/P7b）只能断言源码字面形状 + 复刻一段遍历逻辑，对「形状对、语义错」没有鉴别力（R5 实测把
 * `repoRoot: root` 改成 `repoRoot: p`，P7a 三条正则全绿）。抽到这里之后判据能直接 import 真身跑行为。
 *
 * 归类：不是纯函数也不该进 `shared/`（只有渲染层用），故留在 `redesign/`，与 `path-compare.ts` 同层。
 */
import { useRef } from 'react'
import { samePath } from './path-compare'

/** 一条记忆：建出来的目录 → 它的主检出。 */
export interface FreshWorktreeEntry {
  path: string
  repoRoot: string
}

/** 记忆表：目录 → 主检出。键是建出来的目录，值是这条目录所属的主检出。 */
export type FreshWorktreeMap = Map<string, string>

/** 记下刚建出来的目录属于哪棵主检出（直接写进同一个 Map，跨渲染保留）。 */
export function rememberFreshWorktree(map: FreshWorktreeMap, path: string, repoRoot: string): void {
  map.set(path, repoRoot)
}

/**
 * 在记忆表里找与 `focus` 同一路径的那条；没有则 null。
 *
 * 逐条按 `samePath` 比（它已处理 Windows 大小写与斜杠方向），不自己再写一份归一化——那是第二套规则。
 */
export function findFreshWorktree(map: FreshWorktreeMap, focus: string | null): FreshWorktreeEntry | null {
  if (!focus) return null
  for (const [p, root] of map) {
    if (samePath(p, focus)) return { path: p, repoRoot: root }
  }
  return null
}

/** 组件用的两个动作：建完记一条、需要时按焦点查一条。 */
export interface FreshWorktrees {
  remember: (path: string, repoRoot: string) => void
  find: (focus: string | null) => FreshWorktreeEntry | null
}

/**
 * 组件级 hook：把上面那份 Map 挂到组件的生命周期上（一个组件实例一份，跨渲染不重建）。
 *
 * 返回的对象引用恒定（只在首次渲染创建一次），所以调用方的 `useMemo` 可以把它放进依赖而不引发重算。
 */
export function useFreshWorktrees(): FreshWorktrees {
  const ref = useRef<FreshWorktrees | null>(null)
  if (ref.current === null) {
    const map: FreshWorktreeMap = new Map<string, string>()
    ref.current = {
      remember: (path, repoRoot) => rememberFreshWorktree(map, path, repoRoot),
      find: (focus) => findFreshWorktree(map, focus)
    }
  }
  return ref.current
}

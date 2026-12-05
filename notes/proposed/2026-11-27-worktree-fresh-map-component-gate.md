# 把「建过的每个工作区都记得」这条判据升级到组件层（W8 做）

- 状态：**提案**，未落地
- 相关实现：`apps/desktop/src/renderer/src/redesign/ChatFirstShell.tsx` 的 `freshWorktreesRef`
- 现有判据：`.deva/qa/check-w7-new-worktree.cjs` 的 P7a / P7b
- R5 审查报告：`.loop/artifacts/W7/review-r5.md`

## 现状是什么

「刚建完的工作区属于哪个主检出」这件事，产品里由 `freshWorktreesRef`（一个 `Map<目录, 主检出>`）
局部于 `ChatFirstShell` 组件体内维护。刚建完时 store 的 worktree 快照还没回来，这段记忆是唯一
能挡住「把刚建的 worktree 当成主检出再 add 一层、悄悄长出 n 层树」的东西。

它在组件体内，**import 不出来**。现在的判据是两段拼起来的：

- **P7a（静态正则）**：断言产品源码里是 `new Map<string,string>()`、按 `samePath` 逐条比、
  `repoRoot` 取 `root` 不取 `p`、写入时右侧是 `worktreeRepoRoot ?? path`。
- **P7b（复刻）**：用真的 `resolveWorktreeRepoRoot` + 真的 `samePath`，**照抄**那段遍历逻辑，
  跑「建 A → 建 B → 回到 A」，断言解析到主检出。

## 为什么不够

R5 审查实测（`probe-r5-*`）：P7a 的三条正则**对语义错没有鉴别力**。
`if (samePath(p, focus))` 改成 `if (false && samePath(...))` 三条正则全 true；
`repoRoot: root` 改成 `repoRoot: p`（**就是这条记忆要防的那个原始缺陷**）也三条全 true。

R5 之后补了两条语义守卫（方向 + 短路），这两类变异现在能抓到了。但根本问题还在：
**正则断言的是源码的字面形状，不是它跑起来的行为**。而 P7b 是复刻，验的是「这个形状理论上
能解决三步序列」，不是「产品跑起来真的这么做」。两者组合无法覆盖「代码形状对、语义微妙地错」。

## 打算怎么做（W8）

W8 是两层树视图，本来就要重写这块的**展示**逻辑。届时一并把判据升到组件层：

挂整棵 `ChatFirstShell`（R3 审查已验过可行），把 `window.deva.worktree.list` 桩成
**永远返回空快照**——这正是「刚建完、快照未回」的真实形态，此时 `viewOf` 恒 null。
然后走三步序列：建 A → 建 B → 把焦点回到 A，直接断言渲染出来的树形/主检出归属。

## 替代方案与被否掉的

| 方案 | 为什么否掉 |
| --- | --- |
| 现在（W7）就升到组件层 | 挂整棵 `ChatFirstShell` 要桩的任务/工作区/Dialog/设置面板比 picker 多一个数量级；W8 会重写这块展示逻辑，现在写的桩 W8 就得重写一遍 |
| 把这段逻辑抽成可 import 的纯函数 | 最优解，但抽出来要动 `ChatFirstShell` 的数据流（它现在读 `currentBinding`、`viewOf`、`activeProject`），属于 W8 重写的范围。W8 若自然抽出，这条提案可解 |
| 只留 P7a 正则、删掉 P7b | P7b 至少证明「三步序列确实能被 Map 结构解决」，且带一条「单槽位会给出不同答案」的鉴别力对照；删了什么都不剩 |
| 接受现状，不记这条 | 那 P7a 的局限就只存在于审查报告里，而 `.loop/` 是被 gitignore 的——下一个人看不到 |

## 后果

- 现在接受：W7 期间这条语义主要靠「两条补充的语义正则 + P7b 复刻」守着，**不是**组件层实证。
- W8 之前如果有人改 `freshWorktreesRef`，P7a 能拦住形状与方向的错，但拦不住更微妙的语义错。
- W8 落地后，P7a 可以退化成「快速失败的前哨」，真正的守门交给组件层序列。

## 怎么验证这条提案做完了

1. 判据里出现「挂整棵 `ChatFirstShell` + `worktree.list` 返回空快照 + 三步序列」的用例
2. 把 `freshWorktreesRef` 改回单槽位（`useRef<string|null>`），该用例**红**
3. 把 `repoRoot: root` 改成 `repoRoot: p`，该用例**红**（这是 P7a 现在必须靠正则才拦住的那个）
4. 上面两条变异在**只跑 P7a** 的情况下应当不再被依赖
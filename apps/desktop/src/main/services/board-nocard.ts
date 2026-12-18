/**
 * 看板 · 「没有这张卡」的唯一文案（#93）。
 *
 * ## 为什么要单独一个文件
 *
 * 「卡不存在」的回执原先散在十几个写入口（`board-store` 的 `writableCard`、`board-card` 的删卡 /
 * 结项、`board-archive` 的恢复 / 重开、`board-claim` 的确认草稿、`board-checks` 的测试门、
 * `board-advance` 的推进预检、`board-closeout-launch`、`board-target`、`board-correction`…），
 * 每处各写一句 `没有这张卡：${id}`。只写这一句的后果：模型要么重试同一个 id，要么改用
 * `node -e` 直读 board.json 自己翻（#91 的起因之一）。所以文案本身要带下一步，且**只能有一份**
 * ——十几处各写一份，迟早有几处漂回「卡不存在」。
 *
 * 依赖方向：本文件**不 import 任何东西**（纯字符串），谁都能引，不会成环。
 * `tools.ts` 的读工具与 `board-*.ts` 的写入口共用这里的同一份。
 *
 * ## 两种查法各一份
 *
 *  - `noCardContent(cardId)`：按 `cardId`（uuid）查不到。下一步说清「id 是 uuid，不是 `#序号`」，
 *    这是模型最容易错的一点；
 *  - `noCardSeqContent(seq)`：按 `#序号` 查不到（`board_get` 的 seq 查法、提交信息里的
 *    `Deva-N` 自动留痕）。这条要说的是「序号查要同时给 project」。
 *
 * `noCardHint()` / `noCardSeqHint()` 只给「下一步」那半句：有的入口要保留自己的第一句
 * （`归类不存在：x`、`没有源卡：x`、`测试命令跑完了，但…`），但下一步仍然是同一份。
 */

/** 「怎么找到这张卡」的下一步（按 uuid 查不到时用）。 */
export function noCardHint(): string {
  return (
    '下一步：用 `board_search`（按标题 / 关键词 / `#序号`）或 `board_list` 找到它，把回执里的 `id`（uuid）原样传进来。' +
    '`id` 不是 `#序号`；只有 `board_get` 支持按 `seq` + `project` 查。'
  )
}

/** 按 `cardId` 查不到卡时的完整回执：一句「没有」+ 下一步。 */
export function noCardContent(cardId: string): string {
  return `没有这张卡：${cardId}\n${noCardHint()}`
}

/** 「怎么按卡号找」的下一步（按 `#序号` 查不到时用）。 */
export function noCardSeqHint(): string {
  return '下一步：序号查要同时给 project；用 `board_list`（project + column）看这个项目有哪些卡。'
}

/** 按 `#序号` 查不到卡时的完整回执。 */
export function noCardSeqContent(seq: number): string {
  return `没有序号为 ${seq} 的卡。${noCardSeqHint()}`
}

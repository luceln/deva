/**
 * 卡详情的「功能点」区块：把这张卡要做的事拆成一条条可勾的清单。
 *
 * ## 为什么单独一个文件
 *
 * 原来这三块（清单 / 勾选 / 加一条）长在 `BoardCardDetail.tsx` 里，那个文件已经 1260 行，
 * 远超 AGENTS.md 的 800 行硬线。分出来还顺带解决一件事：真值换了。
 *
 * ## 真值在哪（这条别改回去）
 *
 * **真值是 `card.features` 字段，不是描述正文里的 `- [ ]`。**
 *
 * 早期做法是把描述正文当清单解析（`board-shared.ts` 的 `taskItems` / `toggleTaskItem`），
 * 问题有三个：① 描述是给人读的叙述，混进一堆勾选框之后读不成句子；② 每次勾一下都要
 * 重写整段描述，两个人同时改不同条目会互相覆盖；③ 按下标记条目，删掉中间一条就全指错。
 *
 * 现在按 `id` 局部改（`taskboard:feature-write`，见 `shared/board-protocol.ts` 的
 * `BoardFeatureWriteAction`），一次只动数组里一个元素。存量正文由主进程载入期一次性迁移
 * （`board-features.ts` 的 `migrateFeaturesIntoFields`）。
 *
 * ## 三种状态
 *
 * `todo` / `done` / `dropped`。`dropped`（不做）**也算了结**，与工作项的 `childState` 同口径，
 * 所以进度是 `(done + dropped) / total`（主进程 `featureProgress` 就是这个算法）。
 *
 * `dropped` 不参与勾选切换：把「决定不做」勾成「做完」会让进度和结项结论都撒谎，
 * 服务层也拒（`toggleFeature` 返回 `invalid`）。要复活走「恢复」。
 *
 * ## 样式从哪来
 *
 * 一行都不新造：列表 `.bd__fplist` / `.bd__fpitem` / `.bd__fprow` / `.bd__fpbox` /
 * `.bd__fptext.is-done` 是 `board.css` 里既有的功能点行（原工作项「功能点」用），
 * 计数用 `.bd__stepcount`，加一条用 `.bd__stepadd` + `.cf-input` + `.btn`，
 * 空态用 `.cf-empty`，错误行用 `.cf-setrow__note--warn`。`dropped` 的区分只加一个
 * `is-dropped` 修饰类（在同一套 `.bd__fptext` 上），不另起一套行结构。
 */
import { useState } from 'react'
import { Ban, Undo2, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { useImeComposing } from './use-ime-composing'
import type { BoardFeaturePoint, BoardFeatureWriteAction } from './board-api'

/** 写一条的结果由上层转成布尔：`false` 时本组件把失败提示挂出来（文案由上层 toast 同口径给）。 */
export type FeatureWrite = (action: BoardFeatureWriteAction) => Promise<boolean>

/**
 * 进度：`(done + dropped) / total`；`null` = 一条都没有（标题旁不显示 `0/0`）。
 *
 * 与主进程 `board-features.ts` 的 `featureProgress` **同一算法**。没有直接 import 它：
 * 那是 `main/` 的模块，渲染层不能跨进程 import 主进程代码。
 */
function progressOf(features: readonly BoardFeaturePoint[]): { settled: number; total: number } | null {
  if (!features.length) return null
  const settled = features.filter((f) => f.status === 'done' || f.status === 'dropped').length
  return { settled, total: features.length }
}

export function BoardCardFeatures({
  features,
  onWrite,
  readOnly = false
}: {
  /** 这张卡的功能点。**是快照**：写入后由上层刷新，本组件不做乐观更新（见下）。 */
  features: readonly BoardFeaturePoint[]
  onWrite: FeatureWrite
  /** 归档等只读场景：不给勾选、改文本、删除、加一条的入口。 */
  readOnly?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  /* 三个「回车提交」输入框共用一份输入法合成态（中文输入时回车是选词，不是提交）。 */
  const ime = useImeComposing()
  /* 正在就地改文本的那条 id；`null` = 没有在改。同一时刻只改一条。 */
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  /* 正在填「不做」原因的那条 id。 */
  const [droppingId, setDroppingId] = useState<string | null>(null)
  const [dropReason, setDropReason] = useState('')
  /* 加一条的输入。 */
  const [adding, setAdding] = useState('')
  const [busy, setBusy] = useState(false)

  const progress = progressOf(features)

  /**
   * 统一发一次写。
   *
   * **不做乐观更新**：功能点是「一人改、多人看」的数据，本地先改再回滚会在两个人同时改
   * 时闪一下别人的值。写成功由上层 `reload()` 带新快照回来，写失败由上层 toast 说明原因
   * （`BoardPane.applyWrite` 同口径），本组件只负责把编辑态收回。
   */
  async function write(action: BoardFeatureWriteAction): Promise<boolean> {
    if (busy) return false
    setBusy(true)
    try {
      return await onWrite(action)
    } finally {
      setBusy(false)
    }
  }

  async function submitAdd(): Promise<void> {
    const text = adding.trim()
    if (!text) return
    if (await write({ action: 'add', text })) setAdding('')
  }

  /** 进入就地改文本。`draft` 一起带进去，取消时不必再读一遍。 */
  function beginEdit(f: BoardFeaturePoint): void {
    setEditingId(f.id)
    setDraft(f.text)
    setDroppingId(null)
  }

  async function submitEdit(f: BoardFeaturePoint): Promise<void> {
    const text = draft.trim()
    /* 没改 / 改成空：直接退出，不发请求（服务层也会把空文本判成 invalid）。 */
    if (!text || text === f.text) {
      setEditingId(null)
      return
    }
    if (await write({ action: 'set-text', id: f.id, text })) setEditingId(null)
  }

  async function submitDrop(f: BoardFeaturePoint): Promise<void> {
    /* 原因可以为空：服务层把空的 `dropReason` 归一成「无原因的不做」，不拦。 */
    if (await write({ action: 'set-status', id: f.id, status: 'dropped', dropReason: dropReason.trim() })) {
      setDroppingId(null)
      setDropReason('')
    }
  }

  const empty = features.length === 0

  return (
    <section className="bd__dsec">
      <h2 className="bd__dsechd">
        {t('cf.board.featurePointsTab')}
        {/* 进度**为 0 条时不渲染**：不出现 `0/0`，那是在宣告「一个都没有」。 */}
        {progress && (
          <span className="bd__meta bd__stepcount">
            {fill(t('cf.board.featureProgress'), {
              done: String(progress.settled),
              total: String(progress.total)
            })}
          </span>
        )}
      </h2>

      {empty ? (
        <div className="cf-empty">{t('cf.board.featurePointsEmpty')}</div>
      ) : (
        <ul className="bd__fplist">
          {features.map((f) => {
            const done = f.status === 'done'
            const dropped = f.status === 'dropped'
            return (
              <li key={f.id} className="bd__fpitem">
                {editingId === f.id ? (
                  /* 就地改文本：一个输入框 + 保存 / 取消。回车即存，Esc 撤。
                     不做成「点开弹窗」——单行文本改一个词，弹窗太重。 */
                  <div className="bd__stepadd">
                    <input
                      className="cf-input"
                      value={draft}
                      autoFocus
                      onChange={(e) => setDraft(e.target.value)}
                      {...ime.compositionHandlers}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !ime.blocksSubmit(e)) {
                          e.preventDefault()
                          void submitEdit(f)
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          setEditingId(null)
                        }
                      }}
                    />
                    <button className="btn btn--primary btn--sm" type="button" disabled={busy} onClick={() => void submitEdit(f)}>
                      {t('cf.save')}
                    </button>
                    <button className="btn btn--sm btn--ghost" type="button" onClick={() => setEditingId(null)}>
                      {t('cf.board.cancel')}
                    </button>
                  </div>
                ) : (
                  <div className="bd__fprow">
                    {/* 勾选：`todo` ↔ `done`。`dropped` 的框禁用（见文件头），
                        要复活点右边的「恢复」。 */}
                    <input
                      type="checkbox"
                      className="bd__fpbox"
                      checked={done}
                      disabled={readOnly || busy || dropped}
                      onChange={() => void write({ action: 'toggle', id: f.id })}
                    />
                    {/* 文字 + 原因两行：原因**必须在文字下面**，不能横在同一行右边。
                        原来一句「不做」的原因（往往是一整句）横在行内，把这一行撑得很长，
                        右边还挤着三个操作图标——一行里四五个可点目标（用户：「完全看不清」）。
                        容器撑满剩余宽度（`flex: 1` + `min-width: 0`），所以长文本能换行、能省略。 */}
                    <div className="bd__fptextwrap">
                      {readOnly ? (
                        <span className={`bd__fptext${done ? ' is-done' : ''}${dropped ? ' is-dropped' : ''}`}>
                          {f.text}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`bd__fptext${done ? ' is-done' : ''}${dropped ? ' is-dropped' : ''}`}
                          title={t('cf.board.featureEditHint')}
                          onClick={() => beginEdit(f)}
                        >
                          {f.text}
                        </button>
                      )}
                      {/* 「不做」的原因：只说 `dropped` 的行显示，其余状态带它会被服务层清掉，
                          所以这里也不给它留位置。尺寸/颜色沿用 `.cf-setrow__note`（11px +
                          `--fg-subtle`），`bd__fpreason` 只覆盖「必须换行」那两处。 */}
                      {dropped && f.dropReason && (
                        <span className="cf-setrow__note bd__fpreason">{f.dropReason}</span>
                      )}
                    </div>
                    {/* 操作：默认隐藏，悬停 / 键盘聚焦才出现（样式见 `board.css` 的 `.bd__fpacts`）。 */}
                    {!readOnly && (
                      <div className="bd__fpacts">
                        {!dropped && (
                          <button
                            className="btn btn--sm btn--ghost"
                            type="button"
                            title={t('cf.board.featureDrop')}
                            aria-label={t('cf.board.featureDrop')}
                            onClick={() => {
                              setDroppingId(f.id)
                              setDropReason('')
                              setEditingId(null)
                            }}
                          >
                            {/* 「不做」用 `Ban`（一个圈加斜杠），不是 `X`：`X` 与旁边的删除图标
                                在 12px 灰图标下几乎同形，用户分不出哪个是「不采用」、哪个是「删掉」。 */}
                            <Ban size={12} aria-hidden />
                          </button>
                        )}
                        {/* 恢复：只在 `dropped` 行出现。服务层 `set-status` 支持从废弃回到 todo。
                            图标用 `Undo2`（撤销那一下），不用 `RotateCcw`（循环箭头）：
                            后者在本面已被「重新打开」「重置」占用，同一个箭头读三种意思。 */}
                        {dropped && (
                          <button
                            className="btn btn--sm btn--ghost"
                            type="button"
                            title={t('cf.board.featureRestore')}
                            aria-label={t('cf.board.featureRestore')}
                            onClick={() => void write({ action: 'set-status', id: f.id, status: 'todo' })}
                          >
                            <Undo2 size={12} aria-hidden />
                          </button>
                        )}
                        <button
                          className="btn btn--sm btn--ghost"
                          type="button"
                          title={t('cf.board.featureDelete')}
                          aria-label={t('cf.board.featureDelete')}
                          onClick={() => void write({ action: 'remove', id: f.id })}
                        >
                          <Trash2 size={12} aria-hidden />
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {/* 填「不做」原因：原因可留空，直接确认即标不做。 */}
                {droppingId === f.id && (
                  <div className="bd__stepadd">
                    <input
                      className="cf-input"
                      value={dropReason}
                      autoFocus
                      placeholder={t('cf.board.featureDropReason')}
                      onChange={(e) => setDropReason(e.target.value)}
                      {...ime.compositionHandlers}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !ime.blocksSubmit(e)) {
                          e.preventDefault()
                          void submitDrop(f)
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          setDroppingId(null)
                        }
                      }}
                    />
                    <button className="btn btn--sm" type="button" disabled={busy} onClick={() => void submitDrop(f)}>
                      {t('cf.board.featureDrop')}
                    </button>
                    <button className="btn btn--sm btn--ghost" type="button" onClick={() => setDroppingId(null)}>
                      {t('cf.board.cancel')}
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* 加一条：空态时这是唯一入口（空态上面已经给了提示），非空时接在列表下方。 */}
      {!readOnly && (
        <div className="bd__stepadd">
          <input
            className="cf-input"
            value={adding}
            placeholder={t('cf.board.featureAdd')}
            onChange={(e) => setAdding(e.target.value)}
            {...ime.compositionHandlers}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !ime.blocksSubmit(e)) {
                e.preventDefault()
                void submitAdd()
              }
            }}
          />
          <button className="btn btn--sm" type="button" disabled={busy || !adding.trim()} onClick={() => void submitAdd()}>
            {t('cf.board.featureEmptyAction')}
          </button>
        </div>
      )}
    </section>
  )
}

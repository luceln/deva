import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Folder, Plus } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { Modal } from '../components/Modal'
import { boardApi } from './board-api'
import { DialogHead } from './DialogHead'
import './board-project.css'

/**
 * 多项目：侧栏顶部的项目选择器 + 建 / 改 / 删三个入口。
 *
 * ## 为什么单独一个文件
 *
 * `BoardPane.tsx` 已经 790 行，`AGENTS.md` 的硬线是 800 —— 项目相关的东西
 * 一行都不该再往那个文件里塞。这里连弹层（新建 / 改名 / 删除）一起收，
 * `BoardPane` 只留「当前项目是哪个」这一个状态 + 把 `projectId` 递给建卡接口。
 *
 * ## 骨架阶段说明（本轮）
 *
 * 结构先落地、样式只到「能看清层级」。样式等看过骨架再上（`board-project.css`
 * 目前只有布局必需的那几条，没有配色/间距微调）。
 */

/** 项目对象。字段与主进程 `BoardProject` 一致；这里只声明界面用到的部分。 */
export interface BoardProjectLite {
  id: string
  name: string
  root: string | null
  createdAt: number
  archivedAt?: number
}

/** 名字长度上限。后端也校验，这里是「输入时就别让他打完」的前置。 */
const NAME_MAX = 40

/**
 * 侧栏顶部的项目下拉。
 *
 * **不是两级下拉**：项目和「需求 / Bug」是两个正交维度（项目 = 这是谁的板，
 * 需求/Bug = 这块板里的两类条目）。做成「项目 ▸ 需求/Bug」的嵌套菜单会让人以为
 * Bug 是某项目下的子分类，所以两者始终并列显示。
 *
 * **只有一个项目时也显示**：收起后用户永远不知道「项目」这个概念存在，
 * 也就不会去建第二个 —— 而多项目正是这个功能存在的理由。代价是白占一行，
 * 但那一行同时也是「新建项目」的唯一入口，不算白占。
 */
export function BoardProjectPicker({
  projects,
  currentId,
  onPick,
  onChanged,
  onManage
}: {
  /** 未归档的项目（按 `createdAt` 升序，由上层排好）。 */
  projects: BoardProjectLite[]
  /** 当前选中的项目 id。可能指向一个已被归档/删除的项目（上层回落前的那一瞬）。 */
  currentId: string
  /** 选中某个项目。上层负责清选中卡 / 详情页。 */
  onPick: (id: string) => void
  /** 任何会改变项目列表的写操作之后调，让上层重新拉一遍。 */
  onChanged: () => void
  /** 打开「项目管理」弹层（改名 / 归档 / 删除）。 */
  onManage: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  /* 点外面收起。用 `mousedown` 而不是 `click`：click 要等松开，
     在此期间菜单已经因为「点到了外面」而该消失，用 click 会闪一下。 */
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const current = projects.find((p) => p.id === currentId)
  /* 当前项目不在未归档列表里（刚被归档 / 删除，上层还没回落）：显示 id 而不是空白，
     空白会让人以为「没选项目」，而实际上只是那个项目没了。 */
  const label = current?.name ?? currentId

  return (
    <div className="bdp" ref={boxRef}>
      <button
        type="button"
        className="bdp__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Folder size={13} aria-hidden />
        <span className="bdp__name" title={label}>
          {label}
        </span>
        {current?.root ? <span className="bdp__root">·</span> : null}
        <ChevronDown size={13} aria-hidden />
      </button>

      {open && (
        <div className="bdp__menu" role="listbox" aria-label={t('cf.board.projectPick')}>
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={p.id === currentId}
              className={`bdp__item${p.id === currentId ? ' is-on' : ''}`}
              onClick={() => {
                onPick(p.id)
                setOpen(false)
              }}
            >
              <span className="bdp__itemname" title={p.name}>
                {p.name}
              </span>
            </button>
          ))}
          <div className="bdp__sep" />
          <button
            type="button"
            className="bdp__item"
            onClick={() => {
              setOpen(false)
              setCreating(true)
            }}
          >
            <Plus size={12} aria-hidden />
            {t('cf.board.projectNew')}
          </button>
          <button
            type="button"
            className="bdp__item"
            onClick={() => {
              setOpen(false)
              onManage()
            }}
          >
            {t('cf.board.projectManage')}
          </button>
        </div>
      )}

      {creating && (
        <CreateProjectDialog
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false)
            onChanged()
          }}
        />
      )}
    </div>
  )
}

/**
 * 新建项目弹层。
 *
 * `root` 用**系统目录选择器**（`window.deva.fs.openFolder()`），不手输路径：
 * 手输一个路径既容易打错、又要处理 `~` / 反斜杠 / 尾斜杠，而选择器返回的已经是
 * 主进程认的绝对路径（`PersonaFolderField` 用的就是这条，同一个入口）。
 * **允许留空**（`root: null` 合法）：不绑目录的项目就是一个纯看板，
 * 不该逼用户先想清楚它绑哪个代码库。
 */
function CreateProjectDialog({
  onClose,
  onDone
}: {
  onClose: () => void
  onDone: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [root, setRoot] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [fail, setFail] = useState<string | null>(null)

  const trimmed = name.trim()

  async function pickRoot(): Promise<void> {
    const r = await window.deva.fs.openFolder()
    if (r) setRoot(r.path)
  }

  async function submit(): Promise<void> {
    if (!trimmed || busy) return
    setBusy(true)
    setFail(null)
    try {
      const r = await boardApi().createProject({ name: trimmed, root })
      if (!r.ok) {
        /* 后端拒绝要如实说出来，**不要自己编一套「大概是重名」**——`reason` 已经分了类。
           * 实测结论（别凭印象改）：重名**不拒**（两个「默认项目」能并存，后端不查重名），
             目录不存在也**不拒**（`root` 只是个记录值，后端不做探活）。
             真正会走 `invalid` 的是**空名**（后端 message「项目名不能为空」）。
             而空名在界面上已经由 `disabled={!trimmed}` 挡住，正常点不到——
             这段映射是给「以后接入更多校验」留的，不是当前主路径。 */
        setFail(projectFailText(t, r.reason, r.message))
        return
      }
      onDone()
    } catch {
      /* 通道未注册 / 主进程异常时 `invoke` 是抛异常，不接住就是无反馈的死按钮。 */
      setFail(t('cf.board.confirmFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} width={420} labelledBy="bdp-create-title" className="bd-dialog">
      <DialogHead
        titleId="bdp-create-title"
        title={t('cf.board.projectNew')}
        busy={busy}
        onClose={onClose}
      />
      <div className="bdp__dlg">
        <label className="bdp__field">
          <span className="bdp__label">{t('cf.board.projectName')}</span>
          <input
            className="cf-input"
            value={name}
            maxLength={NAME_MAX}
            placeholder={t('cf.board.projectNamePh')}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit()
            }}
            autoFocus
          />
        </label>

        <div className="bdp__field">
          <span className="bdp__label">{t('cf.board.projectRoot')}</span>
          <div className="bdp__rootrow">
            <span className="bdp__rootpath" title={root ?? undefined}>
              {root ?? t('cf.board.projectRootNone')}
            </span>
            <button type="button" className="btn btn--sm" onClick={() => void pickRoot()}>
              {t('cf.board.projectRootPick')}
            </button>
            {root && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => setRoot(null)}>
                {t('cf.board.projectRootClear')}
              </button>
            )}
          </div>
        </div>

        {fail && <div className="cf-setrow__note--warn">{fail}</div>}

        <div className="bdp__acts">
          <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
            {t('cf.board.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={!trimmed || busy}
            onClick={() => void submit()}
          >
            {t('cf.board.projectCreateOk')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/**
 * 把后端的 `reason` 翻成一句话。
 *
 * `BoardWriteResult` 的 reason 只有 4 类，项目相关的落在 `invalid`（空名等）、
 * `not-found`（项目没了）、`write-failed`（磁盘 / 权限）、`forbidden`（不允许）。
 *
 * **每一类都要有自己的话**：早先这里 `write-failed` / `forbidden` 落到
 * `confirmFailed`（「无法确认这张卡」）—— 那是一句**卡的**文案，套在项目创建上
 * 既不对题也没有信息量，用户只能看到「无法确认这张卡」而不知道自己在建项目。
 *
 * `invalid` 里具体哪一条后端会带 `message`（如「项目名不能为空」），
 * 有就附在后面（后端知道得更细），没有才只显示通用那句。
 */
function projectFailText(t: (k: string) => string, reason?: string, message?: string): string {
  const base =
    reason === 'not-found'
      ? t('cf.board.projectGone')
      : reason === 'invalid'
        ? t('cf.board.projectInvalid')
        : reason === 'write-failed'
          ? t('cf.board.projectErrWriteFailed')
          : reason === 'forbidden'
            ? t('cf.board.projectErrForbidden')
            : t('cf.board.projectErrUnknown')
  return message ? `${base}（${message}）` : base
}

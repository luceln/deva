import { useEffect, useMemo, useRef, useState } from 'react'
import { Folder, Users } from 'lucide-react'
import { Modal } from '../components/Modal'
import { useI18n } from '../i18n/i18n'
import { useWorkspace } from '../store/workspace'
import type { Persona } from '../mock/extensions'
import { Avatar, fill } from './shell-common'
import { isDupTeamName, teamNameProblem } from './group-name'
import { callRenameTeam } from './group-actions'
import { DialogHead } from './DialogHead'
import './group-dialog.css'

/**
 * #154 群聊（团队群）的三个弹层：
 *
 * 1. `GroupRepoDialog` —— 「新建团队群」与「转为团队群」共用的**选仓库**那一步。
 * 2. `AddTeamDialog` —— 「加入团队」的两条路（新建团队 / 拉已有会话，多选）。
 * 3. `RenameTeamDialog` —— 改群里的团队名（通道走 `group-actions.ts` 的 `callRenameTeam`）。
 *
 * 失败一律把原因**原样**显示在弹层里、不关闭（用户能直接改完重试）；成功后由调用方 toast 并关闭。
 * 每个弹层与页签都拆成独立组件（`check-function-size` 要求函数 < 150 行）。
 */

/** 取路径最后一段（Windows / POSIX 都认）。 */
function lastSeg(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || p
}

/** 两条路径是否同一个目录（大小写不敏感、忽略尾斜杠）。 */
function samePath(a: string, b: string): boolean {
  const norm = (s: string): string => s.replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** 仓库候选的一行（点选即定仓库）。 */
function RepoRow({
  path: p,
  on,
  busy,
  isCurrent,
  onPick
}: {
  path: string
  on: boolean
  busy: boolean
  isCurrent: boolean
  onPick: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <button
      type="button"
      role="option"
      aria-selected={on}
      className={`cf-grpdlg__row btn${on ? ' is-on' : ''}`}
      disabled={busy}
      onClick={onPick}
    >
      <Folder size={14} className="cf-grpdlg__icon" aria-hidden />
      <span className="cf-grpdlg__main">
        <span className="cf-grpdlg__name">{lastSeg(p)}</span>
        <span className="cf-grpdlg__path" title={p}>
          {p}
        </span>
      </span>
      {isCurrent && <span className="cf-grpdlg__tag">{t('cf.group.repoCurrent')}</span>}
    </button>
  )
}

/** 群管理角色选择（照「新建对话」浮层的角色行；`hint` 可覆盖底部说明）。 */
export function RolePicker({
  personas,
  personaId,
  busy,
  hint,
  onPick
}: {
  personas: Persona[]
  personaId: string
  busy: boolean
  hint?: string
  onPick: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="cf-grpdlg__roles">
      <div className="cf-grpdlg__roleslabel">{t('cf.group.managerRole')}</div>
      {hint && <p className="cf-grpdlg__roleshint">{hint}</p>}
      <div className="cf-grpdlg__roleslist" role="listbox" aria-label={t('cf.group.managerRole')}>
        {personas.map((p) => {
          const on = p.id === personaId
          return (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={on}
              className={`cf-addmenu__item cf-addmenu__item--persona${on ? ' is-on' : ''}`}
              disabled={busy}
              title={p.desc ? `${p.name}：${p.desc}` : p.name}
              onClick={() => onPick(p.id)}
            >
              <Avatar persona={p} size={28} />
              <span className="cf-addmenu__main">
                <span className="cf-addmenu__name">{p.name}</span>
                {p.desc && <span className="cf-addmenu__desc">{p.desc}</span>}
              </span>
            </button>
          )
        })}
      </div>
      {!hint && <p className="cf-grpdlg__roleshint">{t('cf.group.managerRoleHint')}</p>}
    </div>
  )
}

/** 仓库候选列表 + 手填输入（从 `GroupRepoDialog` 抽出来，让它不超函数大小）。 */
function RepoPicker({
  repos,
  picked,
  custom,
  busy,
  activePath,
  onPick,
  onCustom
}: {
  repos: string[] | null
  picked: string
  custom: string
  busy: boolean
  activePath?: string
  onPick: (p: string) => void
  onCustom: (v: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {repos === null ? (
        <p className="modal__text modal__text--muted">…</p>
      ) : repos.length === 0 ? (
        <p className="modal__text modal__text--muted">{t('cf.group.repoEmpty')}</p>
      ) : (
        <div className="cf-grpdlg__list" role="listbox" aria-label={t('cf.group.repoDesc')}>
          {repos.map((p) => (
            <RepoRow
              key={p}
              path={p}
              on={!custom.trim() && samePath(p, picked)}
              busy={busy}
              isCurrent={!!activePath && samePath(p, activePath)}
              onPick={() => onPick(p)}
            />
          ))}
        </div>
      )}
      <input
        className="cf-input cf-grpdlg__input"
        value={custom}
        placeholder={t('cf.group.repoPlaceholder')}
        aria-label={t('cf.group.repoPlaceholder')}
        disabled={busy}
        onChange={(e) => onCustom(e.target.value)}
      />
    </>
  )
}

export function GroupRepoDialog({
  mode,
  personas = [],
  defaultPersonaId,
  onClose,
  onConfirm
}: {
  /** `new` = 新建团队群；`convert` = 把某条会话转为团队群。 */
  mode: 'new' | 'convert'
  /** `new` 时的可选角色（群管理角色）：与「新建对话」浮层同一份花名册。`convert` 不传。 */
  personas?: Persona[]
  /** `new` 时默认选中的角色（当前默认角色）。 */
  defaultPersonaId?: string
  onClose: () => void
  /** 确认后真正落地的动作；返回错误文案（非空 = 失败，留在弹层里显示），成功回 null。`convert` 不带角色。 */
  onConfirm: (baseRepo: string, personaId?: string) => Promise<string | null>
}): React.JSX.Element {
  const { t } = useI18n()
  const { activeProject } = useWorkspace()
  const [repos, setRepos] = useState<string[] | null>(null)
  const [picked, setPicked] = useState('')
  const [custom, setCustom] = useState('')
  // 群管理角色：用户点了才算选过；没点过就跟随默认角色（花名册稍后才有也不怕）。
  const [chosenPersona, setChosenPersona] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const aliveRef = useRef(true)
  const personaId = chosenPersona || defaultPersonaId || personas[0]?.id || ''

  useEffect(() => {
    aliveRef.current = true
    void (async () => {
      const out: string[] = []
      const add = (p: unknown): void => {
        if (typeof p !== 'string') return
        const v = p.trim()
        if (!v) return
        if (out.some((x) => samePath(x, v))) return
        out.push(v)
      }
      if (activeProject?.path) add(activeProject.path)
      try {
        const snap = await window.deva.worktree.list()
        const wtPaths = new Set((snap?.items ?? []).map((w) => w.path.replace(/[\\/]+$/, '').toLowerCase()))
        for (const w of snap?.items ?? []) add(w.repoRoot)
        try {
          const all = await window.deva.chat.listSessions(null)
          for (const s of all ?? []) {
            add(s.baseRepo)
            // 会话挂的若是某个工作副本（不是仓库本身），别把它当仓库候选。
            if (s.focusRoot && !wtPaths.has(s.focusRoot.replace(/[\\/]+$/, '').toLowerCase())) add(s.focusRoot)
          }
        } catch {
          /* 会话清单读不到不影响选仓库：工作区与项目两个来源已经够用 */
        }
      } catch {
        /* 同上：读不到 worktree 列表时用项目与手填 */
      }
      if (!aliveRef.current) return
      setRepos(out)
      setPicked((cur) => cur || out[0] || '')
    })()
    return () => {
      aliveRef.current = false
    }
  }, [activeProject?.path])

  const repo = custom.trim() || picked
  const titleId = 'cf-grp-repo-title'

  const confirm = async (): Promise<void> => {
    if (busy) return
    if (!repo) {
      setErr(t('cf.group.repoRequired'))
      return
    }
    if (mode === 'new' && !personaId) {
      setErr(t('cf.group.createFailed'))
      return
    }
    setBusy(true)
    setErr('')
    const message = await onConfirm(repo, mode === 'new' ? personaId : undefined)
    setBusy(false)
    if (message) setErr(message)
  }

  return (
    <Modal open onClose={onClose} width={500} labelledBy={titleId} className="bd-dialog">
      <DialogHead
        titleId={titleId}
        title={mode === 'new' ? t('cf.group.repoTitleNew') : t('cf.group.repoTitleConvert')}
        busy={busy}
        onClose={onClose}
      />
      <p className="modal__text modal__text--muted">
        {mode === 'new' ? t('cf.group.repoDesc') : t('cf.group.convertDesc')}
      </p>

      <RepoPicker
        repos={repos}
        picked={picked}
        custom={custom}
        busy={busy}
        activePath={activeProject?.path}
        onPick={(p) => {
          setCustom('')
          setPicked(p)
          setErr('')
        }}
        onCustom={(v) => {
          setCustom(v)
          setErr('')
        }}
      />

      {/* 新建团队群：群管理用哪个角色（照「新建对话」浮层的角色行）。转为团队群不弹：沿用原会话的主智能体角色。 */}
      {mode === 'new' && personas.length > 0 && (
        <RolePicker
          personas={personas}
          personaId={personaId}
          busy={busy}
          onPick={(id) => {
            setChosenPersona(id)
            setErr('')
          }}
        />
      )}

      {!!err && <p className="cf-setrow__note--warn">{err}</p>}

      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.group.cancel')}
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void confirm()} disabled={busy}>
          {t('cf.group.repoConfirm')}
        </button>
      </div>
    </Modal>
  )
}

/** 加入团队弹层的页签按钮。 */
function AddTeamTabs({
  tab,
  busy,
  onTab
}: {
  tab: 'new' | 'pull'
  busy: boolean
  onTab: (t: 'new' | 'pull') => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="cf-grpdlg__tabs" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'new'}
        className={`cf-grpdlg__tab${tab === 'new' ? ' is-on' : ''}`}
        disabled={busy}
        onClick={() => onTab('new')}
      >
        {t('cf.group.addTabNew')}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'pull'}
        className={`cf-grpdlg__tab${tab === 'pull' ? ' is-on' : ''}`}
        disabled={busy}
        onClick={() => onTab('pull')}
      >
        {t('cf.group.addTabPull')}
      </button>
    </div>
  )
}

/** 新建团队页签：填团队名 + 职责 → `chat.addTeam({ sessionId, name, duty })`。 */
function AddTeamNewTab({
  groupId,
  inGroup,
  onClose,
  onDone
}: {
  groupId: string
  inGroup: Array<{ sessionId: string; name: string }>
  onClose: () => void
  onDone: (message: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [duty, setDuty] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const nameRef = useRef<HTMLInputElement>(null)
  const aliveRef = useRef(true)
  const takenNames = useMemo(() => inGroup.map((m) => m.name), [inGroup])
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const problem = teamNameProblem(name)
  /** 与群里已有同名：不是错，是「幂等复用」，提示说清（点「加入」会复用已有那条）。 */
  const dup = !problem && isDupTeamName(name, takenNames)
  const hint =
    problem === 'tooLong'
      ? t('cf.group.nameTooLong')
      : problem === 'badChars'
        ? t('cf.group.nameBadChars')
        : dup
          ? fill(t('cf.group.nameDupIdem'), { name: name.trim() })
          : ''

  const submit = async (): Promise<void> => {
    const p = teamNameProblem(name)
    if (p) {
      setErr(
        p === 'empty' ? t('cf.group.nameEmpty') : p === 'tooLong' ? t('cf.group.nameTooLong') : t('cf.group.nameBadChars')
      )
      nameRef.current?.focus()
      return
    }
    setBusy(true)
    setErr('')
    const r = await window.deva.chat.addTeam({ sessionId: groupId, name: name.trim(), duty: duty.trim() })
    if (!aliveRef.current) return
    setBusy(false)
    if (!r.ok) {
      setErr(r.message || t('cf.group.addFailed'))
      nameRef.current?.focus()
      return
    }
    onDone(r.already ? fill(t('cf.group.addAlready'), { name: r.name }) : fill(t('cf.group.addDone'), { name: r.name }))
  }

  return (
    <>
      <div className="cf-grpdlg__form">
        <label className="cf-field">
          <span className="cf-field__label">{t('cf.group.addNameLabel')}</span>
          <input
            ref={nameRef}
            className="cf-input"
            value={name}
            placeholder={t('cf.group.addNamePlaceholder')}
            disabled={busy}
            aria-invalid={!!hint}
            onChange={(e) => {
              setName(e.target.value)
              setErr('')
            }}
          />
        </label>
        {!!hint && <p className="cf-setrow__note--warn">{hint}</p>}
        <label className="cf-field">
          <span className="cf-field__label">{t('cf.group.addDutyLabel')}</span>
          <input
            className="cf-input"
            value={duty}
            placeholder={t('cf.group.addDutyPlaceholder')}
            disabled={busy}
            onChange={(e) => setDuty(e.target.value)}
          />
        </label>
      </div>
      {!!err && <p className="cf-setrow__note--warn">{err}</p>}
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.group.cancel')}
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>
          {busy ? t('cf.group.addBusy') : t('cf.group.addSubmit')}
        </button>
      </div>
    </>
  )
}

/** 「拉已有会话」的候选列表（多选 + 逐个改名 + 行内红字）。 */
function PullPickList({
  list,
  picked,
  busy,
  teamNameOf,
  problemOf,
  rowRefs,
  onToggle,
  onRename
}: {
  list: Array<{ id: string; title: string }>
  picked: string[]
  busy: boolean
  teamNameOf: (s: { id: string; title: string }) => string
  problemOf: (s: { id: string; title: string }) => string
  rowRefs: React.RefObject<Record<string, HTMLInputElement | null>>
  onToggle: (s: { id: string; title: string }) => void
  onRename: (id: string, v: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      <p className="cf-grpdlg__note">{t('cf.group.pickHint')}</p>
      <div className="cf-grpdlg__list" role="group" aria-label={t('cf.group.addTabPull')}>
        {list.map((s) => {
          const on = picked.includes(s.id)
          const p = on ? problemOf(s) : ''
          return (
            <div key={s.id} className={`cf-grpdlg__pick${on ? ' is-on' : ''}`}>
              {/* 紧凑改名：勾选后改名框与候选行同一行（右侧窄输入），不再在行下展开整行宽输入框——
                  3 个勾选不再吃掉一屏。标题让出宽度后仍单行省略（`.cf-grpdlg__name` 自带 ellipsis + title 提示）。 */}
              <div className="cf-grpdlg__pickline">
                <label className={`cf-grpdlg__row btn cf-grpdlg__pickrow${on ? ' is-on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={busy}
                    onChange={() => onToggle(s)}
                    aria-label={s.title}
                  />
                  <Users size={14} className="cf-grpdlg__icon" aria-hidden />
                  <span className="cf-grpdlg__main">
                    <span className="cf-grpdlg__name" title={s.title}>
                      {s.title}
                    </span>
                  </span>
                </label>
                {on && (
                  <span className="cf-grpdlg__pickname">
                    <span className="cf-grpdlg__picknamelabel" aria-hidden>
                      {t('cf.group.addNameLabel')}
                    </span>
                    <input
                      ref={(el) => {
                        if (rowRefs.current) rowRefs.current[s.id] = el
                      }}
                      className="cf-input"
                      value={teamNameOf(s)}
                      aria-label={`${t('cf.group.addNameLabel')}：${s.title}`}
                      placeholder={t('cf.group.addNamePlaceholder')}
                      disabled={busy}
                      aria-invalid={!!p}
                      onChange={(e) => onRename(s.id, e.target.value)}
                    />
                  </span>
                )}
              </div>
              {on && !!p && <p className="cf-setrow__note--warn cf-grpdlg__pickerr">{p}</p>}
            </div>
          )
        })}
      </div>
      <p className="cf-grpdlg__note">{t('cf.group.addPullHint')}</p>
    </>
  )
}

/** 逐个把选中的会话挂进群（纯流程，抽出来让 `AddTeamPullTab` 不超函数大小）。 */
async function joinPullRows(
  groupId: string,
  rows: Array<{ id: string; title: string }>,
  nameOf: (s: { id: string; title: string }) => string,
  addTeam: (req: { sessionId: string; memberSessionId: string; name: string }) => Promise<{
    ok: boolean
    name?: string
    already?: boolean
    message?: string
  }>
): Promise<{ joined: string[]; already: number; failMsg: string; doneCount: number }> {
  const joined: string[] = []
  let already = 0
  let failMsg = ''
  let doneCount = 0
  for (const s of rows) {
    const r = await addTeam({ sessionId: groupId, memberSessionId: s.id, name: nameOf(s).trim() })
    if (!r.ok) {
      failMsg = r.message || ''
      break
    }
    doneCount++
    if (r.already) already++
    else joined.push(r.name ?? '')
  }
  return { joined, already, failMsg, doneCount }
}

/** 拉已有会话的候选清单（加载一次；inGroup 变化时重取）。抽成小 hook，让页签组件不超函数大小。 */
function usePullCandidates(inGroupIds: Set<string>): {
  list: Array<{ id: string; title: string }> | null
  setList: React.Dispatch<React.SetStateAction<Array<{ id: string; title: string }> | null>>
  aliveRef: React.MutableRefObject<boolean>
} {
  const [list, setList] = useState<Array<{ id: string; title: string }> | null>(null)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    void window.deva.chat
      .listSessions(null)
      .then((all) => {
        if (!aliveRef.current) return
        // 能拉进群的：普通主会话（不是成员会话、不是群、未归档），且还不在这个群里。
        const rows = (all ?? [])
          .filter((s) => !s.parentId && !s.archived && !s.group && !inGroupIds.has(s.id))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((s) => ({ id: s.id, title: s.title || '—' }))
        setList(rows)
      })
      .catch(() => {
        if (aliveRef.current) setList([])
      })
    return () => {
      aliveRef.current = false
    }
  }, [inGroupIds])
  return { list, setList, aliveRef }
}

/** 拉已有会话页签：多选、逐个起团队名、逐个加入；部分失败留在弹层里。 */
function AddTeamPullTab({
  groupId,
  inGroup,
  onClose,
  onDone
}: {
  groupId: string
  inGroup: Array<{ sessionId: string; name: string }>
  onClose: () => void
  onDone: (message: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  /** 已选会话 id（按勾选顺序）+ 每个的团队名（默认取会话标题）。 */
  const [picked, setPicked] = useState<string[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const rowRefs = useRef<Record<string, HTMLInputElement | null>>({})
  const inGroupIds = useMemo(() => new Set(inGroup.map((m) => m.sessionId)), [inGroup])
  const { list, setList, aliveRef } = usePullCandidates(inGroupIds)
  // 候选清单换了：只保留仍在候选里的已选（加载完成时执行一次）。
  useEffect(() => {
    if (!list) return
    const ids = new Set(list.map((r) => r.id))
    setPicked((cur) => cur.filter((id) => ids.has(id)))
  }, [list])

  /** 某个候选会话现在的团队名（用户改过就用改过的，否则取会话标题）。 */
  const teamNameOf = (s: { id: string; title: string }): string => names[s.id] ?? s.title

  /** 某个已选会话的团队名有没有问题（重名把本次选中的其它行也算进去）。 */
  const problemOf = (s: { id: string; title: string }): string => {
    const p = teamNameProblem(teamNameOf(s))
    if (p === 'empty') return t('cf.group.nameEmpty')
    if (p === 'tooLong') return t('cf.group.nameTooLong')
    if (p === 'badChars') return t('cf.group.nameBadChars')
    const others = picked
      .filter((id) => id !== s.id)
      .map((id) => {
        const row = list?.find((x) => x.id === id)
        return row ? teamNameOf(row) : ''
      })
    if (isDupTeamName(teamNameOf(s), [...inGroup.map((m) => m.name), ...others]))
      return fill(t('cf.group.nameDup'), { name: teamNameOf(s).trim() })
    return ''
  }

  const toggle = (s: { id: string; title: string }): void => {
    setErr('')
    setPicked((cur) => (cur.includes(s.id) ? cur.filter((id) => id !== s.id) : [...cur, s.id]))
    // 第一次勾上：团队名默认取会话标题（之后用户改过的保留）。
    setNames((n) => (s.id in n ? n : { ...n, [s.id]: s.title }))
  }

  const submit = async (): Promise<void> => {
    const rows = picked
      .map((id) => list?.find((x) => x.id === id))
      .filter((x): x is { id: string; title: string } => !!x)
    if (!rows.length) return
    const bad = rows.find((s) => problemOf(s))
    if (bad) {
      setErr(problemOf(bad))
      rowRefs.current?.[bad.id]?.focus()
      return
    }
    setBusy(true)
    setErr('')
    const { joined, already, failMsg, doneCount } = await joinPullRows(
      groupId,
      rows,
      teamNameOf,
      (req) => window.deva.chat.addTeam(req)
    )
    const reason = failMsg || t('cf.group.addFailed')
    if (!aliveRef.current) return
    setBusy(false)
    if (!failMsg) {
      const total = joined.length + already
      const msg =
        total === 1 && already === 1
          ? fill(t('cf.group.addAlready'), { name: teamNameOf(rows[0]) })
          : already > 0
            ? fill(t('cf.group.joinedMixed'), { n: String(total), m: String(already) })
            : fill(t('cf.group.joinedMany'), { n: String(total) })
      onDone(msg)
      return
    }
    // 部分成功：已进群的从候选与已选里拿掉；原因留在弹层里。
    const doneIds = new Set(rows.slice(0, doneCount).map((s) => s.id))
    if (doneIds.size) {
      setList((cur) => (cur ? cur.filter((x) => !doneIds.has(x.id)) : cur))
      setPicked((cur) => cur.filter((id) => !doneIds.has(id)))
    }
    setErr(
      fill(t('cf.group.joinedPartial'), {
        n: String(doneCount),
        k: String(rows.length - doneCount),
        reason
      })
    )
    const next = rows[doneCount]
    if (next) rowRefs.current?.[next.id]?.focus()
  }

  return (
    <>
      {list === null ? (
        <p className="modal__text modal__text--muted">…</p>
      ) : list.length === 0 ? (
        <p className="modal__text modal__text--muted">{t('cf.group.addPullEmpty')}</p>
      ) : (
        <PullPickList
          list={list}
          picked={picked}
          busy={busy}
          teamNameOf={teamNameOf}
          problemOf={problemOf}
          rowRefs={rowRefs}
          onToggle={toggle}
          onRename={(id, v) => {
            setNames((cur) => ({ ...cur, [id]: v }))
            setErr('')
          }}
        />
      )}
      {picked.length > 0 && (
        <p className="cf-grpdlg__count">{fill(t('cf.group.pickCount'), { n: String(picked.length) })}</p>
      )}
      {!!err && <p className="cf-setrow__note--warn">{err}</p>}
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.group.cancel')}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void submit()}
          disabled={busy || picked.length === 0}
        >
          {busy
            ? t('cf.group.addBusy')
            : picked.length
              ? fill(t('cf.group.pickSubmit'), { n: String(picked.length) })
              : t('cf.group.addSubmit')}
        </button>
      </div>
    </>
  )
}

/**
 * 「加入团队」弹层：新建团队 / 拉已有会话两路（各自是一个独立页签组件，自己提交）。
 * `onDone(message)` 收到一句给用户看的结果（成功、或「本来就在群里」），由调用方 toast。
 */
export function AddTeamDialog({
  groupId,
  inGroup,
  onClose,
  onDone
}: {
  groupId: string
  /** 群里已有的成员（未移除）：拉已有会话时把它们的会话排除掉，新建 / 改名时用于判重名。 */
  inGroup: Array<{ sessionId: string; name: string }>
  onClose: () => void
  onDone: (message: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [tab, setTab] = useState<'new' | 'pull'>('new')
  const titleId = 'cf-grp-add-title'
  return (
    <Modal open onClose={onClose} width={520} labelledBy={titleId} className="bd-dialog">
      <DialogHead titleId={titleId} title={t('cf.group.addTitle')} onClose={onClose} />
      <p className="modal__text modal__text--muted">{t('cf.group.addDesc')}</p>
      <AddTeamTabs tab={tab} busy={false} onTab={setTab} />
      {tab === 'new' ? (
        <AddTeamNewTab groupId={groupId} inGroup={inGroup} onClose={onClose} onDone={onDone} />
      ) : (
        <AddTeamPullTab groupId={groupId} inGroup={inGroup} onClose={onClose} onDone={onDone} />
      )}
    </Modal>
  )
}

/**
 * 「重命名团队」弹层（入口：群头部团队条每枚胶囊上的铅笔按钮）。
 *
 * 校验与「加入团队」同一套（`group-name.ts`）：空 / 超 16 字 / 含空格或 @ / 与群里其它团队重名
 * 都在输入框下方红字说明，确认按钮不关弹层；重名时原名保留（失败不动数据）。
 * 成功后由调用方 toast 并关闭；分支名不跟着改（分支已建出）。
 */
export function RenameTeamDialog({
  groupId,
  member,
  inGroup,
  onClose,
  onDone
}: {
  groupId: string
  member: { sessionId: string; name: string }
  inGroup: Array<{ sessionId: string; name: string }>
  onClose: () => void
  onDone: (message: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [name, setName] = useState(member.name)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    // 打开就聚焦并全选：改名的下一步就是敲新名字。
    inputRef.current?.focus()
    inputRef.current?.select()
    return () => {
      aliveRef.current = false
    }
  }, [])

  const others = useMemo(
    () => inGroup.filter((m) => m.sessionId !== member.sessionId).map((m) => m.name),
    [inGroup, member.sessionId]
  )
  const problem = teamNameProblem(name)
  const dup = !problem && isDupTeamName(name, others)
  const hint =
    problem === 'tooLong'
      ? t('cf.group.nameTooLong')
      : problem === 'badChars'
        ? t('cf.group.nameBadChars')
        : dup
          ? fill(t('cf.group.nameDup'), { name: name.trim() })
          : ''

  const submit = async (): Promise<void> => {
    if (busy) return
    const p = teamNameProblem(name)
    if (p) {
      setErr(
        p === 'empty' ? t('cf.group.nameEmpty') : p === 'tooLong' ? t('cf.group.nameTooLong') : t('cf.group.nameBadChars')
      )
      inputRef.current?.focus()
      return
    }
    if (dup) {
      setErr(fill(t('cf.group.nameDup'), { name: name.trim() }))
      inputRef.current?.focus()
      return
    }
    const next = name.trim()
    if (next === member.name) {
      onClose()
      return
    }
    setBusy(true)
    setErr('')
    const r = await callRenameTeam({ sessionId: groupId, memberSessionId: member.sessionId, name: next })
    if (!aliveRef.current) return
    setBusy(false)
    if (!r.ok) {
      setErr(r.message || t('cf.group.renameUnsupported'))
      inputRef.current?.focus()
      return
    }
    onDone(fill(t('cf.group.renameDone'), { from: member.name, to: r.name }))
  }

  const titleId = 'cf-grp-rename-title'

  return (
    <Modal open onClose={onClose} width={420} labelledBy={titleId} className="bd-dialog">
      <DialogHead titleId={titleId} title={t('cf.group.renameTitle')} busy={busy} onClose={onClose} />
      <div className="cf-grpdlg__form">
        <label className="cf-field">
          <span className="cf-field__label">{t('cf.group.renameLabel')}</span>
          <input
            ref={inputRef}
            className="cf-input"
            value={name}
            placeholder={t('cf.group.addNamePlaceholder')}
            disabled={busy}
            aria-invalid={!!hint}
            onChange={(e) => {
              setName(e.target.value)
              setErr('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void submit()
              }
            }}
          />
        </label>
      </div>
      {!!hint && <p className="cf-setrow__note--warn">{hint}</p>}
      {!!err && <p className="cf-setrow__note--warn">{err}</p>}
      <div className="modal__actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.group.cancel')}
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>
          {busy ? t('cf.group.renameBusy') : t('cf.group.renameSubmit')}
        </button>
      </div>
    </Modal>
  )
}

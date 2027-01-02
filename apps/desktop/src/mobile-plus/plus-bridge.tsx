import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AppWindow, ChevronRight, SquareKanban } from 'lucide-react'
import type { AppBridge, AppBridgeApi, AppBridgeState, ChatExt, ComposerAttachment, ComposerAttachments, ComposerSuggestItem, MessagePress } from '../mobile/app-bridge'
import { NEW_MEMBER_TOKENS } from '../shared/mention'
import type { Link, LinkEvents } from '../mobile/link'
import type { CachedHistory } from '../mobile/cache'
import type { Page } from '../mobile/App'
import type { Auth } from '../mobile/link'
import type { DeskCred } from '../mobile/vault'
import type { WebClientFrame, WebServerFrame, WebDelivered, WebPartSrc, WebSession } from '../shared/remote-web'
import type { InsertAttachment } from '../shared/chat-protocol'
import { RealPlusClient } from './plus-real'
import { PreviewFrame } from './preview-frame'
import { isGzipPreview, previewKey } from './preview-gz'
import { ArchivePage } from './features/board/ArchivePage'
import { BoardPage } from './features/board/BoardPage'
import { CardPage } from './features/board/CardPage'
import { consumeDockBack } from './features/cards/dock-back'
import { ModelSettingsPage } from './features/settings/ModelSettingsPage'
import { PreviewsPage } from './features/previews/PreviewsPage'
import { RestartingRow, UpdateSection } from './features/settings/UpdateSection'
import { PendingDock } from './features/cards/Dock'
import { RequestCard } from './features/cards/ReqCard'
import { loadLevel, saveLevel, DisplayLevelRow, renderDisplayPart, type ExpandSignal, type MsgLevel } from './features/chat/display-level'
import { ChatStatus, MemberChatHeader, MembersPill, chatStatusTasks, memberPersona } from './features/members/Members'
import { ChatActs } from './features/chat/ChatActs'
import { DraftReply, draftShown } from './features/chat/DraftReply'
import { InputCapsules } from './features/chat/InputCapsules'
import { InsertCapsule } from './features/chat/InsertCapsule'
import { BlockView } from './features/chat/BlockViews'
import { DeliverableCard, hasDeliverableMeta } from './features/chat/DeliverableCard'
import { MessageMenu, openMessageMenu } from './features/chat/MessageMenu'
import { buildCommands, buildComposerExt, buildMentionables } from './features/chat/PlusComposer'
import { renderUserText as renderUserTextNodes } from './features/chat/UserText'
import {
  getComposerDraft,
  restoreDraftAttachments,
  restoreDraftText,
  subscribeDrafts,
  useDraftAttachments,
  type ComposerDraft
} from './features/chat/composer-draft'
import { requestChatActs } from './features/chat/chat-acts-open'
import type { PlusDelivered, PlusExtraPart, PlusMember, PlusNav, PlusRuntime, PlusSource } from './plus-types'
import { t } from './strings'
import { observeRestartConnection, useRestartPending } from './update-restart'

/**
 * 手机网页端二开的全部接入逻辑：原版 `mobile/App` 只认 `AppBridge` 这个通用扩展点
 * （帧、导航、系统返回、页面与各页插槽），这里把看板 / 成员 / 模型设置接上去。
 *
 * - `createMockBridge()`：`?mock=1` 开发预览用的假连接，数据来自 `mock/backend.ts`；
 * - `usePlusBridge()`：生产连接用的 hook，`plus` 由 `RealPlusClient` 按 `plus_caps` 等帧组装。
 *
 * 二开功能（看板 / 卡片 / 归档 / 模型设置 / 成员会话）的实现都在 `features/` 与 `plus-real.ts` 里，
 * 这里只负责「原版状态 → 它们的 props」和「它们的事件 → 原版导航」的转接。
 */

/** 真实连接的 plus 消费层（模块级单例）：按帧组装只读看板；没有 `plus_caps` 时 `getPlus` 返回 undefined。 */
const realPlus = new RealPlusClient()

/** `onFrame` 是给假连接（mock / harness）用的：真帧走注入的 `plus`，但 harness 省略 `getPlus` 时仍要喂真实消费层。 */
export function plusOnFrame(f: WebServerFrame): void {
  // 新握手 / 重连：旧连接的 plus 能力与快照先收回，等随后的 plus_caps + 快照重建。
  if (f.t === 'ok') realPlus.reset()
  realPlus.handleFrame(f)
  // #121 整轮 live 帧 / 最新一页历史（`history` 帧 `end >= total`）：`App.onFrame` 会先调本函数、后把历史并入
  // `hist`，所以这时原版的历史还没更新；把草稿替换挪到下一轮（微任务）——原版 switch 同步执行完就并好了。
  // 成员会话的 `plus_member_history` 在 `RealPlusClient.onMemberHistory` 里同步并入并替换草稿，不走这里。
  if (f.t === 'history' && f.end >= f.total) {
    const sid = f.sid
    queueMicrotask(() => realPlus.noteHistoryApplied(sid))
  }
}

/** 当前 sid 的成员条目：普通会话列表已有它时一律按普通会话（移出团队后旧群台账的 removed 记录不算）。 */
function memberFor(sessions: Map<string, WebSession>, plus: PlusSource, sid: string): PlusMember | undefined {
  return sessions.has(sid) ? undefined : plus.members.find((m) => m.id === sid)
}

/** 入口传给原版 `App` 的扩展对象：连接怎么建、启动参数从哪来、响应式部分用哪个 hook。 */
export interface MockBridge {
  deskId: string
  computer: string
  desks: DeskCred[]
  createLink(deskId: string, auth: Auth, ev: LinkEvents, deviceName: string): Link
  subscribe(listener: () => void): () => void
  /**
   * 直接注入的 PlusSource（mock 后端用）。测试 harness 省略它时，`plus` 走真实连接帧
   * （`plus_caps` / `plus_board*`），与生产路径同一套消费逻辑。
   */
  getPlus?(): PlusSource | undefined
  setToast(toast: (text: string, ok?: boolean) => void): void
}

const noopPlus = (): PlusSource | undefined => undefined

/**
 * #286 撤回排队消息成功：把带上传 uid 的附件放回该会话的输入框待发列表，返回实际放回的条数。
 * 发件箱里那条插入一并摘掉：放回的附件保留本机预览（不 revoke，交给输入框），其余照旧释放。
 * 附件带 uid（电脑端把上传 uid 还回来）但发件箱里已找不到预览时也照样放回，只是没有缩略图。
 */
function restoreReturnedAttachments(
  sid: string,
  files: InsertAttachment[],
  reclaim: AppBridgeApi['outbox']['reclaimInserts']
): number {
  const withUid = files.filter((a): a is InsertAttachment & { uid: string } => typeof a.uid === 'string' && a.uid.length > 0)
  const keep = new Set(withUid.map((a) => a.uid))
  const taken = reclaim(sid, (f) => keep.has(f.uid))
  const restored: ComposerAttachment[] = []
  for (const a of withUid) {
    if (restored.some((r) => r.uid === a.uid)) continue
    const hit = taken.find((f) => f.uid === a.uid)
    restored.push({ uid: a.uid, name: a.name || hit?.name || '', ...(hit?.preview ? { preview: hit.preview } : {}) })
  }
  if (restored.length) restoreDraftAttachments(sid, restored)
  return restored.length
}

/** 生产连接的 bridge：`plus` 只来自真实帧。 */
export function usePlusBridge(api: AppBridgeApi): AppBridgeState {
  const real = useSyncExternalStore(realPlus.subscribe, realPlus.getPlus)
  return useBridgeState(api, real)
}

/** 假连接（mock / harness）：连接由注入对象给，`plus` 取注入值，没有就退回真实帧。 */
export function createMockBridge(mock: MockBridge): AppBridge {
  return {
    initialTarget: () => ({
      deskId: mock.deskId,
      computer: mock.computer,
      auth: { kind: 'resume', device: 'mock-device', key: new Uint8Array(32) },
      pairing: false
    }),
    initialDesks: () => mock.desks,
    createLink: (deskId, auth, ev, deviceName) => mock.createLink(deskId, auth, ev, deviceName),
    onFrame: plusOnFrame,
    onPop: consumeDockBack,
    use: (api) => useMockBridge(api, mock)
  }
}

function useMockBridge(api: AppBridgeApi, mock: MockBridge): AppBridgeState {
  const injected = useSyncExternalStore(mock.subscribe, mock.getPlus ?? noopPlus)
  const real = useSyncExternalStore(realPlus.subscribe, realPlus.getPlus)
  const state = useBridgeState(api, injected ?? real)
  useEffect(() => {
    mock.setToast(api.toast)
  }, [mock, api.toast])
  return state
}

/** mock / 真实两种来源共用的状态组装（含 hook，必须无条件调用）。 */
function useBridgeState(api: AppBridgeApi, plus: PlusSource | undefined): AppBridgeState {
  const { link, hist, sessions, personas, topSid, outboxHistRef, toast, open, back, outbox } = api

  // #140 电脑端更新：重启等待态独立于 plus 能力（断线瞬间 plus 会先消失，这一行还要留在设置页）。
  // link.ready 每次 App 渲染都是当前值（phase 变化会重渲染本 hook），据此观察「断开 → 重连带回 plus_update」。
  const ready = link?.ready === true
  const restartPending = useRestartPending()
  const hasUpdate = plus?.update !== undefined
  const updateVersion = plus?.update?.version ?? null
  useEffect(() => {
    // 重启重连回来且版本确实变了 → 弹一次「已更新到 vX」（版本用电脑端下发的，手机端不自己拼）。
    observeRestartConnection(ready, hasUpdate, updateVersion, (v) => toast(t('updUpdated', { version: v }), true))
  }, [ready, hasUpdate, updateVersion, toast])
  // #192 重启等待态期间让 Link 用短间隔重连：默认 5s→60s 退避，电脑重启回来还要再等最长 60s 才连上。
  // Link 在 mobile/（原版不依赖 mobile-plus），用开关方法注入；mock 的 Link 没有这个方法，可选调用。
  const restarting = restartPending !== null
  useEffect(() => {
    link?.setFastReconnect?.(restarting)
    return () => link?.setFastReconnect?.(false)
  }, [link, restarting])

  // #137 消息显示档位：以电脑端下发的 level 为权威（快照/增量），localStorage 只作首屏占位与本地缓存。
  // 未连上 / 未声明 display 能力时（mock harness 等）回落本地读写，保持原有体验。
  const [level, setLevel] = useState<MsgLevel>(() => loadLevel())
  const [expand, setExpand] = useState<ExpandSignal>({ v: 0, open: false })
  const serverLevel = plus?.display?.level
  /** 电脑端已确认的档位：快照 / 增量 / 回执成功时更新，回执失败回滚到这里（见 `onLevel`）。 */
  const confirmedLevel = useRef<MsgLevel | undefined>(serverLevel)
  /** 正在等回执的目标档位（最新一次点击）；非空表示本机有乐观切档在飞。 */
  const levelTarget = useRef<MsgLevel | null>(null)
  const levelSeq = useRef(0)
  useEffect(() => {
    if (!serverLevel) return
    confirmedLevel.current = serverLevel
    // #194 连点 A→B：A 的回执（以及它引起的重发）会把电脑端档位带成 A，那是旧值，不能盖掉刚点的 B。
    if (levelTarget.current !== null && serverLevel !== levelTarget.current) return
    setLevel(serverLevel)
    saveLevel(serverLevel) // 仅缓存：下次首屏先显示上次服务端值
  }, [serverLevel])
  // 显示的档位一变就把所有折叠块收起（新档默认折叠）：乐观切档、失败回滚、电脑端改档都走这一处。
  useEffect(() => {
    setExpand((e) => ({ v: e.v + 1, open: false }))
  }, [level])
  const onLevel = (next: MsgLevel): void => {
    // 已经显示这一档（含连点两次同一档）：不再写一次，免得两次回执互相赛跑。
    if (next === level) return
    const display = plus?.display
    if (!display) {
      // 没有电脑端可写（注入源 / 未声明 display 能力）：就地生效。
      setLevel(next)
      saveLevel(next)
      return
    }
    const seq = ++levelSeq.current
    levelTarget.current = next
    // #194 乐观切档：点了就换文字，不等回执——电脑端要先把「按新档位重发历史」排到下一轮才回执。
    // 回执回来再以它给的 level 收口；失败回滚到电脑端已确认的档位并把原因说出来。
    setLevel(next)
    saveLevel(next)
    void display.act.set(next).then((r) => {
      // 后面又点过一次：这次的回执作废（发出去的写仍会落地，最终档位以最新那次为准）。
      if (seq !== levelSeq.current) return
      levelTarget.current = null
      if (!r.ok) {
        const back = confirmedLevel.current ?? level
        setLevel(back)
        saveLevel(back)
        if (r.message) toast(r.message, false)
        return
      }
      const final = r.level ?? next
      confirmedLevel.current = final
      setLevel(final)
      saveLevel(final)
    })
  }

  // #121 阶段 2 输入框草稿（按会话存内存，见 features/chat/composer-draft.ts）：订阅当前会话，
  // 正文 / 引用条一变就重渲染，`ext.composer` 随之更新（长按引用、`/rewind` 退回、撤回放回都靠它）。
  const draftSid = topSid ?? ''
  const draft = useSyncExternalStore(subscribeDrafts, () => getComposerDraft(draftSid))
  // #286：撤回排队消息后要放回输入框的附件（与草稿同一份存储，见 composer-draft.ts）。
  const draftAttachments = useDraftAttachments(draftSid)
  // @ 提及候选与用户消息里的 @ 上色用同一份名单（只主对话有；成员会话不给 @ 联想，同电脑端）。
  const mentionables = useMemo<ComposerSuggestItem[]>(() => {
    if (!plus || !topSid) return []
    const member = memberFor(sessions, plus, topSid)
    const session = sessions.get(topSid)
    const ownerId = session?.personaId ?? 'general'
    const ownerName = personas.get(ownerId)?.name ?? 'Deva'
    return buildMentionables({
      member,
      sessionMembers: plus.members.filter((m) => !m.removed && m.parentSid === topSid),
      personas,
      ownerId,
      ownerName
    })
  }, [plus, topSid, sessions, personas])
  const mentionKey = mentionables.map((c) => c.name).join('\n')
  // 用户消息正文的渲染（引用成块 + @ 上色）：按名单缓存成稳定引用，原版 `UserMessage` 的 memo 才认得住
  // （每次渲染都给新函数会让整页用户消息跟着流式增量重渲染）。
  const renderUserText = useMemo(() => {
    const names = mentionables.length ? [...mentionables.map((c) => c.name), ...NEW_MEMBER_TOKENS] : []
    return (text: string) => renderUserTextNodes(text, names)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionKey])
  const onMessageLongPress = useCallback(
    (m: MessagePress) => {
      if (topSid) openMessageMenu(topSid, m)
    },
    [topSid]
  )

  // #121 阶段 2 退回输入框（`plus_chat_returned`，一次性事件）：回合被停止 / 出错时未送达的插入放回该会话的草稿。
  // #286：这一帧只带附件名（没有可再次引用的上传 uid），放不回输入框：摘掉发件箱里那条插入（预览一并释放），
  // 用中性提示（ok=true，非红底报错）说明并告诉用户可重新添加。
  const chatReturned = plus?.chatReturned
  const reclaimInserts = outbox.reclaimInserts
  useEffect(() => {
    if (!chatReturned) return
    return chatReturned((ev) => {
      reclaimInserts(ev.sid, () => false)
      restoreDraftText(ev.sid, ev.text)
      if (ev.attachments.length) toast(t('insertReturnedFiles', { n: ev.attachments.length }), true)
    })
  }, [chatReturned, reclaimInserts, toast])

  // 真实连接：写请求的发送器、toast、结项后的会话跳转、主对话信息都由这里注入。
  useEffect(() => {
    realPlus.setSender(link ? (f: WebClientFrame) => link.send(f) : null)
    return () => realPlus.setSender(null)
  }, [link])
  useEffect(() => {
    realPlus.setToast(toast)
  }, [toast])
  useEffect(() => {
    realPlus.setOpenSession((sid) => open({ name: 'chat', sid }))
    return () => realPlus.setOpenSession(null)
  }, [open])

  // 当前主对话（成员会话的返回目标）：对话页用正在看的那个，否则取列表里第一条普通对话。
  const mainChat = useMemo(() => {
    if (topSid) return sessions.get(topSid)
    return [...sessions.values()].find((s) => s.kind === 'chat' && !s.hidden && !s.archived)
  }, [topSid, sessions])
  useEffect(() => {
    realPlus.setMainChat(mainChat?.id ?? '', mainChat?.title ?? '')
  }, [mainChat?.id, mainChat?.title])

  // 发件箱读的历史视图：先查主对话 hist，再查真实连接的成员历史（成员会话历史不在原版 hist 里）。
  // 每次渲染重算，send 时记下的 known 与 deliver 后的匹配都对着最新的成员历史，不会把新气泡误配到旧消息。
  const plusMemberHist = plus?.memberHistories
  const outboxHist = useMemo(() => {
    if (!plusMemberHist?.size) return hist
    const merged = new Map<string, CachedHistory>(plusMemberHist)
    for (const [id, h] of hist) merged.set(id, h)
    return merged
  }, [hist, plusMemberHist])
  outboxHistRef.current = outboxHist

  // 成员会话页：成员条目整项消失（主对话被删）就退回上一页。
  // 真实连接里成员会话没有原版 session，原版 ChatPage 的「会话被删退回」不覆盖这种情形，所以在这里补一条。
  // 连接重置 / 能力收回时 `plus` 为空不算 gone；`knownMember` 记住当前 sid 曾是成员会话。
  // 重连后 `plus_caps` 先到、`plus_members` 还没到（中间隔着看板快照的整批推送）：那时 `members` 为空是
  // 「还没到」而不是「都没了」，等成员快照到了（`membersLoaded`）才判 gone（#193：进成员会话被弹回去）。
  const knownMember = useRef<string | null>(null)
  if (plus && topSid && memberFor(sessions, plus, topSid)) knownMember.current = topSid
  useEffect(() => {
    // 会话已回到普通列表时不再按成员身份退回上一页（退群后成员记录仍留在旧群台账里）。
    if (plus?.membersLoaded && topSid && !sessions.has(topSid) && knownMember.current === topSid && !plus.members.some((m) => m.id === topSid)) back()
  }, [plus, sessions, topSid, back])

  // 成员会话的发件箱：真实连接的成员历史走 plus 帧（原版 history 帧只认主对话），快照一变就对一次，
  // 让回执带回来的 id 与实时帧把先显示的气泡换成对话记录里那条（mock 的成员会话走原版 history，由 onFrame 对）。
  useEffect(() => {
    if (!plus?.memberHistories?.size) return
    for (const [sid, list] of outbox.outbox) {
      if (!list.length) continue
      const h = plus.memberHistories.get(sid)
      if (h) outbox.reconcile(sid, h, !!plus.runtime.get(sid)?.busy)
    }
  }, [plus, outbox.outbox, outbox.reconcile])

  // 二开页面之间的跳转：仍走原版页面栈，系统返回手势照常可用。
  const nav: PlusNav = useMemo(
    () => ({
      openCard: (id, tab) => open({ name: 'boardCard', id, tab }),
      openBoard: () => open({ name: 'board' }),
      openArchive: (tab) => open({ name: 'archive', tab }),
      openSettings: () => open({ name: 'settings' }),
      openModelSettings: () => open({ name: 'modelSettings' }),
      openPreviews: () => open({ name: 'previews' }),
      back,
      toast: (text, ok) => toast(text, ok)
    }),
    [open, back, toast]
  )

  return useMemo<AppBridgeState>(() => {
    const onFrame = plusOnFrame

    const renderPage = (page: Page): React.ReactNode | null => {
      if (page.name === 'board') return <BoardPage source={plus} nav={nav} />
      if (page.name === 'boardCard') return <CardPage key={page.id} source={plus} id={page.id} initialTab={page.tab} nav={nav} />
      if (page.name === 'archive') return <ArchivePage source={plus} tab={page.tab} nav={nav} />
      if (page.name === 'modelSettings') return <ModelSettingsPage source={plus?.modelSettings} nav={nav} />
      if (page.name === 'previews') return <PreviewsPage source={plus} link={link} nav={nav} />
      return null
    }

    // 成员会话可能不在原版 sessions 里（真实连接下成员历史走成员帧），所以不能加 `sessions.has` 条件。
    // #219：`plus` 还没到（`plus_caps` 未到：冷启动 / 重连瞬间）时先挂占位的成员图标，别让右上角空着
    // （见 placeholderChatExt）；`plus` 到了由 buildChatExt 接管。
    const chatExt = topSid
      ? plus
        ? buildChatExt({ plus, api, open, back, sessions, personas, topSid, level, expand, draft, draftAttachments, mentionables, renderUserText, onMessageLongPress })
        : placeholderChatExt(sessions.get(topSid), topSid)
      : undefined

    const drawerExtra = plus?.board || plus?.previews ? (
      <>
        {plus?.board && (
          <button type="button" className="nav" onClick={() => nav.openBoard()}>
            <SquareKanban size={21} strokeWidth={1.8} />
            {t('board')}
            <ChevronRight size={16} className="nav__n" />
          </button>
        )}
        {plus?.previews && (
          <button type="button" className="nav" onClick={() => nav.openPreviews()}>
            <AppWindow size={21} strokeWidth={1.8} />
            {t('previewEntry')}
            <ChevronRight size={16} className="nav__n" />
          </button>
        )}
      </>
    ) : null

    const busyChats = [...sessions.values()].filter((s) => s.busy).length
    const updateRow = restartPending ? (
      <RestartingRow slow={restartPending.slow} />
    ) : plus?.update ? (
      <UpdateSection update={plus.update} ready={ready} busy={busyChats} />
    ) : null
    const hasModels = !!plus?.modelSettings
    const settingsExtra =
      hasModels || updateRow ? (
        <>
          {hasModels && (
            <>
              <div className="set__cap">{t('settingsModels')}</div>
              <div className="group">
                <button type="button" className="cell" onClick={() => nav.openModelSettings()}>
                  <span className="cell__k">
                    <b>{t('modelSettings')}</b>
                    <span>{t('modelSettingsHint')}</span>
                  </span>
                  <ChevronRight size={17} className="cell__v" />
                </button>
              </div>
            </>
          )}
          {updateRow && (
            <>
              <div className="set__cap">{t('updCap')}</div>
              <div className="group">{updateRow}</div>
            </>
          )}
        </>
      ) : null

    // #137 显示档位是全局偏好（同字号），入口在设置页「提醒与显示」分组里（插在原版设置页字号行之后）。
    const settingsDisplay = <DisplayLevelRow level={level} onLevel={onLevel} />

    // #138 阶段 3：原型交付物在交付文件页里预览。
    // - gzip === true：手机端接管两种 kind，由 PreviewFrame 拉 gz、解压成 HTML 后放进 srcdoc iframe；
    // - 没有 gz（旧原型 / gz 未产）：异地无法判断内网 lanUrl 是否可达，统一不给内网外链，
    //   这里返回 null 交回原版按普通文件预览（卡片与文件页顶栏另显示「请在电脑上查看」）。
    const filePreview = ({ sid, file }: { sid: string; file: WebDelivered }): React.ReactNode | null => {
      const pv = file.preview
      if (!pv || !isGzipPreview(pv)) return null
      // key 复用 previewKey（带版本段）：电脑端重新登记同一 id 后 updatedAt 变，整块重挂、清掉旧的加载/错误态。
      return <PreviewFrame key={previewKey(sid, file) ?? undefined} link={link?.ready ? link : null} sid={sid} file={file} />
    }

    return { onFrame, renderPage, drawerExtra, settingsExtra, settingsDisplay, filePreview, chatExt }
  }, [plus, api, link, open, back, nav, sessions, personas, topSid, level, expand, ready, restartPending, draft, mentionables, renderUserText, onMessageLongPress])
}

/** #219 占位态用的空运行态表：成员快照还没到，谁的运行态都还不知道。 */
const EMPTY_RUNTIME: Map<string, PlusRuntime> = new Map()

/**
 * #219：`plus_members` 快照还没到时，先用会话列表里的 `session.members`（电脑端 `views.ts` 的 `sessionExtras`
 * 给的 `{id,name,avatar?,personaId?}`，随 `sessions` 帧 / IndexedDB 缓存先到）拼占位成员条目：
 * 只有 id 与名字，没有职责、任务、运行态。
 * `@` 加入的成员这里 `id` 是角色 id、不是成员会话 id（`views.ts:433-437`），所以占位期间不接
 * 「打开成员会话」（`MembersPill` 不传 `onOpenMember`），等 `plus.members` 到了再启用。
 */
function placeholderMembers(session: WebSession | undefined, sid: string): PlusMember[] {
  return (session?.members ?? []).map((m) => ({ id: m.id, name: m.name, parentSid: sid, parentName: session?.title ?? '' }))
}

/**
 * #219 占位：`plus_caps` 还没到（`plus` 为空）时二开层整份不装配，成员图标也就没有。这里只挂一个占位的
 * 成员图标（数据来自会话列表里的 `session.members`，IndexedDB 缓存先上屏），其余全部交回原版；
 * `plus_caps` 到了由 `buildChatExt` 接管（桌面端不声明 members 能力的话占位图标随之消失）。
 */
function placeholderChatExt(session: WebSession | undefined, sid: string): ChatExt | undefined {
  const members = placeholderMembers(session, sid)
  if (!members.length) return undefined
  return {
    className: 'mx',
    headerExtra: <MembersPill members={members} runtime={EMPTY_RUNTIME} placeholder />
  }
}

/** 对话页插槽：把原版 ChatPage 的会话 / 历史 / 标题栏 / 底部停靠区换成二开的样子。
 * 主对话照旧用原版会话，只多挂成员入口、内联请求卡与停靠区；成员会话的身份与历史都从 `plus` 取。
 *
 * `buildChatExt` 是普通函数（不是组件），不能在里面调 hook：成员条目整项消失（主对话被删）时
 * 退回上一页的判断由 `plus-bridge` 的 `useBridgeState` 里那条 `useEffect` 负责。
 */
function buildChatExt(args: {
  plus: PlusSource
  api: AppBridgeApi
  open(p: Page): void
  back(): void
  sessions: AppBridgeApi['sessions']
  personas: AppBridgeApi['personas']
  topSid: string
  level: MsgLevel
  expand: ExpandSignal
  /** #121 阶段 2：当前会话的输入框草稿（正文 + 引用条）。 */
  draft: ComposerDraft
  /** #286：撤回排队消息后要放回输入框的附件（与草稿同一份存储）。 */
  draftAttachments: ComposerAttachments
  /** #121 阶段 2：`@` 提及候选（主对话才有）。 */
  mentionables: ComposerSuggestItem[]
  /** 用户消息正文的自定义渲染（引用成块 + @ 上色），按名单缓存过的稳定引用。 */
  renderUserText: (text: string) => React.ReactNode
  /** 长按一条消息（打开「复制 / 引用」菜单），按会话缓存过的稳定引用。 */
  onMessageLongPress: (m: MessagePress) => void
}): ChatExt {
  const { plus, api, open, back, sessions, personas, topSid, level, expand, draft, draftAttachments, mentionables, renderUserText, onMessageLongPress } = args
  const sid = topSid
  const session = sessions.get(sid)
  // 真实连接的成员会话不在原版 sessions 里，身份与历史都从 plus 取；mock 仍走原版会话与历史。
  // 普通会话列表已有它时（退群后回到顶层）不走成员分流：旧群的 removed 记录仍同 id，
  // 若按成员处理，历史会走 plus_member_session（后端因无 parentId 报成员不存在）且输入框被隐藏。
  const member: PlusMember | undefined = memberFor(sessions, plus, sid)
  const memberRt = member ? plus.runtime.get(sid) : undefined
  const memberHistory = member ? plus.memberHistories?.get(sid) : undefined
  const loadMemberHistory = plus.loadMemberHistory
  const persona = member ? memberPersona(member) : session ? personas.get(session.personaId ?? 'general') : undefined
  const seed = member ? member.id : session?.personaId
  const memberBusy = !!memberRt?.busy
  const memberWaiting = !!memberRt?.waiting
  const busy = member ? memberBusy : session?.busy ?? false
  const waiting = member ? memberWaiting : !!session?.waiting

  // #121 实时会话状态：流式草稿（`plus_chat_stream` 增量拼出来）与待办清单（`plus_chat_todos`）。
  // 只有 `plus_caps.features` 含 `chat` 时 `chatLive` / `chatAct` 才在；旧电脑不给这两个字段，界面保持原样。
  const live = plus.chatLive?.(sid)
  const loadLatest = (): void => {
    if (!api.link) return
    if (member && loadMemberHistory) loadMemberHistory(sid)
    else api.link.history(sid)
  }
  const inlineRequests = plus.requests.filter((r) => r.sid === sid && r.block.kind === 'reqcard')
  // 会话自己的成员：按 parentSid 认（不能拿整份 plus.members，那会把别的主对话的成员也画进当前会话；
  // 也不能只按 session.members 的 id 认——@ 加入的成员那里给的是角色 id，不是成员会话 id）。
  const realMembers = plus.members.filter((m) => !m.removed && m.parentSid === sid)
  // #219 成员图标占位：`plus_members` 快照还没到时先拿 `session.members` 画（别等整条快照链），
  // 快照到了（`membersLoaded`）再切真数据；重连时 `ok` 帧会清空 `memberEntries`，这时同样退回占位，图标不闪没。
  // 桌面端根本没声明 members 能力（老电脑端）时 `membersLoaded` 恒为 false，但这时也不该冒出一个占位图标，
  // 用「`memberHistories` 只在 members 能力下才给」（plus-real.ts buildSource）区分「没到」与「不支持」。
  const membersCapable = plus.memberHistories !== undefined
  const placeholder = membersCapable && !plus.membersLoaded && !realMembers.length ? placeholderMembers(session, sid) : []
  const sessionMembers = realMembers.length ? realMembers : placeholder
  const membersPlaceholder = !realMembers.length && placeholder.length > 0
  // 返回按钮写所属主对话的角色名（电脑端 MemberLogHead 的 owner）：从主对话的 persona 取，退而用成员记录的 parentName。
  const parentSession = member?.parentSid ? sessions.get(member.parentSid) : undefined
  const ownerName =
    (parentSession ? personas.get(parentSession.personaId ?? 'general')?.name : undefined) ?? member?.parentName ?? 'Deva'

  const ext: ChatExt = {
    className: 'mx',
    session,
    history: memberHistory ?? undefined,
    persona,
    seed,
    busy,
    waiting,
    speaker: member?.name,
    emptyText: member ? t('memberEmpty', { name: member.name }) : undefined,
    // 成员会话页把归属该成员的交互卡当本页自己的卡渲染（#143，见 chat.tsx 过滤）。
    memberId: member?.id,
    hideMemberAsks: !!member,
    // 进入 / 对话有更新：真实成员会话走成员历史帧；mock 的成员会话仍走原版 history。
    loadLatest,
    loadOlder: (before) => {
      if (member && loadMemberHistory) loadMemberHistory(sid, { before })
      else api.link?.history(sid, { before })
    }
  }

  // #121 会话动作（回滚 / 删轮 / 撤回 / 压缩）：`chatAct` 只在电脑端声明 `chat` 能力时才有。
  // 动作改写历史后要重拉最新一页（会话 updatedAt 不一定变，靠 chat.tsx 的 updatedAt 效应拉不到）。
  const history = memberHistory ?? api.hist.get(sid)
  const acts = plus.chatAct ? (
    <ChatActs
      sid={sid}
      act={plus.chatAct}
      rewind={plus.chatRewind === true}
      messages={history?.messages ?? []}
      onMutated={loadLatest}
      onNotice={api.toast}
    />
  ) : null

  if (member) {
    ext.headerClass = 'mx-memberhead'
    ext.header = <MemberChatHeader member={member} ownerName={ownerName} busy={busy} onBack={back} extra={acts} />
  } else if (sessionMembers.length > 0 || acts) {
    ext.headerExtra = (
      <>
        {sessionMembers.length > 0 && (
          <MembersPill
            members={sessionMembers}
            runtime={plus.runtime}
            placeholder={membersPlaceholder}
            // 占位态不接跳转：@ 加入的成员在 session.members 里是角色 id，不是成员会话 id，点了会跳错。
            onOpenMember={membersPlaceholder ? undefined : (id) => open({ name: 'chat', sid: id })}
          />
        )}
        {acts}
      </>
    )
  }

  const afterOutgoing: React.ReactNode[] = inlineRequests.map((r) => (
    <RequestCard key={r.block.id} item={r} act={plus.reqAct} onOpenCard={(id) => open({ name: 'boardCard', id })} />
  ))
  // 正在写的回复（`plus_chat_stream` 的增量）：接在发件箱 / 内联卡之后、原版三个点之前。
  // 内容为空（还没字 / 刚被整轮 live 帧替换成空）时不渲染，让原版那三个点继续显示。
  if (live?.stream) {
    // 草稿画得出内容时原版那三个点整组让位（只藏点会留下头像 + 空的 ga__col，见 ChatExt.dotsHidden）。
    ext.dotsHidden = draftShown(live.stream, level)
    afterOutgoing.push(
      <DraftReply
        key="__draft"
        draft={live.stream}
        level={level}
        expand={expand}
        persona={persona}
        seed={seed}
        speaker={member?.name}
      />
    )
  }
  if (afterOutgoing.length > 0) ext.afterOutgoing = afterOutgoing
  // #121 流式草稿不在 history 里：把草稿对象当增长信号交给对话页（每次增量都是新对象），
  // 这样思考 / 工具行 / 正文陆续到达时也按「在底部才跟随」的规则贴底（原版只认 history 等依赖）。
  /*
   * 「跟着贴底」的信号（见 chat.tsx 的 useLayoutEffect）：草稿每次增长换一个字符串（同 mid 的 rev 单调），
   * 待送达插入胶囊的条数也算进去——胶囊进出停靠区会让消息列表变高 / 变矮，少这一项时胶囊出现后列表会停在
   * 离底一段的位置，要等下一次草稿增量才贴回去（判据 check-121-mobile-chat 的 F3 抓到的就是这一帧）。
   */
  ext.followKey = `${live?.inserts?.length ?? 0}|${live?.stream ? `${live.stream.mid}:${live.stream.rev}` : '-'}`

  // #121 阶段 2 输入框能力（引用条 / `/` 指令 / `@` 提及 / 回合中插入）：只在电脑端声明 `chat` 能力时接上；
  // 旧电脑端没有 `chatAct` / `chatReturned`，输入框保持原版行为（不接管正文与提交）。
  if (plus.chatAct) {
    const canRewind = plus.chatRewind === true
    ext.composer = buildComposerExt({
      sid,
      draft,
      attachments: draftAttachments,
      commands: buildCommands(canRewind),
      mentions: mentionables,
      canRewind,
      onRewind: () => requestChatActs(sid, 'rewind')
    })
  }
  ext.onMessageLongPress = onMessageLongPress
  ext.renderUserText = renderUserText

  ext.footer = (composer) => (
    <>
      {/* #287：状态行取「当前进行中」的任务（主对话这一轮 + 本对话忙着的成员），不再只看 runtime 里的单条。 */}
      {!member && <ChatStatus tasks={chatStatusTasks(sid, session, plus.members, plus.runtime)} />}
      {!member && (
        <PendingDock
          items={plus.requests.filter((r) => r.sid === sid)}
          act={plus.reqAct}
          onOpenCard={(id) => open({ name: 'boardCard', id })}
          onNotice={api.toast}
        />
      )}
      {/* #121 阶段 3 后台任务（`plus_chat_bg` 整份快照）与待办清单（`plus_chat_todos`）：
          只在有内容时显示（有在跑的任务 / 清单还有未完成项），两条都有时合并成一行，点开弹层分两段；
          电脑端没声明 `chat-bg` 能力位时 `live.bg` 缺省，后台任务自然不出现。 */}
      <InputCapsules sid={sid} tasks={live?.bg} todo={live?.todos} act={plus.chatAct} onNotice={api.toast} />
      {/* #121 阶段 2 待送达的插入消息（`plus_chat_inserts`）：回合进行中插进去、当前步骤还没结束的消息；
          #286：撤回成功后正文放回草稿，带上传 uid 的附件连同本机预览放回输入框待发列表，
          拿不到 uid 的（旧电脑端）走中性提示、不报错。 */}
      {plus.chatAct && live?.inserts && live.inserts.length > 0 && (
        <InsertCapsule
          sid={sid}
          pending={live.inserts}
          act={plus.chatAct}
          onReturned={(text, files) => {
            const back = restoreReturnedAttachments(sid, files, api.outbox.reclaimInserts)
            restoreDraftText(sid, text)
            const missed = files.length - back
            if (missed > 0) api.toast(t('insertReturnedFiles', { n: missed }), true)
          }}
          onNotice={api.toast}
        />
      )}
      {/* 长按消息的「复制 / 引用」菜单：常驻订阅（没打开时什么都不渲染），引用写进输入框顶部的引用条。 */}
      <MessageMenu sid={sid} onNotice={api.toast} />
      {/* 成员会话与主对话共用同一个 Composer（后端零改动，走同一个 send 帧）：已移除的成员只读、不渲染输入框；
          成员在等你处理时不发消息（发送键置灰），输入框上方提示回主对话的卡片答复。 */}
      {member?.removed ? null : (
        <>
          {memberWaiting && (
            <div className="mx-wait" role="status">
              {t('memberWaitHint')}
            </div>
          )}
          {composer}
        </>
      )}
    </>
  )

  // #137 消息显示档位：思考 / 工具过程块的折叠渲染（其余 part 交回原版）；档位入口在设置页。
  // #121 阶段 3：三种新块（compaction / error / notice）与带 `path` / `size` 的交付物卡先在这里接手，
  // 其余照旧交给显示档位（`renderDisplayPart` 不认识的返回 undefined，原版渲染）。
  ext.renderPart = (p) => {
    const k = (p as { k?: string }).k
    if (k === 'compaction' || k === 'error' || k === 'notice') {
      return <BlockView p={p as unknown as PlusExtraPart} />
    }
    if (k === 'file') {
      const f = (p as unknown as { file?: PlusDelivered }).file
      if (f && hasDeliverableMeta(f)) {
        return (
          <DeliverableCard
            sid={sid}
            file={f}
            onOpen={() => open({ name: 'file', sid, file: f })}
            act={plus.chatAct}
            onNotice={api.toast}
          />
        )
      }
    }
    // #203 思考块按需拉取：占位块（带 `id`）点开时才经这里拉全文（缓存 / 去重 / 并发 2 在 thinking-cache）。
    const chatThinking = plus.chatThinking
    const thinking = chatThinking ? { sid, fetch: (s: string, src: WebPartSrc, id: string) => chatThinking(s, src, id) } : undefined
    return renderDisplayPart(p, { level, expand, ...(thinking ? { thinking } : {}) })
  }

  return ext
}

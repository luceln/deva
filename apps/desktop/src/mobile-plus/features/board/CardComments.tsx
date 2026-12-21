import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react'
import type { BoardCard, BoardComment } from '../../../shared/board-protocol'
import { isBlockingComment } from '../../../shared/board-protocol'
import { commentHasEvidence, plainPreview } from '../../../shared/board-shared-logic'
import { NativeDialog } from '../../../mobile/dialog'
import { t } from '../../strings'
import type { PlusBoardAct } from '../../plus-types'
import { Seg } from '../../primitives/Seg'
import { relativeTime } from './board-model'

/**
 * 评论页签：两级结构 + 已解决折叠 + 就地回复 + 待处理 / 记录切换（电脑端 `BoardCommentThread` 口径）。
 *
 * - 只有两级：`parentId` 为空 = 一级；有值 = 二级（回复二级时挂到它的一级父上，由写入口归一）。
 * - 已解决的一级评论默认折成一行；回复已解决的一级评论会把它重开（写入口同口径）。
 * - 「待处理 / 记录」切换只在未解决、且非系统留痕的一级评论上出现。
 * - 归档只读（`readOnly`）时整块不给回复框与操作按钮，时间照留。
 */

export function CardComments({ card, act, readOnly }: { card: BoardCard; act: PlusBoardAct; readOnly: boolean }): React.JSX.Element {
  const comments = card.comments
  const roots = useMemo(() => comments.filter((c) => !c.parentId).sort((a, b) => a.createdAt - b.createdAt), [comments])
  const repliesOf = (id: string): BoardComment[] => comments.filter((c) => c.parentId === id).sort((a, b) => a.createdAt - b.createdAt)
  const [newestFirst, setNewestFirst] = useState(false)
  const ordered = newestFirst ? [...roots].reverse() : roots
  // 计数口径同电脑端：只数未解决、非系统留痕、需要处理的一级评论
  const unresolved = roots.filter((r) => isBlockingComment(r) && !r.resolved && !r.systemNote).length

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [needsAction, setNeedsAction] = useState(true)
  const [emptyWarn, setEmptyWarn] = useState(false)
  const [opened, setOpened] = useState<Set<string>>(new Set())
  const [replyingTo, setReplyingTo] = useState<string | null>(null)
  const [replyDraft, setReplyDraft] = useState('')

  const toggleOpen = (id: string): void =>
    setOpened((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const submit = (): void => {
    const body = draft.trim()
    if (!body) {
      setEmptyWarn(true)
      return
    }
    act.commentAdd(card.id, body, { blocking: needsAction })
    setDraft('')
    setEditing(false)
    setEmptyWarn(false)
  }
  const openReply = (id: string): void => {
    setReplyingTo(id)
    setReplyDraft('')
  }
  const submitReply = (): void => {
    if (replyingTo === null) return
    const body = replyDraft.trim()
    if (!body) return
    act.commentAdd(card.id, body, { parentId: replyingTo })
    setReplyingTo(null)
    setReplyDraft('')
  }
  const [deleting, setDeleting] = useState<{ id: string; replies: number } | null>(null)
  const confirmDelete = (id: string, replyCount: number): void => setDeleting({ id, replies: replyCount })

  return (
    <section className="mx-comments" aria-label={t('boardTabComments')}>
      <div className="mx-row__head">
        <span>
          {comments.length > 0
            ? unresolved > 0
              ? t('boardSideComments', { total: comments.length, open: unresolved })
              : t('boardSideCommentsDone', { total: comments.length })
            : t('boardTabComments')}
        </span>
        {!readOnly && comments.length > 0 && (
          <Seg<'oldest' | 'newest'>
            label={t('boardCommentSortLabel')}
            value={newestFirst ? 'newest' : 'oldest'}
            onChange={(v) => setNewestFirst(v === 'newest')}
            items={[
              { key: 'oldest', label: t('boardSegOldest') },
              { key: 'newest', label: t('boardSegNewest') }
            ]}
          />
        )}
      </div>

      {!readOnly && (
        <div className="mx-creplytop">
          {editing ? (
            <div className="mx-composer">
              <textarea
                className="mx-textarea"
                value={draft}
                autoFocus
                placeholder={t('boardCommentPlaceholder')}
                onChange={(e) => {
                  setDraft(e.target.value)
                  if (emptyWarn) setEmptyWarn(false)
                }}
              />
              <div className="mx-composer__ft">
                <label className="mx-check">
                  <input type="checkbox" checked={needsAction} onChange={(e) => setNeedsAction(e.target.checked)} />
                  {t('boardCommentNeedsAction')}
                </label>
                <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setEditing(false)}>
                  {t('cancel')}
                </button>
                <button type="button" className="btn mx-btn mx-btn--sm" onClick={submit}>
                  {t('boardCommentSubmit')}
                </button>
              </div>
              {emptyWarn && (
                <div className="mx-row__meta mx-warn">
                  <TriangleAlert size={14} /> {t('boardCommentEmpty')}
                </div>
              )}
              {draft.trim() && !commentHasEvidence(draft) && (
                <div className="mx-row__meta">{t('boardCommentEvidenceHint')}</div>
              )}
            </div>
          ) : (
            <button
              type="button"
              className="mx-creplytop__ph"
              onClick={() => {
                setNeedsAction(true)
                setEditing(true)
              }}
            >
              {t('boardCommentPlaceholder')}
            </button>
          )}
        </div>
      )}

      {comments.length === 0 && !editing && <div className="mx-empty">{t('boardNoComments')}</div>}

      <div className="mx-threads">
        {ordered.map((root) => {
          const replies = repliesOf(root.id)
          // 已解决且没有未解决的回响才折叠：服务层在用户回复时会重开，这里再判一次只是防御，
          // 手改数据把 resolved 写回 true 而回复还在时不该把话藏起来（电脑端 BoardCommentThread 同口径）
          const hasUserReply = replies.some((r) => r.authorId === 'user')
          const collapsed = root.resolved === true && !hasUserReply && !opened.has(root.id)
          const rootAI = root.authorId !== 'user'
          const showAt = replies.length > 1
          return (
            <div key={root.id} className="mx-thread">
              <CommentItem
                name={root.authorName}
                ai={rootAI}
                time={relativeTime(root.createdAt)}
                resolved={root.resolved === true}
                blocking={isBlockingComment(root)}
                body={
                  collapsed ? (
                    <button type="button" className="mx-ccollapsed" onClick={() => toggleOpen(root.id)} title={t('boardCommentShow')}>
                      <ChevronRight size={16} aria-hidden />
                      <span>{plainPreview(root.body)}</span>
                    </button>
                  ) : (
                    <p className="mx-row__body">{root.body}</p>
                  )
                }
                actions={
                  !readOnly && (
                    <>
                      {root.resolved ? (
                        <>
                          <button type="button" className="mx-cact" onClick={() => toggleOpen(root.id)}>
                            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                            {collapsed ? t('boardCommentShow') : t('boardCommentHide')}
                          </button>
                          <button type="button" className="mx-cact" onClick={() => act.commentResolve(card.id, root.id, false)}>
                            {t('boardCommentReopen')}
                          </button>
                        </>
                      ) : (
                        // 系统留痕（`systemNote`）不挡门，也不该给「标已解决」：与电脑端 BoardCommentThread 的守卫同口径。
                        !root.systemNote && (
                          <button type="button" className="mx-cact" onClick={() => act.commentResolve(card.id, root.id, true)}>
                            {t('boardCommentResolve')}
                          </button>
                        )
                      )}
                      {!root.resolved && !root.systemNote && (
                        <button
                          type="button"
                          className="mx-cact"
                          onClick={() => act.commentSetBlocking(card.id, root.id, !isBlockingComment(root))}
                        >
                          {isBlockingComment(root) ? t('boardCommentBlockingClear') : t('boardCommentBlockingSet')}
                        </button>
                      )}
                      <button type="button" className="mx-cact" onClick={() => openReply(root.id)}>
                        {t('boardCommentReply')}
                      </button>
                      <button type="button" className="mx-cact mx-cact--danger" onClick={() => confirmDelete(root.id, replies.length)}>
                        {t('boardCommentDelete')}
                      </button>
                    </>
                  )
                }
              />
              {replies.length > 0 && (
                <div className="mx-replies">
                  {replies.map((r) => (
                    <CommentItem
                      key={r.id}
                      reply
                      name={r.authorName}
                      ai={r.authorId !== 'user'}
                      time={relativeTime(r.createdAt)}
                      at={showAt ? `@${root.authorName}` : undefined}
                      body={<p className="mx-row__body">{r.body}</p>}
                      actions={
                        !readOnly && (
                          <>
                            <button type="button" className="mx-cact" onClick={() => openReply(r.id)}>
                              {t('boardCommentReply')}
                            </button>
                            <button type="button" className="mx-cact mx-cact--danger" onClick={() => confirmDelete(r.id, 0)}>
                              {t('boardCommentDelete')}
                            </button>
                          </>
                        )
                      }
                    />
                  ))}
                </div>
              )}
              {!readOnly && replyingTo !== null && (replyingTo === root.id || replies.some((r) => r.id === replyingTo)) && (
                <div className="mx-replybox">
                  <textarea
                    className="mx-textarea"
                    value={replyDraft}
                    autoFocus
                    placeholder={t('boardReplyPlaceholder')}
                    onChange={(e) => setReplyDraft(e.target.value)}
                  />
                  <div className="mx-composer__ft">
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setReplyingTo(null)}>
                      {t('cancel')}
                    </button>
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={submitReply}>
                      {t('boardCommentSubmit')}
                    </button>
                  </div>
                  {replyDraft.trim() && !commentHasEvidence(replyDraft) && (
                    <div className="mx-row__meta">{t('boardCommentEvidenceHint')}</div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      {deleting && (
        <NativeDialog
          title={t('boardCommentDelete')}
          message={
            deleting.replies > 0
              ? t('boardCommentDeleteConfirmWith', { n: deleting.replies })
              : t('boardCommentDeleteConfirm')
          }
          confirmLabel={t('boardCommentDelete')}
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            act.commentDelete(card.id, deleting.id)
            setDeleting(null)
          }}
        />
      )}
    </section>
  )
}

function CommentItem({
  name,
  ai,
  time,
  at,
  resolved,
  blocking,
  body,
  actions,
  reply
}: {
  name: string
  ai: boolean
  time: string
  at?: string
  resolved?: boolean
  blocking?: boolean
  body: React.ReactNode
  actions?: React.ReactNode
  reply?: boolean
}): React.JSX.Element {
  return (
    <div className={`mx-comment${reply ? ' is-reply' : ''}`}>
      <div className="mx-comment__hd">
        <b>{name}</b>
        {ai && <span className="mx-chip">{t('boardCommentAi')}</span>}
        {at && <span className="mx-row__meta">{at}</span>}
        {resolved && <span className="mx-chip">{t('boardCommentResolved')}</span>}
        {blocking && !resolved && <span className="mx-chip">{t('boardCommentBlockingTag')}</span>}
      </div>
      <div className="mx-comment__bd">{body}</div>
      <div className="mx-comment__ft">
        <span className="mx-row__meta">{time}</span>
        {actions}
      </div>
    </div>
  )
}

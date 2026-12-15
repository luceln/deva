/**
 * 输入法（中文 / 日文等 IME）合成态守卫：**「回车提交」类输入框统一用它**。
 *
 * ## 为什么不能只看 `nativeEvent.isComposing`
 *
 * 拼音输入时按 Enter 是「确认候选字」，浏览器仍处在合成中。多数浏览器此时
 * `isComposing === true`，但 **Safari / 部分 IME 在「确认候选」那一下的 Enter 上
 * `isComposing` 会是 `false`** —— 只靠它，Enter 会被当成提交，把还没成词的拼音字母存下去，
 * 同时输入框被卸载（用户看到「光标跳走」）。所以自己用 `onCompositionStart/End` 置位，
 * 合成结束后再开一个极短窗口兜住「compositionend 与 Enter 同帧、顺序不定」的差异。
 *
 * ## 与 `BoardCardProps.tsx` 里那份的关系
 *
 * 标签格（`BoardCardTags`）里有一段等价的手写实现，历史比这个文件早；那里的浮层收起、
 * 拆分口径与提交都缠在一起，没有一并改过去（改它要动标签格的提交链路）。
 * **新写「回车提交」的输入框一律用这里**，别再手抄第三份。
 */
import { useCallback, useEffect, useRef } from 'react'

/** 合成刚结束的这段时间（ms）内的 Enter 也不当提交。 */
const JUST_ENDED_MS = 50

export function useImeComposing(): {
  /** 挂到输入框上的 `onCompositionStart/End`。 */
  compositionHandlers: { onCompositionStart: () => void; onCompositionEnd: () => void }
  /** 这一下回车**不该**提交（输入法合成中或刚结束）。 */
  blocksSubmit: (event: { nativeEvent: { isComposing?: boolean } }) => boolean
} {
  const composingRef = useRef(false)
  const justEndedRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
  )
  const onCompositionStart = useCallback(() => {
    composingRef.current = true
    justEndedRef.current = false
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])
  const onCompositionEnd = useCallback(() => {
    composingRef.current = false
    justEndedRef.current = true
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      justEndedRef.current = false
    }, JUST_ENDED_MS)
  }, [])
  const blocksSubmit = useCallback(
    (event: { nativeEvent: { isComposing?: boolean } }) =>
      Boolean(event.nativeEvent.isComposing) || composingRef.current || justEndedRef.current,
    []
  )
  return { compositionHandlers: { onCompositionStart, onCompositionEnd }, blocksSubmit }
}

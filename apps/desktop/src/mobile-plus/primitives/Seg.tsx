/**
 * 分段切换：直接渲染原版 `.seg` 结构（`mobile.css:529-531`，用法同 `settings.tsx:138-144`）。
 *
 * 用「一组切换按钮」语义（`role=group` + 每个按钮 `aria-pressed`），与 `CardDecisions` 里手写的
 * `.seg` 一致。原版 `.seg` 本身没写 role，所以不挂 `tablist/tab`：挂了就得补 ←/→/Home/End 与
 * roving tabindex，否则是一个「有 tab 语义却不能用键盘切换」的半成品。分段控件只是二选一 / 三选一
 * 的切换，不是真正的页签，用按钮语义更贴切。
 */
export function Seg<T extends string>({
  label,
  items,
  value,
  onChange
}: {
  label: string
  items: readonly { key: T; label: string }[]
  value: T
  onChange(v: T): void
}): React.JSX.Element {
  return (
    <span className="seg" role="group" aria-label={label}>
      {items.map((x) => (
        <button
          key={x.key}
          type="button"
          className={x.key === value ? 'is-on' : ''}
          aria-pressed={x.key === value}
          onClick={() => onChange(x.key)}
        >
          {x.label}
        </button>
      ))}
    </span>
  )
}

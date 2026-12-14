/** 通用开关（受控）。`disabled` 期间不可点（如 IPC 读取/写入进行中）。 */
export function Switch({
  checked,
  onChange,
  title,
  disabled
}: {
  checked: boolean
  onChange: (next: boolean) => void
  title?: string
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      title={title}
      disabled={disabled}
      className={`switch${checked ? ' is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__knob" />
    </button>
  )
}
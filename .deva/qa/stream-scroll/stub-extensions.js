/** store/extensions 桩：blocks.tsx 会读 skills；本用例不验技能。 */
export function useExtensions() {
  const noop = () => undefined
  /* personas / remove / reorderPersonas 供外壳 ChatFirstShell 挂载时解构（它渲染侧栏 ResizeHandle） */
  return { skills: [], mcp: [], personas: [], remove: noop, reorderPersonas: noop }
}
export function rolesAllow() {
  return true
}

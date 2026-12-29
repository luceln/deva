/**
 * 预览态（纯浏览器 + mock）里 `localStorage` 的共用守卫。
 *
 * 为什么单独一个文件：`localStorage` 在部分环境里**碰一下就抛**（空来源 / sandboxed iframe：
 * `srcdoc` + `sandbox="allow-scripts"`，手机端把原型预览塞进 iframe 时就是这种环境），
 * 这属于「这个环境没有持久化」，不是「数据坏了」——读写的调用方要据此安静回落（内存态 / 种子），
 * 不要打红字。看板（board-mock）、会话（chat-mock）两处共用同一判法，故收在这里一份。
 */

export function isStorageBlocked(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'SecurityError'
}

export const NO_STORAGE_NOTE =
  '[mock] 当前环境无 localStorage（空来源 / sandboxed），不持久化，按种子 / 内存态运行'

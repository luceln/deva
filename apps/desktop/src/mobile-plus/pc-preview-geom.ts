/** PC 原型缩放预览的尺寸换算（#138 阶段 2）：组件只管测量与样式，算术集中在这里，便于判据直接 import。 */

/** PC 桌面视口宽：iframe 固定按这个宽排版，再整体缩到手机容器宽。 */
export const PC_VIEWPORT_WIDTH = 1280

/** 缩放比例 = 容器宽 / 1280；容器还没量到（宽 0）时给 0，调用方据此先不渲染 iframe。 */
export function pcPreviewScale(boxW: number): number {
  return boxW > 0 ? boxW / PC_VIEWPORT_WIDTH : 0
}

/** iframe 的虚拟视口高 = 容器高 / scale，缩放后正好铺满容器高（内容超出时在 iframe 内滚动）。 */
export function pcViewportHeight(boxH: number, scale: number): number {
  return scale > 0 ? boxH / scale : 0
}

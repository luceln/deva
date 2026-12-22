/**
 * 内置浏览器的设备预设（#139）：把网页视口调成手机尺寸、按设备 DPR 渲染，用于在 Deva 内置浏览器面板里
 * 查看手机原型。只改视口 + DPR，不动 UA、不改窗口尺寸（UA 由浏览器分区统一设置，见 pages.ts 的 browserSession）。
 *
 * 主进程（setPageDevice / openUrlInBrowser）与渲染层（设备下拉、按 kind 选默认预设）共用这一份数据。
 */

export type DevicePresetId = 'auto' | 'iphone-se' | 'iphone-16' | 'iphone-16-pro-max' | 'pixel-9' | 'galaxy-a55'

export interface DevicePreset {
  id: DevicePresetId
  label: string
  /** 视口宽（CSS 像素）；auto 为 null（不模拟，用容器原始尺寸）。 */
  width: number | null
  /** 视口高（CSS 像素）；auto 为 null。 */
  height: number | null
  /** 设备像素比；auto 为 null。 */
  dpr: number | null
}

/** 六档设备预设，顺序固定：auto 在最前（默认）。数值取 Chrome DevTools 设备模式（screen 尺寸）。 */
export const DEVICE_PRESETS: DevicePreset[] = [
  { id: 'auto', label: '自适应', width: null, height: null, dpr: null },
  { id: 'iphone-se', label: 'iPhone SE', width: 375, height: 667, dpr: 2 },
  { id: 'iphone-16', label: 'iPhone 16', width: 393, height: 852, dpr: 3 },
  { id: 'iphone-16-pro-max', label: 'iPhone 16 Pro Max', width: 440, height: 956, dpr: 3 },
  { id: 'pixel-9', label: 'Pixel 9', width: 412, height: 924, dpr: 2.625 },
  { id: 'galaxy-a55', label: 'Galaxy A55', width: 360, height: 800, dpr: 2.25 }
]

/** 新开标签按原型种类给的默认预设：手机原型用 iPhone 16，PC 原型用 auto（不模拟）。 */
export function defaultPresetForKind(kind: 'mobile' | 'pc'): DevicePresetId {
  return kind === 'mobile' ? 'iphone-16' : 'auto'
}

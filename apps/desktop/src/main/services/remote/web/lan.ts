import { networkInterfaces } from 'node:os'

/**
 * 本机可供局域网访问的 IPv4 地址（常见的家用 / 办公网段排前面）。
 *
 * 单独成一个模块：内网 server（`server.ts`）与原型预览的 URL 生成（`../../previews.ts`）都要用它，
 * 放在 server.ts 里会让 previews ↔ server 互相 import。
 */
export function lanAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) {
      if (i.internal || i.family !== 'IPv4') continue
      // 169.254 = 没拿到 DHCP 的自动地址，手机连不上；WSL / Hyper-V 的虚拟网卡也常用它
      if (i.address.startsWith('169.254.')) continue
      out.push(i.address)
    }
  const rank = (a: string): number =>
    a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b))
}

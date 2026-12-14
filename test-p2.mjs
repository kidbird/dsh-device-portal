// P2 自检：不经过 Web 层，直接测探活与输入校验。
// 用法：node --experimental-default-type=module test-p2.mjs
import { probe, normalizeTarget, inferPlatform } from './index.js'

const targets = [
  ['本机 pocket', '127.0.0.1', 3081],
  ['.10 pocket', '172.16.200.10', 3081],
  ['.10 pandora', '172.16.200.10', 60291],
  ['不可达端口', '172.16.200.10', 59999],
  ['不存在的主机', '172.16.200.99', 3081],
]

console.log('=== 探活 ===')
for (const [label, host, port] of targets) {
  const started = Date.now()
  const result = await probe(host, port, 3000)
  console.log(
    label.padEnd(14),
    String(host + ':' + port).padEnd(22),
    result.online ? `online  http=${result.httpStatus} ${result.latencyMs}ms` : `offline reason=${result.reason}`,
    `(${Date.now() - started}ms)`,
  )
}

console.log('\n=== 输入校验 ===')
const cases = [
  [{ host: '172.16.200.10', port: 3081, name: '', pin: '' }, 'ok'],
  [{ host: '172.16.200.10', port: 3081, name: 'huawei', pin: '12345678' }, 'ok'],
  [{ host: 'http://172.16.200.10', port: 3081 }, 'host-invalid'],
  [{ host: '', port: 3081 }, 'host-required'],
  [{ host: '10.0.0.5', port: 0 }, 'port-invalid'],
  [{ host: '10.0.0.5', port: 70000 }, 'port-invalid'],
  [{ host: '10.0.0.5', port: 3081, pin: 'abc' }, 'pin-invalid'],
  [{ host: '10.0.0.5', port: 3081, pin: 'has space' }, 'pin-invalid'],
]
for (const [input, expected] of cases) {
  const result = normalizeTarget(input)
  const actual = result.error ?? 'ok'
  const ok = actual === expected
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(input).padEnd(72)} → ${actual}${ok ? '' : ` (expected ${expected})`}`)
}

console.log('\n=== 平台推断 ===')
const platformCases = [
  [['/Users/kidbird/code'], 'darwin'],
  [['C:\\Users\\x\\code'], 'win32'],
  [['D:/work/project'], 'win32'],
  [['/home/ubuntu/code'], 'linux'],
  [['/root/work'], 'linux'],
  [['/opt/build'], 'linux'],
  [['/Volumes/kidbird/code'], null],
  [[], null],
  [[undefined, null, ''], null],
]
let pfail = 0
for (const [paths, expected] of platformCases) {
  const actual = inferPlatform(paths)
  const ok = actual === expected
  if (!ok) pfail += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(paths).padEnd(32)} -> ${actual}${ok ? '' : ` (expected ${expected})`}`)
}
console.log(pfail === 0 ? '\n平台推断全部通过' : `\n平台推断失败 ${pfail} 项`)
process.exitCode = pfail === 0 ? 0 : 1

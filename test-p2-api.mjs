// P2 API 集成自检：用最小 fake ctx 跑真实的 apply()，直接调用注册的 handler。
// 不需要浏览器、不需要认证 cookie，验证的是插件自身的完整读写链路。
//
// 用法：ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test-p2-api.mjs

import { mkdtemp, readFile, stat, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { apply } from './index.js'

// 真实 home 与本地 pocket PIN：用于验证「添加时校验密码」这条真实链路。
// 打本机而不是远端，避免消耗对面 pocket 的握手额度。
const realHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
let LOCAL_PIN = ''
try {
  LOCAL_PIN = (await readFile(join(realHome, 'dsh-pocket', 'token-lan'), 'utf8')).trim()
} catch { /* 没装 pocket 时跳过带 PIN 的用例 */ }

const home = await mkdtemp(join(tmpdir(), 'dsp-test-'))
process.env.DSH_HOME = home

let pass = 0
let fail = 0
function check(label, condition, detail = '') {
  if (condition) {
    pass += 1
    console.log(`PASS  ${label}`)
  } else {
    fail += 1
    console.log(`FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

// ---------------------------------------------------------------- fake ctx

const routeRef = { current: null }
const cleanups = []

const fakeCtx = {
  logger: () => ({ info() {}, warn() {}, error() {} }),
  effect(fn, _label) {
    const dispose = fn()
    if (typeof dispose === 'function') cleanups.push(dispose)
    return () => {}
  },
  webServer: {
    register(route) {
      routeRef.current = route
      return () => { routeRef.current = null }
    },
  },
}

apply(fakeCtx)
// 等异步加载完成（读盘 + 首轮探活）
await new Promise((resolve) => setTimeout(resolve, 300))

check('注册了 prefix 路由', routeRef.current !== null)
check('路由路径正确', routeRef.current?.path === '/device-portal/api', routeRef.current?.path)
check('路由要求鉴权', routeRef.current?.auth === 'required', String(routeRef.current?.auth))

// ---------------------------------------------------------------- 调用辅助

function call(method, path, body) {
  return new Promise((resolve) => {
    const listeners = {}
    const req = {
      method,
      url: path,
      on(event, handler) {
        ;(listeners[event] ??= []).push(handler)
        return req
      },
      destroy() {},
    }
    const chunks = []
    let status = 0
    const headers = {}
    let payload = ''
    const res = {
      destroyed: false,
      writeHead(code, value) {
        status = code
        Object.assign(headers, value ?? {})
        return res
      },
      end(text) {
        payload = text ?? ''
        resolve({ status, headers, json: payload === '' ? null : JSON.parse(payload) })
      },
    }

    const handler = routeRef.current.handler
    void handler(req, res)

    // 喂 body
    setImmediate(() => {
      if (body !== undefined) {
        const text = JSON.stringify(body)
        for (const fn of listeners.data ?? []) fn(Buffer.from(text, 'utf8'))
      }
      for (const fn of listeners.end ?? []) fn()
    })
  })
}

// ---------------------------------------------------------------- 场景

console.log('\n=== 空清单 ===')
let r = await call('GET', '/device-portal/api/state')
check('GET /state 200', r.status === 200, String(r.status))
check('初始设备数为 0', r.json?.devices?.length === 0, JSON.stringify(r.json))

console.log('\n=== 添加设备（本机 pocket） ===')
r = await call('POST', '/device-portal/api/devices', {
  name: 'local-pocket',
  host: '127.0.0.1',
  port: 3081,
  pin: LOCAL_PIN,
})
check('POST /devices 200', r.status === 200, String(r.status))
check('返回设备名', r.json?.device?.name === 'local-pocket', JSON.stringify(r.json?.device))
check('探活判定为在线', r.json?.device?.status === 'online', JSON.stringify(r.json?.device))
check('记录了延迟', typeof r.json?.device?.latencyMs === 'number', String(r.json?.device?.latencyMs))

console.log('\n=== 重复添加同一目标 ===')
r = await call('POST', '/device-portal/api/devices', {
  name: 'local-pocket-renamed',
  host: '127.0.0.1',
  port: 3081,
  pin: LOCAL_PIN,
})
check('标记为更新而非新增', r.json?.updated === true, JSON.stringify(r.json))

r = await call('GET', '/device-portal/api/state')
check('仍然只有 1 台', r.json?.devices?.length === 1, JSON.stringify(r.json?.devices?.length))
check('名称已更新', r.json?.devices?.[0]?.name === 'local-pocket-renamed', r.json?.devices?.[0]?.name)

const deviceId = r.json?.devices?.[0]?.id

console.log('\n=== 持久化与权限 ===')
const devicesFile = join(home, 'dsh-device-portal', 'devices.json')
const secretsFile = join(home, 'dsh-device-portal', 'secrets.json')
const devicesText = await readFile(devicesFile, 'utf8')
check('devices.json 不含 PIN', LOCAL_PIN === '' || !devicesText.includes(LOCAL_PIN))
const devicesMode = (await stat(devicesFile)).mode & 0o777
check('devices.json 权限 0600', devicesMode === 0o600, devicesMode.toString(8))
const secretsText = await readFile(secretsFile, 'utf8')
check('secrets.json 保存了 PIN', LOCAL_PIN !== '' && secretsText.includes(LOCAL_PIN))
const secretsMode = (await stat(secretsFile)).mode & 0o777
check('secrets.json 权限 0600', secretsMode === 0o600, secretsMode.toString(8))

console.log('\n=== 探活与校验 ===')
r = await call('POST', `/device-portal/api/devices/${deviceId}/probe`)
check('手动探活 200', r.status === 200, String(r.status))
check('探活结果在线', r.json?.device?.status === 'online', JSON.stringify(r.json?.device))

r = await call('POST', '/device-portal/api/devices', { host: 'http://bad', port: 3081 })
check('拒绝带协议的地址', r.status === 400 && r.json?.error === 'host-invalid', JSON.stringify(r.json))

r = await call('POST', '/device-portal/api/devices', { host: '1.2.3.4', port: 3081, pin: 'x' })
check('拒绝过短 PIN', r.status === 400 && r.json?.error === 'pin-invalid', JSON.stringify(r.json))

r = await call('GET', '/device-portal/api/nope')
check('未知端点 404', r.status === 404, String(r.status))

r = await call('DELETE', '/device-portal/api/devices')
check('方法不符 405', r.status === 405, String(r.status))

console.log('\n=== 移除 ===')
r = await call('POST', `/device-portal/api/devices/${deviceId}/remove`)
check('移除 200', r.status === 200, String(r.status))
r = await call('GET', '/device-portal/api/state')
check('清单已空', r.json?.devices?.length === 0, JSON.stringify(r.json?.devices?.length))
const secretsAfter = JSON.parse(await readFile(secretsFile, 'utf8'))
check('PIN 已随设备删除', Object.keys(secretsAfter.pins ?? {}).length === 0, JSON.stringify(secretsAfter))

// ---------------------------------------------------------------- 收尾

for (const dispose of cleanups.reverse()) {
  try { dispose() } catch { /* 忽略 */ }
}
await rm(home, { recursive: true, force: true })

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1

// P5 自检：loopback 代理是否能把远端完整界面代理进来（iframe 嵌入的前提）。
// 需要 DSP_HOST / DSP_PIN。
import { fetchRemoteCookie } from './remote-client.mjs'
import { createDeviceProxy } from './proxy.mjs'
import { connectWebSocket } from './ws-raw.mjs'
import { rawHttp, parseHttpResponse } from './remote-client.mjs'

const HOST = process.env.DSP_HOST ?? ''
const PORT = Number(process.env.DSP_PORT ?? 3081)
const PIN = process.env.DSP_PIN ?? ''

if (HOST === '' || PIN === '') {
  console.log('SKIP  test-p5 需要 DSP_HOST 与 DSP_PIN 环境变量')
  process.exit(0)
}

let pass = 0
let fail = 0
const check = (label, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`PASS  ${label}`) }
  else { fail += 1; console.log(`FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`) }
}

console.log('=== 准备 ===')
const { cookie } = await fetchRemoteCookie({ host: HOST, port: PORT, pin: PIN })
check('换到 cookie', cookie.length > 0, `${cookie.length} 字节`)

const proxy = await createDeviceProxy({ host: HOST, port: PORT, cookie })
console.log('  代理端口:', proxy.port)
check('代理已监听', proxy.port > 0)

console.log('\n=== 通过代理取首页 ===')
const page = await rawHttp({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: '/', timeoutMs: 15_000 })
const parsed = parseHttpResponse(page.buffer)
check('首页 200', parsed.status === 200, String(parsed.status))
check('是 HTML', (parsed.headers['content-type']?.[0] ?? '').includes('text/html'), parsed.headers['content-type']?.[0])
check('是远端应用而不是登录页', parsed.body.includes('__DSH_BOOT__'), parsed.body.slice(0, 80))
check('剥掉了 frame-ancestors', !(parsed.headers['content-security-policy']?.[0] ?? '').includes('frame-ancestors'))
check('没有 X-Frame-Options', parsed.headers['x-frame-options'] === undefined)

console.log('\n=== 通过代理调远端 API ===')
const api = await rawHttp({
  host: '127.0.0.1',
  port: proxy.port,
  method: 'POST',
  path: '/api/session/list',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'p5', method: 'session/list', payload: { args: { _request: {} } } }),
  timeoutMs: 15_000,
})
const apiParsed = parseHttpResponse(api.buffer)
let apiOk = false
try {
  apiOk = JSON.parse(apiParsed.body)?.result?.ok === true
} catch { /* 保持 false */ }
check('unary 调用成功', apiOk, apiParsed.body.slice(0, 120))

console.log('\n=== 通过代理建 WebSocket ===')
const ws = await connectWebSocket({ host: '127.0.0.1', port: proxy.port, path: '/api/remote.mux', timeoutMs: 10_000 })
check('WS 握手 101', true)
const message = await new Promise((resolve) => {
  ws.on('message', (text) => resolve(JSON.parse(text)))
  ws.on('close', ({ code }) => resolve({ closed: code }))
  setTimeout(() => resolve({ timeout: true }), 8000)
  ws.sendText(JSON.stringify({ type: 'open', streamId: 'p5', endpoint: 'workspace/follow', payload: { args: {} } }))
})
const workspaces = message?.value?.type === 'baseline' ? (message.value.value.items ?? []) : []
check('收到 workspace baseline', workspaces.length > 0, JSON.stringify(message).slice(0, 120))
ws.close()

console.log('\n=== 清理 ===')
await proxy.close()
check('代理已关闭', true)

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1

// 被控端自检：鉴权、cookie、反代改写、CSP 剥离。用一个假上游代替真实 DSH，完全离线。
import { createServer } from 'node:http'
import { createPortalServer } from './server.mjs'
import { rawHttp, parseHttpResponse } from './remote-client.mjs'

let pass = 0
let fail = 0
const check = (label, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`PASS  ${label}`) }
  else { fail += 1; console.log(`FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`) }
}

// ---- 假上游：回显它收到的路径与关键请求头 ----
const seen = []
const upstream = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    seen.push({ url: req.url, host: req.headers.host, origin: req.headers.origin })
    const body = JSON.stringify({ url: req.url, host: req.headers.host, origin: req.headers.origin })
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'x-frame-options': 'DENY',
    })
    res.end(body)
  })
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
console.log('假上游端口:', upstreamPort)

// ---- 被控端 ----
const PASSWORD = 'testpass123'
const portal = await createPortalServer({
  host: '127.0.0.1',
  port: 0,
  password: PASSWORD,
  upstreamHost: '127.0.0.1',
  upstreamPort,
  launchToken: () => 'launch-token-xyz',
})
console.log('被控端端口:', portal.port)

const get = async (path, headers = {}) => {
  const response = await rawHttp({ host: '127.0.0.1', port: portal.port, method: 'GET', path, headers, timeoutMs: 8000 })
  return parseHttpResponse(response.buffer)
}

console.log('\n=== 鉴权 ===')
let res = await get('/')
check('无 cookie 返回登录页 401', res.status === 401, String(res.status))
check('登录页含密码输入框', res.body.includes('type="password"'), res.body.slice(0, 60))

res = await get('/?token=wrongpass')
check('密码错误 401', res.status === 401, String(res.status))
check('密码错误有提示', res.body.includes('密码不正确'), res.body.slice(0, 200))

res = await get(`/?token=${PASSWORD}`)
check('密码正确 303', res.status === 303, String(res.status))
const setCookie = res.headers['set-cookie']?.[0] ?? ''
check('下发了会话 cookie', setCookie.startsWith('dsh-portal-'), setCookie.slice(0, 40))
check('cookie 是 HttpOnly', setCookie.includes('HttpOnly'), setCookie)
const cookie = setCookie.split(';')[0]

console.log('\n=== 反代改写 ===')
res = await get('/', { Cookie: cookie })
check('带 cookie 通过 200', res.status === 200, String(res.status))
check('剥掉了 CSP', res.headers['content-security-policy'] === undefined)
check('剥掉了 X-Frame-Options', res.headers['x-frame-options'] === undefined)
const echoed = JSON.parse(res.body)
check('Host 改写为上游权威', echoed.host === `127.0.0.1:${upstreamPort}`, echoed.host)
check('首个根路径补了 launch token', echoed.url.includes('token=launch-token-xyz'), echoed.url)

// 真实 DSH 首次交换后会给浏览器下发 dsh-auth-* cookie，这里模拟它
await get('/', { Cookie: `${cookie}; dsh-auth-abc123=xyz`, Origin: 'http://127.0.0.1:9999' })
const last = seen[seen.length - 1]
check('Origin 改写为上游权威', last.origin === `http://127.0.0.1:${upstreamPort}`, String(last.origin))
check('已有 dsh-auth cookie 时不再补 token', !last.url.includes('token='), last.url)

// `?token=` 是访问密码通道：已登录状态下带错误 token 仍应被当作鉴权尝试拒绝
const guarded = await get('/?token=not-the-password', { Cookie: cookie })
check('已登录时带错误 token 仍被拒', guarded.status === 401, String(guarded.status))

console.log('\n=== 失效 cookie ===')
res = await get('/', { Cookie: 'dsh-portal-deadbeef=wrong' })
check('伪造 cookie 被拒 401', res.status === 401, String(res.status))

console.log('\n=== 清理 ===')
await portal.close()
await new Promise((resolve) => upstream.close(resolve))
check('两端均已关闭', true)

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1

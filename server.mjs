// 被控端：把本机 DSH 的 Web 界面暴露到一个独立端口，自带密码。
//
// 这样远端不需要装 dsh-pocket：只要装了本插件并打开「被控端」，就能被别的机器连上。
//
// 职责：
//   1. 鉴权：`GET /?token=<密码>` 换一个会话 cookie；没有有效 cookie 就返回登录页。
//   2. 反代：把请求转发到本机 DSH 的 loopback 地址，并改写 Host/Origin/Referer，
//      否则 DSH 的浏览器信任栅栏会 403。
//   3. 首次补 token：DSH 的浏览器会话要先 `GET /?token=<launch token>` 换 cookie，
//      所以首个根路径请求由代理补上进程级的 launch token。
//   4. 剥掉响应里的 CSP 与 X-Frame-Options，让控制端可以把界面嵌进 iframe。
//
// 用裸 TCP 而不是 node:http：上游虽是 loopback，但这样能原样透传 chunked / 压缩 / SSE / WebSocket，
// 不必自己解码分帧。

import { createServer, connect } from 'node:net'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const STRIP_RESPONSE_HEADERS = new Set(['content-security-policy', 'x-frame-options'])

function authority(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function headerEnd(buffer) {
  return buffer.indexOf('\r\n\r\n')
}

function parseHeaderBlock(text) {
  const lines = text.split('\r\n')
  const startLine = lines.shift() ?? ''
  const headers = []
  for (const line of lines) {
    if (line === '') continue
    const index = line.indexOf(':')
    if (index <= 0) continue
    headers.push([line.slice(0, index).trim(), line.slice(index + 1).trim()])
  }
  return { startLine, headers }
}

function headerValue(headers, name) {
  const lower = name.toLowerCase()
  let found
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) found = value
  }
  return found
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function cookieName(secret) {
  return `dsh-portal-${createHash('sha256').update(secret).digest('hex').slice(0, 16)}`
}

function readCookie(headers, name) {
  const raw = headerValue(headers, 'cookie')
  if (raw === undefined) return undefined
  for (const part of raw.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

function loginPage(message) {
  const note = message === undefined ? '' : `<p class="err">${message}</p>`
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>远程 DSH · 访问验证</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#111318;color:#e8eaed;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.card{width:min(360px,86vw);padding:28px;border:1px solid #2a2f3a;border-radius:14px;background:#171a21}
h1{margin:0 0 6px;font-size:17px;font-weight:600}
p{margin:0 0 16px;color:#9aa3b2;font-size:13px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #2f3644;border-radius:8px;
background:#0f1218;color:inherit;font:inherit}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#3b82f6;color:#fff;
font:inherit;font-weight:600;cursor:pointer}
.err{color:#f87171;font-size:13px;margin:10px 0 0}
</style></head><body>
<form class="card" method="GET" action="/">
  <h1>远程 DSH</h1>
  <p>请输入本机配置的访问密码</p>
  <input name="token" type="password" autofocus autocomplete="current-password" placeholder="访问密码">
  <button type="submit">进入</button>
  ${note}
</form></body></html>`
}

/**
 * 创建被控端。
 * @param {object} options
 * @param {string} options.host 监听地址
 * @param {number} options.port 监听端口；0 表示随机
 * @param {string} options.password 访问密码
 * @param {string} options.upstreamHost 本机 DSH 的监听地址（通常是 127.0.0.1）
 * @param {number} options.upstreamPort 本机 DSH 的端口
 * @param {() => string} options.launchToken 取 DSH 进程级 launch token
 * @param {(line: string) => void} [options.log] 调试日志
 * @returns {Promise<{host: string, port: number, close: () => Promise<void>}>}
 */
export function createPortalServer({
  host = '0.0.0.0',
  port = 0,
  password,
  upstreamHost = '127.0.0.1',
  upstreamPort,
  launchToken = () => '',
  log,
}) {
  const sessionSecret = randomBytes(24).toString('hex')
  const sessionCookieName = cookieName(sessionSecret)
  const upstreamAuthority = authority(upstreamHost, upstreamPort)

  // 连错几次就锁一会儿，避免被暴力猜密码
  const failures = new Map()

  const server = createServer((client) => {
    let buffer = Buffer.alloc(0)
    let forwarded = false

    const reply = (status, reason, headers, body = '') => {
      if (client.destroyed) return
      const lines = [
        `HTTP/1.1 ${status} ${reason}`,
        ...headers.map(([key, value]) => `${key}: ${value}`),
        'connection: close',
        `content-length: ${Buffer.byteLength(body)}`,
      ]
      client.end(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), Buffer.from(body)]))
    }

    const onData = (chunk) => {
      if (forwarded) return
      buffer = Buffer.concat([buffer, chunk])
      const end = headerEnd(buffer)
      if (end === -1) {
        if (buffer.length > 64 * 1024) {
          client.off('data', onData)
          reply(431, 'Request Header Fields Too Large', [['content-type', 'text/plain']], 'header too large')
        }
        return
      }
      client.off('data', onData)
      const head = buffer.subarray(0, end).toString('latin1')
      const rest = buffer.subarray(end + 4)
      buffer = Buffer.alloc(0)

      const { startLine, headers } = parseHeaderBlock(head)
      const parts = startLine.split(' ')
      if (parts.length < 3) {
        reply(400, 'Bad Request', [['content-type', 'text/plain']], 'bad request')
        return
      }
      const [method, path] = parts

      // ---- 鉴权 ----
      let url
      try {
        url = new URL(path, `http://${upstreamAuthority}`)
      } catch {
        reply(400, 'Bad Request', [['content-type', 'text/plain']], 'bad url')
        return
      }

      const failed = failures.get(client.remoteAddress) ?? 0
      if (failed >= 5) {
        reply(429, 'Too Many Requests', [['content-type', 'text/html; charset=utf-8']],
          loginPage('尝试次数过多，请稍后再试。'))
        return
      }

      const supplied = url.searchParams.get('token')
      if (supplied !== null && supplied !== '') {
        if (!safeEqual(supplied, password)) {
          failures.set(client.remoteAddress, failed + 1)
          reply(401, 'Unauthorized', [['content-type', 'text/html; charset=utf-8']], loginPage('密码不正确。'))
          return
        }
        failures.delete(client.remoteAddress)
        // 密码正确：下发会话 cookie 并回到干净路径
        const cookie = `${sessionCookieName}=${sessionSecret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
        reply(303, 'See Other', [['set-cookie', cookie], ['location', '/'], ['cache-control', 'no-store']])
        return
      }

      const cookie = readCookie(headers, sessionCookieName)
      if (cookie === undefined || !safeEqual(cookie, sessionSecret)) {
        reply(401, 'Unauthorized', [['content-type', 'text/html; charset=utf-8'], ['cache-control', 'no-store']],
          loginPage())
        return
      }

      // ---- 反代 ----
      forwarded = true
      const isUpgrade = (headerValue(headers, 'upgrade') ?? '').toLowerCase() === 'websocket'
      const hasDshCookie = (headerValue(headers, 'cookie') ?? '').includes('dsh-auth-')

      // 首个根路径请求补 launch token，让 DSH 把浏览器会话 cookie 发出来。
      // 注意 `?token=` 在本服务上被用作访问密码，走到这里的请求不会带它（带了就是鉴权尝试）。
      // 已有 dsh-auth cookie 说明会话已建立，不再补，避免重定向循环。
      let upstreamPath = path
      if (!isUpgrade && method === 'GET' && url.pathname === '/' && !hasDshCookie) {
        const token = launchToken()
        if (token !== '') {
          const next = new URL(path, `http://${upstreamAuthority}`)
          next.searchParams.set('token', token)
          upstreamPath = `${next.pathname}${next.search}`
        }
      }

      const rewritten = []
      for (const [key, value] of headers) {
        const lower = key.toLowerCase()
        if (lower === 'host') { rewritten.push(['host', upstreamAuthority]); continue }
        if (lower === 'origin') { rewritten.push(['origin', `http://${upstreamAuthority}`]); continue }
        if (lower === 'referer') {
          try {
            const ref = new URL(value)
            rewritten.push(['referer', `http://${upstreamAuthority}${ref.pathname}${ref.search}`])
          } catch { /* 丢掉非法 referer */ }
          continue
        }
        if (lower === 'sec-fetch-site') { rewritten.push(['sec-fetch-site', 'same-origin']); continue }
        if (!isUpgrade && ['connection', 'keep-alive', 'transfer-encoding', 'upgrade'].includes(lower)) continue
        rewritten.push([key, value])
      }
      if (!isUpgrade) rewritten.push(['connection', 'close'])

      const upstream = connect({ host: upstreamHost, port: upstreamPort })
      upstream.on('error', (error) => {
        log?.(`portal upstream error: ${error.code ?? error.message}`)
        if (!client.destroyed) {
          reply(502, 'Bad Gateway', [['content-type', 'text/plain; charset=utf-8']], 'upstream unreachable')
        }
      })
      upstream.setNoDelay?.(true)
      upstream.write(Buffer.from(
        `${method} ${upstreamPath} HTTP/1.1\r\n${rewritten.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`,
        'latin1',
      ))
      if (rest.length > 0) upstream.write(rest)

      let responseBuffer = Buffer.alloc(0)
      let headSent = false
      const onUpstreamData = (chunk) => {
        if (headSent) {
          if (!client.destroyed) client.write(chunk)
          return
        }
        responseBuffer = Buffer.concat([responseBuffer, chunk])
        const index = headerEnd(responseBuffer)
        if (index === -1) {
          if (responseBuffer.length > 64 * 1024) {
            upstream.off('data', onUpstreamData)
            client.destroy()
          }
          return
        }
        const responseHead = responseBuffer.subarray(0, index).toString('latin1')
        const responseRest = responseBuffer.subarray(index + 4)
        responseBuffer = Buffer.alloc(0)
        headSent = true

        const parsed = parseHeaderBlock(responseHead)
        const kept = parsed.headers.filter(([key]) => !STRIP_RESPONSE_HEADERS.has(key.toLowerCase()))
        if (isUpgrade) {
          client.write(Buffer.from(
            `${parsed.startLine}\r\n${parsed.headers.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`,
            'latin1',
          ))
        } else {
          const lines = kept.filter(([key]) => key.toLowerCase() !== 'connection')
          lines.push(['connection', 'close'])
          client.write(Buffer.from(
            `${parsed.startLine}\r\n${lines.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`,
            'latin1',
          ))
        }
        if (responseRest.length > 0 && !client.destroyed) client.write(responseRest)
        upstream.off('data', onUpstreamData)
        upstream.pipe(client)
        client.pipe(upstream)
      }

      upstream.on('data', onUpstreamData)
      upstream.on('close', () => { if (!client.destroyed) client.end() })
      upstream.on('end', () => { if (!client.destroyed) client.end() })
      client.on('close', () => { if (!upstream.destroyed) upstream.destroy() })
    }

    client.on('error', () => {})
    client.setNoDelay?.(true)
    client.on('data', onData)
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      const actualPort = typeof address === 'object' && address !== null ? address.port : 0
      log?.(`portal server listening on ${host}:${actualPort} -> ${upstreamAuthority}`)
      resolve({
        host,
        port: actualPort,
        close: () => new Promise((done) => {
          server.close(() => done())
        }),
      })
    })
  })
}

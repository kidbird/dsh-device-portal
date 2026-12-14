// 每台远端设备一个 loopback 代理：127.0.0.1:<随机端口> → <host>:<port>。
//
// 目的：让主面板能用 iframe 嵌入远端 DSH 的完整界面，从而直接操作对端的会话。
//
// 为什么要代理而不是直接 iframe 远端地址：
//   1. 远端的会话 cookie 在浏览器里没有（是我们服务端换来的），跨站也带不过去；
//   2. 远端 dsh-pocket 的登录页带 frame-ancestors 'none'，直接嵌会被浏览器拒绝。
//
// 为什么用裸 TCP 而不是 node:http：
//   DSH 宿主带 NODE_USE_ENV_PROXY=1，node:http 会把非 loopback 目标交给系统代理；
//   而且裸 TCP 能原样透传 chunked / 压缩 / SSE / WebSocket，不必自己解码分帧。
//
// 代价：每条连接只处理一个请求（强制 Connection: close）。浏览器会为后续请求新建连接，
// 对本地代理来说开销可忽略。

import { createServer } from 'node:net'
import { connect } from 'node:net'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** 响应里要剥掉的头：它们会阻止页面被 iframe 嵌入。 */
const STRIP_RESPONSE_HEADERS = new Set(['content-security-policy', 'x-frame-options'])

function authority(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

/** 在字节流里找头部结束位置（\r\n\r\n）。 */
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
  const found = headers.filter(([key]) => key.toLowerCase() === lower)
  return found.length === 0 ? undefined : found[found.length - 1][1]
}

/** 把我们的 cookie 合并进浏览器带来的 cookie。 */
function mergeCookie(existing, injected) {
  if (existing === undefined || existing === '') return injected
  const names = new Set(injected.split(';').map((pair) => pair.split('=')[0].trim().toLowerCase()))
  const kept = existing.split(';').map((pair) => pair.trim()).filter((pair) => {
    const name = pair.split('=')[0].trim().toLowerCase()
    return name !== '' && !names.has(name)
  })
  return [...kept, injected].join('; ')
}

/**
 * 创建一台设备的代理。
 * @param {object} options
 * @param {string} options.host 远端主机
 * @param {number} options.port 远端端口
 * @param {string} options.cookie 服务端换来的会话 cookie
 * @param {(line: string) => void} [options.log] 调试日志
 * @returns {Promise<{port: number, close: () => Promise<void>}>}
 */
export function createDeviceProxy({ host, port, cookie, log }) {
  const upstreamAuthority = authority(host, port)

  const server = createServer((client) => {
    let buffer = Buffer.alloc(0)
    let connected = false

    const fail = (status, reason) => {
      if (client.destroyed) return
      client.end(
        `HTTP/1.1 ${status} ${reason}\r\n`
        + 'content-type: text/plain; charset=utf-8\r\n'
        + 'connection: close\r\n'
        + `content-length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
      )
    }

    client.on('error', () => {})
    client.setNoDelay?.(true)

    const onClientData = (chunk) => {
      if (connected) return
      buffer = Buffer.concat([buffer, chunk])
      const end = headerEnd(buffer)
      if (end === -1) {
        if (buffer.length > 64 * 1024) {
          client.off('data', onClientData)
          fail(431, 'request header too large')
        }
        return
      }
      client.off('data', onClientData)
      const head = buffer.subarray(0, end).toString('latin1')
      const rest = buffer.subarray(end + 4)
      buffer = Buffer.alloc(0)

      const { startLine, headers } = parseHeaderBlock(head)
      const parts = startLine.split(' ')
      if (parts.length < 3) {
        fail(400, 'bad request line')
        return
      }
      const [method, path] = parts

      // 改写请求头：Host/Origin 必须指向远端权威，否则远端 Host/Origin 栅栏会 403
      const rewritten = []
      const isUpgrade = (headerValue(headers, 'upgrade') ?? '').toLowerCase() === 'websocket'
      for (const [key, value] of headers) {
        const lower = key.toLowerCase()
        if (lower === 'host') { rewritten.push(['host', upstreamAuthority]); continue }
        if (lower === 'origin') { rewritten.push(['origin', `http://${upstreamAuthority}`]); continue }
        if (lower === 'referer') {
          try {
            const url = new URL(value)
            rewritten.push(['referer', `http://${upstreamAuthority}${url.pathname}${url.search}`])
          } catch { /* 非法 referer 直接丢弃 */ }
          continue
        }
        if (lower === 'cookie') { rewritten.push(['cookie', mergeCookie(value, cookie)]); continue }
        if (!isUpgrade && HOP_BY_HOP.has(lower)) continue
        if (lower === 'sec-fetch-site') { rewritten.push(['sec-fetch-site', 'same-origin']); continue }
        rewritten.push([key, value])
      }
      // 浏览器没带 cookie 时补上
      if (headerValue(headers, 'cookie') === undefined) rewritten.push(['cookie', cookie])
      if (!isUpgrade) rewritten.push(['connection', 'close'])

      const upstream = connect({ host, port })
      upstream.on('error', (error) => {
        log?.(`proxy upstream error: ${error.code ?? error.message}`)
        fail(502, `upstream unreachable: ${error.code ?? error.message}`)
        client.destroy()
      })
      upstream.setNoDelay?.(true)

      const requestHead = `${method} ${path} HTTP/1.1\r\n${rewritten.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`
      upstream.write(Buffer.from(requestHead, 'latin1'))
      if (rest.length > 0) upstream.write(rest)

      // 上游响应：先解析头部（必要时剥 CSP），再原样透传
      let responseBuffer = Buffer.alloc(0)
      let responseHeadSent = false
      const onUpstreamData = (chunk) => {
        if (responseHeadSent) {
          if (!client.destroyed) client.write(chunk)
          return
        }
        responseBuffer = Buffer.concat([responseBuffer, chunk])
        const endIndex = headerEnd(responseBuffer)
        if (endIndex === -1) {
          if (responseBuffer.length > 64 * 1024) {
            upstream.off('data', onUpstreamData)
            client.destroy()
          }
          return
        }
        const responseHead = responseBuffer.subarray(0, endIndex).toString('latin1')
        const responseRest = responseBuffer.subarray(endIndex + 4)
        responseBuffer = Buffer.alloc(0)
        responseHeadSent = true

        const parsed = parseHeaderBlock(responseHead)
        const kept = parsed.headers.filter(([key]) => !STRIP_RESPONSE_HEADERS.has(key.toLowerCase()))
        if (isUpgrade) {
          // 101 必须原样保留 Upgrade/Connection
          client.write(Buffer.from(`${parsed.startLine}\r\n${parsed.headers.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`, 'latin1'))
        } else {
          const lines = kept.filter(([key]) => key.toLowerCase() !== 'connection')
          lines.push(['connection', 'close'])
          client.write(Buffer.from(`${parsed.startLine}\r\n${lines.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`, 'latin1'))
        }
        if (responseRest.length > 0 && !client.destroyed) client.write(responseRest)

        upstream.off('data', onUpstreamData)
        upstream.pipe(client)
        client.pipe(upstream)
      }

      upstream.on('data', onUpstreamData)
      upstream.on('close', () => {
        if (!responseHeadSent) fail(502, 'upstream closed without response')
        if (!client.destroyed) client.end()
      })
      upstream.on('end', () => { if (!client.destroyed) client.end() })

      client.on('close', () => { if (!upstream.destroyed) upstream.destroy() })
      upstream.on('error', () => {})
    }

    client.on('data', onClientData)
    client.on('close', () => { connected = true })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      log?.(`proxy listening on 127.0.0.1:${port} -> ${upstreamAuthority}`)
      resolve({
        port,
        close: () => new Promise((done) => {
          server.close(() => done())
          // 强制断开仍在传输的连接
          try { server.unref() } catch { /* 忽略 */ }
        }),
      })
    })
  })
}

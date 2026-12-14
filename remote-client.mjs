// 远端 DSH 客户端：绕过系统代理，直接与对端 dsh-pocket 的 Web 端口通信。
//
// 为什么不用 node:http / 内置 WebSocket：
// DSH 宿主进程带 NODE_USE_ENV_PROXY=1 与 http_proxy 启动，两者都会把非 loopback
// 目标交给系统代理；代理对 overlay 网段回 503，运行时改 no_proxy 无效（启动时固化）。
// 因此这里全部走 node:net 原始套接字。
//
// 协议要点（与 dsh 0.3.0-rc.1 实测）：
//   换 cookie : GET /?token=<PIN>        → 200 + dsh-auth-* / dsh_pocket_token
//   unary     : POST /api/<endpoint>    body {type:'client-request', rpcId, method, payload:{args}}
//   stream    : WS   /api/remote.mux    {type:'open', streamId, endpoint, payload:{args:{}}}
//                                        ← {type:'item', streamId, value} | {type:'error', ...} | {type:'end'}
//   响应体一律 UTF-8 解码（latin1 会毁掉中文标题）。

import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import { connectWebSocket } from './ws-raw.mjs'

const DEFAULT_TIMEOUT_MS = 8000

function authority(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

/** 一次完整的 HTTP 往返，返回解析后的状态、头、原始 body（Buffer）。 */
export function rawHttp({ host, port, method = 'GET', path = '/', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    let settled = false
    const chunks = []
    const done = (result) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* 已关闭 */ }
      resolve(result)
    }

    socket.setTimeout(timeoutMs)
    socket.on('connect', () => {
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${authority(host, port)}`,
        'User-Agent: dsh-device-portal/0.1',
        'Accept: */*',
        'Connection: close',
      ]
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
      const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(body)
      if (payload.length > 0) lines.push(`Content-Length: ${payload.length}`)
      socket.write(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), payload]))
    })
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('timeout', () => done({ error: 'timeout', buffer: Buffer.concat(chunks) }))
    socket.on('error', (error) => done({ error: error.code ?? 'error', buffer: Buffer.concat(chunks) }))
    socket.on('close', () => done({ buffer: Buffer.concat(chunks) }))
  })
}

/** 把原始响应切成状态、头和已解码 body。 */
export function parseHttpResponse(buffer) {
  const split = buffer.indexOf('\r\n\r\n')
  if (split === -1) {
    return { status: 0, headers: {}, body: buffer.toString('utf8') }
  }
  const head = buffer.subarray(0, split).toString('latin1')
  let body = buffer.subarray(split + 4)
  const [statusLine, ...rest] = head.split('\r\n')
  const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/u.exec(statusLine)?.[1] ?? 0)

  const headers = {}
  for (const line of rest) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const name = line.slice(0, index).trim().toLowerCase()
    const value = line.slice(index + 1).trim()
    ;(headers[name] ??= []).push(value)
  }

  // chunked 解码（在 Buffer 上做，避免多字节字符被切断）
  if ((headers['transfer-encoding']?.[0] ?? '').toLowerCase().includes('chunked')) {
    const parts = []
    let cursor = 0
    for (;;) {
      const lineEnd = body.indexOf('\r\n', cursor)
      if (lineEnd === -1) break
      const size = Number.parseInt(body.subarray(cursor, lineEnd).toString('latin1'), 16)
      if (!Number.isFinite(size) || size === 0) break
      parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size))
      cursor = lineEnd + 2 + size + 2
    }
    body = Buffer.concat(parts)
  }

  return { status, headers, body: body.toString('utf8') }
}

function extractCookies(headers) {
  const lines = headers['set-cookie'] ?? []
  return lines.map((line) => line.split(';')[0].trim()).filter((pair) => pair !== '')
}

function isHttpOk(status) {
  return Number.isFinite(status) && status >= 200 && status < 400
}

/**
 * 用 pocket 的访问 PIN 换 DSH 会话 cookie。
 * @returns {Promise<{cookie: string, cookies: string[]}>}
 */
const HANDSHAKE_BLOCKED = Symbol('handshake-blocked')

/**
 * 跑一次 PIN 换 cookie。
 *
 * pocket 有两道与握手相关的限制，都会让响应退化为「不含 cookie 的提示页」：
 *   1. PIN 错误 → 返回登录页；
 *   2. 握手限流 → 60 秒窗口内超过 3 次「补 launch token」的请求，返回 503 提示页。
 * 第 2 种用 `dsh-pocket-retry=1` 可以立刻清零该来源 IP 的计数。
 * 两者都表现为「没有 cookie」，所以这里统一返回结构化结果交给调用方判断。
 */
async function exchangeOnce({ host, port, pin, timeoutMs, clearThrottle }) {
  const query = `/?token=${encodeURIComponent(pin)}${clearThrottle ? '&dsh-pocket-retry=1' : ''}`
  const response = await rawHttp({ host, port, method: 'GET', path: query, timeoutMs })
  if (response.error !== undefined && response.buffer.length === 0) {
    return { unreachable: response.error }
  }
  const parsed = parseHttpResponse(response.buffer)
  // pocket 用这个响应头标记握手状态：'blocked' 是被限流，其余（如 'transition'）是正常流程。
  const handshake = (parsed.headers['x-dsh-pocket-handshake']?.[0] ?? '').toLowerCase()
  if (parsed.status === 503 || handshake === 'blocked') return { throttled: true }
  if (!isHttpOk(parsed.status)) return { rejected: parsed.status }
  const cookies = extractCookies(parsed.headers)
  if (cookies.length === 0) {
    // 没有 cookie 又没被限流，就是 PIN 不对（对端回了登录页）
    return { rejected: parsed.status }
  }
  return { cookies }
}

/**
 * 用 pocket 的访问 PIN 换 DSH 会话 cookie。
 *
 * 注意：每次成功交换也会消耗对端的握手额度（60 秒 3 次），所以调用方必须缓存结果，
 * 不要每个请求都换一次。
 * @returns {Promise<{cookie: string, cookies: string[]}>}
 */
export async function fetchRemoteCookie({ host, port, pin, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (typeof pin !== 'string' || pin === '') {
    throw new Error('pin-required')
  }

  let result = await exchangeOnce({ host, port, pin, timeoutMs, clearThrottle: false })
  if (result.cookies !== undefined) {
    return await completeSession({ host, port, cookies: result.cookies, timeoutMs })
  }
  if (result.unreachable !== undefined) {
    throw new Error(`remote-unreachable:${result.unreachable}`)
  }

  if (result.throttled === true) {
    // 先清掉对端的握手计数再试一次：这是 PIN 正确但被限流时的唯一出路
    result = await exchangeOnce({ host, port, pin, timeoutMs, clearThrottle: true })
    if (result.cookies !== undefined) {
      return await completeSession({ host, port, cookies: result.cookies, timeoutMs })
    }
    if (result.unreachable !== undefined) {
      throw new Error(`remote-unreachable:${result.unreachable}`)
    }
    throw new Error(`remote-handshake-rejected:${result.rejected ?? 503}`)
  }

  throw new Error(`remote-token-rejected:${result.rejected ?? 0}`)
}

/**
 * 补齐 DSH 自己的会话 cookie。
 *
 * pocket 在同一次 `GET /?token=` 里既做自己的鉴权、又替浏览器换 DSH cookie，所以一次就够。
 * 但本插件的被控端把 `?token=` 当作纯鉴权通道，只回自己的 cookie；
 * 客户端还需要再请求一次 `/`，让被控端注入 launch token、由 DSH 下发 `dsh-auth-*`。
 *
 * 已经拿到 `dsh-auth-*` 时直接返回；最多再补一次，避免握手开销成倍增长。
 */
async function completeSession({ host, port, cookies, timeoutMs }) {
  const hasDsh = cookies.some((pair) => pair.startsWith('dsh-auth-'))
  if (hasDsh) return { cookie: cookies.join('; '), cookies }

  const merged = [...cookies]
  const seen = new Set(merged.map((pair) => pair.split('=')[0].trim().toLowerCase()))
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await rawHttp({
      host,
      port,
      method: 'GET',
      path: '/',
      headers: { Cookie: merged.join('; ') },
      timeoutMs,
    })
    if (response.error !== undefined && response.buffer.length === 0) break
    const parsed = parseHttpResponse(response.buffer)
    let added = false
    for (const line of parsed.headers['set-cookie'] ?? []) {
      const pair = line.split(';')[0].trim()
      const name = pair.split('=')[0].trim().toLowerCase()
      if (pair === '' || seen.has(name)) continue
      seen.add(name)
      merged.push(pair)
      added = true
    }
    if (merged.some((pair) => pair.startsWith('dsh-auth-'))) break
    if (!added) break
  }
  return { cookie: merged.join('; '), cookies: merged }
}

/**
 * 调一个 unary Remote 方法。
 * @returns {Promise<any>} result.value
 */
export async function remoteUnary({ host, port, cookie, endpoint, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const rpcId = `r-${randomUUID()}`
  const body = JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: { args },
  })
  const response = await rawHttp({
    host,
    port,
    method: 'POST',
    path: `/api/${endpoint}`,
    headers: { 'content-type': 'application/json', Cookie: cookie },
    body,
    timeoutMs,
  })
  if (response.error !== undefined && response.buffer.length === 0) {
    throw new Error(`remote-unreachable:${response.error}`)
  }
  const parsed = parseHttpResponse(response.buffer)
  if (!isHttpOk(parsed.status)) {
    throw new Error(`remote-http-${parsed.status}`)
  }
  let envelope
  try {
    envelope = JSON.parse(parsed.body)
  } catch {
    throw new Error('remote-response-not-json')
  }
  const result = envelope?.result
  if (result?.ok !== true) {
    const error = result?.error ?? {}
    throw new Error(`remote-${error.code ?? 'failed'}:${error.message ?? 'unknown'}`)
  }
  return result.value
}

/**
 * 打开一个 stream Remote 方法，取到第一条 item 就关闭。
 * 用于 workspace/follow 这种「先给 baseline」的订阅。
 * @returns {Promise<any>} 第一条 item 的 value
 */
export async function remoteStreamFirst({
  host, port, cookie, endpoint, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const ws = await connectWebSocket({ host, port, path: '/api/remote.mux', headers: { Cookie: cookie }, timeoutMs })
  const streamId = `s-${randomUUID()}`

  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`remote-stream-timeout:${endpoint}`))
    }, timeoutMs)

    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch { /* 已关闭 */ }
      if (error !== undefined) reject(error)
      else resolve(value)
    }

    ws.on('message', (text) => {
      let frame
      try {
        frame = JSON.parse(text)
      } catch {
        return
      }
      if (frame.streamId !== undefined && frame.streamId !== streamId) return
      if (frame.type === 'item') return finish(undefined, frame.value)
      if (frame.type === 'error') {
        const error = frame.error ?? {}
        return finish(new Error(`remote-${error.code ?? 'failed'}:${error.message ?? 'unknown'}`))
      }
      if (frame.type === 'end') return finish(new Error(`remote-stream-ended:${endpoint}`))
    })

    ws.on('close', ({ code }) => {
      if (!settled) finish(new Error(`remote-stream-closed:${code}`))
    })
    ws.on('error', (error) => finish(error))

    ws.sendText(JSON.stringify({
      type: 'open',
      streamId,
      endpoint,
      payload: { args },
    }))
  })
}

/** 读远端工作区清单。 */
export async function fetchRemoteWorkspaces(context) {
  const value = await remoteStreamFirst({ ...context, endpoint: 'workspace/follow', args: {} })
  const baseline = value?.type === 'baseline' ? value.value : value
  return {
    items: Array.isArray(baseline?.items) ? baseline.items : [],
    archivedSessionIds: Array.isArray(baseline?.archivedSessionIds) ? baseline.archivedSessionIds : [],
    pinnedSessionIds: Array.isArray(baseline?.pinnedSessionIds) ? baseline.pinnedSessionIds : [],
  }
}

/**
 * 读远端会话清单（只读 header 与投影，不打开会话体）。
 * @returns {Promise<Array>} 精简后的会话行
 */
export async function fetchRemoteSessions(context) {
  const value = await remoteUnary({ ...context, endpoint: 'session/list', args: { _request: {} } })
  const items = Array.isArray(value?.items) ? value.items : []
  return items.map((item) => {
    const projections = item?.projections?.values ?? {}
    const title = typeof projections.title === 'string' && projections.title.trim() !== ''
      ? projections.title
      : null
    return {
      sessionId: item?.sessionId ?? null,
      title,
      cwd: item?.cwd ?? null,
      running: item?.running === true,
      blank: item?.blank === true,
      updatedAt: typeof item?.updatedAt === 'number' ? item.updatedAt : null,
      workingDirectory: projections.workingDirectory ?? null,
      agentPreset: projections.agentPreset ?? null,
    }
  }).filter((row) => row.sessionId !== null)
}

// 最小 WebSocket 客户端（基于 node:net 原始套接字）。
//
// 为什么不用内置 WebSocket：DSH 宿主进程带 NODE_USE_ENV_PROXY=1 与 http_proxy
// 启动，内置 WebSocket（undici）会把非 loopback 目标交给系统代理，连不上 overlay
// 网络里的设备。改动 no_proxy 在运行时无效（启动时固化），只能自己走 TCP。

import { connect } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const OPCODE = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
}

/**
 * 打开一条 WebSocket 连接。
 * @param {object} options
 * @param {string} options.host 目标主机（IPv4 / 主机名 / IPv6 字面量）
 * @param {number} options.port 目标端口
 * @param {string} [options.path] 请求路径，默认 '/'
 * @param {Record<string,string>} [options.headers] 额外请求头（如 Cookie）
 * @param {number} [options.timeoutMs] 握手超时
 * @returns {Promise<WebSocketLike>}
 */
export function connectWebSocket({ host, port, path = '/', headers = {}, timeoutMs = 10_000 }) {
  const key = randomBytes(16).toString('base64')
  const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`

  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    let settled = false
    let handshakeBuffer = Buffer.alloc(0)
    let upgraded = false

    const client = {
      socket,
      closed: false,
      /** 待解析的帧缓冲 */
      buffer: Buffer.alloc(0),
      /** 分片累积（opcode 0 续帧） */
      fragments: [],
      fragmentsOpcode: 0,
      listeners: { message: [], close: [], error: [] },
      on(event, handler) { this.listeners[event].push(handler); return this },
      emit(event, ...args) { for (const fn of this.listeners[event]) { try { fn(...args) } catch { /* 监听器异常不外溢 */ } } },
      sendText(text) { writeFrame(socket, OPCODE.text, Buffer.from(text, 'utf8'), client.closed) },
      close(code = 1000, reason = '') {
        if (client.closed) return
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
        payload.writeUInt16BE(code, 0)
        payload.write(reason, 2)
        writeFrame(socket, OPCODE.close, payload, false)
        client.closed = true
        socket.end()
      },
    }

    const handshakeTimer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`websocket handshake timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    function finishHandshake(buffer) {
      upgraded = true
      settled = true
      clearTimeout(handshakeTimer)
      const rest = buffer.subarray(handshakeBuffer.length)
      handshakeBuffer = Buffer.alloc(0)
      if (rest.length > 0) consume(rest)
      resolve(client)
    }

    socket.setNoDelay?.(true)

    socket.on('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${authority}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ]
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    })

    function consume(chunk) {
      client.buffer = Buffer.concat([client.buffer, chunk])
      // 循环解析完整帧
      for (;;) {
        const parsed = readFrame(client.buffer)
        if (parsed === null) return
        if (parsed.error !== undefined) {
          client.emit('error', new Error(parsed.error))
          socket.destroy()
          return
        }
        client.buffer = client.buffer.subarray(parsed.consumed)
        handleFrame(parsed)
      }
    }

    function handleFrame(frame) {
      if (frame.opcode === OPCODE.ping) {
        writeFrame(socket, OPCODE.pong, frame.payload, client.closed)
        return
      }
      if (frame.opcode === OPCODE.pong) return
      if (frame.opcode === OPCODE.close) {
        client.closed = true
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
        const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : ''
        client.emit('close', { code, reason })
        socket.destroy()
        return
      }
      if (frame.opcode === OPCODE.text || frame.opcode === OPCODE.binary) {
        if (frame.fin) {
          client.emit('message', frame.payload.toString('utf8'))
        } else {
          client.fragments = [frame.payload]
          client.fragmentsOpcode = frame.opcode
        }
        return
      }
      if (frame.opcode === OPCODE.continuation && client.fragments.length > 0) {
        client.fragments.push(frame.payload)
        if (frame.fin) {
          const merged = Buffer.concat(client.fragments)
          client.fragments = []
          client.emit('message', merged.toString('utf8'))
        }
      }
    }

    socket.on('data', (chunk) => {
      if (!upgraded) {
        handshakeBuffer = Buffer.concat([handshakeBuffer, chunk])
        const split = handshakeBuffer.indexOf('\r\n\r\n')
        if (split === -1) {
          // 防御：握手响应头不该这么大
          if (handshakeBuffer.length > 16 * 1024) {
            settled = true
            clearTimeout(handshakeTimer)
            socket.destroy()
            reject(new Error('websocket handshake response too large'))
          }
          return
        }
        const head = handshakeBuffer.subarray(0, split).toString('latin1')
        const statusLine = head.split('\r\n')[0] ?? ''
        const match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine)
        const status = match ? Number(match[1]) : 0
        if (status !== 101) {
          settled = true
          clearTimeout(handshakeTimer)
          socket.destroy()
          reject(new Error(`websocket upgrade refused: ${statusLine.trim() || 'no status line'}`))
          return
        }
        const accept = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim()
        const expected = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
        if (accept !== expected) {
          settled = true
          clearTimeout(handshakeTimer)
          socket.destroy()
          reject(new Error('websocket handshake failed: Sec-WebSocket-Accept mismatch'))
          return
        }
        finishHandshake(handshakeBuffer)
        return
      }
      consume(chunk)
    })

    socket.on('timeout', () => {
      if (settled && upgraded) {
        client.emit('error', new Error('websocket idle timeout'))
      } else if (!settled) {
        settled = true
        clearTimeout(handshakeTimer)
        socket.destroy()
        reject(new Error('websocket connect timeout'))
      }
    })

    socket.on('error', (error) => {
      if (!settled) {
        settled = true
        clearTimeout(handshakeTimer)
        reject(error)
        return
      }
      client.emit('error', error)
    })

    socket.on('close', () => {
      client.closed = true
      if (!settled) {
        settled = true
        clearTimeout(handshakeTimer)
        reject(new Error('websocket closed before handshake completed'))
        return
      }
      client.emit('close', { code: 1006, reason: 'socket closed' })
    })
  })
}

/** 从缓冲区解析一帧；不完整返回 null。 */
function readFrame(buffer) {
  if (buffer.length < 2) return null
  const byte0 = buffer[0]
  const byte1 = buffer[1]
  const fin = (byte0 & 0x80) !== 0
  const opcode = byte0 & 0x0f
  const masked = (byte1 & 0x80) !== 0
  let length = byte1 & 0x7f
  let offset = 2

  if (length === 126) {
    if (buffer.length < offset + 2) return null
    length = buffer.readUInt16BE(offset)
    offset += 2
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null
    const big = buffer.readBigUInt64BE(offset)
    if (big > 64n * 1024n * 1024n) return { error: 'frame too large' }
    length = Number(big)
    offset += 8
  }

  let maskKey
  if (masked) {
    if (buffer.length < offset + 4) return null
    maskKey = buffer.subarray(offset, offset + 4)
    offset += 4
  }
  if (buffer.length < offset + length) return null

  let payload = buffer.subarray(offset, offset + length)
  if (masked) {
    const unmasked = Buffer.alloc(length)
    for (let i = 0; i < length; i += 1) unmasked[i] = payload[i] ^ maskKey[i % 4]
    payload = unmasked
  }
  return { fin, opcode, payload, consumed: offset + length }
}

/** 写一帧（客户端帧必须掩码）。 */
function writeFrame(socket, opcode, payload, closed) {
  if (closed || socket.destroyed) return
  const maskKey = randomBytes(4)
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ maskKey[i % 4]

  let header
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  socket.write(Buffer.concat([header, maskKey, masked]))
}

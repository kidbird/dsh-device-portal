// dsh-device-portal —— Host 面
//
// 在本机 DSH 的 UI 里浏览、操作 EasyTier 网上的其他 DSH 设备。
//
// 已实现（P2）：
//   - 设备清单：$DSH_HOME/dsh-device-portal/devices.json（0600）
//   - 访问 PIN：$DSH_HOME/dsh-device-portal/secrets.json（0600，与清单分离）
//   - 探活：每 30s HEAD <host>:<port>/，任何 HTTP 响应即视为在线
//   - 同源 HTTP API：/device-portal/api/*（auth: required）
//
// 待实现：
//   P3 远端握手（PIN → cookie）+ Gateway mux 客户端
//   P4 远端工作区/会话两级列表
//   P5 loopback 代理（内嵌远端会话）
//
// 设计约束：远端设备零改动，继续用它自己的 dsh-pocket :3081 暴露 GUI。

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir, hostname as osHostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import {
  fetchRemoteCookie,
  fetchRemoteWorkspaces,
  fetchRemoteSessions,
} from './remote-client.mjs'
import { createDeviceProxy } from './proxy.mjs'
import { createPortalServer } from './server.mjs'

export const name = 'dsh-device-portal'

/** 侧栏面板需要 webServer 提供同源 API；没有它的 profile 不激活本插件。 */
export const inject = ['webServer']

const API_PREFIX = '/device-portal/api'
const MAX_BODY_BYTES = 64 * 1024
const PROBE_TIMEOUT_MS = 3000
const PROBE_INTERVAL_MS = 30_000
/** 远端调用超时；跨 overlay 比本机慢，给足余量。 */
const REMOTE_TIMEOUT_MS = 10_000
/** 会话 cookie 缓存时长，过期后重新用 PIN 换一次。 */
const COOKIE_TTL_MS = 20 * 60 * 1000
/** 工作区/会话树缓存时长；切换设备频繁时不重复拉取。 */
const TREE_TTL_MS = 15000

// ---------------------------------------------------------------- 存储

function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

function dataDir() {
  return join(dshHome(), 'dsh-device-portal')
}

const devicesPath = () => join(dataDir(), 'devices.json')
const secretsPath = () => join(dataDir(), 'secrets.json')
const serverPath = () => join(dataDir(), 'server.json')

/** 默认的被控端配置。 */
function defaultServerSettings() {
  return {
    enabled: false,
    host: '0.0.0.0',
    /** 'random' = 每次启动由系统分配；'fixed' = 用 port 字段。 */
    portMode: 'random',
    port: 3080,
    password: '',
  }
}

/** 生成 12 位易读密码（去掉容易混淆的 0/O/1/l/I）。 */
function newPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  let out = ''
  while (out.length < 12) {
    const byte = randomBytes(1)[0]
    if (byte < 250) out += alphabet[byte % alphabet.length]
  }
  return out
}

async function readJson(path, fallback) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

/** 原子写 + 0600，避免半截文件和同机其他用户读取。 */
async function writeJsonAtomic(path, value) {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(tmp, path)
}

function newDeviceId() {
  return `dev_${randomBytes(8).toString('hex')}`
}

/**
 * 从路径推断对端操作系统。
 *
 * 远端 DSH 不直接暴露平台，但工作区路径与会话 cwd 足够可靠：
 * 盘符形如 `C:\` 是 Windows，`/Users/` 是 macOS，`/home`、`/root`、`/opt` 是 Linux。
 * 推断不出来时返回 null，界面用通用显示器图标。
 */
export function inferPlatform(paths) {
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') continue
    if (/^[A-Za-z]:[\\/]/u.test(path)) return 'win32'
    if (path.startsWith('/Users/')) return 'darwin'
    if (path.startsWith('/home/') || path === '/root' || path.startsWith('/root/')
      || path.startsWith('/opt/') || path.startsWith('/usr/')) return 'linux'
  }
  return null
}

// ---------------------------------------------------------------- 探活

/**
 * 探活一个设备端口。
 *
 * 用 HEAD 而不是 GET：我们只关心端口后面有没有 HTTP 服务在应答，
 * 不关心状态码——200（pocket 登录页）、401（需要鉴权）、404 都说明服务活着。
 * 只有连接被拒或超时才判定离线。
 *
 * ⚠️ 必须走 node:net 原始套接字，不能用 node:http。
 * DSH 宿主进程带着 NODE_USE_ENV_PROXY=1 与 http_proxy 启动，node:http 的
 * request() 会自动把非 loopback 目标交给系统代理；代理对不可达端口回 503，
 * 会让每一个不存在的端口都被误判成"在线"。运行时改 no_proxy 无效（启动时固化），
 * 只有绕过 HTTP 栈直连才能得到真实结果。P3 的远端请求同理。
 */
export function probe(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    let settled = false
    let socket
    const done = (result) => {
      if (settled) return
      settled = true
      try { socket?.destroy() } catch { /* socket 可能已关闭 */ }
      resolve(result)
    }
    try {
      socket = connect({ host, port })
    } catch (error) {
      done({ online: false, reason: error?.code ?? 'invalid-target' })
      return
    }

    socket.setTimeout(timeoutMs)
    let buffer = ''

    socket.on('connect', () => {
      // IPv6 字面量在 Host 头里需要方括号
      const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
      socket.write(
        `HEAD / HTTP/1.1\r\n`
        + `Host: ${authority}\r\n`
        + 'User-Agent: dsh-device-portal\r\n'
        + 'Accept: */*\r\n'
        + 'Connection: close\r\n\r\n',
      )
    })

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      const match = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(buffer)
      if (match !== null) {
        done({
          online: true,
          httpStatus: Number(match[1]),
          latencyMs: Date.now() - startedAt,
        })
        return
      }
      // 对端说了非 HTTP 的字节（例如 SSH banner）：端口活着，但不是我们认识的 HTTP 服务
      if (buffer.length > 8192) {
        done({ online: true, httpStatus: 0, latencyMs: Date.now() - startedAt })
      }
    })

    socket.on('timeout', () => done({ online: false, reason: 'timeout' }))
    socket.on('error', (error) => done({ online: false, reason: error?.code ?? 'error' }))
    socket.on('close', () => done({ online: false, reason: 'closed' }))
  })
}

// ---------------------------------------------------------------- HTTP 辅助

function sendJson(res, status, value) {
  if (res.destroyed) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        done({ status: 'too-large' })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done({ status: 'ok', text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', () => done({ status: 'invalid' }))
    req.on('aborted', () => done({ status: 'invalid' }))
  })
}

/** 校验并规范化用户输入的 host/port，拒绝把设备指到奇怪的地方。 */
export function normalizeTarget(input) {
  const host = String(input?.host ?? '').trim()
  const port = Number(input?.port ?? 0)
  const name = String(input?.name ?? '').trim()
  const pin = String(input?.pin ?? '').trim()

  if (host === '') return { error: 'host-required' }
  // 只接受主机名 / IPv4 / 带方括号的 IPv6，不接受带协议的 URL
  if (/[\s/\\?#@]/u.test(host)) return { error: 'host-invalid' }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'port-invalid' }
  if (pin !== '' && !/^[A-Za-z0-9]{6,64}$/u.test(pin)) return { error: 'pin-invalid' }

  return {
    value: {
      host,
      port,
      name: name === '' ? host : name.slice(0, 64),
      pin,
    },
  }
}

// ---------------------------------------------------------------- 插件

export function apply(ctx) {
  const logger = ctx.logger?.('dsh-device-portal') ?? console

  /** 内存态；持久化是 devices.json + secrets.json。 */
  const state = {
    devices: [],
    secrets: {},
    status: new Map(), // id -> { online, httpStatus?, latencyMs?, reason?, checkedAt }
  }

  function publicDevice(device) {
    const status = state.status.get(device.id)
    return {
      id: device.id,
      name: device.name,
      host: device.host,
      port: device.port,
      addedAt: device.addedAt,
      platform: device.platform ?? null,
      status: status?.online === true ? 'online' : status?.online === false ? 'offline' : 'unknown',
      checkedAt: status?.checkedAt ?? null,
      latencyMs: status?.latencyMs ?? null,
      reason: status?.reason ?? null,
    }
  }

  function snapshot() {
    return {
      devices: state.devices.map(publicDevice),
      local: { hostname: osHostname(), platform: process.platform },
      probeIntervalMs: PROBE_INTERVAL_MS,
    }
  }

  async function persist() {
    await writeJsonAtomic(devicesPath(), { version: 1, devices: state.devices })
    await writeJsonAtomic(secretsPath(), { version: 1, pins: state.secrets })
  }

  const probing = new Map() // id -> Promise，避免并发重复探活
  /** deviceId -> { cookie, at }；同一设备的并发请求共用一次换 cookie。 */
  const remoteCookies = new Map()
  const cookiePending = new Map()
  /** deviceId -> { port, cookie, close }；每台设备一个 loopback 代理，供主面板 iframe 使用。 */
  const proxies = new Map()
  /** 浏览器侧回传的诊断日志，排障用。 */
  const clientLog = []
  /** deviceId -> { at, value }；deviceId 为 'local' 时表示本机树。 */
  const treeCache = new Map()
  const treePending = new Map()
  /** 被控端：本机配置 + 运行中的监听。 */
  let serverSettings = defaultServerSettings()
  let portalServer = null

  // ---------------------------------------------------------------- 被控端

  /**
   * launch token 解析器。
   * DSH 在 WebApp 就绪时通过 `webserver/entry-url` 事件下发带 `?token=` 的入口 URL，
   * 代理需要在首个根路径请求上补这个 token，浏览器才能拿到 DSH 会话 cookie。
   */
  function createLaunchTokenResolver() {
    let cached = ''
    let lastEntries = null
    let nextAttemptAt = 0

    const absorb = (entries) => {
      for (const entry of entries ?? []) {
        try {
          const token = new URL(entry?.url).searchParams.get('token')
          if (token) cached = token
        } catch { /* 单条 entry 非法不影响其他条目 */ }
      }
    }

    const listener = (_baseUrl, entries) => {
      lastEntries = entries ?? null
      absorb(lastEntries)
    }
    let off
    try {
      off = ctx.on?.('webserver/entry-url', listener, { global: true })
    } catch {
      try { off = ctx.on?.('webserver/entry-url', listener) } catch { /* 宿主不支持订阅 */ }
    }

    return {
      get() {
        if (lastEntries) absorb(lastEntries)
        if (cached === '' && Date.now() >= nextAttemptAt) {
          const entries = []
          try {
            const origin = ctx.webServer?.getOrigin?.() ?? 'http://127.0.0.1/'
            ctx.emit?.(ctx.webServer, 'webserver/entry-url', origin, entries)
            absorb(entries)
            lastEntries = entries.length > 0 ? entries : lastEntries
          } catch { /* 宿主不支持主动取 */ }
          if (cached === '') nextAttemptAt = Date.now() + 5000
        }
        return cached
      },
      dispose() { try { off?.() } catch { /* 忽略 */ } },
    }
  }

  let launchTokens = null

  async function restartPortalServer() {
    if (portalServer !== null) {
      const current = portalServer
      portalServer = null
      try { await current.close() } catch { /* 已关闭 */ }
    }
    if (serverSettings.enabled !== true || serverSettings.password === '') return

    const origin = ctx.webServer?.getOrigin?.() ?? ''
    let upstreamHost = '127.0.0.1'
    let upstreamPort = 0
    try {
      const parsed = new URL(origin)
      upstreamHost = parsed.hostname.replace(/^\[|\]$/gu, '')
      upstreamPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
    } catch { /* 取不到就退化为默认 */ }
    if (upstreamPort === 0) return

    if (launchTokens === null) launchTokens = createLaunchTokenResolver()
    const port = serverSettings.portMode === 'fixed' ? Number(serverSettings.port) || 0 : 0

    portalServer = await createPortalServer({
      host: serverSettings.host || '0.0.0.0',
      port,
      password: serverSettings.password,
      upstreamHost,
      upstreamPort,
      launchToken: () => launchTokens.get(),
      log: (line) => logger.info?.(`dsh-device-portal: ${line}`),
    })
    // 随机端口时把实际端口记下来，界面上要显示
    serverSettings.actualPort = portalServer.port
    logger.info?.(`dsh-device-portal: server ready on ${portalServer.host}:${portalServer.port}`)
  }

  /** 给界面用的被控端状态。 */
  function serverView() {
    const port = portalServer?.port ?? serverSettings.actualPort ?? null
    return {
      enabled: serverSettings.enabled,
      host: serverSettings.host,
      portMode: serverSettings.portMode,
      port: serverSettings.port,
      password: serverSettings.password,
      running: portalServer !== null,
      actualPort: port,
      /** 供对端直接粘贴的连接串 */
      url: portalServer === null ? '' : `http://${serverSettings.host === '0.0.0.0' ? '<本机IP>' : serverSettings.host}:${port}/?token=${serverSettings.password}`,
    }
  }

  async function handleServer(req, res) {
    if (req.method === 'GET') return sendJson(res, 200, serverView())
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })

    const body = await readBody(req)
    if (body.status !== 'ok') return sendJson(res, 400, { error: 'body-invalid' })
    let input
    try {
      input = JSON.parse(body.text)
    } catch {
      return sendJson(res, 400, { error: 'body-not-json' })
    }

    const next = { ...serverSettings }
    if (typeof input.enabled === 'boolean') next.enabled = input.enabled
    if (typeof input.host === 'string' && input.host.trim() !== '') next.host = input.host.trim()
    if (input.portMode === 'random' || input.portMode === 'fixed') next.portMode = input.portMode
    if (input.port !== undefined) {
      const port = Number(input.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return sendJson(res, 400, { error: 'port-invalid' })
      }
      next.port = port
    }
    if (typeof input.password === 'string') {
      const password = input.password.trim()
      if (password !== '' && !/^[A-Za-z0-9_-]{6,64}$/u.test(password)) {
        return sendJson(res, 400, { error: 'password-invalid' })
      }
      next.password = password
    }
    if (input.regeneratePassword === true) next.password = newPassword()
    if (next.password === '') next.password = newPassword()

    serverSettings = next
    await writeJsonAtomic(serverPath(), { version: 1, server: serverSettings })
    try {
      await restartPortalServer()
    } catch (error) {
      logger.error?.('dsh-device-portal: portal server failed to start', error)
      return sendJson(res, 500, { error: 'server-failed', message: String(error?.message ?? error), server: serverView() })
    }
    return sendJson(res, 200, serverView())
  }

  async function probeDevice(id) {
    const device = state.devices.find((item) => item.id === id)
    if (device === undefined) return undefined
    const inflight = probing.get(id)
    if (inflight !== undefined) return inflight

    const task = probe(device.host, device.port)
      .then((result) => {
        state.status.set(id, { ...result, checkedAt: Date.now() })
        return result
      })
      .finally(() => {
        probing.delete(id)
      })
    probing.set(id, task)
    return task
  }

  async function probeAll() {
    await Promise.all(state.devices.map((device) => probeDevice(device.id)))
  }

  // --- 远端访问 ---

  /**
   * 取一台设备的远端调用上下文（host/port/cookie）。
   * 缓存命中直接用；未命中或已过期时用 PIN 换一次 cookie。
   */
  async function remoteContext(deviceId, { force = false } = {}) {
    const device = state.devices.find((item) => item.id === deviceId)
    if (device === undefined) throw new Error('device-not-found')

    const pin = state.secrets[deviceId]
    if (typeof pin !== 'string' || pin === '') throw new Error('pin-missing')

    const cached = remoteCookies.get(deviceId)
    if (!force && cached !== undefined && Date.now() - cached.at < COOKIE_TTL_MS) {
      return { host: device.host, port: device.port, cookie: cached.cookie }
    }

    const inflight = cookiePending.get(deviceId)
    if (inflight !== undefined) return inflight

    const task = (async () => {
      const { cookie } = await fetchRemoteCookie({
        host: device.host,
        port: device.port,
        pin,
        timeoutMs: REMOTE_TIMEOUT_MS,
      })
      remoteCookies.set(deviceId, { cookie, at: Date.now() })
      return { host: device.host, port: device.port, cookie }
    })().finally(() => {
      cookiePending.delete(deviceId)
    })
    cookiePending.set(deviceId, task)
    return task
  }

  /**
   * 远端调用失败时，cookie 过期是最常见的原因：丢掉缓存重试一次。
   * 仍然失败就把错误抛给调用方。
   */
  async function withRemoteRetry(deviceId, operation) {
    try {
      const context = await remoteContext(deviceId)
      return await operation({ ...context, timeoutMs: REMOTE_TIMEOUT_MS })
    } catch (error) {
      const message = String(error?.message ?? error)
      const retryable = /remote-token-rejected|remote-stream-closed|remote-stream-ended|remote-unreachable|remote-http-401|remote-gateway\//u.test(message)
      if (!retryable) throw error
      remoteCookies.delete(deviceId)
      const context = await remoteContext(deviceId, { force: true })
      return await operation({ ...context, timeoutMs: REMOTE_TIMEOUT_MS })
    }
  }

  /**
   * 添加设备时先验证 PIN。
   *
   * 不验证的话，错误 PIN 会被静默存下，用户直到读项目时才看到失败——而且每次失败都会
   * 消耗对端的握手额度，很快被限流，反而让正确 PIN 也连不上。
   *
   * @returns {{ok: true, cookie: string} | {ok: false, reason: 'pin-invalid' | 'unreachable', message: string}}
   */
  async function verifyPin({ host, port, pin }) {
    try {
      const { cookie } = await fetchRemoteCookie({ host, port, pin, timeoutMs: REMOTE_TIMEOUT_MS })
      return { ok: true, cookie }
    } catch (error) {
      const message = String(error?.message ?? error)
      if (/remote-token-rejected|remote-handshake-rejected/u.test(message)) {
        return { ok: false, reason: 'pin-invalid', message }
      }
      return { ok: false, reason: 'unreachable', message }
    }
  }

  /**
   * 取（必要时创建）一台设备的 loopback 代理端口，供主面板 iframe 嵌入远端界面。
   * cookie 变了就重建代理，避免用失效凭据转发。
   */
  async function ensureProxy(deviceId) {
    const context = await remoteContext(deviceId)
    const existing = proxies.get(deviceId)
    if (existing !== undefined && existing.cookie === context.cookie) return existing.port

    if (existing !== undefined) {
      proxies.delete(deviceId)
      try { await existing.close() } catch { /* 已关闭 */ }
    }

    const created = await createDeviceProxy({
      host: context.host,
      port: context.port,
      cookie: context.cookie,
      log: (line) => logger.info?.(`dsh-device-portal: ${line}`),
    })
    proxies.set(deviceId, { port: created.port, cookie: context.cookie, close: created.close })
    return created.port
  }

  async function closeProxy(deviceId) {
    const existing = proxies.get(deviceId)
    if (existing === undefined) return
    proxies.delete(deviceId)
    try { await existing.close() } catch { /* 已关闭 */ }
  }

  // --- 路由 ---

  async function handleState(req, res) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })
    sendJson(res, 200, snapshot())
  }

  async function handleAdd(req, res) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
    const body = await readBody(req)
    if (body.status !== 'ok') return sendJson(res, 400, { error: 'body-invalid' })

    let parsed
    try {
      parsed = JSON.parse(body.text)
    } catch {
      return sendJson(res, 400, { error: 'body-not-json' })
    }

    const normalized = normalizeTarget(parsed)
    if (normalized.error !== undefined) return sendJson(res, 400, { error: normalized.error })

    const { host, port, name, pin } = normalized.value

    // 有 PIN 就先验证：错误 PIN 直接拒绝，网络不通则允许保存（稍后可重试）
    let verifiedCookie
    if (pin !== '') {
      const verified = await verifyPin({ host, port, pin })
      if (!verified.ok && verified.reason === 'pin-invalid') {
        return sendJson(res, 400, { error: 'pin-invalid', message: verified.message })
      }
      if (verified.ok) verifiedCookie = verified.cookie
    }

    const existing = state.devices.find((item) => item.host === host && item.port === port)
    if (existing !== undefined) {
      // 重复添加同一目标视为「更新名字与 PIN」，避免出现两条指向同一台机器的记录
      existing.name = name
      if (pin !== '') {
        state.secrets[existing.id] = pin
        // PIN 变了就丢掉旧 cookie，避免继续用失效凭据
        remoteCookies.delete(existing.id)
      }
      if (verifiedCookie !== undefined) {
        remoteCookies.set(existing.id, { cookie: verifiedCookie, at: Date.now() })
      }
      await persist()
      treeCache.delete(existing.id)
      await probeDevice(existing.id)
      return sendJson(res, 200, { device: publicDevice(existing), updated: true })
    }

    const device = {
      id: newDeviceId(),
      name,
      host,
      port,
      addedAt: Date.now(),
      ...parsed.platform === 'darwin' || parsed.platform === 'win32' || parsed.platform === 'linux'
        ? { platform: parsed.platform }
        : {},
    }
    state.devices.push(device)
    if (pin !== '') state.secrets[device.id] = pin
    if (verifiedCookie !== undefined) {
      remoteCookies.set(device.id, { cookie: verifiedCookie, at: Date.now() })
    }
    await persist()
    await probeDevice(device.id)
    return sendJson(res, 200, { device: publicDevice(device), updated: false })
  }

  async function handleRemove(req, res, id) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
    const index = state.devices.findIndex((item) => item.id === id)
    if (index === -1) return sendJson(res, 404, { error: 'not-found' })
    state.devices.splice(index, 1)
    delete state.secrets[id]
    state.status.delete(id)
    remoteCookies.delete(id)
    treeCache.delete(id)
    await closeProxy(id)
    await persist()
    return sendJson(res, 200, { removed: id })
  }

  async function handleProbe(req, res, id) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
    const result = await probeDevice(id)
    if (result === undefined) return sendJson(res, 404, { error: 'not-found' })
    const device = state.devices.find((item) => item.id === id)
    return sendJson(res, 200, { device: publicDevice(device) })
  }

  async function handleWorkspaces(req, res, id) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })
    try {
      const value = await withRemoteRetry(id, (context) => fetchRemoteWorkspaces(context))
      return sendJson(res, 200, value)
    } catch (error) {
      return sendJson(res, 502, { error: 'remote-failed', message: String(error?.message ?? error) })
    }
  }

  async function handleSessions(req, res, id) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })
    try {
      const items = await withRemoteRetry(id, (context) => fetchRemoteSessions(context))
      return sendJson(res, 200, { items })
    } catch (error) {
      return sendJson(res, 502, { error: 'remote-failed', message: String(error?.message ?? error) })
    }
  }

  /** 取内嵌地址：主面板用 iframe 打开远端完整界面。 */
  async function handleEmbed(req, res, id) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })
    try {
      const port = await ensureProxy(id)
      return sendJson(res, 200, { port, url: `http://127.0.0.1:${port}/` })
    } catch (error) {
      return sendJson(res, 502, { error: 'remote-failed', message: String(error?.message ?? error) })
    }
  }

  /**
   * 本机的「工作区 + 会话」清单，字段与远端那份对齐，
   * 这样侧栏浏览器可以用同一套渲染处理本机与远端。
   */
  async function localTree() {
    const registry = ctx.get?.('workspaceRegistry')
    const controller = ctx.get?.('sessionController')

    const workspaces = (registry?.list?.() ?? []).map((workspace) => ({
      workspaceId: workspace.id,
      title: workspace.record?.title ?? workspace.record?.path ?? '',
      path: workspace.record?.path ?? '',
      sessionIds: workspace.record?.sessionIds ?? [],
    }))

    // 用会话控制器的 list：它读投影缓存（冷会话只读 header），
    // 而 sessionQuery.readTitleSnapshots 要逐条折叠日志，60 条就要 8 秒以上。
    let sessions = []
    if (typeof controller?.list === 'function') {
      const value = await controller.list({}, new AbortController().signal)
      sessions = (value?.items ?? []).map((item) => ({
        sessionId: item.sessionId,
        title: item?.projections?.values?.title ?? null,
        updatedAt: typeof item?.updatedAt === 'number' ? item.updatedAt : null,
        running: item?.running === true,
        cwd: item?.cwd ?? null,
      }))
    }
    return { workspaces, sessions }
  }

  /** 缓存 + 并发合并：同一设备 5 秒内只构建一次，重复请求共享同一个 Promise。 */
  async function getTree(deviceId) {
    const cached = treeCache.get(deviceId)
    if (cached !== undefined && Date.now() - cached.at < TREE_TTL_MS) return cached.value

    const pending = treePending.get(deviceId)
    if (pending !== undefined) return pending

    const task = (async () => {
      const value = deviceId === 'local'
        ? await localTree()
        : await withRemoteRetry(deviceId, async (context) => {
            const [workspaces, sessions] = await Promise.all([
              fetchRemoteWorkspaces(context),
              fetchRemoteSessions(context),
            ])
            return { workspaces: workspaces.items ?? [], sessions }
          })
      treeCache.set(deviceId, { at: Date.now(), value })
      return value
    })().finally(() => {
      treePending.delete(deviceId)
    })
    treePending.set(deviceId, task)
    return task
  }

  /** 侧栏用的统一树：本机与远端返回同一形状。 */
  async function handleTree(req, res, deviceId) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })
    try {
      const tree = await getTree(deviceId)
      // 顺手从路径推断对端平台，供界面选图标；变了才落盘
      if (deviceId !== 'local') {
        const device = state.devices.find((item) => item.id === deviceId)
        if (device !== undefined && device.platform == null) {
          const inferred = inferPlatform([
            ...(tree.workspaces ?? []).map((workspace) => workspace.path),
            ...(tree.sessions ?? []).map((session) => session.cwd),
          ])
          if (inferred !== null) {
            device.platform = inferred
            void persist().catch(() => {})
          }
        }
      }
      return sendJson(res, 200, tree)
    } catch (error) {
      return sendJson(res, 502, { error: 'remote-failed', message: String(error?.message ?? error) })
    }
  }

  /** 浏览器侧日志：POST 追加，GET 读取。用于在没有控制台的情况下排障。 */
  async function handleClientLog(req, res) {
    if (req.method === 'GET') {
      return sendJson(res, 200, { entries: clientLog.slice(-50) })
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' })
    const body = await readBody(req)
    if (body.status !== 'ok') return sendJson(res, 400, { error: 'body-invalid' })
    try {
      const parsed = JSON.parse(body.text)
      clientLog.push({ at: Date.now(), level: parsed.level ?? 'info', message: String(parsed.message ?? '').slice(0, 2000) })
      if (clientLog.length > 200) clientLog.shift()
    } catch { /* 忽略坏包 */ }
    return sendJson(res, 200, { ok: true })
  }

  /** 临时诊断：把本机工作区与会话的真实结构打出来，用于对齐字段名。 */
  async function handleDebugLocal(req, res) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' })
    const registry = ctx.get?.('workspaceRegistry')
    const sessions = ctx.get?.('sessions')
    const query = ctx.get?.('sessionQuery')

    // 分段计时：找出本机树里真正的耗时点
    const timing = {}
    let mark = Date.now()
    const lap = (name) => {
      timing[name] = Date.now() - mark
      mark = Date.now()
    }

    const workspaces = registry?.list?.() ?? []
    lap('workspaceRegistry.list')
    const live = sessions?.list?.() ?? []
    lap('sessions.list')
    const records = (await query?.listSessions?.()) ?? []
    lap(`sessionQuery.listSessions(${records.length})`)
    const ids = records.map((r) => r?.header?.id).filter((id) => typeof id === 'string')
    const limit = Number(req.url?.includes('limit=') ? new URL(req.url, 'http://x').searchParams.get('limit') : 5)
    await query?.readTitleSnapshots?.(ids.slice(0, limit))
    lap(`readTitleSnapshots(${Math.min(limit, ids.length)})`)

    const firstWorkspace = workspaces[0]
    const firstSession = live[0]
    let titleSample
    try {
      const ids = live.slice(0, 3).map((session) => session.id)
      titleSample = ids.length > 0 ? await query?.readTitleSnapshots?.(ids) : undefined
    } catch (error) {
      titleSample = { error: String(error?.message ?? error) }
    }
    let recordsSample
    try {
      recordsSample = Array.isArray(records) ? records.slice(0, 2) : records
    } catch (error) {
      recordsSample = { error: String(error?.message ?? error) }
    }
    return sendJson(res, 200, {
      timing,
      services: {
        workspaceRegistry: registry !== undefined,
        sessions: sessions !== undefined,
        sessionQuery: query !== undefined,
      },
      counts: { workspaces: workspaces.length, liveSessions: live.length },
      firstWorkspace,
      firstSessionKeys: firstSession === undefined ? null : Object.keys(firstSession),
      firstSessionSample: firstSession === undefined ? null : {
        id: firstSession.id,
        title: firstSession.title,
        cwd: firstSession.cwd,
      },
      titleSample,
      recordsSample,
    })
  }

  async function handleApi(req, res) {
    const url = new URL(req.url ?? '/', 'http://device-portal.invalid')
    const path = url.pathname.slice(API_PREFIX.length) || '/'
    const segments = path.split('/').filter((segment) => segment !== '')

    try {
      // /state
      if (segments.length === 1 && segments[0] === 'state') {
        return await handleState(req, res)
      }
      // /ping —— 免参数自检，方便排障
      if (segments.length === 1 && segments[0] === 'ping') {
        return sendJson(res, 200, { ok: true, plugin: name })
      }
      // /debug-local —— 临时诊断，摸清本机数据形状
      if (segments.length === 1 && segments[0] === 'debug-local') {
        return await handleDebugLocal(req, res)
      }
      // /client-log —— 浏览器侧诊断日志
      if (segments.length === 1 && segments[0] === 'client-log') {
        return await handleClientLog(req, res)
      }
      // /tree/local 或 /tree/<deviceId>
      if (segments.length === 2 && segments[0] === 'tree') {
        return await handleTree(req, res, decodeURIComponent(segments[1]))
      }
      // /server —— 本机被控端配置
      if (segments.length === 1 && segments[0] === 'server') {
        return await handleServer(req, res)
      }
      // /devices
      if (segments.length === 1 && segments[0] === 'devices') {
        return await handleAdd(req, res)
      }
      // /devices/:id/{probe,remove,workspaces,sessions}
      if (segments.length === 3 && segments[0] === 'devices') {
        const id = decodeURIComponent(segments[1])
        if (segments[2] === 'probe') return await handleProbe(req, res, id)
        if (segments[2] === 'remove') return await handleRemove(req, res, id)
        if (segments[2] === 'workspaces') return await handleWorkspaces(req, res, id)
        if (segments[2] === 'sessions') return await handleSessions(req, res, id)
        if (segments[2] === 'embed') return await handleEmbed(req, res, id)
        if (segments[2] === 'tree') return await handleTree(req, res, id)
      }
      return sendJson(res, 404, { error: 'unknown-endpoint', path })
    } catch (error) {
      logger.error?.('dsh-device-portal: api failed', error)
      return sendJson(res, 500, { error: 'internal', message: String(error?.message ?? error) })
    }
  }

  // --- 启动 ---

  ctx.effect(() => {
    let disposed = false
    let timer

    void (async () => {
      try {
        const storedDevices = await readJson(devicesPath(), { devices: [] })
        const storedSecrets = await readJson(secretsPath(), { pins: {} })
        const storedServer = await readJson(serverPath(), { server: null })
        if (disposed) return
        state.devices = Array.isArray(storedDevices?.devices) ? storedDevices.devices : []
        state.secrets = storedSecrets?.pins ?? {}
        if (storedServer?.server !== null && storedServer?.server !== undefined) {
          serverSettings = { ...defaultServerSettings(), ...storedServer.server }
        }
        logger.info?.(`dsh-device-portal: loaded ${state.devices.length} device(s)`)
      } catch (error) {
        logger.error?.('dsh-device-portal: could not load device list', error)
      }

      // 被控端：配置里开启过就自启
      if (serverSettings.enabled === true && serverSettings.password !== '') {
        try {
          await restartPortalServer()
        } catch (error) {
          logger.error?.('dsh-device-portal: portal server autostart failed', error)
        }
      }

      if (disposed) return
      await probeAll()

      timer = setInterval(() => {
        if (disposed) return
        void probeAll()
      }, PROBE_INTERVAL_MS)
      timer.unref?.()
    })()

    return () => {
      disposed = true
      if (timer !== undefined) clearInterval(timer)
      // 关掉所有内嵌代理，释放端口
      for (const entry of proxies.values()) {
        void entry.close().catch(() => {})
      }
      proxies.clear()
      // 关掉被控端
      const running = portalServer
      portalServer = null
      void running?.close?.().catch(() => {})
      launchTokens?.dispose?.()
      launchTokens = null
    }
  }, 'dsh-device-portal: device list and probe loop')

  ctx.effect(() => {
    try {
      return ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        auth: 'required',
        handler: handleApi,
      })
    } catch (error) {
      // 热重载时上一个实例的路由可能还没释放。这里不能让插件整体激活失败，
      // 否则会卡成「旧实例还在、新代码永远上不去」的死锁；报出来即可。
      logger.error?.(
        'dsh-device-portal: API 路由注册失败，通常需要重启 DSH 以释放旧路由',
        String(error?.message ?? error),
      )
      return () => {}
    }
  }, 'dsh-device-portal: api routes')

  // 清空磁盘状态（设置页「重置」用；P2 先留接口）
  logger.info?.('dsh-device-portal: host half ready')
}

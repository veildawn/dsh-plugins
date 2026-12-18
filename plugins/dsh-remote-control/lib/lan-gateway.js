/**
 * 桌面端局域网入口。
 *
 * 桌面端宿主把 `--host 127.0.0.1` 写死在 Electron IPC 链路里，profile 改绑会让
 * 主进程 `fetch(127.0.0.1:<port>)` 连不上而崩溃。因此这里不动宿主监听，而是在
 * 局域网网卡上另起一个反向代理端口：请求转发到 `127.0.0.1:<webServer.port>`，
 * 于是局域网设备能用 `http://<网卡IP>:<代理端口>` 打开同一个工作区。
 *
 * 代理只做转发与 authority 改写，鉴权仍由宿主的连接会话与远程控制密钥负责。
 *
 * @module dsh-remote-control/lan-gateway
 */
import { createServer, request as httpRequest } from 'node:http'

/** 默认的局域网代理端口，避开宿主 web 端口常用值。 */
export const DEFAULT_LAN_GATEWAY_PORT = 3081

/**
 * 网关标记头：携带浏览器原本的 authority。
 *
 * Host 折成 127.0.0.1 才能过 `connection.admit` 的信任围栏，但插件仍需知道
 * 「这个请求来自局域网」，否则会按回环处理、不给锁屏页而直接回 401。
 */
export const LAN_ORIGIN_HEADER = 'x-dsh-lan-origin'

/** 普通 HTTP 转发要剔除的逐跳头。 */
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

/**
 * WebSocket 升级时**不能**删掉 `connection` 与 `upgrade`：
 * 上游靠这两个头识别升级请求，删了会把握手当普通 GET 处理，
 * 表现为页面能加载但一直「重新连接中」。
 */
const HOP_BY_HOP_UPGRADE = new Set([
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
])

/**
 * 把浏览器带来的 Host/Origin 改写成上游 authority，并记下原始 authority。
 *
 * 上游 `connection.admit` 直接用 `isTrustedApiRequest` 判定，插件无法插手，
 * 而局域网 authority 既不是回环、也不在 `trustedHosts`、也不是绑定地址，
 * 会被判 403。代理在这里把 Host/Origin 折成 `127.0.0.1:<targetPort>`，
 * 让上游按回环处理；原始 authority 放进 {@link LAN_ORIGIN_HEADER}，
 * 让插件仍能识别「来自局域网」，从而下发锁屏页而不是 401。
 */
export function rewriteAuthority(headers, targetPort) {
  const authority = `127.0.0.1:${targetPort}`
  const original = typeof headers.host === 'string' ? headers.host : ''
  if (original) headers[LAN_ORIGIN_HEADER] = original
  headers.host = authority
  const origin = headers.origin
  if (typeof origin === 'string') {
    try {
      const parsed = new URL(origin)
      headers.origin = `${parsed.protocol}//${authority}`
    } catch {
      delete headers.origin
    }
  }
  return headers
}

/** 复制一份去掉逐跳头、并把 authority 折成上游的请求头。 */
function upstreamHeaders(source, targetPort, forUpgrade = false) {
  const headers = { ...source }
  const drop = forUpgrade ? HOP_BY_HOP_UPGRADE : HOP_BY_HOP
  for (const name of drop) delete headers[name]
  return rewriteAuthority(headers, targetPort)
}

/**
 * 端口不可用的两类原因：被占用，以及没有权限绑定（如 Windows 保留端口段）。
 */
const PORT_TAKEN_CODES = new Set(['EADDRINUSE'])
const PORT_DENIED_CODES = new Set(['EACCES', 'EPERM'])

/** 该错误是否表示端口已被别的进程占用。 */
export function isPortTakenError(error) {
  return PORT_TAKEN_CODES.has(error?.code)
}

/**
 * 探测某个地址上的端口此刻是否可绑定。
 *
 * 绑定成功后立刻关闭，因此只是一次瞬时探测，不能替代真正的监听：两次调用之间
 * 端口仍可能被别人抢走。它的用途是**提前**给出可读的冲突提示，而不是保证成功。
 *
 * @param {string} bindHost 要探测的地址，例如 `127.0.0.1` 或 `192.168.68.106`。
 * @param {number} port 要探测的端口。
 * @returns {Promise<{available: boolean, code?: string, message?: string}>}
 */
export function probePortAvailable(bindHost, port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', (error) => {
      resolve({ available: false, code: error?.code, message: error?.message })
    })
    probe.listen(port, bindHost, () => {
      probe.close(() => resolve({ available: true }))
    })
  })
}

/**
 * 把监听失败翻译成用户能直接照着做的说明。
 * @param {string} bindHost 监听地址。
 * @param {number} port 监听端口。
 * @param {{code?: string, message?: string}} error 失败原因。
 * @returns {string} 中文提示。
 */
export function describeBindFailure(bindHost, port, error) {
  if (isPortTakenError(error)) {
    return `端口 ${port} 在 ${bindHost} 上已被占用`
  }
  if (PORT_DENIED_CODES.has(error?.code)) {
    return `没有权限监听 ${bindHost}:${port}`
  }
  return `无法监听 ${bindHost}:${port}：${error?.message ?? String(error)}`
}

const SESSION_SOURCE = Symbol('dsh-remote-control.lan-session-source')
const SESSION_MINT_RETRY_MS = 1000

/** Read a Set-Cookie lifetime without touching its opaque signed value. */
function cookieExpiry(cookie, issuedAt) {
  const maxAge = /(?:^|;\s*)max-age=(\d+)(?:;|$)/i.exec(cookie)
  if (maxAge !== null) return issuedAt + Number(maxAge[1]) * 1000
  const expires = /(?:^|;\s*)expires=([^;]+?)(?:;|$)/i.exec(cookie)
  if (expires === null) return undefined
  const parsed = Date.parse(expires[1])
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Renew an admitted browser session shortly before it expires, never per request. */
function refreshDeadline(issuedAt, expiresAt) {
  if (expiresAt === undefined) return undefined
  const lifetime = Math.max(0, expiresAt - issuedAt)
  return expiresAt - Math.min(60_000, Math.floor(lifetime / 4))
}

/**
 * Keep one official browser session for the loopback authority used by the LAN
 * proxy. The Host persists every fresh launch-token exchange as a distinct
 * browser login. Calling it for every static resource or RPC therefore both
 * serialises on the credential ledger and grows it without bound; concurrent
 * page loads must share one in-flight exchange instead.
 *
 * Use the previous Cookie while a renewal runs (and if that renewal fails) so a
 * slow credential write cannot turn a still-valid session into a 401. An
 * explicit upstream rejection invalidates only the rejected value.
 *
 * @param {() => Promise<string|undefined>} mintCookie
 * @param {{ now?: () => number }} [options]
 * @returns {() => Promise<string|undefined>} Cookie source carrying `invalidate`.
 */
export function createLanSessionCookieSource(mintCookie, { now = Date.now } = {}) {
  if (typeof mintCookie !== 'function') throw new TypeError('mintCookie must be a function')
  let cached
  let pending
  let retryAt = 0
  const usable = (entry) => entry !== undefined && (entry.expiresAt === undefined || now() < entry.expiresAt)
  const source = async () => {
    if (usable(cached) && (cached.refreshAt === undefined || now() < cached.refreshAt)) {
      return cached.cookie
    }
    if (now() < retryAt) return usable(cached) ? cached.cookie : undefined
    if (pending === undefined) {
      const previous = usable(cached) ? cached : undefined
      pending = Promise.resolve()
        .then(mintCookie)
        .then((cookie) => {
          if (typeof cookie !== 'string' || cookie.length === 0) {
            if (!usable(cached)) cached = undefined
            retryAt = now() + SESSION_MINT_RETRY_MS
            return undefined
          }
          retryAt = 0
          const issuedAt = now()
          const expiresAt = cookieExpiry(cookie, issuedAt)
          cached = { cookie, expiresAt, refreshAt: refreshDeadline(issuedAt, expiresAt) }
          return cookie
        }, () => {
          if (!usable(cached)) cached = undefined
          retryAt = now() + SESSION_MINT_RETRY_MS
          return undefined
        })
        .finally(() => { pending = undefined })
      return pending.then((cookie) => cookie ?? (usable(previous) ? previous.cookie : undefined))
    }
    const cookie = await pending
    return cookie ?? (usable(cached) ? cached.cookie : undefined)
  }
  source.invalidate = (cookie) => {
    if (cookie === undefined || cached?.cookie === cookie) {
      cached = undefined
      retryAt = 0
    }
  }
  source[SESSION_SOURCE] = true
  return source
}

function sessionCookieSource(mintCookie) {
  if (typeof mintCookie !== 'function' || mintCookie[SESSION_SOURCE] === true) return mintCookie
  return createLanSessionCookieSource(mintCookie)
}

/**
 * 启动局域网反向代理。
 * @param {object} options 代理参数。
 * @param {string} options.bindHost 局域网网卡地址，例如 `192.168.50.108`。
 * @param {number} options.port 代理监听端口；0 表示由系统分配。
 * @param {number} options.targetPort 上游 `127.0.0.1` 端口。
 * @param {() => Promise<string|undefined>} [options.mintCookie]
 *   取一份绑定 `127.0.0.1` authority 的会话 Cookie。浏览器自带的 Cookie 绑定的是
 *   局域网 authority，折过 Host 后必然对不上，因此由插件用 launch token 现签。
 *   同一网关的并发请求与后续请求共享它，避免每次都创建新的官方登录。
 * @returns {Promise<{server: import('node:http').Server, close: () => Promise<void>}>}
 *   监听成功后返回 server 与关闭函数；端口占用等错误直接抛出。
 */
export function startLanGateway(options) {
  return startGateway({ ...options, mintCookie: sessionCookieSource(options.mintCookie) })
}

async function startGateway({ bindHost, port, targetPort, mintCookie }) {
  const withSession = async (source, forUpgrade = false) => {
    const headers = upstreamHeaders(source, targetPort, forUpgrade)
    let cookie
    if (typeof mintCookie !== 'function') return { headers, cookie }
    try {
      cookie = await mintCookie()
      if (typeof cookie === 'string' && cookie.length > 0) headers.cookie = cookie
      else delete headers.cookie
    } catch {
      delete headers.cookie
    }
    return { headers, cookie }
  }

  const server = createServer(async (req, res) => {
    const session = await withSession(req.headers)
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: targetPort,
      method: req.method,
      path: req.url,
      headers: session.headers,
    }, (upstreamRes) => {
      if (upstreamRes.statusCode === 401) mintCookie?.invalidate?.(session.cookie)
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
    })
    upstream.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('lan gateway: upstream unavailable: ' + (error?.message ?? String(error)))
    })
    req.pipe(upstream)
  })

  // WebSocket 升级同样转发，否则远程页面的 remote.mux 流无法建立。
  server.on('upgrade', (req, socket, head) => {
    void withSession(req.headers, true).then((session) => {
      const upstream = httpRequest({
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: session.headers,
      })
      upstream.on('response', (upstreamRes) => {
        if (upstreamRes.statusCode === 401) mintCookie?.invalidate?.(session.cookie)
        upstreamRes.resume()
        if (!socket.destroyed) {
          socket.end(
            `HTTP/1.1 ${upstreamRes.statusCode ?? 502} ${upstreamRes.statusMessage ?? ''}\r\n`
            + 'Connection: close\r\nContent-Length: 0\r\n\r\n',
          )
        }
      })
      upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
        const lines = Object.entries(upstreamRes.headers)
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
          .join('\r\n')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n\r\n`)
        if (upstreamHead?.length) socket.write(upstreamHead)
        if (head?.length) upstreamSocket.write(head)
        upstreamSocket.pipe(socket).pipe(upstreamSocket)
      })
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
      upstream.end()
    })
  })

  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(port, bindHost, () => {
      server.off('error', onError)
      server.unref()
      resolve({
        server,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

/**
 * 在**每一块**局域网网卡上各起一个监听。
 *
 * 只绑 `os.networkInterfaces()` 里的第一个非回环地址是不够的：地址顺序由系统决定，
 * 常常先出现的是 VPN/虚拟网卡（EasyTier、Tailscale、Hyper-V…），于是设置页里列出的
 * 真实局域网地址（例如 `192.168.68.106`）根本没有 socket 在听，浏览器直接
 * `ERR_CONNECTION_REFUSED`。这里逐个地址起监听，让界面上列出的每个地址都能打开。
 *
 * 单个地址失败（端口被占用、网卡刚断开）不影响其它地址；只有全部失败才抛出。
 *
 * @param {object} options 代理参数。
 * @param {string[]} options.bindHosts 要监听的网卡地址列表。
 * @param {number} options.port 监听端口；0 表示由系统分配（多地址时会各拿一个不同端口）。
 * @param {number} options.targetPort 上游 `127.0.0.1` 端口。
 * @param {() => Promise<string|undefined>} [options.mintCookie] 会话 Cookie 签发函数。
 * @returns {Promise<{addresses: string[], servers: import('node:http').Server[],
 *   failures: {bindHost: string, code?: string, message: string, portTaken: boolean}[],
 *   close: () => Promise<void>}>}
 */
export async function startLanGateways({ bindHosts, port, targetPort, mintCookie }) {
  const sharedMintCookie = sessionCookieSource(mintCookie)
  const started = []
  const failures = []
  for (const bindHost of bindHosts) {
    try {
      const handle = await startGateway({ bindHost, port, targetPort, mintCookie: sharedMintCookie })
      started.push({ bindHost, handle })
    } catch (error) {
      /* 失败原因在这里翻译成可直接展示的中文说明，调用方不必再解析 errno。 */
      failures.push({
        bindHost,
        code: error?.code,
        portTaken: isPortTakenError(error),
        message: describeBindFailure(bindHost, port, error),
      })
    }
  }
  if (started.length === 0) {
    const reason = failures.map((failure) => failure.message).join('；')
    throw new Error(`lan gateway: ${reason || 'no bindable LAN address'}`)
  }
  return {
    addresses: started.map((entry) => entry.bindHost),
    servers: started.map((entry) => entry.handle.server),
    failures,
    close: () => Promise.all(started.map((entry) => entry.handle.close())).then(() => {}),
  }
}

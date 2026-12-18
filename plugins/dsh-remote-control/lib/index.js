/**
 * Token-authenticated remote-control bridge for DeepSeek Harness.
 *
 * The public channel exposes only a fixed privileged-method allowlist. Local
 * configuration uses a separate loopback-only channel, so a remote caller can
 * never enable access or replace the shared secret.
 *
 * @module dsh-remote-control
 */
import z from '@deepseek-ai/schemastery'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { networkInterfaces } from 'node:os'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { DirectoryBrowseError, createDirectory, listDirectory, listDrives } from './directory-browse.js'
import { DEFAULT_LAN_GATEWAY_PORT, LAN_ORIGIN_HEADER, describeBindFailure, isPortTakenError, probePortAvailable, startLanGateways } from './lan-gateway.js'

export const name = 'remote-control'
export const inject = ['credentials', 'settings', 'connection', 'webServer']
export const NS = 'remote-control'
export const REMOTE_CONTROL_SECRET_REF = 'DSH_REMOTE_CONTROL_SECRET'
export const REMOTE_CONTROL_RPC_CHANNEL = '/dsh-remote-control'
export const REMOTE_CONTROL_RPC_ALIASES = ['/ai-proxy-remote-control']
export const CONFIG_RPC_CHANNEL = '/dsh-remote-control-config'
export const REMOTE_CONTROL_SESSION_PATH = '/dsh-remote-control/session'
/** Cap for the handshake JSON body: one shared secret plus envelope slack. */
export const SESSION_BODY_MAX_BYTES = 8192


const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function liveField(schema) {
  return typeof schema?.volatile === 'function' ? schema.volatile() : schema
}

function isVolatileRef(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  if (typeof value.get !== 'function') return false
  return VOLATILE_WRITE in value || Object.keys(value).length === 0
}

/**
 * Plain composition layer for the legacy settings seam. `settings.register`
 * resolves the schema over its `base` itself, so the base must be raw config:
 * the resolved fiber config carries live references.
 */
function settingsBase(ctx, config) {
  return unwrapConfig(ctx.fiber?.entry?.options?.config ?? config ?? {})
}

function unwrapConfig(value, seen = new Set()) {
  if (isVolatileRef(value)) return unwrapConfig(value.get(), seen)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return value
  if (Array.isArray(value)) return value.map((item) => unwrapConfig(item, seen))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrapConfig(item, seen)]))
}

function settingsNamespace(ctx, fallback) {
  if (typeof ctx.settings?.register === 'function') return fallback
  const id = ctx.fiber?.entry?.options?.id
  return typeof id === 'string' && id.length > 0 ? id : fallback
}

function openSettingsScope(ctx, ns, schema, config) {
  if (typeof ctx.settings?.register === 'function') {
    return ctx.settings.register(ns, schema, { base: settingsBase(ctx, config) })
  }
  const read = () => unwrapConfig(config ?? {})
  return {
    get: read,
    watch(listener) {
      if (typeof ctx.on !== 'function') return () => {}
      return ctx.on('loader/volatile-update', () => listener(read()))
    },
  }
}

export { isVolatileRef, liveField, settingsBase, unwrapConfig }

export const Config = z.object({
  enabled: liveField(z.boolean().default(false)),
  secret: liveField(z.string().role('secret').default('')),
  /* 桌面端无法改宿主绑定，这里给出对外暴露的局域网代理端口。 */
  lanGatewayPort: liveField(z.natural().min(1).max(65535).default(DEFAULT_LAN_GATEWAY_PORT)),
})

export function resolveOptions(raw = {}) {
  const enabled = raw.enabled ?? false
  const secret = raw.secret ?? ''
  const lanGatewayPort = raw.lanGatewayPort ?? DEFAULT_LAN_GATEWAY_PORT
  if (typeof enabled !== 'boolean') throw new Error(name + ': enabled must be a boolean')
  if (typeof secret !== 'string') throw new Error(name + ': secret must be a string')
  if (!Number.isInteger(lanGatewayPort) || lanGatewayPort < 1 || lanGatewayPort > 65535) {
    throw new Error(name + ': lanGatewayPort must be an integer between 1 and 65535')
  }
  return { enabled, secret, lanGatewayPort }
}

/**
 * 目录浏览结果的线上失败码：与宿主 directory-picker 的 `directory-picker/*`
 * 词汇一一对应，客户端的浏览对话框按码分支。
 */
const DIRECTORY_BROWSE_WIRE_CODES = {
  'directory-unreadable': 'directory-picker/unreadable',
  'directory-exists': 'directory-picker/exists',
  'directory-create-failed': 'directory-picker/create-failed',
}

/**
 * 把一个目录浏览原语包成 Remote 响应。
 *
 * 宿主的 directory-picker 后端由 `dsh-host-directory-picker-auto` 在 boot 时
 * 一次性选定：桌面端绑回环、无远程 authority，判定落到 `native` —— 也就是说
 * 通过本插件接入的局域网浏览器点「添加工作区」，弹的是宿主机屏幕上的系统对话框。
 * 插件不能改宿主的 composition，所以在自己的通道上提供等价的 browse 原语，
 * 让远程页面在页面内完成列举与创建。
 *
 * @param {() => Promise<unknown>} run - 实际执行的目录原语。
 * @param {string} rpcId - 调用标识，原样回填。
 * @returns {Promise<{rpcId: string, result: object}>} Remote 响应。
 */
async function directoryBrowseResponse(run, rpcId) {
  try {
    return { rpcId, result: { ok: true, value: await run() } }
  } catch (error) {
    const known = error instanceof DirectoryBrowseError
    return {
      rpcId,
      result: {
        ok: false,
        error: {
          code: known ? DIRECTORY_BROWSE_WIRE_CODES[error.code] ?? error.code : 'internal',
          message: error instanceof Error ? error.message : String(error),
          details: known ? { path: error.path } : {},
        },
      },
    }
  }
}

const METHODS = {
  'agentPreset.read': (api, request) => api.agentPresets.read(request),
  'agentPreset.copy': (api, request) => api.agentPresets.copy(request),
  'agentPreset.openDocument': (api, request, signal) => api.agentPresets.openDocument(request, signal),
  'agentPreset.remove': (api, request) => api.agentPresets.remove(request),
  'host.pickDirectory': (api, request, signal) => api.host.pickDirectory(request, signal),
  'host.openPath': (api, request, signal) => api.host.openPath(request, signal),
  'settings.describe': (api, request) => api.settings.describe(request),
  'settings.openDocument': (api, request, signal) => api.settings.openDocument(request, signal),
  'settings.update': (api, request) => api.settings.update(request),
  'settings.replace': (api, request) => api.settings.replace(request),
  'settings.mutate': (api, request) => api.settings.mutate(request),
  'credentials.describe': (api, request) => api.credentials.describe(request),
  'credentials.set': (api, request) => api.credentials.set(request),
  'credentials.unset': (api, request) => api.credentials.unset(request),
  'llm.providers': (api, request) => api.llm.providers(request),
  'llm.models': (api, request) => api.llm.models(request),
  'llm.discoverModels': (api, request) => api.llm.discoverModels(request),
}

/**
 * 不需要宿主 `apiProxy` 的本地方法：目录浏览由插件自己在宿主机上实现。
 *
 * 键是客户端可见的方法名，值是 `(ctx, request, signal) => Promise<Remote 响应>`；
 * `request.payload` 是客户端传的参数，`request.rpcId` 原样回填，`signal` 在调用方
 * 断开时中止正在进行的目录扫描。
 */
const LOCAL_METHODS = {
  'directory.drives': (ctx, request) => directoryBrowseResponse(
    () => listDrives(),
    request.rpcId,
  ),
  'directory.list': (ctx, request, signal) => directoryBrowseResponse(
    () => listDirectory(directoryListPath(request.payload), { signal }),
    request.rpcId,
  ),
  'directory.create': (ctx, request, signal) => directoryBrowseResponse(
    () => createDirectory(directoryCreatePath(request.payload), directoryCreateName(request.payload), { signal }),
    request.rpcId,
  ),
}

/**
 * 取 `directory.list` 的目录参数。
 *
 * 省略、`null` 或空串都表示「用宿主机主目录」（界面首次打开就是这个形态）；
 * 其余非字符串值原样透传，由原语的路径校验统一拒成 `unreadable`。
 * @param {unknown} payload - 客户端参数。
 * @returns {string|undefined} 目录路径。
 */
function directoryListPath(payload) {
  const path = readDirectoryPayload(payload, 'path', true)
  return path === '' || path === null ? undefined : path
}

/**
 * 取 `directory.create` 的父目录：必填，且必须是字符串。
 * @param {unknown} payload - 客户端参数。
 * @returns {unknown} 父目录参数，交给原语做路径校验。
 */
function directoryCreatePath(payload) {
  return readDirectoryPayload(payload, 'path', false)
}

/**
 * 取 `directory.create` 的新目录名。
 * @param {unknown} payload - 客户端参数。
 * @returns {unknown} 目录名参数，交给原语做路径段校验。
 */
function directoryCreateName(payload) {
  return readDirectoryPayload(payload, 'name', false)
}

/**
 * 读一个目录方法的字符串字段。
 * @param {unknown} payload - 客户端参数。
 * @param {string} field - 字段名。
 * @param {boolean} optional - 是否允许省略（省略时返回空串）。
 * @returns {unknown} 字段值，或非法值（由原语的校验统一拒绝）。
 */
function readDirectoryPayload(payload, field, optional) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return optional ? '' : undefined
  }
  const value = payload[field]
  if (value === undefined) return optional ? '' : undefined
  return value
}

function errorResult(message, code = 'bad-request') {
  return {
    ok: false,
    error: {
      code,
      message,
      details: code === 'bad-request' ? { issues: [{ code: 'custom', path: [], message }] } : {},
    },
  }
}

export function matchesRemoteControlSecret(expected, presented) {
  if (typeof expected !== 'string' || expected.length === 0 || typeof presented !== 'string') return false
  const left = Buffer.from(expected)
  const right = Buffer.from(presented)
  return left.length === right.length && timingSafeEqual(left, right)
}

export async function remoteControlSecret(ctx, options) {
  const stored = await ctx.credentials.resolve(credentialRef(REMOTE_CONTROL_SECRET_REF))
  return stored?.value || process.env[REMOTE_CONTROL_SECRET_REF] || options().secret || undefined
}

/**
 * 寻找当前运行 profile 的 cordis.patch.yml 文件路径。
 */
export function resolveProfilePatchPath(ctx) {
  const profile = ctx.get('profileContext')
  if (profile?.patchPath && existsSync(profile.patchPath)) return profile.patchPath
  if (profile?.dir) {
    const candidate = join(profile.dir, 'cordis.patch.yml')
    if (existsSync(candidate)) return candidate
  }
  const home = profile?.home || process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
  const profileName = profile?.name || 'desktop'
  const candidate = join(home, 'profiles', profileName, 'cordis.patch.yml')
  if (existsSync(candidate)) return candidate
  const webCandidate = join(home, 'profiles', 'web', 'cordis.patch.yml')
  if (existsSync(webCandidate)) return webCandidate
  return undefined
}

/**
 * 修改 YAML 内容中 webserver 的 host 与 port 配置。
 * targetPort 为 undefined 时保留原有端口行；其余情况写入给定端口。
 */
export function updateWebserverHostInPatch(yamlContent, targetHost, defaultPort = 19387, targetPort) {
  const port = Number.isInteger(targetPort) ? targetPort : defaultPort
  const lines = yamlContent.split(/\r?\n/)
  let inWebserver = false
  let inConfig = false
  let hostReplaced = false
  let portReplaced = false
  const output = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*-\s+id:\s*['"]?webserver['"]?/.test(line)) {
      inWebserver = true
      inConfig = false
      output.push(line)
      continue
    }
    if (inWebserver && /^\s*-\s+id:/.test(line)) {
      if (!hostReplaced) {
        output.push(`    host: "${targetHost}"`)
        hostReplaced = true
      }
      if (!portReplaced) {
        output.push(`    port: ${port}`)
        portReplaced = true
      }
      inWebserver = false
      inConfig = false
      output.push(line)
      continue
    }
    if (inWebserver && /^\s+config:\s*$/.test(line)) {
      inConfig = true
      output.push(line)
      continue
    }
    if (inWebserver && inConfig && /^\s+host:\s*.+$/.test(line)) {
      output.push(`    host: "${targetHost}"`)
      hostReplaced = true
      continue
    }
    if (inWebserver && inConfig && /^\s+port:\s*\d+\s*$/.test(line)) {
      output.push(`    port: ${port}`)
      portReplaced = true
      continue
    }
    output.push(line)
  }

  if (inWebserver && !hostReplaced) {
    output.push(`    host: "${targetHost}"`)
    hostReplaced = true
  }
  if (inWebserver && !portReplaced) {
    output.push(`    port: ${port}`)
    portReplaced = true
  }

  if (!hostReplaced) {
    const block = [
      `- id: webserver`,
      `  name: "@deepseek-ai/dsh-host-webserver"`,
      `  config:`,
      `    host: "${targetHost}"`,
      `    port: ${port}`,
      ``,
    ]
    return block.join('\n') + yamlContent
  }

  return output.join('\n')
}

/** 通配地址：宿主的 webserver 从 0.2.x 起在启动阶段直接拒绝，写进配置会导致整个 profile 起不来。 */
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*'])
/** 回环别名，写进配置前都要换成宿主机认识的 IP 字面量。 */
const LOOPBACK_BIND_ALIASES = new Set(['localhost', '::1', '[::1]'])
const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/**
 * 本进程里已启动的局域网反代记录：`{ hosts, port, active, failures }`。
 * 一块网卡一个监听，因此 `hosts` 是地址数组；`failures` 记录没起来的地址及原因
 * （典型是端口被占用），供设置页提示。
 * 一个进程只跑一个 profile，用模块级变量即可；status 查询来自别的子上下文，
 * 拿不到网关所在 ctx 的局部变量，只能读这份记录。
 */
let lanGatewayRuntime = { hosts: [], port: undefined, active: false, failures: [] }

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false
  const raw = host.trim().toLowerCase()
  if (raw === '127.0.0.1' || LOOPBACK_BIND_ALIASES.has(raw)) return true
  const match = IPV4_LITERAL.exec(raw)
  return Boolean(match) && match[1] === '127'
}

/** 宿主只接受具体 IP 字面量，域名与回环别名都必须在写入配置前落成地址。 */
function isBindableLiteral(host) {
  const match = IPV4_LITERAL.exec(host)
  if (match) return match.slice(1).every((part) => Number(part) <= 255)
  return /^[0-9a-f:]+$/i.test(host) && host.includes(':')
}

/** 未配置端口时宿主给 webserver 的默认值。 */
export const DEFAULT_SERVER_PORT = 3080

/**
 * 校验监听端口：必须是 1~65535 的整数（0 表示让系统分配，这里不接受）。
 * 端口可以自定义，桌面端也能改；只有 host 受宿主限制。
 */
export function normalizeBindPort(targetPort) {
  const port = typeof targetPort === 'string' ? Number(targetPort.trim()) : targetPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须是 1 到 65535 之间的整数')
  }
  return port
}

/**
 * 把绑定请求解析成宿主能接受的地址：通配地址换成一块具体网卡的 IPv4。
 * 宿主只接受具体 IP 字面量，因此「开放局域网」必须落到某个真实网卡地址上。
 */
export function normalizeBindHost(targetHost) {
  const raw = typeof targetHost === 'string' ? targetHost.trim() : ''
  if (!raw) throw new Error('绑定地址不能为空')
  if (WILDCARD_BIND_HOSTS.has(raw)) {
    const lan = pickLanBindHost()
    if (!lan) throw new Error('宿主机没有可用的局域网 IPv4 地址，无法开放局域网访问')
    return lan
  }
  if (isLoopbackHost(raw)) return '127.0.0.1'
  if (!isBindableLiteral(raw)) {
    throw new Error('绑定地址必须是具体的 IP 地址，不能是域名或通配地址')
  }
  return raw
}

/** 选一块非回环网卡的 IPv4 作为局域网绑定地址；没有可用网卡时返回 undefined。 */
export function pickLanBindHost() {
  return getLocalLanAddresses().find((ip) => !ip.startsWith('127.'))
}/**
 * 切换或设置当前 profile 的 webserver 绑定 Host 与端口。
 * 入参可以是 127.0.0.1，也可以是要绑定的具体局域网 IP；port 省略时保留当前端口。
 *
 * 桌面端只锁 host：宿主固定连 127.0.0.1，改绑会让应用起不来。桌面端的回环端口
 * 保持随机（宿主传 `--port 0`），对外端口由 `lanGatewayPort` 单独控制，
 * 见 {@link setLanGatewayPort}。
 */
export async function setServerBindHost(ctx, targetHost, targetPort) {
  const desktop = isDesktopHostedProfile(ctx)
  if (desktop) {
    // 桌面端只看「是不是回环」，不做完整规范化：无 LAN 网卡时 normalizeBindHost
    // 会先抛「没有可用的局域网 IPv4」，掩盖真正该报的桌面端限制。
    if (targetHost !== undefined && !isLoopbackHost(String(targetHost).trim())) {
      throw new Error('桌面端不能修改监听地址：宿主固定连接 127.0.0.1，改绑会导致应用无法启动。对外端口请用「局域网端口」设置。')
    }
    if (targetPort !== undefined) {
      throw new Error('桌面端的回环端口由宿主随机分配，不能固定；需要对外暴露请设置「局域网端口」。')
    }
  }
  const host = desktop ? '127.0.0.1' : normalizeBindHost(targetHost)
  const port = targetPort === undefined ? undefined : normalizeBindPort(targetPort)
  const patchPath = resolveProfilePatchPath(ctx)
  if (!patchPath) {
    throw new Error('未找到当前 profile 的 cordis.patch.yml 配置文件')
  }
  const content = readFileSync(patchPath, 'utf8')
  const defaultPort = port ?? (ctx.webServer?.port || DEFAULT_SERVER_PORT)
  const updated = updateWebserverHostInPatch(content, host, defaultPort, port)
  writeFileSync(patchPath, updated, 'utf8')
  return { ok: true, host, ...port === undefined ? {} : { port }, path: patchPath }
}

/**
 * 设置桌面端对外暴露的局域网端口。该端口由插件自己的反向代理监听，
 * 与宿主回环端口相互独立，因此可以稳定对外而不影响 Electron 启动。
 */
export async function setLanGatewayPort(ctx, targetPort) {
  const port = normalizeBindPort(targetPort)
  /* 换端口前先探测：正在监听的旧端口不能算冲突，其余地址被占用就直接报错，
     免得用户改完重启才发现端口起不来。探测失败不阻断（可能只是瞬时占用）。 */
  const hostPort = Number(ctx.webServer?.port) || undefined
  const conflicts = await findPortConflicts(port, { ignorePort: hostPort })
  if (conflicts.length > 0) {
    throw new Error(`端口 ${port} 已被占用：${conflicts.map((item) => item.bindHost).join(', ')}`)
  }
  await ctx.settings.mutate(settingsNamespace(ctx, NS), [{ op: 'set', path: ['lanGatewayPort'], value: port }])
  return { ok: true, lanGatewayPort: port }
}

/**
 * 检查一批地址上的端口是否可绑定，返回被占用的地址。
 *
 * 本插件自己的网关正在监听的端口会被误判成“占用”，因此 `ignorePort` 指定的
 * 端口（宿主当前端口）与当前网关端口都跳过。探测只是尽力而为：两次调用之间
 * 端口仍可能被抢走，真正的结论以 `startLanGateways` 的监听结果为准。
 *
 * @param {number} port 要检查的端口。
 * @param {{ignorePort?: number, bindHosts?: string[]}} [options] 例外与地址范围。
 * @returns {Promise<{bindHost: string, code?: string, message: string}[]>} 被占用的地址。
 */
export async function findPortConflicts(port, options = {}) {
  const bindHosts = options.bindHosts ?? getGatewayBindHosts()
  if (options.ignorePort !== undefined && options.ignorePort === port) return []
  const conflicts = []
  for (const bindHost of bindHosts) {
    const result = await probePortAvailable(bindHost, port)
    if (!result.available) {
      conflicts.push({ bindHost, code: result.code, message: describeBindFailure(bindHost, port, result) })
    }
  }
  return conflicts
}

/** 169.254.0.0/16 是链路本地（APIPA）地址：只在本链路有效，跨主机不可达，不能对外公布。 */
const LINK_LOCAL_PREFIX = '169.254.'

/**
 * 列出本机可用的局域网 IPv4 地址。
 *
 * 过滤掉回环、链路本地（`169.254.x.x`）以及未配置的网卡；顺序沿用系统枚举顺序。
 * 这份列表是「局域网」语义：界面展示的访问地址与 `requestRejection` 的局域网
 * 放行判定都用它，因此**不含**回环地址。网关要监听的地址见
 * {@link getGatewayBindHosts}。
 */
export function getLocalLanAddresses() {
  try {
    return Object.values(networkInterfaces())
      .flat()
      .filter((iface) => iface !== undefined && iface.family === 'IPv4' && !iface.internal)
      .map((iface) => iface.address)
      .filter((address) => typeof address === 'string'
        && !isLoopbackHost(address)
        && !address.startsWith(LINK_LOCAL_PREFIX))
  } catch {
    return []
  }
}

/** 网关始终额外监听的回环地址。 */
export const LOOPBACK_BIND_HOST = '127.0.0.1'

/**
 * 局域网网关要监听的地址：每一块网卡的 IPv4 加上回环地址。
 *
 * 回环也要监听，`http://127.0.0.1:<lanGatewayPort>` 才能走同一个入口（例如本机
 * 浏览器、端口转发或 SSH 隧道只转发回环端口时）。回环放最后，且不与局域网地址
 * 重复。链路上没有可用网卡时仍会返回回环地址，网关照常可用。
 */
export function getGatewayBindHosts() {
  const hosts = getLocalLanAddresses()
  if (!hosts.includes(LOOPBACK_BIND_HOST)) hosts.push(LOOPBACK_BIND_HOST)
  return hosts
}

/**
 * 当前进程是否由 Electron 桌面端宿主托管。
 * 桌面端把 `--host 127.0.0.1` 写死在 IPC 链路里，据此区分「能改绑」与「只能走局域网代理」。
 */
export function isDesktopHostedProfile(ctx) {
  try {
    const profile = ctx.get('profileContext')
    if (profile?.name === 'desktop') return true
    const entry = ctx.fiber?.entry?.options
    if (typeof entry?.name === 'string' && entry.name.includes('desktop-host')) return true
  } catch {}
  if (process.env.DSH_DESKTOP_NODE_EXECUTABLE !== undefined) return true
  // 桌面端宿主以 `dsh-desktop-host/lib/index.js` 作为入口启动子进程，
  // 该路径同时出现在 execArgv 与 argv 里，profile 换名也照样命中。
  const argv = [...process.execArgv, ...process.argv].join(' ')
  return /dsh-desktop-host/.test(argv)
}

/**
 * 检测当前宿主机监听端口与网络绑定信息。
 * 兼容 desktop 与 web 两种 profile 环境。
 */
export function getServerNetworkInfo(ctx) {
  /* 状态查询来自只 inject 了 connection 的子上下文，那里读 ctx.webServer 会拿到
     undefined；用 ctx.get 读同一份共享服务，局域网反代的状态才看得到。 */
  const webServer = ctx.webServer ?? ctx.get?.('webServer')
  const connection = ctx.connection ?? ctx.get?.('connection')
  const port = Number(webServer?.port || (typeof webServer?.server?.address === 'function' ? webServer.server.address()?.port : undefined)) || undefined
  const host = webServer?.host || '127.0.0.1'
  // 宿主只允许绑定具体 IP，因此「已开放局域网」等价于绑定了一块非回环网卡。
  const isAllInterfaces = !isLoopbackHost(host)
  const lanIps = getLocalLanAddresses()
  const trustedHosts = Array.isArray(connection?.trustedHosts) ? [...connection.trustedHosts] : []
  // 桌面端无法改绑：宿主用写死的 127.0.0.1 打开界面，改绑会让整个应用起不来。
  const bindLocked = isDesktopHostedProfile(ctx)
  // 宿主绑回环时，局域网入口由插件自己的反代端口提供。
  const lanGatewayActive = lanGatewayRuntime.active === true
  // 没起来的监听地址与原因（端口占用等），供设置页提示，空数组表示全部正常。
  const lanGatewayFailures = Array.isArray(lanGatewayRuntime.failures) ? [...lanGatewayRuntime.failures] : []

  return {
    port,
    host,
    isAllInterfaces,
    lanIps,
    trustedHosts,
    bindLocked,
    lanGatewayActive,
    lanGatewayFailures,
  }
}

/**
 * `DSH_LAN_GATEWAY=0` 关闭局域网反代，桌面端和 web profile 都生效。
 *
 * 容器里的 DSH 只能绑回环，这条反代会改到每一块非回环网卡，并用进程 launch token
 * 给转发请求补上已登录会话。容器网卡属于 Docker 网络，未发布的端口对其它容器仍可达，
 * 所以镜像默认带上这个开关。不设置或设成其它值时保持原来的行为。
 */
export function isLanGatewayDisabled(env = process.env) {
  return env?.DSH_LAN_GATEWAY === '0'
}

/**
 * 是否需要起局域网反代：宿主只监听回环时（桌面端固定如此，web profile 也可以这么配），
 * 局域网入口只能由插件自己的端口提供。
 */
export function shouldStartLanGateway(ctx) {
  if (isLanGatewayDisabled()) return false
  if (isDesktopHostedProfile(ctx)) return true
  const webServer = ctx.webServer ?? ctx.get?.('webServer')
  return isLoopbackHost(String(webServer?.host ?? ''))
}

async function status(ctx, options, token) {
  const expected = await remoteControlSecret(ctx, options)
  const network = getServerNetworkInfo(ctx)
  const current = options()
  return {
    enabled: current.enabled,
    secretConfigured: Boolean(expected),
    authenticated: current.enabled && matchesRemoteControlSecret(expected, token),
    port: network.port,
    host: network.host,
    isAllInterfaces: network.isAllInterfaces,
    lanIps: network.lanIps,
    trustedHosts: network.trustedHosts,
    bindLocked: network.bindLocked,
    lanGatewayActive: network.lanGatewayActive,
    lanGatewayFailures: network.lanGatewayFailures,
    lanGatewayPort: current.lanGatewayPort,
  }
}

export async function handleConfigRpc(ctx, options, method, payload) {
  const keys = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? Reflect.ownKeys(payload)
    : null
  if (keys === null) return errorResult('Remote Control configuration requests must carry an object')
  try {
    if (method === 'status') {
      if (keys.length !== 0) return errorResult('Remote Control status requests must carry an empty object')
      const value = await status(ctx, options, '')
      return {
        ok: true,
        value: {
          enabled: value.enabled,
          secretConfigured: value.secretConfigured,
          port: value.port,
          host: value.host,
          isAllInterfaces: value.isAllInterfaces,
          lanIps: value.lanIps,
          trustedHosts: value.trustedHosts,
          bindLocked: value.bindLocked,
          lanGatewayActive: value.lanGatewayActive,
          lanGatewayFailures: value.lanGatewayFailures,
          lanGatewayPort: value.lanGatewayPort,
        },
      }
    }
    if (method === 'setEnabled') {
      if (keys.length !== 1 || !Object.hasOwn(payload, 'enabled') || typeof payload.enabled !== 'boolean') {
        return errorResult('Remote Control setEnabled requests must carry exactly one boolean enabled field')
      }
      await ctx.settings.mutate(settingsNamespace(ctx, NS), [{ op: 'set', path: ['enabled'], value: payload.enabled }])
      const value = await status(ctx, options, '')
      return {
        ok: true,
        value: {
          enabled: value.enabled,
          secretConfigured: value.secretConfigured,
          port: value.port,
          host: value.host,
          isAllInterfaces: value.isAllInterfaces,
          lanIps: value.lanIps,
          trustedHosts: value.trustedHosts,
          bindLocked: value.bindLocked,
          lanGatewayActive: value.lanGatewayActive,
          lanGatewayFailures: value.lanGatewayFailures,
          lanGatewayPort: value.lanGatewayPort,
        },
      }
    }
    if (method === 'setSecret') {
      if (keys.length !== 1 || !Object.hasOwn(payload, 'secret') || typeof payload.secret !== 'string') {
        return errorResult('Remote Control setSecret requests must carry exactly one string secret field')
      }
      const secret = payload.secret.trim()
      if (secret) await ctx.credentials.set(REMOTE_CONTROL_SECRET_REF, secret)
      else await ctx.credentials.unset(REMOTE_CONTROL_SECRET_REF)
      const value = await status(ctx, options, '')
      return {
        ok: true,
        value: {
          enabled: value.enabled,
          secretConfigured: value.secretConfigured,
          port: value.port,
          host: value.host,
          isAllInterfaces: value.isAllInterfaces,
          lanIps: value.lanIps,
          trustedHosts: value.trustedHosts,
          bindLocked: value.bindLocked,
          lanGatewayActive: value.lanGatewayActive,
          lanGatewayFailures: value.lanGatewayFailures,
          lanGatewayPort: value.lanGatewayPort,
        },
      }
    }
    if (method === 'setBindHost') {
      /* host 可选：桌面端只允许改 port，此时 payload 只带 port。 */
      const fields = new Set(keys.map((key) => String(key)))
      const hasHost = fields.has('host')
      const hasPort = fields.has('port')
      if (fields.size === 0 || fields.size > 2 || fields.size !== (hasHost ? 1 : 0) + (hasPort ? 1 : 0)) {
        return errorResult('Remote Control setBindHost requests carry exactly one host or port field')
      }
      if (hasHost && typeof payload.host !== 'string') {
        return errorResult('Remote Control setBindHost host must be a string')
      }
      if (hasPort && !Number.isInteger(payload.port)) {
        return errorResult('Remote Control setBindHost port must be an integer')
      }
      await setServerBindHost(ctx, hasHost ? payload.host : undefined, hasPort ? payload.port : undefined)
      const value = await status(ctx, options, '')
      return {
        ok: true,
        value: {
          enabled: value.enabled,
          secretConfigured: value.secretConfigured,
          port: value.port,
          host: value.host,
          isAllInterfaces: value.isAllInterfaces,
          lanIps: value.lanIps,
          trustedHosts: value.trustedHosts,
          bindLocked: value.bindLocked,
          lanGatewayActive: value.lanGatewayActive,
          lanGatewayFailures: value.lanGatewayFailures,
          lanGatewayPort: value.lanGatewayPort,
        },
      }
    }
    if (method === 'setLanGatewayPort') {
      if (keys.length !== 1 || !Object.hasOwn(payload, 'port') || !Number.isInteger(payload.port)) {
        return errorResult('Remote Control setLanGatewayPort requests carry exactly one integer port field')
      }
      await setLanGatewayPort(ctx, payload.port)
      const value = await status(ctx, options, '')
      return {
        ok: true,
        value: {
          enabled: value.enabled,
          secretConfigured: value.secretConfigured,
          port: value.port,
          host: value.host,
          isAllInterfaces: value.isAllInterfaces,
          lanIps: value.lanIps,
          trustedHosts: value.trustedHosts,
          bindLocked: value.bindLocked,
          lanGatewayActive: value.lanGatewayActive,
          lanGatewayFailures: value.lanGatewayFailures,
          lanGatewayPort: value.lanGatewayPort,
        },
      }
    }
    return errorResult('Unknown Remote Control configuration method: ' + method)
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : String(error), 'internal')
  }
}

export async function handleRemoteControlRpc(ctx, options, method, payload, signal) {
  const keys = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? Reflect.ownKeys(payload)
    : null
  if (keys === null || !Object.hasOwn(payload, 'token')) return errorResult('远程控制认证失败')
  try {
    const state = await status(ctx, options, payload.token)
    if (method === 'status') {
      if (keys.length !== 1) return errorResult('Remote Control status requests must carry exactly one token field')
      return { ok: true, value: state }
    }
    if (!state.authenticated) return errorResult('远程控制认证失败')
    if (method !== 'call' || keys.length !== 3 || !Object.hasOwn(payload, 'method') || !Object.hasOwn(payload, 'payload')) {
      return errorResult('Remote Control requests must be status or a token-authenticated call')
    }
    if (typeof payload.method !== 'string'
      || (!Object.hasOwn(METHODS, payload.method) && !Object.hasOwn(LOCAL_METHODS, payload.method))) {
      return errorResult('Remote Control method is not allowed: ' + String(payload.method))
    }
    // 目录浏览不经过宿主 apiProxy：宿主的 directory-picker 后端由它在 boot 时
    // 一次性选定，桌面端会落到「在宿主屏幕弹系统对话框」，远程浏览器用不了。
    // `directoryBrowseResponse` 与 METHODS 的处理器同形（`{rpcId, result}`），
    // 所以这里和下面一样只把 `result` 交回调用方。
    if (Object.hasOwn(LOCAL_METHODS, payload.method)) {
      const response = await LOCAL_METHODS[payload.method](
        ctx,
        { rpcId: randomUUID(), payload: payload.payload },
        signal,
      )
      return response.result
    }
    const api = ctx.get('apiProxy')
    if (api === undefined) return errorResult('Remote Control API is unavailable')
    const response = await METHODS[payload.method](api, { rpcId: randomUUID(), payload: payload.payload }, signal)
    return response.result
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : String(error), 'internal')
  }
}

function sessionFailure(status, code, message, headers) {
  const result = { status, body: JSON.stringify({ ok: false, error: { code, message, details: {} } }) }
  if (headers !== undefined) result.headers = headers
  return result
}

/** Success body of a session handshake: whether this call minted a new session. */
function sessionOpened(minted) {
  return JSON.stringify({ ok: true, minted })
}

/** The single `token` field a session handshake carries; undefined for any other shape. */
function sessionToken(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined
  if (Reflect.ownKeys(body).length !== 1 || !Object.hasOwn(body, 'token')) return undefined
  return typeof body.token === 'string' ? body.token : undefined
}

/** Read one bounded JSON handshake body; undefined when absent, oversized, or not JSON. */
async function readSessionBody(request) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of request) {
      size += chunk.length
      if (size > SESSION_BODY_MAX_BYTES) return undefined
      chunks.push(chunk)
    }
  } catch {
    return undefined
  }
  if (size === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/** The `dsh-auth-*` browser-session cookie this request carried, when it sent one. */
function sentSessionCookieName(request) {
  const raw = request?.headers?.cookie
  if (typeof raw !== 'string') return undefined
  for (const segment of raw.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1) continue
    const cookie = segment.slice(0, at).trim()
    if (cookie.startsWith('dsh-auth-')) return cookie
  }
  return undefined
}

/**
 * Timeout for the local, loopback-only launch-token exchange.
 *
 * Signing a fresh browser login persists it through the Host's credential
 * ledger, which can be slow on disks with queued writes or a ledger that has
 * accumulated many prior logins. Timing out at five seconds used to make the
 * gateway discard the response while the exchange still created a login;
 * repeating that on every resource amplified both latency and ledger growth.
 * Keep this above realistic disk stalls, and reuse the resulting Cookie at the
 * gateway so a slow write is paid once instead of once per request.
 */
const SESSION_EXCHANGE_TIMEOUT_MS = 30_000

/**
 * Legacy (DSH <= 0.2.x) exchange: the Host exposed the launch token and the
 * index authorizer directly on `connection`. Kept so one bundle serves both
 * generations of the Host without a version check.
 */
function legacyCaptureSessionCookie(connection, request) {
  const launchToken = connection?.browserAuth?.launchToken
  if (typeof launchToken !== 'string' || launchToken.length === 0) return undefined
  const authorize = connection?.authorizeIndex
  if (typeof authorize !== 'function') return undefined
  const exchange = new URL('/', 'http://dsh.invalid')
  exchange.searchParams.set('token', launchToken)
  let captured
  const capture = {
    writeHead(status, headers) { captured = { status, headers: headers ?? {} } },
    end() {},
  }
  const handled = authorize.call(connection, {
    method: 'GET',
    url: exchange.pathname + exchange.search,
    headers: request?.headers ?? {},
  }, capture)
  if (handled === true) return ''
  if (captured?.status !== 303) return undefined
  const cookie = captured.headers['set-cookie']
  return typeof cookie === 'string' && cookie.length > 0 ? cookie : ''
}

/**
 * Pick the freshly minted cookie from an official token exchange. The exchange
 * also expires stale authorities' cookies, so the response may carry several
 * `Set-Cookie` values; only the non-expiring `dsh-auth-*` one is the session for
 * the authority this caller asked for.
 */
function mintedSessionCookie(setCookie) {
  const values = Array.isArray(setCookie) ? setCookie : typeof setCookie === 'string' ? [setCookie] : []
  return values.find((value) => value.startsWith('dsh-auth-') && !/;\s*max-age=0(?:;|$)/i.test(value))
}

/**
 * Run the official launch-token exchange over the Host's own loopback listener.
 * The authority comes from the caller's `Host` header, so the cookie Connection
 * signs is bound to the browser origin that will actually use it. Nothing here
 * re-implements the cookie format: the Host mints it and we relay its header.
 */
function exchangeSessionCookie(origin, token, authority) {
  return new Promise((resolve) => {
    let url
    try { url = new URL('/', origin) } catch { resolve(undefined); return }
    url.searchParams.set('token', token)
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
    let outgoing
    try {
      outgoing = transport(url, {
        method: 'GET',
        headers: { host: authority },
        timeout: SESSION_EXCHANGE_TIMEOUT_MS,
      }, (incoming) => {
        const cookie = mintedSessionCookie(incoming.headers['set-cookie'])
        incoming.resume()
        finish(incoming.statusCode === 303 ? cookie : undefined)
      })
    } catch {
      finish(undefined)
      return
    }
    outgoing.on('timeout', () => { outgoing.destroy(); finish(undefined) })
    outgoing.on('error', () => finish(undefined))
    outgoing.end()
  })
}

/**
 * Capture the browser-session cookie Connection would set for the caller's
 * authority.
 *
 * DSH 0.3 moved token authentication into its own plugin: `connection` no
 * longer exposes `browserAuth` or `authorizeIndex`. The supported seam is the
 * `webserver/entry-url` event, whose entries carry the process launch token,
 * plus a real `GET /?token=…` against the Host's own listener. The old direct
 * exchange is kept for hosts that still expose it.
 *
 * @param ctx - Host plugin context (`connection` + `webServer` + event bus), or
 * a legacy `connection` service for the old direct-exchange path.
 * @param request - caller request carrying the target `host` header.
 * @returns the `Set-Cookie` value, `''` when the caller already holds a
 * session, or undefined when this build cannot mint one.
 */
export async function captureSessionCookie(ctx, request) {
  // A Cordis context is a proxy: reading an uninjected service throws, so
  // identify it by its service methods before touching any service field.
  const isContext = typeof ctx?.get === 'function' || typeof ctx?.emit === 'function'
  let connection = ctx
  if (isContext) {
    connection = ctx.connection ?? ctx.get('connection')
    if (typeof connection?.browserAuth?.launchToken === 'string'
        && connection.browserAuth.launchToken.length > 0
        && typeof connection.authorizeIndex === 'function') {
      return legacyCaptureSessionCookie(connection, request)
    }
  } else if (connection?.browserAuth !== undefined || typeof connection?.authorizeIndex === 'function') {
    return legacyCaptureSessionCookie(connection, request)
  }

  const webServer = ctx?.webServer ?? ctx?.get?.('webServer')
  if (typeof ctx?.emit !== 'function' || typeof webServer?.getOrigin !== 'function') return undefined
  let origin
  try { origin = webServer.getOrigin() } catch { return undefined }

  const entries = []
  try { ctx.emit('webserver/entry-url', origin, entries) } catch { return undefined }
  let token
  for (const entry of entries) {
    try {
      const candidate = new URL(entry?.url).searchParams.get('token')
      if (candidate) { token = candidate; break }
    } catch { /* an unrelated entry is not an authentication URL */ }
  }
  if (!token) return undefined
  const authority = requestHeader(request, 'host')
  if (!authority) return undefined
  return exchangeSessionCookie(origin, token, authority)
}

/**
 * Resolve one session handshake: mint the official browser session for a caller
 * that proved the shared secret, or drop the session it minted earlier.
 *
 * Remote pages authenticate through the plugin gate, but every `/api` request
 * (including the `remote.mux` stream that drives `connection.state`) stays
 * fenced by Connection's process-token cookie. Without this exchange a remote
 * browser unlocks the gate and then sits in `connecting` forever.
 * @param ctx - context carrying `connection` (and `credentials`).
 * @param options - resolved plugin options.
 * @param request - Node request facts (`method`, `headers`).
 * @param body - parsed JSON handshake body.
 * @returns status, optional headers and optional JSON body for the route.
 */
function connectionRejection(connection, request) {
  if (typeof connection?.requestRejection === 'function') return connection.requestRejection(request)
  if (typeof connection?.admit === 'function') {
    const result = connection.admit(request)
    return result !== null && typeof result === 'object' && 'rejection' in result ? result.rejection : undefined
  }
  return undefined
}

function hasBrowserSession(connection, request) {
  if (typeof connection?.browserAuth?.isAuthenticated === 'function') return connection.browserAuth.isAuthenticated(request)
  /* DSH 0.3 admits the session route through this plugin's own hook, so
     `connection.admit` can no longer tell whether the browser holds a session.
     The caller inspects its Cookie header instead and still receives a fresh
     Cookie from the official exchange. */
  return false
}

export async function handleSessionRequest(ctx, options, request, body) {
  const connection = ctx.connection
  const method = request?.method
  if (method !== 'POST' && method !== 'DELETE') {
    return sessionFailure(405, 'method-not-allowed', 'Remote Control session requests must be POST or DELETE', {
      allow: 'POST, DELETE',
    })
  }
  // 403 (cross-site or untrusted authority) stays Connection's call: a host we
  // do not serve must not learn whether the presented secret matches.
  if (connectionRejection(connection, request) === 403) {
    return sessionFailure(403, 'forbidden', 'Remote Control session requests require a trusted host')
  }
  if (options().enabled !== true) return sessionFailure(403, 'forbidden', '远程控制未在宿主机启用')
  const expected = await remoteControlSecret(ctx, options)
  if (!matchesRemoteControlSecret(expected, sessionToken(body))) {
    return sessionFailure(401, 'unauthorized', '远程控制认证失败')
  }
  if (method === 'DELETE') {
    const name = sentSessionCookieName(request)
    if (name === undefined) return { status: 204 }
    return {
      status: 204,
      headers: {
        'set-cookie': `${name}=; Path=/; Max-Age=0; Expires=${new Date(0).toUTCString()}; HttpOnly; SameSite=Strict`,
      },
    }
  }
  if (hasBrowserSession(connection, request)) {
    return { status: 200, body: sessionOpened(false) }
  }
  const carriedCookie = sentSessionCookieName(request) !== undefined
  const cookie = await captureSessionCookie(ctx, request)
  if (cookie === undefined) {
    return sessionFailure(503, 'unavailable', 'Host 无法签发浏览器会话，请改用 dsh web 打印的带 token 链接访问')
  }
  if (cookie === '') return { status: 200, body: sessionOpened(false) }
  /* The exchange always returns a Cookie so an expired one gets replaced. A
     browser that already carried one must see `minted: false`, otherwise the
     client's one-time reload becomes an infinite refresh loop. */
  const minted = typeof connection?.browserAuth?.isAuthenticated === 'function' ? true : !carriedCookie
  return { status: 200, headers: { 'set-cookie': cookie }, body: sessionOpened(minted) }
}

/** Own one session handshake HTTP exchange on the browser carrier. */
export async function serveSessionRoute(ctx, options, request, response) {
  const body = await readSessionBody(request)
  const result = await handleSessionRequest(ctx, options, request, body)
  const headers = { 'cache-control': 'no-store', ...result.headers }
  if (result.body === undefined) {
    response.writeHead(result.status, headers)
    response.end()
    return
  }
  response.writeHead(result.status, { ...headers, 'content-type': 'application/json; charset=utf-8' })
  response.end(result.body)
}

function requestHeader(request, name) {
  const headers = request?.headers
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? value : undefined
  }
  const value = headers[name.toLowerCase()] ?? headers[name]
  return typeof value === 'string' ? value : undefined
}

/** Whether one Host header names the local loopback authority. */
export function isLoopbackHostHeader(host) {
  if (typeof host !== 'string' || host.length === 0) return false
  let hostname
  try {
    hostname = new URL('http://' + host).hostname
  } catch {
    return false
  }
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function requestPathname(request) {
  try {
    return new URL(request?.url ?? '/', 'http://dsh.invalid').pathname
  } catch {
    return '/'
  }
}

/** Remote-control RPC prefixes that authenticate via payload token, not the browser cookie. */
export function isRemoteControlRpcPath(pathname) {
  if (typeof pathname !== 'string' || pathname.length === 0) return false
  /* The session handshake is an HTTP route, not an RPC method. It validates
     the shared secret itself, but must still pass through the Host's normal
     admission first so an untrusted authority cannot mint a browser cookie. */
  if (pathname === REMOTE_CONTROL_SESSION_PATH || pathname.startsWith(REMOTE_CONTROL_SESSION_PATH + '/')) return false
  for (const channel of [REMOTE_CONTROL_RPC_CHANNEL, ...REMOTE_CONTROL_RPC_ALIASES]) {
    if (pathname === channel || pathname.startsWith(channel + '/')) return true
  }
  return false
}

/**
 * Whether a 401 from Connection's browser-session gate may be skipped.
 * Only the remote-control channels qualify, and only while remote access is enabled.
 */
export function shouldBypassBrowserAuthRejection(request, enabled) {
  return enabled === true && isRemoteControlRpcPath(requestPathname(request))
}

/**
 * Serve index.html without a 303 token exchange so the Unlock Screen can load.
 * Native `/?token=` handling is left untouched; disabled installs keep the stock 401.
 *
 * Only non-loopback hosts qualify: a loopback browser gets no lock screen, so
 * serving it the SPA would leave a workspace that can never reach `/api`. The
 * stock 401 points that caller at the `?token=` URL `dsh web` prints instead.
 */
export function shouldServeUnauthenticatedIndex(request, enabled, isAuthenticated) {
  if (enabled !== true || isAuthenticated === true) return false
  const method = request?.method
  if (method !== 'GET' && method !== 'HEAD') return false
  let url
  try {
    url = new URL(request?.url ?? '/', 'http://dsh.invalid')
  } catch {
    return false
  }
  if (url.searchParams.has('token')) return false
  if (url.pathname !== '/' && url.pathname !== '/index.html') return false
  // 局域网网关会把 Host 折成回环，原始 authority 记在标记头里。
  if (isLanGatewayRequest(request)) return true
  return !isLoopbackHostHeader(requestHeader(request, 'host'))
}

/** 请求是否来自本插件的局域网网关（Host 已被折成回环）。 */
export function isLanGatewayRequest(request) {
  const origin = requestHeader(request, LAN_ORIGIN_HEADER)
  return typeof origin === 'string' && origin.length > 0
}

export function apply(ctx, config) {
  let current = () => unwrapConfig(config ?? {})
  const options = () => resolveOptions(current())
  const scope = openSettingsScope(ctx, NS, Config, config)
  current = () => unwrapConfig(scope.get())

  /* DSH 0.3 moved credential verification into the nested Cordis service
     `connection.authentication`. HostConnectionService.admit() reads that
     service through its traced `this`; calling it from our outer scope, which
     only injected `connection`, throws "cannot get property
     connection.authentication without inject" before the session response can
     be written. Install everything in a child scope that declares the nested
     service too. 0.2.x has no such service, so it keeps the outer scope and
     its legacy hooks. */
  let nestedAuthentication = false
  try {
    nestedAuthentication = typeof ctx.get === 'function' && ctx.get('connection.authentication') !== undefined
  } catch { /* a host that refuses the lookup is an older host */ }
  const install = (installCtx) => installRemoteControl(installCtx, options)
  if (nestedAuthentication) {
    ctx.inject(['connection', 'webServer', 'connection.authentication'], install)
  } else {
    install(ctx)
  }
}

function installRemoteControl(ctx, options) {
  ctx.inject(['webServer'], (webServerCtx) => {
    const polyfillScript = `<script>(function(){if(typeof globalThis!=="undefined"){const c=globalThis.crypto||(globalThis.crypto={});if(typeof c.randomUUID!=="function"){c.randomUUID=function(){if(typeof c.getRandomValues==="function"){return([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g,function(d){return(d^c.getRandomValues(new Uint8Array(1))[0]&15>>d/4).toString(16);});}return"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,function(p){const r=Math.random()*16|0;return(p==="x"?r:r&3|8).toString(16);});};}}})();</script>`
    webServerCtx.webServer.tapIndex(html => html.replace('<head>', '<head>' + polyfillScript))
  })

  ctx.inject(['connection', 'webServer'], (sessionCtx) => {
    sessionCtx.effect(() => sessionCtx.webServer.register({
      kind: 'exact',
      path: REMOTE_CONTROL_SESSION_PATH,
      /* The handshake authenticates with the shared secret inside its handler.
         Leaving the route at the default `required` auth makes the Host refuse
         remote callers before that check can run. */
      auth: 'anonymous',
      handler: (request, response) => serveSessionRoute(sessionCtx, options, request, response),
    }), 'remote-control: browser session handshake')
  })

  /* 宿主只绑回环时（桌面端固定如此，web profile 也可以这么配），
     在局域网网卡上另起反向代理端口，把请求转发到 127.0.0.1:<宿主端口>。 */
  ctx.inject(['connection', 'webServer'], (gatewayCtx) => {
    gatewayCtx.effect(() => {
      if (!shouldStartLanGateway(gatewayCtx)) return
      /* 逐块网卡都要监听（含回环）：只绑系统枚举到的第一个地址会让真实局域网 IP
         打不开，见 startLanGateways 的说明。 */
      const lanIps = getGatewayBindHosts()
      const targetPort = Number(gatewayCtx.webServer?.port) || undefined
      if (lanIps.length === 0 || !targetPort) return
      const gatewayPort = normalizeBindPort(options().lanGatewayPort ?? DEFAULT_LAN_GATEWAY_PORT)
      let handle
      let disposed = false
      const stop = async () => {
        disposed = true
        lanGatewayRuntime = { hosts: [], port: undefined, active: false, failures: [] }
        const current = handle
        handle = undefined
        await current?.close()
      }
      /* 浏览器自带的 Cookie 绑定局域网 authority，折过 Host 后对不上；
         网关用宿主的 launch token 现签一份绑定 127.0.0.1 的会话。 */
      const mintCookie = async () => {
        const cookie = await captureSessionCookie(gatewayCtx, {
          headers: { host: `127.0.0.1:${targetPort}` },
        })
        return typeof cookie === 'string' && cookie.length > 0 ? cookie : undefined
      }
      startLanGateways({ bindHosts: lanIps, port: gatewayPort, targetPort, mintCookie }).then((started) => {
        if (disposed) { void started.close(); return }
        handle = started
        lanGatewayRuntime = {
          hosts: started.addresses,
          port: gatewayPort,
          active: true,
          /* 冲突信息留在状态里，设置页能直接告诉用户哪个地址没起来、为什么。 */
          failures: started.failures.map((failure) => ({ bindHost: failure.bindHost, message: failure.message })),
        }
        gatewayCtx.logger?.info?.('remote-control: LAN gateway on %s:%s', started.addresses.join(', '), gatewayPort)
        for (const failure of started.failures) {
          gatewayCtx.logger?.warn?.('remote-control: %s', failure.message)
        }
      }, (error) => {
        lanGatewayRuntime = {
          hosts: [],
          port: gatewayPort,
          active: false,
          failures: lanIps.map((bindHost) => ({ bindHost, message: describeBindFailure(bindHost, gatewayPort, error) })),
        }
        gatewayCtx.logger?.warn?.('remote-control: LAN gateway failed on %s:%s: %s', lanIps.join(', '), gatewayPort, error?.message ?? error)
      })
      return stop
    }, 'remote-control: LAN gateway')
  })

  ctx.inject(['connection'], (connectionCtx) => {
    const connection = connectionCtx.connection
    const legacyAuthorizer = Boolean(connection?.browserAuth && typeof connection.authorizeIndex === 'function')
    if (legacyAuthorizer) {
      const origAuthorizeIndex = connection.authorizeIndex.bind(connection)
      connection.authorizeIndex = function (request, response) {
        const enabled = options().enabled
        const authenticated = connection.browserAuth.isAuthenticated(request)
        if (shouldServeUnauthenticatedIndex(request, enabled, authenticated)) return true
        return origAuthorizeIndex(request, response)
      }
    }

    /* DSH 0.3 moved index admission and the Host fence into connection.admit.
       Install this hook for every generation: it is the only seam that lets
       the remote Unlock Screen load before a browser session exists. */
    if (connection && typeof connection.admit === 'function') {
      const origAdmit = connection.admit.bind(connection)
      connection.admit = function (request) {
        const enabled = options().enabled
        const probed = origAdmit(request)
        const authenticated = probed !== null && typeof probed === 'object' && 'peer' in probed
        if (shouldServeUnauthenticatedIndex(request, enabled, authenticated)) {
          return { peer: connection.browserPeer }
        }
        let res = probed
        if (res !== null && typeof res === 'object' && 'rejection' in res) {
          if (res.rejection === 401 && shouldBypassBrowserAuthRejection(request, enabled)) {
            return { peer: connection.browserPeer }
          }
          if (res.rejection === 403 && enabled) {
            const hostHeader = requestHeader(request, 'host')
            const lanOrigin = requestHeader(request, LAN_ORIGIN_HEADER)
            if (hostHeader) {
              const lanIps = getLocalLanAddresses()
              const isLocalLan = lanIps.some((ip) => hostHeader === ip || hostHeader.startsWith(ip + ':'))
                // 网关请求的 Host 已被折成回环，原始 authority 在标记头里
                || (typeof lanOrigin === 'string' && lanIps.some((ip) => lanOrigin === ip || lanOrigin.startsWith(ip + ':')))
              // Downgrade to 401 so the gate and session handshake can run;
              // the shared secret is still checked by the route itself.
              if (isLocalLan) return { rejection: 401 }
            }
          }
        }
        return res
      }
    }

    if (legacyAuthorizer && typeof connection.requestRejection === 'function') {
        const origRequestRejection = connection.requestRejection.bind(connection)
        connection.requestRejection = function (request) {
          // 当远程控制启用时，如果 Host 未显式配置当前局域网 IP 到 trustedHosts，
          // 在校验合法局域网来源时自动放行 403 围栏，确保桌面端局域网设备也能正常握手与认证
          let res = origRequestRejection(request)
          if (res === 403 && options().enabled) {
            const hostHeader = requestHeader(request, 'host')
            const lanOrigin = requestHeader(request, LAN_ORIGIN_HEADER)
            if (hostHeader) {
              const lanIps = getLocalLanAddresses()
              const isLocalLan = lanIps.some((ip) => hostHeader === ip || hostHeader.startsWith(ip + ':'))
                // 网关请求的 Host 已被折成回环，原始 authority 在标记头里
                || (typeof lanOrigin === 'string' && lanIps.some((ip) => lanOrigin === ip || lanOrigin.startsWith(ip + ':')))
              if (isLocalLan) {
                res = connection.browserAuth.isAuthenticated(request) ? undefined : 401
              }
            }
          }
          if (res === 401 && shouldBypassBrowserAuthRejection(request, options().enabled)) return undefined
          return res
        }
    }

    connectionCtx.connection.rpc.handle(
      CONFIG_RPC_CHANNEL,
      (method, payload) => handleConfigRpc(connectionCtx, options, method, payload),
      { authority: 'loopback' },
    )
    for (const channel of [REMOTE_CONTROL_RPC_CHANNEL, ...REMOTE_CONTROL_RPC_ALIASES]) {
      connectionCtx.connection.rpc.handle(
        channel,
        (method, payload, signal) => handleRemoteControlRpc(connectionCtx, options, method, payload, signal),
        { authority: 'trusted-host' },
      )
    }
  })
}

export const internals = {
  matchesRemoteControlSecret,
  remoteControlSecret,
  getLocalLanAddresses,
  getGatewayBindHosts,
  findPortConflicts,
  LOOPBACK_BIND_HOST,
  pickLanBindHost,
  normalizeBindHost,
  isLoopbackHost,
  isDesktopHostedProfile,
  isLanGatewayDisabled,
  shouldStartLanGateway,
  getServerNetworkInfo,
  lanGatewayRuntime: () => lanGatewayRuntime,
  resolveProfilePatchPath,
  updateWebserverHostInPatch,
  setServerBindHost,
  setLanGatewayPort,
  normalizeBindPort,
  DEFAULT_SERVER_PORT,
  handleConfigRpc,
  handleRemoteControlRpc,
  LOCAL_METHODS,
  DIRECTORY_BROWSE_WIRE_CODES,
  captureSessionCookie,
  handleSessionRequest,
  serveSessionRoute,
  isRemoteControlRpcPath,
  isLoopbackHostHeader,
  shouldBypassBrowserAuthRejection,
  isLanGatewayRequest,
  shouldServeUnauthenticatedIndex,
}

# dsh-remote-control

DeepSeek Harness（DSH）的独立远程访问门禁与特权 RPC 桥接插件。它不提供模型、OAuth
或业务功能，只负责在非本机 Web Host 上锁定工作区，并在共享密钥认证后代理一组固定的
DSH 特权 API。

## 功能

- 远程浏览器先显示全屏 **Unlock Screen**，认证前不挂载工作区根界面。
- 仅在 `enabled: true` 时改写 Host 鉴权：未认证且未带 `?token=` 的**非回环**根路径直接返回 index.html，让锁屏能加载，避免旧版静默注入 launch token 造成的 `ERR_TOO_MANY_REDIRECTS`。回环浏览器没有锁屏，继续收到官方 401（提示改用 `dsh web` 打印的 `?token=` 链接），不会拿到永远连不上的空壳界面。
- **解锁后由 Host 补齐官方浏览器会话**（`POST /dsh-remote-control/session`）：密钥校验通过后，插件完成一次原生 launch-token 交换，把 Connection 自己签发的会话 Cookie 回填给浏览器。官方 `/api/*`（包括驱动 `connection.state` 的 `remote.mux` 事件流）随后即可正常工作，远程页面不再停留在「自动重连中」。DSH 0.3 起 token 交换经公开的 `webserver/entry-url` 事件取 token，再由宿主自己的回环监听器签发；0.2.x 仍走 `connection` 上的旧接口。
- 浏览器 Cookie 门禁只对 `/dsh-remote-control` 及其兼容别名放行 401；官方 `/api/*` 与配置通道仍要求会话 Cookie。403（跨站 / 未信任 Host）始终拒绝，且在密钥比较之前判定。
- 关闭远程访问（默认）时不改写宿主鉴权，也不签发任何会话。DSH 0.3 的放行点在 `connection.admit`：仅在启用后为锁屏根路径、远程控制 RPC 与合法局域网来源让路，官方 `/api/*` 保持要求会话。
- 主 RPC 通道为 `/dsh-remote-control`，保留 `/ai-proxy-remote-control` 兼容别名。
- 密钥使用恒定时间比较；未启用、未配置或密钥错误时拒绝特权调用。
- 浏览器密钥暂存在 `localStorage` 的 `dsh-remote-control.secret`；可随时锁定并清除。
- 自动迁移旧版 `dsh-ai-proxy.remote-control-secret` 浏览器键。
- 官方 `/api/*` 仍走 Connection 的浏览器会话校验；本插件不绕过它，而是按需**签发**会话（见下节）。远程特权调用只经过本插件的固定白名单。
- **桌面版（Desktop Profile）与 Web 版网络体验对齐**：在设置页实时展示服务端监听的真实端口（如桌面端默认 `19387`，Web 默认 `3080`）及所有可用的局域网 IPv4 访问地址；当开启远程控制时，自动将合法局域网来源纳入免 403 围栏，让移动端/其他局域网设备在桌面端也能顺畅访问并输入 Token 解锁。
- `localhost`、`127.0.0.1` 和 IPv6 回环地址不显示锁屏。
- **远程浏览器的「添加工作区」在页面内选目录**：宿主的目录选择后端在 boot 时一次性选定，桌面端
  恒为 `native`，会让远程点击在**宿主机屏幕**上弹系统对话框。插件在远程浏览器上用站内对话框
  接管该交互（详见「远程浏览器的『添加工作区』为什么不弹在宿主机上」），本机与桌面端不受影响。

## 安装

插件自带 `cordis.patch.yml`，安装后会插入 `remote-control` Cordis 行，默认关闭远程访问：

```sh
dsh plugin --profile web add ./dsh-remote-control-0.1.37.tgz
# 桌面端安装：
# dsh plugin --profile desktop add ./dsh-remote-control-0.1.37.tgz
```

### 重启生效

`@deepseek-ai/dsh` 官方 CLI 本身没有 `service` 子命令，执行 `dsh service restart` 会报错。请使用本仓库自带的控制脚本：

- **macOS / Linux**：
  ```bash
  ./scripts/dsh-web.sh restart
  ```
- **Windows**：
  ```powershell
  .\scripts\dsh-web.ps1 restart
  # 或 cmd:
  scripts\dsh-web.cmd restart
  ```

手动安装时：

```sh
cd ~/.dsh/profiles/web
pnpm add /path/to/dsh-remote-control-0.1.14.tgz
```

对应的手动 Cordis 配置为：

```yaml
- insert:
    - id: remote-control
      name: dsh-remote-control
      config:
        enabled: false
```

远程 Web Host 仍需使用 Harness 的信任主机栅栏，例如：

```sh
dsh web --port 3080 --trusted-host dsh.example.com
```

## 配置与启用

在本机浏览器打开 **设置 → 远程控制**：

1. 输入高强度随机密钥；
2. 打开“启用远程访问”；
3. 点击“保存远程控制”；
4. 从远程域名访问，并在 Unlock Screen 输入同一密钥。

Host 按以下顺序读取密钥，命中后停止：

1. DSH 凭据仓中的 `DSH_REMOTE_CONTROL_SECRET`；
2. 进程环境变量 `DSH_REMOTE_CONTROL_SECRET`；
3. `remote-control.secret` 配置项（`secret` role，作为无法使用凭据仓时的回退）。

推荐通过设置页写入 DSH 凭据仓，或在服务环境中设置：

```sh
DSH_REMOTE_CONTROL_SECRET='replace-with-a-long-random-secret'
```

配置字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 是否接受远程认证和特权调用 |
| `secret` | `''` | secret-role 回退密钥；凭据仓和环境变量优先 |
| `lanGatewayPort` | `3081` | 桌面端对外的局域网代理端口；与回环端口相互独立 |

`/dsh-remote-control-config` 是单独的 loopback-only 配置通道。公网通道不能启用远程访问，
也不能替换 Host 密钥。

### 局域网绑定：必须写具体网卡 IP，不能写 0.0.0.0

DSH 0.2.x 的 `webserver` 在启动阶段就会拒绝通配地址，报错
`host "0.0.0.0" is an unspecified (wildcard) address`，**整个 profile 因此起不来**。
所以「开放局域网」不再写 `0.0.0.0`，而是绑定到本机一块具体网卡的 IPv4（设置页按钮上会
直接显示该地址，例如 `开放局域网 (192.168.50.108)`）；切回本机则写 `127.0.0.1`。

如果 `cordis.patch.yml` 里已经留下了 `host: "0.0.0.0"`，在应用能启动之前先手工改成
本机网卡地址或 `127.0.0.1`：

```yaml
- id: webserver
  name: "@deepseek-ai/dsh-host-webserver"
  config:
    host: "192.168.50.108"
    port: 8930
```

`isAllInterfaces` 的含义随之变为「绑定了一块非回环网卡」，`GET /` 与 `/api/*` 的放行规则不变。

### 桌面端：宿主绑定改不了，用局域网网关对外

Electron 桌面端把 `--host 127.0.0.1` 写死在 IPC 链路里：宿主子进程用
`http://127.0.0.1:<port>` 回传 ready，主进程拿这个 URL 去 `fetch` 鉴权。因此桌面端
profile **不能**覆盖 `webserver` 的 host，改了会让整个应用起不来（crash 日志是
`ECONNREFUSED 127.0.0.1:<port>`）。

桌面端要局域网访问，插件会在网卡上另起一个反向代理端口（`lanGatewayPort`，默认
**3081**），转发到宿主的回环端口：

```
http://192.168.50.108:3081  ──►  127.0.0.1:<宿主随机端口>
```

- 插件会为**每一块**非回环网卡的 IPv4 各起一个监听，**并额外监听 `127.0.0.1`**
  （跳过 `169.254.x.x` 链路本地地址），因此设置页里列出的每个地址、以及
  `http://127.0.0.1:<lanGatewayPort>` 都能真正打开。早期版本只绑系统枚举到的第一个地址，
  在装有 VPN/虚拟网卡（EasyTier、Tailscale、Hyper-V 等）的机器上常常绑到虚拟网卡，
  真实局域网 IP 访问时直接 `ERR_CONNECTION_REFUSED`。
- 回环监听便于本机浏览器、端口转发和 SSH 隧道只转发回环端口时复用同一个入口；
  它不会出现在界面的局域网地址列表里。
- 单个网卡监听失败（端口被占用、网卡刚断开）只影响该地址，其余地址照常工作；
  失败原因写进服务日志，并作为 `lanGatewayFailures` 出现在 `status` 与设置页上。
- **端口占用检测**：保存「局域网对外端口」时会先逐个地址探测，已被占用就直接拒绝并
  提示是哪个地址冲突，不会写进配置；启动阶段若仍被抢占（探测与监听之间存在竞态），
  该地址单独失败并在设置页标出，换一个端口即可。
- 在 **设置 → 远程控制 → 局域网对外端口** 修改，回环端口保持随机不动。
- 网关会把 `Host`/`Origin` 折成 `127.0.0.1` 才能过 `connection.admit` 的信任围栏，
  原始 authority 记在 `x-dsh-lan-origin` 头里，插件据此仍能识别「来自局域网」并下发锁屏页。
- 浏览器自带 Cookie 绑定的是局域网 authority，折过 Host 后必然对不上，因此网关用宿主
  launch token 现签一份绑定 `127.0.0.1` 的会话。官方每次全新交换都会持久化一条独立的
  浏览器登录并写到凭据账本，所以网关在所有监听、HTTP 请求与 WebSocket 升级间**共享同一份**
  内存会话：首屏并发只换签一次，后续直接复用；在 Cookie 到期前才刷新一次，刷新失败时
  仍使用尚未过期的旧会话，并对失败做短暂冷却以免重试放大。只有上游明确返回 401 才丢弃
  被拒绝的那份 Cookie。Cookie 不写日志、不落盘，网关关闭后随内存释放。
- WebSocket 升级（`/api/remote.mux`）同样转发；`connection` 与 `upgrade` 头在升级路径
  必须保留，删掉会让页面停在「重新连接中」。
- 环境变量 `DSH_LAN_GATEWAY=0` 会完全不起这个网关（桌面端同样生效）。容器镜像默认
  带上它：网关不看 `enabled`，会在每一块非回环网卡上监听，并用进程 launch token
  换一份已登录会话供所有转发请求复用（首签等待上限 30 秒，避免慢盘上的凭据落盘被误判为失败）。
  容器里那些地址属于 Docker 网络，端口没有发布时
  其它容器仍然连得上。需要重新打开时用 `DSH_LAN_GATEWAY=1` 覆盖。

`lanGatewayPort` 不要设成与回环端口相同，否则代理会抢走宿主端口。

### 会话握手：为什么解锁后必须再补一次 Cookie

`dsh web` 把**所有**浏览器请求（`/`、`/api/*`、`/api/remote.mux` WebSocket）都栅格在
进程 launch token 换来的会话 Cookie 后面。锁屏本身只能证明「持有共享密钥」，它不会、也
不该绕过官方会话：

| 阶段 | 无会话 Cookie 时的结果 |
| --- | --- |
| `GET /`（非回环 + `enabled`） | 插件直通 index.html，锁屏可加载 |
| `POST /dsh-remote-control/status` | 插件放行 401，锁屏据此判断启用/密钥状态 |
| `GET /api/remote.mux`、任意 `/api/*` | **官方 401** —— Connection 的浏览器会话门禁 |

因此旧版本（0.1.10）在远程解锁后，界面能渲染但左下角一直显示「自动重连中」，工作区
永远没有数据。0.1.11 起，锁屏与设置页在密钥校验通过后会调用握手端点补齐会话：

```http
POST /dsh-remote-control/session
content-type: application/json
cookie: <浏览器自身的会话 Cookie，按需携带>

{ "token": "…" }
```

- 签发成功返回 `200 {"ok":true,"minted":true}`，并通过 `Set-Cookie` 下发 Connection 签发的会话
  Cookie（HttpOnly、SameSite=Strict、按 `host:port` 绑定，浏览器脚本读不到）。
- 浏览器已携带 `dsh-auth-*` Cookie 时返回 `200 {"ok":true,"minted":false}`；仍会下发一份
  由官方交换续期的 Cookie，避免旧 Cookie 过期后卡在已解锁但没有会话的界面。客户端据此区分
  「本页是在没有会话的情况下启动的」：`minted: true` 时会自动刷新一次页面，让 SPA 在
  已有会话的干净状态下重新启动（刷新后的自动校验拿到 `minted:false`，因此不会循环刷新）。
- `DELETE` 同一路径会清除该浏览器当前的 `dsh-auth-*` 会话 Cookie，供「锁定远程会话 /
  清除本地凭证」使用；两次调用都要求共享密钥。
- Host 不可信 / 跨站（403）在比较密钥之前就拒绝；未启用或密钥错误分别返回 `403` / `401`；
  宿主未暴露 launch token（无法签发）返回 `503`，此时请改用 `dsh web` 打印的 `?token=`
  链接访问。
- 该端点不返回 launch token 本身，只返回由它派生、且绑定到调用方 authority 的 Cookie。

## 无桌面 Linux 主机：直接编辑配置文件

远程设置页走的是 loopback-only RPC，无桌面浏览器的服务器上打不开。可以跳过设置页，直接
改 DSH 的两个配置文件；两者默认都开着文件监听（约 100ms debounce），改完立即热加载，
不需要重启 `dsh web` 进程。

先确定 `$DSH_HOME`（默认 `~/.dsh`，可被环境变量 `DSH_HOME` 覆盖）：

```sh
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
mkdir -p "$DSH_HOME" && chmod 700 "$DSH_HOME"
```

**1. 密钥写入 `.credentials.yaml`**——扁平 `KEY: value` 映射，没有命名空间包装，key 是
`DSH_REMOTE_CONTROL_SECRET` 字面值：

```sh
printf 'DSH_REMOTE_CONTROL_SECRET: %s\n' "$(openssl rand -base64 32)" >> "$DSH_HOME/.credentials.yaml"
chmod 600 "$DSH_HOME/.credentials.yaml"
```

文件必须是 `600`、父目录 `700`，否则启动时会直接拒绝加载并报错要求先 `chmod`；值不能是
空字符串（留空要删整行，不要写 `''`）。如果文件里已有其它插件的凭据，用 `>>` 追加，不要
整体覆盖。

**2. 开关写入 `settings.yaml`**——按插件命名空间分节，本插件的分节键是 `remote-control`：

```yaml
remote-control:
  enabled: true
```

用编辑器把这一段合并进已有文件（有其它插件分节时不要整体覆盖），或者直接新建文件都可以，
不存在时 DSH 不会因此报错。**不要**在这里写 `secret` 字段——技术上能生效，但明文存放且没有
`.credentials.yaml` 的权限校验，只应作为“无法用凭据仓时”的最后回退，参见上面的取值优先级。

**3. 校验生效**：语法错误在进程启动时是硬失败（拒绝加载插件），运行中的无效编辑只会打警告
并保留上一份有效配置，不会让进程崩溃，但也不会应用改动。建议改完后跑一次 YAML 语法自查，
再用 `status` 方法确认：

```sh
curl -s -X POST http://127.0.0.1:<port>/dsh-remote-control-config \
  -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"check","method":"status","payload":{}}'
```

返回里 `enabled` 和 `secretConfigured` 均为 `true` 即为生效；此通道是 loopback-only，只能在
宿主机本地（或 SSH 隧道转发到本机端口后）调用，公网域名访问会被拒绝。

这一步只解决"密钥怎么写进去"，不替代 [安装](#安装) 一节里的 `--trusted-host` 声明和
[安全边界](#安全边界) 里要求的 HTTPS 反向代理；三者缺一，远程访问都不算配置完整。

## RPC 协议

状态检查：

```json
{
  "channel": "/dsh-remote-control",
  "method": "status",
  "payload": { "token": "…" }
}
```

返回 `enabled`、`secretConfigured` 和 `authenticated`。特权调用使用：

```json
{
  "channel": "/dsh-remote-control",
  "method": "call",
  "payload": {
    "token": "…",
    "method": "settings.describe",
    "payload": {}
  }
}
```

允许的方法是源码内的固定表，不能用任意对象路径扩展：

- `settings.describe/openDocument/update/replace/mutate`
- `credentials.describe/set/unset`
- `agentPreset.read/copy/openDocument/remove`
- `host.pickDirectory/openPath`
- `llm.providers/models/discoverModels`
- `directory.drives/list/create`

除 `directory.*` 之外（见下节），浏览器端会将对应的 `connection.api` 方法重定向到认证通道。
远程页面总是走该通道；本机页面优先走官方直连，仅在直连返回 HTTP 403 时回退。

### `directory.drives` / `directory.list` / `directory.create`

这三个方法**不经过宿主 `apiProxy`**，由本插件在宿主机上直接实现（失败码与宿主
`directory-picker` 后端一致）：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `directory.drives` | `{}` | 可列举的驱动器根，如 `[{ name: "C:\\", path: "C:\\" }]` |
| `directory.list` | `{ path? }`，省略即宿主机主目录 | `{ path, home, crumbs, entries, truncated }` |
| `directory.create` | `{ path, name }` | 新建目录的绝对路径 |

失败码为 `directory-picker/unreadable`、`directory-picker/exists`、
`directory-picker/create-failed`，与宿主同名。

`directory.drives` 之所以必要：目录树是「从主目录一路往上走」，到盘根就到头了，没有
驱动器列表就永远出不了起始的那个盘。Windows 上逐盘探测（`A:`–`Z:`），未就绪的驱动器
（刚插的 U 盘、已断开的网络映射盘）会被超时跳过，只当它不存在——用户仍可直接键入路径过去。

对话框里三个与「走出当前目录」有关的能力：**点盘符换卷**、**在路径栏键入绝对路径回车
跳转**、**点面包屑向上**。列表有确定的高度上限且滚动条常显，内容多时不会静默裁掉。

## 远程浏览器的「添加工作区」为什么不弹在宿主机上

宿主的目录选择后端由 `dsh-host-directory-picker-auto` 在 **boot 时一次性选定**，之后所有
客户端共用同一个决定，其中**没有「本插件已开启远程访问」这一考量项**。桌面端固定绑回环
且是 `win32`，因此永远判成 `native`：通过本插件接进来的局域网浏览器点「添加工作区」，真正
弹出来的是**宿主机屏幕上的系统文件对话框**，远程页面看起来毫无反应 —— 这就是「选择框跑到
本地去了」。

插件不能改宿主的 composition，所以在自己这一侧补上等价能力：

- **宿主机**：`directory.list` / `directory.create` 在本机文件系统上列举与建目录。
- **远程浏览器**：注册进 `conversation.hero.workspace.directoryFlow`、
  `sidebar.workspaces.directoryFlow`、`workspace.picker.directoryFlow` 三个孔洞，用站内
  对话框替换宿主的占用者，交互完全落在页面里。

判据只有「是不是远程浏览器」。**不能**用 `ctx.uiWorkspace.listDirectory` 是否存在来判断
宿主有没有 browse 后端——它是 `UiWorkspaceService` 的无条件实例方法，内部转发到
`directoryPicker.list()`，`native` 后端下只是调用时抛 `directory-picker/unavailable`，
方法本身永远存在。拿它做判据会恒为真，导致插件永不接管，本页描述的 bug 原样复现。

三端行为：

| 场景 | 目录选择行为 |
| --- | --- |
| 远程浏览器（局域网 / 公网访问） | **页面内**对话框，经本插件 RPC 操作宿主机目录 |
| 本机 Web（`localhost` / `127.0.0.1` / `[::1]`） | 不动宿主，沿用官方后端 |
| Windows / macOS 桌面端（`dsh-app:` / `file:`） | 不动宿主，沿用官方原生对话框 |

三个孔洞都是 `single`，宿主只渲染排序后的第一个条目，因此远程占用者显式声明负
priority，稳定排在随包发布的占用者之前。


## 安全边界

- 本插件是共享密钥门禁，不替代 HTTPS、反向代理访问控制、网络防火墙或 DSH 的
  `--trusted-host` 校验。
- 启用后未认证的**非回环**根路径可以加载 SPA / Unlock Screen，这不是会话认证；官方 `/api/*`
  在没有浏览器 Cookie 时仍返回 401。补齐 Cookie 的唯一途径是共享密钥（会话握手）或
  `dsh web` 打印的 `?token=` 链接，二者等价于完全访问这台 Harness。
- 解锁后远程浏览器持有**官方会话**，其权限不再局限于 RPC 白名单；共享密钥即完整访问凭据，
  请按 HTTPS 反向代理的强度保护它（建议高强度随机值，并定期更换）。
- **`directory.list` / `directory.create` 把宿主机文件系统的目录列举与创建开放给已认证的
  远程调用方**，能力范围与宿主自带 browse 后端相同：整个文件系统可读、已存在目录下可建子目录。
  它包含 UNC 路径（`\\server\share`），因此在桌面端 `native` 组合下，这等于让**宿主机**向
  调用方指定的 SMB 主机发起连接与认证协商。仅在信任所有持有共享密钥的设备时启用远程访问。
- 「锁定远程会话 / 清除本地凭证」会同时清除浏览器 `localStorage` 密钥与官方会话 Cookie；
  若该请求失败（例如网络中断），官方会话会保留到其过期时间（默认 30 天），此时可在浏览器
  设置里手动删除本站 Cookie。
- 必须通过 HTTPS 暴露远程页面，否则浏览器密钥和会话可能被窃听。
- 密钥存放在当前浏览器的 `localStorage`，同源脚本可以读取；不要在不可信浏览器或共享账号
  中保存，使用完点击“锁定远程会话 / 清除本地凭证”。
- RPC 方法表是最小权限边界。新增方法时必须同时评估输入、Host 副作用并补测试。

## 从 dsh-ai-proxy 0.1.x 迁移

1. 将 `dsh-ai-proxy` 升级到 `0.2.0`；
2. 安装 `dsh-remote-control`；
3. 在新插件的本机设置页重新确认 `enabled`；
4. 继续使用原 `DSH_REMOTE_CONTROL_SECRET` 凭据即可；浏览器旧存储键会自动迁移；
5. 可从旧 `ai-proxy` 设置段删除 `remoteAccess` 和 `remoteAuthSecret`。

兼容 RPC 别名只用于平滑升级；新集成应使用 `/dsh-remote-control`。

## 开发与测试

```sh
npm test
npm pack --dry-run
```

测试覆盖密钥比较与来源优先级、配置通道权限、主通道和兼容别名、固定白名单、Unlock
Screen、LocalStorage 迁移、浏览器 API 重定向、`enabled` 开关下的 index 直通与 401 通道白名单，
以及会话握手（签发/复用/清除、Host 栅栏、未启用、错误密钥、方法限制、无 launch token 的降级）
和局域网网关的官方会话共享（并发单飞、跨请求/升级复用、到期续签、失败回退与冷却、上游拒绝后失效）。

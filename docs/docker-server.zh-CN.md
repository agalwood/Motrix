# Docker Server 部署

Motrix Server 将 Web 界面和经过 checksum 校验的
[`motrixapp/aria2`](https://github.com/motrixapp/aria2) fork 打包为非 root、
多架构容器镜像，适合 NAS 与家庭服务器。该 fork 提供 Motrix 所需的 SQLite
持久化契约；镜像不安装发行版提供的通用 aria2 软件包。带 tag 的正式发布会把
同一镜像发布到两个 registry：

- Docker Hub：`docker.io/motrixapp/motrix-server`
- GitHub Container Registry：`ghcr.io/agalwood/motrix-server`

仓库 Compose 默认使用 Docker Hub，因为多数 NAS 界面无需额外配置即可搜索和
拉取；GHCR 是内容相同的 GitHub 原生镜像源，也可作为备用。首个包含容器镜像
的版本发布前若返回 404 或 `manifest unknown`，表示公开镜像尚未发布；不要因此
改用 fork 提供的未验证镜像。

## 镜像、架构与 tag 选择

每个发布镜像均包含 `linux/amd64` 和 `linux/arm64`，Docker 会自动选择匹配的
manifest。Intel/AMD NAS 使用 `amd64`，ARMv8 NAS 使用 `arm64`；不支持 32 位
ARM。

| 引用 | 行为 | 建议用途 |
| --- | --- | --- |
| `:2.3.4` | 不可变正式版本 | 生产与回滚 |
| `:2.3` | 2.3 系列最新稳定补丁 | 自动接收补丁升级 |
| `:2` | 主版本 2 的最新稳定版本 | 自动接收次版本和补丁升级 |
| `:stable` | 最新稳定版本 | 明确选择稳定通道的用户 |
| `:latest` | 与 `stable` 指向同一 digest | NAS 界面默认值 |
| `:2.3.4-beta.2` | 不可变预发布版本 | 仅用于评估 |

预发布版本不会更新 `2.3`、`2`、`stable` 或 `latest`。项目不发布 `edge` 或
`nightly` 镜像。只有两个 registry 的不可变 manifest digest 一致后，发布流程
才会推进 floating tag。

如需最高可复现性，请使用 release 或 registry 显示的 digest：

```bash
export MOTRIX_IMAGE='motrixapp/motrix-server@sha256:<manifest-digest>'
docker buildx imagetools inspect "$MOTRIX_IMAGE"
```

manifest 包含 OCI source、revision、version、license、documentation labels，
以及 SPDX SBOM 和 SLSA provenance。带 tag 的 digest 使用 GitHub Actions OIDC
签名，例如：

```bash
VERSION=2.3.4
DIGEST='sha256:<manifest-digest>'
cosign verify \
  --certificate-identity "https://github.com/agalwood/Motrix/.github/workflows/release.yml@refs/tags/v${VERSION}" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "docker.io/motrixapp/motrix-server@${DIGEST}"
```

### TLS 信任库生命周期

官方镜像在构建时安装 Alpine 的 `ca-certificates`，并通过 `SSL_CERT_FILE` 让
aria2 fork 使用 `/etc/ssl/certs/ca-certificates.crt`。因此 Motrix 不会在
`/data` 中生成长期保留的 CA 快照；用新镜像重建容器时会直接使用新镜像携带的
信任库。

已经运行的不可变容器不会自动更新镜像层中的 CA bundle。请把定期拉取维护版本
并重建容器纳入日常补丁流程。如果自定义部署要求 CA 生命周期独立于镜像，也可
只读挂载定期刷新的 PEM bundle，并把 `SSL_CERT_FILE` 指向该挂载路径。

## 持久化契约

可用的部署必须有两个相互独立的可写挂载；容器根文件系统可以且应当保持
只读。

| 容器路径 | 用途 | 是否备份 |
| --- | --- | --- |
| `/data` | SQLite 数据库、设置、aria2 session 与 DHT 状态、种子元数据、operator token、插件包/状态/日志和插件 secret lockbox | 必须 |
| `/downloads` | HTTP、BT 和 magnet 任务正在下载及最终完成的用户资源 | 按数据策略决定 |

不要让这些数据只写入容器层。重新创建没有这两个挂载的容器会丢失状态或下载
文件。分开挂载还能让体积小、要求一致性的 `/data` 独立于大量下载内容备份。

## 通用 Docker Compose：bind mount

仓库的 [`compose.yaml`](../compose.yaml) 直接拉取 Docker Hub 镜像，适用于标准
Docker Compose 和 NAS 的“项目”导入。它不包含本地 build、固定 container
name、privileged 模式或特定主机行为。

先创建目录，并让它们的数字 owner 与容器使用的非 root 用户一致：

```bash
mkdir -p motrix-data downloads

# 使用专用非 root 账户；以下命令使用当前账户。
export MOTRIX_UID="$(id -u)"
export MOTRIX_GID="$(id -g)"
chown "$MOTRIX_UID:$MOTRIX_GID" motrix-data downloads

export MOTRIX_PUBLIC_URL='http://nas.example.lan:8080'
docker compose pull server
docker compose up -d --wait
docker compose ps
```

若当前管理员不是目录 owner，可使用 `sudo chown`。不要为了绕过挂载权限错误而
把 runtime UID 设为 `0` 或开启 privileged 模式。Docker Desktop 通常会自动
处理 bind mount 所有权，不需要显式 `chown`。

无需修改 Compose 文件即可用 `MOTRIX_IMAGE` 选择 GHCR、SemVer tag 或 digest：

```bash
export MOTRIX_IMAGE='ghcr.io/agalwood/motrix-server:2.3.4'
docker compose up -d --wait
```

## 通用 Docker Compose：named volume

如果希望由 NAS 管理存储位置和备份，可使用
[`compose.named-volumes.yaml`](../compose.named-volumes.yaml)。Docker 会按镜像
UID/GID 1000 的所有权初始化两个 volume：

```bash
export MOTRIX_PUBLIC_URL='http://nas.example.lan:8080'
docker compose -f compose.named-volumes.yaml pull server
docker compose -f compose.named-volumes.yaml up -d --wait
```

执行 `docker compose down` 时不要添加 `--volumes`，该参数会删除 named
volumes。需要让下载文件同时出现在 NAS 共享文件夹时，bind mount 通常更合适。

## 网络发布模式

容器内的 listener 与 Docker 宿主上发布的端口是两层独立边界。Web/API 进程在
容器内监听 `0.0.0.0:8080`，Compose 文件则把容器内 MDXP listener 设为
`MOTRIX_MDXP_HOST=0.0.0.0`，端口为 16801。这些面向整个容器的 listener 使
Docker 能够转发流量，但不会单独把服务变成公网服务。最终哪些宿主接口可以访问
它们，由 Compose `ports` 中的宿主地址决定。

标准直连 LAN 配置保持现有默认值：两个宿主端口都绑定到 `0.0.0.0`，可信 LAN
设备可通过 8080 访问 Web 服务，通过 16801 访问 MDXP。两项发布可以独立控制：

| Compose 变量 | 控制对象 | 默认值与 fallback |
| --- | --- | --- |
| `MOTRIX_WEB_BIND_IP` | 把容器 8080 端口发布到的宿主地址 | `MOTRIX_BIND_IP`，然后是 `0.0.0.0` |
| `MOTRIX_MDXP_BIND_IP` | 把容器 16801 端口发布到的宿主地址 | `MOTRIX_BIND_IP`，然后是 `0.0.0.0` |
| `MOTRIX_BIND_IP` | 两项服务的兼容 fallback | `0.0.0.0` |

原有部署只设置 `MOTRIX_BIND_IP` 时，行为保持不变。新部署可以分别绑定两项服务，
例如把 Web 界面发布到 LAN 地址，但让 MDXP 仅绑定到宿主 loopback。不要把容器内的
`MOTRIX_MDXP_HOST` 改为 `127.0.0.1`：该 loopback 属于容器，Docker 端口转发和其他容器
都无法访问它。

### 显式开启原始 aria2 RPC

aria2 引擎 RPC endpoint 与 Motrix Web/API、MDXP 是相互独立的服务，默认只在
loopback（`127.0.0.1`）监听。只有外部 aria2 RPC 客户端确实需要直连引擎时，才设置
`MOTRIX_ARIA2_RPC_LISTEN_ALL=true`。RPC secret 为空时，Server 会拒绝开启该模式；
重启前请先在**设置 > 高级设置**中确认 RPC 端口和 secret。
浏览器集成应优先使用 Motrix 扩展和 MDXP。

仓库自带的 Compose 文件会把该 opt-in 传入容器，但有意不发布 16800 端口。启用后，
同一 Compose network 内的客户端可以连接 `http://server:16800/jsonrpc`。如果客户端
运行在 Docker 宿主上，请把以下显式 override 保存为 `compose.aria2-rpc.yaml`：

```yaml
services:
  server:
    ports:
      - "127.0.0.1:16800:16800"
```

然后同时启用 listener 和端口发布，并重建 service：

```bash
export MOTRIX_ARIA2_RPC_LISTEN_ALL=true
docker compose -f compose.yaml -f compose.aria2-rpc.yaml up -d --wait
```

如果需要从可信 LAN 访问，请把 override 宿主侧的 `127.0.0.1` 换成 NAS 的具体 LAN
地址，并在宿主 firewall 中只允许所需来源。若已在 Motrix 设置中修改 RPC 端口，
映射两侧也要同步修改。外部客户端必须配置相同的 RPC secret；aria2 会把它作为
`token:<secret>` 鉴权参数。原始 aria2 RPC 不受 Motrix operator 鉴权和下载路径
策略约束；持有该 RPC secret 基本等同于获得下载引擎控制权。它也没有 TLS 保护，
切勿直接发布到公网；优先使用私有 Docker network、宿主 loopback、VPN 或其他带
鉴权的加密 tunnel。

### 种子上传大小

种子创建请求默认允许 **8 MiB**。需要上传更大的种子元数据时，可将
`MOTRIX_TORRENT_BODY_LIMIT_MIB` 设为 **2 到 64** 之间的整数，然后重启服务。
仓库提供的两份 Compose 文件都支持此参数，例如：

```bash
export MOTRIX_TORRENT_BODY_LIMIT_MIB=16
docker compose -f compose.yaml up -d --wait
```

此限制计算完整 UTF-8 JSON 请求的大小，包含 Base64 和选项；8 MiB 请求能容纳的原始
`.torrent` 文件略小于 6 MiB。放宽后的限制仅适用于
`/rpc/command/command:createTask` 和 `/rpc/command/command:addTorrentTask`
中的种子载荷，其他 RPC 请求仍限 2 MiB。超限请求返回 HTTP 413。
服务最多同时接收两个大请求或长度未知的种子请求，额外请求返回 HTTP 429。
请求接收超时为 120 秒。

Motrix 启动受管 aria2 时会设置相同的 `--rpc-max-request-size` 上限。
独立管理的引擎或反向代理也需要配置匹配的限制；使用上面的配置时，在 Nginx 代理 Web API 的
`server` 或 `location` 块中设置
[`client_max_body_size 16m;`](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)。
MDXP 与插件包上传限制不受此参数影响。

这些数值是产品的资源限制，不是种子格式要求：
[BEP 3](https://www.bittorrent.org/beps/bep_0003.html) 和
[BEP 52](https://www.bittorrent.org/beps/bep_0052.html) 没有规定统一的种子元数据文件
大小上限。即使请求上限设为 64 MiB，现有解析器仍将 Base64 限制在 50 MiB
（对应 37.5 MiB 原始文件）。

### 运行在 Docker 宿主上的反向代理

仓库提供的 [`compose.reverse-proxy.env`](../compose.reverse-proxy.env) 会把两个已发布的
origin 端口都绑定到 Docker 宿主 loopback，适用于运行在同一宿主上的反向代理：

```bash
export MOTRIX_PUBLIC_URL='https://motrix.example.com'
docker compose --env-file compose.reverse-proxy.env -f compose.yaml pull server
docker compose --env-file compose.reverse-proxy.env -f compose.yaml up -d --wait
```

如果使用 named volume，请把 `-f compose.yaml` 替换为
`-f compose.named-volumes.yaml`。宿主反向代理需要配置两个独立 upstream：
`127.0.0.1:8080`（Web 界面/API）和 `127.0.0.1:16801`（MDXP HTTP 与 SSE），并保留 cookie、
Authorization header 和流式响应。该 environment 文件只限制宿主发布范围；它不会启用
TLS、禁用任一服务或禁用配对。TLS 证书与代理路由仍需要 operator 自行配置。

### 运行在其他容器中的反向代理

如果反向代理容器与 Motrix 位于同一个用户定义 Docker network，更安全的设计是完全省略
Motrix service 的 `ports`。让代理通过该私有 network 访问 `server:8080` 和
`server:16801`，并且只发布代理的 TLS 入口。在这种拓扑中，把 Motrix 绑定到宿主
loopback 仍会发布 origin 端口，因此没有必要。

仓库没有提供可直接运行的容器反向代理 Compose 示例，因为证书挂载、代理镜像、域名以及 MDXP
是否使用独立 origin 都与具体部署有关。请以基础 service contract 为起点，在自己的部署
Compose 中删除两条 `ports`，并让两个容器内 listener 继续使用 `0.0.0.0`，确保代理容器
可以访问它们。

## 群晖 DSM 7 Container Manager

不同版本的 Container Manager 界面名称可能略有区别，但部署模型相同：

1. 从套件中心安装 **Container Manager**。
2. 在 File Station 中创建项目目录，例如 `/volume1/docker/motrix`，并在其下
   分别创建 `motrix-data` 和 `downloads`。也可把 `downloads` 建成独立共享
   文件夹，并在 `compose.yaml` 中把该挂载左侧改成绝对路径。
3. 选择专用的非管理员 DSM 账户。在管理员 SSH 会话中用 `id <账户>` 获取其
   数字 UID/GID，然后让这两个目录的数字 owner 拥有写权限，并把相同数字设置
   为 `MOTRIX_UID` 与 `MOTRIX_GID`。仅有 DSM ACL 并不保证所有容器环境都能
   绕过 Unix owner 不匹配。
4. 在 **Container Manager > 项目** 中，使用该目录新建项目并导入或粘贴
   `compose.yaml`。把 `MOTRIX_PUBLIC_URL` 设为其他设备实际访问的浏览器 URL，
   例如 `http://nas-name:8080`。端口或 UID/GID 有变化时，可在项目环境变量中
   设置，或在导入前把对应值替换为字面量。
5. 构建/启动项目。Container Manager 应直接拉取
   `motrixapp/motrix-server:latest`，不应显示本地镜像 build。
6. 等服务变为 healthy 后打开 Web URL，并在管理员 shell 中读取
   `motrix-data/operator-token` 解锁。

不要启用“高权限”、挂载 Docker socket 或授权访问整个 NAS 文件系统。若 DSM
反向代理运行在宿主网络环境时，可使用 `compose.reverse-proxy.env` 让两个 origin 都绑定到宿主
loopback。如果代理无法访问宿主 loopback，请用 `MOTRIX_WEB_BIND_IP` 和
`MOTRIX_MDXP_BIND_IP` 把各自需要的 origin 绑定到选定的 NAS 地址，再用 DSM 防火墙限制这两个端口。

## 飞牛 fnOS Docker/Compose

在 fnOS 应用商店安装 Docker，然后使用 Compose/项目视图：

1. 在文件管理中创建应用目录，并分别创建 `motrix-data` 与 `downloads`；不要
   把它们放在容器临时存储中。
2. 让两个目录属于专用非 root 数字 UID/GID，并把相同数字用于
   `MOTRIX_UID` 与 `MOTRIX_GID`；不要用 root 运行来掩盖 owner 不匹配。
3. 使用 [`compose.yaml`](../compose.yaml) 新建 Compose 项目。相对挂载会解析到
   选定的项目目录。如果 fnOS 只接受粘贴 YAML，可把 `${...}` 替换为实际字面
   值，或在环境变量编辑器中添加同名值。
4. 如需自动接收稳定升级，使用 `motrixapp/motrix-server:latest`；如需受控升级，
   使用不可变 SemVer tag。Docker 会从 manifest 中自动选择 `amd64` 或 `arm64`。
5. 设置 `MOTRIX_PUBLIC_URL`，确认 8080 和 16801 未被占用，启动项目，并等待
   health 状态正常后再打开 Web 界面。

fnOS 的共享目录权限和容器 Unix UID/GID 必须同时允许写入。如果容器中能看到
下载、文件管理中却没有，请检查 bind mount 左侧是否确实指向目标存储池。

## Docker run

以下命令与 bind-mount Compose 部署等价：

```bash
mkdir -p motrix-data downloads
MOTRIX_UID="$(id -u)"
MOTRIX_GID="$(id -g)"
chown "$MOTRIX_UID:$MOTRIX_GID" motrix-data downloads

docker run -d \
  --name motrix-server \
  --init \
  --restart unless-stopped \
  --stop-timeout 120 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m,mode=1777 \
  --security-opt no-new-privileges:true \
  --user "$MOTRIX_UID:$MOTRIX_GID" \
  -e MOTRIX_PUBLIC_URL='http://nas.example.lan:8080' \
  -e MOTRIX_MDXP_HOST=0.0.0.0 \
  -p 8080:8080 \
  -p 16801:16801 \
  -v "$PWD/motrix-data:/data" \
  -v "$PWD/downloads:/downloads" \
  motrixapp/motrix-server:latest
```

镜像已经定义 healthcheck、非 root 用户、数据路径和优雅 `SIGTERM` 行为。在这条命令中，
`MOTRIX_MDXP_HOST=0.0.0.0` 控制容器内 listener，两个 `-p` 选项则把容器端口发布到
Docker 宿主。

## Web、MDXP、token 与 HTTPS 边界

以下默认地址属于两个不同服务：

| 地址 | 用途 |
| --- | --- |
| `http://NAS_HOST:8080` | Web 界面、operator RPC/API 与 `GET /healthz` |
| `http://NAS_HOST:16801` | MDXP 客户端基址；单次调用 `POST /mdxp`、事件流 `GET /mdxp/events` 与 CLI/agent device-code 配对 |

`MOTRIX_PUBLIC_URL` 是 device-code 客户端收到的、外部可访问的 **Web 审批
URL**。它没有 localhost 默认值：远程客户端需要配对时必须显式设置，不要向另一台机器上的
客户端发布 `localhost`、`127.0.0.1` 或 `0.0.0.0`。应使用 Web 端口或它的反向代理 URL，
而不是 MDXP 端口。留空不会禁用配对，但客户端无法从服务器获得有效的审批 URL。

`MOTRIX_PUBLIC_URL` 也决定浏览器事件连接 `/rpc/events` 接受的来源。浏览器
地址栏中的协议、主机名和端口需要与它一致；配置了 HTTPS 域名后改用内网 IP
访问，可能出现 HTTP 操作成功但实时事件连接被拒绝的情况。反向代理应转发
WebSocket Upgrade，并保留正确的 Host 和协议信息。

事件连接不可用时，WebUI 保留任务列表，并在页面可见时每 5 秒通过 HTTP 更新。
Dashboard 的引擎卡片与下载页的引擎徽标会显示定时更新或连接异常状态；
这不代表下载引擎已经停止。若显示“访问地址不匹配”，请使用配置的访问地址，
或修正 `MOTRIX_PUBLIC_URL` 后重启容器。浏览器控制台中的 WebSocket 错误和
容器日志中的 `operator event connection rejected` 可用于进一步排查。

首次启动时，Motrix 会以 `0600` 权限生成 `/data/operator-token`。使用 bind mount 时可这样读取：

```bash
cat motrix-data/operator-token
```

重启或替换镜像时会继续使用同一 token。也可以设置 `MOTRIX_OPERATOR_TOKEN`，
但环境变量能从容器元数据中看到；单机部署默认使用生成文件更安全。

登录 WebUI 后，可以在 **设置 → 高级 → 访问密码 → 修改密码** 中输入当前密码、
新密码和确认值，然后点击“更新密码”。也可以在运行中的容器内使用 CLI，默认隐藏输入并要求再次输入：

```bash
docker compose exec server motrix-admin token set
```

脚本可以通过标准输入提供一行令牌，避免把令牌放入命令参数或 shell 历史：

```bash
docker compose exec -T server motrix-admin token set --stdin --json < /secure/new-token.txt
```

弱令牌只显示提醒，不阻止保存；不要求大小写、数字或符号组合，支持中文和含空格的
短语。只拒绝空白值、控制字符和超过 1,024 个 UTF-16 代码单元的输入。
CLI 会移除标准输入末尾的一个换行符，令牌本身的空格会保留。
新令牌以 `0600` 权限原子写入原来的 `operator-token` 文件，立即生效并在重启后保留。
旧令牌及其他登录会话失效；Web 修改时当前浏览器会话保持登录，CLI 修改时所有旧会话
均退出。下载任务不会被删除或中断。若保存结果因断网无法确认，先读取主机上的令牌
文件再重试；忘记令牌也可以从该文件找回，无须清空下载数据。

若设置了 `MOTRIX_OPERATOR_TOKEN`，Web 和 CLI 会提示该凭据由部署配置管理；
请修改环境变量并重启服务器。此设置始终优先于文件。飞牛和群晖原生版继续使用 NAS
账号验证，不提供独立的管理员令牌设置。

登录和 HTTP 凭据验证按连接来源 IP 限流：一分钟内失败 20 次后暂停验证，窗口结束后
恢复。反向代理后的客户端可能共享同一来源 IP。普通 ASCII 令牌可继续使用 Bearer
认证；含空格或非 ASCII 字符的令牌可使用空用户名的 HTTP Basic 认证，CLI 自动选择。

当 Web 审批 URL 暂时不可用时，通过 SSH 连接的 operator 可以在运行中的容器
里批准指定的 device code。该命令只通过容器 loopback 使用现有 operator
credential，不会输出该 credential 或客户端 token：

```bash
docker compose exec server motrix-admin pairing pending
docker compose exec server motrix-admin pairing approve ABCD-EFGH
```

如果需要拒绝请求：

```bash
docker compose exec server motrix-admin pairing deny ABCD-EFGH
```

浏览器扩展使用独立的配对码握手。若通过容器终端完成配对，启用远程扩展监听并配置
准确的 WS/WSS 地址即可，`MOTRIX_PUBLIC_URL` 为可选项：

```bash
export MOTRIX_REMOTE_EXTENSION_ENABLED=true
export MOTRIX_REMOTE_EXTENSION_PUBLIC_URL='ws://nas.example.lan:16801'
```

使用新环境变量重新创建容器，在扩展中发起配对，然后运行：

```bash
docker compose exec server motrix-admin extension pair
```

选择你刚发起的请求，将终端显示的配对码输入扩展。该命令要求输入、输出及错误输出
均连接交互终端，不要使用 `-T`、管道、重定向或 `--json`。配对码不会出现在服务日志
或普通 `pairing pending` 列表中，原有的 120 秒期限也不会延长。关闭终端视图不会
批准或拒绝请求；若请求消失，请在扩展中确认结果。终端录制可能记录配对码，请使用
可信的管理员会话。

未配置 HTTPS 管理地址、也未显式设置 `MOTRIX_ALLOW_INSECURE_OPERATOR_HTTP=true`
时，WebUI 不会收到扩展配对码，请使用交互式命令。若要在 WebUI 显示配对码，需配置
HTTPS 或明确授权可信局域网 HTTP。省略 Web 地址时，现有 Web 同源检查使用请求的
Host 和协议。Web 与扩展地址可以使用不同主机和端口；若配置了 Web 地址，请从该
地址访问 WebUI，以满足其事件连接的来源校验。


先在客户端发起 pairing，再输入该客户端显示的验证码。该命令刻意不提供
approve-latest、approve-all、远程 endpoint 或 token 参数。Web 审批仍是正常
路径；这个入口只用于 headless 或恢复场景下的本机 operator 操作。

普通 Web 界面在可信 LAN 中可以使用明文 HTTP。远程浏览器扩展配对要求更严格，因为
operator 页面会传输长期 operator token 和配对码。可信局域网若要直接使用 HTTP，必须
同时显式设置：

```bash
export MOTRIX_REMOTE_EXTENSION_ENABLED=true
export MOTRIX_REMOTE_EXTENSION_PUBLIC_URL='ws://nas.example.lan:16801'
export MOTRIX_PUBLIC_URL='http://nas.example.lan:8080'
export MOTRIX_ALLOW_INSECURE_OPERATOR_HTTP=true
```

Motrix 会继续启用 Origin/CSRF 和 Cookie 防护，打印高风险警告，并输出扩展应填写的准确
Server 地址。公网或不可信 LAN 绝不能开启这个 HTTP 例外：路径上的攻击者仍可能读取
operator token、配对码、session Cookie 和管理操作。此类网络必须同时使用可信反向代理
终止 TLS，并用防火墙保护 origin 端口。把 8080 作为 Web
origin，并保留 cookie、Authorization header 和流式响应。MDXP 是独立的 HTTP/SSE 服务：
远程客户端还需要一个启用 TLS、指向 16801 的代理/upstream。只转发 8080 不会发布
MDXP，只转发 16801 也不会提供审批界面。不应通过禁用配对来实现这些保护；远程
CLI/agent 与浏览器扩展配对都仍然需要 operator 审批。

## Web 界面的 Logo 菜单

点击左上角的 **Motrix** Logo，可打开关于、设置、文件、任务、帮助和**退出登录**。
窄屏一次显示一级菜单；点击**返回**、按左方向键或 Escape 可返回上一级。

- **新建任务**打开链接表单，**新建 BT 任务**打开种子表单。
  **打开种子文件**读取浏览器所在设备上的 `.torrent` 文件，支持多选，
  提交前可逐个检查。下载保存路径属于 Server。请求体大小可配置，
  详见本文的种子上传大小说明。
- **文件 → 创建种子文件…** 可从服务器上的文件或目录创建 BitTorrent v1 种子。
  在配置的下载根目录内选择当前账号可读取的来源，点击**创建**。
  **保存 .torrent** 会将种子下载到浏览器所在设备。勾选**保存后使用原文件做种**时，
  Server 会校验并使用原文件做种；不勾选则只导出种子，不新增下载任务。
- 暂停、继续、移除和队列调整作用于当前筛选列表中已确认的选择。
  **全选任务**包含视口外的行；选择或筛选变化会取消尚未执行的选择操作。
- **全部暂停**和**全部继续**作用于整个实例。**清理已停止任务记录**会确认
  当前已完成、出错和已移除的记录，并保留下载文件。随后才停止的任务留待下次清理。
- 关闭已编辑的任务表单前会确认是否丢弃草稿；提交过程中表单保持打开。
  暂时断线会保留草稿，远程任务操作在连接恢复并取得新快照后重新可用。
- 浏览器使用 Cookie 会话时显示**退出登录**。确认后，共享该 Cookie 的标签页
  会一起退出并清除私有界面状态。Server 上的下载继续运行，独立浏览器会话和
  Bearer 客户端不受影响。单纯的网络故障不会导致退出登录。

Ctrl/Cmd+N、L、O、B 等浏览器快捷键保持原有用途。任务全选和移除快捷键
仅在下载列表获得焦点时生效，文本输入框保留正常的编辑快捷键。

## 下载路径与插件

镜像默认值如下：

```text
MOTRIX_DATA_DIR=/data
MOTRIX_TEMP_DIR=/data/tmp
MOTRIX_PLUGIN_DIR=/data/plugins
MOTRIX_DEFAULT_SAVE_DIR=/downloads
MOTRIX_ALLOWED_SAVE_DIRS=/downloads
HOME=/data/home
TMPDIR=/data/tmp
```

启动过程会创建并实际写入测试 data、临时文件、种子、home、插件和下载目录。
挂载缺失、只读或 owner 错误时会携带受影响的绝对路径启动失败。创建每个任务
时还会再次检查保存目录。`MOTRIX_ALLOWED_SAVE_DIRS` 是以冒号分隔的已挂载绝对
根目录；canonical path 检查会拒绝路径穿越和符号链接越界。

增加 archive 根目录时，必须同时挂载并允许：

```yaml
services:
  server:
    environment:
      MOTRIX_DEFAULT_SAVE_DIR: /downloads
      MOTRIX_ALLOWED_SAVE_DIRS: /downloads:/archive
    volumes:
      - ./motrix-data:/data
      - ./downloads:/downloads
      - /srv/archive:/archive
```

### 在 Web 界面中选择文件夹

新建链接任务、种子任务和 **设置 → 下载** 中的目录控件都会打开服务器文件夹选择器。
这里的路径属于服务器：使用示例挂载时，`/downloads/Movies` 对应 Docker 宿主上的
`./downloads/Movies`。从另一台电脑打开浏览器，也不会浏览该电脑的本地文件夹。

单击文件夹进行选择，双击进入。列表只显示当前目录的直接子文件夹。可通过后退、前进、
上一级或路径面包屑切换位置，也可通过“前往文件夹”输入完整绝对路径。左侧“位置”栏按
可访问的常用位置、允许根、常用目录和最近使用分组。常用位置包括默认目录、服务器用户
主目录、已有的 Desktop/Documents/Downloads 目录，以及权限允许时的文件系统根目录。
窄屏上改为分组位置菜单。到达当前允许根目录后不能继续向上。通过工具栏中的
**视图选项 → 显示隐藏文件夹** 可显示名称以点开头的文件夹。

同一**视图选项**菜单支持按**名称**或**修改时间**升序、降序排列。名称采用自然排序，
例如folder2在folder10之前。浏览器会记住选择。排序保留选中目录，仅重排已加载列表，
不会重新请求服务端。未知修改时间的目录始终放在末尾；列表不完整时，排序仅作用于
当前显示的目录。

点击“选择文件夹”会选择高亮的子文件夹；未选择子文件夹时，选择当前文件夹。取消会保留
表单原来的值。确认选择时，服务器会再次检查目录；提交下载任务或应用设置仍是独立操作。
浏览和选择不会创建文件夹。

新建链接任务和种子任务的 Browse 旁也提供“目录历史”按钮，可直接选常用或最近目录
填入表单，不会开始下载。App 端提供相同的历史菜单，浏览目录时仍打开系统原生窗口。

打开 **设置 → 下载**，在“保存位置”下选择“默认保存位置”。下方可以添加或移除常用目录、
将最近目录加入常用、逐条删除或清空当前显示的最近记录。点击“保存”会一并应用目录修改和
其他下载设置，点击“取消”会放弃草稿。历史菜单中的“管理目录”提供相同的目录控件及保存、取消操作。
移除记录不会删除文件夹或下载任务，保存时也会保留其他客户端在此期间新增的记录。
保存失败后，表单会保留编辑内容。可以重试，也可以修改后再次保存；上一笔保存的迟到响应
不会覆盖后续选择。响应失败时，服务端可能已经保存成功，因此“取消”不会撤销已经提交的保存。
常用目录最多20个，最近目录最多10个，最近使用的排在前面。
新建任务时确认选择的目录和成功提交任务时使用的目录都会更新最近记录。在 **设置 → 下载**
中选择默认保存位置不会新增最近记录。取消目录选择不会新增记录，随后取消新建任务也不会
撤销已确认的目录选择。在管理窗口添加常用目录不会新增最近记录。通过无界面模式或
CLI 下载时使用的目录不会自动加入最近记录。

常用和最近记录属于当前Motrix实例：App保存在本机应用设置，Web保存在服务端。已连接
客户端会收到更新，重新连接后重新加载。Web历史菜单和侧栏只提供服务端当前仍允许且
可访问的目录；管理窗口保留已保存的记录，便于移除不可用路径。Web选择器的星按钮会
立即将当前正在浏览的目录加入常用或移除，并保持列表、当前位置稳定。上述目录记录操作
都不改变默认保存目录。

快捷键按浏览器所在电脑的操作系统适配，与服务器系统无关。焦点位于列表时：

| 操作 | macOS | Windows / Linux |
| --- | --- | --- |
| 选择文件夹 | Up / Down | Up / Down |
| 首个／末个文件夹 | Home / End | Home / End |
| 按可见区域翻页 | Page Up / Page Down | Page Up / Page Down |
| 进入所选文件夹 | Command + Down | Enter |
| 上一级 | Command + Up | Alt + Up，或 Backspace |
| 确认选择 | Return | Tab 到“选择文件夹”后按 Enter |
| 编辑当前路径 | `/`，或浏览器允许传递时使用 Command + Shift + G | `/` |
| 前往主目录／桌面／文稿（位置可用时） | Command + Shift + H / D / O | 使用位置菜单 |

直接输入文件夹名称前缀可选中匹配项。Tab 和 Shift + Tab 在控件之间移动。在路径编辑框中，
Enter 前往输入的位置，Escape 取消编辑；未编辑时，Escape 关闭选择器。浏览器保留的
快捷键继续执行浏览器行为。

点击左下方的“新建文件夹”可在当前位置创建一个文件夹。输入名称后按 Enter 或点击“创建”；Escape
取消名称编辑。创建成功后，新文件夹会被选中，可以直接确认。**之后即使取消目录选择，
已创建的文件夹仍会保留在服务器上。** 重名或权限错误会保留名称，便于修改。如果服务器
响应丢失，请先刷新并检查列表，再尝试创建。

目录过大时，界面会提示仅显示部分文件夹。可输入完整路径前往未显示的目录。权限检查使用
服务器进程的运行用户；只读挂载或 NAS ACL 都可能导致操作失败。允许根目录会拒绝路径穿越
和静态符号链接越界。与保存下载时相同，基于路径的跨平台检查无法防止恶意本地进程同时替换
上级目录；应相应限制对挂载目录层级的写入权限。

内置插件以只读方式存放在 `/app/builtin-plugins`。用户安装的包、来源记录、
授权、配置、日志、加密 secret 和启用状态都持久化在 `/data`；通过 Web 上传
`.moext`，以及正常的 registry/URL 安装都会在替换容器后保留。

operator 可用的管理选项包括：

- `MOTRIX_PLUGIN_IMPORT_DIRS`：以冒号分隔、显式挂载为只读的本地包根目录。
- `MOTRIX_PLUGIN_INSTALL_URLS`：以逗号分隔或 JSON 数组形式提供 HTTPS、
  `github:owner/repository` 或 `registry:plugin.id` 启动安装源；任一来源失败都会
  携带原因终止启动。
- `MOTRIX_ALLOW_UNMANAGED_PLUGINS=true`：允许手动复制的插件目录；默认关闭，
  正常 `.moext`、URL 或 registry 安装不需要开启。
- `MOTRIX_SECRETS_SEED`：可选的 64 位十六进制 secret，应来自编排器 secret
  store；否则会生成并持久化 `/data/secrets.lockbox`。

要在 Web 界面选择画质和字幕，请在服务的 PATH 中提供 yt-dlp，或在容器内设置 `MOTRIX_YT_DLP_PATH`，然后在**设置 → 集成**中启用。详见[在新建任务中选择画质和字幕](ytdlp-media-downloads.zh-CN.md#在新建任务中选择画质和字幕)。

官方镜像不包含 FFmpeg。浏览器扩展的 HLS/DASH 下载、分离音视频合并，以及
依赖 FFmpeg 的插件，都需要容器内可执行的 FFmpeg。在 **设置 → 集成 → 媒体工具**
中点击 **安装 FFmpeg**，再点击 **安装**。Server 会下载 Motrix 为当前平台提供的版本，验证文件后安装到 `/data/binaries/ffmpeg-verified`。Web UI 会显示下载进度。下载过程中可以取消，失败后可以重试。若验证失败，会保留此前安装的版本。

如需通过代理安装 FFmpeg，在 Web 界面的**设置 → 网络 → 代理**中启用代理，勾选**应用更新与工具安装**并保存。代理地址须能从容器内访问。

安装需要数据目录写权限，并能通过 HTTPS 访问 GitHub Releases。安装的文件保存在 `/data` 卷中。Motrix 提供的 FFmpeg 可执行文件按 GPL-2.0-or-later 许可发布，发行包也包含所用组件的许可文件。[构建和许可说明](https://github.com/motrixapp/ffmpeg-static#ffmpeg-disclaimer)

也可以基于官方镜像安装
Alpine `ffmpeg` 包，并设置 `MOTRIX_FFMPEG_PATH=/usr/bin/ffmpeg`。也可以将
兼容的可执行文件放在 `/data/binaries/ffmpeg`，或在 Web 界面配置自定义路径。
在 **设置 → 集成 → 媒体工具** 中确认 FFmpeg 版本，展开 **高级选项**可查看当前使用的来源和已检查的来源数，再点击扩展中的 **重新扫描**。
Server 会刷新媒体能力，无需重启；仅在浏览器所在电脑安装 FFmpeg，不会使其
在容器内可用。

## 升级、回滚、备份与恢复

**设置 → 关于** 支持检查 Server 新版本，使用与桌面版相同的稳定版和测试版发布源。
更新通道和启动时自动检查的偏好会保存在设置中。检查以正在运行的 Server 版本为准，
不会提示降级。发现新版本后，可以打开对应的更新日志，由管理员手动更新部署。
Server 不会下载安装包、替换应用文件，或为安装更新而自动重启。

升级前记录当前镜像 digest 并备份 `/data`。做文件系统级备份前先停止服务，
确保 SQLite 与 aria2 session 一致：

```bash
docker compose stop server
tar -C . -czf "motrix-data-$(date +%Y%m%d).tar.gz" motrix-data
docker compose start server
```

然后只拉取并替换容器：

```bash
docker compose pull server
docker compose up -d --wait
docker compose ps
```

两个挂载、生成的 operator token、下载、aria2 状态和已安装插件都会保留。如需
受控升级，拉取前把 `MOTRIX_IMAGE` 设置为不可变 SemVer tag 或 digest。新的
主版本属于兼容性边界，应先阅读 release notes。

回滚时选择之前的不可变 tag/digest 并重建服务。如果新版本迁移过持久状态，
应停止 Motrix，并在启动旧镜像前恢复与其匹配的 `/data` 备份；不要假定旧二进制
一定能读取新版本写入的状态。只有下载备份策略要求时才恢复 `/downloads`。
数据库、operator token 与 `secrets.lockbox` 应来自同一代备份。

## 健康检查、诊断与故障排查

公开的 `GET /healthz` 只有在 HTTP 服务和 aria2 均就绪时才成功。详细诊断需要
operator token：

```bash
TOKEN="$(cat motrix-data/operator-token)"
curl --fail http://127.0.0.1:8080/healthz
curl --fail \
  --header "Authorization: Bearer ${TOKEN}" \
  http://127.0.0.1:8080/api/diagnostics
docker compose logs --tail=200 server
```

诊断信息包含引擎状态、生效存储路径、允许下载根目录、runtime UID、插件安装/
secret-store 状态和 FFmpeg 探测结果。

| 现象 | 检查与修复 |
| --- | --- |
| 拉取返回 404 或 `manifest unknown` | 检查 repository/tag 拼写以及是否已经有包含镜像的 release。可在另一个 registry 尝试相同不可变 tag；不要改用名称相似的第三方镜像。 |
| `no matching manifest` | 用 `docker info` 确认 NAS 是 64 位 `amd64` 或 `arm64`；不支持 32 位 ARM。 |
| 启动报告 `EACCES`、只读或路径失败 | 对比 `docker inspect ... .Config.User` 与两个挂载的数字 owner。修正 owner/ACL；不要改用 privileged 或 root。 |
| 端口已分配 | 修改 `MOTRIX_HTTP_PORT` 或 `MOTRIX_MDXP_PUBLIC_PORT`；Web 端口变化时同步更新 `MOTRIX_PUBLIC_URL`。 |
| Web 界面健康但连接 16801 被拒绝 | 查找 `bridge data ownership unavailable`，检查日志中的 `stage` 和 `reason` 字段。ownership 就绪时，再核对 MDXP 发布地址和四个远程 Extension 变量。 |
| 外部 aria2 RPC 客户端无法连接 | 确认 `MOTRIX_ARIA2_RPC_LISTEN_ALL=true`、RPC secret 非空且匹配、16800（或自定义 RPC 端口）映射正确，并检查宿主 firewall。标准 Compose 文件不会发布该端口。 |
| Web 能打开但无法解锁 | 读取当前持久化 `/data/operator-token`，不要使用另一套部署的 token。确认它是普通文件、内容为非空白单行令牌且权限为 `0600`；环境变量配置优先。尝试过多时等待一分钟再试。 |
| 下载目录被拒绝或 NAS 共享目录中没有文件 | 使用 `MOTRIX_ALLOWED_SAVE_DIRS` 下的绝对容器路径；确认目标宿主目录正好挂载到该路径，并允许 runtime UID/GID 写入。 |
| 插件安装失败 | 检查 `/api/diagnostics` 与日志，保留 `/data`，核实包/来源可信且网络/TLS 可达；显式挂载所有 `MOTRIX_PLUGIN_IMPORT_DIRS`。正常 `.moext`、URL 或 registry 安装不要开启 unmanaged plugins。 |
| 升级后容器 unhealthy | 检查日志、诊断和两个挂载，然后回滚到已记录的不可变镜像及其配套 `/data` 备份。 |

### 恢复无效的 bridge ownership 记录

当 `/data/.motrix-server-bridge-owner.json` 无法建立进程 ownership 时，Server
会在日志中输出固定的 `reason`。不同 reason 可区分元数据不可访问、文件不是普通文件或有
多个硬链接、owner/写权限不安全、内容损坏或非规范，以及端口或 bridge 目录记录过期。
该文件不含凭据，但其完整性用于授权安全恢复遗留的 bridge lock，因此 Motrix 不会静默覆盖
存在冲突的记录。

首先停止所有使用同一 `/data` 挂载的容器：

```bash
docker compose down
```

然后在 Docker 宿主上检查该文件。它必须属于配置的 runtime UID，group 和 other 不得有
写权限，通常应为 `0600`。NAS ACL 继承的 group/other 只读权限可以保留。若 reason 是
`binding-owner-mismatch` 或 `binding-insecure-mode`，应修正宿主 owner 或去掉 group/other
写权限。若记录过期或损坏，重启前先将其保留为备份：

```bash
mv ./motrix-data/.motrix-server-bridge-owner.json \
  ./motrix-data/.motrix-server-bridge-owner.json.bak
docker compose up -d --wait
```

Motrix 在持有 Web 控制面端口后会创建新的 `0600` 记录。在 `/healthz` 和 MDXP
`/discovery` endpoint 都正常前请保留备份。不要手动删除 `/data/bridge/` 下的文件；遗留
bridge lock 的恢复会把该 ownership 记录与已绑定的 Web listener 共同作为证明。

## 环境变量参考

| 变量 | 镜像默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 容器内 Web/API 监听端口 |
| `MOTRIX_DATA_DIR` | `/data` | 必须为可写绝对路径 |
| `MOTRIX_TEMP_DIR` | `/data/tmp` | 必须为可写绝对路径 |
| `MOTRIX_DEFAULT_SAVE_DIR` | `/downloads` | 默认用户资源目录 |
| `MOTRIX_ALLOWED_SAVE_DIRS` | `/downloads` | 以冒号分隔、由服务端强制执行的根目录 |
| `MOTRIX_PLUGIN_DIR` | `/data/plugins` | 可写且持久化的用户插件根目录 |
| `MOTRIX_BUILTIN_PLUGIN_DIR` | `/app/builtin-plugins` | 只读内置插件根目录 |
| `MOTRIX_PLUGIN_IMPORT_DIRS` | 空 | 以冒号分隔的已挂载插件包根目录 |
| `MOTRIX_PLUGIN_INSTALL_URLS` | 空 | 声明式启动插件来源 |
| `MOTRIX_ALLOW_UNMANAGED_PLUGINS` | `false` | 允许没有安装来源记录的插件目录 |
| `MOTRIX_OPERATOR_TOKEN` | 自动生成文件 | operator 控制面凭据 |
| `MOTRIX_SECRETS_SEED` | 自动生成 lockbox | 64 位十六进制插件 secret 密钥 |
| `MOTRIX_ARIA2_RPC_LISTEN_ALL` | `false` | 显式开启带鉴权、面向所有接口的 aria2 RPC listener；Docker 端口发布仍需单独配置 |
| `MOTRIX_TORRENT_BODY_LIMIT_MIB` | `8` | 种子 JSON 请求上限，单位 MiB，取值为 2–64 的整数；同步用于受管 aria2 RPC，重启后生效 |
| `MOTRIX_WEB_BIND_IP` | Compose：`0.0.0.0` | 发布 Web 8080 端口的宿主地址；通过 `MOTRIX_BIND_IP` fallback |
| `MOTRIX_MDXP_BIND_IP` | Compose：`0.0.0.0` | 发布 MDXP 16801 端口的宿主地址；通过 `MOTRIX_BIND_IP` fallback |
| `MOTRIX_BIND_IP` | Compose：`0.0.0.0` | 向后兼容的共享宿主发布 fallback |
| `MOTRIX_MDXP_HOST` | runtime：`127.0.0.1`；Compose：`0.0.0.0` | 容器内 MDXP listener，不是宿主发布地址 |
| `MOTRIX_MDXP_PORT` | `16801` | MDXP 监听端口；`0` 表示不使用固定发布端口 |
| `MOTRIX_PUBLIC_URL` | 未设置 | 可选的外部可访问 Web 审批 URL，不是 MDXP URL；未设置时扩展配对使用本机终端，除非明确授权管理界面 HTTP |
| `MOTRIX_REMOTE_EXTENSION_ENABLED` | `false` | 显式开启浏览器扩展使用的四条远程 MBP1 路由 |
| `MOTRIX_REMOTE_EXTENSION_PUBLIC_URL` | 未设置 | Motrix Extension 中应填写的准确 WS/WSS Server 地址 |
| `MOTRIX_ALLOW_INSECURE_OPERATOR_HTTP` | `false` | 在可信局域网显式接受 operator 凭据和管理流量暴露风险；不可信网络绝不能开启 |
| `MOTRIX_FFMPEG_PATH` | 自动探测 | 可选的 FFmpeg 绝对路径 |
| `MOTRIX_HOST_LANGUAGE` | 系统设置 | Server/插件语言覆盖值 |
| `LOG_LEVEL` | `info` | 输出到容器 stdout 的 Pino 日志级别 |

`MOTRIX_ARIA2_BIN`（`/app/bin/aria2c`）、`MOTRIX_EXTRA_DIR` 和
`MOTRIX_RENDERER_DIR` 由官方镜像固定。只有自定义镜像同时提供对应 artifact
时才应覆盖它们。

# Docker Server deployment

Motrix Server packages the Web UI and its sole download engine,
[taiji](https://github.com/motrixapp/taiji), in a non-root, multi-architecture
container image. The engine is built from locked sources and integration patches;
its build receipt verifies the binary and dependency notices. Tagged releases
publish the same image to both registries:

- Docker Hub: `docker.io/motrixapp/motrix-server`
- GitHub Container Registry: `ghcr.io/agalwood/motrix-server`

Docker Hub is the default in the included Compose files because NAS interfaces
usually discover and pull it with the least configuration. GHCR is an
equivalent GitHub-native mirror and a useful fallback. A `manifest unknown` or
404 before the first image-bearing release means that no public image has been
published yet; it is not a reason to build an unverified image from a fork.

## Image, architecture, and tag selection

Every release image includes `linux/amd64` and `linux/arm64`. Docker selects the
matching manifest automatically. Intel and AMD NAS devices use `amd64`; ARMv8
NAS devices use `arm64`. The image does not support 32-bit ARM.

| Reference | Behavior | Recommended use |
| --- | --- | --- |
| `:2.3.4` | Immutable release | Production and rollback |
| `:2.3` | Newest stable patch in 2.3 | Automatic patch upgrades |
| `:2` | Newest stable release in major 2 | Automatic minor and patch upgrades |
| `:stable` | Newest stable release | Users who explicitly want the stable channel |
| `:latest` | Same digest as `stable` | NAS UI default |
| `:2.3.4-beta.2` | Immutable prerelease | Evaluation only |

Prereleases never update `2.3`, `2`, `stable`, or `latest`. There are no
`edge` or `nightly` images. Both registries receive the same immutable manifest
digest before any floating tag is advanced.

For maximum reproducibility, pin the digest shown by the release or registry:

```bash
export MOTRIX_IMAGE='motrixapp/motrix-server@sha256:<manifest-digest>'
docker buildx imagetools inspect "$MOTRIX_IMAGE"
```

The manifest includes OCI source, revision, version, license, and documentation
labels, plus an SPDX SBOM and SLSA provenance. Tagged digests are signed through
GitHub Actions OIDC. For example:

```bash
VERSION=2.3.4
DIGEST='sha256:<manifest-digest>'
cosign verify \
  --certificate-identity "https://github.com/agalwood/Motrix/.github/workflows/release.yml@refs/tags/v${VERSION}" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "docker.io/motrixapp/motrix-server@${DIGEST}"
```

### TLS trust-store lifecycle

The official image installs Alpine's `ca-certificates` bundle when the image is
built and points the fork at `/etc/ssl/certs/ca-certificates.crt` through
`SSL_CERT_FILE`. Motrix therefore does not create a long-lived CA snapshot in
`/data`; recreating the container uses the trust store shipped by the new image.

An already-running immutable container cannot update that image-layer bundle.
Pull and recreate from maintained image releases as part of normal patching. A
custom deployment that needs an independent CA lifecycle may mount a refreshed
PEM bundle read-only and set `SSL_CERT_FILE` to that mounted path.

## Persistent storage contract

A usable deployment has two independent writable mounts. The container root
filesystem can and should remain read-only.

| Container path | Purpose | Back up? |
| --- | --- | --- |
| `/data` | SQLite database, settings, taiji session and DHT state, torrent metadata, operator token, plugin packages/state/logs, and plugin secret lockbox | Yes |
| `/downloads` | Completed and in-progress HTTP, BT, and magnet resources | According to your data policy |

Do not combine these paths with the container layer. Recreating a container
without both mounts loses state or downloaded data. Keeping them separate lets
you back up the small, consistency-sensitive `/data` tree independently of
large downloads.

## Generic Docker Compose: bind mounts

The included [`compose.yaml`](../compose.yaml) pulls the Docker Hub image. It is
suitable for Docker Compose and NAS "Project" import: it has no local build,
fixed container name, privileged mode, or host-specific Docker behavior.

Create the directories and make their numeric owner match the non-root user
that the container will run as:

```bash
mkdir -p motrix-data downloads

# Use a dedicated non-root account. These commands use the current user.
export MOTRIX_UID="$(id -u)"
export MOTRIX_GID="$(id -g)"
chown "$MOTRIX_UID:$MOTRIX_GID" motrix-data downloads

export MOTRIX_PUBLIC_URL='http://nas.example.lan:8080'
docker compose pull server
docker compose up -d --wait
docker compose ps
```

Use `sudo chown` if the current administrator does not own the directories.
Never set the runtime UID to `0` or enable privileged mode just to bypass a
mount permission error. Docker Desktop generally handles bind-mount ownership
without an explicit `chown`.

`MOTRIX_IMAGE` may select GHCR, a SemVer tag, or a digest without editing the
Compose file:

```bash
export MOTRIX_IMAGE='ghcr.io/agalwood/motrix-server:2.3.4'
docker compose up -d --wait
```

## Generic Docker Compose: named volumes

Use [`compose.named-volumes.yaml`](../compose.named-volumes.yaml) when the NAS
should manage storage locations and backups. Docker initializes both volumes
with the image's UID/GID 1000 ownership:

```bash
export MOTRIX_PUBLIC_URL='http://nas.example.lan:8080'
docker compose -f compose.named-volumes.yaml pull server
docker compose -f compose.named-volumes.yaml up -d --wait
```

Do not add `--volumes` to `docker compose down`: that option deletes the named
volumes. Bind mounts are usually easier when downloads must also appear in a
NAS shared folder.

## Network publication modes

The listeners inside the container and the ports published on the Docker host
are separate boundaries. The Web/API process listens on `0.0.0.0:8080` inside
the container, and the Compose files set the internal MDXP listener to
`MOTRIX_MDXP_HOST=0.0.0.0` on port 16801. Those container-wide listeners let
Docker forward traffic; they do not by themselves make either service public.
The host addresses in Compose `ports` decide which host interfaces can reach
them.

The standard direct-LAN configuration keeps the existing defaults: both host
ports bind to `0.0.0.0`, so trusted LAN devices can reach the Web service on
8080 and MDXP on 16801. The publication controls are independent:

| Compose variable | Controls | Default and fallback |
| --- | --- | --- |
| `MOTRIX_WEB_BIND_IP` | Host address publishing container port 8080 | `MOTRIX_BIND_IP`, then `0.0.0.0` |
| `MOTRIX_MDXP_BIND_IP` | Host address publishing container port 16801 | `MOTRIX_BIND_IP`, then `0.0.0.0` |
| `MOTRIX_BIND_IP` | Compatibility fallback for both services | `0.0.0.0` |

Existing deployments that set only `MOTRIX_BIND_IP` keep the same behavior.
New deployments can bind the services differently, for example publishing the
Web UI on a LAN address while keeping MDXP on host loopback. Do not change the
container's `MOTRIX_MDXP_HOST` to `127.0.0.1`: that loopback belongs to the
container, so Docker port forwarding and other containers cannot reach it.

### Raw taiji RPC opt-in

The taiji engine RPC endpoint is separate from the Motrix Web/API and MDXP
services. It stays on loopback (`127.0.0.1`) by default. Set
`MOTRIX_TAIJI_RPC_LISTEN_ALL=true` only when an external taiji RPC client must
reach the engine. The Server refuses this mode when the RPC secret is empty;
verify the RPC port and secret in **Settings > Advanced** before restarting.
Browser integrations should prefer the Motrix extension and MDXP.

The included Compose files pass this opt-in to the container but intentionally
do not publish port 16800. A client in the same Compose network can connect to
`http://server:16800/jsonrpc` after the opt-in is enabled. For a client on the
Docker host, save this explicit override as `compose.taiji-rpc.yaml`:

```yaml
services:
  server:
    ports:
      - "127.0.0.1:16800:16800"
```

Then recreate the service with both the listener and publication enabled:

```bash
export MOTRIX_TAIJI_RPC_LISTEN_ALL=true
docker compose -f compose.yaml -f compose.taiji-rpc.yaml up -d --wait
```

To reach it from a trusted LAN, replace the host-side `127.0.0.1` in the
override with the NAS's specific LAN address and permit that port in the host
firewall. If the RPC port was changed in Motrix settings, update both sides of
the mapping. Configure the external client with the same RPC secret; taiji
expects it as a `token:<secret>` authentication parameter. Raw taiji RPC is
not governed by Motrix's operator authentication or download-path policy;
possession of the RPC secret effectively grants control of the download
engine. It is also not TLS-protected, so never publish it directly to the
public Internet. Prefer a private Docker network, host loopback, VPN, or
another authenticated encrypted tunnel.

### Torrent upload size

Torrent creation requests accept **8 MiB** by default. Set
`MOTRIX_TORRENT_BODY_LIMIT_MIB` to an integer from **2 to 64** and restart the
server when larger metainfo files are needed. For example, with either supplied
Compose file:

```bash
export MOTRIX_TORRENT_BODY_LIMIT_MIB=16
docker compose -f compose.yaml up -d --wait
```

This counts the complete UTF-8 JSON request, including Base64 and options;
an 8 MiB request holds slightly less than 6 MiB of original `.torrent` bytes.
The larger budget applies only to torrent payloads sent to
`/rpc/command/command:createTask` and `/rpc/command/command:addTorrentTask`.
Other RPC requests retain their 2 MiB limit. Oversized requests return HTTP 413.
At most two large or unknown-length torrent requests are admitted concurrently;
additional requests return HTTP 429. Request reception has a 120-second timeout.

Motrix starts its managed taiji with the same `--rpc-max-request-size` budget.
An independently managed engine or reverse proxy needs a matching limit; for
Nginx, set [`client_max_body_size 16m;`](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)
in the `server` or `location` block serving the Web API when using the example
above. MDXP and plugin package upload limits are independent of this setting.

These are product resource limits, not torrent format requirements:
[BEP 3](https://www.bittorrent.org/beps/bep_0003.html) and
[BEP 52](https://www.bittorrent.org/beps/bep_0052.html) do not specify a universal
metainfo file size ceiling. The existing parser still caps Base64 at 50 MiB
(37.5 MiB of original bytes), even with the 64 MiB request setting.

### Reverse proxy on the Docker host

The included [`compose.reverse-proxy.env`](../compose.reverse-proxy.env) binds
both published origin ports to the Docker host's loopback. It is intended for a
reverse proxy running on that host:

```bash
export MOTRIX_PUBLIC_URL='https://motrix.example.com'
docker compose --env-file compose.reverse-proxy.env -f compose.yaml pull server
docker compose --env-file compose.reverse-proxy.env -f compose.yaml up -d --wait
```

For named volumes, replace `-f compose.yaml` with
`-f compose.named-volumes.yaml`. Configure the host proxy with separate
upstreams for `127.0.0.1:8080` (Web UI/API) and `127.0.0.1:16801` (MDXP HTTP and
SSE), and preserve cookies, authorization headers, and streaming responses.
The environment file only restricts host publication: it does not enable TLS,
disable either service, or disable pairing. TLS certificates and proxy routing
remain operator configuration.

### Reverse proxy in another container

When the proxy is a container on the same user-defined Docker network, the
safer design is to omit `ports` from the Motrix service entirely. Route the
proxy to `server:8080` and `server:16801` over that private network, and publish
only the proxy's TLS entry point. Merely binding Motrix to host loopback still
publishes origin ports and is unnecessary for this topology.

The repository does not include a runnable container-proxy Compose example,
because certificate mounts, proxy image, hostnames, and whether MDXP uses a
separate origin are deployment-specific. Start from the base service contract,
remove its two `ports` entries in your deployment Compose, and keep both
internal listeners on `0.0.0.0` so the proxy container can reach them.

## Synology DSM 7 Container Manager

DSM labels can vary slightly between Container Manager updates, but the
deployment model is the same:

1. Install **Container Manager** from Package Center.
2. In File Station, create a project directory such as
   `/volume1/docker/motrix`, with `motrix-data` and `downloads` below it. You may
   instead make `downloads` a separate shared folder and replace the left side
   of that bind mount in `compose.yaml` with its absolute path.
3. Choose a dedicated, non-administrator DSM account. Determine its numeric
   UID/GID with `id <account>` over an administrator SSH session, then give that
   numeric owner write access to both directories. Set `MOTRIX_UID` and
   `MOTRIX_GID` to the same values. DSM ACL access alone does not repair a
   mismatched Unix owner inside every container setup.
4. In **Container Manager > Project**, create a project using that directory
   and import or paste `compose.yaml`. Set `MOTRIX_PUBLIC_URL` to the browser URL
   that other devices will use, for example `http://nas-name:8080`. Set any
   changed ports or UID/GID values in the Project environment or substitute
   literal values before import.
5. Build/start the Project. Container Manager should pull
   `motrixapp/motrix-server:latest`; it must not display a local image build.
6. Wait for the service to become healthy, open the Web URL, and read
   `motrix-data/operator-token` from an administrator shell to unlock it.

Do not enable "high privilege", mount the Docker socket, or grant access to the
whole NAS filesystem. If DSM's reverse proxy runs in the host network context,
use `compose.reverse-proxy.env` so both origins bind to host loopback. If the
proxy cannot reach host loopback, bind each required origin to a selected NAS
address with `MOTRIX_WEB_BIND_IP` and `MOTRIX_MDXP_BIND_IP`, then restrict both
ports with the DSM firewall.

## fnOS Docker/Compose

On fnOS, install Docker from the app store, then use its Compose/Project view:

1. Create an application directory with separate `motrix-data` and `downloads`
   directories in Files. Do not put either directory on temporary container
   storage.
2. Give both directories to a dedicated non-root numeric UID/GID. Use those
   numbers for `MOTRIX_UID` and `MOTRIX_GID`; do not work around a mismatch by
   running as root.
3. Create a Compose project from [`compose.yaml`](../compose.yaml). The relative
   mounts resolve below the selected project directory. If fnOS only accepts
   pasted YAML, replace `${...}` entries with the desired literal values or add
   the same values through its environment editor.
4. Use `motrixapp/motrix-server:latest` for stable automatic upgrades, or an
   immutable SemVer tag for controlled upgrades. Docker chooses `amd64` or
   `arm64` from the manifest.
5. Set `MOTRIX_PUBLIC_URL`, verify ports 8080 and 16801 are not already used,
   start the project, and wait for the health status before opening the Web UI.

fnOS share permissions and the container's Unix UID/GID must both allow writes.
If downloads appear in the container but not in Files, inspect the left-hand
bind path and confirm it points to the intended fnOS storage pool.

## Docker run

This is equivalent to the bind-mount Compose deployment:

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

The image already defines its health check, non-root user, data paths, and
graceful `SIGTERM` behavior. In this command,
`MOTRIX_MDXP_HOST=0.0.0.0` controls the listener inside the container, while
the two `-p` options publish those container ports on the Docker host.

## Web, MDXP, token, and HTTPS boundaries

The default addresses are different services:

| Address | Purpose |
| --- | --- |
| `http://NAS_HOST:8080` | Web UI, operator RPC/API, and `GET /healthz` |
| `http://NAS_HOST:16801` | MDXP client base; unary `POST /mdxp`, event stream `GET /mdxp/events`, and CLI/agent device-code pairing |

`MOTRIX_PUBLIC_URL` is the externally reachable **Web approval URL** returned to
device-code clients. It has no localhost default: set it explicitly whenever a
remote client must pair, and do not advertise `localhost`, `127.0.0.1`, or
`0.0.0.0` to a client on another machine. Use the Web port or its reverse-proxy
URL, not the MDXP port. Leaving it unset does not disable pairing, but the
client cannot receive a useful approval URL from the server.

`MOTRIX_PUBLIC_URL` also determines the accepted browser origin for the
`/rpc/events` event connection. The browser URL must match its scheme, hostname,
and port. Accessing a LAN IP after configuring an HTTPS hostname can allow HTTP
operations while rejecting live events. A reverse proxy must forward WebSocket
Upgrade requests and preserve the correct Host and protocol information.

When the event connection is unavailable, WebUI retains the task list and updates
it over HTTP every 5 seconds while the page is visible. The dashboard engine tile
and downloads engine badge show periodic updates or a connection problem; this
does not mean the download engine has stopped. For an access-address mismatch,
use the configured URL or correct `MOTRIX_PUBLIC_URL` and restart the container.
Browser WebSocket errors and `operator event connection rejected` in container
logs provide additional diagnostics.

On first start,
Motrix generates `/data/operator-token` at mode `0600`. With bind mounts, read
it with:

```bash
cat motrix-data/operator-token
```

The same token is reused across restart and image replacement. You may set
`MOTRIX_OPERATOR_TOKEN` instead, but environment variables are visible in
container metadata; the generated file is the safer single-host default.

After signing in, open **Settings → Advanced → Access password → Change password**
and enter the current password, new password, and confirmation in the dialog,
then select **Update password** in the footer. Alternatively, run the
CLI inside the running container; input is hidden and requested twice:

```bash
docker compose exec server motrix-admin token set
```

Scripts can provide one line through standard input, keeping the token out of
command arguments and shell history:

```bash
docker compose exec -T server motrix-admin token set --stdin --json < /secure/new-token.txt
```

Weak tokens produce a warning but can still be saved. There is no required mix
of uppercase, lowercase, numbers, or symbols; Unicode and spaces are supported.
Only blank values, control characters, and inputs longer than 1,024 UTF-16 code
units are rejected. The CLI removes one trailing line ending from stdin and
preserves spaces in the token. The new token atomically replaces `operator-token`
at mode `0600`, takes effect immediately, and survives restarts. The old token and
other sessions stop working. A Web change keeps the current browser session;
a CLI change signs out all existing sessions. Downloads are not removed or
interrupted. If a network failure leaves the outcome uncertain, read the token
file on the host before retrying. A forgotten token can also be recovered from
that file without clearing download data.

When `MOTRIX_OPERATOR_TOKEN` is set, Web and CLI explain that the credential is
deployment-managed. Change the environment variable and restart the server;
it always takes precedence over the file. Native fnOS and Synology packages
continue to authenticate through NAS accounts and do not expose a separate
administrator-token setting.

Login and HTTP credential verification are limited by connection source IP:
after 20 failures within a minute, verification pauses until the window expires.
Clients behind a reverse proxy may share the same source IP. Ordinary ASCII
tokens still support Bearer authentication. Tokens containing spaces or non-ASCII
characters support HTTP Basic with an empty username; the CLI selects this automatically.

If the Web approval URL is unavailable, an operator connected over SSH can
approve the exact device code from inside the running container. The command
uses the existing operator credential over container loopback; it never prints
that credential or the client token:

```bash
docker compose exec server motrix-admin pairing pending
docker compose exec server motrix-admin pairing approve ABCD-EFGH
```

To reject a request instead:

```bash
docker compose exec server motrix-admin pairing deny ABCD-EFGH
```

Browser Extensions use a separate code-entry handshake. To pair using only the
container terminal, enable the remote Extension listener and configure its exact
WS/WSS address; `MOTRIX_PUBLIC_URL` is optional:

```bash
export MOTRIX_REMOTE_EXTENSION_ENABLED=true
export MOTRIX_REMOTE_EXTENSION_PUBLIC_URL='ws://nas.example.lan:16801'
```

Recreate the container with the updated environment, start pairing in the
Extension, then run:

```bash
docker compose exec server motrix-admin extension pair
```

Select the request you initiated and type its displayed code into the Extension.
The command requires an interactive terminal for input, output and errors; do not
use `-T`, pipes, redirection or `--json`. Codes are never printed in service logs
or the ordinary `pairing pending` list. The original 120-second deadline is not
extended. Closing the terminal view does not approve or deny the request; if a
request disappears, check the Extension for its outcome. Terminal recording can
capture the code, so use a trusted administrator session.

Without a configured HTTPS operator URL or explicit
`MOTRIX_ALLOW_INSECURE_OPERATOR_HTTP=true`, the Web UI receives no Extension
pairing codes; use the interactive command. To show codes in the Web UI, configure
HTTPS or explicitly authorize trusted-LAN HTTP. When the public Web URL is
omitted, existing same-origin Web checks use the request Host and protocol.
The Web and Extension addresses may use different hosts and ports; if a Web URL
is configured, access the Web UI at that URL for its event connection.


Start pairing on the client first, then enter the code shown by that client.
The command intentionally has no approve-latest, approve-all, remote endpoint,
or token argument. Web approval remains available and is the normal path; this
is an optional local operator path for headless or recovery deployments.

Plain HTTP can be appropriate for the ordinary Web UI on a trusted LAN. Remote
browser-Extension pairing is stricter because the operator UI carries a
long-lived operator token and pairing codes. To enable it with direct LAN HTTP,
set all four values explicitly:

```bash
export MOTRIX_REMOTE_EXTENSION_ENABLED=true
export MOTRIX_REMOTE_EXTENSION_PUBLIC_URL='ws://nas.example.lan:16801'
export MOTRIX_PUBLIC_URL='http://nas.example.lan:8080'
export MOTRIX_ALLOW_INSECURE_OPERATOR_HTTP=true
```

Motrix then keeps Origin/CSRF and cookie protections active, emits a startup
warning, and prints the exact Extension Server address. Do not enable this HTTP
exception on the Internet or an untrusted LAN: the operator token, pairing
codes, session cookies, and administrator traffic remain visible to an on-path
attacker. For those networks, TLS termination at a trusted reverse proxy
**and** firewall protection for the origin ports are required. Proxy port
8080 as the Web origin and preserve cookies, authorization headers, and
streaming responses. MDXP is a separate HTTP/SSE service: remote clients need a
TLS-enabled proxy/upstream to port 16801 as well. Forwarding only port 8080 does
not publish MDXP, and forwarding only 16801 does not serve the approval UI.
These protections must not be implemented by disabling pairing; remote
CLI/agent and browser-Extension pairing remain operator-approved workflows.

## Logo menu in the Web UI

Open the **Motrix** logo at the upper left for About, Settings, File, Task, Help,
and **Sign out**. Narrow screens show one menu level at a time; use **Back**,
Left Arrow, or Escape to return to the parent level.

- **New Task** opens links; **New BitTorrent Task** opens the torrent form.
  **Open Torrent File** reads `.torrent` files from the device running your
  browser, supports multiple files, and lets you review each before submitting.
  The download destination is a path on the Server. See [torrent upload
  size](#torrent-upload-size) for the configurable request limit.
- **File → Create Torrent File…** creates a torrent from a file or folder on
  the Server. Choose a readable source inside the configured download roots
  and select **v1** (default), **v2** or **Hybrid (v1 + v2)**. Select **Create**
  to review the size, piece count and info hashes. **Save .torrent** downloads
  the metainfo to your browser. Enable **Start seeding after saving** to verify
  and seed the original files on the Server; otherwise no download task is added.
- Pause, resume, remove, and queue commands apply to the committed selection
  in the current filtered downloads list. **Select all tasks** includes rows
  outside the visible viewport. Changing the selection or filter cancels a
  pending selection command.
- **Pause All** and **Resume All** affect the whole instance. **Clear stopped
  task records** confirms the current completed, error, and removed records
  and keeps downloaded files. Newly stopped tasks are left for a later clear.
- Closing an edited task form asks before discarding the draft. A submission
  in progress keeps its form open. Temporary disconnections preserve drafts
  and disable remote task commands until a fresh connection and snapshot return.
- **Sign out** is shown for browser cookie sessions. Confirmation ends that
  session in all tabs sharing its cookie and clears their private UI state.
  Server downloads continue; independent browser sessions and Bearer clients
  stay connected. Network failures alone do not sign you out.

Browser shortcuts such as Ctrl/Cmd+N, L, O, and B keep their browser behavior.
Task selection and removal shortcuts operate only within the focused downloads
list, and text inputs retain their editing shortcuts.

## Download paths and plugins

The image defaults are:

```text
MOTRIX_DATA_DIR=/data
MOTRIX_TEMP_DIR=/data/tmp
MOTRIX_PLUGIN_DIR=/data/plugins
MOTRIX_DEFAULT_SAVE_DIR=/downloads
MOTRIX_ALLOWED_SAVE_DIRS=/downloads
HOME=/data/home
TMPDIR=/data/tmp
```

Startup creates and write-tests the data, temporary, torrent, home, plugin, and
download directories. A missing, read-only, or wrongly owned mount fails with
the affected absolute path. Every task save directory is checked again when
the task is created. `MOTRIX_ALLOWED_SAVE_DIRS` is a colon-separated list of
absolute, mounted roots; canonical path checks reject traversal and symlink
escapes.

To add an archive root, mount and allow it together:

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

### Choosing a folder in the Web UI

The folder controls in Add links, Add torrent, and **Settings → Downloads** open a
server folder picker. Its paths belong to the server: with the example mounts,
`/downloads/Movies` maps to `./downloads/Movies` on the Docker host. A browser
on another computer does not browse that computer’s local folders.

Single-click a folder to select it, or double-click to enter it. The list shows
only immediate child folders. Use Back, Forward, Up one level, or a breadcrumb
to navigate; use Go to folder to enter an exact absolute path. The Location sidebar
groups accessible common places, allowed roots, favorite folders and recent
folders. Common places include the default directory, the server user’s home,
existing Desktop/Documents/Downloads directories, and the filesystem root when
allowed. On narrow screens, Location becomes a grouped menu. Up stops at the
current allowed root. Open **View options → Show hidden folders** in the toolbar
to include names beginning with a dot.

The same **View options** menu sorts folders by **Name** or **Date modified**,
in ascending or descending order. Name sorting treats numbers naturally, such
as folder2 before folder10. Your browser remembers the choice. Sorting keeps
the selected folder and changes only the loaded list, without another server
request. Unknown modification times stay last; if the list is incomplete,
sorting applies to the folders currently shown.

Select folder chooses the highlighted child, or the current folder when no
child is selected. Cancelling leaves the original form value unchanged. The
selection is checked again by the server; submitting a download or applying
settings remains a separate action. Browsing and selecting do not create
folders.

Add links and Add torrent also have a Directory history button beside Browse.
Choose a favorite or recent path there to fill the form directly. This does not
start a download. The desktop App offers the same history menu and keeps its
system-native Browse dialog.

Open **Settings → Downloads** and choose the **Default download folder** under
**Save folders**. Below it, you can add or remove favorites, promote a recent
folder, delete one recent record, or clear the displayed recent records.
Save applies these edits with the other download settings. Cancel discards them.
The history menu’s **Manage directories** entry opens the same folder controls
with Save and Cancel.
Removing records never deletes folders or downloads. Concurrently added records
are preserved when saving your edits.
If a save fails, the form keeps your edits. You can retry or change the values
and save again; a delayed response from the earlier save will not overwrite the
later choice. A failed response can follow a saved update, so Cancel does not
undo a save that the server already committed.
Favorite folders are limited to 20; the 10 most recent folders appear newest
first. AddTask folder confirmations and directories used by successful
AddTask submissions update recent history. Choosing a default folder in
**Settings → Downloads** does not add it to recent history. Cancelling the
folder picker adds no record. Cancelling AddTask afterward leaves a confirmed
folder choice in the history. Adding a favorite in the manager does not itself add
a recent record. Headless/CLI downloads are not automatically imported into
this UI history.

Favorite and recent records belong to the Motrix instance: they persist in
app settings on Desktop and on the server for Web clients. Connected clients
receive updates, and reconnecting reloads the current records. The Web history
menu and folder sidebar only offer paths still permitted and accessible on the
server. The manager retains saved records so unavailable paths can be removed.
The star in the Web picker immediately adds or removes the folder currently being
browsed, while keeping the directory list and current position stable.
These operations do not change the default save directory.

The keyboard follows the browser computer’s operating system, independently of
the server. With focus in the list:

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Select a folder | Up / Down | Up / Down |
| First / last folder | Home / End | Home / End |
| Move by a visible page | Page Up / Page Down | Page Up / Page Down |
| Enter the selected folder | Command + Down | Enter |
| Up one level | Command + Up | Alt + Up, or Backspace |
| Confirm selection | Return | Tab to Select folder, then Enter |
| Edit the current path | `/`, or Command + Shift + G if the browser delivers it | `/` |
| Go to Home / Desktop / Documents, when available | Command + Shift + H / D / O | Use Location |

Type a folder-name prefix to select a match. Tab and Shift + Tab move between
controls. In the path editor, Enter navigates and Escape cancels editing; Escape
outside an editor closes the picker. Browser-reserved shortcuts keep their
browser behavior.

Use New folder at the bottom-left to create one folder inside the current
location. Enter a name
and press Enter or Create; Escape cancels the name editor. After creation, the
new folder is selected so it can be confirmed immediately. **A created folder
remains on the server even if you later cancel selection.** A conflict or
permission error keeps the name available for correction. If the server’s
response is lost, refresh and check the list before trying to create again.

Very large folders may show an incomplete-list notice. Enter the exact path to
reach a folder omitted from the list. Permission checks use the server process
user and may fail on a read-only mount or a NAS ACL. The allowlist rejects path
traversal and static symlink escape. As with saving downloads, portable path
checks do not protect against a hostile local process replacing directory
ancestors at the same time; restrict write access to the mounted directory
hierarchy accordingly.

Built-in plugins are read-only under `/app/builtin-plugins`. User-installed
packages, provenance, grants, configuration, logs, encrypted secrets, and
enablement state persist under `/data`. Web uploads of `.moext` packages and
normal registry/URL installs therefore survive a container replacement.

Operator-managed options are:

- `MOTRIX_PLUGIN_IMPORT_DIRS`: colon-separated, explicitly mounted read-only
  roots containing local packages.
- `MOTRIX_PLUGIN_INSTALL_URLS`: comma-separated or JSON-array HTTPS,
  `github:owner/repository`, or `registry:plugin.id` startup sources. Any failed
  source stops startup with its reason.
- `MOTRIX_ALLOW_UNMANAGED_PLUGINS=true`: allows manually copied plugin folders;
  it is off by default and unnecessary for normal installation.
- `MOTRIX_SECRETS_SEED`: optional 64-hex secret from an orchestrator secret
  store. Otherwise `/data/secrets.lockbox` is generated and persisted.

To choose video quality and subtitles in the Web UI, provide yt-dlp on the service’s PATH or set `MOTRIX_YT_DLP_PATH` inside the container, then enable it in **Settings → Integration**. See [Quality and subtitles in New Task](ytdlp-media-downloads.md#quality-and-subtitles-in-new-task).

The official image does not include FFmpeg. Browser Extension HLS/DASH downloads,
separate audio/video merging, and plugins that require FFmpeg need an executable
inside the container. In **Settings → Integration → Media Tools**, click
**Install FFmpeg**, then **Install**. The server downloads the Motrix build for
its platform, verifies the files, and installs them under
`/data/binaries/ffmpeg-verified`. The Web UI shows download progress. You can
cancel the download or retry if it fails. A failed check leaves the previous
installation intact.

To download FFmpeg through a proxy, enable the proxy in **Settings → Network → Proxy**, select **App updates and tool installation**, and save. The proxy must be reachable from the container.

Installation requires write access to the data directory and outbound HTTPS
access to GitHub releases. The files persist with the `/data` volume. Motrix’s
FFmpeg executables are distributed under GPL-2.0-or-later. The release archive
includes the licenses of the bundled components. [Build and license details](https://github.com/motrixapp/ffmpeg-static#ffmpeg-disclaimer)

Alternatively, use a derived image with Alpine's `ffmpeg`
package and `MOTRIX_FFMPEG_PATH=/usr/bin/ffmpeg`. A compatible executable in
`/data/binaries/ffmpeg` or a custom path configured in the Web UI also works.
Open **Settings → Integration → Media Tools** and check the FFmpeg version. Under **Advanced options**, you can see which source is active and how many sources Motrix checked. Then click **Rescan** in the Extension. The Server refreshes its media capabilities without
requiring a restart; installing FFmpeg only on the browser's computer does not
make it available inside the container.

## Upgrade, rollback, backup, and restore

**Settings → About** can check for new Server versions using the same stable
and beta release feeds as the desktop app. The selected channel and automatic
startup checks are saved in settings. Checks compare against the running
Server version and never offer a downgrade. When a newer version is available,
open its release notes and update the deployment manually. The Server does not
download installers, replace application files, or restart to install an update.

Before an upgrade, record the current image digest and back up `/data`. Stop the
service for a filesystem-level backup so SQLite and the taiji session are
consistent:

```bash
docker compose stop server
tar -C . -czf "motrix-data-$(date +%Y%m%d).tar.gz" motrix-data
docker compose start server
```

Then pull and replace only the container:

```bash
docker compose pull server
docker compose up -d --wait
docker compose ps
```

The two mounts, generated operator token, downloads, taiji state, and installed
plugins remain. For controlled upgrades, set `MOTRIX_IMAGE` to an immutable
SemVer tag or digest before pulling. Treat a new major version as a compatibility
boundary and read its release notes.

To roll back, select the previous immutable tag/digest and recreate the service.
If the newer version migrated persistent state, stop Motrix and restore the
matching `/data` backup before starting the older image; do not assume an older
binary can read state written by a newer release. Restore `/downloads` only when
your download backup policy requires it. Keep the database, operator token, and
`secrets.lockbox` from the same backup generation.

## Health, diagnostics, and troubleshooting

`GET /healthz` is public and succeeds only after the HTTP service and taiji are
ready. Detailed diagnostics require the operator token:

```bash
TOKEN="$(cat motrix-data/operator-token)"
curl --fail http://127.0.0.1:8080/healthz
curl --fail \
  --header "Authorization: Bearer ${TOKEN}" \
  http://127.0.0.1:8080/api/diagnostics
docker compose logs --tail=200 server
```

Diagnostics report engine status, effective storage paths, allowed download
roots, runtime UID, plugin installation/secret-store status, and FFmpeg
detection.

| Symptom | Check and correction |
| --- | --- |
| Pull returns 404 or `manifest unknown` | Confirm the repository/tag spelling and that an image-bearing release exists. Try the same immutable tag on the other registry; do not substitute a similarly named third-party image. |
| `no matching manifest` | Confirm the NAS is 64-bit `amd64` or `arm64` with `docker info`; 32-bit ARM is unsupported. |
| Startup reports `EACCES`, read-only, or a path failure | Compare `docker inspect ... .Config.User` with numeric ownership of both mounts. Correct ownership/ACLs; do not run privileged or as root. |
| Port is already allocated | Change `MOTRIX_HTTP_PORT` or `MOTRIX_MDXP_PUBLIC_PORT`, and update `MOTRIX_PUBLIC_URL` if the Web port changes. |
| Web UI is healthy but port 16801 refuses connections | Look for `bridge data ownership unavailable` and inspect its `stage` and `reason` fields. If ownership is ready, verify the MDXP publish address and all four remote Extension variables. |
| External taiji RPC client cannot connect | Confirm `MOTRIX_TAIJI_RPC_LISTEN_ALL=true`, a non-empty matching RPC secret, the correct 16800 mapping (or configured RPC port), and the host firewall. The standard Compose files do not publish this port. |
| Web UI opens but unlock fails | Read the current persistent `/data/operator-token`; do not use a token copied from another deployment. Verify the file is regular, contains a nonblank single-line token, and has mode `0600`; environment configuration takes precedence. Wait a minute after too many attempts. |
| Download directory is rejected or files are missing from the NAS share | Use an absolute container path below `MOTRIX_ALLOWED_SAVE_DIRS`; verify the intended host directory is mounted at that exact path and writable by the runtime UID/GID. |
| Plugin install fails | Inspect `/api/diagnostics` and logs, retain `/data`, confirm package/source trust and network/TLS access, and mount any `MOTRIX_PLUGIN_IMPORT_DIRS` explicitly. Do not enable unmanaged plugins for a normal `.moext`, URL, or registry install. |
| Container is unhealthy after an upgrade | Inspect logs and diagnostics, verify both mounts, then roll back to the recorded immutable image and matching `/data` backup. |

### Recover an invalid bridge ownership record

The Server logs a fixed `reason` when
`/data/.motrix-server-bridge-owner.json` cannot establish process ownership.
Reasons distinguish inaccessible metadata, a non-regular or multiply linked
file, owner or write-permission problems, malformed/non-canonical content, and
stale port or bridge-directory values. The record contains no credential, but
its integrity authorizes safe recovery of a stale bridge lock, so Motrix never
silently replaces a conflicting record.

First stop every container that uses the same `/data` mount:

```bash
docker compose down
```

Inspect the record on the Docker host. It must be owned by the configured
runtime UID, must not be writable by group or other users, and normally has
mode `0600`. Read-only group/other access inherited from a NAS ACL is accepted.
For `binding-owner-mismatch` or `binding-insecure-mode`, correct the host
ownership or remove group/other write access. For a stale or malformed record,
retain it as a backup before restarting:

```bash
mv ./motrix-data/.motrix-server-bridge-owner.json \
  ./motrix-data/.motrix-server-bridge-owner.json.bak
docker compose up -d --wait
```

Motrix creates a new `0600` record after it owns the Web control-plane port.
Keep the backup until both `/healthz` and the MDXP `/discovery` endpoint work.
Do not manually remove files below `/data/bridge/`; stale bridge-lock recovery
uses this ownership record and the already-bound Web listener as one proof.

## Environment reference

| Variable | Image default | Notes |
| --- | --- | --- |
| `PORT` | `8080` | Web/API listen port inside the container |
| `MOTRIX_DATA_DIR` | `/data` | Must be absolute and writable |
| `MOTRIX_TEMP_DIR` | `/data/tmp` | Must be absolute and writable |
| `MOTRIX_DEFAULT_SAVE_DIR` | `/downloads` | Default resource destination |
| `MOTRIX_ALLOWED_SAVE_DIRS` | `/downloads` | Colon-separated server-enforced roots |
| `MOTRIX_PLUGIN_DIR` | `/data/plugins` | Writable persistent user-plugin root |
| `MOTRIX_BUILTIN_PLUGIN_DIR` | `/app/builtin-plugins` | Read-only built-in plugin root |
| `MOTRIX_PLUGIN_IMPORT_DIRS` | empty | Colon-separated mounted package roots |
| `MOTRIX_PLUGIN_INSTALL_URLS` | empty | Declarative startup plugin sources |
| `MOTRIX_ALLOW_UNMANAGED_PLUGINS` | `false` | Allow plugin directories without install provenance |
| `MOTRIX_OPERATOR_TOKEN` | generated file | Operator control-plane credential |
| `MOTRIX_SECRETS_SEED` | generated lockbox | 64-hex-character plugin secret key |
| `MOTRIX_TAIJI_RPC_LISTEN_ALL` | `false` | Opt in to an authenticated all-interface taiji RPC listener; Docker port publication is still separate |
| `MOTRIX_TORRENT_BODY_LIMIT_MIB` | `8` | Torrent JSON request limit in MiB; integer 2–64, also applied to managed taiji RPC; restart required |
| `MOTRIX_WEB_BIND_IP` | Compose: `0.0.0.0` | Host address publishing Web port 8080; falls back through `MOTRIX_BIND_IP` |
| `MOTRIX_MDXP_BIND_IP` | Compose: `0.0.0.0` | Host address publishing MDXP port 16801; falls back through `MOTRIX_BIND_IP` |
| `MOTRIX_BIND_IP` | Compose: `0.0.0.0` | Backward-compatible shared host-publish fallback |
| `MOTRIX_MDXP_HOST` | runtime: `127.0.0.1`; Compose: `0.0.0.0` | MDXP listener inside the container, not the host publish address |
| `MOTRIX_MDXP_PORT` | `16801` | MDXP listen port; `0` disables a stable published port |
| `MOTRIX_PUBLIC_URL` | unset | Optional externally reachable Web approval URL, not the MDXP URL; omitted Extension pairing uses the local terminal unless operator HTTP is explicitly allowed |
| `MOTRIX_REMOTE_EXTENSION_ENABLED` | `false` | Opt in to the four remote browser-Extension MBP1 routes |
| `MOTRIX_REMOTE_EXTENSION_PUBLIC_URL` | unset | Exact WS/WSS Server address entered in Motrix Extension |
| `MOTRIX_ALLOW_INSECURE_OPERATOR_HTTP` | `false` | Explicitly accept exposed operator credentials and traffic on a trusted-LAN HTTP deployment; never use on an untrusted network |
| `MOTRIX_FFMPEG_PATH` | auto-detect | Optional absolute FFmpeg path |
| `MOTRIX_HOST_LANGUAGE` | system setting | Server/plugin locale override |
| `LOG_LEVEL` | `info` | Pino log level written to container stdout |

`MOTRIX_TAIJI_BIN` (`/app/bin/taiji`), `MOTRIX_EXTRA_DIR`, and
`MOTRIX_RENDERER_DIR` are fixed by the official image. Override them only in a
custom image that provides the corresponding artifacts.

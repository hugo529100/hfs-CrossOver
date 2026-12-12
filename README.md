https://github.com/user-attachments/assets/e20bb494-cbe5-4669-9335-81035c084a2f




# CrossOver

CrossOver turns several HFS 3 servers into one private file-transfer mesh.

Each server that runs the plugin can discover the others on the LAN, pair automatically, exchange peer lists, mount each peer as a native folder in the root listing, browse that peer's files with the normal HFS page and fileshow viewers, mirror cut/copy clipboards into the peer's **native HFS clipboard**, and move files between servers by streaming them into a staging folder and handing the final local move/copy to **SafeMove**.

The user interface, settings labels, helper text, and messages are English.

```
Server A (master)                         Server B (master or slave)
┌─────────────────────────┐               ┌─────────────────────────┐
│ root listing            │  browse API   │ native HFS folder tree  │
│  📁 Server B            │ ────────────► │ folders/files as usual  │
│  (native page + proxy)  │               │ fileshow / viewers      │
│                         │               │                         │
│ cut/copy clipboard      │  signed API   │ native HFS clipboard    │
│ "Send to server…"       │ ◄───────────► │ Ctrl+V / Paste button   │
│                         │  staged file  │                         │
│ .crossover-part         │ ────────────► │ SafeMove publishes      │
│ source deleted last     │ ◄──────────── │ source delete request   │
└─────────────────────────┘               └─────────────────────────┘
```

![Remote server folders in the root listing](docs/root.png)

![Native remote folder page](docs/browse.png)

![Admin → Plugins → CROSSOVER tab](docs/preview.png)

## Requirements

- HFS 3.4.2 or newer (`apiRequired = 13.73`; verified on HFS 3.5.0-alpha2 / API 14).
- A normal HFS account with administrator rights for pairing and service operations.
- For LAN discovery: UDP port `39271` open between servers, or HTTP access to the HFS ports. HTTP scanning works when UDP is blocked.
- For cross-region servers: an HTTP/HTTPS URL reachable from the other server, and optionally a trusted TLS certificate.

## Install

1. Copy the whole `CrossOver` folder into HFS's `plugins` folder, next to `config.yaml`.
2. Add `CrossOver` to `enable_plugins` in `config.yaml`, or enable it on the HFS **Plugins** page.
3. Reload plugins or restart HFS.
4. Log in to HFS as an administrator and open the root folder.

The folder name is the plugin id. Do not rename it to `hfs-CrossOver`; the repository name is `hugo529100/hfs-CrossOver`, while the installed folder is `CrossOver`.

## Quick start (two LAN servers)

There is **no cluster key** to set. On **every** server:

1. Set **Server role** to `Master` or `Slave`.
2. Leave **Service account** empty to use the first administrator, or choose the administrator account that background peer requests should use.
3. Log in to HFS as an administrator and open the root folder.

LAN discovery, HTTP scanning, peer-list gossip, and the native clipboard bridge are always on. Within a few seconds a master discovers the other server, auto-pairs with it on the private LAN, and adds it to the root listing:

```
📁 Server B
```

It is a **native folder icon**. Clicking it performs normal HFS navigation into that folder: the same HFS page, breadcrumb, file list, sorting, and fileshow viewers are used. The plugin keeps a local mirror of the remote tree and proxies file bytes through this server, so the browser never redirects to the peer. Native Delete, Cut/Copy/Paste, and Rename are forwarded to the peer. The server's **Open** action in the admin CROSSOVER tab still offers username-mapped SSO when you want a real remote HFS page.

If the peer stays unpaired, open **Admin → Plugins → Installed → CROSSOVER → Servers** and click **Pair**; enter an administrator account on the peer. Pairing credentials are used once for SRP verification and are not stored.

If two servers use different administrator usernames, create the same username on the peer for SSO and clipboard mapping. Pairing credentials prove trust, but they do not change the role mapping: SSO always resolves the same username on the target server. Background peer requests use the configured **Service account** and its local mapping.

## Master and slave

| | Master | Slave |
|---|---|---|
| Announce itself on the LAN | yes | yes |
| Discover other servers | yes | yes (not displayed) |
| Show server entries in the root listing | yes | **no** |
| Open a peer server | yes | **no** |
| Pair with a master | yes | yes, but only one master |
| Receive files from its master | yes | yes |
| Cross-server clipboard | yes | **no** |
| Pair with another slave | yes | no |

A master sees paired masters and its own slaves in the root listing. A slave never lists, opens, or pastes clipboard content from another server. The master can still push files to the slave with **Send to server…** and can open the slave with SSO.

Switching a server from master to slave hides all peer entries immediately. Existing pair records are kept; a slave accepts only its first master. Change roles before pairing if you are building a strict hierarchy.

## Pairing

There are two ways to establish trust.

### Automatic private-LAN pairing (default)

No cluster key is needed. On upgrade from 1.6, any legacy **Cluster key** is scrubbed from `config.yaml` automatically. When a master discovers another CrossOver server on a **private IPv4 network** (`10/8`, `172.16/12`, `192.168/16`, loopback, or link-local), it sends an `open` pairing request. The receiver checks:

- the request comes from a private address,
- the request timestamp is within five minutes,
- the sender has a local administrator account (or the configured service account is an administrator),
- the master/slave relationship is valid.

The receiver generates a random per-pair HMAC secret and returns it once in the pairing response. Both sides store that secret and sign every later request with it. No shared password and no cluster key are stored.

This is intentionally zero-config for a trusted home/office LAN. Any CrossOver server on the same private LAN can pair. For an untrusted LAN or a WAN peer, use manual account pairing instead.

### Account and password (manual, including cross-region)

Open **Admin → Plugins → Installed → CROSSOVER**, then **Add server by address**, and enter:

- the peer URL, for example `https://files.example.com:8443` or `http://192.168.1.224:8080`,
- an **administrator username on that peer**,
- its password.

The password is used once for SRP verification on the peer. It is not stored. Both sides derive a per-pair HMAC secret from the password and the sorted server ids. Later SSO and clipboard requests map accounts **by username**, not by password hash. This is deliberate: the same password may produce a different SRP verifier on each server, while the username identifies the same role.

A **Public URL** setting tells other servers how to reach this server when it is behind NAT or a reverse proxy. For cross-region pairs, set it to the address the other server can actually use.

## What appears at the root

After pairing, a master administrator sees one **native folder** per visible server in the root folder. Each entry carries:

- the peer name as the folder name,
- the HFS built-in **home** icon (`home` / `fa-home`),
- a peer-managed mount.

The folders are real VFS nodes added at runtime, one per paired peer. They are visible only to administrators, not to guests, normal users, or slaves. The backend enforces the same rule on every server-list, mount, pairing, SSO, transfer, and clipboard endpoint.

Clicking the folder performs normal HFS navigation into a local mirror:

- the standard HFS page and breadcrumb,
- the standard folder/file icons and sorting,
- folders navigate with the normal HFS router,
- files are served through this server's `…/browseFile` proxy and open with the normal fileshow/viewer plugins,
- HTTP `Range` and `HEAD` are forwarded to the peer, so video/audio starts and seeks without downloading from byte 0,
- hidden OS files, `can_see`, `can_list`, and inherited VFS masks are evaluated with the mapped account, so hidden folders stay hidden and admin-only folders are available to administrators,
- virtual VFS folders that only have `children` (no disk `source`) are traversed too, so grouped folders such as `TTZ` expose their subfolders instead of returning missing,
- no popup dialog, no SSO ticket, and no redirect to the peer.

Native Delete is forwarded to the peer. Copying or cutting files inside the mirror and pasting them into a local folder starts a real CrossOver pull, downloads through staging, and uses the normal SafeMove handoff instead of copying the empty placeholders. Cutting/copying to another folder inside the same peer mount performs a remote move/copy. **Rename on server…** in the file menu renames the real remote item. **Edit comment on server…** reads and writes the remote HFS comment (descript.ion or file attributes, according to the peer's comments storage). Uploads inside the mirror are intentionally blocked; use **Send to server…** or **Open** for uploads.

The admin CROSSOVER tab's **Open** action still uses `/~/crossover/go/<peerId>/` with a one-time HMAC SSO ticket when you want the peer's real HFS page.

## Admin management tab

The management interface is **not** shown in the public file browser. It lives in the HFS admin panel, as a tab next to **Installed / Get more / Check updates**:

```
http://<server>/~/admin/#/plugins/installed
→ click CROSSOVER
```

The tab is injected into the admin HTML shell by the plugin's middleware and is only available to administrators. It contains:

- **Servers** — discovered and paired servers, online state, role, address, `Open`, `Pair`, `Unpair`, `Add server by address`, and `Scan LAN now`.
- **Settings** — role, service account, scan ports/interval, staging folder, SafeMove timeout, verification, conflict policy, and other advanced options, saved directly from this tab. LAN discovery, auto-pairing, peer gossip, and the clipboard bridge are always on and have no toggles.

Transfer progress and the active remote clipboard are shown in the **public frontend header and native HFS clipboard bar** in real time, so the admin tab no longer duplicates them. Transfers are controlled from the header panel; clipboard items use the native Paste/close actions.

The public frontend only keeps user-facing pieces: root server entries and **Send to server…** in the file menu. The remote clipboard is injected into HFS's **native clipboard** instead of drawing a CrossOver bar. There is no CrossOver settings/menu button or management dialog on the frontend.

## Cross-server clipboard

CrossOver watches HFS's normal clipboard (`HFS.state.clip`), which is what the native Cut/Copy actions, **copy-files**, and **Clipboard-Sync** all modify.

- On a master, a non-empty clipboard is published to paired masters: item paths, names, folder flags, and `cut`/`copy`.
- The receiving master stores it per local account and puts the items into **`HFS.state.clip`** as remote entries.
- The normal HFS clipboard bar appears with the usual **Paste** button; `Ctrl+V` and the native paste path keep working. There is no separate CrossOver clipboard UI.
- A capture-phase `hfs.paste` handler detects those remote entries, prevents the local Clipboard-Sync/copy-files/native paste, and starts the cross-server transfer.
- On the destination, CrossOver downloads into its staging folder and hands the final local move/copy to **SafeMove**.
- For `cut`, the source files are deleted only after SafeMove has published the destination.
- When a cross-server copy or cut is pasted, the remote clipboard is consumed as soon as the transfer starts, so the native clipboard bar closes immediately on both ends; for cut, the source is still deleted only after SafeMove has published the destination.
- When a cut clipboard is consumed, the source frontend is told to clear its local clipboard; Clipboard-Sync then propagates that clear to the source account's other devices.
- **Cancel is mesh-wide.** Cancelling the native clipboard, dismissing the remote clipboard, or clearing it on any paired master broadcasts a cancel for that clip id. Every other master clears its remote clipboard and browser selection, and the cancel is forwarded once through the mesh so a three-server chain also clears completely. Closing the clipboard does **not** abort a file transfer that already started; use the transfer's own Abort button for that.
- `copy` keeps the source and leaves the copy clipboard available on the destination.

Remote entries carry a `/_crossover_remote/<peer>/<clip>/<path>` URI inside `HFS.state.clip`. This lets Clipboard-Sync replicate the clipboard between tabs/devices on the destination server while CrossOver still recognizes remote pastes.

If Clipboard-Sync is installed, both plugins coexist:

- Clipboard-Sync synchronizes between browsers/devices on one server.
- CrossOver mirrors the resulting local clipboard to paired masters.
- On the destination, remote entries are normal native clipboard content; CrossOver takes over only when Paste is pressed.
- Pasting on the remote server hands the final local move/copy to SafeMove, not Clipboard-Sync's local `move_files` path.

## Send to server

On a master, every file/folder menu has **Send to server…**:

1. Choose a paired server.
2. Enter the destination folder (default `/`).
3. Choose **Copy** or **Move**.
4. Start.

The destination server validates `can_upload`, reserves the final name, and applies its conflict policy. CrossOver streams the data into a staging folder (`.crossover-part` while bytes are still arriving), then calls **SafeMove** (`safemove_move` / `safemove_copy`) to perform the local publish. SafeMove owns the local move/copy, conflict handling, cross-volume queue, and its own verification. For **Move**, the source is deleted only after SafeMove reports the destination is published.

This is the master-initiated path, so it also works for a slave destination whose UI does not show servers.

## Transfers

### Concurrency and connection pools

CrossOver runs on the Node.js event loop. Large uploads/downloads use a separate HTTP keep-alive pool (max 8 sockets) from control traffic such as listing, clipboard, job progress, and pairing (max 4 sockets), so a large transfer cannot starve the UI or another transfer. Idle keep-alive sockets are capped at 2 per pool. The **Concurrent transfers** setting still limits how many bulk jobs run at once.

The **Transfers** tab in the admin CROSSOVER tab shows every network job for the current account:

- direction: `Send` or `Receive`,
- copy or move,
- peer name,
- status: queued, running, finalizing, paused, done, failed, aborted, interrupted,
- progress bar, bytes, speed, file count,
- pause, resume, abort, remove.

The public frontend has no CrossOver transfer dialog; active cross-server jobs use a compact **SafeMove-style header panel** under the folder statistics: name/phase, progress bar, percent, speed, status, finalizer (`SafeMove` or `native`), and Abort. The **same row is mirrored to the other server**: the sender shows Sending, the receiver shows Receiving, progress and speed stay synchronized, and **both sides have Abort**; aborting on the receiver forwards through the signed peer channel and stops the initiating job. Failed jobs stay visible briefly with their error and also raise a toast. Completed rows remain for a few seconds. SafeMove's own panel continues to show local publish jobs.

### Staging and SafeMove handoff

- Network bytes are written to `<name>.crossover-part` in the configured staging folder.
- CrossOver verifies the network payload by size by default (SHA-256 is optional) and renames it to its staging name.
- SafeMove performs the final local move/copy from the staging folder into the destination folder.
- If **Staging folder** is on another volume, SafeMove runs its cross-volume resumable queue and verification; otherwise SafeMove/native HFS performs a fast rename or copy.
- The source is deleted only after SafeMove reports the destination is published.
- A source that changes during the transfer is not deleted; the job fails with a clear message instead, so new or modified files are never lost.
- Source mtimes are restored.
- Symlinks and special files are rejected.
- Folder names are never merged into an existing folder; the conflict policy chooses a new name.
- Zero-byte files use the native HFS move/copy fallback because SafeMove's forced-cross path has a zero-byte edge case.


The default conflict policy is **Rename**. **Skip** and **Overwrite** are available; folders only support rename/skip in practice.

### Resume

Downloads use HTTP `Range` and keep the staging `.crossover-part` file. If HFS restarts or the connection drops, a retry asks the source for the staged size and continues from that offset. The existing prefix is hashed again so the final SHA-256 still covers the whole file.

Uploads ask the destination for the staged size and send only the remaining bytes. A hash mismatch causes a retry from zero.

After a server restart, running jobs are marked `interrupted` rather than resumed automatically. The rows remain visible; start the operation again if needed.

## Cross-region and reverse proxies

- Set **Public URL** on each server to the URL the other side can reach, for example `https://files.example.com`.
- Use **Add server by address** for peers outside the LAN broadcast domain.
- If the peer uses a self-signed certificate, enable **Accept self-signed HTTPS** on the connecting side. Prefer a trusted certificate.
- If HFS is mounted under a path prefix, include it in the URL; CrossOver keeps the prefix for API, upload, download, and SSO links.
- Outgoing peer requests use keep-alive HTTP(S) agents and signed HMAC headers.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Server role | Master | Master sees and opens peers; slave hides them. |
| Server name | HFS title | Name shown to peers. |
| Service account | first admin | Local account for background peer requests and permission checks. |
| Also visible to | empty | Extra non-admin accounts that may see the server list (file permissions still apply). |
| Discovery UDP port | 39271 | Must match on the LAN. Discovery is always on. |
| HTTP scan ports | `80` | Comma-separated extra ports. This server's own port is always included. |
| Scan interval (seconds) | 60 | Minimum 15. |
| Scan local /24 subnets | On | At most 512 hosts per pass. |
| Extra hosts | empty | `host` or `host:port` entries probed every scan. |
| Public URL | empty | External URL for SSO and cross-region peers. |
| Accept self-signed HTTPS | Off | Allow untrusted peer certificates. |
| Clipboard lifetime (minutes) | 30 | Remote clipboard expiry. |
| Clipboard item limit | 200 | Maximum items in one clipboard. |
| Verification | Size only | Network payload size, or optional SHA-256. |
| Speed limit (MB/s) | 0 | 0 = unlimited, per network job. |
| Concurrent transfers | 1 | 1–8 network jobs at a time. |
| When destination exists | Rename | Rename, Skip, or Overwrite (handed to SafeMove/native HFS). |
| Folder entry limit | 20000 | Refuse larger trees. |
| Staging folder | empty | VFS folder for network staging. Use another volume to make SafeMove run its cross-volume verified queue; empty stages inside the destination. |
| Network temp suffix | `.crossover-part` | Temp suffix while bytes are arriving. |
| SafeMove finalize timeout (seconds) | 600 | How long the destination waits for SafeMove to publish before failing. |
| Debug logging | Off | All CrossOver server-side log output, including warnings; off keeps the HFS console quiet. |

## Security model

- Discovery beacons are unauthenticated announcements. They only reveal server id, name, role, and address.
- Automatic pairing accepts only private-network addresses and generates a random per-pair HMAC secret that is returned once during pairing. Manual pairing verifies a real HFS administrator password through SRP.
- Every subsequent request carries an HMAC-SHA256 signature over method, canonical path, canonical query, timestamp, nonce, and body hash.
- Timestamps are limited to ±5 minutes; nonces are single-use.
- SSO tickets are HMAC-signed, expire after 60 seconds, are bound to the target server id, and are single-use.
- Tickets contain only the source server id, target server id, username, expiry, nonce, and target path.
- Account mapping is **by username**. No password hash or SRP verifier crosses servers. SSO is strict: the target must have the same username. Background peer requests use the service account mapping established at pairing.
- The root folder entries and all peer-management/browse endpoints require an HFS administrator, and the backend re-checks every request. The browse file proxy additionally requires a paired peer.
- A slave rejects peer lists, clipboard pushes, SSO from a non-master, and outbound operations.
- Uploads are confined under the destination VFS node; traversal, reserved names, and symlinked destination paths are rejected.
- Source deletion requires `can_delete` on the source; uploads require `can_upload` on the destination; reads require `can_read`.

Private-LAN auto-pairing is a deliberate zero-configuration trade-off: any CrossOver server on the same trusted LAN can pair. For an untrusted network or a WAN peer, use manual account pairing, HTTPS, and a trusted certificate.

## Integration with other plugins

### Clipboard-Sync

CrossOver reads the same `HFS.state.clip` that Clipboard-Sync writes. It mirrors the clipboard to paired servers and leaves intra-server synchronization to Clipboard-Sync. When a cross-server cut is consumed, CrossOver clears the local clipboard; Clipboard-Sync then publishes the clear to the account's other devices.

### copy-files

copy-files' **Copy** menu sets `state.clip.__copy`, so CrossOver publishes a `copy` clipboard and the remote side keeps the source. **Send to server…** is independent of copy-files.

### SafeMove / FastMove

CrossOver is the **network layer**; SafeMove is the **local transfer engine**:

1. receive network bytes into a staging folder (`<name>.crossover-part` while arriving),
2. verify the network payload by size by default (SHA-256 optional),
3. call `safemove_move` or `safemove_copy` on the staging URI,
4. SafeMove performs the local move/copy, conflict handling, cross-volume queue and verification,
5. delete the source only after SafeMove reports the destination is published.

CrossOver does not reimplement SafeMove's local copy/verify/publish engine. If SafeMove is absent or declines the job (for example a same-volume rename), CrossOver falls back to HFS's own `move_files` / `copy_files` path. Local pastes never go through CrossOver.

Set **Staging folder** to a VFS folder on another volume when you want SafeMove's resumable cross-volume queue for every cross-server transfer.

If **Staging folder** is empty or on the same volume as the destination, SafeMove deliberately falls back to HFS's native move/copy, so **no SafeMove job appears**. CrossOver still performs the cross-server network transfer and the local publish correctly; the admin Transfers row shows `SafeMove (native fallback)` in that case. To see and use SafeMove for large files, put the staging folder on a different local volume.

### Backend API for other plugins

CrossOver exports `customApi` methods:

```js
const jobs = await api.customApiCall('crossover_send', {
    peerId: 'peer-id',
    uri: '/folder/file.bin',
    destPath: '/incoming',
    kind: 'copy', // or 'cut'
    user: 'admin',
    ctx,          // optional, for the administrator check
})

const peers = await api.customApiCall('crossover_peers')
const status = await api.customApiCall('crossover_status')
```

`crossover_send` returns `{ ok, job }` or `{ ok: false, reason, error }`.

## HTTP endpoints

Local frontend (CSRF header required):

- `GET  /~/api/_get_crossover_state`
- `POST /~/api/_crossover_publishClip`
- `POST /~/api/_crossover_pasteRemote`
- `POST /~/api/_crossover_push`
- `POST /~/api/_crossover_pairManual`
- `POST /~/api/_crossover_unpairManual`
- `POST /~/api/_crossover_jobAction`
- `POST /~/api/_crossover_dismissClip`
- `POST /~/api/_crossover_scan`
- `POST /~/api/_crossover_ssoUrl`
- `POST /~/api/_crossover_browseList`
- `GET  /~/crossover/browseFile?peerId=…&path=…`
- `GET/POST /~/api/get_crossover_config`, `POST /~/api/_crossover_saveConfig`

Peer-to-peer (HMAC-signed, except pairing and info):

- `GET  /~/api/_get_crossover_info` (public discovery info)
- `POST /~/api/_crossover_pair` (automatic private-LAN or account password)
- `POST /~/api/_crossover_gossip`
- `POST /~/api/_crossover_clipboard`
- `POST /~/api/_crossover_consumeClip`
- `POST /~/api/_crossover_list`
- `POST /~/api/_crossover_stat`
- `POST /~/api/_crossover_delete`
- `POST /~/api/_crossover_prepare`
- `POST /~/api/_crossover_finalize` (hands the staged tree to SafeMove)
- `POST /~/api/_crossover_cancelStage`
- `POST /~/api/_crossover_mkdir`
- `POST /~/api/_crossover_uploadStatus`
- `POST /~/api/_crossover_unpair`

Streaming:

- `POST /~/crossover/peer/upload` — raw staged upload
- `GET  /~/crossover/peer/download` — range-capable download
- `GET  /~/crossover/go/<peerId>/<path>` — SSO redirect

## Files

```
CrossOver/
├── plugin.js             backend: identity, discovery, pairing, signed API, SSO, jobs, clipboard
├── public/
│   ├── lib/
│   │   ├── protocol.js   HMAC signing, tickets, name/path validation
│   │   └── transfer.js   network staging, resume, hashing, symlink checks
│   ├── main.js           native folder mounts, clipboard injection, send dialog
│   ├── admin.js          Admin → Plugins → CROSSOVER management tab
│   └── style.css         scoped cxo- and cxo-admin- styles
├── tests/
│   └── unit.test.js      protocol and transfer unit tests
├── LICENSE               GPL-3.0
└── README.md
```

## Development and tests

Unit tests (no HFS required):

```bash
node --test tests/unit.test.js
```

Two-server integration tests can run against isolated HFS copies; they verify discovery, automatic private-LAN pairing, SSO, remote folder browsing, a verified copy push, a folder move, cross-server clipboard paste, source deletion, and the master/slave restrictions.

## Troubleshooting

- **Two folders for the same peer (for example `DateBase` and `DateBase (2)`):** older builds could leave an unmanaged mount child. 3.9 removes legacy children whose source is inside the plugin mount storage and deduplicates children by peer id; reload the plugin once to clean the root.
- **Two servers on the same LAN never see each other:** open both `…/~/api/_get_crossover_info` and compare `id`. If the ids are identical, one installation was copied together with `plugins/CrossOver/storage/identity.json`. Delete that file on one server (or use **Settings → Regenerate server identity**) and reload CrossOver. Two servers with the same id intentionally ignore each other.
- **No servers in the CROSSOVER tab:** check that both servers have the plugin enabled, the same UDP port, and that **HTTP LAN scan** can reach the peer port. Use **Add server by address** to test HTTP reachability directly.
- **This server appears as its own peer:** v1.8 filters entries whose id, host, port, or base URL match the local server, including stale gossip records. If an old record remains, open **Servers** and click **Refresh**; the stale endpoint is pruned automatically.
- **Two entries for the same peer address:** v1.8 keeps the paired/current identity for a base URL and removes stale unpaired duplicates.
- **Discovered but not paired:** wait a few seconds for private-LAN auto-pairing. If it still fails, click **Pair** and enter an administrator account on the peer. Both servers must run v1.7 or newer for the no-key handshake.
- **Pairing fails with invalid credentials:** the account must be able to log in to the peer and must have administrator rights.
- **SSO opens the peer but the user has no permissions:** the peer maps accounts strictly by username. Create the same username on the peer, or choose the same **Service account** name on both servers.
- **SSO URL uses a LAN address that the other side cannot reach:** set **Public URL** on that server.
- **A slave shows no servers:** this is intentional.
- **A transfer after Abort stays queued:** v3.1 destroys the aborted upload/download request, response stream, file read stream, and throttle immediately, returning the socket to the HTTP agent. Update both servers to 3.1 before retrying; stale aborted mirror rows are also hidden.
- **A transfer stays queued:** check **Concurrent transfers** and the plugin log with **Debug logging** enabled.
- **A `.crossover-part` remains:** the network transfer was interrupted. Delete it or retry; a retry resumes from the staged bytes.
- **Native clipboard bar does not appear:** confirm the receiving server is a master, the source clipboard is non-empty, and both accounts have the same username. Clipboard-Sync and copy-files are optional; native HFS cut also works.
- **Paste does nothing:** confirm SafeMove is enabled and the destination folder allows uploads. The admin CROSSOVER → Transfers tab shows network jobs; SafeMove's own panel shows local publish progress.

## Publishing

```js
exports.repo = "hugo529100/hfs-CrossOver"
```

HFS displays the repository as `CrossOver`. Keep the installable folder named `CrossOver`.

## Publishing safely

- **No cluster key exists.** The plugin ships no default password or shared key. Private-LAN pairing generates a random per-pair secret automatically; manual pairing uses SRP and stores no password.
- The repository root must be this `CrossOver` folder, not the whole HFS folder.
- `.gitignore` excludes `storage/`, `config.yaml`, `*.kv`, logs, `.rar`, `.zip`, and backups. Runtime storage contains the server identity, peer secrets, jobs, and cached paths; it must never be published.
- The release ZIP contains only plugin code, docs, tests, and the license. It does not contain `config.yaml` or `storage/`.
- If you publish a whole HFS tree instead of just this folder, remove or rotate **all** passwords in `config.yaml` first, including credentials used by other plugins, proxy passwords, API passwords, and sync passwords. Account SRP verifiers and session cookies are sensitive too.
- Before pushing, verify:

```bash
grep -R "apiPass\|proxyPass\|password\|secret" .
git status --ignored
```

The shared password used by unrelated plugins in a local HFS configuration is not part of CrossOver and must not be committed.

## License

GPL-3.0, same as HFS.

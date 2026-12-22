'use strict'

// CrossOver for HFS 3
// LAN discovery, peer pairing, master/slave server mesh, cross-server SSO,
// cross-server clipboard copy/paste and SafeMove-style verified transfers.
//
// The plugin is intentionally self-contained: only Node.js core modules and a
// handful of HFS internals are used. All peer-to-peer traffic is authenticated
// with a per-pair HMAC secret derived during pairing.

const fs = require('node:fs')
const fsp = fs.promises
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const https = require('node:https')
const dgram = require('node:dgram')
const net = require('node:net')
const crypto = require('node:crypto')
const { URL } = require('node:url')
const protocol = require('./public/lib/protocol')
const engine = require('./public/lib/transfer')

const PLUGIN_ID = 'CrossOver'
const PLUGIN_VERSION = '8.1'
const API_PREFIX = '/~/api/'
const PEER_PREFIX = '/~/crossover/peer/'
const GO_PREFIX = '/~/crossover/go/'
const BROWSE_FILE = '/~/crossover/browseFile'
const MOUNT_NAME = '__crossover__'
const MOUNT_PREFIX = '/' + MOUNT_NAME + '/'
let mountDir = ''
const mountMeta = new Map()
const mountSyncCache = new Map()
const peerMounts = new Map()
const mountAliases = new Map()
const CHANNEL_PREFIX = 'cxo_'
const MAX_JSON_BYTES = 10 * 1024 * 1024
const MAX_GOSSIP_PEERS = 200
const MAX_CLIP_ITEMS = Number.MAX_SAFE_INTEGER
let defaultConflict = 'overwrite'
let defaultInnerConflict = ''
// Transfer behavior is intentionally not user-configurable. These values
// favor completing large folders and many items over micro-tuning.
const FIXED_SETTINGS = Object.freeze({
    scanSubnet: true,
    clipboardTtl: 1440,
    clipboardMaxItems: MAX_CLIP_ITEMS,
    stagingPath: '',
    safeMoveTimeout: 86400,
    speedLimit: 0,
    maxTransfers: 1,
    maxFolderEntries: 500000,
    partSuffix: '.crossover-part',
})
function setting(name) {
    return FIXED_SETTINGS[name]
}
exports.config = {
    role: {
        type: 'select',
        defaultValue: 'master',
        options: { "Master": 'master', "Slave": 'slave' },
        label: "Server role",
        helperText: "Master: discovers, shows and can open peer masters and slaves. Slave: never shows or opens other servers, but masters can pair with it and send files to it.",
    },
    serverName: {
        label: "Server name",
        helperText: "Name shown to other servers. Empty uses the HFS title.",
    },
    serviceAccount: {
        type: 'username',
        label: "Service account",
        helperText: "Local account used for background peer requests and permission checks. Empty uses the first administrator account. This account should be an administrator.",
    },
    visibleTo: {
        type: 'username',
        multiple: true,
        defaultValue: [],
        label: "Also visible to",
        helperText: "Administrators always see CrossOver. Add extra accounts that may see the server list. They still need file permissions on each peer.",
    },
    discoveryPort: {
        type: 'number',
        defaultValue: 39271,
        min: 1024,
        max: 65535,
        label: "Discovery UDP port",
        helperText: "Must match on all servers that use UDP discovery. HTTP scanning still works when UDP is unavailable.",
    },
    scanPorts: {
        defaultValue: '80',
        label: "HTTP scan ports",
        helperText: "Comma-separated ports to probe, default 80. This server's own listening port and known peer ports are always included.",
    },
    scanInterval: {
        type: 'number',
        defaultValue: 60,
        min: 15,
        max: 3600,
        label: "Scan interval (seconds)",
    },
    extraHosts: {
        label: "Extra hosts",
        helperText: "Comma-separated host or host:port entries to probe on every scan, for example 192.168.1.224:8080.",
    },
    verifyMode: {
        type: 'select',
        defaultValue: 'size',
        options: { "Size only": 'size', "SHA-256": 'sha256' },
        label: "Verification",
        helperText: "Size only compares the transferred byte count and is the default. SHA-256 reads every byte on both sides.",
    },
    debug: {
        type: 'boolean',
        defaultValue: false,
        label: "Debug logging",
    },
}
const MAX_RECENT_NONCES = 4000
const DEFAULT_DISCOVERY_PORT = 39271
const MULTICAST_ADDRESS = '239.255.77.77'

exports.description = "Cross-server file management for HFS 3: private-LAN auto-pairing, native peer folders, clipboard cut/copy/paste via Clipboard-Sync, and staged transfers published by SafeMove."
exports.version = 8.1
exports.apiRequired = 13.73
exports.versionRequired = "3.4.2"
exports.repo = "hugo529100/hfs-CrossOver"
exports.frontend_js = "main.js"
exports.frontend_css = "style.css"
exports.changelog = [
    { "version": 8.1, "message": "exports.version is now a numeric literal: HFS requires a number, not a string, so update detection can parse the version correctly." },
    { "version": 7.9, "message": "Both source and destination browser pages now reload their file list once when a transfer completes, using the job's peer mirror notification. Repeated done notifications for the same job no longer reload twice." },
    { "version": 7.8, "message": "Progress bars flex-grow to fill remaining horizontal space." },
    { "version": 7.7, "message": "Made the header progress row more compact horizontally." },
    { "version": 7.6, "message": "Added Retry+Abort for failed transfers and automatic duplicate-identity repair." },
    { "version": 7.5, "message": "Added Retry for failed transfers and kept staging files for resume." },
    { "version": 7.4, "message": "Accept to all updates only active jobs and avoids stale failed-job toast floods." },
    { "version": 7.3, "message": "Aligned all header-panel controls to the right." },
    { "version": 7.2, "message": "Replaced the Destination exists popup with an inline header-panel row." },
    { "version": 7.1, "message": "Conflicts are now preflighted before starting: pull/push/relay APIs return a conflict list without creating a job." },
    { "version": 7.0, "message": "Destination folder conflicts no longer fail. Overwrite merges the incoming staged folder and applies the chosen inner rule to conflicting files; Rename creates a unique top folder; Skip skips it." },
    { "version": 6.9, "message": "Removed When destination exists from Settings and exports.config. Conflict handling is per transfer in the header row." },
    { "version": 6.8, "message": "Added per-transfer conflict controls to the header progress row and restored the admin Settings fields." },
    { "version": 6.7, "message": "Restored exports.config after it was accidentally removed during settings simplification. The admin Settings tab now receives the role/server account/scan/verification/conflict/debug fields again." },
    { "version": 6.6, "message": "Removed the 500-item clipboard cap. Clipboard item limits now use Number.MAX_SAFE_INTEGER, effectively unlimited (practical limit is memory/HFS)." },
    { "version": 6.5, "message": "Self address detection now picks the local interface used to reach paired peers instead of the first suitable interface. This prevents a multihomed server from announcing a dead VPN/old-AP address (10.163.16.182) while it is actually reachable at 192.168.1.46." },
    { "version": 6.4, "message": "Fixed the recurring 10.163.16.182 timeout: endpoint hello from a peer now uses the TCP source address on a private LAN instead of the peer's stale announced baseUrl. Previously Hug3O-K80's own hello reset the local peer record back to its dead .182 address every 30 seconds." },
    { "version": 6.3, "message": "Fixed ETIMEDOUT transfers caused by a stale announced baseUrl. Peer requests fall back to the directly discovered host/port and gossip candidate, automatic LAN pairing uses the TCP source address instead of a stale announced baseUrl, and the repaired endpoint is persisted. Also replaced the malformed historical changelog with valid unique numeric entries to stop the HFS Invalid plugin changelog warning." },
    { "version": 6.2, "message": "Added signed endpoint hello between paired servers so peer records are repaired after IP/port changes." },
    { "version": 6.1, "message": "Clipboard close/consume broadcasts to every paired master; failed close notifications are queued for reconnect." },
    { "version": 6.0, "message": "Automatic stale-pairing re-pair on auth rejection, with current clipboard replay." },
]
exports.customApi = {
    /**
     * Other plugins can ask CrossOver to send a local file or folder to a
     * paired server. Returns a job id or an error object.
     */
    async crossover_send(params) {
        return pluginApi?.sendFromPlugin?.(params) || { ok: false, reason: 'not-ready' }
    },
    /**
     * Other plugins can read the current peer list (already filtered by role).
     */
    async crossover_peers() {
        return pluginApi?.publicPeerList?.() || []
    },
    /**
     * Other plugins can check whether CrossOver is running and paired.
     */
    async crossover_status() {
        return pluginApi?.publicStatus?.() || { ok: false }
    },
}

let pluginApi

exports.onDirEntry = ({ entry, node }) => {
    if (entry.n === MOUNT_NAME + '/')
        return false
    const source = node?.source
    if (!source) return
    const meta = mountMeta.get(path.resolve(source))
    if (!meta) return
    entry.comment = meta.comment || undefined
    if (meta.isFolder) {
        if (meta.mtime) entry.m = new Date(meta.mtime)
        return
    }
    entry.s = meta.size
    if (meta.mtime) {
        entry.m = new Date(meta.mtime)
        entry.c = new Date(meta.mtime)
    }
}

exports.init = async function init(api) {
    const { getCurrentUsername, setLoggedIn, srpCheck } = api.require('./auth')
    const perm = api.require('./perm')
    const { getAccount, getUsernames, normalizeUsername } = perm
    const accountCanLogin = perm.accountCanLogin || (account => Boolean(account) && !account.disabled)
    const accountCanLoginAdmin = perm.accountCanLoginAdmin
        || (account => Boolean(account?.admin) && accountCanLogin(account))
    const { urlToNode, hasPermission, nodeIsFolder, getVirtualName, nodeStats, getNodeName, walkNode } = api.require('./vfs')
    const { pathEncode, join: joinVfs, HTTP_UNAUTHORIZED, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_BAD_REQUEST } = api.require('./misc')
    const feModule = api.require('./frontEndApis')
    const frontEndApis = feModule.frontEndApis || feModule.default || feModule
    const nativeMoveFiles = feModule.moveFiles || frontEndApis.moveFiles

    const storageDir = api.storageDir || path.join(__dirname, 'storage')
    await fsp.mkdir(storageDir, { recursive: true }).catch(() => {})

    let pluginRunning = () => false
    try {
        const pluginsModule = api.require('./plugins')
        if (typeof pluginsModule.isPluginRunning === 'function')
            pluginRunning = id => {
                try { return Boolean(pluginsModule.isPluginRunning(id)) }
                catch { return false }
            }
    }
    catch {}

    let ctxAdminAccess
    try { ctxAdminAccess = api.require('./adminApis').ctxAdminAccess }
    catch {}
    let resolveFileMime
    try { resolveFileMime = api.require('./serveFile').resolveFileMime }
    catch {}
    let getCommentFor
    let setCommentFor
    try {
        const comments = api.require('./comments')
        getCommentFor = comments.getCommentFor
        setCommentFor = comments.setCommentFor
    }
    catch {}

    const identityFile = path.join(storageDir, 'identity.json')
    mountDir = path.join(storageDir, 'mount')
    await fsp.mkdir(mountDir, { recursive: true })
    const peersFile = path.join(storageDir, 'peers.json')
    const jobsFile = path.join(storageDir, 'jobs.json')
    const hashFile = path.join(storageDir, 'hash-cache.json')
    const clipsFile = path.join(storageDir, 'clips.json')

    // ---------------------------------------------------------------------
    // Small utilities
    // ---------------------------------------------------------------------

    function log(...args) {
        if (api.getConfig('debug'))
            api.log('[CrossOver]', ...args)
    }
    function warn(...args) {
        if (api.getConfig('debug'))
            api.log('[CrossOver]', ...args)
    }
    function text(value, max = 200) {
        return typeof value === 'string' ? value.slice(0, max) : ''
    }
    function now() { return Date.now() }
    function normalizeUsernameSafe(value) {
        return normalizeUsername(text(value, 100).trim())
    }
    function readJson(file, fallback) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
        catch { return fallback }
    }
    const writeChains = new Map()
    function queueWrite(file, data) {
        const previous = writeChains.get(file) || Promise.resolve()
        const next = previous.catch(() => {}).then(async () => {
            const tmp = file + '.tmp-' + process.pid
            await fsp.writeFile(tmp, JSON.stringify(data, null, 2))
            await fsp.rename(tmp, file)
        }).catch(error => warn('write failed', file, error?.message || error))
        writeChains.set(file, next)
        return next
    }
    function debounceWrite(file, getData, wait = 250) {
        let timer
        return () => {
            clearTimeout(timer)
            timer = setTimeout(() => queueWrite(file, getData()), wait)
            timer.unref?.()
        }
    }
    function hashText(value) {
        return crypto.createHash('sha256').update(value || '').digest('hex')
    }
    function randomId(bytes = 18) {
        return crypto.randomBytes(bytes).toString('base64url')
    }
    function channelFor(username) {
        return CHANNEL_PREFIX + Buffer.from(String(username || ''), 'utf8').toString('base64url')
    }
    function notifyUser(username, payload) {
        if (!username) return
        try { api.notifyClient(channelFor(username), 'crossover', payload) }
        catch (error) { log('notify failed', error?.message || error) }
    }
    function adminUsernames() {
        return getUsernames().filter(name => isAdminAccount(getAccount(name)))
    }
    function notifyAdmins(payload) {
        for (const username of adminUsernames())
            notifyUser(username, payload)
    }
    function isAdminAccount(account) {
        return Boolean(account?.admin) && accountCanLoginAdmin(account)
    }
    function isAdminCtx(ctx) {
        const username = getCurrentUsername(ctx)
        if (username && isAdminAccount(getAccount(username))) return true
        if (typeof ctxAdminAccess === 'function') {
            try {
                if (ctxAdminAccess(ctx)) return true
            }
            catch {}
        }
        const extra = api.getConfig('visibleTo')
        const list = Array.isArray(extra) ? extra : extra ? [extra] : []
        return Boolean(username && list.length && api.ctxBelongsTo(ctx, list))
    }
    function effectiveUser(ctx) {
        const username = localUser(ctx)
        if (username) return username
        return isAdminCtx(ctx) ? serviceUsername() : ''
    }
    function role() {
        return api.getConfig('role') === 'slave' ? 'slave' : 'master'
    }
    function serviceUsername() {
        const configured = normalizeUsernameSafe(api.getConfig('serviceAccount'))
        if (configured && getAccount(configured))
            return getAccount(configured).username
        const names = getUsernames()
        for (const name of names)
            if (isAdminAccount(getAccount(name))) return getAccount(name).username
        return names[0] || 'admin'
    }
    function serverName() {
        const configured = text(api.getConfig('serverName'), 80).trim()
        const fallback = text(api.getHfsConfig('title'), 80).trim() || os.hostname()
        return (configured || fallback).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 60) || 'HFS'
    }

    // ---------------------------------------------------------------------
    // Listening server / advertised addresses
    // ---------------------------------------------------------------------

    const serverState = {
        httpPort: Number(api.getHfsConfig('port')) || 80,
        httpsPort: 0,
        httpReady: false,
        httpsReady: false,
        lastError: '',
    }
    const unsuitableInterface = /^(lo\d*|loopback.*|docker.*|bridge.*|br-.*|veth.*|virbr.*|vbox.*|vmnet.*|vnic.*|utun\d*|tun\d*|tap\d*|wg\d*|tailscale.*|zt.*|awdl.*|llw.*|anpi.*|rmnet.*|ccmni.*|pdp\d*|seth.*|dummy\d*|p2p\d*|clat\d*|sit\d*|ip6tnl\d*|gre\d*|ifb\d*)$|vpn|virtual|hyper-v|wsl|hamachi|zerotier/i

    function localAddresses() {
        const result = []
        for (const [name, list] of Object.entries(os.networkInterfaces())) {
            for (const net of list || []) {
                if (net.internal || net.family !== 'IPv4' || net.address.startsWith('169.254.')) continue
                result.push({
                    name,
                    address: net.address,
                    netmask: net.netmask,
                    suitable: !unsuitableInterface.test(name),
                })
            }
        }
        return result
    }
    let routeAddress = ''
    function primaryAddress() {
        const addresses = localAddresses()
        return (addresses.find(x => x.suitable) || addresses[0])?.address || '127.0.0.1'
    }
    function selfAddress() {
        return routeAddress || primaryAddress()
    }
    async function detectRouteAddress() {
        const targets = [...peers.values()].filter(peer => peer?.secret && peer.host && peer.port).slice(0, 4)
        for (const peer of targets) {
            const address = await new Promise(resolve => {
                const socket = dgram.createSocket('udp4')
                let done = false
                const finish = value => {
                    if (done) return
                    done = true
                    try { socket.close() } catch {}
                    resolve(value)
                }
                socket.on('error', () => finish(''))
                socket.connect(Number(peer.port) || 80, peer.host, () => {
                    try { finish(socket.address().address) }
                    catch { finish('') }
                })
                setTimeout(() => finish(''), 1200)
            })
            if (address && net.isIP(address) === 4 && localAddresses().some(item => item.address === address)) {
                routeAddress = address
                return routeAddress
            }
        }
        return routeAddress
    }
    function preferredScheme() {
        const publicUrl = text('', 500).trim()
        if (publicUrl) {
            try { return new URL(publicUrl).protocol === 'https:' ? 'https' : 'http' }
            catch {}
        }
        if (serverState.httpReady) return 'http'
        if (serverState.httpsReady) return 'https'
        return Number(api.getHfsConfig('https_port')) > 0 ? 'https' : 'http'
    }
    function listeningPort() {
        if (preferredScheme() === 'https' && serverState.httpsPort) return serverState.httpsPort
        return serverState.httpPort || Number(api.getHfsConfig('port')) || 80
    }
    function selfBaseUrl() {
        const publicUrl = text('', 500).trim()
        if (publicUrl) {
            const parsed = protocol.parseHttpUrl(publicUrl)
            if (parsed) return parsed.baseUrl
        }
        const scheme = preferredScheme()
        const port = listeningPort()
        const defaultPort = scheme === 'https' ? 443 : 80
        return scheme + '://' + selfAddress() + (port === defaultPort ? '' : ':' + port)
    }
    function selfInfo() {
        return {
            ok: true,
            v: 1,
            plugin: PLUGIN_ID,
            version: PLUGIN_VERSION,
            id: selfId,
            name: serverName(),
            role: role(),
            scheme: preferredScheme(),
            port: listeningPort(),
            host: selfAddress(),
            baseUrl: selfBaseUrl(),
            publicUrl: text('', 500).trim(),
            apiVersion: api.Const?.API_VERSION,
        }
    }

    function isSelfPeer(info) {
        if (!info) return false
        if (info.id === selfId) return true
        let host = String(info.host || '').trim().toLowerCase()
        let port = Number(info.port) || 0
        if (info.baseUrl && String(info.baseUrl).replace(/\/+$/, '').toLowerCase() === selfBaseUrl().replace(/\/+$/, '').toLowerCase())
            return true
        try {
            if (info.baseUrl) {
                const parsed = new URL(info.baseUrl)
                host = parsed.hostname.toLowerCase()
                port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
            }
        }
        catch {}
        const localHosts = new Set([
            '127.0.0.1', 'localhost', primaryAddress(), selfAddress(),
            ...localAddresses().map(item => String(item.address).toLowerCase()),
        ])
        if (!localHosts.has(host))
            return false
        return port === listeningPort()
    }

    function mountAliasFor(peer, reserved) {
        const existing = mountAliases.get(peer.id)
        if (existing) return existing
        let base = protocol.sanitizeName(peer.name) || peer.id.slice(0, 8)
        const used = new Set([...peerMounts.keys(), ...(reserved || [])].map(name => String(name).toLowerCase()))
        let alias = base
        let index = 2
        while (used.has(alias.toLowerCase())) alias = base + ' (' + index++ + ')'
        mountAliases.set(peer.id, alias)
        return alias
    }

    async function refreshPeerMounts() {
        try {
            const vfsModule = api.require('./vfs')
            const root = vfsModule.vfs?.compiled?.()
            if (!root) return
            root.children = root.children || []
            // Older builds created peer folders without __crossoverPeerId.
            // Drop any such orphan whose source is inside the plugin's mount
            // storage before computing aliases, otherwise DateBase can remain
            // as an unmanaged duplicate while the current peer is mounted as
            // "DateBase (2)".
            const mountRoot = path.resolve(mountDir)
            const isMountSource = source => {
                if (!source) return false
                const resolved = path.resolve(String(source))
                return resolved === mountRoot || resolved.startsWith(mountRoot + path.sep)
            }
            for (const child of [...root.children]) {
                if (!child.__crossoverPeerId && isMountSource(child.source))
                    root.children.splice(root.children.indexOf(child), 1)
            }
            const wanted = new Map()
            const reserved = root.children.filter(child => !child.__crossoverPeerId && child.name !== MOUNT_NAME).map(child => child.name)
            const mountable = role() === 'slave' ? [] : [...peers.values()].filter(peer => peer?.secret && peerOnline(peer))
            for (const peer of mountable) {
                const alias = mountAliasFor(peer, reserved)
                wanted.set(peer.id, alias)
                reserved.push(alias)
                await fsp.mkdir(mountPeerDir(peer.id), { recursive: true }).catch(() => {})
            }
            for (const child of [...root.children]) {
                if (child.__crossoverPeerId && !wanted.has(child.__crossoverPeerId))
                    root.children.splice(root.children.indexOf(child), 1)
            }
            const mountedPeerIds = new Set()
            for (const child of [...root.children]) {
                const peerId = child.__crossoverPeerId
                if (!peerId) continue
                if (mountedPeerIds.has(peerId))
                    root.children.splice(root.children.indexOf(child), 1)
                else
                    mountedPeerIds.add(peerId)
            }
            const childNames = new Set(root.children.map(child => String(child.name || '').toLowerCase()))
            for (const [peerId, alias] of wanted) {
                let child = root.children.find(item => item.__crossoverPeerId === peerId)
                if (!child) {
                    if (childNames.has(alias.toLowerCase())) continue
                    child = {
                        name: alias,
                        source: mountPeerDir(peerId),
                        isFolder: true,
                        can_read: 'admin',
                        can_see: true,
                        can_upload: true,
                        can_delete: true,
                        can_archive: false,
                        can_comment: true,
                        icon: 'home',
                        see_without_probing: false,
                        __crossoverPeerId: peerId,
                    }
                    root.children.push(child)
                    childNames.add(alias.toLowerCase())
                }
                else {
                    child.name = alias
                    child.source = mountPeerDir(peerId)
                    child.icon = 'home'
                    child.can_read = 'admin'
                    child.can_see = true
                    child.can_upload = true
                    child.can_delete = true
                    child.can_archive = false
                    child.can_comment = true
                }
            }
            peerMounts.clear()
            for (const [peerId, alias] of wanted) peerMounts.set(alias, peerId)
        }
        catch (error) {
            log('cannot mount peer folders', error?.message || error)
        }
    }

    await api.onServer(server => {
        const address = server.listening && server.address()
        if (!address || typeof address === 'string') return
        if (server.name === 'https' || server instanceof https.Server) {
            serverState.httpsPort = address.port
            serverState.httpsReady = true
        }
        else {
            serverState.httpPort = address.port
            serverState.httpReady = true
        }
        log('listening on', server.name || 'http', address.port)
    })

    // ---------------------------------------------------------------------
    // Persistent identity, peers, jobs, clips, hashes
    // ---------------------------------------------------------------------

    let identity = readJson(identityFile, null)
    if (!identity?.id || !identity?.secret) {
        identity = {
            id: crypto.randomUUID(),
            secret: randomId(32),
            createdAt: new Date().toISOString(),
        }
        await queueWrite(identityFile, identity)
    }
    let selfId = identity.id

    let peers = new Map(Object.entries(readJson(peersFile, {})).filter(([, p]) => p?.id))
    let jobs = new Map(Object.entries(readJson(jobsFile, {})).filter(([, j]) => j?.id))
    const mirrorJobs = new Map()
    let remoteClips = readJson(clipsFile, {})
    let localClip = null
    let hashCache = readJson(hashFile, {})
    let hashCacheDirty = false

    for (const job of jobs.values()) {
        if (job.status === 'running' || job.status === 'verifying' || job.status === 'queued')
            job.status = 'interrupted'
        job.speed = 0
    }

    const savePeers = debounceWrite(peersFile, () => Object.fromEntries(peers), 200)
    const saveJobs = debounceWrite(jobsFile, () => {
        const list = [...jobs.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 200)
        return Object.fromEntries(list.map(job => [job.id, { ...job, sourceManifest: undefined, speedMeter: undefined, _lastNotify: undefined, speed: 0 }]))
    }, 400)
    const saveClips = debounceWrite(clipsFile, () => remoteClips, 400)
    const saveHashes = debounceWrite(hashFile, () => hashCache, 1000)

    function persistPeers() { savePeers() }
    function persistJobs() { saveJobs() }
    function persistClips() { saveClips() }

    function trimHashCache() {
        const keys = Object.keys(hashCache)
        if (keys.length <= 3000) return
        for (const key of keys.slice(0, keys.length - 3000))
            delete hashCache[key]
        hashCacheDirty = true
        saveHashes()
    }

    async function hashFileCached(file, stat) {
        if ((api.getConfig('verifyMode') || 'size') !== 'sha256') return undefined
        const key = file + '|' + stat.size + '|' + Math.trunc(stat.mtimeMs)
        if (hashCache[key]) return hashCache[key]
        const result = await engine.sha256File(file)
        hashCache[key] = result.sha256
        hashCacheDirty = true
        trimHashCache()
        saveHashes()
        return result.sha256
    }

    // ---------------------------------------------------------------------
    // Peer records
    // ---------------------------------------------------------------------

    function peerBaseUrl(peer) {
        if (peer?.baseUrl) return String(peer.baseUrl).replace(/\/+$/, '')
        if (peer?.scheme && peer?.host)
            return peer.scheme + '://' + peer.host + ':' + (peer.port || (peer.scheme === 'https' ? 443 : 80))
        return ''
    }
    function peerOnline(peer) {
        const lastContact = Number(peer?.lastContact || 0)
        // For a paired peer only a successful direct contact counts. Gossip
        // refreshes lastSeen but must not keep a dead server "online".
        const lastSeen = (peer?.source === 'gossip' || peer?.pairedAt) ? 0 : Number(peer?.lastSeen || 0)
        const age = now() - (lastContact || lastSeen || 0)
        const interval = Math.max(90_000, Number(api.getConfig('scanInterval') || 60) * 2000)
        return age <= interval
    }
    function publicPeer(peer) {
        const paired = Boolean(peer?.secret)
        return {
            id: peer.id,
            name: text(peer.name, 80) || peer.id.slice(0, 8),
            role: peer.role === 'slave' ? 'slave' : 'master',
            host: text(peer.host, 200),
            port: Number(peer.port) || 0,
            scheme: peer.scheme === 'https' ? 'https' : 'http',
            baseUrl: peerBaseUrl(peer),
            paired,
            authType: peer.authType || null,
            source: peer.source || 'lan',
            online: peerOnline(peer),
            lastSeen: peer.lastSeen || 0,
            pairedAt: peer.pairedAt || 0,
            masterId: peer.masterId || null,
            mapTo: peer.mapTo || null,
            remoteUser: peer.remoteUser || null,
            mountPath: paired ? mountUri(peer.id) : '',
        }
    }
    function pairedPeers() {
        return [...peers.values()].filter(peer => peer.secret)
    }
    function prunePeers() {
        let changed = false
        for (const peer of [...peers.values()]) {
            if (peer.secret || peer.source !== 'gossip') continue
            const age = now() - (Number(peer.lastContact) || Number(peer.discoveredAt) || 0)
            if (age > 2 * 60_000) {
                peers.delete(peer.id)
                changed = true
            }
        }
        const endpoints = new Map()
        for (const peer of [...peers.values()]) {
            if (isSelfPeer(peer)) {
                peers.delete(peer.id)
                changed = true
                continue
            }
            const key = String(peer.baseUrl || ((peer.host || '') + ':' + (peer.port || ''))).replace(/\/+$/, '').toLowerCase()
            if (!key) continue
            const existing = endpoints.get(key)
            if (!existing) {
                endpoints.set(key, peer)
                continue
            }
            if (existing.secret && !peer.secret) {
                peers.delete(peer.id)
                changed = true
            }
            else if (!existing.secret && peer.secret) {
                peers.delete(existing.id)
                endpoints.set(key, peer)
                changed = true
            }
            else if (peer.secret && existing.secret) {
                // Same endpoint with two paired identities: keep the most
                // recently seen record.
                if ((peer.lastSeen || 0) > (existing.lastSeen || 0)) {
                    peers.delete(existing.id)
                    endpoints.set(key, peer)
                }
                else
                    peers.delete(peer.id)
                changed = true
            }
        }
        if (changed) {
            persistPeers()
            void refreshPeerMounts()
        }
    }

    function visiblePeers() {
        if (role() === 'slave') return []
        prunePeers()
        return [...peers.values()]
            .filter(peer => !(peer.source === 'gossip' && !peer.secret && !peerOnline(peer)))
            .map(publicPeer)
    }
    function publicPeerList() {
        return visiblePeers()
    }
    function canOpenPeer(peer) {
        if (!peer?.secret) return false
        if (role() === 'slave') return false
        if (peer.role === 'slave' && peer.masterId && peer.masterId !== selfId)
            return false
        return true
    }
    function peerRoleLabel(peer) {
        return peer.role === 'slave' ? 'Slave' : 'Master'
    }
    function upsertPeer(info, { source = 'lan', host, port, scheme, baseUrl, lastSeen = now() } = {}) {
        if (!info?.id || info.id === selfId) return null
        if (isSelfPeer({ ...info, host: host || info.host, port: port || info.port, baseUrl: baseUrl || info.baseUrl }))
            return null
        let peer = peers.get(info.id)
        const isNew = !peer
        if (!peer) {
            peer = {
                id: info.id,
                name: text(info.name, 80) || info.id.slice(0, 8),
                role: info.role === 'slave' ? 'slave' : 'master',
                host: text(host || info.host, 200),
                port: Number(port || info.port) || 0,
                scheme: scheme || info.scheme || 'http',
                baseUrl: baseUrl || info.baseUrl || '',
                source,
                discoveredAt: lastSeen,
                lastSeen,
                lastContact: source === 'gossip' ? 0 : lastSeen,
            }
            peers.set(peer.id, peer)
        }
        else {
            const direct = source !== 'gossip'
            // A paired peer may move to a new LAN address or port after changing APs, and
            // phones often move from :80 to :8080. Direct LAN/scan observations are
            // authoritative for the endpoint; gossip never moves a paired peer.
            if (!peer.secret || direct) {
                peer.name = text(info.name, 80) || peer.name
                peer.role = info.role === 'slave' ? 'slave' : 'master'
                peer.host = text(host || info.host, 200) || peer.host
                peer.port = Number(port || info.port) || peer.port
                peer.scheme = scheme || info.scheme || peer.scheme
                peer.baseUrl = baseUrl || info.baseUrl || peer.baseUrl
            }
            else if (peer.secret && (source === 'lan' || source === 'scan')) {
                peer.name = text(info.name, 80) || peer.name
                peer.role = info.role === 'slave' ? 'slave' : 'master'
                peer.host = text(host || info.host, 200) || peer.host
                peer.port = Number(port || info.port) || peer.port
                peer.scheme = scheme || info.scheme || peer.scheme
                peer.baseUrl = baseUrl || info.baseUrl || peer.baseUrl
                peer.candidateBaseUrl = ''
            }
            else if (source === 'gossip' && peer.secret && baseUrl && baseUrl !== peer.baseUrl) {
                peer.candidateBaseUrl = baseUrl
                peer.candidateAt = lastSeen
            }
            else if (!peer.baseUrl) {
                peer.baseUrl = baseUrl || info.baseUrl || ''
            }
            if (source === 'manual')
                peer.source = 'manual'
            else if (!peer.source)
                peer.source = source
            peer.lastSeen = Math.max(Number(peer.lastSeen) || 0, lastSeen)
            if (direct)
                peer.lastContact = lastSeen
        }
        if (!peer.baseUrl && peer.host && peer.port)
            peer.baseUrl = peer.scheme + '://' + peer.host + ':' + peer.port
        persistPeers()
        if (isNew) {
            log('discovered peer', peer.name, peer.id.slice(0, 8), peer.baseUrl, 'via', source)
            notifyAdmins({ type: 'peers' })
        }
        maybeAutoPair(peer)
        return peer
    }
    function getPeer(id) {
        return peers.get(text(id, 100))
    }
    function removePeer(id, { notify = false } = {}) {
        const peer = peers.get(id)
        if (!peer) return false
        peers.delete(id)
        persistPeers()
        void refreshPeerMounts()
        notifyAdmins({ type: 'peers' })
        if (notify && peer.secret)
            void peerJson(peer, API_PREFIX + '_crossover_unpair', { body: { id: selfId } }).catch(() => {})
        return true
    }

    // ---------------------------------------------------------------------
    // HTTP helpers
    // ---------------------------------------------------------------------

    const agents = new Map()
    function agentFor(url, kind = 'control') {
        const isHttps = url.protocol === 'https:'
        const key = kind + '|' + (isHttps ? 'https|' : 'http|') + url.host
        let agent = agents.get(key)
        if (!agent) {
            const options = {
                keepAlive: true,
                maxSockets: kind === 'data' ? 8 : 4,
                maxFreeSockets: 2,
                scheduling: 'lifo',
            }
            if (isHttps)
                options.rejectUnauthorized = !false
            agent = isHttps ? new https.Agent(options) : new http.Agent(options)
            agents.set(key, agent)
        }
        return agent
    }

    function httpRequest(urlString, {
        method = 'GET',
        headers = {},
        body,
        timeout = 30_000,
        stream = false,
        signal,
        agentKind = 'control',
    } = {}) {
        return new Promise((resolve, reject) => {
            let url
            try { url = new URL(urlString) }
            catch { return reject(new Error('invalid URL')) }
            const lib = url.protocol === 'https:' ? https : http
            const request = lib.request({
                protocol: url.protocol,
                hostname: url.hostname,
                port: url.port || undefined,
                path: url.pathname + url.search,
                method,
                headers,
                agent: agentFor(url, agentKind),
                timeout,
                rejectUnauthorized: url.protocol === 'https:' ? !false : undefined,
            }, response => {
                if (stream) {
                    resolve({ response, request, status: response.statusCode, headers: response.headers })
                    return
                }
                const chunks = []
                let size = 0
                response.on('data', chunk => {
                    size += chunk.length
                    if (size > MAX_JSON_BYTES) {
                        request.destroy(new Error('response too large'))
                        return
                    }
                    chunks.push(chunk)
                })
                response.on('end', () => resolve({
                    status: response.statusCode || 0,
                    headers: response.headers,
                    text: Buffer.concat(chunks).toString('utf8'),
                }))
                response.on('error', reject)
            })
            request.on('timeout', () => request.destroy(new Error('timeout')))
            request.on('error', reject)
            if (signal) {
                if (signal.aborted) request.destroy(new Error('aborted'))
                else signal.addEventListener('abort', () => request.destroy(new Error('aborted')), { once: true })
            }
            if (body && typeof body.pipe === 'function')
                body.pipe(request)
            else
                request.end(body)
        })
    }

    function parseJsonResponse(result) {
        let json
        try { json = JSON.parse(result.text || '') }
        catch { json = null }
        return { status: result.status, headers: result.headers, json, text: result.text }
    }

    async function plainJson(baseUrl, pathname, body, { method = 'POST', timeout = 30_000 } = {}) {
        const result = await httpRequest(String(baseUrl || '').replace(/\/+$/, '') + pathname, {
            method,
            headers: {
                'content-type': 'application/json',
                'x-hfs-anti-csrf': '1',
                'user-agent': 'HFS-CrossOver/' + PLUGIN_VERSION,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            timeout,
        })
        const parsed = parseJsonResponse(result)
        if (!parsed.json)
            throw Object.assign(new Error('invalid response (' + parsed.status + ')'), { status: parsed.status })
        return parsed.json
    }

    function peerUrl(peer, pathname) {
        return peerBaseUrl(peer) + pathname
    }

    function signedHeadersFor(peer, { id = selfId, user = serviceUsername(), method = 'POST', path: pathname, query, bodyText, bodyHash } = {}) {
        // Koa-mount strips the /~/api prefix before apiMiddleware invokes a
        // customRest handler, while plugin middleware sees the full path.
        // Sign the same canonical path the receiver will use.
        const canonicalPath = pathname.startsWith(API_PREFIX) ? pathname.slice(API_PREFIX.length) : pathname
        return {
            'x-crossover-id': id,
            'x-crossover-user': user,
            ...protocol.signedHeaders(peer.secret, {
                id,
                user,
                method,
                path: canonicalPath,
                query,
                bodyText,
                bodyHash,
            }),
        }
    }

    const pairingRepairs = new Map()
    async function repairPeerPairing(peer) {
        if (!peer?.id || role() === 'slave')
            return false
        const last = pairingRepairs.get(peer.id) || 0
        if (now() - last < 60_000)
            return false
        pairingRepairs.set(peer.id, now())
        try {
            await pairPeer(peer, { mode: 'open' })
            log('re-paired after authentication failure', peer.name)
            // The clipboard push that discovered the bad pairing already set
            // localClip before sending. Replay it to the repaired peer so the
            // user's current cut/copy is not silently lost.
            if (localClip?.items?.length) {
                const clip = localClip
                await peerJson(peer, API_PREFIX + '_crossover_clipboard', {
                    body: {
                        clip: {
                            id: clip.id,
                            kind: clip.kind,
                            items: clip.items,
                            at: clip.at,
                            from: selfId,
                            fromName: serverName(),
                            user: clip.user,
                            signature: clip.signature,
                        },
                    },
                    user: clip.user,
                }).catch(error => log('clipboard replay failed', peer.name, error?.message || error))
            }
            return true
        }
        catch (error) {
            log('re-pair failed', peer.name, error?.message || error)
            return false
        }
    }

    function isPeerConnectionError(error) {
        const code = String(error?.code || '')
        if (['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET', 'EPIPE'].includes(code))
            return true
        return /ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|socket hang up|timeout/i.test(String(error?.message || error))
    }

    function peerEndpointCandidates(peer) {
        const list = []
        const add = value => {
            const clean = String(value || '').replace(/\/+$/, '')
            if (clean && !list.includes(clean)) list.push(clean)
        }
        // A directly discovered host/port is more trustworthy than a possibly
        // stale announced baseUrl. Try it first when they disagree.
        if (peer?.host && peer?.port)
            add((peer.scheme === 'https' ? 'https' : 'http') + '://' + peer.host + ':' + peer.port)
        add(peerBaseUrl(peer))
        add(peer?.candidateBaseUrl)
        return list
    }

    async function peerJson(peer, pathname, { body, user, query, method = 'POST', timeout = 30_000, retried = false } = {}) {
        if (!peer?.secret) throw Object.assign(new Error('server is not paired'), { code: 'CXO_UNPAIRED' })
        const bodyText = body === undefined ? '' : JSON.stringify(body)
        const qs = query ? protocol.canonicalQuery(query) : ''
        const headers = {
            'content-type': 'application/json',
            'x-hfs-anti-csrf': '1',
            'user-agent': 'HFS-CrossOver/' + PLUGIN_VERSION,
            ...signedHeadersFor(peer, { user: user || serviceUsername(), method, path: pathname, query, bodyText }),
        }
        const candidates = peerEndpointCandidates(peer)
        let lastError
        for (let index = 0; index < candidates.length; index++) {
            const base = candidates[index]
            let result
            try {
                result = await httpRequest(base + pathname + (qs ? '?' + qs : ''), {
                    method,
                    headers,
                    body: bodyText,
                    timeout,
                })
            }
            catch (error) {
                lastError = error
                if (!isPeerConnectionError(error) || index >= candidates.length - 1)
                    throw error
                continue
            }
            const parsed = parseJsonResponse(result)
            if (!parsed.json)
                throw Object.assign(new Error('invalid peer response (' + parsed.status + ')'), { status: parsed.status })
            if (parsed.json.ok === false && parsed.json.reason === 'auth') {
                if (!retried && await repairPeerPairing(peer))
                    return peerJson(peer, pathname, { body, user, query, method, timeout, retried: true })
                throw Object.assign(new Error('peer rejected authentication'), { code: 'CXO_AUTH' })
            }
            if (base !== peerBaseUrl(peer)) {
                try {
                    const url = new URL(base)
                    peer.baseUrl = base
                    peer.host = url.hostname
                    peer.port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
                    peer.scheme = url.protocol === 'https:' ? 'https' : 'http'
                    peer.candidateBaseUrl = ''
                    persistPeers()
                    notifyAdmins({ type: 'peers' })
                    log('peer endpoint repaired', peer.name, base)
                }
                catch {}
            }
            return parsed.json
        }
        throw lastError || new Error('peer request failed')
    }

    async function peerDownload(peer, remotePath, offset, { user, signal, end, range = false } = {}) {
        const pathname = PEER_PREFIX + 'download'
        const query = { path: remotePath }
        const bodyHash = protocol.sha256(protocol.canonicalQuery(query))
        const headers = {
            'user-agent': 'HFS-CrossOver/' + PLUGIN_VERSION,
            ...signedHeadersFor(peer, { user: user || serviceUsername(), method: 'GET', path: pathname, query, bodyHash }),
        }
        if (range || offset > 0 || end !== undefined)
            headers.range = 'bytes=' + Math.max(0, offset || 0) + '-' + (end !== undefined ? end : '')
        return httpRequest(peerUrl(peer, pathname) + '?' + protocol.canonicalQuery(query), {
            method: 'GET',
            headers,
            timeout: 0,
            stream: true,
            signal,
            agentKind: 'data',
        })
    }

    function speedBytesPerSecond() {
        return Math.max(0, Number(setting('speedLimit') || 0)) * 1024 * 1024
    }

    async function peerUpload(peer, meta, sourceFile, { signal, bytesPerSecond = 0 } = {}) {
        const pathname = PEER_PREFIX + 'upload'
        const metaText = protocol.base64url(JSON.stringify(meta))
        const offset = Math.max(0, Number(meta.offset) || 0)
        const remaining = Math.max(0, Number(meta.size || 0) - offset)
        const headers = {
            'content-type': 'application/octet-stream',
            'content-length': String(remaining),
            'user-agent': 'HFS-CrossOver/' + PLUGIN_VERSION,
            'x-crossover-meta': metaText,
            'x-crossover-offset': String(offset),
            ...signedHeadersFor(peer, {
                user: meta.user || serviceUsername(),
                method: 'POST',
                path: pathname,
                bodyText: metaText,
            }),
        }
        return new Promise((resolve, reject) => {
            const url = new URL(peerUrl(peer, pathname))
            const lib = url.protocol === 'https:' ? https : http
            let input
            let throttle
            let settled = false
            const finish = (error, value) => {
                if (settled) return
                settled = true
                try { input?.destroy() } catch {}
                try { throttle?.destroy() } catch {}
                if (error) {
                    try { request.destroy() } catch {}
                    reject(error)
                }
                else
                    resolve(value)
            }
            const request = lib.request({
                protocol: url.protocol,
                hostname: url.hostname,
                port: url.port || undefined,
                path: url.pathname,
                method: 'POST',
                headers,
                agent: agentFor(url, 'data'),
                timeout: 0,
                rejectUnauthorized: url.protocol === 'https:' ? !false : undefined,
            }, response => {
                const chunks = []
                response.on('data', chunk => chunks.push(chunk))
                response.on('end', () => {
                    let json
                    try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
                    catch { json = null }
                    if (!json)
                        return finish(new Error('invalid upload response (' + response.statusCode + ')'))
                    finish(null, json)
                })
                response.on('error', error => finish(error))
            })
            request.on('error', error => finish(error))
            if (signal) {
                if (signal.aborted) return finish(new Error('aborted'))
                signal.addEventListener('abort', () => finish(new Error('aborted')), { once: true })
            }
            input = fs.createReadStream(sourceFile, { start: offset })
            input.on('error', error => finish(error))
            throttle = engine.throttleTransform(bytesPerSecond)
            if (throttle) {
                throttle.on('error', error => finish(error))
                input.pipe(throttle).pipe(request)
            }
            else
                input.pipe(request)
        })
    }

    // ---------------------------------------------------------------------
    // Pairing
    // ---------------------------------------------------------------------

    const pairAttempts = new Map()
    function allowPairAttempt(ip) {
        const key = String(ip || '')
        const current = now()
        const list = (pairAttempts.get(key) || []).filter(ts => current - ts < 60_000)
        if (list.length >= 20) {
            pairAttempts.set(key, list)
            return false
        }
        list.push(current)
        pairAttempts.set(key, list)
        return true
    }

    function isPrivateIp(ip) {
        const value = String(ip || '').trim().replace(/^::ffff:/i, '')
        const version = net.isIP(value)
        if (version === 4) {
            const parts = value.split('.').map(Number)
            if (parts[0] === 10 || parts[0] === 127) return true
            if (parts[0] === 192 && parts[1] === 168) return true
            if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
            if (parts[0] === 169 && parts[1] === 254) return true
            return false
        }
        if (version === 6)
            return /^(fc|fd|fe80|::1)/i.test(value)
        return false
    }

    function relationMasterId(localRole, remoteRole, remoteId) {
        if (localRole === 'slave' && remoteRole === 'master') return remoteId
        if (localRole === 'master' && remoteRole === 'slave') return selfId
        return null
    }

    async function pairPeer(peer, { mode = 'password', username, password, baseUrl } = {}) {
        if (!peer?.id || peer.id === selfId)
            throw Object.assign(new Error('invalid peer'), { code: 'CXO_PEER' })
        if (role() === 'slave')
            throw Object.assign(new Error('slave servers cannot initiate pairing'), { code: 'CXO_SLAVE' })
        const targetBase = baseUrl || peerBaseUrl(peer)
        if (!targetBase)
            throw Object.assign(new Error('peer has no address'), { code: 'CXO_ADDRESS' })
        const ts = now()
        const nonce = protocol.randomId(12)
        const user = serviceUsername()
        let body
        if (mode === 'open') {
            body = {
                v: 1, mode: 'open', id: selfId, name: serverName(), role: role(),
                scheme: preferredScheme(), port: listeningPort(), host: selfAddress(),
                baseUrl: selfBaseUrl(), user, ts, nonce,
            }
        }
        else if (mode === 'password') {
            if (!username || !password)
                throw Object.assign(new Error('username and password are required'), { code: 'CXO_CREDENTIALS' })
            body = {
                v: 1, mode: 'password', id: selfId, name: serverName(), role: role(),
                scheme: preferredScheme(), port: listeningPort(), host: selfAddress(),
                baseUrl: selfBaseUrl(), user, ts, nonce, username, password,
            }
        }
        else
            throw Object.assign(new Error('unknown pairing mode'), { code: 'CXO_MODE' })
        const response = await plainJson(targetBase, API_PREFIX + '_crossover_pair', body, { timeout: 45_000 })
        if (!response.ok)
            throw Object.assign(new Error(response.error || response.reason || 'pairing refused'), { code: 'CXO_PAIR', response })
        if (response.id === selfId)
            throw Object.assign(new Error('cannot pair a server with itself'), { code: 'CXO_SELF' })
        const secret = mode === 'open'
            ? text(response.secret, 200)
            : protocol.deriveSecret(password, 'password', selfId, response.id)
        if (!secret)
            throw Object.assign(new Error('pairing response did not include a secret'), { code: 'CXO_PAIR' })
        const masterId = relationMasterId(role(), response.role, response.id)
        const record = upsertPeer({
            id: response.id,
            name: response.name,
            role: response.role,
            host: new URL(targetBase).hostname,
            port: Number(new URL(targetBase).port) || (targetBase.startsWith('https') ? 443 : 80),
            scheme: targetBase.startsWith('https') ? 'https' : 'http',
            baseUrl: targetBase,
        }, { source: peer.source === 'manual' ? 'manual' : 'lan' })
        Object.assign(record, {
            secret,
            authType: mode,
            pairedAt: now(),
            lastSeen: now(),
            remoteUser: text(response.user, 100),
            // On this side the peer's requests map to our service account.
            mapTo: serviceUsername(),
            masterId,
            name: text(response.name, 80) || record.name,
            role: response.role === 'slave' ? 'slave' : 'master',
            baseUrl: targetBase,
        })
        persistPeers()
        log('paired with', record.name, record.id.slice(0, 8), 'mode', mode)
        await refreshPeerMounts()
        notifyAdmins({ type: 'peers' })
        void gossipWith(record)
        return record
    }

    async function pairHandler(params, ctx) {
        if (!allowPairAttempt(ctx.ip))
            return { ok: false, error: 'Too many pairing attempts' }
        if (params?.v !== 1 || !params.id || params.id === selfId)
            return { ok: false, error: 'Invalid pairing request' }
        const ts = Number(params.ts)
        if (!Number.isFinite(ts) || Math.abs(now() - ts) > protocol.MAX_CLOCK_SKEW)
            return { ok: false, error: 'Pairing request expired' }
        const remoteRole = params.role === 'slave' ? 'slave' : 'master'
        if (role() === 'slave' && remoteRole === 'slave')
            return { ok: false, error: 'Slave servers cannot pair with each other' }
        if (role() === 'slave') {
            const existingMaster = [...peers.values()].find(peer => peer.id === peer.masterId && peer.role === 'master')
            if (existingMaster && existingMaster.id !== params.id)
                return { ok: false, error: 'This slave is already paired with another master' }
        }

        let account
        let source
        let mode
        if (params.mode === 'open') {
            if (!isPrivateIp(ctx.ip))
                return { ok: false, error: 'Automatic LAN pairing is only allowed from a private network' }
            const remoteUser = normalizeUsernameSafe(params.user)
            account = getAccount(remoteUser)
            if (!account || !isAdminAccount(account))
                account = getAccount(serviceUsername())
            if (!isAdminAccount(account))
                return { ok: false, error: 'No administrator account available for pairing' }
            mode = 'open'
        }
        else if (params.mode === 'password') {
            const username = normalizeUsernameSafe(params.username)
            if (!username || !params.password)
                return { ok: false, error: 'Username and password are required' }
            try { account = await srpCheck(username, params.password) }
            catch { account = undefined }
            if (!account || !isAdminAccount(account))
                return { ok: false, error: 'Invalid administrator credentials' }
            mode = 'password'
            source = String(params.password)
        }
        else
            return { ok: false, error: 'Unknown pairing mode' }

        const secret = mode === 'open'
            ? protocol.randomId(32)
            : protocol.deriveSecret(source, 'password', params.id, selfId)
        const masterId = relationMasterId(role(), remoteRole, params.id)
        const parsed = protocol.parseHttpUrl(params.baseUrl) || protocol.parseHttpUrl(
            (params.scheme || 'http') + '://' + (ctx.ip || params.host) + ':' + (params.port || 80))
        // For automatic LAN pairing the TCP source address is authoritative
        // even when the peer advertises a stale baseUrl after changing AP.
        const sourceIp = String(ctx.ip || '').replace(/^::ffff:/i, '')
        const endpoint = mode === 'open' && sourceIp
            ? {
                host: sourceIp,
                port: Number(params.port) || 80,
                scheme: params.scheme === 'https' ? 'https' : 'http',
                baseUrl: (params.scheme === 'https' ? 'https' : 'http') + '://' + sourceIp + ':' + (Number(params.port) || 80),
            }
            : parsed
        const record = upsertPeer({
            id: params.id,
            name: params.name,
            role: remoteRole,
            host: endpoint?.host || ctx.ip,
            port: endpoint?.port || Number(params.port) || 80,
            scheme: endpoint?.scheme || params.scheme || 'http',
            baseUrl: endpoint?.baseUrl,
        }, {
            source: 'lan',
            host: endpoint?.host || ctx.ip,
            port: endpoint?.port || Number(params.port) || 80,
            scheme: endpoint?.scheme || params.scheme || 'http',
            baseUrl: endpoint?.baseUrl,
        })
        Object.assign(record, {
            secret,
            authType: mode,
            pairedAt: now(),
            lastSeen: now(),
            remoteUser: normalizeUsernameSafe(params.user),
            mapTo: account.username,
            masterId,
            name: text(params.name, 80) || record.name,
            role: remoteRole,
        })
        if (endpoint?.baseUrl) {
            record.baseUrl = endpoint.baseUrl
            record.host = endpoint.host
            record.port = endpoint.port
            record.scheme = endpoint.scheme
        }
        persistPeers()
        await refreshPeerMounts()
        notifyAdmins({ type: 'peers' })
        log('paired by', record.name, record.id.slice(0, 8), 'mode', mode)
        void gossipWith(record)
        return {
            ok: true,
            id: selfId,
            name: serverName(),
            role: role(),
            scheme: preferredScheme(),
            port: listeningPort(),
            user: serviceUsername(),
            mapTo: account.username,
            masterId,
            secret: mode === 'open' ? secret : undefined,
        }
    }

    async function fetchPeerInfo(baseUrl, timeout = 8000) {
        const result = await httpRequest(String(baseUrl || '').replace(/\/+$/, '') + API_PREFIX + '_get_crossover_info', {
            headers: { 'x-hfs-anti-csrf': '1', 'user-agent': 'HFS-CrossOver/' + PLUGIN_VERSION },
            timeout,
        })
        const parsed = parseJsonResponse(result)
        if (!parsed.json?.ok || parsed.json.plugin !== PLUGIN_ID)
            throw Object.assign(new Error('Not a CrossOver server'), { code: 'CXO_INFO' })
        return parsed.json
    }

    async function sendEndpointHello(peer) {
        if (!peer?.secret) return
        const baseUrl = selfBaseUrl()
        let url
        try { url = new URL(baseUrl) }
        catch { return }
        await peerJson(peer, API_PREFIX + '_crossover_hello', {
            body: {
                baseUrl,
                host: url.hostname,
                port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
                scheme: url.protocol === 'https:' ? 'https' : 'http',
                name: serverName(),
                role: role(),
            },
            user: serviceUsername(),
            timeout: 5000,
        })
    }

    // ---------------------------------------------------------------------
    // Signed peer request verification
    // ---------------------------------------------------------------------

    const seenNonces = new Map()
    function rememberNonce(peerId, nonce, ts) {
        const key = peerId + '|' + nonce
        seenNonces.set(key, ts)
        if (seenNonces.size > MAX_RECENT_NONCES) {
            const cutoff = now() - protocol.MAX_CLOCK_SKEW * 2
            for (const [k, at] of seenNonces)
                if (at < cutoff) seenNonces.delete(k)
            while (seenNonces.size > MAX_RECENT_NONCES)
                seenNonces.delete(seenNonces.keys().next().value)
        }
    }

    function resolvePeerAccount(peer, username) {
        const wanted = normalizeUsernameSafe(username || peer.remoteUser)
        let account = wanted ? getAccount(wanted) : undefined
        if (!account && peer.mapTo)
            account = getAccount(normalizeUsernameSafe(peer.mapTo))
        if (!account && peer.remoteUser)
            account = getAccount(normalizeUsernameSafe(peer.remoteUser))
        return account && accountCanLogin(account) ? account : undefined
    }

    function resolveTicketAccount(peer, username) {
        // SSO is username-only. The pairing fallback is for trusted
        // background requests, not for logging a browser in with another
        // account's role.
        const account = getAccount(normalizeUsernameSafe(username))
        return account && accountCanLogin(account) ? account : undefined
    }

    function fakeCtx(account) {
        // A non-loopback address avoids HFS's localhost-admin shortcut. The
        // mapped account's own administrator flag is what grants permissions.
        return {
            state: {
                account,
                params: {},
                query: {},
            },
            ip: '203.0.113.10',
            method: 'GET',
            path: '/',
            query: {},
            headers: {},
            session: {},
            host: '203.0.113.10',
            isAborted: () => false,
            get(name) { return name === 'host' ? '203.0.113.10' : '' },
            logExtra() {},
            throw(status, message) {
                const error = new Error(message || String(status))
                error.status = status
                throw error
            },
        }
    }

    function verifyPeerRequest(ctx, bodyText, { method = ctx.method, path: pathname = ctx.path, query = ctx.query, bodyHash: providedHash } = {}) {
        const id = text(ctx.get('x-crossover-id'), 100)
        const nonce = text(ctx.get('x-crossover-nonce'), 100)
        const signature = text(ctx.get('x-crossover-signature'), 200)
        const ts = Number(ctx.get('x-crossover-ts'))
        const peer = peers.get(id)
        if (!peer?.secret || !nonce || !signature || !Number.isFinite(ts))
            return { ok: false, error: 'missing peer signature', status: HTTP_UNAUTHORIZED }
        if (Math.abs(now() - ts) > protocol.MAX_CLOCK_SKEW)
            return { ok: false, error: 'stale peer signature', status: HTTP_UNAUTHORIZED }
        if (seenNonces.has(id + '|' + nonce))
            return { ok: false, error: 'replayed peer request', status: HTTP_UNAUTHORIZED }
        const bodyHash = providedHash || protocol.sha256(bodyText || '')
        if (!protocol.verify(peer.secret, { method, path: pathname, query, ts, nonce, bodyHash }, signature)) {
            warn('signature mismatch', {
                peer: id.slice(0, 8),
                method,
                path: pathname,
                query,
                bodyHash,
                signature: String(signature).slice(0, 12),
                expected: protocol.sign(peer.secret, { method, path: pathname, query, ts, nonce, bodyHash }).slice(0, 12),
                body: String(bodyText || '').slice(0, 300),
            })
            return { ok: false, error: 'invalid peer signature', status: HTTP_UNAUTHORIZED }
        }
        const account = resolvePeerAccount(peer, ctx.get('x-crossover-user'))
        if (!account)
            return { ok: false, error: 'peer account not available', status: HTTP_FORBIDDEN }
        rememberNonce(id, nonce, ts)
        peer.lastSeen = now()
        persistPeers()
        return { ok: true, peer, account }
    }

    function signedFailure(result) {
        return { ok: false, reason: 'auth', error: result.error || 'unauthorized' }
    }

    // ---------------------------------------------------------------------
    // Discovery: UDP beacons and HTTP subnet scan
    // ---------------------------------------------------------------------

    const discovery = {
        socket: null,
        lastAnnounce: 0,
        lastScan: 0,
        scanInProgress: false,
        lastError: '',
        lastFound: 0,
        lastScanAt: 0,
        startedAt: 0,
        scanTimer: null,
        duplicateIdentity: null,
        autoRepairAt: 0,
    }

    function udpPort() {
        const value = Number(api.getConfig('discoveryPort'))
        return Number.isFinite(value) && value >= 1024 && value <= 65535 ? value : DEFAULT_DISCOVERY_PORT
    }

    function announcement() {
        return JSON.stringify({
            t: 'cxo-hello',
            v: 1,
            id: selfId,
            name: serverName(),
            role: role(),
            scheme: preferredScheme(),
            port: listeningPort(),
            host: selfAddress(),
            baseUrl: selfBaseUrl(),
            ts: now(),
            nonce: protocol.randomId(8),
        })
    }

    function bindDiscoverySocket() {
        if (discovery.socket) return
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
        discovery.socket = socket
        socket.on('error', error => {
            discovery.lastError = String(error?.message || error)
            warn('discovery socket error', discovery.lastError)
            try { socket.close() } catch {}
            if (discovery.socket === socket) discovery.socket = null
        })
        socket.on('message', (buffer, rinfo) => {
            if (buffer.length > 4096) return
            let message
            try { message = JSON.parse(buffer.toString('utf8')) }
            catch { return }
            if (message?.t !== 'cxo-hello' || message.v !== 1 || !message.id) return
            if (message.id === selfId) {
                markDuplicateIdentity(rinfo.address, message.port, message.baseUrl)
                return
            }
            log('udp rx', message.id.slice(0, 8), message.name, 'port', message.port, 'base', message.baseUrl, 'from', rinfo.address + ':' + rinfo.port)
            // Do not trust the sender's announced baseUrl for the network
            // address: after moving APs it can still advertise its old IP.
            // The UDP source address is the address that actually reached us.
            const scheme = message.scheme === 'https' ? 'https' : 'http'
            const baseUrl = scheme + '://' + rinfo.address + ':' + (Number(message.port) || 80)
            const peer = upsertPeer(message, {
                source: 'lan',
                host: rinfo.address,
                port: Number(message.port) || 80,
                scheme,
                baseUrl,
            })
            if (peer && message.reply !== true) {
                try {
                    const response = JSON.parse(announcement())
                    response.reply = true
                    socket.send(JSON.stringify(response), rinfo.port, rinfo.address)
                }
                catch {}
            }
        })
        socket.bind(udpPort(), '0.0.0.0', () => {
            discovery.startedAt = now()
            discovery.lastError = ''
            try { socket.setBroadcast(true) } catch {}
            try { socket.setMulticastTTL(1) } catch {}
            for (const address of localAddresses()) {
                try { socket.addMembership(MULTICAST_ADDRESS, address.address) }
                catch {}
            }
            log('UDP discovery listening on', udpPort())
            announceNow()
        })
    }

    function stopDiscoverySocket() {
        const socket = discovery.socket
        discovery.socket = null
        if (socket) {
            try { socket.close() } catch {}
        }
    }

    function announceNow() {
        const socket = discovery.socket
        if (!socket) return
        discovery.lastAnnounce = now()
        const payload = Buffer.from(announcement())
        log('announce', listeningPort(), selfBaseUrl())
        const port = udpPort()
        const targets = new Set(['255.255.255.255'])
        for (const address of localAddresses()) {
            const broadcast = broadcastAddress(address.address, address.netmask)
            if (broadcast) targets.add(broadcast)
        }
        for (const target of targets) {
            try { socket.send(payload, port, target) } catch {}
        }
        try { socket.send(payload, port, MULTICAST_ADDRESS) } catch {}
    }

    function broadcastAddress(address, netmask) {
        try {
            const ip = address.split('.').map(Number)
            const mask = netmask.split('.').map(Number)
            if (ip.length !== 4 || mask.length !== 4) return ''
            return ip.map((value, index) => (value | (~mask[index] & 255)) & 255).join('.')
        }
        catch { return '' }
    }

    function scanPorts() {
        const ports = new Set([listeningPort()])
        const configured = text(api.getConfig('scanPorts'), 300)
        for (const part of configured.split(/[\s,;]+/)) {
            const port = Number(part)
            if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port)
        }
        // A peer that moves to another AP may now be on a new host but keeps
        // its port. Include known peer ports so the subnet scan can find it
        // even when scanPorts only lists 80.
        for (const peer of peers.values()) {
            const port = Number(peer?.port)
            if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port)
        }
        return [...ports]
    }

    function scanTargets() {
        const targets = new Map()
        const add = (host, port) => {
            host = String(host || '').trim()
            if (!host || host === '0.0.0.0') return
            if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
                const parsed = protocol.parseHttpUrl(host)
                if (!parsed) return
                host = parsed.host
                if (parsed.port) port = parsed.port
                targets.set(host + ':' + port, { host, port, scheme: parsed.scheme })
                return
            }
            const match = /^(.+):(\d+)$/.exec(host)
            if (match) {
                host = match[1]
                port = Number(match[2])
            }
            targets.set(host + ':' + port, { host, port, scheme: port === 443 ? 'https' : 'http' })
        }
        const ports = scanPorts()
        if (setting('scanSubnet') !== false && role() === 'master') {
            for (const address of localAddresses()) {
                if (!address.suitable) continue
                // A /16 or larger local network cannot be scanned in full.
                // Always cover the local /24 so a client that changes AP/IP
                // is seen even when its DHCP lease moves to another /24.
                const mask = scanMaskFor(address.netmask)
                const hosts = subnetHosts(address.address, mask, 512)
                for (const host of hosts)
                    for (const port of ports)
                        add(host, port)
            }
        }
        // Known peers may be on a routed subnet (for example a second LAN
        // 10.163.x.x). Scan their /24 too: if a peer was last seen at
        // 10.163.16.182 and is now 10.163.16.46, this finds the new address.
        for (const peer of peers.values()) {
            const host = text(peer?.host || '', 64)
            if (net.isIP(host) !== 4 || !isPrivateIp(host)) continue
            const octets = host.split('.').map(Number)
            const port = Number(peer?.port) || 80
            for (let index = 1; index <= 254; index++)
                add(octets[0] + '.' + octets[1] + '.' + octets[2] + '.' + index, port)
        }
        for (const entry of text(api.getConfig('extraHosts'), 1000).split(/[\s,;]+/)) {
            if (!entry) continue
            const parsed = protocol.parseHttpUrl(entry)
            if (parsed)
                add(parsed.host, parsed.port)
            else
                for (const port of ports) add(entry, port)
        }
        // Always probe the local machine's configured ports, but skip self.
        for (const port of ports) add('127.0.0.1', port)
        return [...targets.values()]
    }

    function scanMaskFor(netmask) {
        const parts = String(netmask || '').split('.').map(Number)
        if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255))
            return '255.255.255.0'
        const prefix = parts.reduce((sum, part) => sum + part.toString(2).split('1').length - 1, 0)
        return prefix < 24 ? '255.255.255.0' : String(netmask)
    }

    function subnetHosts(address, netmask, maxHosts) {
        try {
            const ip = address.split('.').map(Number)
            const mask = netmask.split('.').map(Number)
            if (ip.length !== 4 || mask.length !== 4) return []
            const network = ip.map((value, index) => value & mask[index])
            const prefix = mask.reduce((sum, part) => sum + part.toString(2).split('1').length - 1, 0)
            if (prefix < 8) return []
            const limit = Math.min(maxHosts, Math.pow(2, 32 - prefix) - 2)
            const base = ((network[0] << 24) | (network[1] << 16) | (network[2] << 8) | network[3]) >>> 0
            const hosts = []
            for (let index = 1; index <= limit; index++) {
                const value = base + index
                hosts.push([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.'))
            }
            return hosts
        }
        catch { return [] }
    }

    function markDuplicateIdentity(host, port, baseUrl, rinfoAddress) {
        if (!host || /^(127\.|::1$|localhost$)/i.test(host))
            return
        const local = localAddresses().map(item => item.address)
        if (local.includes(host) || local.includes(rinfoAddress))
            return
        discovery.duplicateIdentity = {
            host,
            port: Number(port) || 80,
            baseUrl: baseUrl || ('http://' + host + (port && Number(port) !== 80 ? ':' + port : '')),
            at: now(),
        }
        discovery.lastError = 'Duplicate server identity at ' + host
        notifyAdmins({ type: 'peers' })
        // Two servers must never share an identity. The server with the
        // lexicographically smaller base URL repairs itself, so only one side
        // regenerates and the mesh can re-pair without a regeneration loop.
        const own = selfBaseUrl().replace(/\/+$/, '').toLowerCase()
        const other = String(discovery.duplicateIdentity.baseUrl || '').replace(/\/+$/, '').toLowerCase()
        if (!discovery.autoRepairAt && activeJobs.size === 0 && own < other) {
            discovery.autoRepairAt = now()
            setTimeout(() => {
                if (discovery.autoRepairAt && activeJobs.size === 0) {
                    regenerateIdentityNow().catch(error => {
                        discovery.lastError = 'Identity auto-repair failed: ' + String(error?.message || error)
                    })
                }
            }, 1500).unref?.()
        }
    }

    async function probeHost(host, port, scheme) {
        try {
            const baseUrl = scheme + '://' + host + ':' + port
            const info = await fetchPeerInfo(baseUrl, 1500)
            if (info.id === selfId) {
                markDuplicateIdentity(host, port, baseUrl)
                return null
            }
            const peer = upsertPeer(info, {
                source: 'lan',
                host,
                port,
                scheme,
                baseUrl,
            })
            return peer
        }
        catch { return null }
    }

    async function probePeerPresence(peer) {
        if (!peer?.secret || !peerBaseUrl(peer))
            return false
        const candidateUrl = text(peer.candidateBaseUrl, 500).replace(/\/+$/, '')
        const tryUrl = async (baseUrl, signed) => {
            if (!baseUrl) return false
            const info = await fetchPeerInfo(baseUrl, 3500)
            if (info?.id !== peer.id) return false
            if (signed) {
                let url
                try { url = new URL(baseUrl) }
                catch { return false }
                const candidate = {
                    ...peer,
                    host: url.hostname,
                    port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
                    scheme: url.protocol === 'https:' ? 'https' : 'http',
                    baseUrl,
                }
                const proof = await peerJson(candidate, API_PREFIX + '_crossover_stat', {
                    body: { path: '/' },
                    user: serviceUsername(),
                    timeout: 5000,
                }).catch(() => null)
                if (!proof?.ok) return false
            }
            peer.lastContact = now()
            peer.lastSeen = now()
            peer.name = text(info.name, 80) || peer.name
            peer.role = info.role === 'slave' ? 'slave' : 'master'
            if (signed) {
                let url
                try { url = new URL(baseUrl) }
                catch { return true }
                peer.host = url.hostname
                peer.port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
                peer.scheme = url.protocol === 'https:' ? 'https' : 'http'
                peer.baseUrl = baseUrl
                peer.candidateBaseUrl = ''
            }
            persistPeers()
            notifyAdmins({ type: 'peers' })
            void flushPendingClipCancels(peer)
            void sendEndpointHello(peer).catch(() => {})
            return true
        }
        try {
            if (await tryUrl(peerBaseUrl(peer), false))
                return true
        }
        catch {}
        if (candidateUrl && candidateUrl !== peerBaseUrl(peer)) {
            try {
                return await tryUrl(candidateUrl, true)
            }
            catch {}
        }
        return false
    }

    function presenceTick() {
        if (role() === 'slave')
            return
        void detectRouteAddress()
        for (const peer of peers.values()) {
            if (!peer.secret || !peer.baseUrl) continue
            if (now() - (peer.lastProbe || 0) < 60_000) continue
            peer.lastProbe = now()
            void probePeerPresence(peer).catch(() => {})
        }
    }

    async function scanNow() {
        if (discovery.scanInProgress || role() === 'slave')
            return { ok: true, skipped: true }
        discovery.scanInProgress = true
        discovery.duplicateIdentity = null
        const started = now()
        let found = 0
        try {
            const targets = scanTargets()
            log('scanning', targets.length, 'endpoints')
            const queue = targets.slice()
            const workers = Array.from({ length: Math.min(32, queue.length) }, async () => {
                while (queue.length) {
                    const target = queue.shift()
                    if (!target) return
                    const peer = await probeHost(target.host, target.port, target.scheme)
                    if (peer) found++
                }
            })
            await Promise.all(workers)
            discovery.lastFound = found
            discovery.lastScanAt = now()
            discovery.lastScan = now()
            discovery.lastError = ''
            if (found) notifyAdmins({ type: 'peers' })
            log('scan finished in', now() - started, 'ms, found', found)
        }
        catch (error) {
            discovery.lastError = String(error?.message || error)
            warn('scan failed', discovery.lastError)
        }
        finally {
            discovery.scanInProgress = false
        }
        return { ok: true, found: discovery.lastFound, at: discovery.lastScanAt }
    }

    const autoPairTimers = new Map()
    function maybeAutoPair(peer) {
        if (!peer || peer.secret || role() === 'slave')
            return
        if (autoPairTimers.has(peer.id)) return
        autoPairTimers.set(peer.id, setTimeout(async () => {
            autoPairTimers.delete(peer.id)
            const fresh = peers.get(peer.id)
            if (!fresh || fresh.secret || role() === 'slave')
                return
            try {
                log('auto-pairing', fresh.name)
                await pairPeer(fresh, { mode: 'open' })
            }
            catch (error) {
                log('auto-pair failed', fresh.name, error?.message || error)
            }
        }, 1200 + Math.random() * 1200))
    }

    // ---------------------------------------------------------------------
    // Gossip
    // ---------------------------------------------------------------------

    async function gossipWith(peer) {
        if (!peer?.secret || peer.role !== 'master' || role() === 'slave') return
        const list = [...peers.values()]
            .filter(other => other.id !== peer.id && (other.baseUrl || other.host))
            .slice(0, MAX_GOSSIP_PEERS)
            .map(other => ({
                id: other.id,
                name: other.name,
                role: other.role,
                host: other.host,
                port: other.port,
                scheme: other.scheme,
                baseUrl: other.baseUrl,
                masterId: other.masterId || null,
            }))
        if (!list.length) return
        try {
            const response = await peerJson(peer, API_PREFIX + '_crossover_gossip', {
                body: { peers: list },
                user: serviceUsername(),
            })
            if (Array.isArray(response?.peers))
                mergeGossip(response.peers, peer)
        }
        catch (error) {
            log('gossip failed', peer.name, error?.message || error)
        }
    }

    function mergeGossip(list, fromPeer) {
        for (const item of list.slice(0, MAX_GOSSIP_PEERS)) {
            if (!item?.id || item.id === selfId || isSelfPeer(item)) continue
            upsertPeer(item, {
                source: 'gossip',
                host: item.host,
                port: item.port,
                scheme: item.scheme,
                baseUrl: item.baseUrl,
            })
        }
        notifyAdmins({ type: 'peers' })
    }

    // ---------------------------------------------------------------------
    // API account helpers
    // ---------------------------------------------------------------------

    function apiAccount(ctx) {
        const username = getCurrentUsername(ctx)
        return username ? getAccount(username) : undefined
    }
    function requireLocalAdmin(ctx) {
        if (!isAdminCtx(ctx))
            return { ok: false, reason: 'forbidden', error: 'Administrator access required' }
        if (role() === 'slave')
            return { ok: false, reason: 'slave', error: 'This server is a slave. It cannot administer peers.' }
        return null
    }
    function localUser(ctx) {
        const username = getCurrentUsername(ctx)
        return username ? normalizeUsername(username) : ''
    }

    // ---------------------------------------------------------------------
    // File-system helpers backed by the HFS VFS
    // ---------------------------------------------------------------------

    function encodeRemotePath(uri) {
        return '/' + String(uri || '').split('/').filter(Boolean).map(segment => {
            try {
                const decoded = decodeURIComponent(segment)
                return pathEncode(decoded)
            }
            catch {
                // A literal '%' in a decoded name is not a valid escape.
                return pathEncode(segment)
            }
        }).join('/')
    }

    async function resolveNode(uri, account, { allowMissing = false, includeHidden = true } = {}) {
        const ctx = fakeCtx(account)
        let node = await urlToNode(uri, ctx, undefined, { allowMissing, includeHidden }).catch(() => undefined)
        if (node)
            return node
        // Peer paths are stored as decoded names. HFS expects URI-encoded VFS
        // paths, so names such as "55%.pct" or "a#b" need one encoding pass.
        const encoded = encodeRemotePath(uri)
        if (encoded && encoded !== uri)
            node = await urlToNode(encoded, ctx, undefined, { allowMissing, includeHidden }).catch(() => undefined)
        return node
    }

    function nodeUri(node) {
        return node?.vfsPath || ''
    }

    function safeDestinationName(name) {
        const clean = protocol.sanitizeName(name)
        if (!clean) throw Object.assign(new Error('invalid file name'), { code: 'CXO_NAME' })
        return clean
    }

    function conflictName(dir, name, policy) {
        policy = ['overwrite', 'rename', 'skip'].includes(policy) ? policy : (defaultConflict)
        if (!fs.existsSync(path.join(dir, name))) return { name, exists: false, skip: false }
        if (policy === 'skip') return { name, exists: true, skip: true }
        if (policy === 'rename') return { name: engine.uniqueName(dir, name), exists: true, skip: false }
        return { name, exists: true, skip: false, overwrite: true }
    }

    // ---------------------------------------------------------------------
    // Network staging + SafeMove handoff
    // ---------------------------------------------------------------------

    function cleanStageId(value) {
        const id = text(value, 80)
        return /^[A-Za-z0-9_-]{6,80}$/.test(id) ? id : randomId(12)
    }

    function stageRelPath(root, rel) {
        const clean = protocol.sanitizeRelativePath(rel)
        if (!clean) throw Object.assign(new Error('invalid staging path'), { code: 'CXO_PATH' })
        return engine.safeJoin(root, clean)
    }

    function stageRelUri(rootUri, rel) {
        const clean = protocol.sanitizeRelativePath(rel)
        if (!clean) throw Object.assign(new Error('invalid staging path'), { code: 'CXO_PATH' })
        const uri = joinVfs(rootUri, clean.split('/').map(pathEncode).join('/'))
        return uri.startsWith('/') ? uri : '/' + uri
    }

    async function createStageRoot(destNode, stageId, account) {
        const ctx = fakeCtx(account)
        let parentNode = destNode
        const configured = text(setting('stagingPath'), 2000).trim()
        if (configured) {
            parentNode = await resolveNode(configured, account, { includeHidden: true })
            if (!parentNode?.source)
                throw Object.assign(new Error('Configured staging folder does not exist'), { code: 'CXO_STAGE' })
            if (!nodeIsFolder(parentNode))
                throw Object.assign(new Error('Configured staging path is not a folder'), { code: 'CXO_STAGE' })
            if (!hasPermission(parentNode, 'can_upload', ctx))
                throw Object.assign(new Error('No upload permission on the staging folder'), { code: 'CXO_PERMISSION' })
        }
        const parentStat = await engine.statSafe(parentNode.source)
        if (!parentStat?.isDirectory() || parentStat.isSymbolicLink())
            throw Object.assign(new Error('Staging parent is not a regular folder'), { code: 'CXO_STAGE' })
        const directory = 'crossover-staging-' + stageId
        const rootPath = path.join(parentNode.source, directory)
        await engine.ensureDir(rootPath)
        let rootUri = joinVfs(parentNode.vfsPath || '/', pathEncode(directory))
        if (!rootUri.startsWith('/')) rootUri = '/' + rootUri
        const node = await resolveNode(rootUri, account, { includeHidden: true })
        if (!node?.source)
            throw Object.assign(new Error('Staging folder is not visible in the VFS'), { code: 'CXO_STAGE' })
        return {
            stageId,
            rootPath,
            rootUri,
            parentNode,
            parentUri: parentNode.vfsPath || '/',
        }
    }

    async function mergeStagedFolder(stageSource, destRoot, policy) {
        const walk = async (sourceDir, destDir) => {
            const entries = await fsp.readdir(sourceDir, { withFileTypes: true })
            for (const entry of entries) {
                const source = path.join(sourceDir, entry.name)
                let target = path.join(destDir, entry.name)
                let existing = await engine.statSafe(target)
                if (entry.isDirectory()) {
                    if (existing) {
                        if (policy === 'skip') continue
                        if (!existing.isDirectory()) {
                            if (policy === 'rename')
                                target = engine.uniqueName(destDir, entry.name)
                            else
                                await engine.removePath(target, { recursive: false })
                        }
                        else if (policy === 'rename') {
                            target = engine.uniqueName(destDir, entry.name)
                        }
                    }
                    await fsp.mkdir(target, { recursive: true })
                    await walk(source, target)
                }
                else {
                    if (existing) {
                        if (policy === 'skip') continue
                        if (policy === 'rename')
                            target = engine.uniqueName(destDir, entry.name)
                        else
                            await engine.removePath(target, { recursive: false })
                    }
                    await fsp.mkdir(path.dirname(target), { recursive: true })
                    try { await fsp.rename(source, target) }
                    catch {
                        await fsp.copyFile(source, target)
                        await fsp.rm(source, { force: true })
                    }
                }
            }
        }
        await walk(stageSource, destRoot)
    }

    async function finalizeStage({ destNode, stage, items, kind, account, job, conflict, innerConflict }) {
        const ctx = fakeCtx(account)
        const destUri = (/\/$/.test(destNode.vfsPath || '/') ? destNode.vfsPath : (destNode.vfsPath || '/') + '/')
        const finals = []
        const safeResults = []
        if (job) {
            job.status = 'finalizing'
            job.current = 'SafeMove: publishing'
            notifyJob(job)
        }
        for (const item of items) {
            const stageName = protocol.sanitizeRelativePath(item?.stageName)
            let finalName = protocol.sanitizeName(item?.finalName || item?.stageName)
            if (!stageName || !finalName)
                throw new Error('invalid staged item')
            const isFolder = Boolean(item.isFolder)
            const policy = conflict || job?.conflict || defaultConflict
            const nestedPolicy = innerConflict || job?.innerConflict || policy
            let finalPath = path.join(destNode.source, finalName)
            let existing = await engine.statSafe(finalPath)
            let mergedFolder = false
            if (existing) {
                if (policy === 'skip')
                    continue
                if (isFolder) {
                    if (policy === 'rename') {
                        finalName = engine.uniqueName(destNode.source, finalName)
                        finalPath = path.join(destNode.source, finalName)
                        existing = null
                    }
                    else if (policy === 'overwrite')
                        mergedFolder = true
                }
                else {
                    if (policy === 'rename') {
                        finalName = engine.uniqueName(destNode.source, finalName)
                        finalPath = path.join(destNode.source, finalName)
                        existing = null
                    }
                    else
                        await engine.removePath(finalPath, { recursive: false })
                }
            }
            const sourceUri = stageRelUri(stage.rootUri, stageName)
            const sourceNode = await resolveNode(sourceUri, account, { includeHidden: true })
            if (!sourceNode?.source)
                throw new Error('staged source is missing: ' + stageName)
            const sourceStat = await engine.statSafe(sourceNode.source)
            const final = {
                uri: joinVfs(destUri, pathEncode(finalName)),
                name: finalName,
                isFolder,
                size: Number(item.size) || 0,
            }
            // SafeMove's forced-cross path has an edge case with zero-byte
            // files; native HFS move/copy handles those reliably.
            let result
            if (mergedFolder) {
                await mergeStagedFolder(sourceNode.source, finalPath, nestedPolicy)
                result = { errors: [] }
            }
            else {
                try {
                    result = sourceStat?.isFile() && sourceStat.size === 0
                        ? await nativeLocalMove([sourceUri], destUri, kind, account)
                        : await safeMoveLocal([sourceUri], destUri, kind, account)
                }
                catch (error) {
                    // HFS cannot copy a folder natively (copy_files calls fs.copyFile).
                    // If that is the only reason the native fallback failed, publish the
                    // staged folder directly: the staged tree is disposable, so moving
                    // it into place is safe and keeps the user's source untouched.
                    if (!isFolder || kind !== 'copy' || !/\(HTTP (EPERM|EISDIR)\)|EPERM|EISDIR/i.test(String(error?.message || error)))
                        throw error
                    await publishStagedFolder(sourceNode.source, finalPath, sourceStat)
                    result = { errors: [] }
                }
                if (isFolder && kind === 'copy' && !result?.safemove?.queued?.length
                    && Array.isArray(result?.errors) && result.errors.some(Boolean)) {
                    await publishStagedFolder(sourceNode.source, finalPath, sourceStat)
                    result = { errors: [] }
                }
            }
            if (job) {
                if (result?.safemove)
                    job.finalizer = result.safemove.queued?.length ? 'SafeMove' : 'SafeMove (native fallback)'
                else if (result?.errors)
                    job.finalizer = 'native'
            }
            safeResults.push(result)
            await waitForPublished(destNode, [final], account, job)
            finals.push(final)
            if (job) {
                job.filesDone = finals.length
                notifyJob(job)
            }
        }
        if (!finals.length) {
            await engine.removePath(stage.rootPath)
            return { skipped: true }
        }
        await engine.removePath(stage.rootPath)
        return { safeResult: safeResults, finals }
    }

    async function safeMoveLocal(uris, destUri, kind, account) {
        const ctx = fakeCtx(account)
        const method = kind === 'cut' ? 'safemove_move' : 'safemove_copy'
        let calls = []
        try { calls = api.customApiCall(method, uris, destUri, ctx) || [] }
        catch (error) { log('SafeMove call failed', error?.message || error) }
        if (calls.length) {
            const results = await Promise.all(calls.map(call => Promise.resolve(call).catch(error => {
                log('SafeMove result failed', error?.message || error)
                return undefined
            })))
            const handled = results.find(result => result && Array.isArray(result.errors))
            if (handled) {
                const bad = handled.errors.filter(Boolean)
                if (bad.length)
                    throw new Error('SafeMove could not publish the staged file (HTTP ' + bad[0] + ')')
                return handled
            }
        }
        // SafeMove absent, stopped, or not qualifying for its fast path.
        // Use the same native HFS path SafeMove itself falls back to.
        return nativeLocalMove(uris, destUri, kind, account)
    }

    async function nativeLocalMove(uris, destUri, kind, account) {
        const ctx = fakeCtx(account)
        try {
            const result = kind === 'cut'
                ? await nativeMoveFiles(uris, destUri, ctx)
                : await frontEndApis.copy_files({ uri_from: uris, uri_to: destUri }, ctx)
            if (Array.isArray(result?.errors) && result.errors.some(Boolean))
                throw new Error('Local move/copy failed (HTTP ' + result.errors.find(Boolean) + ')')
            if (result && !Array.isArray(result.errors) && (result.status || result.code))
                throw new Error('Local move/copy failed (HTTP ' + (result.status || result.code) + ')')
            return result
        }
        catch (error) {
            throw new Error('Local move/copy failed: ' + (error?.message || error))
        }
    }

    // HFS copy_files cannot copy a folder, but a CrossOver stage is a disposable
    // copy: moving it into place is both safe and atomic on the same volume.
    async function publishStagedFolder(sourcePath, destPath, stat) {
        try {
            await renameStagedFolder(sourcePath, destPath)
        }
        catch (error) {
            if (error?.code !== 'EXDEV') throw error
            await fsp.cp(sourcePath, destPath, { recursive: true, errorOnExist: true, force: false })
            await engine.removePath(sourcePath)
        }
        if (stat?.isDirectory())
            await fsp.utimes(destPath, stat.atime, stat.mtime).catch(() => {})
    }

    async function renameStagedFolder(from, to) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await fsp.rename(from, to)
            }
            catch (error) {
                if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code))
                    throw error
                await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
            }
        }
    }

    async function waitForPublished(destNode, finals, account, job) {
        const timeout = Math.max(10, Number(setting('safeMoveTimeout') || 600)) * 1000
        const deadline = now() + timeout
        while (now() < deadline) {
            if (job) await checkJob(job)
            let all = true
            for (const item of finals) {
                const node = await resolveNode(item.uri, account, { includeHidden: true })
                if (!node?.source) {
                    all = false
                    break
                }
                const stat = await engine.statSafe(node.source)
                if (!stat || stat.isSymbolicLink()) {
                    all = false
                    break
                }
                if (item.isFolder ? !stat.isDirectory() : !stat.isFile() || (item.size && stat.size !== item.size)) {
                    all = false
                    break
                }
            }
            if (all) return
            await engine.sleep(500)
        }
        throw new Error('SafeMove did not publish the destination within the timeout')
    }

    // ---------------------------------------------------------------------
    // Transfer jobs
    // ---------------------------------------------------------------------

    const activeJobs = new Set()
    const jobControllers = new Map()
    const jobQueue = []
    let runningCount = 0

    function publicJob(job) {
        return {
            id: job.id,
            direction: job.direction,
            kind: job.kind,
            peerId: job.peerId,
            peerName: job.peerName,
            status: job.status,
            createdAt: job.createdAt,
            startedAt: job.startedAt || 0,
            endedAt: job.endedAt || 0,
            files: job.files || 0,
            filesDone: job.filesDone || 0,
            bytes: job.bytes || 0,
            bytesDone: job.bytesDone || 0,
            speed: job.speed || 0,
            current: job.current || '',
            error: job.error || '',
            user: job.user,
            clipId: job.clipId || null,
            verify: job.verify || (api.getConfig('verifyMode') || 'size'),
            conflict: job.conflict || (defaultConflict),
            innerConflict: job.innerConflict || defaultInnerConflict,
            finalizer: job.finalizer || '',
            mirror: Boolean(job.mirror),
        }
    }
    function jobForUser(job, username) {
        return job.user === username || isAdminAccount(getAccount(username))
    }
    function syncJobToPeer(job) {
        if (job.mirror || !job.peerId) return
        const peer = getPeer(job.peerId)
        if (!peer?.secret) return
        const at = now()
        if (job.status === 'running' && at - (job._lastPeerSync || 0) < 600) return
        job._lastPeerSync = at
        const snapshot = publicJob(job)
        void peerJson(peer, API_PREFIX + '_crossover_jobSync', {
            body: {
                job: {
                    id: snapshot.id,
                    direction: snapshot.direction,
                    kind: snapshot.kind,
                    status: snapshot.status,
                    createdAt: snapshot.createdAt,
                    startedAt: snapshot.startedAt,
                    endedAt: snapshot.endedAt,
                    files: snapshot.files,
                    filesDone: snapshot.filesDone,
                    bytes: snapshot.bytes,
                    bytesDone: snapshot.bytesDone,
                    speed: snapshot.speed,
                    current: snapshot.current,
                    error: snapshot.error,
                    verify: snapshot.verify,
                    finalizer: snapshot.finalizer,
                },
            },
            user: job.user,
        }).catch(error => log('job sync failed', peer.name, error?.message || error))
    }

    function notifyJob(job, extra = {}) {
        if (job.status === 'running' && now() - (job._lastNotify || 0) < 250)
            return
        job._lastNotify = now()
        notifyUser(job.user, { type: 'job', job: publicJob(job), ...extra })
        syncJobToPeer(job)
    }
    function queueJob(job) {
        jobs.set(job.id, job)
        jobQueue.push(job)
        persistJobs()
        notifyJob(job)
        pumpJobs()
    }
    function pumpJobs() {
        const max = Math.max(1, Number(setting('maxTransfers') || 1))
        while (runningCount < max && jobQueue.length) {
            const job = jobQueue.shift()
            if (!job || job.status !== 'queued') continue
            runningCount++
            activeJobs.add(job.id)
            runJob(job).catch(error => {
                if (job.aborted || error?.code === 'ABORT_ERR') {
                    job.status = 'aborted'
                    job.error ||= 'Aborted'
                }
                else {
                    job.status = 'failed'
                    job.error = String(error?.message || error)
                    warn('job failed', job.id, job.error)
                }
                job.endedAt = now()
            }).finally(() => {
                runningCount--
                activeJobs.delete(job.id)
                jobControllers.delete(job.id)
                job.endedAt ||= now()
                job.speed = 0
                persistJobs()
                notifyJob(job)
                pumpJobs()
            })
        }
    }
    function abortJob(job) {
        job.aborted = true
        const controller = jobControllers.get(job.id)
        controller?.abort()
    }
    function pauseJob(job) {
        if (job.status !== 'running') return
        job.paused = true
        job.status = 'paused'
        notifyJob(job)
    }
    function resumeJob(job) {
        job.paused = false
        if (job.status === 'paused')
            job.status = activeJobs.has(job.id) ? 'running' : 'queued'
        notifyJob(job)
    }

    async function runJob(job) {
        if (job.aborted) return
        job.status = 'running'
        job.startedAt = now()
        notifyJob(job)
        try {
            if (job.relay)
                await runRelayJob(job)
            else if (job.direction === 'push')
                await runPushJob(job)
            else
                await runPullJob(job)
            if (job.aborted) {
                job.status = 'aborted'
                job.endedAt = now()
            }
        }
        catch (error) {
            if (job.aborted)
                await cancelJobStage(job).catch(() => {})
            throw error
        }
    }

    async function cancelJobStage(job) {
        if (job.direction === 'pull' && job.stageRootPath) {
            await engine.removePath(job.stageRootPath)
            return
        }
        if (job.direction === 'push' && job.stageId) {
            const peer = getPeer(job.peerId)
            if (peer?.secret)
                await peerJson(peer, API_PREFIX + '_crossover_cancelStage', {
                    body: { destPath: job.destPath, stageId: job.stageId },
                    user: job.user,
                }).catch(() => {})
        }
    }

    async function checkJob(job) {
        if (job.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })
        while (job.paused) {
            if (job.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })
            await engine.sleep(300)
        }
    }

    function jobController(job) {
        let controller = jobControllers.get(job.id)
        if (!controller) {
            controller = new AbortController()
            jobControllers.set(job.id, controller)
        }
        return controller
    }

    function updateProgress(job, { bytes, filesDone, current }) {
        if (bytes !== undefined) job.bytesDone = bytes
        if (filesDone !== undefined) job.filesDone = filesDone
        if (current !== undefined) job.current = current
        job.speed = job.speedMeter?.bytesPerSecond || 0
        notifyJob(job)
    }

    // ---------------------------------------------------------------------
    // Push (local -> remote)
    // ---------------------------------------------------------------------

    async function sendFromPlugin(params) {
        const username = text(params?.user, 100)
        const ctx = params?.ctx
        if (ctx && !isAdminCtx(ctx))
            return { ok: false, reason: 'forbidden' }
        const account = getAccount(username || (ctx && effectiveUser(ctx)))
        if (!account || !isAdminAccount(account))
            return { ok: false, reason: 'forbidden' }
        return startPushJob({
            user: account.username,
            peerId: params.peerId,
            uri: params.uri,
            destPath: params.destPath || '/',
            kind: params.kind === 'cut' ? 'cut' : 'copy',
        })
    }

    async function startPushJob({ user, peerId, uri, destPath, kind, conflict, innerConflict, acceptAll }) {
        const peer = getPeer(peerId)
        if (!peer?.secret) return { ok: false, reason: 'unpaired', error: 'Server is not paired' }
        if (role() === 'slave') return { ok: false, reason: 'slave' }
        if (!canOpenPeer(peer)) return { ok: false, reason: 'forbidden', error: 'This server cannot send to that peer' }
        const account = getAccount(user)
        if (!account) return { ok: false, reason: 'auth' }
        const srcNode = await resolveNode(uri, account)
        if (!srcNode?.source) return { ok: false, reason: 'missing', error: 'Source not found' }
        if (!hasPermission(srcNode, 'can_read', fakeCtx(account)))
            return { ok: false, reason: 'permission', error: 'Cannot read the source' }
        if (kind === 'cut' && !hasPermission(srcNode, 'can_delete', fakeCtx(account)))
            return { ok: false, reason: 'permission', error: 'Cannot move the source (delete permission required)' }
        const sourcePath = srcNode.source
        const st = await engine.statSafe(sourcePath)
        if (!st) return { ok: false, reason: 'missing', error: 'Source not found' }
        if (st.isSymbolicLink()) return { ok: false, reason: 'symlink', error: 'Symbolic links are not supported' }
        const name = safeDestinationName(path.basename(sourcePath))
        const isFolder = st.isDirectory()
        const dest = protocol.sanitizeRemotePath(destPath)
        if (!dest) return { ok: false, reason: 'path', error: 'Invalid destination path' }
        if (!['overwrite', 'rename', 'skip'].includes(conflict)) {
            const check = await peerJson(peer, API_PREFIX + '_crossover_conflict', {
                body: { destPath: dest, names: [name] },
                user,
            }).catch(() => null)
            if (check?.conflicts?.length)
                return { ok: false, reason: 'conflict', conflicts: check.conflicts }
        }
        const selectedConflict = ['overwrite', 'rename', 'skip'].includes(conflict) ? conflict : defaultConflict
        const selectedInner = ['overwrite', 'rename', 'skip'].includes(innerConflict) ? innerConflict : defaultInnerConflict
        if (acceptAll) {
            defaultConflict = selectedConflict
            defaultInnerConflict = selectedInner
        }
        // Ask the receiver to validate permissions and reserve a name before
        // enumerating a potentially large tree.
        const stageId = randomId(12)
        const prepared = await peerJson(peer, API_PREFIX + '_crossover_prepare', {
            body: { destPath: dest, name, isFolder, stageId, conflict: selectedConflict },
            user,
        })
        if (!prepared?.ok)
            return { ok: false, reason: prepared?.reason || 'prepare', error: prepared?.error || 'Destination refused the transfer' }
        if (prepared.skip)
            return { ok: false, reason: 'skip', error: 'Destination already exists (skip policy)' }

        const tree = isFolder
            ? await engine.listTree(sourcePath, { maxEntries: Number(setting('maxFolderEntries') || 20000) })
            : { files: [{ absolute: sourcePath, relative: name, size: st.size, mtime: st.mtimeMs, mode: st.mode }], dirs: [], bytes: st.size, count: 1 }

        const job = {
            id: randomId(12),
            direction: 'push',
            kind,
            peerId: peer.id,
            peerName: peer.name,
            user,
            status: 'queued',
            createdAt: now(),
            sourcePath,
            sourceName: name,
            destPath: dest,
            destName: prepared.name || name,
            stageId: prepared.stageId || stageId,
            isFolder,
            files: tree.files.length,
            filesDone: 0,
            bytes: tree.bytes,
            bytesDone: 0,
            verify: (api.getConfig('verifyMode') || 'size'),
            conflict: selectedConflict,
            innerConflict: selectedInner,
            speedMeter: new engine.SpeedMeter(),
        }
        queueJob(job)
        return { ok: true, job: publicJob(job) }
    }

    async function startRelayJob({ user, sourcePeerId, targetPeerId, items, destPath, kind, clipId, conflict, innerConflict, acceptAll }) {
        const sourcePeer = getPeer(sourcePeerId)
        const targetPeer = getPeer(targetPeerId)
        if (!sourcePeer?.secret || !targetPeer?.secret)
            return { ok: false, reason: 'unpaired', error: 'Both servers must be paired' }
        if (role() === 'slave')
            return { ok: false, reason: 'slave' }
        if (!canOpenPeer(targetPeer))
            return { ok: false, reason: 'forbidden', error: 'This server cannot send to that peer' }
        const account = getAccount(user)
        if (!account)
            return { ok: false, reason: 'auth' }
        const dest = protocol.sanitizeRemotePath(destPath)
        if (!dest)
            return { ok: false, reason: 'path', error: 'Invalid destination path' }
        if (!Array.isArray(items) || !items.length)
            return { ok: false, reason: 'items', error: 'Clipboard is empty' }
        if (!['overwrite', 'rename', 'skip'].includes(conflict)) {
            const check = await peerJson(targetPeer, API_PREFIX + '_crossover_conflict', {
                body: { destPath: dest, names: items.map(item => item?.name).filter(Boolean) },
                user,
            }).catch(() => null)
            if (check?.conflicts?.length)
                return { ok: false, reason: 'conflict', conflicts: check.conflicts }
        }
        const selectedConflict = ['overwrite', 'rename', 'skip'].includes(conflict) ? conflict : defaultConflict
        const selectedInner = ['overwrite', 'rename', 'skip'].includes(innerConflict) ? innerConflict : defaultInnerConflict
        if (acceptAll) {
            defaultConflict = selectedConflict
            defaultInnerConflict = selectedInner
        }
        const stageId = randomId(12)
        const preparedItems = []
        for (const item of items.slice(0, Number(setting('clipboardMaxItems') || MAX_CLIP_ITEMS))) {
            const sourcePath = protocol.sanitizeRemotePath(item?.path)
            if (!sourcePath) continue
            const name = safeDestinationName(item?.name || path.posix.basename(sourcePath.replace(/\/$/, '')))
            const stat = await remoteStat(sourcePeer, sourcePath, user).catch(() => null)
            if (!stat)
                return { ok: false, reason: 'missing', error: 'Source item is no longer available: ' + sourcePath }
            const prepared = await peerJson(targetPeer, API_PREFIX + '_crossover_prepare', {
                body: { destPath: dest, name, isFolder: Boolean(stat.isFolder), stageId, conflict: selectedConflict },
                user,
            }).catch(error => ({ ok: false, error: String(error?.message || error) }))
            if (!prepared?.ok)
                return { ok: false, reason: prepared?.reason || 'prepare', error: prepared?.error || 'Destination refused the transfer' }
            if (prepared.skip)
                continue
            preparedItems.push({
                sourcePath,
                sourceName: name,
                finalName: prepared.name || name,
                isFolder: Boolean(stat.isFolder),
                size: Number(stat.size) || 0,
            })
        }
        if (!preparedItems.length)
            return { ok: false, reason: 'skip', error: 'Destination already exists (skip policy)' }
        const job = {
            id: randomId(12),
            direction: 'push',
            kind: kind === 'cut' ? 'cut' : 'copy',
            relay: true,
            sourcePeerId: sourcePeer.id,
            sourcePeerName: sourcePeer.name,
            peerId: targetPeer.id,
            peerName: targetPeer.name,
            user,
            status: 'queued',
            createdAt: now(),
            destPath: dest,
            stageId,
            relayItems: preparedItems,
            clipId: clipId || null,
            files: 0,
            filesDone: 0,
            bytes: preparedItems.reduce((sum, item) => sum + (item.isFolder ? 0 : item.size), 0),
            bytesDone: 0,
            verify: (api.getConfig('verifyMode') || 'size'),
            conflict: selectedConflict,
            innerConflict: selectedInner,
            speedMeter: new engine.SpeedMeter(),
        }
        queueJob(job)
        return { ok: true, job: publicJob(job) }
    }

    async function relaySourceTree(peer, remotePath, relative, user, signal) {
        const tree = { dirs: [], files: [], bytes: 0 }
        const walk = async (remote, rel) => {
            engine.checkAbort(signal)
            const stat = await remoteStat(peer, remote, user)
            if (stat.isFolder) {
                const entries = await remoteList(peer, remote, user)
                for (const entry of entries) {
                    engine.checkAbort(signal)
                    const name = protocol.sanitizeName(entry.name)
                    if (!name) continue
                    const childRemote = (remote.endsWith('/') ? remote : remote + '/') + entry.name
                    const childRel = rel ? rel + '/' + name : name
                    if (entry.isFolder) {
                        tree.dirs.push({ rel: childRel })
                        await walk(childRemote, childRel)
                    }
                    else {
                        tree.files.push({ remote: childRemote, rel: childRel, size: Number(entry.size) || 0 })
                        tree.bytes += Number(entry.size) || 0
                    }
                }
            }
        }
        await walk(remotePath, relative)
        return tree
    }

    function relayTreeSignature(tree) {
        return JSON.stringify({
            dirs: (tree.dirs || []).map(dir => dir.rel).sort(),
            files: (tree.files || []).map(file => [file.rel, file.size]).sort(),
        })
    }

    async function runRelayJob(job) {
        const sourcePeer = getPeer(job.sourcePeerId)
        const targetPeer = getPeer(job.peerId)
        if (!sourcePeer?.secret || !targetPeer?.secret)
            throw new Error('a relay peer is no longer paired')
        const controller = jobController(job)
        const tempRoot = path.join(os.tmpdir(), 'crossover-relay-' + job.id)
        await engine.ensureDir(tempRoot)
        job.speedMeter = new engine.SpeedMeter()
        const sourceChecks = []
        try {
            for (const item of job.relayItems || []) {
                await checkJob(job)
                const relTop = item.finalName
                if (item.isFolder) {
                    job.current = relTop
                    notifyJob(job)
                    const tree = await relaySourceTree(sourcePeer, item.sourcePath, relTop, job.user, controller.signal)
                    sourceChecks.push({ item, folder: true, signature: relayTreeSignature(tree) })
                    job.files += tree.files.length
                    job.bytes += tree.bytes
                    await peerJson(targetPeer, API_PREFIX + '_crossover_mkdir', {
                        body: { destPath: job.destPath, stageId: job.stageId, rel: relTop },
                        user: job.user,
                    })
                    for (const dir of tree.dirs) {
                        await checkJob(job)
                        await peerJson(targetPeer, API_PREFIX + '_crossover_mkdir', {
                            body: { destPath: job.destPath, stageId: job.stageId, rel: relTop + '/' + dir.rel },
                            user: job.user,
                        })
                    }
                    for (const file of tree.files) {
                        await checkJob(job)
                        job.current = relTop + '/' + file.rel
                        notifyJob(job)
                        const local = engine.safeJoin(tempRoot, relTop + '/' + file.rel)
                        const download = await peerDownload(sourcePeer, file.remote, 0, { user: job.user, signal: controller.signal })
                        if (download.status !== 200)
                            throw new Error('source download failed (' + download.status + ')')
                        const copied = await engine.appendStreamToFile(download.response, local, {
                            offset: 0,
                            hash: (api.getConfig('verifyMode') || 'size') === 'sha256',
                            limit: file.size,
                            signal: controller.signal,
                        })
                        try { download.request.destroy() } catch {}
                        if (copied.size !== file.size)
                            throw new Error('source size changed: ' + file.remote)
                        const stat = await engine.statSafe(local)
                        const response = await peerUpload(targetPeer, {
                            destPath: job.destPath,
                            stageId: job.stageId,
                            rel: relTop + '/' + file.rel,
                            size: copied.size,
                            offset: 0,
                            mtime: stat?.mtimeMs || Date.now(),
                            mode: stat?.mode || 0,
                            sha256: copied.sha256,
                            jobId: job.id,
                            file: file.rel,
                            user: job.user,
                        }, local, { signal: controller.signal, bytesPerSecond: speedBytesPerSecond() })
                        if (!response?.ok)
                            throw new Error(response?.error || 'relay upload failed')
                        job.bytesDone += copied.size
                        job.filesDone += 1
                        job.speedMeter.add(copied.size, now())
                        job.speed = job.speedMeter.bytesPerSecond
                        notifyJob(job)
                    }
                }
                else {
                    job.current = relTop
                    notifyJob(job)
                    const sourceStat = await remoteStat(sourcePeer, item.sourcePath, job.user)
                    sourceChecks.push({ item, folder: false, size: Number(sourceStat.size) || 0, mtime: Number(sourceStat.mtime) || 0 })
                    const local = engine.safeJoin(tempRoot, relTop)
                    const download = await peerDownload(sourcePeer, item.sourcePath, 0, { user: job.user, signal: controller.signal })
                    if (download.status !== 200)
                        throw new Error('source download failed (' + download.status + ')')
                    const copied = await engine.appendStreamToFile(download.response, local, {
                        offset: 0,
                        hash: (api.getConfig('verifyMode') || 'size') === 'sha256',
                        limit: item.size,
                        signal: controller.signal,
                    })
                    try { download.request.destroy() } catch {}
                    if (copied.size !== item.size)
                        throw new Error('source size changed: ' + item.sourcePath)
                    const stat = await engine.statSafe(local)
                    const response = await peerUpload(targetPeer, {
                        destPath: job.destPath,
                        stageId: job.stageId,
                        rel: relTop,
                        size: copied.size,
                        offset: 0,
                        mtime: stat?.mtimeMs || Date.now(),
                        mode: stat?.mode || 0,
                        sha256: copied.sha256,
                        jobId: job.id,
                        file: relTop,
                        user: job.user,
                    }, local, { signal: controller.signal, bytesPerSecond: speedBytesPerSecond() })
                    if (!response?.ok)
                        throw new Error(response?.error || 'relay upload failed')
                    job.files += 1
                    job.bytesDone += copied.size
                    job.filesDone += 1
                    job.speedMeter.add(copied.size, now())
                    job.speed = job.speedMeter.bytesPerSecond
                    notifyJob(job)
                }
            }
            job.status = 'finalizing'
            job.current = 'SafeMove: publishing'
            notifyJob(job)
            const finalized = await peerJson(targetPeer, API_PREFIX + '_crossover_finalize', {
                body: {
                    destPath: job.destPath,
                    stageId: job.stageId,
                    kind: job.kind,
                    conflict: job.conflict || 'overwrite',
                    innerConflict: job.innerConflict || '',
                    items: (job.relayItems || []).map(item => ({
                        stageName: item.finalName,
                        finalName: item.finalName,
                        isFolder: item.isFolder,
                        size: item.size,
                    })),
                },
                user: job.user,
                timeout: 0,
            })
            if (!finalized?.ok)
                throw new Error(finalized?.error || 'SafeMove could not publish the destination')
            if (job.kind === 'cut') {
                job.current = 'Deleting source'
                notifyJob(job)
                for (const sourceCheck of sourceChecks) {
                    await checkJob(job)
                    const item = sourceCheck.item
                    if (sourceCheck.folder) {
                        const current = await relaySourceTree(sourcePeer, item.sourcePath, item.finalName, job.user, controller.signal)
                        if (relayTreeSignature(current) !== sourceCheck.signature)
                            throw new Error('source changed during the relay; the source was not deleted')
                    }
                    else {
                        const current = await remoteStat(sourcePeer, item.sourcePath, job.user)
                        if ((Number(current.size) || 0) !== sourceCheck.size
                            || (Number(current.mtime) || 0) !== sourceCheck.mtime)
                            throw new Error('source changed during the relay; the source was not deleted')
                    }
                    await peerJson(sourcePeer, API_PREFIX + '_crossover_delete', {
                        body: { path: item.sourcePath, recursive: item.isFolder },
                        user: job.user,
                    })
                }
            }
            if (job.clipId) {
                await peerJson(sourcePeer, API_PREFIX + '_crossover_consumeClip', {
                    body: { clipId: job.clipId, user: job.user },
                    user: job.user,
                }).catch(() => {})
                clearRemoteClipForUser(job.user, job.clipId)
            }
            job.status = 'done'
            job.endedAt = now()
            job.speed = 0
            persistJobs()
            notifyJob(job)
        }
        finally {
            await engine.removePath(tempRoot).catch(() => {})
        }
    }

    function treeSignature(tree) {
        return JSON.stringify({
            files: (tree.files || []).map(file => [file.relative, file.size, Math.trunc(file.mtime || 0)]).sort(),
            dirs: (tree.dirs || []).map(dir => dir.relative).sort(),
        })
    }

    async function runPushJob(job) {
        const peer = getPeer(job.peerId)
        if (!peer?.secret) throw new Error('peer is no longer paired')
        const controller = jobController(job)
        job.speedMeter = new engine.SpeedMeter()
        const tree = job.isFolder
            ? await engine.listTree(job.sourcePath, { maxEntries: Number(setting('maxFolderEntries') || 20000), signal: controller.signal })
            : { files: [{ absolute: job.sourcePath, relative: job.destName, size: job.bytes, mtime: 0, mode: 0 }], dirs: [], bytes: job.bytes, count: 1 }
        const sourceSnapshot = job.isFolder
            ? tree
            : await engine.listTree(job.sourcePath, { maxEntries: 1, signal: controller.signal })
        const sourceSignature = treeSignature(sourceSnapshot)
        let bytesDone = 0
        let filesDone = 0
        if (job.isFolder) {
            await peerJson(peer, API_PREFIX + '_crossover_mkdir', {
                body: { destPath: job.destPath, stageId: job.stageId, rel: job.destName },
                user: job.user,
            })
            for (const dir of tree.dirs) {
                await checkJob(job)
                const relative = protocol.sanitizeRelativePath(job.destName + '/' + dir.relative)
                if (!relative) continue
                await peerJson(peer, API_PREFIX + '_crossover_mkdir', {
                    body: { destPath: job.destPath, stageId: job.stageId, rel: relative },
                    user: job.user,
                })
            }
        }
        for (const file of tree.files) {
            await checkJob(job)
            engine.checkAbort(controller.signal)
            job.current = file.relative
            notifyJob(job)
            const relative = job.isFolder ? job.destName + '/' + file.relative : job.destName
            const partKey = protocol.sanitizeRelativePath(relative)
            if (!partKey) throw new Error('invalid destination name')
            let stat = await engine.statSafe(file.absolute)
            if (!stat?.isFile()) throw new Error('source disappeared: ' + file.relative)
            if ((api.getConfig('verifyMode') || 'size') === 'sha256')
                await hashFileCached(file.absolute, stat)
            const sha256 = (api.getConfig('verifyMode') || 'size') === 'sha256'
                ? (hashCache[file.absolute + '|' + stat.size + '|' + Math.trunc(stat.mtimeMs)] || await hashFileCached(file.absolute, stat))
                : undefined
            let offset = 0
            try {
                const status = await peerJson(peer, API_PREFIX + '_crossover_uploadStatus', {
                    body: { destPath: job.destPath, stageId: job.stageId, rel: partKey },
                    user: job.user,
                })
                if (status?.ok && Number.isFinite(status.size) && status.size <= stat.size)
                    offset = status.size
            }
            catch {}
            let attempt = 0
            let done = false
            let lastError
            while (!done && attempt < 3) {
                await checkJob(job)
                attempt++
                try {
                    const meta = {
                        destPath: job.destPath,
                        stageId: job.stageId,
                        rel: partKey,
                        size: stat.size,
                        offset,
                        mtime: stat.mtimeMs,
                        mode: stat.mode,
                        sha256,
                        jobId: job.id,
                        file: file.relative,
                        user: job.user,
                    }
                    const response = await peerUpload(peer, meta, file.absolute, {
                        signal: controller.signal,
                        bytesPerSecond: speedBytesPerSecond(),
                    })
                    if (response?.ok) {
                        done = true
                        break
                    }
                    lastError = response?.error || 'upload failed'
                    if (response?.resumeFrom === 0) {
                        offset = 0
                        continue
                    }
                    throw new Error(lastError)
                }
                catch (error) {
                    lastError = error?.message || String(error)
                    if (error?.code === 'ABORT_ERR' || job.aborted) throw error
                    const status = await peerJson(peer, API_PREFIX + '_crossover_uploadStatus', {
                        body: { destPath: job.destPath, stageId: job.stageId, rel: partKey },
                        user: job.user,
                    }).catch(() => null)
                    if (status?.ok && Number.isFinite(status.size) && status.size <= stat.size)
                        offset = status.size
                    else
                        offset = 0
                    await engine.sleep(400 * attempt)
                }
            }
            if (!done)
                throw new Error('upload failed: ' + (lastError || file.relative))
            bytesDone += stat.size
            filesDone++
            job.bytesDone = bytesDone
            job.filesDone = filesDone
            job.speedMeter.add(bytesDone, now())
            job.speed = job.speedMeter.bytesPerSecond
            notifyJob(job)
        }
        job.status = 'finalizing'
        job.current = 'SafeMove: publishing'
        notifyJob(job)
        const finalized = await peerJson(peer, API_PREFIX + '_crossover_finalize', {
            body: {
                destPath: job.destPath,
                stageId: job.stageId,
                kind: job.kind,
                conflict: job.conflict || 'overwrite',
                innerConflict: job.innerConflict || '',
                items: [{
                    stageName: job.destName,
                    finalName: job.destName,
                    isFolder: job.isFolder,
                    size: job.bytes,
                }],
            },
            user: job.user,
            timeout: 0,
        })
        if (!finalized?.ok)
            throw new Error(finalized?.error || 'SafeMove could not publish the destination')
        if (job.kind === 'cut') {
            // Source is deleted only after every destination file was verified
            // and published by the receiver. Refuse if the source tree changed
            // while it was being copied, so new files are never lost.
            job.current = 'Deleting source'
            notifyJob(job)
            const current = await engine.listTree(job.sourcePath, {
                maxEntries: Number(setting('maxFolderEntries') || 20000),
            })
            if (treeSignature(current) !== sourceSignature)
                throw new Error('source changed during the transfer; the source was not deleted')
            await engine.removePath(job.sourcePath)
        }
        job.status = 'done'
        job.endedAt = now()
        job.speed = 0
        persistJobs()
        notifyJob(job)
        notifyAdmins({ type: 'peers' })
    }

    // ---------------------------------------------------------------------
    // Pull (remote -> local)
    // ---------------------------------------------------------------------

    async function pullMountedApi(params, ctx) {
        if (!isAdminCtx(ctx) || role() === 'slave')
            return { ok: false, reason: 'forbidden' }
        const to = protocol.sanitizeRemotePath(params?.to)
        if (!to)
            return { ok: false, reason: 'path', error: 'Invalid destination path' }
        const paths = Array.isArray(params?.paths) ? params.paths.slice(0, 5000) : []
        if (!paths.length)
            return { ok: false, reason: 'empty' }
        const groups = new Map()
        const kind = params?.kind === 'cut' ? 'cut' : 'copy'
        for (const rawUri of paths) {
            const raw = String(rawUri || '').split('?')[0]
            const segments = raw.split('/').filter(Boolean)
            const alias = decodeURIComponent(segments.shift() || '')
            const peerId = peerMounts.get(alias)
            if (!peerId)
                return { ok: false, reason: 'mount', error: 'Not a mounted peer path: ' + rawUri }
            if (to.startsWith('/' + alias + '/'))
                return { ok: false, reason: 'mount', error: 'Cannot paste into a read-only peer mount' }
            const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
            let meta = mountMeta.get(localPath)
            if (!meta) {
                const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
                await syncMountForPage(parent, effectiveUser(ctx))
                meta = mountMeta.get(localPath)
            }
            if (!meta)
                return { ok: false, reason: 'missing', error: 'Remote item is no longer available: ' + rawUri }
            if (!groups.has(peerId)) groups.set(peerId, [])
            groups.get(peerId).push({
                path: meta.remotePath,
                name: meta.name,
                isFolder: meta.isFolder,
                size: meta.size,
            })
        }
        const jobs = []
        for (const [peerId, items] of groups) {
            const result = await startPullJob({
                user: effectiveUser(ctx),
                peerId,
                items,
                to,
                kind,
                conflict: params?.conflict,
                innerConflict: params?.innerConflict,
                acceptAll: params?.acceptAll === true,
            })
            if (!result?.ok)
                return result
            jobs.push(result.job)
        }
        return { ok: true, jobs }
    }

    async function renameMountedApi(params, ctx) {
        if (!isAdminCtx(ctx) || role() === 'slave')
            return { ok: false, reason: 'forbidden' }
        const uri = String(params?.uri || '').split('?')[0]
        const segments = uri.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        const peer = peerId ? getPeer(peerId) : null
        if (!peer?.secret)
            return { ok: false, reason: 'unpaired' }
        const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
        let meta = mountMeta.get(localPath)
        if (!meta) {
            const parentUri = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
            await syncMountForPage(parentUri, effectiveUser(ctx))
            meta = mountMeta.get(localPath)
        }
        if (!meta)
            return { ok: false, reason: 'missing', error: 'Remote item is no longer available' }
        const dest = String(params?.dest || '').trim()
        if (!protocol.sanitizeName(dest))
            return { ok: false, reason: 'name', error: 'Invalid file name' }
        const result = await peerJson(peer, API_PREFIX + '_crossover_rename', {
            body: { uri: meta.remotePath, dest },
            user: effectiveUser(ctx),
        }).catch(error => ({ ok: false, error: String(error?.message || error) }))
        if (!result?.ok)
            return { ok: false, reason: 'peer', error: result?.error || result?.reason || 'Remote rename failed' }
        const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
        invalidateMountSync(parent)
        await syncMountForPage(parent, effectiveUser(ctx)).catch(() => {})
        return { ok: true }
    }

    async function commentMountedApi(params, ctx) {
        if (!isAdminCtx(ctx) || role() === 'slave')
            return { ok: false, reason: 'forbidden' }
        const uri = String(params?.uri || '').split('?')[0]
        const segments = uri.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        const peer = peerId ? getPeer(peerId) : null
        if (!peer?.secret)
            return { ok: false, reason: 'unpaired' }
        const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
        let meta = mountMeta.get(localPath)
        if (!meta) {
            const parentUri = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
            await syncMountForPage(parentUri, effectiveUser(ctx))
            meta = mountMeta.get(localPath)
        }
        if (!meta)
            return { ok: false, reason: 'missing', error: 'Remote item is no longer available' }
        const comment = text(params?.comment, 10000)
        const result = await peerJson(peer, API_PREFIX + '_crossover_comment', {
            body: { uri: meta.remotePath, comment },
            user: effectiveUser(ctx),
        }).catch(error => ({ ok: false, error: String(error?.message || error) }))
        if (!result?.ok)
            return { ok: false, reason: 'peer', error: result?.error || result?.reason || 'Remote comment failed' }
        meta.comment = comment
        const parentUri = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
        invalidateMountSync(parentUri)
        await syncMountForPage(parentUri, effectiveUser(ctx)).catch(() => {})
        return { ok: true }
    }

    function peerMountTarget(uri) {
        const raw = String(uri || '').split('?')[0]
        const segments = raw.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        if (!peerId) return null
        const remotePath = '/' + segments.map(decodeURIComponent).join('/')
        return {
            peerId,
            alias,
            remotePath: remotePath === '/' ? '/' : remotePath.replace(/\/+$/, '') + '/',
        }
    }

    async function moveMountedApi(params, ctx) {
        if (!isAdminCtx(ctx) || role() === 'slave')
            return { ok: false, reason: 'forbidden' }
        const to = String(params?.to || '').split('?')[0]
        const targetSegments = to.split('/').filter(Boolean)
        const targetAlias = decodeURIComponent(targetSegments.shift() || '')
        const targetPeerId = peerMounts.get(targetAlias)
        if (!targetPeerId)
            return { ok: false, reason: 'mount', error: 'Destination is not a peer mount' }
        const remoteTarget = '/' + targetSegments.map(decodeURIComponent).join('/')
        const paths = Array.isArray(params?.paths) ? params.paths.slice(0, 5000) : []
        if (!paths.length)
            return { ok: false, reason: 'empty' }
        const from = []
        const relayItems = []
        let sourcePeerId = ''
        for (const rawUri of paths) {
            const raw = String(rawUri || '').split('?')[0]
            const segments = raw.split('/').filter(Boolean)
            const alias = decodeURIComponent(segments.shift() || '')
            const peerId = peerMounts.get(alias)
            if (!peerId)
                return { ok: false, reason: 'mount', error: 'Not a mounted peer path: ' + rawUri }
            if (!sourcePeerId)
                sourcePeerId = peerId
            else if (sourcePeerId !== peerId)
                return { ok: false, reason: 'mount', error: 'Select items from one peer at a time' }
            const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
            let meta = mountMeta.get(localPath)
            if (!meta) {
                const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
                await syncMountForPage(parent, effectiveUser(ctx))
                meta = mountMeta.get(localPath)
            }
            if (!meta)
                return { ok: false, reason: 'missing', error: 'Remote item is no longer available: ' + rawUri }
            from.push(meta.remotePath)
            relayItems.push({ path: meta.remotePath, name: meta.name, isFolder: meta.isFolder, size: meta.size })
        }
        if (sourcePeerId && sourcePeerId !== targetPeerId) {
            const kind = params?.kind === 'copy' ? 'copy' : 'cut'
            return startRelayJob({
                user: effectiveUser(ctx),
                sourcePeerId,
                targetPeerId,
                items: relayItems,
                destPath: remoteTarget,
                kind,
                conflict: params?.conflict,
                innerConflict: params?.innerConflict,
                acceptAll: params?.acceptAll === true,
            })
        }
        const peer = getPeer(targetPeerId)
        if (!peer?.secret)
            return { ok: false, reason: 'unpaired' }
        const kind = params?.kind === 'copy' ? 'copy' : 'cut'
        const result = await peerJson(peer, API_PREFIX + '_crossover_move', {
            body: { from, to: remoteTarget, kind, user: effectiveUser(ctx) },
            user: effectiveUser(ctx),
        }).catch(error => ({ ok: false, error: String(error?.message || error) }))
        if (!result?.ok)
            return { ok: false, reason: 'peer', error: result?.error || 'Remote move failed' }
        invalidateMountSync(to)
        for (const uri of paths) invalidateMountSync(String(uri).replace(/\/[^/]*$/, '/'))
        await syncMountForPage(to.endsWith('/') ? to : to + '/', effectiveUser(ctx)).catch(() => {})
        return { ok: true }
    }

    async function startPullJob({ user, peerId, items, to, kind, clipId, conflict, innerConflict, acceptAll }) {
        const peer = getPeer(peerId)
        if (!peer?.secret) return { ok: false, reason: 'unpaired', error: 'Server is not paired' }
        if (role() === 'slave' && peer.id !== peer.masterId)
            return { ok: false, reason: 'forbidden', error: 'A slave cannot open other servers' }
        const account = getAccount(user)
        if (!account) return { ok: false, reason: 'auth' }
        const dest = protocol.sanitizeRemotePath(to)
        if (!dest) return { ok: false, reason: 'path', error: 'Invalid destination path' }
        const destNode = await resolveNode(dest, account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing', error: 'Destination folder not found' }
        const destStat = await engine.statSafe(destNode.source)
        if (!destStat?.isDirectory() || destStat.isSymbolicLink())
            return { ok: false, reason: 'not-folder', error: 'Destination is not a regular folder' }
        if (!nodeIsFolder(destNode)) return { ok: false, reason: 'not-folder', error: 'Destination is not a folder' }
        if (!hasPermission(destNode, 'can_upload', fakeCtx(account)))
            return { ok: false, reason: 'permission', error: 'Cannot upload to the destination' }
        if (!Array.isArray(items) || !items.length)
            return { ok: false, reason: 'items', error: 'Clipboard is empty' }
        const cleaned = []
        for (const item of items.slice(0, Number(setting('clipboardMaxItems') || MAX_CLIP_ITEMS))) {
            const remotePath = protocol.sanitizeRemotePath(item?.path)
            if (!remotePath) continue
            const name = safeDestinationName(item?.name || path.posix.basename(remotePath.replace(/\/$/, '')))
            cleaned.push({ path: remotePath, name, isFolder: Boolean(item?.isFolder) })
        }
        if (!cleaned.length) return { ok: false, reason: 'items', error: 'Clipboard has no valid items' }
        if (!['overwrite', 'rename', 'skip'].includes(conflict)) {
            const conflicts = []
            for (const item of cleaned) {
                const st = await engine.statSafe(path.join(destNode.source, item.name)).catch(() => null)
                if (st)
                    conflicts.push({ name: item.name, isFolder: item.isFolder, existingFolder: st.isDirectory() })
            }
            if (conflicts.length)
                return { ok: false, reason: 'conflict', conflicts }
        }
        const selectedConflict = ['overwrite', 'rename', 'skip'].includes(conflict) ? conflict : defaultConflict
        const selectedInner = ['overwrite', 'rename', 'skip'].includes(innerConflict) ? innerConflict : defaultInnerConflict
        if (acceptAll) {
            defaultConflict = selectedConflict
            defaultInnerConflict = selectedInner
        }
        const job = {
            id: randomId(12),
            direction: 'pull',
            kind: kind === 'cut' ? 'cut' : 'copy',
            peerId: peer.id,
            peerName: peer.name,
            user,
            status: 'queued',
            createdAt: now(),
            destPath: dest,
            destSource: destNode.source,
            stageId: randomId(12),
            items: cleaned,
            clipId: clipId || null,
            files: 0,
            filesDone: 0,
            bytes: 0,
            bytesDone: 0,
            verify: (api.getConfig('verifyMode') || 'size'),
            conflict: selectedConflict,
            innerConflict: selectedInner,
            speedMeter: new engine.SpeedMeter(),
        }
        queueJob(job)
        return { ok: true, job: publicJob(job) }
    }

    async function remoteList(peer, remotePath, user) {
        const response = await peerJson(peer, API_PREFIX + '_crossover_list', { body: { path: remotePath }, user })
        if (!response?.ok) throw new Error(response?.error || response?.reason || 'cannot list remote folder')
        return Array.isArray(response.entries) ? response.entries : []
    }

    async function remoteStat(peer, remotePath, user) {
        const response = await peerJson(peer, API_PREFIX + '_crossover_stat', { body: { path: remotePath }, user })
        if (!response?.ok) {
            const detail = response?.error || response?.reason
            throw new Error('cannot stat remote file: ' + remotePath + (detail ? ' (' + detail + ')' : ''))
        }
        return response
    }

    async function browseListApi(params, ctx) {
        if (!isAdminCtx(ctx) || role() === 'slave')
            return { ok: false, reason: 'forbidden' }
        const peer = getPeer(text(params?.peerId, 100))
        if (!peer?.secret)
            return { ok: false, reason: 'not-paired', error: 'Peer is not paired' }
        const requested = String(params?.path || '/')
        const remotePath = requested === '/' ? '/' : protocol.sanitizeRemotePath(requested)
        if (!remotePath)
            return { ok: false, reason: 'path', error: 'Invalid path' }
        try {
            const entries = await remoteList(peer, remotePath, effectiveUser(ctx))
            return {
                ok: true,
                path: remotePath,
                peer: { id: peer.id, name: peer.name },
                entries: entries.slice(0, 5000).map(entry => ({
                    name: text(entry.name, 300) || '',
                    isFolder: Boolean(entry.isFolder),
                    size: Number(entry.size) || 0,
                    mtime: Number(entry.mtime) || 0,
                    comment: typeof entry.comment === 'string' ? entry.comment : '',
                })),
            }
        }
        catch (error) {
            return { ok: false, reason: 'error', error: String(error?.message || error) }
        }
    }

    // ---------------------------------------------------------------------
    // Native virtual mount
    // ---------------------------------------------------------------------

    function mountUri(peerId, remotePath = '/') {
        const alias = mountAliases.get(peerId)
        if (!alias) return MOUNT_PREFIX
        const clean = remotePath === '/' ? '' : remotePath.replace(/^\/+|\/+$/g, '').split('/').map(pathEncode).join('/')
        return '/' + encodeURIComponent(alias) + '/' + (clean ? clean + '/' : '')
    }

    function mountPeerDir(peerId) {
        return engine.safeJoin(mountDir, peerId)
    }

    function mountLocalPath(peerId, remotePath) {
        const root = mountPeerDir(peerId)
        const clean = remotePath.replace(/^\/+|\/+$/g, '')
        return clean ? engine.safeJoin(root, clean.split('/').map(decodeURIComponent).join('/')) : root
    }

    function localMountName(name, used) {
        let clean = protocol.sanitizeName(name)
        if (!clean)
            clean = 'item-' + crypto.createHash('sha1').update(String(name)).digest('hex').slice(0, 12)
        let candidate = clean
        let index = 2
        while (used.has(candidate.toLowerCase())) {
            const ext = path.extname(clean)
            candidate = (ext ? clean.slice(0, -ext.length) : clean) + '-' + index++ + ext
        }
        used.add(candidate.toLowerCase())
        return candidate
    }

    function mountSyncKey(uri) {
        return String(uri || '').split('?')[0].replace(/\/+$/, '') || '/'
    }

    function invalidateMountSync(uri) {
        const key = mountSyncKey(uri)
        mountSyncCache.delete(key)
        for (const cached of [...mountSyncCache.keys()])
            if (cached.startsWith(key + '/') || key.startsWith(cached + '/'))
                mountSyncCache.delete(cached)
    }

    async function syncMountUri(uri, account, { force = false } = {}) {
        const key = mountSyncKey(uri)
        const cached = mountSyncCache.get(key)
        if (!force && cached && now() - cached.at < 2000)
            return cached.promise
        const promise = syncMountUriNow(uri, account)
        mountSyncCache.set(key, { at: now(), promise })
        try { await promise }
        catch (error) {
            mountSyncCache.delete(key)
            throw error
        }
    }

    async function syncMountUriNow(uri, account) {
        const raw = String(uri || '').split('?')[0]
        const segments = raw.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        if (!peerId) return
        const peer = getPeer(peerId)
        if (!peer?.secret) return
        let remotePath = '/' + segments.map(decodeURIComponent).join('/')
        if (!remotePath.endsWith('/')) remotePath += '/'
        remotePath = protocol.sanitizeRemotePath(remotePath)
        if (!remotePath) return
        const entries = await remoteList(peer, remotePath, account)
        const localDir = mountLocalPath(peerId, remotePath)
        await fsp.mkdir(localDir, { recursive: true })
        const used = new Set()
        const wanted = new Map()
        for (const entry of entries) {
            if (entry.name === MOUNT_NAME) continue
            const localName = localMountName(entry.name, used)
            wanted.set(localName.toLowerCase(), entry)
            const localPath = path.join(localDir, localName)
            const meta = {
                remotePath: (remotePath.endsWith('/') ? remotePath : remotePath + '/') + entry.name + (entry.isFolder ? '/' : ''),
                name: entry.name,
                isFolder: Boolean(entry.isFolder),
                size: Number(entry.size) || 0,
                mtime: Number(entry.mtime) || 0,
                comment: typeof entry.comment === 'string' ? entry.comment : '',
            }
            mountMeta.set(path.resolve(localPath), meta)
            if (entry.isFolder) {
                await fsp.mkdir(localPath, { recursive: true })
            }
            else {
                const existing = await engine.statSafe(localPath).catch(() => null)
                if (!existing?.isFile())
                    await fsp.writeFile(localPath, Buffer.alloc(0))
            }
        }
        const existing = await fsp.readdir(localDir).catch(() => [])
        for (const name of existing) {
            if (wanted.has(name.toLowerCase())) continue
            const old = path.join(localDir, name)
            mountMeta.delete(path.resolve(old))
            await fsp.rm(old, { recursive: true, force: true }).catch(() => {})
        }
    }

    async function syncMountForPage(pathname, account) {
        try { await syncMountUri(pathname, account) }
        catch (error) { log('mount sync failed', error?.message || error) }
    }

    async function handleMountRename(ctx, params) {
        const uri = String(params?.uri || '').split('?')[0]
        const segments = uri.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        const peer = peerId ? getPeer(peerId) : null
        if (!peer?.secret)
            return sendText(ctx, 404, 'Peer is not paired')
        const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
        let meta = mountMeta.get(localPath)
        if (!meta) {
            const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
            await syncMountForPage(parent, effectiveUser(ctx))
            meta = mountMeta.get(localPath)
        }
        if (!meta)
            return sendText(ctx, 404, 'Remote item is no longer available')
        const result = await peerJson(peer, API_PREFIX + '_crossover_rename', {
            body: { uri: meta.remotePath, dest: String(params?.dest || '') },
            user: effectiveUser(ctx),
        }).catch(error => ({ ok: false, error: String(error?.message || error) }))
        if (!result?.ok)
            return sendText(ctx, 502, result?.error || result?.reason || 'Remote rename failed')
        const parentUri = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
        invalidateMountSync(parentUri)
        await syncMountForPage(parentUri, effectiveUser(ctx)).catch(() => {})
        ctx.status = 200
        ctx.body = {}
        ctx.stop()
    }

    async function handleMountDelete(ctx, pathname) {
        const segments = pathname.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        const peer = peerId ? getPeer(peerId) : null
        if (!peer?.secret)
            return sendText(ctx, 404, 'Peer is not paired')
        const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
        let meta = mountMeta.get(localPath)
        if (!meta) {
            const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
            await syncMountForPage(parent, effectiveUser(ctx))
            meta = mountMeta.get(localPath)
        }
        if (!meta)
            return sendText(ctx, 404, 'Remote item is no longer available')
        const result = await peerJson(peer, API_PREFIX + '_crossover_delete', {
            body: { path: meta.remotePath },
            user: effectiveUser(ctx),
        }).catch(error => ({ ok: false, error: String(error?.message || error) }))
        if (!result?.ok)
            return sendText(ctx, 502, result?.error || result?.reason || 'Remote delete failed')
        try { await fsp.rm(localPath, { recursive: true, force: true }) } catch {}
        mountMeta.delete(localPath)
        invalidateMountSync(pathname)
        ctx.status = 200
        ctx.body = { ok: true }
        ctx.stop()
    }

    async function handleMountRequest(ctx, pathname) {
        if (pathname.startsWith('/~/'))
            return false
        if (ctx.method === 'DELETE') {
            const segments = pathname.split('/').filter(Boolean)
            if (!peerMounts.has(decodeURIComponent(segments[0] || '')))
                return false
            await handleMountDelete(ctx, pathname)
            return true
        }
        if (ctx.method === 'POST' || ctx.method === 'PUT') {
            const first = decodeURIComponent(pathname.split('/').filter(Boolean)[0] || '')
            if (peerMounts.has(first))
                return sendText(ctx, 501, 'Upload into a peer mount is not supported; use Send to server')
            return false
        }
        if (ctx.method !== 'GET' && ctx.method !== 'HEAD')
            return false
        const segments = pathname.split('/').filter(Boolean)
        const alias = decodeURIComponent(segments.shift() || '')
        const peerId = peerMounts.get(alias)
        if (!peerId || !getPeer(peerId)?.secret)
            return false
        const localPath = path.resolve(mountPeerDir(peerId), ...segments.map(decodeURIComponent))
        const stat = await engine.statSafe(localPath).catch(() => null)
        if (stat?.isDirectory() || pathname.endsWith('/'))
            return false
        if (!stat?.isFile()) {
            const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
            await syncMountForPage(parent, effectiveUser(ctx))
        }
        const meta = mountMeta.get(localPath)
        if (!meta && stat?.isFile()) {
            const parent = '/' + [alias, ...segments.slice(0, -1)].map(encodeURIComponent).join('/') + '/'
            await syncMountForPage(parent, effectiveUser(ctx))
        }
        const liveMeta = mountMeta.get(localPath)
        if (!liveMeta || liveMeta.isFolder)
            return false
        ctx.query = { ...(ctx.query || {}), peerId, path: liveMeta.remotePath }
        await handleBrowseFile(ctx)
        return true
    }

    async function handleBrowseFile(ctx) {
        if (ctx.method !== 'GET' && ctx.method !== 'HEAD')
            return sendText(ctx, 405, 'Method not allowed')
        if (!isAdminCtx(ctx) || role() === 'slave')
            return sendText(ctx, 403, 'Forbidden')
        const peer = getPeer(text(ctx.query?.peerId, 100))
        if (!peer?.secret)
            return sendText(ctx, 404, 'Peer is not paired')
        const remotePath = protocol.sanitizeRemotePath(ctx.query?.path)
        if (!remotePath)
            return sendText(ctx, 400, 'Invalid path')
        let download
        try {
            const rangeHeader = String(ctx.get('range') || '')
            const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
            let start = 0
            let end
            if (match) {
                if (match[1])
                    start = Number(match[1]) || 0
                else if (match[2]) {
                    const stat = await remoteStat(peer, remotePath, effectiveUser(ctx))
                    start = Math.max(0, (Number(stat.size) || 0) - (Number(match[2]) || 0))
                }
                if (match[2])
                    end = Number(match[2])
            }
            download = await peerDownload(peer, remotePath, start, {
                user: effectiveUser(ctx),
                end,
                range: Boolean(match),
            })
        }
        catch (error) {
            return sendText(ctx, 502, String(error?.message || error))
        }
        if (download.status !== 200 && download.status !== 206) {
            try { download.response.resume() } catch {}
            return sendText(ctx, 502, 'Remote download failed with HTTP ' + download.status)
        }
        const headers = download.headers || {}
        const remoteName = path.posix.basename(remotePath)
        const mime = (resolveFileMime && resolveFileMime(remoteName)) || headers['content-type'] || 'application/octet-stream'
        ctx.status = download.status
        ctx.set('content-type', mime)
        if (headers['content-length'])
            ctx.set('content-length', String(headers['content-length']))
        if (headers['content-range'])
            ctx.set('content-range', String(headers['content-range']))
        ctx.set('accept-ranges', 'bytes')
        ctx.set('cache-control', 'private, max-age=0')
        const name = remoteName
        if (name)
            ctx.set('content-disposition', "inline; filename*=UTF-8''" + encodeURIComponent(name))
        ctx.compress = false
        if (ctx.method === 'HEAD') {
            try { download.response.destroy() } catch {}
            try { download.request.destroy() } catch {}
            ctx.body = null
            return ctx.stop()
        }
        ctx.body = download.response
        const closeUpstream = () => {
            try { download.response.destroy() } catch {}
            try { download.request.destroy() } catch {}
        }
        try { ctx.res?.once('close', closeUpstream) } catch {}
        try { ctx.req?.once('aborted', closeUpstream) } catch {}
        ctx.stop()
    }

    async function pullFile(peer, remotePath, localPath, job, controller) {
        const stat = await remoteStat(peer, remotePath, job.user)
        if (stat.isFolder) throw new Error('expected a file: ' + remotePath)
        const size = Number(stat.size) || 0
        const completed = await engine.statSafe(localPath).catch(() => null)
        if (completed?.isFile() && completed.size === size)
            return { size, path: localPath }
        const partPath = localPath + (setting('partSuffix') || '.crossover-part')
        let offset = 0
        const partStat = await engine.statSafe(partPath)
        if (partStat?.isFile() && partStat.size <= size) offset = partStat.size
        let attempt = 0
        let result
        while (attempt < 3) {
            await checkJob(job)
            attempt++
            try {
                const download = await peerDownload(peer, remotePath, offset, { user: job.user, signal: controller.signal })
                if (download.status !== 200 && download.status !== 206)
                    throw new Error('download failed with HTTP ' + download.status)
                const meter = new engine.SpeedMeter()
                const baseBytes = job.bytesDone
                result = await engine.appendStreamToFile(download.response, partPath, {
                    offset,
                    hash: (api.getConfig('verifyMode') || 'size') === 'sha256',
                    signal: controller.signal,
                    limit: Math.max(0, size - offset),
                    bytesPerSecond: speedBytesPerSecond(),
                    onProgress: (received, position) => {
                        meter.add(position)
                        job.bytesDone = baseBytes + position
                        job.speed = meter.bytesPerSecond
                        notifyJob(job)
                    },
                })
                if (result.size !== size)
                    throw new Error('size mismatch: expected ' + size + ', got ' + result.size)
                const expectedHash = text(download.headers['x-crossover-sha256'], 64)
                if ((api.getConfig('verifyMode') || 'size') === 'sha256' && expectedHash && result.sha256 !== expectedHash)
                    throw Object.assign(new Error('SHA-256 mismatch'), { code: 'CXO_HASH' })
                await engine.ensureDir(path.dirname(localPath))
                await fsp.rename(partPath, localPath)
                if (stat.mtime)
                    await fsp.utimes(localPath, new Date(), new Date(Number(stat.mtime))).catch(() => {})
                job.bytesDone = baseBytes + size
                return { size, sha256: result.sha256, path: localPath }
            }
            catch (error) {
                if (error?.code === 'ABORT_ERR' || job.aborted) throw error
                const current = await engine.statSafe(partPath)
                if (current?.isFile() && current.size <= size) offset = current.size
                else offset = 0
                if (error?.code === 'CXO_HASH' || /size mismatch/.test(error?.message || '')) {
                    await engine.removePath(partPath)
                    offset = 0
                }
                if (attempt >= 3) throw error
                await engine.sleep(500 * attempt)
            }
        }
        throw new Error('download failed')
    }

    async function runPullJob(job) {
        const peer = getPeer(job.peerId)
        if (!peer?.secret) throw new Error('peer is no longer paired')
        const account = getAccount(job.user)
        if (!account) throw new Error('account is no longer available')
        const destNode = await resolveNode(job.destPath, account, { allowMissing: true })
        if (!destNode?.source) throw new Error('destination folder disappeared')
        const stage = await createStageRoot(destNode, job.stageId, account)
        job.stageRootPath = stage.rootPath
        const controller = jobController(job)
        job.speedMeter = new engine.SpeedMeter()
        const plans = []
        const topItems = []
        const transferredPaths = new Set()
        job.sourceManifest = new Map()
        async function planItem(remotePath, stageRelative) {
            await checkJob(job)
            const stat = await remoteStat(peer, remotePath, job.user)
            job.sourceManifest.set(remotePath, {
                path: remotePath,
                isFolder: Boolean(stat.isFolder),
                size: Number(stat.size) || 0,
                mtime: Number(stat.mtime) || 0,
            })
            if (stat.isFolder) {
                const entries = await remoteList(peer, remotePath, job.user)
                for (const entry of entries) {
                    if (!entry?.name) continue
                    const name = protocol.sanitizeName(entry.name)
                    if (!name) continue
                    const childRemote = (remotePath.endsWith('/') ? remotePath : remotePath + '/') + entry.name
                    const childStage = stageRelative ? stageRelative + '/' + name : name
                    if (entry.isFolder) {
                        plans.push({ kind: 'dir', local: childStage })
                        await planItem(childRemote, childStage)
                    }
                    else {
                        plans.push({ kind: 'file', remote: childRemote, local: childStage, size: Number(entry.size) || 0 })
                        job.sourceManifest.set(childRemote, {
                            path: childRemote,
                            isFolder: false,
                            size: Number(entry.size) || 0,
                            mtime: Number(entry.mtime) || 0,
                        })
                        job.files++
                        job.bytes += Number(entry.size) || 0
                    }
                }
            }
            else {
                plans.push({ kind: 'file', remote: remotePath, local: stageRelative, size: Number(stat.size) || 0 })
                job.files++
                job.bytes += Number(stat.size) || 0
            }
        }
        for (const item of job.items) {
            let finalTop = item.name
            const existing = await engine.statSafe(path.join(destNode.source, finalTop))
            if (existing) {
                const policy = job.conflict || defaultConflict
                if (policy === 'skip')
                    continue
                if (policy === 'rename')
                    finalTop = engine.uniqueName(destNode.source, finalTop)
            }
            if (item.isFolder)
                plans.push({ kind: 'dir', local: finalTop })
            await planItem(item.path, finalTop)
            transferredPaths.add(item.path)
            topItems.push({ stageName: finalTop, finalName: finalTop, isFolder: item.isFolder, size: 0 })
        }
        job.status = 'running'
        job.startedAt = now()
        notifyJob(job)
        let filesDone = 0
        for (const plan of plans) {
            await checkJob(job)
            const stagePath = engine.safeJoin(stage.rootPath, plan.local)
            if (plan.kind === 'dir') {
                await engine.assertNoSymlink(stage.rootPath, plan.local)
                await engine.ensureDir(stagePath)
                continue
            }
            if (!plan.remote) continue
            await engine.assertNoSymlink(stage.rootPath, plan.local)
            job.current = plan.local
            notifyJob(job)
            const before = job.bytesDone
            const result = await pullFile(peer, plan.remote, stagePath, job, controller)
            job.bytesDone = before + result.size
            filesDone++
            job.filesDone = filesDone
            job.speed = job.speedMeter.bytesPerSecond
            notifyJob(job)
        }
        job.status = 'finalizing'
        job.current = 'SafeMove: publishing'
        notifyJob(job)
        const finalized = await finalizeStage({ destNode, stage, items: topItems, kind: job.kind, account, job })
        job.stageRootPath = null
        if (finalized.skipped) {
            job.status = 'done'
            job.endedAt = now()
            persistJobs()
            notifyJob(job)
            return
        }
        if (job.kind === 'cut') {
            job.current = 'Deleting source'
            notifyJob(job)
            for (const item of job.items) {
                if (!transferredPaths.has(item.path)) continue
                try {
                    const expected = [...(job.sourceManifest?.values() || [])].filter(entry => {
                        if (entry.path === item.path) return true
                        const prefix = item.path.endsWith('/') ? item.path : item.path + '/'
                        return entry.path.startsWith(prefix)
                    })
                    await peerJson(peer, API_PREFIX + '_crossover_delete', {
                        body: {
                            path: item.path,
                            recursive: true,
                            expected,
                        },
                        user: job.user,
                    })
                }
                catch (error) {
                    warn('source delete failed', item.path, error?.message || error)
                    job.error = 'Destination is complete, but deleting the source failed: ' + (error?.message || error)
                }
            }
        }
        if (job.clipId && job.kind === 'cut') {
            try {
                await peerJson(peer, API_PREFIX + '_crossover_consumeClip', {
                    body: { clipId: job.clipId, user: job.user },
                    user: job.user,
                })
            }
            catch {}
            clearRemoteClipForUser(job.user, job.clipId)
        }
        job.status = 'done'
        job.endedAt = now()
        job.speed = 0
        persistJobs()
        notifyJob(job)
    }

    // ---------------------------------------------------------------------
    // Clipboard
    // ---------------------------------------------------------------------

    function clipKey(username) {
        return normalizeUsername(username || '')
    }
    function remoteClipForUser(username) {
        const key = clipKey(username)
        const clip = remoteClips[key]
        if (!clip) return null
        const ttl = Number(setting('clipboardTtl') || 30) * 60_000
        if (now() - clip.at > ttl) {
            delete remoteClips[key]
            persistClips()
            return null
        }
        return clip
    }
    function clearRemoteClipForUser(username, clipId, { cancelled = false } = {}) {
        const key = clipKey(username)
        const clip = remoteClips[key]
        if (!clip || (clipId && clip.id !== clipId)) return
        delete remoteClips[key]
        persistClips()
        notifyUser(key, { type: 'clip', clip: null, cancelled, clipId: clip.id })
    }

    const cancelledClipSeen = new Map()
    const pendingClipCancels = new Map()
    function sendClipCancel(peer, clipId, username, origin) {
        void peerJson(peer, API_PREFIX + '_crossover_clipboard', {
            body: { clip: { clear: true, id: clipId, user: username, cancel: true, origin } },
            user: username,
        }).then(() => {
            pendingClipCancels.delete(peer.id + '|' + clipId)
        }).catch(error => {
            pendingClipCancels.set(peer.id + '|' + clipId, { clipId, user: username, origin, at: now() })
            log('clipboard cancel failed', peer.name, error?.message || error)
        })
    }

    async function flushPendingClipCancels(peer) {
        if (!peer?.secret) return
        for (const [key, pending] of [...pendingClipCancels]) {
            if (!key.startsWith(peer.id + '|')) continue
            try {
                await peerJson(peer, API_PREFIX + '_crossover_clipboard', {
                    body: { clip: { clear: true, id: pending.clipId, user: pending.user, cancel: true, origin: pending.origin } },
                    user: pending.user,
                })
                pendingClipCancels.delete(key)
            }
            catch {}
        }
    }

    function markClipCancelled(origin, clipId) {
        if (!clipId) return false
        const key = String(origin || '') + '|' + clipId
        if (cancelledClipSeen.has(key)) return false
        cancelledClipSeen.set(key, now())
        if (cancelledClipSeen.size > 1000) {
            const cutoff = now() - 10 * 60_000
            for (const [k, at] of cancelledClipSeen)
                if (at < cutoff) cancelledClipSeen.delete(k)
        }
        return true
    }

    function clearClipState(username, clipId, { cancelled = true } = {}) {
        const key = clipKey(username)
        let changed = false
        if (remoteClips[key]?.id === clipId) {
            delete remoteClips[key]
            persistClips()
            notifyUser(key, { type: 'clip', clip: null, cancelled, clipId })
            changed = true
        }
        if (localClip?.id === clipId) {
            const user = localClip.user
            localClip = null
            notifyUser(user, { type: 'clip', clip: null, cancelled, clipId })
            changed = true
        }
        return changed
    }

    async function broadcastClipCancel(clipId, username, { exceptPeerId, origin = selfId } = {}) {
        if (!clipId) return
        for (const peer of pairedPeers()) {
            if (peer.role !== 'master' || peer.id === exceptPeerId) continue
            sendClipCancel(peer, clipId, username, origin)
        }
    }

    async function cancelClipEverywhere(clipId, username, { exceptPeerId } = {}) {
        if (!clipId) return { ok: false, reason: 'clip' }
        markClipCancelled(selfId, clipId)
        clearClipState(username, clipId, { cancelled: true })
        await broadcastClipCancel(clipId, username, { exceptPeerId, origin: selfId })
        return { ok: true }
    }

    function setRemoteClip(username, clip) {
        const key = clipKey(username)
        remoteClips[key] = clip
        persistClips()
        notifyUser(key, { type: 'clip', clip })
    }

    function cleanClipItems(items, limit) {
        const out = []
        const seen = new Set()
        for (const item of Array.isArray(items) ? items : []) {
            const remotePath = protocol.sanitizeRemotePath(item?.path || item?.uri)
            if (!remotePath || remotePath === '/' || seen.has(remotePath)) continue
            seen.add(remotePath)
            const name = protocol.sanitizeName(item?.name || path.posix.basename(remotePath.replace(/\/$/, '')))
            if (!name) continue
            out.push({
                path: remotePath,
                name,
                isFolder: Boolean(item?.isFolder) || remotePath.endsWith('/'),
                size: Number(item?.size) || 0,
            })
            if (out.length >= limit) break
        }
        return out
    }

    async function publishClip(params, ctx) {
        const username = effectiveUser(ctx)
        if (!username || !isAdminCtx(ctx))
            return { ok: false, reason: 'forbidden' }
        if (role() === 'slave')
            return { ok: false, reason: 'slave' }
        const kind = params?.kind === 'copy' ? 'copy' : params?.kind === 'cut' ? 'cut' : 'clear'
        const items = kind === 'clear' ? [] : cleanClipItems(params?.items, Number(setting('clipboardMaxItems') || MAX_CLIP_ITEMS))
        if (kind !== 'clear' && !items.length)
            return { ok: false, reason: 'empty' }
        const signature = kind + ':' + items.map(item => (item.isFolder ? 'd' : 'f') + item.path + '|' + item.name).join(';')
        if (localClip && localClip.user === username && localClip.signature === signature)
            return { ok: true, clipId: localClip.id, duplicate: true }
        const previousId = localClip?.id || ''
        const clip = kind === 'clear' ? null : {
            id: randomId(12),
            kind,
            items,
            at: now(),
            user: username,
            signature,
        }
        localClip = clip
        if (kind === 'clear' && previousId) {
            markClipCancelled(selfId, previousId)
            notifyUser(username, { type: 'clip', clip: null, cancelled: true, clipId: previousId })
        }
        // A real local clipboard change supersedes a remote clipboard. Do not
        // notify the frontend here: it is the one that just created the local
        // clipboard and must keep its current selection.
        const remoteKey = clipKey(username)
        if (remoteClips[remoteKey]) {
            delete remoteClips[remoteKey]
            persistClips()
        }
        const peersToNotify = pairedPeers().filter(peer => peer.role === 'master')
        for (const peer of peersToNotify) {
            void sendEndpointHello(peer).catch(() => {})
            if (!clip) {
                if (previousId) sendClipCancel(peer, previousId, username, selfId)
                continue
            }
            void peerJson(peer, API_PREFIX + '_crossover_clipboard', {
                body: {
                    clip: {
                        id: clip.id,
                        kind: clip.kind,
                        items: clip.items,
                        at: clip.at,
                        from: selfId,
                        fromName: serverName(),
                        user: username,
                        signature,
                    },
                },
                user: username,
            }).catch(error => log('clipboard push failed', peer.name, error?.message || error))
        }
        return { ok: true, clipId: clip?.id || null }
    }

    async function clipboardHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const peer = verified.peer
        if (role() === 'slave')
            return { ok: false, reason: 'slave' }
        const clip = params?.clip
        const username = normalizeUsernameSafe(clip?.user)
        if (!username)
            return { ok: false, reason: 'user' }
        if (clip?.clear) {
            const clipId = text(clip.id, 100)
            if (clip.cancel) {
                const origin = text(clip.origin, 100) || peer.id
                if (!markClipCancelled(origin, clipId))
                    return { ok: true, duplicate: true }
                clearClipState(username, clipId, { cancelled: true })
                await broadcastClipCancel(clipId, username, { exceptPeerId: peer.id, origin })
                return { ok: true }
            }
            clearRemoteClipForUser(username, clipId)
            return { ok: true }
        }
        const items = cleanClipItems(clip?.items, Number(setting('clipboardMaxItems') || MAX_CLIP_ITEMS))
        if (!items.length) return { ok: false, reason: 'empty' }
        const record = {
            id: text(clip.id, 100) || randomId(12),
            kind: clip.kind === 'copy' ? 'copy' : 'cut',
            items,
            at: Number(clip.at) || now(),
            from: peer.id,
            fromName: text(clip.fromName, 80) || peer.name,
            user: username,
            signature: text(clip.signature, 500),
        }
        setRemoteClip(username, record)
        return { ok: true }
    }

    async function consumeClipHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const clipId = text(params?.clipId, 100)
        if (!clipId) return { ok: true }
        const username = normalizeUsernameSafe(params?.user) || localClip?.user || verified.account?.username
        if (username)
            await cancelClipEverywhere(clipId, username)
        return { ok: true }
    }

    // ---------------------------------------------------------------------
    // Peer content endpoints
    // ---------------------------------------------------------------------

    async function helloHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const peer = verified.peer
        const parsed = protocol.parseHttpUrl(params?.baseUrl)
        const sourceIp = String(ctx.ip || '').replace(/^::ffff:/i, '')
        // A server may still advertise its old address after an AP change.
        // On a private LAN the TCP source address is authoritative.
        const useSource = Boolean(sourceIp && isPrivateIp(sourceIp))
        const host = useSource ? sourceIp : (text(params?.host, 200) || parsed?.host || peer.host)
        const scheme = params?.scheme === 'https' || parsed?.scheme === 'https' ? 'https' : 'http'
        const port = Number(params?.port) || Number(parsed?.port) || Number(peer.port) || (scheme === 'https' ? 443 : 80)
        if (!host) return { ok: true }
        const baseUrl = scheme + '://' + host + ':' + port
        peer.host = host
        peer.port = port
        peer.scheme = scheme
        peer.baseUrl = baseUrl
        peer.name = text(params?.name, 80) || peer.name
        peer.role = params?.role === 'slave' ? 'slave' : 'master'
        peer.lastContact = now()
        peer.candidateBaseUrl = ''
        persistPeers()
        notifyAdmins({ type: 'peers' })
        return { ok: true }
    }

    async function statHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const remotePath = protocol.sanitizeRemotePath(params?.path)
        if (!remotePath) return { ok: false, reason: 'path' }
        const node = await resolveNode(remotePath, verified.account)
        if (!node?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(node, 'can_read', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        const stat = await engine.statSafe(node.source)
        if (!stat) return { ok: false, reason: 'missing' }
        if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' }
        const result = {
            ok: true,
            path: remotePath,
            isFolder: stat.isDirectory(),
            size: stat.size,
            mtime: stat.mtimeMs,
            kind: stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : 'other',
        }
        if (stat.isFile())
            result.sha256 = await hashFileCached(node.source, stat)
        return result
    }

    async function visibleChildren(node, account) {
        const ctx = fakeCtx(account)
        if (!hasPermission(node, 'can_list', ctx))
            return []
        const result = []
        for await (const child of walkNode(node, { ctx, depth: 0, parallelizeRecursion: false })) {
            if (child.__crossoverPeerId || child.name === MOUNT_NAME) continue
            const name = getNodeName(child)
            if (!name) continue
            const isFolder = nodeIsFolder(child)
            const stat = await nodeStats(child).catch(() => null)
            if (!stat && !isFolder) continue
            let comment
            if (getCommentFor && child.source)
                comment = await getCommentFor(child.source).catch(() => undefined)
            result.push({
                name,
                isFolder,
                size: stat?.isFile?.() ? stat.size : 0,
                mtime: stat?.mtimeMs || 0,
                comment: typeof comment === 'string' ? comment : undefined,
            })
        }
        return result
    }

    async function listRootEntries(account) {
        const root = await resolveNode('/', account, { includeHidden: true })
        return root ? visibleChildren(root, account) : []
    }

    async function jobSyncHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const incoming = params?.job
        const id = text(incoming?.id, 100)
        const username = verified.account?.username
        if (!id || !username) return { ok: false, reason: 'job' }
        const status = ['queued', 'running', 'finalizing', 'paused', 'done', 'failed', 'aborted', 'interrupted'].includes(incoming?.status)
            ? incoming.status : 'running'
        const mirror = {
            id,
            direction: incoming?.direction === 'push' ? 'pull' : 'push',
            kind: incoming?.kind === 'cut' ? 'cut' : 'copy',
            peerId: verified.peer.id,
            peerName: verified.peer.name,
            status,
            createdAt: Number(incoming?.createdAt) || now(),
            startedAt: Number(incoming?.startedAt) || 0,
            endedAt: Number(incoming?.endedAt) || 0,
            files: Number(incoming?.files) || 0,
            filesDone: Number(incoming?.filesDone) || 0,
            bytes: Number(incoming?.bytes) || 0,
            bytesDone: Number(incoming?.bytesDone) || 0,
            speed: Number(incoming?.speed) || 0,
            current: text(incoming?.current, 500),
            error: text(incoming?.error, 500),
            verify: text(incoming?.verify, 20),
            finalizer: text(incoming?.finalizer, 60),
            user: username,
            mirror: true,
        }
        mirrorJobs.set(username + '|' + id, mirror)
        notifyUser(username, { type: 'job', job: publicJob(mirror) })
        return { ok: true }
    }

    async function listHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const requested = String(params?.path ?? '/')
        const remotePath = requested === '/' ? '/' : protocol.sanitizeRemotePath(requested)
        if (!remotePath) return { ok: false, reason: 'path' }
        if (remotePath === '/')
            return { ok: true, entries: await listRootEntries(verified.account) }
        const node = await resolveNode(remotePath, verified.account)
        if (!node) return { ok: false, reason: 'missing' }
        if (!hasPermission(node, 'can_read', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        if (node.source) {
            const stat = await engine.statSafe(node.source)
            if (!stat?.isDirectory() || stat.isSymbolicLink()) return { ok: false, reason: 'not-folder' }
        }
        else if (!node.children?.length)
            return { ok: false, reason: 'missing' }
        return { ok: true, entries: await visibleChildren(node, verified.account) }
    }

    async function remoteCommentHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const uri = protocol.sanitizeRemotePath(params?.uri)
        if (!uri || uri === '/' || !setCommentFor)
            return { ok: false, reason: 'path' }
        const node = await resolveNode(uri, verified.account)
        if (!node?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(node, 'can_upload', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        const comment = text(params?.comment, 10000)
        try {
            if (!await setCommentFor(node.source, comment))
                return { ok: false, reason: 'comment', error: 'HFS could not save the comment' }
            return { ok: true }
        }
        catch (error) {
            return { ok: false, reason: 'comment', error: String(error?.message || error) }
        }
    }

    async function remoteRenameHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const uri = protocol.sanitizeRemotePath(params?.uri)
        const dest = String(params?.dest || '')
        if (!uri || uri === '/' || !protocol.sanitizeName(dest))
            return { ok: false, reason: 'path' }
        try {
            const frontEnd = api.require('./frontEndApis')
            const rename = frontEnd.rename || frontEnd.frontEndApis?.rename
            if (typeof rename !== 'function')
                throw new Error('HFS rename API is unavailable')
            await rename({ uri, dest }, fakeCtx(verified.account))
            return { ok: true }
        }
        catch (error) {
            return { ok: false, reason: 'rename', error: String(error?.message || error) }
        }
    }

    async function remoteMoveHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const from = (Array.isArray(params?.from) ? params.from : [])
            .map(item => protocol.sanitizeRemotePath(item))
            .filter(Boolean)
        const to = protocol.sanitizeRemotePath(params?.to)
        if (!from.length || !to || to === '/')
            return { ok: false, reason: 'path' }
        const kind = params?.kind === 'copy' ? 'copy' : 'cut'
        try {
            const result = await safeMoveLocal(from, to, kind, verified.account)
            if (Array.isArray(result?.errors) && result.errors.some(Boolean))
                return { ok: false, reason: 'move', error: 'Remote move failed' }
            return { ok: true, safemove: result?.safemove || null }
        }
        catch (error) {
            return { ok: false, reason: 'move', error: String(error?.message || error) }
        }
    }

    async function deleteHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const remotePath = protocol.sanitizeRemotePath(params?.path)
        if (!remotePath || remotePath === '/') return { ok: false, reason: 'path' }
        const node = await resolveNode(remotePath, verified.account)
        if (!node?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(node, 'can_delete', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        if (Array.isArray(params?.expected) && params.expected.length) {
            for (const expected of params.expected.slice(0, 50_000)) {
                const expectedPath = protocol.sanitizeRemotePath(expected?.path)
                if (!expectedPath) return { ok: false, reason: 'manifest' }
                const expectedNode = await resolveNode(expectedPath, verified.account)
                if (!expectedNode?.source) return { ok: false, reason: 'changed', error: 'Source changed during the transfer' }
                const expectedStat = await engine.statSafe(expectedNode.source)
                if (!expectedStat || expectedStat.isSymbolicLink())
                    return { ok: false, reason: 'changed', error: 'Source changed during the transfer' }
                if (expected.isFolder) {
                    if (!expectedStat.isDirectory())
                        return { ok: false, reason: 'changed', error: 'Source changed during the transfer' }
                    if (Number(expected.mtime) && Math.trunc(expectedStat.mtimeMs) !== Math.trunc(Number(expected.mtime)))
                        return { ok: false, reason: 'changed', error: 'Source changed during the transfer' }
                }
                else if (!expectedStat.isFile() || expectedStat.size !== Number(expected.size)
                    || Math.trunc(expectedStat.mtimeMs) !== Math.trunc(Number(expected.mtime)))
                    return { ok: false, reason: 'changed', error: 'Source changed during the transfer' }
            }
        }
        await engine.removePath(node.source, { recursive: params?.recursive !== false })
        return { ok: true }
    }

    async function conflictHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const dest = protocol.sanitizeRemotePath(params?.destPath)
        if (!dest) return { ok: false, reason: 'path' }
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(destNode, 'can_upload', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        const conflicts = []
        for (const raw of (Array.isArray(params?.names) ? params.names : []).slice(0, 5000)) {
            const name = protocol.sanitizeName(raw)
            if (!name) continue
            const st = await engine.statSafe(path.join(destNode.source, name)).catch(() => null)
            if (st)
                conflicts.push({ name, isFolder: st.isDirectory() })
        }
        return { ok: true, conflicts }
    }

    async function prepareHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const dest = protocol.sanitizeRemotePath(params?.destPath)
        if (!dest) return { ok: false, reason: 'path' }
        const name = protocol.sanitizeName(params?.name)
        if (!name) return { ok: false, reason: 'name' }
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing' }
        const destStat = await engine.statSafe(destNode.source)
        if (!destStat?.isDirectory() || destStat.isSymbolicLink())
            return { ok: false, reason: 'not-folder', error: 'Destination is not a regular folder' }
        if (!hasPermission(destNode, 'can_upload', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission', error: 'Upload permission is required on the destination' }
        const conflict = conflictName(destNode.source, name, params?.conflict)
        const policy = ['overwrite', 'rename', 'skip'].includes(params?.conflict) ? params.conflict : defaultConflict
        if (conflict.skip) return { ok: true, skip: true, name, destPath: dest }
        // A folder can be merged only with the overwrite policy. Rename gives
        // it a unique name; skip skips it entirely.
        const finalName = params?.isFolder && conflict.exists && policy !== 'overwrite'
            ? engine.uniqueName(destNode.source, name)
            : conflict.name
        const stageId = cleanStageId(params?.stageId)
        try {
            await createStageRoot(destNode, stageId, verified.account)
        }
        catch (error) {
            return { ok: false, reason: 'stage', error: String(error?.message || error) }
        }
        return {
            ok: true,
            name: finalName,
            stageId,
            destPath: dest,
            overwrite: Boolean(conflict.overwrite),
        }
    }

    async function uploadStatusHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const dest = protocol.sanitizeRemotePath(params?.destPath)
        const stageId = text(params?.stageId, 80)
        const rel = protocol.sanitizeRelativePath(params?.rel)
        if (!dest || !stageId || !rel) return { ok: false, reason: 'path' }
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(destNode, 'can_upload', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        const stage = await createStageRoot(destNode, cleanStageId(stageId), verified.account)
        const target = stageRelPath(stage.rootPath, rel) + (setting('partSuffix') || '.crossover-part')
        const stat = await engine.statSafe(target)
        return { ok: true, size: stat?.isFile() ? stat.size : 0 }
    }

    async function mkdirHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const dest = protocol.sanitizeRemotePath(params?.destPath)
        const stageId = text(params?.stageId, 80)
        const rel = protocol.sanitizeRelativePath(params?.rel)
        if (!dest || !stageId || !rel) return { ok: false, reason: 'path' }
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(destNode, 'can_upload', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        const stage = await createStageRoot(destNode, cleanStageId(stageId), verified.account)
        const target = stageRelPath(stage.rootPath, rel)
        await engine.assertNoSymlink(stage.rootPath, rel)
        const stat = await engine.statSafe(target)
        if (stat && !stat.isDirectory())
            return { ok: false, reason: 'conflict', error: 'A file already exists with that folder name' }
        await engine.ensureDir(target)
        return { ok: true }
    }

    async function finalizeHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const dest = protocol.sanitizeRemotePath(params?.destPath)
        const stageId = text(params?.stageId, 80)
        const kind = params?.kind === 'cut' ? 'cut' : 'copy'
        if (!dest || !stageId || !Array.isArray(params?.items))
            return { ok: false, reason: 'path' }
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing' }
        if (!hasPermission(destNode, 'can_upload', fakeCtx(verified.account)))
            return { ok: false, reason: 'permission' }
        let stage
        try { stage = await createStageRoot(destNode, cleanStageId(stageId), verified.account) }
        catch (error) { return { ok: false, reason: 'stage', error: String(error?.message || error) } }
        try {
            const result = await finalizeStage({
                destNode,
                stage,
                items: params.items,
                kind,
                account: verified.account,
                conflict: text(params?.conflict, 20),
                innerConflict: text(params?.innerConflict, 20),
            })
            return {
                ok: true,
                kind,
                items: result.finals || [],
                safeMove: result.safeResult || null,
            }
        }
        catch (error) {
            warn('finalize failed', dest, error?.message || error)
            return { ok: false, reason: 'finalize', error: String(error?.message || error) }
        }
    }

    async function cancelStageHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const dest = protocol.sanitizeRemotePath(params?.destPath)
        const stageId = text(params?.stageId, 80)
        if (!dest || !stageId) return { ok: false, reason: 'path' }
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source) return { ok: false, reason: 'missing' }
        try {
            const stage = await createStageRoot(destNode, cleanStageId(stageId), verified.account)
            await engine.removePath(stage.rootPath)
            return { ok: true }
        }
        catch (error) {
            return { ok: false, reason: 'stage', error: String(error?.message || error) }
        }
    }

    async function gossipHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        if (role() === 'slave')
            return { ok: true, peers: [] }
        mergeGossip(Array.isArray(params?.peers) ? params.peers : [], verified.peer)
        return {
            ok: true,
            peers: [...peers.values()]
                .filter(peer => peer.id !== verified.peer.id && (peer.baseUrl || peer.host))
                .slice(0, MAX_GOSSIP_PEERS)
                .map(peer => ({
                    id: peer.id,
                    name: peer.name,
                    role: peer.role,
                    host: peer.host,
                    port: peer.port,
                    scheme: peer.scheme,
                    baseUrl: peer.baseUrl,
                    masterId: peer.masterId || null,
                })),
        }
    }

    async function unpairHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        if (params?.id && params.id !== verified.peer.id)
            return { ok: false, reason: 'id' }
        peers.delete(verified.peer.id)
        persistPeers()
        notifyAdmins({ type: 'peers' })
        return { ok: true }
    }

    // ---------------------------------------------------------------------
    // Raw upload / download middleware endpoints
    // ---------------------------------------------------------------------

    async function handlePeerUpload(ctx) {
        if (ctx.method !== 'POST' && ctx.method !== 'PUT')
            return sendText(ctx, 405, 'Method not allowed')
        const metaText = text(ctx.get('x-crossover-meta'), 12000)
        if (!metaText)
            return sendText(ctx, 400, 'Missing metadata')
        const verified = verifyPeerRequest(ctx, metaText)
        if (!verified.ok)
            return sendText(ctx, verified.status || 401, verified.error || 'Unauthorized')
        let meta
        try { meta = JSON.parse(protocol.fromBase64url(metaText).toString('utf8')) }
        catch { return sendText(ctx, 400, 'Invalid metadata') }
        const dest = protocol.sanitizeRemotePath(meta.destPath)
        const stageId = text(meta.stageId, 80)
        const rel = protocol.sanitizeRelativePath(meta.rel)
        const size = Number(meta.size)
        const offset = Math.max(0, Number(meta.offset) || 0)
        if (!dest || !stageId || !rel || !Number.isFinite(size) || size < 0)
            return sendText(ctx, 400, 'Invalid metadata')
        const destNode = await resolveNode(dest, verified.account, { allowMissing: true })
        if (!destNode?.source)
            return sendText(ctx, 404, 'Destination not found')
        if (!hasPermission(destNode, 'can_upload', fakeCtx(verified.account)))
            return sendText(ctx, 403, 'Upload permission required')
        if ((api.getConfig('verifyMode') || 'size') === 'sha256' && !text(meta.sha256, 64))
            return sendText(ctx, 400, 'Missing SHA-256')
        let stage
        try { stage = await createStageRoot(destNode, cleanStageId(stageId), verified.account) }
        catch (error) { return sendText(ctx, 403, String(error?.message || error)) }
        let target
        try { target = stageRelPath(stage.rootPath, rel) }
        catch { return sendText(ctx, 400, 'Invalid path') }
        try { await engine.assertNoSymlink(stage.rootPath, rel) }
        catch { return sendText(ctx, 403, 'Symbolic links are not supported in the destination') }
        const partPath = target + (setting('partSuffix') || '.crossover-part')
        await engine.ensureDir(path.dirname(target))
        try {
            const result = await engine.appendStreamToFile(ctx.req, partPath, {
                offset,
                hash: (api.getConfig('verifyMode') || 'size') === 'sha256',
                limit: Math.max(0, size - offset),
                bytesPerSecond: speedBytesPerSecond(),
                onProgress: (received, position) => {
                    ctx.state.opProgress = size ? position / size : 0
                    ctx.state.opTotal = size
                },
            })
            if (result.size !== size)
                throw Object.assign(new Error('size mismatch'), { code: 'CXO_SIZE' })
            const expected = text(meta.sha256, 64)
            if ((api.getConfig('verifyMode') || 'size') === 'sha256' && expected && result.sha256 !== expected) {
                await engine.removePath(partPath)
                return sendJson(ctx, 422, { ok: false, error: 'SHA-256 mismatch', resumeFrom: 0 })
            }
            await fsp.rename(partPath, target)
            if (Number(meta.mtime))
                await fsp.utimes(target, new Date(), new Date(Number(meta.mtime))).catch(() => {})
            return sendJson(ctx, 200, {
                ok: true,
                size: result.size,
                sha256: result.sha256,
                stageId,
                rel: path.relative(stage.rootPath, target).split(path.sep).join('/'),
            })
        }
        catch (error) {
            if (error?.code === 'ABORT_ERR')
                return
            warn('upload failed', rel, error?.message || error)
            return sendJson(ctx, 500, { ok: false, error: String(error?.message || error) })
        }
    }

    async function handlePeerDownload(ctx) {
        if (ctx.method !== 'GET' && ctx.method !== 'HEAD')
            return sendText(ctx, 405, 'Method not allowed')
        const bodyHash = protocol.sha256(protocol.canonicalQuery(ctx.query))
        // The signature for a streamed download covers the canonical query.
        const verified = verifyPeerRequest(ctx, '', {
            method: ctx.method,
            path: ctx.path,
            query: ctx.query,
            bodyHash,
        })
        if (!verified.ok)
            return sendText(ctx, verified.status || 401, verified.error || 'Unauthorized')
        return streamDownload(verified.peer, verified.account)

        async function streamDownload(peer, account) {
            const remotePath = protocol.sanitizeRemotePath(ctx.query.path)
            if (!remotePath)
                return sendText(ctx, 400, 'Invalid path')
            const node = await resolveNode(remotePath, account)
            if (!node?.source)
                return sendText(ctx, 404, 'Not found')
            if (!hasPermission(node, 'can_read', fakeCtx(account)))
                return sendText(ctx, 403, 'Forbidden')
            const stat = await engine.statSafe(node.source)
            if (!stat?.isFile() || stat.isSymbolicLink())
                return sendText(ctx, 404, 'Not found')
            const sha256 = await hashFileCached(node.source, stat)
            if (stat.size === 0) {
                ctx.status = 200
                ctx.set('content-type', 'application/octet-stream')
                ctx.set('content-length', '0')
                ctx.set('x-crossover-size', '0')
                if (sha256) ctx.set('x-crossover-sha256', sha256)
                ctx.set('cache-control', 'no-store')
                ctx.compress = false
                ctx.body = Buffer.alloc(0)
                return ctx.stop()
            }
            let start = 0
            let end = stat.size - 1
            const range = /^bytes=(\d+)-(\d*)$/i.exec(String(ctx.get('range') || ''))
            if (range) {
                start = Math.min(stat.size, Number(range[1]) || 0)
                if (range[2]) end = Math.min(stat.size - 1, Number(range[2]))
                ctx.status = 206
                ctx.set('content-range', 'bytes ' + start + '-' + end + '/' + stat.size)
            }
            else
                ctx.status = 200
            ctx.set('accept-ranges', 'bytes')
            ctx.set('content-type', 'application/octet-stream')
            ctx.set('content-length', String(Math.max(0, end - start + 1)))
            ctx.set('x-crossover-size', String(stat.size))
            if (sha256) ctx.set('x-crossover-sha256', sha256)
            ctx.set('cache-control', 'no-store')
            ctx.compress = false
            ctx.body = fs.createReadStream(node.source, { start, end })
            ctx.stop()
        }
    }

    function sendText(ctx, status, message) {
        ctx.status = status
        ctx.type = 'text/plain; charset=utf-8'
        ctx.body = message
        ctx.stop()
    }
    function sendJson(ctx, status, value) {
        ctx.status = status
        ctx.type = 'application/json; charset=utf-8'
        ctx.body = JSON.stringify(value)
        ctx.compress = false
        ctx.stop()
    }
    function sendHtml(ctx, status, title, body) {
        ctx.status = status
        ctx.type = 'text/html; charset=utf-8'
        ctx.set('cache-control', 'no-store')
        ctx.set('x-frame-options', 'DENY')
        ctx.body = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>' + escapeHtml(title) + '</title><style>body{font-family:system-ui,sans-serif;margin:12vh auto;max-width:620px;padding:0 1.2em;line-height:1.5;color:#222}'
            + 'a{color:#0969da}code{background:#f2f2f2;padding:.1em .3em;border-radius:4px}.card{border:1px solid #ddd;border-radius:10px;padding:1.2em 1.4em}'
            + '@media(prefers-color-scheme:dark){body{background:#171717;color:#eee}a{color:#6cb6ff}code{background:#2b2b2b}.card{border-color:#3a3a3a}}</style></head><body><div class="card">'
            + '<h1>' + escapeHtml(title) + '</h1>' + body + '</div></body></html>'
        ctx.stop()
    }
    function escapeHtml(value) {
        return String(value || '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
    }

    // ---------------------------------------------------------------------
    // SSO
    // ---------------------------------------------------------------------

    function makeSsoUrl(peer, username, targetPath) {
        const payload = {
            from: selfId,
            to: peer.id,
            user: username,
            exp: now() + protocol.TICKET_TTL,
            n: protocol.randomId(12),
            path: protocol.sanitizeRedirect(targetPath || '/'),
        }
        const ticket = protocol.makeTicket(peer.secret, payload)
        const base = peerBaseUrl(peer)
        const url = new URL(base + (base.endsWith('/') ? '' : '/'))
        url.searchParams.set('_crossover_ticket', ticket)
        url.searchParams.set('_crossover_server', selfId)
        return url.href
    }

    async function handleGo(ctx, rest) {
        if (!isAdminCtx(ctx))
            return sendHtml(ctx, 403, 'Administrator access required', '<p>Only administrators can open peer servers.</p><p><a href="/">Back</a></p>')
        if (role() === 'slave')
            return sendHtml(ctx, 403, 'Slave server', '<p>This server is configured as a slave and cannot open other servers.</p><p><a href="/">Back</a></p>')
        const parts = rest.split('/').filter(Boolean)
        const peerId = decodeURIComponent(parts.shift() || '')
        const peer = getPeer(peerId)
        if (!peer)
            return sendHtml(ctx, 404, 'Server not found', '<p>This server is no longer known to CrossOver.</p><p><a href="/">Back</a></p>')
        if (!peer.secret)
            return sendHtml(ctx, 409, 'Server not paired', '<p><strong>' + escapeHtml(peer.name) + '</strong> is discovered but not paired yet.</p>'
                + '<p>Open <strong>Admin 鈫?Plugins 鈫?Installed 鈫?CROSSOVER</strong> to pair it with an administrator account, or configure the same cluster key on both servers.</p><p><a href="/">Back</a></p>')
        if (!canOpenPeer(peer))
            return sendHtml(ctx, 403, 'Server is not available', '<p>This slave server belongs to another master.</p><p><a href="/">Back</a></p>')
        const targetPath = '/' + parts.map(encodeURIComponent).join('/') + (parts.length ? '/' : '')
        const url = makeSsoUrl(peer, effectiveUser(ctx), targetPath)
        ctx.redirect(url)
        ctx.stop()
    }

    async function handleTicket(ctx) {
        const token = text(ctx.query._crossover_ticket, 6000)
        const fromId = text(ctx.query._crossover_server, 100)
        const peer = getPeer(fromId)
        if (!peer?.secret)
            return sendHtml(ctx, 403, 'Cross-server login failed', '<p>The ticket was issued by a server that is not paired with this one.</p>')
        if (role() === 'slave' && peer.id !== peer.masterId)
            return sendHtml(ctx, 403, 'Cross-server login failed', '<p>This slave only accepts logins from its master.</p>')
        const payload = protocol.verifyTicket(peer.secret, token, { to: selfId })
        if (!payload)
            return sendHtml(ctx, 403, 'Cross-server login failed', '<p>The login ticket is invalid or expired.</p>')
        if (seenNonces.has('ticket|' + payload.n))
            return sendHtml(ctx, 403, 'Cross-server login failed', '<p>The login ticket was already used.</p>')
        const account = resolveTicketAccount(peer, payload.user)
        if (!account)
            return sendHtml(ctx, 403, 'Cross-server login failed', '<p>No matching account exists on this server.</p>')
        rememberNonce('ticket', payload.n, now())
        try {
            await setLoggedIn(ctx, account.username, 'url')
        }
        catch (error) {
            return sendHtml(ctx, 403, 'Cross-server login failed', '<p>' + escapeHtml(error?.message || error) + '</p>')
        }
        const target = protocol.sanitizeRedirect(payload.path || '/')
        ctx.redirect(target)
        ctx.stop()
    }

    // ---------------------------------------------------------------------
    // Local custom REST API
    // ---------------------------------------------------------------------

    async function stateApi(_params, ctx) {
        try {
            const username = effectiveUser(ctx)
            if (!username) return { ok: false, reason: 'auth' }
            const admin = isAdminCtx(ctx)
            const result = {
                ok: true,
                isAdmin: admin,
                role: role(),
                server: {
                    id: selfId,
                    name: serverName(),
                    role: role(),
                    scheme: preferredScheme(),
                    port: listeningPort(),
                    baseUrl: selfBaseUrl(),
                    serviceAccount: serviceUsername(),
                    version: PLUGIN_VERSION,
                },
                channel: channelFor(username),
                serverNow: now(),
                clipboardEnabled: true,
                integrations: {
                    clipboardSync: pluginRunning('Clipboard-Sync'),
                    safeMove: pluginRunning('SafeMove'),
                    fastMove: pluginRunning('FastMove'),
                    copyFiles: pluginRunning('copy-files'),
                },
                config: {
                    role: role(),
                    verifyMode: (api.getConfig('verifyMode') || 'size'),
                    conflict: (defaultConflict),
                    partSuffix: setting('partSuffix') || '.crossover-part',
                    speedLimit: Number(setting('speedLimit')) || 0,
                    maxTransfers: Number(setting('maxTransfers')) || 1,
                    clipboardMaxItems: Number(setting('clipboardMaxItems')) || MAX_CLIP_ITEMS,
                },
                discovery: {
                    enabled: true,
                    port: udpPort(),
                    scanEnabled: true,
                    scanning: discovery.scanInProgress,
                    lastScanAt: discovery.lastScanAt,
                    lastFound: discovery.lastFound,
                    error: discovery.lastError,
                    duplicateIdentity: discovery.duplicateIdentity,
                },
                remoteClip: admin && role() === 'master' ? remoteClipForUser(username) : null,
                localClipId: admin ? (localClip?.id || null) : null,
                jobs: (() => {
                    const byId = new Map()
                    for (const job of mirrorJobs.values())
                        if (job.user === username) byId.set(job.id, job)
                    for (const job of jobs.values())
                        if (jobForUser(job, username)) byId.set(job.id, job)
                    return [...byId.values()]
                        .filter(job => {
                            if (!job.mirror) return true
                            if (['queued', 'running', 'finalizing', 'paused'].includes(job.status)) return true
                            return job.status === 'done' && job.endedAt && now() - job.endedAt < 10_000
                        })
                        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
                        .slice(0, 100)
                        .map(publicJob)
                })(),
            }
            if (admin && role() === 'master')
                result.peers = visiblePeers()
            else
                result.peers = []
            return result
        }
        catch (error) {
            warn('state failed', error?.stack || error)
            return { ok: false, reason: 'error', error: String(error?.stack || error) }
        }
    }

    function configFields() {
        return Object.entries(exports.config || {}).map(([key, field]) => ({
            key,
            type: field.type || 'string',
            label: field.label || key,
            helperText: field.helperText || '',
            defaultValue: field.defaultValue,
            min: field.min,
            max: field.max,
            multiple: Boolean(field.multiple),
            folders: field.folders,
            options: field.options,
        }))
    }

    function safeConfigValues() {
        const all = api.getConfig() || {}
        const values = {}
        for (const key of Object.keys(exports.config || {}))
            if (all[key] !== undefined)
                values[key] = all[key]
        return values
    }

    function configResponse() {
        return {
            ok: true,
            fields: configFields(),
            values: safeConfigValues(),
        }
    }

    async function configApi(_params, ctx) {
        if (!isAdminCtx(ctx)) return { ok: false, reason: 'forbidden' }
        return configResponse()
    }

    async function regenerateIdentityNow() {
        const oldId = selfId
        const next = {
            id: crypto.randomUUID(),
            secret: randomId(32),
            createdAt: new Date().toISOString(),
        }
        await queueWrite(identityFile, next)
        identity = next
        selfId = next.id
        // Pair secrets and SSO tickets are bound to the old server id, so the
        // old peer records and jobs cannot be reused. Apply the new identity
        // immediately instead of waiting for an HFS/plugin restart.
        for (const job of jobs.values()) {
            if (activeJobs.has(job.id)) {
                try { abortJob(job) } catch {}
            }
        }
        jobs.clear()
        jobQueue.length = 0
        mirrorJobs.clear()
        persistJobs()
        peers.clear()
        mountAliases.clear()
        peerMounts.clear()
        remoteClips = {}
        localClip = null
        persistPeers()
        persistClips()
        discovery.duplicateIdentity = null
        discovery.autoRepairAt = 0
        await refreshPeerMounts()
        notifyAdmins({ type: 'peers' })
        log('server identity regenerated', String(oldId).slice(0, 8), '->', selfId.slice(0, 8))
        return {
            ok: true,
            oldId,
            newId: selfId,
            applied: true,
            message: 'New server identity is active now: ' + selfId + '. Old peer pairings, jobs and remote clipboards were cleared. Pair both sides again.',
        }
    }

    async function regenerateIdentityApi(_params, ctx) {
        if (!isAdminCtx(ctx)) return { ok: false, reason: 'forbidden' }
        return regenerateIdentityNow()
    }

    async function saveConfigApi(params, ctx) {
        if (!isAdminCtx(ctx)) return { ok: false, reason: 'forbidden' }
        const input = params?.values && typeof params.values === 'object' ? params.values : {}
        try {
            for (const [key, field] of Object.entries(exports.config || {})) {
                if (!(key in input)) continue
                let value = input[key]
                if (field.type === 'boolean')
                    value = value === true || value === 'true' || value === 'on'
                else if (field.type === 'number') {
                    value = Number(value)
                    if (!Number.isFinite(value))
                        throw new Error('Invalid number for ' + (field.label || key))
                    if (field.min !== undefined) value = Math.max(field.min, value)
                    if (field.max !== undefined) value = Math.min(field.max, value)
                }
                else if (field.type === 'select') {
                    const allowed = Object.values(field.options || {})
                    if (!allowed.includes(value))
                        throw new Error('Invalid value for ' + (field.label || key))
                }
                else if (field.multiple || field.type === 'username' && field.multiple) {
                    value = Array.isArray(value) ? value : String(value || '').split(',')
                    value = value.map(item => String(item).trim()).filter(Boolean)
                }
                else if (field.type === 'password')
                    continue
                else
                    value = String(value ?? '').trim()
                api.setConfig(key, value)
            }
            return configResponse()
        }
        catch (error) {
            return { ok: false, reason: 'config', error: String(error?.message || error) }
        }
    }

    async function saveLocalClip(params, ctx) {
        return publishClip(params, ctx)
    }

    async function pasteRemote(params, ctx) {
        const username = effectiveUser(ctx)
        if (!username || !isAdminCtx(ctx))
            return { ok: false, reason: 'forbidden' }
        if (role() === 'slave')
            return { ok: false, reason: 'slave' }
        const clip = remoteClipForUser(username)
        if (!clip)
            return { ok: false, reason: 'empty', error: 'No remote clipboard. The clipboard closes when a transfer starts; use Retry on the failed job, or Cut/Copy again.' }
        const targetMount = peerMountTarget(params?.to)
        if (targetMount) {
            // The destination is already a peer folder on this server (for
            // example /DataBase -> another master). Do not stage into the
            // local mirror: relay through this server and publish on the
            // final peer, so a two-hop paste cannot lose the source.
            const result = await startRelayJob({
                user: username,
                sourcePeerId: clip.from,
                targetPeerId: targetMount.peerId,
                items: clip.items,
                destPath: targetMount.remotePath,
                kind: clip.kind,
                clipId: clip.id,
                conflict: params?.conflict,
                innerConflict: params?.innerConflict,
                acceptAll: params?.acceptAll === true,
            })
            if (result?.ok) {
                clearRemoteClipForUser(username, clip.id)
                const sourcePeer = getPeer(clip.from)
                if (sourcePeer?.secret)
                    void peerJson(sourcePeer, API_PREFIX + '_crossover_consumeClip', {
                        body: { clipId: clip.id, user: username },
                        user: username,
                    }).catch(() => {})
            }
            return result
        }
        const result = await startPullJob({
            user: username,
            peerId: clip.from,
            items: clip.items,
            to: params?.to || '/',
            kind: clip.kind,
            clipId: clip.id,
            conflict: params?.conflict,
            innerConflict: params?.innerConflict,
            acceptAll: params?.acceptAll === true,
        })
        if (result?.ok) {
            // A cross-server copy or cut is now underway. Close the native
            // clipboard bar immediately instead of waiting for the job to
            // finish, and tell the origin to drop its clipboard too.
            clearRemoteClipForUser(username, clip.id)
            const peer = getPeer(clip.from)
            if (peer?.secret)
                void peerJson(peer, API_PREFIX + '_crossover_consumeClip', {
                    body: { clipId: clip.id, user: username },
                    user: username,
                }).catch(() => {})
        }
        return result
    }

    async function pushApi(params, ctx) {
        if (!isAdminCtx(ctx)) return { ok: false, reason: 'forbidden' }
        if (role() === 'slave') return { ok: false, reason: 'slave' }
        return startPushJob({
            user: effectiveUser(ctx),
            peerId: params?.peerId,
            uri: params?.uri,
            destPath: params?.destPath || '/',
            kind: params?.kind === 'cut' ? 'cut' : 'copy',
            conflict: params?.conflict,
            innerConflict: params?.innerConflict,
            acceptAll: params?.acceptAll === true,
        })
    }

    async function pairManualApi(params, ctx) {
        const denied = requireLocalAdmin(ctx)
        if (denied) return denied
        const url = protocol.parseHttpUrl(params?.url || params?.baseUrl)
        if (!url) return { ok: false, reason: 'url', error: 'Enter a valid HTTP or HTTPS URL' }
        let info
        try { info = await fetchPeerInfo(url.baseUrl) }
        catch (error) { return { ok: false, reason: 'info', error: String(error?.message || error) } }
        if (info.id === selfId) return { ok: false, reason: 'self', error: 'That is this server' }
        let peer = peers.get(info.id)
        if (!peer) {
            peer = upsertPeer(info, { source: 'manual', host: url.host, port: url.port, scheme: url.scheme, baseUrl: url.baseUrl })
        }
        else {
            peer.source = 'manual'
            peer.baseUrl = url.baseUrl
            peer.host = url.host
            peer.port = url.port
            peer.scheme = url.scheme
            persistPeers()
        }
        try {
            const record = await pairPeer(peer, {
                mode: 'password',
                username: params?.username,
                password: params?.password,
                baseUrl: url.baseUrl,
            })
            return { ok: true, peer: publicPeer(record) }
        }
        catch (error) {
            return { ok: false, reason: 'pair', error: String(error?.message || error) }
        }
    }

    async function unpairApi(params, ctx) {
        const denied = requireLocalAdmin(ctx)
        if (denied) return denied
        const id = text(params?.peerId, 100)
        if (!id) return { ok: false, reason: 'peer' }
        const ok = removePeer(id, { notify: true })
        return { ok, removed: ok }
    }

    function abortJobNow(job, reason = 'Aborted') {
        abortJob(job)
        job.aborted = true
        job.status = 'aborted'
        job.error = reason
        job.endedAt = now()
        notifyJob(job)
        persistJobs()
        pumpJobs()
    }

    async function peerJobAbortHandler(params, ctx) {
        const verified = verifyPeerRequest(ctx, JSON.stringify(params))
        if (!verified.ok) return signedFailure(verified)
        const id = text(params?.id, 100)
        const job = jobs.get(id)
        if (!job) return { ok: true, missing: true }
        const username = verified.account?.username
        if (!username || !jobForUser(job, username))
            return { ok: false, reason: 'forbidden' }
        abortJobNow(job, 'Aborted by peer')
        return { ok: true }
    }

    async function jobActionApi(params, ctx) {
        const username = effectiveUser(ctx)
        if (!username) return { ok: false, reason: 'auth' }
        const id = text(params?.id, 100)
        const job = jobs.get(id)
        const mirror = !job ? [...mirrorJobs.values()].find(item => item.id === id && item.user === username) : null
        if (!job && mirror) {
            const action = text(params?.action, 20)
            if (action !== 'abort')
                return { ok: false, reason: 'job' }
            const peer = getPeer(mirror.peerId)
            if (!peer?.secret)
                return { ok: false, reason: 'unpaired' }
            const result = await peerJson(peer, API_PREFIX + '_crossover_jobAbort', {
                body: { id },
                user: username,
            }).catch(error => ({ ok: false, error: String(error?.message || error) }))
            return result?.ok ? { ok: true, mirror: true } : { ok: false, reason: 'peer', error: result?.error || 'Could not abort the remote job' }
        }
        if (!job || !jobForUser(job, username))
            return { ok: false, reason: 'job' }
        const action = text(params?.action, 20)
        if (action === 'abort') {
            abortJobNow(job)
        }
        else if (action === 'pause') {
            if (job.status === 'running' || job.status === 'queued') pauseJob(job)
        }
        else if (action === 'resume') {
            if (job.status === 'paused')
                resumeJob(job)
        }
        else if (action === 'retry') {
            if (!['failed', 'aborted', 'interrupted'].includes(job.status))
                return { ok: false, reason: 'not-retryable' }
            job.status = 'queued'
            job.error = ''
            job.aborted = false
            job.paused = false
            job.endedAt = 0
            job.startedAt = 0
            job.speed = 0
            job.current = ''
            job.finalizer = ''
            job.retryCount = (job.retryCount || 0) + 1
            queueJob(job)
            notifyAdmins({ type: 'peers' })
            return { ok: true, retry: true }
        }
        else if (action === 'conflict') {
            const value = text(params?.conflict, 20)
            if (!['overwrite', 'rename', 'skip'].includes(value))
                return { ok: false, reason: 'conflict' }
            const inner = params?.innerConflict === undefined ? (job.innerConflict || '') : text(params.innerConflict, 20)
            if (inner && !['overwrite', 'rename', 'skip'].includes(inner))
                return { ok: false, reason: 'conflict' }
            const acceptAll = params?.acceptAll === true
            if (acceptAll) {
                defaultConflict = value
                defaultInnerConflict = inner
                for (const target of jobs.values()) {
                    if (!jobForUser(target, username)) continue
                    // Apply to active jobs only. Touching old failed/done jobs
                    // would replay their notifications and produce a toast flood.
                    if (!['queued', 'running', 'finalizing', 'paused'].includes(target.status)) continue
                    target.conflict = value
                    target.innerConflict = inner
                    notifyJob(target)
                }
            }
            else {
                job.conflict = value
                job.innerConflict = inner
                notifyJob(job)
            }
            persistJobs()
            return { ok: true, acceptAll, conflict: value, innerConflict: inner }
        }
        else if (action === 'remove') {
            if (activeJobs.has(job.id)) abortJob(job)
            await cancelJobStage(job).catch(() => {})
            jobs.delete(job.id)
        }
        persistJobs()
        return { ok: true }
    }

    async function dismissClipApi(params, ctx) {
        const username = effectiveUser(ctx)
        if (!username) return { ok: false, reason: 'auth' }
        const clip = remoteClipForUser(username) || localClip
        const clipId = text(params?.clipId, 100) || text(clip?.id, 100)
        if (!clipId) return { ok: true }
        return cancelClipEverywhere(clipId, username)
    }

    async function scanApi(params, ctx) {
        const denied = requireLocalAdmin(ctx)
        if (denied) return denied
        const result = await scanNow()
        return result
    }

    async function ssoUrlApi(params, ctx) {
        if (!isAdminCtx(ctx)) return { ok: false, reason: 'forbidden' }
        if (role() === 'slave') return { ok: false, reason: 'slave' }
        const peer = getPeer(params?.peerId)
        if (!peer?.secret) return { ok: false, reason: 'unpaired' }
        if (!canOpenPeer(peer)) return { ok: false, reason: 'forbidden' }
        return { ok: true, url: makeSsoUrl(peer, effectiveUser(ctx), params?.path || '/') }
    }

    async function infoApi() {
        return selfInfo()
    }

    const customRest = Object.fromEntries(Object.entries({
        get_crossover_info: infoApi,
        get_crossover_state: stateApi,
        get_crossover_config: configApi,
        crossover_browseList: browseListApi,
        crossover_pullMounted: pullMountedApi,
        crossover_moveMounted: moveMountedApi,
        crossover_renameMounted: renameMountedApi,
        crossover_commentMounted: commentMountedApi,
        crossover_jobSync: jobSyncHandler,
        crossover_saveConfig: saveConfigApi,
        crossover_regenerateIdentity: regenerateIdentityApi,
        crossover_pair: pairHandler,
        crossover_gossip: gossipHandler,
        crossover_clipboard: clipboardHandler,
        crossover_consumeClip: consumeClipHandler,
        crossover_list: listHandler,
        crossover_stat: statHandler,
        crossover_delete: deleteHandler,
        crossover_move: remoteMoveHandler,
        crossover_rename: remoteRenameHandler,
        crossover_comment: remoteCommentHandler,
        crossover_hello: helloHandler,
        crossover_prepare: prepareHandler,
        crossover_conflict: conflictHandler,
        crossover_finalize: finalizeHandler,
        crossover_cancelStage: cancelStageHandler,
        crossover_mkdir: mkdirHandler,
        crossover_uploadStatus: uploadStatusHandler,
        crossover_unpair: unpairHandler,
        crossover_publishClip: saveLocalClip,
        crossover_pasteRemote: pasteRemote,
        crossover_push: pushApi,
        crossover_pairManual: pairManualApi,
        crossover_unpairManual: unpairApi,
        crossover_jobAction: jobActionApi,
        crossover_jobAbort: peerJobAbortHandler,
        crossover_dismissClip: dismissClipApi,
        crossover_scan: scanApi,
        crossover_ssoUrl: ssoUrlApi,
    }).map(([name, handler]) => [name, async (params, ctx) => {
        try {
            return await handler(params, ctx)
        }
        catch (error) {
            warn(name, 'failed', error?.stack || error)
            return { ok: false, reason: 'error', error: String(error?.message || error) }
        }
    }]))

    // ---------------------------------------------------------------------
    // Middleware
    // ---------------------------------------------------------------------

    async function middleware(ctx) {
        const pathname = ctx.path
        if (pathname === '/~/api/get_file_list' && typeof ctx.query.uri === 'string') {
            try { await syncMountUri(ctx.query.uri, effectiveUser(ctx)) }
            catch (error) { log('mount sync failed', error?.message || error) }
        }
        if (pathname === '/~/api/rename' && ctx.method === 'POST' && typeof ctx.state?.params?.uri === 'string') {
            const first = decodeURIComponent(String(ctx.state.params.uri).split('?')[0].split('/').filter(Boolean)[0] || '')
            if (peerMounts.has(first)) {
                await handleMountRename(ctx, ctx.state.params)
                return
            }
        }
        if (pathname.startsWith('/') && !pathname.startsWith('/~/')) {
            const handled = await handleMountRequest(ctx, pathname)
            if (handled) return
        }
        // The management UI lives in the admin panel, not in the public
        // frontend. Inject the admin extension into the admin HTML shell.
        if (ctx.method === 'GET' && (pathname === '/~/admin' || pathname === '/~/admin/')) {
            return () => {
                if (typeof ctx.body !== 'string' || ctx.body.includes('data-crossover-admin'))
                    return
                const prefix = ctx.state?.revProxyPath || ''
                const css = `<link rel="stylesheet" href="${prefix}/~/plugins/CrossOver/style.css">`
                const src = `${prefix}/~/plugins/CrossOver/admin.js?v=${encodeURIComponent(String(PLUGIN_VERSION))}`
                const tag = `<script id="crossover-admin" data-crossover-admin="1" src="${src}"></script>`
                if (ctx.body.includes('</head>'))
                    ctx.body = ctx.body.replace('</head>', css + tag + '</head>')
                else if (ctx.body.includes('</body>'))
                    ctx.body = ctx.body.replace('</body>', css + tag + '</body>')
            }
        }
        if (pathname === PEER_PREFIX + 'upload')
            return handlePeerUpload(ctx)
        if (pathname === PEER_PREFIX + 'download')
            return handlePeerDownload(ctx)
        if (pathname === BROWSE_FILE)
            return handleBrowseFile(ctx)
        if (pathname.startsWith(GO_PREFIX))
            return handleGo(ctx, pathname.slice(GO_PREFIX.length))
        if (ctx.query._crossover_ticket)
            return handleTicket(ctx)
        const channel = ctx.query?.channel
        if (typeof channel === 'string' && channel.startsWith(CHANNEL_PREFIX) && pathname.endsWith('/get_notifications')) {
            const username = getCurrentUsername(ctx)
            if (!username || channelFor(username) !== channel) {
                ctx.status = 403
                ctx.body = 'forbidden'
                return ctx.stop()
            }
        }
        // Protect local clipboard endpoints from being called cross-origin
        // without HFS's CSRF header (customRestCall adds it automatically).
    }

    // ---------------------------------------------------------------------
    // Timers and lifecycle
    // ---------------------------------------------------------------------

    function presenceWatch() {
        if (role() === 'slave') return
        let changed = false
        for (const peer of peers.values()) {
            const online = peerOnline(peer)
            if (peer._online === undefined)
                peer._online = online
            else if (peer._online !== online) {
                peer._online = online
                changed = true
            }
        }
        if (changed) {
            void refreshPeerMounts()
            notifyAdmins({ type: 'peers' })
        }
    }

    function tick() {
        presenceWatch()
        if (!discovery.socket) {
            bindDiscoverySocket()
            return
        }
        if (now() - discovery.lastAnnounce > 15_000)
            announceNow()
    }

    function scanTick() {
        if (role() === 'slave')
            return
        const interval = Math.max(15, Number(api.getConfig('scanInterval') || 60)) * 1000
        if (now() - discovery.lastScan < interval)
            return
        void scanNow()
    }

    function gossipTick() {
        if (role() === 'slave')
            return
        for (const peer of pairedPeers()) {
            if (peer.role !== 'master') continue
            if (now() - (peer.lastGossip || 0) < 90_000) continue
            peer.lastGossip = now()
            void gossipWith(peer)
        }
    }

    function cleanupTick() {
        prunePeers()
        for (const [key, pending] of pendingClipCancels)
            if (now() - (pending?.at || 0) > 24 * 60 * 60_000)
                pendingClipCancels.delete(key)
        const ttl = Number(setting('clipboardTtl') || 30) * 60_000
        for (const [key, job] of mirrorJobs)
            if (job.endedAt && now() - job.endedAt > 60_000)
                mirrorJobs.delete(key)
        for (const [username, clip] of Object.entries(remoteClips)) {
            if (now() - (clip?.at || 0) > ttl) {
                delete remoteClips[username]
                notifyUser(username, { type: 'clip', clip: null })
            }
        }
        let prunedJobs = false
        for (const [id, job] of jobs) {
            if (activeJobs.has(id)) continue
            if (!['done', 'failed', 'aborted', 'interrupted'].includes(job.status)) continue
            if (job.endedAt && now() - job.endedAt > 10 * 60_000) {
                jobs.delete(id)
                prunedJobs = true
            }
        }
        if (prunedJobs) persistJobs()
        persistClips()
        for (const [key, at] of seenNonces)
            if (now() - at > protocol.MAX_CLOCK_SKEW * 4)
                seenNonces.delete(key)
        if (hashCacheDirty) {
            hashCacheDirty = false
            saveHashes()
        }
    }

    // Cluster keys were removed in v1.7 in favor of zero-config private-LAN
    // pairing. Scrub any legacy key so it cannot remain in config.yaml.
    if (text(api.getConfig('clusterPassword'), 500))
        api.setConfig('clusterPassword', '')

    await refreshPeerMounts()
    bindDiscoverySocket()
    api.setInterval(tick, 5000)
    api.setInterval(scanTick, 5000)
    api.setInterval(presenceTick, 30_000)
    api.setInterval(gossipTick, 30_000)
    api.setInterval(cleanupTick, 60_000)
    api.setTimeout(() => { void scanNow() }, 2500)
    api.setTimeout(() => presenceTick(), 4000)
    api.setTimeout(() => { void detectRouteAddress() }, 1500)

    api.subscribeConfig(['discoveryPort'], () => {
        stopDiscoverySocket()
        bindDiscoverySocket()
    })
    api.events.on('config.vfs', () => { void refreshPeerMounts() })
    api.subscribeConfig(['serverName', 'role'], () => {
        if (discovery.socket)
            announceNow()
        void refreshPeerMounts()
        notifyAdmins({ type: 'peers' })
    })

    pluginApi = {
        sendFromPlugin,
        publicPeerList,
        publicStatus: () => ({
            ok: true,
            id: selfId,
            name: serverName(),
            role: role(),
            peers: visiblePeers(),
        }),
    }

    log('initialized as', serverName(), role(), selfId.slice(0, 8), 'at', selfBaseUrl())

    return {
        customRest,
        middleware,
        unload() {
            stopDiscoverySocket()
            try {
                const root = api.require('./vfs').vfs?.compiled?.()
                if (root?.children)
                    root.children = root.children.filter(child => !child.__crossoverPeerId && child.name !== MOUNT_NAME)
            }
            catch {}
            for (const controller of jobControllers.values())
                try { controller.abort() } catch {}
            for (const timer of autoPairTimers.values())
                clearTimeout(timer)
        },
    }
}






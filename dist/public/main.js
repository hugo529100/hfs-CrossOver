'use strict';
{
    const { h, React, onEvent, customRestCall, toast, dialogLib, state } = HFS
    const { useState, useEffect } = React

    const POLL_ACTIVE = 2500
    const POLL_IDLE = 10000
    const POLL_ERROR = 5000

    const store = {
        data: null,
        error: '',
        loading: false,
        listeners: new Set(),
        channel: '',
        cancelNotifications: null,
        timer: 0,
        lastPeerSignature: '',
        localClipSignature: '',
        publishChain: Promise.resolve(),
        publishTimer: 0,
        suppressPublish: false,
        reloadedForPeers: false,
        remoteClipId: '',
        pasteInFlightClipId: '',
        suppressRemoteUntil: 0,
        remoteRetryTimer: 0,
        cancelledClipIds: new Map(),
        conflictPrompt: null,
        reloadedJobs: new Set(),
    }

    function emit() {
        for (const listener of store.listeners)
            try { listener() } catch {}
    }

    function useCrossOver() {
        const [, force] = useState(0)
        useEffect(() => {
            const listener = () => force(value => value + 1)
            store.listeners.add(listener)
            return () => { store.listeners.delete(listener) }
        }, [])
        return store
    }

    function isRoot() {
        return state.uri === '/' || state.uri === ''
    }

    function isEditableTarget(target) {
        if (!target) return false
        const tag = String(target.tagName || '').toLowerCase()
        return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable
    }

    function fmtBytes(value) {
        const n = Number(value) || 0
        if (n < 1024) return n + ' B'
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
        if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
        return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }
    function fmtSpeed(value) {
        const bps = Number(value) || 0
        if (bps <= 0) return ''
        return fmtBytes(bps) + '/s'
    }
    function fmtTime(value) {
        if (!value) return ''
        try { return new Date(value).toLocaleString() } catch { return '' }
    }
    function shortId(id) {
        return String(id || '').slice(0, 8)
    }
    function safeDecode(value) {
        try { return decodeURI(value) } catch { return value }
    }

    function schedule(delay) {
        clearTimeout(store.timer)
        store.timer = setTimeout(refresh, Math.max(250, delay))
    }

    async function refresh() {
        if (store.loading) return
        store.loading = true
        let delay = POLL_IDLE
        try {
            const data = await customRestCall('get_crossover_state')
            if (!data?.ok) {
                store.data = null
                store.error = data?.reason || 'Unavailable'
                delay = POLL_ERROR
            }
            else {
                store.error = ''
                applyState(data)
                if (data.jobs?.some(job => ['queued', 'running', 'finalizing', 'verifying'].includes(job.status)))
                    delay = POLL_ACTIVE
                if (data.remoteClip && !state.clip?.length)
                    delay = POLL_ACTIVE
            }
        }
        catch (error) {
            store.error = String(error?.message || error)
            delay = POLL_ERROR
        }
        finally {
            store.loading = false
            emit()
            schedule(delay)
        }
    }

    function reloadAfterDone(job) {
        if (!job?.id || job.status !== 'done' || store.reloadedJobs.has(job.id))
            return
        store.reloadedJobs.add(job.id)
        if (store.reloadedJobs.size > 200)
            store.reloadedJobs.delete(store.reloadedJobs.values().next().value)
        setTimeout(() => { try { HFS.reloadList() } catch {} }, 120)
    }

    function applyState(data) {
        const previous = store.data
        store.data = data
        if (data.channel)
            subscribe(data.channel)
        if (previous?.jobs && data.jobs) {
            const before = new Map(previous.jobs.map(job => [job.id, job.status]))
            for (const job of data.jobs)
                if (job.status === 'done' && before.get(job.id) !== 'done')
                    reloadAfterDone(job)
        }
        const peerSignature = (data.peers || []).map(peer => [peer.id, peer.name, peer.role, peer.paired, peer.online, peer.masterId].join(':')).join('|')
        if (peerSignature !== store.lastPeerSignature) {
            store.lastPeerSignature = peerSignature
            if (isRoot() && data.isAdmin && data.role === 'master' && (previous || data.peers?.length))
                setTimeout(() => { try { HFS.reloadList() } catch {} }, 60)
        }
        applyRemoteClip(data)
    }

    function subscribe(channel) {
        if (store.channel === channel && store.cancelNotifications)
            return
        try { store.cancelNotifications?.() } catch {}
        store.cancelNotifications = null
        store.channel = channel
        try {
            const pending = HFS.getNotifications(channel, (name, payload) => {
                if (name === 'crossover' && payload)
                    onNotification(payload)
            })
            pending?.catch?.(() => {})
            store.cancelNotifications = typeof pending === 'function' ? pending : () => {}
        }
        catch {}
    }

    function onNotification(payload) {
        const data = store.data
        if (!data) return
        if (payload.type === 'peers')
            return void refresh()
        if (payload.type === 'job' && payload.job) {
            const jobs = Array.isArray(data.jobs) ? data.jobs.slice() : []
            const index = jobs.findIndex(job => job.id === payload.job.id)
            if (index >= 0) jobs[index] = payload.job
            else jobs.unshift(payload.job)
            data.jobs = jobs.slice(0, 100)
            applyRemoteClip(data)
            if (payload.job.status === 'failed' && payload.job.error
                && (!payload.job.endedAt || Date.now() - payload.job.endedAt < 15_000))
                toast('Cross-server transfer failed: ' + payload.job.error, 'error')
            if (payload.job.status === 'done')
                reloadAfterDone(payload.job)
            emit()
            schedule(120)
            return
        }
        if (payload.type === 'clip') {
            data.remoteClip = payload.clip || null
            if (payload.cancelled) {
                if (payload.clipId)
                    store.cancelledClipIds.set(payload.clipId, Date.now() + 60_000)
                store.suppressPublish = true
                try { state.clip = [] } catch {}
                store.remoteClipId = ''
                store.localClipSignature = ''
                store.pasteInFlightClipId = ''
                setTimeout(() => { store.suppressPublish = false }, 600)
                emit()
                return
            }
            applyRemoteClip(data)
            emit()
            return
        }
        if (payload.type === 'clearLocalClip') {
            clearLocalClip()
        }
    }

    // ------------------------------------------------------------------
    // Remote clipboard -> native HFS clipboard
    // ------------------------------------------------------------------

    const REMOTE_PREFIX = '/_crossover_remote/'

    function isRemoteUri(uri) {
        return typeof uri === 'string' && uri.startsWith(REMOTE_PREFIX)
    }

    function mountPeerForUri(uri) {
        const raw = String(uri || '').split('?')[0]
        return (store.data?.peers || []).find(peer => peer.mountPath && peer.mountPath !== ''
            && (raw === peer.mountPath || raw.startsWith(peer.mountPath)))
    }

    // local destination folder -> path on the peer (e.g. /mount/Sub/ -> /Sub/)
    function remoteDirForMount(uri, peer) {
        const to = safeDecode(String(uri || '/')).replace(/\/+$/, '/')
        const mount = safeDecode(String(peer?.mountPath || '/'))
        const base = mount.endsWith('/') ? mount.slice(0, -1) : mount
        let rest = to.startsWith(base) ? to.slice(base.length) : ''
        if (!rest.startsWith('/')) rest = '/' + rest
        if (!rest.endsWith('/')) rest += '/'
        return rest
    }

    function remoteClipUri(peerId, clipId, remotePath, isFolder) {
        const parts = String(remotePath || '').split('/').filter(Boolean).map(encodeURIComponent)
        return REMOTE_PREFIX + encodeURIComponent(peerId) + '/' + encodeURIComponent(clipId) + '/'
            + parts.join('/') + (isFolder ? '/' : '')
    }

    function parseRemoteUri(uri) {
        if (!isRemoteUri(uri)) return null
        const parts = String(uri).slice(REMOTE_PREFIX.length).split('/').filter(Boolean)
        if (parts.length < 2) return null
        try {
            const peerId = decodeURIComponent(parts.shift())
            const clipId = decodeURIComponent(parts.shift())
            const pathPart = '/' + parts.map(decodeURIComponent).join('/') + (uri.endsWith('/') ? '/' : '')
            return { peerId, clipId, path: pathPart, isFolder: uri.endsWith('/') }
        }
        catch { return null }
    }

    function remoteEntries(clip) {
        const entries = []
        for (const item of clip.items || []) {
            const entry = new HFS.DirEntry((item.isFolder ? item.name + '/' : item.name), {
                s: Number(item.size) || undefined,
            })
            entry.uri = remoteClipUri(clip.from, clip.id, item.path, item.isFolder)
            entries.push(entry)
        }
        if (clip.kind === 'copy')
            entries.__copy = true
        return entries
    }

    function currentClipIsRemote() {
        return Array.isArray(state.clip) && state.clip.length > 0 && state.clip.every(entry => isRemoteUri(entry?.uri))
    }

    function applyRemoteClip(data) {
        const clip = data?.remoteClip
        if (!data?.isAdmin || data.role !== 'master') return
        if (clip && store.cancelledClipIds.get(clip.id) > Date.now())
            return
        if (!clip) {
            if (currentClipIsRemote()) {
                store.suppressPublish = true
                try { state.clip = [] } catch {}
                store.remoteClipId = ''
                store.localClipSignature = ''
                setTimeout(() => { store.suppressPublish = false }, 600)
                emit()
            }
            store.remoteClipId = ''
            return
        }
        if (store.pasteInFlightClipId === clip.id)
            return
        if (store.remoteClipId === clip.id && currentClipIsRemote())
            return
        const wait = store.suppressRemoteUntil - Date.now()
        if (wait > 0) {
            clearTimeout(store.remoteRetryTimer)
            store.remoteRetryTimer = setTimeout(() => applyRemoteClip(store.data), wait + 100)
            return
        }
        const entries = remoteEntries(clip)
        if (!entries.length) return
        store.suppressPublish = true
        try { state.clip = entries } catch {}
        store.remoteClipId = clip.id
        store.localClipSignature = ''
        setTimeout(() => { store.suppressPublish = false }, 1500)
        emit()
    }

    function clearLocalClip() {
        const clip = state.clip
        if (!clip?.length) return
        store.suppressPublish = true
        try { state.clip = [] } catch {}
        store.localClipSignature = ''
        setTimeout(() => { store.suppressPublish = false }, 400)
        emit()
    }

    // ------------------------------------------------------------------
    // Local clipboard -> peers
    // ------------------------------------------------------------------

    function localClipSnapshot() {
        const clip = state.clip
        if (!Array.isArray(clip) || !clip.length)
            return { signature: '', kind: 'clear', items: [] }
        const kind = clip.__copy ? 'copy' : 'cut'
        const items = []
        for (const entry of clip) {
            if (!entry?.uri) continue
            items.push({
                path: entry.uri,
                name: entry.name || safeDecode(entry.uri).split('/').filter(Boolean).pop() || entry.uri,
                isFolder: Boolean(entry.isFolder) || entry.uri.endsWith('/'),
                size: Number(entry.s) || 0,
            })
        }
        return {
            signature: kind + ':' + items.map(item => (item.isFolder ? 'd' : 'f') + item.path).join('|'),
            kind,
            items,
        }
    }

    function watchLocalClipboard() {
        if (store.suppressPublish) return
        const data = store.data
        if (!data?.isAdmin || data.role !== 'master' || data.clipboardEnabled === false) return
        const remoteEntry = state.clip?.find(entry => isRemoteUri(entry?.uri))
        const remoteParsed = remoteEntry ? parseRemoteUri(remoteEntry.uri) : null
        if (remoteParsed && store.cancelledClipIds.get(remoteParsed.clipId) > Date.now()) {
            store.suppressPublish = true
            try { state.clip = [] } catch {}
            store.localClipSignature = ''
            store.remoteClipId = ''
            setTimeout(() => { store.suppressPublish = false }, 500)
            emit()
            return
        }
        if (currentClipIsRemote()) return
        if (!state.clip?.length && store.remoteClipId && !store.pasteInFlightClipId) {
            const clipId = store.remoteClipId
            store.remoteClipId = ''
            customRestCall('crossover_dismissClip', { clipId }).catch(() => {})
            return
        }
        const snapshot = localClipSnapshot()
        if (!snapshot.items.length) {
            if (!store.localClipSignature) return
        }
        else if (snapshot.signature === store.localClipSignature)
            return
        const signature = snapshot.signature || 'clear'
        const previousSignature = store.localClipSignature
        clearTimeout(store.publishTimer)
        store.publishTimer = setTimeout(() => {
            const current = localClipSnapshot()
            if ((current.signature || 'clear') !== signature) return
            store.localClipSignature = current.items.length ? current.signature : 'clear'
            store.publishChain = store.publishChain.catch(() => {}).then(async () => {
                try {
                    await customRestCall('crossover_publishClip', {
                        kind: current.kind,
                        items: current.items,
                    })
                    if (!current.items.length)
                        store.localClipSignature = ''
                }
                catch (error) {
                    store.localClipSignature = previousSignature
                }
            })
        }, 220)
    }

    // ------------------------------------------------------------------
    // Server entries in the root list
    // ------------------------------------------------------------------

    function goUrl(peer) {
        return (HFS.prefixUrl || '') + '/~/crossover/go/' + encodeURIComponent(peer.id) + '/'
    }

    onEvent('fileMenu', ({ entry, menu }) => {
        const data = store.data
        if (!data?.isAdmin || data.role !== 'master' || !entry) return
        const items = []
        if (mountPeerForUri(entry.uri)) {
            const nativeRename = Array.isArray(menu) ? menu.findIndex(item => item?.id === 'rename') : -1
            if (nativeRename >= 0) menu.splice(nativeRename, 1)
            const nativeComment = Array.isArray(menu) ? menu.findIndex(item => item?.id === 'comment') : -1
            if (nativeComment >= 0) menu.splice(nativeComment, 1)
            items.push({
                id: 'crossover-rename',
                icon: 'edit',
                label: 'Rename on server…',
                onClick() { renameMounted(entry) },
            })
            items.push({
                id: 'crossover-comment',
                icon: 'comment',
                label: 'Edit comment on server…',
                onClick() { openCommentMounted(entry) },
            })
        }
        return items
    })

    function openCommentMounted(entry) {
        dialogLib.newDialog({
            title: 'Comment on server',
            icon: 'comment',
            Content: () => h(CommentEditor, { entry }),
        })
    }

    function CommentEditor({ entry }) {
        const [value, setValue] = useState(entry.comment || '')
        const [busy, setBusy] = useState(false)
        async function save() {
            if (busy) return
            setBusy(true)
            try {
                const result = await customRestCall('crossover_commentMounted', { uri: entry.uri, comment: value })
                if (!result?.ok) throw new Error(result?.error || result?.reason || 'Remote comment failed')
                toast('Comment saved on remote server', 'success')
                try { dialogLib.closeDialog?.() } catch {}
                try { HFS.reloadList() } catch {}
            }
            catch (error) {
                toast(String(error?.message || error), 'error')
                setBusy(false)
            }
        }
        return h('div', { className: 'cxo-form' },
            h('h3', {}, entry.name || 'Remote item'),
            h('textarea', {
                value,
                rows: 6,
                style: { width: '100%', boxSizing: 'border-box' },
                onChange: event => setValue(event.target.value),
                placeholder: 'Comment stored by the remote HFS (descript.ion or file attributes)',
            }),
            h('div', { className: 'cxo-form-actions' },
                h('button', { type: 'button', className: 'cxo-btn', onClick: () => { try { dialogLib.closeDialog?.() } catch {} } }, 'Cancel'),
                h('button', { type: 'button', className: 'cxo-btn cxo-btn-primary', disabled: busy, onClick: save }, busy ? 'Saving…' : 'Save'),
            ),
        )
    }

    function renameMounted(entry) {
        const name = window.prompt('New name on the remote server', entry.name || '')
        if (!name || name === entry.name) return
        customRestCall('crossover_renameMounted', { uri: entry.uri, dest: name }).then(result => {
            if (!result?.ok) return toast(result?.error || 'Remote rename failed', 'error')
            toast('Renamed on remote server', 'success')
            try { HFS.reloadList() } catch {}
        }).catch(error => toast(String(error?.message || error), 'error'))
    }

    // The remote clipboard is injected into HFS.state.clip, so the native
    // clipboard bar and Ctrl+V keep working. Capture phase runs before
    // Clipboard-Sync/copy-files and takes over only when the entries are
    // CrossOver remote entries.
    document.addEventListener('hfs.paste', event => {
        const params = event.detail?.params
        const from = params?.from
        if (!params?.to || !Array.isArray(from) || !from.length) return
        const mounted = from.filter(entry => mountPeerForUri(entry?.uri))
        const targetMount = mountPeerForUri(params.to)
        if (mounted.length) {
            event.preventDefault()
            if (mounted.length !== from.length) {
                toast('Select only remote-mount items to copy them locally', 'warning')
                return
            }
            const paths = mounted.map(entry => entry.uri)
            const count = mounted.length
            const isCut = !state.clip?.__copy
            const kind = isCut ? 'cut' : 'copy'
            store.suppressPublish = true
            try { from.length = 0 } catch {}
            try { state.clip = [] } catch {}
            store.localClipSignature = ''
            emit()
            setTimeout(() => { store.suppressPublish = false }, 1200)
            const endpoint = targetMount ? 'crossover_moveMounted' : 'crossover_pullMounted'
            const attempt = extra => customRestCall(endpoint, { paths, to: params.to, kind, ...extra }).then(result => {
                if (result?.reason === 'conflict' && result.conflicts?.length) {
                    askConflict(result.conflicts, choice => attempt(choice))
                    return
                }
                if (!result?.ok)
                    toast(result?.error || 'Cross-server operation failed', 'error')
                else
                    toast((isCut ? 'Move' : 'Copy') + ' started: ' + count + ' item(s)', 'info')
                void refresh()
            }).catch(error => toast(String(error?.message || error), 'error'))
            attempt({})
            return
        }
        if (targetMount && !from.some(entry => isRemoteUri(entry?.uri))) {
            // Local items pasted into a peer mount must be pushed to the peer.
            // Writing them into the local mirror would make mount sync delete them.
            event.preventDefault()
            const local = from.filter(entry => entry?.uri && !isRemoteUri(entry.uri))
            if (local.length !== from.length) {
                toast('Cannot paste remote items into a peer mount; paste into a local folder first', 'warning')
                return
            }
            const kind = state.clip?.__copy ? 'copy' : 'cut'
            const remoteDir = remoteDirForMount(params.to, targetMount)
            store.suppressPublish = true
            try { from.length = 0 } catch {}
            try { state.clip = [] } catch {}
            store.localClipSignature = ''
            emit()
            setTimeout(() => { store.suppressPublish = false }, 1200)
            Promise.all(local.map(entry => customRestCall('crossover_push', {
                peerId: targetMount.id,
                uri: entry.uri,
                destPath: remoteDir,
                kind,
            }))).then(results => {
                const failed = results.find(result => !result?.ok)
                if (failed)
                    toast(failed.error || 'Cross-server transfer failed', 'error')
                else
                    toast((kind === 'cut' ? 'Move' : 'Copy') + ' started: ' + local.length + ' item(s)', 'info')
                void refresh()
            }).catch(error => toast(String(error?.message || error), 'error'))
            return
        }
        const remote = from.find(entry => isRemoteUri(entry?.uri))
        if (!remote) return
        const parsed = parseRemoteUri(remote.uri)
        if (!parsed) return
        event.preventDefault()
        const count = from.length
        store.suppressPublish = true
        store.suppressRemoteUntil = Date.now() + 1500
        store.pasteInFlightClipId = parsed.clipId
        try { from.length = 0 } catch {}
        try { state.clip = [] } catch {}
        store.localClipSignature = ''
        emit()
        setTimeout(() => { store.suppressPublish = false }, 1200)
        const attemptPaste = extra => customRestCall('crossover_pasteRemote', { to: params.to, clipId: parsed.clipId, ...extra }).then(result => {
            if (result?.reason === 'conflict' && result.conflicts?.length) {
                askConflict(result.conflicts, choice => attemptPaste(choice))
                return
            }
            if (!result?.ok) {
                store.pasteInFlightClipId = ''
                toast(result?.error || 'Cross-server paste failed', 'error')
                schedule(300)
            }
            else if (count > 1)
                toast('Cross-server transfer started: ' + count + ' item(s)', 'info')
        }).catch(error => {
            store.pasteInFlightClipId = ''
            toast(String(error?.message || error), 'error')
            schedule(300)
        })
        attemptPaste({})
    }, true)

    // ------------------------------------------------------------------
    // Actions
    // ------------------------------------------------------------------

    function openDialog(Content, title = 'CrossOver') {
        return dialogLib.newDialog({ title, icon: 'comment', className: 'cxo-dialog-wrap', Content })
    }

    function askConflict(conflicts, onChoose) {
        store.conflictPrompt = { conflicts, onChoose }
        emit()
    }

    function ConflictHeaderPrompt({ prompt }) {
        const [conflict, setConflict] = useState('overwrite')
        const [innerConflict, setInnerConflict] = useState('')
        const [acceptAll, setAcceptAll] = useState(true)
        const names = (prompt.conflicts || []).slice(0, 8).map(item => item.name || item).join(', ')
        const more = (prompt.conflicts || []).length > 8 ? ' +' + (prompt.conflicts.length - 8) + ' more' : ''
        const finish = choice => {
            const current = store.conflictPrompt
            store.conflictPrompt = null
            emit()
            if (choice && current?.onChoose) current.onChoose(choice)
        }
        return h('div', { className: 'sm-row sm-conflict-row', key: 'conflict-prompt' },
            h('span', { className: 'sm-name', title: names }, 'Destination exists: ' + names + more),
            h('span', { className: 'sm-options' }, [
                h('select', { className: 'sm-select', value: conflict, onChange: event => setConflict(event.target.value) }, [
                h('option', { value: 'overwrite' }, 'Overwrite'),
                h('option', { value: 'rename' }, 'Rename'),
                h('option', { value: 'skip' }, 'Skip'),
                ]),
                h('select', { className: 'sm-select sm-select-inner', value: innerConflict, onChange: event => setInnerConflict(event.target.value) }, [
                h('option', { value: '' }, 'Inner: Same'),
                h('option', { value: 'overwrite' }, 'Inner: Overwrite'),
                h('option', { value: 'rename' }, 'Inner: Rename'),
                h('option', { value: 'skip' }, 'Inner: Skip'),
                ]),
                h('label', { className: 'sm-all' },
                h('input', { type: 'checkbox', checked: acceptAll, onChange: event => setAcceptAll(event.target.checked) }),
                'Accept to all'),
                h('button', { type: 'button', className: 'sm-btn', onClick: () => finish(null) }, 'Cancel'),
                h('button', { type: 'button', className: 'sm-btn sm-stop', onClick: () => finish({ conflict, innerConflict, acceptAll }) }, 'Continue'),
            ]),
        )
    }
    function openSendDialog(entry, peerId) {
        openDialog(() => h(SendDialog, { entry, peerId }), 'Send to server')
    }

    async function pasteRemote(to) {
        if (!store.data?.remoteClip) return
        try {
            const result = await customRestCall('crossover_pasteRemote', { to })
            if (!result?.ok) return toast(result?.error || 'Could not start the transfer', 'error')
            toast('Cross-server paste started', 'success')
            void refresh()
        }
        catch (error) {
            toast(String(error?.message || error), 'error')
        }
    }

    async function dismissRemoteClip() {
        try { await customRestCall('crossover_dismissClip', {}) } catch {}
        if (store.data) store.data.remoteClip = null
        emit()
    }

    async function scanNow() {
        try {
            const result = await customRestCall('crossover_scan', {})
            if (result?.ok) toast('LAN scan finished: ' + (result.found || 0) + ' server(s) found', 'success')
            else toast(result?.error || 'Scan failed', 'warning')
            void refresh()
        }
        catch (error) { toast(String(error?.message || error), 'error') }
    }

    async function unpair(peer) {
        try {
            const result = await customRestCall('crossover_unpairManual', { peerId: peer.id })
            if (result?.ok) toast('Unpaired ' + peer.name, 'success')
            else toast(result?.error || 'Could not unpair', 'warning')
            void refresh()
        }
        catch (error) { toast(String(error?.message || error), 'error') }
    }

    async function pairManual(url, username, password) {
        const result = await customRestCall('crossover_pairManual', { url, username, password })
        if (!result?.ok) throw new Error(result?.error || 'Pairing failed')
        return result.peer
    }

    async function jobAction(job, action) {
        try {
            await customRestCall('crossover_jobAction', { id: job.id, action })
            void refresh()
        }
        catch (error) { toast(String(error?.message || error), 'error') }
    }

    // ------------------------------------------------------------------
    // Components
    // ------------------------------------------------------------------

    function RoleBadge({ role }) {
        return h('span', { className: 'cxo-badge ' + (role === 'slave' ? 'cxo-badge-slave' : 'cxo-badge-master') },
            role === 'slave' ? 'Slave' : 'Master')
    }

    function integrationText(data) {
        const active = []
        if (data.integrations?.clipboardSync) active.push('Clipboard-Sync')
        if (data.integrations?.safeMove) active.push('SafeMove')
        else if (data.integrations?.fastMove) active.push('FastMove')
        if (data.integrations?.copyFiles) active.push('copy-files')
        return active.length ? [' · integrations: ' + active.join(', ')] : []
    }

    function OnlineDot({ online }) {
        return h('span', { className: 'cxo-dot ' + (online ? 'cxo-online' : 'cxo-offline'), title: online ? 'Online' : 'Offline' })
    }

    function CrossOverDialog() {
        const current = useCrossOver()
        const data = current.data
        const [tab, setTab] = useState('servers')
        const [showAdd, setShowAdd] = useState(false)
        const [pairing, setPairing] = useState(null)

        useEffect(() => {
            if (!data) void refresh()
        }, [data])

        if (!data) {
            return h('div', { className: 'cxo-dialog cxo-loading' },
                current.error ? h('p', { className: 'cxo-error' }, current.error) : 'Loading…')
        }

        const isMaster = data.role === 'master'
        const jobs = data.jobs || []
        const active = jobs.filter(job => ['queued', 'running', 'verifying', 'paused'].includes(job.status))
        const peers = data.peers || []

        return h('div', { className: 'cxo-dialog' },
            h('div', { className: 'cxo-head' },
                h('div', {},
                    h('div', { className: 'cxo-title' }, data.server.name, ' ', h(RoleBadge, { role: data.role })),
                    h('div', { className: 'cxo-muted' },
                        data.server.baseUrl,
                        ' · id ' + shortId(data.server.id),
                        ' · account ' + data.server.serviceAccount,
                        ...integrationText(data),
                    ),
                ),
                h('div', { className: 'cxo-head-actions' },
                    h('button', { className: 'cxo-btn', onClick: scanNow, disabled: !isMaster }, 'Scan LAN now'),
                    h('button', { className: 'cxo-btn', onClick: () => { void refresh() } }, 'Refresh'),
                ),
            ),
            h('div', { className: 'cxo-tabs' },
                tabButton('servers', 'Servers (' + peers.length + ')'),
                tabButton('transfers', 'Transfers' + (active.length ? ' (' + active.length + ')' : '')),
                tabButton('clipboard', 'Clipboard'),
            ),
            h('div', { className: 'cxo-body' },
                tab === 'servers' && h(ServersTab, {
                    data, peers, isMaster,
                    onAdd: () => setShowAdd(value => !value),
                    onPair: peer => setPairing(peer),
                    onUnpair: unpair,
                    onSend: entry => openSendDialog(entry),
                }),
                tab === 'transfers' && h(TransfersTab, { jobs, onAction: jobAction }),
                tab === 'clipboard' && h(ClipboardTab, { data, onPaste: () => pasteRemote(state.uri || '/'), onDismiss: dismissRemoteClip }),
            ),
            showAdd && isMaster && h(AddServerForm, {
                onCancel: () => setShowAdd(false),
                onDone: () => { setShowAdd(false); void refresh() },
            }),
            pairing && h(PairForm, {
                peer: pairing,
                onCancel: () => setPairing(null),
                onDone: () => { setPairing(null); void refresh() },
            }),
        )

        function tabButton(id, label) {
            return h('button', {
                className: 'cxo-tab' + (tab === id ? ' cxo-tab-active' : ''),
                onClick: () => setTab(id),
            }, label)
        }
    }

    function ServersTab({ data, peers, isMaster, onAdd, onPair, onUnpair, onSend }) {
        if (!isMaster)
            return h('div', { className: 'cxo-notice' },
                h('strong', {}, 'This server is configured as a slave.'),
                h('p', {}, 'Slave servers never list or open other servers. A master can still pair with this server and send files to it.'),
            )
        return h('div', {},
            h('div', { className: 'cxo-toolbar' },
                h('button', { className: 'cxo-btn cxo-btn-primary', onClick: onAdd }, 'Add server by address'),
                h('span', { className: 'cxo-muted' },
                    data.discovery?.scanEnabled ? 'LAN scan enabled' : 'LAN scan disabled',
                    data.discovery?.lastScanAt ? ' · last scan ' + fmtTime(data.discovery.lastScanAt) : '',
                    data.discovery?.scanning ? ' · scanning…' : '',
                    data.discovery?.error ? ' · ' + data.discovery.error : '',
                ),
            ),
            !peers.length && h('p', { className: 'cxo-empty' }, 'No peer servers yet. Set the same cluster key on both servers, or add a server by address.'),
            peers.length > 0 && h('table', { className: 'cxo-table' },
                h('thead', {}, h('tr', {},
                    h('th', {}, 'Server'),
                    h('th', {}, 'Role'),
                    h('th', {}, 'Address'),
                    h('th', {}, 'Status'),
                    h('th', {}, 'Actions'),
                )),
                h('tbody', {}, peers.map(peer => h('tr', { key: peer.id },
                    h('td', {},
                        h('div', { className: 'cxo-peer-name' }, peer.name),
                        h('div', { className: 'cxo-muted' }, 'id ' + shortId(peer.id) + (peer.source === 'gossip' ? ' · via peer' : peer.source === 'manual' ? ' · manual' : ' · LAN')),
                    ),
                    h('td', {}, h(RoleBadge, { role: peer.role })),
                    h('td', { className: 'cxo-mono' }, peer.baseUrl || (peer.host ? peer.host + ':' + peer.port : '—')),
                    h('td', {},
                        h('div', { className: 'cxo-status' }, h(OnlineDot, { online: peer.online }), peer.online ? 'Online' : 'Offline'),
                        h('div', { className: 'cxo-muted' }, peer.paired ? (peer.authType === 'cluster' ? 'Paired · cluster key' : 'Paired · account') : 'Discovered · not paired'),
                    ),
                    h('td', { className: 'cxo-actions' },
                        peer.paired && canShowPeer(peer) && h('button', {
                            className: 'cxo-btn cxo-btn-small',
                            onClick: () => window.open(goUrl(peer), '_blank', 'noopener'),
                        }, 'Open'),
                        !peer.paired && h('button', {
                            className: 'cxo-btn cxo-btn-small cxo-btn-primary',
                            onClick: () => onPair(peer),
                        }, 'Pair'),
                        peer.paired && h('button', {
                            className: 'cxo-btn cxo-btn-small cxo-btn-danger',
                            onClick: () => {
                                if (window.confirm('Unpair ' + peer.name + '?'))
                                    onUnpair(peer)
                            },
                        }, 'Unpair'),
                    ),
                ))),
            ),
        )
    }

    function TransfersTab({ jobs, onAction }) {
        if (!jobs.length)
            return h('p', { className: 'cxo-empty' }, 'No transfers yet. Copy a file on one server and paste it on another, or use “Send to server…” in a file menu.')
        return h('table', { className: 'cxo-table' },
            h('thead', {}, h('tr', {},
                h('th', {}, 'Transfer'),
                h('th', {}, 'Peer'),
                h('th', {}, 'Status'),
                h('th', {}, 'Progress'),
                h('th', {}, 'Actions'),
            )),
            h('tbody', {}, jobs.map(job => {
                const percent = job.bytes ? Math.min(100, Math.round(job.bytesDone / job.bytes * 100)) : (job.status === 'done' ? 100 : 0)
                return h('tr', { key: job.id },
                    h('td', {},
                        h('div', { className: 'cxo-peer-name' }, (job.direction === 'push' ? 'Send' : 'Receive') + ' · ' + (job.kind === 'cut' ? 'Move' : 'Copy')),
                        h('div', { className: 'cxo-muted' }, job.current || job.id),
                    ),
                    h('td', {}, job.peerName || shortId(job.peerId)),
                    h('td', {},
                        h('span', { className: 'cxo-status-text cxo-status-' + job.status }, job.status),
                        job.error && h('div', { className: 'cxo-error-small' }, job.error),
                    ),
                    h('td', { className: 'cxo-progress-cell' },
                        h('div', { className: 'cxo-progress' }, h('div', { className: 'cxo-progress-bar', style: { width: percent + '%' } })),
                        h('div', { className: 'cxo-muted' },
                            percent + '% · ' + fmtBytes(job.bytesDone) + ' / ' + fmtBytes(job.bytes)
                            + (job.speed ? ' · ' + fmtSpeed(job.speed) : '')
                            + (job.files ? ' · ' + job.filesDone + '/' + job.files + ' files' : ''),
                        ),
                    ),
                    h('td', { className: 'cxo-actions' },
                        job.status === 'running' && h('button', { className: 'cxo-btn cxo-btn-small', onClick: () => onAction(job, 'pause') }, 'Pause'),
                        job.status === 'paused' && h('button', { className: 'cxo-btn cxo-btn-small', onClick: () => onAction(job, 'resume') }, 'Resume'),
                        ['queued', 'running', 'paused'].includes(job.status) && h('button', { className: 'cxo-btn cxo-btn-small cxo-btn-danger', onClick: () => onAction(job, 'abort') }, 'Abort'),
                        ['done', 'failed', 'aborted', 'interrupted'].includes(job.status) && h('button', { className: 'cxo-btn cxo-btn-small', onClick: () => onAction(job, 'remove') }, 'Remove'),
                    ),
                )
            })),
        )
    }

    function ClipboardTab({ data, onPaste, onDismiss }) {
        const clip = data.remoteClip
        if (data.role === 'slave')
            return h('p', { className: 'cxo-empty' }, 'Slave servers do not show remote clipboards. A master can send files to this server from its file menu.')
        if (!clip)
            return h('div', {},
                h('p', { className: 'cxo-empty' }, 'No remote clipboard. Copy files on a paired master server; the clipboard appears here.'),
                h('p', { className: 'cxo-muted' }, 'Local cut/copy clipboards are mirrored to paired servers automatically while this page is open.'),
            )
        return h('div', { className: 'cxo-clipboard' },
            h('div', { className: 'cxo-clipboard-head' },
                h('div', {},
                    h('strong', {}, (clip.kind === 'cut' ? 'Cut' : 'Copy') + ' clipboard from ' + (clip.fromName || shortId(clip.from))),
                    h('div', { className: 'cxo-muted' }, clip.items.length + ' item(s) · ' + fmtTime(clip.at)),
                ),
                h('div', { className: 'cxo-actions' },
                    h('button', { className: 'cxo-btn cxo-btn-primary', onClick: onPaste, disabled: !data.isAdmin }, 'Paste here'),
                    h('button', { className: 'cxo-btn', onClick: onDismiss }, 'Dismiss'),
                ),
            ),
            h('ul', { className: 'cxo-list' }, clip.items.map((item, index) => h('li', { key: index },
                (item.isFolder ? '📁 ' : '📄 ') + item.name,
                item.size ? h('span', { className: 'cxo-muted' }, ' · ' + fmtBytes(item.size)) : null,
            ))),
        )
    }

    function AddServerForm({ onCancel, onDone }) {
        const [url, setUrl] = useState('')
        const [username, setUsername] = useState('')
        const [password, setPassword] = useState('')
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState('')

        async function submit(event) {
            event.preventDefault()
            setBusy(true)
            setError('')
            try {
                await pairManual(url, username, password)
                toast('Server paired', 'success')
                onDone()
            }
            catch (err) { setError(String(err?.message || err)) }
            finally { setBusy(false) }
        }

        return h('form', { className: 'cxo-form', onSubmit: submit },
            h('h3', {}, 'Add server by address'),
            h('label', {}, 'URL', h('input', { value: url, onChange: event => setUrl(event.target.value), placeholder: 'http://192.168.1.224:8080' })),
            h('label', {}, 'Administrator username on that server', h('input', { value: username, onChange: event => setUsername(event.target.value), autoComplete: 'username' })),
            h('label', {}, 'Password', h('input', { type: 'password', value: password, onChange: event => setPassword(event.target.value), autoComplete: 'current-password' })),
            error && h('div', { className: 'cxo-error' }, error),
            h('div', { className: 'cxo-form-actions' },
                h('button', { type: 'button', className: 'cxo-btn', onClick: onCancel }, 'Cancel'),
                h('button', { type: 'submit', className: 'cxo-btn cxo-btn-primary', disabled: busy }, busy ? 'Pairing…' : 'Pair'),
            ),
        )
    }

    function PairForm({ peer, onCancel, onDone }) {
        const [username, setUsername] = useState('')
        const [password, setPassword] = useState('')
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState('')

        async function submit(event) {
            event.preventDefault()
            setBusy(true)
            setError('')
            try {
                await pairManual(peer.baseUrl, username, password)
                toast('Paired with ' + peer.name, 'success')
                onDone()
            }
            catch (err) { setError(String(err?.message || err)) }
            finally { setBusy(false) }
        }

        return h('form', { className: 'cxo-form', onSubmit: submit },
            h('h3', {}, 'Pair ' + peer.name),
            h('p', { className: 'cxo-muted' }, peer.baseUrl || 'No address discovered'),
            h('label', {}, 'Administrator username on ' + peer.name, h('input', { value: username, onChange: event => setUsername(event.target.value), autoComplete: 'username' })),
            h('label', {}, 'Password', h('input', { type: 'password', value: password, onChange: event => setPassword(event.target.value), autoComplete: 'current-password' })),
            h('p', { className: 'cxo-muted' }, 'Credentials are used once to establish trust. Cross-server logins afterwards map accounts by username.'),
            error && h('div', { className: 'cxo-error' }, error),
            h('div', { className: 'cxo-form-actions' },
                h('button', { type: 'button', className: 'cxo-btn', onClick: onCancel }, 'Cancel'),
                h('button', { type: 'submit', className: 'cxo-btn cxo-btn-primary', disabled: busy }, busy ? 'Pairing…' : 'Pair'),
            ),
        )
    }

    function SendDialog({ entry, peerId }) {
        const current = useCrossOver()
        const data = current.data
        const peers = (data?.peers || []).filter(peer => peer.paired && canShowPeer(peer))
        const [target, setTarget] = useState(peerId || peers[0]?.id || '')
        const [destPath, setDestPath] = useState('/')
        const [kind, setKind] = useState('copy')
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState('')

        if (!data)
            return h('p', {}, 'Loading…')
        if (!peers.length)
            return h('div', { className: 'cxo-dialog' }, h('p', { className: 'cxo-empty' }, 'No paired servers. Pair a server first in the CrossOver panel.'))

        async function submit(event) {
            event.preventDefault()
            setBusy(true)
            setError('')
            try {
                const result = await customRestCall('crossover_push', {
                    peerId: target,
                    uri: entry.uri,
                    destPath,
                    kind,
                })
                if (!result?.ok) throw new Error(result?.error || 'Could not start the transfer')
                toast((kind === 'cut' ? 'Move' : 'Copy') + ' started', 'success')
                void refresh()
                close()
            }
            catch (err) { setError(String(err?.message || err)) }
            finally { setBusy(false) }
        }

        function close() {
            try { dialogLib.closeDialog?.() } catch {}
        }

        return h('form', { className: 'cxo-form', onSubmit: submit },
            h('h3', {}, (kind === 'cut' ? 'Move ' : 'Copy ') + (entry.name || entry.uri) + ' to a server'),
            h('label', {}, 'Destination server',
                h('select', { value: target, onChange: event => setTarget(event.target.value) },
                    peers.map(peer => h('option', { value: peer.id, key: peer.id }, peer.name + ' (' + (peer.role === 'slave' ? 'slave' : 'master') + ')')),
                ),
            ),
            h('label', {}, 'Destination folder on that server', h('input', { value: destPath, onChange: event => setDestPath(event.target.value), placeholder: '/' })),
            h('label', {}, 'Action',
                h('select', { value: kind, onChange: event => setKind(event.target.value) },
                    h('option', { value: 'copy' }, 'Copy (keep source)'),
                    h('option', { value: 'cut' }, 'Move (delete source after verification)'),
                ),
            ),
            h('p', { className: 'cxo-muted' }, 'The destination pulls a staged file, both sides verify it, and the source is deleted only after the destination is committed.'),
            error && h('div', { className: 'cxo-error' }, error),
            h('div', { className: 'cxo-form-actions' },
                h('button', { type: 'button', className: 'cxo-btn', onClick: close }, 'Cancel'),
                h('button', { type: 'submit', className: 'cxo-btn cxo-btn-primary', disabled: busy || !target }, busy ? 'Starting…' : 'Start transfer'),
            ),
        )
    }

    // ------------------------------------------------------------------
    // Header progress, matching SafeMove's embedded panel
    // ------------------------------------------------------------------

    function jobStatusLabel(job) {
        if (job.status === 'finalizing') return 'SafeMove'
        if (job.status === 'queued') return 'Queued'
        if (job.status === 'running') return job.direction === 'push' ? 'Sending' : 'Receiving'
        if (job.status === 'paused') return 'Paused'
        if (job.status === 'done') return 'Done'
        if (job.status === 'failed') return 'Failed'
        if (job.status === 'aborted') return 'Aborted'
        return job.status || ''
    }

    function HeaderProgress() {
        const storeData = useCrossOver()
        const [now, setNow] = useState(Date.now())
        const [acceptAll, setAcceptAll] = useState(false)
        useEffect(() => {
            const timer = setInterval(() => setNow(Date.now()), 1000)
            return () => clearInterval(timer)
        }, [])
        const jobs = storeData.data?.jobs || []
        const visible = jobs.filter(job => {
            if (['queued', 'running', 'finalizing', 'paused'].includes(job.status))
                return true
            if (job.status === 'done' && job.endedAt && now - job.endedAt < 3500)
                return true
            return job.status === 'failed' && job.endedAt && now - job.endedAt < 60_000
        })
        const prompt = storeData.conflictPrompt
        if (!visible.length && !prompt) return null

        return h('div', { className: 'sm-panel cxo-header-panel', id: 'crossover-transfer-panel' }, [
            prompt ? h(ConflictHeaderPrompt, { key: 'conflict-prompt', prompt }) : null,
            ...visible.map(job => {
            const pct = job.bytes ? Math.min(100, Math.round((job.bytesDone || 0) / job.bytes * 100)) : (job.status === 'done' ? 100 : 0)
            const active = ['queued', 'running', 'finalizing', 'paused'].includes(job.status)
            return h('div', { className: 'sm-row sm-' + job.status, key: job.id, title: (job.current || '') + ' | ' + (job.peerName || '') },
                h('span', { className: 'sm-name' }, job.current || (job.direction === 'push' ? 'Send to ' : 'Receive from ') + (job.peerName || 'server')),
                h('span', { className: 'sm-label' },
                    jobStatusLabel(job),
                    job.finalizer ? ' · ' + job.finalizer : '',
                    job.error ? h('span', { className: 'sm-error' }, ' - ' + job.error) : null,
                ),
                h('span', { className: 'sm-bar' }, h('span', { className: 'sm-fill', style: { width: pct + '%' } })),
                h('span', { className: 'sm-pct' }, pct + '%'),
                h('span', { className: 'sm-speed' }, fmtSpeed(job.speed)),
                h('span', { className: 'sm-options' }, [
                active && !job.mirror ? h('select', {
                    className: 'sm-select',
                    title: 'When destination exists',
                    value: job.conflict || storeData.data?.config?.conflict || 'overwrite',
                    onChange: event => {
                        const value = event.target.value
                        void customRestCall('crossover_jobAction', {
                            id: job.id,
                            action: 'conflict',
                            conflict: value,
                            acceptAll,
                        }).then(() => refresh())
                    },
                }, [
                    h('option', { value: 'overwrite', key: 'overwrite' }, 'Overwrite'),
                    h('option', { value: 'rename', key: 'rename' }, 'Rename'),
                    h('option', { value: 'skip', key: 'skip' }, 'Skip'),
                ]) : null,
                active && !job.mirror ? h('select', {
                    className: 'sm-select sm-select-inner',
                    title: 'Conflicting existing files inside folders',
                    value: job.innerConflict || '',
                    onChange: event => {
                        void customRestCall('crossover_jobAction', {
                            id: job.id,
                            action: 'conflict',
                            conflict: job.conflict || storeData.data?.config?.conflict || 'overwrite',
                            innerConflict: event.target.value,
                            acceptAll,
                        }).then(() => refresh())
                    },
                }, [
                    h('option', { value: '', key: 'same' }, 'Inner: Same'),
                    h('option', { value: 'overwrite', key: 'inner-overwrite' }, 'Inner: Overwrite'),
                    h('option', { value: 'rename', key: 'inner-rename' }, 'Inner: Rename'),
                    h('option', { value: 'skip', key: 'inner-skip' }, 'Inner: Skip'),
                ]) : null,
                active && !job.mirror ? h('label', { className: 'sm-all', title: 'Apply this conflict choice to all active jobs' },
                    h('input', {
                        type: 'checkbox',
                        checked: acceptAll,
                        onChange: event => {
                            const checked = event.target.checked
                            setAcceptAll(checked)
                            if (checked) {
                                void customRestCall('crossover_jobAction', {
                                    id: job.id,
                                    action: 'conflict',
                                    conflict: job.conflict || storeData.data?.config?.conflict || 'overwrite',
                                    innerConflict: job.innerConflict || '',
                                    acceptAll: true,
                                }).then(() => refresh())
                            }
                        },
                    }),
                    'Accept to all',
                ) : null,
                active ? h('button', {
                    type: 'button',
                    className: 'sm-btn sm-stop',
                    onClick: () => {
                        void customRestCall('crossover_jobAction', { id: job.id, action: 'abort' }).then(() => refresh())
                    },
                }, 'Abort') : null,
                !active && job.status === 'failed' ? h('button', {
                    type: 'button',
                    className: 'sm-btn',
                    onClick: () => {
                        void customRestCall('crossover_jobAction', { id: job.id, action: 'retry' }).then(() => refresh())
                    },
                }, 'Retry') : null,
                !active && job.status === 'failed' ? h('button', {
                    type: 'button',
                    className: 'sm-btn sm-stop',
                    onClick: () => {
                        void customRestCall('crossover_jobAction', { id: job.id, action: 'remove' }).then(() => refresh())
                    },
                }, 'Abort') : null,
                ]),
            )
        })])
    }

    HFS.onEvent('afterFolderStats', () => h(HeaderProgress))

    // Start polling and clipboard watching.
    watchLocalClipboard()
    setInterval(watchLocalClipboard, 700)
    try { HFS.watchState('clip', watchLocalClipboard, true) } catch {}
    void refresh()
}

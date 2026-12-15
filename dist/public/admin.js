/* CrossOver admin extension
 *
 * Injected by plugin.js into the HFS admin HTML shell. It adds a
 * "CROSSOVER" tab to Admin -> Plugins -> Installed and renders the full
 * management UI there. The public frontend no longer contains a CrossOver
 * menu button or management dialog.
 */
(function () {
    'use strict'

    if (!location.pathname.includes('/~/admin')) return

    const PLUGIN_ID = 'CrossOver'
    const TAB_ATTR = 'data-crossover-tab'
    const PANEL_ATTR = 'data-crossover-panel'
    const API_BASE = (function () {
        const i = location.pathname.indexOf('/~/admin')
        return (i >= 0 ? location.pathname.slice(0, i) : '') + '/~/api/'
    })()
    const PAGE_PREFIX = (function () {
        const i = location.pathname.indexOf('/~/admin')
        return i >= 0 ? location.pathname.slice(0, i) : ''
    })()

    const state = {
        data: null,
        error: '',
        loading: false,
        active: false,
        view: 'servers',
        form: null,
        settings: null,
        settingsRevision: 0,
        identityBusy: false,
        identityMessage: '',
        identityError: '',
        panel: null,
        tab: null,
        tabsRoot: null,
        root: null,
        paneDisplays: new Map(),
        timer: 0,
        ensureTimer: 0,
        observer: null,
    }

    const $ = (selector, root) => (root || document).querySelector(selector)
    const $$ = (selector, root) => [...(root || document).querySelectorAll(selector)]

    function esc(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch]))
    }

    function fmtBytes(value) {
        const n = Number(value) || 0
        if (n < 1024) return n + ' B'
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
        if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
        return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }
    function fmtSpeed(value) {
        const n = Number(value) || 0
        return n > 0 ? fmtBytes(n) + '/s' : ''
    }
    function fmtTime(value) {
        if (!value) return ''
        try { return new Date(value).toLocaleString() } catch { return '' }
    }
    function shortId(value) {
        return String(value || '').slice(0, 8)
    }
    function toast(message, type = 'info') {
        try {
            if (window.HFS?.toast) return window.HFS.toast(message, type)
        }
        catch {}
        const el = document.createElement('div')
        el.className = 'cxo-admin-toast cxo-admin-toast-' + type
        el.textContent = message
        document.body.appendChild(el)
        setTimeout(() => el.remove(), 3500)
    }

    async function rest(name, body, method = 'POST') {
        const response = await fetch(API_BASE + name, {
            method,
            credentials: 'same-origin',
            headers: {
                'x-hfs-anti-csrf': '1',
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
        const text = await response.text()
        let json
        try { json = JSON.parse(text) } catch { json = null }
        if (!json)
            throw new Error('HTTP ' + response.status + ': ' + text.slice(0, 160))
        return json
    }

    async function refresh() {
        if (state.loading) return
        state.loading = true
        try {
            const data = await rest('_get_crossover_state', undefined, 'GET')
            if (!data?.ok) {
                state.error = data?.error || data?.reason || 'CrossOver is not available'
                state.data = null
            }
            else {
                state.error = ''
                state.data = data
            }
        }
        catch (error) {
            state.error = String(error?.message || error)
        }
        finally {
            state.loading = false
            render()
        }
    }

    function startPolling() {
        stopPolling()
        if (state.active)
            state.timer = setInterval(() => {
                if (!state.form && state.view !== 'settings') refresh()
            }, 3000)
    }
    function stopPolling() {
        clearInterval(state.timer)
        state.timer = 0
    }

    // ------------------------------------------------------------------
    // Admin tab integration
    // ------------------------------------------------------------------

    function findTablist() {
        const lists = $$('[role="tablist"]')
        return lists.find(list => {
            const texts = $$('[role="tab"]', list).map(tab => tab.textContent.trim())
            return texts.includes('Installed') && texts.includes('Get more') && texts.includes('Check updates')
        }) || (location.hash.includes('/plugins/') ? lists[0] || null : null)
    }

    function ensureTab() {
        const list = findTablist()
        if (!list) return
        const tabsRoot = list.closest('.MuiTabs-root')
        const root = tabsRoot && tabsRoot.parentElement
        if (!tabsRoot || !root) return
        state.tabsRoot = tabsRoot
        state.root = root
        let tab = list.querySelector('[' + TAB_ATTR + ']')
        if (!tab) {
            const native = list.querySelector('[role="tab"]')
            if (!native) return
            tab = native.cloneNode(true)
            tab.dataset.crossoverTab = '1'
            tab.classList.add('cxo-admin-tab')
            tab.classList.remove('Mui-selected')
            tab.removeAttribute('id')
            tab.removeAttribute('aria-controls')
            tab.setAttribute('aria-selected', 'false')
            tab.setAttribute('aria-label', 'CrossOver')
            tab.tabIndex = -1
            tab.textContent = 'CROSSOVER'
            tab.style.order = '101'
            tab.addEventListener('click', event => {
                event.preventDefault()
                event.stopPropagation()
                activateTab()
            })
            const indicator = $('.MuiTabs-indicator', list)
            try {
                if (indicator && indicator.parentElement === list)
                    list.insertBefore(tab, indicator)
                else
                    list.appendChild(tab)
            }
            catch { try { list.appendChild(tab) } catch {} }
            if (!list.dataset.crossoverBound) {
                list.dataset.crossoverBound = '1'
                list.addEventListener('click', event => {
                    const target = event.target.closest && event.target.closest('[role="tab"]')
                    if (target && !target.hasAttribute(TAB_ATTR) && state.active)
                        deactivateTab()
                }, true)
            }
        }
        state.tab = tab
        ensurePanel()
        if (state.active && state.panel) {
            for (const other of $$('[role="tab"]', list)) {
                const mine = other.hasAttribute(TAB_ATTR)
                other.classList.toggle('Mui-selected', mine)
                other.setAttribute('aria-selected', mine ? 'true' : 'false')
                other.tabIndex = mine ? 0 : -1
            }
            state.panel.style.display = 'block'
            hideNativePane()
            setIndicator()
        }
    }

    function ensurePanel() {
        const root = state.root
        const tabsRoot = state.tabsRoot
        if (!root || !tabsRoot) return
        if (state.panel && state.panel.isConnected && state.panel.parentElement === root) {
            if (!state.active) state.panel.style.display = 'none'
            return
        }
        const panel = document.createElement('div')
        panel.className = 'cxo-admin-panel'
        panel.setAttribute(PANEL_ATTR, '1')
        panel.style.display = 'none'
        panel.innerHTML = `
            <div class="cxo-admin-head">
                <div class="cxo-admin-title-block">
                    <div class="cxo-admin-title">CrossOver <span class="cxo-admin-role" data-cxo-role></span></div>
                    <div class="cxo-admin-sub" data-cxo-sub>Loading…</div>
                </div>
                <div class="cxo-admin-head-actions">
                    <button type="button" class="cxo-admin-btn" data-cxo-act="scan">Scan LAN now</button>
                    <button type="button" class="cxo-admin-btn" data-cxo-act="refresh">Refresh</button>
                </div>
            </div>
            <div class="cxo-admin-nav">
                <button type="button" class="cxo-admin-navbtn is-active" data-cxo-view="servers">Servers</button>
                <button type="button" class="cxo-admin-navbtn" data-cxo-view="settings">Settings</button>
            </div>
            <div class="cxo-admin-body" data-cxo-body></div>
        `
        panel.addEventListener('click', onPanelClick)
        panel.addEventListener('input', onPanelInput)
        panel.addEventListener('change', onPanelInput)
        if (tabsRoot.nextSibling)
            root.insertBefore(panel, tabsRoot.nextSibling)
        else
            root.appendChild(panel)
        state.panel = panel
        state.paneDisplays.clear()
        if (state.active) {
            panel.style.display = 'block'
            hideNativePane()
        }
        render()
    }

    function activateTab() {
        ensureTab()
        const list = findTablist()
        if (!list) return
        state.active = true
        for (const tab of $$('[role="tab"]', list)) {
            const mine = tab.hasAttribute(TAB_ATTR)
            tab.classList.toggle('Mui-selected', mine)
            tab.setAttribute('aria-selected', mine ? 'true' : 'false')
            tab.tabIndex = mine ? 0 : -1
        }
        if (state.panel) {
            state.panel.style.display = 'block'
            hideNativePane()
        }
        setIndicator()
        render()
        refresh()
        startPolling()
        requestAnimationFrame(() => {
            try { state.tabsRoot?.scrollIntoView({ block: 'start', inline: 'nearest' }) } catch {}
        })
    }

    function deactivateTab() {
        state.active = false
        stopPolling()
        if (state.tab) {
            state.tab.classList.remove('Mui-selected')
            state.tab.setAttribute('aria-selected', 'false')
            state.tab.tabIndex = -1
        }
        if (state.panel) state.panel.style.display = 'none'
        restoreNativePane()
        setIndicator()
    }

    function setIndicator() {
        if (!state.tabsRoot) return
        const indicator = $('.MuiTabs-indicator', state.tabsRoot)
        if (!indicator) return
        let target = state.active && state.tab ? state.tab : null
        if (!target) {
            const list = $('[role="tablist"]', state.tabsRoot)
            target = list && $$('[role="tab"]', list).find(tab => !tab.hasAttribute(TAB_ATTR) && tab.getAttribute('aria-selected') === 'true')
        }
        if (!target) return
        indicator.style.left = target.offsetLeft + 'px'
        indicator.style.width = target.offsetWidth + 'px'
    }

    function hideNativePane() {
        if (!state.root || !state.tabsRoot) return
        for (const child of [...state.root.children]) {
            if (child === state.tabsRoot || child === state.panel) continue
            if (!(state.tabsRoot.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING)) continue
            if (!state.paneDisplays.has(child))
                state.paneDisplays.set(child, child.style.display)
            child.style.display = 'none'
        }
    }

    function restoreNativePane() {
        if (!state.root) return
        for (const [child, display] of state.paneDisplays) {
            if (child.isConnected) child.style.display = display || ''
        }
        state.paneDisplays.clear()
    }

    // ------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------

    function render() {
        const panel = state.panel
        if (!panel) return
        const data = state.data
        const roleEl = $('[data-cxo-role]', panel)
        const subEl = $('[data-cxo-sub]', panel)
        if (roleEl) roleEl.textContent = data?.role ? (data.role === 'slave' ? 'SLAVE' : 'MASTER') : ''
        if (roleEl) roleEl.className = 'cxo-admin-role ' + (data?.role === 'slave' ? 'is-slave' : 'is-master')
        if (subEl) {
            if (state.error) subEl.textContent = state.error
            else if (!data) subEl.textContent = 'Loading…'
            else {
                const integrations = []
                if (data.integrations?.clipboardSync) integrations.push('Clipboard-Sync')
                if (data.integrations?.safeMove) integrations.push('SafeMove')
                else if (data.integrations?.fastMove) integrations.push('FastMove')
                if (data.integrations?.copyFiles) integrations.push('copy-files')
                subEl.textContent = [
                    data.server?.name,
                    data.server?.baseUrl,
                    'id ' + shortId(data.server?.id),
                    'service ' + (data.server?.serviceAccount || '—'),
                    integrations.length ? 'integrations: ' + integrations.join(', ') : '',
                ].filter(Boolean).join(' · ')
            }
        }
        for (const button of $$('[data-cxo-view]', panel)) {
            const view = button.getAttribute('data-cxo-view')
            const active = view === state.view
            button.classList.toggle('is-active', active)
            if (data) {
                if (view === 'servers') button.textContent = 'Servers (' + (data.peers?.length || 0) + ')'
                else if (view === 'settings') button.textContent = 'Settings'
            }
        }
        const body = $('[data-cxo-body]', panel)
        if (!body) return
        if (state.error && !data) {
            body.innerHTML = `<div class="cxo-admin-error">${esc(state.error)}</div>`
            return
        }
        if (!data) {
            body.innerHTML = '<div class="cxo-admin-empty">Loading…</div>'
            return
        }
        if (state.form) {
            if (!body.querySelector('[data-cxo-form]'))
                body.innerHTML = renderForm(data)
            return
        }
        if (state.view === 'settings') {
            const existing = body.querySelector('[data-cxo-settings]')
            if (!existing || existing.getAttribute('data-revision') !== String(state.settingsRevision))
                body.innerHTML = renderSettings(data)
            return
        }
        body.innerHTML = renderServers(data)
    }

    function roleBadge(peer) {
        return `<span class="cxo-admin-badge ${peer.role === 'slave' ? 'is-slave' : 'is-master'}">${peer.role === 'slave' ? 'Slave' : 'Master'}</span>`
    }

    function renderIdentitySection(data) {
        return `<section class="cxo-admin-settings-group">
            <h4>Server identity</h4>
            <div class="cxo-admin-notice">
                <strong>Server ID</strong>
                <div style="margin-top:4px;font-family:monospace;word-break:break-all;">${esc(data?.server?.id || '')}</div>
            </div>
            <p class="cxo-admin-muted">Regenerating creates and applies a new server ID immediately. It is independent of Settings and does <strong>not</strong> require Save settings. Existing peer pairings, jobs, and remote clipboards are cleared, so both sides must pair again.</p>
            ${state.identityMessage ? `<div class="cxo-admin-notice">${esc(state.identityMessage)}</div>` : ''}
            ${state.identityError ? `<div class="cxo-admin-error">${esc(state.identityError)}</div>` : ''}
            <button type="button" class="cxo-admin-btn cxo-admin-btn-danger" data-cxo-act="regenerateIdentity" ${state.identityBusy ? 'disabled' : ''}>${state.identityBusy ? 'Regenerating…' : 'Regenerate server identity'}</button>
        </section>`
    }

    function renderServers(data) {
        if (data.role === 'slave') {
            return `<div class="cxo-admin-notice">
                <strong>This server is a slave.</strong>
                <p>Slave servers never list or open other servers. A master can still pair with this server and send files to it.</p>
            </div>` + renderIdentitySection(data)
        }
        const peers = data.peers || []
        const duplicate = data.discovery?.duplicateIdentity
        const unpaired = peers.filter(peer => !peer.paired).length
        const rows = peers.map(peer => {
            const canOpen = peer.paired && (peer.role === 'master' || peer.masterId === data.server.id)
            return `<tr>
                <td>
                    <div class="cxo-admin-strong">${esc(peer.name)}</div>
                    <div class="cxo-admin-muted">id ${esc(shortId(peer.id))} · ${esc(peer.source || 'LAN')}</div>
                </td>
                <td>${roleBadge(peer)}</td>
                <td class="cxo-admin-mono">${esc(peer.baseUrl || (peer.host ? peer.host + ':' + peer.port : '—'))}</td>
                <td>
                    <div><span class="cxo-admin-dot ${peer.online ? 'is-online' : 'is-offline'}"></span>${peer.online ? 'Online' : 'Offline'}</div>
                    <div class="cxo-admin-muted">${peer.paired ? 'Paired · ' + esc(peer.authType === 'password' ? 'account' : 'LAN') : 'Discovered · not paired'}</div>
                </td>
                <td class="cxo-admin-actions">
                    ${canOpen ? `<button type="button" class="cxo-admin-btn cxo-admin-btn-small" data-cxo-act="open" data-cxo-id="${esc(peer.id)}">Open</button>` : ''}
                    ${!peer.paired ? `<button type="button" class="cxo-admin-btn cxo-admin-btn-small cxo-admin-btn-primary" data-cxo-act="pair" data-cxo-id="${esc(peer.id)}">Pair</button>` : ''}
                    ${peer.paired ? `<button type="button" class="cxo-admin-btn cxo-admin-btn-small cxo-admin-btn-danger" data-cxo-act="unpair" data-cxo-id="${esc(peer.id)}">${peer.online ? 'Unpair' : 'Forget'}</button>` : ''}
                </td>
            </tr>`
        }).join('')
        return `<div class="cxo-admin-toolbar">
                <button type="button" class="cxo-admin-btn cxo-admin-btn-primary" data-cxo-act="add">Add server by address</button>
                <span class="cxo-admin-muted">LAN scan always on${data.discovery?.lastScanAt ? ' · last scan ' + esc(fmtTime(data.discovery.lastScanAt)) : ''}${data.discovery?.scanning ? ' · scanning…' : ''}${data.discovery?.error ? ' · ' + esc(data.discovery.error) : ''}</span>
            </div>
            ${duplicate ? `<div class="cxo-admin-notice cxo-admin-notice-error">
                <strong>Duplicate server identity detected at ${esc(duplicate.host)}.</strong>
                <p>That server copied this server's <code>plugins/CrossOver/storage/identity.json</code>. Two servers with the same id ignore each other, so they can never pair.</p>
                <p>On <strong>${esc(duplicate.host)}</strong>, delete <code>plugins/CrossOver/storage/identity.json</code> and reload CrossOver, or use <strong>Servers → Regenerate server identity</strong> there. Then pair again.</p>
            </div>` : ''}
            ${unpaired ? `<div class="cxo-admin-notice">
                <strong>${unpaired} discovered server(s) are not paired yet.</strong>
                <p>LAN auto-pairing runs automatically a few seconds after discovery. If it stays unpaired, click <strong>Pair</strong> on the row and enter an administrator account on that server.</p>
            </div>` : ''}
            ${state.form ? renderForm(data) : ''}
            ${peers.length ? `<table class="cxo-admin-table">
                <thead><tr><th>Server</th><th>Role</th><th>Address</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>` : '<div class="cxo-admin-empty">No peer servers yet. LAN discovery and auto-pairing run automatically; you can also add a server by address.</div>'}
            <div class="cxo-admin-hint">
                Master servers see peer masters and their own slaves. Clicking Open uses a one-time username-mapped SSO ticket.
                Servers on the same private LAN pair automatically. Use Pair only if a server stays unpaired.
            </div>
            ${renderIdentitySection(data)}`
    }

    function renderForm(data) {
        const form = state.form
        if (!form) return ''
        const peer = form.peerId ? (data.peers || []).find(item => item.id === form.peerId) : null
        const title = form.type === 'pair' && peer ? 'Pair ' + peer.name : 'Add server by address'
        return `<form class="cxo-admin-form" data-cxo-form>
            <h4>${esc(title)}</h4>
            <label>URL
                <input type="text" data-cxo-field="url" value="${esc(form.url || '')}" placeholder="http://192.168.1.224:8080" autocomplete="off">
            </label>
            <label>Administrator username on that server
                <input type="text" data-cxo-field="username" value="${esc(form.username || '')}" autocomplete="username">
            </label>
            <label>Password
                <input type="password" data-cxo-field="password" value="${esc(form.password || '')}" autocomplete="current-password">
            </label>
            ${form.error ? `<div class="cxo-admin-error">${esc(form.error)}</div>` : ''}
            <div class="cxo-admin-form-actions">
                <button type="button" class="cxo-admin-btn" data-cxo-act="cancel">Cancel</button>
                <button type="button" class="cxo-admin-btn cxo-admin-btn-primary" data-cxo-act="submit" ${form.busy ? 'disabled' : ''}>${form.busy ? 'Pairing…' : 'Pair'}</button>
            </div>
            <div class="cxo-admin-hint">The password is used once for SRP verification on the peer and is not stored. Later SSO maps accounts by username.</div>
        </form>`
    }

    // Settings tab
    // ------------------------------------------------------------------

    const SETTING_GROUPS = [
        { title: 'Server', keys: ['role', 'serverName', 'serviceAccount', 'visibleTo'] },
        { title: 'LAN discovery', keys: ['discoveryPort', 'scanPorts', 'scanInterval', 'extraHosts'] },
        { title: 'Transfers', keys: ['verifyMode'] },
        { title: 'Advanced', keys: ['debug'] },
    ]

    async function loadSettings() {
        state.settings = { loading: true, values: {}, fields: [], error: '', busy: false }
        state.settingsRevision++
        render()
        try {
            const result = await rest('_get_crossover_config', undefined, 'GET')
            if (!result?.ok)
                throw new Error(result?.error || result?.reason || 'Could not load settings')
            state.settings = {
                loading: false,
                values: result.values || {},
                fields: result.fields || [],
                error: '',
                busy: false,
            }
        }
        catch (error) {
            state.settings = { loading: false, values: {}, fields: [], error: String(error?.message || error), busy: false }
        }
        state.settingsRevision++
        render()
    }

    function settingField(field, values) {
        const key = field.key
        const value = values[key]
        const attrs = `data-cxo-setting="${esc(key)}"`
        let control
        if (field.type === 'boolean') {
            control = `<input type="checkbox" ${attrs} ${value ? 'checked' : ''}>`
        }
        else if (field.type === 'select') {
            const options = Object.entries(field.options || {}).map(([label, val]) =>
                `<option value="${esc(val)}" ${String(val) === String(value) ? 'selected' : ''}>${esc(label)}</option>`).join('')
            control = `<select ${attrs}>${options}</select>`
        }
        else if (field.type === 'number') {
            control = `<input type="number" ${attrs} value="${esc(value)}" ${field.min !== undefined ? 'min="' + esc(field.min) + '"' : ''} ${field.max !== undefined ? 'max="' + esc(field.max) + '"' : ''}>`
        }
        else {
            const text = Array.isArray(value) ? value.join(', ') : (value == null ? '' : value)
            control = `<input type="text" ${attrs} value="${esc(text)}" autocomplete="off">`
        }
        return `<div class="cxo-admin-setting" data-setting-key="${esc(key)}">
            <label>${field.type === 'boolean' ? control + ' <span>' + esc(field.label) + '</span>' : '<span>' + esc(field.label) + '</span>' + control}</label>
            ${field.helperText ? `<div class="cxo-admin-hint">${esc(field.helperText)}</div>` : ''}
        </div>`
    }

    function renderSettings(data) {
        const settings = state.settings
        if (!settings || settings.loading)
            return `<div class="cxo-admin-empty" data-cxo-settings data-revision="${state.settingsRevision}">Loading settings…</div>`
        if (settings.error)
            return `<div class="cxo-admin-empty" data-cxo-settings data-revision="${state.settingsRevision}"><div class="cxo-admin-error">${esc(settings.error)}</div>
                <button type="button" class="cxo-admin-btn" data-cxo-act="reloadSettings">Retry</button></div>`
        const byKey = new Map(settings.fields.map(field => [field.key, field]))
        const groups = SETTING_GROUPS.map(group => {
            const fields = group.keys.map(key => byKey.get(key)).filter(Boolean)
            if (!fields.length) return ''
            return `<section class="cxo-admin-settings-group">
                <h4>${esc(group.title)}</h4>
                ${fields.map(field => settingField(field, settings.values)).join('')}
            </section>`
        }).join('')
        return `<div class="cxo-admin-settings" data-cxo-settings data-revision="${state.settingsRevision}">
            <div class="cxo-admin-quick">
                <strong>Quick setup</strong>
                <ol>
                    <li>Choose <strong>Master</strong> on the servers that should see and open other servers; choose <strong>Slave</strong> for servers that must not see peers.</li>
                    <li>Set an administrator <strong>Service account</strong> (or leave empty for the first admin).</li>
                    <li>Click <strong>Save settings</strong>. LAN discovery and automatic pairing are already enabled.</li>
                </ol>
                <div class="cxo-admin-muted">Servers on the same private LAN pair automatically. No cluster key is needed.</div>
            </div>

            <div class="cxo-admin-toolbar">
                <button type="button" class="cxo-admin-btn cxo-admin-btn-primary" data-cxo-act="saveSettings" ${settings.busy ? 'disabled' : ''}>${settings.busy ? 'Saving…' : 'Save settings'}</button>
                <button type="button" class="cxo-admin-btn" data-cxo-act="reloadSettings" ${settings.busy ? 'disabled' : ''}>Reload</button>
                <span class="cxo-admin-muted">These are the same settings as the native plugin Options dialog.</span>
            </div>
            ${settings.error ? `<div class="cxo-admin-error">${esc(settings.error)}</div>` : ''}
            ${groups}
            <div class="cxo-admin-hint">Changing Role or discovery settings takes effect immediately. A slave never lists or opens peers.</div>
        </div>`
    }

    async function saveSettings() {
        const settings = state.settings
        if (!settings || settings.busy) return
        settings.busy = true
        settings.error = ''
        state.settingsRevision++
        render()
        try {
            const result = await rest('_crossover_saveConfig', {
                values: settings.values,
            })
            if (!result?.ok)
                throw new Error(result?.error || result?.reason || 'Could not save settings')
            settings.values = result.values || settings.values
            settings.busy = false
            state.settingsRevision++
            toast('CrossOver settings saved', 'success')
            render()
            void refresh()
        }
        catch (error) {
            settings.busy = false
            settings.error = String(error?.message || error)
            state.settingsRevision++
            render()
        }
    }

    async function regenerateIdentity() {
        if (!window.confirm('Regenerate this server identity? Existing peer pairings and jobs will be cleared and both sides must pair again.'))
            return
        if (state.identityBusy) return
        state.identityBusy = true
        state.identityError = ''
        state.identityMessage = ''
        render()
        try {
            const result = await rest('_crossover_regenerateIdentity', {})
            if (!result?.ok)
                throw new Error(result?.error || result?.reason || 'Could not regenerate identity')
            state.identityBusy = false
            state.identityMessage = result.message || ('New server identity is active: ' + (result.newId || ''))
            if (result.newId && state.data?.server)
                state.data.server.id = result.newId
            toast('New server ID: ' + (result.newId || 'unknown'), 'success')
            render()
            void refresh()
        }
        catch (error) {
            state.identityBusy = false
            state.identityError = String(error?.message || error)
            render()
        }
    }
    // Interaction
    // ------------------------------------------------------------------

    function onPanelInput(event) {
        const field = event.target.closest && event.target.closest('[data-cxo-field]')
        if (field && state.form)
            state.form[field.getAttribute('data-cxo-field')] = field.value
        const setting = event.target.closest && event.target.closest('[data-cxo-setting]')
        if (setting && state.settings) {
            const key = setting.getAttribute('data-cxo-setting')
            state.settings.values[key] = setting.type === 'checkbox' ? setting.checked : setting.value
        }
    }

    async function onPanelClick(event) {
        const button = event.target.closest && event.target.closest('button')
        if (!button) return
        const view = button.getAttribute('data-cxo-view')
        if (view) {
            state.view = view
            state.form = null
            render()
            if (view === 'settings')
                loadSettings()
            return
        }
        const action = button.getAttribute('data-cxo-act')
        if (!action) return
        if (action === 'refresh') return refresh()
        if (action === 'scan') return scan()
        if (action === 'settings') {
            state.view = 'settings'
            state.form = null
            render()
            return loadSettings()
        }
        if (action === 'regenerateIdentity') return regenerateIdentity()
        if (action === 'add') {
            state.form = { type: 'add', url: '', username: '', password: '', error: '', busy: false }
            state.view = 'servers'
            render()
            return
        }
        if (action === 'cancel') {
            state.form = null
            render()
            return
        }
        if (action === 'pair') {
            const peer = (state.data?.peers || []).find(item => item.id === button.getAttribute('data-cxo-id'))
            if (!peer) return
            state.form = {
                type: 'pair', peerId: peer.id, url: peer.baseUrl || '', username: '', password: '', error: '', busy: false,
            }
            state.view = 'servers'
            render()
            return
        }
        if (action === 'submit') return submitForm()
        if (action === 'saveSettings') return saveSettings()
        if (action === 'reloadSettings') return loadSettings()
        if (action === 'open') return openPeer(button.getAttribute('data-cxo-id'))
        if (action === 'unpair') return unpair(button.getAttribute('data-cxo-id'))
    }

    async function submitForm() {
        const form = state.form
        if (!form || form.busy) return
        form.busy = true
        form.error = ''
        render()
        try {
            const result = await rest('_crossover_pairManual', {
                url: form.url,
                username: form.username,
                password: form.password,
            })
            if (!result?.ok)
                throw new Error(result?.error || result?.reason || 'Pairing failed')
            toast('Paired with ' + (result.peer?.name || 'server'), 'success')
            state.form = null
            await refresh()
        }
        catch (error) {
            form.busy = false
            form.error = String(error?.message || error)
            render()
        }
    }

    async function scan() {
        try {
            const result = await rest('_crossover_scan', {})
            if (result?.ok) toast('LAN scan finished: ' + (result.found || 0) + ' server(s) found', 'success')
            else toast(result?.error || 'Scan failed', 'warning')
            await refresh()
        }
        catch (error) { toast(String(error?.message || error), 'error') }
    }

    function openPeer(id) {
        if (!id) return
        window.open(PAGE_PREFIX + '/~/crossover/go/' + encodeURIComponent(id) + '/', '_blank', 'noopener')
    }

    async function unpair(id) {
        if (!id) return
        if (!window.confirm('Unpair this server?')) return
        try {
            const result = await rest('_crossover_unpairManual', { peerId: id })
            if (result?.ok) toast('Server unpaired', 'success')
            else toast(result?.error || 'Could not unpair', 'warning')
            await refresh()
        }
        catch (error) { toast(String(error?.message || error), 'error') }
    }

    // ------------------------------------------------------------------
    // Boot
    // ------------------------------------------------------------------

    function scheduleEnsure() {
        clearTimeout(state.ensureTimer)
        state.ensureTimer = setTimeout(() => {
            ensureTab()
            if (state.active && state.panel && !state.panel.isConnected) {
                state.panel = null
                ensurePanel()
                if (state.panel) {
                    state.panel.style.display = 'block'
                    hideNativePane()
                }
            }
        }, 120)
    }

    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', boot, { once: true })
    else
        boot()

    function boot() {
        if (state.observer) return
        state.observer = new MutationObserver(scheduleEnsure)
        state.observer.observe(document.body, { childList: true, subtree: true })
        window.addEventListener('hashchange', scheduleEnsure)
        setInterval(scheduleEnsure, 1500)
        scheduleEnsure()
    }
})()

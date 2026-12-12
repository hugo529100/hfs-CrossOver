'use strict'

// CrossOver wire protocol helpers. This file is deliberately free of HFS
// imports so it can be unit-tested with plain Node.js.

const crypto = require('node:crypto')

const VERSION = 1
const MAX_CLOCK_SKEW = 5 * 60_000
const TICKET_TTL = 60_000
const TICKET_PREFIX = 'cxo1'

function sha256(value) {
    return crypto.createHash('sha256').update(value || '').digest('hex')
}

function hmac(secret, value) {
    return crypto.createHmac('sha256', secret).update(value || '').digest()
}

function hmacHex(secret, value) {
    return hmac(secret, value).toString('hex')
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a || ''))
    const right = Buffer.from(String(b || ''))
    return left.length === right.length && crypto.timingSafeEqual(left, right)
}

function base64url(value) {
    return Buffer.from(value).toString('base64url')
}

function fromBase64url(value) {
    return Buffer.from(value, 'base64url')
}

function randomId(bytes = 18) {
    return crypto.randomBytes(bytes).toString('base64url')
}

function canonicalQuery(query) {
    if (!query) return ''
    if (typeof query === 'string')
        query = Object.fromEntries(new URLSearchParams(query))
    const parts = []
    for (const key of Object.keys(query).sort()) {
        const raw = query[key]
        const values = Array.isArray(raw) ? raw : [raw]
        for (const value of values) {
            if (value === undefined || value === null) continue
            parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
        }
    }
    return parts.join('&')
}

/**
 * The string that is authenticated by x-crossover-signature.
 * bodyHash must be sha256(bodyText), or sha256(metaHeader) for streamed
 * uploads, or sha256(canonicalQuery) for streamed downloads.
 */
function canonicalRequest({ method, path, query, ts, nonce, bodyHash }) {
    return [
        String(method || 'GET').toUpperCase(),
        String(path || '/'),
        canonicalQuery(query),
        String(ts),
        String(nonce),
        String(bodyHash || ''),
    ].join('\n')
}

function sign(secret, request) {
    return hmacHex(secret, canonicalRequest(request))
}

function verify(secret, request, signature) {
    if (!secret || !signature) return false
    const expected = sign(secret, request)
    return safeEqual(expected, String(signature).toLowerCase())
}

/**
 * Build the headers used by every signed peer request.
 * bodyText is the JSON text for JSON requests, or the base64 metadata header
 * for streamed uploads. For streamed downloads pass bodyHash directly.
 */
function signedHeaders(secret, { id, user, method, path, query, bodyText, bodyHash, ts = Date.now(), nonce = randomId(12) }) {
    const hash = bodyHash || sha256(bodyText || '')
    const signature = sign(secret, { method, path, query, ts, nonce, bodyHash: hash })
    return {
        'x-crossover-id': id,
        'x-crossover-user': user || '',
        'x-crossover-ts': String(ts),
        'x-crossover-nonce': nonce,
        'x-crossover-signature': signature,
    }
}

/**
 * Derive the long-lived peer secret from a password or the cluster key.
 * scrypt makes an intercepted pairing password harder to turn into the
 * derived secret than a plain digest.
 */
function deriveSecret(source, mode, idA, idB) {
    const ids = [String(idA || ''), String(idB || '')].sort().join('|')
    return crypto.scryptSync(String(source), 'crossover/' + mode + '/' + ids, 32).toString('base64url')
}

function makeTicket(secret, payload) {
    const body = {
        v: VERSION,
        from: payload.from,
        to: payload.to,
        user: payload.user,
        exp: payload.exp || Date.now() + TICKET_TTL,
        n: payload.n || randomId(12),
        path: sanitizeRedirect(payload.path || '/'),
    }
    const json = Buffer.from(JSON.stringify(body))
    const signature = hmac(secret, Buffer.concat([Buffer.from(TICKET_PREFIX + '.'), json]))
    return TICKET_PREFIX + '.' + json.toString('base64url') + '.' + signature.toString('base64url')
}

function verifyTicket(secret, token, { to, now = Date.now() } = {}) {
    if (typeof token !== 'string' || token.length > 6000) return null
    const parts = token.split('.')
    if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) return null
    let jsonBuffer
    let signature
    try {
        jsonBuffer = fromBase64url(parts[1])
        signature = fromBase64url(parts[2])
    }
    catch { return null }
    const expected = hmac(secret, Buffer.concat([Buffer.from(TICKET_PREFIX + '.'), jsonBuffer]))
    if (signature.length !== expected.length || !crypto.timingSafeEqual(signature, expected))
        return null
    let payload
    try { payload = JSON.parse(jsonBuffer.toString('utf8')) }
    catch { return null }
    if (!payload || payload.v !== VERSION || !payload.from || !payload.to || !payload.user)
        return null
    if (to && payload.to !== to) return null
    if (!Number.isFinite(payload.exp) || payload.exp < now || payload.exp > now + TICKET_TTL + 60_000)
        return null
    payload.path = sanitizeRedirect(payload.path || '/')
    return payload
}

function sanitizeRedirect(value) {
    let path = typeof value === 'string' ? value.trim() : '/'
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('\0'))
        return '/'
    // Never let a ticket survive in the redirect target.
    try {
        const url = new URL(path, 'http://localhost')
        url.searchParams.delete('_crossover_ticket')
        url.searchParams.delete('_crossover_server')
        url.searchParams.delete('_crossover_path')
        path = url.pathname + url.search
    }
    catch { return '/' }
    return path.slice(0, 3000) || '/'
}

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function sanitizeName(value) {
    let name = typeof value === 'string' ? value : ''
    name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim()
    if (!name || name === '.' || name === '..') return ''
    if (/[\\/]/.test(name)) return ''
    if (RESERVED_NAMES.test(name)) return ''
    if (name.endsWith(' ') || name.endsWith('.')) name = name.replace(/[ .]+$/, '')
    if (!name) return ''
    return Array.from(name).slice(0, 200).join('')
}

/** Returns a normalized relative path using forward slashes, or ''. */
function sanitizeRelativePath(value) {
    let text = typeof value === 'string' ? value : ''
    text = text.replaceAll('\\', '/').replace(/[\u0000-\u001f\u007f]/g, '')
    if (!text || text.startsWith('/') || /^[a-z]:/i.test(text)) return ''
    const segments = text.split('/').filter(Boolean)
    if (!segments.length || segments.length > 64) return ''
    const clean = []
    for (const segment of segments) {
        if (segment === '.' || segment === '..') return ''
        const name = sanitizeName(segment)
        if (!name) return ''
        clean.push(name)
    }
    return clean.join('/')
}

function sanitizeRemotePath(value) {
    let path = typeof value === 'string' ? value.trim() : ''
    if (!path.startsWith('/')) path = '/' + path
    path = path.replaceAll('\\', '/').replace(/[\u0000-\u001f\u007f]/g, '')
    if (path.length > 3000) return ''
    const trailing = path.endsWith('/')
    const segments = path.split('/').filter(Boolean)
    if (segments.some(segment => segment === '.' || segment === '..')) return ''
    const normalized = '/' + segments.join('/') + (trailing && segments.length ? '/' : '')
    return normalized || '/'
}

function parseHttpUrl(value) {
    let text = typeof value === 'string' ? value.trim() : ''
    if (!text) return null
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^https?:\/\//i.test(text))
        return null
    if (!/^https?:\/\//i.test(text)) text = 'http://' + text
    let url
    try { url = new URL(text) }
    catch { return null }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname) return null
    url.hash = ''
    url.search = ''
    let pathname = url.pathname.replace(/\/+$/, '')
    return {
        scheme: url.protocol.slice(0, -1),
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
        baseUrl: url.protocol + '//' + url.host + pathname,
        pathPrefix: pathname,
    }
}

function joinBaseUrl(baseUrl, pathname) {
    return String(baseUrl || '').replace(/\/+$/, '') + (String(pathname || '').startsWith('/') ? '' : '/') + pathname
}

module.exports = {
    VERSION,
    MAX_CLOCK_SKEW,
    TICKET_TTL,
    sha256,
    hmac,
    hmacHex,
    safeEqual,
    base64url,
    fromBase64url,
    randomId,
    canonicalQuery,
    canonicalRequest,
    sign,
    verify,
    signedHeaders,
    deriveSecret,
    makeTicket,
    verifyTicket,
    sanitizeRedirect,
    sanitizeName,
    sanitizeRelativePath,
    sanitizeRemotePath,
    parseHttpUrl,
    joinBaseUrl,
}

'use strict'

// SafeMove-style file primitives: staged writes, resumable offsets, hashing
// and an atomic publish step. No HFS imports, so this file is unit-testable.

const fs = require('node:fs')
const fsp = fs.promises
const path = require('node:path')
const crypto = require('node:crypto')
const { Transform } = require('node:stream')

const CHUNK = 1024 * 1024

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex')
}

function abortError() {
    const error = new Error('aborted')
    error.code = 'ABORT_ERR'
    return error
}

function checkAbort(signal) {
    if (signal?.aborted) throw abortError()
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError())
        const timer = setTimeout(done, ms)
        const onAbort = () => { clearTimeout(timer); done(abortError()) }
        function done(error) {
            signal?.removeEventListener?.('abort', onAbort)
            error ? reject(error) : resolve()
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
    })
}

function sha256File(file, { start = 0, end, onProgress, signal, chunkSize = CHUNK } = {}) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256')
        const stream = fs.createReadStream(file, { start, end, highWaterMark: chunkSize })
        let read = 0
        stream.on('data', chunk => {
            if (signal?.aborted) {
                stream.destroy(abortError())
                return
            }
            read += chunk.length
            hash.update(chunk)
            onProgress?.(read)
        })
        stream.on('error', reject)
        stream.on('end', () => resolve({ sha256: hash.digest('hex'), size: read }))
    })
}

async function statSafe(file) {
    try { return await fsp.lstat(file) }
    catch (error) {
        if (error?.code === 'ENOENT') return null
        throw error
    }
}

async function ensureDir(dir) {
    await fsp.mkdir(dir, { recursive: true })
}

/**
 * Append a readable stream to a staged file at the given byte offset.
 * Existing bytes are hashed first so a resumed transfer still verifies the
 * whole payload. Returns the final size and SHA-256 of the whole file.
 */
async function appendStreamToFile(stream, partPath, {
    offset = 0,
    hash = true,
    onProgress,
    signal,
    limit,
    bytesPerSecond = 0,
    chunkSize = CHUNK,
} = {}) {
    await ensureDir(path.dirname(partPath))
    let handle
    try {
        let existing = await statSafe(partPath)
        if (!existing) {
            handle = await fsp.open(partPath, 'w+')
            existing = await handle.stat()
        }
        else {
            handle = await fsp.open(partPath, 'r+')
        }
        if (existing.size < offset)
            throw Object.assign(new Error('staged file is shorter than the resume offset'), { code: 'CXO_OFFSET' })
        if (existing.size > offset)
            await handle.truncate(offset)

        const hasher = hash ? crypto.createHash('sha256') : null
        if (hasher && offset > 0) {
            const existingStream = fs.createReadStream(partPath, { start: 0, end: offset - 1, highWaterMark: chunkSize })
            for await (const chunk of existingStream) {
                checkAbort(signal)
                hasher.update(chunk)
            }
        }

        let position = offset
        let received = 0
        const startedAt = Date.now()
        for await (const chunk of stream) {
            checkAbort(signal)
            if (limit !== undefined && received + chunk.length > limit)
                throw Object.assign(new Error('payload exceeds the declared size'), { code: 'CXO_TOO_LARGE' })
            await handle.write(chunk, 0, chunk.length, position)
            position += chunk.length
            received += chunk.length
            hasher?.update(chunk)
            onProgress?.(received, position)
            if (bytesPerSecond > 0) {
                const expected = (received / bytesPerSecond) * 1000
                const wait = expected - (Date.now() - startedAt)
                if (wait > 5)
                    await sleep(wait, signal)
            }
        }
        await handle.sync()
        await handle.close()
        handle = null
        return {
            size: position,
            sha256: hasher ? hasher.digest('hex') : undefined,
        }
    }
    catch (error) {
        try { await handle?.close() } catch {}
        throw error
    }
}

async function renameRetry(from, to) {
    let last
    for (let attempt = 0; attempt < 6; attempt++) {
        try {
            await fsp.rename(from, to)
            return
        }
        catch (error) {
            // Android/FUSE: staging may be on a different filesystem than the destination
            if (error?.code === 'EXDEV') {
                await fsp.cp(from, to, { recursive: true, force: true })
                await fsp.rm(from, { recursive: true, force: true })
                return
            }
            last = error
            if (!['EPERM', 'EBUSY', 'EACCES', 'EEXIST'].includes(error?.code))
                throw error
            await sleep(120 * (attempt + 1))
        }
    }
    throw last
}

/**
 * Publish a staged file. On Windows an existing destination is removed first;
 * on POSIX rename replaces it atomically.
 */
async function commitFile(partPath, finalPath, { overwrite = false } = {}) {
    await ensureDir(path.dirname(finalPath))
    const destination = await statSafe(finalPath)
    if (destination) {
        if (!overwrite) throw Object.assign(new Error('destination exists'), { code: 'CXO_EXISTS' })
        if (destination.isDirectory())
            throw Object.assign(new Error('destination is a folder'), { code: 'CXO_IS_FOLDER' })
        if (process.platform === 'win32') {
            try { await fsp.chmod(finalPath, 0o666) } catch {}
            await fsp.unlink(finalPath).catch(error => {
                if (error?.code !== 'ENOENT') throw error
            })
        }
    }
    await renameRetry(partPath, finalPath)
}

async function removePath(target, { recursive = true } = {}) {
    if (!target) return
    await fsp.rm(target, { recursive, force: true, maxRetries: 4, retryDelay: 150 })
}

function uniqueName(dir, name) {
    const parsed = path.parse(name)
    const base = parsed.name || name
    const ext = parsed.ext || ''
    for (let index = 2; index < 10_000; index++) {
        const candidate = path.join(dir, base + ' (' + index + ')' + ext)
        if (!fs.existsSync(candidate))
            return base + ' (' + index + ')' + ext
    }
    throw Object.assign(new Error('cannot find a free name'), { code: 'CXO_NAME' })
}

/** Join a relative path under root and refuse lexical escapes. */
function safeJoin(root, relative) {
    const segments = String(relative || '').replaceAll('\\', '/').split('/').filter(Boolean)
    if (segments.some(segment => segment === '.' || segment === '..'))
        throw Object.assign(new Error('invalid relative path'), { code: 'CXO_PATH' })
    const resolvedRoot = path.resolve(root)
    const target = path.resolve(resolvedRoot, ...segments)
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep
    const comparable = process.platform === 'win32' ? target.toLowerCase() : target
    const comparablePrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix
    if (target !== resolvedRoot && !comparable.startsWith(comparablePrefix))
        throw Object.assign(new Error('path escapes the destination'), { code: 'CXO_PATH' })
    return target
}

/** Refuse to traverse an existing symlink inside the destination root. */
async function assertNoSymlink(root, relative) {
    const segments = String(relative || '').replaceAll('\\', '/').split('/').filter(Boolean)
    let current = path.resolve(root)
    for (const segment of segments) {
        current = path.join(current, segment)
        const stat = await statSafe(current)
        if (!stat) return
        if (stat.isSymbolicLink())
            throw Object.assign(new Error('symbolic links are not supported in the destination'), { code: 'CXO_SYMLINK' })
    }
}

async function listTree(root, { maxEntries = 20_000, maxDepth = 32, signal } = {}) {
    const files = []
    const dirs = []
    let count = 0
    let bytes = 0
    async function walk(dir, relative, depth) {
        checkAbort(signal)
        if (depth > maxDepth)
            throw Object.assign(new Error('folder is too deep'), { code: 'CXO_DEPTH' })
        const entries = await fsp.readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
            checkAbort(signal)
            if (entry.isSymbolicLink())
                throw Object.assign(new Error('symbolic links are not supported'), { code: 'CXO_SYMLINK' })
            const absolute = path.join(dir, entry.name)
            const rel = relative ? relative + '/' + entry.name : entry.name
            if (entry.isDirectory()) {
                dirs.push({ absolute, relative: rel })
                if (++count > maxEntries)
                    throw Object.assign(new Error('folder has too many entries'), { code: 'CXO_TOO_MANY' })
                await walk(absolute, rel, depth + 1)
            }
            else if (entry.isFile()) {
                const stat = await fsp.stat(absolute)
                files.push({ absolute, relative: rel, size: stat.size, mtime: stat.mtimeMs, mode: stat.mode })
                bytes += stat.size
                if (++count > maxEntries)
                    throw Object.assign(new Error('folder has too many entries'), { code: 'CXO_TOO_MANY' })
            }
            else
                throw Object.assign(new Error('special files are not supported'), { code: 'CXO_SPECIAL' })
        }
    }
    const stat = await fsp.lstat(root)
    if (stat.isSymbolicLink())
        throw Object.assign(new Error('symbolic links are not supported'), { code: 'CXO_SYMLINK' })
    if (stat.isFile())
        return { files: [{ absolute: root, relative: path.basename(root), size: stat.size, mtime: stat.mtimeMs, mode: stat.mode }], dirs: [], bytes: stat.size, count: 1 }
    await walk(root, '', 0)
    return { files, dirs, bytes, count }
}

class SpeedMeter {
    constructor(windowMs = 5000) {
        this.windowMs = windowMs
        this.samples = []
    }
    add(bytes, at = Date.now()) {
        this.samples.push({ bytes, at })
        const cutoff = at - this.windowMs
        while (this.samples.length > 2 && this.samples[0].at < cutoff)
            this.samples.shift()
    }
    get bytesPerSecond() {
        if (this.samples.length < 2) return 0
        const first = this.samples[0]
        const last = this.samples[this.samples.length - 1]
        const seconds = (last.at - first.at) / 1000
        if (seconds <= 0) return 0
        return (last.bytes - first.bytes) / seconds
    }
}

/** A pass-through Transform that enforces an average bytes/second rate. */
function throttleTransform(bytesPerSecond) {
    if (!(bytesPerSecond > 0)) return null
    let startedAt = 0
    let sent = 0
    return new Transform({
        transform(chunk, _encoding, callback) {
            if (!startedAt) startedAt = Date.now()
            sent += chunk.length
            const expected = (sent / bytesPerSecond) * 1000
            const wait = expected - (Date.now() - startedAt)
            if (wait > 5)
                setTimeout(() => callback(null, chunk), wait)
            else
                callback(null, chunk)
        },
    })
}

async function copyFileWithHash(source, target, { signal, onProgress } = {}) {
    await ensureDir(path.dirname(target))
    const hasher = crypto.createHash('sha256')
    const input = fs.createReadStream(source)
    const output = fs.createWriteStream(target, { flags: 'w' })
    let size = 0
    try {
        for await (const chunk of input) {
            checkAbort(signal)
            hasher.update(chunk)
            if (!output.write(chunk))
                await new Promise((resolve, reject) => {
                    output.once('drain', resolve)
                    output.once('error', reject)
                })
            size += chunk.length
            onProgress?.(size)
        }
        await new Promise((resolve, reject) => {
            output.end(error => error ? reject(error) : resolve())
        })
        return { size, sha256: hasher.digest('hex') }
    }
    catch (error) {
        input.destroy()
        output.destroy()
        throw error
    }
}

module.exports = {
    abortError,
    checkAbort,
    sleep,
    sha256File,
    statSafe,
    ensureDir,
    appendStreamToFile,
    commitFile,
    removePath,
    uniqueName,
    safeJoin,
    assertNoSymlink,
    listTree,
    SpeedMeter,
    throttleTransform,
    copyFileWithHash,
}

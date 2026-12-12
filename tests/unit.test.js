'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = fs.promises
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const protocol = require('../public/lib/protocol')
const engine = require('../public/lib/transfer')

test('request signatures accept the exact canonical request and reject tampering', () => {
    const secret = 'test-secret'
    const request = {
        method: 'POST',
        path: '/~/api/_crossover_gossip',
        query: { b: '2', a: '1' },
        ts: 123456,
        nonce: 'nonce',
        bodyHash: protocol.sha256('{"x":1}'),
    }
    const signature = protocol.sign(secret, request)
    assert.equal(protocol.verify(secret, request, signature), true)
    assert.equal(protocol.verify(secret, { ...request, ts: 123457 }, signature), false)
    assert.equal(protocol.verify(secret, { ...request, bodyHash: protocol.sha256('{"x":2}') }, signature), false)
    assert.equal(protocol.verify('other', request, signature), false)
})

test('canonical query is stable regardless of object key order', () => {
    assert.equal(protocol.canonicalQuery({ b: 2, a: 1 }), 'a=1&b=2')
    assert.equal(protocol.canonicalQuery({ a: [1, 2], b: 'x y' }), 'a=1&a=2&b=x%20y')
})

test('pair secret derivation is symmetric and mode-bound', () => {
    const one = protocol.deriveSecret('pw', 'password', 'server-a', 'server-b')
    const two = protocol.deriveSecret('pw', 'password', 'server-b', 'server-a')
    assert.equal(one, two)
    assert.notEqual(one, protocol.deriveSecret('pw', 'cluster', 'server-a', 'server-b'))
    assert.notEqual(one, protocol.deriveSecret('other', 'password', 'server-a', 'server-b'))
})

test('SSO tickets round-trip, expire, and are bound to the target server', () => {
    const secret = 'ticket-secret'
    const ticket = protocol.makeTicket(secret, {
        from: 'a', to: 'b', user: 'admin', exp: Date.now() + 30_000, path: '/some/folder/',
    })
    const parsed = protocol.verifyTicket(secret, ticket, { to: 'b' })
    assert.ok(parsed)
    assert.equal(parsed.user, 'admin')
    assert.equal(parsed.path, '/some/folder/')
    assert.equal(protocol.verifyTicket(secret, ticket, { to: 'c' }), null)
    assert.equal(protocol.verifyTicket('other', ticket, { to: 'b' }), null)
    const expired = protocol.makeTicket(secret, { from: 'a', to: 'b', user: 'admin', exp: Date.now() - 1 })
    assert.equal(protocol.verifyTicket(secret, expired, { to: 'b' }), null)
    const tampered = ticket.slice(0, -2) + (ticket.endsWith('a') ? 'bb' : 'aa')
    assert.equal(protocol.verifyTicket(secret, tampered, { to: 'b' }), null)
})

test('redirect sanitization blocks external and ticket-bearing targets', () => {
    assert.equal(protocol.sanitizeRedirect('https://evil.example/'), '/')
    assert.equal(protocol.sanitizeRedirect('//evil.example/'), '/')
    assert.equal(protocol.sanitizeRedirect('/folder/?_crossover_ticket=x&a=1'), '/folder/?a=1')
})

test('names and relative paths reject traversal and reserved Windows names', () => {
    assert.equal(protocol.sanitizeName('normal.txt'), 'normal.txt')
    assert.equal(protocol.sanitizeName('../escape'), '')
    assert.equal(protocol.sanitizeName('a/b'), '')
    assert.equal(protocol.sanitizeName('CON'), '')
    assert.equal(protocol.sanitizeRelativePath('a/b/c.txt'), 'a/b/c.txt')
    assert.equal(protocol.sanitizeRelativePath('../etc/passwd'), '')
    assert.equal(protocol.sanitizeRelativePath('/absolute'), '')
    assert.equal(protocol.sanitizeRelativePath('C:\\Windows'), '')
    assert.equal(protocol.sanitizeRemotePath('/a/b/'), '/a/b/')
})

test('HTTP URL parsing normalizes base URLs and keeps path prefixes', () => {
    const parsed = protocol.parseHttpUrl('https://Example.com:8443/hfs/')
    assert.equal(parsed.scheme, 'https')
    assert.equal(parsed.host, 'example.com')
    assert.equal(parsed.port, 8443)
    assert.equal(parsed.baseUrl, 'https://example.com:8443/hfs')
    assert.equal(protocol.parseHttpUrl('ftp://example.com'), null)
})

test('safeJoin refuses escapes and accepts nested names', () => {
    const root = path.join(os.tmpdir(), 'cxo-safejoin')
    const inside = engine.safeJoin(root, 'a/b.txt')
    assert.equal(inside.startsWith(path.resolve(root)), true)
    assert.throws(() => engine.safeJoin(root, '../outside'))
    assert.throws(() => engine.safeJoin(root, 'a/../../outside'))
})

test('staged writes resume from an offset and verify the full SHA-256', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cxo-transfer-'))
    const part = path.join(dir, 'file.part')
    const first = Buffer.from('hello ')
    const second = Buffer.from('world')
    let result = await engine.appendStreamToFile(Readable.from([first]), part, { offset: 0, limit: 6 })
    assert.equal(result.size, 6)
    assert.equal(result.sha256, protocol.sha256(first))
    result = await engine.appendStreamToFile(Readable.from([second]), part, { offset: 6, limit: first.length + second.length })
    assert.equal(result.size, 11)
    assert.equal(result.sha256, protocol.sha256(Buffer.concat([first, second])))
    assert.equal(await fsp.readFile(part, 'utf8'), 'hello world')
    await fsp.rm(dir, { recursive: true, force: true })
})

test('commit publishes atomically and overwrites only when asked', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cxo-commit-'))
    const part = path.join(dir, 'file.part')
    const final = path.join(dir, 'file.txt')
    await fsp.writeFile(part, 'new')
    await fsp.writeFile(final, 'old')
    await assert.rejects(engine.commitFile(part, final, { overwrite: false }), /exists/)
    assert.equal(await fsp.readFile(final, 'utf8'), 'old')
    await engine.commitFile(part, final, { overwrite: true })
    assert.equal(await fsp.readFile(final, 'utf8'), 'new')
    assert.equal(fs.existsSync(part), false)
    await fsp.rm(dir, { recursive: true, force: true })
})

test('uniqueName preserves the extension', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxo-name-'))
    fs.writeFileSync(path.join(dir, 'report.pdf'), 'x')
    assert.equal(engine.uniqueName(dir, 'report.pdf'), 'report (2).pdf')
    fs.rmSync(dir, { recursive: true, force: true })
})

// node src/helpers/agent/publicUrl.check.js
import assert from 'assert'
import { isPrivateIp, embeddedIpv4, assertPublicUrl } from './publicUrl.js'

assert.equal(embeddedIpv4('::ffff:127.0.0.1'), '127.0.0.1')
assert.equal(embeddedIpv4('::ffff:7f00:1'), '127.0.0.1')
assert.equal(embeddedIpv4('::ffff:a9fe:a9fe'), '169.254.169.254')
assert.equal(embeddedIpv4('64:ff9b::7f00:1'), '127.0.0.1')
assert.equal(embeddedIpv4('::127.0.0.1'), '127.0.0.1')

assert.ok(isPrivateIp('10.0.0.5'))
assert.ok(isPrivateIp('169.254.169.254'))
assert.ok(isPrivateIp('::ffff:127.0.0.1'))
assert.ok(isPrivateIp('::ffff:7f00:1'))
assert.ok(isPrivateIp('::ffff:a9fe:a9fe'))
assert.ok(isPrivateIp('64:ff9b::7f00:1'))
assert.ok(isPrivateIp('::127.0.0.1'))
assert.ok(isPrivateIp('fd00::1'))
assert.ok(!isPrivateIp('93.184.216.34'))
assert.ok(!isPrivateIp('::ffff:5db8:d822'))

await assert.rejects(() => assertPublicUrl('http://[::ffff:127.0.0.1]/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://[::ffff:169.254.169.254]/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://[64:ff9b::7f00:1]/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://[::127.0.0.1]/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://127.0.0.1/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://localhost/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data/'), /public host/)
await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), /http or https/)
await assert.rejects(() => assertPublicUrl('data:text/html,hi'), /http or https/)
await assert.rejects(() => assertPublicUrl('view-source:file:///proc/self/environ'), /http or https/)
await assertPublicUrl('http://93.184.216.34/')

// QA allowlist: exact host names, only when ENV is dev or qa
process.env.QA_PRIVATE_HOST_ALLOWLIST = '127.0.0.1, localhost'
for (const env of ['prod', 'staging', '']) {
    process.env.ENV = env
    await assert.rejects(() => assertPublicUrl('http://127.0.0.1/'), /public host/, `closed when ENV=${env}`)
}
process.env.ENV = 'qa'
await assertPublicUrl('http://127.0.0.1:4010/hooks', { httpsOnly: true })
await assertPublicUrl('http://localhost/')
await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data/'), /public host/)
await assert.rejects(() => assertPublicUrl('http://10.0.0.1/'), /public host/)
await assert.rejects(() => assertPublicUrl('file://localhost/etc/passwd'), /http or https/)
await assert.rejects(() => assertPublicUrl('http://93.184.216.34/', { httpsOnly: true }), /https/)
delete process.env.QA_PRIVATE_HOST_ALLOWLIST
await assert.rejects(() => assertPublicUrl('http://127.0.0.1/'), /public host/)

console.log('publicUrl.check ok')

// node src/helpers/userBlock.check.js
import assert from 'assert'
import {
    isStaffAdmin,
    assertNotBlocked,
    blockedBody,
    blockedPageHtml,
    blockedPagePath
} from './userBlock.js'

assert.equal(isStaffAdmin({ email: 'Admin@LiveDemo.ai' }), true)
assert.equal(isStaffAdmin({ email: 'user@example.com' }), false)
assert.equal(isStaffAdmin({}), false)

assert.doesNotThrow(() => assertNotBlocked({ email: 'a@b.c' }))
assert.throws(() => assertNotBlocked({ blocked: true }), /blocked/)

let blocked
try {
    assertNotBlocked({ blocked: true, blockedReason: 'line 1\nline 2' })
} catch (error) {
    blocked = error
}
assert.equal(blocked.blocked, true)
assert.equal(blocked.blockedReason, 'line 1\nline 2')
assert.deepEqual(JSON.parse(blockedBody(blocked)), {
    blocked: true,
    error: 'This account is blocked',
    reason: 'line 1\nline 2'
})
assert.equal(blockedPagePath('a b'), '/blocked?reason=a%20b')
assert.match(blockedPageHtml('<script>alert(1)</script>\nsecond'), /&lt;script&gt;alert\(1\)&lt;\/script&gt;\nsecond/)
assert.doesNotMatch(blockedPageHtml('<script>alert(1)</script>'), /<script>alert/)

console.log('userBlock.check ok')

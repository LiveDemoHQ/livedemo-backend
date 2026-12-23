// node src/helpers/loginLockout.check.js
import assert from 'assert'
import { isLoginLocked, nextLoginFailureState, LOGIN_MAX_FAILURES, LOGIN_LOCK_MS } from './loginLockout.js'

assert.equal(LOGIN_MAX_FAILURES, 10)
assert.equal(LOGIN_LOCK_MS, 30 * 60 * 1000)
assert.equal(isLoginLocked({ loginLockedUntil: new Date(Date.now() + 1000) }), true)
assert.equal(isLoginLocked({ loginLockedUntil: new Date(Date.now() - 1000) }), false)

let user = { failedLoginAttempts: 0 }
for (let i = 0; i < 9; i++) user = { ...user, ...nextLoginFailureState(user) }
assert.equal(user.failedLoginAttempts, 9)
assert.equal(user.locked, false)

const tenth = nextLoginFailureState(user, 1_000_000)
assert.equal(tenth.failedLoginAttempts, 10)
assert.equal(tenth.locked, true)
assert.equal(tenth.loginLockedUntil.getTime(), 1_000_000 + LOGIN_LOCK_MS)

console.log('loginLockout.check ok')

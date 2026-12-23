export const LOGIN_MAX_FAILURES = 10
export const LOGIN_LOCK_MS = 30 * 60 * 1000

export function isLoginLocked(user, now = Date.now()) {
    return !!(user && user.loginLockedUntil && new Date(user.loginLockedUntil).getTime() > now)
}

export function nextLoginFailureState(user, now = Date.now()) {
    const attempts = (user && user.failedLoginAttempts ? user.failedLoginAttempts : 0) + 1
    const locked = attempts >= LOGIN_MAX_FAILURES
    return {
        failedLoginAttempts: attempts,
        loginLockedUntil: locked ? new Date(now + LOGIN_LOCK_MS) : (user && user.loginLockedUntil) || null,
        locked
    }
}

export const LOGIN_UNLOCK_SET = { failedLoginAttempts: 0, loginLockedUntil: null }

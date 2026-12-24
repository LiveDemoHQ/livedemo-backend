// Staff admins are LiveDemo accounts. A blocked user cannot log in or use an existing token.
export function isStaffAdmin(user) {

    const email = String(user && user.email || '').trim().toLowerCase()
    return email.endsWith('@livedemo.ai')
}

export function blockedError(user) {

    const error = new Error('This account is blocked')
    error.blocked = true
    error.blockedReason = String(user && user.blockedReason || '')
    return error
}

export function assertNotBlocked(user) {

    if (user && user.blocked) throw blockedError(user)
}

export function blockedBody(error) {

    return JSON.stringify({
        blocked: true,
        error: 'This account is blocked',
        reason: String(error && error.blockedReason || '')
    })
}

export function escapeHtml(value) {

    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
}

export function blockedPageHtml(reason) {

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Account blocked</title>
</head>
<body style="font-family: sans-serif; margin: 40px; background: #fff; color: #111;">
  <h1>This account is blocked</h1>
  <p style="white-space: pre-wrap;">${escapeHtml(reason)}</p>
</body>
</html>
`
}

export function blockedPagePath(reason) {

    return `/blocked?reason=${encodeURIComponent(String(reason || ''))}`
}

export default {
    isStaffAdmin,
    blockedError,
    assertNotBlocked,
    blockedBody,
    escapeHtml,
    blockedPageHtml,
    blockedPagePath
}

import crypto from 'crypto'

// Weekly analytics digest: rendering and unsubscribe tokens. Pure functions, no I/O (see digest.js).
// Demo, account and channel names can come from visitors (lead forms), so every value is HTML-escaped.

const esc = value => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

const pct = rate => `${Math.round((rate || 0) * 100)}%`
const num = value => Number(value || 0).toLocaleString('en-US')

export function delta(current, previous) {
    if (!previous) return current ? 'new' : ''
    const change = Math.round(((current - previous) / previous) * 100)
    return `${change >= 0 ? '+' : ''}${change}%`
}

const dateLabel = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

// Stateless unsubscribe token: workspace + user, HMAC-signed with a key derived from PRIVATE_AUTH_TOKEN
export function signDigestToken(workspaceId, userId, secret) {
    const body = Buffer.from(`${workspaceId}.${userId}`).toString('base64url')
    const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32)
    return `${body}.${mac}`
}

export function verifyDigestToken(token, secret) {
    const [body, mac] = String(token || '').split('.')
    if (!body || !mac || body.length > 200) return null
    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32)
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null
    const [workspaceId, userId] = Buffer.from(body, 'base64url').toString('utf8').split('.')
    return /^[a-f0-9]{24}$/i.test(workspaceId || '') && /^[a-f0-9]{24}$/i.test(userId || '') ? { workspaceId, userId } : null
}

function kpi(label, value, change) {
    return `<td style="padding:12px 10px;background:#f6f7f9;border-radius:10px;text-align:left;vertical-align:top">
<div style="font-size:12px;color:#6b7280">${esc(label)}</div>
<div style="font-size:22px;font-weight:600;color:#111827;margin-top:4px">${esc(value)}</div>
${change ? `<div style="font-size:12px;color:${String(change).startsWith('-') ? '#b91c1c' : '#047857'};margin-top:2px">${esc(change)} vs last week</div>` : ''}
</td>`
}

function table(title, headers, rows) {
    if (!rows.length) return ''
    const th = headers.map((h, i) => `<th style="text-align:${i ? 'right' : 'left'};font-size:12px;font-weight:500;color:#6b7280;padding:6px 8px;border-bottom:1px solid #e5e7eb">${esc(h)}</th>`).join('')
    const body = rows.map(cells => `<tr>${cells.map((c, i) => `<td style="text-align:${i ? 'right' : 'left'};font-size:14px;color:#111827;padding:8px;border-bottom:1px solid #f1f2f4">${esc(c)}</td>`).join('')}</tr>`).join('')
    return `<h2 style="font-size:15px;color:#111827;margin:28px 0 8px">${esc(title)}</h2>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">${`<tr>${th}</tr>`}${body}</table>`
}

// data: digest.digestData() result. Returns { subject, html, text }.
export function renderDigest(data, { workspaceName, analyticsUrl, unsubscribeUrl }) {
    const c = data.current
    const p = data.previous
    const range = `${dateLabel(data.start)} – ${dateLabel(data.end)}`
    const subject = `${workspaceName || 'LiveDemo'} weekly: ${num(c.views)} demo view${c.views === 1 ? '' : 's'}, ${num(c.leads)} lead${c.leads === 1 ? '' : 's'}`

    const demoRows = data.topDemos.map(d => [d.name || 'Untitled demo', num(d.views), pct(d.completionRate), pct(d.reached75Rate), num(d.leads)])
    const accountRows = data.topAccounts.map(a => [a.name || a.domain, num(a.sessions), String(a.topScore), dateLabel(a.lastSeen)])
    const channelRows = data.channels.map(ch => [ch.label, num(ch.sessions), pct(ch.share)])

    const html = `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;font-family:-apple-system,'Segoe UI',Arial,sans-serif">
<tr><td>
<div style="font-size:13px;color:#6b7280">${esc(range)}</div>
<h1 style="font-size:22px;color:#111827;margin:4px 0 18px">Your week in LiveDemo · ${esc(workspaceName || '')}</h1>
<table role="presentation" width="100%" cellspacing="6" cellpadding="0"><tr>
${kpi('Demo views', num(c.views), delta(c.views, p.views))}
${kpi('Completion', pct(c.completionRate), '')}
${kpi('Reached 75%', pct(c.reached75Rate), '')}
${kpi('Leads', num(c.leads), delta(c.leads, p.leads))}
</tr></table>
${c.views ? '' : '<p style="font-size:14px;color:#374151">No demo views this week.</p>'}
${table('Top demos', ['Demo', 'Views', 'Completed', 'Reached 75%', 'Leads'], demoRows)}
${table('Accounts engaged', ['Account', 'Visits', 'Score', 'Last seen'], accountRows)}
${table('Where views came from', ['Channel', 'Views', 'Share'], channelRows)}
<p style="margin:28px 0"><a href="${esc(analyticsUrl)}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px">Open analytics</a></p>
<p style="font-size:12px;color:#9ca3af;line-height:1.5">You get this email because weekly digests are on for ${esc(workspaceName || 'your workspace')}. <a href="${esc(unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a></p>
</td></tr></table></td></tr></table></body></html>`

    const lines = [
        `Your week in LiveDemo · ${workspaceName || ''} (${range})`,
        '',
        `Demo views: ${num(c.views)} (${delta(c.views, p.views) || 'no change'})`,
        `Completion: ${pct(c.completionRate)} · Reached 75%: ${pct(c.reached75Rate)}`,
        `Leads: ${num(c.leads)} (${delta(c.leads, p.leads) || 'no change'})`,
        ''
    ]
    if (demoRows.length) lines.push('Top demos:', ...demoRows.map(r => `- ${r[0]}: ${r[1]} views, ${r[2]} completed, ${r[4]} leads`), '')
    if (accountRows.length) lines.push('Accounts engaged:', ...accountRows.map(r => `- ${r[0]}: ${r[1]} visits, score ${r[2]}`), '')
    if (channelRows.length) lines.push('Where views came from:', ...channelRows.map(r => `- ${r[0]}: ${r[1]} (${r[2]})`), '')
    lines.push(`Open analytics: ${analyticsUrl}`, '', `Unsubscribe: ${unsubscribeUrl}`)

    return { subject: subject.slice(0, 200), html, text: lines.join('\n') }
}

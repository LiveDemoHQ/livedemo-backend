import crypto from 'crypto'
import axios from 'axios'
import { seal, open } from './secretBox.js'

// Marketo REST client + lead mapping. Settings live in Workspace.marketo (select: false):
//   { munchkinId, clientId, clientSecret (sealed), fieldMap: [{ source, field }],
//     listId, programId, programStatus, campaignId, connectedAt, lastSyncAt, lastError }
// Marketo answers most errors with HTTP 200 + { success: false, errors: [{ code, message }] }.

export const SECRET_PURPOSE = 'marketo:clientSecret'
const MUNCHKIN_RE = /^\d{3}-[A-Z]{3}-\d{3}$/
const TOKEN_CODES = ['601', '602'] // access token invalid / expired
const RETRY_CODES = ['604', '606', '607', '608', '611', '615'] // timeout, rate / quota limits, busy
const BATCH = 300

// Accepts "123-ABC-456" or the REST endpoint / identity URL copied from Admin > Web Services.
// Only *.mktorest.com hosts can come out of this, so saved settings can't point requests elsewhere.
export function parseMunchkinId(raw) {
    const value = String(raw || '').trim()
    const fromUrl = value.match(/^https:\/\/(\d{3}-[a-z]{3}-\d{3})\.mktorest\.com(\/|$)/i)
    const id = (fromUrl ? fromUrl[1] : value).toUpperCase()
    return MUNCHKIN_RE.test(id) ? id : null
}

const baseUrl = munchkinId => `https://${munchkinId}.mktorest.com`

export const sealSecret = (secret, workspaceId) => seal(secret, SECRET_PURPOSE, String(workspaceId))

// Settings → what the API client needs. null when not connected or the secret doesn't decrypt.
export function credentialsFor(workspace) {
    const m = workspace && workspace.marketo
    if (!m || !m.munchkinId || !m.clientId || !m.clientSecret) return null
    try {
        return { munchkinId: m.munchkinId, clientId: m.clientId, clientSecret: open(m.clientSecret, SECRET_PURPOSE, String(workspace._id)) }
    } catch (err) {
        return null
    }
}

export class MarketoError extends Error {
    constructor(message, { code = '', retryable = false } = {}) {
        super(message)
        this.code = code
        this.retryable = retryable
    }
}

// Tokens last ~1h. Cached per instance + client id; a changed secret is a different cache entry.
const tokens = new Map()
const cacheKey = creds => crypto.createHash('sha256').update(`${creds.munchkinId}\n${creds.clientId}\n${creds.clientSecret}`).digest('hex')

async function fetchToken(creds) {
    const res = await axios.post(`${baseUrl(creds.munchkinId)}/identity/oauth/token`, new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: creds.clientId,
        client_secret: creds.clientSecret
    }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000, maxRedirects: 0, validateStatus: () => true })

    if (res.status === 401 || (res.data && res.data.error)) {
        throw new MarketoError('Marketo rejected the Client ID or Client Secret', { code: 'auth' })
    }
    if (res.status !== 200 || !res.data || !res.data.access_token) {
        throw new MarketoError(`Marketo identity endpoint returned HTTP ${res.status}`, { retryable: res.status >= 500 })
    }
    const entry = { token: res.data.access_token, expiresAt: Date.now() + Math.max(0, (res.data.expires_in || 0) - 60) * 1000 }
    tokens.set(cacheKey(creds), entry)
    return entry.token
}

async function accessToken(creds, { fresh = false } = {}) {
    const cached = tokens.get(cacheKey(creds))
    if (!fresh && cached && cached.expiresAt > Date.now()) return cached.token
    return fetchToken(creds)
}

// One REST call with token refresh on 601/602. Returns the parsed body ({ success, result, ... }).
export async function request(creds, method, path, { params, data } = {}, retried = false) {
    const token = await accessToken(creds, { fresh: retried })
    let res
    try {
        res = await axios({
            method,
            url: `${baseUrl(creds.munchkinId)}${path}`,
            params,
            data,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            timeout: 20000,
            maxRedirects: 0
        })
    } catch (err) {
        const status = err.response && err.response.status
        throw new MarketoError(`Marketo ${path} failed: ${status ? `HTTP ${status}` : err.code || err.message}`, { retryable: !status || status >= 500 || status === 429 })
    }
    const body = res.data || {}
    if (body.success === false) {
        const error = (body.errors && body.errors[0]) || {}
        const code = String(error.code || '')
        if (TOKEN_CODES.includes(code) && !retried) return request(creds, method, path, { params, data }, true)
        throw new MarketoError(`Marketo ${code}: ${error.message || 'request failed'}`, { code, retryable: RETRY_CODES.includes(code) })
    }
    return body
}

export async function testConnection(creds) {
    await accessToken(creds, { fresh: true })
    const body = await request(creds, 'get', '/rest/v1/leads/describe.json')
    return { fieldCount: (body.result || []).length }
}

export async function describeFields(creds) {
    const body = await request(creds, 'get', '/rest/v1/leads/describe.json')
    return (body.result || [])
        .filter(f => f.rest && f.rest.name && !f.rest.readOnly)
        .map(f => ({ name: f.rest.name, label: f.displayName || f.rest.name, type: f.dataType || '' }))
        .sort((a, b) => a.label.localeCompare(b.label))
}

// Paginated asset / list endpoints. Caps at 1000 items: plenty for a picker.
async function listAll(creds, path, params = {}, map) {
    const items = []
    let offset = 0
    let nextPageToken
    for (let page = 0; page < 5; page++) {
        const isAsset = path.startsWith('/rest/asset/')
        const query = isAsset ? { ...params, maxReturn: 200, offset } : { ...params, batchSize: 200, ...(nextPageToken ? { nextPageToken } : {}) }
        const body = await request(creds, 'get', path, { params: query })
        const result = body.result || []
        items.push(...result.map(map))
        if (isAsset ? result.length < 200 : !body.nextPageToken || !result.length) break
        offset += 200
        nextPageToken = body.nextPageToken
    }
    return items
}

export async function listOptions(creds) {
    const [fields, lists, programs, campaigns] = await Promise.all([
        describeFields(creds),
        listAll(creds, '/rest/v1/lists.json', {}, l => ({ id: l.id, name: l.name })),
        listAll(creds, '/rest/asset/v1/programs.json', {}, p => ({ id: p.id, name: p.name, channel: p.channel || '' })),
        listAll(creds, '/rest/v1/campaigns.json', { isTriggerable: true }, c => ({ id: c.id, name: c.name, programName: c.programName || '' }))
    ])
    return { fields, lists, programs, campaigns }
}

// Program channel → status names for the program-status picker
export async function programStatuses(creds, programId) {
    const program = await request(creds, 'get', `/rest/asset/v1/program/${Number(programId)}.json`)
    const channel = program.result && program.result[0] && program.result[0].channel
    if (!channel) return []
    const body = await request(creds, 'get', '/rest/asset/v1/channel/byName.json', { params: { name: channel } })
    const statuses = (body.result && body.result[0] && body.result[0].progressionStatuses) || []
    return statuses.map(s => s.name)
}

const chunks = (arr, size) => Array.from({ length: Math.ceil(arr.length / size) }, (_, i) => arr.slice(i * size, (i + 1) * size))

// createOrUpdate by email. Returns [{ id, status, reasons }] in input order.
export async function upsertLeads(creds, leads) {
    const out = []
    for (const input of chunks(leads, BATCH)) {
        const body = await request(creds, 'post', '/rest/v1/leads.json', { data: { action: 'createOrUpdate', lookupField: 'email', input } })
        out.push(...(body.result || []))
    }
    return out
}

export function addToList(creds, listId, leadIds) {
    return request(creds, 'post', `/rest/v1/lists/${Number(listId)}/leads.json`, { data: { input: leadIds.map(id => ({ id })) } })
}

export function setProgramStatus(creds, programId, status, leadIds) {
    return request(creds, 'post', `/rest/v1/programs/${Number(programId)}/members/status.json`, {
        data: { statusName: status, input: leadIds.map(leadId => ({ leadId })) }
    })
}

// The campaign needs a "Campaign is Requested" trigger with source "Web Service API".
export function triggerCampaign(creds, campaignId, leadIds, tokens = []) {
    const input = { leads: leadIds.map(id => ({ id })) }
    if (tokens.length) input.tokens = tokens
    return request(creds, 'post', `/rest/v1/campaigns/${Number(campaignId)}/trigger.json`, { data: { input } })
}

// ---- Field mapping ---------------------------------------------------------

// What a LiveDemo lead can provide. Any other key in a form's data (custom fields) is also a valid source.
export const SOURCES = [
    { key: 'email', label: 'Email' },
    { key: 'firstName', label: 'First name' },
    { key: 'lastName', label: 'Last name' },
    { key: 'fullName', label: 'Full name' },
    { key: 'company', label: 'Company' },
    { key: 'website', label: 'Website' },
    { key: 'phone', label: 'Phone' },
    { key: 'title', label: 'Job title' },
    { key: 'demoName', label: 'Demo or agent name' },
    { key: 'leadSource', label: 'Lead source ("LiveDemo")' },
    { key: 'country', label: 'Country (from IP)' },
    { key: 'pageUrl', label: 'Page URL' },
    { key: 'referrer', label: 'Referrer' },
    { key: 'utm_source', label: 'UTM source' },
    { key: 'utm_medium', label: 'UTM medium' },
    { key: 'utm_campaign', label: 'UTM campaign' },
    { key: 'utm_term', label: 'UTM term' },
    { key: 'utm_content', label: 'UTM content' },
    { key: 'agentIntent', label: 'Agent: buying intent' },
    { key: 'agentSummary', label: 'Agent: conversation summary' },
    { key: 'qualified', label: 'Agent: qualified (true/false)' },
    { key: 'replayUrl', label: 'Session replay URL' },
    // Demo reporting (helpers/analytics/*). The score is re-sent when it changes (helpers/analytics/engagementSync.js)
    { key: 'engagementScore', label: 'LiveDemo engagement score (0-100)' },
    { key: 'demoProgress', label: 'Demo progress % (furthest step)' },
    { key: 'channel', label: 'Demo channel (email, social, search…)' },
    { key: 'linkName', label: 'Personalized link name' }
]

export const DEFAULT_FIELD_MAP = [
    { source: 'firstName', field: 'firstName' },
    { source: 'lastName', field: 'lastName' },
    { source: 'company', field: 'company' },
    { source: 'phone', field: 'phone' },
    { source: 'title', field: 'title' },
    { source: 'website', field: 'website' }
]

const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,79}$/
export const isValidFieldMap = map => Array.isArray(map) && map.length <= 50 && map.every(entry =>
    entry && typeof entry.source === 'string' && entry.source.length > 0 && entry.source.length <= 80 &&
    typeof entry.field === 'string' && FIELD_NAME_RE.test(entry.field) && entry.field !== 'email' && entry.field !== 'id')

function splitName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean)
    return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') }
}

const pick = (obj, ...keys) => {
    for (const key of keys) {
        const value = obj && obj[key]
        if (value !== undefined && value !== null && value !== '') return value
    }
    return undefined
}

// Flat source values from a workspace event + the full lead document (form data / agent fields).
// event: { type, data } as built by workspaceEvents (demoPayload / sessionPayload).
export function leadSourceValues(event, leadDoc) {
    const data = (event && event.data) || {}
    const s = data.session || {}
    const formData = (leadDoc && leadDoc.data) || {}
    const facts = { ...(s.fields || {}), ...formData }
    const name = pick(facts, 'name', 'fullName', 'full_name') || pick(data.lead || {}, 'name') || ''
    const split = splitName(name)
    const utm = s.utm || {}

    const values = {
        ...facts,
        email: String(pick(facts, 'email') || pick(data.lead || {}, 'email') || '').trim().toLowerCase(),
        fullName: name,
        firstName: pick(facts, 'firstName', 'first_name', 'firstname') || split.firstName,
        lastName: pick(facts, 'lastName', 'last_name', 'lastname') || split.lastName,
        company: pick(facts, 'company', 'companyName', 'company_name', 'organization'),
        website: pick(facts, 'website', 'companyWebsite', 'url'),
        phone: pick(facts, 'phone', 'phoneNumber', 'phone_number'),
        title: pick(facts, 'title', 'jobTitle', 'job_title', 'role'),
        demoName: (data.demo && data.demo.name) || s.agentName || '',
        leadSource: 'LiveDemo',
        country: s.country || (data.session && data.session.country) || '',
        pageUrl: s.pageUrl || '',
        referrer: s.referrer || '',
        agentIntent: s.intent || '',
        agentSummary: s.summary || '',
        qualified: s.qualified === undefined ? undefined : !!s.qualified,
        replayUrl: s.replayUrl || '',
        engagementScore: Number.isFinite(s.engagementScore) ? s.engagementScore : (data.lead && Number.isFinite(data.lead.engagementScore) ? data.lead.engagementScore : undefined),
        demoProgress: Number.isFinite(s.progress) ? s.progress : undefined,
        channel: s.channel || '',
        linkName: s.linkName || ''
    }
    ;['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach((key) => {
        values[key] = pick(facts, key) || utm[key] || utm[key.replace('utm_', '')] || ''
    })
    return values
}

// → Marketo lead input ({ email, <field>: value }) or null without a valid email
export function buildMarketoLead(values, fieldMap = DEFAULT_FIELD_MAP) {
    const email = values.email
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null
    const lead = { email }
    for (const { source, field } of fieldMap) {
        let value = values[source]
        if (value === undefined || value === null || value === '') continue
        if (typeof value === 'object') continue
        if (typeof value === 'string') value = value.slice(0, 2000)
        lead[field] = value
    }
    return lead
}

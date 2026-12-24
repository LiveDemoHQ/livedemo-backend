import axios from 'axios'
import enqueueJob from '../enqueueJob.js'
import { credentialsFor, upsertLeads } from '../marketo.js'
import { getHubspotAccessToken, upsertHubspotContact } from '../hubspot.js'
import { DAY_MS } from './queries.js'

import logger from '../logger.js'

// Pushes a lead's engagement score (0–100, best of its demo sessions) to the CRM:
//   Marketo: whichever lead field the workspace mapped the 'engagementScore' source to (Settings > Marketo).
//   HubSpot: contact property livedemo_engagement_score, created on first use (scope crm.schemas.contacts.write).
// A sweep (queueEngagementSyncs) sends each session's score once it has been idle for 10 minutes,
// so a visit that is still playing doesn't push on every 3.5 s event batch.

export const HUBSPOT_PROPERTY = 'livedemo_engagement_score'
const HUBSPOT_API = 'https://api.hubapi.com'
const IDLE_MS = 10 * 60 * 1000
const RETRY = { attempts: { count: 5, delay: 60000, strategy: 'exponential' } }

const retryable = err => Object.assign(err, { retryable: true })

// ---- Marketo --------------------------------------------------------------

async function syncMarketoScore(Models, workspaceId, lead, score) {
    const workspace = await Models.Workspace.findById(workspaceId).select('integrations +marketo').lean()
    if (!workspace || !workspace.integrations || !workspace.integrations.marketo) return 'not connected'
    const fields = ((workspace.marketo && workspace.marketo.fieldMap) || [])
        .filter(entry => entry && entry.source === 'engagementScore' && entry.field)
        .map(entry => entry.field)
    if (!fields.length) return 'score not mapped'
    const creds = credentialsFor(workspace)
    if (!creds) return 'no credentials'

    const input = { email: String((lead.data && lead.data.email) || '').trim().toLowerCase() }
    fields.forEach((field) => {
        input[field] = score
    })
    try {
        const [result] = await upsertLeads(creds, [input])
        if (!result || result.status === 'skipped' || !result.id) {
            const reason = (result && result.reasons && result.reasons[0] && result.reasons[0].message) || 'lead skipped'
            await Models.Workspace.updateOne({ _id: workspaceId }, { $set: { 'marketo.lastError': `Engagement score not saved: ${reason}`.slice(0, 300), 'marketo.lastErrorAt': new Date() } })
            return reason
        }
        await Models.Workspace.updateOne({ _id: workspaceId }, { $set: { 'marketo.lastSyncAt': new Date() } })
        return 'ok'
    } catch (err) {
        if (err.retryable) throw err
        await Models.Workspace.updateOne({ _id: workspaceId }, { $set: { 'marketo.lastError': `Engagement score: ${err.message}`.slice(0, 300), 'marketo.lastErrorAt': new Date() } })
        return err.message
    }
}

// ---- HubSpot --------------------------------------------------------------

const ensuredProperty = new Map() // workspaceId -> expiry; re-checked hourly in case someone deletes it in HubSpot

async function hubspotCall(accessToken, method, path, data) {
    try {
        const res = await axios({
            method,
            url: `${HUBSPOT_API}${path}`,
            data,
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            timeout: 15000,
            validateStatus: () => true
        })
        if (res.status === 429 || res.status >= 500) throw retryable(new Error(`HubSpot ${path}: HTTP ${res.status}`))
        return res
    } catch (err) {
        if (err.retryable) throw err
        throw retryable(new Error(`HubSpot ${path}: ${err.code || err.message}`))
    }
}

export async function ensureHubspotScoreProperty(workspaceId, accessToken) {
    const key = String(workspaceId)
    if ((ensuredProperty.get(key) || 0) > Date.now()) return true
    const found = await hubspotCall(accessToken, 'get', `/crm/v3/properties/contacts/${HUBSPOT_PROPERTY}`)
    if (found.status === 200) {
        ensuredProperty.set(key, Date.now() + 60 * 60 * 1000)
        return true
    }
    if (found.status !== 404) throw new Error(`HubSpot property lookup: HTTP ${found.status}`)
    const created = await hubspotCall(accessToken, 'post', '/crm/v3/properties/contacts', {
        name: HUBSPOT_PROPERTY,
        label: 'LiveDemo engagement score',
        description: '0-100 from LiveDemo: demo progress, time, CTA clicks, lead form and return visits',
        groupName: 'contactinformation',
        type: 'number',
        fieldType: 'number'
    })
    if (created.status !== 201 && created.status !== 409) throw new Error(`HubSpot property create: HTTP ${created.status}`)
    ensuredProperty.set(key, Date.now() + 60 * 60 * 1000)
    return true
}

async function syncHubspotScore(Models, workspaceId, lead, score) {
    const accessToken = await getHubspotAccessToken(Models, workspaceId)
    if (!accessToken) return 'not connected'
    const email = String((lead.data && lead.data.email) || '').trim().toLowerCase()
    try {
        await ensureHubspotScoreProperty(workspaceId, accessToken)
        let contactId = lead.hubspotContactId
        if (!contactId) {
            contactId = await upsertHubspotContact(accessToken, { email, name: lead.data && lead.data.name })
            if (contactId) await Models.Lead.updateOne({ _id: lead._id }, { $set: { hubspotContactId: String(contactId) } })
        }
        if (!contactId) return 'no contact'
        const res = await hubspotCall(accessToken, 'patch', `/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`, {
            properties: { [HUBSPOT_PROPERTY]: String(score) }
        })
        if (res.status >= 300) return `HTTP ${res.status}`
        return 'ok'
    } catch (err) {
        if (err.retryable) throw err
        // upsertHubspotContact throws axios errors: rate limits and outages are worth a retry
        const status = err.response && err.response.status
        if (status === 429 || status >= 500) throw retryable(err)
        logger.error('HubSpot engagement score sync failed', { eventName: 'HUBSPOT_ENGAGEMENT_SYNC_FAILED', err: err.message })
        return err.message
    }
}

// ---- Job + sweep ------------------------------------------------------------

// monq job { workspaceId, leadId }. Throws only on retryable errors, after trying both CRMs.
export async function syncEngagementScore(Models, { workspaceId, leadId }) {
    const lead = await Models.Lead.findOne({ _id: leadId, workspaceId }).lean()
    const email = lead && lead.data && lead.data.email
    if (!email) return { skipped: 'no lead email' }
    const score = Math.max(0, Math.min(100, Math.round(lead.engagementScore || 0)))

    const results = {}
    let retryError = null
    for (const [name, run] of [['marketo', syncMarketoScore], ['hubspot', syncHubspotScore]]) {
        try {
            results[name] = await run(Models, workspaceId, lead, score)
        } catch (err) {
            results[name] = err.message
            if (err.retryable) retryError = err
        }
    }
    if (retryError) throw retryError
    return { score, ...results }
}

// Every few minutes from the jobs-server. Claims each session (engagementSyncedScore) before queueing.
export async function queueEngagementSyncs(Models, now = Date.now()) {
    const due = { $expr: { $gt: ['$engagementScore', { $ifNull: ['$engagementSyncedScore', -1] }] } }
    const sessions = await Models.Session.find({
        leadId: { $type: 'objectId' },
        updatedAt: { $lt: new Date(now - IDLE_MS), $gt: new Date(now - 3 * DAY_MS) },
        ...due
    }).select('_id workspaceId leadId engagementScore').limit(200).lean()
    if (!sessions.length) return 0

    const workspaceIds = [...new Set(sessions.map(s => String(s.workspaceId)))]
    const withCrm = new Set((await Models.Workspace.find({
        _id: { $in: workspaceIds },
        $or: [{ 'integrations.hubspot': true }, { 'integrations.marketo': true }]
    }).select('_id').lean()).map(w => String(w._id)))

    const queuedLeads = new Set()
    for (const session of sessions) {
        const claimed = await Models.Session.updateOne({ _id: session._id, ...due }, { $set: { engagementSyncedScore: session.engagementScore } })
        const leadKey = String(session.leadId)
        if (!claimed.modifiedCount || !withCrm.has(String(session.workspaceId)) || queuedLeads.has(leadKey)) continue
        queuedLeads.add(leadKey)
        await enqueueJob('analytics', 'syncEngagementScore', { workspaceId: String(session.workspaceId), leadId: leadKey }, RETRY)
    }
    return queuedLeads.size
}

import crypto from 'crypto'
import ENV from '../../envServer.js'
import { normalizeAttribution, hostOf } from './attribution.js'
import { accountFromIp, accountFromEmail, formCompany } from './accounts.js'
import { engagementScore } from './engagement.js'
import { DAY_MS } from './queries.js'

import logger from '../logger.js'

// Reporting fields on demo Sessions: set at session start (postStorySession), refreshed per event batch
// (postStorySessionEvents) and when a lead form is sent (postLeadsForm). Nothing here may fail the visit.

const KNOWN_VISITOR_DAYS = 90
const LINK_ID_RE = /^[A-Za-z0-9_-]{6,40}$/

// Same visitor across visits, without a cookie: workspace + IP + browser. The raw IP is on the session already.
export function visitorKeyFor(workspaceId, ip, userAgent) {
    if (!ip) return null
    return crypto.createHash('sha256')
        .update(`${workspaceId}|${String(ip).trim()}|${String(userAgent || '').slice(0, 300)}`)
        .digest('hex')
        .slice(0, 32)
}

function ownHostsFor(workspace) {
    const hosts = ['livedemo.ai', hostOf(ENV.SERVER_URL), hostOf(ENV.STORIES_API), hostOf(ENV.LIVE_DOMAIN_STORIES_API)]
    if (workspace && workspace.customDomain && workspace.customDomain.hostname) hosts.push(String(workspace.customDomain.hostname).toLowerCase())
    return hosts.filter(Boolean)
}

// Adds attribution, link, visitor and account fields to a new session object (mutates and returns it)
export async function enrichNewSession(Models, sessionObj, { body = {}, workspaceId, storyId, ip, userAgent }) {
    try {
        const workspace = await Models.Workspace.findById(workspaceId).select('customDomain.hostname').lean()
        let link = null
        if (typeof body.linkId === 'string' && LINK_ID_RE.test(body.linkId)) {
            link = await Models.Link.findOne({ _id: body.linkId, storyId, workspaceId }).select('_id name variables').lean()
        }
        const attribution = normalizeAttribution({
            utm: body.utm,
            referrer: body.referrer,
            pageUrl: body.pageUrl,
            linkId: link ? link._id : null,
            crmRef: body.crmRef,
            ownHosts: ownHostsFor(workspace)
        })
        if (Object.keys(attribution.utm).length) sessionObj.utm = attribution.utm
        else delete sessionObj.utm
        sessionObj.referrer = attribution.referrer || undefined
        sessionObj.referrerHost = attribution.referrerHost || undefined
        sessionObj.pageUrl = attribution.pageUrl || undefined
        sessionObj.pageHost = attribution.pageHost || undefined
        sessionObj.channel = attribution.channel
        if (link) {
            sessionObj.linkId = String(link._id)
            sessionObj.linkName = String(link.name || '').slice(0, 120)
            const variables = (link.variables || []).filter(v => v && v.name).slice(0, 30)
            if (variables.length) {
                sessionObj.linkVariables = variables.map(v => ({ name: String(v.name).slice(0, 80), value: String(v.value || '').slice(0, 300) }))
            }
        }

        const ipAccount = accountFromIp(sessionObj.clientIpData && sessionObj.clientIpData.connection)
        if (ipAccount) sessionObj.account = ipAccount

        const visitorKey = visitorKeyFor(workspaceId, ip, userAgent)
        if (visitorKey) {
            sessionObj.visitorKey = visitorKey
            const since = Date.now() - KNOWN_VISITOR_DAYS * DAY_MS
            const [previousVisits, knownLeadSession] = await Promise.all([
                Models.Session.countDocuments({ workspaceId, visitorKey, type: { $ne: 'agent' } }, { limit: 50 }),
                Models.Session.findOne({ workspaceId, visitorKey, leadId: { $ne: null }, startTimestamp: { $gte: since } })
                    .sort({ startTimestamp: -1 }).select('leadId account').lean()
            ])
            sessionObj.visitNumber = previousVisits + 1
            // A returning lead: the new visit belongs to the same person and company
            if (knownLeadSession) {
                sessionObj.leadId = knownLeadSession.leadId
                if (knownLeadSession.account && knownLeadSession.account.source === 'email') sessionObj.account = knownLeadSession.account
            }
        }
        sessionObj.engagementScore = engagementScore(sessionObj)
    } catch (err) {
        logger.error('Session enrichment failed', { eventName: 'ANALYTICS_ENRICH_SESSION_FAILED', err: err.message })
    }
    return sessionObj
}

// Recomputes the score after a progress update; mirrors it onto the lead (best session wins)
export async function refreshEngagementScore(Models, session) {
    if (!session) return null
    const score = engagementScore(session)
    if (score !== session.engagementScore) {
        await Models.Session.updateOne({ _id: session._id }, { $set: { engagementScore: score } })
    }
    if (session.leadId) {
        await Models.Lead.updateOne({ _id: session.leadId }, { $max: { engagementScore: score } })
    }
    return score
}

// Lead form sent during a visit: tie the session to the lead, name the account from the email,
// and give earlier anonymous visits from the same browser the same account.
export async function attachLeadToSession(Models, lead, sessionId) {
    try {
        if (!lead || !sessionId || !/^[a-f0-9]{24}$/i.test(String(sessionId))) return null
        const session = await Models.Session.findOne({ _id: sessionId, workspaceId: lead.workspaceId }).lean()
        if (!session) return null
        if (lead.storyId && session.storyId && String(lead.storyId) !== String(session.storyId)) return null

        const data = lead.data || {}
        const account = accountFromEmail(data.email, { company: formCompany(data) })
        const $set = { leadId: lead._id }
        if (account) $set.account = account
        else if (!session.account && formCompany(data)) $set.account = { name: formCompany(data), source: 'form' }

        const updated = await Models.Session.findOneAndUpdate({ _id: session._id }, { $set }, { returnDocument: 'after' }).lean()
        const score = engagementScore(updated)
        await Promise.all([
            Models.Session.updateOne({ _id: session._id }, { $set: { engagementScore: score } }),
            Models.Lead.updateOne({ _id: lead._id }, {
                $max: { engagementScore: score },
                ...(account ? { $set: { account: { domain: account.domain, name: account.name } } } : {})
            })
        ])
        if (account && session.visitorKey) {
            await Models.Session.updateMany({
                workspaceId: lead.workspaceId,
                visitorKey: session.visitorKey,
                _id: { $ne: session._id },
                startTimestamp: { $gte: Date.now() - KNOWN_VISITOR_DAYS * DAY_MS },
                $or: [{ 'account.domain': null }, { 'account.source': 'ip' }]
            }, { $set: { account } })
        }
        return { ...updated, engagementScore: score }
    } catch (err) {
        logger.error('Attach lead to session failed', { eventName: 'ANALYTICS_ATTACH_LEAD_FAILED', err: err.message })
        return null
    }
}

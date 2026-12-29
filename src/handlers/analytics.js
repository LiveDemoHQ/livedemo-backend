import mongoose from 'mongoose'
import helpers from '../helpers/livedemoHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import { sendJson, sendError, httpError, CORS_HEADERS } from '../helpers/agent/http.js'
import { CHANNELS, attributionFilter } from '../helpers/analytics/attribution.js'
import { rangeFor, demoSessionsMatch, PROGRESS_EXPR, REACHED_75_EXPR, isObjectId } from '../helpers/analytics/queries.js'
import { storySteps, computeFunnel } from '../helpers/analytics/funnel.js'
import { progressOf, furthestStep } from '../helpers/analytics/progress.js'
import { accountFromEmail, formCompany, registrableDomain } from '../helpers/analytics/accounts.js'
import { toCsv } from '../helpers/analytics/csv.js'
import { pageOf, slicePage, sortOf, sortRows } from '../helpers/analytics/paging.js'
import { digestSettingsOf, RECIPIENTS, sendDigest, readDigestToken } from '../helpers/analytics/digest.js'

// /workspaces/:workspaceId/analytics/* — demo reporting beyond the Sessions table:
// attribution breakdown + filter options, per-demo step funnel and completion histogram, accounts and
// account timelines, sessions CSV, and the weekly digest settings. Advanced reports follow the plan's
// "Advanced Demo Insights" flag on the server, not only in the UI.

const { ObjectId } = mongoose.Types

const wrap = fn => (req, res) => fn(req, res).catch(error => sendError(res, error))

async function auth(req, { advanced = false } = {}) {
    const { Models } = req.mongo
    const { authUser } = await helpers.authReq(req, Models)
    helpers.validateUserHasAccessToWorkspace(authUser, req.params.workspaceId)
    if (advanced && !(authUser.featureFlags && authUser.featureFlags.advanceInsights)) {
        httpError(ResponseCodes['403_FORBIDDEN'], 'Upgrade to unlock Advanced Demo Insights')
    }
    return authUser
}

const rate = (part, total) => (total ? part / total : 0)
const countIds = list => (list || []).filter(Boolean).length

// ---- Attribution ------------------------------------------------------------

const DIMENSIONS = {
    channel: '$channel',
    utm_source: '$utm.utm_source',
    utm_medium: '$utm.utm_medium',
    utm_campaign: '$utm.utm_campaign',
    utm_content: '$utm.utm_content',
    referrerHost: '$referrerHost',
    pageHost: '$pageHost',
    link: '$linkName',
    country: '$clientIpData.country'
}

const attribution = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const dimension = DIMENSIONS[req.query.dimension] ? req.query.dimension : 'channel'
    const range = rangeFor(req.query.viewType)
    const match = demoSessionsMatch(req.params.workspaceId, range, req.query)

    const rows = await Models.Session.aggregate([
        { $match: match },
        {
            $group: {
                // Sessions recorded before attribution existed have no channel: they count as direct
                _id: dimension === 'channel' ? { $ifNull: ['$channel', 'direct'] } : { $ifNull: [DIMENSIONS[dimension], null] },
                sessions: { $sum: 1 },
                completed: { $sum: { $cond: [{ $eq: ['$didComplete', true] }, 1, 0] } },
                reached75: { $sum: REACHED_75_EXPR },
                leads: { $addToSet: '$leadId' },
                visitors: { $addToSet: '$visitorKey' },
                scoreSum: { $sum: { $ifNull: ['$engagementScore', 0] } }
            }
        },
        { $sort: { sessions: -1 } },
        { $limit: 5000 }
    ]).allowDiskUse(true)

    const total = rows.reduce((sum, row) => sum + row.sessions, 0)
    const list = rows.map(row => ({
            key: row._id === null || row._id === '' ? '(none)' : String(row._id),
            label: dimension === 'channel' ? (CHANNELS[row._id] || String(row._id)) : (row._id ? String(row._id) : '(none)'),
            sessions: row.sessions,
            share: rate(row.sessions, total),
            visitors: countIds(row.visitors),
            completionRate: rate(row.completed, row.sessions),
            reached75Rate: rate(row.reached75, row.sessions),
            leads: countIds(row.leads),
            avgScore: row.sessions ? Math.round(row.scoreSum / row.sessions) : 0
        }))
    const sort = sortOf(req.query, ['sessions', 'reached75Rate', 'completionRate', 'leads', 'avgScore', 'visitors'], 'sessions')
    sendJson(res, {
        dimension,
        viewType: req.query.viewType || '30D',
        total,
        ...slicePage(sortRows(list, sort), pageOf(req.query, { size: 8 }))
    })
})

// Values for the Analytics page filter dropdowns, from the selected period only
const filters = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const range = rangeFor(req.query.viewType)
    const match = demoSessionsMatch(req.params.workspaceId, range, {})
    const top = (field, limit = 50) => [
        { $match: { [field]: { $type: 'string', $ne: '' } } },
        { $group: { _id: `$${field}`, sessions: { $sum: 1 } } },
        { $sort: { sessions: -1 } },
        { $limit: limit }
    ]
    const [facets] = await Models.Session.aggregate([
        { $match: match },
        {
            $facet: {
                channel: [{ $group: { _id: { $ifNull: ['$channel', 'direct'] }, sessions: { $sum: 1 } } }, { $sort: { sessions: -1 } }],
                utm_source: top('utm.utm_source'),
                utm_medium: top('utm.utm_medium'),
                utm_campaign: top('utm.utm_campaign'),
                referrerHost: top('referrerHost'),
                country: top('clientIpData.country', 250),
                pageHost: top('pageHost'),
                linkId: [
                    { $match: { linkId: { $type: 'string' } } },
                    { $group: { _id: '$linkId', name: { $first: '$linkName' }, sessions: { $sum: 1 } } },
                    { $sort: { sessions: -1 } },
                    { $limit: 50 }
                ]
            }
        }
    ]).allowDiskUse(true)

    const out = {}
    Object.entries(facets || {}).forEach(([key, list]) => {
        out[key] = list.map(item => ({
            value: String(item._id),
            label: key === 'channel' ? (CHANNELS[item._id] || String(item._id)) : key === 'linkId' ? (item.name || String(item._id)) : String(item._id),
            sessions: item.sessions
        }))
    })
    sendJson(res, out)
})

// ---- Funnel -----------------------------------------------------------------

const MAX_FUNNEL_SESSIONS = 20000

const funnel = wrap(async (req, res) => {
    await auth(req, { advanced: true })
    const { Models } = req.mongo
    const { workspaceId, storyId } = req.params
    if (!isObjectId(storyId)) httpError(ResponseCodes['400_BAD_REQUEST'], 'Invalid demo id')

    const story = await Models.Story.findOne({ _id: storyId, workspaceId, deletedAt: null })
        .select('name screens')
        .populate({ path: 'screens', select: '_id name type index steps.view', options: { sort: { index: 1 } } })
        .lean()
    if (!story) httpError(ResponseCodes['404_NOT_FOUND'], 'Demo not found')

    const steps = storySteps(story.screens || [])
    const range = rangeFor(req.query.viewType)
    const sessions = await Models.Session.find({ ...demoSessionsMatch(workspaceId, range, req.query), storyId: story._id })
        .select('stepsCount maxStepIndex dropOffStep didComplete stepTimeMs')
        .sort({ startTimestamp: -1 })
        .limit(MAX_FUNNEL_SESSIONS)
        .lean()

    const result = computeFunnel(sessions, { stepCount: steps.length })
    sendJson(res, {
        demo: { _id: String(story._id), name: story.name || '' },
        viewType: req.query.viewType || '30D',
        sampled: sessions.length === MAX_FUNNEL_SESSIONS,
        ...result,
        steps: steps.map((step, i) => ({ ...step, ...(result.steps[i] || {}) }))
    })
})

// ---- Accounts -----------------------------------------------------------------

const accounts = wrap(async (req, res) => {
    await auth(req, { advanced: true })
    const { Models } = req.mongo
    const { workspaceId } = req.params
    const viewType = req.query.viewType || '7D'
    const range = rangeFor(viewType)

    const rows = await Models.Session.aggregate([
        { $match: { ...demoSessionsMatch(workspaceId, range, req.query), 'account.domain': { $type: 'string' } } },
        { $sort: { startTimestamp: -1 } },
        {
            $group: {
                _id: '$account.domain',
                name: { $first: '$account.name' },
                sources: { $addToSet: '$account.source' },
                sessions: { $sum: 1 },
                demos: { $addToSet: '$storyId' },
                visitors: { $addToSet: '$visitorKey' },
                leads: { $addToSet: '$leadId' },
                lastSeen: { $max: '$startTimestamp' },
                firstSeen: { $min: '$startTimestamp' },
                topScore: { $max: { $ifNull: ['$engagementScore', 0] } },
                avgProgress: { $avg: PROGRESS_EXPR },
                completed: { $sum: { $cond: [{ $eq: ['$didComplete', true] }, 1, 0] } },
                country: { $first: '$clientIpData.country' },
                lastStoryId: { $first: '$storyId' }
            }
        },
        { $sort: { topScore: -1, lastSeen: -1 } },
        { $limit: 5000 }
    ]).allowDiskUse(true)

    const byDomain = new Map(rows.map(row => [row._id, {
        domain: row._id,
        name: row.name || row._id,
        sources: row.sources.filter(Boolean),
        sessions: row.sessions,
        demos: countIds(row.demos),
        visitors: countIds(row.visitors),
        leadIds: new Set(row.leads.filter(Boolean).map(String)),
        lastSeen: row.lastSeen,
        firstSeen: row.firstSeen,
        topScore: row.topScore,
        avgProgress: row.avgProgress || 0,
        completed: row.completed,
        country: row.country || '',
        lastStoryId: row.lastStoryId ? String(row.lastStoryId) : null
    }]))

    // Leads in the period with a business email (agent leads too), even without a demo visit in range.
    // Attribution filters describe demo visits, so leads only join an unfiltered view.
    const filtered = Object.keys(attributionFilter(req.query)).length > 0
    if (!filtered) {
        const leads = await Models.Lead.find({ workspaceId, createdAt: { $gte: new Date(range.start) } })
            .select('data createdAt engagementScore')
            .sort({ createdAt: -1 })
            .limit(5000)
            .lean()
        for (const lead of leads) {
            const account = accountFromEmail(lead.data && lead.data.email, { company: formCompany(lead.data || {}) })
            if (!account) continue
            const seenAt = new Date(lead.createdAt).getTime()
            const entry = byDomain.get(account.domain) || {
                domain: account.domain,
                name: account.name,
                sources: [],
                sessions: 0,
                demos: 0,
                visitors: 0,
                leadIds: new Set(),
                lastSeen: seenAt,
                firstSeen: seenAt,
                topScore: 0,
                avgProgress: 0,
                completed: 0,
                country: '',
                lastStoryId: null
            }
            entry.leadIds.add(String(lead._id))
            if (!entry.sources.includes('email')) entry.sources.push('email')
            entry.lastSeen = Math.max(entry.lastSeen || 0, seenAt)
            entry.firstSeen = Math.min(entry.firstSeen || seenAt, seenAt)
            entry.topScore = Math.max(entry.topScore, lead.engagementScore || 0)
            byDomain.set(account.domain, entry)
        }
    }

    const list = [...byDomain.values()]
    // New = no visit from this account before the period
    const domains = list.map(a => a.domain)
    const seenBefore = domains.length
        ? new Set(await Models.Session.distinct('account.domain', {
            workspaceId: new ObjectId(String(workspaceId)),
            'account.domain': { $in: domains },
            startTimestamp: { $lt: range.start }
        }))
        : new Set()

    const storyIds = [...new Set(list.map(a => a.lastStoryId).filter(Boolean))]
    const stories = storyIds.length ? await Models.Story.find({ _id: { $in: storyIds } }).select('name').lean() : []
    const storyNames = new Map(stories.map(s => [String(s._id), s.name]))

    const out = list
        .map(({ leadIds, lastStoryId, ...rest }) => ({
            ...rest,
            leads: leadIds.size,
            isNew: !seenBefore.has(rest.domain),
            lastDemo: lastStoryId ? (storyNames.get(lastStoryId) || '') : ''
        }))
        .sort((a, b) => (b.lastSeen - a.lastSeen))
    const sort = sortOf(req.query, ['topScore', 'sessions', 'lastSeen', 'leads', 'name', 'avgProgress', 'demos'], 'topScore')

    sendJson(res, {
        viewType,
        totals: {
            accounts: out.length,
            newAccounts: out.filter(a => a.isNew).length,
            withLeads: out.filter(a => a.leads).length,
            hot: out.filter(a => a.topScore >= 70).length
        },
        ...slicePage(sortRows([...out], sort), pageOf(req.query, { size: 25 }))
    })
})

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const accountTimeline = wrap(async (req, res) => {
    await auth(req, { advanced: true })
    const { Models } = req.mongo
    const { workspaceId } = req.params
    const domain = registrableDomain(req.params.domain)
    if (!domain) httpError(ResponseCodes['400_BAD_REQUEST'], 'Invalid account domain')
    const range = rangeFor(req.query.viewType || '90D')

    const sessions = await Models.Session.find({
        workspaceId,
        'account.domain': domain,
        startTimestamp: { $gte: range.start },
        type: { $ne: 'agent' },
        agentSessionId: null
    })
        .select('storyId startTimestamp duration stepsCount maxStepIndex dropOffStep didComplete engagementScore channel utm referrerHost pageHost linkName visitNumber leadId account clientIpData.country clientIpData.city')
        .sort({ startTimestamp: -1 })
        .limit(2000)
        .populate('storyId', 'name')
        .lean()

    const leadIds = [...new Set(sessions.map(s => s.leadId && String(s.leadId)).filter(Boolean))]
    const leads = await Models.Lead.find({
        workspaceId,
        createdAt: { $gte: new Date(range.start) },
        $or: [
            ...(leadIds.length ? [{ _id: { $in: leadIds } }] : []),
            { 'account.domain': domain },
            { 'data.email': { $regex: `@([a-z0-9-]+\\.)*${escapeRegex(domain)}$`, $options: 'i' } }
        ]
    })
        .select('data createdAt storyId agentId engagementScore')
        .populate('storyId', 'name')
        .populate('agentId', 'name')
        .sort({ createdAt: -1 })
        .limit(500)
        .lean()

    const name = (sessions.find(s => s.account && s.account.name) || {}).account?.name
        || (leads.length && accountFromEmail(leads[0].data && leads[0].data.email, { company: formCompany(leads[0].data || {}) })?.name)
        || domain

    const visits = sessions.map(s => ({
        type: 'visit',
        at: s.startTimestamp,
        sessionId: String(s._id),
        storyId: s.storyId && s.storyId._id ? String(s.storyId._id) : null,
        demoName: (s.storyId && s.storyId.name) || 'Deleted demo',
        durationMs: s.duration || 0,
        progress: progressOf(s),
        furthestStep: furthestStep(s) + 1,
        stepsCount: s.stepsCount || 0,
        completed: !!s.didComplete,
        score: s.engagementScore || 0,
        channel: s.channel || 'direct',
        campaign: (s.utm && s.utm.utm_campaign) || '',
        source: (s.utm && s.utm.utm_source) || s.referrerHost || '',
        linkName: s.linkName || '',
        visitNumber: s.visitNumber || 1,
        leadId: s.leadId ? String(s.leadId) : null,
        location: [s.clientIpData && s.clientIpData.city, s.clientIpData && s.clientIpData.country].filter(Boolean).join(', ')
    }))
    const leadEvents = leads.map(l => ({
        type: 'lead',
        at: new Date(l.createdAt).getTime(),
        leadId: String(l._id),
        name: (l.data && l.data.name) || '',
        email: (l.data && l.data.email) || '',
        from: (l.storyId && l.storyId.name) || (l.agentId && l.agentId.name) || '',
        score: l.engagementScore || 0
    }))

    sendJson(res, {
        account: { domain, name },
        viewType: req.query.viewType || '90D',
        visits: visits.length,
        leads: leadEvents.length,
        topScore: Math.max(0, ...visits.map(v => v.score), ...leadEvents.map(l => l.score)),
        ...slicePage([...visits, ...leadEvents].sort((a, b) => b.at - a.at), pageOf(req.query, { size: 20 }))
    })
})

// ---- Sessions CSV --------------------------------------------------------------

const MAX_CSV_ROWS = 50000

const sessionsCsv = wrap(async (req, res) => {
    await auth(req, { advanced: true })
    const { Models } = req.mongo
    const range = rangeFor(req.query.viewType)
    const sessions = await Models.Session.find(demoSessionsMatch(req.params.workspaceId, range, req.query))
        .select('storyId startTimestamp duration stepsCount maxStepIndex dropOffStep didComplete eventsClickCount ctaClicks engagementScore visitNumber channel utm referrer pageUrl linkName linkVariables account leadId clientIpData.country clientIpData.city')
        .sort({ startTimestamp: -1 })
        .limit(MAX_CSV_ROWS)
        .populate('storyId', 'name')
        .populate('leadId', 'data.email data.name')
        .lean()

    const utm = key => s => (s.utm && s.utm[key]) || ''
    const columns = [
        { label: 'Session ID', value: s => String(s._id) },
        { label: 'Started (UTC)', value: s => (s.startTimestamp ? new Date(s.startTimestamp).toISOString() : '') },
        { label: 'Demo', value: s => (s.storyId && s.storyId.name) || '' },
        { label: 'Duration (s)', value: s => Math.round((s.duration || 0) / 1000) },
        { label: 'Steps', value: s => s.stepsCount || 0 },
        { label: 'Furthest step', value: s => furthestStep(s) + 1 },
        { label: 'Progress %', value: s => Math.round(progressOf(s) * 100) },
        { label: 'Completed', value: s => !!s.didComplete },
        { label: 'Clicks', value: s => s.eventsClickCount || 0 },
        { label: 'CTA clicks', value: s => s.ctaClicks || 0 },
        { label: 'Engagement score', value: s => s.engagementScore || 0 },
        { label: 'Visit #', value: s => s.visitNumber || 1 },
        { label: 'Channel', value: s => CHANNELS[s.channel] || CHANNELS.direct },
        { label: 'UTM source', value: utm('utm_source') },
        { label: 'UTM medium', value: utm('utm_medium') },
        { label: 'UTM campaign', value: utm('utm_campaign') },
        { label: 'UTM term', value: utm('utm_term') },
        { label: 'UTM content', value: utm('utm_content') },
        { label: 'Referrer', value: s => s.referrer || '' },
        { label: 'Page URL', value: s => s.pageUrl || '' },
        { label: 'Personalized link', value: s => s.linkName || '' },
        { label: 'Link variables', value: s => (s.linkVariables || []).map(v => `${v.name}=${v.value}`).join('; ') },
        { label: 'Account domain', value: s => (s.account && s.account.domain) || '' },
        { label: 'Account', value: s => (s.account && s.account.name) || '' },
        { label: 'Lead email', value: s => (s.leadId && s.leadId.data && s.leadId.data.email) || '' },
        { label: 'Country', value: s => (s.clientIpData && s.clientIpData.country) || '' },
        { label: 'City', value: s => (s.clientIpData && s.clientIpData.city) || '' }
    ]

    res.set({
        ...CORS_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="livedemo-sessions-${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'no-store'
    })
    res.status(ResponseCodes['200_OK'])
    res.send(toCsv(columns, sessions))
})

// ---- Weekly digest settings ---------------------------------------------------------

async function loadDigestWorkspace(Models, workspaceId) {
    const workspace = await Models.Workspace.findById(workspaceId).select('adminUser analyticsDigest').lean()
    if (!workspace) httpError(ResponseCodes['404_NOT_FOUND'], 'Workspace not found')
    return workspace
}

const digestView = (workspace, user) => ({
    ...digestSettingsOf(workspace),
    isAdmin: String(workspace.adminUser) === String(user._id),
    subscribed: !((workspace.analyticsDigest && workspace.analyticsDigest.optedOutUserIds) || []).map(String).includes(String(user._id))
})

const getDigest = wrap(async (req, res) => {
    const user = await auth(req)
    const workspace = await loadDigestWorkspace(req.mongo.Models, req.params.workspaceId)
    sendJson(res, digestView(workspace, user))
})

const putDigest = wrap(async (req, res) => {
    const user = await auth(req)
    const { Models } = req.mongo
    const workspace = await loadDigestWorkspace(Models, req.params.workspaceId)
    if (String(workspace.adminUser) !== String(user._id)) httpError(ResponseCodes['403_FORBIDDEN'], 'Only the workspace admin can change the weekly digest')
    const body = req.body || {}
    const $set = {}
    if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') httpError(ResponseCodes['400_BAD_REQUEST'], 'enabled must be true or false')
        $set['analyticsDigest.enabled'] = body.enabled
    }
    if (body.recipients !== undefined) {
        if (!RECIPIENTS.includes(body.recipients)) httpError(ResponseCodes['400_BAD_REQUEST'], `recipients must be one of: ${RECIPIENTS.join(', ')}`)
        $set['analyticsDigest.recipients'] = body.recipients
    }
    if (!Object.keys($set).length) httpError(ResponseCodes['400_BAD_REQUEST'], 'Nothing to update')
    const updated = await Models.Workspace.findOneAndUpdate({ _id: workspace._id }, { $set }, { returnDocument: 'after' }).select('adminUser analyticsDigest').lean()
    sendJson(res, digestView(updated, user))
})

// Any member: receive or stop receiving the digest (same effect as the email's unsubscribe link)
const putDigestMe = wrap(async (req, res) => {
    const user = await auth(req)
    const { Models } = req.mongo
    if (typeof (req.body || {}).subscribed !== 'boolean') httpError(ResponseCodes['400_BAD_REQUEST'], 'subscribed must be true or false')
    const update = req.body.subscribed
        ? { $pull: { 'analyticsDigest.optedOutUserIds': user._id } }
        : { $addToSet: { 'analyticsDigest.optedOutUserIds': user._id } }
    const updated = await Models.Workspace.findOneAndUpdate({ _id: req.params.workspaceId }, update, { returnDocument: 'after' }).select('adminUser analyticsDigest').lean()
    if (!updated) httpError(ResponseCodes['404_NOT_FOUND'], 'Workspace not found')
    sendJson(res, digestView(updated, user))
})

const lastTest = new Map() // userId -> ms; one test email a minute
const testDigest = wrap(async (req, res) => {
    const user = await auth(req)
    const key = String(user._id)
    if ((lastTest.get(key) || 0) > Date.now() - 60000) httpError(ResponseCodes['429_TOO_MANY_REQUESTS'] || 429, 'Wait a minute before sending another test')
    lastTest.set(key, Date.now())
    const result = await sendDigest(req.mongo.Models, req.params.workspaceId, { onlyUserId: user._id })
    if (!result.sent) httpError(ResponseCodes['400_BAD_REQUEST'], (result.errors && result.errors[0]) || result.skipped || 'The test email could not be sent')
    sendJson(res, { ok: true, to: user.email })
})

function digestPage(res, status, message, form) {
    res.status(status)
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' })
    res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Unsubscribe</title></head>
<body style="margin:0;padding:60px 20px;background:#f6f7f9;font-family:-apple-system,'Segoe UI',Arial,sans-serif;color:#111827;text-align:center">
<p style="font-size:16px">${message}</p>${form ? '<form method="post"><button style="padding:10px 20px;border:0;border-radius:8px;background:#111827;color:#fff;font-size:15px;cursor:pointer">Unsubscribe</button></form>' : ''}
</body></html>`)
}

// GET shows a button (link scanners must not unsubscribe anyone); POST is the click and RFC 8058 one-click
const digestUnsubscribePage = (req, res) => {
    let parsed = null
    try {
        parsed = readDigestToken(req.params.token)
    } catch (err) {
        parsed = null
    }
    if (!parsed) return digestPage(res, ResponseCodes['404_NOT_FOUND'], 'This link is not valid.')
    return digestPage(res, 200, 'Stop receiving the weekly LiveDemo analytics digest for this workspace?', true)
}

const digestUnsubscribe = (req, res) => Promise.resolve()
    .then(async () => {
        const parsed = readDigestToken(req.params.token)
        if (!parsed) return digestPage(res, ResponseCodes['404_NOT_FOUND'], 'This link is not valid.')
        await req.mongo.Models.Workspace.updateOne({ _id: parsed.workspaceId }, { $addToSet: { 'analyticsDigest.optedOutUserIds': new ObjectId(parsed.userId) } })
        return digestPage(res, 200, 'You are unsubscribed from the weekly analytics digest. You can turn it back on in Settings &gt; Analytics.')
    })
    .catch(() => digestPage(res, 500, 'Something went wrong. Please try again.'))

export default {
    attribution,
    filters,
    funnel,
    accounts,
    accountTimeline,
    sessionsCsv,
    getDigest,
    putDigest,
    putDigestMe,
    testDigest,
    digestUnsubscribePage,
    digestUnsubscribe
}

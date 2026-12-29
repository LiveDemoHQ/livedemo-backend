import mongoose from 'mongoose'
import helpers from '../helpers/livedemoHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import { sendJson, sendError, httpError, CORS_HEADERS } from '../helpers/agent/http.js'
import { rangeFor, demoSessionsMatch, REACHED_75_EXPR, isObjectId } from '../helpers/analytics/queries.js'
import { pageOf, metaOf, slicePage, sortOf, sortRows, timeZoneOf, bucketStages, chartOf } from '../helpers/analytics/paging.js'
import { toCsv } from '../helpers/analytics/csv.js'

// Paginated lists of the Analytics page (demos, sessions, leads, agents). Totals and chart points are
// computed in Mongo, so a 12 month window sends the browser one page of rows, not every session.

const { ObjectId } = mongoose.Types
const wrap = fn => (req, res) => fn(req, res).catch(error => sendError(res, error))

async function auth(req) {
    const { authUser } = await helpers.authReq(req, req.mongo.Models)
    helpers.validateUserHasAccessToWorkspace(authUser, req.params.workspaceId)
    return authUser
}

const percentOf = (part, total) => (total ? (part / total) * 100 : 0)
const truthy = expr => ({ $sum: { $cond: [expr, 1, 0] } })

// ---- Demos ----------------------------------------------------------------

const DEMO_SORTS = ['latestStartTimestamp', 'name', 'views', 'timeSpent', 'uniqueUsers', 'engagementRate', 'completionRate', 'reached75Rate', 'avgEngagementScore', 'leads']

const demos = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const { workspaceId } = req.params
    const range = rangeFor(req.query.viewType)
    const match = demoSessionsMatch(workspaceId, range, req.query)

    const [groups, chartRows] = await Promise.all([
        // Grouped per visitor IP first, so unique users need no large arrays
        Models.Session.aggregate([
            { $match: match },
            {
                $group: {
                    _id: { story: '$storyId', ip: '$clientIpData.ip' },
                    views: { $sum: 1 },
                    timeSpent: { $sum: { $ifNull: ['$duration', 0] } },
                    played: truthy({ $eq: ['$didPlay', true] }),
                    completed: truthy({ $eq: ['$didComplete', true] }),
                    reached75: { $sum: REACHED_75_EXPR },
                    score: { $sum: { $ifNull: ['$engagementScore', 0] } },
                    latest: { $max: '$startTimestamp' }
                }
            },
            {
                $group: {
                    _id: '$_id.story',
                    views: { $sum: '$views' },
                    uniqueUsers: truthy({ $gt: ['$_id.ip', null] }),
                    timeSpent: { $sum: '$timeSpent' },
                    played: { $sum: '$played' },
                    completed: { $sum: '$completed' },
                    reached75: { $sum: '$reached75' },
                    score: { $sum: '$score' },
                    latest: { $max: '$latest' }
                }
            }
        ]).allowDiskUse(true),
        Models.Session.aggregate([{ $match: match }, ...bucketStages({ $toDate: '$startTimestamp' }, range, timeZoneOf(req.query))]).allowDiskUse(true)
    ])

    const ids = groups.map(g => g._id).filter(Boolean)
    const [stories, leadRows] = await Promise.all([
        Models.Story.find({ _id: { $in: ids } }, '_id name workspaceId createdAt updatedAt userId isPublished status').lean(),
        Models.Lead.aggregate([{ $match: { storyId: { $in: ids } } }, { $group: { _id: '$storyId', count: { $sum: 1 } } }])
    ])
    const storyById = new Map(stories.map(s => [String(s._id), s]))
    const leadCount = new Map(leadRows.map(r => [String(r._id), r.count]))

    const all = groups.filter(g => storyById.has(String(g._id))).map(g => ({
        ...storyById.get(String(g._id)),
        views: g.views,
        uniqueUsers: g.uniqueUsers,
        timeSpent: g.timeSpent,
        engagementRate: percentOf(g.played, g.views),
        completionRate: percentOf(g.completed, g.views),
        reached75Rate: percentOf(g.reached75, g.views),
        avgEngagementScore: g.views ? Math.round(g.score / g.views) : 0,
        leads: leadCount.get(String(g._id)) || 0,
        latestStartTimestamp: g.latest
    }))
    const { rows, meta } = slicePage(sortRows(all, sortOf(req.query, DEMO_SORTS, 'latestStartTimestamp')), pageOf(req.query))

    // Most common drop-off step (ties: the later step), for the demos on this page only
    const drops = rows.length ? await Models.Session.aggregate([
        { $match: { ...match, storyId: { $in: rows.map(r => r._id) }, dropOffStep: { $ne: null } } },
        { $group: { _id: { story: '$storyId', step: '$dropOffStep' }, count: { $sum: 1 } } },
        { $sort: { count: -1, '_id.step': -1 } },
        { $group: { _id: '$_id.story', step: { $first: '$_id.step' } } }
    ]).allowDiskUse(true) : []
    const dropByStory = new Map(drops.map(d => [String(d._id), d.step]))

    sendJson(res, {
        rows: rows.map(row => ({ ...row, topDropOffStep: dropByStory.has(String(row._id)) ? dropByStory.get(String(row._id)) : null })),
        meta,
        chart: chartOf(chartRows, range)
    })
})

// ---- Sessions of one demo (or of the workspace) -----------------------------

const SESSION_SORTS = ['startTimestamp', 'duration', 'engagementScore', 'eventsClickCount']
const SESSION_FIELDS = '_id storyId workspaceId startTimestamp endTimestamp eventsClickCount createdAt duration stepsCount didPlay didComplete dropOffStep clientIpData.ip clientIpData.country clientIpData.city clientIpData.region clientIpData.flag maxStepIndex engagementScore visitNumber channel utm referrerHost linkName account leadId'

const sessions = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    if (req.query.storyId && !isObjectId(req.query.storyId)) httpError(ResponseCodes['400_BAD_REQUEST'], 'Invalid demo id')
    const match = { ...demoSessionsMatch(req.params.workspaceId, rangeFor(req.query.viewType), req.query), endTimestamp: { $ne: null } }
    const paging = pageOf(req.query, { size: 25 })
    const sort = sortOf(req.query, SESSION_SORTS, 'startTimestamp')

    const [rows, total] = await Promise.all([
        Models.Session.find(match, SESSION_FIELDS)
            .sort({ [sort.key]: sort.dir, _id: sort.dir })
            .skip(paging.skip)
            .limit(paging.limit)
            .allowDiskUse(true)
            .populate('storyId', 'name')
            .lean(),
        Models.Session.countDocuments(match)
    ])
    sendJson(res, { rows, meta: metaOf(paging, total) })
})

// ---- Leads ------------------------------------------------------------------

const LEAD_SORTS = ['createdAt', 'engagementScore']
const MAX_CSV_ROWS = 50000

const leadMatch = (workspaceId, range) => ({
    workspaceId: new ObjectId(String(workspaceId)),
    createdAt: { $gte: new Date(range.start), $lte: new Date(range.end) }
})

const leadQuery = (Models, match) => Models.Lead.find(match, '_id storyId agentId workspaceId createdAt sessionId data engagementScore account qualified meetingBookedAt')
    .populate({ path: 'storyId', select: '_id name' })
    .populate({ path: 'agentId', select: '_id name' })
    .populate({ path: 'sessionId', select: '_id clientIpData.country clientIpData.flag.emoji channel utm referrerHost pageHost linkName engagementScore' })

const leads = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const range = rangeFor(req.query.viewType)
    const match = leadMatch(req.params.workspaceId, range)
    const paging = pageOf(req.query, { size: 10 })
    const sort = sortOf(req.query, LEAD_SORTS, 'createdAt')

    const [rows, total, chartRows] = await Promise.all([
        leadQuery(Models, match).sort({ [sort.key]: sort.dir, _id: sort.dir }).skip(paging.skip).limit(paging.limit).allowDiskUse(true).lean(),
        Models.Lead.countDocuments(match),
        Models.Lead.aggregate([{ $match: match }, ...bucketStages('$createdAt', range, timeZoneOf(req.query))])
    ])
    sendJson(res, { rows, meta: metaOf(paging, total), chart: chartOf(chartRows, range) })
})

const leadsCsv = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const rows = await leadQuery(Models, leadMatch(req.params.workspaceId, rangeFor(req.query.viewType)))
        .sort({ createdAt: -1 }).limit(MAX_CSV_ROWS).allowDiskUse(true).lean()
    const visit = l => l.sessionId || {}
    const columns = [
        { label: 'Name', value: l => (l.data && l.data.name) || '' },
        { label: 'Email', value: l => (l.data && l.data.email) || '' },
        { label: 'LiveDemo', value: l => (l.storyId && l.storyId.name) || (l.agentId && l.agentId.name) || '' },
        { label: 'Capture Date (UTC)', value: l => new Date(l.createdAt).toISOString() },
        { label: 'Data', value: l => JSON.stringify({ ...(l.data || {}), ...(l.qualified ? { qualified: true } : {}), ...(l.meetingBookedAt ? { meetingBooked: true } : {}) }) },
        { label: 'Engagement score', value: l => l.engagementScore },
        { label: 'Account', value: l => (l.account && (l.account.name || l.account.domain)) || '' },
        { label: 'Source', value: l => (visit(l).utm && visit(l).utm.utm_source) || visit(l).linkName || visit(l).referrerHost || visit(l).channel || '' }
    ]
    res.set({
        ...CORS_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="livedemo-leads-${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'no-store'
    })
    res.status(ResponseCodes['200_OK'])
    res.send(toCsv(columns, rows))
})

// ---- AI agents --------------------------------------------------------------

const AGENT_SORTS = ['views', 'name', 'timeSpent', 'uniqueUsers', 'messages', 'demosOpened', 'ctaClicks', 'leads']

const agentMatch = (workspaceId, range) => ({
    workspaceId: new ObjectId(String(workspaceId)),
    mode: 'published',
    startTimestamp: { $gte: range.start, $lte: range.end }
})

const agents = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const range = rangeFor(req.query.viewType)
    const match = agentMatch(req.params.workspaceId, range)

    const sums = ['views', 'timeSpent', 'messages', 'demosOpened', 'ctaClicks', 'engaged', 'openedDemo', 'booked']
    const [groups, chartRows] = await Promise.all([
        Models.AgentSession.aggregate([
            { $match: match },
            {
                $group: {
                    _id: { agent: '$agentId', ip: '$clientIpData.ip' },
                    views: { $sum: 1 },
                    timeSpent: { $sum: { $ifNull: ['$duration', 0] } },
                    messages: { $sum: { $ifNull: ['$messageCount', 0] } },
                    demosOpened: { $sum: { $ifNull: ['$demosOpenedCount', 0] } },
                    ctaClicks: { $sum: { $ifNull: ['$ctaClickCount', 0] } },
                    engaged: truthy({ $gt: ['$messageCount', 0] }),
                    openedDemo: truthy({ $gt: ['$demosOpenedCount', 0] }),
                    booked: truthy({ $gt: ['$meetingBookedAt', null] })
                }
            },
            {
                $group: {
                    _id: '$_id.agent',
                    uniqueUsers: truthy({ $gt: ['$_id.ip', null] }),
                    ...Object.fromEntries(sums.map(key => [key, { $sum: `$${key}` }]))
                }
            }
        ]).allowDiskUse(true),
        Models.AgentSession.aggregate([{ $match: match }, ...bucketStages({ $toDate: '$startTimestamp' }, range, timeZoneOf(req.query))]).allowDiskUse(true)
    ])

    const ids = groups.map(g => g._id).filter(Boolean)
    const [docs, leadRows] = await Promise.all([
        Models.AiDemoAgent.find({ _id: { $in: ids } }).select('_id name isPublished createdAt').lean(),
        Models.Lead.aggregate([{ $match: { agentId: { $in: ids } } }, { $group: { _id: '$agentId', count: { $sum: 1 } } }])
    ])
    const byId = new Map(docs.map(d => [String(d._id), d]))
    const leadCount = new Map(leadRows.map(r => [String(r._id), r.count]))
    const all = groups.filter(g => byId.has(String(g._id))).map(({ _id, ...metrics }) => ({
        ...byId.get(String(_id)),
        ...metrics,
        leads: leadCount.get(String(_id)) || 0
    }))
    const { rows, meta } = slicePage(sortRows(all, sortOf(req.query, AGENT_SORTS, 'views')), pageOf(req.query))
    sendJson(res, { rows, meta, chart: chartOf(chartRows, range) })
})

const agentSessions = wrap(async (req, res) => {
    await auth(req)
    const { Models } = req.mongo
    const { workspaceId, agentId } = req.params
    if (!isObjectId(agentId)) httpError(ResponseCodes['400_BAD_REQUEST'], 'Invalid agent id')
    // workspaceId in the match keeps another workspace's agent out
    const match = { ...agentMatch(workspaceId, rangeFor(req.query.viewType)), agentId: new ObjectId(agentId) }
    const paging = pageOf(req.query, { size: 25 })
    const [rows, total] = await Promise.all([
        Models.AgentSession.find(match)
            .select('_id agentId startTimestamp duration messageCount demosOpenedCount summary intent qualified meetingBookedAt visitorName visitorEmail clientIpData.ip clientIpData.city clientIpData.region clientIpData.country clientIpData.flag')
            .sort({ startTimestamp: -1, _id: -1 })
            .skip(paging.skip)
            .limit(paging.limit)
            .lean(),
        Models.AgentSession.countDocuments(match)
    ])
    sendJson(res, { rows, meta: metaOf(paging, total) })
})

export default { demos, sessions, leads, leadsCsv, agents, agentSessions }

import crypto from 'crypto'
import mongoose from 'mongoose'
import ENV from '../../envServer.js'
import enqueueJob from '../enqueueJob.js'
import { sendRawEmail } from '../emails/emailsSender.js'
import { buildMime } from '../agent/summaryEmail.js'
import { CHANNELS } from './attribution.js'
import { renderDigest, signDigestToken, verifyDigestToken } from './digestEmail.js'
import { DAY_MS, PROGRESS_EXPR, REACHED_75_EXPR } from './queries.js'

import logger from '../logger.js'

// Weekly analytics digest (Workspace.analyticsDigest). Opt-in per workspace; every recipient can unsubscribe.
// The jobs-server ticks hourly (helpers/agent/schedulers.js) and queues one 'analytics' job per due workspace.

const { ObjectId } = mongoose.Types

export const RECIPIENTS = ['admin', 'all']
export const DIGEST_FROM = { name: 'LiveDemo', email: 'support@livedemo.ai' }
const SEND_WEEKDAY = 1 // Monday, UTC
const SEND_HOUR = 8
const MIN_GAP_MS = 6 * DAY_MS

const tokenSecret = () => {
    if (!ENV.PRIVATE_AUTH_TOKEN) throw new Error('PRIVATE_AUTH_TOKEN is required for digest links')
    return crypto.createHash('sha256').update(`analytics-digest:${ENV.PRIVATE_AUTH_TOKEN}`).digest()
}

export const digestToken = (workspaceId, userId) => signDigestToken(String(workspaceId), String(userId), tokenSecret())
export const readDigestToken = token => verifyDigestToken(token, tokenSecret())
export const unsubscribeUrlFor = token => `${ENV.STORIES_API}/analytics-digest/unsubscribe/${token}`

export function digestSettingsOf(workspace) {
    const settings = (workspace && workspace.analyticsDigest) || {}
    return {
        enabled: settings.enabled === true,
        recipients: RECIPIENTS.includes(settings.recipients) ? settings.recipients : 'admin',
        lastSentAt: settings.lastSentAt || null,
        lastError: settings.lastError || ''
    }
}

async function periodSummary(Models, workspaceId, start, end) {
    const match = { workspaceId: new ObjectId(String(workspaceId)), startTimestamp: { $gte: start, $lt: end }, type: { $ne: 'agent' }, agentSessionId: null }
    const [row] = await Models.Session.aggregate([
        { $match: match },
        {
            $group: {
                _id: null,
                views: { $sum: 1 },
                completed: { $sum: { $cond: [{ $eq: ['$didComplete', true] }, 1, 0] } },
                reached75: { $sum: REACHED_75_EXPR },
                scoreSum: { $sum: { $ifNull: ['$engagementScore', 0] } }
            }
        }
    ])
    const leads = await Models.Lead.countDocuments({ workspaceId, createdAt: { $gte: new Date(start), $lt: new Date(end) } })
    const views = (row && row.views) || 0
    return {
        views,
        leads,
        completionRate: views ? row.completed / views : 0,
        reached75Rate: views ? row.reached75 / views : 0,
        avgScore: views ? Math.round(row.scoreSum / views) : 0
    }
}

export async function digestData(Models, workspaceId, { now = Date.now(), days = 7 } = {}) {
    const end = now
    const start = end - days * DAY_MS
    const match = { workspaceId: new ObjectId(String(workspaceId)), startTimestamp: { $gte: start, $lt: end }, type: { $ne: 'agent' }, agentSessionId: null }

    const [current, previous, demoRows, accountRows, channelRows] = await Promise.all([
        periodSummary(Models, workspaceId, start, end),
        periodSummary(Models, workspaceId, start - days * DAY_MS, start),
        Models.Session.aggregate([
            { $match: match },
            {
                $group: {
                    _id: '$storyId',
                    views: { $sum: 1 },
                    completed: { $sum: { $cond: [{ $eq: ['$didComplete', true] }, 1, 0] } },
                    reached75: { $sum: REACHED_75_EXPR }
                }
            },
            { $sort: { views: -1 } },
            { $limit: 5 }
        ]),
        Models.Session.aggregate([
            { $match: { ...match, 'account.domain': { $type: 'string' } } },
            {
                $group: {
                    _id: '$account.domain',
                    name: { $first: '$account.name' },
                    sessions: { $sum: 1 },
                    topScore: { $max: { $ifNull: ['$engagementScore', 0] } },
                    lastSeen: { $max: '$startTimestamp' },
                    avgProgress: { $avg: PROGRESS_EXPR }
                }
            },
            { $sort: { topScore: -1, sessions: -1 } },
            { $limit: 5 }
        ]),
        Models.Session.aggregate([
            { $match: match },
            { $group: { _id: { $ifNull: ['$channel', 'direct'] }, sessions: { $sum: 1 } } },
            { $sort: { sessions: -1 } },
            { $limit: 4 }
        ])
    ])

    const storyIds = demoRows.map(r => r._id).filter(Boolean)
    const [stories, leadRows] = storyIds.length
        ? await Promise.all([
            Models.Story.find({ _id: { $in: storyIds } }).select('name').lean(),
            Models.Lead.aggregate([
                { $match: { workspaceId: new ObjectId(String(workspaceId)), storyId: { $in: storyIds }, createdAt: { $gte: new Date(start), $lt: new Date(end) } } },
                { $group: { _id: '$storyId', count: { $sum: 1 } } }
            ])
        ])
        : [[], []]
    const names = new Map(stories.map(s => [String(s._id), s.name]))
    const leadCounts = new Map(leadRows.map(r => [String(r._id), r.count]))

    return {
        start,
        end,
        current,
        previous,
        topDemos: demoRows.map(r => ({
            storyId: String(r._id),
            name: names.get(String(r._id)) || 'Deleted demo',
            views: r.views,
            completionRate: r.views ? r.completed / r.views : 0,
            reached75Rate: r.views ? r.reached75 / r.views : 0,
            leads: leadCounts.get(String(r._id)) || 0
        })),
        topAccounts: accountRows.map(r => ({ domain: r._id, name: r.name || r._id, sessions: r.sessions, topScore: r.topScore, lastSeen: r.lastSeen })),
        channels: channelRows.map(r => ({ channel: r._id, label: CHANNELS[r._id] || r._id, sessions: r.sessions, share: current.views ? r.sessions / current.views : 0 }))
    }
}

function recipientIds(workspace, settings, onlyUserId) {
    const members = [workspace.adminUser, ...(workspace.users || [])].filter(Boolean).map(String)
    const optedOut = new Set(((workspace.analyticsDigest && workspace.analyticsDigest.optedOutUserIds) || []).map(String))
    if (onlyUserId) return members.includes(String(onlyUserId)) ? [String(onlyUserId)] : []
    const ids = settings.recipients === 'all' ? members : [String(workspace.adminUser)]
    return [...new Set(ids)].filter(id => id && id !== 'undefined' && !optedOut.has(id))
}

// onlyUserId: "Send me a test" from Settings. Returns { sent, skipped }.
export async function sendDigest(Models, workspaceId, { onlyUserId = null, now = Date.now() } = {}) {
    const workspace = await Models.Workspace.findById(workspaceId).select('name adminUser users analyticsDigest customDomain').lean()
    if (!workspace) return { sent: 0, skipped: 'workspace not found' }
    const settings = digestSettingsOf(workspace)
    if (!onlyUserId && !settings.enabled) return { sent: 0, skipped: 'disabled' }

    const ids = recipientIds(workspace, settings, onlyUserId)
    if (!ids.length) return { sent: 0, skipped: 'no recipients' }
    const users = await Models.User.find({ _id: { $in: ids } }).select('email').lean()

    const data = await digestData(Models, workspaceId, { now })
    if (!onlyUserId && !data.current.views && !data.current.leads) return { sent: 0, skipped: 'no activity' }

    let sent = 0
    const errors = []
    for (const user of users) {
        const to = String(user.email || '').trim().toLowerCase()
        if (!to) continue
        const unsubscribeUrl = unsubscribeUrlFor(digestToken(workspace._id, user._id))
        const rendered = renderDigest(data, {
            workspaceName: workspace.name,
            analyticsUrl: `${ENV.SERVER_URL}/analytics`,
            unsubscribeUrl
        })
        try {
            await sendRawEmail(buildMime({ from: DIGEST_FROM, to, ...rendered, unsubscribeUrl }))
            sent++
        } catch (err) {
            errors.push(String(err.message || err).slice(0, 200))
            logger.error('Analytics digest send failed', { eventName: 'ANALYTICS_DIGEST_SEND_FAILED', err: err.message })
        }
    }
    if (!onlyUserId) {
        await Models.Workspace.updateOne({ _id: workspace._id }, { $set: { 'analyticsDigest.lastError': errors.join(' · ').slice(0, 300) } })
    }
    return { sent, errors }
}

// Hourly tick: Monday from 08:00 UTC, each enabled workspace once a week. The conditional update claims the
// workspace before the job is queued, so overlapping ticks or two job servers can't send twice.
export async function queueDueDigests(Models, now = new Date()) {
    if (now.getUTCDay() !== SEND_WEEKDAY || now.getUTCHours() < SEND_HOUR) return 0
    const due = { 'analyticsDigest.enabled': true, $or: [{ 'analyticsDigest.lastSentAt': null }, { 'analyticsDigest.lastSentAt': { $lt: new Date(now - MIN_GAP_MS) } }] }
    const workspaces = await Models.Workspace.find(due).select('_id').limit(500).lean()
    let queued = 0
    for (const { _id } of workspaces) {
        const claimed = await Models.Workspace.updateOne({ _id, ...due }, { $set: { 'analyticsDigest.lastSentAt': now } })
        if (claimed.modifiedCount) {
            await enqueueJob('analytics', 'sendAnalyticsDigest', { workspaceId: String(_id) }, { attempts: { count: 3, delay: 300000, strategy: 'exponential' } })
            queued++
        }
    }
    return queued
}

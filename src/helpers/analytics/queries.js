import mongoose from 'mongoose'
import { attributionFilter } from './attribution.js'

const { ObjectId } = mongoose.Types

export const DAY_MS = 24 * 60 * 60 * 1000
export const VIEW_DAYS = { '48H': 2, '7D': 7, '30D': 30, '90D': 90, '365D': 365 }

// ?viewType= window, same names as /workspaces/:id/sessions. Unknown values mean 30 days.
export function rangeFor(viewType, now = Date.now()) {
    const days = VIEW_DAYS[viewType] || 30
    return { start: now - days * DAY_MS, end: now, days }
}

// Furthest step reached, with the same fallback as progress.furthestStep() for sessions recorded before maxStepIndex
export const REACH_EXPR = {
    $ifNull: ['$maxStepIndex', {
        $cond: [{ $eq: ['$didComplete', true] }, { $subtract: ['$stepsCount', 1] }, { $ifNull: ['$dropOffStep', 0] }]
    }]
}

// 0..1, like progress.progressOf()
export const PROGRESS_EXPR = {
    $cond: [
        { $gt: ['$stepsCount', 0] },
        { $min: [1, { $divide: [{ $add: [REACH_EXPR, 1] }, '$stepsCount'] }] },
        { $cond: [{ $eq: ['$didComplete', true] }, 1, 0] }
    ]
}

export const REACHED_75_EXPR = { $cond: [{ $gte: [PROGRESS_EXPR, 0.75] }, 1, 0] }

// Standalone demo plays of one workspace (agent recordings and demos played inside an agent are counted on the agent)
export function demoSessionsMatch(workspaceId, { start, end }, query = {}) {
    const match = {
        workspaceId: new ObjectId(String(workspaceId)),
        startTimestamp: { $gte: start, $lte: end },
        type: { $ne: 'agent' },
        agentSessionId: null,
        ...attributionFilter(query)
    }
    if (typeof query.storyId === 'string' && /^[a-f0-9]{24}$/i.test(query.storyId)) match.storyId = new ObjectId(query.storyId)
    return match
}

export const isObjectId = value => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)

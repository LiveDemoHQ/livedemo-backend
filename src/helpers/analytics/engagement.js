import { progressOf } from './progress.js'

// One 0–100 engagement score per demo session (and per lead: the best of its sessions).
// Pushed to Marketo / HubSpot as a lead field by helpers/analytics/engagementSync.js.
//   progress     40  share of the demo reached
//   time         20  active time vs ~8 s per step (20 s – 3 min)
//   CTA clicks   15  1 click = 10, 2+ = 15
//   lead form    15  the visitor is known (form submitted in this visit, or a return visit of a lead)
//   return visit 10  2nd visit = 5, 3rd+ = 10
export const WEIGHTS = { progress: 40, time: 20, cta: 15, lead: 15, returnVisit: 10 }

const MAX_FALLBACK_MS = 30 * 60 * 1000

// Time spent on steps (idle gaps capped). Old sessions without per-step times use their duration.
export function activeMs(session) {
    const perStep = session.stepTimeMs && typeof session.stepTimeMs === 'object'
        ? Object.values(session.stepTimeMs).filter(ms => Number.isFinite(ms) && ms > 0)
        : []
    if (perStep.length) return perStep.reduce((sum, ms) => sum + ms, 0)
    return Math.max(0, Math.min(Number(session.duration) || 0, MAX_FALLBACK_MS))
}

export function scoreParts(session) {
    const steps = Math.max(1, session.stepsCount || 1)
    const expectedMs = Math.min(Math.max(steps * 8000, 20000), 180000)
    const ctaClicks = session.ctaClicks || 0
    const visitNumber = session.visitNumber || 1
    return {
        progress: Math.round(progressOf(session) * WEIGHTS.progress),
        time: Math.round(Math.min(1, activeMs(session) / expectedMs) * WEIGHTS.time),
        cta: ctaClicks >= 2 ? WEIGHTS.cta : ctaClicks === 1 ? 10 : 0,
        lead: session.leadId ? WEIGHTS.lead : 0,
        returnVisit: visitNumber >= 3 ? WEIGHTS.returnVisit : visitNumber === 2 ? 5 : 0
    }
}

export function engagementScore(session) {
    if (!session) return 0
    const total = Object.values(scoreParts(session)).reduce((sum, part) => sum + part, 0)
    return Math.max(0, Math.min(100, total))
}

export function scoreLabel(score) {
    if (score >= 70) return 'Hot'
    if (score >= 40) return 'Warm'
    return 'Cold'
}

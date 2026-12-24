// Step progress folded in from the player's rrweb batches (postStorySessionEvents.js).
// Every event carries the step it was emitted on (event.stepIndex), so the time between two events
// belongs to the earlier event's step. Kept on the Session so funnels never scan SessionEvent.

export const MAX_GAP_MS = 5 * 60 * 1000 // a tab left open doesn't count as minutes on one step
export const CTA_TAG = 'livedemo_cta_click' // rrweb custom event added by the player (injectScript/helpers.js)

const RRWEB_CUSTOM = 5
const SOURCE_MOUSE_INTERACTION = 2
const MOUSE_CLICK = 2

const stepOf = event => (Number.isInteger(event.stepIndex) && event.stepIndex >= 0 && event.stepIndex < 10000 ? event.stepIndex : 0)

// prev = { lastTimestamp, lastStepIndex } of the previous batch, so a gap across two batches is counted too
export function foldEvents(events, prev = {}) {
    const stepTimeMs = {}
    const seen = new Set()
    let maxStepIndex = -1
    let clicks = 0
    let ctaClicks = 0
    let firstTimestamp = null
    let lastTimestamp = Number.isFinite(prev.lastTimestamp) ? prev.lastTimestamp : null
    let lastStepIndex = Number.isInteger(prev.lastStepIndex) ? prev.lastStepIndex : null

    for (const event of Array.isArray(events) ? events : []) {
        if (!event || typeof event !== 'object') continue
        const step = stepOf(event)
        const data = event.data && typeof event.data === 'object' ? event.data : {}
        seen.add(step)
        if (step > maxStepIndex) maxStepIndex = step
        if (data.source === SOURCE_MOUSE_INTERACTION && data.type === MOUSE_CLICK) clicks++
        if (event.type === RRWEB_CUSTOM && data.tag === CTA_TAG) ctaClicks++

        const ts = Number(event.timestamp)
        if (!Number.isFinite(ts)) continue
        if (firstTimestamp === null || ts < firstTimestamp) firstTimestamp = ts
        if (lastTimestamp !== null && lastStepIndex !== null && ts > lastTimestamp) {
            stepTimeMs[lastStepIndex] = (stepTimeMs[lastStepIndex] || 0) + Math.min(ts - lastTimestamp, MAX_GAP_MS)
        }
        // A late, out-of-order event never moves the clock backwards
        if (lastTimestamp === null || ts >= lastTimestamp) {
            lastTimestamp = ts
            lastStepIndex = step
        }
    }

    return {
        stepTimeMs,
        stepsSeen: [...seen].sort((a, b) => a - b),
        maxStepIndex,
        clicks,
        ctaClicks,
        firstTimestamp,
        lastTimestamp,
        lastStepIndex
    }
}

// Mongo update for one batch. Only $max / $inc / $addToSet on progress, so two batches saved at once
// can't erase each other, and completion / play never flip back to false.
export function progressUpdate(session, folded) {
    const $set = {}
    const $max = {}
    const $min = {}
    const $inc = {}
    const $addToSet = {}

    // Only batches with usable timestamps move the clock (lastTimestamp alone may be the previous batch's)
    if (folded.firstTimestamp !== null && folded.lastTimestamp !== null) {
        $max.endTimestamp = folded.lastTimestamp
        $max.lastEventTimestamp = folded.lastTimestamp
        $set.lastStepIndex = folded.lastStepIndex
        $set.dropOffStep = folded.lastStepIndex
        // Client clock only: the first event's time, not the server's startTimestamp, so clock skew can't go negative
        const first = Number.isFinite(session.firstEventTimestamp)
            ? Math.min(session.firstEventTimestamp, folded.firstTimestamp)
            : folded.firstTimestamp
        $min.firstEventTimestamp = folded.firstTimestamp
        $max.duration = Math.max(0, folded.lastTimestamp - first)
    }
    if (folded.maxStepIndex >= 0) $max.maxStepIndex = folded.maxStepIndex
    if (folded.stepsSeen.length) $addToSet.stepsSeen = { $each: folded.stepsSeen }
    Object.entries(folded.stepTimeMs).forEach(([step, ms]) => {
        if (ms > 0) $inc[`stepTimeMs.${step}`] = Math.round(ms)
    })
    if (folded.clicks) $inc.eventsClickCount = folded.clicks
    if (folded.ctaClicks) $inc.ctaClicks = folded.ctaClicks
    if (folded.maxStepIndex > 0) $set.didPlay = true

    const update = {}
    if (Object.keys($set).length) update.$set = $set
    if (Object.keys($max).length) update.$max = $max
    if (Object.keys($min).length) update.$min = $min
    if (Object.keys($inc).length) update.$inc = $inc
    if (Object.keys($addToSet).length) update.$addToSet = $addToSet
    return update
}

// Furthest step reached. Sessions recorded before maxStepIndex existed fall back to the last step seen.
export function furthestStep(session) {
    if (Number.isInteger(session.maxStepIndex) && session.maxStepIndex >= 0) return session.maxStepIndex
    if (session.didComplete && session.stepsCount > 0) return session.stepsCount - 1
    return Number.isInteger(session.dropOffStep) && session.dropOffStep >= 0 ? session.dropOffStep : 0
}

// 0..1 share of the demo reached, against the step count the visitor saw
export function progressOf(session) {
    const steps = session.stepsCount > 0 ? session.stepsCount : 0
    if (!steps) return session.didComplete ? 1 : 0
    return Math.min(1, (furthestStep(session) + 1) / steps)
}

export function isComplete(session) {
    return session.stepsCount > 0 && furthestStep(session) >= session.stepsCount - 1
}

import ScreenTypes from '../../constants/ScreenTypes.js'
import { furthestStep, progressOf, isComplete } from './progress.js'

// Step funnel + completion histogram for one demo, from Session docs only (never SessionEvent).

export const PROGRESS_MARKS = [25, 50, 75, 100]
const MAX_TIMES_PER_STEP = 5000

const decodeEntities = text => text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&amp;/g, '&')

export function stripHtml(html, max = 80) {
    const text = decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function stepLabel(step, screen, screenNumber) {
    const view = (step && step.view) || {}
    let label = ''
    if (view.viewType === 'popup' && view.popup) {
        label = view.popup.type === 'form' ? 'Form' : stripHtml(view.popup.title)
        if (!label || label === 'Title') label = stripHtml(view.popup.description)
    } else {
        label = stripHtml(view.content)
    }
    return label || stripHtml(screen.name) || `Screen ${screenNumber}`
}

// Same order as the player's window.config.STEPS (handlers/getStoryPreview.js), so stepIndex lines up
export function storySteps(screens = []) {
    const sorted = [...screens].sort((a, b) => (a.index || 0) - (b.index || 0))
    const steps = []
    sorted.forEach((screen, i) => {
        const own = Array.isArray(screen.steps) ? screen.steps : []
        const usesOwnSteps = (screen.type === ScreenTypes.SCREEN_PAGE || screen.type === ScreenTypes.SCREEN_SCREENSHOT) && own.length
        const list = usesOwnSteps ? own : [null]
        list.forEach((step) => {
            steps.push({
                index: steps.length,
                screenId: String(screen._id),
                screenType: screen.type,
                label: stepLabel(step, screen, i + 1)
            })
        })
    })
    return steps
}

function median(values) {
    if (!values.length) return null
    const sorted = [...values].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2)
}

// sessions: lean Session docs with stepsCount, maxStepIndex, dropOffStep, didComplete, stepTimeMs.
// stepCount: the demo's current step count (labels). Sessions recorded against an older version
// of the demo are clamped to it.
export function computeFunnel(sessions, { stepCount } = {}) {
    const total = sessions.length
    const n = stepCount || sessions.reduce((max, s) => Math.max(max, s.stepsCount || 0), 0)
    const reached = new Array(n).fill(0)
    const leftAt = new Array(n).fill(0)
    const times = Array.from({ length: n }, () => [])
    const marks = Object.fromEntries(PROGRESS_MARKS.map(mark => [mark, 0]))
    const distribution = { '0-24': 0, '25-49': 0, '50-74': 0, '75-99': 0, '100': 0 }
    let completed = 0

    for (const session of sessions) {
        if (n) {
            const furthest = Math.min(furthestStep(session), n - 1)
            for (let i = 0; i <= furthest; i++) reached[i]++
            leftAt[furthest]++
            if (session.stepTimeMs && typeof session.stepTimeMs === 'object') {
                for (const [key, ms] of Object.entries(session.stepTimeMs)) {
                    const i = Number(key)
                    if (Number.isInteger(i) && i >= 0 && i < n && ms > 0 && times[i].length < MAX_TIMES_PER_STEP) times[i].push(ms)
                }
            }
        }
        const pct = Math.round(progressOf(session) * 100)
        PROGRESS_MARKS.forEach((mark) => {
            if (pct >= mark) marks[mark]++
        })
        if (pct >= 100) distribution['100']++
        else if (pct >= 75) distribution['75-99']++
        else if (pct >= 50) distribution['50-74']++
        else if (pct >= 25) distribution['25-49']++
        else distribution['0-24']++
        if (session.didComplete || isComplete(session)) completed++
    }

    const steps = reached.map((count, i) => {
        // Leaving on the last step is finishing, not dropping off
        const dropped = i === n - 1 ? 0 : leftAt[i]
        return {
            index: i,
            reached: count,
            reachedRate: total ? count / total : 0,
            dropOff: dropped,
            dropOffRate: count ? dropped / count : 0,
            medianTimeMs: median(times[i]),
            timedSessions: times[i].length
        }
    })

    let biggestDropOff = null
    steps.forEach((step) => {
        if (step.dropOff && (!biggestDropOff || step.dropOff > biggestDropOff.dropOff)) biggestDropOff = step
    })

    return {
        sessions: total,
        completed,
        completionRate: total ? completed / total : 0,
        reached: PROGRESS_MARKS.map(mark => ({ mark, sessions: marks[mark], rate: total ? marks[mark] / total : 0 })),
        distribution: Object.entries(distribution).map(([range, count]) => ({ range, sessions: count, rate: total ? count / total : 0 })),
        steps,
        biggestDropOffStep: biggestDropOff ? biggestDropOff.index : null
    }
}

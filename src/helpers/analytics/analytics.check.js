// Self-check for the reporting helpers — run: node src/helpers/analytics/analytics.check.js
import assert from 'assert'
import { cleanUrl, cleanUtm, classifyChannel, normalizeAttribution, attributionFilter } from './attribution.js'
import { registrableDomain, accountFromEmail, accountFromIp, isFreeMailDomain, companyNameFromDomain } from './accounts.js'
import { foldEvents, progressUpdate, furthestStep, progressOf, MAX_GAP_MS, CTA_TAG } from './progress.js'
import { engagementScore, scoreParts } from './engagement.js'
import { storySteps, computeFunnel, stripHtml } from './funnel.js'
import { csvCell, toCsv } from './csv.js'
import { renderDigest, signDigestToken, verifyDigestToken, delta } from './digestEmail.js'

// ---- attribution: query strings never leak, utm survives, channels bucket like GA
assert.strictEqual(cleanUrl('https://acme.com/pricing?token=s3cret&utm_source=LinkedIn&email=a@b.co#x'), 'https://acme.com/pricing?utm_source=LinkedIn')
assert.strictEqual(cleanUrl('javascript:alert(1)'), '')
assert.strictEqual(cleanUrl('https://user:pw@acme.com/a'), 'https://acme.com/a')
assert.strictEqual(cleanUrl('not a url'), '')
assert.deepStrictEqual(cleanUtm({ utm_source: ' li ', evil: 'x', UTM_MEDIUM: 'social' }, 'https://x.com/?utm_source=ignored&utm_campaign=q1'), { utm_source: 'li', utm_medium: 'social', utm_campaign: 'q1' })
assert.strictEqual(classifyChannel({ utm: { utm_medium: 'email' } }), 'email')
assert.strictEqual(classifyChannel({ crmRef: { system: 'marketo', id: '42' } }), 'email')
assert.strictEqual(classifyChannel({ utm: { utm_medium: 'cpc', utm_source: 'google' } }), 'paid')
assert.strictEqual(classifyChannel({ utm: { utm_source: 'linkedin' } }), 'social')
assert.strictEqual(classifyChannel({ referrerHost: 'lnkd.in', pageHost: 'acme.com' }), 'social')
assert.strictEqual(classifyChannel({ referrerHost: 'google.co.uk', pageHost: 'acme.com' }), 'search')
assert.strictEqual(classifyChannel({ utm: { utm_campaign: 'q1' } }), 'campaign')
assert.strictEqual(classifyChannel({ linkId: 'abc123' }), 'link')
assert.strictEqual(classifyChannel({ referrerHost: 'partner.io', pageHost: 'acme.com' }), 'referral')
assert.strictEqual(classifyChannel({ referrerHost: 'acme.com', pageHost: 'acme.com' }), 'direct', 'same-site navigation is not a referral')
assert.strictEqual(classifyChannel({ referrerHost: 'app.livedemo.ai', pageHost: 'app.livedemo.ai', ownHosts: ['livedemo.ai'] }), 'direct')
assert.strictEqual(classifyChannel({}), 'direct')
const attr = normalizeAttribution({ pageUrl: 'https://acme.com/tour?utm_source=newsletter&utm_medium=email&id=9', referrer: 'https://www.google.com/search?q=secret' })
assert.strictEqual(attr.pageHost, 'acme.com')
assert.strictEqual(attr.referrer, 'https://www.google.com/search')
assert.strictEqual(attr.referrerHost, 'google.com')
assert.deepStrictEqual(attr.utm, { utm_source: 'newsletter', utm_medium: 'email' }, 'utm read from the host page URL')
assert.strictEqual(attr.channel, 'email')
assert.deepStrictEqual(attributionFilter({ channel: 'email', utm_campaign: '(none)', utm_source: { $ne: 'x' }, viewType: '7D' }), {
    channel: 'email',
    'utm.utm_campaign': { $in: [null, ''] }
}, 'object query values (operator injection) are ignored')

// ---- accounts
assert.strictEqual(registrableDomain('mail.eu.acme.co.uk'), 'acme.co.uk')
assert.strictEqual(registrableDomain('sub.acme.com'), 'acme.com')
assert.strictEqual(registrableDomain('co.uk'), '')
assert.strictEqual(registrableDomain('bad_host.com'), '')
assert.deepStrictEqual(accountFromEmail('Jane@Sales.Acme-Labs.com'), { domain: 'acme-labs.com', name: 'Acme Labs', source: 'email' })
assert.deepStrictEqual(accountFromEmail('jane@acme.com', { company: 'ACME Inc.' }), { domain: 'acme.com', name: 'ACME Inc.', source: 'email' })
assert.strictEqual(accountFromEmail('jane@gmail.com'), null)
assert.strictEqual(accountFromEmail('jane@yahoo.co.uk'), null)
assert.strictEqual(accountFromEmail('jane@mailinator.com'), null, 'disposable')
assert.strictEqual(accountFromEmail('not-an-email'), null)
assert.ok(isFreeMailDomain('hotmail.de'))
assert.strictEqual(companyNameFromDomain('backstory.io'), 'Backstory')
assert.deepStrictEqual(accountFromIp({ connection_type: 'Corporate', org: 'Backstory Inc', domain: 'backstory.io' }), { domain: 'backstory.io', name: 'Backstory Inc', source: 'ip' })
assert.strictEqual(accountFromIp({ connection_type: 'Cable/DSL', org: 'Comcast', domain: 'comcast.net' }), null)
assert.strictEqual(accountFromIp({ connection_type: 'Hosting', org: 'Acme Hosting', domain: 'acmehost.com' }), null)
assert.strictEqual(accountFromIp({ org: 'Deutsche Telekom AG', isp: 'Deutsche Telekom AG', domain: 'telekom.de' }), null, 'untyped network operator')
assert.deepStrictEqual(accountFromIp({ org: 'Globex Corporation', isp: 'Level 3', domain: 'globex.com' }), { domain: 'globex.com', name: 'Globex Corporation', source: 'ip' })
assert.strictEqual(accountFromIp({ connection_type: 'Corporate', org: 'NoDomain Corp' }), null, 'org without a domain cannot join with emails')
assert.strictEqual(accountFromIp(null), null)

// ---- progress: time per step from event gaps, idle capped, batches chained
const t0 = 1700000000000
const batch1 = [
    { type: 2, timestamp: t0, stepIndex: 0, data: {} },
    { type: 3, timestamp: t0 + 4000, stepIndex: 0, data: { source: 2, type: 2 } }, // click
    { type: 3, timestamp: t0 + 5000, stepIndex: 1, data: {} },
    { type: 5, timestamp: t0 + 9000, stepIndex: 1, data: { tag: CTA_TAG, payload: {} } }
]
const f1 = foldEvents(batch1)
assert.deepStrictEqual(f1.stepTimeMs, { 0: 5000, 1: 4000 })
assert.deepStrictEqual(f1.stepsSeen, [0, 1])
assert.strictEqual(f1.maxStepIndex, 1)
assert.strictEqual(f1.clicks, 1)
assert.strictEqual(f1.ctaClicks, 1)
assert.strictEqual(f1.lastTimestamp, t0 + 9000)
assert.strictEqual(f1.lastStepIndex, 1)
const f2 = foldEvents([{ type: 3, timestamp: t0 + 9000 + MAX_GAP_MS * 3, stepIndex: 2, data: {} }], { lastTimestamp: f1.lastTimestamp, lastStepIndex: f1.lastStepIndex })
assert.deepStrictEqual(f2.stepTimeMs, { 1: MAX_GAP_MS }, 'gap across batches, capped')
const late = foldEvents([{ type: 3, timestamp: t0 + 1000, stepIndex: 0, data: {} }], { lastTimestamp: t0 + 9000, lastStepIndex: 1 })
assert.deepStrictEqual(late.stepTimeMs, {}, 'late event adds no time')
assert.strictEqual(late.lastTimestamp, t0 + 9000, 'clock never goes back')

const update = progressUpdate({ startTimestamp: t0 + 999999 }, f1)
assert.strictEqual(update.$max.maxStepIndex, 1)
assert.strictEqual(update.$max.duration, 9000, 'duration from client clock, not the server start time')
assert.deepStrictEqual(update.$inc, { 'stepTimeMs.0': 5000, 'stepTimeMs.1': 4000, eventsClickCount: 1, ctaClicks: 1 })
assert.deepStrictEqual(update.$addToSet, { stepsSeen: { $each: [0, 1] } })
assert.strictEqual(update.$set.didPlay, true)
assert.ok(!('didComplete' in update.$set), 'completion is never set to false by a batch')
const noTimes = progressUpdate({}, foldEvents([{ type: 3, stepIndex: 0, data: {} }], { lastTimestamp: t0, lastStepIndex: 0 }))
assert.ok(!noTimes.$max || noTimes.$max.duration === undefined, 'batch without timestamps does not touch duration')

assert.strictEqual(furthestStep({ maxStepIndex: 3, dropOffStep: 1 }), 3)
assert.strictEqual(furthestStep({ dropOffStep: 2 }), 2, 'old sessions fall back to the drop-off step')
assert.strictEqual(furthestStep({ didComplete: true, stepsCount: 6 }), 5)
assert.strictEqual(progressOf({ maxStepIndex: 8, stepsCount: 12 }), 0.75)
assert.strictEqual(progressOf({ maxStepIndex: 30, stepsCount: 12 }), 1, 'clamped')

// ---- engagement score
assert.strictEqual(engagementScore({ stepsCount: 10, maxStepIndex: 0 }), 4)
const full = { stepsCount: 10, maxStepIndex: 9, stepTimeMs: { 0: 90000 }, ctaClicks: 2, leadId: 'x', visitNumber: 3 }
assert.strictEqual(engagementScore(full), 100)
// 4 steps → 32 s expected; 10 s of 32 s = 6 of 20 points
assert.deepStrictEqual(scoreParts({ stepsCount: 4, maxStepIndex: 1, duration: 10000, ctaClicks: 1, visitNumber: 2 }), { progress: 20, time: 6, cta: 10, lead: 0, returnVisit: 5 })
assert.strictEqual(engagementScore(null), 0)

// ---- funnel
const screens = [
    { _id: 's2', index: 1, type: 'Screen_Video', name: 'Intro video', steps: [] },
    { _id: 's1', index: 0, type: 'Screen_Page', name: 'Home', steps: [
        { view: { viewType: 'popup', popup: { type: 'popup', title: '<b>Welcome</b> &amp; hi' } } },
        { view: { viewType: 'hotspot', content: '<p>Click <i>Reports</i></p>' } }
    ] },
    { _id: 's3', index: 2, type: 'Screen_Screenshot', name: '', steps: [] }
]
assert.deepStrictEqual(storySteps(screens).map(s => s.label), ['Welcome & hi', 'Click Reports', 'Intro video', 'Screen 3'])
assert.strictEqual(stripHtml('<p>' + 'a'.repeat(100) + '</p>', 10).length, 10)
const sessions = [
    { stepsCount: 4, maxStepIndex: 3, didComplete: true, stepTimeMs: { 0: 1000, 1: 3000 } },
    { stepsCount: 4, maxStepIndex: 2, stepTimeMs: { 0: 3000 } },
    { stepsCount: 4, maxStepIndex: 0 },
    { stepsCount: 4, dropOffStep: 1 } // recorded before maxStepIndex
]
const fn = computeFunnel(sessions, { stepCount: 4 })
assert.deepStrictEqual(fn.steps.map(s => s.reached), [4, 3, 2, 1])
assert.deepStrictEqual(fn.steps.map(s => s.dropOff), [1, 1, 1, 0], 'leaving on the last step is finishing')
assert.strictEqual(fn.steps[0].medianTimeMs, 2000)
assert.strictEqual(fn.biggestDropOffStep, 0)
assert.strictEqual(fn.completed, 1)
assert.deepStrictEqual(fn.reached.map(r => r.sessions), [4, 3, 2, 1], 'reached 25 / 50 / 75 / 100%')
assert.strictEqual(fn.reached.find(r => r.mark === 75).rate, 0.5)
assert.deepStrictEqual(computeFunnel([], { stepCount: 3 }).steps.map(s => s.reached), [0, 0, 0])
assert.strictEqual(computeFunnel([{ stepsCount: 12, maxStepIndex: 11 }], { stepCount: 5 }).steps[4].reached, 1, 'older, longer demo clamps to current steps')

// ---- CSV: quoting and formula injection
assert.strictEqual(csvCell('a,b'), '"a,b"')
assert.strictEqual(csvCell('say "hi"'), '"say ""hi"""')
assert.strictEqual(csvCell('=HYPERLINK("http://evil")'), '"\'=HYPERLINK(""http://evil"")"')
assert.strictEqual(csvCell('+1 555'), '\'+1 555')
assert.strictEqual(csvCell(-5), '-5', 'numbers are not formulas')
assert.strictEqual(csvCell(null), '')
const csv = toCsv([{ label: 'Name', value: r => r.n }, { label: 'Score', value: r => r.s }], [{ n: 'Ada\nLovelace', s: 90 }])
assert.strictEqual(csv, '﻿Name,Score\r\n"Ada\nLovelace",90\r\n')

// ---- digest
const secret = 'test-secret'
const token = signDigestToken('5f4326c41e079698d9e29f68', '5f43272645b38f9124f57eec', secret)
assert.deepStrictEqual(verifyDigestToken(token, secret), { workspaceId: '5f4326c41e079698d9e29f68', userId: '5f43272645b38f9124f57eec' })
assert.strictEqual(verifyDigestToken(token, 'other-secret'), null)
assert.strictEqual(verifyDigestToken(`${token.split('.')[0]}.AAAA`, secret), null)
assert.strictEqual(verifyDigestToken('garbage', secret), null)
assert.strictEqual(delta(120, 100), '+20%')
assert.strictEqual(delta(5, 0), 'new')
const rendered = renderDigest({
    start: t0,
    end: t0 + 7 * 86400000,
    current: { views: 40, leads: 3, completionRate: 0.5, reached75Rate: 0.6, avgScore: 41 },
    previous: { views: 20, leads: 3 },
    topDemos: [{ name: '<script>alert(1)</script>', views: 40, completionRate: 0.5, reached75Rate: 0.6, leads: 3 }],
    topAccounts: [{ name: 'Acme', domain: 'acme.com', sessions: 4, topScore: 88, lastSeen: t0 }],
    channels: [{ label: 'Email', sessions: 30, share: 0.75 }]
}, { workspaceName: 'Backstory', analyticsUrl: 'https://app.livedemo.ai/analytics', unsubscribeUrl: 'https://api/u/t' })
assert.ok(!rendered.html.includes('<script>alert(1)'), 'visitor / editor text is escaped')
assert.ok(rendered.html.includes('&lt;script&gt;'))
assert.ok(rendered.html.includes('+100%'))
assert.ok(rendered.text.includes('Unsubscribe: https://api/u/t'))
assert.strictEqual(rendered.subject, 'Backstory weekly: 40 demo views, 3 leads')

console.log('analytics.check OK')

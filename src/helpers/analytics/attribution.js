// Where a demo visit came from. Every input is a visitor-supplied hint (the player reads its own URL,
// document.referrer and the host page's context), so values are cleaned, length-capped and never trusted
// for anything but reporting.

export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']

export const CHANNELS = {
    email: 'Email',
    paid: 'Paid',
    social: 'Social',
    search: 'Search',
    campaign: 'Other campaign',
    link: 'Personalized link',
    referral: 'Referral',
    direct: 'Direct'
}

const MAX_URL = 500
const MAX_UTM = 200

const SOCIAL_HOSTS = [
    'linkedin.com', 'lnkd.in', 'facebook.com', 'fb.com', 'instagram.com', 'twitter.com', 't.co', 'x.com',
    'youtube.com', 'youtu.be', 'reddit.com', 'tiktok.com', 'pinterest.com', 'threads.net', 'bsky.app',
    'news.ycombinator.com', 'producthunt.com', 'medium.com', 'quora.com', 'slack.com', 'discord.com', 'teams.microsoft.com'
]
const SOCIAL_SOURCE_RE = /^(linkedin|li|facebook|fb|meta|instagram|ig|twitter|x|youtube|yt|reddit|tiktok|pinterest|threads|bluesky|hn|hackernews|producthunt|medium|quora|slack|discord)$/
const SEARCH_HOST_RE = /(^|\.)(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|startpage|qwant|naver|seznam)\.[a-z.]+$|(^|\.)search\.brave\.com$/
const EMAIL_MEDIUM_RE = /^(e-?mail|newsletter|edm)$/
const PAID_MEDIUM_RE = /^(cpc|ppc|cpm|cpv|paid|paid[-_ ]?(search|social|media)|display|banner|retargeting|ads?)$/

// Query strings can carry tokens and emails (password resets, search terms, CRM links).
// Keep origin + path + utm_* only. Anything that isn't http(s) is dropped.
export function cleanUrl(raw) {
    const value = String(raw || '').trim()
    if (!value) return ''
    let url
    try {
        url = new URL(value)
    } catch (err) {
        return ''
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    const kept = new URLSearchParams()
    url.searchParams.forEach((v, k) => {
        const key = k.toLowerCase()
        if (UTM_KEYS.includes(key) && v) kept.set(key, v.trim().slice(0, MAX_UTM))
    })
    const query = kept.toString()
    return `${url.origin}${url.pathname}${query ? `?${query}` : ''}`.slice(0, MAX_URL)
}

export function hostOf(url) {
    try {
        return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    } catch (err) {
        return ''
    }
}

// { utm_source: 'linkedin', ... } from any mix of objects / URLs. Lower-case keys, trimmed values, first wins.
export function cleanUtm(...sources) {
    const utm = {}
    for (const source of sources) {
        if (!source) continue
        let entries = []
        if (typeof source === 'string') {
            try {
                entries = [...new URL(source).searchParams.entries()]
            } catch (err) {
                entries = []
            }
        } else if (typeof source === 'object') {
            entries = Object.entries(source)
        }
        for (const [rawKey, rawValue] of entries) {
            const key = String(rawKey).toLowerCase()
            const value = typeof rawValue === 'string' ? rawValue.trim().slice(0, MAX_UTM) : ''
            if (UTM_KEYS.includes(key) && value && !utm[key]) utm[key] = value
        }
    }
    return utm
}

const matchesHost = (host, list) => list.some(entry => host === entry || host.endsWith(`.${entry}`))

// One bucket per visit, first rule wins. ownHosts: LiveDemo's own hosts and the workspace's custom domain,
// whose referrers are navigation inside LiveDemo, not traffic sources.
export function classifyChannel({ utm = {}, referrerHost = '', pageHost = '', linkId = null, crmRef = null, ownHosts = [] } = {}) {
    const source = String(utm.utm_source || '').toLowerCase()
    const medium = String(utm.utm_medium || '').toLowerCase()
    const ownReferrer = !referrerHost || referrerHost === pageHost || matchesHost(referrerHost, ownHosts)

    if ((crmRef && crmRef.id) || EMAIL_MEDIUM_RE.test(medium) || source === 'email') return 'email'
    if (PAID_MEDIUM_RE.test(medium)) return 'paid'
    if (SOCIAL_SOURCE_RE.test(source) || medium === 'social' || (!ownReferrer && matchesHost(referrerHost, SOCIAL_HOSTS))) return 'social'
    if (medium === 'organic' || (!ownReferrer && SEARCH_HOST_RE.test(referrerHost))) return 'search'
    if (source || medium || utm.utm_campaign) return 'campaign'
    if (linkId) return 'link'
    if (!ownReferrer) return 'referral'
    return 'direct'
}

// Session fields from the POST /sessions body. utm may also ride on the page URL (host page query string).
export function normalizeAttribution({ utm, referrer, pageUrl, linkId = null, crmRef = null, ownHosts = [] } = {}) {
    const cleanPage = cleanUrl(pageUrl)
    const cleanReferrer = cleanUrl(referrer)
    const cleanedUtm = cleanUtm(utm, cleanPage)
    const pageHost = hostOf(cleanPage)
    const referrerHost = hostOf(cleanReferrer)
    return {
        utm: cleanedUtm,
        pageUrl: cleanPage,
        pageHost,
        referrer: cleanReferrer,
        referrerHost,
        channel: classifyChannel({ utm: cleanedUtm, referrerHost, pageHost, linkId, crmRef, ownHosts })
    }
}

// Mongo conditions for the analytics filters (?channel=&utm_source=&...). Strings only, so a query
// like ?channel[$ne]=x can never become an operator.
export const FILTER_FIELDS = {
    channel: 'channel',
    utm_source: 'utm.utm_source',
    utm_medium: 'utm.utm_medium',
    utm_campaign: 'utm.utm_campaign',
    referrerHost: 'referrerHost',
    pageHost: 'pageHost',
    linkId: 'linkId',
    accountDomain: 'account.domain',
    country: 'clientIpData.country'
}

export function attributionFilter(query = {}) {
    const match = {}
    for (const [param, field] of Object.entries(FILTER_FIELDS)) {
        const value = query[param]
        if (typeof value !== 'string' || !value.trim()) continue
        const clean = value.trim().slice(0, MAX_URL)
        // "(none)" selects visits without that field, so "no campaign" can be filtered too
        match[field] = clean === '(none)' ? { $in: [null, ''] } : clean
    }
    return match
}

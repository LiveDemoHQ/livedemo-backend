import { isDisposableEmail } from '../disposableEmail.js'

// Which company is behind a demo visit. Strongest first: a business email typed in a lead form,
// then a corporate IP block (ipwho.org connection data). Free-mail and consumer ISPs never make an account.
// An account is keyed by its registrable domain (acme.com), so a lead email and an office IP meet in one row.

const FREE_MAIL = new Set([
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
    'rocketmail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'aim.com', 'proton.me', 'protonmail.com', 'pm.me',
    'gmx.com', 'gmx.net', 'gmx.de', 'web.de', 'mail.com', 'email.com', 'zoho.com', 'zohomail.com', 'yandex.com',
    'yandex.ru', 'mail.ru', 'inbox.ru', 'list.ru', 'bk.ru', 'qq.com', '163.com', '126.com', 'sina.com', 'naver.com',
    'hey.com', 'fastmail.com', 'tutanota.com', 'tuta.io', 'hushmail.com', 'comcast.net', 'verizon.net', 'att.net',
    'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'btinternet.com', 'sky.com', 'virginmedia.com',
    'orange.fr', 'free.fr', 'laposte.net', 'sfr.fr', 'wanadoo.fr', 't-online.de', 'freenet.de', 'libero.it',
    'virgilio.it', 'tiscali.it', 'seznam.cz', 'centrum.cz', 'wp.pl', 'onet.pl', 'interia.pl', 'o2.pl', 'abv.bg',
    'mail.bg', 'dir.bg', 'rediffmail.com', 'uol.com.br', 'bol.com.br', 'terra.com.br'
])
const FREE_MAIL_FAMILY_RE = /^(yahoo|hotmail|outlook|live|gmx|yandex)\.[a-z.]+$/

const SECOND_LEVEL = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp',
    'or.jp', 'co.kr', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'co.in', 'co.za', 'com.sg', 'com.hk', 'com.cn', 'com.tw',
    'co.il', 'com.pl', 'co.id', 'com.my', 'com.ph', 'com.vn', 'com.ua', 'com.eg', 'com.sa', 'co.th', 'com.co', 'com.pe'
])

// Connection types from ipwho.org ("Corporate", "Cable/DSL", ...). Unknown types fall back to the org-name check.
const BUSINESS_TYPE_RE = /(corporate|business|enterprise|education|university|government|organization|commercial)/i
const CONSUMER_TYPE_RE = /(cable|dsl|cellular|mobile|dial|satellite|residential|consumer|hosting|data ?cent|isp)/i
const NETWORK_OPERATOR_RE = /(telecom|communications?|broadband|cable|wireless|mobile|cellular|internet|\bisp\b|hosting|\bhost|cloud|data ?cent|colo|vpn|proxy|\btor\b|amazon|\baws\b|google|microsoft|azure|digitalocean|linode|akamai|cloudflare|fastly|\bovh|hetzner|vultr|oracle|alibaba|tencent|vodafone|comcast|verizon|at&t|\batt\b|t-mobile|orange|telefonica|telekom|sprint|charter|spectrum|\bcox\b|centurylink|lumen|frontier|\bbt\b|\bsky\b|virgin|telia|telenor|swisscom|\bkpn\b|proximus|vivacom|yettel|starlink|satellite)/i

const cleanText = (value, max = 120) => String(value || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)

export function registrableDomain(host) {
    const parts = String(host || '').toLowerCase().trim().replace(/\.$/, '').split('.').filter(Boolean)
    if (parts.length < 2 || parts.some(part => !/^[a-z0-9-]+$/.test(part))) return ''
    const lastTwo = parts.slice(-2).join('.')
    if (SECOND_LEVEL.has(lastTwo)) return parts.length >= 3 ? parts.slice(-3).join('.') : ''
    return lastTwo
}

export function emailDomain(email) {
    const value = String(email || '').trim().toLowerCase()
    const at = value.lastIndexOf('@')
    return at > 0 ? value.slice(at + 1) : ''
}

export function isFreeMailDomain(domain) {
    const value = String(domain || '').toLowerCase()
    return FREE_MAIL.has(value) || FREE_MAIL.has(registrableDomain(value)) || FREE_MAIL_FAMILY_RE.test(value)
}

// acme-labs.co.uk → "Acme Labs"
export function companyNameFromDomain(domain) {
    const label = String(domain || '').split('.')[0] || ''
    return label.split(/[-_]+/).filter(Boolean).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

export function accountFromEmail(email, { company } = {}) {
    const domain = registrableDomain(emailDomain(email))
    if (!domain || isFreeMailDomain(domain) || isDisposableEmail(`x@${domain}`)) return null
    return { domain, name: cleanText(company) || companyNameFromDomain(domain), source: 'email' }
}

// clientIpData.connection (see livedemoHelpers.mapIpWhoOrgResponse). Needs a domain: org names alone don't join with emails.
export function accountFromIp(connection) {
    if (!connection || typeof connection !== 'object') return null
    const type = String(connection.connection_type || connection.type || '')
    if (CONSUMER_TYPE_RE.test(type)) return null
    const org = cleanText(connection.org || connection.asn_org)
    const domain = registrableDomain(String(connection.domain || '').replace(/^https?:\/\//i, '').split('/')[0])
    if (!domain || isFreeMailDomain(domain)) return null
    if (!BUSINESS_TYPE_RE.test(type)) {
        // No usable type: trust only a named org that isn't the network operator itself
        const isp = cleanText(connection.isp)
        if (!org || NETWORK_OPERATOR_RE.test(org) || NETWORK_OPERATOR_RE.test(domain) || (isp && isp.toLowerCase() === org.toLowerCase())) return null
    }
    return { domain, name: org || companyNameFromDomain(domain), source: 'ip' }
}

// The company named in a lead form, when the form has such a field
export function formCompany(data = {}) {
    const keys = ['company', 'companyName', 'company_name', 'organization', 'organisation']
    for (const key of keys) {
        if (typeof data[key] === 'string' && data[key].trim()) return cleanText(data[key])
    }
    return ''
}

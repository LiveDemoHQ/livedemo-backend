import dns from 'dns/promises'
import net from 'net'
import axios from 'axios'

// Author-supplied URLs (crawl roots, webhook targets) are fetched server-side,
// so they must resolve to the public internet only — never the VPC, metadata
// endpoints or localhost.

function parseIpv4(ip) {
    const parts = String(ip).split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
    return parts
}

function ipv4FromHextets(hi, lo) {
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
}

// Node's URL parser rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1]. Also catch
// NAT64 (64:ff9b::/96) and IPv4-compatible (::a.b.c.d) embeddings.
export function embeddedIpv4(ip) {
    const v6 = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '')
    if (net.isIPv4(v6)) return v6

    const dottedMapped = v6.match(/:ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (dottedMapped) return dottedMapped[1]

    const hexMapped = v6.match(/:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hexMapped) return ipv4FromHextets(parseInt(hexMapped[1], 16), parseInt(hexMapped[2], 16))

    const nat64Dotted = v6.match(/^64:ff9b:(?:0:){0,4}:?(\d{1,3}(?:\.\d{1,3}){3})$/)
        || v6.match(/^64:ff9b::(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (nat64Dotted) return nat64Dotted[1]

    const nat64Hex = v6.match(/^64:ff9b:(?:0:){0,4}:?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
        || v6.match(/^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (nat64Hex) return ipv4FromHextets(parseInt(nat64Hex[1], 16), parseInt(nat64Hex[2], 16))

    const compatDotted = v6.match(/^::(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (compatDotted) return compatDotted[1]

    const compatHex = v6.match(/^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (compatHex && v6 !== '::1') return ipv4FromHextets(parseInt(compatHex[1], 16), parseInt(compatHex[2], 16))

    return null
}

function isPrivateIpv4(ip) {
    const parts = parseIpv4(ip)
    if (!parts) return true
    const [a, b] = parts
    return a === 10 || a === 127 || a === 0
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127)
        || a >= 224
}

function isPrivateIp(ip) {
    const mapped = embeddedIpv4(ip)
    if (mapped) return isPrivateIpv4(mapped)
    if (net.isIPv4(ip)) return isPrivateIpv4(ip)
    if (!net.isIPv6(ip)) return true

    const v6 = ip.toLowerCase()
    return v6 === '::1' || v6 === '::'
        || v6.startsWith('fc') || v6.startsWith('fd')
        || v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb')
}

// QA stack only (webhook sink, fixture site): exact host names from QA_PRIVATE_HOST_ALLOWLIST.
// Ignored unless ENV is dev or qa, so prod, staging and a missing ENV stay closed.
function isQaHost(host) {
    if (!['dev', 'qa'].includes(process.env.ENV)) return false
    return String(process.env.QA_PRIVATE_HOST_ALLOWLIST || '').split(',').map(h => h.trim()).filter(Boolean).includes(host)
}

// Returns the parsed URL or throws. httpsOnly for webhooks.
// ponytail: resolve-then-fetch leaves a DNS-rebinding window; pin the resolved IP
// in a custom agent `lookup` if this ever guards something more sensitive.
export async function assertPublicUrl(raw, { httpsOnly = false } = {}) {
    let url
    try {
        url = new URL(String(raw || '').trim())
    } catch {
        throw new Error('Not a valid URL')
    }
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const qaHost = isQaHost(host)
    const protocols = httpsOnly && !qaHost ? ['https:'] : ['http:', 'https:']
    if (!protocols.includes(url.protocol)) throw new Error(httpsOnly ? 'URL must use https' : 'URL must use http or https')
    if (url.username || url.password) throw new Error('URL must not contain credentials')
    if (qaHost) return url

    const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(a => a.address)
    if (!addresses.length || addresses.some(isPrivateIp)) throw new Error('URL must point to a public host')
    return url
}

// Follow redirects by hand so a public URL cannot 302 onto a private host.
export async function fetchPublicUrl(raw, axiosOpts = {}, { maxRedirects = 3, httpsOnly = false } = {}) {
    let current = String(raw)
    for (let hop = 0; hop <= maxRedirects; hop++) {

        await assertPublicUrl(current, { httpsOnly })
        const response = await axios.get(current, {
            ...axiosOpts,
            maxRedirects: 0,
            validateStatus: status => status >= 200 && status < 400
        })
        if (response.status >= 300 && response.headers.location) {

            current = new URL(response.headers.location, current).toString()
            continue
        }
        return response
    }
    throw new Error('Too many redirects')
}

export { isPrivateIp }

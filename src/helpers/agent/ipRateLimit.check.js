// node src/helpers/agent/ipRateLimit.check.js
import assert from 'assert'
import { clientIp } from './ipRateLimit.js'
import { clientIp as rateLimitClientIp } from './rateLimit.js'

const req = (xff, cf, remote) => ({
    headers: { ...(xff && { 'x-forwarded-for': xff }), ...(cf && { 'cf-connecting-ip': cf }) },
    socket: { remoteAddress: remote }
})

// What prod sees through Cloudflare + Traefik: "<client>, <Cloudflare edge>"
assert.equal(clientIp(req('198.51.100.7, 172.70.1.2', '198.51.100.7')), '198.51.100.7')
// Forged first hop (the 2026-12-23 scan sent 203.0.113.x): ignored
assert.equal(clientIp(req('203.0.113.9, 198.51.100.7, 172.70.1.2', '198.51.100.7')), '198.51.100.7')
assert.equal(clientIp(req('203.0.113.9, 198.51.100.7, 172.70.1.2')), '198.51.100.7')
// Straight to the origin: Traefik dropped the client's header and appended the peer; a forged cf-connecting-ip is ignored
assert.equal(clientIp(req('198.51.100.7', '203.0.113.9')), '198.51.100.7')
// IPv6 edge
assert.equal(clientIp(req('2001:db8::1, 2606:4700::1111', '2001:db8::1')), '2001:db8::1')
// No proxy headers (in-cluster caller)
assert.equal(clientIp(req('', '', '10.42.0.5')), '10.42.0.5')
assert.equal(clientIp(req('', '', undefined)), 'unknown')
// agent chat/recap limits use the same answer
assert.equal(rateLimitClientIp(req('203.0.113.9, 198.51.100.7, 172.70.1.2', '198.51.100.7')), '198.51.100.7')

console.log('ipRateLimit.check.js ok')

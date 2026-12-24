import net from 'net'
import LambdaRateLimiter from 'lambda-rate-limiter'
import ResponseCodes from '../../constants/ResponseCodes.js'
import { httpError } from './http.js'

import logger from '../logger.js'

// Cloudflare edge ranges, same list as Traefik's websecure forwardedHeaders.trustedIPs
// (netcup/kubernetes/traefik/traefik-config.yml). https://www.cloudflare.com/ips/
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'
]
const cloudflare = new net.BlockList()
for (const range of CLOUDFLARE_RANGES) {
  const [address, prefix] = range.split('/')
  cloudflare.addSubnet(address, Number(prefix), net.isIPv6(address) ? 'ipv6' : 'ipv4')
}

function isCloudflare(ip) {
  const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null
  return Boolean(type) && cloudflare.check(ip, type)
}

// Traefik appends its TCP peer to x-forwarded-for and keeps what came before only when that peer is
// Cloudflare. So the last hop is the peer: a Cloudflare edge (then cf-connecting-ip is the client, Cloudflare
// overwrites it) or the client itself (straight to the origin). Everything before it is client-written:
// keying on the first hop let the 2026-12-23 scan dodge the /urldemos limit with made-up addresses.
export function clientIp(req) {
  const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((hop) => hop.trim()).filter(Boolean)
  const peer = hops[hops.length - 1] || req.socket?.remoteAddress || ''
  if (isCloudflare(peer)) {
    return String(req.headers['cf-connecting-ip'] || hops[hops.length - 2] || peer).trim()
  }
  return peer || 'unknown'
}

// `limit` hits per IP per `interval` ms (window starts on the IP's first hit).
// ponytail: in-memory per process, so each pod counts on its own. Upgrade: Redis.
export default function ipRateLimit({ limit, interval, message }) {
  const limiter = LambdaRateLimiter({ interval, uniqueTokenPerInterval: 5000 })
  return async function check(req) {
    const ip = clientIp(req)
    await limiter.check(limit, ip).catch(() => {
      logger.info('[rate-limit]', { eventName: 'IP_RATE_LIMIT', data: { detail: [message, ip] } })
      httpError(ResponseCodes['429_TOO_MANY_REQUESTS'], message)
    })
  }
}

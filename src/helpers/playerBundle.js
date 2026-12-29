import ENV from '../envServer.js'

// Where a player script is loaded from. PLAYER_BUNDLE_BASE (QA, staging) wins;
// without it: the local dev server in dev, the production CDN everywhere else.
export default function playerBundleUrl(file, devPort) {
    const base = String(process.env.PLAYER_BUNDLE_BASE || '').replace(/\/$/, '')
    if (base) return `${base}/${file}`
    if (ENV.ENV === 'dev') return `http://localhost.mine:${devPort}/${file}`
    return `https://livedemo-cdn.s3.us-east-1.amazonaws.com/static/${file}`
}

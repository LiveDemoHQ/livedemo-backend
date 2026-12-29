// node src/helpers/playerBundle.check.js
import assert from 'assert'
import ENV from '../envServer.js'
import playerBundleUrl from './playerBundle.js'

delete process.env.PLAYER_BUNDLE_BASE
ENV.ENV = 'prod'
assert.strictEqual(playerBundleUrl('injectScript.bundle.js', 8080), 'https://livedemo-cdn.s3.us-east-1.amazonaws.com/static/injectScript.bundle.js')
ENV.ENV = 'dev'
assert.strictEqual(playerBundleUrl('agentInjectScript.bundle.js', 8081), 'http://localhost.mine:8081/agentInjectScript.bundle.js')
process.env.PLAYER_BUNDLE_BASE = 'http://qa.test:9000/'
ENV.ENV = 'qa'
assert.strictEqual(playerBundleUrl('injectScript.bundle.js', 8080), 'http://qa.test:9000/injectScript.bundle.js')

console.log('playerBundle.check.js ok')

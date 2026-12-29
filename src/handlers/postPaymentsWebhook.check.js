// node src/handlers/postPaymentsWebhook.check.js
// Signature rules of the Stripe webhook. No database, no network.
import assert from 'assert'
import express from 'express'
import Stripe from 'stripe'
import ENV from '../envServer.js'
import handler from './postPaymentsWebhook.js'

const SECRET = 'whsec_check'
ENV.STRIPE_SECRET_KEY = 'sk_test_check'

const app = express()
app.use((req, res, next) => { req.mongo = { conn: null, Models: {} }; next() })
app.post('/payments/webhook', express.raw({ type: 'application/json' }), handler)
const server = app.listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))

const payload = JSON.stringify({ id: 'evt_check', type: 'check.unhandled', data: { object: {} } })
const signed = secret => new Stripe(ENV.STRIPE_SECRET_KEY).webhooks.generateTestHeaderString({ payload, secret })
const post = async ({ env, secret, signature }) => {
    ENV.ENV = env
    ENV.STRIPE_WEBHOOK_SECRET = secret
    const response = await fetch(`http://127.0.0.1:${server.address().port}/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(signature && { 'Stripe-Signature': signature }) },
        body: payload
    })
    await response.text()
    return response.status
}

for (const env of ['dev', 'prod']) {
    assert.strictEqual(await post({ env, secret: SECRET, signature: signed(SECRET) }), 200, `${env}: signed event`)
    assert.strictEqual(await post({ env, secret: SECRET }), 400, `${env}: no signature header`)
    assert.strictEqual(await post({ env, secret: SECRET, signature: signed('whsec_other') }), 400, `${env}: wrong signature`)
}
assert.strictEqual(await post({ env: 'prod', secret: '' }), 400, 'prod without a secret refuses')
assert.strictEqual(await post({ env: '', secret: '' }), 400, 'unset ENV without a secret refuses')
assert.strictEqual(await post({ env: 'dev', secret: '' }), 200, 'local dev without a secret still works')

server.close()
console.log('postPaymentsWebhook.check.js ok')
process.exit(0)

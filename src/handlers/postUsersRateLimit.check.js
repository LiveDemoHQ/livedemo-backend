// node src/handlers/postUsersRateLimit.check.js
// The signup limit keys on the peer Traefik saw, not on the client-written first
// x-forwarded-for hop. No database: every attempt fails after the limiter has counted it.
import assert from 'assert'
import express from 'express'
import handler from './postUsers.js'

const app = express()
app.use(express.json())
app.use((req, res, next) => { req.mongo = { conn: null, Models: {} }; next() })
app.post('/users', handler)
const server = app.listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))

const statuses = []
for (let i = 1; i <= 6; i++) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/users`, {
        method: 'POST',
        // A new made-up first hop on every attempt, the same real peer
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i}, 198.51.100.7` },
        body: JSON.stringify({ email: `check${i}@no-mx.invalid`, password: 'Correct-Horse-1', fullName: 'Rate Check' })
    })
    await response.text()
    statuses.push(response.status)
}

assert.ok(statuses.slice(0, 5).every(status => status !== 429), `first five pass the limiter: ${statuses}`)
assert.strictEqual(statuses[5], 429, `sixth is limited despite the forged hop: ${statuses}`)

server.close()
console.log('postUsersRateLimit.check.js ok')
process.exit(0)

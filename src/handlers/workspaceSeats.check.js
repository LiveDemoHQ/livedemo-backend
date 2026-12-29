// node src/handlers/workspaceSeats.check.js
// Invite / remove against a throwaway database (dropped at the end) and a fake SES endpoint.
// Needs a local MongoDB.
import assert from 'assert'
import http from 'http'
import express from 'express'
import mongoose from 'mongoose'

const DB = process.env.CHECK_DB_URI || `mongodb://127.0.0.1:27017/livedemo_seats_check_${process.pid}`
assert.ok(!/\/livedemo(_app)?(\?|$)/.test(DB), 'refusing to run against a real database')

const ses = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/xml' })
        res.end('<SendTemplatedEmailResponse xmlns="http://ses.amazonaws.com/doc/2010-12-01/"><SendTemplatedEmailResult><MessageId>fake</MessageId></SendTemplatedEmailResult></SendTemplatedEmailResponse>')
    })
})
await new Promise(resolve => ses.listen(0, '127.0.0.1', resolve))
process.env.AWS_ENDPOINT_URL_SES = `http://127.0.0.1:${ses.address().port}`
process.env.SES_ACCESS_KEY_ID = 'test'
process.env.SES_SECRET_ACCESS_KEY = 'test'

// Imported after the env above: the SES client is built at import time
const { initModels, getModels } = await import('../models/index.js')
const { default: addUser } = await import('./postWorkspaceAddUser.js')
const { default: removeUser } = await import('./postWorkspaceRemoveUser.js')
const { default: MembersAllowed } = await import('../constants/SubscriptionTypesMembersAllowed.js')
const { default: SubscriptionTypes } = await import('../constants/SubscriptionTypes.js')

// Every stored plan type has a seat allowance (they were all undefined, so checkout gave 1 seat)
for (const type of Object.values(SubscriptionTypes)) {
    assert.strictEqual(MembersAllowed[type], type.includes('growth') ? 20 : 5, `seats for ${type}`)
}

const conn = mongoose.createConnection(DB, { bufferCommands: false, directConnection: true })
await conn.asPromise()
initModels(conn)
const Models = getModels(conn)

let server
try {
    const { ObjectId } = mongoose.Types
    const W = new ObjectId()
    const A = new ObjectId()
    const legacy = new ObjectId()
    await Models.User.insertMany([
        { _id: A, name: 'Ada Admin', email: 'ada@example.com', workspaces: [W] },
        // A member who was added before seats were tracked
        { _id: legacy, name: 'Old Member', email: 'old@example.com', workspaces: [W] },
    ])
    await Models.Workspace.create({ _id: W, name: 'Acme', adminUser: A, users: [A, legacy], invitedEmails: [] })
    const subscription = await Models.Subscription.create({ userId: A, type: 'pro_monthly', active: true, expired: false, membersAllowed: 2 })
    await Models.User.updateOne({ _id: A }, { $set: { subscriptions: [subscription._id] } })
    await Models.AuthToken_User.create({ token: 'tok-seat-check', userId: A })

    const app = express()
    app.use(express.json())
    app.use((req, res, next) => { req.mongo = { conn, Models }; next() })
    app.post('/workspaces/:workspaceId/addUser', addUser)
    app.post('/workspaces/:workspaceId/removeUser', removeUser)
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))

    const call = async (action, email) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/workspaces/${W}/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-seat-check' },
            body: JSON.stringify({ email })
        })
        return { status: response.status, body: await response.text() }
    }
    const seats = async () => (await Models.Subscription.findById(subscription._id).lean()).membersAllowed

    assert.strictEqual((await call('addUser', 'bea@example.com')).status, 200)
    assert.strictEqual((await call('addUser', 'cal@example.com')).status, 200)
    assert.strictEqual(await seats(), 0)

    const full = await call('addUser', 'dee@example.com')
    assert.strictEqual(full.status, 400)
    assert.match(full.body, /All member seats on your plan are in use/)

    assert.strictEqual((await call('removeUser', 'bea@example.com')).status, 200)
    assert.strictEqual(await seats(), 1, 'removing an invite gives the seat back')
    assert.strictEqual((await call('removeUser', 'bea@example.com')).status, 200)
    assert.strictEqual(await seats(), 1, 'removing twice does not add seats')
    assert.strictEqual((await call('removeUser', 'old@example.com')).status, 200)
    assert.strictEqual(await seats(), 1, 'a seat that was never charged is not refunded')
    assert.strictEqual((await call('addUser', 'dee@example.com')).status, 200)

    // Invited before signing up: signup adds the workspace to the user, not the user to workspace.users
    const cal = await Models.User.create({ name: 'Cal Invited', email: 'cal@example.com', workspaces: [W] })
    assert.strictEqual((await call('removeUser', 'cal@example.com')).status, 200)
    const after = await Models.User.findById(cal._id).lean()
    assert.ok(!after.workspaces.map(String).includes(String(W)), 'a removed member loses access')

    console.log('workspaceSeats.check.js ok')
} finally {
    server?.close()
    ses.close()
    await conn.dropDatabase()
    await conn.close()
}
process.exit(0)

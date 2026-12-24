// node src/handlers/demoLibrary.check.js
// Needs a local MongoDB. Uses (and drops) a throwaway database, never livedemo_app.
import assert from 'assert'
import express from 'express'
import mongoose from 'mongoose'
import { initModels, getModels } from '../models/index.js'
import libraryRoleGuard from '../middlewares/libraryRoleGuard.js'
import captureStoryRevision from '../middlewares/captureStoryRevision.js'
import getStoriesHandler from './getStories.js'
import {
    getDemoLibrary,
    getDemoLibraryFolders,
    postDemoLibraryFolder,
    patchDemoLibraryFolder,
    deleteDemoLibraryFolder,
    postDemoLibraryMove,
    postDemoLibraryStatus,
    putDemoLibraryRole,
} from './demoLibrary.js'
import { screenTexts, textSnippet, searchWords, folderSubtreeIds, memberRole } from '../helpers/demoLibrary.js'

const DB = process.env.CHECK_DB_URI || `mongodb://localhost:27017/livedemo_library_check_${process.pid}`
assert.ok(!/\/livedemo_app(\?|$)/.test(DB), 'refusing to run against livedemo_app')

const { ObjectId } = mongoose.Types
const DAY = 24 * 60 * 60 * 1000

const conn = mongoose.createConnection(DB, { bufferCommands: false, directConnection: true })
await conn.asPromise()
initModels(conn)
const Models = getModels(conn)

let server
try {
    // ── pure helpers ──────────────────────────────────────────────────────────
    assert.deepStrictEqual(screenTexts({ steps: [{ view: { popup: { title: '', description: '<span class="x">Hello</span>' } } }] }), ['Hello'], 'markup is not searchable text')
    const texts = screenTexts({ steps: [{ view: { popup: { description: '<p>Ask a <b>revenue</b> question</p>' } } }] })
    assert.ok(textSnippet(texts, 'revenue question', searchWords('revenue question')).includes('Ask a revenue question'))
    assert.deepStrictEqual(searchWords('  Revenue  revenue Q4 '), ['revenue', 'q4'])
    const tree = [{ _id: 'a', parentId: null }, { _id: 'b', parentId: 'a' }, { _id: 'c', parentId: 'b' }, { _id: 'd', parentId: null }]
    assert.deepStrictEqual(folderSubtreeIds(tree, 'a').sort(), ['a', 'b', 'c'])
    assert.strictEqual(memberRole({ adminUser: 'u1', memberRoles: [{ userId: 'u2', role: 'sales' }] }, 'u2'), 'sales')
    assert.strictEqual(memberRole({ adminUser: 'u1', memberRoles: [{ userId: 'u1', role: 'sales' }] }, 'u1'), 'admin')

    // ── fixtures ──────────────────────────────────────────────────────────────
    const W = new ObjectId()
    const W2 = new ObjectId()
    const [A, E, S, X] = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()]
    await Models.User.insertMany([
        { _id: A, name: 'Ada Admin', email: 'ada@example.com', workspaces: [W] },
        { _id: E, name: 'Eve Editor', email: 'eve@example.com', workspaces: [W] },
        { _id: S, name: 'Sam Sales', email: 'sam@example.com', workspaces: [W] },
        { _id: X, name: 'Xan Outsider', email: 'xan@example.com', workspaces: [W2] },
    ])
    await Models.Workspace.insertMany([
        { _id: W, name: 'Acme', adminUser: A, users: [A, E, S] },
        { _id: W2, name: 'Other', adminUser: X, users: [X] },
    ])
    const tokens = { admin: 'tok-admin-check', editor: 'tok-editor-check', sales: 'tok-sales-check', outsider: 'tok-outsider-check' }
    await Models.AuthToken_User.create({ token: tokens.admin, userId: A })
    await Models.AuthToken_User.create({ token: tokens.editor, userId: E })
    await Models.AuthToken_User.create({ token: tokens.sales, userId: S })
    await Models.AuthToken_User.create({ token: tokens.outsider, userId: X })

    const [s1, s2, s3, s4, s5] = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()]
    const screen = (storyId, workspaceId, description, extra = {}) => ({
        _id: new ObjectId(), storyId, workspaceId, type: 'Screen_Screenshot', index: 0, imageUrl: `https://cdn.example.com/${storyId}.png`,
        steps: [{ view: { viewType: 'popup', popup: { title: 'Welcome', description } } }], ...extra,
    })
    const screens = [
        screen(s1, W, '<p>Ask a <b>revenue</b> question</p>'),
        screen(s2, W, '<p>Connect your CRM in one click</p>'),
        screen(s3, W, '<p>Explore freely</p>'),
        screen(s4, W, '<p>revenue question, deleted</p>'),
        screen(s5, W2, '<p>revenue question, other workspace</p>'),
    ]
    await Models.Screen.collection.insertMany(screens)
    await Models.Story.insertMany([
        { _id: s1, name: 'Forecast tour', workspaceId: W, userId: E, screens: [screens[0]._id], isPublished: true, custom: { variables: [{ name: 'company', value: 'Acme' }] } },
        { _id: s2, name: 'Onboarding flow', workspaceId: W, userId: A, screens: [screens[1]._id] },
        { _id: s3, name: 'Pipeline sandbox', workspaceId: W, userId: E, mode: 'sandbox', screens: [screens[2]._id] },
        { _id: s4, name: 'Old forecast', workspaceId: W, userId: E, deletedAt: new Date(), screens: [screens[3]._id] },
        { _id: s5, name: 'Forecast elsewhere', workspaceId: W2, userId: X, screens: [screens[4]._id] },
    ])
    const now = Date.now()
    await Models.Session.insertMany([
        { workspaceId: W, storyId: s1, startTimestamp: now - DAY },
        { workspaceId: W, storyId: s1, startTimestamp: now - 2 * DAY },
        { workspaceId: W, storyId: s1, startTimestamp: now - 3 * DAY },
        { workspaceId: W, storyId: s1, startTimestamp: now - 40 * DAY },
        { workspaceId: W, storyId: s2, startTimestamp: now - DAY },
    ])
    await Models.Link.insertMany([
        { name: 'Prospect A', workspaceId: W, storyId: s1 },
        { name: 'Prospect B', workspaceId: W, storyId: s1 },
    ])

    // ── app ───────────────────────────────────────────────────────────────────
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => { req.mongo = { conn, Models }; next() })
    app.use('/workspaces/:workspaceId', libraryRoleGuard)
    app.get('/workspaces/:workspaceId/stories', getStoriesHandler)
    app.get('/workspaces/:workspaceId/demo-library', getDemoLibrary)
    app.get('/workspaces/:workspaceId/demo-library/folders', getDemoLibraryFolders)
    app.post('/workspaces/:workspaceId/demo-library/folders', postDemoLibraryFolder)
    app.patch('/workspaces/:workspaceId/demo-library/folders/:folderId', patchDemoLibraryFolder)
    app.delete('/workspaces/:workspaceId/demo-library/folders/:folderId', deleteDemoLibraryFolder)
    app.post('/workspaces/:workspaceId/demo-library/move', postDemoLibraryMove)
    app.post('/workspaces/:workspaceId/demo-library/status', postDemoLibraryStatus)
    app.put('/workspaces/:workspaceId/demo-library/roles/:userId', putDemoLibraryRole)
    // Stand-ins for real editor routes, to see what the guard lets through
    app.patch('/workspaces/:workspaceId/stories/:storyId', (req, res) => res.json({ edited: true }))
    app.post('/workspaces/:workspaceId/stories/:storyId/links', (req, res) => res.json({ link: true }))
    app.post('/workspaces/:workspaceId/stories/:storyId/sessions', (req, res) => res.json({ session: true }))

    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
    const base = `http://127.0.0.1:${server.address().port}`
    async function call(who, method, path, body) {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
        const text = await res.text()
        let json = null
        try { json = text ? JSON.parse(text) : null } catch (e) { json = text }
        return { status: res.status, body: json }
    }
    const ws = `/workspaces/${W}`
    const ids = (list) => list.map((item) => String(item._id)).sort()

    // ── folders ───────────────────────────────────────────────────────────────
    let r = await call('editor', 'POST', `${ws}/demo-library/folders`, { name: '  Product   A ' })
    assert.strictEqual(r.status, 200, JSON.stringify(r.body))
    const F = r.body.folder._id
    assert.strictEqual(r.body.folder.name, 'Product A')
    r = await call('editor', 'POST', `${ws}/demo-library/folders`, { name: 'product a' })
    assert.strictEqual(r.status, 409, 'sibling names are unique, case-insensitive')
    r = await call('editor', 'POST', `${ws}/demo-library/folders`, { name: 'Q4', parentId: F })
    assert.strictEqual(r.status, 200)
    const F2 = r.body.folder._id
    r = await call('editor', 'PATCH', `${ws}/demo-library/folders/${F}`, { parentId: F2 })
    assert.strictEqual(r.status, 400, 'a folder cannot move inside its own subfolder')
    r = await call('outsider', 'GET', `${ws}/demo-library/folders`)
    assert.strictEqual(r.status, 401, 'non-members are rejected')

    // ── move ──────────────────────────────────────────────────────────────────
    r = await call('editor', 'POST', `${ws}/demo-library/move`, { ids: [String(s1), String(s5)], folderId: F })
    assert.strictEqual(r.status, 200)
    assert.strictEqual(r.body.moved, 1, 'a story from another workspace is not moved')
    r = await call('editor', 'POST', `${ws}/demo-library/move`, { ids: [String(s2)], folderId: F2 })
    assert.strictEqual(r.status, 200)
    r = await call('editor', 'GET', `${ws}/stories?page=1&folderId=root`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s3)])
    r = await call('editor', 'GET', `${ws}/stories?page=1&folderId=${F}`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s1)])
    r = await call('editor', 'GET', `${ws}/stories?page=1&folderId=${F}&deep=1`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s1), String(s2)].sort())
    assert.ok(Array.isArray(r.body.newestIds) && r.body.newestIds.length === 3)
    r = await call('editor', 'GET', `${ws}/demo-library/folders`)
    assert.deepStrictEqual(r.body.folders.map((f) => [f.name, f.count]), [['Product A', 1], ['Q4', 1]])

    // ── approval status ───────────────────────────────────────────────────────
    r = await call('editor', 'POST', `${ws}/demo-library/status`, { ids: [String(s3)], status: 'in_review' })
    assert.strictEqual(r.status, 200)
    r = await call('editor', 'POST', `${ws}/demo-library/status`, { ids: [String(s1)], status: 'approved' })
    assert.strictEqual(r.status, 403, 'editors cannot approve')
    r = await call('admin', 'POST', `${ws}/demo-library/status`, { ids: [String(s1)], status: 'approved' })
    assert.strictEqual(r.status, 200)
    assert.strictEqual(r.body.approvals[String(s1)].status, 'approved')
    r = await call('editor', 'POST', `${ws}/demo-library/status`, { ids: [String(s1)], status: 'draft' })
    assert.strictEqual(r.status, 403, 'editors cannot un-approve')
    r = await call('editor', 'GET', `${ws}/stories?page=1&status=in_review`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s3)])
    r = await call('editor', 'GET', `${ws}/stories?page=1&status=draft`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s2)])
    r = await call('editor', 'GET', `${ws}/stories?page=1&type=sandbox`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s3)])
    r = await call('editor', 'GET', `${ws}/stories?page=1&owner=${A}`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s2)])

    // ── search (names + step text) ────────────────────────────────────────────
    r = await call('editor', 'GET', `${ws}/stories?search=revenue%20question`)
    assert.deepStrictEqual(ids(r.body), [String(s1)], 'step text hit, deleted and foreign stories excluded')
    r = await call('editor', 'GET', `${ws}/stories?page=1&search=pipeline`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s3)], 'name hit')
    r = await call('editor', 'GET', `${ws}/stories?page=1&search=welcome`)
    assert.strictEqual(r.body.total, 3, 'step titles are searched too')
    r = await call('editor', 'GET', `${ws}/stories?page=1&search=forecast%20welcome`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s1)], 'every word must appear, across name and steps')
    r = await call('editor', 'GET', `${ws}/stories?page=1&search=class`)
    assert.strictEqual(r.body.total, 0, 'markup never matches')

    // ── roles + guard ─────────────────────────────────────────────────────────
    r = await call('editor', 'PUT', `${ws}/demo-library/roles/${S}`, { role: 'sales' })
    assert.strictEqual(r.status, 403, 'only the admin changes roles')
    r = await call('admin', 'PUT', `${ws}/demo-library/roles/${A}`, { role: 'sales' })
    assert.strictEqual(r.status, 400, 'the admin keeps full access')
    r = await call('admin', 'PUT', `${ws}/demo-library/roles/${X}`, { role: 'sales' })
    assert.strictEqual(r.status, 404, 'non-members have no role')
    r = await call('admin', 'PUT', `${ws}/demo-library/roles/${S}`, { role: 'sales' })
    assert.strictEqual(r.status, 200)
    assert.deepStrictEqual(r.body.memberRoles, [{ userId: String(S), role: 'sales' }])
    r = await call('admin', 'PUT', `${ws}/demo-library/roles/${S}`, { role: 'sales' })
    assert.strictEqual(r.body.memberRoles.length, 1, 'setting the same role twice does not duplicate it')

    r = await call('sales', 'PATCH', `${ws}/stories/${s1}`, { name: 'hijack' })
    assert.strictEqual(r.status, 403, 'sales cannot edit demos')
    r = await call('sales', 'POST', `${ws}/demo-library/folders`, { name: 'Mine' })
    assert.strictEqual(r.status, 403, 'sales cannot create folders')
    r = await call('sales', 'POST', `${ws}/stories/${s1}/links`, { name: 'Prospect C' })
    assert.strictEqual(r.status, 200, 'sales can make personalized links')
    r = await call('sales', 'POST', `${ws}/stories/${s1}/sessions`, {})
    assert.strictEqual(r.status, 200, 'player sessions while previewing pass')
    r = await call('editor', 'PATCH', `${ws}/stories/${s1}`, { name: 'ok' })
    assert.strictEqual(r.status, 200, 'editors are not affected')
    r = await call(null, 'PATCH', `${ws}/stories/${s1}`, {})
    assert.strictEqual(r.status, 200, 'requests without a token reach the handler, which does its own auth')

    // ── library ───────────────────────────────────────────────────────────────
    r = await call('sales', 'GET', `${ws}/demo-library?status=all`)
    assert.strictEqual(r.status, 200)
    assert.strictEqual(r.body.role, 'sales')
    assert.deepStrictEqual(ids(r.body.demos), [String(s1)], 'sales only see approved demos')
    const d1 = r.body.demos[0]
    assert.strictEqual(d1.stats.views30d, 3, 'views in the last 30 days')
    assert.strictEqual(d1.stats.links, 2)
    assert.strictEqual(d1.owner.name, 'Eve Editor')
    assert.strictEqual(d1.folderName, 'Product A')
    assert.strictEqual(d1.approval.byName, 'Ada Admin')
    assert.deepStrictEqual(d1.variables, [{ name: 'company', value: 'Acme' }])
    assert.strictEqual(d1.imageUrl, `https://cdn.example.com/${s1}.png`)
    assert.deepStrictEqual(r.body.folders.map((f) => [f.name, f.count]), [['Product A', 1], ['Q4', 0]], 'sales folder counts only count approved demos')
    r = await call('sales', 'GET', `${ws}/stories?page=1`)
    assert.deepStrictEqual(ids(r.body.stories), [String(s1)], 'the demo list is filtered for sales too')

    r = await call('editor', 'GET', `${ws}/demo-library`)
    assert.deepStrictEqual(ids(r.body.demos), [String(s1)], 'library defaults to approved')
    r = await call('editor', 'GET', `${ws}/demo-library?status=all&sort=views`)
    assert.deepStrictEqual(r.body.demos.map((d) => d._id), [String(s1), String(s2), String(s3)], 'most viewed first')
    r = await call('editor', 'GET', `${ws}/demo-library?status=all&search=connect%20your`)
    assert.deepStrictEqual(ids(r.body.demos), [String(s2)])
    assert.ok(r.body.demos[0].match.includes('Connect your CRM'), 'step text snippet')
    r = await call('editor', 'GET', `${ws}/demo-library?status=all&sort=name`)
    assert.deepStrictEqual(r.body.demos.map((d) => d.name), ['Forecast tour', 'Onboarding flow', 'Pipeline sandbox'])

    // ── delete folder: contents move up ───────────────────────────────────────
    r = await call('editor', 'DELETE', `${ws}/demo-library/folders/${F}`)
    assert.strictEqual(r.status, 200)
    assert.deepStrictEqual(r.body.folders.map((f) => [f.name, f.parentId]), [['Q4', null]])
    const s1Doc = await Models.Story.findById(s1).lean()
    assert.strictEqual(s1Doc.folderId, undefined, 'demos in a deleted top-level folder go back to the top level')
    const s2Doc = await Models.Story.findById(s2).lean()
    assert.strictEqual(String(s2Doc.folderId), F2, 'demos in subfolders stay put')

    // ── editedAt: screen edits bump the story ────────────────────────────────
    const before = (await Models.Story.findById(s3).lean()).updatedAt
    await new Promise((resolve) => setTimeout(resolve, 15))
    const listeners = {}
    const fakeRes = { statusCode: 200, on: (name, fn) => { listeners[name] = fn } }
    await new Promise((resolve) => captureStoryRevision('screen', 'step:update')(
        { mongo: { Models }, params: { workspaceId: String(W), storyId: String(s3), screenId: String(screens[2]._id) } },
        fakeRes,
        resolve
    ))
    listeners.finish()
    await new Promise((resolve) => setTimeout(resolve, 150))
    const after = await Models.Story.findById(s3).lean()
    assert.ok(after.editedAt instanceof Date, 'editedAt is set')
    assert.ok(after.updatedAt > before, 'updatedAt moves with it, so cards show the real last edit')

    console.log('demoLibrary.check: all checks passed')
} finally {
    if (server) {

        await new Promise((resolve) => server.close(resolve))
    }
    await conn.dropDatabase()
    await conn.close()
}

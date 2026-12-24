// node src/helpers/redaction/redactionService.check.js
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { stringifyRrwebEvents, decodeRrwebEvents } from '../rrwebEventNames.js'
import { setElementRedaction, nodesAreRedacted, replaceValueInStory } from './redactionService.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-redaction-'))
const basePath = path.join(dir, 'base.json')
const deltaPath = path.join(dir, 'delta.json')

const baseEvents = [
  { type: 4, timestamp: 1, data: { href: 'https://app.example.com', width: 1200, height: 800 } },
  {
    type: 2,
    timestamp: 2,
    data: {
      node: {
        type: 0, id: 1, childNodes: [{
          type: 2, id: 2, tagName: 'body', attributes: {}, childNodes: [
            { type: 2, id: 10, tagName: 'div', attributes: { style: 'color: red' }, childNodes: [
              { type: 3, id: 11, textContent: 'Customer: Jane Doe' },
              { type: 2, id: 12, tagName: 'span', attributes: { title: 'jane@acme.com' }, childNodes: [{ type: 3, id: 13, textContent: 'jane@acme.com' }] },
            ] },
            { type: 2, id: 20, tagName: 'p', attributes: {}, childNodes: [{ type: 3, id: 21, textContent: 'Contact jane@acme.com today' }] },
          ],
        }],
      },
      initialOffset: { left: 0, top: 0 },
    },
  },
]
const deltaEvents = [
  { type: 3, timestamp: 10, data: { source: 0, texts: [{ id: 11, value: 'Customer: Jane A. Doe' }], attributes: [], removes: [], adds: [] } },
]
const writeFiles = () => {
  fs.writeFileSync(basePath, stringifyRrwebEvents(JSON.parse(JSON.stringify(baseEvents))))
  fs.writeFileSync(deltaPath, stringifyRrwebEvents(JSON.parse(JSON.stringify(deltaEvents))))
}
const readAll = () => fs.readFileSync(basePath, 'utf8') + fs.readFileSync(deltaPath, 'utf8')
writeFiles()
const originalJson = [basePath, deltaPath].map((p) => JSON.stringify(decodeRrwebEvents(JSON.parse(fs.readFileSync(p, 'utf8')))))

// ---- in-memory Models ----
const screens = [
  { _id: 'b1', storyId: 's1', workspaceId: 'w1', index: 0, recordingRole: 'base', snapshotPath: basePath },
  { _id: 'd1', storyId: 's1', workspaceId: 'w1', index: 1, recordingRole: 'delta', baseScreenId: 'b1', eventsPath: deltaPath, eventCount: 1 },
]
const query = (value) => ({ lean: async () => value, select() { return this }, then: (res, rej) => Promise.resolve(value).then(res, rej) })
let seq = 0
const redactions = []
const makeDoc = (data) => {
  const doc = { _id: `r${++seq}`, ...data }
  doc.save = async () => doc
  return doc
}
const matches = (doc, q) => Object.keys(q).every((k) => {
  const want = q[k]
  if (want && typeof want === 'object' && '$ne' in want) {
    return doc[k] !== want.$ne
  }
  return String(doc[k]) === String(want)
})
const Models = {
  Screen: {
    find: (q) => query(screens.filter((s) => matches(s, q))),
    updateOne: async () => ({}),
  },
  ScreenRedaction: {
    findOne: (q) => query(redactions.find((d) => matches(d, q)) || null),
    find: (q) => query(redactions.filter((d) => matches(d, q))),
    create: async (data) => {
      const doc = makeDoc(data)
      redactions.push(doc)
      return doc
    },
    deleteOne: async ({ _id }) => {
      const i = redactions.findIndex((d) => d._id === _id)
      if (i !== -1) {
        redactions.splice(i, 1)
      }
    },
  },
}
const deltaScreen = screens[1]

// Blur from a delta screen: the base file must be redacted too
const blurred = await setElementRedaction({ Models, screenDoc: deltaScreen, elementNodeId: 10, blurred: true })
assert.strictEqual(blurred.status, 'redacted')
assert.ok(!/Jane|jane@acme/.test(fs.readFileSync(basePath, 'utf8').replace('Contact jane@acme.com today', '')), 'base file redacted')
assert.ok(!/Jane/.test(fs.readFileSync(deltaPath, 'utf8')), 'delta file redacted')
assert.ok(readAll().includes('Contact jane@acme.com today'), 'sibling text untouched')
assert.strictEqual(redactions.length, 1)
assert.ok(Buffer.isBuffer(redactions[0].originals))
assert.strictEqual(await nodesAreRedacted({ Models, screenDoc: deltaScreen, nodeIds: [13] }), true)
assert.strictEqual(await nodesAreRedacted({ Models, screenDoc: deltaScreen, nodeIds: [21] }), false)

// blur -> hide keeps content replaced
const hidden = await setElementRedaction({ Models, screenDoc: deltaScreen, elementNodeId: 10, blurred: false, hidden: true })
assert.strictEqual(hidden.status, 'updated')
assert.ok(readAll().includes('visibility: hidden') && !readAll().includes('Jane'))

// un-hide restores the exact original files
const restored = await setElementRedaction({ Models, screenDoc: deltaScreen, elementNodeId: 10, hidden: false })
assert.strictEqual(restored.status, 'restored')
assert.strictEqual(redactions.length, 0, 'originals are deleted on un-blur')
assert.deepStrictEqual([basePath, deltaPath].map((p) => JSON.stringify(decodeRrwebEvents(JSON.parse(fs.readFileSync(p, 'utf8'))))), originalJson)

// nested: inner span, then outer div; un-blur inner first
await setElementRedaction({ Models, screenDoc: screens[0], elementNodeId: 12, blurred: true })
await setElementRedaction({ Models, screenDoc: screens[0], elementNodeId: 10, blurred: true })
const innerOff = await setElementRedaction({ Models, screenDoc: screens[0], elementNodeId: 12, blurred: false })
assert.strictEqual(innerOff.status, 'restored')
assert.ok(!fs.readFileSync(basePath, 'utf8').includes('"jane@acme.com"'), 'outer blur still hides the span')
await setElementRedaction({ Models, screenDoc: screens[0], elementNodeId: 10, blurred: false })
assert.deepStrictEqual([basePath, deltaPath].map((p) => JSON.stringify(decodeRrwebEvents(JSON.parse(fs.readFileSync(p, 'utf8'))))), originalJson)

// story-wide replace
const count = await replaceValueInStory({ Models, storyId: 's1', workspaceId: 'w1', find: 'jane@acme.com', replacement: 'alex@example.com' })
assert.strictEqual(count, 3)
assert.ok(!readAll().includes('jane@acme.com'))

// element that doesn't exist
await assert.rejects(() => setElementRedaction({ Models, screenDoc: screens[0], elementNodeId: 999, blurred: true }), /not found/)

fs.rmSync(dir, { recursive: true, force: true })
console.log('redactionService.check: ok')

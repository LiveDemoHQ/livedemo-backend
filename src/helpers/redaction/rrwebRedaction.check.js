// node src/helpers/redaction/rrwebRedaction.check.js
import assert from 'assert'
import {
  redactChain,
  restoreChain,
  updateFlagsChain,
  computeScope,
  collectImageSources,
  collectTexts,
  replaceInChain,
  readStyleProp,
  setStyleProp,
  findRedactedElementIds,
  REDACTION_ATTR,
  BLUR_FILTER,
  PLACEHOLDER_IMAGE,
} from './rrwebRedaction.js'
import { makeFiller, isFillerText } from './filler.js'

const clone = (x) => JSON.parse(JSON.stringify(x))

// ---- filler ----
assert.strictEqual(makeFiller('Jane Doe <jane@acme.com> 555-0199'), 'Xxxx Xxx <xxxx@xxxx.xxx> 000-0000')
assert.strictEqual(makeFiller(makeFiller('Zoë Ångström 42')), makeFiller('Zoë Ångström 42'))
assert.strictEqual(isFillerText('Xxxx xxx 000'), true)
assert.strictEqual(isFillerText('Jane'), false)

// ---- style helpers keep data URLs with ';' intact ----
const dataUrlStyle = 'color: red; background-image: url("data:image/png;base64,AAA;BBB")'
assert.strictEqual(readStyleProp(dataUrlStyle, 'background-image'), 'url("data:image/png;base64,AAA;BBB")')
assert.strictEqual(setStyleProp(dataUrlStyle, 'filter', 'blur(8px)'), 'color: red; background-image: url("data:image/png;base64,AAA;BBB"); filter: blur(8px)')
assert.strictEqual(setStyleProp('color: red; filter: blur(8px)', 'filter', ''), 'color: red')

// ---- a recording: base snapshot + one delta ----
// 1 html > 2 body > 10 div.card (target) > [11 text "Jane Doe", 12 img, 13 input, 14 a(mailto) > 15 text]
//                 > 20 p > 21 text "Public text"
const base = [
  { type: 4, timestamp: 1000, data: { href: 'https://app.example.com', width: 1280, height: 800 } },
  {
    type: 2,
    timestamp: 1001,
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [{
          type: 2, id: 2, tagName: 'body', attributes: {},
          childNodes: [
            {
              type: 2, id: 10, tagName: 'div', attributes: { class: 'card', style: 'color: red' },
              childNodes: [
                { type: 3, id: 11, textContent: 'Jane Doe' },
                { type: 2, id: 12, tagName: 'img', attributes: { src: 'https://cdn.example.com/jane.png', srcset: 'https://cdn.example.com/jane@2x.png 2x', alt: 'Jane Doe avatar' }, childNodes: [] },
                { type: 2, id: 13, tagName: 'input', attributes: { type: 'text', value: 'jane@acme.com', placeholder: 'Email' }, childNodes: [] },
                { type: 2, id: 14, tagName: 'a', attributes: { href: 'mailto:jane@acme.com', 'data-email': 'jane@acme.com', 'data-state': 'open' }, childNodes: [{ type: 3, id: 15, textContent: 'Email Jane' }] },
                { type: 2, id: 16, tagName: 'style', attributes: {}, childNodes: [{ type: 3, id: 17, textContent: '.card{color:red}', isStyle: true }] },
              ],
            },
            { type: 2, id: 20, tagName: 'p', attributes: {}, childNodes: [{ type: 3, id: 21, textContent: 'Public text' }] },
          ],
        }],
      },
      initialOffset: { left: 0, top: 0 },
    },
  },
]
const delta = [
  { type: 3, timestamp: 2000, data: { source: 2, type: 2, id: 10, x: 5, y: 5 } },
  {
    type: 3,
    timestamp: 2100,
    data: {
      source: 0,
      texts: [{ id: 11, value: 'Jane A. Doe' }, { id: 21, value: 'Still public' }],
      attributes: [{ id: 10, attributes: { style: 'color: blue' } }, { id: 12, attributes: { src: 'https://cdn.example.com/jane-v2.png' } }],
      removes: [],
      adds: [{ parentId: 10, nextId: null, node: { type: 2, id: 30, tagName: 'span', attributes: { title: 'Acme Corp' }, childNodes: [{ type: 3, id: 31, textContent: 'Acme Corp' }] } }],
    },
  },
  { type: 3, timestamp: 2200, data: { source: 5, id: 13, text: 'jane.doe@acme.com', isChecked: false } },
  { type: 3, timestamp: 2300, data: { source: 9, id: 12, type: 0, commands: [] } },
]

const original = [
  { screenId: 'base', events: clone(base) },
  { screenId: 'delta1', events: clone(delta) },
]

// scope
const scope = computeScope(clone(original), 10)
assert.ok([10, 11, 12, 13, 14, 15, 30, 31].every((id) => scope.has(id)), 'scope covers subtree and later adds')
assert.ok(!scope.has(20) && !scope.has(21), 'scope excludes siblings')

// images to blur
const images = collectImageSources(clone(original), 10)
assert.deepStrictEqual(images.sort(), ['https://cdn.example.com/jane-v2.png', 'https://cdn.example.com/jane.png'])

// ---- redact ----
const chain = clone(original)
const imageMap = new Map([['https://cdn.example.com/jane.png', 'https://cdn.livedemo/redacted-1.png']])
const red = redactChain(chain, 10, { flags: { blurred: true }, imageMap })
assert.ok(red.found)
assert.deepStrictEqual([...red.dirty].sort(), [0, 1])
const json = JSON.stringify(chain)
;['Jane', 'jane', 'Acme', 'acme', 'mailto', 'jane@2x'].forEach((secret) => {
  assert.ok(!json.includes(secret), `"${secret}" must not survive redaction`)
})
assert.ok(json.includes('Public text') && json.includes('Still public'), 'content outside the element is untouched')
assert.ok(json.includes('.card{color:red}'), 'style text is untouched')
assert.ok(json.includes('"data-state":"open"'), 'non-PII data attributes are untouched')

const card = chain[0].events[1].data.node.childNodes[0].childNodes[0]
assert.strictEqual(card.attributes[REDACTION_ATTR], '1')
assert.strictEqual(readStyleProp(card.attributes.style, 'filter'), BLUR_FILTER)
assert.strictEqual(card.childNodes[0].textContent, 'Xxxx Xxx')
assert.strictEqual(card.childNodes[1].attributes.src, 'https://cdn.livedemo/redacted-1.png')
assert.strictEqual(card.childNodes[1].attributes.srcset, '', 'srcset emptied so the redacted src wins')
assert.strictEqual(card.childNodes[2].attributes.value, 'xxxx@xxxx.xxx')
assert.strictEqual(card.childNodes[3].attributes.href, '#')
const mutation = chain[1].events[1].data
assert.strictEqual(readStyleProp(mutation.attributes[0].attributes.style, 'filter'), BLUR_FILTER, 'later style mutation keeps the blur')
assert.strictEqual(mutation.attributes[1].attributes.src, PLACEHOLDER_IMAGE, 'image without a blurred copy gets the placeholder')
assert.strictEqual(chain[1].events.length, 3, 'canvas commands for the element are dropped')

// ---- restore gives back the exact original (minus dropped canvas commands) ----
const restored = restoreChain(chain, 10, { entries: red.entries })
assert.ok(restored.restored > 0)
const expected = clone(original)
expected[1].events.splice(3, 1)
assert.deepStrictEqual(chain, expected)

// ---- flags: blur -> hide keeps content redacted ----
const flagsChain = clone(original)
const red2 = redactChain(flagsChain, 10, { flags: { blurred: true } })
updateFlagsChain(flagsChain, 10, { flags: { hidden: true }, entries: red2.entries })
const card2 = flagsChain[0].events[1].data.node.childNodes[0].childNodes[0]
assert.strictEqual(readStyleProp(card2.attributes.style, 'filter'), '')
assert.strictEqual(readStyleProp(card2.attributes.style, 'visibility'), 'hidden')
assert.strictEqual(card2.childNodes[0].textContent, 'Xxxx Xxx')
assert.deepStrictEqual([...findRedactedElementIds(flagsChain)], [10])

// ---- nested: inner (link 14) first, then outer card 10; restore inner while outer is active ----
const nested = clone(original)
const inner = redactChain(nested, 14, { flags: { blurred: true } })
const innerKeys = new Set(inner.entries.filter((e) => !e.t).map((e) => e.k))
const outer = redactChain(nested, 10, { flags: { blurred: true }, ownedKeys: innerKeys })
assert.ok(!outer.entries.some((e) => innerKeys.has(e.k)), 'outer does not re-own what inner already redacted')
const outerScope = computeScope(nested, 10)
const innerRestore = restoreChain(nested, 14, {
  entries: inner.entries,
  coveredBy: (nodeId) => (outerScope.has(nodeId) ? 'outer' : null),
})
assert.strictEqual(innerRestore.restored, 0, 'nothing leaks while the outer blur still covers it')
assert.ok(innerRestore.transferred.length > 0)
assert.ok(!JSON.stringify(nested).includes('jane@acme.com'), 'still redacted after inner un-blur')
const outerEntries = outer.entries.concat(innerRestore.transferred.map((t) => t.entry))
restoreChain(nested, 10, { entries: outerEntries })
const expectedNested = clone(original)
expectedNested[1].events.splice(3, 1)
assert.deepStrictEqual(nested, expectedNested)

// ---- scan + replace ----
const scanChain = clone(original)
const texts = collectTexts(scanChain)
const values = texts.map((t) => t.value)
assert.ok(values.includes('Jane Doe') && values.includes('jane.doe@acme.com') && values.includes('Acme Corp'))
assert.ok(!values.includes('.card{color:red}'), 'style text is not scanned')
const janeText = texts.find((t) => t.value === 'Jane Doe')
assert.strictEqual(janeText.elementId, 10, 'text maps to its parent element for blurring')
const deltaText = texts.find((t) => t.value === 'Jane A. Doe')
assert.strictEqual(deltaText.elementId, 10, 'delta text mutation maps to the parent element too')
const scanRedacted = clone(original)
redactChain(scanRedacted, 10, { flags: { blurred: true } })
assert.ok(!collectTexts(scanRedacted).some((t) => /jane|acme/i.test(t.value)), 'redacted content is not reported again')

const replaced = replaceInChain(scanChain, 'jane@acme.com', 'alex@example.com')
assert.strictEqual(replaced.replaced, 3, 'input value, data-email and mailto text share the address')
assert.ok(!JSON.stringify(scanChain).includes('"jane@acme.com"'))

// ---- legacy CSS-only blur: redacting it for real, then un-blurring, leaves no blur behind ----
const legacy = clone(original)
const legacyCard = legacy[0].events[1].data.node.childNodes[0].childNodes[0]
legacyCard.attributes.style = 'color: red; filter: blur(8px)'
const legacyRed = redactChain(legacy, 10, { flags: { blurred: true } })
assert.ok(!JSON.stringify(legacy).includes('Jane Doe'))
restoreChain(legacy, 10, { entries: legacyRed.entries })
assert.strictEqual(legacyCard.attributes.style, 'color: red', 'old editor blur is removed on un-blur')
assert.ok(JSON.stringify(legacy).includes('Jane Doe'))

console.log('rrwebRedaction.check: ok')

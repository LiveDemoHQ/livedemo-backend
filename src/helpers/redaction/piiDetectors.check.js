// node src/helpers/redaction/piiDetectors.check.js
import assert from 'assert'
import { detectPii, fakeValueFor } from './piiDetectors.js'
import { customRegexProblem, selectorProblem, normalizePrivacyRules, extensionPayload } from './privacyRules.js'

const types = (text) => detectPii(text).map((f) => `${f.type}:${f.value}`)

assert.deepStrictEqual(types('Contact jane.doe@acme.com or +1 (415) 867-5309'), ['email:jane.doe@acme.com', 'phone:+1 (415) 867-5309'])
assert.deepStrictEqual(types('Card 4111 1111 1111 1111'), ['card:4111 1111 1111 1111'])
assert.deepStrictEqual(types('Card 4111 1111 1111 1112'), [], 'fails Luhn')
assert.deepStrictEqual(types('IBAN DE89 3704 0044 0532 0130 00'), ['iban:DE89 3704 0044 0532 0130 00'])
assert.deepStrictEqual(types('SSN 123-45-6789'), ['ssn:123-45-6789'])
assert.deepStrictEqual(types('key sk_live_51HxAbCdEfGhIjKlMn'), ['secret:sk_live_51HxAbCdEfGhIjKlMn'])
assert.deepStrictEqual(types('Revenue $1,234,567 on 2024-03-15, version 1.2.3, ticket 12345'), [], 'dates, money and ids are not PII')
assert.deepStrictEqual(types('alex.morgan@example.com +1 555-0100 192.0.2.7'), [], 'our own fake values are not reported')

assert.strictEqual(fakeValueFor('email', 'x', 1), 'jordan.lee@example.com')
assert.strictEqual(fakeValueFor('iban', 'DE89 3704'), 'XX00 0000')
assert.deepStrictEqual(types(fakeValueFor('phone', 'x', 3)), [])

assert.ok(customRegexProblem('(a+)+$'), 'nested quantifier rejected')
assert.ok(customRegexProblem('[unclosed'), 'invalid regex rejected')
assert.ok(customRegexProblem('a*'), 'empty match rejected')
assert.strictEqual(customRegexProblem('ACME-\\d{5}'), null)
assert.strictEqual(selectorProblem('table > .email'), null, 'child combinator is fine')
assert.ok(selectorProblem('div { color: red }'))

const rules = normalizePrivacyRules({ patterns: { email: true }, customPatterns: [{ label: 'ids', regex: 'ACME-\\d{5}' }] })
const payload = extensionPayload(rules)
assert.strictEqual(payload.active, true)
assert.deepStrictEqual(payload.regexes.map((r) => r.name), ['email', 'ids'])
assert.strictEqual(extensionPayload(normalizePrivacyRules({})).active, false)

console.log('piiDetectors.check: ok')

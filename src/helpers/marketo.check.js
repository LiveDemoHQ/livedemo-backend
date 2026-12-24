// Self-check for marketo.js — run: PRIVATE_AUTH_TOKEN=x node src/helpers/marketo.check.js
import assert from 'assert'
import { parseMunchkinId, buildMarketoLead, leadSourceValues, isValidFieldMap, sealSecret, credentialsFor, DEFAULT_FIELD_MAP } from './marketo.js'
import { demoPayload, sessionPayload } from './workspaceEvents.js'

import logger from './logger.js'

// Munchkin id: plain or copied REST URL; nothing outside *.mktorest.com
assert.strictEqual(parseMunchkinId('123-abc-456'), '123-ABC-456')
assert.strictEqual(parseMunchkinId(' https://123-ABC-456.mktorest.com/rest '), '123-ABC-456')
assert.strictEqual(parseMunchkinId('https://123-ABC-456.mktorest.com/identity'), '123-ABC-456')
assert.strictEqual(parseMunchkinId('https://123-ABC-456.mktorest.com.evil.io/rest'), null)
assert.strictEqual(parseMunchkinId('http://123-ABC-456.mktorest.com/rest'), null)
assert.strictEqual(parseMunchkinId('123-ABC-456.evil.io'), null)
assert.strictEqual(parseMunchkinId(''), null)

// Secret binds to its workspace
const ws = { _id: 'ws1', marketo: { munchkinId: '123-ABC-456', clientId: 'client-id-1', clientSecret: sealSecret('s3cretValue', 'ws1') } }
assert.strictEqual(credentialsFor(ws).clientSecret, 's3cretValue')
assert.strictEqual(credentialsFor({ ...ws, _id: 'ws2' }), null, 'ciphertext copied to another workspace does not decrypt')
assert.strictEqual(credentialsFor({ _id: 'ws1' }), null)

// Demo form lead
const story = { _id: 'st1', name: 'Product tour' }
const leadDoc = { _id: 'ld1', data: { name: 'Ada King Lovelace', email: ' Ada@Example.com ', company: 'Analytical', utm_source: 'linkedin', budget: '10k' } }
const demoEvent = { type: 'demo.lead', data: demoPayload({ story, lead: leadDoc }) }
const values = leadSourceValues(demoEvent, leadDoc)
assert.strictEqual(values.email, 'ada@example.com')
assert.strictEqual(values.firstName, 'Ada')
assert.strictEqual(values.lastName, 'King Lovelace')
assert.strictEqual(values.demoName, 'Product tour')
assert.strictEqual(values.utm_source, 'linkedin')

const lead = buildMarketoLead(values, [...DEFAULT_FIELD_MAP, { source: 'budget', field: 'budget__c' }, { source: 'utm_source', field: 'utmSource' }, { source: 'phone', field: 'phone' }])
assert.deepStrictEqual(lead, { email: 'ada@example.com', firstName: 'Ada', lastName: 'King Lovelace', company: 'Analytical', budget__c: '10k', utmSource: 'linkedin' })
assert.strictEqual(buildMarketoLead({ email: 'not-an-email' }), null)
assert.strictEqual(buildMarketoLead({}), null)

// Agent lead: fields, utm and intent from the session
const session = { _id: 'se1', agentId: 'ag1', fields: { company: { value: 'Acme' } }, intent: 'high', qualified: true, source: { utm: { utm_campaign: 'q1' }, pageUrl: 'https://acme.test/pricing' } }
const agentEvent = { type: 'lead.created', data: sessionPayload({ session, agent: { name: 'Sales agent' }, lead: { _id: 'ld2', data: { email: 'bo@acme.test', name: 'Bo' } } }) }
const agentValues = leadSourceValues(agentEvent, { _id: 'ld2', data: { email: 'bo@acme.test', name: 'Bo' } })
assert.strictEqual(agentValues.utm_campaign, 'q1')
assert.strictEqual(agentValues.agentIntent, 'high')
assert.strictEqual(agentValues.qualified, true)
assert.strictEqual(agentValues.demoName, 'Sales agent')
assert.strictEqual(agentValues.pageUrl, 'https://acme.test/pricing')

// Mapping validation: email/id never remappable, field names are Marketo REST names
assert.ok(isValidFieldMap(DEFAULT_FIELD_MAP))
assert.ok(!isValidFieldMap([{ source: 'firstName', field: 'email' }]))
assert.ok(!isValidFieldMap([{ source: 'firstName', field: 'first name' }]))
assert.ok(!isValidFieldMap('nope'))

logger.info('marketo.check OK', { eventName: 'MARKETO_CHECK_OK' })

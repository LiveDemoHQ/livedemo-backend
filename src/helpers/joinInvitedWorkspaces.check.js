// Self-check — run: node src/helpers/joinInvitedWorkspaces.check.js
import assert from 'assert'
import joinInvitedWorkspaces from './joinInvitedWorkspaces.js'

const calls = []
const models = invites => ({
  Workspace: {
    find: query => ({ lean: async () => (calls.push(['find', query]), invites) }),
    updateMany: async (...args) => calls.push(['workspaces', ...args]),
  },
  User: { updateOne: async (...args) => calls.push(['user', ...args]) },
})
const leo = { _id: 'leo', email: 'leo@acme.test' }

assert.deepStrictEqual(await joinInvitedWorkspaces(models([{ _id: 'w1' }, { _id: 'w2' }]), leo), ['w1', 'w2'])
assert.deepStrictEqual(calls, [
  ['find', { invitedEmails: 'leo@acme.test' }],
  ['user', { _id: 'leo' }, { $addToSet: { workspaces: { $each: ['w1', 'w2'] } } }],
  ['workspaces', { _id: { $in: ['w1', 'w2'] } }, { $addToSet: { users: 'leo' }, $pull: { invitedEmails: 'leo@acme.test' } }],
])

calls.length = 0
assert.deepStrictEqual(await joinInvitedWorkspaces(models([]), leo), [])
assert.strictEqual(calls.length, 1, 'no invite: nothing is written')
// { invitedEmails: undefined } would match every workspace without invites
assert.deepStrictEqual(await joinInvitedWorkspaces(models([{ _id: 'w1' }]), { _id: 'x' }), [])
assert.strictEqual(calls.length, 1, 'no email: nothing is looked up')

console.log('joinInvitedWorkspaces.check ok')

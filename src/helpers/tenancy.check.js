// node src/helpers/tenancy.check.js
import assert from 'assert'
import { storyFilter, screenFilter, formFilter, linkFilter } from './tenancy.js'

assert.deepEqual(storyFilter('s', 'w'), { _id: 's', workspaceId: 'w', deletedAt: null })
assert.deepEqual(screenFilter('c', 's', 'w'), { _id: 'c', storyId: 's', workspaceId: 'w' })
assert.deepEqual(formFilter('f', 'w'), { _id: 'f', workspaceId: 'w' })
assert.deepEqual(linkFilter('l', 's', 'w'), { _id: 'l', storyId: 's', workspaceId: 'w' })

console.log('tenancy.check ok')

// node src/helpers/validators/urlDemos/postUrlDemosValidator.check.js
import assert from 'assert'
import validateBody from './postUrlDemosValidator.js'

assert.equal(validateBody({ url: 'https://example.com/' }).error, undefined)
assert.equal(validateBody({ url: 'http://example.com/path' }).error, undefined)
assert.ok(validateBody({ url: 'file:///etc/passwd' }).error)
assert.ok(validateBody({ url: 'file:///var/run/secrets/kubernetes.io/serviceaccount/token' }).error)
assert.ok(validateBody({ url: 'data:text/html,hi' }).error)
assert.ok(validateBody({ url: 'view-source:file:///proc/self/environ' }).error)
assert.ok(validateBody({ url: 'javascript:alert(1)' }).error)

console.log('postUrlDemosValidator.check ok')

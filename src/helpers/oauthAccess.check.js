// node src/helpers/oauthAccess.check.js
import assert from 'assert'
import { isMcpOAuthPath, isVerifiedOAuthRedirect, oauthRedirectHost } from './oauthAccess.js'

assert.ok(isMcpOAuthPath('GET', '/users'))
assert.ok(isMcpOAuthPath('GET', '/workspaces'))
assert.ok(isMcpOAuthPath('PATCH', '/workspaces/w/stories/s/screens/c/steps/t'))
assert.ok(!isMcpOAuthPath('POST', '/payments/charge'))
assert.ok(!isMcpOAuthPath('DELETE', '/workspaces/w/stories/s'))
assert.ok(!isMcpOAuthPath('PATCH', '/users'))

assert.ok(isVerifiedOAuthRedirect('https://claude.ai/api/mcp/auth_callback'))
assert.ok(isVerifiedOAuthRedirect('https://chatgpt.com/connector_platform_oauth_redirect'))
assert.ok(!isVerifiedOAuthRedirect('https://evil.example/cb'))
assert.equal(oauthRedirectHost('https://evil.example:8443/cb'), 'evil.example:8443')

console.log('oauthAccess.check ok')

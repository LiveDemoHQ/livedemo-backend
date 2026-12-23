import AuthTokenStatuses from '../constants/AuthTokenStatuses.js'
import { hashToken } from './authHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'

const OAUTH_TOKEN_RE = /^ld_oat_/

// MCP tools in livedemo-ai-api plus GET /users (token check). Session keys stay unrestricted here.
const MCP_OAUTH_ROUTES = [
    ['GET', /^\/users$/],
    ['GET', /^\/workspaces$/],
    ['GET', /^\/workspaces\/[^/]+\/stories$/],
    ['GET', /^\/workspaces\/[^/]+\/stories\/[^/]+$/],
    ['PATCH', /^\/workspaces\/[^/]+\/stories\/[^/]+\/screens\/[^/]+\/steps\/[^/]+$/],
    ['POST', /^\/urldemos$/],
    ['GET', /^\/urldemos\/[^/]+$/],
    ['GET', /^\/workspaces\/[^/]+\/agents$/],
    ['GET', /^\/workspaces\/[^/]+\/agents\/[^/]+$/],
    ['GET', /^\/workspaces\/[^/]+\/leads$/],
    ['GET', /^\/workspaces\/[^/]+\/sessions$/],
    ['GET', /^\/workspaces\/[^/]+\/agents\/[^/]+\/sessions$/]
]

export const VERIFIED_OAUTH_REDIRECT_HOSTS = new Set([
    'claude.ai',
    'www.claude.ai',
    'chatgpt.com',
    'www.chatgpt.com',
    'chat.openai.com'
])

export function isVerifiedOAuthRedirect(uri) {
    try {
        return VERIFIED_OAUTH_REDIRECT_HOSTS.has(new URL(uri).hostname)
    } catch {
        return false
    }
}

export function oauthRedirectHost(uri) {
    try {
        return new URL(uri).host
    } catch {
        return ''
    }
}

export function isMcpOAuthPath(method, path) {
    const verb = String(method || '').toUpperCase()
    const clean = String(path || '').split('?')[0]
    return MCP_OAUTH_ROUTES.some(([allowedMethod, re]) => allowedMethod === verb && re.test(clean))
}

export async function assertOAuthTokenAllowed(req, token, Models) {
    if (!OAUTH_TOKEN_RE.test(String(token || ''))) return

    const tokenDoc = await Models.AuthToken.findOne({
        token: hashToken(token),
        status: AuthTokenStatuses.ACTIVE
    }).lean()

    const scopes = (tokenDoc && tokenDoc.scopes) || []
    // Tokens issued before scopes were stored have an empty list; treat those as mcp.
    if (!tokenDoc || tokenDoc.clientId !== 'oauth' || (scopes.length && !scopes.includes('mcp'))) {

        const error = new Error('Unauthorized')
        error.resultResponse = {
            statusCode: ResponseCodes['401_UNAUTHORIZED'],
            headers: {
                'Access-Control-Max-Age': 600,
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept',
                'Access-Control-Allow-Credentials': true
            },
            body: JSON.stringify({ message: 'Unauthorized' })
        }
        throw error
    }

    if (!isMcpOAuthPath(req.method, req.path)) {

        const error = new Error('This OAuth token is limited to MCP routes')
        error.resultResponse = {
            statusCode: ResponseCodes['403_FORBIDDEN'],
            headers: {
                'Access-Control-Max-Age': 600,
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept',
                'Access-Control-Allow-Credentials': true
            },
            body: JSON.stringify({ message: 'This OAuth token is limited to MCP routes' })
        }
        throw error
    }
}

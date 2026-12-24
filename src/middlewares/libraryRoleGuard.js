import { API_TOKEN_RE, hashToken } from '../helpers/authHelpers.js'
import AuthTokenStatuses from '../constants/AuthTokenStatuses.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import { CORS_HEADERS } from '../helpers/agent/http.js'
import { isId, salesUserIds } from '../helpers/demoLibrary.js'

import logger from '../helpers/logger.js'

// Sales members (Workspace.memberRoles role 'sales') get the read-only demo library.
// Mounted on /workspaces/:workspaceId before every workspace route: reads pass, writes
// from a sales member's token get 403 unless they are on the list below.
//
// Handlers still do their own auth. This only adds the role check, so a request
// without a token (or from a non-member) passes through to the handler unchanged.
//
// ponytail: routes outside /workspaces/:workspaceId (POST /stories from the extension,
// /users, /agents…) are not covered. A sales member can still record a new demo; it
// lands as a draft that only editors see.

const READS = new Set(['GET', 'HEAD', 'OPTIONS'])

// Paths relative to /workspaces/:workspaceId that a sales member may still write
const SALES_WRITES = [
    /^\/stories\/[^/]+\/links(\/[^/]+)?\/?$/, // personalized links from the library
    /^\/stories\/[^/]+\/sessions(\/[^/]+\/events)?\/?$/, // player sessions while previewing
]

const ROLES_TTL_MS = 15 * 1000
const MAX_CACHED = 5000
const rolesCache = new Map() // workspaceId -> { at, sales: Set<userId> }

export function forgetWorkspaceRoles(workspaceId) {
    rolesCache.delete(String(workspaceId))
}

export function isSalesWriteAllowed(path) {
    return SALES_WRITES.some((re) => re.test(path))
}

async function salesOf(Models, workspaceId) {
    const key = String(workspaceId)
    const hit = rolesCache.get(key)
    if (hit && Date.now() - hit.at < ROLES_TTL_MS) {

        return hit.sales
    }
    const workspace = await Models.Workspace.findById(key).select('adminUser memberRoles').lean()
    const sales = salesUserIds(workspace)
    rolesCache.set(key, { at: Date.now(), sales })
    if (rolesCache.size > MAX_CACHED) {

        rolesCache.delete(rolesCache.keys().next().value)
    }
    return sales
}

async function tokenUserId(Models, token) {
    const isApiToken = API_TOKEN_RE.test(token)
    const doc = await Models.AuthToken.findOne({
        token: isApiToken ? hashToken(token) : token,
        status: AuthTokenStatuses.ACTIVE,
    }).select('userId').lean()
    return doc && doc.userId ? String(doc.userId) : null
}

export default async function libraryRoleGuard(req, res, next) {
    try {
        if (READS.has(req.method) || isSalesWriteAllowed(req.path)) {

            return next()
        }
        const workspaceId = req.params && req.params.workspaceId
        const token = String(req.get('Authorization') || '').split(' ')[1]
        if (!isId(workspaceId) || !token || !req.mongo || !req.mongo.Models) {

            return next()
        }
        const { Models } = req.mongo
        const sales = await salesOf(Models, workspaceId)
        if (!sales.size) {

            return next()
        }
        const userId = await tokenUserId(Models, token)
        if (userId && sales.has(userId)) {

            res.set(CORS_HEADERS)
            res.status(ResponseCodes['403_FORBIDDEN'])
            res.send(JSON.stringify({ message: 'Sales members have read-only access to demos' }))
            return
        }
    } catch (err) {
        // The handler still authenticates; a failed role lookup must not take writes down
        logger.error('library role guard failed', { eventName: 'LIBRARY_ROLE_GUARD_FAILED', err: err.message })
    }
    next()
}

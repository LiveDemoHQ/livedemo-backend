import helpers from '../helpers/livedemoHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import { sendJson, sendError, httpError } from '../helpers/agent/http.js'
import { isStaffAdmin } from '../helpers/userBlock.js'

// GET  /admin/users?q=          search users by email or name
// POST /admin/users/:userId/block    { reason? }
// POST /admin/users/:userId/unblock
// Staff only (@livedemo.ai). sessionOnly in server.js.

const wrap = fn => (req, res) => fn(req, res).catch(error => sendError(res, error))

const publicUser = user => ({
    _id: user._id,
    email: user.email,
    name: user.name || '',
    blocked: user.blocked === true,
    blockedAt: user.blockedAt || null,
    blockedReason: user.blockedReason || '',
    createdAt: user.createdAt
})

function escapeRegex(value) {

    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function requireStaff(req) {

    const { Models } = req.mongo
    const { authUser } = await helpers.authReq(req, Models)
    if (!isStaffAdmin(authUser)) httpError(ResponseCodes['403_FORBIDDEN'], 'Only LiveDemo staff can manage users')
    return { Models, authUser }
}

const list = wrap(async (req, res) => {

    const { Models } = await requireStaff(req)
    const q = String(req.query.q || '').trim()
    const filter = { deleted: { $ne: true } }
    if (q) {

        const rx = new RegExp(escapeRegex(q), 'i')
        filter.$or = [{ email: rx }, { name: rx }]
    } else {

        filter.blocked = true
    }

    const users = await Models.User.find(filter)
        .select('email name blocked blockedAt blockedReason createdAt')
        .sort(q ? { email: 1 } : { blockedAt: -1 })
        .limit(30)
        .lean()

    sendJson(res, users.map(publicUser))
})

const block = wrap(async (req, res) => {

    const { Models, authUser } = await requireStaff(req)
    const userId = req.params.userId
    if (String(userId) === String(authUser._id)) httpError(ResponseCodes['400_BAD_REQUEST'], 'You cannot block your own account')

    const user = await Models.User.findOne({ _id: userId, deleted: { $ne: true } }).lean()
    if (!user) httpError(ResponseCodes['404_NOT_FOUND'], 'User not found')
    if (isStaffAdmin(user)) httpError(ResponseCodes['400_BAD_REQUEST'], 'LiveDemo staff accounts cannot be blocked here')

    const reason = String((req.body && req.body.reason) || '').trim().slice(0, 4000)
    await Models.User.updateOne({ _id: user._id }, {
        $set: {
            blocked: true,
            blockedAt: new Date(),
            blockedReason: reason
        }
    })

    const updated = await Models.User.findById(user._id).select('email name blocked blockedAt blockedReason createdAt').lean()
    sendJson(res, publicUser(updated))
})

const unblock = wrap(async (req, res) => {

    const { Models } = await requireStaff(req)
    const user = await Models.User.findOne({ _id: req.params.userId, deleted: { $ne: true } }).lean()
    if (!user) httpError(ResponseCodes['404_NOT_FOUND'], 'User not found')

    await Models.User.updateOne({ _id: user._id }, {
        $set: {
            blocked: false,
            blockedAt: null,
            blockedReason: ''
        }
    })

    const updated = await Models.User.findById(user._id).select('email name blocked blockedAt blockedReason createdAt').lean()
    sendJson(res, publicUser(updated))
})

export default {
    list,
    block,
    unblock
}

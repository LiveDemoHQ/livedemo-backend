import helpers from '../helpers/livedemoHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import { sendJson, sendError, httpError } from '../helpers/agent/http.js'
import {
    parseMunchkinId,
    sealSecret,
    credentialsFor,
    testConnection,
    listOptions,
    programStatuses,
    isValidFieldMap,
    SOURCES,
    DEFAULT_FIELD_MAP
} from '../helpers/marketo.js'
import putMarketoConnectionValidator from '../helpers/validators/workspaces/marketo/putMarketoConnectionValidator.js'
import putMarketoSettingsValidator from '../helpers/validators/workspaces/marketo/putMarketoSettingsValidator.js'

// Settings > Integrations > Marketo
// GET    /workspaces/:workspaceId/marketo                                 status + sync settings (members)
// PUT    /workspaces/:workspaceId/marketo/connection                      { munchkinId, clientId, clientSecret } tests, then saves (admin)
// POST   /workspaces/:workspaceId/marketo/test                            tests the saved credentials (members)
// GET    /workspaces/:workspaceId/marketo/options                         fields, static lists, programs, triggerable campaigns
// GET    /workspaces/:workspaceId/marketo/programs/:programId/statuses    status names for that program's channel
// PUT    /workspaces/:workspaceId/marketo/settings                        { fieldMap, listId, programId, programStatus, campaignId } (admin)
// DELETE /workspaces/:workspaceId/marketo                                 disconnect (admin)
// The client secret is write-only: no response, log line or error message contains it.

async function load(req) {
    const Models = req.mongo.Models
    const { authUser } = await helpers.authReq(req, Models)
    helpers.validateUserHasAccessToWorkspace(authUser, req.params.workspaceId)
    const workspace = await Models.Workspace.findById(req.params.workspaceId).select('adminUser integrations +marketo').lean()
    if (!workspace) httpError(ResponseCodes['404_NOT_FOUND'], 'Workspace not found')
    const isAdmin = !!workspace.adminUser && String(workspace.adminUser) === String(authUser._id)
    return { Models, authUser, workspace, isAdmin }
}

const assertAdmin = isAdmin => !isAdmin && httpError(ResponseCodes['403_FORBIDDEN'], 'Only the workspace admin can change the Marketo integration')

function connectedCreds(workspace) {
    const creds = credentialsFor(workspace)
    if (!creds || !(workspace.integrations && workspace.integrations.marketo)) httpError(ResponseCodes['400_BAD_REQUEST'], 'Marketo is not connected')
    return creds
}

// Marketo errors become 400s with Marketo's message (never contains our secret)
const marketoCall = promise => promise.catch(err => httpError(ResponseCodes['400_BAD_REQUEST'], err.message))

const toId = value => (value === null || value === undefined || value === '' ? null : Number(value))

function status(workspace, isAdmin) {
    const m = workspace.marketo || {}
    return {
        connected: !!(workspace.integrations && workspace.integrations.marketo) && !!m.clientSecret,
        isAdmin,
        munchkinId: m.munchkinId || '',
        clientId: m.clientId || '',
        secretSaved: !!m.clientSecret,
        connectedAt: m.connectedAt || null,
        lastSyncAt: m.lastSyncAt || null,
        lastError: m.lastError || '',
        lastErrorAt: m.lastErrorAt || null,
        fieldMap: m.fieldMap || DEFAULT_FIELD_MAP,
        listId: m.listId || null,
        programId: m.programId || null,
        programStatus: m.programStatus || '',
        campaignId: m.campaignId || null,
        sources: SOURCES
    }
}

const wrap = fn => (req, res) => {
    res.set('Cache-Control', 'no-store')
    return fn(req, res).catch(error => sendError(res, error))
}

const get = wrap(async (req, res) => {
    const { workspace, isAdmin } = await load(req)
    sendJson(res, status(workspace, isAdmin))
})

const putConnection = wrap(async (req, res) => {
    const { Models, authUser, workspace, isAdmin } = await load(req)
    assertAdmin(isAdmin)
    const body = helpers.validateBody(req.body || {}, putMarketoConnectionValidator).value

    const munchkinId = parseMunchkinId(body.munchkinId)
    if (!munchkinId) httpError(ResponseCodes['400_BAD_REQUEST'], 'Munchkin ID should look like 123-ABC-456 (Admin > Munchkin)')
    const clientId = String(body.clientId).trim()
    if (!/^[A-Za-z0-9-]{8,100}$/.test(clientId)) httpError(ResponseCodes['400_BAD_REQUEST'], 'That does not look like a Marketo Client ID')

    const existing = workspace.marketo || {}
    let clientSecret = String(body.clientSecret || '').trim()
    let sealed
    if (clientSecret) {
        if (!/^[A-Za-z0-9]{8,200}$/.test(clientSecret)) httpError(ResponseCodes['400_BAD_REQUEST'], 'That does not look like a Marketo Client Secret')
        sealed = sealSecret(clientSecret, workspace._id)
    } else {
        // Re-test without retyping the secret: only for the same instance + client id
        const saved = existing.munchkinId === munchkinId && existing.clientId === clientId ? credentialsFor(workspace) : null
        if (!saved) httpError(ResponseCodes['400_BAD_REQUEST'], 'Client Secret is required')
        clientSecret = saved.clientSecret
        sealed = existing.clientSecret
    }

    const { fieldCount } = await marketoCall(testConnection({ munchkinId, clientId, clientSecret }))

    const $set = {
        'integrations.marketo': true,
        'marketo.munchkinId': munchkinId,
        'marketo.clientId': clientId,
        'marketo.clientSecret': sealed,
        'marketo.connectedAt': new Date(),
        'marketo.updatedBy': authUser._id,
        'marketo.lastError': ''
    }
    // A different instance has different list / program / campaign ids
    const $unset = existing.munchkinId && existing.munchkinId !== munchkinId
        ? { 'marketo.listId': '', 'marketo.programId': '', 'marketo.programStatus': '', 'marketo.campaignId': '' }
        : {}
    if (!existing.fieldMap) $set['marketo.fieldMap'] = DEFAULT_FIELD_MAP
    await Models.Workspace.updateOne({ _id: workspace._id }, Object.keys($unset).length ? { $set, $unset } : { $set })

    const updated = await Models.Workspace.findById(workspace._id).select('adminUser integrations +marketo').lean()
    sendJson(res, { ...status(updated, isAdmin), fieldCount })
})

const test = wrap(async (req, res) => {
    const { Models, workspace } = await load(req)
    const creds = connectedCreds(workspace)
    const result = await testConnection(creds).catch(async (err) => {
        await Models.Workspace.updateOne({ _id: workspace._id }, { $set: { 'marketo.lastError': err.message.slice(0, 300), 'marketo.lastErrorAt': new Date() } })
        httpError(ResponseCodes['400_BAD_REQUEST'], err.message)
    })
    sendJson(res, { ok: true, fieldCount: result.fieldCount })
})

const options = wrap(async (req, res) => {
    const { workspace } = await load(req)
    sendJson(res, await marketoCall(listOptions(connectedCreds(workspace))))
})

const statuses = wrap(async (req, res) => {
    const { workspace } = await load(req)
    if (!/^\d{1,12}$/.test(req.params.programId)) httpError(ResponseCodes['400_BAD_REQUEST'], 'Invalid program id')
    sendJson(res, { statuses: await marketoCall(programStatuses(connectedCreds(workspace), req.params.programId)) })
})

const putSettings = wrap(async (req, res) => {
    const { Models, authUser, workspace, isAdmin } = await load(req)
    assertAdmin(isAdmin)
    connectedCreds(workspace)
    const body = helpers.validateBody(req.body || {}, putMarketoSettingsValidator).value

    const $set = { 'marketo.updatedBy': authUser._id }
    if (body.fieldMap !== undefined) {
        const fieldMap = body.fieldMap.map(({ source, field }) => ({ source, field }))
        if (!isValidFieldMap(fieldMap)) httpError(ResponseCodes['400_BAD_REQUEST'], 'Invalid field mapping (email is always mapped automatically)')
        $set['marketo.fieldMap'] = fieldMap
    }
    if (body.listId !== undefined) $set['marketo.listId'] = toId(body.listId)
    if (body.campaignId !== undefined) $set['marketo.campaignId'] = toId(body.campaignId)
    if (body.programId !== undefined) $set['marketo.programId'] = toId(body.programId)
    if (body.programStatus !== undefined) $set['marketo.programStatus'] = String(body.programStatus).trim()

    const programId = body.programId !== undefined ? toId(body.programId) : (workspace.marketo || {}).programId
    const programStatus = body.programStatus !== undefined ? String(body.programStatus).trim() : (workspace.marketo || {}).programStatus
    if (programId && !programStatus) httpError(ResponseCodes['400_BAD_REQUEST'], 'Pick the program status to set')

    await Models.Workspace.updateOne({ _id: workspace._id }, { $set })
    const updated = await Models.Workspace.findById(workspace._id).select('adminUser integrations +marketo').lean()
    sendJson(res, status(updated, isAdmin))
})

const remove = wrap(async (req, res) => {
    const { Models, workspace, isAdmin } = await load(req)
    assertAdmin(isAdmin)
    await Models.Workspace.updateOne({ _id: workspace._id }, { $set: { 'integrations.marketo': false }, $unset: { marketo: '' } })
    sendJson(res, status({ ...workspace, integrations: { ...workspace.integrations, marketo: false }, marketo: {} }, isAdmin))
})

export default {
    get,
    putConnection,
    test,
    options,
    statuses,
    putSettings,
    remove
}

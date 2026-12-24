import helpers from '../helpers/livedemoHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import { sendJson, sendError, httpError } from '../helpers/agent/http.js'
import { forgetWorkspaceRoles } from '../middlewares/libraryRoleGuard.js'
import {
    APPROVAL_STATUSES,
    MAX_FOLDER_DEPTH,
    MAX_FOLDERS,
    approvalStatus,
    buildStoryQuery,
    cleanFolderName,
    folderDepth,
    folderSubtreeIds,
    isId,
    memberRole,
    oid,
    storyImageUrl,
    storyStats,
    subtreeHeight,
    workspaceFolders,
} from '../helpers/demoLibrary.js'
import postFolderValidator from '../helpers/validators/workspaces/demoLibrary/postFolderValidator.js'
import patchFolderValidator from '../helpers/validators/workspaces/demoLibrary/patchFolderValidator.js'
import postMoveValidator from '../helpers/validators/workspaces/demoLibrary/postMoveValidator.js'
import postStatusValidator from '../helpers/validators/workspaces/demoLibrary/postStatusValidator.js'
import putRoleValidator from '../helpers/validators/workspaces/demoLibrary/putRoleValidator.js'

// Demo library: folders, approval status, member roles and the read-only library list
// for sales. Routes live under /workspaces/:workspaceId/demo-library (see server.js).

const PAGE_SIZE = 60
const LIST_FIELDS = '_id name workspaceId userId folderId tags approval editedAt updatedAt createdAt isPublished mode recordingType thumbnailImageUrl screens custom.variables'
const SORTS = {
    recent: { updatedAt: -1, _id: -1 },
    created: { _id: -1 },
    name: { name: 1, _id: -1 },
}
const NAME_COLLATION = { locale: 'en', strength: 2 }

async function loadContext(req, { users = false } = {}) {
    const { Models } = req.mongo
    const { authUser } = await helpers.authReq(req, Models)
    helpers.validateUserHasAccessToWorkspace(authUser, req.params.workspaceId)
    let query = Models.Workspace.findById(req.params.workspaceId).select('adminUser memberRoles users')
    if (users) {

        query = query.populate('users adminUser', '_id name email')
    }
    const workspace = await query.lean()
    if (!workspace) {

        httpError(ResponseCodes['404_NOT_FOUND'], 'Workspace not found')
    }
    return { Models, workspace, authUser, role: memberRole(workspace, authUser._id) }
}

function assertEditor(role) {
    if (role === 'sales') {

        httpError(ResponseCodes['403_FORBIDDEN'], 'Sales members have read-only access to demos')
    }
}

// Folders with how many demos sit directly in each. Counts follow what the viewer can
// see: approved only for sales members, or the library's status filter when given.
async function folderList(Models, workspaceId, role, folders = null, status = '') {
    const list = folders || await workspaceFolders(Models, workspaceId)
    if (!list.length) {

        return []
    }
    const match = { workspaceId: oid(workspaceId), deletedAt: null, folderId: { $in: list.map((folder) => folder._id) } }
    const counted = role === 'sales' ? 'approved' : status
    if (counted === 'approved' || counted === 'in_review') {

        match['approval.status'] = counted
    } else if (counted === 'draft') {

        match['approval.status'] = { $nin: ['in_review', 'approved'] }
    }
    const rows = await Models.Story.aggregate([
        { $match: match },
        { $group: { _id: '$folderId', count: { $sum: 1 } } },
    ])
    const counts = new Map(rows.map((row) => [String(row._id), row.count]))
    return list.map((folder) => ({
        _id: String(folder._id),
        name: folder.name,
        parentId: folder.parentId ? String(folder.parentId) : null,
        count: counts.get(String(folder._id)) || 0,
    }))
}

function siblingNameTaken(folders, parentId, name, exceptId = null) {
    const key = name.toLowerCase()
    return folders.some((folder) => (
        String(folder.parentId || '') === String(parentId || '')
        && String(folder._id) !== String(exceptId || '')
        && String(folder.name).toLowerCase() === key
    ))
}

function findFolder(folders, folderId) {
    return folders.find((folder) => String(folder._id) === String(folderId))
}

export async function getDemoLibraryFolders(req, res) {
    try {

        const { Models, workspace, role } = await loadContext(req)
        sendJson(res, { folders: await folderList(Models, workspace._id, role), role })
    } catch (error) {

        sendError(res, error)
    }
}

export async function postDemoLibraryFolder(req, res) {
    try {

        const { Models, workspace, authUser, role } = await loadContext(req)
        assertEditor(role)
        const body = helpers.validateBody(req.body || {}, postFolderValidator).value
        const name = cleanFolderName(body.name)
        const parentId = body.parentId || null
        if (!name) {

            httpError(ResponseCodes['400_BAD_REQUEST'], 'Folder name is required')
        }
        const folders = await workspaceFolders(Models, workspace._id)
        if (folders.length >= MAX_FOLDERS) {

            httpError(ResponseCodes['400_BAD_REQUEST'], `A workspace can have up to ${MAX_FOLDERS} folders`)
        }
        if (parentId && !findFolder(folders, parentId)) {

            httpError(ResponseCodes['404_NOT_FOUND'], 'Parent folder not found')
        }
        if (folderDepth(folders, parentId) + 1 > MAX_FOLDER_DEPTH) {

            httpError(ResponseCodes['400_BAD_REQUEST'], `Folders can be nested ${MAX_FOLDER_DEPTH} levels deep`)
        }
        if (siblingNameTaken(folders, parentId, name)) {

            httpError(ResponseCodes['409_CONFLICT'], 'A folder with this name already exists here')
        }
        const folder = await Models.StoryFolder.create({
            workspaceId: workspace._id,
            name,
            parentId: parentId ? oid(parentId) : null,
            createdBy: authUser._id,
        })
        sendJson(res, { folder: { _id: String(folder._id), name, parentId, count: 0 }, folders: await folderList(Models, workspace._id, role) })
    } catch (error) {

        sendError(res, error)
    }
}

export async function patchDemoLibraryFolder(req, res) {
    try {

        const { Models, workspace, role } = await loadContext(req)
        assertEditor(role)
        const body = helpers.validateBody(req.body || {}, patchFolderValidator).value
        const folders = await workspaceFolders(Models, workspace._id)
        const folder = findFolder(folders, req.params.folderId)
        if (!folder) {

            httpError(ResponseCodes['404_NOT_FOUND'], 'Folder not found')
        }
        const update = {}
        const parentId = body.parentId !== undefined ? (body.parentId || null) : (folder.parentId ? String(folder.parentId) : null)
        if (body.parentId !== undefined) {
            if (parentId && !findFolder(folders, parentId)) {

                httpError(ResponseCodes['404_NOT_FOUND'], 'Parent folder not found')
            }
            if (parentId && folderSubtreeIds(folders, folder._id).includes(String(parentId))) {

                httpError(ResponseCodes['400_BAD_REQUEST'], 'A folder can\'t go inside itself')
            }
            if (folderDepth(folders, parentId) + subtreeHeight(folders, folder._id) > MAX_FOLDER_DEPTH) {

                httpError(ResponseCodes['400_BAD_REQUEST'], `Folders can be nested ${MAX_FOLDER_DEPTH} levels deep`)
            }
            update.parentId = parentId ? oid(parentId) : null
        }
        const name = body.name !== undefined ? cleanFolderName(body.name) : folder.name
        if (body.name !== undefined) {
            if (!name) {

                httpError(ResponseCodes['400_BAD_REQUEST'], 'Folder name is required')
            }
            update.name = name
        }
        if (siblingNameTaken(folders, parentId, name, folder._id)) {

            httpError(ResponseCodes['409_CONFLICT'], 'A folder with this name already exists here')
        }
        await Models.StoryFolder.updateOne({ _id: folder._id, workspaceId: workspace._id }, { $set: update })
        sendJson(res, { folders: await folderList(Models, workspace._id, role) })
    } catch (error) {

        sendError(res, error)
    }
}

// Subfolders and demos move up to the parent; nothing is deleted with the folder
export async function deleteDemoLibraryFolder(req, res) {
    try {

        const { Models, workspace, role } = await loadContext(req)
        assertEditor(role)
        const folders = await workspaceFolders(Models, workspace._id)
        const folder = findFolder(folders, req.params.folderId)
        if (!folder) {

            httpError(ResponseCodes['404_NOT_FOUND'], 'Folder not found')
        }
        const parentId = folder.parentId || null
        await Models.StoryFolder.updateMany({ workspaceId: workspace._id, parentId: folder._id }, { $set: { parentId } })
        await Models.Story.updateMany(
            { workspaceId: workspace._id, folderId: folder._id },
            parentId ? { $set: { folderId: parentId } } : { $unset: { folderId: 1 } },
            { timestamps: false }
        )
        await Models.StoryFolder.deleteOne({ _id: folder._id, workspaceId: workspace._id })
        sendJson(res, { folders: await folderList(Models, workspace._id, role), parentId: parentId ? String(parentId) : null })
    } catch (error) {

        sendError(res, error)
    }
}

// { ids, folderId: id | null }
export async function postDemoLibraryMove(req, res) {
    try {

        const { Models, workspace, role } = await loadContext(req)
        assertEditor(role)
        const body = helpers.validateBody(req.body || {}, postMoveValidator).value
        const folderId = body.folderId || null
        if (folderId) {
            const exists = await Models.StoryFolder.exists({ _id: folderId, workspaceId: workspace._id })
            if (!exists) {

                httpError(ResponseCodes['404_NOT_FOUND'], 'Folder not found')
            }
        }
        const result = await Models.Story.updateMany(
            { _id: { $in: body.ids }, workspaceId: workspace._id, deletedAt: null },
            folderId ? { $set: { folderId: oid(folderId) } } : { $unset: { folderId: 1 } },
            { timestamps: false }
        )
        sendJson(res, { folderId, moved: result.matchedCount ?? result.n ?? 0, folders: await folderList(Models, workspace._id, role) })
    } catch (error) {

        sendError(res, error)
    }
}

// { ids, status }. Editors move demos between draft and in review; only the
// workspace admin approves, or changes a demo that is already approved.
export async function postDemoLibraryStatus(req, res) {
    try {

        const { Models, workspace, authUser, role } = await loadContext(req)
        assertEditor(role)
        const body = helpers.validateBody(req.body || {}, postStatusValidator).value
        const stories = await Models.Story.find({ _id: { $in: body.ids }, workspaceId: workspace._id, deletedAt: null })
            .select('_id approval')
            .lean()
        if (!stories.length) {

            httpError(ResponseCodes['404_NOT_FOUND'], 'Demo not found')
        }
        if (role !== 'admin') {
            if (body.status === 'approved') {

                httpError(ResponseCodes['403_FORBIDDEN'], 'Only the workspace admin can approve demos')
            }
            if (stories.some((story) => approvalStatus(story) === 'approved')) {

                httpError(ResponseCodes['403_FORBIDDEN'], 'Only the workspace admin can change an approved demo')
            }
        }
        const approval = { status: body.status, by: oid(authUser._id), at: new Date() }
        await Models.Story.updateMany(
            { _id: { $in: stories.map((story) => story._id) }, workspaceId: workspace._id },
            { $set: { approval } },
            { timestamps: false }
        )
        const approvals = {}
        for (const story of stories) {

            approvals[String(story._id)] = { status: approval.status, by: String(approval.by), at: approval.at }
        }
        sendJson(res, { approvals })
    } catch (error) {

        sendError(res, error)
    }
}

// Admin only. role 'sales' = read-only library, 'editor' = default member
export async function putDemoLibraryRole(req, res) {
    try {

        const { Models, workspace, role } = await loadContext(req)
        if (role !== 'admin') {

            httpError(ResponseCodes['403_FORBIDDEN'], 'Only the workspace admin can change member roles')
        }
        const body = helpers.validateBody(req.body || {}, putRoleValidator).value
        const userId = String(req.params.userId || '')
        const adminId = String(workspace.adminUser || '')
        const isMember = (workspace.users || []).some((user) => String(user._id || user) === userId)
        if (!isId(userId) || !isMember) {

            httpError(ResponseCodes['404_NOT_FOUND'], 'Member not found')
        }
        if (userId === adminId) {

            httpError(ResponseCodes['400_BAD_REQUEST'], 'The workspace admin always has full access')
        }
        await Models.Workspace.updateOne({ _id: workspace._id }, { $pull: { memberRoles: { userId: oid(userId) } } })
        if (body.role === 'sales') {

            await Models.Workspace.updateOne({ _id: workspace._id }, { $push: { memberRoles: { userId: oid(userId), role: 'sales' } } })
        }
        forgetWorkspaceRoles(workspace._id)
        const updated = await Models.Workspace.findById(workspace._id).select('memberRoles').lean()
        sendJson(res, {
            memberRoles: (updated.memberRoles || []).map((item) => ({ userId: String(item.userId), role: item.role })),
        })
    } catch (error) {

        sendError(res, error)
    }
}

function libraryDemo(story, { stats, matches, names, folderNames }) {
    const id = String(story._id)
    const ownerId = story.userId ? String(story.userId) : ''
    const folderId = story.folderId && folderNames.has(String(story.folderId)) ? String(story.folderId) : null
    const status = approvalStatus(story)
    return {
        _id: id,
        name: story.name || 'Untitled',
        workspaceId: String(story.workspaceId),
        userId: ownerId,
        owner: ownerId ? { _id: ownerId, name: names.get(ownerId) || '' } : null,
        folderId,
        folderName: folderId ? folderNames.get(folderId) : '',
        tags: story.tags || [],
        approval: {
            status,
            at: story.approval && story.approval.at ? story.approval.at : null,
            by: story.approval && story.approval.by ? String(story.approval.by) : null,
            byName: story.approval && story.approval.by ? (names.get(String(story.approval.by)) || '') : '',
        },
        editedAt: story.editedAt || null,
        updatedAt: story.updatedAt,
        createdAt: story.createdAt,
        isPublished: !!story.isPublished,
        mode: story.mode === 'sandbox' ? 'sandbox' : 'guided',
        recordingType: story.recordingType || 'video_screenshot',
        imageUrl: storyImageUrl(story),
        variables: ((story.custom && story.custom.variables) || [])
            .filter((variable) => variable && variable.name)
            .map((variable) => ({ name: variable.name, value: variable.value || '' })),
        stats: stats.get(id) || { views30d: 0, links: 0, lastViewedAt: null },
        match: matches ? (matches.get(id) || '') : '',
    }
}

// The library: approved demos by default (always, for sales members). Editors can
// pass status=all|draft|in_review|approved. Query: search, folderId (root | id, deep=1),
// tag, owner, type (guided | sandbox), sort (recent | views | name | created), page.
export async function getDemoLibrary(req, res) {
    try {

        const { Models, workspace, role } = await loadContext(req, { users: true })
        const workspaceId = String(workspace._id)
        const params = req.query || {}
        const requested = String(params.status || 'approved')
        const status = role === 'sales'
            ? 'approved'
            : (requested === 'all' ? '' : (APPROVAL_STATUSES.includes(requested) ? requested : 'approved'))
        const folders = await workspaceFolders(Models, workspaceId)
        const { filter, matches } = await buildStoryQuery(Models, { workspaceId, role, folders, query: { ...params, status } })

        const page = Math.max(1, parseInt(params.page, 10) || 1)
        const skip = (page - 1) * PAGE_SIZE
        const sort = ['views', 'name', 'created'].includes(params.sort) ? params.sort : 'recent'
        const screens = { path: 'screens', select: '_id imageUrl' }

        const total = await Models.Story.countDocuments(filter)
        let docs = []
        let stats
        if (sort === 'views') {

            const all = await Models.Story.find(filter).select('_id updatedAt').lean()
            stats = await storyStats(Models, { workspaceId, storyIds: all.map((story) => story._id) })
            const views = (story) => (stats.get(String(story._id)) || {}).views30d || 0
            all.sort((a, b) => (views(b) - views(a)) || (new Date(b.updatedAt) - new Date(a.updatedAt)))
            const pageIds = all.slice(skip, skip + PAGE_SIZE).map((story) => String(story._id))
            const found = await Models.Story.find({ _id: { $in: pageIds } }).select(LIST_FIELDS).populate(screens).lean()
            const byId = new Map(found.map((story) => [String(story._id), story]))
            docs = pageIds.map((id) => byId.get(id)).filter(Boolean)
        } else {

            let query = Models.Story.find(filter).select(LIST_FIELDS).sort(SORTS[sort]).skip(skip).limit(PAGE_SIZE).populate(screens)
            if (sort === 'name') {

                query = query.collation(NAME_COLLATION)
            }
            docs = await query.lean()
            stats = await storyStats(Models, { workspaceId, storyIds: docs.map((story) => story._id) })
        }

        const people = [...(workspace.users || []), workspace.adminUser].filter((user) => user && user._id)
        const names = new Map(people.map((user) => [String(user._id), user.name || user.email || '']))
        const folderNames = new Map(folders.map((folder) => [String(folder._id), folder.name]))

        sendJson(res, {
            demos: docs.map((story) => libraryDemo(story, { stats, matches, names, folderNames })),
            total,
            page,
            pageSize: PAGE_SIZE,
            role,
            status: status || 'all',
            folders: await folderList(Models, workspaceId, role, folders, status),
        })
    } catch (error) {

        sendError(res, error)
    }
}

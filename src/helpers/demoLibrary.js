import mongoose from 'mongoose'

// Demo library: folders, approval status, sales role, full-text search and usage stats.
// Used by handlers/demoLibrary.js, handlers/getStories.js and middlewares/libraryRoleGuard.js.

export const APPROVAL_STATUSES = ['draft', 'in_review', 'approved']
export const MEMBER_ROLES = ['editor', 'sales']
export const MAX_FOLDER_DEPTH = 5
export const MAX_FOLDERS = 500
export const VIEWS_WINDOW_DAYS = 30

const { ObjectId } = mongoose.Types

const STEP_TEXT_FIELDS = [
    'name',
    'steps.view.popup.title',
    'steps.view.popup.description',
    'steps.view.content',
]

export function oid(id) {
    return id instanceof ObjectId ? id : new ObjectId(String(id))
}

export function isId(id) {
    return !!id && mongoose.isValidObjectId(String(id)) && /^[a-f0-9]{24}$/i.test(String(id))
}

export function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function approvalStatus(story) {
    const status = story && story.approval && story.approval.status
    return APPROVAL_STATUSES.includes(status) ? status : 'draft'
}

function adminIdOf(workspace) {
    const admin = workspace && workspace.adminUser
    return admin ? String(admin._id || admin) : ''
}

// 'admin' | 'sales' | 'editor'. Needs the workspace's adminUser and memberRoles.
export function memberRole(workspace, userId) {
    if (!workspace || !userId) {

        return 'editor'
    }
    const id = String(userId._id || userId)
    if (id === adminIdOf(workspace)) {

        return 'admin'
    }
    const entry = (workspace.memberRoles || []).find((item) => item && String(item.userId) === id)
    return entry && entry.role === 'sales' ? 'sales' : 'editor'
}

export function salesUserIds(workspace) {
    const adminId = adminIdOf(workspace)
    return new Set(
        ((workspace && workspace.memberRoles) || [])
            .filter((item) => item && item.role === 'sales' && String(item.userId) !== adminId)
            .map((item) => String(item.userId))
    )
}

export function cleanFolderName(name) {
    return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60)
}

export function htmlToText(html) {
    return String(html || '')
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, '\'')
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .trim()
}

export function snippetAround(text, re, radius = 56) {
    const match = re.exec(text)
    if (!match) {

        return ''
    }
    const start = Math.max(0, match.index - radius)
    const end = Math.min(text.length, match.index + match[0].length + radius)
    return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

export function searchWords(term) {
    return [...new Set(String(term || '').toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8)
}

// Plain text of a screen's name and step texts
export function screenTexts(screen) {
    const raw = [screen.name]
    for (const step of screen.steps || []) {
        const view = step.view || {}
        raw.push(view.popup && view.popup.title, view.popup && view.popup.description, view.content)
    }
    return raw.map(htmlToText).filter(Boolean)
}

// Snippet around the whole phrase, else around the first word found
export function textSnippet(texts, term, words) {
    const phrase = new RegExp(escapeRegex(String(term).trim()), 'i')
    for (const text of texts) {
        if (phrase.test(text)) {

            return snippetAround(text, phrase)
        }
    }
    for (const word of words) {
        const re = new RegExp(escapeRegex(word), 'i')
        for (const text of texts) {
            if (re.test(text)) {

                return snippetAround(text, re)
            }
        }
    }
    return ''
}

// Search inside `filter`: a demo matches when every word of the term appears in its
// name or its step text. Returns Map storyId -> snippet ('' when the name matched).
// Words are matched on plain text, so bold words in a sentence still match and a
// search for "span" doesn't hit <span> markup.
// ponytail: regex scan over the candidate stories' screens through the Screen storyId
// index, fine for thousands of screens per workspace. Upgrade path: a denormalized
// Story.searchText with a text index.
export async function searchStories(Models, { filter, term }) {
    const words = searchWords(term)
    const matches = new Map()
    if (!words.length) {

        return matches
    }
    const wordRes = words.map((word) => new RegExp(escapeRegex(word), 'i'))
    const candidates = await Models.Story.find(filter).select('_id name').lean()
    const pending = new Map() // storyId -> name, for demos the name alone doesn't match
    for (const story of candidates) {
        const name = story.name || ''
        if (wordRes.every((re) => re.test(name))) {

            matches.set(String(story._id), '')
        } else {

            pending.set(String(story._id), name)
        }
    }
    if (!pending.size) {

        return matches
    }
    const screens = await Models.Screen.find({
        storyId: { $in: [...pending.keys()].map(oid) },
        $or: wordRes.flatMap((re) => STEP_TEXT_FIELDS.map((field) => ({ [field]: re }))),
    })
        .select('storyId index name steps.view.popup.title steps.view.popup.description steps.view.content')
        .lean()
    screens.sort((a, b) => (a.index || 0) - (b.index || 0))
    const textsByStory = new Map()
    for (const screen of screens) {
        const texts = screenTexts(screen)
        const key = String(screen.storyId)
        if (texts.length) {

            textsByStory.set(key, [...(textsByStory.get(key) || []), ...texts])
        }
    }
    for (const [key, texts] of textsByStory) {
        const haystack = [pending.get(key), ...texts].join('\n')
        if (wordRes.every((re) => re.test(haystack))) {

            matches.set(key, textSnippet(texts, term, words))
        }
    }
    return matches
}

export async function workspaceFolders(Models, workspaceId) {
    return Models.StoryFolder.find({ workspaceId: oid(workspaceId) })
        .select('_id name parentId createdAt')
        .collation({ locale: 'en', strength: 2 })
        .sort({ name: 1 })
        .lean()
}

// The folder and everything under it
export function folderSubtreeIds(folders, folderId) {
    const ids = [String(folderId)]
    for (let i = 0; i < ids.length; i++) {
        for (const folder of folders) {
            if (folder.parentId && String(folder.parentId) === ids[i] && !ids.includes(String(folder._id))) {

                ids.push(String(folder._id))
            }
        }
    }
    return ids
}

export function folderDepth(folders, folderId) {
    let depth = 0
    let current = folderId ? folders.find((folder) => String(folder._id) === String(folderId)) : null
    while (current && depth <= MAX_FOLDER_DEPTH + 1) {
        depth += 1
        current = current.parentId ? folders.find((folder) => String(folder._id) === String(current.parentId)) : null
    }
    return depth
}

// Levels in the subtree under folderId, counting the folder itself
export function subtreeHeight(folders, folderId) {
    const children = folders.filter((folder) => folder.parentId && String(folder.parentId) === String(folderId))
    if (!children.length) {

        return 1
    }
    return 1 + Math.max(...children.map((child) => subtreeHeight(folders, child._id)))
}

// Mongo filter for a story list from query params:
// folderId ('root' | id, deep=1 adds subfolders), status, owner, type, tag, notTag, search.
// Sales members only ever see approved demos.
export async function buildStoryQuery(Models, { workspaceId, query = {}, role = 'editor', folders = null }) {
    const clauses = [{ workspaceId: oid(workspaceId) }, { deletedAt: null }]

    const folderParam = String(query.folderId || '')
    if (folderParam === 'root' || isId(folderParam)) {
        const list = folders || await workspaceFolders(Models, workspaceId)
        if (folderParam === 'root') {

            // Also catches folders deleted elsewhere or demos copied from another workspace
            clauses.push({ folderId: { $nin: list.map((folder) => folder._id) } })
        } else {

            const deep = query.deep === '1' || query.deep === 'true' || query.deep === true
            const ids = deep ? folderSubtreeIds(list, folderParam) : [folderParam]
            clauses.push({ folderId: { $in: ids.map(oid) } })
        }
    }

    const status = role === 'sales' ? 'approved' : String(query.status || '')
    if (status === 'approved' || status === 'in_review') {

        clauses.push({ 'approval.status': status })
    } else if (status === 'draft') {

        clauses.push({ 'approval.status': { $nin: ['in_review', 'approved'] } })
    }

    if (isId(query.owner)) {

        clauses.push({ userId: oid(query.owner) })
    }

    if (query.type === 'sandbox') {

        clauses.push({ mode: 'sandbox' })
    } else if (query.type === 'guided') {

        clauses.push({ mode: { $ne: 'sandbox' } })
    }

    if (isId(query.tag)) {

        clauses.push({ tags: String(query.tag) })
    }
    if (isId(query.notTag)) {

        clauses.push({ tags: { $ne: String(query.notTag) } })
    }

    const filter = { $and: clauses }
    const term = String(query.search || '').trim().slice(0, 100)
    let matches = null
    if (term) {

        matches = await searchStories(Models, { filter, term })
        clauses.push({ _id: { $in: [...matches.keys()].map(oid) } })
    }
    return { filter, matches, term }
}

// Usage per demo: visitor sessions in the last 30 days and personalized links made
export async function storyStats(Models, { workspaceId, storyIds }) {
    const stats = new Map()
    const ids = (storyIds || []).map(oid)
    if (!ids.length) {

        return stats
    }
    const since = Date.now() - VIEWS_WINDOW_DAYS * 24 * 60 * 60 * 1000
    const [views, links] = await Promise.all([
        Models.Session.aggregate([
            { $match: { workspaceId: oid(workspaceId), startTimestamp: { $gte: since }, storyId: { $in: ids } } },
            { $group: { _id: '$storyId', views: { $sum: 1 }, lastViewedAt: { $max: '$startTimestamp' } } },
        ]),
        Models.Link.aggregate([
            { $match: { workspaceId: oid(workspaceId), storyId: { $in: ids } } },
            { $group: { _id: '$storyId', links: { $sum: 1 } } },
        ]),
    ])
    for (const id of ids) {

        stats.set(String(id), { views30d: 0, links: 0, lastViewedAt: null })
    }
    for (const row of views) {
        const entry = stats.get(String(row._id))
        if (entry) {

            entry.views30d = row.views
            entry.lastViewedAt = row.lastViewedAt ? new Date(row.lastViewedAt) : null
        }
    }
    for (const row of links) {
        const entry = stats.get(String(row._id))
        if (entry) {

            entry.links = row.links
        }
    }
    return stats
}

// First screen image, same fallback as the demo cards
export function storyImageUrl(story) {
    if (story.thumbnailImageUrl) {

        return story.thumbnailImageUrl
    }
    for (const screen of story.screens || []) {
        if (screen && screen.imageUrl) {

            return screen.imageUrl
        }
    }
    return ''
}

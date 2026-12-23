import mongoose from 'mongoose'
import ResponseCodes from '../constants/ResponseCodes.js'
import { httpError } from './agent/http.js'

const { ObjectId } = mongoose.Types

function asObjectId(id) {
    try {
        return new ObjectId(String(id))
    } catch {
        return id
    }
}

export function storyFilter(storyId, workspaceId) {
    return { _id: storyId, workspaceId, deletedAt: null }
}

export function screenFilter(screenId, storyId, workspaceId) {
    return { _id: screenId, storyId, workspaceId }
}

export function formFilter(formId, workspaceId) {
    return { _id: formId, workspaceId }
}

export function linkFilter(linkId, storyId, workspaceId) {
    return { _id: linkId, storyId, workspaceId }
}

// Raw collection writes (patchScreen) skip Mongoose casting
export function screenRawFilter(screenId, storyId, workspaceId) {
    return {
        _id: asObjectId(screenId),
        storyId: asObjectId(storyId),
        workspaceId: asObjectId(workspaceId)
    }
}

export async function loadStoryInWorkspace(Models, workspaceId, storyId, projection) {
    const story = await Models.Story.findOne(storyFilter(storyId, workspaceId), projection).lean()
    if (!story) httpError(ResponseCodes['404_NOT_FOUND'], 'Story not found')
    return story
}

export async function loadScreenInStory(Models, workspaceId, storyId, screenId) {
    const screen = await Models.Screen.findOne(screenFilter(screenId, storyId, workspaceId)).lean()
    if (!screen) httpError(ResponseCodes['404_NOT_FOUND'], 'Screen not found')
    return screen
}

export async function loadFormInWorkspace(Models, workspaceId, formId) {
    const form = await Models.Form.findOne(formFilter(formId, workspaceId)).lean()
    if (!form) httpError(ResponseCodes['404_NOT_FOUND'], 'Form not found')
    return form
}

export async function loadLinkInStory(Models, workspaceId, storyId, linkId) {
    const link = await Models.Link.findOne(linkFilter(linkId, storyId, workspaceId)).lean()
    if (!link) httpError(ResponseCodes['404_NOT_FOUND'], 'Link not found')
    return link
}

export default {
    storyFilter,
    screenFilter,
    formFilter,
    linkFilter,
    screenRawFilter,
    loadStoryInWorkspace,
    loadScreenInStory,
    loadFormInWorkspace,
    loadLinkInStory
}

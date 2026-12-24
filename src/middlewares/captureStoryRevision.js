import { captureScreenPreImage, captureStoryPreImage, recordRevision } from '../helpers/storyRevisions.js'

import logger from '../helpers/logger.js'

// Captures a pre-image of what the wrapped route can touch (one Screen doc, or the
// Story doc + screen index list) and appends it to the story's undo stack — but only
// if the handler finished 2xx, so failed auth/validation records nothing.
//
// Runs before the handler's own authReq, but it only *reads* into memory; nothing
// persists unless the handler itself succeeded, which implies auth + workspace
// access checks passed.
//
// ponytail: pre-image read and handler write aren't atomic — concurrent edits to the
// same screen are last-writer-wins, exactly as the editor already is today. Upgrade
// path: optimistic versioning on Screen.
const captureStoryRevision = (scope, actionLabel, { fullScreens = false } = {}) =>
  async (req, res, next) => {
    try {
      const { Models } = req.mongo
      const { workspaceId, storyId, screenId } = req.params

      const payload = scope === 'screen'
        ? await captureScreenPreImage(Models, { storyId, workspaceId, screenId })
        : await captureStoryPreImage(Models, { storyId, workspaceId, fullScreens })

      if (payload) {
        res.on('finish', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            recordRevision(Models, { ...payload, actionLabel })
              .catch(err => logger.error('storyRevision record failed', { eventName: 'STORYREVISION_RECORD_FAILED', err: err }))
            // "Last updated" for the demo library and cards: screen/step edits don't touch
            // the Story doc, so bump editedAt (and with it updatedAt) here
            Models.Story.updateOne({ _id: payload.storyId, workspaceId: payload.workspaceId }, { $set: { editedAt: new Date() } })
              .catch(err => logger.error('story editedAt update failed', { eventName: 'STORY_EDITED_AT_FAILED', err: err }))
          }
        })
      }
    } catch (err) {
      // History must never block editing
      logger.error('storyRevision capture failed', { eventName: 'STORYREVISION_CAPTURE_FAILED', err: err })
    }

    next()
  }

export default captureStoryRevision

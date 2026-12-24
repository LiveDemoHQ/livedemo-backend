import helpers from '../helpers/livedemoHelpers.js'
import postStorySessionEventsValidator from '../helpers/validators/stories/sessions/events/postStorySessionEventsValidator.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import mongoose from 'mongoose';
const { ObjectId } = mongoose.Types;
import monq from 'monq'
import ENV from '../envServer.js'
import { emitDemoEvent } from '../helpers/workspaceEvents.js'
import { foldEvents, progressUpdate, isComplete } from '../helpers/analytics/progress.js'
import { refreshEngagementScore } from '../helpers/analytics/visits.js'

import logger from '../helpers/logger.js'

function enqueueDemoCompletionEvent(storyId, sessionId, sessionEventId) {
  const client = monq(ENV.DB_URI || 'mongodb://localhost:27017/livedemo_app')
  const queue = client.queue('demoActivityEvents', { collection: 'jobs-monq' })

  return new Promise((resolve, reject) => {
    let jobName = 'completion-event'
    queue.enqueue(jobName, { storyId, sessionId, sessionEventId }, function (err, job) {
      if (err) {
        reject(err)
      }
      logger.info('Enqueued completion-event:', {
          eventName: 'ENQUEUED_COMPLETION_EVENT',
          onOneLine: true,
          data: { detail: job.data }
      })
      resolve()
    })
  })
}

const handler = function (req, res) {
  let { Models, conn } = req.mongo


  let workspaceId = req.params.workspaceId
  let storyId = req.params.storyId
  let sessionId = req.params.sessionId
  let requestBody = null
  let authUserDoc = null

  return Promise.resolve()
    // .then(async () => {

      // return helpers.authReq(req, Models)
    // })
    .then(() => {
      // authUserDoc = authUser
      let validatedBody = helpers.validateBody(req.body, postStorySessionEventsValidator)
      requestBody = validatedBody.value

      // helpers.validateUserHasAccessToWorkspace(authUserDoc, workspaceId)
    })
    .then(() => {
      // Only a visit of the workspace and demo in the URL: an id alone can't write into another tenant's session
      return Models.Session.findOne({ _id: sessionId, workspaceId, storyId }).lean()
    })
    .then((sessionDoc) => {
      if(!sessionDoc) {
        throw new Error('Session not found')
      }

      let events = (Array.isArray(requestBody.events) ? requestBody.events : []).filter(event => event && typeof event === 'object')

      events = events.map((event) => {
        let dataSource = event.data && event.data.source
        let dataType = event.data && event.data.type

        return {
          _id: new ObjectId(),
          sessionId: sessionDoc._id.toString(16),
          eventData: {
            data: JSON.stringify(event.data),
            timestamp: event.timestamp,
            type: event.type,
            dataSource: dataSource,
            dataType: dataType
          },
          stepIndex: event.stepIndex,
          workspaceId: workspaceId,
          storyId: storyId,
        }
      })

      // Progress, time per step, clicks and CTA clicks, with $max / $inc only (see helpers/analytics/progress.js)
      const folded = foldEvents(requestBody.events, {
        lastTimestamp: sessionDoc.lastEventTimestamp,
        lastStepIndex: sessionDoc.lastStepIndex
      })
      const update = progressUpdate(sessionDoc, folded)
      const lastEvent = events[events.length - 1]

      const progressSaved = !Object.keys(update).length ? Promise.resolve() : Models.Session.findOneAndUpdate({ _id: sessionDoc._id }, update, { returnDocument: 'after' }).lean()
        .then(async (updatedSessionDoc) => {
          if (!updatedSessionDoc) {
            return
          }

          if (!updatedSessionDoc.didComplete && isComplete(updatedSessionDoc)) {
            // Conditional update: exactly one batch flips didComplete, so demo.completed fires once per visit
            const completedSessionDoc = await Models.Session.findOneAndUpdate(
              { _id: updatedSessionDoc._id, didComplete: { $ne: true } },
              { $set: { didComplete: true } },
              { returnDocument: 'after' }
            ).lean()

            if (completedSessionDoc) {
              updatedSessionDoc = completedSessionDoc
              emitDemoEvent(Models, completedSessionDoc.storyId || storyId, 'demo.completed', { session: completedSessionDoc })

              if (ENV.PROCESS_DEMO_ACTIVITY_EVENTS && lastEvent) {
                enqueueDemoCompletionEvent(storyId, completedSessionDoc._id.toString(), lastEvent._id.toString())
                  .catch(err => logger.error('Failed to enqueue completion-event', { eventName: 'FAILED_TO_ENQUEUE_COMPLETION_EVENT', err: err.message }))
              }
            }
          }

          await refreshEngagementScore(Models, updatedSessionDoc)
        })

      return Promise.all([
        events.length ? Models.SessionEvent.insertMany(events) : [],
        progressSaved
      ])
        .then(([newSessionEvents]) => newSessionEvents)
    })
    .then((newSessionEvents) => {

      const resultResponse = {
        statusCode: ResponseCodes['200_OK'],
        headers: {
          'Access-Control-Max-Age': 600,
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept', // Required for CORS support to work
          // Required for CORS support to work
          'Access-Control-Allow-Credentials': true, // Required for cookies, authorization headers with HTTPS
        }
      }

      res.set(resultResponse.headers)
      res.status(resultResponse.statusCode)
      res.send('')
    })
    .catch((error) => {
      logger.error(error, {
          eventName: 'POST_STORY_SESSION_EVENTS_FAILED',
          onOneLine: true
      })

      let resultResponse
      if (error.resultResponse) {

        resultResponse = error.resultResponse
      } else {


        resultResponse = {
          statusCode: ResponseCodes['500_INTERNAL_SERVER_ERROR'],
          headers: {
            'Access-Control-Max-Age': 600,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept', // Required for CORS support to work
            // Required for CORS support to work
            'Access-Control-Allow-Credentials': true, // Required for cookies, authorization headers with HTTPS
          },
          body: ''
        }

      }

      res.set(resultResponse.headers)
      res.status(resultResponse.statusCode)
      res.send(resultResponse.body)
    })
}

export default  handler

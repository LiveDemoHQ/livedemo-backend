import helpers from '../helpers/livedemoHelpers.js'
import postStorySessionValidator from '../helpers/validators/stories/sessions/postStorySessionValidator.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import ENV from '../envServer.js'
import moment from "moment"
import monq from 'monq'
import isAnalyticsExcludedIp from '../helpers/isAnalyticsExcludedIp.js'
import { emitDemoEvent } from '../helpers/workspaceEvents.js'
import { enrichNewSession } from '../helpers/analytics/visits.js'

import logger from '../helpers/logger.js'

function enqueueDemoVisitEvent(storyId, sessionId) {
  const client = monq(ENV.DB_URI || 'mongodb://localhost:27017/livedemo_app')
  const queue = client.queue('demoActivityEvents', { collection: 'jobs-monq' })

  return new Promise((resolve, reject) => {
    let jobName = 'visit-event'
    queue.enqueue(jobName, { storyId, sessionId }, function (err, job) {
      if (err) {
        reject(err)
      }
      logger.info('Enqueued demo-visit-event:', {
          eventName: 'ENQUEUED_DEMO_VISIT_EVENT',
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
  let requestBody = null
  let authUserDoc = null
  let isExcluded = false

  let clientIp = req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'] : (ENV.ENV === 'dev' ? '69.200.224.152' : '')
  // Make sure to get the Client IP, because there could be multiple IPs in the x-forwarded-for header
  clientIp = clientIp.split(',')[0]

  return Promise.resolve()
    // .then(async () => {

      // return helpers.authReq(req, Models)
    // })
    .then(() => {
      // authUserDoc = authUser
      let validatedBody = helpers.validateBody(req.body, postStorySessionValidator)
      requestBody = validatedBody.value

      // helpers.validateUserHasAccessToWorkspace(authUserDoc, workspaceId)
    })
    .then(() => isAnalyticsExcludedIp(clientIp, Models, workspaceId))
    .then((excluded) => {
      isExcluded = excluded
      if(clientIp && !isExcluded) {

        // A failed lookup (rate limit, private IP) must not lose the visit: record it without geo
        return helpers.getClientIpData(clientIp).catch((err) => {
          logger.error('IP lookup failed', { eventName: 'POST_STORY_SESSION_IP_LOOKUP_FAILED', err: err.message })
          return { ip: clientIp }
        })
      }
    })
    .then(async (clientIpData) => {
      // No session = the demo bundle does not start recording
      if(isExcluded) {

        return null
      }
      clientIpData = clientIpData || {}

      let sessionObj = {
        storyId: storyId,
        workspaceId: workspaceId,
        clientIpData: {
          ip: clientIpData.ip,
          continent: clientIpData.continent,
          continent_code: clientIpData.continent_code,
          country: clientIpData.country,
          country_code: clientIpData.country_code,
          region: clientIpData.region,
          city: clientIpData.city,
          latitude: clientIpData.latitude,
          longitude: clientIpData.longitude,
          is_eu: clientIpData.is_eu,
          postal: clientIpData.postal,
          calling_code: clientIpData.calling_code,
          flag: clientIpData.flag,
          timezone: clientIpData.timezone,
          connection: clientIpData.connection, // org / domain / type: a corporate block names the account
        },
        startTimestamp: moment().valueOf()
      }

      if(requestBody.stepsCount) {
        sessionObj.stepsCount = requestBody.stepsCount
      }
      if (requestBody.utm && Object.keys(requestBody.utm).length) {
        sessionObj.utm = requestBody.utm
      }
      if (requestBody.crmRef) {
        sessionObj.crmRef = requestBody.crmRef
      }
      if (requestBody.referrer) {
        sessionObj.referrer = requestBody.referrer
      }
      // Cleans utm / referrer / page URL, resolves the personalized link, channel, visitor, account, score
      await enrichNewSession(Models, sessionObj, {
        body: requestBody,
        workspaceId,
        storyId,
        ip: clientIp,
        userAgent: req.headers['user-agent']
      })

      if (requestBody.agentSessionId) {
        // Only link a visit that belongs to this workspace. A bad id still records, unlinked.
        return Models.AgentSession.findOne({
          _id: requestBody.agentSessionId,
          workspaceId,
        }).select('_id').lean()
          .then((agentSession) => {
            if (agentSession) {

              sessionObj.agentSessionId = agentSession._id
            }
            return new Models.Session(sessionObj).save()
          })
      }

      if (!requestBody.showcaseSessionId) {

        return new Models.Session(sessionObj).save()
      }
      // Played inside a showcase: link only if that showcase visit is in this workspace and lists this story
      return Models.ShowcaseSession.findOne({ _id: requestBody.showcaseSessionId, workspaceId }).select('showcaseId').lean()
        .then((showcaseSession) => showcaseSession && Models.Showcase.exists({ _id: showcaseSession.showcaseId, 'items.storyId': storyId })
          .then((listed) => listed && showcaseSession))
        .then((showcaseSession) => {
          if (showcaseSession) {

            sessionObj.showcaseId = showcaseSession.showcaseId
            sessionObj.showcaseSessionId = showcaseSession._id
          }
          return new Models.Session(sessionObj).save()
        })
    })
    .then((sessionDoc) => {
      // Agent plays are counted on the agent visit, not as a second demo view.
      if (sessionDoc && !sessionDoc.agentSessionId) {

        emitDemoEvent(Models, storyId, 'demo.viewed', { session: sessionDoc })
      }

      if(!sessionDoc || sessionDoc.agentSessionId || !ENV.PROCESS_DEMO_ACTIVITY_EVENTS) {
        return sessionDoc
      }
      
      // Enqueue demo-visit-event with storyId and sessionId
      return enqueueDemoVisitEvent(storyId, sessionDoc._id.toString())
        .then(() => sessionDoc)
        .catch((err) => {
          // Log error but don't fail the request if enqueueing fails
          logger.error('Failed to enqueue demo-visit-event:', {
              eventName: 'FAILED_TO_ENQUEUE_DEMO_VISIT_EVENT_FAILED',
              onOneLine: true,
              err: err
          })
          return sessionDoc
        })
    })
    .then((sessionDoc) => {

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
      // The visitor's player only needs the id; account / lead / visitor fields are the workspace's business
      res.send(JSON.stringify(sessionDoc ? { _id: sessionDoc._id } : { recordingDisabled: true }))
    })
    .catch((error) => {
      logger.error(error, {
          eventName: 'POST_STORY_SESSION_FAILED',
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

import ResponseCodes from '../constants/ResponseCodes.js'
import ENV from '../envServer.js'
import monq from 'monq'
import LambdaRateLimiter from 'lambda-rate-limiter'
import helpers from '../helpers/livedemoHelpers.js'
import postUrlDemosValidator from '../helpers/validators/urlDemos/postUrlDemosValidator.js'
import { assertPublicUrl } from '../helpers/agent/publicUrl.js'
import { cloneUrlDemoWithStoryForUser } from '../helpers/cloneUrlDemoStoriesForUser.js'
import newestWorkspaceIdForUser from '../helpers/newestWorkspaceIdForUser.js'
import mongoose from 'mongoose';

import logger from '../helpers/logger.js'

const { ObjectId } = mongoose.Types;

const CORS_HEADERS = {
    'Access-Control-Max-Age': 600,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept',
    'Access-Control-Allow-Credentials': true,
}

// 3 requests per minute per IP
const ipLimiter = LambdaRateLimiter({
    interval: 60000,
    uniqueTokenPerInterval: 2000,
})

function enqueueProcessUrlDemo(urlDemoId, userId, shouldCreateStandard) {
    const client = monq(ENV.DB_URI || 'mongodb://localhost:27017/livedemo_app')
    const queue = client.queue('urlDemos', { collection: 'jobs-monq' })

    const jobData = { urlDemoId }
    if (userId) {
        jobData.userId = userId
    }
    if (shouldCreateStandard) {
        jobData.shouldCreateStandard = shouldCreateStandard
    }

    return new Promise((resolve, reject) => {
        queue.enqueue('processUrlDemo', jobData, function (err, job) {
            if (err) {
                return reject(err)
            }
            logger.info('Enqueued processUrlDemo:', { eventName: 'ENQUEUED_PROCESSURLDEMO', data: { detail: job.data } })
            resolve()
        })
    })
}

async function tryGetAuthUser(req, Models) {
    try {
        const { authUser } = await helpers.authReq(req, Models)
        return authUser || null
    } catch {
        return null
    }
}

const handler = function (req, res) {
    const { Models } = req.mongo

    const clientIp =
        (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
        req.socket?.remoteAddress ||
        'unknown'

    logger.info('[postUrlDemos] Requesting with clientIp: ' + clientIp, { eventName: 'POST_URL_DEMOS' })

    return Promise.resolve()
        .then(() => {
            return ipLimiter.check(3, clientIp)
        })
        .catch(() => {
            res.set(CORS_HEADERS)
            res.status(ResponseCodes['429_TOO_MANY_REQUESTS'])
            res.send(JSON.stringify({ error: 'Too many requests' }))
            throw Object.assign(new Error('rate-limited'), { handled: true })
        })
        .then(() => tryGetAuthUser(req, Models))
        .then((userDoc) => {
            const validated = helpers.validateBody(req.body, postUrlDemosValidator)
            // Playwright fetches this URL from inside the cluster, so file://, data: and private hosts must never be stored
            return assertPublicUrl(validated.value.url)
                .then(() => {
                    return { url: validated.value.url, demoType: validated.value.demoType, userDoc, userId: userDoc?._id?.toString() || null }
                })
                .catch((err) => {
                    res.set(CORS_HEADERS)
                    res.status(ResponseCodes['400_BAD_REQUEST'])
                    res.send(JSON.stringify({ error: err.message }))
                    throw Object.assign(new Error(err.message), { handled: true })
                })
        })
        .then(({ url, demoType, userDoc, userId }) => {

            const { browserSessionId } = req.body
            // Rows saved before demoType existed have no value and count as story demos
            const demoTypeFilter = demoType === 'agent' ? 'agent' : { $ne: 'agent' }

            return Models.UrlDemo.findOne({ url, type: 'standard', demoType: demoTypeFilter })
                .lean()
                .then((standardUrlDemoDoc) => {

                    if (standardUrlDemoDoc && browserSessionId && !userId) {
                        return new Models.UrlDemo({
                            ...standardUrlDemoDoc,
                            _id: new ObjectId(),
                            type: 'browsed',
                            browserSessionId: browserSessionId || ''
                        })
                            .save()
                            .then((urlDemoDoc) => {
                                return urlDemoDoc
                            })
                    } else if (standardUrlDemoDoc && !browserSessionId && !userId) {

                        return standardUrlDemoDoc
                    } else if (standardUrlDemoDoc && userId) {

                        return Models.UrlDemo.findOne({ url, type: 'owned', userId, demoType: demoTypeFilter, status: 'completed' })
                            .sort({ createdAt: -1 })
                            .then((ownedUrlDemoDoc) => {
                                if (!ownedUrlDemoDoc || demoType !== 'agent') {
                                    return ownedUrlDemoDoc
                                }

                                // The user deleted their copy: drop the stale row and copy the standard agent again
                                return Models.AiDemoAgent.exists({ _id: ownedUrlDemoDoc.agentId, deletedAt: null })
                                    .then((agentExists) => {
                                        if (agentExists) {
                                            return ownedUrlDemoDoc
                                        }

                                        return Models.UrlDemo.deleteOne({ _id: ownedUrlDemoDoc._id }).then(() => null)
                                    })
                            })
                            .then((foundUrlDemoDoc) => {
                                if (foundUrlDemoDoc) {
                                    return foundUrlDemoDoc
                                } else {

                                    return newestWorkspaceIdForUser(Models, userDoc)
                                        .then((workspaceId) => {
                                            if (!workspaceId) {
                                                throw new Error('No workspace found for user')
                                            }

                                            return cloneUrlDemoWithStoryForUser(standardUrlDemoDoc, userId, workspaceId, browserSessionId || '', Models)
                                        })
                                        .then((clonedUrlDemoDoc) => {
                                            if (!clonedUrlDemoDoc && demoType === 'agent') {
                                                throw new Error('Standard agent could not be copied')
                                            }

                                            return clonedUrlDemoDoc
                                        })
                                }
                            })

                    } else if (!standardUrlDemoDoc) {
                        const type = !!userId ? 'owned' : 'browsed'
                        const shouldCreateStandard = type === 'owned'

                        return new Models.UrlDemo({
                            url,
                            type,
                            browserSessionId: browserSessionId || '',
                            demoType,
                            ...(userId && { userId })
                        })
                            .save()
                            .then((urlDemoDoc) => {

                                return enqueueProcessUrlDemo(urlDemoDoc._id.toString(), userId, shouldCreateStandard)
                                    .catch((err) => {
                                        logger.error('Failed to enqueue processUrlDemo:', { eventName: 'FAILED_TO_ENQUEUE_PROCESSURLDEMO_FAILED', err: err })
                                    })
                                    .then(() => urlDemoDoc)
                            })

                    }

                })
        })
        .then((urlDemoDoc) => {
            res.set(CORS_HEADERS)
            res.status(ResponseCodes['200_OK'])
            res.send(JSON.stringify(urlDemoDoc))
        })
        .catch((error) => {
            if (error.handled) return

            if (error.resultResponse) {
                res.set(CORS_HEADERS)
                res.status(error.resultResponse.statusCode)
                res.send(error.resultResponse.body)
                return
            }

            logger.error('[postUrlDemos]', { eventName: 'POST_URL_DEMOS_FAILED', err: error })

            res.set(CORS_HEADERS)
            res.status(ResponseCodes['500_INTERNAL_SERVER_ERROR'])
            res.send(JSON.stringify({ error: 'Internal server error' }))
        })
}
export default handler

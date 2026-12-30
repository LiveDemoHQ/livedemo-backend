import ResponseCodes from '../constants/ResponseCodes.js'
import findPreviewStory from '../helpers/findPreviewStory.js'
import helpers from '../helpers/livedemoHelpers.js'

import logger from '../helpers/logger.js'

const CORS_HEADERS = {
    'Access-Control-Max-Age': 600,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept',
    'Access-Control-Allow-Credentials': true,
}

// A browser asks with its session id. An API client (MCP) has none and asks with its token instead: that finds the
// jobs it started itself, which are saved with browserSessionId ''.
async function jobFilter(req, Models) {
    const { urlDemoId } = req.params
    const { browserSessionId } = req.query

    if (browserSessionId !== undefined || !req.get('Authorization')) return { _id: urlDemoId, browserSessionId }

    const { authUser } = await helpers.authReq(req, Models)
    return { _id: urlDemoId, $or: [{ browserSessionId: null }, { userId: authUser._id }] }
}

const handler = function (req, res) {
    const { Models } = req.mongo
    const { urlDemoId } = req.params

    if (!urlDemoId) {
        res.set(CORS_HEADERS)
        res.status(ResponseCodes['400_BAD_REQUEST'])
        return res.send(JSON.stringify({ error: 'urlDemoId is required' }))
    }

    const POLL_INTERVAL_MS = 1000
    const TIMEOUT_MS = 30000

    const pollUntilCompleted = (filter, startTime) => {
        return Models.UrlDemo.findOne(filter).lean().then((urlDemo) => {
            if (!urlDemo) {
                res.set(CORS_HEADERS)
                res.status(ResponseCodes['404_NOT_FOUND'])
                res.send(JSON.stringify({ error: 'Not found' }))
                return null
            }

            const elapsed = Date.now() - startTime
            const isFailed = urlDemo.status === 'failed'
            const isCompleted = urlDemo.status === 'completed' && urlDemo.storyId
            const timedOut = elapsed >= TIMEOUT_MS

            if (!isCompleted && !isFailed && !timedOut) {
                return new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
                    .then(() => pollUntilCompleted(filter, startTime))
            }

            return urlDemo
        })
    }

    return jobFilter(req, Models)
        .then((filter) => pollUntilCompleted(filter, Date.now()))
        .then((urlDemo) => {
            if (!urlDemo) return

            if (!urlDemo.storyId) {
                res.set(CORS_HEADERS)
                res.status(ResponseCodes['200_OK'])
                return res.send(JSON.stringify(urlDemo))
            }

            if (urlDemo.demoType === 'agent') {

                return Models.AiDemoAgent.findOne({ _id: urlDemo.agentId, deletedAt: null })
                    .select('_id workspaceId name isPublished')
                    .lean()
                    .then((agentDoc) => {
                        res.set(CORS_HEADERS)
                        res.status(ResponseCodes['200_OK'])
                        return res.send(JSON.stringify({ ...urlDemo, agentDoc }))
                    })
            }

            return findPreviewStory(Models, urlDemo.storyId).then((storyDoc) => {
                res.set(CORS_HEADERS)
                res.status(ResponseCodes['200_OK'])
                return res.send(JSON.stringify({ ...urlDemo, storyDoc }))
            })
        })
        .catch((error) => {
            if (error.resultResponse) {
                res.set(CORS_HEADERS)
                res.status(error.resultResponse.statusCode)
                return res.send(error.resultResponse.body || '')
            }

            logger.error('[getUrlDemos]', { eventName: 'GET_URL_DEMOS_FAILED', err: error })
            res.set(CORS_HEADERS)
            res.status(ResponseCodes['500_INTERNAL_SERVER_ERROR'])
            return res.send(JSON.stringify({ error: 'Internal server error' }))
        })
}

export default handler

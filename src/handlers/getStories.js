import helpers from '../helpers/livedemoHelpers.js'
import ResponseCodes from '../constants/ResponseCodes.js'

import logger from '../helpers/logger.js'
import { buildStoryQuery, memberRole } from '../helpers/demoLibrary.js'

const PAGE_SIZE = 50
const FREE_DEMO_LIMIT = 3
const SORTS = {
  created: { _id: -1 },
  updated: { updatedAt: -1, _id: -1 },
  name: { name: 1, _id: -1 },
}

const handler = function (req, res) {
  let { Models, conn } = req.mongo

  let workspaceId = req.params.workspaceId
  let authUserDoc = null

  return Promise.resolve().then(async () => {

      return helpers.authReq(req, Models)
    })
    .then(({ authUser }) => {
      authUserDoc = authUser

      helpers.validateUserHasAccessToWorkspace(authUserDoc, workspaceId)
    })
    .then(async () => {
      // Demo library filters (helpers/demoLibrary.js): search covers names and step text;
      // folderId, status, owner, type, tag, notTag. Sales members only get approved demos.
      const workspace = await Models.Workspace.findById(workspaceId).select('adminUser memberRoles').lean()
      const role = memberRole(workspace, authUserDoc._id)
      const { filter } = await buildStoryQuery(Models, { workspaceId, role, query: req.query })
      const populate = {
        path: 'screens',
        select: '_id type imageUrl'
      }

      if (req.query.page === undefined) {
        return Models.Story.find(filter).populate(populate)
      }

      const page = Math.max(1, parseInt(req.query.page, 10) || 1)
      const sort = SORTS[req.query.sort] || SORTS.created
      let pageQuery = Models.Story.find(filter)
        .sort(sort)
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .populate(populate)
      if (req.query.sort === 'name') {

        pageQuery = pageQuery.collation({ locale: 'en', strength: 2 })
      }
      const [stories, total, newest] = await Promise.all([
        pageQuery,
        Models.Story.countDocuments(filter),
        // The free plan opens the newest demos only, whatever folder or filter is shown
        Models.Story.find({ workspaceId, deletedAt: null }).sort({ _id: -1 }).limit(FREE_DEMO_LIMIT).select('_id').lean()
      ])
      return { stories, total, page, pageSize: PAGE_SIZE, newestIds: newest.map((story) => String(story._id)) }
    })
    .then((foundStories) => {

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
      res.send(JSON.stringify(foundStories))
    })
    .catch((error) => {
      logger.error(error, { eventName: 'GET_STORIES_FAILED' })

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

import ResponseCodes from '../constants/ResponseCodes.js'
import userValidators from '../helpers/validators/userValidators.js'
import authUtils from '../helpers/authUtils.js'
import claimBrowserSessionForUser from '../helpers/claimBrowserSessionForUser.js'
import { getPostAuthRedirectPath } from '../helpers/emailHelpers.js'
import { assertNotSsoEnforced } from '../helpers/sso.js'
import ipRateLimit from '../helpers/agent/ipRateLimit.js'
import LambdaRateLimiter from 'lambda-rate-limiter'
import { httpError } from '../helpers/agent/http.js'
import { blockedBody } from '../helpers/userBlock.js'

import logger from '../helpers/logger.js'

const checkIpLimit = ipRateLimit({
  limit: 20,
  interval: 15 * 60 * 1000,
  message: 'Too many login attempts, please try again later'
})
const emailLimiter = LambdaRateLimiter({ interval: 15 * 60 * 1000, uniqueTokenPerInterval: 5000 })

const handler = function (req, res) {
  let { Models, conn } = req.mongo

  let requestBody = req.body

  return Promise.resolve().then(() => {
      if (!requestBody) {
        const resultResponse = {
          statusCode: ResponseCodes['400_BAD_REQUEST'],
          headers: {
            'Access-Control-Max-Age': 600,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept', // Required for CORS support to work
            // Required for CORS support to work
            'Access-Control-Allow-Credentials': true, // Required for cookies, authorization headers with HTTPS
          }
        }

        let error = new Error('Invalid request body')
        error.resultResponse = resultResponse
        throw error
      }

      // Validate login form
      let validationResult = userValidators.validateLoginForm(requestBody)

      if (!validationResult.success) {
        const resultResponse = {
          statusCode: ResponseCodes['400_BAD_REQUEST'],
          headers: {
            'Access-Control-Max-Age': 600,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept', // Required for CORS support to work
            // Required for CORS support to work
            'Access-Control-Allow-Credentials': true, // Required for cookies, authorization headers with HTTPS
          },
          body: JSON.stringify(validationResult)
        }

        let error = new Error('Validation failed')
        error.resultResponse = resultResponse
        throw error
      }
    })
    .then(() => checkIpLimit(req))
    .then(() => emailLimiter.check(10, String(requestBody.email || '').trim().toLowerCase()).catch(() => {

      httpError(ResponseCodes['429_TOO_MANY_REQUESTS'], 'Too many login attempts, please try again later')
    }))
    .then(() => {
      const email = requestBody.email
      const password = requestBody.password

      // Authenticate user
      return authUtils.authenticateUser(email, password, Models.User)
    })
    .then((userDataSaved) => assertNotSsoEnforced(Models, userDataSaved.email, userDataSaved._id).then(() => userDataSaved))
    .then((userDataSaved) => {
      // Create auth token
      return authUtils.createTokenForUser(userDataSaved, Models.AuthToken)
        .then((authToken) => {
          return {
            userDataSaved,
            authToken
          }
        })
    })
    .then(({ userDataSaved, authToken }) => {
      return claimBrowserSessionForUser(requestBody.browserSessionId, userDataSaved, Models)
        .then(() => ({ userDataSaved, authToken }))
    })
    .then(({ userDataSaved, authToken }) => {
      return getPostAuthRedirectPath(userDataSaved, Models).then((redirectPath) => {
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
        res.send(JSON.stringify({
          id: userDataSaved._id,
          email: userDataSaved.email,
          timezone: userDataSaved.timezone,
          name: userDataSaved.name,
          token: authToken.token,
          workspaceMembers: userDataSaved.workspaceMembers,
          featureFlags: userDataSaved.featureFlags,
          emailVerified: userDataSaved.emailVerified === true,
          redirectPath
        }))
      })
    })
    .catch((error) => {
      logger.error(error, { eventName: 'POST_PASSWORD_AUTHENTICATE_FAILED' })

      let resultResponse
      if (error.resultResponse) {

        resultResponse = error.resultResponse
      } else if (error.blocked) {

        resultResponse = {
          statusCode: ResponseCodes['403_FORBIDDEN'],
          headers: {
            'Access-Control-Max-Age': 600,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept',
            'Access-Control-Allow-Credentials': true,
          },
          body: blockedBody(error)
        }
      } else if (error.locked) {

        resultResponse = {
          statusCode: ResponseCodes['429_TOO_MANY_REQUESTS'],
          headers: {
            'Access-Control-Max-Age': 600,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept',
            'Access-Control-Allow-Credentials': true,
          },
          body: JSON.stringify({
            error: 'Too many login attempts. Try again later or reset your password.'
          })
        }
      } else {


        resultResponse = {
          statusCode: ResponseCodes['400_BAD_REQUEST'],
          headers: {
            'Access-Control-Max-Age': 600,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'ClientId,Authorization,Content-Type,Accept', // Required for CORS support to work
            // Required for CORS support to work
            'Access-Control-Allow-Credentials': true, // Required for cookies, authorization headers with HTTPS
          },
          body: JSON.stringify({
            error: 'Incorrect Email Or Password'
          })
        }

      }

      res.set(resultResponse.headers)
      res.status(resultResponse.statusCode)
      res.send(resultResponse.body || '')
    })
}

export default  handler

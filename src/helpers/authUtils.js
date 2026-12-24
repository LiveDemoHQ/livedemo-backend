import crypto from 'crypto'
import bcrypt from 'bcryptjs'
import AuthTokenTypes from '../constants/AuthTokenTypes.js'
import AuthTokenStatuses from '../constants/AuthTokenStatuses.js'
import { getUserByAccessToken, hashToken } from './authHelpers.js'
import { isLoginLocked, nextLoginFailureState, LOGIN_UNLOCK_SET } from './loginLockout.js'
import { assertNotBlocked } from './userBlock.js'

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000

function randomValueHex(len) {
  return crypto
    .randomBytes(Math.ceil(len / 2))
    .toString('hex') // convert to hexadecimal format
    .slice(0, len) // return required number of characters
}

// Only the SHA-256 is stored; the raw token exists only in the emailed link.
// Issuing a new link kills any older ones for the same user.
function createTokenForChangePassword(userData, AuthTokenModel) {
  const token = randomValueHex(64)

  return AuthTokenModel.discriminators[AuthTokenTypes.AuthToken_UserChangePassword].updateMany(
    { userId: userData._id, status: AuthTokenStatuses.ACTIVE },
    { status: AuthTokenStatuses.EXPIRED }
  )
    .then(() => AuthTokenModel.create({
      token: hashToken(token),
      type: AuthTokenTypes.AuthToken_UserChangePassword,
      status: AuthTokenStatuses.ACTIVE,
      userId: userData._id.toString(),
      clientId: 'customScopes',
      scopes: ['postChangePassword']
    }))
    .then(() => ({ token }))
}

// Atomically burns the token so a link can't be used twice, even by concurrent requests
function consumeChangePasswordToken(token, AuthTokenModel) {
  return AuthTokenModel.findOneAndUpdate(
    {
      token: hashToken(token),
      type: AuthTokenTypes.AuthToken_UserChangePassword,
      status: AuthTokenStatuses.ACTIVE,
      createdAt: { $gt: new Date(Date.now() - RESET_TOKEN_TTL_MS) }
    },
    { status: AuthTokenStatuses.EXPIRED }
  ).lean()
}

function createTokenForUser(userData, AuthTokenModel) {
  // Generate a secure random token
  const token = randomValueHex(64)

  return AuthTokenModel.create({
    token: token,
    type: AuthTokenTypes.AuthToken_User,
    status: AuthTokenStatuses.ACTIVE,
    userId: userData._id.toString(),
    clientId: 'publicClient',
    scopes: []
  })
}

async function generateHash(plaintextPassword) {
  try {
    const hash = await bcrypt.hash(plaintextPassword, 10)
    return hash
  } catch (err) {
    throw err
  }
}

function authorizeInstance(instanceId, token, AuthTokenModel) {
  return AuthTokenModel.findOneAndUpdate({ token: token },
    { $push: { authorizedInstances: instanceId } }, { new: true }).lean()
    .then((token) => {
      if (!token) {
        throw new Error('Token not found')
      }
      return token
    })
}

function authenticateUser(email, password, UserModel) {
  return UserModel.findOne({ email: email })
    .populate('workspaceMembers', '-slackAccessTokens')
    .then((user) => {
      if (!user) {
        throw new Error('Incorrect Email Or Password')
      }

      if (isLoginLocked(user)) {

        const error = new Error('Too many login attempts. Try again later or reset your password.')
        error.locked = true
        throw error
      }

      return new Promise((resolve, reject) => {
        user.comparePassword(password, (err, response) => {
          if (err) {
            reject(err)
          } else if (response) {
            resolve(user)
          } else {
            reject(user)
          }
        })
      }).then(
        (matched) => {
          assertNotBlocked(matched)
          return UserModel.updateOne({ _id: matched._id }, { $set: LOGIN_UNLOCK_SET }).then(() => matched.toJSON())
        },
        (failedUser) => {
          if (!failedUser || !failedUser._id) throw failedUser
          const next = nextLoginFailureState(failedUser)
          return UserModel.updateOne({ _id: failedUser._id }, { $set: {
            failedLoginAttempts: next.failedLoginAttempts,
            loginLockedUntil: next.loginLockedUntil
          } }).then(() => {
            if (next.locked) {

              const error = new Error('Too many login attempts. Try again later or reset your password.')
              error.locked = true
              throw error
            }
            throw new Error('Incorrect Email Or Password')
          })
        }
      )
    })
}

export default {
  createTokenForChangePassword,
  consumeChangePasswordToken,
  createTokenForUser,
  generateHash,
  getUserByAccessToken,
  authenticateUser,
  authorizeInstance
}

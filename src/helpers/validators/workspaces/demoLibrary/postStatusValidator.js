import Joi from '@hapi/joi'
import mongoId from './mongoId.js'
import { APPROVAL_STATUSES } from '../../../demoLibrary.js'

// { ids: storyIds, status: 'draft' | 'in_review' | 'approved' }
function validateBody(body) {
  const schema = Joi.object().keys({
    ids: Joi.array().items(mongoId).min(1).max(500).required(),
    status: Joi.string().valid(...APPROVAL_STATUSES).required(),
  })

  return schema.validate(body)
}

export default validateBody

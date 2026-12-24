import Joi from '@hapi/joi'
import mongoId from './mongoId.js'

// { ids: storyIds, folderId: id | null (top level) }
function validateBody(body) {
  const schema = Joi.object().keys({
    ids: Joi.array().items(mongoId).min(1).max(500).required(),
    folderId: mongoId.allow(null).required(),
  })

  return schema.validate(body)
}

export default validateBody

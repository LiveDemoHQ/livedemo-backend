import Joi from '@hapi/joi'
import mongoId from './mongoId.js'

function validateBody(body) {
  const schema = Joi.object().keys({
    name: Joi.string().max(100),
    parentId: mongoId.allow(null),
  }).or('name', 'parentId')

  return schema.validate(body)
}

export default validateBody

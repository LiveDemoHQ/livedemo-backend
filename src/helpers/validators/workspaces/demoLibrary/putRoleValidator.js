import Joi from '@hapi/joi'
import { MEMBER_ROLES } from '../../../demoLibrary.js'

function validateBody(body) {
  const schema = Joi.object().keys({
    role: Joi.string().valid(...MEMBER_ROLES).required(),
  })

  return schema.validate(body)
}

export default validateBody

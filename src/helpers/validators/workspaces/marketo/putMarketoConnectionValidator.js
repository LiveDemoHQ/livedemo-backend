import Joi from '@hapi/joi'

function validateBody(body) {
  const schema = Joi.object().keys({
    munchkinId: Joi.string().max(200).required(),
    clientId: Joi.string().max(200).required(),
    // Optional when a secret is already saved for the same instance + client id
    clientSecret: Joi.string().max(500).allow('').optional(),
  })

  return schema.validate(body)
}

export default validateBody

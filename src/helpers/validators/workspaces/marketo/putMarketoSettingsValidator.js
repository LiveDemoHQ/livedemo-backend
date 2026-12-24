import Joi from '@hapi/joi'

const id = Joi.alternatives().try(Joi.number().integer().positive(), Joi.string().regex(/^\d{1,12}$/)).allow(null, '')

function validateBody(body) {
  const schema = Joi.object().keys({
    fieldMap: Joi.array().max(50).items(Joi.object().keys({
      source: Joi.string().max(80).required(),
      field: Joi.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/).required(),
    })).optional(),
    listId: id.optional(),
    programId: id.optional(),
    programStatus: Joi.string().max(100).allow('').optional(),
    campaignId: id.optional(),
  })

  return schema.validate(body)
}

export default validateBody

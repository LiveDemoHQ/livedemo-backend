import Joi from '@hapi/joi'
import validator from 'validator'

function validateBody(body) {


  let schema = Joi.object().keys({
    stepsCount: Joi.number().optional(),
    showcaseSessionId: Joi.string().hex().length(24).optional(),
    agentSessionId: Joi.string().hex().length(24).optional(),
    // From the demo link (email snippet / campaign links), see web-app utils/demoTrackingParams.js
    utm: Joi.object().pattern(
      Joi.string().valid('utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'),
      Joi.string().max(200)
    ).optional(),
    crmRef: Joi.object().keys({
      system: Joi.string().valid('marketo', 'hubspot', 'salesforce').required(),
      id: Joi.string().max(100).required()
    }).optional(),
    referrer: Joi.string().max(500).allow('').optional(),
    // Where the demo is watched (host page or share link) and the personalized link, see helpers/analytics/visits.js.
    // Cleaned server-side (origin + path + utm_* only), so the limits here are only a size guard.
    pageUrl: Joi.string().max(2000).allow('').optional(),
    linkId: Joi.string().max(64).allow('').optional()
  })
    // The player ships on the CDN separately from the API: a field the API doesn't know yet must not cost the visit.
    // Only the keys above are ever read.
    .unknown(true)

  const result = schema.validate(body)

  return result
}

export default  validateBody

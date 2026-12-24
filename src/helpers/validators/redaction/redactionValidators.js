import Joi from '@hapi/joi'

const objectId = Joi.string().hex().length(24)

const region = Joi.object().keys({
  id: Joi.string().max(64).allow(''),
  x: Joi.number().min(0).max(1).required(),
  y: Joi.number().min(0).max(1).required(),
  w: Joi.number().min(0.002).max(1).required(),
  h: Joi.number().min(0.002).max(1).required(),
  style: Joi.string().valid('blur', 'pixelate', 'solid').default('blur'),
  color: Joi.string().regex(/^#[0-9a-fA-F]{6}$/).allow(''),
  fromS: Joi.number().min(0).allow(null),
  toS: Joi.number().min(0).allow(null),
})

export function screenRegionsValidator(body) {
  return Joi.object().keys({
    regions: Joi.array().items(region).max(40).required(),
  }).validate(body)
}

export function piiScanValidator(body) {
  return Joi.object().keys({
    useAi: Joi.boolean().default(false),
  }).validate(body || {})
}

export function redactionsBulkValidator(body) {
  return Joi.object().keys({
    items: Joi.array().items(Joi.object().keys({
      value: Joi.string().min(1).max(500).required(),
      type: Joi.string().max(32).allow(''),
      action: Joi.string().valid('blur', 'replace').required(),
      replacement: Joi.string().max(500).allow(''),
      occurrences: Joi.array().items(Joi.object().keys({
        chainId: objectId.required(),
        elementId: Joi.number().integer().required(),
        screenId: Joi.string().max(64).allow(''),
      })).max(300),
    })).min(1).max(200).required(),
  }).validate(body)
}

const selectorList = Joi.array().items(Joi.string().max(300)).max(50)

export function privacyRulesValidator(body) {
  return Joi.object().keys({
    maskAllInputs: Joi.boolean(),
    maskSelectors: selectorList,
    blockSelectors: selectorList,
    patterns: Joi.object().keys({
      email: Joi.boolean(),
      phone: Joi.boolean(),
      card: Joi.boolean(),
      iban: Joi.boolean(),
      ssn: Joi.boolean(),
      secret: Joi.boolean(),
      ip: Joi.boolean(),
    }),
    customPatterns: Joi.array().items(Joi.object().keys({
      label: Joi.string().max(60).allow(''),
      regex: Joi.string().min(1).max(200).required(),
    })).max(20),
    applyToScreenRecordings: Joi.boolean(),
  }).validate(body)
}

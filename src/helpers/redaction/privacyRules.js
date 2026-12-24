// Workspace privacy rules, applied by the Chrome extension while it records, so
// matching data never leaves the browser (see livedemo-chrome-app privacy.js).

export const PATTERN_KEYS = ['email', 'phone', 'card', 'iban', 'ssn', 'secret', 'ip']

// Regex sources the extension compiles. Stricter than the scan detectors on
// purpose: there is no second check at capture time, and a false positive
// means masked UI text in the demo.
export const PATTERN_SOURCES = {
  email: { source: '[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\\.[A-Z0-9-]+)*\\.[A-Z]{2,}', flags: 'gi' },
  // Never starts or ends inside a longer digit run (a card number is not three phone groups)
  phone: { source: '(?<!\\d[\\s.-]?)\\+?\\d{1,3}[\\s.-]?\\(?\\d{2,4}\\)?[\\s.-]\\d{3,4}[\\s.-]\\d{3,4}(?![\\s.-]?\\d)', flags: 'g' },
  card: { source: '\\b(?:\\d{4}[ -]?){3}\\d{1,7}\\b', flags: 'g' },
  iban: { source: '\\b[A-Z]{2}\\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\\b', flags: 'g' },
  ssn: { source: '\\b\\d{3}-\\d{2}-\\d{4}\\b', flags: 'g' },
  secret: { source: '\\b(?:(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})\\b', flags: 'g' },
  ip: { source: '\\b(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\b', flags: 'g' },
}

function cleanList(value, max = 50) {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, max)
}

export function normalizePrivacyRules(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const patterns = {}
  PATTERN_KEYS.forEach((k) => {
    patterns[k] = !!(r.patterns && r.patterns[k])
  })
  return {
    maskAllInputs: !!r.maskAllInputs,
    maskSelectors: cleanList(r.maskSelectors),
    blockSelectors: cleanList(r.blockSelectors),
    patterns,
    customPatterns: (Array.isArray(r.customPatterns) ? r.customPatterns : [])
      .filter((p) => p && p.regex)
      .slice(0, 20)
      .map((p) => ({ label: String(p.label || '').slice(0, 60), regex: String(p.regex).slice(0, 200) })),
    // Also blur matches on screen while recording screenshots / video
    applyToScreenRecordings: r.applyToScreenRecordings !== false,
    updatedAt: r.updatedAt || null,
  }
}

export function hasActiveRules(rules) {
  return !!(rules.maskAllInputs
    || rules.maskSelectors.length
    || rules.blockSelectors.length
    || rules.customPatterns.length
    || PATTERN_KEYS.some((k) => rules.patterns[k]))
}

// What the extension needs: rules plus compiled-ready regex sources
export function extensionPayload(rules) {
  const regexes = PATTERN_KEYS.filter((k) => rules.patterns[k]).map((k) => ({ name: k, ...PATTERN_SOURCES[k] }))
  rules.customPatterns.forEach((p, i) => regexes.push({ name: p.label || `custom-${i + 1}`, source: p.regex, flags: 'g' }))
  return { ...rules, active: hasActiveRules(rules), regexes }
}

// Nested quantifiers like (a+)+ can freeze a page for seconds on long text
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/

export function customRegexProblem(source) {
  try {
    // eslint-disable-next-line no-new
    new RegExp(source, 'g')
  } catch (err) {
    return `Invalid pattern "${source}": ${err.message}`
  }
  if (NESTED_QUANTIFIER.test(source)) {
    return `Pattern "${source}" has a nested repeat like (a+)+, which can freeze pages. Simplify it.`
  }
  if (new RegExp(source, 'g').test('')) {
    return `Pattern "${source}" matches empty text`
  }
  return null
}

export function selectorProblem(selector) {
  if (/[{};<]/.test(selector)) {
    return `"${selector}" is not a CSS selector`
  }
  return null
}

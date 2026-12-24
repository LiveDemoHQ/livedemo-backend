// Pattern detectors for the sensitive-data scan. Each returns the exact matched
// substrings, so the editor can blur the element or replace the value everywhere.

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi
// Lookarounds keep it from starting inside, or running into, another number ("... 0100 192.0.2.7")
const PHONE = /(?<![\w.+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]\d{2,4}){1,4}(?![.\d])/g
const CARD = /\b(?:\d[ -]?){12,18}\d\b/g
const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g
const IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g
const SSN = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g
const SECRETS = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
]
const LONG_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/g

function digits(value) {
  return String(value).replace(/\D/g, '')
}

function allSame(value) {
  return /^(\d)\1*$/.test(value)
}

function luhn(number) {
  let sum = 0
  let double = false
  for (let i = number.length - 1; i >= 0; i--) {
    let d = Number(number[i])
    if (double) {
      d *= 2
      if (d > 9) {
        d -= 9
      }
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

function ibanValid(value) {
  const iban = value.replace(/\s/g, '').toUpperCase()
  if (iban.length < 15 || iban.length > 34) {
    return false
  }
  const moved = iban.slice(4) + iban.slice(0, 4)
  let remainder = 0
  for (const ch of moved) {
    const code = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch
    for (const d of code) {
      remainder = (remainder * 10 + Number(d)) % 97
    }
  }
  return remainder === 1
}

// Dates, times, versions, prices and the like look like phone numbers
function looksLikePhone(match) {
  const d = digits(match)
  if (d.length < 9 || d.length > 15 || allSame(d)) {
    return false
  }
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(match.trim()) || /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(match.trim())) {
    return false
  }
  if (/^\d{1,3}(?:[ .]\d{3})+$/.test(match.trim()) && !/^\+/.test(match)) {
    // 1 234 567 / 12.345.678: thousands separators
    return false
  }
  return true
}

function looksLikeSecret(match) {
  return /[a-z]/.test(match) && /[A-Z]/.test(match) && /\d/.test(match) && !/^[a-f0-9]+$/i.test(match)
}

function collect(regex, text, keep) {
  const out = []
  regex.lastIndex = 0
  let m
  while ((m = regex.exec(text))) {
    const value = m[0].trim()
    if (value && (!keep || keep(value))) {
      out.push(value)
    }
    if (m.index === regex.lastIndex) {
      regex.lastIndex++
    }
  }
  return out
}

// Reserved / test values (what fakeValueFor produces): not worth reporting
function isKnownFake(type, value) {
  if (type === 'email') {
    return /@(?:[\w-]+\.)*example\.(?:com|org|net)$/i.test(value) || /\.(?:example|test|invalid|localhost)$/i.test(value)
  }
  if (type === 'phone') {
    return /555[\s.-]?01\d\d$/.test(value)
  }
  if (type === 'card') {
    return digits(value) === '4242424242424242'
  }
  if (type === 'ip') {
    return /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\./.test(value)
  }
  return false
}

export const PII_TYPES = {
  email: 'Email address',
  phone: 'Phone number',
  card: 'Card number',
  iban: 'Bank account (IBAN)',
  ip: 'IP address',
  ssn: 'Social security number',
  secret: 'API key or token',
  person: 'Person name',
  company: 'Company name',
  address: 'Postal address',
}

/**
 * Find sensitive values in one text. Returns [{ type, value }], most specific first,
 * without the same value twice.
 */
export function detectPii(text) {
  if (typeof text !== 'string' || text.length < 5) {
    return []
  }
  const found = []
  const taken = new Set()
  const add = (type, value) => {
    if (taken.has(value) || isKnownFake(type, value)) {
      return
    }
    // A shorter match inside an already found value (phone digits inside a card number)
    for (const t of taken) {
      if (t.includes(value)) {
        return
      }
    }
    taken.add(value)
    found.push({ type, value })
  }

  SECRETS.forEach((re) => collect(re, text).forEach((v) => add('secret', v)))
  collect(EMAIL, text).forEach((v) => add('email', v))
  collect(IBAN, text, ibanValid).forEach((v) => add('iban', v))
  collect(CARD, text, (v) => {
    const d = digits(v)
    return d.length >= 13 && d.length <= 19 && !allSame(d) && luhn(d)
  }).forEach((v) => add('card', v))
  collect(SSN, text).forEach((v) => add('ssn', v))
  collect(IPV4, text, (v) => v !== '0.0.0.0' && v !== '127.0.0.1').forEach((v) => add('ip', v))
  collect(PHONE, text, looksLikePhone).forEach((v) => add('phone', v))
  collect(LONG_TOKEN, text, looksLikeSecret).forEach((v) => add('secret', v))
  return found
}

const FAKE_PEOPLE = ['Alex Morgan', 'Jordan Lee', 'Sam Rivera', 'Taylor Kim', 'Casey Patel', 'Riley Chen', 'Jamie Brooks', 'Morgan Diaz']
const FAKE_COMPANIES = ['Acme Inc.', 'Northwind', 'Globex', 'Initech', 'Contoso', 'Umbrella Labs', 'Stark Industries', 'Hooli']

// Keep the shape (separators, length) where it matters so layouts don't jump
function sameShapeDigits(value, digit = '0') {
  return value.replace(/\d/g, digit)
}

/**
 * A believable stand-in for a sensitive value. n makes repeated values different.
 */
export function fakeValueFor(type, value, n = 0) {
  switch (type) {
    case 'email':
      return `${FAKE_PEOPLE[n % FAKE_PEOPLE.length].toLowerCase().replace(' ', '.')}@example.com`
    case 'phone':
      return `+1 555-01${String(n % 100).padStart(2, '0')}`
    case 'card':
      return value.replace(/\d/g, (d, i) => '4242424242424242424'[digits(value.slice(0, i)).length] || '4')
    case 'iban':
      return sameShapeDigits(value).replace(/[A-Z]/gi, 'X')
    case 'ip':
      return `192.0.2.${(n % 250) + 1}`
    case 'ssn':
      return '000-00-0000'
    case 'secret':
      return 'x'.repeat(Math.min(Math.max(value.length, 8), 48))
    case 'person':
      return FAKE_PEOPLE[n % FAKE_PEOPLE.length]
    case 'company':
      return FAKE_COMPANIES[n % FAKE_COMPANIES.length]
    case 'address':
      return '123 Example Street'
    default:
      return 'x'.repeat(Math.max(value.length, 3))
  }
}

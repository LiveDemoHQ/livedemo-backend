// Same-shape filler for redacted text: letters become x / X, digits become 0,
// whitespace and punctuation stay. A blurred "Jane Doe <jane@acme.com>" still
// looks like blurred text of the same width, but no real character survives.
// Idempotent: makeFiller(makeFiller(s)) === makeFiller(s).

export function makeFiller(value) {
  if (typeof value !== 'string' || !value) {
    return value
  }
  return value
    .replace(/\p{M}/gu, '')
    .replace(/[\p{L}\p{N}]/gu, (c) => {
      if (UPPER.test(c)) {
        return 'X'
      }
      return DIGIT.test(c) ? '0' : 'x'
    })
}

const UPPER = /\p{Lu}/u
const DIGIT = /\p{N}/u

// True when the string has nothing a filler would change (only x/X/0,
// whitespace and punctuation). Used to ignore filler text that old editor
// clients echo back when they toggle blur off.
export function isFillerText(value) {
  return typeof value === 'string' && makeFiller(value) === value
}

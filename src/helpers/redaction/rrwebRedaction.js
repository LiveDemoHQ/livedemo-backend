/**
 * Real redaction for blurred / hidden elements in rrweb recordings.
 *
 * Blur used to be only `filter: blur(8px)` on the element, so the original text,
 * input values and image URLs still shipped to every viewer inside the snapshot
 * JSON. These functions replace the content itself, across the whole recording
 * chain (base FullSnapshot + every delta file), and hand the originals back to
 * the caller, which keeps them in a private store so un-blur can restore them.
 *
 * Why the whole chain: a delta screen replays on top of the base snapshot, so
 * the viewer of any screen downloads the base file. Redacting only "from this
 * screen forward" would leave the text readable in the base file.
 *
 * Pure functions over decoded (numeric) rrweb events. No IO.
 */
import { makeFiller, isFillerText } from './filler.js'

export const REDACTION_ATTR = 'data-ld-redacted'
export const BLUR_FILTER = 'blur(8px)'

// Stand-in for an image we could not make a blurred copy of (auth-only URL, fetch failed)
export const PLACEHOLDER_IMAGE = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" preserveAspectRatio="none">'
  + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
  + '<stop offset="0" stop-color="#dfe2e8"/><stop offset="1" stop-color="#c3c8d2"/>'
  + '</linearGradient></defs><rect width="64" height="64" fill="url(#g)"/></svg>',
).toString('base64')

const EVENT_FULL_SNAPSHOT = 2
const EVENT_INCREMENTAL = 3
const SOURCE_MUTATION = 0
const SOURCE_INPUT = 5
const SOURCE_CANVAS = 9
const NODE_ELEMENT = 2
const NODE_TEXT = 3

const SKIP_TEXT_PARENTS = new Set(['style', 'script', 'noscript', 'template'])

// Attribute values a viewer can see or read as text
const TEXT_ATTRS = new Set([
  'value', 'placeholder', 'title', 'alt', 'label', 'content',
  'aria-label', 'aria-valuetext', 'aria-description', 'aria-placeholder', 'aria-roledescription',
  'data-tooltip', 'data-title', 'data-original-title', 'data-content', 'data-value', 'data-label',
])
const IMAGE_ATTRS = new Set(['src', 'rr_dataURL', 'poster', 'xlink:href', 'rrweb-original-src'])
const IMAGE_LIST_ATTRS = new Set(['srcset', 'rrweb-original-srcset'])
const CSS_URL_PROPS = ['background-image', 'background', 'list-style-image', 'mask-image', '-webkit-mask-image']
// Other data-* values are left alone (they drive styling, e.g. data-state="open")
// unless they look like an email address or a phone number.
const PII_VALUE = /[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}|\+?\d[\d\s().-]{7,}\d/i
const HAS_CSS_URL = /url\(/i
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gi

function toId(value) {
  if (value == null) {
    return null
  }
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function lower(value) {
  return String(value || '').toLowerCase()
}

// ---- inline style helpers (paren and quote aware, so data: URLs with ';' survive) ----

function splitDeclarations(style) {
  const out = []
  let depth = 0
  let quote = ''
  let start = 0
  const str = String(style || '')
  for (let i = 0; i < str.length; i++) {
    const c = str[i]
    if (quote) {
      if (c === quote && str[i - 1] !== '\\') {
        quote = ''
      }
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      depth = Math.max(0, depth - 1)
    } else if (c === ';' && depth === 0) {
      out.push(str.slice(start, i))
      start = i + 1
    }
  }
  out.push(str.slice(start))
  return out
    .map((decl) => {
      const i = decl.indexOf(':')
      if (i === -1) {
        return null
      }
      const prop = decl.slice(0, i).trim().toLowerCase()
      return prop ? { prop, value: decl.slice(i + 1).trim() } : null
    })
    .filter(Boolean)
}

export function readStyleProp(style, prop) {
  if (typeof style !== 'string') {
    return ''
  }
  const decls = splitDeclarations(style)
  for (let i = decls.length - 1; i >= 0; i--) {
    if (decls[i].prop === prop) {
      return decls[i].value
    }
  }
  return ''
}

// value '' or null removes the declaration
export function setStyleProp(style, prop, value) {
  const decls = splitDeclarations(typeof style === 'string' ? style : '').filter((d) => d.prop !== prop)
  if (value != null && value !== '') {
    decls.push({ prop, value })
  }
  return decls.map((d) => `${d.prop}: ${d.value}`).join('; ')
}

// ---- attribute classification ----

function attrKind(tag, name, value) {
  if (name === REDACTION_ATTR) {
    return null
  }
  if (name === 'style') {
    if (typeof value === 'string') {
      return HAS_CSS_URL.test(value) ? 'style' : null
    }
    return value && typeof value === 'object' ? 'styleObject' : null
  }
  if (typeof value !== 'string') {
    return null
  }
  // Emptied by a redaction: still a slot, so restore can find it again
  if (IMAGE_LIST_ATTRS.has(name)) {
    return 'remove'
  }
  if (name === 'href' && (tag === 'a' || tag === 'area')) {
    return 'link'
  }
  if (value === '') {
    return null
  }
  if (TEXT_ATTRS.has(name)) {
    return 'text'
  }
  if (IMAGE_ATTRS.has(name)) {
    return 'image'
  }
  if (name === 'href') {
    return tag === 'image' ? 'image' : null
  }
  if (name.startsWith('data-') && PII_VALUE.test(value)) {
    return 'text'
  }
  return null
}

function styleObjectValue(raw) {
  if (Array.isArray(raw)) {
    return typeof raw[0] === 'string' ? raw[0] : ''
  }
  return typeof raw === 'string' ? raw : ''
}

/**
 * Walk every place a value of the element's subtree is stored, in a fixed order.
 *
 * chain: [{ screenId, events }], base file first, then deltas in index order.
 * elementId: rrweb id of the redacted element. With options.all every node is in scope
 * (used by the sensitive-data scan and find-and-replace).
 * visitor.slot(slot): slot = { key, nodeId, elementId, kind, get(), set(v) }.
 *   kind: text | image | remove | link | cssUrl. Keys are stable across unrelated
 *   edits, so a later restore finds the same slot again.
 * visitor.target(occurrence): occurrence = { attrs, key, isMutation, markDirty } for
 *   every place the element's own attributes live (snapshot node, added node, or an
 *   attribute mutation that touches `style`).
 *
 * Returns { found, scope, dirty } (dirty: Set of chain indexes whose events changed).
 */
export function walkChain(chain, elementId, visitor = {}, options = {}) {
  const all = !!options.all
  const target = all ? null : toId(elementId)
  const scope = new Set()
  const tags = new Map()
  const textParent = new Map()
  const parentOf = new Map()
  const dirty = new Set()
  let found = false

  const inScope = (id) => all || (id != null && scope.has(id))

  chain.forEach((file, fileIndex) => {
    const events = Array.isArray(file && file.events) ? file.events : []
    const screenId = String((file && file.screenId) || fileIndex)
    const seen = new Map()
    const nextKey = (base) => {
      const n = (seen.get(base) || 0) + 1
      seen.set(base, n)
      return n === 1 ? base : `${base}#${n}`
    }
    const markDirty = () => dirty.add(fileIndex)
    const drop = []

    const emit = (slot) => {
      if (visitor.slot) {
        slot.screenId = screenId
        slot.fileIndex = fileIndex
        visitor.slot(slot)
      }
    }

    const emitAttr = (attrs, name, tag, base, id) => {
      const kind = attrKind(tag, name, attrs[name])
      if (!kind) {
        return
      }
      if (kind === 'style') {
        CSS_URL_PROPS.forEach((prop) => {
          if (!HAS_CSS_URL.test(readStyleProp(attrs.style, prop))) {
            return
          }
          emit({
            key: nextKey(`${base}:${prop}`),
            nodeId: id,
            elementId: id,
            kind: 'cssUrl',
            get: () => readStyleProp(attrs.style, prop),
            set: (v) => {
              attrs.style = setStyleProp(attrs.style, prop, v)
              markDirty()
            },
          })
        })
        return
      }
      if (kind === 'styleObject') {
        const obj = attrs.style
        CSS_URL_PROPS.forEach((prop) => {
          if (!HAS_CSS_URL.test(styleObjectValue(obj[prop]))) {
            return
          }
          emit({
            key: nextKey(`${base}:${prop}`),
            nodeId: id,
            elementId: id,
            kind: 'cssUrl',
            get: () => styleObjectValue(obj[prop]),
            set: (v) => {
              if (Array.isArray(obj[prop])) {
                obj[prop] = [v, obj[prop][1]]
              } else {
                obj[prop] = v
              }
              markDirty()
            },
          })
        })
        return
      }
      emit({
        key: nextKey(base),
        nodeId: id,
        elementId: id,
        kind,
        get: () => attrs[name],
        set: (v) => {
          if (v === undefined) {
            delete attrs[name]
          } else {
            attrs[name] = v
          }
          markDirty()
        },
      })
    }

    const visitNode = (node, prefix, parentTag, tag, isTarget, parentId) => {
      const id = toId(node.id)
      if (node.type === NODE_TEXT) {
        if (node.isStyle || SKIP_TEXT_PARENTS.has(parentTag)) {
          return
        }
        emit({
          key: nextKey(`${prefix}:${id}:text`),
          nodeId: id,
          elementId: parentId,
          kind: 'text',
          get: () => node.textContent,
          set: (v) => {
            node.textContent = v
            markDirty()
          },
        })
        return
      }
      if (node.type !== NODE_ELEMENT) {
        return
      }
      if (!node.attributes || typeof node.attributes !== 'object') {
        node.attributes = {}
      }
      const attrs = node.attributes
      Object.keys(attrs).forEach((name) => emitAttr(attrs, name, tag, `${prefix}:${id}:a:${name}`, id))
      if (isTarget && visitor.target) {
        visitor.target({ attrs, key: nextKey(`${prefix}:${id}:target`), isMutation: false, markDirty })
      }
    }

    const visitTree = (root, prefix, rootParentTag, rootParentId, rootInScope) => {
      const stack = [[root, rootParentTag, rootParentId, rootInScope]]
      while (stack.length) {
        const [node, parentTag, parentId, inherited] = stack.pop()
        if (!node || typeof node !== 'object') {
          continue
        }
        const id = toId(node.id)
        const isTarget = target != null && id === target
        const here = all || inherited || isTarget
        const tag = node.type === NODE_ELEMENT ? lower(node.tagName) : null
        if (id != null) {
          if (tag) {
            tags.set(id, tag)
          }
          if (node.type === NODE_TEXT) {
            textParent.set(id, parentTag)
          }
          if (parentId != null) {
            parentOf.set(id, parentId)
          }
        }
        if (here) {
          if (id != null) {
            scope.add(id)
          }
          if (isTarget) {
            found = true
          }
          visitNode(node, prefix, parentTag, tag, isTarget, parentId)
        }
        const kids = Array.isArray(node.childNodes) ? node.childNodes : []
        const childParentTag = tag || parentTag
        const childParentId = tag ? id : parentId
        for (let i = kids.length - 1; i >= 0; i--) {
          stack.push([kids[i], childParentTag, childParentId, here])
        }
      }
    }

    let fullSnapshots = 0
    events.forEach((ev, evIndex) => {
      if (!ev || !ev.data) {
        return
      }
      const ts = ev.timestamp || 0
      if (ev.type === EVENT_FULL_SNAPSHOT && ev.data.node) {
        visitTree(ev.data.node, `S:${screenId}:${fullSnapshots++}`, null, null, false)
        return
      }
      if (ev.type !== EVENT_INCREMENTAL) {
        return
      }
      const source = ev.data.source
      if (source === SOURCE_MUTATION) {
        // Replay order is removes, adds, texts, attributes: adds first so a
        // node added under the element is in scope for this event's texts.
        ;(Array.isArray(ev.data.adds) ? ev.data.adds : []).forEach((add) => {
          if (!add || !add.node) {
            return
          }
          const parentId = toId(add.parentId)
          visitTree(add.node, `A:${screenId}:${ts}`, tags.get(parentId) || null, parentId, inScope(parentId))
        })
        ;(Array.isArray(ev.data.texts) ? ev.data.texts : []).forEach((t) => {
          const id = toId(t && t.id)
          if (!inScope(id) || SKIP_TEXT_PARENTS.has(textParent.get(id))) {
            return
          }
          emit({
            key: nextKey(`T:${screenId}:${ts}:${id}`),
            nodeId: id,
            elementId: parentOf.get(id) != null ? parentOf.get(id) : id,
            kind: 'text',
            get: () => t.value,
            set: (v) => {
              t.value = v
              markDirty()
            },
          })
        })
        ;(Array.isArray(ev.data.attributes) ? ev.data.attributes : []).forEach((a) => {
          const id = toId(a && a.id)
          if (!inScope(id) || !a.attributes || typeof a.attributes !== 'object') {
            return
          }
          const tag = tags.get(id) || ''
          Object.keys(a.attributes).forEach((name) => {
            emitAttr(a.attributes, name, tag, `M:${screenId}:${ts}:${id}:a:${name}`, id)
          })
          if (id === target && visitor.target && Object.prototype.hasOwnProperty.call(a.attributes, 'style')) {
            visitor.target({ attrs: a.attributes, key: nextKey(`M:${screenId}:${ts}:${id}:target`), isMutation: true, markDirty })
          }
        })
        return
      }
      if (source === SOURCE_INPUT) {
        const id = toId(ev.data.id)
        if (!inScope(id) || typeof ev.data.text !== 'string') {
          return
        }
        emit({
          key: nextKey(`I:${screenId}:${ts}:${id}`),
          nodeId: id,
          elementId: id,
          kind: 'text',
          get: () => ev.data.text,
          set: (v) => {
            ev.data.text = v
            markDirty()
          },
        })
        return
      }
      // Canvas draw commands can contain text (fillText). They are dropped for
      // redacted canvases and not restored; recorders run with recordCanvas: false.
      if (source === SOURCE_CANVAS && !all && inScope(toId(ev.data.id)) && visitor.dropCanvas) {
        drop.push(evIndex)
      }
    })

    if (drop.length) {
      for (let i = drop.length - 1; i >= 0; i--) {
        events.splice(drop[i], 1)
      }
      markDirty()
    }
  })

  return { found, scope, dirty, parentOf, tags }
}

export function computeScope(chain, elementId) {
  return walkChain(chain, elementId).scope
}

function redactValue(kind, current, imageMap) {
  if (current == null) {
    return current
  }
  if (kind === 'text') {
    return makeFiller(current)
  }
  if (kind === 'remove') {
    // srcset="" makes the browser fall back to the (redacted) src
    return ''
  }
  if (kind === 'link') {
    return '#'
  }
  if (kind === 'image') {
    return (imageMap && imageMap.get(current)) || PLACEHOLDER_IMAGE
  }
  if (kind === 'cssUrl') {
    return String(current).replace(CSS_URL, (match, quote, url) => {
      if (url === PLACEHOLDER_IMAGE || (imageMap && [...imageMap.values()].includes(url))) {
        return match
      }
      return `url("${(imageMap && imageMap.get(url)) || PLACEHOLDER_IMAGE}")`
    })
  }
  return current
}

// ---- element flags (blur / hide) ----

function readFlagOriginals(attrs) {
  const style = attrs.style
  if (style && typeof style === 'object') {
    return {
      styleType: 'object',
      hasFilter: Object.prototype.hasOwnProperty.call(style, 'filter'),
      filter: style.filter,
      hasVisibility: Object.prototype.hasOwnProperty.call(style, 'visibility'),
      visibility: style.visibility,
    }
  }
  return {
    styleType: style == null ? 'none' : 'string',
    hadStyleKey: Object.prototype.hasOwnProperty.call(attrs, 'style'),
    filter: readStyleProp(style, 'filter'),
    visibility: readStyleProp(style, 'visibility'),
  }
}

function applyFlags(attrs, flags, originals) {
  const o = originals || { styleType: 'string', filter: '', visibility: '' }
  const filter = flags.blurred ? BLUR_FILTER : null
  const visibility = flags.hidden ? 'hidden' : null
  if (o.styleType === 'object' && attrs.style && typeof attrs.style === 'object') {
    // A style diff only changes the properties it lists; leave the rest to earlier state
    if (o.hasFilter) {
      attrs.style.filter = filter || o.filter
    }
    if (o.hasVisibility) {
      attrs.style.visibility = visibility || o.visibility
    }
    return
  }
  let style = typeof attrs.style === 'string' ? attrs.style : ''
  style = setStyleProp(style, 'filter', filter || o.filter || '')
  style = setStyleProp(style, 'visibility', visibility || o.visibility || '')
  if (!style && o.styleType === 'none') {
    // Back to "no style attribute" (snapshot) or "style removed" (mutation)
    if (o.hadStyleKey) {
      attrs.style = null
    } else {
      delete attrs.style
    }
    return
  }
  attrs.style = style
}

/**
 * Redact the element's subtree in place.
 * options.flags { blurred, hidden }; options.imageMap Map(original src -> blurred copy URL);
 * options.ownedKeys Set of slot keys another active redaction already owns (skipped).
 * Returns { found, entries, stats, dirty } where entries are the originals to store privately.
 */
export function redactChain(chain, elementId, options = {}) {
  const flags = { blurred: !!(options.flags && options.flags.blurred), hidden: !!(options.flags && options.flags.hidden) }
  const ownedKeys = options.ownedKeys || new Set()
  const entries = []
  const stats = { texts: 0, attributes: 0, images: 0, links: 0 }
  const result = walkChain(chain, elementId, {
    dropCanvas: true,
    slot(slot) {
      if (ownedKeys.has(slot.key)) {
        return
      }
      const current = slot.get()
      const next = redactValue(slot.kind, current, options.imageMap)
      if (next === current) {
        return
      }
      entries.push({ k: slot.key, n: slot.nodeId, o: current, r: next })
      slot.set(next)
      if (slot.kind === 'text') {
        stats.texts++
      } else if (slot.kind === 'image' || slot.kind === 'cssUrl' || slot.kind === 'remove') {
        stats.images++
      } else if (slot.kind === 'link') {
        stats.links++
      } else {
        stats.attributes++
      }
    },
    target({ attrs, key, isMutation, markDirty }) {
      const originals = readFlagOriginals(attrs)
      // The editor's own CSS-only blur / hide from before real redaction is not
      // part of the page: un-blur must remove it, not restore it
      if (originals.filter === BLUR_FILTER) {
        originals.filter = ''
      }
      if (options.legacyHidden && originals.visibility === 'hidden') {
        originals.visibility = ''
      }
      entries.push({ k: key, n: Number(elementId), o: originals, t: 1 })
      applyFlags(attrs, flags, originals)
      if (!isMutation) {
        attrs[REDACTION_ATTR] = '1'
      }
      markDirty()
    },
  })
  return { found: result.found, entries, stats, dirty: result.dirty }
}

/**
 * Change blur / hide on an element that stays redacted (content untouched).
 * entries: the element's stored originals (target entries give the page's own
 * filter / visibility). Without entries (legacy CSS-only blur) the element's
 * filter / visibility are cleared when the flag is off.
 */
export function updateFlagsChain(chain, elementId, options = {}) {
  const flags = { blurred: !!(options.flags && options.flags.blurred), hidden: !!(options.flags && options.flags.hidden) }
  const byKey = new Map((options.entries || []).filter((e) => e.t).map((e) => [e.k, e]))
  const clearMarker = !flags.blurred && !flags.hidden
  const result = walkChain(chain, elementId, {
    target({ attrs, key, isMutation, markDirty }) {
      const entry = byKey.get(key)
      applyFlags(attrs, flags, entry ? entry.o : null)
      if (!isMutation) {
        if (clearMarker) {
          delete attrs[REDACTION_ATTR]
        } else {
          attrs[REDACTION_ATTR] = '1'
        }
      }
      markDirty()
    },
  })
  return { found: result.found, dirty: result.dirty }
}

/**
 * Put the originals back.
 * options.entries: this redaction's stored originals.
 * options.coveredBy(nodeId): returns an owner id when another active redaction
 * still covers that node; those entries are handed over instead of restored.
 * Returns { restored, transferred: [{ owner, entry }], dirty }.
 */
export function restoreChain(chain, elementId, options = {}) {
  const byKey = new Map((options.entries || []).map((e) => [e.k, e]))
  const coveredBy = options.coveredBy || (() => null)
  const transferred = []
  let restored = 0
  const result = walkChain(chain, elementId, {
    slot(slot) {
      const entry = byKey.get(slot.key)
      if (!entry || entry.t) {
        return
      }
      byKey.delete(slot.key)
      // Original dropped to fit the storage limit: leave the redacted value
      if (entry.lost) {
        return
      }
      const owner = coveredBy(slot.nodeId)
      if (owner) {
        transferred.push({ owner, entry })
        return
      }
      // Changed since it was redacted (for example a replaced image): keep the newer value
      if (slot.get() !== entry.r) {
        return
      }
      slot.set(entry.o)
      restored++
    },
    target({ attrs, key, isMutation, markDirty }) {
      const entry = byKey.get(key)
      if (entry) {
        byKey.delete(key)
      }
      applyFlags(attrs, { blurred: false, hidden: false }, entry ? entry.o : null)
      if (!isMutation) {
        delete attrs[REDACTION_ATTR]
      }
      markDirty()
    },
  })
  return { restored, transferred, dirty: result.dirty, found: result.found }
}

/**
 * Image sources inside the element that need a blurred copy before redactChain runs.
 */
export function collectImageSources(chain, elementId, ownedKeys = new Set()) {
  const sources = new Set()
  walkChain(chain, elementId, {
    slot(slot) {
      if (ownedKeys.has(slot.key)) {
        return
      }
      const value = slot.get()
      if (!value || typeof value !== 'string') {
        return
      }
      if (slot.kind === 'image' && value !== PLACEHOLDER_IMAGE) {
        sources.add(value)
      }
      if (slot.kind === 'cssUrl') {
        value.replace(CSS_URL, (match, quote, url) => {
          if (url && url !== PLACEHOLDER_IMAGE) {
            sources.add(url)
          }
          return match
        })
      }
    },
  })
  return [...sources]
}

/**
 * Every readable text value in the chain (text nodes, text mutations, input values,
 * text-like attributes), for the sensitive-data scan. Redacted (filler) values are skipped.
 * Returns [{ key, nodeId, elementId, screenId, value, source }].
 */
// rrweb ids of elements that carry the redaction marker (snapshot or added later)
export function findRedactedElementIds(chain) {
  const ids = new Set()
  const scan = (root) => {
    const stack = [root]
    while (stack.length) {
      const n = stack.pop()
      if (!n || typeof n !== 'object') {
        continue
      }
      if (n.attributes && n.attributes[REDACTION_ATTR] != null) {
        const id = toId(n.id)
        if (id != null) {
          ids.add(id)
        }
      }
      ;(Array.isArray(n.childNodes) ? n.childNodes : []).forEach((c) => stack.push(c))
    }
  }
  chain.forEach((file) => {
    ;(file.events || []).forEach((ev) => {
      if (!ev || !ev.data) {
        return
      }
      if (ev.type === EVENT_FULL_SNAPSHOT && ev.data.node) {
        scan(ev.data.node)
      } else if (ev.type === EVENT_INCREMENTAL && ev.data.source === SOURCE_MUTATION && Array.isArray(ev.data.adds)) {
        ev.data.adds.forEach((add) => add && scan(add.node))
      }
    })
  })
  return ids
}

export function collectTexts(chain) {
  const out = []
  // Elements already redacted: skip their subtrees
  const redactedScope = new Set()
  findRedactedElementIds(chain).forEach((id) => computeScope(chain, id).forEach((x) => redactedScope.add(x)))

  const walked = walkChain(chain, null, {
    slot(slot) {
      if (slot.kind !== 'text' && slot.kind !== 'link') {
        return
      }
      const value = slot.get()
      if (typeof value !== 'string' || !value.trim() || isFillerText(value)) {
        return
      }
      if (redactedScope.has(slot.nodeId) || redactedScope.has(slot.elementId)) {
        return
      }
      out.push({
        key: slot.key,
        nodeId: slot.nodeId,
        elementId: slot.elementId,
        screenId: slot.screenId,
        fileIndex: slot.fileIndex,
        value,
      })
    },
  }, { all: true })
  out.forEach((t) => {
    t.elementTag = walked.tags.get(t.elementId) || ''
  })
  return out
}

/**
 * Replace an exact value everywhere it appears as readable text in the chain.
 * Returns { replaced, dirty }.
 */
export function replaceInChain(chain, find, replacement) {
  let replaced = 0
  if (!find) {
    return { replaced, dirty: new Set() }
  }
  const result = walkChain(chain, null, {
    slot(slot) {
      if (slot.kind !== 'text' && slot.kind !== 'link') {
        return
      }
      const value = slot.get()
      if (typeof value !== 'string' || value.indexOf(find) === -1) {
        return
      }
      const parts = value.split(find)
      replaced += parts.length - 1
      slot.set(parts.join(replacement))
    },
  }, { all: true })
  return { replaced, dirty: result.dirty }
}

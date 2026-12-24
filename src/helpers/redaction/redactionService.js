import fsp from 'fs/promises'
import zlib from 'zlib'
import { loadChain, readEventsJson } from '../editRrwebScreenText.js'
import { stringifyRrwebEvents } from '../rrwebEventNames.js'
import { httpError } from '../agent/http.js'
import ResponseCodes from '../../constants/ResponseCodes.js'
import {
  redactChain,
  restoreChain,
  updateFlagsChain,
  computeScope,
  collectImageSources,
  findRedactedElementIds,
  replaceInChain,
} from './rrwebRedaction.js'
import { makeBlurredImageMap } from './imageRedaction.js'
import logger from '../logger.js'

// Mongo's document limit is 16 MB; leave room for the rest of the document
const MAX_ORIGINALS_BYTES = 14 * 1024 * 1024
const BIG_ORIGINAL_CHARS = 64 * 1024

// ---- per-chain lock: edits to one recording run one at a time in this process ----

const chainLocks = new Map()

export function withChainLock(chainId, fn) {
  const key = String(chainId)
  const previous = chainLocks.get(key) || Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  chainLocks.set(key, tail)
  tail.then(() => {
    if (chainLocks.get(key) === tail) {
      chainLocks.delete(key)
    }
  })
  return run
}

export function chainIdOf(screenDoc) {
  if (!screenDoc || !screenDoc.recordingRole) {
    return null
  }
  return String(screenDoc.recordingRole === 'base' ? screenDoc._id : screenDoc.baseScreenId)
}

// ---- originals packing ----

export function packOriginals(entries) {
  let buffer = zlib.gzipSync(Buffer.from(JSON.stringify(entries)))
  let truncated = false
  if (buffer.length > MAX_ORIGINALS_BYTES) {
    // Inline images (data URLs) are the only big values. Drop them; their slots stay blurred.
    truncated = true
    const slim = entries.map((e) => (typeof e.o === 'string' && e.o.length > BIG_ORIGINAL_CHARS
      ? { k: e.k, n: e.n, r: e.r, lost: true }
      : e))
    buffer = zlib.gzipSync(Buffer.from(JSON.stringify(slim)))
    if (buffer.length > MAX_ORIGINALS_BYTES) {
      httpError(ResponseCodes['400_BAD_REQUEST'], 'This element is too large to blur. Blur a smaller part of the page.')
    }
  }
  return { buffer, truncated }
}

export function unpackOriginals(buffer) {
  if (!buffer) {
    return []
  }
  try {
    const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer || buffer)
    return JSON.parse(zlib.gunzipSync(raw).toString('utf8'))
  } catch (err) {
    logger.error('could not read redaction originals', { eventName: 'REDACTION_ORIGINALS_UNREADABLE', err })
    return []
  }
}

// ---- chain files ----

export async function loadChainFiles(Models, screenDoc) {
  const { chain, base } = await loadChain(Models, screenDoc)
  const files = [{
    screenId: String(base._id),
    path: base.snapshotPath,
    events: await readEventsJson(base.snapshotPath),
    screen: base,
  }]
  for (const screen of chain) {
    if (screen.recordingRole !== 'delta' || !screen.eventsPath) {
      continue
    }
    files.push({
      screenId: String(screen._id),
      path: screen.eventsPath,
      events: await readEventsJson(screen.eventsPath),
      screen,
    })
  }
  return { chainId: String(base._id), base, files }
}

// Write to a temp file and rename, so a crash never leaves half a recording on disk
async function writeEventsAtomic(filePath, events) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, stringifyRrwebEvents(events), { encoding: 'utf-8' })
  await fsp.rename(tmp, filePath)
}

export async function writeDirtyFiles(Models, files, dirty) {
  for (const index of dirty) {
    const file = files[index]
    if (!file || !file.path) {
      continue
    }
    await writeEventsAtomic(file.path, file.events)
    if (file.screen && file.screen.recordingRole === 'delta' && file.screen.eventCount !== file.events.length) {
      await Models.Screen.updateOne({ _id: file.screen._id }, { eventCount: file.events.length })
    }
  }
}

function slotKeys(entries) {
  return (entries || []).filter((e) => !e.t).map((e) => e.k)
}

// ---- public API ----

/**
 * Blur / hide (or un-blur / un-hide) one element of an rrweb recording for real.
 * blurred / hidden: true, false, or undefined (= keep the current value).
 * Returns { status: 'redacted' | 'updated' | 'restored' | 'cleared', blurred, hidden, stats? }.
 */
export async function setElementRedaction({ Models, screenDoc, elementNodeId, blurred, hidden, userId, legacyHidden = false }) {
  const chainId = chainIdOf(screenDoc)
  const elementId = Number(elementNodeId)
  if (!chainId || !Number.isFinite(elementId)) {
    httpError(ResponseCodes['400_BAD_REQUEST'], 'Blur works on HTML (DOM) screens only')
  }

  return withChainLock(chainId, async () => {
    const { files } = await loadChainFiles(Models, screenDoc)
    const existing = await Models.ScreenRedaction.findOne({ chainId, elementNodeId: elementId }).select('+originals')
    const flags = {
      blurred: blurred != null ? !!blurred : !!(existing && existing.blurred),
      hidden: hidden != null ? !!hidden : !!(existing && existing.hidden),
    }
    const wantRedacted = flags.blurred || flags.hidden

    // Legacy CSS-only blur from before real redaction: just clear the style
    if (!existing && !wantRedacted) {
      const result = updateFlagsChain(files, elementId, { flags })
      if (!result.found) {
        httpError(ResponseCodes['404_NOT_FOUND'], 'Element not found in this recording')
      }
      await writeDirtyFiles(Models, files, result.dirty)
      return { status: 'cleared', ...flags }
    }

    // Still redacted, only blur <-> hide changed: content stays replaced
    if (existing && wantRedacted) {
      const result = updateFlagsChain(files, elementId, { flags, entries: unpackOriginals(existing.originals) })
      await writeDirtyFiles(Models, files, result.dirty)
      existing.blurred = flags.blurred
      existing.hidden = flags.hidden
      await existing.save()
      return { status: 'updated', ...flags }
    }

    const others = await Models.ScreenRedaction
      .find({ chainId, elementNodeId: { $ne: elementId } })
      .select('+originals')

    if (!existing) {
      // Slots another active blur already replaced stay owned by it
      const ownedKeys = new Set()
      others.forEach((doc) => slotKeys(unpackOriginals(doc.originals)).forEach((k) => ownedKeys.add(k)))

      const imageMap = await makeBlurredImageMap(collectImageSources(files, elementId, ownedKeys))
      const result = redactChain(files, elementId, { flags, imageMap, ownedKeys, legacyHidden })
      if (!result.found) {
        httpError(ResponseCodes['404_NOT_FOUND'], 'Element not found in this recording')
      }
      const { buffer, truncated } = packOriginals(result.entries)
      // Store the originals first: if writing the files fails nothing is lost
      const doc = await Models.ScreenRedaction.create({
        workspaceId: screenDoc.workspaceId,
        storyId: screenDoc.storyId,
        chainId,
        elementNodeId: elementId,
        screenId: screenDoc._id,
        blurred: flags.blurred,
        hidden: flags.hidden,
        originals: buffer,
        entryCount: result.entries.length,
        truncated,
        stats: result.stats,
        createdBy: userId || undefined,
      })
      try {
        await writeDirtyFiles(Models, files, result.dirty)
      } catch (err) {
        await Models.ScreenRedaction.deleteOne({ _id: doc._id })
        throw err
      }
      return { status: 'redacted', ...flags, stats: result.stats }
    }

    // Un-blur: put the originals back, except where another blur still covers them
    const covering = others.map((doc) => ({ doc, scope: computeScope(files, doc.elementNodeId) }))
    const coveredBy = (nodeId) => {
      const hit = covering.find((c) => c.scope.has(nodeId))
      return hit ? String(hit.doc._id) : null
    }
    const result = restoreChain(files, elementId, { entries: unpackOriginals(existing.originals), coveredBy })

    const handOver = new Map()
    result.transferred.forEach(({ owner, entry }) => {
      if (!handOver.has(owner)) {
        handOver.set(owner, [])
      }
      handOver.get(owner).push(entry)
    })
    for (const [ownerId, entries] of handOver) {
      const owner = covering.find((c) => String(c.doc._id) === ownerId).doc
      const current = unpackOriginals(owner.originals)
      const have = new Set(current.map((e) => e.k))
      const merged = current.concat(entries.filter((e) => !have.has(e.k)))
      const packed = packOriginals(merged)
      owner.originals = packed.buffer
      owner.entryCount = merged.length
      owner.truncated = owner.truncated || packed.truncated
      await owner.save()
    }

    await writeDirtyFiles(Models, files, result.dirty)
    await Models.ScreenRedaction.deleteOne({ _id: existing._id })
    return { status: 'restored', blurred: false, hidden: false, restored: result.restored }
  })
}

/**
 * True when any of the rrweb nodes sits inside a blurred / hidden element.
 * Reads the marker from the recording itself, so it is right even after undo.
 */
export async function nodesAreRedacted({ Models, screenDoc, nodeIds }) {
  const ids = (nodeIds || []).map(Number).filter(Number.isFinite)
  if (!ids.length || !screenDoc || !screenDoc.recordingRole) {
    return false
  }
  const { files } = await loadChainFiles(Models, screenDoc)
  for (const rootId of findRedactedElementIds(files)) {
    const scope = computeScope(files, rootId)
    if (ids.some((id) => scope.has(id))) {
      return true
    }
  }
  return false
}

/**
 * Replace an exact value everywhere it is readable in every rrweb recording of a story.
 * Returns the number of replacements.
 */
export async function replaceValueInStory({ Models, storyId, workspaceId, find, replacement }) {
  if (!find) {
    return 0
  }
  const bases = await Models.Screen.find({ storyId, workspaceId, recordingRole: 'base' }).lean()
  let total = 0
  for (const base of bases) {
    total += await withChainLock(String(base._id), async () => {
      const { files } = await loadChainFiles(Models, base)
      const result = replaceInChain(files, find, replacement)
      await writeDirtyFiles(Models, files, result.dirty)
      return result.replaced
    })
  }
  return total
}

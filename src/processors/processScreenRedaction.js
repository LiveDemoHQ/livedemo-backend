import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import childProcess from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import axios from 'axios'
import Mux from '@mux/mux-node'
import ENV from '../envServer.js'
import ScreenTypes from '../constants/ScreenTypes.js'
import flixHelpers from '../helpers/flixHelpers.js'
import {
  loadImageBuffer,
  bakeImageRegions,
  uploadRedactedScreenImage,
  s3KeyFromUrl,
  setS3ObjectAcl,
  regionToPixels,
} from '../helpers/redaction/imageRedaction.js'
import logger from '../helpers/logger.js'

// monq job: processScreenRedaction { screenId }
// Burns the "Blur area" boxes of a screenshot / video screen into a new image or
// Mux asset and swaps it in. The original moves to ScreenMediaOriginal (private)
// and, unless a copy of the demo still shows it, stops being publicly reachable.
export const SCREEN_REDACTION_QUEUE = 'screenRedaction'
export const SCREEN_REDACTION_JOB = 'processScreenRedaction'

let muxClient = null
function mux() {
  if (!muxClient) {
    muxClient = new Mux({ tokenId: ENV.MUX_TOKEN_ID, tokenSecret: ENV.MUX_TOKEN_SECRET })
  }
  return muxClient
}

async function swapStoryThumbnail(Models, storyId, oldUrls, newUrl) {
  const urls = oldUrls.filter(Boolean)
  if (!urls.length) {
    return
  }
  await Models.Story.updateOne({ _id: storyId, thumbnailImageUrl: { $in: urls } }, { $set: { thumbnailImageUrl: newUrl } })
}

// Popup preview images copy the screenshot URL (importStoryDemo); point them at the new one
function replaceStringsDeep(value, from, to) {
  if (typeof value === 'string') {
    return from.includes(value) ? to : value
  }
  if (Array.isArray(value)) {
    return value.map((v) => replaceStringsDeep(v, from, to))
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && !value._bsontype) {
    const out = {}
    Object.keys(value).forEach((k) => {
      out[k] = replaceStringsDeep(value[k], from, to)
    })
    return out
  }
  return value
}

async function swapStepImages(Model, screen, oldUrls, newUrl) {
  const from = oldUrls.filter(Boolean)
  if (!from.length || !Array.isArray(screen.steps) || !screen.steps.length) {
    return
  }
  const before = JSON.stringify(screen.steps)
  if (!from.some((u) => before.includes(u))) {
    return
  }
  const doc = await Model.findById(screen._id)
  if (!doc) {
    return
  }
  doc.steps = replaceStringsDeep(doc.toObject().steps, from, newUrl)
  doc.markModified('steps')
  await doc.save()
}

async function setStatus(Model, ids, status, error = '') {
  await Model.updateMany({ _id: { $in: ids } }, { $set: { redactionStatus: status, redactionError: error, redactionUpdatedAt: new Date() } })
}

// ---------------- screenshots ----------------

async function hideOriginalImage(Models, original, screen) {
  const key = s3KeyFromUrl(original.imageUrl)
  const otherScreens = await Models.Screen.countDocuments({ imageUrl: original.imageUrl, _id: { $ne: screen._id } })
  const otherStories = await Models.Story.countDocuments({ thumbnailImageUrl: original.imageUrl, _id: { $ne: screen.storyId } })
  original.sharedWithOtherScreens = otherScreens + otherStories > 0
  if (key && !original.sharedWithOtherScreens && !original.privatized) {
    await setS3ObjectAcl(key, 'private')
    original.privatized = true
  }
  await original.save()
}

async function processScreenshot(Models, screen) {
  const Model = Models.Screen_Screenshot
  const regions = screen.redactionRegions || []
  let original = await Models.ScreenMediaOriginal.findOne({ screenId: screen._id })

  if (!regions.length) {
    if (original) {
      if (original.privatized) {
        const key = s3KeyFromUrl(original.imageUrl)
        if (key) {
          await setS3ObjectAcl(key, 'public-read')
        }
      }
      await Model.updateOne({ _id: screen._id }, { $set: { imageUrl: original.imageUrl } })
      await swapStoryThumbnail(Models, screen.storyId, [screen.imageUrl], original.imageUrl)
      await swapStepImages(Model, screen, [screen.imageUrl], original.imageUrl)
      await original.deleteOne()
    }
    await setStatus(Model, [screen._id], '')
    return
  }

  if (!original) {
    original = await Models.ScreenMediaOriginal.create({
      workspaceId: screen.workspaceId,
      storyId: screen.storyId,
      screenId: screen._id,
      kind: 'image',
      imageUrl: screen.imageUrl,
    })
  }
  const input = await loadImageBuffer(original.imageUrl)
  if (!input) {
    throw new Error('Could not read the original screenshot')
  }
  const baked = await bakeImageRegions(input, regions)
  const url = await uploadRedactedScreenImage(baked.buffer, baked.contentType, baked.extension)

  await Model.updateOne({ _id: screen._id }, { $set: { imageUrl: url } })
  await swapStoryThumbnail(Models, screen.storyId, [screen.imageUrl, original.imageUrl], url)
  await swapStepImages(Model, screen, [screen.imageUrl, original.imageUrl], url)
  await hideOriginalImage(Models, original, screen)
  await setStatus(Model, [screen._id], 'ready')
}

// ---------------- videos ----------------

function publicPlaybackId(asset) {
  const ids = (asset && asset.playback_ids) || []
  const pub = ids.find((p) => p && p.policy === 'public') || null
  return pub ? pub.id : null
}

async function downloadTo(url, dest) {
  const res = await axios.get(url, { responseType: 'stream', timeout: 120000 })
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest)
    res.data.pipe(out)
    out.on('finish', resolve)
    out.on('error', reject)
    res.data.on('error', reject)
  })
}

// MP4 of the original. A private original gets a short-lived public playback id.
async function downloadOriginalVideo(asset, dest) {
  let playbackId = publicPlaybackId(asset)
  let tempId = null
  if (!playbackId) {
    const created = await mux().video.assets.createPlaybackId(asset.id, { policy: 'public' })
    playbackId = created.id
    tempId = created.id
  }
  let lastError = null
  try {
    for (const name of ['high.mp4', 'capped-1080p.mp4', 'medium.mp4', 'low.mp4']) {
      try {
        await downloadTo(`https://stream.mux.com/${playbackId}/${name}`, dest)
        return
      } catch (err) {
        lastError = err
      }
    }
  } finally {
    if (tempId) {
      await mux().video.assets.deletePlaybackId(asset.id, tempId).catch(() => {})
    }
  }
  throw new Error(`No downloadable MP4 for this video (${lastError && lastError.message})`)
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(ffmpegPath, args)
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-20000)
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stderr }))
  })
}

async function probeDimensions(file) {
  const { stderr } = await runFfmpeg(['-hide_banner', '-i', file])
  const match = stderr.match(/Video:.*?(\d{2,5})x(\d{2,5})/)
  if (!match) {
    throw new Error('Could not read the video size')
  }
  return { width: Number(match[1]), height: Number(match[2]) }
}

function even(n, min = 2) {
  return Math.max(min, n - (n % 2))
}

// One filter chain: each box is cropped, blurred / pixelated and overlaid back
// only between its start and end time; solid boxes are drawn directly.
export function buildRegionFilter(regions, width, height) {
  const parts = []
  let last = '0:v'
  regions.forEach((region, i) => {
    const px = regionToPixels(region, width, height)
    const left = Math.min(even(px.left, 0), width - 2)
    const top = Math.min(even(px.top, 0), height - 2)
    const w = Math.min(even(px.width), width - left - ((width - left) % 2))
    const h = Math.min(even(px.height), height - top - ((height - top) % 2))
    const from = Math.max(0, Number(region.fromS) || 0)
    const to = Number.isFinite(Number(region.toS)) && Number(region.toS) > from ? Number(region.toS) : 1e9
    const enable = `between(t\\,${from.toFixed(3)}\\,${to.toFixed(3)})`
    const out = `v${i}`
    if (region.style === 'solid') {
      const color = /^#[0-9a-f]{6}$/i.test(region.color || '') ? `0x${region.color.slice(1)}` : '0x1f2329'
      parts.push(`[${last}]drawbox=x=${left}:y=${top}:w=${w}:h=${h}:color=${color}@1:t=fill:enable='${enable}'[${out}]`)
    } else {
      parts.push(`[${last}]split=2[b${i}][c${i}]`)
      if (region.style === 'pixelate') {
        const block = Math.max(8, Math.round(Math.min(w, h) / 6))
        parts.push(`[c${i}]crop=${w}:${h}:${left}:${top},scale=${Math.max(1, Math.round(w / block))}:${Math.max(1, Math.round(h / block))},scale=${w}:${h}:flags=neighbor[p${i}]`)
      } else {
        const sigma = Math.max(3, Math.round(Math.min(w, h) / 8))
        parts.push(`[c${i}]crop=${w}:${h}:${left}:${top},scale=${Math.max(2, Math.round(w / 14))}:${Math.max(2, Math.round(h / 14))},scale=${w}:${h}:flags=bicubic,gblur=sigma=${sigma}[p${i}]`)
      }
      parts.push(`[b${i}][p${i}]overlay=${left}:${top}:enable='${enable}'[${out}]`)
    }
    last = out
  })
  return { filter: parts.join(';'), output: `[${last}]` }
}

function assetDurationS(asset) {
  return Number(asset && asset.duration) || 0
}

async function hideOriginalVideo(Models, originalAsset, groupIds, originals) {
  const otherScreens = await Models.Screen.countDocuments({ 'asset.id': originalAsset.id, _id: { $nin: groupIds } })
  const shared = otherScreens > 0
  let asset = originalAsset
  let privatized = originals.some((o) => o.privatized)
  if (!shared && !privatized) {
    for (const p of (originalAsset.playback_ids || []).filter((x) => x && x.policy === 'public')) {
      await mux().video.assets.deletePlaybackId(originalAsset.id, p.id)
    }
    asset = { ...originalAsset, playback_ids: (originalAsset.playback_ids || []).filter((x) => x && x.policy !== 'public') }
    privatized = true
  }
  await Models.ScreenMediaOriginal.updateMany(
    { screenId: { $in: groupIds } },
    { $set: { asset, privatized, sharedWithOtherScreens: shared } },
  )
}

async function processVideo(Models, screen) {
  const Model = Models.Screen_Video
  const storyVideos = await Model.find({ storyId: screen.storyId }).lean()
  const storedOriginals = await Models.ScreenMediaOriginal.find({ storyId: screen.storyId, kind: 'video' }).lean()
  const originalAssetOf = (s) => {
    const o = storedOriginals.find((x) => String(x.screenId) === String(s._id))
    return (o && o.asset) || s.asset
  }
  const originalAsset = originalAssetOf(screen)
  if (!originalAsset || !originalAsset.id) {
    throw new Error('This video has no Mux asset')
  }
  // Every screen of this demo cut from the same recording gets the same new asset
  const group = storyVideos.filter((s) => {
    const a = originalAssetOf(s)
    return a && a.id === originalAsset.id
  })
  const groupIds = group.map((s) => s._id)
  const duration = assetDurationS(originalAsset)
  const regions = group.flatMap((s) => (s.redactionRegions || []).map((r) => ({
    ...r,
    fromS: Number.isFinite(Number(r.fromS)) ? Number(r.fromS) : (Number(s.startTime) || 0),
    toS: Number.isFinite(Number(r.toS)) ? Number(r.toS) : (Number(s.endTime) || duration || 1e9),
  })))
  const redactedIds = [...new Set(group.map((s) => s.asset && s.asset.id).filter((id) => id && id !== originalAsset.id))]

  if (!regions.length) {
    const originals = storedOriginals.filter((o) => groupIds.some((id) => String(id) === String(o.screenId)))
    let asset = originalAsset
    if (originals.some((o) => o.privatized) && !publicPlaybackId(originalAsset)) {
      const created = await mux().video.assets.createPlaybackId(originalAsset.id, { policy: 'public' })
      asset = { ...originalAsset, playback_ids: [...(originalAsset.playback_ids || []), { id: created.id, policy: 'public' }] }
    }
    await Model.updateMany({ _id: { $in: groupIds } }, { $set: { asset } })
    await Models.ScreenMediaOriginal.deleteMany({ screenId: { $in: groupIds } })
    await setStatus(Model, groupIds, '')
    for (const id of redactedIds) {
      await mux().video.assets.delete(id).catch(() => {})
    }
    return
  }

  for (const s of group) {
    if (!storedOriginals.some((o) => String(o.screenId) === String(s._id))) {
      await Models.ScreenMediaOriginal.create({
        workspaceId: s.workspaceId,
        storyId: s.storyId,
        screenId: s._id,
        kind: 'video',
        asset: originalAsset,
      })
    }
  }
  await setStatus(Model, groupIds, 'processing')

  const tmpDir = await fsp.mkdtemp(path.join(ENV.TMP_FOLDER || os.tmpdir(), 'ld-redact-'))
  try {
    const input = path.join(tmpDir, 'original.mp4')
    const output = path.join(tmpDir, 'redacted.mp4')
    await downloadOriginalVideo(originalAsset, input)
    const { width, height } = await probeDimensions(input)
    const { filter, output: outLabel } = buildRegionFilter(regions, width, height)
    const { code, stderr } = await runFfmpeg([
      '-y', '-hide_banner', '-i', input,
      '-filter_complex', filter,
      '-map', outLabel, '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy', '-movflags', '+faststart',
      output,
    ])
    if (code !== 0) {
      throw new Error(`ffmpeg failed (${code}): ${stderr.split('\n').slice(-4).join(' ')}`)
    }
    const asset = await flixHelpers.uploadMuxVideo(await fsp.readFile(output))
    if (!asset || !asset.id) {
      throw new Error('Mux upload failed')
    }
    await Model.updateMany({ _id: { $in: groupIds } }, { $set: { asset } })
    await hideOriginalVideo(Models, originalAsset, groupIds, storedOriginals.filter((o) => groupIds.some((id) => String(id) === String(o.screenId))))
    await setStatus(Model, groupIds, 'ready')
    for (const id of redactedIds) {
      if (id !== asset.id) {
        await mux().video.assets.delete(id).catch(() => {})
      }
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function run(Models, screenId) {
  const screen = await Models.Screen.findById(screenId).lean()
  if (!screen) {
    return
  }
  const isVideo = screen.type === ScreenTypes.SCREEN_VIDEO
  const Model = isVideo ? Models.Screen_Video : Models.Screen_Screenshot
  try {
    if (isVideo) {
      await processVideo(Models, screen)
    } else if (screen.type === ScreenTypes.SCREEN_SCREENSHOT) {
      await processScreenshot(Models, screen)
    }
  } catch (err) {
    logger.error('processScreenRedaction failed', { eventName: 'PROCESS_SCREEN_REDACTION_FAILED', err })
    const message = (err && err.message) || 'Blur failed'
    if (isVideo) {
      // The whole group was marked processing
      await Model.updateMany(
        { storyId: screen.storyId, redactionStatus: 'processing' },
        { $set: { redactionStatus: 'failed', redactionError: message, redactionUpdatedAt: new Date() } },
      )
    } else {
      await setStatus(Model, [screen._id], 'failed', message)
    }
  }
}

function processScreenRedaction(sharedConfig, params, callback) {
  // Failures are recorded on the screen; a monq retry would bake twice
  return run(sharedConfig.Models, params.screenId)
    .then(() => callback(null, { screenId: params.screenId }))
    .catch((err) => {
      logger.error('processScreenRedaction error', { eventName: 'PROCESS_SCREEN_REDACTION_ERROR', err })
      callback(null, { screenId: params.screenId })
    })
}

export default {
  queueNames: [SCREEN_REDACTION_QUEUE],
  jobNames: [SCREEN_REDACTION_JOB],
  handler: processScreenRedaction,
}

import sharp from 'sharp'
import axios from 'axios'
import short from 'short-uuid'
import { S3Client, GetObjectCommand, PutObjectAclCommand } from '@aws-sdk/client-s3'
import helpers from '../livedemoHelpers.js'
import ENV from '../../envServer.js'
import logger from '../logger.js'

const BUCKET = 'livedemo-cdn'
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const FETCH_TIMEOUT_MS = 10000

let s3Client = null
function s3() {
  if (!s3Client) {
    s3Client = new S3Client({
      region: 'us-east-1',
      credentials: {
        accessKeyId: ENV.AWS_ACCESS_KEY_ID,
        secretAccessKey: ENV.AWS_SECRET_ACCESS_KEY,
      },
    })
  }
  return s3Client
}

// Same URL rules as postScreenEditText's upload helper
export function uploadedUrl(uploadResult, key) {
  if (uploadResult && uploadResult.Location) {
    return uploadResult.Location
  }
  const cdn = String(ENV.LIVEDEMO_CDN_URL || '').replace(/\/$/, '')
  if (cdn) {
    return `${cdn}/${key}`
  }
  return `https://${BUCKET}.s3.amazonaws.com/${key}`
}

// Key of an object in our CDN bucket, or null for any other URL
export function s3KeyFromUrl(url) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return null
  }
  let parsed
  try {
    parsed = new URL(url)
  } catch (e) {
    return null
  }
  const path = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  const host = parsed.hostname.toLowerCase()
  if (host === `${BUCKET}.s3.amazonaws.com` || /^livedemo-cdn\.s3[.-][a-z0-9-]*\.?amazonaws\.com$/.test(host)) {
    return path || null
  }
  if (/^s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/.test(host) && path.startsWith(`${BUCKET}/`)) {
    return path.slice(BUCKET.length + 1) || null
  }
  const cdn = String(ENV.LIVEDEMO_CDN_URL || '').replace(/\/$/, '')
  if (cdn && url.startsWith(`${cdn}/`)) {
    return decodeURIComponent(url.slice(cdn.length + 1).split(/[?#]/)[0]) || null
  }
  return null
}

export async function getS3Object(key) {
  const res = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))
  const bytes = await res.Body.transformToByteArray()
  return Buffer.from(bytes)
}

// 'private' hides an original from public URLs, 'public-read' brings it back on restore
export async function setS3ObjectAcl(key, acl) {
  await s3().send(new PutObjectAclCommand({ Bucket: BUCKET, Key: key, ACL: acl }))
}

export async function loadImageBuffer(src) {
  if (!src || typeof src !== 'string') {
    return null
  }
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',')
    if (comma === -1) {
      return null
    }
    const head = src.slice(5, comma)
    const body = src.slice(comma + 1)
    return /;base64/i.test(head) ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8')
  }
  const key = s3KeyFromUrl(src)
  if (key) {
    // Works even after the original was made private
    return getS3Object(key)
  }
  if (!/^https?:\/\//i.test(src)) {
    return null
  }
  const res = await axios.get(src, {
    responseType: 'arraybuffer',
    timeout: FETCH_TIMEOUT_MS,
    maxContentLength: MAX_IMAGE_BYTES,
    maxBodyLength: MAX_IMAGE_BYTES,
    validateStatus: (status) => status >= 200 && status < 300,
  })
  return Buffer.from(res.data)
}

// Shrink to ~16px on the long side, then scale back with a blur. The result keeps
// the image's colours and shape but nothing in it can be read or recovered.
async function heavyBlur(buffer, maxWidth = 640) {
  const meta = await sharp(buffer, { failOn: 'none', animated: false }).metadata()
  const width = meta.width || 0
  const height = meta.height || 0
  if (!width || !height) {
    return null
  }
  const long = Math.max(width, height)
  const smallW = Math.max(1, Math.round((16 * width) / long))
  const smallH = Math.max(1, Math.round((16 * height) / long))
  const small = await sharp(buffer, { failOn: 'none', animated: false })
    .resize(smallW, smallH, { fit: 'fill' })
    .png()
    .toBuffer()
  const outW = Math.min(width, maxWidth)
  const outH = Math.max(1, Math.round((height * outW) / width))
  return sharp(small)
    .resize(outW, outH, { fit: 'fill', kernel: 'cubic' })
    .blur(Math.max(2, Math.min(outW, outH) / 16))
    .png()
    .toBuffer()
}

/**
 * Upload a blurred copy of an image (URL or data URL) and return its public URL,
 * or null when the image can't be read (the caller then uses a placeholder).
 */
export async function makeBlurredImageCopy(src) {
  try {
    const buffer = await loadImageBuffer(src)
    if (!buffer || !buffer.length) {
      return null
    }
    const blurred = await heavyBlur(buffer)
    if (!blurred) {
      return null
    }
    const imageName = `redacted-${short.uuid()}.png`
    const uploadResult = await helpers.uploadBufferImage(blurred, 'image/png', imageName)
    return uploadedUrl(uploadResult, `story-images/${imageName}`)
  } catch (err) {
    logger.info('blurred image copy failed, using placeholder', { eventName: 'REDACTION_IMAGE_COPY_FAILED', err: err && err.message })
    return null
  }
}

export async function makeBlurredImageMap(sources, concurrency = 4) {
  const map = new Map()
  const queue = [...new Set(sources)].filter(Boolean)
  const worker = async () => {
    while (queue.length) {
      const src = queue.shift()
      const copy = await makeBlurredImageCopy(src)
      if (copy) {
        map.set(src, copy)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
  return map
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n))
}

// Region in fractions of the image (0..1) to whole pixels inside the image
export function regionToPixels(region, width, height) {
  const left = clamp(Math.floor(region.x * width), 0, width - 1)
  const top = clamp(Math.floor(region.y * height), 0, height - 1)
  const right = clamp(Math.ceil((region.x + region.w) * width), left + 1, width)
  const bottom = clamp(Math.ceil((region.y + region.h) * height), top + 1, height)
  return { left, top, width: right - left, height: bottom - top }
}

/**
 * Burn redaction boxes into a screenshot. regions: [{ x, y, w, h, style, color }]
 * in fractions. Returns { buffer, contentType, extension }.
 */
export async function bakeImageRegions(input, regions) {
  const meta = await sharp(input, { failOn: 'none' }).metadata()
  const width = meta.width || 0
  const height = meta.height || 0
  if (!width || !height) {
    throw new Error('Unreadable screenshot')
  }
  const composites = []
  for (const region of regions) {
    const px = regionToPixels(region, width, height)
    let tile
    if (region.style === 'solid') {
      tile = await sharp({
        create: { width: px.width, height: px.height, channels: 4, background: region.color || '#1f2329' },
      }).png().toBuffer()
    } else {
      const crop = await sharp(input, { failOn: 'none' }).extract(px).png().toBuffer()
      if (region.style === 'pixelate') {
        const block = Math.max(8, Math.round(Math.min(px.width, px.height) / 6))
        const small = await sharp(crop)
          .resize(Math.max(1, Math.round(px.width / block)), Math.max(1, Math.round(px.height / block)), { fit: 'fill' })
          .png()
          .toBuffer()
        tile = await sharp(small).resize(px.width, px.height, { fit: 'fill', kernel: 'nearest' }).png().toBuffer()
      } else {
        const small = await sharp(crop)
          .resize(Math.max(1, Math.round(px.width / 14)), Math.max(1, Math.round(px.height / 14)), { fit: 'fill' })
          .png()
          .toBuffer()
        tile = await sharp(small)
          .resize(px.width, px.height, { fit: 'fill', kernel: 'cubic' })
          .blur(Math.max(3, Math.min(px.width, px.height) / 8))
          .png()
          .toBuffer()
      }
    }
    composites.push({ input: tile, left: px.left, top: px.top })
  }
  const isJpeg = meta.format === 'jpeg'
  const pipeline = sharp(input, { failOn: 'none' }).composite(composites)
  const buffer = isJpeg ? await pipeline.jpeg({ quality: 92 }).toBuffer() : await pipeline.png().toBuffer()
  return {
    buffer,
    contentType: isJpeg ? 'image/jpeg' : 'image/png',
    extension: isJpeg ? 'jpg' : 'png',
  }
}

export async function uploadRedactedScreenImage(buffer, contentType, extension) {
  const imageName = `redacted-${short.uuid()}.${extension}`
  const uploadResult = await helpers.uploadScreenImage(buffer, contentType, imageName)
  return uploadedUrl(uploadResult, `screen-images/${imageName}`)
}

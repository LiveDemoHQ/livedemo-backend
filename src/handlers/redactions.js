import fs from 'fs'
import helpers from '../helpers/livedemoHelpers.js'
import aiHelpers from '../helpers/aiHelpers.js'
import enqueueJob from '../helpers/enqueueJob.js'
import ENV from '../envServer.js'
import ResponseCodes from '../constants/ResponseCodes.js'
import ScreenTypes from '../constants/ScreenTypes.js'
import { sendJson, sendError, httpError, CORS_HEADERS } from '../helpers/agent/http.js'
import { loadChainFiles, setElementRedaction, replaceValueInStory } from '../helpers/redaction/redactionService.js'
import { collectTexts } from '../helpers/redaction/rrwebRedaction.js'
import { detectPii, fakeValueFor, PII_TYPES } from '../helpers/redaction/piiDetectors.js'
import { loadImageBuffer } from '../helpers/redaction/imageRedaction.js'
import {
  normalizePrivacyRules,
  extensionPayload,
  customRegexProblem,
  selectorProblem,
} from '../helpers/redaction/privacyRules.js'
import {
  screenRegionsValidator,
  piiScanValidator,
  redactionsBulkValidator,
  privacyRulesValidator,
} from '../helpers/validators/redaction/redactionValidators.js'
import logger from '../helpers/logger.js'

const SCREEN_REDACTION_QUEUE = 'screenRedaction'
const SCREEN_REDACTION_JOB = 'processScreenRedaction'

async function authorize(req) {
  const { Models } = req.mongo
  const { authUser } = await helpers.authReq(req, Models)
  helpers.validateUserHasAccessToWorkspace(authUser, req.params.workspaceId)
  return authUser
}

async function loadStory(Models, workspaceId, storyId) {
  const story = await Models.Story.findOne({ _id: storyId, workspaceId, deletedAt: null }).select('_id screens windowMeasures').lean()
  if (!story) {
    httpError(ResponseCodes['404_NOT_FOUND'], 'Demo not found')
  }
  return story
}

async function loadScreen(Models, { workspaceId, storyId, screenId }) {
  const screen = await Models.Screen.findOne({ _id: screenId, storyId, workspaceId }).lean()
  if (!screen) {
    httpError(ResponseCodes['404_NOT_FOUND'], 'Screen not found')
  }
  return screen
}

function publicPlaybackId(asset) {
  const ids = (asset && asset.playback_ids) || []
  const pub = ids.find((p) => p && p.policy === 'public')
  return pub ? pub.id : null
}

// ---------------- "Blur area" on screenshot / video screens ----------------

function regionPayload(screen) {
  return {
    screenId: String(screen._id),
    type: screen.type,
    regions: screen.redactionRegions || [],
    status: screen.redactionStatus || '',
    error: screen.redactionError || '',
    updatedAt: screen.redactionUpdatedAt || null,
    imageUrl: screen.imageUrl || '',
    playbackId: publicPlaybackId(screen.asset),
    duration: Number(screen.asset && screen.asset.duration) || 0,
    startTime: Number(screen.startTime) || 0,
    endTime: Number(screen.endTime) || 0,
  }
}

function mediaModel(Models, screen) {
  if (screen.type === ScreenTypes.SCREEN_SCREENSHOT) {
    return Models.Screen_Screenshot
  }
  if (screen.type === ScreenTypes.SCREEN_VIDEO) {
    return Models.Screen_Video
  }
  httpError(ResponseCodes['400_BAD_REQUEST'], 'Blur area works on screenshot and video screens. Use Edit > Blur on HTML screens.')
  return null
}

export async function getScreenRegions(req, res) {
  try {
    await authorize(req)
    const screen = await loadScreen(req.mongo.Models, req.params)
    mediaModel(req.mongo.Models, screen)
    sendJson(res, regionPayload(screen))
  } catch (err) {
    sendError(res, err)
  }
}

function clampRegion(region, screen) {
  const x = Math.min(Math.max(region.x, 0), 0.998)
  const y = Math.min(Math.max(region.y, 0), 0.998)
  const out = {
    id: region.id || `r${Math.random().toString(36).slice(2, 9)}`,
    x,
    y,
    w: Math.min(region.w, 1 - x),
    h: Math.min(region.h, 1 - y),
    style: region.style || 'blur',
    color: region.color || '',
  }
  if (screen.type === ScreenTypes.SCREEN_VIDEO) {
    const start = Number(screen.startTime) || 0
    const end = Number(screen.endTime) || Number(screen.asset && screen.asset.duration) || 0
    const from = Number.isFinite(region.fromS) && region.fromS != null ? region.fromS : start
    const to = Number.isFinite(region.toS) && region.toS != null ? region.toS : end
    out.fromS = Math.max(start, Math.min(from, end || from))
    out.toS = end ? Math.min(Math.max(to, out.fromS), end) : Math.max(to, out.fromS)
  }
  return out
}

export async function postScreenRegions(req, res) {
  try {
    await authorize(req)
    const { Models } = req.mongo
    const body = helpers.validateBody(req.body, screenRegionsValidator).value
    const screen = await loadScreen(Models, req.params)
    const Model = mediaModel(Models, screen)
    if (screen.type === ScreenTypes.SCREEN_VIDEO && !(screen.asset && screen.asset.id)) {
      httpError(ResponseCodes['400_BAD_REQUEST'], 'This video is still processing. Try again in a minute.')
    }
    const regions = body.regions.map((r) => clampRegion(r, screen))
    await Model.updateOne({ _id: screen._id }, {
      $set: {
        redactionRegions: regions,
        redactionStatus: 'processing',
        redactionError: '',
        redactionUpdatedAt: new Date(),
      },
    })
    await enqueueJob(SCREEN_REDACTION_QUEUE, SCREEN_REDACTION_JOB, { screenId: String(screen._id) })
    sendJson(res, regionPayload({ ...screen, redactionRegions: regions, redactionStatus: 'processing', redactionError: '' }))
  } catch (err) {
    sendError(res, err)
  }
}

// ---------------- sensitive-data scan ----------------

function snippet(text, value) {
  const at = text.indexOf(value)
  if (at === -1) {
    return text.slice(0, 120)
  }
  const start = Math.max(0, at - 40)
  const end = Math.min(text.length, at + value.length + 40)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

function addFinding(findings, hit, text) {
  const key = `${hit.type}:${hit.value}`
  let finding = findings.get(key)
  if (!finding) {
    finding = {
      id: key,
      type: hit.type,
      label: PII_TYPES[hit.type] || hit.type,
      value: hit.value,
      context: snippet(text.value, hit.value),
      count: 0,
      occurrences: [],
      screens: new Set(),
      seen: new Set(),
    }
    findings.set(key, finding)
  }
  finding.count++
  finding.screens.add(String(text.screenId))
  const occKey = `${text.chainId}:${text.elementId}`
  if (text.elementId != null && !finding.seen.has(occKey) && finding.occurrences.length < 300) {
    finding.seen.add(occKey)
    finding.occurrences.push({
      chainId: text.chainId,
      elementId: text.elementId,
      screenId: String(text.screenId),
      // Text sitting directly in <body> can only be replaced, not blurred
      blurrable: !['body', 'html', 'head'].includes(text.elementTag || ''),
    })
  }
}

const AI_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          type: { type: 'string', enum: ['person', 'company', 'address'] },
        },
        required: ['value', 'type'],
      },
    },
  },
  required: ['items'],
}

async function addAiFindings(findings, texts) {
  const unique = []
  let chars = 0
  for (const value of new Set(texts.map((t) => t.value.trim()))) {
    if (value.length < 3 || value.length > 300) {
      continue
    }
    if (chars + value.length > 40000 || unique.length >= 600) {
      break
    }
    unique.push(value)
    chars += value.length
  }
  if (!unique.length) {
    return
  }
  const prompt = 'You review text captured from a software product\'s screens for a sales demo. '
    + 'List every real person\'s name, every company or organization that looks like a real customer or business, '
    + 'and every postal address in the snippets below. Ignore product names, UI labels, menu items, button text, '
    + 'column headers, placeholder text and generic words. Return each value exactly as it appears (an exact substring).\n\n'
    + `Snippets, one per line:\n${unique.map((v) => v.replace(/\s+/g, ' ')).join('\n')}`
  const result = await aiHelpers.generateJson(prompt, AI_SCHEMA)
  for (const item of ((result && result.items) || []).slice(0, 200)) {
    const value = String((item && item.value) || '').trim()
    if (value.length < 2 || value.length > 120) {
      continue
    }
    texts.forEach((t) => {
      if (t.value.includes(value)) {
        addFinding(findings, { type: item.type, value }, t)
      }
    })
  }
}

const TYPE_ORDER = ['secret', 'card', 'iban', 'ssn', 'email', 'phone', 'person', 'company', 'address', 'ip']

export async function postStoryPiiScan(req, res) {
  try {
    await authorize(req)
    const { Models } = req.mongo
    const { workspaceId, storyId } = req.params
    const body = helpers.validateBody(req.body || {}, piiScanValidator).value
    await loadStory(Models, workspaceId, storyId)

    const bases = await Models.Screen.find({ storyId, workspaceId, recordingRole: 'base' }).lean()
    const mediaScreens = await Models.Screen.countDocuments({
      storyId,
      workspaceId,
      type: { $in: [ScreenTypes.SCREEN_SCREENSHOT, ScreenTypes.SCREEN_VIDEO] },
    })
    const findings = new Map()
    const texts = []
    for (const base of bases) {
      const chainId = String(base._id)
      const { files } = await loadChainFiles(Models, base)
      for (const text of collectTexts(files)) {
        const entry = { ...text, chainId }
        texts.push(entry)
        detectPii(text.value).forEach((hit) => addFinding(findings, hit, entry))
      }
    }

    let aiUsed = false
    let aiError = ''
    if (body.useAi && texts.length) {
      try {
        await addAiFindings(findings, texts)
        aiUsed = true
      } catch (err) {
        logger.error('pii scan AI pass failed', { eventName: 'PII_SCAN_AI_FAILED', err })
        aiError = /not configured/i.test(err.message || '')
          ? 'AI detection is not set up on this server.'
          : 'AI detection failed. Pattern results are still shown.'
      }
    }

    const list = [...findings.values()]
      .map(({ seen, screens, ...rest }) => ({ ...rest, screens: [...screens], fake: fakeValueFor(rest.type, rest.value) }))
      .sort((a, b) => (TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type)) || (b.count - a.count))

    sendJson(res, {
      findings: list.slice(0, 300),
      total: list.length,
      scannedRecordings: bases.length,
      mediaScreens,
      aiUsed,
      aiError,
    })
  } catch (err) {
    sendError(res, err)
  }
}

export async function postStoryRedactionsBulk(req, res) {
  try {
    const authUser = await authorize(req)
    const { Models } = req.mongo
    const { workspaceId, storyId } = req.params
    const body = helpers.validateBody(req.body, redactionsBulkValidator).value
    await loadStory(Models, workspaceId, storyId)

    const bases = await Models.Screen.find({ storyId, workspaceId, recordingRole: 'base' }).lean()
    const baseById = new Map(bases.map((b) => [String(b._id), b]))
    let replaced = 0
    let blurred = 0
    const failed = []

    for (let i = 0; i < body.items.length; i++) {
      const item = body.items[i]
      if (item.action === 'replace') {
        const replacement = item.replacement || fakeValueFor(item.type, item.value, i)
        if (replacement !== item.value) {
          replaced += await replaceValueInStory({ Models, storyId, workspaceId, find: item.value, replacement })
        }
        continue
      }
      const seen = new Set()
      for (const occ of item.occurrences || []) {
        const key = `${occ.chainId}:${occ.elementId}`
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        const base = baseById.get(occ.chainId)
        if (!base) {
          failed.push({ value: item.value, reason: 'Recording not found' })
          continue
        }
        try {
          const result = await setElementRedaction({ Models, screenDoc: base, elementNodeId: occ.elementId, blurred: true, userId: authUser._id })
          if (result.status === 'redacted') {
            blurred++
          }
        } catch (err) {
          failed.push({ value: item.value, reason: err.message || 'Blur failed' })
        }
      }
    }

    sendJson(res, { replaced, blurred, failed })
  } catch (err) {
    sendError(res, err)
  }
}

// ---------------- workspace privacy rules (used by the Chrome extension) ----------------

export async function getPrivacyRules(req, res) {
  try {
    await authorize(req)
    const workspace = await req.mongo.Models.Workspace.findById(req.params.workspaceId).select('privacyRules').lean()
    sendJson(res, extensionPayload(normalizePrivacyRules(workspace && workspace.privacyRules)))
  } catch (err) {
    sendError(res, err)
  }
}

export async function patchPrivacyRules(req, res) {
  try {
    const authUser = await authorize(req)
    const { Models } = req.mongo
    const body = helpers.validateBody(req.body, privacyRulesValidator).value
    const problems = []
    ;(body.customPatterns || []).forEach((p) => {
      const problem = customRegexProblem(p.regex)
      if (problem) {
        problems.push(problem)
      }
    })
    ;[...(body.maskSelectors || []), ...(body.blockSelectors || [])].forEach((s) => {
      const problem = selectorProblem(s)
      if (problem) {
        problems.push(problem)
      }
    })
    if (problems.length) {
      httpError(ResponseCodes['400_BAD_REQUEST'], problems[0])
    }
    const workspace = await Models.Workspace.findById(req.params.workspaceId).select('privacyRules').lean()
    if (!workspace) {
      httpError(ResponseCodes['404_NOT_FOUND'], 'Workspace not found')
    }
    const current = normalizePrivacyRules(workspace.privacyRules)
    const next = normalizePrivacyRules({
      ...current,
      ...body,
      patterns: { ...current.patterns, ...(body.patterns || {}) },
      updatedAt: new Date(),
    })
    await Models.Workspace.updateOne({ _id: workspace._id }, { $set: { privacyRules: { ...next, updatedBy: authUser._id } } })
    sendJson(res, extensionPayload(next))
  } catch (err) {
    sendError(res, err)
  }
}

// ---------------- "Copy screenshot" ----------------

let renders = 0
const MAX_RENDERS = 2

function sendPng(res, buffer, contentType = 'image/png') {
  res.set({ ...CORS_HEADERS, 'Content-Type': contentType, 'Cache-Control': 'no-store' })
  res.status(200)
  res.send(buffer)
}

// Step number (1-based) the preview player opens for a screen: screens in demo
// order, each one counting its steps (a screen without steps counts once).
async function stepNumberForScreen(Models, story, screenId) {
  const ids = (story.screens || []).map(String)
  const screens = await Models.Screen.find({ _id: { $in: ids } }).select('_id index steps').lean()
  screens.sort((a, b) => (a.index || 0) - (b.index || 0))
  let step = 1
  for (const s of screens) {
    if (String(s._id) === String(screenId)) {
      return step
    }
    step += Math.max(1, (s.steps || []).length)
  }
  return 1
}

async function renderPageScreen(Models, story, screen, params) {
  const { default: puppeteer } = await import('puppeteer')
  const step = await stepNumberForScreen(Models, story, screen._id)
  const width = Math.round((story.windowMeasures && story.windowMeasures.innerWidth) || screen.width || 1440)
  const height = Math.round((story.windowMeasures && story.windowMeasures.innerHeight) || screen.height || 900)
  const url = `${ENV.STORY_API || ENV.STORIES_API}/workspaces/${params.workspaceId}/stories/${params.storyId}/preview?step=${step}&embed&sessionDisabled`
  const browser = await puppeteer.launch({
    executablePath: fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })
  try {
    const page = await browser.newPage()
    await page.setViewport({ width, height, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 })
    const frameHandle = await page.waitForSelector('iframe', { timeout: 20000 })
    // Let the replay settle (fonts, images, the seek to this screen)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    // Hide tooltips, hotspots and player controls: everything that isn't the replay frame or its parents
    await page.evaluate((frame) => {
      let node = frame
      while (node && node.parentElement) {
        Array.from(node.parentElement.children).forEach((sibling) => {
          if (sibling !== node) {
            sibling.style.setProperty('visibility', 'hidden', 'important')
          }
        })
        node = node.parentElement
      }
    }, frameHandle)
    return await frameHandle.screenshot({ type: 'png' })
  } finally {
    await browser.close()
  }
}

export async function getScreenSnapshotPng(req, res) {
  try {
    await authorize(req)
    const { Models } = req.mongo
    const story = await loadStory(Models, req.params.workspaceId, req.params.storyId)
    const screen = await loadScreen(Models, req.params)

    if (screen.type === ScreenTypes.SCREEN_SCREENSHOT) {
      const buffer = await loadImageBuffer(screen.imageUrl)
      if (!buffer) {
        httpError(ResponseCodes['404_NOT_FOUND'], 'Screenshot not found')
      }
      return sendPng(res, buffer, /\.jpe?g($|\?)/i.test(screen.imageUrl) ? 'image/jpeg' : 'image/png')
    }
    if (screen.type === ScreenTypes.SCREEN_VIDEO) {
      const playbackId = publicPlaybackId(screen.asset)
      if (!playbackId) {
        httpError(ResponseCodes['404_NOT_FOUND'], 'Video not ready')
      }
      const t = Number(req.query.t)
      const time = Number.isFinite(t) && t >= 0 ? t : (Number(screen.startTime) || 0.1)
      const buffer = await loadImageBuffer(`https://image.mux.com/${playbackId}/thumbnail.png?time=${time}&width=1920`)
      return sendPng(res, buffer)
    }
    if (!screen.recordingRole) {
      httpError(ResponseCodes['400_BAD_REQUEST'], 'This screen type can\'t be exported')
    }
    if (renders >= MAX_RENDERS) {
      httpError(ResponseCodes['429_TOO_MANY_REQUESTS'], 'Busy rendering other screenshots. Try again in a few seconds.')
    }
    renders++
    try {
      sendPng(res, await renderPageScreen(Models, story, screen, req.params))
    } finally {
      renders--
    }
  } catch (err) {
    sendError(res, err)
  }
}

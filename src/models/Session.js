import StoryStatuses from '../constants/StoryStatuses.js'
import mongoose from 'mongoose'
const options = {
  strict: true,
  timestamps: { createdAt: true, updatedAt: true },
}


const Session = new mongoose.Schema({

    // sessionId: {
    //   type: String,
    //   index: true,
    //   unique: true
    // },
    // 'livedemo': a standalone demo visit (storyId set).
    // 'agent': rrweb recording of an AI agent visit — storyId null, agentSessionId set.
    // A story played inside that visit is type 'livedemo' with the same agentSessionId.
    // Missing type on old docs means 'livedemo'.
    type: { type: String, enum: ['livedemo', 'agent'], default: 'livedemo' },
    agentSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentSession', default: null },
    // Story play opened from a showcase (still type 'livedemo')
    showcaseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Showcase', default: null },
    showcaseSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShowcaseSession', default: null },
    // Story play inside a checklist journey
    checklistProgressId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChecklistProgress', default: null },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace' },
    storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story' },
    clientIpData: {},
    startTimestamp: { type: Number},
    endTimestamp: { type: Number},
    duration: { type: Number},
    eventsClickCount: {type: Number, default: 0},
    eventsCount: {type: Number, default: 0}, // agent recordings only, capped server-side
    stepsCount: {type: Number},
    dropOffStep: {type: Number},
    didPlay: {type: Boolean, default: false},
    didComplete: {type: Boolean, default: false},
    // Link context: campaign params, the CRM record an email link was sent to ({ system: 'marketo', id: <lead id> }),
    // and the referring / embedding page. Visitor-supplied, so treat as untrusted hints.
    utm: { type: mongoose.Schema.Types.Mixed, default: undefined },
    crmRef: {
      system: { type: String },
      id: { type: String }
    },
    referrer: { type: String },
    // Reporting (helpers/analytics/*). Attribution is cleaned at session start: URLs keep origin + path + utm_* only.
    referrerHost: { type: String },
    pageUrl: { type: String }, // where the demo was watched: the embedding page or the share link
    pageHost: { type: String },
    channel: { type: String }, // email | paid | social | search | campaign | link | referral | direct
    linkId: { type: String, default: undefined }, // personalized link (models/Link.js), checked against the story
    linkName: { type: String },
    linkVariables: { type: [{ _id: false, name: String, value: String }], default: undefined },
    // Same visitor across visits, without a cookie: sha256(workspace, IP, user agent). visitNumber > 1 = return visit
    visitorKey: { type: String },
    visitNumber: { type: Number, default: 1 },
    // Step progress folded in from the rrweb batches (postStorySessionEvents.js); funnels never scan SessionEvent
    maxStepIndex: { type: Number },
    stepsSeen: { type: [Number], default: undefined },
    stepTimeMs: { type: mongoose.Schema.Types.Mixed, default: undefined }, // { '<stepIndex>': ms on that step }
    firstEventTimestamp: { type: Number },
    lastEventTimestamp: { type: Number },
    lastStepIndex: { type: Number },
    ctaClicks: { type: Number, default: 0 },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    engagementScore: { type: Number, default: 0 }, // 0-100, helpers/analytics/engagement.js
    engagementSyncedScore: { type: Number }, // last score queued for the CRM (helpers/analytics/engagementSync.js)
    // Company behind the visit: lead email domain (source 'email'), corporate IP block ('ip') or a form field ('form')
    account: {
      domain: { type: String },
      name: { type: String },
      source: { type: String }
    },
  }, options
)

Session.index({ agentSessionId: 1 }, { partialFilterExpression: { agentSessionId: { $type: 'objectId' } } })
Session.index({ showcaseSessionId: 1 }, { partialFilterExpression: { showcaseSessionId: { $type: 'objectId' } } })
// Analytics reads: workspace / demo over a time window, accounts, return visits, the CRM score sweep
// (same key spec as the hand-made { workspaceId, startTimestamp } index, so this is a no-op where it exists)
Session.index({ workspaceId: 1, startTimestamp: 1 })
Session.index({ storyId: 1, startTimestamp: 1 })
Session.index({ workspaceId: 1, 'account.domain': 1, startTimestamp: 1 }, { partialFilterExpression: { 'account.domain': { $type: 'string' } } })
Session.index({ workspaceId: 1, visitorKey: 1, startTimestamp: 1 }, { partialFilterExpression: { visitorKey: { $type: 'string' } } })
Session.index({ updatedAt: 1 }, { partialFilterExpression: { leadId: { $type: 'objectId' } } })

export default  Session

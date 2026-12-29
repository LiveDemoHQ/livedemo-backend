import mongoose from 'mongoose'
const options = {
  strict: true,
  timestamps: { createdAt: true, updatedAt: true },
}

const Lead = new mongoose.Schema({

    formId: { type: mongoose.Schema.Types.ObjectId, ref: 'Form' },
    storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story' },
    liveDemoId: { type: mongoose.Schema.Types.ObjectId, ref: 'LiveDemo' },
    screenId: { type: mongoose.Schema.Types.ObjectId, ref: 'screenId' },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace' },
    sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Session' },
    // Set when the lead came from an AI Demo Agent connect modal (no storyId then)
    agentId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiDemoAgent' },
    agentSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentSession' },
    // Agent leads: 'form' (typed in the connect modal), 'embed_pill', 'embed_identify' (host page asserted it)
    capturedVia: { type: String },
    qualified: { type: Boolean },
    meetingBookedAt: { type: Date },
    hubspotContactId: { type: String },
    marketoLeadId: { type: String },
    // Best engagement score (0-100) of this lead's demo sessions, pushed to Marketo / HubSpot (helpers/analytics/engagementSync.js)
    engagementScore: { type: Number },
    // Company from a business email (helpers/analytics/accounts.js); free-mail leads have none
    account: {
      domain: { type: String },
      name: { type: String }
    },
    // Mixed: shortText/selector strings, checkbox booleans, any future field types
    data: { type: mongoose.Schema.Types.Mixed, default: {} }
  }, options
)

// Analytics: leads of a period, and lead counts per demo
Lead.index({ workspaceId: 1, createdAt: -1 })
Lead.index({ storyId: 1 })

export default  Lead

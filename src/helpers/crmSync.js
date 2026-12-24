import enqueueJob from './enqueueJob.js'
import {
    credentialsFor,
    leadSourceValues,
    buildMarketoLead,
    upsertLeads,
    addToList,
    setProgramStatus,
    triggerCampaign,
    DEFAULT_FIELD_MAP
} from './marketo.js'

import logger from './logger.js'

// CRM sync for workspace events. emitWorkspaceEvent() calls enqueueCrmSync(); the crm-sync
// queue (processors/processCrmSync.js) runs syncMarketo() with monq retry + back-off.

export const CRM_EVENTS = ['demo.lead', 'lead.created', 'lead.qualified']
const RETRY = { attempts: { count: 5, delay: 60000, strategy: 'exponential' } }

export async function enqueueCrmSync(Models, workspaceId, event) {
    if (!CRM_EVENTS.includes(event.type)) return
    if (!event.data || !event.data.lead || !event.data.lead.id) return
    const connected = await Models.Workspace.exists({ _id: workspaceId, 'integrations.marketo': true })
    if (!connected) return
    await enqueueJob('crm-sync', 'syncMarketo', { workspaceId: String(workspaceId), event }, RETRY)
}

async function recordResult(Models, workspaceId, error) {
    const $set = error
        ? { 'marketo.lastError': String(error).slice(0, 300), 'marketo.lastErrorAt': new Date() }
        : { 'marketo.lastSyncAt': new Date(), 'marketo.lastError': '' }
    await Models.Workspace.updateOne({ _id: workspaceId }, { $set })
}

// Upsert the lead, then list / program status / campaign. Throws only on retryable
// errors (rate limits, timeouts, 5xx) so monq backs off; config errors are recorded and dropped.
export async function syncMarketo(Models, { workspaceId, event }) {
    const workspace = await Models.Workspace.findById(workspaceId).select('integrations +marketo').lean()
    if (!workspace || !workspace.integrations || !workspace.integrations.marketo) return { skipped: 'not connected' }
    const creds = credentialsFor(workspace)
    if (!creds) {
        await recordResult(Models, workspaceId, 'Saved credentials could not be read. Reconnect Marketo.')
        return { skipped: 'no credentials' }
    }

    const settings = workspace.marketo
    const leadDoc = await Models.Lead.findById(event.data.lead.id).lean()
    // demo.lead from postLeadsForm carries no session: take UTM / referrer from the lead's demo session
    if (!event.data.session && leadDoc && leadDoc.sessionId) {
        const session = await Models.Session.findById(leadDoc.sessionId).select('utm referrer clientIpData').lean().catch(() => null)
        if (session) {
            event = { ...event, data: { ...event.data, session: { utm: session.utm || {}, referrer: session.referrer || '', country: (session.clientIpData && session.clientIpData.country) || '' } } }
        }
    }
    const input = buildMarketoLead(leadSourceValues(event, leadDoc), settings.fieldMap || DEFAULT_FIELD_MAP)
    if (!input) return { skipped: 'no email' }

    try {
        const [result] = await upsertLeads(creds, [input])
        if (!result || result.status === 'skipped' || !result.id) {
            const reason = (result && result.reasons && result.reasons[0] && result.reasons[0].message) || 'lead skipped'
            await recordResult(Models, workspaceId, `Lead not saved: ${reason}`)
            return { skipped: reason }
        }

        const marketoLeadId = result.id
        if (leadDoc && String(leadDoc.marketoLeadId || '') !== String(marketoLeadId)) {
            await Models.Lead.updateOne({ _id: leadDoc._id }, { $set: { marketoLeadId: String(marketoLeadId) } })
        }

        // lead.qualified is an update of an existing lead: only refresh fields, don't re-run list / campaign
        const errors = []
        if (event.type !== 'lead.qualified') {
            const steps = []
            if (settings.listId) steps.push(['static list', () => addToList(creds, settings.listId, [marketoLeadId])])
            if (settings.programId && settings.programStatus) steps.push(['program status', () => setProgramStatus(creds, settings.programId, settings.programStatus, [marketoLeadId])])
            if (settings.campaignId) steps.push(['campaign', () => triggerCampaign(creds, settings.campaignId, [marketoLeadId])])
            for (const [label, run] of steps) {
                try {
                    await run()
                } catch (err) {
                    if (err.retryable) throw err
                    errors.push(`${label}: ${err.message}`)
                }
            }
        }

        await recordResult(Models, workspaceId, errors.join(' · '))
        return { marketoLeadId, status: result.status, errors }
    } catch (err) {
        if (err.retryable) throw err
        await recordResult(Models, workspaceId, err.message)
        logger.error('Marketo sync failed', { eventName: 'MARKETO_SYNC_FAILED', err: err.message })
        return { skipped: err.message }
    }
}

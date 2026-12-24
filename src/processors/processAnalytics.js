import { syncEngagementScore } from '../helpers/analytics/engagementSync.js'
import { sendDigest } from '../helpers/analytics/digest.js'

import logger from '../helpers/logger.js'

// monq jobs for reporting (helpers/analytics/*):
//   syncEngagementScore { workspaceId, leadId } — push the lead's 0–100 score to Marketo / HubSpot.
//   sendAnalyticsDigest { workspaceId }         — weekly digest email to the workspace's recipients.
// Both are queued by the jobs-server sweeps in helpers/agent/schedulers.js.

// The worker hands the handler params only (not the job name): a leadId means a score sync.
function processAnalytics(sharedConfig, params = {}, callback) {
    const { Models } = sharedConfig
    const job = params.leadId ? syncEngagementScore(Models, params) : sendDigest(Models, params.workspaceId)

    return job
        .then(result => callback(null, result || {}))
        .catch((err) => {
            logger.error('processAnalytics failed', { eventName: 'PROCESSANALYTICS_FAILED', err: err.message })
            callback(err)
        })
}

const config = {
    queueNames: ['analytics'],
    jobNames: ['syncEngagementScore', 'sendAnalyticsDigest'],
    handler: processAnalytics
}

export default config

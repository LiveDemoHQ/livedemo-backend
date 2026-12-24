import { syncMarketo } from '../helpers/crmSync.js'

import logger from '../helpers/logger.js'

// monq jobs for CRM sync (helpers/crmSync.js):
//   syncMarketo { workspaceId, event } — upsert lead by email, then static list / program status / campaign.
//   Throws only on retryable Marketo errors (rate limit, timeout, 5xx) so monq backs off.

function processCrmSync(sharedConfig, params, callback) {
    const { Models } = sharedConfig

    return syncMarketo(Models, params)
        .then(result => callback(null, result || {}))
        .catch((err) => {
            logger.error('processCrmSync failed', { eventName: 'PROCESSCRMSYNC_FAILED', err: err.message })
            callback(err)
        })
}

const config = {
    queueNames: ['crm-sync'],
    jobNames: ['syncMarketo'],
    handler: processCrmSync
}

export default config

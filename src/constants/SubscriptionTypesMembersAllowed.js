import SubscriptionTypes from './SubscriptionTypes.js'

// Seats per unit, keyed by the stored type ('pro_monthly'), not the constant name.
// A trial gets the seats of the plan it trials.
export default {
  [SubscriptionTypes.PRO_MONTHLY]: 5,
  [SubscriptionTypes.TRIAL_PRO_MONTHLY]: 5,
  [SubscriptionTypes.PRO_ANNUALLY]: 5,
  [SubscriptionTypes.GROWTH_MONTHLY]: 20,
  [SubscriptionTypes.TRIAL_GROWTH_MONTHLY]: 20,
  [SubscriptionTypes.GROWTH_ANNUALLY]: 20,
  // legacy upper-case keys, kept for old Charge records
  'STARTUP_MONTHLY': 1,
  'STARTUP_ANNUALLY': 1,
  'PRO_MONTHLY': 5,
  'PRO_ANNUALLY': 5,
  'GROWTH_MONTHLY': 20,
  'GROWTH_ANNUALLY': 20,
}

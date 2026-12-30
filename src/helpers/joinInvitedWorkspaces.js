// Someone invited before they had an account sits in workspace.invitedEmails. Once the account exists, make them
// a real member on both sides (user.workspaces and workspace.users, which Settings lists) and close the invite.
// Returns the ids of the workspaces joined.
export default async function joinInvitedWorkspaces(Models, user) {
  if (!user || !user.email) return []

  const invites = await Models.Workspace.find({ invitedEmails: user.email }, { _id: 1 }).lean()
  const ids = invites.map(workspace => workspace._id)
  if (!ids.length) return []

  // The invite goes last: if a write fails, the next Google login tries again
  await Models.User.updateOne({ _id: user._id }, { $addToSet: { workspaces: { $each: ids } } })
  await Models.Workspace.updateMany({ _id: { $in: ids } }, { $addToSet: { users: user._id }, $pull: { invitedEmails: user.email } })

  return ids
}

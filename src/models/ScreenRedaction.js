import mongoose from 'mongoose'

const options = {
  strict: true,
  timestamps: { createdAt: true, updatedAt: true },
}

// One active blur / hide of one element in one rrweb recording chain.
// The element's text, input values and image URLs are replaced in the recording
// files themselves (helpers/redaction). `originals` keeps the replaced values
// (gzip JSON) so un-blur can put them back. It is never sent to clients
// (select: false) and the whole document is deleted on un-blur.
const ScreenRedaction = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', required: true, index: true },
  // Base screen of the chain (rrweb ids are only unique inside one chain)
  chainId: { type: mongoose.Schema.Types.ObjectId, ref: 'Screen', required: true },
  elementNodeId: { type: Number, required: true },
  // Screen the editor was on when the blur was applied
  screenId: { type: mongoose.Schema.Types.ObjectId, ref: 'Screen' },
  blurred: { type: Boolean, default: false },
  hidden: { type: Boolean, default: false },
  originals: { type: Buffer, select: false },
  entryCount: { type: Number, default: 0 },
  // Large inline images were dropped from `originals` to fit the document limit
  truncated: { type: Boolean, default: false },
  stats: {
    texts: { type: Number, default: 0 },
    attributes: { type: Number, default: 0 },
    images: { type: Number, default: 0 },
    links: { type: Number, default: 0 },
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, options)

ScreenRedaction.index({ chainId: 1, elementNodeId: 1 }, { unique: true })

export default ScreenRedaction

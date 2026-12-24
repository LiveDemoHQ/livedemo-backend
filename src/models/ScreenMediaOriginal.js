import mongoose from 'mongoose'

const options = {
  strict: true,
  timestamps: { createdAt: true, updatedAt: true },
}

// The unredacted screenshot / video of a screen that has "Blur area" regions.
// Kept out of the Screen document on purpose: screens are served to anonymous
// viewers, this never is. Used to re-bake when regions change and to restore
// when they are all removed (processors/processScreenRedaction.js).
const ScreenMediaOriginal = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace' },
  storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', index: true },
  screenId: { type: mongoose.Schema.Types.ObjectId, ref: 'Screen', required: true, unique: true },
  kind: { type: String, enum: ['image', 'video'], required: true },
  imageUrl: { type: String },
  asset: { type: mongoose.Schema.Types.Mixed },
  // The original S3 object was made private / its public Mux playback id removed
  privatized: { type: Boolean, default: false },
  // Some other screen (a copy of this demo) still shows the original, so it stays public
  sharedWithOtherScreens: { type: Boolean, default: false },
}, options)

export default ScreenMediaOriginal

import mongoose from 'mongoose'

// A box burned into a screenshot or video ("Blur area" in the editor).
// x / y / w / h are fractions of the frame (0..1), so they survive any resize.
const RedactionRegionSchema = new mongoose.Schema({
  id: { type: String },
  x: { type: Number, required: true },
  y: { type: Number, required: true },
  w: { type: Number, required: true },
  h: { type: Number, required: true },
  style: { type: String, enum: ['blur', 'pixelate', 'solid'], default: 'blur' },
  color: { type: String, default: '' },
  // Video only: seconds on the asset's timeline. Missing = the screen's whole window.
  fromS: { type: Number },
  toS: { type: Number },
}, { _id: false })

// Spread into Screen_Screenshot and Screen_Video. processors/processScreenRedaction.js
// bakes the regions into a new image / Mux asset and swaps it in.
export const redactionFields = {
  redactionRegions: { type: [RedactionRegionSchema], default: undefined },
  redactionStatus: { type: String, enum: ['', 'processing', 'ready', 'failed'] },
  redactionError: { type: String },
  redactionUpdatedAt: { type: Date },
  // The unredacted original lives in ScreenMediaOriginal, never on the screen,
  // because screens are served to anonymous viewers.
}

export default RedactionRegionSchema

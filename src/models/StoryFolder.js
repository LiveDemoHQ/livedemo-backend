import mongoose from 'mongoose'

const options = {
    strict: true,
    timestamps: { createdAt: true, updatedAt: true },
}

// Demo library folders, see handlers/demoLibrary.js. parentId null = top level.
// Story.folderId points here. A demo without a folder (or with a folder that no
// longer exists in its workspace) sits at the top level.
const StoryFolder = new mongoose.Schema({
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', index: true },
    name: { type: String, default: '' },
    parentId: { type: mongoose.Schema.Types.ObjectId, ref: 'StoryFolder', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, options)

export default StoryFolder

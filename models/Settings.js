// settings.js
const mongoose = require('mongoose');

const settingsSchema = new mongoose.Schema({
    guildId: { type: String, required: true },
    autoSendEnabled: { type: Boolean, default: true },
    autoSendOptions: {
        channel: { type: Boolean, default: true },  // Send to main channel
        threads: { type: Boolean, default: true }   // Send to forum threads
    },
    livestreamAnnouncementsEnabled: { type: Boolean, default: true },
    favoriteGames: {
        enabled: { type: Boolean, default: false },
        games: {
            genshin: { type: Boolean, default: true },
            hkrpg: { type: Boolean, default: true },
            nap: { type: Boolean, default: true },
            hyg: { type: Boolean, default: false }
        }
    },
    // Add channel status tracking
    channelStatus: {
        isInvalid: { type: Boolean, default: false },
        lastError: { type: String, default: null },
        lastChecked: { type: Date, default: null }
    }
});

// Add index for faster lookups
settingsSchema.index({ guildId: 1 });
settingsSchema.index({ autoSendEnabled: 1, guildId: 1 });

module.exports = mongoose.model('Settings', settingsSchema);

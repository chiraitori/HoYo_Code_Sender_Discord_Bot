'use strict';

const mongoose = require('mongoose');

const announcementDeliverySchema = new mongoose.Schema({
    campaignId: { type: String, required: true },
    guildId: { type: String, required: true },
    channelId: { type: String, required: true },
    language: { type: String, enum: ['en', 'jp', 'vi'], default: 'en' },
    sentAt: { type: Date, default: Date.now }
});

announcementDeliverySchema.index({ campaignId: 1, guildId: 1 }, { unique: true });

module.exports = mongoose.model('AnnouncementDelivery', announcementDeliverySchema);

'use strict';

const { defaultGameCatalog } = require('../games/games');
const { getLatestGuildRecords } = require('../guild/guildRecords');
const { shouldSendGameNotifications } = require('../guild/notificationPreferences');

function normalizeId(value) {
    return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolves eligible livestream notification targets and tracks batch delivery progress.
 */
class LivestreamTargetResolver {
    constructor({ gameCatalog = defaultGameCatalog } = {}) {
        this.gameCatalog = gameCatalog;
    }

    getDeliveryTargets(configs, settings, game, botId = null, knownGuildIds = null) {
        const latestConfigs = getLatestGuildRecords(configs);
        const latestSettings = getLatestGuildRecords(settings);
        const settingsMap = new Map(latestSettings.map(row => [row.guildId, row]));
        const targets = new Map();
        const profile = this.gameCatalog.get(game);

        for (const config of latestConfigs) {
            if (knownGuildIds && !knownGuildIds.has(config.guildId)) {
                continue;
            }

            const guildSettings = settingsMap.get(config.guildId);
            if (!shouldSendGameNotifications(guildSettings, game)) {
                continue;
            }

            const channelId = normalizeId(config.livestreamChannel || config.channel);
            if (guildSettings?.autoSendOptions?.channel !== false && channelId) {
                const targetId = `${botId || 'legacy'}:channel:${channelId}`;
                targets.set(targetId, { id: targetId, type: 'channel', config });
            }

            const threadId = normalizeId(profile ? config.forumThreads?.[profile.threadField] : '');
            if (
                guildSettings?.autoSendOptions?.threads !== false
                && threadId
                && threadId !== channelId
            ) {
                const targetId = `${botId || 'legacy'}:thread:${threadId}`;
                targets.set(targetId, { id: targetId, type: 'thread', config });
            }
        }

        return [...targets.values()];
    }

    getPendingDeliveryTargets(targets, deliveredTargetIds) {
        const delivered = new Set(deliveredTargetIds || []);
        return targets.filter(target => !delivered.has(target.id));
    }

    getDeliveryProgress(targets, deliveredTargetIds, pendingTargets, results) {
        const delivered = new Set(deliveredTargetIds || []);
        const successfulTargetIds = results.flatMap((result, index) => (
            result.status === 'fulfilled' && result.value === true
                ? [pendingTargets[index].id]
                : []
        ));
        successfulTargetIds.forEach(targetId => delivered.add(targetId));

        return {
            successfulTargetIds,
            deliveredTargetIds: delivered,
            failCount: results.length - successfulTargetIds.length,
            distributed: targets.every(target => delivered.has(target.id))
        };
    }
}

module.exports = {
    LivestreamTargetResolver,
    normalizeId
};

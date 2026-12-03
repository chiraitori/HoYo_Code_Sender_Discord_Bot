'use strict';

const { defaultGameCatalog } = require('../games/games');
const { broadcastEvalWhenReady } = require('../bot/clusterGuilds');
const { normalizeCodeKey } = require('./CodeCatalogSyncService');

function normalizeId(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function inspectShardChannelPermissions(shardClient, context) {
    const unwritable = [];

    for (const item of context.channels || []) {
        const guild = shardClient.guilds.cache.get(item.guildId) || null;
        const channel = shardClient.channels.cache.get(item.channelId)
            || guild?.channels?.cache?.get(item.channelId)
            || null;
        if (!channel) {
            if (guild && item.type === 'channel') {
                unwritable.push({ channelId: item.channelId, reason: 'missing_channel' });
            }
            continue;
        }

        if (!channel.isTextBased?.() || typeof channel.send !== 'function') {
            unwritable.push({ channelId: item.channelId, reason: 'not_sendable' });
            continue;
        }

        const resolvedGuild = guild || channel.guild || null;
        const botMember = resolvedGuild?.members?.me
            || resolvedGuild?.members?.cache?.get(shardClient.user?.id)
            || null;
        const permissions = botMember ? channel.permissionsFor(botMember) : null;
        const sendPermission = item.type === 'thread' ? 'SendMessagesInThreads' : 'SendMessages';

        if (permissions && !permissions.has(['ViewChannel', sendPermission, 'EmbedLinks'])) {
            unwritable.push({ channelId: item.channelId, reason: 'missing_permissions' });
        }
    }

    return unwritable;
}

/**
 * Resolves guild delivery targets (main channels & game threads) and inspects permissions across shards.
 */
class DeliveryTargetResolver {
    constructor({ gameCatalog = defaultGameCatalog, broadcastEval = broadcastEvalWhenReady } = {}) {
        this.gameCatalog = gameCatalog;
        this.broadcastEval = broadcastEval;
    }

    getNotificationTargetId(botId, guildId) {
        return `${botId}:guild:${guildId}`;
    }

    resolveTargets(config, settings, game, botId) {
        const targets = [];
        const profile = this.gameCatalog.get(game);
        const roleId = profile ? config[profile.roleField] : undefined;
        const sendToChannel = settings?.autoSendOptions?.channel !== false;
        const sendToThreads = settings?.autoSendOptions?.threads !== false;
        const channelId = normalizeId(config.channel);

        if (sendToChannel && channelId) {
            targets.push({
                id: `${botId}:channel:${channelId}`,
                legacyId: this.getNotificationTargetId(botId, config.guildId),
                guildId: config.guildId,
                channelId,
                type: 'channel',
                roleId,
                config
            });
        }

        const threadId = normalizeId(profile ? config.forumThreads?.[profile.threadField] : '');
        if (sendToThreads && threadId && threadId !== channelId) {
            targets.push({
                id: `${botId}:thread:${threadId}`,
                legacyId: this.getNotificationTargetId(botId, config.guildId),
                guildId: config.guildId,
                channelId: threadId,
                type: 'thread',
                roleId,
                config
            });
        }

        return targets;
    }

    getPendingCodesForTarget(codes, existingCodesMap, targetId, legacyTargetId = null) {
        return codes.filter(codeData => {
            const existing = existingCodesMap.get(normalizeCodeKey(codeData.game, codeData.code));
            const notifiedTargets = existing?.notifiedTargets || [];
            return !notifiedTargets.includes(targetId)
                && (!legacyTargetId || !notifiedTargets.includes(legacyTargetId));
        });
    }

    async findUnwritableCachedChannels(client, tasks) {
        if (!client?.shard?.broadcastEval || tasks.length === 0) {
            return new Map();
        }

        const uniqueChannels = new Map();
        for (const task of tasks) {
            if (!uniqueChannels.has(task.target.channelId)) {
                uniqueChannels.set(task.target.channelId, {
                    channelId: task.target.channelId,
                    guildId: task.target.guildId,
                    type: task.target.type
                });
            }
        }

        try {
            const shardResults = await this.broadcastEval(
                client,
                inspectShardChannelPermissions,
                { context: { channels: [...uniqueChannels.values()] } }
            );
            return new Map(shardResults.flat().map(entry => [entry.channelId, entry.reason]));
        } catch (error) {
            console.warn('[Code Check] Could not pre-check shard channel permissions:', error.message);
            return new Map();
        }
    }
}

module.exports = {
    DeliveryTargetResolver,
    normalizeId,
    inspectShardChannelPermissions
};

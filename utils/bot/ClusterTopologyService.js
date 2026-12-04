'use strict';

const { Routes } = require('discord.js');
const { broadcastEvalWhenReady } = require('./clusterGuilds');

const DISCORD_SNOWFLAKE_REGEX = /^\d{17,20}$/;

function serializeGuild(guild, includeDetails = false) {
    const guildInfo = {
        id: guild.id,
        name: guild.name,
        memberCount: guild.memberCount,
        icon: guild.iconURL({ extension: 'png', size: 128 }),
        ownerId: guild.ownerId,
        joinedAt: guild.joinedAt?.toISOString() || null
    };

    if (!includeDetails) {
        return guildInfo;
    }

    return {
        ...guildInfo,
        description: guild.description,
        features: guild.features,
        roles: guild.roles.cache
            .filter(role => role.name !== '@everyone' && !role.managed)
            .map(role => ({
                id: role.id,
                name: role.name,
                color: role.hexColor,
                position: role.position,
                mentionable: role.mentionable,
                managed: role.managed
            }))
            .sort((a, b) => b.position - a.position),
        channels: guild.channels.cache
            .filter(channel =>
                (channel.type === 0 || channel.type === 5)
                && guild.members.me
                && channel.permissionsFor(guild.members.me)?.has(['ViewChannel', 'SendMessages'])
            )
            .map(channel => ({
                id: channel.id,
                name: channel.name,
                type: channel.type,
                position: channel.position,
                canEmbed: Boolean(guild.members.me && channel.permissionsFor(guild.members.me)?.has('EmbedLinks'))
            }))
            .sort((a, b) => a.position - b.position),
        threads: guild.channels.cache
            .filter(channel =>
                (channel.type === 11 || channel.type === 12)
                && !channel.archived
                && guild.members.me
                && channel.permissionsFor(guild.members.me)?.has(['ViewChannel', 'SendMessagesInThreads'])
            )
            .map(thread => ({
                id: thread.id,
                name: thread.name,
                type: thread.type,
                parentId: thread.parentId || null,
                parentName: thread.parent?.name || null,
                canEmbed: Boolean(guild.members.me && thread.permissionsFor(guild.members.me)?.has('EmbedLinks'))
            }))
            .sort((a, b) => a.name.localeCompare(b.name))
    };
}

/**
 * Provides cross-shard guild/stats introspection and REST thread lookup (SRP / DIP).
 */
class ClusterTopologyService {
    constructor({ client, broadcastEval = broadcastEvalWhenReady } = {}) {
        this.client = client;
        this.broadcastEval = broadcastEval;
    }

    static validateGuildId(rawId) {
        if (typeof rawId !== 'string') return null;
        const normalizedId = rawId.trim();
        return DISCORD_SNOWFLAKE_REGEX.test(normalizedId) ? normalizedId : null;
    }

    serializeGuild(guild, includeDetails = false) {
        return serializeGuild(guild, includeDetails);
    }

    async getClusterStats() {
        const { client } = this;
        if (!client.shard) {
            return [{
                guildCount: client.guilds.cache.size,
                userCount: client.guilds.cache.reduce((sum, guild) => sum + guild.memberCount, 0),
                channelCount: client.channels.cache.size,
                uptime: process.uptime(),
                memoryUsage: process.memoryUsage(),
                ping: client.ws.ping,
                status: client.ws.status
            }];
        }

        return this.broadcastEval(client, shardClient => ({
            guildCount: shardClient.guilds.cache.size,
            userCount: shardClient.guilds.cache.reduce((sum, guild) => sum + guild.memberCount, 0),
            channelCount: shardClient.channels.cache.size,
            uptime: process.uptime(),
            memoryUsage: process.memoryUsage(),
            ping: shardClient.ws.ping,
            status: shardClient.ws.status
        }), { maxAttempts: 5, retryDelayMs: 500 });
    }

    async getClusterGuilds() {
        const { client } = this;
        if (!client.shard) {
            return client.guilds.cache.map(guild => serializeGuild(guild));
        }

        const guildsByShard = await this.broadcastEval(
            client,
            shardClient => shardClient.guilds.cache.map(guild => ({
                id: guild.id,
                name: guild.name,
                memberCount: guild.memberCount,
                icon: guild.iconURL({ extension: 'png', size: 128 }),
                ownerId: guild.ownerId,
                joinedAt: guild.joinedAt?.toISOString() || null
            })),
            { maxAttempts: 5, retryDelayMs: 500 }
        );

        return guildsByShard.flat();
    }

    async getGuildAcrossShards(guildId) {
        const { client } = this;
        if (!client.shard) {
            const guild = client.guilds.cache.get(guildId);
            return guild ? serializeGuild(guild, true) : null;
        }

        const results = await this.broadcastEval(
            client,
            (shardClient, context) => {
                const guild = shardClient.guilds.cache.get(context.guildId);
                if (!guild) return null;
                return {
                    id: guild.id,
                    name: guild.name,
                    memberCount: guild.memberCount,
                    icon: guild.iconURL({ extension: 'png', size: 128 }),
                    ownerId: guild.ownerId,
                    joinedAt: guild.joinedAt?.toISOString() || null,
                    description: guild.description,
                    features: guild.features,
                    roles: guild.roles.cache
                        .filter(role => role.name !== '@everyone' && !role.managed)
                        .map(role => ({
                            id: role.id,
                            name: role.name,
                            color: role.hexColor,
                            position: role.position,
                            mentionable: role.mentionable,
                            managed: role.managed
                        }))
                        .sort((a, b) => b.position - a.position),
                    channels: guild.channels.cache
                        .filter(channel =>
                            (channel.type === 0 || channel.type === 5)
                            && guild.members.me
                            && channel.permissionsFor(guild.members.me)?.has(['ViewChannel', 'SendMessages'])
                        )
                        .map(channel => ({
                            id: channel.id,
                            name: channel.name,
                            type: channel.type,
                            position: channel.position,
                            canEmbed: Boolean(guild.members.me && channel.permissionsFor(guild.members.me)?.has('EmbedLinks'))
                        }))
                        .sort((a, b) => a.position - b.position),
                    threads: guild.channels.cache
                        .filter(channel =>
                            (channel.type === 11 || channel.type === 12)
                            && !channel.archived
                            && guild.members.me
                            && channel.permissionsFor(guild.members.me)?.has(['ViewChannel', 'SendMessagesInThreads'])
                        )
                        .map(thread => ({
                            id: thread.id,
                            name: thread.name,
                            type: thread.type,
                            parentId: thread.parentId || null,
                            parentName: thread.parent?.name || null,
                            canEmbed: Boolean(guild.members.me && thread.permissionsFor(guild.members.me)?.has('EmbedLinks'))
                        }))
                        .sort((a, b) => a.name.localeCompare(b.name))
                };
            },
            { context: { guildId }, maxAttempts: 5, retryDelayMs: 500 }
        );

        return results.find(Boolean) || null;
    }

    async fetchVerifiedGuildThread(serverId, threadId) {
        const { client } = this;
        if (!threadId || !client?.rest) {
            return null;
        }

        try {
            const channelData = await client.rest.get(Routes.channel(threadId));
            if (
                channelData
                && channelData.guild_id === serverId
                && (channelData.type === 11 || channelData.type === 12)
            ) {
                return {
                    id: channelData.id,
                    name: channelData.name || threadId,
                    type: channelData.type,
                    parentId: channelData.parent_id || null,
                    archived: Boolean(channelData.thread_metadata?.archived),
                    canEmbed: true
                };
            }
        } catch {
            // Thread does not exist or bot has no access
        }

        return null;
    }

    async buildAggregatedBotStats(version = process.env.VERSION || require('../../package.json').version) {
        const { client } = this;
        const shardStats = await this.getClusterStats();
        const memoryUsage = shardStats.reduce((total, shard) => ({
            rss: total.rss + shard.memoryUsage.rss,
            heapTotal: total.heapTotal + shard.memoryUsage.heapTotal,
            heapUsed: total.heapUsed + shard.memoryUsage.heapUsed,
            external: total.external + shard.memoryUsage.external,
            arrayBuffers: total.arrayBuffers + (shard.memoryUsage.arrayBuffers || 0)
        }), {
            rss: 0,
            heapTotal: 0,
            heapUsed: 0,
            external: 0,
            arrayBuffers: 0
        });
        const responsivePings = shardStats
            .map(shard => shard.ping)
            .filter(ping => Number.isFinite(ping) && ping >= 0);

        return {
            guildCount: shardStats.reduce((sum, shard) => sum + shard.guildCount, 0),
            userCount: shardStats.reduce((sum, shard) => sum + shard.userCount, 0),
            channelCount: shardStats.reduce((sum, shard) => sum + shard.channelCount, 0),
            shardCount: shardStats.length,
            uptime: Math.min(...shardStats.map(shard => shard.uptime)),
            memoryUsage,
            botUser: {
                username: client.user.username,
                discriminator: client.user.discriminator,
                id: client.user.id,
                avatar: client.user.displayAvatarURL({ extension: 'png', size: 256 })
            },
            status: shardStats.every(shard => shard.status === 0) ? 0 : 1,
            ping: responsivePings.length > 0
                ? Math.round(responsivePings.reduce((sum, ping) => sum + ping, 0) / responsivePings.length)
                : -1,
            version,
            nodeVersion: process.version
        };
    }
}

module.exports = {
    ClusterTopologyService,
    serializeGuild
};

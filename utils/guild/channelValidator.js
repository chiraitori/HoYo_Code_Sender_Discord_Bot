'use strict';

const Settings = require('../../models/Settings');
const Config = require('../../models/Config');

/**
 * Validates Discord channel existence, sendability, and required bot permissions.
 */
class ChannelValidatorService {
    constructor({ ConfigModel = Config, SettingsModel = Settings, now = () => new Date() } = {}) {
        this.ConfigModel = ConfigModel;
        this.SettingsModel = SettingsModel;
        this.now = now;
    }

    async updateChannelStatus(guildId, isValid, error = null) {
        try {
            await this.SettingsModel.findOneAndUpdate(
                { guildId },
                {
                    'channelStatus.isInvalid': !isValid,
                    'channelStatus.lastError': error,
                    'channelStatus.lastChecked': this.now()
                },
                { upsert: true, sort: { _id: -1 } }
            );
        } catch (dbError) {
            console.error(`Failed to update channel status for guild ${guildId}:`, dbError);
        }
    }

    async fail(guildId, error, persistStatus) {
        if (persistStatus) {
            await this.updateChannelStatus(guildId, false, error);
        }
        return { isValid: false, channel: null, error };
    }

    async resolveBotMember(client, guild) {
        let botMember = guild.members?.me || null;
        if (!botMember && typeof guild.members?.fetchMe === 'function') {
            botMember = await guild.members.fetchMe().catch(() => null);
        }
        if (!botMember && client.user?.id && typeof guild.members?.fetch === 'function') {
            botMember = await guild.members.fetch(client.user.id).catch(() => null);
        }
        return botMember;
    }

    async validate(client, guildId, options = {}) {
        const persistStatus = options.persistStatus !== false;

        try {
            const guild = await client.guilds.fetch(guildId).catch(() => null);
            if (!guild) {
                return this.fail(guildId, 'Guild not accessible', persistStatus);
            }

            let targetChannelId = options.channelId || null;
            if (!targetChannelId) {
                const config = await this.ConfigModel.findOne({ guildId }).sort({ _id: -1 });
                targetChannelId = config?.channel || null;
            }
            if (!targetChannelId) {
                return this.fail(guildId, 'No channel configured', persistStatus);
            }

            const channel = await guild.channels.fetch(targetChannelId).catch(() => null);
            if (!channel) {
                return this.fail(guildId, 'Channel not found', persistStatus);
            }

            const botMember = await this.resolveBotMember(client, guild);
            const sendPermission = channel.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages';
            const permissions = botMember && typeof channel.permissionsFor === 'function'
                ? channel.permissionsFor(botMember)
                : null;
            if (!permissions || !permissions.has(['ViewChannel', sendPermission, 'EmbedLinks'])) {
                return this.fail(guildId, 'Missing permissions in channel', persistStatus);
            }

            if (!channel.send || typeof channel.send !== 'function') {
                return this.fail(guildId, 'Channel is not a text channel', persistStatus);
            }

            if (persistStatus) {
                await this.updateChannelStatus(guildId, true);
            }
            return { isValid: true, channel, error: null };
        } catch (error) {
            console.error(`Channel validation error for guild ${guildId}:`, error);
            return this.fail(guildId, `Unexpected error: ${error.message}`, persistStatus);
        }
    }
}

const defaultChannelValidator = new ChannelValidatorService();

async function validateChannel(client, guildId, options = {}) {
    return defaultChannelValidator.validate(client, guildId, options);
}

module.exports = {
    ChannelValidatorService,
    defaultChannelValidator,
    validateChannel
};

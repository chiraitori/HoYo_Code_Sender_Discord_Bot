'use strict';

const { SlashCommandBuilder } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const { validateChannel } = require('../utils/guild/channelValidator');
const Config = require('../models/Config');

class CheckChannelsCommand extends BaseCommand {
    constructor({ configStore = new GuildConfigStore({ ConfigModel: Config }), channelValidator = validateChannel } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('checkchannels')
                .setDescription('Check and validate notification channels'),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true
        });
        this.configStore = configStore;
        this.channelValidator = channelValidator;
    }

    async buildErrorPayload() {
        return { content: 'An error occurred while checking channels. Please try again later.' };
    }

    async run(ctx) {
        const { isValid, error } = await this.channelValidator(ctx.client, ctx.guildId);
        if (isValid) {
            return await ctx.interaction.editReply({
                content: '✅ The notification channel is valid and accessible! The bot can send messages to this channel without issues.'
            });
        }

        const config = await this.configStore.findLatestConfig(ctx.guildId);
        let message = `⚠️ Channel validation failed: ${error}\n\n`;
        if (config && config.channel) {
            message += `The configured channel ID is: ${config.channel}\n`;
            message += 'Please make sure this channel exists and the bot has permissions to view it, send messages, and embed links.\n\n';
        } else {
            message += 'No channel is configured for notifications. Please use /setup to configure a channel.\n\n';
        }
        message += 'You can use the /setup command to reconfigure the notification channel.';

        return await ctx.interaction.editReply({ content: message });
    }
}

module.exports = new CheckChannelsCommand();
module.exports.CheckChannelsCommand = CheckChannelsCommand;

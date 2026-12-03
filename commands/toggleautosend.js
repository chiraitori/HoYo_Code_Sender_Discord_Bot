'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Settings = require('../models/Settings');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');

class ToggleAutoSendCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({ SettingsModel: Settings, cleanupDuplicates: removeOtherGuildRecords })
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('toggleautosend')
                .setDescription('Enable or disable automatic code sending')
                .addStringOption(option =>
                    option.setName('status')
                        .setDescription('Enable or disable auto-send')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Enable', value: 'enable' },
                            { name: 'Disable', value: 'disable' }
                        )),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: false,
            errorKey: 'commands.toggleautosend.error'
        });
        this.configStore = configStore;
    }

    async run(ctx) {
        const loadingMessage = await ctx.t('commands.toggleautosend.loading');
        await ctx.interaction.reply({ content: loadingMessage, flags: MessageFlags.Ephemeral });

        const status = ctx.interaction.options.getString('status');
        await this.configStore.upsertSettings(ctx.guildId, { autoSendEnabled: status === 'enable' });

        const successMessage = await ctx.t('commands.toggleautosend.success', { status: status.toUpperCase() });
        const extraInfo = status === 'enable'
            ? '\n\n💡 **Tip:** Use `/autosendoptions` to control where codes are sent (channel, threads, or both).'
            : '';

        await ctx.interaction.editReply({ content: successMessage + extraInfo });
    }
}

module.exports = new ToggleAutoSendCommand();
module.exports.ToggleAutoSendCommand = ToggleAutoSendCommand;

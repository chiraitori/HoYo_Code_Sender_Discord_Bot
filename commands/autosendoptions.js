'use strict';

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Settings = require('../models/Settings');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');

class AutoSendOptionsCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({ SettingsModel: Settings, cleanupDuplicates: removeOtherGuildRecords })
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('autosendoptions')
                .setDescription('Configure where auto-send posts codes (channel, threads, or both)')
                .addStringOption(option =>
                    option.setName('channel')
                        .setDescription('Enable/disable auto-send to main channel')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Enabled', value: 'enabled' },
                            { name: 'Disabled', value: 'disabled' }
                        ))
                .addStringOption(option =>
                    option.setName('threads')
                        .setDescription('Enable/disable auto-send to forum threads')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Enabled', value: 'enabled' },
                            { name: 'Disabled', value: 'disabled' }
                        )),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            errorKey: 'commands.autosendoptions.error.general'
        });
        this.configStore = configStore;
    }

    async run(ctx) {
        const settings = await this.configStore.findLatestSettings(ctx.guildId);
        if (settings?.autoSendEnabled === false) {
            const warningMsg = await ctx.t('commands.autosendoptions.warning.autoSendDisabled')
                || '⚠️ Auto-send is currently **disabled**. Enable it first with `/toggleautosend status:Enable`';

            const warningEmbed = new EmbedBuilder()
                .setColor('#FFA500')
                .setTitle('⚠️ Auto-Send Disabled')
                .setDescription(warningMsg)
                .addFields({
                    name: '💡 How to enable',
                    value: 'Run `/toggleautosend status:Enable` first, then configure these options.'
                })
                .setTimestamp();

            return ctx.interaction.editReply({ embeds: [warningEmbed] });
        }

        const channelEnabled = ctx.interaction.options.getString('channel') === 'enabled';
        const threadsEnabled = ctx.interaction.options.getString('threads') === 'enabled';

        if (!channelEnabled && !threadsEnabled) {
            const errorMsg = await ctx.t('commands.autosendoptions.error.bothDisabled')
                || '⚠️ You cannot disable both channel and threads. At least one must be enabled.';

            const errorEmbed = new EmbedBuilder()
                .setColor('#FFA500')
                .setTitle('⚠️ Invalid Configuration')
                .setDescription(errorMsg)
                .addFields({
                    name: '💡 Tip',
                    value: 'Enable at least one option (channel or threads) to receive codes automatically.'
                })
                .setTimestamp();

            return ctx.interaction.editReply({ embeds: [errorEmbed] });
        }

        await this.configStore.upsertSettings(ctx.guildId, {
            'autoSendOptions.channel': channelEnabled,
            'autoSendOptions.threads': threadsEnabled
        });

        const successMsg = await ctx.t('commands.autosendoptions.success')
            || '✅ Auto-send options have been updated successfully!';

        const behaviorText = channelEnabled && threadsEnabled
            ? 'Codes will be posted to both your main channel and forum threads.'
            : channelEnabled
                ? 'Codes will only be posted to your main channel.'
                : 'Codes will only be posted to your forum threads.';

        const successEmbed = new EmbedBuilder()
            .setColor('#00FF00')
            .setTitle('✅ Auto-Send Options Updated!')
            .setDescription(successMsg)
            .addFields(
                { name: '📢 Main Channel', value: channelEnabled ? '✅ Enabled' : '❌ Disabled', inline: true },
                { name: '🧵 Forum Threads', value: threadsEnabled ? '✅ Enabled' : '❌ Disabled', inline: true },
                { name: '💡 How it works', value: behaviorText, inline: false }
            )
            .setFooter({ text: `Server: ${ctx.guild.name}` })
            .setTimestamp();

        return ctx.interaction.editReply({ embeds: [successEmbed] });
    }
}

module.exports = new AutoSendOptionsCommand();
module.exports.AutoSendOptionsCommand = AutoSendOptionsCommand;

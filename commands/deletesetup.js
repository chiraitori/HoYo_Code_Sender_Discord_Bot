'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Config = require('../models/Config');
const Settings = require('../models/Settings');
const Language = require('../models/Language');
const languageManager = require('../utils/games/language');

class DeleteSetupCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({
            ConfigModel: Config,
            SettingsModel: Settings,
            LanguageModel: Language,
            languageManager
        })
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('deletesetup')
                .setDescription('Delete all bot configuration for this server'),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: false,
            errorKey: 'commands.deletesetup.error'
        });
        this.configStore = configStore;
    }

    async run(ctx) {
        // Load localized text BEFORE deleting language preferences
        const [
            loadingMessage,
            successMessage,
            noConfigMessage,
            deletedItemsHeader,
            configDeletedMsg,
            settingsDeletedMsg,
            langDeletedMsg
        ] = await Promise.all([
            ctx.t('commands.deletesetup.loading'),
            ctx.t('commands.deletesetup.success'),
            ctx.t('commands.deletesetup.noConfig'),
            ctx.t('commands.deletesetup.deletedItemsHeader'),
            ctx.t('commands.deletesetup.deletedConfig'),
            ctx.t('commands.deletesetup.deletedSettings'),
            ctx.t('commands.deletesetup.deletedLanguage')
        ]);

        await ctx.interaction.reply({ content: loadingMessage, flags: MessageFlags.Ephemeral });

        const { configResult, settingsResult, langResult } = await this.configStore.deleteAllGuildData(ctx.guildId);

        const deletedItems = [];
        if (configResult.deletedCount > 0) deletedItems.push(`• ${configDeletedMsg}`);
        if (settingsResult.deletedCount > 0) deletedItems.push(`• ${settingsDeletedMsg}`);
        if (langResult.deletedCount > 0) deletedItems.push(`• ${langDeletedMsg}`);

        const responseMessage = deletedItems.length > 0
            ? `**${successMessage}**\n\n**${deletedItemsHeader}**\n${deletedItems.join('\n')}`
            : noConfigMessage;

        await ctx.interaction.editReply({ content: responseMessage });
    }
}

module.exports = new DeleteSetupCommand();
module.exports.DeleteSetupCommand = DeleteSetupCommand;

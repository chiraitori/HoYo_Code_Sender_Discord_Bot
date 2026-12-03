'use strict';

const { SlashCommandBuilder } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Language = require('../models/Language');
const languageManager = require('../utils/games/language');

class SetLangCommand extends BaseCommand {
    constructor({ configStore = new GuildConfigStore({ LanguageModel: Language, languageManager }) } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('setlang')
                .setDescription('Set the bot language for this server')
                .addStringOption(option =>
                    option.setName('language')
                        .setDescription('Select language')
                        .setRequired(true)
                        .addChoices(
                            { name: 'English', value: 'en' },
                            { name: 'Japanese', value: 'jp' },
                            { name: 'Vietnamese', value: 'vi' }
                        )),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            errorKey: 'commands.setlang.error'
        });
        this.configStore = configStore;
    }

    async run(ctx) {
        const newLang = ctx.interaction.options.getString('language');
        await this.configStore.setLanguage(ctx.guildId, newLang);

        const successMessage = await ctx.t('commands.setlang.success', { language: newLang.toUpperCase() });
        await ctx.interaction.editReply({ content: successMessage });
    }
}

module.exports = new SetLangCommand();
module.exports.SetLangCommand = SetLangCommand;

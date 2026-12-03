'use strict';

const { SlashCommandBuilder } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const { defaultGameCatalog } = require('../utils/games/games');
const Settings = require('../models/Settings');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');

class FavGamesCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({ SettingsModel: Settings, cleanupDuplicates: removeOtherGuildRecords }),
        gameCatalog = defaultGameCatalog
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('favgames')
                .setDescription('Set which game codes you want to receive')
                .addBooleanOption(option =>
                    option.setName('enable_filter')
                        .setDescription('Enable game filtering')
                        .setRequired(true))
                .addBooleanOption(option =>
                    option.setName('genshin')
                        .setDescription('Receive Genshin Impact codes')
                        .setRequired(false))
                .addBooleanOption(option =>
                    option.setName('hsr')
                        .setDescription('Receive Honkai: Star Rail codes')
                        .setRequired(false))
                .addBooleanOption(option =>
                    option.setName('zzz')
                        .setDescription('Receive Zenless Zone Zero codes')
                        .setRequired(false))
                .addBooleanOption(option =>
                    option.setName('planet')
                        .setDescription('Receive Petit Planet codes')
                        .setRequired(false)),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            errorKey: 'commands.favgames.error'
        });
        this.configStore = configStore;
        this.gameCatalog = gameCatalog;
    }

    async run(ctx) {
        const enableFilter = ctx.interaction.options.getBoolean('enable_filter');
        const existingSettings = await this.configStore.findLatestSettings(ctx.guildId);
        const existingGames = existingSettings?.favoriteGames?.games || {};

        const gamesState = {};
        for (const profile of this.gameCatalog.list()) {
            const optionVal = ctx.interaction.options.getBoolean(profile.shortKey);
            const existingVal = profile.optInWhenFiltered
                ? existingGames[profile.dbKey] === true
                : existingGames[profile.dbKey] !== false;
            gamesState[profile.dbKey] = optionVal ?? (profile.optInWhenFiltered ? existingVal : true);
        }

        await this.configStore.upsertSettings(ctx.guildId, {
            favoriteGames: {
                enabled: enableFilter,
                games: gamesState
            }
        });

        const [successMessage, enabledText, disabledText, filterStatusMessage, gameStatusHeader, allGamesMessage, ...gameNames] =
            await Promise.all([
                ctx.t('commands.favgames.success'),
                ctx.t('common.enabled').then(v => v || 'ENABLED'),
                ctx.t('common.disabled').then(v => v || 'DISABLED'),
                ctx.t('commands.favgames.filterStatus', {
                    status: enableFilter
                        ? (await ctx.t('common.enabled') || 'ENABLED')
                        : (await ctx.t('common.disabled') || 'DISABLED')
                }),
                ctx.t('commands.favgames.gameStatusHeader'),
                ctx.t('commands.favgames.allGamesEnabled'),
                ...this.gameCatalog.list().map(p => ctx.t(`games.${p.dbKey}`).then(v => v || p.name))
            ]);

        let responseContent = `**${successMessage}**\n\n${filterStatusMessage}\n\n`;
        if (enableFilter) {
            responseContent += `**${gameStatusHeader}**\n`;
            this.gameCatalog.list().forEach((profile, index) => {
                const statusLabel = gamesState[profile.dbKey] ? enabledText : disabledText;
                responseContent += `• ${gameNames[index]}: ${statusLabel}\n`;
            });
        } else {
            responseContent += `*${allGamesMessage}*`;
        }

        await ctx.interaction.editReply({ content: responseContent });
    }
}

module.exports = new FavGamesCommand();
module.exports.FavGamesCommand = FavGamesCommand;

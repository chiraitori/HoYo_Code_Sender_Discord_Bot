'use strict';

const { SlashCommandBuilder, ChannelType, EmbedBuilder } = require('discord.js');
const { BaseCommand, ThreadValidator } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Config = require('../models/Config');
const Settings = require('../models/Settings');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');
const { defaultGameCatalog } = require('../utils/games/games');

class SetupGameCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({
            ConfigModel: Config,
            SettingsModel: Settings,
            cleanupDuplicates: removeOtherGuildRecords
        }),
        gameCatalog = defaultGameCatalog
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('setupgame')
                .setDescription('Register or configure a game role, forum thread, and notifications')
                .addStringOption(option =>
                    option.setName('game')
                        .setDescription('Select the game to register or configure')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Petit Planet', value: 'hyg' },
                            { name: 'Genshin Impact', value: 'genshin' },
                            { name: 'Honkai: Star Rail', value: 'hkrpg' },
                            { name: 'Zenless Zone Zero', value: 'nap' }
                        ))
                .addRoleOption(option =>
                    option.setName('role')
                        .setDescription('Role to mention for this game (optional)')
                        .setRequired(false))
                .addChannelOption(option =>
                    option.setName('thread')
                        .setDescription('Dedicated forum thread for this game (optional)')
                        .setRequired(false)
                        .addChannelTypes(ChannelType.PublicThread, ChannelType.PrivateThread))
                .addBooleanOption(option =>
                    option.setName('enabled')
                        .setDescription('Enable or disable notifications for this game (default: enabled)')
                        .setRequired(false)),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            errorKey: 'commands.setupgame.error.general'
        });
        this.configStore = configStore;
        this.gameCatalog = gameCatalog;
    }

    async buildErrorPayload(ctx) {
        const errorMessage = await ctx.t('commands.setupgame.error.general');
        return { content: `❌ ${errorMessage}` };
    }

    async run(ctx) {
        const { interaction } = ctx;
        const game = interaction.options.getString('game');
        const role = interaction.options.getRole('role');
        const thread = interaction.options.getChannel('thread');
        const enabledOption = interaction.options.getBoolean('enabled');
        const gameMeta = this.gameCatalog.get(game);

        if (!gameMeta) {
            return interaction.editReply({ content: await ctx.t('commands.setupgame.invalidGame') });
        }

        const [existingConfig, existingSettings] = await Promise.all([
            this.configStore.findLatestConfig(ctx.guildId),
            this.configStore.findLatestSettings(ctx.guildId)
        ]);

        if (!existingConfig?.channel && !thread) {
            return interaction.editReply({ content: await ctx.t('commands.setupgame.noSetup') });
        }

        if (thread) {
            if (!ThreadValidator.isThread(thread)) {
                return interaction.editReply({ content: `⚠️ ${await ctx.t('commands.setupgame.error.notThread')}` });
            }
            if (!(await ThreadValidator.hasBotThreadPermissions(ctx.guild, thread))) {
                return interaction.editReply({
                    content: `⚠️ ${await ctx.t('commands.setupgame.error.noThreadPermission')}`
                });
            }
        }

        const configSet = {};
        if (role) configSet[gameMeta.roleField] = role.id;
        if (thread) configSet[`forumThreads.${gameMeta.threadField}`] = thread.id;

        let savedConfig = existingConfig;
        if (Object.keys(configSet).length > 0 || !existingConfig) {
            ({ saved: savedConfig } = await this.configStore.upsertConfig(
                ctx.guildId,
                { $set: configSet, $setOnInsert: { guildId: ctx.guildId } },
                { setDefaultsOnInsert: true }
            ));
        }

        const prevFav = existingSettings?.favoriteGames;
        const prevGames = prevFav?.games || {};
        const targetEnabled = enabledOption ?? true;
        const shouldEnableFilter = Boolean(prevFav?.enabled) || enabledOption === false;

        const settingsSet = { 'favoriteGames.enabled': shouldEnableFilter };
        for (const profile of this.gameCatalog.list()) {
            settingsSet[`favoriteGames.games.${profile.dbKey}`] = profile.optInWhenFiltered
                ? prevGames[profile.dbKey] === true
                : prevGames[profile.dbKey] !== false;
        }
        settingsSet[`favoriteGames.games.${gameMeta.dbKey}`] = targetEnabled;
        if (thread) {
            settingsSet['autoSendOptions.threads'] = true;
        }

        await this.configStore.upsertSettings(
            ctx.guildId,
            { $set: settingsSet, $setOnInsert: { guildId: ctx.guildId } },
            { setDefaultsOnInsert: true }
        );

        const [
            gameName,
            successTitle,
            successDesc,
            statusLabel,
            roleLabel,
            destinationLabel,
            notSetLabel,
            enabledLabel,
            disabledLabel,
            testTipHeader,
            testTipText
        ] = await Promise.all([
            ctx.t(`games.${gameMeta.dbKey}`),
            ctx.t('commands.setupgame.successTitle', { game: gameMeta.name }),
            ctx.t('commands.setupgame.success', { game: gameMeta.name }),
            ctx.t('commands.setupgame.statusHeader'),
            ctx.t('commands.setupgame.roleHeader'),
            ctx.t('commands.setupgame.destinationHeader'),
            ctx.t('commands.setupgame.notSet'),
            ctx.t('common.enabled'),
            ctx.t('common.disabled'),
            ctx.t('commands.setupgame.tipHeader'),
            ctx.t('commands.setupgame.tipText', { game: gameMeta.name })
        ]);

        const activeRoleId = savedConfig?.[gameMeta.roleField] || null;
        const activeThreadId = savedConfig?.forumThreads?.[gameMeta.threadField] || null;
        const activeChannelId = savedConfig?.channel || null;

        const destinationParts = [];
        if (activeChannelId) destinationParts.push(`<#${activeChannelId}>`);
        if (activeThreadId) destinationParts.push(`🧵 <#${activeThreadId}>`);

        const embed = new EmbedBuilder()
            .setColor(targetEnabled ? gameMeta.color : '#808080')
            .setTitle(`${gameMeta.emoji} ${successTitle}`)
            .setDescription(successDesc.replace(gameMeta.name, gameName || gameMeta.name))
            .addFields(
                {
                    name: statusLabel,
                    value: targetEnabled ? `✅ **${enabledLabel}**` : `❌ **${disabledLabel}**`,
                    inline: true
                },
                {
                    name: roleLabel,
                    value: activeRoleId ? `<@&${activeRoleId}>` : notSetLabel,
                    inline: true
                },
                {
                    name: destinationLabel,
                    value: destinationParts.length > 0 ? destinationParts.join('\n') : notSetLabel,
                    inline: false
                },
                { name: testTipHeader, value: testTipText, inline: false }
            )
            .setFooter({ text: `Server: ${ctx.guild.name}` })
            .setTimestamp();

        return interaction.editReply({ embeds: [embed] });
    }
}

module.exports = new SetupGameCommand();
module.exports.SetupGameCommand = SetupGameCommand;

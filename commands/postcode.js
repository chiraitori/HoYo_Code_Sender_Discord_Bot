'use strict';

const {
    SlashCommandBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    PermissionFlagsBits,
    EmbedBuilder,
    MessageFlags
} = require('discord.js');
const { BaseCommand, ThreadValidator } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Config = require('../models/Config');
const Settings = require('../models/Settings');
const { getRoleMention } = require('../utils/guild/roleMention');
const { defaultGameCatalog } = require('../utils/games/games');

class PostCodeCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({ ConfigModel: Config, SettingsModel: Settings }),
        gameCatalog = defaultGameCatalog
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('postcode')
                .setDescription('Post redemption codes manually to your server notification channel')
                .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
            guildOnly: true,
            adminOnly: true,
            errorKey: 'commands.postcode.error'
        });
        this.configStore = configStore;
        this.gameCatalog = gameCatalog;
    }

    async run(ctx) {
        const modalTitle = await ctx.t('commands.postcode.modalTitle');
        const labels = await Promise.all([
            ctx.t('commands.postcode.inputLabels.games'),
            ctx.t('commands.postcode.inputLabels.code1'),
            ctx.t('commands.postcode.inputLabels.code2'),
            ctx.t('commands.postcode.inputLabels.code3'),
            ctx.t('commands.postcode.inputLabels.message')
        ]);

        const modal = new ModalBuilder()
            .setCustomId('postcodeModal')
            .setTitle(modalTitle);

        const inputs = [
            new TextInputBuilder().setCustomId('game').setLabel(labels[0]).setStyle(TextInputStyle.Short).setPlaceholder('genshin, hsr, zzz, planet').setRequired(true),
            new TextInputBuilder().setCustomId('code1').setLabel(labels[1]).setStyle(TextInputStyle.Short).setRequired(true),
            new TextInputBuilder().setCustomId('code2').setLabel(labels[2]).setStyle(TextInputStyle.Short).setRequired(false),
            new TextInputBuilder().setCustomId('code3').setLabel(labels[3]).setStyle(TextInputStyle.Short).setRequired(false),
            new TextInputBuilder().setCustomId('message').setLabel(labels[4]).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(1000)
        ];

        modal.addComponents(...inputs.map(input => new ActionRowBuilder().addComponents(input)));
        await ctx.interaction.showModal(modal);
    }

    async modalSubmit(interaction) {
        const ctx = this.createContext(interaction);
        try {
            if (!interaction.guild) {
                const dmError = await ctx.t('errors.dmNotAllowed', { command: 'postcode' });
                return interaction.reply({ content: dmError, flags: MessageFlags.Ephemeral });
            }

            if (!this.checkAdmin(interaction)) {
                return interaction.reply({
                    content: await ctx.t('commands.postcode.noPermission'),
                    flags: MessageFlags.Ephemeral
                });
            }

            const rawGame = interaction.fields.getTextInputValue('game').toLowerCase().trim();
            const profile = this.gameCatalog.get(rawGame);
            const code1 = interaction.fields.getTextInputValue('code1').trim().toUpperCase();
            const code2 = interaction.fields.getTextInputValue('code2').trim().toUpperCase();
            const code3 = interaction.fields.getTextInputValue('code3').trim().toUpperCase();
            const message = interaction.fields.getTextInputValue('message').trim();

            if (!profile) {
                const invalidGameMessage = await ctx.t('commands.postcode.invalidGame')
                    || 'Invalid game. Please use: genshin, hsr, zzz, or planet';
                return interaction.reply({ content: invalidGameMessage, flags: MessageFlags.Ephemeral });
            }

            if (!code1) {
                const noCodeMessage = await ctx.t('commands.postcode.noCode')
                    || 'At least one code is required.';
                return interaction.reply({ content: noCodeMessage, flags: MessageFlags.Ephemeral });
            }

            const codes = [...new Set([code1, code2, code3].filter(Boolean))];
            const settingsModel = this.configStore?.Settings;
            const canQuerySettings = typeof this.configStore?.findLatestSettings === 'function'
                && (!settingsModel?.db || settingsModel.db.readyState !== 0);
            const [config, settings] = await Promise.all([
                this.configStore.findLatestConfig(interaction.guild.id),
                canQuerySettings
                    ? this.configStore.findLatestSettings(interaction.guild.id)
                    : Promise.resolve(null)
            ]);

            const mainChannelId = typeof config?.channel === 'string' ? config.channel.trim() : '';
            const threadId = typeof config?.forumThreads?.[profile.threadField] === 'string'
                ? config.forumThreads[profile.threadField].trim()
                : '';

            if (!config || (!mainChannelId && !threadId)) {
                return interaction.reply({
                    content: await ctx.t('errors.noConfig'),
                    flags: MessageFlags.Ephemeral
                });
            }

            const sendToChannel = settings?.autoSendOptions?.channel !== false;
            const sendToThreads = settings?.autoSendOptions?.threads !== false;
            const candidateIds = [];
            if (sendToChannel && mainChannelId) {
                candidateIds.push(mainChannelId);
            }
            if (sendToThreads && threadId && !candidateIds.includes(threadId)) {
                candidateIds.push(threadId);
            }

            if (candidateIds.length === 0) {
                return interaction.reply({
                    content: await ctx.t('errors.noConfig'),
                    flags: MessageFlags.Ephemeral
                });
            }

            const botMember = interaction.guild.members.me
                || await interaction.guild.members.fetchMe().catch(() => null);
            const destinations = [];

            for (const destId of candidateIds) {
                const channel = interaction.guild.channels.cache.get(destId)
                    || await interaction.guild.channels.fetch(destId).catch(() => null);
                if (!channel || typeof channel.send !== 'function') {
                    continue;
                }

                const sendPerm = (ThreadValidator.isThread(channel) || channel.isThread?.())
                    ? PermissionFlagsBits.SendMessagesInThreads
                    : PermissionFlagsBits.SendMessages;
                const permissions = botMember ? channel.permissionsFor?.(botMember) : null;
                if (permissions && !permissions.has([
                    PermissionFlagsBits.ViewChannel,
                    sendPerm,
                    PermissionFlagsBits.EmbedLinks
                ])) {
                    continue;
                }

                destinations.push(channel);
            }

            if (destinations.length === 0) {
                return interaction.reply({
                    content: await ctx.t('errors.invalidChannel'),
                    flags: MessageFlags.Ephemeral
                });
            }

            const [baseEmbedTitle, postcodeButton, inGameRedeemText, messageLabel] = await Promise.all([
                ctx.t('commands.postcode.embedTitle', { game: profile.name }),
                ctx.t('commands.postcode.postcodeButton'),
                ctx.t('commands.listcodes.redeemInGame'),
                ctx.t('commands.postcode.messageLabel')
            ]);

            const embed = new EmbedBuilder()
                .setColor(0x0099FF)
                .setTitle(`${profile.emoji} ${baseEmbedTitle}`.trim())
                .setDescription(
                    codes
                        .map(code => `**${code}**\n${profile.formatRedeemAction(code, postcodeButton, inGameRedeemText)}`)
                        .join('\n\n')
                )
                .setTimestamp();

            if (message) {
                embed.addFields({ name: messageLabel, value: message });
            }

            const roleId = config[profile.roleField];
            const roleMention = getRoleMention(roleId);
            for (const dest of destinations) {
                await dest.send({
                    content: roleMention.content,
                    embeds: [embed],
                    allowedMentions: roleMention.allowedMentions
                });
            }

            await interaction.reply({
                content: await ctx.t('commands.postcode.success'),
                flags: MessageFlags.Ephemeral
            });
        } catch (error) {
            console.error('Error processing postcode:', error);
            await BaseCommand.safeEphemeralReply(interaction, {
                content: await ctx.t('commands.postcode.error')
            });
        }
    }
}

module.exports = new PostCodeCommand();
module.exports.PostCodeCommand = PostCodeCommand;

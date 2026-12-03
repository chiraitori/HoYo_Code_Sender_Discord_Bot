'use strict';

const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Config = require('../models/Config');
const Settings = require('../models/Settings');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');

class LivestreamCodeSetupCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({
            ConfigModel: Config,
            SettingsModel: Settings,
            cleanupDuplicates: removeOtherGuildRecords
        })
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('livestreamcodesetup')
                .setDescription('Configure a separate channel for livestream codes and announcements')
                .addStringOption(option =>
                    option.setName('action')
                        .setDescription('Action to perform')
                        .addChoices(
                            { name: 'Set Channel', value: 'set' },
                            { name: 'Remove (use main channel)', value: 'remove' },
                            { name: 'View Current', value: 'view' },
                            { name: 'Enable Announcement', value: 'announcement_enable' },
                            { name: 'Disable Announcement', value: 'announcement_disable' }
                        )
                        .setRequired(true))
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('Channel for livestream code notifications (leave empty to use main channel)')
                        .setRequired(false)),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            noPermissionKey: 'commands.setup.noPermission'
        });
        this.configStore = configStore;
    }

    async buildErrorPayload(ctx, error) {
        const [title, desc, footer] = await Promise.all([
            ctx.t('commands.livestreamcodesetup.errorTitle'),
            ctx.t('commands.livestreamcodesetup.errorDescription'),
            ctx.t('commands.livestreamcodesetup.errorFooter')
        ]);
        const embed = new EmbedBuilder()
            .setColor('#FF0000')
            .setTitle(title)
            .setDescription(desc)
            .addFields({ name: 'Error Details', value: `\`\`\`${error.message}\`\`\`` })
            .setFooter({ text: footer })
            .setTimestamp();
        return { embeds: [embed] };
    }

    async run(ctx) {
        const action = ctx.interaction.options.getString('action');
        const channel = ctx.interaction.options.getChannel('channel');
        const t = (key, replacements = {}) => ctx.t(`commands.livestreamcodesetup.${key}`, replacements);

        const config = await this.configStore.findLatestConfig(ctx.guildId);
        let settings = await this.configStore.findLatestSettings(ctx.guildId);

        if (!config) {
            const errorEmbed = new EmbedBuilder()
                .setColor('#FF5555')
                .setTitle(await t('setupRequiredTitle'))
                .setDescription(await t('setupRequired'))
                .setFooter({ text: `Server: ${ctx.guild.name}` })
                .setTimestamp();
            return ctx.interaction.editReply({ embeds: [errorEmbed] });
        }

        if (!settings) {
            ({ saved: settings } = await this.configStore.upsertSettings(
                ctx.guildId,
                { $setOnInsert: { guildId: ctx.guildId } },
                { setDefaultsOnInsert: true }
            ));
        }

        if (action === 'view') {
            return ctx.interaction.editReply({ embeds: [await this.buildViewEmbed(ctx, t, config, settings)] });
        }

        if (action === 'remove') {
            await this.configStore.upsertConfig(ctx.guildId, { $unset: { livestreamChannel: '' } }, { upsert: false });
            const removeEmbed = new EmbedBuilder()
                .setColor('#00FF00')
                .setTitle(await t('removedTitle'))
                .setDescription(await t('removedDescription'))
                .addFields({
                    name: await t('mainChannel'),
                    value: config.channel ? `<#${config.channel}>` : await t('notConfigured')
                })
                .setFooter({ text: `Server: ${ctx.guild.name}` })
                .setTimestamp();
            return ctx.interaction.editReply({ embeds: [removeEmbed] });
        }

        if (action === 'announcement_enable' || action === 'announcement_disable') {
            const enabled = action === 'announcement_enable';
            await this.configStore.upsertSettings(
                ctx.guildId,
                {
                    $set: { livestreamAnnouncementsEnabled: enabled },
                    $setOnInsert: { guildId: ctx.guildId }
                },
                { setDefaultsOnInsert: true }
            );
            const announcementEmbed = new EmbedBuilder()
                .setColor(enabled ? '#00FF00' : '#FF5555')
                .setTitle(await t(enabled ? 'announcementEnabledTitle' : 'announcementDisabledTitle'))
                .setDescription(await t(enabled ? 'announcementEnabledDescription' : 'announcementDisabledDescription'))
                .setFooter({ text: `Server: ${ctx.guild.name}` })
                .setTimestamp();
            return ctx.interaction.editReply({ embeds: [announcementEmbed] });
        }

        if (action === 'set') {
            if (!channel || !channel.isTextBased?.() || typeof channel.send !== 'function') {
                const errorEmbed = new EmbedBuilder()
                    .setColor('#FF5555')
                    .setTitle(await t('channelRequiredTitle'))
                    .setDescription(await t('channelRequired'))
                    .setFooter({ text: `Server: ${ctx.guild.name}` })
                    .setTimestamp();
                return ctx.interaction.editReply({ embeds: [errorEmbed] });
            }

            const botMember = ctx.guild.members.me
                || await ctx.guild.members.fetchMe().catch(() => null);
            const sendPerm = channel.isThread?.()
                ? PermissionFlagsBits.SendMessagesInThreads
                : PermissionFlagsBits.SendMessages;
            const channelPerms = botMember ? channel.permissionsFor?.(botMember) : null;
            if (!channelPerms || !channelPerms.has([
                PermissionFlagsBits.ViewChannel,
                sendPerm,
                PermissionFlagsBits.EmbedLinks
            ])) {
                const errorEmbed = new EmbedBuilder()
                    .setColor('#FF5555')
                    .setTitle(await t('insufficientPermissionsTitle'))
                    .setDescription(await t('insufficientPermissions', { channel }))
                    .addFields({
                        name: await t('requiredPermissions'),
                        value: await t('requiredPermissionsValue')
                    })
                    .setFooter({ text: `Server: ${ctx.guild.name}` })
                    .setTimestamp();
                return ctx.interaction.editReply({ embeds: [errorEmbed] });
            }

            await this.configStore.upsertConfig(ctx.guildId, { livestreamChannel: channel.id }, { upsert: false });

            const successEmbed = new EmbedBuilder()
                .setColor('#00FF00')
                .setTitle(await t('configuredTitle'))
                .setDescription(await t('configuredDescription'))
                .addFields(
                    {
                        name: await t('livestreamCodes'),
                        value: `${channel}\n${await ctx.t('commands.setup.channelValidation')}`,
                        inline: true
                    },
                    {
                        name: await t('regularCodes'),
                        value: config.channel ? `<#${config.channel}>` : await t('notConfigured'),
                        inline: true
                    },
                    { name: await t('whatHappensNow'), value: await t('whatHappensNowValue') }
                )
                .setFooter({ text: `Server: ${ctx.guild.name}` })
                .setTimestamp();

            return ctx.interaction.editReply({ embeds: [successEmbed] });
        }
    }

    async buildViewEmbed(ctx, t, config, settings) {
        const currentChannel = config.livestreamChannel
            ? `<#${config.livestreamChannel}>`
            : await t('usingMainChannel', {
                channel: config.channel ? `<#${config.channel}>` : await t('notConfigured')
            });
        const announcementsEnabled = settings.livestreamAnnouncementsEnabled !== false;

        return new EmbedBuilder()
            .setColor('#3498db')
            .setTitle(await t('title'))
            .addFields(
                { name: await t('currentSetting'), value: currentChannel },
                {
                    name: await t('behavior'),
                    value: config.livestreamChannel ? await t('dedicatedBehavior') : await t('mainBehavior')
                },
                {
                    name: await t('announcementStatus'),
                    value: announcementsEnabled ? await t('announcementEnabled') : await t('announcementDisabled')
                }
            )
            .setFooter({ text: `Server: ${ctx.guild.name}` })
            .setTimestamp();
    }
}

module.exports = new LivestreamCodeSetupCommand();
module.exports.LivestreamCodeSetupCommand = LivestreamCodeSetupCommand;

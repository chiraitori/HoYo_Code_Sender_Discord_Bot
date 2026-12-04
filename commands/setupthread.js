'use strict';

const { SlashCommandBuilder, ChannelType, EmbedBuilder } = require('discord.js');
const { BaseCommand, ThreadValidator } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const Config = require('../models/Config');
const Settings = require('../models/Settings');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');
const { defaultGameCatalog } = require('../utils/games/games');

class SetupThreadCommand extends BaseCommand {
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
                .setName('setupthread')
                .setDescription('Configure forum threads for each game to post codes')
                .addChannelOption(option =>
                    option.setName('genshin_thread')
                        .setDescription('Forum thread for Genshin Impact codes (optional)')
                        .setRequired(false)
                        .addChannelTypes(ChannelType.PublicThread, ChannelType.PrivateThread))
                .addChannelOption(option =>
                    option.setName('hsr_thread')
                        .setDescription('Forum thread for Honkai: Star Rail codes (optional)')
                        .setRequired(false)
                        .addChannelTypes(ChannelType.PublicThread, ChannelType.PrivateThread))
                .addChannelOption(option =>
                    option.setName('zzz_thread')
                        .setDescription('Forum thread for Zenless Zone Zero codes (optional)')
                        .setRequired(false)
                        .addChannelTypes(ChannelType.PublicThread, ChannelType.PrivateThread))
                .addChannelOption(option =>
                    option.setName('planet_thread')
                        .setDescription('Forum thread for Petit Planet codes (optional)')
                        .setRequired(false)
                        .addChannelTypes(ChannelType.PublicThread, ChannelType.PrivateThread))
                .addRoleOption(option =>
                    option.setName('genshin_role')
                        .setDescription('Role to mention for Genshin Impact (optional, uses /setup or /setupgame role if not set)')
                        .setRequired(false))
                .addRoleOption(option =>
                    option.setName('hsr_role')
                        .setDescription('Role to mention for Honkai: Star Rail (optional, uses /setup or /setupgame role if not set)')
                        .setRequired(false))
                .addRoleOption(option =>
                    option.setName('zzz_role')
                        .setDescription('Role to mention for Zenless Zone Zero (optional, uses /setup or /setupgame role if not set)')
                        .setRequired(false))
                .addRoleOption(option =>
                    option.setName('planet_role')
                        .setDescription('Role to mention for Petit Planet (optional, uses /setup or /setupgame role if not set)')
                        .setRequired(false)),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            deferAfterAdminCheck: false
        });
        this.configStore = configStore;
        this.gameCatalog = gameCatalog;
    }

    async buildErrorPayload(ctx) {
        const errorMsg = await ctx.t('commands.setupthread.error.general')
            || 'An error occurred while setting up the forum thread.';
        return { content: `❌ ${errorMsg}` };
    }

    async run(ctx) {
        const { interaction } = ctx;
        const allOptions = this.gameCatalog.list().map(profile => ({
            profile,
            thread: interaction.options.getChannel(`${profile.threadField}_thread`),
            role: interaction.options.getRole(`${profile.threadField}_role`)
        }));
        const entries = allOptions.filter(entry => Boolean(entry.thread));

        if (entries.length === 0) {
            const noThreadsEmbed = new EmbedBuilder()
                .setColor('#FFAA00')
                .setTitle('⚠️ No Forum Threads Selected')
                .setDescription(
                    'Please select at least one forum thread (`genshin_thread`, `hsr_thread`, `zzz_thread`, or `planet_thread`), or use `/setupgame` to configure a single game.'
                )
                .setTimestamp();
            return interaction.editReply({ embeds: [noThreadsEmbed] });
        }

        for (const { thread, profile } of entries) {
            if (!ThreadValidator.isThread(thread)) {
                const errorMsg = await ctx.t('commands.setupthread.error.notThread')
                    || `The selected channel for ${profile.name} is not a thread. Please select a forum thread.`;
                const errorEmbed = new EmbedBuilder()
                    .setColor('#FF5555')
                    .setTitle('⚠️ Invalid Channel Type')
                    .setDescription(errorMsg)
                    .addFields({
                        name: '💡 Tip',
                        value: 'Make sure you select threads from a forum channel, not regular text channels.'
                    })
                    .setTimestamp();
                return interaction.editReply({ embeds: [errorEmbed] });
            }

            if (!(await ThreadValidator.hasBotThreadPermissions(ctx.guild, thread))) {
                const errorMsg = await ctx.t('commands.setupthread.error.noPermission')
                    || `I don't have permission to send messages in the ${profile.name} thread.`;
                const errorEmbed = new EmbedBuilder()
                    .setColor('#FF5555')
                    .setTitle('⚠️ Missing Permissions')
                    .setDescription(errorMsg)
                    .addFields({
                        name: 'Required Permissions',
                        value: '• View Channel\n• Send Messages in Threads\n• Embed Links'
                    })
                    .setFooter({ text: 'Please check bot permissions and try again' })
                    .setTimestamp();
                return interaction.editReply({ embeds: [errorEmbed] });
            }
        }

        const updateData = {};
        const settingsUpdate = {
            autoSendEnabled: true,
            'autoSendOptions.threads': true
        };
        for (const { profile, thread, role } of allOptions) {
            if (thread) {
                updateData[`forumThreads.${profile.threadField}`] = thread.id;
            }
            if (role) {
                updateData[profile.roleField] = role.id;
            }
            if (profile.optInWhenFiltered && (thread || role)) {
                settingsUpdate[`favoriteGames.games.${profile.dbKey}`] = true;
            }
        }

        await Promise.all([
            this.configStore.upsertConfig(
                ctx.guildId,
                { $set: updateData, $setOnInsert: { guildId: ctx.guildId } }
            ),
            this.configStore.upsertSettings(
                ctx.guildId,
                { $set: settingsUpdate, $setOnInsert: { guildId: ctx.guildId } }
            )
        ]);

        const successMsg = await ctx.t('commands.setupthread.success') || '✅ Forum threads configured successfully!';
        const successEmbed = new EmbedBuilder()
            .setColor('#00FF00')
            .setTitle('✅ Forum Threads Setup Complete!')
            .setDescription(successMsg)
            .addFields(
                ...entries.map(({ profile, thread, role }) => ({
                    name: `${profile.emoji} ${profile.name}`,
                    value: `Thread: <#${thread.id}>\nRole: ${role || (profile.optInWhenFiltered ? '*(uses /setup or /setupgame role)*' : '*(uses /setup role)*')}`,
                    inline: true
                })),
                {
                    name: '🤖 Auto-Send Status',
                    value: '✅ Auto-send is now **ENABLED** and will post codes to these threads automatically',
                    inline: false
                },
                {
                    name: '💡 Note',
                    value: 'Roles are optional. You can also use `/setupgame` anytime to configure a single game (including Petit Planet).',
                    inline: false
                }
            )
            .setFooter({ text: `Server: ${ctx.guild.name}` })
            .setTimestamp();

        return interaction.editReply({ embeds: [successEmbed] });
    }
}

module.exports = new SetupThreadCommand();
module.exports.SetupThreadCommand = SetupThreadCommand;

'use strict';

const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const { validateChannel } = require('../utils/guild/channelValidator');
const { getRoleMention } = require('../utils/guild/roleMention');
const { defaultGameCatalog } = require('../utils/games/games');
const Config = require('../models/Config');
const Settings = require('../models/Settings');

const SAMPLE_CODES_BY_GAME = Object.freeze({
    genshin: [
        { code: 'GENSHINDEMO123', rewards: 'Primogems ×60, Mora ×10000' },
        { code: 'GSDEMO456', rewards: 'Hero\'s Wit ×5, Mystic Enhancement Ore ×10' }
    ],
    hkrpg: [
        { code: 'HSRDEMO123', rewards: 'Stellar Jade ×60, Credits ×10000' },
        { code: 'HSRDEMO456', rewards: 'Traveler\'s Guide ×5, Refined Aether ×10' }
    ],
    nap: [
        { code: 'ZZZDEMO123', rewards: 'Poly ×60, Master Tapes ×10000' },
        { code: 'ZZZDEMO456', rewards: 'Level Up Material ×5, Weapon Enhancement Material ×10' }
    ],
    hyg: [
        { code: 'PTPLDEMO123', rewards: 'Curio Sea Whistle ×10' },
        { code: 'PTPLDEMO456', rewards: 'Curio Sea Whistle ×5' }
    ]
});

class DemoAutoSendCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({ ConfigModel: Config, SettingsModel: Settings }),
        channelValidator = validateChannel,
        gameCatalog = defaultGameCatalog
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('demoautosend')
                .setDescription('Send sample code notifications to test your channel setup')
                .addStringOption(option =>
                    option.setName('game')
                        .setDescription('Select game for demo codes')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Genshin Impact', value: 'genshin' },
                            { name: 'Honkai: Star Rail', value: 'hkrpg' },
                            { name: 'Zenless Zone Zero', value: 'nap' },
                            { name: 'Petit Planet', value: 'hyg' },
                            { name: 'All Games', value: 'all' }
                        )),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true,
            errorKey: 'commands.demoautosend.error'
        });
        this.configStore = configStore;
        this.channelValidator = channelValidator;
        this.gameCatalog = gameCatalog;
    }

    async buildErrorPayload(ctx, error) {
        const errorMessage = await ctx.t('commands.demoautosend.error')
            || 'An error occurred while sending demo codes.';
        return { content: `${errorMessage}\n\`\`\`${error.message}\`\`\`` };
    }

    async run(ctx) {
        const { interaction } = ctx;
        const [config, settings] = await Promise.all([
            this.configStore.findLatestConfig(ctx.guildId),
            this.configStore.findLatestSettings(ctx.guildId)
        ]);
        const mainChannelId = typeof config?.channel === 'string' ? config.channel.trim() : '';
        const hasAnyThread = this.gameCatalog.list().some(
            profile => typeof config?.forumThreads?.[profile.threadField] === 'string'
                && config.forumThreads[profile.threadField].trim().length > 0
        );

        if (!config || (!mainChannelId && !hasAnyThread)) {
            const noConfigMessage = await ctx.t('commands.demoautosend.noConfig')
                || 'Bot is not set up yet! Please use `/setup` or `/setupgame` first to configure a channel or forum thread.';
            return interaction.editReply({ content: noConfigMessage });
        }

        const sendToChannel = settings?.autoSendOptions?.channel !== false;
        const sendToThreads = settings?.autoSendOptions?.threads !== false;
        const selectedGame = interaction.options.getString('game');
        const profiles = selectedGame === 'all'
            ? this.gameCatalog.list()
            : [this.gameCatalog.get(selectedGame)].filter(Boolean);

        const hasTargetedThread = profiles.some(
            profile => typeof config?.forumThreads?.[profile.threadField] === 'string'
                && config.forumThreads[profile.threadField].trim().length > 0
        );

        let channel = null;
        if (sendToChannel && mainChannelId) {
            const validationResult = await this.channelValidator(ctx.client, ctx.guildId);
            if (!validationResult.isValid) {
                if (!sendToThreads || !hasTargetedThread) {
                    const channelErrorMsg = await ctx.t('commands.demoautosend.channelError')
                        || 'Cannot send messages to the configured channel:';
                    return interaction.editReply({ content: `${channelErrorMsg} ${validationResult.error}` });
                }
            } else {
                channel = validationResult.channel || ctx.client.channels.cache.get(mainChannelId);
            }
        }

        const botMember = ctx.guild.members.me
            || await ctx.guild.members.fetchMe().catch(() => null);

        const [redeemText, inGameRedeemText, noticeTitle, noticeText, supportMsg] = await Promise.all([
            ctx.t('commands.listcodes.redeemButton').then(v => v || 'Redeem'),
            ctx.t('commands.listcodes.redeemInGame').then(v => v || 'In-game: Settings → Account → Redemption Code'),
            ctx.t('commands.demoautosend.notice').then(v => v || '⚠️ Demo Notice'),
            ctx.t('commands.demoautosend.noticeText').then(
                v => v || 'These are demo codes for testing purposes only. They will not work in-game.'
            ),
            ctx.supportFooter()
        ]);

        const sentMessages = [];
        let successCount = 0;

        for (const profile of profiles) {
            const baseTitle = await ctx.t('commands.demoautosend.title', { game: profile.name })
                || `🔔 Demo ${profile.name} Codes!`;
            const samples = SAMPLE_CODES_BY_GAME[profile.dbKey] || [];
            const descriptions = await Promise.all(samples.map(async code => {
                const rewardString = await ctx.reward(code.rewards) || `Reward: ${code.rewards}`;
                const redeemAction = profile.formatRedeemAction(code.code, redeemText, inGameRedeemText);
                return `**${code.code}** (DEMO)\n${redeemAction}\n└ ${rewardString}`;
            }));

            const embed = new EmbedBuilder()
                .setColor('#FF9900')
                .setTitle(`${profile.emoji} ${baseTitle}`.trim())
                .setDescription(descriptions.join('\n\n'))
                .setFooter({
                    text: supportMsg,
                    iconURL: ctx.client.user.displayAvatarURL()
                })
                .setTimestamp()
                .addFields({ name: noticeTitle, value: noticeText });

            const roleId = config[profile.roleField];
            const roleMention = getRoleMention(roleId);

            if (sendToChannel && channel) {
                try {
                    const sentMessage = await channel.send({
                        content: roleMention.content,
                        embeds: [embed],
                        allowedMentions: roleMention.allowedMentions
                    });
                    successCount++;
                    sentMessages.push(`${profile.name} (Channel): <${sentMessage.url}>`);
                } catch (error) {
                    console.error(`[DemoAutoSend] Error sending to channel for ${profile.dbKey}:`, error);
                    sentMessages.push(`${profile.name} (Channel): ❌ Failed`);
                }
            }

            const threadId = typeof config.forumThreads?.[profile.threadField] === 'string'
                ? config.forumThreads[profile.threadField].trim()
                : '';
            if (sendToThreads && threadId && (!sendToChannel || threadId !== mainChannelId)) {
                try {
                    const thread = await ctx.client.channels?.fetch?.(threadId).catch(() => null)
                        || await ctx.guild?.channels?.fetch?.(threadId).catch(() => null);
                    if (thread) {
                        const permissions = botMember ? thread.permissionsFor?.(botMember) : null;
                        if (permissions && permissions.has([
                            PermissionFlagsBits.ViewChannel,
                            PermissionFlagsBits.SendMessagesInThreads,
                            PermissionFlagsBits.EmbedLinks
                        ])) {
                            const sentMessage = await thread.send({
                                content: roleMention.content,
                                embeds: [embed],
                                allowedMentions: roleMention.allowedMentions
                            });
                            successCount++;
                            sentMessages.push(`${profile.name} (Thread): <${sentMessage.url}>`);
                        } else {
                            console.log(`[DemoAutoSend] Missing permissions for ${profile.dbKey} thread`);
                            sentMessages.push(`${profile.name} (Thread): ❌ Missing permissions`);
                        }
                    } else {
                        console.log(`[DemoAutoSend] Thread not found for ${profile.dbKey}`);
                        sentMessages.push(`${profile.name} (Thread): ❌ Not found`);
                    }
                } catch (error) {
                    console.error(`[DemoAutoSend] Error sending to thread for ${profile.dbKey}:`, error);
                    sentMessages.push(`${profile.name} (Thread): ❌ Error - ${error.message}`);
                }
            }
        }

        if (sentMessages.length === 0) {
            return interaction.editReply({
                content: '⚠️ No active channel or forum thread destination is configured/enabled for the selected game. Run `/setup`, `/setupgame`, or `/autosendoptions` to enable one.'
            });
        }

        const successMessage = await ctx.t('commands.demoautosend.success', { count: successCount })
            || `Successfully sent demo codes for ${successCount} destination(s)!`;

        return interaction.editReply({ content: `${successMessage}\n\n${sentMessages.join('\n')}` });
    }
}

module.exports = new DemoAutoSendCommand();
module.exports.DemoAutoSendCommand = DemoAutoSendCommand;

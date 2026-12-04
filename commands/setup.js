'use strict';

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const { validateChannel } = require('../utils/guild/channelValidator');
const { removeOtherGuildRecords } = require('../utils/guild/guildRecords');
const { defaultGameCatalog } = require('../utils/games/games');
const Config = require('../models/Config');
const Settings = require('../models/Settings');

class SetupCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({
            ConfigModel: Config,
            SettingsModel: Settings,
            cleanupDuplicates: removeOtherGuildRecords
        }),
        channelValidator = validateChannel,
        gameCatalog = defaultGameCatalog
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('setup')
                .setDescription('Configure roles and channel for code notifications')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('Channel for code notifications')
                        .setRequired(true))
                .addBooleanOption(option =>
                    option.setName('auto_send')
                        .setDescription('Enable automatic code sending')
                        .setRequired(true))
                .addRoleOption(option =>
                    option.setName('genshin_role')
                        .setDescription('Role for Genshin Impact notifications (optional)')
                        .setRequired(false))
                .addRoleOption(option =>
                    option.setName('hsr_role')
                        .setDescription('Role for Honkai: Star Rail notifications (optional)')
                        .setRequired(false))
                .addRoleOption(option =>
                    option.setName('zzz_role')
                        .setDescription('Role for Zenless Zone Zero notifications (optional)')
                        .setRequired(false))
                .addRoleOption(option =>
                    option.setName('planet_role')
                        .setDescription('Role for Petit Planet notifications (optional)')
                        .setRequired(false)),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true
        });
        this.configStore = configStore;
        this.channelValidator = channelValidator;
        this.gameCatalog = gameCatalog;
    }

    async buildErrorPayload(ctx, error) {
        const errorMessage = await ctx.t('errors.general');
        const embed = new EmbedBuilder()
            .setColor('#FF0000')
            .setTitle('❌ ' + errorMessage)
            .setDescription('There was an error setting up the bot configuration.')
            .addFields({ name: 'Error Details', value: `\`\`\`${error.message}\`\`\`` })
            .setFooter({ text: 'Please try again or contact support if the problem persists.' })
            .setTimestamp();
        return { embeds: [embed] };
    }

    async run(ctx) {
        const { interaction } = ctx;
        const channel = interaction.options.getChannel('channel');
        const enableAutoSend = interaction.options.getBoolean('auto_send');
        const roleSelections = this.gameCatalog.list().map(profile => ({
            profile,
            role: interaction.options.getRole(`${profile.threadField}_role`)
        }));

        const validationResult = await this.channelValidator(
            ctx.client,
            ctx.guildId,
            { channelId: channel.id, persistStatus: false }
        );

        if (!validationResult.isValid) {
            const channelErrorMsg = await ctx.t('commands.setup.error.channelValidation') || 'Channel validation failed';
            const errorEmbed = new EmbedBuilder()
                .setColor('#FF5555')
                .setTitle('⚠️ ' + channelErrorMsg)
                .setDescription(`**${validationResult.error}**\n\nPlease choose a different channel where the bot has proper permissions.`)
                .addFields({
                    name: 'Required Permissions',
                    value: '• View Channel\n• Send Messages\n• Embed Links\n• Attach Files\n• Use External Emojis'
                })
                .setFooter({ text: `Server: ${ctx.guild.name}` })
                .setTimestamp();
            return interaction.editReply({ embeds: [errorEmbed] });
        }

        const configUpdate = {
            channel: channel.id,
            'notifications.channelMissing.notified': false,
            'notifications.channelMissing.lastNotified': null,
            'notifications.permissionMissing.notified': false,
            'notifications.permissionMissing.lastNotified': null,
            'notifications.permissionMissing.permission': null
        };

        const settingsUpdate = {
            autoSendEnabled: enableAutoSend,
            'channelStatus.isInvalid': false,
            'channelStatus.lastError': null,
            'channelStatus.lastChecked': new Date()
        };

        for (const { profile, role } of roleSelections) {
            if (role) {
                configUpdate[profile.roleField] = role.id;
                if (profile.optInWhenFiltered) {
                    settingsUpdate[`favoriteGames.games.${profile.dbKey}`] = true;
                }
            }
        }

        const [{ saved: savedConfig, removed: removedConfigs }, { removed: removedSettings }] = await Promise.all([
            this.configStore.upsertConfig(
                ctx.guildId,
                { $set: configUpdate, $setOnInsert: { guildId: ctx.guildId } },
                { setDefaultsOnInsert: true }
            ),
            this.configStore.upsertSettings(
                ctx.guildId,
                { $set: settingsUpdate, $setOnInsert: { guildId: ctx.guildId } },
                { setDefaultsOnInsert: true }
            )
        ]);

        if (removedConfigs || removedSettings) {
            console.log(
                `[Setup] Removed duplicate rows for guild ${ctx.guildId}: `
                + `${removedConfigs} config, ${removedSettings} settings`
            );
        }

        const [
            successMessage,
            readyMessage,
            rolesHeader,
            channelHeader,
            autoSendHeader,
            channelValidMsg,
            autoSendStatus,
            demoTipHeader,
            demoTipText,
            ...localizedNames
        ] = await Promise.all([
            ctx.t('commands.setup.success').then(v => v || 'Server configuration completed successfully!'),
            ctx.t('commands.setup.readyMessage').then(v => v || 'Your server is now ready to receive code notifications!'),
            ctx.t('commands.setup.rolesHeader').then(v => v || '🎭 Notification Roles'),
            ctx.t('commands.setup.channelHeader').then(v => v || '📣 Notification Channel'),
            ctx.t('commands.setup.autoSendHeader').then(v => v || '⚙️ Auto-send Feature'),
            ctx.t('commands.setup.channelValidation').then(v => v || '✅ Channel validated successfully! Bot can send messages here.'),
            ctx.t(enableAutoSend ? 'common.enabled' : 'common.disabled').then(v => v || (enableAutoSend ? 'ENABLED' : 'DISABLED')),
            ctx.t('commands.setup.demoTipHeader').then(v => v || '💡 Testing Tip'),
            ctx.t('commands.setup.demoTipText').then(v => v || 'You can test your setup right away by using the `/demoautosend` command to send demo notification messages.'),
            ...this.gameCatalog.list().map(p => ctx.t(`games.${p.dbKey}`).then(v => v || p.name))
        ]);

        const roleLines = roleSelections
            .map(({ profile, role }, index) => {
                const roleDisplay = role || (savedConfig?.[profile.roleField] ? `<@&${savedConfig[profile.roleField]}>` : null);
                return roleDisplay ? `${profile.emoji} ${localizedNames[index]}: ${roleDisplay}` : null;
            })
            .filter(Boolean)
            .join('\n') || '*(No ping roles selected — you can add roles anytime with `/setup` or `/setupgame`)*';

        const successEmbed = new EmbedBuilder()
            .setColor('#00FF00')
            .setTitle('✅ ' + successMessage)
            .setDescription(readyMessage)
            .addFields(
                { name: rolesHeader, value: roleLines },
                { name: channelHeader, value: `${channel}\n${channelValidMsg}` },
                { name: autoSendHeader, value: autoSendStatus },
                { name: demoTipHeader, value: demoTipText }
            )
            .setTimestamp()
            .setFooter({ text: `Server: ${ctx.guild.name}` });

        return interaction.editReply({ embeds: [successEmbed] });
    }
}

module.exports = new SetupCommand();
module.exports.SetupCommand = SetupCommand;

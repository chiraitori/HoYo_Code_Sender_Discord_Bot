'use strict';

const { ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const defaultLanguageManager = require('../games/language');
const { hasAdminPermission } = require('../discord/permissions');
const { handleDMRestriction } = require('../discord/dmHandler');

const THREAD_CHANNEL_TYPES = new Set([
    ChannelType.PublicThread,
    ChannelType.PrivateThread,
    ChannelType.AnnouncementThread
]);

/**
 * Per-execution helper wrapping Discord interaction & localization lookups.
 */
class CommandContext {
    constructor(interaction, languageManager = defaultLanguageManager) {
        this.interaction = interaction;
        this.guildId = interaction.guildId || null;
        this.guild = interaction.guild || null;
        this.client = interaction.client;
        this.languageManager = languageManager;
    }

    t(key, replacements = {}) {
        return this.languageManager.getString(key, this.guildId, replacements);
    }

    reward(rewardStr) {
        return this.languageManager.getRewardString(rewardStr, this.guildId);
    }

    supportFooter() {
        return this.languageManager.getSupportFooter(this.guildId);
    }
}

/**
 * Shared thread permission & type validator used across setup/posting commands.
 */
class ThreadValidator {
    static isThread(channel) {
        return Boolean(channel && THREAD_CHANNEL_TYPES.has(channel.type));
    }

    static async hasBotThreadPermissions(guild, thread) {
        if (!thread || !guild) return false;
        const botMember = guild.members?.me
            || (typeof guild.members?.fetchMe === 'function' ? await guild.members.fetchMe().catch(() => null) : null);
        const permissions = botMember ? thread.permissionsFor?.(botMember) : null;
        return Boolean(
            permissions && permissions.has([
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessagesInThreads,
                PermissionFlagsBits.EmbedLinks
            ])
        );
    }
}

/**
 * Template-Method base class for slash commands enforcing consistent DM guards,
 * admin permission checks, deferral, and safe ephemeral error boundaries.
 */
class BaseCommand {
    constructor({
        data,
        guildOnly = false,
        adminOnly = false,
        deferEphemeral = false,
        deferAfterAdminCheck = true,
        noPermissionKey = null,
        errorKey = 'errors.general',
        languageManager = defaultLanguageManager,
        checkAdmin = hasAdminPermission,
        dmGuard = handleDMRestriction
    }) {
        this.data = data;
        this.guildOnly = guildOnly;
        this.adminOnly = adminOnly;
        this.deferEphemeral = deferEphemeral;
        this.deferAfterAdminCheck = deferAfterAdminCheck;
        this.noPermissionKey = noPermissionKey;
        this.errorKey = errorKey;
        this.languageManager = languageManager;
        this.checkAdmin = checkAdmin;
        this.dmGuard = dmGuard;

        this.execute = this.execute.bind(this);
        if (typeof this.modalSubmit === 'function') {
            this.modalSubmit = this.modalSubmit.bind(this);
        }
    }

    static async safeEphemeralReply(interaction, payload) {
        const safePayload = typeof payload === 'string' ? { content: payload } : payload;
        if (interaction.deferred || interaction.replied) {
            return interaction.editReply({
                content: safePayload.content,
                embeds: safePayload.embeds,
                components: safePayload.components
            });
        }
        return interaction.reply({ ...safePayload, flags: MessageFlags.Ephemeral });
    }

    createContext(interaction) {
        return new CommandContext(interaction, this.languageManager);
    }

    async buildErrorPayload(ctx, error) {
        const fallback = await ctx.t(this.errorKey)
            || await this.languageManager.getString('errors.general', ctx.guildId)
            || `An error occurred: ${error.message}`;
        return { content: fallback };
    }

    async run(_ctx) {
        throw new Error(`Command ${this.data?.name || 'unknown'} must implement run(ctx)`);
    }

    async execute(interaction) {
        const ctx = this.createContext(interaction);

        try {
            if (this.guildOnly && await this.dmGuard(interaction, this.data.name)) {
                return;
            }

            if (this.deferEphemeral && !this.deferAfterAdminCheck) {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            }

            if (this.adminOnly && !this.checkAdmin(interaction)) {
                const key = this.noPermissionKey || `commands.${this.data.name}.noPermission`;
                const noPermMsg = await ctx.t(key) || 'You need Administrator permission to use this command.';
                return await BaseCommand.safeEphemeralReply(interaction, { content: noPermMsg });
            }

            if (this.deferEphemeral && this.deferAfterAdminCheck) {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            }

            return await this.run(ctx);
        } catch (error) {
            console.error(`Error in /${this.data?.name || 'unknown'} command:`, error);
            try {
                const errorPayload = await this.buildErrorPayload(ctx, error);
                await BaseCommand.safeEphemeralReply(interaction, errorPayload);
            } catch (responseError) {
                if (responseError?.code !== 40060 && responseError?.code !== 10062) {
                    throw responseError;
                }
            }
        }
    }
}

module.exports = {
    BaseCommand,
    CommandContext,
    ThreadValidator,
    THREAD_CHANNEL_TYPES
};

'use strict';

const { SlashCommandBuilder } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');
const { validateChannel } = require('../utils/guild/channelValidator');
const { defaultGameCatalog } = require('../utils/games/games');
const Config = require('../models/Config');

class CheckChannelsCommand extends BaseCommand {
    constructor({
        configStore = new GuildConfigStore({ ConfigModel: Config }),
        channelValidator = validateChannel,
        gameCatalog = defaultGameCatalog
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('checkchannels')
                .setDescription('Check and validate notification channels'),
            guildOnly: true,
            adminOnly: true,
            deferEphemeral: true
        });
        this.configStore = configStore;
        this.channelValidator = channelValidator;
        this.gameCatalog = gameCatalog;
    }

    async buildErrorPayload() {
        return { content: 'An error occurred while checking channels. Please try again later.' };
    }

    async run(ctx) {
        const config = await this.configStore.findLatestConfig(ctx.guildId);
        const targets = [];

        if (config?.channel) {
            targets.push({
                label: '📣 Main Notification Channel',
                channelId: config.channel,
                persistStatus: true
            });
        }

        if (config?.livestreamChannel && config.livestreamChannel !== config.channel) {
            targets.push({
                label: '📺 Livestream Notification Channel',
                channelId: config.livestreamChannel,
                persistStatus: false
            });
        }

        for (const profile of this.gameCatalog.list()) {
            const threadId = config?.forumThreads?.[profile.threadField];
            if (threadId) {
                targets.push({
                    label: `${profile.emoji} ${profile.name} Thread`,
                    channelId: threadId,
                    persistStatus: false
                });
            }
        }

        if (targets.length === 0) {
            return await ctx.interaction.editReply({
                content: '⚠️ No notification channel or game forum threads are configured yet.\n\nUse `/setup` to configure a main channel or `/setupgame` / `/setupthread` to configure game-specific forum threads (including Petit Planet).'
            });
        }

        const results = await Promise.all(
            targets.map(async (target) => {
                const outcome = target.persistStatus
                    ? await this.channelValidator(ctx.client, ctx.guildId)
                    : await this.channelValidator(ctx.client, ctx.guildId, {
                        channelId: target.channelId,
                        persistStatus: false
                    });
                return { ...target, ...outcome };
            })
        );

        const allValid = results.every(r => r.isValid);
        const lines = results.map(r => (
            r.isValid
                ? `✅ **${r.label}** (<#${r.channelId}>): Valid and accessible`
                : `❌ **${r.label}** (<#${r.channelId}>): ${r.error}`
        ));

        const header = allValid
            ? '✅ All configured notification destinations are valid and accessible!'
            : '⚠️ Some configured notification destinations need attention:';
        const footer = allValid
            ? ''
            : '\n\nPlease make sure the bot has **View Channel**, **Send Messages** (or **Send Messages in Threads** for forum threads), and **Embed Links** permissions, or reconfigure with `/setup` / `/setupgame` / `/setupthread` / `/livestreamcodesetup`.';

        return await ctx.interaction.editReply({
            content: `${header}\n\n${lines.join('\n')}${footer}`
        });
    }
}

module.exports = new CheckChannelsCommand();
module.exports.CheckChannelsCommand = CheckChannelsCommand;
